import "server-only";

import { db } from "@/lib/db";
import { buildParcel } from "@/lib/shipping/easypost";
import { envelopeLabelUrl } from "@/lib/shipping/envelope-label.js";
import { whatnotForApp } from "@/lib/whatnot/shipments.js";
import { SHIPPING_BOXES, shippingServiceByEasyPostName, shippingServiceFor } from "@/lib/shipping/own-shipping";

function parseItemsJson(itemsJson) {
    try {
        return Array.isArray(itemsJson) ? itemsJson : JSON.parse(itemsJson || "[]");
    } catch {
        return [];
    }
}

// Camel-cased, client-safe shape for the admin order views (web page + phone app share this so
// their order data can never drift apart).
export function serializeShopOrderForAdmin(o) {
    return {
        id: o.id,
        createdAt: o.created_at ? new Date(o.created_at).toISOString() : null,
        status: o.status,
        fulfillmentStatus: o.fulfillment_status || "unfulfilled",
        fulfillmentMode: o.fulfillment_mode,
        trackingNumber: o.tracking_number || "",
        totalCents: o.total_cents,
        subtotalCents: o.subtotal_cents,
        taxCents: o.tax_cents ?? null,
        shippingCents: o.shipping_cents ?? null,
        onlineFeeCents: o.online_fee_cents,
        shippingCarrier: o.shipping_carrier || null,
        shippingService: o.shipping_service || null,
        shippingLabelUrl: o.shipping_label_url || null,
        hasShipment: Boolean(o.easypost_shipment_id && o.easypost_rate_id),
        // Any shipped order can have its label bought now: the shipment is created at the scale if checkout
        // did not make one. The estimate prefills the weight box; the service is what the buyer paid for.
        // A TCGplayer order has no address here (it is on TCGplayer's packing slip), so no label can be bought.
        // ⚠️ AND A TCGPLAYER ORDER UNDER $49.99 GETS NO LABEL AT ALL: it goes in a stamped envelope. Luke,
        // 2026-12-17: "we don't want to accidentally spend more money than we need to." The label route refuses too.
        canBuyLabel: o.fulfillment_mode === "shipping" && !o.whatnot_shipment_id && !(o.tcg_order_number && !o.shipping_address_line1)
            && !(o.tcg_order_number && !tcgTrackingRequired(o)),
        // An envelope order the post office sent back: a label can still be bought, on purpose, with one more
        // tap ("Buy a label anyway"). Archived or not — the reprint/rebuy has to work after the fact.
        canForceLabel: o.fulfillment_mode === "shipping" && Boolean(o.tcg_order_number && o.shipping_address_line1)
            && !tcgTrackingRequired(o),
        cardCount: orderCardCount(o),
        // Set only on a Whatnot package (src/lib/whatnot/shipments.js): the app draws its own card for it.
        whatnot: whatnotForApp(o),
        // Set only on a TCGplayer sale (src/lib/tcgplayer/ship-queue.js): the app shows its order number, the
        // ship-by date and an "Open on TCGplayer" button, and hides Cancel & refund (that happens on TCGplayer).
        tcgOrderNumber: o.tcg_order_number || null,
        // ⚠️ TCGPLAYER REQUIRES TRACKING AT $49.99 AND UP: its ship-without-tracking call answers 400 and the
        // order can never be marked shipped, so it is never paid. 2026-12-17: Morpeko and Khan went out in stamped
        // envelopes and had to be fetched back from the post office. Such an order ships on a bought label only.
        tcgTrackingRequired: tcgTrackingRequired(o),
        // A stamped envelope instead of a bought label: one 4x6 sticker with both addresses (envelope-label.js).
        // Null when the order splits: an app from before the split would print one sticker for all of it.
        envelopeLabelUrl: envelopeOk(o) && orderEnvelopes(o).length === 1 ? envelopeLabelUrl(o.id) : null,
        // One entry per envelope: its sticker and the cards that go in it.
        envelopes: envelopeOk(o)
            ? orderEnvelopes(o).map((cards, i, all) => ({ url: envelopeLabelUrl(o.id, i + 1, all.length), cards }))
            : [],
        tcgShipBy: o.tcg_ship_by ? new Date(o.tcg_ship_by).toISOString().slice(0, 10) : null,
        tcgOrderUrl: o.tcg_order_number
            ? `https://sellerportal.tcgplayer.com/orders/${encodeURIComponent(o.tcg_order_number)}`
            : null,
        // The shop boxes staff pick from at the scale (see SHIPPING_BOXES).
        shippingBoxes: o.fulfillment_mode === "shipping" && !o.whatnot_shipment_id ? SHIPPING_BOXES.map((b) => ({ id: b.id, name: b.name })) : [],
        estimatedWeightOz: o.fulfillment_mode === "shipping" ? buildParcel(parseItemsJson(o.items_json)).weight : null,
        paidServiceName: o.fulfillment_mode === "shipping"
            ? (shippingServiceByEasyPostName(o.shipping_service) || (o.easypost_rate_id ? null : shippingServiceFor(null)))?.name || null
            : null,
        // ⚠️ A VAULT ORDER IS PICKED FROM THE VAULT BOX, NOT OFF THE SHELF. The orders screen needs to know
        //    so it can show a pull list rather than a picking list — the line items are cards somebody
        //    already owns, at zero price, and treating them like merchandise would have staff looking for
        //    stock that is deliberately not in stock.
        vaultOrder: Boolean(o.vault_order),
        // What was charged for insurance, so the label purchase buys the cover the member paid for.
        insuranceCents: o.insurance_cents ?? 0,
        customerName: o.customer_name || o.shipping_name || null,
        customerEmail: o.customer_email || o.shipping_email || null,
        squareCustomerId: o.square_customer_id || null,
        cancellationReason: o.cancellation_reason || null,
        refundAmountCents: o.refund_amount_cents ?? null,
        cancellationRequested: Boolean(o.cancellation_requested_at) && o.fulfillment_status !== "cancelled",
        cancellationRequestReason: o.cancellation_request_reason || null,
        archivedAt: o.archived_at ? new Date(o.archived_at).toISOString() : null,
        items: parseItemsJson(o.items_json),
        shipping: {
            name: o.shipping_name,
            email: o.shipping_email,
            phone: o.shipping_phone,
            addressLine1: o.shipping_address_line1,
            addressLine2: o.shipping_address_line2,
            city: o.shipping_city,
            state: o.shipping_state,
            postalCode: o.shipping_postal_code,
        },
        receiptUrl: o.receipt_url,
    };
}

