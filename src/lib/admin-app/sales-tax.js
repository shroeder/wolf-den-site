import "server-only";

import { db } from "@/lib/db";
import { squareFetch } from "@/lib/consignment/square";
import { ZONE, startOfDayMillis } from "@/lib/admin-app/chicago-day.js";

// ── WHAT THE SHOP OWES THE STATE EACH MONTH ─────────────────────────────────────────────────────────────────
// Luke, 2026-12-20: "I usually just add up gross sales to pay monthly taxes, maybe u can make me a screen that
// helps me know how much I actually owe each month."
//
// Gross sales overstates it three ways, so this reads Square's own completed orders and takes each out:
//   • TCGPLAYER and WHATNOT orders (both counted in tcgplayerSales). TCGplayer is the marketplace facilitator: it charges the buyer the tax and remits it
//     itself. Those orders land in Square (src/lib/tcgplayer/square-order.js) with NO tax lines and an EXTERNAL
//     tender, so they are sales the shop made but tax it never held.
//   • GIFT CARDS and store-credit loads. Selling one is taking a deposit, not a sale; the sale happens when it
//     is spent, and is counted then.
//   • RETURNS. A refund gives the tax back to the customer, so it comes off the month it was refunded in.
//
// What is OWED is the tax Square actually collected, split by tax (state / county / city) because the
// return asks for them separately. It is only right if Square's rates are right; the screen shows the
// effective rate on taxable sales so a wrong rate is visible at a glance.
//
// Bucketed by CLOSED_AT in Chicago, the same field it is filtered by (see reports-v2 searchCompletedOrders).

const cents = (m) => Number(m?.amount || 0);
const MN_STATE_RATE = 6.875;
const monthKeyFmt = new Intl.DateTimeFormat("en-CA", { timeZone: ZONE, year: "numeric", month: "2-digit" });
const monthKey = (iso) => monthKeyFmt.format(new Date(iso)).slice(0, 7);

function monthStartKey(ms) {
    return `${monthKeyFmt.format(new Date(ms)).slice(0, 7)}-01`;
}

function shiftMonth(key, n) {
    const [y, m] = key.split("-").map(Number);
    const d = new Date(Date.UTC(y, m - 1 + n, 1));
    return `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, "0")}-01`;
}

function isMarketplace(order) {
    if (/tcgplayer|whatnot/i.test(order.source?.name || "")) return true;
    return (order.tenders || []).some((t) => t.type === "EXTERNAL" && /tcgplayer|whatnot/i.test(t.note || t.external_details?.source || ""));
}

async function locationIds() {
    const j = await squareFetch("/v2/locations");
    return (j.locations || []).map((l) => l.id).filter(Boolean);
}

async function ordersBetween(locs, startMs, endMs) {
    const out = [];
    let cursor = null;
    do {
        const page = await squareFetch("/v2/orders/search", {
            method: "POST",
            body: JSON.stringify({
                location_ids: locs,
                limit: 500,
                query: {
                    filter: {
                        date_time_filter: { closed_at: { start_at: new Date(startMs).toISOString(), end_at: new Date(endMs).toISOString() } },
                        state_filter: { states: ["COMPLETED"] },
                    },
                    sort: { sort_field: "CLOSED_AT", sort_order: "ASC" },
                },
                ...(cursor ? { cursor } : {}),
            }),
        });
        out.push(...(page.orders || []));
        cursor = page.cursor || null;
    } while (cursor);
    return out;
}

function emptyMonth(key) {
    return {
        month: key, orders: 0,
        totalSales: 0, tcgplayerSales: 0, giftCardSales: 0, returns: 0,
        yourSales: 0, taxableSales: 0, nontaxableSales: 0,
        taxCollected: 0, taxes: {},
    };
}

function addOrder(m, o) {
    m.orders += 1;
    const tcg = isMarketplace(o);
    for (const li of o.line_items || []) {
        const net = cents(li.gross_sales_money) - cents(li.total_discount_money);
        if (li.item_type === "GIFT_CARD") { m.giftCardSales += net; continue; }
        m.totalSales += net;
        if (tcg) { m.tcgplayerSales += net; continue; }
        if ((li.applied_taxes || []).length) m.taxableSales += net; else m.nontaxableSales += net;
    }
    for (const sc of o.service_charges || []) {
        const net = cents(sc.total_money) - cents(sc.total_tax_money);
        m.totalSales += net;
        if (tcg) m.tcgplayerSales += net;
        else if ((sc.applied_taxes || []).length) m.taxableSales += net; else m.nontaxableSales += net;
    }
    for (const t of o.taxes || []) {
        const k = t.name || "Sales tax";
        m.taxes[k] = m.taxes[k] || { name: k, percentage: t.percentage || null, amount: 0 };
        m.taxes[k].amount += cents(t.applied_money);
    }
    // A refund: what came back to the customer comes off this month, its tax included.
    for (const r of o.returns || []) {
        for (const rl of r.return_line_items || []) {
            const net = cents(rl.gross_return_money) - cents(rl.total_discount_money);
            if (rl.item_type === "GIFT_CARD") { m.giftCardSales -= net; continue; }
            m.returns += net;
            m.totalSales -= net;
            if (tcg) m.tcgplayerSales -= net;
            else if ((rl.applied_taxes || []).length) m.taxableSales -= net; else m.nontaxableSales -= net;
        }
        for (const t of r.return_taxes || []) {
            const k = t.name || "Sales tax";
            m.taxes[k] = m.taxes[k] || { name: k, percentage: t.percentage || null, amount: 0 };
            m.taxes[k].amount -= cents(t.applied_money);
        }
    }
}

