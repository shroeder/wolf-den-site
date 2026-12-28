import { NextResponse } from "next/server";

import { takeTaxYearSnapshot } from "@/lib/admin-app/schedule-c.js";
import { withRequestLogging } from "@/lib/server-logger";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 300;

// NIGHTLY at 05:50 UTC, 11:50 PM in Montgomery in winter: the shelf at cost, for the tax return. The one that matters is
// December 31, and it can't be worked out afterwards, which is why it runs before midnight and not with the other reports.
export async function GET(request) {
    return withRequestLogging(request, "GET /api/jobs/tax-year-snapshot", async ({ logger, internalError }) => {
        const expected = process.env.CRON_SECRET;
        if (!expected || (request.headers.get("authorization") || "") !== `Bearer ${expected}`) {
            return NextResponse.json({ error: "unauthorized" }, { status: 401 });
        }
        try {
            const result = await takeTaxYearSnapshot();
            logger.info("taxYear.snapshot", result);
            return NextResponse.json({ ok: true, ...result });
        } catch (error) {
            return internalError(error, { event: "taxYear.snapshot_failed" });
        }
    });
}