function toNullableText(value) {
    if (value === null || value === undefined) {
        return null;
    }

    const normalized = String(value).trim();

    return normalized || null;
}

/** The cards still going out, one name per copy: a refunded line, or the refunded copies of one, isn't shipped. */
function cardsToShip(o) {
    return parseItemsJson(o?.items_json).flatMap((it) => {
        if (it?.outOfStock) return [];
        const left = Math.max(1, Number(it?.quantity) || 1) - (Number(it?.shortQuantity) || 0);
        return Array(Math.max(0, left)).fill(it?.name || it?.itemName || "Card");
    });
}

/** How many cards an order still ships. */
export function orderCardCount(o) {
    return cardsToShip(o).length;
}

// 3 cards in one envelope was refused by the post office as too heavy for a stamp (Luke, 2026-12-18).
const CARDS_PER_ENVELOPE = 2;

/**
 * The order's cards, split into stamped envelopes. Luke, 2026-12-26: "instead of assuming bubble, we can ship as a
 * few envelopes". Only a TCGplayer order splits: it is all singles, and a website order may be a box.
 */
export function orderEnvelopes(o) {
    const cards = cardsToShip(o);
    if (!o?.tcg_order_number || cards.length <= CARDS_PER_ENVELOPE) return [cards];
    const out = [];
    for (let i = 0; i < cards.length; i += CARDS_PER_ENVELOPE) out.push(cards.slice(i, i + CARDS_PER_ENVELOPE));
    return out;
}

