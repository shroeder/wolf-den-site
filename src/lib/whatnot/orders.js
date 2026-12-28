import "server-only";

import { refundSquarePayment, squareFetch } from "@/lib/consignment/square";
import { db } from "@/lib/db";
import { leaveShow, returnToSquare } from "@/lib/whatnot/cards.js";
import { keyAccess, whatnot } from "@/lib/whatnot/client.js";
import { estimateFee, orderMoney, splitCents } from "@/lib/whatnot/money.js";

// ── A WHATNOT SALE, IN SQUARE ────────────────────────────────────────────────────────────────────────────────
// Every report reads Square orders, so each paid Whatnot order becomes one, paid with an EXTERNAL "Whatnot" tender like
// a TCGplayer sale (tcgplayer/square-order.js). Only the cards' price is ours: the buyer's shipping and sales tax go to
// Whatnot, which sends the tax in itself, so neither is rung up.
//
// ⚠️ STOCK. The copy left Square's count when it went into the show (cards.js). Paying an order with a catalog line makes
// Square take another, so that one is added back, once.
//
// ⚠️ TWO WAYS IN, ONE RESULT. The webhook and the 5-minute check both end in settle(). It always works from what Whatnot
// says NOW, not from the event, so repeats and out-of-order events change nothing; every Square call has a fixed key.

const LOCATION_ID = process.env.NEXT_PUBLIC_SQUARE_LOCATION_ID || "L8WYW1RYVANBQ";
const PAID = ["pending_fulfillment", "completed"];
const DEAD = ["cancelled", "failed"];
const LEFT_US = ["dropped_off", "in_transit", "delivered", "failed", "cancelled_tracking_stuck", "cancelled_not_shipped_with_dropoff"];

const post = (path, body) => squareFetch(path, { method: "POST", body: JSON.stringify(body) });
const set = (id, sets, values = []) =>
    db.query(`UPDATE whatnot_order SET ${sets}, updated_at = NOW() WHERE order_id = $1`, [id, ...values]);

async function pages(path, keepGoing = () => true) {
    const out = [];
    let cursor = null;
    do {
        const page = await whatnot(`${path}?limit=50${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ""}`);
        out.push(...(page.data || []));
        cursor = page.next_cursor;
    } while (cursor && keepGoing(out[out.length - 1]));
    return out;
}

async function readLines(orderId, itemCents) {
    const items = await pages(`/orders/${orderId}/items`);
    const cards = await db.query(`SELECT id::int AS id, variation_id, name, whatnot_product_id FROM whatnot_card WHERE whatnot_product_id = ANY($1)`,
        [items.map((i) => i.product_id).filter(Boolean)]);
    const split = splitCents(itemCents, items.map((i) => Number(i.unit_price?.amount || 0) * i.quantity));
    return items.map((i, n) => {
        const card = cards.find((c) => c.whatnot_product_id === i.product_id);
        return {
            itemId: i.id, cardId: card?.id || null, variationId: card?.variation_id || null,
            name: card?.name || i.purchased_item?.title || "Whatnot item", qty: i.quantity, cents: split[n], shipmentId: i.shipment_id,
        };
    });
}

async function save(o) {
    const m = orderMoney(o.amounts);
    const known = await db.queryOne(`SELECT lines FROM whatnot_order WHERE order_id = $1`, [o.id]);
    const lines = known?.lines?.length ? known.lines : await readLines(o.id, m.item);
    await db.query(
        `INSERT INTO whatnot_order (order_id, status, kind, show_id, buyer, url, item_cents, shipping_cents, tax_cents, total_cents,
                                    fee_cents, lines, placed_at, whatnot_updated_at)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12::jsonb, $13, $14)
         ON CONFLICT (order_id) DO UPDATE SET status = $2, buyer = COALESCE($5, whatnot_order.buyer), url = $6,
             lines = COALESCE(whatnot_order.lines, $12::jsonb), whatnot_updated_at = $14, updated_at = NOW()
           WHERE whatnot_order.whatnot_updated_at IS NULL OR $14::timestamptz IS NULL OR whatnot_order.whatnot_updated_at <= $14::timestamptz`,
        [o.id, o.status, o.transaction_type, o.show_id, o.buyer?.username || null, o.url, m.item, m.shipping, m.tax, m.total,
            estimateFee(m), JSON.stringify(lines), o.created_at, o.updated_at]
    );
}

