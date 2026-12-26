import { NextResponse } from "next/server";
import { Resend } from "resend";

import { db } from "@/lib/db";
import { sendAdminPush } from "@/lib/push/send.js";
import { withRequestLogging } from "@/lib/server-logger";
import { htmlToText, isTcgSaleEmail, parseTcgSaleEmail } from "@/lib/tcgplayer/sale-email.js";
import { isTcgMessageEmail, parseTcgMessageEmail } from "@/lib/tcgplayer/message-email.js";
import { syncTcgSalesToSquare } from "@/lib/tcgplayer/square-order.js";
import { queueTcgSalesForShipping } from "@/lib/tcgplayer/ship-queue.js";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

// EMAIL ARRIVING AT orders.wolfdengamingmn.com.
//
// Resend receives the mail and posts an `email.received` event here. The event carries only metadata, so the
// body is fetched back by id. Every email is stored raw in `inbound_email`; a TCGplayer "have sold!" email also
// becomes a `tcg_sale` row and a push to the shop (owner + employee phones — somebody on shift ships it).
//
// A "Message from Buyer" email becomes a push to the owner's phone that opens the app's TCGplayer Messages tab (Luke,
// 2026-12-26: "make it notify realtime"; the phone's own check only runs every 30 minutes).
//
// Why email at all: TCGplayer gives new sellers no API, and logging into their portal from a script is a ban
// risk. Gmail forwards from:tcgplayer.com here, so this runs on Vercel whether or not anybody's PC is on.
//
// Idempotent on the Resend email id and on the TCGplayer order number, so a webhook retry is harmless.

function fmtDate(iso) {
    if (!iso) return null;
    return new Date(`${iso}T12:00:00Z`).toLocaleDateString("en-US", { weekday: "short", month: "short", day: "numeric", timeZone: "UTC" });
}

export async function POST(request) {
    return withRequestLogging(request, "POST /api/webhooks/resend-inbound", async ({ logger, internalError }) => {
        const secret = process.env.RESEND_INBOUND_WEBHOOK_SECRET;
        // The site's RESEND_API_KEY is send-only; reading received mail needs a full-access key.
        const apiKey = process.env.RESEND_INBOUND_API_KEY || process.env.RESEND_API_KEY;
        if (!secret || !apiKey) return NextResponse.json({ error: "not configured" }, { status: 503 });

        const resend = new Resend(apiKey);
        const payload = await request.text();
        let event;
        try {
            event = resend.webhooks.verify({
                payload,
                headers: {
                    id: request.headers.get("svix-id"),
                    timestamp: request.headers.get("svix-timestamp"),
                    signature: request.headers.get("svix-signature"),
                },
                webhookSecret: secret,
            });
        } catch {
            return NextResponse.json({ error: "bad signature" }, { status: 401 });
        }
        if (event?.type !== "email.received") return NextResponse.json({ ok: true, ignored: event?.type });

        const emailId = event.data?.email_id;
        if (!emailId) return NextResponse.json({ ok: true, ignored: "no email id" });

        try {
            const { data: mail, error } = await resend.emails.receiving.get(emailId);
            if (error || !mail) throw new Error(`fetch received email: ${error?.message || "empty"}`);

            const subject = mail.subject || "";
            const text = mail.text || htmlToText(mail.html || "");
            const from = mail.from || event.data?.from || "";
            const kind = isTcgSaleEmail({ subject, text })
                ? "tcg_sale"
                : isTcgMessageEmail({ subject, from }) ? "tcg_message"
                : /forwarding-noreply@google\.com/i.test(from) ? "gmail_forward_confirm" : "other";

            const inserted = await db.query(
                `INSERT INTO inbound_email (id, from_address, to_addresses, subject, text_body, html_body, kind)
                 VALUES ($1, $2, $3, $4, $5, $6, $7)
                 ON CONFLICT (id) DO NOTHING
                 RETURNING id`,
                [emailId, from, mail.to || [], subject, text, mail.html || null, kind]
            );
            if (inserted.length && kind === "tcg_message") {
                const msg = parseTcgMessageEmail({ subject, text });
                const said = [msg.topic, msg.message].filter(Boolean).join(": ") || "Tap to read it.";
                const push = await sendAdminPush({
                    title: `TCGplayer message from ${msg.buyer || "a buyer"}`,
                    body: said.length > 300 ? `${said.slice(0, 299)}…` : said,
                    route: "tcgplayer:messages",
                    channels: ["full"],
                    sound: { kind: "message" },
                });
                logger.info("tcg buyer message", { order: msg.orderNumber, push });
                return NextResponse.json({ ok: true, kind, order: msg.orderNumber });
            }
            if (!inserted.length || kind !== "tcg_sale") return NextResponse.json({ ok: true, kind });

            const sale = parseTcgSaleEmail(text);
            if (!sale.orderNumber) {
                await db.query(`UPDATE inbound_email SET error = $2 WHERE id = $1`, [emailId, "no order number found"]);
                await sendAdminPush({
                    title: "TCGplayer sale — check email",
                    body: `${subject} (couldn't read the order number)`,
                    channels: ["full", "employee"],
                });
                return NextResponse.json({ ok: true, kind, parsed: false });
            }

            const saved = await db.query(
                `INSERT INTO tcg_sale (order_number, email_id, order_date, ship_by, total_cents, items)
                 VALUES ($1, $2, $3, $4, $5, $6)
                 ON CONFLICT (order_number) DO NOTHING
                 RETURNING order_number`,
                [sale.orderNumber, emailId, sale.orderDate, sale.shipBy, sale.totalCents, JSON.stringify(sale.items)]
            );
            if (!saved.length) return NextResponse.json({ ok: true, kind, duplicate: true });

            // No alert here: the order alert goes out from queueTcgSaleForShipping, once the order is on the
            // phone's Orders screen. If it never gets there, the "needs a look" push below says so instead.
            // Ring it up in Square (and retry any earlier sale that failed to). Awaited: Vercel freezes the
            // function once the response is sent. A Square failure is stored on the row, not thrown — the sale
            // is already recorded and the shop already told.
            const square = await syncTcgSalesToSquare().catch((err) => [{ error: String(err?.message || err) }]);
            // Into the app's Orders screen, after Square so each line carries its matched catalog item and image.
            await queueTcgSalesForShipping().catch((err) => logger.warn("tcg ship queue failed", { message: String(err?.message || err) }));
            // ⚠️ A sale that did not make it into Square never reaches the ship list either, and nothing else
            // would say so — sales 4 and 5 sat stuck for hours because the email changed shape. Say it out loud.
            const after = await db.queryOne(
                `SELECT square_payment_id, square_error FROM tcg_sale WHERE order_number = $1`, [sale.orderNumber]
            ).catch(() => null);
            if (!after?.square_payment_id) {
                await sendAdminPush({
                    title: "TCGplayer sale needs a look",
                    body: `${sale.orderNumber}: ${after?.square_error || (sale.items.length ? "not rung up in Square" : "couldn't read the cards from the email")}. It's not on the ship list yet.`,
                    channels: ["full"],
                }).catch(() => {});
            }
            logger.info("tcg sale recorded", { order: sale.orderNumber, items: sale.items.length, square });
            return NextResponse.json({ ok: true, kind, order: sale.orderNumber });
        } catch (err) {
            // 500 makes Resend retry; the inserts above are idempotent.
            return internalError(err);
        }
    });
}
