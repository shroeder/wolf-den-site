import { NextResponse } from "next/server";

import { giveToCommission, townCommissionsState } from "@/lib/marketplace/town-commissions.js";
import { getAuthenticatedBuyer } from "@/lib/marketplace/buyer-session.js";
import { withRequestLogging } from "@/lib/server-logger";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const NO_STORE = { "Cache-Control": "no-store" };

// The week's town commissions (town-commissions.js). Read when the Town Hall opens — never polled.
export async function GET(request) {
    return withRequestLogging(request, "GET /api/marketplace/town/commissions", async ({ internalError }) => {
        try {
            const buyer = await getAuthenticatedBuyer().catch(() => null);
            return NextResponse.json(await townCommissionsState(buyer?.id || null), { headers: NO_STORE });
        } catch (error) {
            return internalError(error, { event: "marketplace.town.commissions.read_failure" });
        }
    });
}

export async function POST(request) {
    return withRequestLogging(request, "POST /api/marketplace/town/commissions", async ({ internalError }) => {
        try {
            const buyer = await getAuthenticatedBuyer().catch(() => null);
            if (!buyer) return NextResponse.json({ error: "unauthorized" }, { status: 401, headers: NO_STORE });
            const body = await request.json().catch(() => ({}));
            const r = await giveToCommission(buyer.id, Number(body?.slot), Number(body?.qty));
            return NextResponse.json(r, { headers: NO_STORE });
        } catch (error) {
            return internalError(error, { event: "marketplace.town.commissions.give_failure" });
        }
    });
}
