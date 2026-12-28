import "server-only";

import { db } from "@/lib/db";
import { whatnot, WhatnotError } from "@/lib/whatnot/client.js";
import { DEAD, PAID, pages, syncOrder } from "@/lib/whatnot/orders.js";

// ── WHATNOT PACKAGES, IN SHOP ORDERS ─────────────────────────────────────────────────────────────────────────
// One shop_orders row per Whatnot shipment, so a buyer who won five cards is one package with five photos. Like a
// TCGplayer sale (tcgplayer/ship-queue.js) the row has no square_payment_id and no email: the money is already in Square,
// and Whatnot talks to its own buyer. Whatnot decides the label, the bundle and the tracking; this only shows them.
//
// ⚠️ A CANCELLED CARD STAYS ON THE LIST, crossed out. Dropping it silently is how it gets mailed anyway.

const GONE = ["dropped_off", "in_transit", "delivered", "failed", "cancelled_tracking_stuck"];
const OPEN = ["created", "label_generated"];
const NEEDS = {
    country_of_origin_required: "Whatnot needs the country it was made in",
    itn_required: "Whatnot needs an export number (ITN)",
    order_pending_cancellation: "The buyer asked to cancel. Answer it on Whatnot first",
    package_review_required: "Whatnot wants the package size checked",
};
const day = (iso) => (iso ? new Date(iso).toLocaleDateString("en-CA", { timeZone: "America/Chicago" }) : null);
const parse = (v) => (typeof v === "string" ? JSON.parse(v) : v) || [];

/** What the app shows on a Whatnot package. null for every other order. */
export function whatnotForApp(o) {
    if (!o.whatnot_shipment_id) return null;
    const w = o.whatnot || {};
    return { shipmentId: o.whatnot_shipment_id, status: w.status, shipBy: day(w.dropoffDue), holdUntil: day(w.shipAfter), needs: w.needs || [], url: w.url || null };
}

/** Why our own refund, cancel and postage buttons don't work on one. */
export const whatnotRefusal = (o) => (o?.whatnot_shipment_id ? "This is a Whatnot package. Its label, cancels and refunds are done through Whatnot." : null);

async function contents(shipmentId) {
    const items = await pages(`/shipments/${shipmentId}/items`);
    const ids = [...new Set(items.map((i) => i.order_id).filter(Boolean))];
    const read = () => db.query(`SELECT order_id, status, kind, url, buyer, lines FROM whatnot_order WHERE order_id = ANY($1)`, [ids]);
    let orders = await read();
    const missing = ids.filter((id) => !orders.some((o) => o.order_id === id));
    // The package can arrive before its order. A failure ringing it up is retried by the order check, not here.
    for (const id of missing) await syncOrder(id).catch(() => {});
    if (missing.length) orders = await read();
    const lines = new Map();
    for (const it of items) {
        const o = orders.find((x) => x.order_id === it.order_id);
        if (!o || !(PAID.includes(o.status) || DEAD.includes(o.status))) continue;
        for (const l of it.order_item_id ? o.lines.filter((x) => x.itemId === it.order_item_id) : o.lines) lines.set(`${o.order_id}/${l.itemId}`, { o, l });
    }
    const cards = await db.query(`SELECT id::int AS id, front_url, back_url FROM whatnot_card WHERE id = ANY($1)`,
        [[...lines.values()].map(({ l }) => l.cardId).filter(Boolean)]);
    return {
        buyer: orders.find((o) => o.buyer)?.buyer || null,
        items: [...lines.values()].map(({ o, l }) => {
            const card = cards.find((c) => c.id === l.cardId);
            const cancelled = DEAD.includes(o.status);
            return {
                name: (cancelled ? "CANCELLED, DON'T SEND: " : "") + l.name, quantity: l.qty, priceCents: Math.round(l.cents / l.qty), lineTotalCents: l.cents,
                catalogObjectId: l.variationId, imageUrl: card?.front_url || null, backUrl: card?.back_url || null,
                whatnotOrderId: o.order_id, whatnotOrderUrl: o.url, giveaway: o.kind === "giveaway", cancelled,
            };
        }),
    };
}

