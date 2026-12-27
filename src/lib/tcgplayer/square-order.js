import "server-only";

import { db } from "@/lib/db";
import { squareFetch } from "@/lib/consignment/square.js";

// ── A TCGPLAYER SALE, RUNG UP IN SQUARE ──────────────────────────────────────────────────────────────────────
// Every sales report (Today, 7-day, Reports, category breakdowns, FIFO) walks SQUARE ORDERS, so a sale that
// never becomes one is invisible to all of them. Each tcg_sale becomes a Square order bound to the catalog
// variation, paid with an EXTERNAL tender named "TCGplayer", with no tax lines — TCGplayer collects and remits
// the tax as the marketplace facilitator, so it is not ours to report.
//
// ⚠️ STOCK. A card listed on TCGplayer was already set to 0 in Square when it was listed (Square stock decides
// the shelf, the site and Virtual Rips, so a listed card must not show there). Paying an order that carries a
// catalog line makes Square decrement on its own (see the double-decrement incident), which takes it to -1.
// So after the payment the count is put back to 0. A recount UP is not a consumption in stock-moves.js, so it
// spends no FIFO batch; the listing's recount to 0 already did.
//
// ⚠️ MATCHING. The sale email names the card and condition but not TCGplayer's product id, so the variation is
// found by name: a variation at 0 or below (listed cards were zeroed), whose name starts with the card name,
// preferring the condition's abbreviation and the most recently changed. No match → a plain named line, still
// in the report, just uncategorised; `lines` on the row records which it was.
// Two lines of one order never share a copy, and a copy listed in exactly that condition comes first. It is still a
// guess between printings: order-lines.js corrects the order from TCGplayer's product ids once the phone reads it.

const LOCATION_ID = process.env.NEXT_PUBLIC_SQUARE_LOCATION_ID || "L8WYW1RYVANBQ";
const SHIPPING_CENTS = 99; // our TCGplayer shipping setting (Small), charged once per order
const CONDITION_ABBR = {
    "near mint": "NM", "lightly played": "LP", "moderately played": "MP", "heavily played": "HP", damaged: "DMG",
};

async function findVariation(name, condition, taken = []) {
    // The base condition only: "Near Mint Reverse Holofoil" is NM. The printing is not in our item names.
    const c = String(condition || "").toLowerCase();
    const base = Object.keys(CONDITION_ABBR).find((k) => c.startsWith(k));
    const abbr = base ? CONDITION_ABBR[base] : "";
    // First, our open listings by TCGplayer's own product name. A card added to Square and listed minutes ago isn't in
    // inventory_feed yet, or still shows its old count there, so the search below can't see it (Luke, 2026-12-27).
    const listed = await db.queryOne(
        `SELECT l.variation_id, c.name, COALESCE(l.price, f.price) AS price
           FROM tcg_listing l
           JOIN tcg_cards c ON c.id = CASE WHEN l.product_id ~ '^[0-9]+$' THEN l.product_id::bigint END
           LEFT JOIN inventory_feed f ON f.variation_id = l.variation_id
          WHERE l.active AND c.name = $1 AND l.condition = $2 AND NOT (l.variation_id = ANY($3))
          ORDER BY l.listed_at LIMIT 1`,
        [name, String(condition || ""), taken]
    );
    if (listed) return listed;
    // A variation we know we listed (tcg_listing) beats a same-named one that merely happens to be at 0.
    const rows = await db.query(
        `SELECT f.variation_id, f.name, f.price
           FROM inventory_feed f
           LEFT JOIN tcg_listing l ON l.variation_id = f.variation_id AND l.active
          WHERE (f.name ILIKE $1 || ' %' OR f.name ILIKE $1) AND f.quantity <= 0
            AND NOT (f.variation_id = ANY($4))
          ORDER BY (l.variation_id IS NOT NULL) DESC, (l.condition = $3) DESC NULLS LAST, (f.name ~* ('\\m' || $2 || '\\M')) DESC NULLS LAST,
                   f.last_change_at DESC NULLS LAST
          LIMIT 1`,
        [name.replace(/[%_]/g, "\\$&"), abbr || "~none~", String(condition || ""), taken]
    );
    return rows[0] || null;
}

// TCGplayer's cut. The published schedule (10.75% commission + 2.5% + $0.30) came in 13-18 cents LOW on all three
// first sales; their order pages showed $5.24 / $1.90 / $3.56 on $36.75 / $11.87 / $24.38, which is 13.45% of the
// order total + $0.30 to within 2 cents. Still an estimate — the order page is the truth.
function estimateFeeCents(_lines, totalCents) {
    return Math.round(totalCents * 0.1345) + 30;
}

async function fixNegativeStock(variationIds) {
    if (!variationIds.length) return;
    // Square's own decrement lands a moment after the payment completes.
    await new Promise((r) => setTimeout(r, 2500));
    const counts = await squareFetch("/v2/inventory/counts/batch-retrieve", {
        method: "POST",
        body: JSON.stringify({ catalog_object_ids: variationIds, location_ids: [LOCATION_ID] }),
    });
    const now = new Date().toISOString();
    const changes = (counts?.counts || [])
        .filter((c) => c.state === "IN_STOCK" && Number(c.quantity) < 0)
        .map((c) => ({
            type: "PHYSICAL_COUNT",
            physical_count: {
                catalog_object_id: c.catalog_object_id, location_id: LOCATION_ID, state: "IN_STOCK", quantity: "0", occurred_at: now,
            },
        }));
    if (!changes.length) return;
    await squareFetch("/v2/inventory/changes/batch-create", {
        method: "POST",
        body: JSON.stringify({ idempotency_key: `tcg-zero-${variationIds.join("-")}-${now}`.slice(0, 128), changes }),
    });
}

