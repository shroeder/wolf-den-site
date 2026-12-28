import { after, NextResponse } from "next/server";
import { Webhook } from "standardwebhooks";

import { db } from "@/lib/db";
import { withRequestLogging } from "@/lib/server-logger";
import { syncOrder } from "@/lib/whatnot/orders.js";
import { syncShipment } from "@/lib/whatnot/shipments.js";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 60;

// Whatnot tells us an order or a package was made or changed. It waits 5 seconds and retries for 2.5 days, so this checks the
// signature, notes the event and answers; the work happens after. The event only says WHICH one: it is then
// read fresh from Whatnot. Anything that fails here is picked up by /api/jobs/whatnot-sync.
export async function POST(request) {
    return withRequestLogging(request, "POST /api/webhooks/whatnot", async ({ logger, internalError }) => {
        const secret = process.env.WHATNOT_WEBHOOK_SIGNING_SECRET;
        if (!secret) return NextResponse.json({ error: "not configured" }, { status: 503 });
        const raw = await request.text();
        let event;
        try {
            event = new Webhook(secret.trim().replace(/^wn_wh_/, "").replace(/^whsec_/, "")).verify(raw, Object.fromEntries(
                ["webhook-id", "webhook-timestamp", "webhook-signature"].map((h) => [h, request.headers.get(h) || ""])));
        } catch {
            return NextResponse.json({ error: "bad signature" }, { status: 401 });
        }
        try {
            const id = request.headers.get("webhook-id");
            const topic = String(event?.type || "");
            const d = event.data || {};
            const found = topic.startsWith("orders.") ? [d.id]
                : topic.startsWith("shipments.") ? [d.previous_shipment?.id, d.replacement_shipment?.id, d.shipment_id || d.id] : [];
            const subjects = found.map((x) => String(x || "")).filter((x) => /^\d+$/.test(x));
            const sync = topic.startsWith("orders.") ? syncOrder : syncShipment;
            const fresh = await db.queryOne(
                `INSERT INTO whatnot_event (webhook_id, topic, subject_id, happened_at) VALUES ($1, $2, $3, $4)
                 ON CONFLICT (webhook_id) DO NOTHING RETURNING webhook_id`, [id, topic, subjects.join(",") || null, event.timestamp || null]);
            if (fresh && subjects.length) {
                after(async () => {
                    let error = null;
                    for (const x of subjects) await sync(x).catch((e) => { error = String(e?.message || e).slice(0, 500); });
                    if (error) logger.warn("whatnot.webhook.sync_failed", { topic, message: error });
                    await db.query(`UPDATE whatnot_event SET processed_at = NOW(), error = $2 WHERE webhook_id = $1`, [id, error]);
                });
            }
            return NextResponse.json({ ok: true });
        } catch (error) {
            return internalError(error, { event: "whatnot.webhook.failure" });
        }
    });
}
