import "server-only";

import { refundSquarePayment } from "@/lib/consignment/square";
import { db } from "@/lib/db";
import { parseCsv } from "@/lib/marketplace/csv-import.js";
import { whatnot } from "@/lib/whatnot/client.js";
import { settledMoney } from "@/lib/whatnot/money.js";

// ── WHAT WHATNOT REALLY KEPT ─────────────────────────────────────────────────────────────────────────────────
// A sale goes into Square with an ESTIMATED fee (money.js). Whatnot's financial report has the real one, plus refunds given
// after shipping, shipping charged to us and carrier corrections. Every 6 hours it's read into whatnot_ledger, then each
// order is worked out again so that sale - refund - fee equals what Whatnot paid. A completed Square payment can't be
// edited, so the real fee stays on whatnot_order and realFees() puts it in front of both report engines.

const DEAD = ["cancelled", "failed"];
const cents = (v) => Math.round(Number(v || 0) * 100);

async function store(csv) {
    const [head, ...body] = parseCsv(csv);
    const col = (r, n) => String(r[head.findIndex((h) => String(h).replace(/^\uFEFF/, "").trim() === n)] ?? "").trim();
    const rows = body.map((r) => ({
        id: col(r, "ledger_transaction_id"), type: col(r, "transaction_type"), at: col(r, "transaction_completed_at_utc"),
        order: col(r, "order_id") || null, shipment: col(r, "shipment_id") || null, show: col(r, "livestream_id") || null,
        amount: cents(col(r, "transaction_amount")), currency: col(r, "transaction_currency"),
    })).filter((r) => r.id && r.type)
        // One transaction can cover several orders, so its id alone would lose lines.
        .map((r) => ({ ...r, id: [r.id, r.type, r.order || r.shipment || ""].join("/") }));
    if (body.some((r) => r.length > 1) && !rows.length) throw new Error("Whatnot's financial report came in a layout we don't know.");
    if (rows.some((r) => r.currency && r.currency !== "USD")) throw new Error("Whatnot's financial report has another currency in it.");
    if (rows.length) await db.query(
        `INSERT INTO whatnot_ledger (ledger_id, type, at, order_id, shipment_id, show_id, amount_cents)
         SELECT DISTINCT ON (x.id) x.id, x.type, (NULLIF(regexp_replace(x.at, '( ?UTC|Z)$', ''), '')::timestamp) AT TIME ZONE 'UTC', x."order", x.shipment, x.show, x.amount
           FROM jsonb_to_recordset($1::jsonb) AS x(id text, type text, at text, "order" text, shipment text, show text, amount int)
         ON CONFLICT (ledger_id) DO UPDATE SET amount_cents = EXCLUDED.amount_cents, type = EXCLUDED.type`, [JSON.stringify(rows)]);
    return rows.length;
}

/** Work every order out again from its ledger lines. Same answer every time; a refund is only ever topped up. */
export async function applyLedger() {
    const orders = await db.query(
        `SELECT * FROM whatnot_order WHERE order_id IN (SELECT order_id FROM whatnot_ledger WHERE type = 'ORDER_EARNINGS') ORDER BY order_id`);
    const ledger = await db.query(`SELECT type, order_id, shipment_id, amount_cents AS amount FROM whatnot_ledger`);
    // A charge on a whole package has no order: it goes on the package's first sale, so it's counted once.
    const first = new Map();
    for (const o of orders) if (o.square_payment_id) for (const l of o.lines || []) if (l.shipmentId && !first.has(l.shipmentId)) first.set(l.shipmentId, o.order_id);
    const errors = [];
    for (const o of orders) {
        try {
            const m = settledMoney({
                item: o.item_cents, refunded: o.refunded_cents, dead: DEAD.includes(o.status) && Boolean(o.square_refund_id),
                rows: ledger.filter((l) => l.order_id === o.order_id || (!l.order_id && l.shipment_id && first.get(l.shipment_id) === o.order_id)),
            });
            if (!m) continue;
            // Refunded after it shipped: Whatnot already paid the buyer back, this is Square's record of it.
            if (o.square_payment_id && !DEAD.includes(o.status) && m.refund > o.refunded_cents) {
                await refundSquarePayment({
                    paymentId: o.square_payment_id, amountCents: m.refund - o.refunded_cents,
                    reason: `Whatnot refunded order ${o.order_id}`, idempotencyKey: `wn-back-${o.order_id}-${m.refund}`,
                });
                await db.query(`UPDATE whatnot_order SET refunded_cents = $2 WHERE order_id = $1`, [o.order_id, m.refund]);
            }
            if (o.real_fee_cents !== m.fee) await db.query(`UPDATE whatnot_order SET real_fee_cents = $2 WHERE order_id = $1`, [o.order_id, m.fee]);
        } catch (e) { errors.push(`money for ${o.order_id}: ${e.message}`); }
    }
    return errors;
}