function envelopeOk(o) {
    return o.fulfillment_mode === "shipping" && Boolean(o.shipping_address_line1) && !tcgTrackingRequired(o);
}

/**
 * A TCGplayer order that ships on a BOUGHT LABEL in a bubble mailer, never in stamped envelopes: $49.99 or more,
 * because TCGplayer won't accept it as shipped without tracking. How many cards it is doesn't matter; under that
 * it goes in as many envelopes as it needs (orderEnvelopes).
 */
export function tcgTrackingRequired(o) {
    return Boolean(o?.tcg_order_number) && Number(o?.total_cents || 0) >= 4999;
}

export async function createPendingShopOrder({
    catalogObjectId,
    itemName,
    quantity,
    subtotalCents,
    onlineFeeCents,
    taxCents = 0,
    shippingCents = 0,
    insuranceCents = 0,
    totalCents,
    idempotencyKey,
    cartId,
    items,
    fulfillmentMode,
    shipping,
    shippingValidationStatus,
    easyPostShipmentId = null,
    easyPostRateId = null,
    shippingCarrier = null,
    shippingService = null,
    customerId = null,
    customerEmail = null,
    customerName = null,
    squareCustomerId = null,
    // The caller's IP, for the per-customer purchase limit. Null everywhere a limit is not in play.
    orderIp = null,
}) {
    return db.queryOne(
        `INSERT INTO shop_orders (
            catalog_object_id,
            item_name,
            quantity,
            subtotal_cents,
            online_fee_cents,
            total_cents,
            idempotency_key,
            cart_id,
            items_json,
            fulfillment_mode,
            shipping_name,
            shipping_email,
            shipping_phone,
            shipping_address_line1,
            shipping_address_line2,
            shipping_city,
            shipping_state,
            shipping_postal_code,
            shipping_country,
            shipping_validation_status,
            tax_cents,
            shipping_cents,
            insurance_cents,
            easypost_shipment_id,
            easypost_rate_id,
            shipping_carrier,
            shipping_service,
            customer_id,
            customer_email,
            customer_name,
            square_customer_id,
            order_ip,
            status
        ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9::jsonb, $10, $11, $12, $13, $14, $15, $16, $17, $18, $19, $20, $21, $22, $23, $24, $25, $26, $27, $28, $29, $30, $31, $32, 'pending')
        RETURNING *`,
        [
            catalogObjectId,
            itemName,
            quantity,
            subtotalCents,
            onlineFeeCents,
            totalCents,
            idempotencyKey,
            toNullableText(cartId),
            JSON.stringify(items || []),
            toNullableText(fulfillmentMode) || "shipping",
            toNullableText(shipping?.name),
            toNullableText(shipping?.email),
            toNullableText(shipping?.phone),
            toNullableText(shipping?.addressLine1),
            toNullableText(shipping?.addressLine2),
            toNullableText(shipping?.city),
            toNullableText(shipping?.state),
            toNullableText(shipping?.postalCode),
            toNullableText(shipping?.country),
            toNullableText(shippingValidationStatus) || "pending",
            Math.max(0, Math.round(Number(taxCents) || 0)),
            Math.max(0, Math.round(Number(shippingCents) || 0)),
            Math.max(0, Math.round(Number(insuranceCents) || 0)),
            toNullableText(easyPostShipmentId),
            toNullableText(easyPostRateId),
            toNullableText(shippingCarrier),
            toNullableText(shippingService),
            toNullableText(customerId),
            toNullableText(customerEmail),
            toNullableText(customerName),
            toNullableText(squareCustomerId),
            toNullableText(orderIp),
        ]
    );
}

// Store the bought EasyPost label + tracking on the order and mark it shipped.
/** Record the EasyPost shipment created at ship time, BEFORE anything is bought, so a retry finds it. */
export async function setShopOrderShipment(orderId, { shipmentId, rateId }) {
    return db.queryOne(
        `UPDATE shop_orders
         SET easypost_shipment_id = $2, easypost_rate_id = $3, updated_at = NOW()
         WHERE id = $1
         RETURNING *`,
        [orderId, toNullableText(shipmentId), toNullableText(rateId)]
    );
}