/**
 * What the bank says went to the state, by the month it was FOR (a payment in November is October's return). The biggest one
 * in the month: a second small debit to the same department has been something else.
 */
async function paidByMonth() {
    const rows = await db.query(
        `SELECT DISTINCT ON (m) m, on_day, paid FROM (
            SELECT to_char(to_timestamp(date_ms / 1000.0) AT TIME ZONE '${ZONE}' - interval '1 month', 'YYYY-MM') AS m,
                   to_char(to_timestamp(date_ms / 1000.0) AT TIME ZONE '${ZONE}', 'Mon FMDD') AS on_day, ABS(amount)::float AS paid
              FROM ledger_entry
             WHERE amount < -1 AND category = 'Taxes'
               AND description ~* '(revenue minnesota|mn dept of reven|mn rev pay|minnesota.*revenue|mn department of revenue|minnesota department of labor|^(sales )?tax payment)') p
          ORDER BY m, paid DESC`
    ).catch(() => []);
    return new Map(rows.map((p) => [p.m, { amount: Number(p.paid), on: p.on_day }]));
}

/** The last `months` calendar months (this one, partial, first), each with what's owed and why. */
export async function salesTaxMonths({ months = 4 } = {}) {
    const n = Math.min(13, Math.max(1, Math.trunc(months) || 4));
    const thisMonth = monthStartKey(Date.now());
    const firstKey = shiftMonth(thisMonth, -(n - 1));
    const startMs = startOfDayMillis(firstKey);
    const endMs = Date.now();

    const locs = await locationIds();
    const [orders, paid] = await Promise.all([ordersBetween(locs, startMs, endMs), paidByMonth()]);

    const byMonth = new Map();
    for (let i = 0; i < n; i++) {
        const k = shiftMonth(firstKey, i).slice(0, 7);
        byMonth.set(k, emptyMonth(k));
    }
    for (const o of orders) {
        const m = byMonth.get(monthKey(o.closed_at || o.created_at));
        if (m) addOrder(m, o);
    }

    // NO USE TAX ON WHATNOT GIVEAWAYS. Luke, 2026-12-28: treat every prize as tax already paid when it was bought.
    // (Minnesota wants it only on stock bought tax-free for resale.) The prize's cost is in reports-v2.
    const toDollars = (c) => Math.round(c) / 100;
    const list = [...byMonth.values()].reverse().map((m) => {
        // Square keeps an inclusive and an exclusive tax at the same rate ("Sales Tax", "sales tax exclusive"):
        // one rate to the state, so they are merged by rate. Minnesota's own part is 6.875%; anything above it
        // is local, and the return asks for the two separately.
        const byRate = new Map();
        for (const t of Object.values(m.taxes)) {
            const pct = t.percentage != null ? Number(t.percentage) : null;
            const k = pct == null ? "?" : String(pct);
            byRate.set(k, { percentage: pct, amount: (byRate.get(k)?.amount || 0) + t.amount });
        }
        const taxes = [];
        for (const { percentage, amount } of byRate.values()) {
            if (percentage != null && percentage > MN_STATE_RATE) {
                const state = amount * (MN_STATE_RATE / percentage);
                taxes.push({ name: `Minnesota state (${MN_STATE_RATE}%)`, percentage: MN_STATE_RATE, amount: toDollars(state) });
                taxes.push({ name: `Local (${Math.round((percentage - MN_STATE_RATE) * 1000) / 1000}%)`, percentage: percentage - MN_STATE_RATE, amount: toDollars(amount - state) });
            } else {
                taxes.push({ name: percentage != null ? `Sales tax (${percentage}%)` : "Sales tax", percentage, amount: toDollars(amount) });
            }
        }
        const taxCollected = taxes.reduce((a, t) => a + t.amount, 0);
        const yourSales = m.totalSales - m.tcgplayerSales;
        return {
            month: m.month,
            partial: m.month === thisMonth.slice(0, 7),
            orders: m.orders,
            totalSales: toDollars(m.totalSales),
            tcgplayerSales: toDollars(m.tcgplayerSales),
            giftCardSales: toDollars(m.giftCardSales),
            returns: toDollars(m.returns),
            yourSales: toDollars(yourSales),
            taxableSales: toDollars(m.taxableSales),
            nontaxableSales: toDollars(m.nontaxableSales),
            taxes,
            owed: Math.round(taxCollected * 100) / 100,
            paid: paid.get(m.month) || null,
            // Tax collected over taxable sales: should sit at the shop's combined rate. Off it = a wrong rate.
            effectiveRate: m.taxableSales > 0 ? Math.round((taxCollected * 100 / m.taxableSales) * 100000) / 1000 : null,
        };
    });
    return { months: list, zone: ZONE, generatedAt: new Date().toISOString() };
}
