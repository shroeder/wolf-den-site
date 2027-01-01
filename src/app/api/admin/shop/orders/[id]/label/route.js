import { after, NextResponse } from "next/server";

import { requireAdminAccess } from "@/lib/admin/admin-auth";
import { getShopOrderById, setShopOrderShipment, setShopOrderShippingLabel, tcgTrackingRequired } from "@/lib/shop-orders";
import { sendOrderStatusEmail } from "@/lib/shop-order-email.js";
import { collectVaultCards, settlingMessage, settlingUntil } from "@/lib/marketplace/vault.js";
import { buildParcel, buyShippingLabel, getShipment, getShippingRates, isEasyPostEnabled } from "@/lib/shipping/easypost";
import { shippingBoxFor, shippingServiceByEasyPostName, shippingServiceFor } from "@/lib/shipping/own-shipping";
import { withRequestLogging } from "@/lib/server-logger";
import { whatnotRefusal } from "@/lib/whatnot/shipments.js";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

// What the common EasyPost refusals actually mean, in the words of someone standing at a counter trying to
// post a parcel. These three cover nearly every first-ever label purchase that fails.
function hintFor(error) {
    const m = String(error?.message || "").toLowerCase();
    if (/payment|billing|funds|balance|card/.test(m)) {
        return "EasyPost needs a payment method on the account before it will sell postage. "
            + "Add a card at easypost.com under Billing, then try again.";
    }
    if (/carrier account|not enabled|unauthorized|permission|ups/.test(m)) {
        return "The carrier account for this service isn't set up on EasyPost yet. "
            + "UPS GroundSaver in particular needs the UPS account enabled under Carriers.";
    }
    if (/rate|expired|not found/.test(m)) {
        return "The rate quoted at checkout is no longer on offer. The shipment needs re-rating.";
    }
    return null;
}

// ── WHY CAN THIS LABEL NOT BE BOUGHT? ────────────────────────────────────────────────────────────────────────
// ⚠️ READ-ONLY. IT BUYS NOTHING. Diagnosing a failed label meant either reading a Vercel log nobody at the
// shop has access to, or pressing Buy again and risking a real charge to find out what the error was. Neither
// is a reasonable thing to ask of somebody standing at a counter with a parcel.
//
// This asks EasyPost what it currently thinks of the shipment and reports it: whether postage already exists
// (a previous attempt that bought and failed to record), whether the rate we stored is still on offer, and
// what rates ARE on offer now.
export async function GET(request, { params }) {
    return withRequestLogging(request, "GET /api/admin/shop/orders/[id]/label", async ({ logger, internalError }) => {
        const authError = await requireAdminAccess(request, "marketplace.manage", logger);
        if (authError) return authError;

        const { id } = await params;
        try {
            const order = await getShopOrderById(id);
            if (!order) return NextResponse.json({ error: "Order not found." }, { status: 404 });

            const base = {
                orderId: id,
                easyPostConfigured: isEasyPostEnabled(),
                fulfillmentMode: order.fulfillment_mode,
                shipmentId: order.easypost_shipment_id || null,
                storedRateId: order.easypost_rate_id || null,
                storedCarrier: order.shipping_carrier || null,
                storedService: order.shipping_service || null,
                recordedLabelUrl: order.shipping_label_url || null,
            };

            if (!isEasyPostEnabled()) return NextResponse.json({ ...base, verdict: "EasyPost is not configured on the server." });
            if (!order.easypost_shipment_id) return NextResponse.json({ ...base, verdict: "This order has no EasyPost shipment." });

            const shipment = await getShipment(order.easypost_shipment_id);
            const rateStillOffered = Boolean(shipment?.rateIds?.includes(order.easypost_rate_id));

            return NextResponse.json({
                ...base,
                shipmentStatus: shipment?.status || null,
                alreadyHasPostage: Boolean(shipment?.labelUrl),
                easyPostLabelUrl: shipment?.labelUrl || null,
                trackingCode: shipment?.trackingCode || null,
                rateStillOffered,
                ratesOnOffer: shipment?.rateIds?.length ?? 0,
                paidCents: shipment?.paidCents ?? null,
                insuranceFeeCents: shipment?.insuranceFeeCents ?? 0,
                parcel: shipment?.parcel || null,
                refundStatus: shipment?.refundStatus || null,
                chargedCustomerCents: Number(order.shipping_cents) || 0,
                verdict: shipment?.labelUrl
                    ? "Postage ALREADY BOUGHT for this shipment. Pressing Buy will recover it rather than charge again."
                    : rateStillOffered
                        ? "The shipment is fine and the quoted rate is still on offer. A failure here is an account-level refusal from EasyPost (billing or carrier setup) — press Buy to see the exact message."
                        : "The rate quoted at checkout is NO LONGER on offer. The shipment needs re-rating before a label can be bought.",
            });
        } catch (error) {
            if (error?.easyPostStatus) {
                return NextResponse.json({
                    orderId: id,
                    error: error.message,
                    easyPostStatus: error.easyPostStatus,
                    hint: hintFor(error),
                    verdict: "EasyPost refused a plain read of this shipment, so the problem is the API key or the account itself, not the parcel.",
                }, { status: 502 });
            }
            return internalError(error, { event: "admin.shop.order.label.probe_failure" });
        }
    });
}