// ── A TCGPLAYER ORDER WAS JUST MARKED SHIPPED ────────────────────────────────────────────────────────────────
// ⚠️ TWO WAYS IN, ONE STEP. An order becomes "shipped" by hand (setShopOrderFulfillment) or by buying its label
// (setShopOrderShippingLabel). The TCGplayer side was first wired into the hand path only, so buying a label —
// the way Luke actually ships — would have shipped the order here and told TCGplayer nothing.
async function syncTcgShipment(row, { status, tracking }) {
    if (!row?.tcg_order_number) return;
    // Tell TCGplayer, through the driver queue. Keyed on the tracking number too, so adding a number after the
    // order was first marked shipped still goes through.
    if (row.fulfillment_status === "shipped" && (status === "shipped" || tracking)) {
        const { enqueueTcgTask } = await import("@/lib/tcgplayer/tasks.js");
        await enqueueTcgTask(
            "mark_shipped",
            { order: row.tcg_order_number, tracking: row.tracking_number || null, carrier: row.shipping_carrier || null },
            `ship:${row.tcg_order_number}:${row.tracking_number || "none"}`
        ).catch(() => {});
    }
    // Keep the TCGplayer sale's own record in step, so "what still needs shipping" has one answer.
    if (status) {
        await db.query(
            `UPDATE tcg_sale SET shipped_at = CASE WHEN $2 = 'shipped' THEN COALESCE(shipped_at, NOW()) ELSE NULL END
              WHERE order_number = $1`,
            [row.tcg_order_number, status]
        ).catch(() => {});
    }
}

// ── DONE ORDERS FILE THEMSELVES ──────────────────────────────────────────────────────────────────────────────
// Luke, 2026-12-30: website orders and store pickups archive when they're marked shipped or picked up. Only on the
// CHANGE, so one restored by hand stays restored; and one put back to unfulfilled or ready comes back to the list.
// TCGplayer orders (driver-api.js, once TCGplayer shows it shipped) and Whatnot ones (shipments.js, on delivery)
// have their own rule. `next` is SQL for the new status; the bare columns are the row's values before the update.
const archivedAtFor = (next) => `CASE
                 WHEN ${next} IN ('shipped', 'picked_up') AND fulfillment_status IS DISTINCT FROM ${next}
                      AND tcg_order_number IS NULL AND whatnot_shipment_id IS NULL THEN NOW()
                 WHEN ${next} IN ('unfulfilled', 'ready') AND fulfillment_status IN ('shipped', 'picked_up') THEN NULL
                 ELSE archived_at END`;

export async function setShopOrderShippingLabel(orderId, { labelUrl, trackingNumber, carrier, service }) {
    return db.queryOne(
        `UPDATE shop_orders
         SET shipping_label_url = COALESCE($2, shipping_label_url),
             tracking_number = COALESCE($3, tracking_number),
             shipping_carrier = COALESCE($4, shipping_carrier),
             shipping_service = COALESCE($5, shipping_service),
             fulfillment_status = 'shipped',
             fulfilled_at = COALESCE(fulfilled_at, NOW()),
             archived_at = ${archivedAtFor("'shipped'")},
             updated_at = NOW()
         WHERE id = $1
         RETURNING *`,
        [
            orderId,
            toNullableText(labelUrl),
            toNullableText(trackingNumber),
            toNullableText(carrier),
            toNullableText(service),
        ]
    ).then(async (row) => {
        await syncTcgShipment(row, { status: "shipped", tracking: trackingNumber });
        return row;
    });
}

