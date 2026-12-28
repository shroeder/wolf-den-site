import { NextResponse } from "next/server";

import { requireAdminAccess } from "@/lib/admin/admin-auth";
import { withRequestLogging } from "@/lib/server-logger";
import { addCard, listCards, publish, putBack, removeCard, setAllStartPrices, setStartPrice, upcomingShows } from "@/lib/whatnot/cards.js";
import { connected, keyAccess, WhatnotError } from "@/lib/whatnot/client.js";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 90;

// The app's Whatnot screen (src/lib/whatnot/cards.js).
//   GET                                   → { connected, shows, showsError, cards }
//   POST { action: "add", card }          → a photographed card
//   POST { action: "price", id, price }   → its starting bid, whole dollars
//   POST { action: "priceAll", percent }  → every waiting card, % of its store price (0 = $1 each)
//   POST { action: "publish", id, showId } | { action: "back", id } | { action: "remove", id }
export async function GET(request) {
    return withRequestLogging(request, "GET /api/admin/whatnot", async ({ logger, internalError }) => {
        const authError = await requireAdminAccess(request, "marketplace.manage", logger);
        if (authError) return authError;
        try {
            let shows = [], showsError = null;
            const cards = await listCards();
            if (connected()) await upcomingShows().then((s) => { shows = s; }, (e) => { showsError = e.message; });
            const access = connected() ? await keyAccess() : null;
            logger.info("admin.whatnot.key_access", { access });
            return NextResponse.json({ connected: connected(), access, shows, showsError, cards });
        } catch (error) {
            return internalError(error, { event: "admin.whatnot.failure" });
        }
    });
}

export async function POST(request) {
    return withRequestLogging(request, "POST /api/admin/whatnot", async ({ logger, internalError }) => {
        const authError = await requireAdminAccess(request, "marketplace.manage", logger);
        if (authError) return authError;
        try {
            const b = await request.json().catch(() => ({}));
            const id = Number(b.id);
            const r = b.action === "add" ? await addCard(b.card || {})
                : b.action === "price" ? await setStartPrice(id, b.price)
                : b.action === "priceAll" ? await setAllStartPrices(b.percent)
                : b.action === "publish" ? await publish(id, b.showId)
                : b.action === "back" ? await putBack(id)
                : b.action === "remove" ? await removeCard(id)
                : { ok: false, error: "Unknown action" };
            return NextResponse.json(r, { status: r.ok ? 200 : 400 });
        } catch (error) {
            if (error instanceof WhatnotError) return NextResponse.json({ ok: false, error: error.message }, { status: 400 });
            return internalError(error, { event: "admin.whatnot.post.failure" });
        }
    });
}
