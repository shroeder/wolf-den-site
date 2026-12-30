import { NextResponse } from "next/server";

import { requireAdminAccess } from "@/lib/admin/admin-auth";
import { withRequestLogging } from "@/lib/server-logger";
import { addCard, listCards, publish, putBack, removeCard, setAllStartPrices, setStartPrice, upcomingShows } from "@/lib/whatnot/cards.js";
import { connected, WhatnotError } from "@/lib/whatnot/client.js";
import { moneySummary } from "@/lib/whatnot/ledger.js";
import { syncOrders } from "@/lib/whatnot/orders.js";
import { listPacks, publishPack, putBackPack } from "@/lib/whatnot/packs.js";
import { whatnotPayouts } from "@/lib/whatnot/payouts.js";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 90;

// The app's Whatnot screen (src/lib/whatnot/cards.js).
//   GET                                   → { connected, shows, showsError, cards }
//   GET ?money=1                          → the Money tab (ledger.js moneySummary)
//   GET ?payouts=1                        → the money bar (payouts.js)
//   GET ?packs=1                          → { packs } for pack rips (packs.js)
//   POST { action: "packUp", variationId, count, price, seen, showId } | { action: "packBack", id }
//   POST { action: "add", card }          → a photographed card
//   POST { action: "price", id, price }   → its starting bid, whole dollars
//   POST { action: "priceAll", percent }  → every waiting card, % of its store price (0 = $1 each)
//   POST { action: "publish", id, showId } | { action: "back", id } | { action: "remove", id }
export async function GET(request) {
    return withRequestLogging(request, "GET /api/admin/whatnot", async ({ logger, internalError }) => {
        const authError = await requireAdminAccess(request, "marketplace.manage", logger);
        if (authError) return authError;
        try {
            if (new URL(request.url).searchParams.get("money")) return NextResponse.json(await moneySummary());
            if (new URL(request.url).searchParams.get("payouts")) return NextResponse.json(await whatnotPayouts());
            if (new URL(request.url).searchParams.get("packs")) return NextResponse.json({ packs: await listPacks() });
            let shows = [], showsError = null;
            const cards = await listCards();
            if (connected()) await upcomingShows().then((s) => { shows = s; }, (e) => { showsError = e.message; });
            return NextResponse.json({ connected: connected(), shows, showsError, cards });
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
                : b.action === "back" ? await syncOrders({ days: 2 }).catch(() => null).then(() => putBack(id))
                : b.action === "packUp" ? await publishPack(b)
                : b.action === "packBack" ? await syncOrders({ days: 2 }).then(() => putBackPack(id))
                : b.action === "remove" ? await removeCard(id)
                : { ok: false, error: "Unknown action" };
            return NextResponse.json(r, { status: r.ok ? 200 : 400 });
        } catch (error) {
            if (error instanceof WhatnotError) return NextResponse.json({ ok: false, error: error.message }, { status: 400 });
            return internalError(error, { event: "admin.whatnot.post.failure" });
        }
    });
}
