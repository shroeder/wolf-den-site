import { NextResponse } from "next/server";

import { requireAdminAccess } from "@/lib/admin/admin-auth";
import { withRequestLogging } from "@/lib/server-logger";
import { listingsForReprice } from "@/lib/tcgplayer/driver-api.js";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

// The admin app's "Reprice all" (TcgplayerScreen.kt): every product we list on TCGplayer, with its store price.
// Repricing was halted 2026-12-17 during the refund hold and turned back on 2026-12-18 (Luke: "I feel confident we
// can turn the repricing back on again"). Set REPRICE_HALTED = true to stop it again; no app update needed.
const REPRICE_HALTED = false;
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
