import { NextResponse } from "next/server";

import { getAuthenticatedBuyer } from "@/lib/marketplace/buyer-session.js";
import { getExpeditions, sendExpedition, claimExpeditions, recallExpedition } from "@/lib/marketplace/pet-expeditions.js";
import { withRequestLogging } from "@/lib/server-logger";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

// Pet Expeditions (pet-expeditions.js). Read once when the screen opens — never polled; the client counts
// down to each trip's end time on its own.
export async function GET(request) {
    return withRequestLogging(request, "GET /api/marketplace/pets/expeditions", async ({ internalError }) => {
        try {
            const buyer = await getAuthenticatedBuyer().catch(() => null);
            if (!buyer) return NextResponse.json({ error: "unauthorized" }, { status: 401 });
            return NextResponse.json(await getExpeditions(buyer.id), { headers: { "Cache-Control": "no-store" } });
        } catch (e) {
            return internalError(e);
        }
    });
}

export async function POST(request) {
    return withRequestLogging(request, "POST /api/marketplace/pets/expeditions", async ({ internalError }) => {
        try {
            const buyer = await getAuthenticatedBuyer().catch(() => null);
            if (!buyer) return NextResponse.json({ error: "unauthorized" }, { status: 401 });
            const b = await request.json().catch(() => ({}));
            let res;
            if (b?.action === "send") {
                res = await sendExpedition(buyer.id, {
                    petId: String(b?.petId || ""), zone: String(b?.zone || ""), hours: Number(b?.hours),
                    ownerId: b?.ownerId ? String(b.ownerId) : null,
                });
            } else if (b?.action === "claim") res = await claimExpeditions(buyer.id, b?.id ? Number(b.id) : null);
            else if (b?.action === "recall") res = await recallExpedition(buyer.id, Number(b?.id));
            else res = { ok: false, error: "bad_action" };
            return NextResponse.json(res, { status: res?.ok ? 200 : 400 });
        } catch (e) {
            return internalError(e);
        }
    });
}