/** Bring one package in line with what Whatnot says. `s` is the shipment as Whatnot returned it. */
export async function saveShipment(s) {
    const { items, buyer } = await contents(s.id);
    const row = await db.queryOne(`SELECT id, items_json, fulfillment_status, whatnot FROM shop_orders WHERE whatnot_shipment_id = $1`, [s.id]);
    const live = items.filter((i) => !i.cancelled);
    const moved = Boolean(s.replacement_shipment_id) && !live.length;
    const status = GONE.includes(s.status) ? "shipped" : OPEN.includes(s.status) && live.length ? "unfulfilled" : "cancelled";
    // Nothing paid in it yet, or it was over before we ever saw it: nothing for anybody to pack.
    if (!row && (!live.length || status === "cancelled")) return null;
    const keep = items.length ? items : parse(row.items_json);
    const total = live.reduce((a, i) => a + i.lineTotalCents, 0);
    const info = {
        status: s.status, dropoffDue: s.dropoff_due, shipAfter: s.ship_after, url: s.url, updatedAt: s.updated_at, itemsAt: new Date().toISOString(),
        needs: (s.required_actions || []).map((a) => NEEDS[a] || a.replaceAll("_", " ")),
    };
    // A person's "ready" or "shipped" stands until Whatnot says something further along. Filed away once, when it's delivered
    // or its cards moved to another package; bringing it back by hand sticks.
    const file = (s.status === "delivered" && row?.whatnot?.status !== "delivered") || (moved && row?.whatnot?.status !== s.status);
    const saved = await db.queryOne(
        `INSERT INTO shop_orders (catalog_object_id, item_name, quantity, subtotal_cents, online_fee_cents, total_cents, shipping_cents, idempotency_key,
             items_json, fulfillment_mode, shipping_validation_status, customer_name, status, inventory_adjusted_at, whatnot_shipment_id, whatnot,
             fulfillment_status, tracking_number, shipping_carrier, shipping_service, created_at)
         VALUES ($1, $2, $3, $4, 0, $4, 0, $5, $6::jsonb, 'shipping', 'not_required', $7, 'completed', NOW(), $8, $9::jsonb, $10, $11, $12, $13, COALESCE($14::timestamptz, NOW()))
         ON CONFLICT (whatnot_shipment_id) WHERE whatnot_shipment_id IS NOT NULL DO UPDATE SET
             item_name = $2, quantity = $3, subtotal_cents = $4, total_cents = $4, items_json = $6::jsonb, customer_name = $7,
             whatnot = COALESCE(shop_orders.whatnot, '{}'::jsonb) || $9::jsonb,
             fulfillment_status = CASE WHEN $10 = 'unfulfilled' AND shop_orders.fulfillment_status IN ('ready', 'shipped') THEN shop_orders.fulfillment_status ELSE $10 END,
             fulfilled_at = CASE WHEN $10 = 'shipped' THEN COALESCE(shop_orders.fulfilled_at, NOW()) ELSE shop_orders.fulfilled_at END,
             cancellation_reason = CASE WHEN $10 = 'cancelled' THEN $15 ELSE NULL END,
             tracking_number = COALESCE($11, shop_orders.tracking_number), shipping_carrier = COALESCE($12, shop_orders.shipping_carrier),
             shipping_service = COALESCE($13, shop_orders.shipping_service),
             archived_at = CASE WHEN $16 THEN NOW() ELSE shop_orders.archived_at END, updated_at = NOW()
         RETURNING id, whatnot, fulfillment_status`,
        [keep[0]?.catalogObjectId || "WHATNOT", keep[0]?.name || "Whatnot package", Math.max(1, live.reduce((a, i) => a + i.quantity, 0)), total, `whatnot-${s.id}`,
            JSON.stringify(keep), s.recipient?.username || buyer || "Whatnot buyer", s.id, JSON.stringify(info), status,
            s.tracking?.tracking_code || null, s.tracking?.carrier || null, s.tracking?.service || null, s.created_at,
            moved ? "Whatnot moved these cards to another package" : "Cancelled on Whatnot", file]
    );
    // Somebody may already have packed it.
    const before = new Set(parse(row?.items_json).filter((i) => i.cancelled).map((i) => i.whatnotOrderId));
    const pulled = items.filter((i) => i.cancelled && !before.has(i.whatnotOrderId));
    if (row?.whatnot?.announced && pulled.length && row.fulfillment_status !== "shipped") {
        await push("Whatnot order cancelled", `Don't send ${pulled.map((i) => i.name.replace(/^CANCELLED, DON'T SEND: /, "")).join(", ")}`, saved.id);
    }
    return saved;
}

