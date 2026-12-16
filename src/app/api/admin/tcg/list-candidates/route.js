import { NextResponse } from "next/server";

import { requireAdminAccess } from "@/lib/admin/admin-auth";
import { withRequestLogging } from "@/lib/server-logger";
import { candidates } from "@/lib/tcgplayer/listing.js";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

// The admin app's "List cards": store singles that could go on TCGplayer. See src/lib/tcgplayer/listing.js.
export async function GET(request) {
    return withRequestLogging(request, "GET /api/admin/tcg/list-candidates", async ({ logger, internalError }) => {
        const authError = await requireAdminAccess(request, "marketplace.manage", logger);
        if (authError) return authError;
        try {
            const q = new URL(request.url).searchParams;
            return NextResponse.json(await candidates({ game: q.get("game"), min: q.get("min") || 10, max: q.get("max") || 50 }));
        } catch (error) {
            return internalError(error, { event: "admin.tcg.list_candidates.failure" });
        }
    });
}
