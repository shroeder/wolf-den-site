import { NextResponse } from "next/server";

import { requireAdminAccess } from "@/lib/admin/admin-auth";
import { withRequestLogging } from "@/lib/server-logger";
import { delistListing, markSeen, moveListing, setListedPrice, tcgCards, tcgSummary } from "@/lib/tcgplayer/cards.js";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

// The TCG screen (src/lib/tcgplayer/cards.js).
//   GET                                          → { attention, listed }
//   GET ?summary=1                               → { level, limit, listedValue, copies, listings, room }
//   POST { action: "price", productId, condition, price }
//   POST { action: "move", productId, from, to, price? }
//   POST { action: "delist", productId, condition, variationId? }
//   POST { action: "seen", variationId }         → a "didn't go up" card answered
export async function GET(request) {
    return withRequestLogging(request, "GET /api/admin/tcg/cards", async ({ logger, internalError }) => {
        const authError = await requireAdminAccess(request, "marketplace.manage", logger);
        if (authError) return authError;
        try {
            if (new URL(request.url).searchParams.get("summary")) return NextResponse.json(await tcgSummary());
            return NextResponse.json(await tcgCards());
        } catch (error) {
            return internalError(error, { event: "admin.tcg.cards.failure" });
        }
    });
}

export async function POST(request) {
    return withRequestLogging(request, "POST /api/admin/tcg/cards", async ({ logger, internalError }) => {
        const authError = await requireAdminAccess(request, "marketplace.manage", logger);
        if (authError) return authError;
        try {
            const body = await request.json().catch(() => ({}));
            const fn = { price: setListedPrice, move: moveListing, delist: delistListing, seen: markSeen }[body.action];
            if (!fn) return NextResponse.json({ ok: false, error: "Unknown action" }, { status: 400 });
            const r = await fn(body);
            return NextResponse.json(r, { status: r.ok ? 200 : 400 });
        } catch (error) {
            return internalError(error, { event: "admin.tcg.cards.post.failure" });
        }
    });
}