/** Ask for the report every 6 hours, pick it up when it's ready. Each call does at most one step. */
export async function syncLedger() {
    if (!(await db.queryOne(`SELECT 1 AS yes FROM whatnot_order LIMIT 1`))) return "no sales yet";
    const s = await db.queryOne(`SELECT report_id, report_read_at FROM whatnot_sync WHERE id = 1`);
    if (s?.report_id) {
        const run = await whatnot(`/reports/${s.report_id}`);
        if (run.status === "completed" && run.report_url) {
            const res = await fetch(run.report_url, { cache: "no-store", signal: AbortSignal.timeout(60000) });
            if (!res.ok) throw new Error(`Whatnot's report didn't download (${res.status}).`);
            const n = await store(await res.text());
            const errors = await applyLedger();
            await db.query(`UPDATE whatnot_sync SET report_id = NULL, report_read_at = NOW() WHERE id = 1`);
            if (errors.length) throw new Error(errors.join("; "));
            return `read ${n} lines`;
        }
        if (["failed", "cancelled"].includes(run.status)) await db.query(`UPDATE whatnot_sync SET report_id = NULL, report_read_at = NOW() WHERE id = 1`);
        return run.status;
    }
    if (s?.report_read_at && Date.now() - new Date(s.report_read_at) < 6 * 36e5) return "up to date";
    const run = await whatnot("/reports", {
        method: "POST",
        body: { report_parameters: { report_type: "seller_financial_report", start_date: new Date(Date.now() - 60 * 864e5).toISOString(), end_date: new Date().toISOString() } },
    });
    await db.query(`UPDATE whatnot_sync SET report_id = $1 WHERE id = 1`, [run.id]);
    return "asked for it";
}

/** The real fee in cents, by Square order id and by Square payment id. Only settled orders are in it. */
export async function realFees(squareIds) {
    if (!squareIds.length) return new Map();
    const rows = await db.query(
        `SELECT square_order_id, square_payment_id, real_fee_cents FROM whatnot_order
          WHERE real_fee_cents IS NOT NULL AND (square_order_id = ANY($1) OR square_payment_id = ANY($1))`, [squareIds]);
    return new Map(rows.flatMap((r) => [[r.square_order_id, r.real_fee_cents], [r.square_payment_id, r.real_fee_cents]]));
}

/** The phone reads Square payments through the proxy: swap the estimate for the real fee on the way past. */
export async function realFeesInPayments(responseBody) {
    if (!responseBody.includes("Whatnot")) return responseBody;
    const json = JSON.parse(responseBody);
    const ours = [json.payment, ...(json.payments || [])].filter((p) => p?.external_details?.source === "Whatnot");
    const real = await realFees(ours.map((p) => p.id));
    for (const p of ours) if (real.has(p.id)) p.external_details.source_fee_money = { amount: real.get(p.id), currency: "USD" };
    return real.size ? JSON.stringify(json) : responseBody;
}

