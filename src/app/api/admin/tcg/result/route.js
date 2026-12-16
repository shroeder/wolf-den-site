import { NextResponse } from "next/server";

import { requireAdminAccess } from "@/lib/admin/admin-auth";
import { withRequestLogging } from "@/lib/server-logger";
import { saveDelistResult, saveFetchedOrder, saveShipResult } from "@/lib/tcgplayer/driver-api.js";
import { saveVerifyResult } from "@/lib/tcgplayer/listing.js";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

// What the admin app read from / did on TCGplayer for one queued job. Same handling as the add-on's results.
export async function POST(request) {
    return withRequestLogging(request, "POST /api/admin/tcg/result", async ({ logger, internalError }) => {
        const authError = await requireAdminAccess(request, "marketplace.manage", logger);
        if (authError) return authError;
        try {
            const body = await request.json().catch(() => ({}));
            if (body.kind === "fetch_order") return NextResponse.json(await saveFetchedOrder(Number(body.taskId), body.order));
            if (body.kind === "mark_shipped") return NextResponse.json(await saveShipResult(Number(body.taskId), body));
            if (body.kind === "verify_listing") return NextResponse.json(await saveVerifyResult(Number(body.taskId), body));
            if (body.kind === "delist") return NextResponse.json(await saveDelistResult(Number(body.taskId), body));
            return NextResponse.json({ ok: false, error: "unknown kind" }, { status: 400 });
        } catch (error) {
            return internalError(error, { event: "admin.tcg.result.failure" });
        }
    });
}