// Owner buys the EasyPost shipping label for an order (from the shipment + rate chosen at checkout),
// stores the label URL + tracking, and marks the order shipped.
export async function POST(request, { params }) {
    return withRequestLogging(request, "POST /api/admin/shop/orders/[id]/label", async ({ logger, internalError }) => {
        const authError = await requireAdminAccess(request, "marketplace.manage", logger);
        if (authError) return authError;

        if (!isEasyPostEnabled()) {
            return NextResponse.json({ error: "EasyPost is not configured." }, { status: 400 });
        }

        // ⚠️ RESOLVED OUTSIDE THE try SO THE catch CAN NAME THE ORDER. It was destructured inside, which
        // scoped it away from the error handler and left the failure log without the one field that makes it
        // findable.
        const { id } = await params;

        try {
            const order = await getShopOrderById(id);

            if (!order) {
                return NextResponse.json({ error: "Order not found." }, { status: 404 });
            }
            if (whatnotRefusal(order)) return NextResponse.json({ error: whatnotRefusal(order) }, { status: 400 });

            if (order.shipping_label_url) {
                // Already purchased — return it rather than buying a second label.
                return NextResponse.json({ order, labelUrl: order.shipping_label_url, alreadyBought: true });
            }

            // Read once, here: the envelope check needs `force`, and the body can only be read once.
            const body = await request.json().catch(() => ({}));

            // A TCGplayer order under $49.99 ships in stamped envelopes; no postage is bought for it — unless
            // staff say so (`force`: the post office rejected it, or they picked a bubble mailer).
            if (order.tcg_order_number && !tcgTrackingRequired(order) && body.force !== true) {
                return NextResponse.json({ error: "This TCGplayer order goes in stamped envelopes. Tap the buy a label button first if you want a bubble mailer." }, { status: 400 });
            }

            if (order.fulfillment_mode !== "shipping") {
                return NextResponse.json({ error: "This is a pickup order; there is nothing to post." }, { status: 400 });
            }

            const until = order.vault_order ? await settlingUntil({ orderId: id }) : null;
            if (until) return NextResponse.json({ error: settlingMessage(until) }, { status: 400 });

            // ── ⚠️ THE SHIPMENT IS MADE HERE NOW, AT THE SCALE ───────────────────────────────────────────
            // Luke, 2026-11-20: the customer picks a USPS service at a flat rate; "the actual admin and
            // employee app is where we will interact with easypost." So checkout no longer creates a
            // shipment, and the label used to need one — which is why the Buy label button vanished from
            // every order after Nov 13.
            //
            // Staff may send the weight off the scale (`weightOz`); without one the estimate is used. The
            // rate bought is the USPS service the buyer paid for; an order from before services existed is
            // Ground. A shipment that already exists is reused, never replaced — it may carry postage.

            // ── ⚠️ NO LABEL WITHOUT A SCALE READING AND A BOX ─────────────────────────────────────────────
            // Luke, 2026-11-20: "it shouldn't let us ship it unless we've weighed it and confirm the box size,
            // because we're gonna forget to do that all the time." An estimate on the label is a USPS
            // adjustment charge weeks later, or a $52.83 label on a $25 charge. Enforced here as well as in
            // the apps, so an old app version cannot buy on a guess. A bought label being recovered is exempt.
            const dimsGiven = [body?.lengthIn, body?.widthIn, body?.heightIn].every((v) => Number(v) > 0);
            const hasPostage = order.easypost_shipment_id
                ? Boolean((await getShipment(order.easypost_shipment_id).catch(() => null))?.labelUrl)
                : false;
            if (!hasPostage) {
                if (!(Number(body?.weightOz) > 0)) {
                    return NextResponse.json({ error: "Weigh the parcel and enter its weight before buying the label." }, { status: 400 });
                }
                if (!shippingBoxFor(String(body?.boxId || "")) && !dimsGiven) {
                    return NextResponse.json({ error: "Pick the box (or enter its size) before buying the label." }, { status: 400 });
                }
            }
            // ⚠️ A SHIPMENT FROM A FAILED ATTEMPT MUST NOT PIN THE OLD WEIGHT. If an earlier tap created the
            // shipment and the buy then failed, reusing it silently bought postage on that attempt's weight
            // and box, ignoring what staff just typed. An unbought shipment costs nothing, so when a new
            // weight or box arrives and the old one has no postage on it, a fresh one is made. One that DOES
            // have postage is still recovered below rather than bought twice.
            const sentParcel = Number(body?.weightOz) > 0 || Boolean(body?.boxId) || dimsGiven;
            if (sentParcel && order.easypost_shipment_id) {
                const existing = await getShipment(order.easypost_shipment_id).catch(() => null);
                if (existing && !existing.labelUrl) {
                    order.easypost_shipment_id = null;
                    order.easypost_rate_id = null;
                }
            }
            if (!order.easypost_shipment_id || !order.easypost_rate_id) {
                // The scale reading and the shop box staff picked; the estimate for anything not given.
                const estimate = buildParcel(order.items_json || []);
                const box = shippingBoxFor(String(body?.boxId || ""));
                const weighed = Number(body?.weightOz);
                const parcel = {
                    weight: Number.isFinite(weighed) && weighed > 0 ? Math.min(1120, Math.round(weighed * 10) / 10) : estimate.weight,
                    // A custom size (a box that is not one of ours) wins over the picker.
                    length: (dimsGiven ? Number(body.lengthIn) : null) ?? box?.length ?? estimate.length,
                    width: (dimsGiven ? Number(body.widthIn) : null) ?? box?.width ?? estimate.width,
                    height: (dimsGiven ? Number(body.heightIn) : null) ?? box?.height ?? estimate.height,
                };
                const quoted = await getShippingRates({
                    toAddress: {
                        name: order.shipping_name,
                        addressLine1: order.shipping_address_line1,
                        addressLine2: order.shipping_address_line2,
                        city: order.shipping_city,
                        state: order.shipping_state,
                        postalCode: order.shipping_postal_code,
                        country: order.shipping_country || "US",
                        phone: order.shipping_phone,
                    },
                    items: order.items_json || [],
                    parcel,
                });
                if (!quoted?.shipmentId) {
                    return NextResponse.json({ error: "EasyPost couldn't rate this address. Check the shipping address on the order." }, { status: 400 });
                }
                const wanted = (shippingServiceByEasyPostName(order.shipping_service) || shippingServiceFor(null)).easyPost;
                const usps = quoted.rates.filter((r) => /usps/i.test(r.carrier));
                const rate = usps.find((r) => r.service.toLowerCase() === wanted.toLowerCase())
                    || usps.find((r) => /groundadvantage/i.test(r.service))
                    || usps[0];
                if (!rate) {
                    return NextResponse.json({ error: "EasyPost returned no USPS rates for this parcel." }, { status: 400 });
                }
                const saved = await setShopOrderShipment(id, { shipmentId: quoted.shipmentId, rateId: rate.id });
                Object.assign(order, saved || { easypost_shipment_id: quoted.shipmentId, easypost_rate_id: rate.id });
            }

            // ── ⚠️ ASK EASYPOST BEFORE SPENDING ANYTHING ────────────────────────────────────
            // The order row says no label, but the order row is written AFTER the purchase — so if a
            // previous attempt bought a label and then failed on the write, the money is already gone and
            // the only record of it is at EasyPost. Buying again would charge a second time for a parcel
            // that already has postage.
            //
            // One free GET on the one operation in this app that cannot be undone.
            let label = await getShipment(order.easypost_shipment_id).catch(() => null);
            let recovered = false;

            if (label?.labelUrl) {
                recovered = true;
                logger.warn("admin.shop.order.label.recovered", {
                    orderId: id,
                    shipmentId: order.easypost_shipment_id,
                    reason: "shipment already had postage; a previous attempt bought it and failed to record it",
                });
            } else {
                // The stored rate has to still be on offer. EasyPost refuses a rate it has aged out, and
                // "rate not found" is a far less useful thing for Luke to read than this is.
                if (label?.rateIds?.length && !label.rateIds.includes(order.easypost_rate_id)) {
                    return NextResponse.json({
                        error: "The shipping rate quoted at checkout has expired, so this label can't be bought at that price. "
                            + "EasyPost will need a fresh rate for this shipment.",
                        code: "rate_expired",
                        shipmentId: order.easypost_shipment_id,
                        rateId: order.easypost_rate_id,
                    }, { status: 409 });
                }

                label = await buyShippingLabel({
                    shipmentId: order.easypost_shipment_id,
                    rateId: order.easypost_rate_id,
                    // ⚠️ A vault shipment quoted insurance to the member and stored what it charged. Buying
                    //    the label without it would mean collecting for cover we never actually bought —
                    //    on exactly the high-value cards the cover exists for. Ordinary shop orders carry 0
                    //    here and behave exactly as before.
                    //
                    // ⚠️ EASYPOST TAKES THE DECLARED VALUE, NOT THE PREMIUM. This passed insurance_cents —
                    // what the buyer paid FOR cover — so a $250 order was insured for $2.50. The value is the
                    // merchandise; a vault order has no subtotal, so its cards' values are summed instead.
                    insuranceCents: (Number(order.insurance_cents) || 0) > 0
                        ? ((Number(order.subtotal_cents) || 0)
                            || (order.items_json || []).reduce((s, i) => s + (Number(i?.valueCents) || 0), 0))
                        : 0,
                });
            }

            // ── ⚠️ WHAT WE GUESSED, AGAINST WHAT IT ACTUALLY COST ────────────────────────────────────
            // Nothing anywhere knows how big a booster box is (see the header of shipping/easypost.js), so
            // the parcel handed to EasyPost is an estimate with a deliberate safety margin on it. The only
            // way that margin ever gets tuned is by someone being able to see whether it is winning, and
            // the moment the truth exists is right here: the label has a real price on it.
            //
            // Logged rather than stored, deliberately — a column would need a migration and this answers the
            // question ("am I still eating postage?") from logs the admin already reads. If it turns out to
            // be asked weekly, THEN it earns a column.
            try {
                const chargedCents = Number(order.shipping_cents) || 0;
                const paidCents = Number(label.amountCents) || 0;
                const parcel = buildParcel(order.items_json || []);
                logger.info("admin.shop.order.label.margin", {
                    orderId: id,
                    chargedCents,
                    paidCents,
                    marginCents: chargedCents - paidCents,
                    // Negative means the shop ate the difference, which is the thing being hunted.
                    shopAteIt: paidCents > chargedCents,
                    declaredWeightOz: parcel.weight,
                    declaredBox: `${parcel.length}x${parcel.width}x${parcel.height}`,
                    carrier: label.carrier,
                    service: label.service,
                });
            } catch { /* a log that breaks a bought label is worse than no log */ }

            // ⚠️ IF THIS WRITE FAILS THE LABEL IS STILL BOUGHT. It must not take the response down with
            // it: the URL is returned either way, and the recovery path above means the next attempt finds
            // the label rather than buying another.
            let updated = null;
            try {
                updated = await setShopOrderShippingLabel(id, {
                    labelUrl: label.labelUrl,
                    trackingNumber: label.trackingCode,
                    carrier: label.carrier,
                    service: label.service,
                });
            } catch (writeError) {
                logger.error("admin.shop.order.label.record_failed", writeError, {
                    orderId: id,
                    labelUrl: label.labelUrl,
                    trackingCode: label.trackingCode,
                });
                return NextResponse.json({
                    order,
                    labelUrl: label.labelUrl,
                    trackingCode: label.trackingCode,
                    recovered,
                    warning: "The label was bought but couldn't be saved to the order. Print it from this link now "
                        + "— the order still shows as unfulfilled.",
                }, { status: 200 });
            }

            // A ripped card on its way out leaves the member's vault, same as marking the order shipped by hand.
            if (order.vault_order) {
                await collectVaultCards({ orderId: id, by: "label" }).catch((e) =>
                    logger.error("admin.shop.order.label.vault_collect_failed", e, { orderId: id }));
            }

            // Buying a label is the SECOND way an order becomes "shipped" (the status dropdown is the
            // other), and it's the one that has the tracking number, so the customer hears it from here.
            // Guarded by the already-bought early return above, so one label = one email.
            if (order.fulfillment_status !== "shipped") {
                after(async () => {
                    try {
                        await sendOrderStatusEmail(updated, "shipped");
                    } catch (emailError) {
                        logger.warn("admin.shop.order.label.ship_email_failed", {
                            orderId: id,
                            errorMessage: emailError instanceof Error ? emailError.message : "unknown_error",
                        });
                    }
                });
            }

            return NextResponse.json({
                order: updated, labelUrl: label.labelUrl, trackingCode: label.trackingCode, recovered,
            });
        } catch (error) {
            // ── ⚠️ THE REAL REASON, NOT "Internal Server Error" ───────────────────────────────────
            // This endpoint is owner-and-staff only, and the generic 500 body meant the one person who could
            // actually fix the problem was the one person not allowed to see it — the EasyPost message sat
            // in a Vercel log needing dashboard access to read. There is nothing here worth hiding from the
            // people who run the shop.
            if (error?.easyPostStatus) {
                logger.error("admin.shop.order.label.easypost_failed", error, {
                    orderId: id,
                    easyPostStatus: error.easyPostStatus,
                    easyPostCode: error.easyPostCode || null,
                });
                return NextResponse.json({
                    error: error.message,
                    code: error.easyPostCode || "easypost_error",
                    // The three that account for almost every failed first purchase, named so nobody has to
                    // go and look them up.
                    hint: hintFor(error),
                    easyPostStatus: error.easyPostStatus,
                }, { status: 502 });
            }
            return internalError(error, { event: "admin.shop.order.label.failure" });
        }
    });
}
