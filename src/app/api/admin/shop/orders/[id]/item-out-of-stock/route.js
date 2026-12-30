import { createHash } from "crypto";

import { NextResponse } from "next/server";

import { refundSquarePayment } from "@/lib/consignment/square";
import { requireAdminAccess } from "@/lib/admin/admin-auth";
import { db } from "@/lib/db";
import { sendOutOfStockEmail } from "@/lib/shop-order-email.js";
import { getShopOrderById } from "@/lib/shop-orders";
import { VAULT_MISSING } from "@/lib/marketplace/vault.js";
import { APOLOGY_CREDIT_CENTS, apologyCreditToken, zeroOutOrderStock } from "@/lib/shop/out-of-stock.js";
import { SITE_URL } from "@/lib/site";
import { withRequestLogging } from "@/lib/server-logger";
import { whatnotRefusal } from "@/lib/whatnot/shipments.js";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

function parseItems(itemsJson) {
    try {
        return Array.isArray(itemsJson) ? itemsJson : JSON.parse(itemsJson || "[]");
    } catch {
        return [];
    }
}

// ── ONE CARD OF AN ORDER IS NOT ON THE SHELF ─────────────────────────────────────────────────────────────────
// Eric, 2026-12-16: "we have one but not the other." Luke: "Make the partial feature". The rest of the order
// still ships; this card is refunded, set to 0 in Square, taken off TCGplayer, and marked on the order so
// nobody goes looking for it again. A TCGplayer buyer is refunded on TCGplayer by the app first
// (tcgRefunded); here we take the line back out of the Square sale that recorded it. A website buyer is
// refunded on their card and gets the apology with $5 of store credit.
export async function POST(request, { params }) {
    return withRequestLogging(request, "POST /api/admin/shop/orders/[id]/item-out-of-stock", async ({ logger, internalError }) => {
        const authError = await requireAdminAccess(request, "marketplace.manage", logger);
        if (authError) return authError;
        try {
            const { id } = await params;
            const body = await request.json().catch(() => ({}));
            const cid = String(body?.catalogObjectId || "").trim();
            const order = await getShopOrderById(id);
            if (!order) return NextResponse.json({ error: "Order not found." }, { status: 404 });
            if (whatnotRefusal(order)) return NextResponse.json({ error: whatnotRefusal(order) }, { status: 400 });
            if (order.vault_order) return NextResponse.json({ error: VAULT_MISSING }, { status: 400 });
            const items = parseItems(order.items_json);
            const line = items.find((i) => String(i?.catalogObjectId || "") === cid);
            if (!line) return NextResponse.json({ error: "That card isn't on this order." }, { status: 400 });
            if (line.outOfStock) return NextResponse.json({ order, already: true });
            // SHORT SOME COPIES, NOT THE WHOLE LINE. Luke, 2026-12-17: an order for 2 Clefairy, "I only have one".
            // `quantity` is how many we're short; fewer than the line's quantity keeps the line, with what's left.
            const lineQty = Math.max(1, Math.round(Number(line.quantity) || 1));
            const shortQty = Math.min(lineQty, Math.max(1, Math.round(Number(body?.quantity) || lineQty)));
            const wholeLine = shortQty >= lineQty;
            const unitCents = Math.round(Number(line.priceCents ?? (Number(line.lineTotalCents) || 0) / lineQty) || 0);
            if (order.tcg_order_number && body?.tcgRefunded !== true) {
                return NextResponse.json({ error: "Refund it on TCGplayer first." }, { status: 400 });
            }

            // A TCGplayer line is refunded at what TCGplayer actually refunded: the sale email's split of the
            // order across its lines does not always match TCGplayer's own (one order: $30.04 here, $31.70 there).
            const tcgCents = Math.round(Number(body?.tcgRefundCents) || 0);
            const amountCents = order.tcg_order_number && tcgCents > 0
                ? tcgCents
                : (wholeLine ? Math.round(Number(line.lineTotalCents ?? unitCents * lineQty)) : unitCents * shortQty);
            let refundId = null;
            let refundError = null;
            const paymentId = order.tcg_order_number
                ? (await db.queryOne(`SELECT square_payment_id FROM tcg_sale WHERE order_number = $1`, [order.tcg_order_number]))?.square_payment_id
                : (order.status === "completed" ? order.square_payment_id : null);
            if (paymentId && amountCents > 0) {
                try {
                    const refund = await refundSquarePayment({
                        paymentId,
                        amountCents,
                        reason: `Out of stock: ${line.name}`.slice(0, 190),
                        // Square caps the key at 45 characters; a hash keeps two cards of one order apart.
                        idempotencyKey: `oos-${createHash("sha1").update(`${order.id}:${cid}${line.shortQuantity ? `:${line.shortQuantity}` : ""}`).digest("hex")}`,
                    });
                    refundId = refund?.id || null;
                } catch (e) {
                    refundError = e instanceof Error ? e.message : "unknown_error";
                    logger.warn("shop.order.item_oos.refund_failed", { orderId: order.id, errorMessage: refundError });
                    // A website buyer must not be told they were refunded when they weren't.
                    if (!order.tcg_order_number) {
                        return NextResponse.json({ error: `Square refund failed: ${refundError}. Nothing changed.` }, { status: 502 });
                    }
                }
            }

            const updatedItems = items.map((i) => (String(i?.catalogObjectId || "") === cid
                ? (wholeLine
                    ? { ...i, outOfStock: true, refundedCents: (i.refundedCents || 0) + amountCents, refundId }
                    : {
                        ...i,
                        quantity: lineQty - shortQty,
                        ...(i.lineTotalCents != null ? { lineTotalCents: unitCents * (lineQty - shortQty) } : {}),
                        shortQuantity: (i.shortQuantity || 0) + shortQty,
                        refundedCents: (i.refundedCents || 0) + amountCents,
                        refundId,
                    })
                : i));
            const updated = await db.queryOne(
                `UPDATE shop_orders SET items_json = $2, refund_amount_cents = COALESCE(refund_amount_cents, 0) + $3, updated_at = NOW()
                  WHERE id = $1 RETURNING *`,
                [order.id, JSON.stringify(updatedItems), refundId ? amountCents : 0]
            );

            const stock = await zeroOutOrderStock({ id: `${order.id}-${cid}-${shortQty}-${line.shortQuantity || 0}`, items_json: [line] })
                .catch((e) => ({ error: e instanceof Error ? e.message : "unknown_error" }));

            let emailed = false;
            if (!order.tcg_order_number) {
                try {
                    const token = await apologyCreditToken(order.id);
                    emailed = await sendOutOfStockEmail({ ...updated, items_json: [line] }, {
                        refundAmountCents: amountCents,
                        creditCents: APOLOGY_CREDIT_CENTS,
                        claimUrl: `${SITE_URL}/marketplace/credit/gift/${token}`,
                        partial: true,
                    });
                } catch (e) {
                    logger.warn("shop.order.item_oos.email_failed", { orderId: order.id, errorMessage: e instanceof Error ? e.message : "unknown_error" });
                }
            }
            logger.info("shop.order.item_oos", { orderId: order.id, cid, shortQty, wholeLine, amountCents, refundId, emailed });
            return NextResponse.json({ ok: true, refundId, refundError, amountCents, stock, emailed });
        } catch (error) {
            return internalError(error, { event: "admin.shop.order.item_oos.failure" });
        }
    });
}
