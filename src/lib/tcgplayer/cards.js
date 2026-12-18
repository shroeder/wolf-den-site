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
    const listed = await db.query(
        `SELECT l.product_id AS "productId", l.condition,
                SUM(l.quantity)::int AS qty, MAX(l.price)::float AS price,
                MAX(l.listed_at) AS "listedAt",
                to_char(MAX(l.listed_at) AT TIME ZONE 'America/Chicago', 'Mon DD, FMHH12:MI am') AS "listedLabel",
                ARRAY_AGG(l.variation_id ORDER BY l.variation_id) AS "variationIds",
                MAX(f.name) AS name, MAX(f.price)::float AS "storePrice", MAX(f.image_url) AS "storeImage"
           FROM tcg_listing l LEFT JOIN inventory_feed f ON f.variation_id = l.variation_id
          WHERE l.active
          GROUP BY l.product_id, l.condition
          ORDER BY MAX(l.listed_at) DESC`
    );
    return {
        attention,
        listed: listed.map((r) => ({
            ...r,
            productId: Number(r.productId),
            name: r.name || `TCGplayer product ${r.productId}`,
            image: image(r.productId),
        })),
    };
}

async function activeRows(productId, condition) {
    return db.query(
        `SELECT variation_id, quantity FROM tcg_listing WHERE active AND product_id = $1 AND condition = $2`,
        [String(productId), condition]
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
export async function moveListing({ productId, from, to, price, toProductId }) {
    if (!to) return { ok: false, error: "No condition" };
    const pid = Number(toProductId) > 0 ? String(toProductId) : String(productId);
    await db.query(
        `UPDATE tcg_listing SET condition = $3, price = COALESCE($4, price), product_id = $5
          WHERE active AND product_id = $1 AND condition = $2`,
        [String(productId), from, to, Number(price) || null, pid]
    );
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
export async function delistListing({ productId, condition }) {
    const rows = await activeRows(productId, condition);
    if (!rows.length) return { ok: true, already: true };
    await setCounts(rows.map((r) => ({ variationId: r.variation_id, quantity: Number(r.quantity) || 1 })), `tcg-delist-${productId}-${Date.now()}`);
    await db.query(
        `UPDATE tcg_listing SET active = FALSE, ended_at = NOW(), ended_reason = 'delisted' WHERE active AND product_id = $1 AND condition = $2`,
        [String(productId), condition]
    );
    return { ok: true, restored: rows.length };
}
