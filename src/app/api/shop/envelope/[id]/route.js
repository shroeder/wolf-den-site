import { ImageResponse } from "next/og";
import { createElement as h } from "react";

import { getShopOrderById } from "@/lib/shop-orders";
import { getShipFromAddress } from "@/lib/shipping/easypost";
import { envelopeSigOk } from "@/lib/shipping/envelope-label.js";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

// 6 x 4 in at 203 dpi, LANDSCAPE. The app's printer rotates a landscape image onto the 4x6 portrait sticker
// (ShippingLabelPrinter.fitToPage), so the text runs along the sticker's long side: peeled and laid sideways
// across an envelope it reads like a normally addressed letter. Pure black on white: it is a thermal printer.
const W = 1218;
const H = 812;

const line = (...parts) => parts.filter(Boolean).join(" ");

export async function GET(request, { params }) {
    const { id } = await params;
    const query = new URL(request.url).searchParams;
    const sig = query.get("sig");
    if (!envelopeSigOk(id, sig)) return new Response("Not found", { status: 404 });

    const order = await getShopOrderById(id).catch(() => null);
    if (!order?.shipping_address_line1) return new Response("No address on this order", { status: 404 });

    let from = null;
    try {
        from = getShipFromAddress();
    } catch {
        from = null;
    }

    const to = [
        order.shipping_name || order.customer_name,
        order.shipping_address_line1,
        order.shipping_address_line2,
        `${order.shipping_city || ""}, ${order.shipping_state || ""} ${order.shipping_postal_code || ""}`.trim(),
    ].filter(Boolean).map((s) => String(s).toUpperCase());

    const ret = from
        ? [from.name, line(from.street1, from.street2), `${from.city}, ${from.state} ${from.zip}`]
        : ["The Wolf Den"];

    // One of several envelopes: say so, so the buyer knows the rest is on its way.
    const n = Number(query.get("n"));
    const of = Number(query.get("of"));
    const split = Number.isInteger(n) && Number.isInteger(of) && of > 1 && of < 100 && n >= 1 && n <= of;

    const col = (lines, style) =>
        h("div", { style: { display: "flex", flexDirection: "column", ...style } },
            ...lines.map((l, k) => h("div", { key: k, style: { display: "flex" } }, l)));

    return new ImageResponse(
        h("div", { style: { width: "100%", height: "100%", display: "flex", flexDirection: "column", background: "#fff", color: "#000", padding: "56px 64px" } },
            // Return address: top-left, small, where USPS looks for it.
            col(ret, { fontSize: 34, lineHeight: 1.25 }),
            split ? h("div", { style: { display: "flex", fontSize: 30, fontWeight: 700, marginTop: 14 } }, `ENVELOPE ${n} OF ${of}`) : null,
            // Recipient: big, in a block right of centre and a little below the middle.
            h("div", { style: { display: "flex", flex: 1, alignItems: "center", paddingLeft: 300, paddingTop: 40 } },
                col(to, { fontSize: 54, fontWeight: 700, lineHeight: 1.25 })),
        ),
        { width: W, height: H, headers: { "Cache-Control": "no-store" } }
    );
}
