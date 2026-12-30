import "server-only";

import { db } from "@/lib/db";
import { DEAD } from "@/lib/whatnot/orders.js";

// ── WHERE WHATNOT'S MONEY IS ─────────────────────────────────────────────────────────────────────────────────
// Luke, 2026-12-30: the TCGplayer money bar, "but for the whatnot page". Whatnot's API has no balance, no payout list and
// no payout date, so this is worked out from what we do have:
//   pending   sold, package not delivered yet, so Whatnot hasn't credited it (our estimate of its fee)
//   ready     Whatnot's own report says it's ours, or the package is delivered and the report is about to, less what has
//             reached the bank. ⚠️ WHATNOT NEVER SENDS IT BY ITSELF: a person has to request each payout. One that was
//             requested stays in here until the bank shows it, because nothing tells us it was asked for.
//   bank      a Whatnot deposit in the bank rows (the phone moves one the bank still calls pending to "in transit")

export const BANK_DAYS = 30;

const sum = (rows) => rows.reduce((t, r) => t + r.cents, 0);
const STEP = { label_generated: "label made, not scanned yet", in_transit: "in the mail", out_for_delivery: "out for delivery" };

/** The sums, with no database, so they can be checked. `packages` = unsettled sales: { who, status, sales, cents }. */
export function splitMoney({ packages, credited, deposits, since }) {
    const delivered = packages.filter((p) => p.status === "delivered");
    const pending = packages.filter((p) => p.status !== "delivered" && p.cents !== 0).map((p) => ({
        label: `${p.who || "Whatnot buyer"}, ${p.sales} ${p.sales === 1 ? "sale" : "sales"}, ${STEP[p.status] || "not shipped yet"}`, cents: p.cents,
    }));
    const ready = delivered.map((p) => ({ label: `${p.who || "Whatnot buyer"}, delivered`, cents: p.cents }));
    const balance = credited - sum(deposits);
    // Charges can land before the first sale is credited. Whatnot takes them out of what's coming.
    if (balance > 0) ready.unshift({ label: "Credited by Whatnot", cents: balance });
    else if (balance < 0) (ready.length ? ready : pending).push({ label: "Whatnot charges so far", cents: balance });
    const bank = deposits.filter((d) => d.on >= since).sort((a, b) => b.on.localeCompare(a.on)).map((d) => ({ bankedOn: d.on, cents: d.cents }));
    return { pendingCents: sum(pending), readyCents: sum(ready), bankCents: sum(bank), pending, ready, bank };
}

export async function whatnotPayouts() {
    const [packages, ledger, deposits, sync] = await Promise.all([
        db.query(
            `SELECT MAX(COALESCE(s.customer_name, o.buyer)) AS who, s.whatnot->>'status' AS status, COUNT(*)::int AS sales,
                    SUM(o.item_cents - o.refunded_cents - o.fee_cents)::int AS cents
               -- By what's IN the package, not the sale's own shipmentId: a sale read before Whatnot boxed it keeps a blank one.
               FROM whatnot_order o LEFT JOIN LATERAL (
                    SELECT p.whatnot_shipment_id, p.customer_name, p.whatnot FROM shop_orders p, jsonb_array_elements(p.items_json::jsonb) i
                     WHERE p.whatnot_shipment_id IS NOT NULL AND i->>'whatnotOrderId' = o.order_id::text
                     ORDER BY (p.fulfillment_status = 'cancelled'), p.updated_at DESC LIMIT 1) s ON TRUE
              WHERE o.real_fee_cents IS NULL AND o.item_cents > 0 AND NOT (o.status = ANY($1))
              GROUP BY COALESCE(s.whatnot_shipment_id::text, o.order_id::text), s.whatnot->>'status' ORDER BY 4 DESC`, [DEAD]),
        db.queryOne(`SELECT COALESCE(SUM(amount_cents), 0)::int AS cents FROM whatnot_ledger`),
        db.query(
            `SELECT to_char(to_timestamp(date_ms / 1000.0) AT TIME ZONE 'America/Chicago', 'YYYY-MM-DD') AS "on",
                    ROUND(ABS(amount::numeric) * 100)::int AS cents
               FROM ledger_entry WHERE type = 'Income' AND external_id IS NOT NULL AND description ~* 'whatnot' AND description !~* 'acctverify'`),
        db.queryOne(`SELECT to_char(ran_at AT TIME ZONE 'America/Chicago', 'Mon FMDD FMHH12:MI AM') AS label FROM whatnot_sync WHERE id = 1`),
    ]);
    const since = new Date(Date.now() - BANK_DAYS * 86400000).toISOString().slice(0, 10);
    return { bankDays: BANK_DAYS, readLabel: sync?.label || null, ...splitMoney({ packages, credited: ledger.cents, deposits, since }) };
}
