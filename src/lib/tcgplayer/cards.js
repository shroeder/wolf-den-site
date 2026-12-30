import "server-only";

import { db } from "@/lib/db";
import { pendingQueue } from "@/lib/tcgplayer/queue.js";
import { setCounts } from "@/lib/tcgplayer/listing.js";

// ── THE TCG SCREEN'S CARDS ───────────────────────────────────────────────────────────────────────────────────
// Luke, 2026-12-18: every card a "first class citizen" — its picture, its price, whether it's up — with the
// ones that need him first and the listed ones below, each listed card editable (price, condition/printing)
// and delistable right there. The app does the TCGplayer half (it holds the seller sign-in); this is the record.

const image = (pid) => `https://product-images.tcgplayer.com/fit-in/437x437/${pid}.jpg`;

export async function tcgCards() {
    const attention = (await pendingQueue()).map((r) => ({ ...r, image: image(r.productId) }));
    // ONE ROW PER COPY (per Square variation), never merged by product + condition: Luke, 2026-12-18, "many times
    // the 2 copies aren't the same … one is foil, one is not foil. And I don't have the agency to control that".
    const listed = await db.query(
        `SELECT l.variation_id AS "variationId", l.product_id AS "productId", l.condition,
                l.quantity::int AS qty, l.price::float AS price, l.listed_at AS "listedAt",
                to_char(l.listed_at AT TIME ZONE 'America/Chicago', 'Mon DD, FMHH12:MI am') AS "listedLabel",
                ARRAY[l.variation_id] AS "variationIds",
                f.name, f.price::float AS "storePrice", f.image_url AS "storeImage"
           FROM tcg_listing l LEFT JOIN inventory_feed f ON f.variation_id = l.variation_id
          WHERE l.active
          ORDER BY l.listed_at DESC, f.name, l.variation_id`
    );
    // Listings TCGplayer never showed: the verify job put them back in Square. Shown until answered (seen_at).
    const dropped = await db.query(
        `SELECT l.variation_id AS "variationId", l.product_id AS "productId", l.condition, l.quantity::int AS qty,
                l.price::float AS price, f.name, f.price::float AS "storePrice",
                to_char(l.ended_at AT TIME ZONE 'America/Chicago', 'Mon DD, FMHH12:MI am') AS "endedLabel"
           FROM tcg_listing l LEFT JOIN inventory_feed f ON f.variation_id = l.variation_id
          WHERE NOT l.active AND l.ended_reason = 'never_listed' AND l.seen_at IS NULL AND l.price IS NOT NULL
            AND l.ended_at > NOW() - INTERVAL '14 days'
          ORDER BY l.ended_at DESC`
    );
    return {
        attention,
        dropped: dropped.map((r) => ({ ...r, productId: Number(r.productId), image: image(r.productId), name: r.name || `TCGplayer product ${r.productId}` })),
        listed: listed.map((r) => ({
            ...r,
            productId: Number(r.productId),
            name: r.name || `TCGplayer product ${r.productId}`,
            image: image(r.productId),
        })),
    };
}

// ── SELLER LEVEL ─────────────────────────────────────────────────────────────────────────────────────────────
// TCGplayer caps a seller's total listed value by level; past it, saves are refused and existing rows lock
// (memory: Level 1 locked at ~$1,000 on 2026-12-14). Not read from TCGplayer — set here when the level changes.
// Raised to $50,000 on 2026-12-20, and no limit any more since 2026-12-30 (Luke). Nothing enforces SELLER_LIMIT now:
// it is still sent only because app builds before v1.0.868 print it.
export const SELLER_LEVEL = 3;
export const SELLER_LIMIT = 50000;

