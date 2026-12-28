import { NextResponse } from "next/server";

import { requireAdminAccess } from "@/lib/admin/admin-auth";
import { db } from "@/lib/db";
import { withRequestLogging } from "@/lib/server-logger";
import { getShopOrderById } from "@/lib/shop-orders";
import { WhatnotError } from "@/lib/whatnot/client.js";
import { cancelOrder, makeLabel, packageNow } from "@/lib/whatnot/shipments.js";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 90;

// A Whatnot package on the app's Orders screen (src/lib/whatnot/shipments.js). Every one of these is a person's tap.
//   POST { action: "label" }                              → fresh links to print: { status, labelUrl, slipUrl, note }
//   POST { action: "makeLabel" }                          → Whatnot makes (and charges for) the postage
//   POST { action: "cancelOrder", orderId, reason }       → Whatnot refunds the buyer for one card
//   POST { action: "giveawayCost", orderId, cents }       → what a prize cost, for the profit report
export async function POST(request, { params }) {
    return withRequestLogging(request, "POST /api/admin/shop/orders/[id]/whatnot", async ({ logger, internalError }) => {
        const authError = await requireAdminAccess(request, "marketplace.manage", logger);
        if (authError) return authError;
        try {
            const order = await getShopOrderById((await params).id);
            if (!order?.whatnot_shipment_id) return NextResponse.json({ error: "That isn't a Whatnot package." }, { status: 404 });
            const b = await request.json().catch(() => ({}));
            logger.info("admin.whatnot.package", { orderId: order.id, action: b.action });
            if (b.action === "label") return NextResponse.json(await packageNow(order));
            if (b.action === "makeLabel") return NextResponse.json(await makeLabel(order));
            if (b.action === "cancelOrder") {
                await cancelOrder(order, String(b.orderId || ""), b.reason);
                return NextResponse.json({ ok: true });
            }
            if (b.action === "giveawayCost") {
                const cents = Math.round(Number(b.cents));
                if (!(cents >= 0)) return NextResponse.json({ error: "Type what it cost." }, { status: 400 });
                await db.query(`UPDATE whatnot_order SET giveaway_cost_cents = $2 WHERE order_id = $1 AND kind = 'giveaway'`, [String(b.orderId), cents]);
                return NextResponse.json({ ok: true });
            }
            return NextResponse.json({ error: "Unknown action" }, { status: 400 });
        } catch (error) {
            if (error instanceof WhatnotError) return NextResponse.json({ error: error.message }, { status: 400 });
            return internalError(error, { event: "admin.whatnot.package.failure" });
        }
    });
}
