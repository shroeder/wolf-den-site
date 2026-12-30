import { NextResponse } from "next/server";

import { refundSquarePayment, restockInventoryForCancel } from "@/lib/consignment/square";
import { requireAdminAccess } from "@/lib/admin/admin-auth";
import { addCredit, getOrderCreditApplied, refundOrderCredit } from "@/lib/marketplace/store-credit.js";
import { VAULT_MISSING, cancelVaultOrder } from "@/lib/marketplace/vault.js";
import { sendOrderCancelledEmail, sendOutOfStockEmail } from "@/lib/shop-order-email.js";
import { APOLOGY_CREDIT_CENTS, apologyCreditToken, zeroOutOrderStock } from "@/lib/shop/out-of-stock.js";
import { SITE_URL } from "@/lib/site";
import { getShopOrderById, setShopOrderCancelled } from "@/lib/shop-orders";
import { enqueueTcgTask } from "@/lib/tcgplayer/tasks.js";
import { db } from "@/lib/db";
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

// Owner cancels an online order: refund the Square payment, put stock back, record the reason, and
// email the customer an explanation. The reason is required so the customer always gets a "why".
export async function POST(request, { params }) {
    return withRequestLogging(request, "POST /api/admin/shop/orders/[id]/cancel", async ({ logger, internalError }) => {
        const authError = await requireAdminAccess(request, "marketplace.manage", logger);
        if (authError) return authError;

        try {
            const { id } = await params;
            const body = await request.json().catch(() => ({}));
            const reason = String(body?.reason || "").trim();
            // Restock defaults to true; the owner unchecks it for the rare lost-in-shipping case where
            // the item won't come back, so we shouldn't put it back in Square as sellable.
            // OUT OF STOCK: we sold a card we don't have. Nothing goes back on the shelf; the opposite: its count
            // goes to 0 in Square and it comes off TCGplayer (src/lib/shop/out-of-stock.js). A website buyer gets
            // an apology and $5 of store credit instead of the plain cancelled email.
            const outOfStock = body?.outOfStock === true;
            const restock = !outOfStock && body?.restock !== false;
            const zeroStock = async () => {
                if (!outOfStock) return;
                try {
                    const r = await zeroOutOrderStock(order);
                    logger.info("shop.order.cancel.out_of_stock", { orderId: order.id, ...r });
                } catch (e) {
                    logger.warn("shop.order.cancel.zero_stock_failed", {
                        orderId: order.id,
                        errorMessage: e instanceof Error ? e.message : "unknown_error",
                    });
                }
            };

            if (!reason) {
                return NextResponse.json({ error: "A cancellation reason is required." }, { status: 400 });
            }

            const order = await getShopOrderById(id);
            if (!order) {
                return NextResponse.json({ error: "Order not found." }, { status: 404 });
            }
            if (whatnotRefusal(order)) return NextResponse.json({ error: whatnotRefusal(order) }, { status: 400 });
            // ── A RIPPED CARD ───────────────────────────────────────────────────────────────────────────
            // The member owns it, so cancelling gives it back to their vault. It must never restock Square: that
            // put a card somebody had already paid for back on sale. Any shipping they paid goes back as credit.
            if (order.vault_order) {
                if (order.fulfillment_status === "cancelled") return NextResponse.json({ order, alreadyCancelled: true });
                if (outOfStock) return NextResponse.json({ error: VAULT_MISSING }, { status: 400 });
                const back = await cancelVaultOrder({ orderId: order.id, staff: true });
                if (!back.ok) {
                    return NextResponse.json({ error: "This ripped card was already handed over or shipped, so it can't be cancelled." }, { status: 400 });
                }
                if (back.chargedCents > 0) {
                    await addCredit(back.buyerId, back.chargedCents, "refund", `vault-ship-cancel:${order.id}`, { reason: "vault_order_cancelled" });
                }
                return NextResponse.json({ order: await setShopOrderCancelled(id, { reason }), returnedToVault: back.returnedCount });
            }
            // ── A TCGPLAYER SALE ────────────────────────────────────────────────────────────────────────
            // The buyer paid TCGplayer, so the refund itself happens THERE: it is queued for the TCGplayer
            // driver (src/lib/tcgplayer/tasks.js). Here we undo our side — the Square sale that recorded it
            // (an EXTERNAL "TCGplayer" payment, so no card is touched), and the stock if the card is back.
            if (order.tcg_order_number) {
                if (order.fulfillment_status === "cancelled") return NextResponse.json({ order, alreadyCancelled: true });
                const sale = await db.queryOne(
                    `SELECT square_payment_id, total_cents FROM tcg_sale WHERE order_number = $1`, [order.tcg_order_number]
                );
                let refundId = null;
                if (sale?.square_payment_id) {
                    try {
                        const refund = await refundSquarePayment({
                            paymentId: sale.square_payment_id,
                            amountCents: sale.total_cents,
                            reason,
                            idempotencyKey: `tcg-cancel-${order.id}`,
                        });
                        refundId = refund?.id || null;
                    } catch (refundError) {
                        logger.warn("shop.order.cancel.tcg_square_refund_failed", {
                            orderId: order.id,
                            errorMessage: refundError instanceof Error ? refundError.message : "unknown_error",
                        });
                    }
                }
                if (restock) {
                    await restockInventoryForCancel(parseItems(order.items_json), { idempotencyKey: `cancel-${order.id}` })
                        .catch(() => {});
                }
                await enqueueTcgTask("refund", { order: order.tcg_order_number, reason }, `refund:${order.tcg_order_number}`);
                // The admin app refunds on TCGplayer itself, from the phone's own TCGplayer sign-in, and only calls
                // this AFTER it has read the order back refunded. Then the queued job is already done.
                if (body?.tcgRefunded === true) {
                    await db.query(
                        `UPDATE tcg_task SET status = 'done', done_at = NOW(), result = '{"by":"app"}' WHERE dedupe_key = $1`,
                        [`refund:${order.tcg_order_number}`]
                    );
                }
                const updated = await setShopOrderCancelled(id, { reason, refundId, refundAmountCents: sale?.total_cents ?? null });
                await zeroStock();
                return NextResponse.json({ order: updated, refundId, tcgRefundQueued: true });
            }
            if (order.fulfillment_status === "cancelled" && order.refund_id) {
                return NextResponse.json({ order, alreadyCancelled: true });
            }

            // If the buyer applied store credit to this order, the CARD was only charged the remainder — so
            // refund the card exactly what it took, and hand the applied credit back to their balance.
            const applied = await getOrderCreditApplied(order.id).catch(() => ({ cents: 0 }));
            const cardChargedCents = Math.max(0, (order.total_cents || 0) - (applied.cents || 0));

            // Refund the captured card payment (the amount it was actually charged). Only if paid + not yet
            // refunded. The store-credit portion is restored separately below (never touches Square).
            let refundId = order.refund_id || null;
            let refundAmountCents = order.refund_amount_cents || null;

            if (!refundId && order.square_payment_id && order.status === "completed" && cardChargedCents > 0) {
                try {
                    const refund = await refundSquarePayment({
                        paymentId: order.square_payment_id,
                        amountCents: cardChargedCents,
                        reason,
                        idempotencyKey: `cancel-${order.id}`,
                    });
                    refundId = refund?.id || null;
                    refundAmountCents = refund ? cardChargedCents : null;
                } catch (refundError) {
                    logger.warn("shop.order.cancel.refund_failed", {
                        orderId: order.id,
                        errorMessage: refundError instanceof Error ? refundError.message : "unknown_error",
                    });
                    return NextResponse.json(
                        {
                            error: `Refund failed: ${refundError instanceof Error ? refundError.message : "unknown error"}. Order not cancelled — refund manually in Square, or retry.`,
                        },
                        { status: 502 }
                    );
                }
            }

            // Put the items back in stock unless the owner opted out (best-effort — a Square hiccup
            // shouldn't block the cancel).
            if (restock) {
                try {
                    await restockInventoryForCancel(parseItems(order.items_json), { idempotencyKey: `cancel-${order.id}` });
                } catch (restockError) {
                    logger.warn("shop.order.cancel.restock_failed", {
                        orderId: order.id,
                        errorMessage: restockError instanceof Error ? restockError.message : "unknown_error",
                    });
                }
            }

            // Restore any store credit the order applied (idempotent; independent of the card refund).
            const creditRestored = await refundOrderCredit(order.id).catch(() => ({ cents: 0 }));
            if (creditRestored.cents > 0) {
                logger.info("shop.order.cancel.credit_restored", { orderId: order.id, cents: creditRestored.cents });
            }

            const updated = await setShopOrderCancelled(id, { reason, refundId, refundAmountCents });

            await zeroStock();

            // Tell the customer why + confirm the refund (best-effort).
            try {
                if (outOfStock) {
                    const token = await apologyCreditToken(order.id);
                    await sendOutOfStockEmail(updated, {
                        refundAmountCents,
                        creditCents: APOLOGY_CREDIT_CENTS,
                        claimUrl: `${SITE_URL}/marketplace/credit/gift/${token}`,
                    });
                } else {
                    await sendOrderCancelledEmail(updated, { reason, refundAmountCents });
                }
            } catch (emailError) {
                logger.warn("shop.order.cancel.email_failed", {
                    orderId: order.id,
                    errorMessage: emailError instanceof Error ? emailError.message : "unknown_error",
                });
            }

            return NextResponse.json({ order: updated, refundId, refundAmountCents });
        } catch (error) {
            return internalError(error, { event: "admin.shop.order.cancel.failure" });
        }
    });
}
