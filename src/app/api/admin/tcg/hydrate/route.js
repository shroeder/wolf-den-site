import { NextResponse } from "next/server";

import { requireAdminAccess } from "@/lib/admin/admin-auth";
import { withRequestLogging } from "@/lib/server-logger";
import { saveOrderAddress } from "@/lib/tcgplayer/driver-api.js";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

// Shop Orders' "Get addresses from TCGplayer": the app read these orders with the phone's TCGplayer sign-in.
// Body: { orders: [TCGplayer order JSON, …] }
export async function POST(request) {
    return withRequestLogging(request, "POST /api/admin/tcg/hydrate", async ({ logger, internalError }) => {
        const authError = await requireAdminAccess(request, "marketplace.manage", logger);
        if (authError) return authError;
        try {
            const body = await request.json().catch(() => ({}));
            let saved = 0;
            for (const o of body.orders || []) if ((await saveOrderAddress(o?.orderNumber, o)).ok) saved++;
            return NextResponse.json({ ok: true, saved });
        } catch (error) {
            return internalError(error, { event: "admin.tcg.hydrate.failure" });
        }
    });
}