export const syncShipment = async (id) => saveShipment(await whatnot(`/shipments/${id}`));

async function push(title, body, orderId) {
    const { sendAdminPush } = await import("@/lib/push/send.js");
    await sendAdminPush({ title, body, route: "shopOrders", data: orderId ? { orderId } : {}, sound: { kind: "order" }, channels: ["full", "employee"] }).catch(() => {});
}

/** One alert for the whole show, once it has gone quiet. A ding per sale would go off on the phone that's streaming. */
async function announce() {
    const fresh = await db.query(
        `SELECT id, created_at, whatnot FROM shop_orders WHERE whatnot_shipment_id IS NOT NULL AND fulfillment_status = 'unfulfilled'
            AND archived_at IS NULL AND NOT COALESCE((whatnot->>'announced')::boolean, FALSE)`);
    const last = await db.queryOne(`SELECT MAX(placed_at) AS at FROM whatnot_order`);
    if (!fresh.length || Date.now() - Math.max(...fresh.map((r) => +new Date(r.created_at)), +new Date(last?.at || 0)) < 30 * 6e4) return;
    const claimed = await db.query(
        `UPDATE shop_orders SET whatnot = whatnot || '{"announced": true}'::jsonb
          WHERE id = ANY($1) AND NOT COALESCE((whatnot->>'announced')::boolean, FALSE) RETURNING id`, [fresh.map((r) => r.id)]);
    if (!claimed.length) return;
    const due = fresh.map((r) => day(r.whatnot?.dropoffDue)).filter(Boolean).sort()[0];
    const by = due ? `, first one due ${new Date(`${due}T12:00:00Z`).toLocaleDateString("en-US", { weekday: "long", month: "short", day: "numeric", timeZone: "UTC" })}` : "";
    await push("Whatnot packages to ship", `${claimed.length} package${claimed.length === 1 ? "" : "s"}${by}`, claimed.length === 1 ? claimed[0].id : null);
}

/** Every recent package. Its contents are read again when it changed, one of its orders changed, or every half hour while it's open. */
export async function syncShipments({ days = 21 } = {}) {
    const since = Date.now() - days * 864e5;
    const recent = (s) => !s?.created_at || Date.parse(s.created_at) >= since;
    const all = (await pages("/shipments", recent)).filter(recent);
    const rows = new Map((await db.query(`SELECT whatnot_shipment_id AS sid, whatnot, items_json FROM shop_orders WHERE whatnot_shipment_id = ANY($1)`, [all.map((s) => s.id)]))
        .map((r) => [r.sid, r]));
    const touched = new Map((await db.query(`SELECT order_id, updated_at FROM whatnot_order WHERE updated_at > NOW() - interval '2 days'`))
        .map((o) => [o.order_id, +new Date(o.updated_at)]));
    const due = all.filter((s) => {
        const r = rows.get(s.id);
        if (!r) return OPEN.includes(s.status) || GONE.includes(s.status);
        const at = Date.parse(r.whatnot?.itemsAt || 0);
        return r.whatnot?.status !== s.status || r.whatnot?.updatedAt !== s.updated_at || (OPEN.includes(s.status) && Date.now() - at > 30 * 6e4)
            || parse(r.items_json).some((i) => touched.get(i.whatnotOrderId) > at);
    });
    const errors = [];
    for (let i = 0; i < due.length; i += 4) {
        await Promise.all(due.slice(i, i + 4).map((s) => saveShipment(s).catch((e) => errors.push(`package ${s.id}: ${e.message}`))));
    }
    await announce();
    return { packages: all.length, read: due.length, errors };
}

