import "server-only";

import { db } from "@/lib/db";
import { correctOrderLines } from "@/lib/tcgplayer/order-lines.js";

// ── THE CHROME ADD-ON'S SIDE OF THE QUEUE ────────────────────────────────────────────────────────────────────
// TCGplayer's login is behind a human check, so no server can sign in. Luke's always-on PC has Chrome signed in to
// TCGplayer; an add-on there (Projects/tcg-driver/extension) asks this for work every minute, reads TCGplayer with
// that signed-in browser, in the background (no tab, nothing on screen), and posts what it found back.
//
// Handed out: `fetch_order` (READS an order: address + fee) and `mark_shipped` (adds tracking, or ships with no
// tracking for a stamped envelope). The add-on reads the order back after shipping and reports what TCGplayer shows.

export function driverAuthorized(request) {
    const secret = process.env.TCG_DRIVER_SECRET;
    return Boolean(secret) && request.headers.get("x-driver-secret") === secret;
}

// Start/stop is a row, so Luke can say "stop it" from anywhere and it stops at the add-on's next check.
export async function driverPaused() {
    const row = await db.queryOne(`SELECT last_status FROM tcg_driver_session WHERE id = TRUE`).catch(() => null);
    return row?.last_status === "paused";
}

export async function setDriverPaused(paused) {
    await db.query(
        `INSERT INTO tcg_driver_session (id, last_status, last_run_at) VALUES (TRUE, $1, NOW())
         ON CONFLICT (id) DO UPDATE SET last_status = $1`,
        [paused ? "paused" : "running"]
    );
}

export async function nextJobs(limit = 5, { ignorePause = false } = {}) {
    // The pause switch is the Chrome add-on's; the admin app works the queue when a person opens it.
    if (!ignorePause && (await driverPaused())) return { paused: true, jobs: [] };
    await db.query(`UPDATE tcg_driver_session SET last_run_at = NOW() WHERE id = TRUE`).catch(() => {});
    const jobs = await db.query(
        `SELECT id, kind, payload FROM tcg_task
          WHERE status = 'pending' AND kind IN ('fetch_order', 'mark_shipped', 'delist', 'verify_listing') AND run_after <= NOW()
          ORDER BY id LIMIT $1`,
        [limit]
    );
    return { paused: false, jobs };
}

/** The add-on read an order. `order` is TCGplayer's own order JSON (order-management-api). */
export async function saveFetchedOrder(taskId, order) {
    const task = await db.queryOne(`SELECT id, payload FROM tcg_task WHERE id = $1 AND kind = 'fetch_order'`, [taskId]);
    if (!task) return { ok: false, error: "no such task" };
    const orderNumber = task.payload?.order;
    const a = order?.shippingAddress || {};
    if (!orderNumber || order?.orderNumber !== orderNumber || !a.addressOne || !a.postalCode) {
        await db.query(
            `UPDATE tcg_task SET attempts = attempts + 1, last_error = $2,
                    status = CASE WHEN attempts >= 2 THEN 'failed' ELSE 'pending' END,
                    run_after = NOW() + INTERVAL '10 minutes' WHERE id = $1`,
            [taskId, "order came back without an address"]
        );
        return { ok: false, error: "no address in the order" };
    }
    await saveOrderAddress(orderNumber, order);
    await db.query(
        `UPDATE tcg_task SET status = 'done', done_at = NOW(), last_error = NULL,
                result = $2 WHERE id = $1`,
        [taskId, JSON.stringify({ by: "chrome", status: order.status || null })]
    );
    return { ok: true };
}

/**
 * TCGplayer's order JSON (order-management-api) → the ship card's name + address, and the real fee. Fills only an
 * empty address: one typed in by hand is never overwritten. Used by the queue and by the app's "Get addresses".
 */
export async function saveOrderAddress(orderNumber, order) {
    const a = order?.shippingAddress || {};
    if (!orderNumber || order?.orderNumber !== orderNumber || !a.addressOne || !a.postalCode) {
        return { ok: false, error: "no address in the order" };
    }
    await db.query(
        `UPDATE shop_orders SET customer_name = $2, shipping_name = $2, shipping_address_line1 = $3,
                shipping_address_line2 = $4, shipping_city = $5, shipping_state = $6, shipping_postal_code = $7,
                shipping_country = $8, updated_at = NOW()
          WHERE tcg_order_number = $1 AND shipping_address_line1 IS NULL`,
        [
            orderNumber, a.recipientName || order.buyerName || null, a.addressOne, a.addressTwo || null,
            a.city || null, a.territory || null, a.postalCode, a.country === "US" || !a.country ? "US" : a.country,
        ]
    );
    // The email only named the cards; this order says exactly which ones. The address must save even if this fails.
    await correctOrderLines(orderNumber, order).catch((e) => console.error("tcg order lines", orderNumber, e?.message || e));
    const fee = Number(order?.transaction?.feeAmount);
    if (Number.isFinite(fee)) {
        await db.query(`UPDATE tcg_sale SET fee_cents = $2 WHERE order_number = $1`, [orderNumber, Math.round(fee * 100)]);
    }
    await db.query(
        `UPDATE tcg_task SET status = 'done', done_at = NOW(), result = '{"by":"app"}'
          WHERE kind = 'fetch_order' AND status <> 'done' AND payload->>'order' = $1`,
        [orderNumber]
    );
    return { ok: true };
}

