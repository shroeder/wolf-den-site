import { NextResponse } from "next/server";

import { takeTaxYearSnapshot } from "@/lib/admin-app/schedule-c.js";
import { finishJobRun, startJobRun } from "@/lib/job-run.js";
import { sendAdminPush } from "@/lib/push/send.js";
import { withRequestLogging } from "@/lib/server-logger";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 300;

// NIGHTLY at 05:50 UTC, 11:50 PM in Montgomery in winter: the shelf at cost, for the tax return. The one that matters is
// December 31, and it can't be worked out afterwards, which is why it runs before midnight and not with the other reports.
//
// ⚠️ THE ERROR GOES IN job_run. This job logs so many Square calls that Vercel drops the end of its log, which is where the
// error is: it failed two nights running with no trace. A failure also goes to Luke's phone.
export async function GET(request) {
    return withRequestLogging(request, "GET /api/jobs/tax-year-snapshot", async ({ logger, internalError }) => {
        const expected = process.env.CRON_SECRET;
        if (!expected || (request.headers.get("authorization") || "") !== `Bearer ${expected}`) {
            return NextResponse.json({ error: "unauthorized" }, { status: 401 });
        }
        const runId = await startJobRun("tax-year-snapshot");
        try {
            const result = await takeTaxYearSnapshot().catch(async (error) => {
                logger.warn("taxYear.snapshot_retry", { message: error?.message });
                await new Promise((resolve) => setTimeout(resolve, 30_000));
                return takeTaxYearSnapshot();
            });
            await finishJobRun(runId, { detail: result });
            logger.info("taxYear.snapshot", result);
            return NextResponse.json({ ok: true, ...result });
        } catch (error) {
            await finishJobRun(runId, { ok: false, error: error?.stack || error });
            await sendAdminPush({ title: "Tax form didn't update tonight", body: "The stock count is safe in Square. Only the copy on the tax form failed. Ask Claude to run it again.", channels: ["full"] }).catch(() => {});
            return internalError(error, { event: "taxYear.snapshot_failed" });
        }
    });
}
