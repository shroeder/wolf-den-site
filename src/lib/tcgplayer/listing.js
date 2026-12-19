import "server-only";

import { squareFetch } from "@/lib/consignment/square";
import { db } from "@/lib/db";
import { enqueueTcgTask } from "@/lib/tcgplayer/tasks.js";

// ── LISTING CARDS ON TCGPLAYER FROM THE ADMIN APP ────────────────────────────────────────────────────────────
// The app (accounting_app tcgplayer/TcgList.kt) does the TCGplayer half from the phone's own sign-in: it reads each
// candidate's TCGplayer listing page, picks the printing, prices it, and saves it. This file is the store half:
//   candidates()  — singles in stock in Square, not consigned, not already listed, with a TCGplayer product id
//                   (their Square SKU is "TCG-<productId>"), in the chosen game and price range;
//   recordListed() — once TCGplayer accepted the save: stock to 0 in Square (listed = not on the shelf for sale),
//                   a tcg_listing row, and a `verify_listing` job 30 minutes out.
//
// ⚠️ "LOST BETWEEN WORLDS" (Luke, 2026-12-16): TCGplayer answers "queued" and can take 20+ minutes to show a listing,
// or never. So Square is zeroed at once (a card must not be sellable in both places), and the verify job checks
// TCGplayer at 30 minutes and again an hour later: still not live → the Square count is put back and the listing row closed, with a push saying so.

const LOCATION_ID = process.env.NEXT_PUBLIC_SQUARE_LOCATION_ID || "L8WYW1RYVANBQ";
const GAMES = { pokemon: "Pokemon Single Card", magic: "Magic Single Card" };
const COND = { NM: "Near Mint", LP: "Lightly Played", MP: "Moderately Played", HP: "Heavily Played", DMG: "Damaged" };

function conditionOf(name) {
    const m = name.match(/\b(NM|LP|MP|HP|DMG)\b\s*$/i) || name.match(/\b(NM|LP|MP|HP|DMG)\b/i);
    return m ? COND[m[1].toUpperCase()] : null;
}

export async function candidates({ game, min = 10, max = 50 }) {
    const category = GAMES[game];
    if (!category) throw new Error("game must be pokemon or magic");
    const rows = await db.query(
        `SELECT f.variation_id, f.name, f.price::float AS price, f.quantity
           FROM inventory_feed f
           LEFT JOIN tcg_listing l ON l.variation_id = f.variation_id AND l.active
          WHERE f.category_names = $1 AND f.in_stock AND f.quantity > 0 AND NOT COALESCE(f.consigned, FALSE)
            AND f.price BETWEEN $2 AND $3 AND l.variation_id IS NULL`,
        [category, Number(min), Number(max)]
    );
    const out = [];
    for (let i = 0; i < rows.length; i += 200) {
        const chunk = rows.slice(i, i + 200);
        const j = await squareFetch("/v2/catalog/batch-retrieve", {
            method: "POST",
            body: JSON.stringify({ object_ids: chunk.map((r) => r.variation_id) }),
        });
        const sku = Object.fromEntries((j?.objects || []).map((o) => [o.id, o.item_variation_data?.sku || ""]));
        for (const r of chunk) {
            const productId = Number((sku[r.variation_id] || "").match(/^TCG-(\d+)$/)?.[1]);
            const condition = conditionOf(r.name);
            // Near Mint only (Luke's rule for listing); "foil" in our name picks the Foil printing for Magic.
            if (!productId || condition !== "Near Mint") continue;
            const foil = /foil/i.test(r.name) && !/non-?foil/i.test(r.name);
            out.push({ variationId: r.variation_id, productId, name: r.name, storePrice: r.price, qty: Number(r.quantity), condition, foil });
        }
    }
    const listed = await db.queryOne(
        `SELECT COALESCE(SUM(f.price * l.quantity), 0)::float AS v
           FROM tcg_listing l JOIN inventory_feed f ON f.variation_id = l.variation_id WHERE l.active`
    );
    return { candidates: out, listedValue: Number(listed?.v || 0) };
}

export async function setCounts(counts, key) {
    if (!counts.length) return;
    const now = new Date().toISOString();
    await squareFetch("/v2/inventory/changes/batch-create", {
        method: "POST",
        body: JSON.stringify({
            idempotency_key: key,
            changes: counts.map(({ variationId, quantity }) => ({
                type: "PHYSICAL_COUNT",
                physical_count: {
                    catalog_object_id: variationId, state: "IN_STOCK", location_id: LOCATION_ID,
                    quantity: String(Math.max(0, Math.trunc(quantity))), occurred_at: now,
                },
            })),
        }),
    });
}