// ── GIVEAWAYS ────────────────────────────────────────────────────────────────────────────────────────────────
// Nobody pays sales tax on a prize, so the shop owes use tax on what it cost. The cost is the one the FIFO books recorded when
// the copy left Square's count, else the item's recorded cost, else what somebody typed in.
export async function giveaways() {
    return db.query(
        `SELECT o.order_id AS "orderId", o.placed_at AS at, l->>'name' AS name,
                COALESCE(o.giveaway_cost_cents, f.cost, c.unit_cost_cents)::int AS cost
           FROM whatnot_order o CROSS JOIN LATERAL jsonb_array_elements(o.lines) WITH ORDINALITY AS x(l, n)
           LEFT JOIN LATERAL (SELECT ROUND(cost_cents / NULLIF(units, 0)) AS cost FROM cogs_fifo_cost
                 WHERE variation_id = l->>'variationId' AND order_id LIKE 'inv-%' AND short_units = 0 AND sold_at <= o.placed_at ORDER BY sold_at DESC LIMIT 1) f ON TRUE
           LEFT JOIN wolfden_item_cost c ON c.variation_id = l->>'variationId'
          WHERE o.kind = 'giveaway' AND o.status IN ('pending_fulfillment', 'completed') AND (o.giveaway_cost_cents IS NULL OR n = 1)
          ORDER BY o.placed_at DESC`);
}

/** The Money tab: each show, then what Whatnot says it paid against what reached the bank. */
export async function moneySummary() {
    const [shows, given, other, paid, bank, sync] = await Promise.all([
        db.query(
            `SELECT to_char(MIN(placed_at) AT TIME ZONE 'America/Chicago', 'Mon FMDD') AS day,
                    COUNT(*) FILTER (WHERE item_cents > 0)::int AS sales, SUM(item_cents)::int AS sold,
                    SUM(refunded_cents)::int AS refunded, SUM(COALESCE(real_fee_cents, fee_cents))::int AS fees,
                    COUNT(*) FILTER (WHERE real_fee_cents IS NULL AND item_cents > 0)::int AS estimated,
                    COUNT(*) FILTER (WHERE kind = 'giveaway')::int AS giveaways
               FROM whatnot_order WHERE status IN ('pending_fulfillment', 'completed')
              GROUP BY COALESCE(show_id, 'none') ORDER BY MIN(placed_at) DESC LIMIT 30`),
        giveaways(),
        db.query(`SELECT type, SUM(amount_cents)::int AS amount FROM whatnot_ledger l
                   WHERE NOT EXISTS (SELECT 1 FROM whatnot_order o WHERE o.item_cents > 0 AND (o.order_id = l.order_id
                         OR (l.order_id IS NULL AND o.real_fee_cents IS NOT NULL AND o.lines @> jsonb_build_array(jsonb_build_object('shipmentId', l.shipment_id))))) GROUP BY type`),
        db.queryOne(`SELECT COALESCE(SUM(amount_cents), 0)::int AS cents FROM whatnot_ledger`),
        db.queryOne(`SELECT COALESCE(ROUND(SUM(amount) * 100), 0)::int AS cents, COUNT(*)::int AS n FROM ledger_entry WHERE type = 'Income' AND description ~* 'whatnot'`),
        db.queryOne(`SELECT ran_at, report_read_at, result FROM whatnot_sync WHERE id = 1`),
    ]);
    const stuck = await db.query(`SELECT order_id AS "orderId", error FROM whatnot_order WHERE error IS NOT NULL ORDER BY placed_at DESC LIMIT 10`);
    return {
        shows, other, stuck, earned: paid.cents, banked: bank.cents, deposits: bank.n,
        giveaways: { count: given.length, cost: given.reduce((a, g) => a + (g.cost || 0), 0), noCost: given.filter((g) => g.cost == null).length },
        checkedAt: sync?.ran_at || null, reportAt: sync?.report_read_at || null, problems: sync?.result?.errors || [],
    };
}
