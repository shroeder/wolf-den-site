import { NextResponse } from "next/server";

import { requireAdminAccess } from "@/lib/admin/admin-auth";
import { withRequestLogging } from "@/lib/server-logger";
import { recordListed } from "@/lib/tcgplayer/listing.js";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

// The app saved these listings on TCGplayer: zero them in Square, record them, verify in 30 minutes.
export async function POST(request) {
    return withRequestLogging(request, "POST /api/admin/tcg/listed", async ({ logger, internalError }) => {
        const authError = await requireAdminAccess(request, "marketplace.manage", logger);
        if (authError) return authError;
        try {
            const body = await request.json().catch(() => ({}));
            return NextResponse.json(await recordListed(body.items));
        } catch (error) {
            return internalError(error, { event: "admin.tcg.listed.failure" });
        }
    });
}