export async function updateShopOrderPaymentResult(orderId, {
    status,
    squarePaymentId,
    squareStatus,
    receiptUrl,
    paymentErrorCode,
    paymentErrorMessage,
}) {
    return db.queryOne(
        `UPDATE shop_orders
         SET status = $2,
             square_payment_id = COALESCE($3, square_payment_id),
             square_status = COALESCE($4, square_status),
             receipt_url = COALESCE($5, receipt_url),
             payment_error_code = $6,
             payment_error_message = $7,
             updated_at = NOW(),
             completed_at = CASE WHEN $2 = 'completed' THEN NOW() ELSE completed_at END
         WHERE id = $1
         RETURNING *`,
        [
            orderId,
            status,
            toNullableText(squarePaymentId),
            toNullableText(squareStatus),
            toNullableText(receiptUrl),
            toNullableText(paymentErrorCode),
            toNullableText(paymentErrorMessage),
        ]
    );
}

export async function getShopOrderById(orderId) {
    return db.queryOne(
        `SELECT *
         FROM shop_orders
         WHERE id = $1`,
        [orderId]
    );
}

// A customer's own orders (newest first) for their "My Orders" page. Camel-cased + safe to expose.
export async function listCustomerOrders(customerId, { limit = 50, email = null } = {}) {
    if (!customerId) {
        return [];
    }
    const cappedLimit = Math.min(Number(limit) || 50, 200);
    const normalizedEmail = email ? String(email).trim().toLowerCase() : null;
    // Their account's orders PLUS any guest orders placed with the same (account-verified) email that
    // never got linked — so the full history shows, cancelled/refunded included (fulfillment_status
    // varies but status stays 'completed'). The email match is limited to unlinked guest orders so it
    // can't surface another logged-in customer's orders.
    const rows = await db.query(
        `SELECT * FROM shop_orders
         WHERE status = 'completed'
           AND (customer_id = $1
                OR ($2::text IS NOT NULL AND customer_id IS NULL AND lower(customer_email) = $2))
         ORDER BY created_at DESC
         LIMIT $3`,
        [customerId, normalizedEmail, cappedLimit]
    );
    return rows.map(serializeShopOrderForCustomer);
}

// Customer-facing order shape — what the buyer is allowed to see about their own order.
export function serializeShopOrderForCustomer(o) {
    return {
        id: o.id,
        createdAt: o.created_at ? new Date(o.created_at).toISOString() : null,
        fulfillmentMode: o.fulfillment_mode,
        fulfillmentStatus: o.fulfillment_status || "unfulfilled",
        totalCents: o.total_cents,
        subtotalCents: o.subtotal_cents,
        taxCents: o.tax_cents ?? null,
        shippingCents: o.shipping_cents ?? null,
        onlineFeeCents: o.online_fee_cents,
        trackingNumber: o.tracking_number || null,
        shippingCarrier: o.shipping_carrier || null,
        shippingService: o.shipping_service || null,
        receiptUrl: o.receipt_url || null,
        cancellationReason: o.cancellation_reason || null,
        refundAmountCents: o.refund_amount_cents ?? null,
        cancellationRequestedAt: o.cancellation_requested_at ? new Date(o.cancellation_requested_at).toISOString() : null,
        cancellationRequestReason: o.cancellation_request_reason || null,
        items: parseItemsJson(o.items_json),
    };
}

// One order that belongs to a specific customer (ownership-checked) — for the request-cancel action.
export async function getCustomerOrderById(orderId, customerId) {
    if (!orderId || !customerId) {
        return null;
    }
    return db.queryOne(
        `SELECT * FROM shop_orders WHERE id = $1 AND customer_id = $2`,
        [orderId, customerId]
    );
}

// Admin: recent orders for the order-management view. Defaults to paid orders (the actionable ones).
/**
 * Orders for the admin and employee apps.
 *
 * ⚠️ ARCHIVED ARE EXCLUDED BY DEFAULT, which is the entire point of the feature: a list that only ever
 * grows buries the three orders that need working today under every order the shop has ever taken. Pass
 * archived: true to see the filed ones, or "all" when you genuinely want both.
 */