/** The app saved these on TCGplayer: take them off the shelf in Square, record them, and check back later. */
export async function recordListed(items) {
    const done = [];
    for (const it of items || []) {
        const variationIds = (it.variationIds || []).filter(Boolean);
        if (!variationIds.length || !it.productId || !it.condition) continue;
        const feed = await db.query(
            `SELECT variation_id, quantity FROM inventory_feed WHERE variation_id = ANY($1)`, [variationIds]
        );
        // A card added to Square seconds ago isn't in the feed yet: it counts as the copies the app listed.
        const known = new Map(feed.map((f) => [f.variation_id, Number(f.quantity) || 0]));
        const before = variationIds.map((v) => ({ variationId: v, quantity: known.has(v) ? known.get(v) : Math.max(1, Number(it.qty) || 1) }));
        await setCounts(before.map((b) => ({ ...b, quantity: 0 })), `tcg-list-${it.productId}-${Date.now()}`);
        for (const b of before) {
            await db.query(
                `INSERT INTO tcg_listing (variation_id, product_id, condition, quantity, active, price)
                 VALUES ($1, $2, $3, $4, TRUE, $5)
                 ON CONFLICT (variation_id) DO UPDATE SET product_id = $2, condition = $3, quantity = $4, active = TRUE,
                        ended_at = NULL, ended_reason = NULL, listed_at = NOW(), price = $5`,
                [b.variationId, it.productId, it.condition, Math.max(1, b.quantity), Number(it.price) || null]
            );
        }
        const id = await enqueueTcgTask(
            "verify_listing",
            { productId: it.productId, condition: it.condition, price: it.price, before },
            `verify:${it.productId}:${it.condition}:${Date.now()}`
        );
        if (id) await db.query(`UPDATE tcg_task SET run_after = NOW() + INTERVAL '30 minutes' WHERE id = $1`, [id]);
        done.push(it.productId);
    }
    return { ok: true, recorded: done.length };
}

/** The app checked a new listing on TCGplayer 30+ minutes later. Not live = put the cards back on the shelf. */
export async function saveVerifyResult(taskId, { live }) {
    const task = await db.queryOne(`SELECT id, payload, created_at FROM tcg_task WHERE id = $1 AND kind = 'verify_listing'`, [taskId]);
    if (!task) return { ok: false, error: "no such task" };
    if (live) {
        await db.query(`UPDATE tcg_task SET status = 'done', done_at = NOW(), result = '{"live":true}' WHERE id = $1`, [taskId]);
        return { ok: true };
    }
    // TCGplayer's queue has taken 20+ minutes on a busy night, so "not yet" gets a second look an hour later before
    // anything is put back on the shelf. Restocking a card that then goes live would make it sellable twice.
    const t = await db.queryOne(`SELECT attempts FROM tcg_task WHERE id = $1`, [taskId]);
    if ((t?.attempts || 0) < 1) {
        await db.query(
            `UPDATE tcg_task SET attempts = attempts + 1, run_after = NOW() + INTERVAL '60 minutes', last_error = 'not live yet' WHERE id = $1`,
            [taskId]
        );
        return { ok: true, retry: true };
    }
    // ⚠️ "Not there" is only "never went up" while the listing is still the one this task was made for. A copy that
    // SOLD on TCGplayer is gone from its manage page too: on 2026-12-19 a Lugia sold at 6:21 pm, this check ran the
    // next morning, found no copy, and put a sold card back on the shelf. A copy whose condition changed since is
    // listed under the new one, so looking for the old one finds nothing (an Eevee, live as LP, restocked the same
    // way). Only restock the copies whose listing is still open, unchanged, and not relisted since.
    const all = task.payload?.before || [];
    const open = await db.query(
        `SELECT variation_id FROM tcg_listing
          WHERE variation_id = ANY($1) AND active AND product_id = $2 AND condition = $3 AND listed_at <= $4`,
        [all.map((b) => b.variationId), String(task.payload?.productId), task.payload?.condition, task.created_at || new Date()]
    );
    const still = new Set(open.map((o) => o.variation_id));
    const before = all.filter((b) => still.has(b.variationId));
    if (!before.length) {
        await db.query(`UPDATE tcg_task SET status = 'done', done_at = NOW(), result = '{"live":false,"stale":true}' WHERE id = $1`, [taskId]);
        return { ok: true, stale: true };
    }
    await setCounts(before, `tcg-unlist-${taskId}`);
    await db.query(
        `UPDATE tcg_listing SET active = FALSE, ended_at = NOW(), ended_reason = 'never_listed' WHERE variation_id = ANY($1)`,
        [before.map((b) => b.variationId)]
    );
    await db.query(`UPDATE tcg_task SET status = 'done', done_at = NOW(), result = '{"live":false,"restocked":true}' WHERE id = $1`, [taskId]);
    const { sendAdminPush } = await import("@/lib/push/send.js");
    await sendAdminPush({
        title: "A TCGplayer listing didn't go up",
        body: `Product ${task.payload?.productId} never appeared on TCGplayer, so it's back in stock in Square.`,
        channels: ["full"],
    }).catch(() => {});
    return { ok: true };
}
