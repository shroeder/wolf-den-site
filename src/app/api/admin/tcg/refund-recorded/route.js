import { NextResponse } from "next/server";

import { requireAdminAccess } from "@/lib/admin/admin-auth";
import { refundSquarePayment } from "@/lib/consignment/square.js";
import { db } from "@/lib/db";
import { withRequestLogging } from "@/lib/server-logger";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

// ── A TCGPLAYER REFUND THE APP ALREADY GAVE, BOOKED IN SQUARE ───────────────────────────────────────────────
// The Messages tab refunds a buyer on TCGplayer from the phone (a card worse than its listed condition, say).
// Every TCGplayer sale is also a Square order paid with an EXTERNAL "TCGplayer" tender (square-order.js), so the
// same amount is refunded against that payment here, or Square keeps counting money we gave back.
//
// The card stays with the buyer, so stock is NOT touched (that is item-out-of-stock's job, not this one's).
// `key` comes from the phone and makes a retried tap the same refund, not a second one.
export async function POST(request) {
    return withRequestLogging(request, "POST /api/admin/tcg/refund-recorded", async ({ logger, internalError }) => {
        const authError = await requireAdminAccess(request, "marketplace.manage", logger);
        if (authError) return authError;
        try {
            const body = await request.json().catch(() => ({}));
            const orderNumber = String(body.orderNumber || "").trim();
            const cents = Math.round(Number(body.cents));
            const key = String(body.key || "").trim().slice(0, 40);
            if (!orderNumber || !Number.isFinite(cents) || cents <= 0 || !key) {
                return NextResponse.json({ error: "orderNumber, cents and key are required." }, { status: 400 });
            }
            const rows = await db.query(
                `SELECT square_payment_id, total_cents FROM tcg_sale WHERE order_number = $1`,
                [orderNumber],
            );
            const sale = rows[0];
            if (!sale?.square_payment_id) {
                return NextResponse.json({ error: `No Square sale on record for ${orderNumber}.` }, { status: 404 });
            }
            if (cents > Number(sale.total_cents || 0)) {
                return NextResponse.json({ error: "That is more than the order was." }, { status: 400 });
            }
            const refund = await refundSquarePayment({
                paymentId: sale.square_payment_id,
                amountCents: cents,
                reason: `TCGplayer refund ${orderNumber}: ${String(body.reason || "").slice(0, 120)}`,
                idempotencyKey: `tcgref-${key}`,
            });
            logger?.info?.({ event: "admin.tcg.refund_recorded", orderNumber, cents, status: refund?.status });
            return NextResponse.json({ ok: true, refundId: refund?.id || null, status: refund?.status || null });
        } catch (error) {
            return internalError(error, { event: "admin.tcg.refund_recorded.failure" });
        }
    });
}