export async function listShopOrders({ limit = 100, paymentStatus = "completed", fulfillmentStatus = null, archived = false } = {}) {
    const params = [];
    const filters = [];
    if (archived !== "all") {
        filters.push(archived ? "archived_at IS NOT NULL" : "archived_at IS NULL");
    }
    if (paymentStatus && paymentStatus !== "all") {
        params.push(paymentStatus);
        filters.push(`status = $${params.length}`);
    }
    if (fulfillmentStatus && fulfillmentStatus !== "all") {
        params.push(fulfillmentStatus);
        filters.push(`fulfillment_status = $${params.length}`);
    }
    const where = filters.length ? `WHERE ${filters.join(" AND ")}` : "";
    // The Archived tab asks for 200, which is under two weeks of orders. An envelope that came back in the mail after
    // that was nowhere to be found (Luke and Eric, 2026-12-29), so the filed ones go back much further.
    params.push(archived === true ? 1000 : Math.min(Number(limit) || 100, 500));
    return db.query(
        `SELECT * FROM shop_orders ${where} ORDER BY created_at DESC LIMIT $${params.length}`,
        params
    );
}

/**
 * File an order away, or bring it back.
 *
 * ⚠️ ALLOWED ON ANY ORDER, INCLUDING AN UNFULFILLED ONE. It is tempting to refuse that, but the shop
 * has real reasons to clear a row the system still thinks is open — a duplicate, a test, an order settled
 * at the counter. Hiding work is a risk the owner is allowed to take; losing it is not, which is why nothing
 * is deleted and the Archived tab always shows exactly what was filed.
 */
export async function setShopOrderArchived(orderId, archived) {
    return db.queryOne(
        `UPDATE shop_orders SET archived_at = ${archived ? "NOW()" : "NULL"}, updated_at = NOW()
          WHERE id = $1 RETURNING *`,
        [orderId],
    );
}

// Admin: record a cancellation + refund on an order. Sets fulfillment_status=cancelled and stores
// the reason (shown to the customer) + Square refund details.
export async function setShopOrderCancelled(orderId, { reason, refundId = null, refundAmountCents = null }) {
    return db.queryOne(
        `UPDATE shop_orders
         SET fulfillment_status = 'cancelled',
             cancellation_reason = $2,
             refund_id = COALESCE($3, refund_id),
             refund_amount_cents = COALESCE($4, refund_amount_cents),
             refunded_at = CASE WHEN $3 IS NOT NULL THEN NOW() ELSE refunded_at END,
             updated_at = NOW()
         WHERE id = $1
         RETURNING *`,
        [
            orderId,
            toNullableText(reason),
            toNullableText(refundId),
            refundAmountCents == null ? null : Math.max(0, Math.round(Number(refundAmountCents) || 0)),
        ]
    );
}

// Admin: update fulfillment (mark ready/shipped/picked up/cancelled) + optional tracking number.
export async function setShopOrderFulfillment(orderId, { fulfillmentStatus, trackingNumber, carrier = null }) {
    return db.queryOne(
        `UPDATE shop_orders
         SET fulfillment_status = COALESCE($2, fulfillment_status),
             tracking_number = COALESCE($3, tracking_number),
             -- ⚠️ THE CARRIER THAT ACTUALLY CARRIED IT, which is not always the one quoted at checkout.
             -- shipping_carrier is written when the customer picks a rate, long before anything is posted,
             -- so an order quoted UPS and then walked to the post office had a UPS carrier against a USPS
             -- number. Overwritten only when the caller is sure (see the PATCH route).
             shipping_carrier = COALESCE($4, shipping_carrier),
             fulfilled_at = CASE WHEN $2 IN ('shipped', 'picked_up') THEN NOW() ELSE fulfilled_at END,
             archived_at = ${archivedAtFor("$2")},
             updated_at = NOW()
         WHERE id = $1
         RETURNING *`,
        [orderId, toNullableText(fulfillmentStatus), toNullableText(trackingNumber), toNullableText(carrier)]
    ).then(async (row) => {
        await syncTcgShipment(row, { status: fulfillmentStatus, tracking: trackingNumber });
        return row;
    });
}