/** The add-on tried to mark an order shipped. `verified` = it read the order back and TCGplayer shows it shipped. */
export async function saveShipResult(taskId, { verified, error, order }) {
    const task = await db.queryOne(`SELECT id, payload, attempts FROM tcg_task WHERE id = $1 AND kind = 'mark_shipped'`, [taskId]);
    if (!task) return { ok: false, error: "no such task" };
    if (verified) {
        await db.query(
            `UPDATE tcg_task SET status = 'done', done_at = NOW(), last_error = NULL, result = $2 WHERE id = $1`,
            [taskId, JSON.stringify({ by: "chrome", status: order?.status || null, tracking: order?.trackingNumbers || null })]
        );
        // Shipped here AND on TCGplayer: nothing left to do with it, so off the Orders screen. Luke, 2026-12-17:
        // a bought label marks it shipped on TCGplayer, "but it should also archive the order". Same end state as
        // the card's own "Mark shipped on TCGplayer" button.
        if (task.payload?.order) {
            await db.query(
                `UPDATE shop_orders SET archived_at = NOW(), updated_at = NOW()
                  WHERE tcg_order_number = $1 AND fulfillment_status = 'shipped' AND archived_at IS NULL`,
                [task.payload.order]
            );
        }
        return { ok: true };
    }
    // Shipping CHANGES TCGplayer, so a failure is never retried blind: once more after 15 minutes, then it stops and
    // the shop is told to do that one by hand.
    const giveUp = task.attempts >= 1;
    await db.query(
        `UPDATE tcg_task SET attempts = attempts + 1, last_error = $2,
                status = $3, run_after = NOW() + INTERVAL '15 minutes' WHERE id = $1`,
        [taskId, String(error || "not shipped on TCGplayer").slice(0, 500), giveUp ? "failed" : "pending"]
    );
    if (giveUp) {
        const { sendAdminPush } = await import("@/lib/push/send.js");
        await sendAdminPush({
            title: "Mark shipped on TCGplayer by hand",
            body: `${task.payload?.order}: the helper couldn't (${String(error || "").slice(0, 80)})`,
            channels: ["full"],
        }).catch(() => {});
    }
    return { ok: true };
}

/** For "Reprice all": every product we list, with the store (Square) price as the guard rail. */
export async function listingsForReprice() {
    const rows = await db.query(
        `SELECT l.product_id, MAX(f.price)::float AS store_price
           FROM tcg_listing l LEFT JOIN inventory_feed f ON f.variation_id = l.variation_id
          WHERE l.active AND l.product_id IS NOT NULL
          GROUP BY l.product_id ORDER BY l.product_id`
    );
    return rows.map((r) => ({ productId: Number(r.product_id), storePrice: r.store_price == null ? null : Number(r.store_price) }));
}

/** The app took sold-in-store copies off a TCGplayer listing (or couldn't). */
export async function saveDelistResult(taskId, { ok, error, detail }) {
    const task = await db.queryOne(`SELECT id, payload, attempts FROM tcg_task WHERE id = $1 AND kind = 'delist'`, [taskId]);
    if (!task) return { ok: false, error: "no such task" };
    if (ok) {
        await db.query(
            `UPDATE tcg_task SET status = 'done', done_at = NOW(), last_error = NULL, result = $2 WHERE id = $1`,
            [taskId, JSON.stringify({ by: "app", detail: detail || null })]
        );
        return { ok: true };
    }
    // A card still listed after it sold at the counter can be bought twice, so a failure is said out loud at once.
    await db.query(
        `UPDATE tcg_task SET attempts = attempts + 1, last_error = $2, status = 'failed' WHERE id = $1`,
        [taskId, String(error || "couldn't delist").slice(0, 500)]
    );
    const { sendAdminPush } = await import("@/lib/push/send.js");
    await sendAdminPush({
        title: "Take a card off TCGplayer by hand",
        body: `Product ${task.payload?.productId} (${task.payload?.condition}) sold in store: ${String(error || "").slice(0, 80)}`,
        channels: ["full"],
    }).catch(() => {});
    return { ok: true };
}
