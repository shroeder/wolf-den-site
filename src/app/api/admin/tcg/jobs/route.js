import { NextResponse } from "next/server";

import { requireAdminAccess } from "@/lib/admin/admin-auth";
import { withRequestLogging } from "@/lib/server-logger";
import { nextJobs } from "@/lib/tcgplayer/driver-api.js";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

// The admin app works the TCGplayer queue (addresses, mark shipped) from the phone's own TCGplayer sign-in
// (accounting_app tcgplayer/TcgSync.kt), whenever Shop Orders or the TCG Integration screen opens.
export async function GET(request) {
    return withRequestLogging(request, "GET /api/admin/tcg/jobs", async ({ logger, internalError }) => {
        const authError = await requireAdminAccess(request, "marketplace.manage", logger);
        if (authError) return authError;
        try {
            return NextResponse.json(await nextJobs(20, { ignorePause: true }));
        } catch (error) {
            return internalError(error, { event: "admin.tcg.jobs.failure" });
        }
    });
}