/** The TCG screen's header: level, what's listed, and the room left under the level's limit. */
export async function tcgSummary() {
    const r = await db.queryOne(
        `SELECT COALESCE(SUM(price * quantity), 0)::float AS value, COALESCE(SUM(quantity), 0)::int AS copies,
                (SELECT COUNT(*) FROM (SELECT DISTINCT product_id, condition FROM tcg_listing WHERE active) d)::int AS listings
           FROM tcg_listing WHERE active`
    );
    const value = Math.round((r?.value || 0) * 100) / 100;
    return {
        level: SELLER_LEVEL, limit: SELLER_LIMIT, listedValue: value,
        copies: r?.copies || 0, listings: r?.listings || 0,
        room: Math.round((SELLER_LIMIT - value) * 100) / 100,
    };
}

async function activeRows(productId, condition, variationId) {
    return db.query(
        `SELECT variation_id, quantity FROM tcg_listing WHERE active AND product_id = $1 AND condition = $2
            AND ($3::text IS NULL OR variation_id = $3)`,
        [String(productId), condition, variationId || null]
    );
}

/** The app changed a listing's price on TCGplayer. */
export async function setListedPrice({ productId, condition, price }) {
    const p = Number(price);
    if (!(p > 0)) return { ok: false, error: "Bad price" };
    await db.query(`UPDATE tcg_listing SET price = $3 WHERE active AND product_id = $1 AND condition = $2`, [String(productId), condition, p]);
    return { ok: true };
}

/**
 * The app moved a listing to another TCGplayer row: another condition/finish of the same product, or (toProductId)
 * another printing altogether. Same copies, new row.
 */
export async function moveListing({ productId, from, to, price, toProductId, variationId }) {
    if (!to) return { ok: false, error: "No condition" };
    const pid = Number(toProductId) > 0 ? String(toProductId) : String(productId);
    // variationId: just that copy (the screen lists each copy on its own); without it, every copy on that row.
    await db.query(
        `UPDATE tcg_listing SET condition = $3, price = COALESCE($4, price), product_id = $5
          WHERE active AND product_id = $1 AND condition = $2 AND ($6::text IS NULL OR variation_id = $6)`,
        [String(productId), from, to, Number(price) || null, pid, variationId || null]
    );
    // Other copies still on the old row: its pending jobs are still about them, so they stay where they are.
    const left = await db.queryOne(
        `SELECT 1 AS x FROM tcg_listing WHERE active AND product_id = $1 AND condition = $2 LIMIT 1`, [String(productId), from]
    );
    if (left) return { ok: true };
    // A listing's pending jobs follow it. The 30-minute "did it go live?" check looks for the OLD row, which the move
    // just emptied: left alone it decides the card never went up, restocks Square and closes the listing while the
    // new row is live on TCGplayer — sellable in both places. A pending "sold in the store, take it down" too.
    await db.query(
        `UPDATE tcg_task SET payload = payload || jsonb_build_object('productId', $3::bigint, 'condition', $4::text)
          WHERE status = 'pending' AND kind IN ('verify_listing', 'delist')
            AND payload->>'productId' = $1 AND payload->>'condition' = $2`,
        [String(productId), from, Number(pid), to]
    );
    return { ok: true };
}

/** The app took a listing off TCGplayer: the copies go back on the shelf in Square, ready to be rescanned. */
export async function delistListing({ productId, condition, variationId }) {
    const rows = await activeRows(productId, condition, variationId);
    if (!rows.length) return { ok: true, already: true };
    await setCounts(rows.map((r) => ({ variationId: r.variation_id, quantity: Number(r.quantity) || 1 })), `tcg-delist-${productId}-${Date.now()}`);
    await db.query(
        `UPDATE tcg_listing SET active = FALSE, ended_at = NOW(), ended_reason = 'delisted'
          WHERE active AND product_id = $1 AND condition = $2 AND variation_id = ANY($3)`,
        [String(productId), condition, rows.map((r) => r.variation_id)]
    );
    return { ok: true, restored: rows.length };
}

/** A "didn't go up" card was answered (listed again, or kept in the store): off the reminder list. */
export async function markSeen({ variationId }) {
    if (!variationId) return { ok: false, error: "No variation" };
    await db.query(`UPDATE tcg_listing SET seen_at = NOW() WHERE variation_id = $1 AND NOT active`, [String(variationId)]);
    return { ok: true };
}
