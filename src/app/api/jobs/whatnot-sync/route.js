import { NextResponse } from "next/server";

import { withRequestLogging } from "@/lib/server-logger";
import { connected } from "@/lib/whatnot/client.js";
import { runSync } from "@/lib/whatnot/orders.js";

export const runtime = "nodejs";
export const maxDuration = 300;

// Every 5 minutes: Whatnot's recent orders against ours, so a missed webhook never leaves a sold card on our shelf.
export async function GET(request) {
    return withRequestLogging(request, "GET /api/jobs/whatnot-sync", async ({ internalError }) => {
        const expected = process.env.CRON_SECRET;
        if (!expected || request.headers.get("authorization") !== `Bearer ${expected}`) {
            return NextResponse.json({ error: "unauthorized" }, { status: 401 });
        }
        if (!connected()) return NextResponse.json({ skipped: "no key" });
        try {
            return NextResponse.json({ success: true, ...(await runSync()) });
        } catch (error) {
            return internalError(error, { event: "whatnot.sync.failure" });
        }
    });
}
