import { NextResponse } from "next/server";

import { requireAdminAccess } from "@/lib/admin/admin-auth";
import { withRequestLogging } from "@/lib/server-logger";
import { addToQueue, pendingQueue, resolveQueued } from "@/lib/tcgplayer/queue.js";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

// The check-it-then-list-it queue (src/lib/tcgplayer/queue.js).
//   GET                                  → { items }  the cards waiting to be checked
//   POST { add: [items] }                → add cards ("Find cards")
//   POST { id, action, price?, by? }     → listed | store | missing
export async function GET(request) {
    return withRequestLogging(request, "GET /api/admin/tcg/queue", async ({ logger, internalError }) => {
        const authError = await requireAdminAccess(request, "marketplace.manage", logger);
        if (authError) return authError;
        try {
            return NextResponse.json({ items: await pendingQueue() });
        } catch (error) {
            return internalError(error, { event: "admin.tcg.queue.failure" });
        }
    });
}

export async function POST(request) {
    return withRequestLogging(request, "POST /api/admin/tcg/queue", async ({ logger, internalError }) => {
        const authError = await requireAdminAccess(request, "marketplace.manage", logger);
        if (authError) return authError;
        try {
            const body = await request.json().catch(() => ({}));
            if (Array.isArray(body.add)) return NextResponse.json(await addToQueue(body.add));
            const r = await resolveQueued(Number(body.id), body);
            return NextResponse.json(r, { status: r.ok ? 200 : 400 });
        } catch (error) {
            return internalError(error, { event: "admin.tcg.queue.post.failure" });
        }
    });
}