async function ringUp(o) {
    let orderId = o.square_order_id;
    if (!orderId) {
        const { order } = await post("/v2/orders", {
            idempotency_key: `wn-order-${o.order_id}`,
            order: {
                location_id: LOCATION_ID, reference_id: `whatnot-${o.order_id}`.slice(0, 40), source: { name: "Whatnot" },
                line_items: o.lines.map((l) => ({
                    quantity: "1", base_price_money: { amount: l.cents, currency: "USD" }, note: `Whatnot${l.qty > 1 ? ` x${l.qty}` : ""}`,
                    ...(l.variationId ? { catalog_object_id: l.variationId } : { name: `${l.name} (Whatnot)`.slice(0, 500) }),
                })),
            },
        });
        orderId = order.id;
        await set(o.order_id, "square_order_id = $2", [orderId]);
        if (Number(order.total_money?.amount) !== o.item_cents) {
            throw new Error(`Square made it ${order.total_money?.amount} cents, Whatnot says ${o.item_cents}. Not paid.`);
        }
    }
    const { payment } = await post("/v2/payments", {
        idempotency_key: `wn-pay-${o.order_id}`, source_id: "EXTERNAL",
        // The reports, here and on the phone, read an outside marketplace's cut from source_fee_money.
        external_details: { type: "OTHER", source: "Whatnot", source_fee_money: { amount: o.fee_cents, currency: "USD" } },
        amount_money: { amount: o.item_cents, currency: "USD" }, order_id: orderId, location_id: LOCATION_ID,
        reference_id: `whatnot-${o.order_id}`.slice(0, 40), autocomplete: true, note: `Whatnot order ${o.order_id}`,
    });
    await set(o.order_id, "square_payment_id = $2", [payment.id]);
}

/** Undo the copy Square took for the sale: it already left when the card went into the show. */
async function undoDecrement(o) {
    const ids = o.lines.map((l) => l.variationId).filter(Boolean);
    if (ids.length) {
        // The same time on every try, or Square refuses the repeated key.
        const { at } = await db.queryOne(
            `UPDATE whatnot_order SET stock_at = COALESCE(stock_at, NOW()) WHERE order_id = $1 RETURNING stock_at AS at`, [o.order_id]);
        await post("/v2/inventory/changes/batch-create", {
            idempotency_key: `wn-sold-${o.order_id}`,
            changes: ids.map((id) => ({
                type: "ADJUSTMENT",
                adjustment: {
                    catalog_object_id: id, location_id: LOCATION_ID, from_state: "NONE", to_state: "IN_STOCK",
                    quantity: "1", occurred_at: new Date(at).toISOString(),
                },
            })),
        });
    }
    await set(o.order_id, "stock_done = TRUE");
}

async function sold(o) {
    // Giveaways and anything else at $0 have no sale to ring up. The card is still gone.
    if (o.item_cents > 0) {
        if (!o.square_payment_id) await ringUp(o);
        if (!o.stock_done) await undoDecrement(o);
    }
    await db.query(`UPDATE whatnot_card SET status = 'sold', sold_order_id = $1, updated_at = NOW() WHERE id = ANY($2) AND status = 'live'`,
        [o.order_id, o.lines.map((l) => l.cardId).filter(Boolean)]);
}

