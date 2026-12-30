import { NextResponse } from "next/server";

import { requireAdminAccess } from "@/lib/admin/admin-auth";
import { withRequestLogging } from "@/lib/server-logger";
import { payoutSummary, savePayouts } from "@/lib/tcgplayer/payouts.js";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

// The money bar on the app's TCG Integration screen (src/lib/tcgplayer/payouts.js). Both apps show it, so it takes the
// same `marketplace.manage` as the rest of the TCG routes.
//   GET                          → the summary, from the last read
//   POST { pending[], sent[] }   → saves what the phone read off TCGplayer, answers with the new summary
export async function GET(request) {
    return withRequestLogging(request, "GET /api/admin/tcg/payouts", async ({ logger, internalError }) => {
        const authError = await requireAdminAccess(request, "marketplace.manage", logger);
        if (authError) return authError;
        try {
            return NextResponse.json(await payoutSummary());
        } catch (error) {
            return internalError(error, { event: "admin.tcg.payouts.failure" });
        }
    });
}

export async function POST(request) {
    return withRequestLogging(request, "POST /api/admin/tcg/payouts", async ({ logger, internalError }) => {
        const authError = await requireAdminAccess(request, "marketplace.manage", logger);
        if (authError) return authError;
        try {
            const body = await request.json().catch(() => ({}));
            if (!Array.isArray(body.pending) || !Array.isArray(body.sent)) {
                return NextResponse.json({ error: "pending and sent are required." }, { status: 400 });
            }
            await savePayouts(body);
            return NextResponse.json(await payoutSummary());
        } catch (error) {
            return internalError(error, { event: "admin.tcg.payouts.post.failure" });
        }
    });
}
