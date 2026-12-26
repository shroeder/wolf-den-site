import "server-only";

import { createHmac, timingSafeEqual } from "node:crypto";

// ── THE ENVELOPE STICKER ─────────────────────────────────────────────────────────────────────────────────────
// A cheap order (a few singles) goes in a plain envelope with a stamp, not a $4-5 label. Luke, 2026-12-16: print
// the "from" and the "to" on one 4x6 shipping-label sticker and lay it SIDEWAYS on the envelope.
//
// The app's printer downloads a PNG from a URL with no login (ShippingLabelPrinter.printUrl — that is how
// EasyPost's labels arrive), so this URL is signed instead: the signature IS the permission, and it carries a
// customer's address, so it is only ever handed to the admin app.
const SECRET = () => process.env.SHOP_CUSTOMER_SESSION_SECRET || process.env.CONSIGNMENT_SESSION_SECRET || "";
const sign = (orderId) => createHmac("sha256", SECRET()).update(`envelope:${orderId}`).digest("base64url");

/** `n` of `of`: an order split over several envelopes gets one sticker each, marked "1 of 3". */
export function envelopeLabelUrl(orderId, n = 1, of = 1) {
    if (!orderId || !SECRET()) return null;
    const base = process.env.NEXT_PUBLIC_SITE_URL || "https://www.wolfdengamingmn.com";
    return `${base.replace(/\/$/, "")}/api/shop/envelope/${encodeURIComponent(orderId)}?sig=${sign(orderId)}${of > 1 ? `&n=${n}&of=${of}` : ""}`;
}

export function envelopeSigOk(orderId, sig) {
    if (!orderId || !sig || !SECRET()) return false;
    const a = Buffer.from(sign(orderId));
    const b = Buffer.from(String(sig));
    return a.length === b.length && timingSafeEqual(a, b);
}
