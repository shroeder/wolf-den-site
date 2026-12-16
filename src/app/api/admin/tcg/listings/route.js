import { NextResponse } from "next/server";

import { requireAdminAccess } from "@/lib/admin/admin-auth";
import { withRequestLogging } from "@/lib/server-logger";
import { listingsForReprice } from "@/lib/tcgplayer/driver-api.js";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

// The admin app's "Reprice all" (TcgplayerScreen.kt): every product we list on TCGplayer, with its store price.
export async function GET(request) {
    return withRequestLogging(request, "GET /api/admin/tcg/listings", async ({ logger, internalError }) => {
        const authError = await requireAdminAccess(request, "marketplace.manage", logger);
        if (authError) return authError;
        try {
            return NextResponse.json({ listings: await listingsForReprice() });
        } catch (error) {
            return internalError(error, { event: "admin.tcg.listings.failure" });
        }
    });
}
