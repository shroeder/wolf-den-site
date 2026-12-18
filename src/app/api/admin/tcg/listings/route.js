import { NextResponse } from "next/server";

import { requireAdminAccess } from "@/lib/admin/admin-auth";
import { withRequestLogging } from "@/lib/server-logger";
import { listingsForReprice } from "@/lib/tcgplayer/driver-api.js";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

// The admin app's "Reprice all" (TcgplayerScreen.kt): every product we list on TCGplayer, with its store price.
// ⛔ REPRICING IS HALTED (Luke, 2026-12-17: "stop price updater on my phone app"). The phone's 30-minute alarm
// still fires, reads this list, finds it empty and does nothing ("nothing listed" in the reprice log). Hand the
// list back (remove REPRICE_HALTED) to turn it on again; no app update needed either way.
const REPRICE_HALTED = true;
export async function GET(request) {
    return withRequestLogging(request, "GET /api/admin/tcg/listings", async ({ logger, internalError }) => {
        const authError = await requireAdminAccess(request, "marketplace.manage", logger);
        if (authError) return authError;
        try {
            return NextResponse.json({ listings: REPRICE_HALTED ? [] : await listingsForReprice(), halted: REPRICE_HALTED });
        } catch (error) {
            return internalError(error, { event: "admin.tcg.listings.failure" });
        }
    });
}
