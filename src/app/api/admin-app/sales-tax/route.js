import { NextResponse } from "next/server";

import { verifyAdminApiKey } from "@/lib/admin/admin-auth";
import { salesTaxMonths } from "@/lib/admin-app/sales-tax.js";
import { withRequestLogging } from "@/lib/server-logger";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 120;

// GET /api/admin-app/sales-tax[?months=4]
//
// The admin app's Sales Tax screen: each month's sales, what comes out of them (TCGplayer, gift cards,
// returns) and the tax actually owed. Reads Square's completed orders; opened by hand, nothing polls it.
export async function GET(request) {
    return withRequestLogging(request, "GET /api/admin-app/sales-tax", async ({ logger, internalError }) => {
        const authError = verifyAdminApiKey(request, logger);
        if (authError) return authError;
        try {
            const months = Number(new URL(request.url).searchParams.get("months") || 4);
            const result = await salesTaxMonths({ months });
            logger.info("admin.salesTax.success", { months: result.months.length });
            return NextResponse.json(result, { headers: { "Cache-Control": "no-store" } });
        } catch (error) {
            return internalError(error, { event: "admin.salesTax.failure" });
        }
    });
}