const answer = (s) => ({
    status: s.status, labelUrl: s.documents?.label_url || null, slipUrl: s.documents?.bundled_url || null, url: s.url,
    // Whatnot hides the documents from a key without this permission, rather than refusing.
    note: s.status === "label_generated" && !s.documents ? "Whatnot has the label but isn't sharing it. Turn on read:customers for the key." : null,
});

/** The package right now, with label links that still work (Whatnot's last an hour). */
export async function packageNow(order) {
    const s = await whatnot(`/shipments/${order.whatnot_shipment_id}`);
    await saveShipment(s);
    return answer(s);
}

/** Somebody tapped "Make the label". ⚠️ This is Whatnot buying the postage: never call it from a job. */
export async function makeLabel(order) {
    const id = order.whatnot_shipment_id;
    const now = await whatnot(`/shipments/${id}`);
    if (now.status !== "created") { await saveShipment(now); return answer(now); }
    const claimed = await db.queryOne(
        `UPDATE shop_orders SET whatnot = whatnot || jsonb_build_object('labelAskedAt', NOW()) WHERE id = $1
            AND COALESCE((whatnot->>'labelAskedAt')::timestamptz, 'epoch') < NOW() - interval '2 minutes' RETURNING id`, [order.id]);
    if (!claimed) throw new WhatnotError("Whatnot is already making it. Give it a minute.", 409);
    try {
        await whatnot(`/shipments/${id}/generate_label`, { method: "POST" });
    } catch (e) {
        if (e.status && e.status < 500) await db.query(`UPDATE shop_orders SET whatnot = whatnot - 'labelAskedAt' WHERE id = $1`, [order.id]);
        throw e;
    }
    for (let i = 0; i < 8; i++) {
        await new Promise((r) => setTimeout(r, 2000));
        const s = await whatnot(`/shipments/${id}`);
        if (s.status !== "created") { await saveShipment(s); return answer(s); }
    }
    return { status: "created", labelUrl: null, slipUrl: null, url: now.url, note: "Whatnot is still making the label. Try Print in a minute. If it never comes, open it on Whatnot to see why." };
}

const REASONS = ["item_damaged", "item_missing", "item_sold", "other"];
/** Somebody tapped "Cancel this card": Whatnot refunds the buyer. A card that's damaged, missing or sold doesn't go back in stock. */
export async function cancelOrder(order, orderId, reason) {
    if (!REASONS.includes(reason)) throw new WhatnotError("Pick a reason.", 400);
    if (!parse(order.items_json).some((i) => i.whatnotOrderId === orderId && !i.cancelled)) throw new WhatnotError("That card isn't in this package.", 400);
    await db.query(`UPDATE whatnot_order SET cancel_reason = $2 WHERE order_id = $1`, [orderId, reason]);
    try {
        await whatnot(`/orders/${orderId}/cancel`, { method: "POST", body: { reason } });
    } catch (e) {
        if (e.status && e.status < 500) await db.query(`UPDATE whatnot_order SET cancel_reason = NULL WHERE order_id = $1`, [orderId]);
        throw e;
    }
    // Cancelled there. Anything that trips from here on is finished by the 5-minute check.
    await syncOrder(orderId).catch(() => {});
    await syncShipment(order.whatnot_shipment_id).catch(() => {});
}