/** Ring one tcg_sale up in Square. Safe to call again: it skips a sale that already has a Square order. */
export async function recordTcgSaleInSquare(orderNumber) {
    const sale = await db.queryOne(`SELECT * FROM tcg_sale WHERE order_number = $1`, [orderNumber]);
    if (!sale || sale.square_payment_id) return { skipped: true };

    try {
        const items = Array.isArray(sale.items) ? sale.items : [];
        const totalCents = Number(sale.total_cents) || 0;
        const itemsCents = Math.max(0, totalCents - SHIPPING_CENTS);

        // Split the item money across the cards by their store price (one card: it gets all of it).
        const matched = [];
        for (const it of items) {
            const taken = matched.map((m) => m.v?.variation_id).filter(Boolean);
            matched.push({ it, v: await findVariation(it.name, it.condition, taken) });
        }
        const weights = matched.map(({ it, v }) => (Number(v?.price) || 1) * (Number(it.qty) || 1));
        const wSum = weights.reduce((a, b) => a + b, 0) || 1;
        let left = itemsCents;
        const lines = matched.map(({ it, v }, i) => {
            const cents = i === matched.length - 1 ? left : Math.round((itemsCents * weights[i]) / wSum);
            left -= cents;
            return { name: it.name, condition: it.condition, qty: Number(it.qty) || 1, variationId: v?.variation_id || null, cents };
        });
        if (!lines.length) throw new Error("sale has no items to ring up");

        const lineItems = lines.map((l) => {
            const unit = Math.round(l.cents / l.qty);
            const base = { quantity: String(l.qty), base_price_money: { amount: unit, currency: "USD" }, note: `TCGplayer · ${l.condition}` };
            return l.variationId ? { ...base, catalog_object_id: l.variationId } : { ...base, name: `${l.name} (TCGplayer)` };
        });

        let orderId = sale.square_order_id;
        if (!orderId) {
            const created = await squareFetch("/v2/orders", {
                method: "POST",
                body: JSON.stringify({
                    idempotency_key: `tcg-order-${orderNumber}`,
                    order: {
                        location_id: LOCATION_ID,
                        reference_id: orderNumber,
                        source: { name: "TCGplayer" },
                        line_items: lineItems,
                        service_charges: [{
                            name: "Shipping (TCGplayer)", amount_money: { amount: SHIPPING_CENTS, currency: "USD" }, calculation_phase: "TOTAL_PHASE",
                        }],
                    },
                }),
            });
            orderId = created?.order?.id;
            if (!orderId) throw new Error("Square returned no order id");
            await db.query(
                `UPDATE tcg_sale SET square_order_id = $2, lines = $3, fee_cents = $4 WHERE order_number = $1`,
                [orderNumber, orderId, JSON.stringify(lines), estimateFeeCents(lines, totalCents)]
            );
            const squareTotal = Number(created.order.total_money?.amount);
            if (squareTotal !== totalCents) throw new Error(`Square order total ${squareTotal} != TCGplayer total ${totalCents}`);
        }

        const paid = await squareFetch("/v2/payments", {
            method: "POST",
            body: JSON.stringify({
                idempotency_key: `tcg-pay-${orderNumber}`,
                source_id: "EXTERNAL",
                // source_fee_money is how the reports (server and phone) learn TCGplayer's cut: they read it
                // off the payment exactly like a card processing fee.
                external_details: {
                    type: "OTHER", source: "TCGplayer",
                    source_fee_money: { amount: estimateFeeCents(lines, totalCents), currency: "USD" },
                },
                amount_money: { amount: totalCents, currency: "USD" },
                order_id: orderId,
                location_id: LOCATION_ID,
                reference_id: orderNumber,
                autocomplete: true,
                note: `TCGplayer order ${orderNumber}`,
            }),
        });
        const paymentId = paid?.payment?.id;
        await db.query(`UPDATE tcg_sale SET square_payment_id = $2, square_error = NULL WHERE order_number = $1`, [orderNumber, paymentId]);

        await fixNegativeStock(lines.map((l) => l.variationId).filter(Boolean));
        return { orderId, paymentId, lines };
    } catch (err) {
        await db.query(`UPDATE tcg_sale SET square_error = $2 WHERE order_number = $1`, [orderNumber, String(err?.message || err).slice(0, 500)]);
        throw err;
    }
}

/** Every recorded sale not yet in Square — the webhook calls this, so a failed one is retried by the next sale. */
export async function syncTcgSalesToSquare() {
    const pending = await db.query(`SELECT order_number FROM tcg_sale WHERE square_payment_id IS NULL ORDER BY created_at`);
    const results = [];
    for (const { order_number } of pending) {
        try {
            results.push({ order: order_number, ...(await recordTcgSaleInSquare(order_number)) });
        } catch (err) {
            results.push({ order: order_number, error: String(err?.message || err) });
        }
    }
    return results;
}
