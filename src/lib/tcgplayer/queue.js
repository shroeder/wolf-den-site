import "server-only";

import { squareFetch } from "@/lib/consignment/square";
import { db } from "@/lib/db";

// ── THE "CHECK IT, THEN LIST IT" QUEUE ───────────────────────────────────────────────────────────────────────
// Nothing goes up on TCGplayer until someone has the card in hand (migrations/532-tcg-list-queue.sql). The app's
// "Find cards" adds to this queue instead of listing; the TCG Integration screen's Queue tab (both apps) shows it,
// and each card gets one of three answers. Scanning a card in that tab (scanned()) marks it IN HAND — status
// `confirmed` — and adds it if it wasn't queued; "List N in hand" then lists them together.
// Answers:
//   listed  — the phone listed it (TcgList.listQueued) and already called /api/admin/tcg/listed
//   store   — keep it in the store: its Square count goes back to qty
//   missing — couldn't find it: Square stays at 0
const LOCATION_ID = process.env.NEXT_PUBLIC_SQUARE_LOCATION_ID || "L8WYW1RYVANBQ";

export async function pendingQueue() {
    return db.query(
        // printingFinish: the finish picked at intake (migrations/535-card-printing.sql) — a person chose it, so
        // the lister trusts it over a photo guess. Only when it's the same product the queue row lists.
        `SELECT q.id, q.product_id::float AS "productId", q.name, q.condition, q.tcg_condition AS "tcgCondition", q.foil, q.game,
                q.variation_ids AS "variationIds", q.qty, q.store_price::float AS "storePrice", q.source,
                q.status, q.last_error AS "lastError", to_char(q.added_at AT TIME ZONE 'America/Chicago', 'Mon DD') AS "addedLabel",
                p.finish AS "printingFinish"
           FROM tcg_list_queue q
           LEFT JOIN card_printing p ON p.variation_id = q.variation_ids[1] AND p.product_id = q.product_id
          WHERE q.status = 'confirmed' ORDER BY q.added_at DESC, q.name`
    );
}

/** What went up in the last 24 hours, newest first — so a stack of scanned cards can be checked off. */
export async function recentListed() {
    return db.query(
        `SELECT id, name, listed_price::float AS price,
                to_char(resolved_at AT TIME ZONE 'America/Chicago', 'FMHH12:MI am') AS "at"
           FROM tcg_list_queue WHERE status = 'listed' AND resolved_at > NOW() - interval '24 hours'
          ORDER BY resolved_at DESC LIMIT 200`
    );
}

/** Add cards to the queue. A card already waiting is left as it is. */
export async function addToQueue(items, source = "added") {
    let added = 0;
    for (const it of items || []) {
        const ids = (it.variationIds || []).filter(Boolean);
        if (!it.productId || !ids.length || !it.name) continue;
        const r = await db.queryOne(
            `INSERT INTO tcg_list_queue (product_id, name, condition, tcg_condition, foil, game, variation_ids, qty, store_price, source)
             VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)
             ON CONFLICT (product_id, condition, foil) WHERE status = 'pending' DO NOTHING RETURNING id`,
            [it.productId, it.name, it.condition || "Near Mint", it.tcgCondition || null, it.foil === true, it.game || null,
                ids, Math.max(1, Number(it.qty) || 1), it.storePrice ?? null, source]
        );
        if (r) added++;
    }
    return { ok: true, added };
}

export async function resolveQueued(id, { action, price, by, productId }) {
    const row = await db.queryOne(`SELECT * FROM tcg_list_queue WHERE id = $1`, [id]);
    if (!row) return { ok: false, error: "Not in the queue" };
    // An under-$5 card kept in store can still go up once the right foil / reverse / 1st Edition row is picked
    // (Luke, 2026-12-24): "store" -> "listed" is allowed; nothing else reopens a settled row.
    const reopen = row.status === "store" && action === "listed";
    if (row.status !== "pending" && row.status !== "confirmed" && !reopen) return { ok: true, already: row.status };
    if (action === "failed") {
        await db.query(`UPDATE tcg_list_queue SET last_error = $2 WHERE id = $1`, [id, String(price ?? "").slice(0, 300) || "Didn't list"]);
        return { ok: true };
    }
    if (!["listed", "store", "missing"].includes(action)) return { ok: false, error: "Unknown answer" };
    // Listed as a different printing than the scan matched (picked on the Fix dialog): the row follows it.
    if (action === "listed" && Number(productId) > 0 && Number(productId) !== Number(row.product_id)) {
        await db.query(`UPDATE tcg_list_queue SET product_id = $2 WHERE id = $1`, [id, Number(productId)]);
    }
    if (action === "store") {
        // Back on the shelf: all the copies on the first variation, the rest at 0 (they were zeroed together).
        const now = new Date().toISOString();
        await squareFetch("/v2/inventory/changes/batch-create", {
            method: "POST",
            body: JSON.stringify({
                idempotency_key: `tcg-queue-store-${id}`,
                changes: row.variation_ids.map((v, i) => ({
                    type: "PHYSICAL_COUNT",
                    physical_count: {
                        catalog_object_id: v, state: "IN_STOCK", location_id: LOCATION_ID,
                        quantity: String(i === 0 ? row.qty : 0), occurred_at: now,
                    },
                })),
            }),
        });
    }
    await db.query(
        `UPDATE tcg_list_queue SET status = $2, resolved_at = NOW(), resolved_by = $3, listed_price = $4 WHERE id = $1`,
        [id, action, by || null, action === "listed" ? Number(price) || null : null]
    );
    return { ok: true };
}

/**
 * A card scanned in the Queue tab: it's in hand. Marks its queued row confirmed, or adds it confirmed when it
 * wasn't queued (a card from the store that never went up). Returns the row so the app can show it.
 */
export async function scanned({ productId, name, variationId, storePrice, qty, game, tcgCondition }) {
    if (!productId) return { ok: false, error: "No TCGplayer product for that card" };
    const hit = await db.queryOne(
        `UPDATE tcg_list_queue SET status = 'confirmed', resolved_at = NULL, last_error = NULL,
                tcg_condition = COALESCE($2, tcg_condition)
          WHERE id = (SELECT id FROM tcg_list_queue WHERE product_id = $1 AND status IN ('pending', 'confirmed')
                       ORDER BY status = 'pending' DESC, id LIMIT 1)
          RETURNING id, name, qty`,
        [productId, tcgCondition || null]
    );
    if (hit) return { ok: true, id: Number(hit.id), name: hit.name, qty: hit.qty, wasQueued: true };
    if (!variationId) return { ok: false, error: "That card isn't in Square" };
    const row = await db.queryOne(
        `INSERT INTO tcg_list_queue (product_id, name, condition, foil, game, variation_ids, qty, store_price, source, status, tcg_condition)
         VALUES ($1, $2, 'Near Mint', $3, $4, $5, $6, $7, 'scanned', 'confirmed', $8) RETURNING id, name, qty`,
        [productId, name || `TCGplayer product ${productId}`, /foil/i.test(name || "") && !/non-?foil/i.test(name || ""),
            game || null, [variationId], Math.max(1, Math.trunc(Number(qty) || 1)), storePrice ?? null, tcgCondition || null]
    );
    return { ok: true, id: Number(row.id), name: row.name, qty: row.qty, wasQueued: false };
}
