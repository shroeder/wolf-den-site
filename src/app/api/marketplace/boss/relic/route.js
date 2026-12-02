import { NextResponse } from "next/server";

import { forgeRelic } from "@/lib/marketplace/boss-depth.js";
import { getAuthenticatedBuyer } from "@/lib/marketplace/buyer-session.js";
import { withRequestLogging } from "@/lib/server-logger";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

// Forge a boss's relic from its shards and Tempered Steel (boss-depth.js).
export async function POST(request) {
    return withRequestLogging(request, "POST /api/marketplace/boss/relic", async ({ internalError }) => {
        try {
            const buyer = await getAuthenticatedBuyer().catch(() => null);
            if (!buyer) return NextResponse.json({ error: "unauthorized" }, { status: 401, headers: { "Cache-Control": "no-store" } });
            const body = await request.json().catch(() => ({}));
            const r = await forgeRelic(buyer.id, String(body?.bossId || ""));
            return NextResponse.json(r, { headers: { "Cache-Control": "no-store" } });
        } catch (error) {
            return internalError(error, { event: "marketplace.boss.relic.failure" });
        }
    });
}