async function undone(o) {
    if (o.square_payment_id && !o.square_refund_id) {
        // Whatnot already gave the buyer their money back; this is Square's record of it. No money moves here.
        const r = await refundSquarePayment({
            paymentId: o.square_payment_id, amountCents: o.item_cents,
            reason: `Whatnot order ${o.order_id} ${o.status}`, idempotencyKey: `wn-refund-${o.order_id}`,
        });
        await set(o.order_id, "square_refund_id = $2", [r?.id || "done"]);
    }
    // Only cards this order had sold. One whose payment never went through is still in the show, and stays there.
    const cards = await db.query(`SELECT * FROM whatnot_card WHERE sold_order_id = $1 AND status = 'sold'`, [o.order_id]);
    for (const card of cards) {
        const shipmentId = (await whatnot(`/orders/${o.order_id}/items?limit=50`)).data
            ?.find((i) => i.product_id === card.whatnot_product_id)?.shipment_id || o.lines.find((l) => l.cardId === Number(card.id))?.shipmentId;
        const shipment = shipmentId ? await whatnot(`/shipments/${shipmentId}`) : null;
        if (shipment && LEFT_US.includes(shipment.status)) {
            await db.query(`UPDATE whatnot_card SET last_error = $2, updated_at = NOW() WHERE id = $1`,
                [card.id, "Cancelled after it shipped. If it comes back, add it to stock by hand."]);
            continue;
        }
        // Off Whatnot first: back on our shelf while still for sale there is how a card sells twice.
        await leaveShow(card);
        const claimed = await db.queryOne(
            `UPDATE whatnot_card SET status = 'ready', show_id = NULL, sold_order_id = NULL, updated_at = NOW()
              WHERE id = $1 AND status = 'sold' RETURNING id`, [card.id]);
        if (claimed && card.stock_out) await returnToSquare(card);
    }
}

/** Carry out what the order's current status means. Safe to call any number of times. */
async function settle(orderId) {
    const o = await db.queryOne(
        `UPDATE whatnot_order SET working_until = NOW() + interval '2 minutes'
          WHERE order_id = $1 AND settled_status IS DISTINCT FROM status AND (working_until IS NULL OR working_until < NOW()) RETURNING *`, [orderId]);
    if (!o) return "nothing to do";
    try {
        if (PAID.includes(o.status)) await sold(o);
        else if (DEAD.includes(o.status)) await undone(o);
        await set(orderId, "settled_status = $2, error = NULL, working_until = NULL", [o.status]);
        return o.status;
    } catch (e) {
        await set(orderId, "error = $2, working_until = NULL", [String(e?.message || e).slice(0, 500)]);
        throw e;
    }
}

export async function syncOrder(orderId) {
    await save(await whatnot(`/orders/${orderId}`));
    return settle(orderId);
}

/** Everything placed in the last `days`, then anything still unfinished. What a missed webhook falls back on. */
export async function syncOrders({ days = 21 } = {}) {
    const since = Date.now() - days * 864e5;
    const recent = (o) => !o?.created_at || Date.parse(o.created_at) >= since;
    const orders = (await pages("/orders", recent)).filter(recent);
    const errors = [];
    const known = new Map((await db.query(`SELECT order_id, status FROM whatnot_order WHERE order_id = ANY($1)`, [orders.map((o) => o.id)]))
        .map((r) => [r.order_id, r.status]));
    for (const o of orders) {
        if (known.get(o.id) !== o.status) await save(o).catch((e) => errors.push(`${o.id}: ${e.message}`));
    }
    const open = await db.query(`SELECT order_id FROM whatnot_order WHERE settled_status IS DISTINCT FROM status ORDER BY placed_at`);
    for (const { order_id } of open) await settle(order_id).catch((e) => errors.push(`${order_id}: ${e.message}`));
    return { orders: orders.length, settled: open.length - errors.length, errors };
}

/** The 5-minute job: sync, and keep a note of how it went and what the key may read. */
export async function runSync() {
    const last = await db.queryOne(`SELECT access, access_at FROM whatnot_sync WHERE id = 1`);
    const stale = !last?.access || Object.values(last.access).some((v) => v !== "ok") || Date.now() - new Date(last.access_at) > 36e5;
    const access = stale ? await keyAccess() : last.access;
    const result = access.orders === "ok" ? await syncOrders().catch((e) => ({ errors: [e.message] })) : { errors: [`orders: ${access.orders}`] };
    await db.query(
        `INSERT INTO whatnot_sync (id, ran_at, result, access, access_at) VALUES (1, NOW(), $1::jsonb, $2::jsonb, NOW())
         ON CONFLICT (id) DO UPDATE SET ran_at = NOW(), result = $1::jsonb, access = $2::jsonb,
             access_at = CASE WHEN $3 THEN NOW() ELSE whatnot_sync.access_at END`,
        [JSON.stringify(result), JSON.stringify(access), stale]
    );
    return { result, access };
}
