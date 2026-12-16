import "server-only";

import { db } from "@/lib/db";
import { squareFetch } from "@/lib/consignment/square.js";

// ── WORK FOR THE TCGPLAYER DRIVER ────────────────────────────────────────────────────────────────────────────
// TCGplayer has no API for us, so anything that must happen THERE (mark shipped, refund, take a card down,
// read an order's address) is queued here and done by the cloud worker in Projects/tcg-driver, which logs in to
// the seller portal on a schedule. The worker only ever does what a row says.
//
// Kinds and payloads:
//   fetch_order   { order }                         copy the buyer's address + TCGplayer's real fee onto our rows
//   mark_shipped  { order, tracking?, carrier? }    "Add Tracking Number", or "Ship Without Tracking" if none
//   refund        { order, reason }                 full refund on TCGplayer
//   delist        { productId, condition, qty, variationId, why }   take copies off a TCGplayer listing
//   verify_listing { productId, condition, price, before }   30 min after listing: live? else restock (listing.js)
export async function enqueueTcgTask(kind, payload, dedupeKey) {
    const row = await db.queryOne(
        `INSERT INTO tcg_task (kind, payload, dedupe_key) VALUES ($1, $2, $3)
         ON CONFLICT (dedupe_key) DO NOTHING RETURNING id`,
        [kind, JSON.stringify(payload || {}), dedupeKey || null]
    );
    if (row) await wakeDriver().catch(() => {});
    return row?.id || null;
}

// The worker runs on a schedule; a queued task also starts it right away when FLY_API_TOKEN and the machine id
// are configured, so "marked shipped" reaches TCGplayer in minutes rather than at the top of the hour.
async function wakeDriver() {
    const token = process.env.TCG_DRIVER_FLY_TOKEN;
    const app = process.env.TCG_DRIVER_FLY_APP;
    const machine = process.env.TCG_DRIVER_FLY_MACHINE;
    if (!token || !app || !machine) return;
    await fetch(`https://api.machines.dev/v1/apps/${app}/machines/${machine}/start`, {
        method: "POST",
        headers: { Authorization: `Bearer ${token}` },
    });
}

/**
 * A Square sale that is NOT a TCGplayer order, of a card that is listed on TCGplayer: the card is gone from the
 * shelf, so it must come off TCGplayer before somebody buys it there too. Called from the Square webhook.
 */
export async function delistStoreSales(orderId) {
    if (!orderId) return [];
    const listed = await db.query(`SELECT 1 FROM tcg_listing WHERE active LIMIT 1`);
    if (!listed.length) return [];
    const { order } = await squareFetch(`/v2/orders/${encodeURIComponent(orderId)}`);
    if (!order || order.state !== "COMPLETED") return [];
    if (order.source?.name === "TCGplayer") return [];

    const out = [];
    for (const li of order.line_items || []) {
        const vid = li.catalog_object_id;
        const qty = Math.round(Number(li.quantity) || 0);
        if (!vid || qty <= 0) continue;
        const l = await db.queryOne(
            `SELECT product_id, condition FROM tcg_listing WHERE variation_id = $1 AND active`, [vid]
        );
        if (!l) continue;
        // ⚠️ Square sends payment.created AND payment.updated (and repeats them). The task's dedupe key makes the
        // request once; the listing is only counted down when THIS call created the task, or a repeat would
        // count the same sale off twice.
        const id = await enqueueTcgTask(
            "delist",
            { productId: l.product_id, condition: l.condition, qty, variationId: vid, why: `sold in store, Square order ${orderId}` },
            `delist:${orderId}:${li.uid}`
        );
        if (!id) continue;
        await db.query(
            `UPDATE tcg_listing SET quantity = GREATEST(0, quantity - $2),
                    active = quantity - $2 > 0,
                    ended_at = CASE WHEN quantity - $2 > 0 THEN ended_at ELSE NOW() END,
                    ended_reason = CASE WHEN quantity - $2 > 0 THEN ended_reason ELSE 'sold_store' END
              WHERE variation_id = $1`,
            [vid, qty]
        );
        out.push({ variationId: vid, task: id, name: li.name });
    }
    // The admin app does the delisting (tcgplayer/TcgSync.kt) when it opens, so tap-to-open is the trigger: until
    // someone does, the card can still be bought on TCGplayer.
    if (out.length) {
        const { sendAdminPush } = await import("@/lib/push/send.js");
        await sendAdminPush({
            title: "Sold in store, still on TCGplayer",
            body: `${out.map((o) => o.name).filter(Boolean).join(", ") || "A listed card"} · tap to take it off TCGplayer`,
            route: "tcgplayer",
            channels: ["full", "employee"],
        }).catch(() => {});
    }
    return out;
}
