import { NextResponse } from "next/server";

import { requireAdminAccess } from "@/lib/admin/admin-auth";
import { withRequestLogging } from "@/lib/server-logger";
import { identifyScan, printingsFor, printingsOf, savePrintings } from "@/lib/tcgplayer/printing.js";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

// The printing on record for Square variations (src/lib/tcgplayer/printing.js).
//   GET ?variationIds=a,b                → { items }
//   GET ?identify=<what the scan read>&game=pokemon → { best, options }  catalogue-wide fallback match
//   GET ?productId=N                     → { printings }  every printing of that card, it first
//   POST { items: [{ variationId, productId, finish, descriptors, language, game }], source? }
export async function GET(request) {
    return withRequestLogging(request, "GET /api/admin/tcg/printing", async ({ logger, internalError }) => {
        const authError = await requireAdminAccess(request, "marketplace.manage", logger);
        if (authError) return authError;
        try {
            const params = new URL(request.url).searchParams;
            if (params.get("identify")) return NextResponse.json(await identifyScan(params.get("identify"), params.get("game") || "pokemon"));
            if (params.get("productId")) return NextResponse.json({ printings: await printingsOf(params.get("productId")) });
            const ids = (params.get("variationIds") || "").split(",").filter(Boolean);
            return NextResponse.json({ items: await printingsFor(ids) });
        } catch (error) {
            return internalError(error, { event: "admin.tcg.printing.failure" });
        }
    });
}

export async function POST(request) {
    return withRequestLogging(request, "POST /api/admin/tcg/printing", async ({ logger, internalError }) => {
        const authError = await requireAdminAccess(request, "marketplace.manage", logger);
        if (authError) return authError;
        try {
            const body = await request.json().catch(() => ({}));
            return NextResponse.json(await savePrintings(body.items, body.source || "scan"));
        } catch (error) {
            return internalError(error, { event: "admin.tcg.printing.post.failure" });
        }
    });
}
