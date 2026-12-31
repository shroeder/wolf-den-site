import "server-only";

import { db } from "@/lib/db";
import { squareFetch } from "@/lib/consignment/square";
import { consignorsOwed } from "@/lib/consignment/portal-data.js";
import { ZONE, startOfDayMillis } from "@/lib/admin-app/chicago-day.js";
import { listEntries } from "@/lib/ledger/ledger.js";
import { reconcileSpend, classifySpendRow, isPlaidRow } from "@/lib/admin-app/ledger-classify.js";
import { stockAtCost } from "@/lib/admin-app/reports-v2.js";
import { salesTaxMonths } from "@/lib/admin-app/sales-tax.js";
import { realFees } from "@/lib/whatnot/ledger.js";

// ── THE SHOP'S SCHEDULE C, LINE BY LINE ─────────────────────────────────────────────────────────────────────
// Luke, 2026-12-28: "we need to figure out all the important fields that I'm going to have to fill in when we do our
// taxes." A one-owner LLC files its business on Schedule C of the owner's Form 1040, so this is that form, in its
// own order, with our number in each box and an honest word on how solid it is:
//   ready    the books answer it
//   check    we have a number, and a named reason to look at it before filing
//   you      only Luke (or Square Payroll) knows; he types it in and it is kept in tax_year.answers
//
// Rules taken from the IRS's 2026 Schedule C instructions (irs.gov/instructions/i1040sc):
//   • Sales tax collected for the state is in neither gross receipts nor the deductions.
//   • Stock is deducted when it SELLS: purchases less what is still on the shelf at cost on December 31.
//   • An item of equipment up to $2,500 can be deducted outright, as an "other expense" (de minimis safe harbor).
// Money Luke puts in or takes out is not income or an expense, so it is on no line.

const MILE_RATES = { 2026: { firstHalf: 0.725, secondHalf: 0.76 } };
const DE_MINIMIS = 2500;

const dayFmt = new Intl.DateTimeFormat("en-CA", { timeZone: ZONE, year: "numeric", month: "2-digit", day: "2-digit" });
const dayKey = (ms) => dayFmt.format(new Date(ms));
const r2 = (n) => Math.round((Number(n) || 0) * 100) / 100;
const sum = (rows, f) => rows.reduce((a, r) => a + (Number(f(r)) || 0), 0);

// What Luke can type in. `line` is where it lands.
export const ANSWERS = [
    { key: "wages", line: "26", label: "Total wages before taxes came out", help: "Square Payroll's yearly report. The bank only shows what left the account." },
    { key: "payrollTaxes", line: "23", label: "Payroll taxes the shop paid", help: "The employer's share only, from the same report." },
    { key: "milesFirstHalf", line: "9", label: "Business miles, January to June", help: "Restock runs and shows. Not driving from home to the shop.", unit: "miles" },
    { key: "milesSecondHalf", line: "9", label: "Business miles, July to December", unit: "miles" },
    { key: "takenHome", line: "36", label: "Cost of stock you kept for yourself", help: "It comes off what the shop bought." },
    { key: "ownCards", line: "36", label: "Cost of your own cards you put on the shelf", help: "What you paid for them, if they were never in the books." },
];
const ANSWER_KEYS = new Set(ANSWERS.map((a) => a.key));

/**
 * Every payment's fee for the year, and what was paid with store credit. The payments LIST carries both, a page of 100 at a time.
 *
 * ⚠️ STORE CREDIT IS NOT MONEY. Buying credit already rings up as a sale, so ringing up what it buys counts it twice; and credit
 * nobody bought (a card sold back, a prize, a trade-in at the counter) was never money at all. $2,740 of false sales in 2026.
 */
async function feesPaid(startMs, endMs) {
    let square = 0, marketplace = 0, storeCredit = 0;
    const outside = new Map();
    let cursor = "";
    do {
        const qs = new URLSearchParams({ begin_time: new Date(startMs).toISOString(), end_time: new Date(endMs).toISOString(), limit: "100", sort_order: "ASC" });
        if (cursor) qs.set("cursor", cursor);
        const page = await squareFetch(`/v2/payments?${qs}`);
        for (const p of page.payments || []) {
            if (p.status !== "COMPLETED") continue;
            for (const f of p.processing_fee || []) square += Number(f?.amount_money?.amount) || 0;
            if (/^store credit$/i.test(p.external_details?.source || "")) storeCredit += (Number(p.amount_money?.amount) || 0) - (Number(p.refunded_money?.amount) || 0);
            const cut = Number(p.external_details?.source_fee_money?.amount) || 0;
            if (cut > 0 && p.order_id) outside.set(p.order_id, cut);
        }
        cursor = page.cursor || "";
    } while (cursor);

    // The same two corrections the profit report makes: TCGplayer sales rung up before the fee went on the payment,
    // and Whatnot's real fee in place of the estimate.
    const tcg = await db.query(
        `SELECT s.square_order_id, s.fee_cents FROM tcg_sale s WHERE s.square_order_id IS NOT NULL AND s.fee_cents IS NOT NULL`
    ).catch(() => []);
    for (const t of tcg) if (!outside.has(t.square_order_id)) outside.set(t.square_order_id, Number(t.fee_cents));
    const real = outside.size ? await realFees([...outside.keys()]).catch(() => new Map()) : new Map();
    for (const [id, c] of outside) marketplace += real.has(id) ? Number(real.get(id)) : c;
    return { square: r2(square / 100), marketplace: r2(marketplace / 100), storeCredit: r2(storeCredit / 100) };
}

async function squareSales(year) {
    const now = new Date();
    const back = (now.getUTCFullYear() - year) * 12 + now.getUTCMonth() + 1;
    const [tax, fees] = await Promise.all([
        salesTaxMonths({ months: Math.min(13, back + 1) }),
        feesPaid(startOfDayMillis(`${year}-01-01`), Math.min(Date.now(), startOfDayMillis(`${year + 1}-01-01`))),
    ]);
    const months = tax.months.filter((m) => m.month.startsWith(`${year}-`));
    return {
        ...fees,
        net: r2(sum(months, (m) => m.totalSales)),
        returns: r2(sum(months, (m) => m.returns)),
        marketplaceSales: r2(sum(months, (m) => m.tcgplayerSales)),
        salesTax: r2(sum(months, (m) => m.owed)),
        months: months.length,
    };
}

/**
 * Was the shelf counted AFTER closing on December 31? ⚠️ The date alone is not enough: the backup run at 12:50 AM is dated
 * December 31 too, a whole day of sales too early. From 8 PM on is the closing count.
 */
export function countedAtClose(stockAt, year) {
    return !!stockAt && new Date(stockAt).getTime() >= startOfDayMillis(`${year + 1}-01-01`) - 4 * 3600e3;
}

/** Did last year's closing count get missed? Only January 1 can stand in for it: the shelf hasn't moved yet. */
export function missedLastCount(today, stockAt) {
    return today.slice(5) === "01-01" && !countedAtClose(stockAt, Number(today.slice(0, 4)) - 1);
}

/** The nights that keep a full copy: the last days of the year, then once more when January's stragglers are in. */
export function copyYearFor(today) {
    const [y, md] = [Number(today.slice(0, 4)), today.slice(5)];
    if (md >= "12-28") return y;
    return md === "01-01" || md === "01-31" || md === "04-15" ? y - 1 : null;
}

/**
 * The nightly record, 11:50 PM in the winter and again an hour later. Overwrites the year's row each time, so after New Year's
 * Eve it holds the December 31 shelf for good. January also refreshes last year's SALES (late refunds, Whatnot's real fees),
 * and touches its stock only when the December 31 run failed.
 */
export async function takeTaxYearSnapshot() {
    const today = dayKey(Date.now());
    const year = Number(today.slice(0, 4));
    // One at a time: all three read the whole catalog or the whole year, and Square refuses them together. The shelf goes first,
    // so it is as close to closing as it can be.
    const stock = await stockAtCost();
    const sold = await squareSales(year);
    const owed = await consignorsOwed();
    const sales = { ...sold, consignorsOwed: owed };
    if (!stock.items) throw new Error("Square returned no stock; keeping the last count");
    await db.query(
        `INSERT INTO tax_year (year, sales, stock, stock_at, updated_at) VALUES ($1, $2::jsonb, $3::jsonb, NOW(), NOW())
         ON CONFLICT (year) DO UPDATE SET sales = EXCLUDED.sales, stock = EXCLUDED.stock, stock_at = NOW(), updated_at = NOW()`,
        [year, JSON.stringify(sales), JSON.stringify(stock)]
    );
    if (today.slice(5, 7) === "01") {
        const last = await squareSales(year - 1);
        // Merged, so what was owed to consignors on December 31 survives: a January payout would wipe it from a fresh count.
        await db.query("UPDATE tax_year SET sales = COALESCE(sales, '{}'::jsonb) || $2::jsonb, updated_at = NOW() WHERE year = $1", [year - 1, JSON.stringify(last)]);
        const row = await db.queryOne("SELECT stock_at FROM tax_year WHERE year = $1", [year - 1]);
        if (row && missedLastCount(today, row.stock_at)) {
            await db.query("UPDATE tax_year SET stock = $2::jsonb, stock_at = NOW(), sales = sales || $3::jsonb WHERE year = $1",
                [year - 1, JSON.stringify(stock), JSON.stringify({ consignorsOwed: owed })]);
        }
    }
    const copied = copyYearFor(today);
    if (copied) await keepCopy(copied, today);
    return { year, stockCost: r2(stock.cost), items: stock.items, sales: sales.net, copied };
}

/** Everything the form was built from, on this date. The same night's second run replaces the first; no other day is touched. */
async function keepCopy(year, today) {
    const [form, entries, trades, saved] = await Promise.all([
        scheduleC({ year }),
        listEntries({ limit: 100000 }),
        db.query(`SELECT * FROM trade WHERE to_char(traded_at AT TIME ZONE '${ZONE}', 'YYYY') = $1`, [String(year)]),
        db.queryOne("SELECT sales, stock, stock_at, answers FROM tax_year WHERE year = $1", [year]),
    ]);
    const data = { form, entries: entries.filter((e) => dayKey(e.date).startsWith(`${year}-`)), trades, saved };
    await db.query(
        `INSERT INTO tax_year_copy (year, taken_on, data) VALUES ($1, $2::date, $3::jsonb)
         ON CONFLICT (year, taken_on) DO UPDATE SET data = EXCLUDED.data, taken_at = NOW()`,
        [year, today, JSON.stringify(data)]
    );
}

export async function saveAnswer({ year, key, value }) {
    if (!ANSWER_KEYS.has(key)) throw new Error("Unknown field");
    const n = value === null || value === "" ? null : Number(value);
    if (n !== null && (!Number.isFinite(n) || n < 0)) throw new Error("Enter a number");
    await db.query(
        `INSERT INTO tax_year (year, answers) VALUES ($1, $2::jsonb)
         ON CONFLICT (year) DO UPDATE SET answers = tax_year.answers || EXCLUDED.answers, updated_at = NOW()`,
        [year, JSON.stringify({ [key]: n })]
    );
}

// What the profit adds to the owner's own tax bill, as a range. Brackets only, and no personal income in here: it assumes one
// owner whose other income already puts the next dollar in these brackets. A new year needs its own row.
const TAX_ON_TOP = { 2026: { federal: [0.22, 0.24], state: [0.068, 0.0785] } };

export function taxOnTop(net, year) {
    const t = TAX_ON_TOP[year];
    if (!t || net === null) return null;
    if (net <= 0) return { low: 0, high: 0, rows: [], note: "The shop lost money so far, so it adds no tax. A loss can lower the tax on your main job." };
    const base = net * 0.9235;
    const self = base < 400 ? 0 : base * 0.153;
    const income = net - self / 2;
    const near = (n) => Math.round(n / 50) * 50;
    const fed = t.federal.map((r) => income * 0.8 * r); // 20% of a small business's profit is left out of federal income tax
    const state = t.state.map((r) => income * r);
    return {
        low: near(self + fed[0] + state[0]), high: near(self + fed[1] + state[1]),
        rows: [
            { label: "Social Security and Medicare", low: near(self), high: near(self) },
            { label: "Federal income tax", low: near(fed[0]), high: near(fed[1]) },
            { label: "Minnesota income tax", low: near(state[0]), high: near(state[1]) },
        ],
        note: "A rough guess, on top of the tax on your main job. It assumes you're the only owner and are in the 22% or 24% federal bracket.",
    };
}

/** What's left for Luke to do, in the order it matters. The shelf jobs go away once December 31 has passed. */
function toDo({ y, today, said, unnamedTotal }) {
    const list = [];
    if (today <= `${y}-12-31`) list.push(
        { text: "Fix the stock counts in Square by 11:50 PM on December 31", help: "The app saves whatever Square says. Start with the expensive sealed boxes.", done: false },
        { text: "Enter anything you bought this year that isn't in the books", help: "Especially cash and Venmo buys.", done: false },
        { text: "Take a few photos of your shelves on December 31", help: "Good backup if anyone ever asks.", done: false },
    );
    list.push(
        { text: "Wages and payroll taxes", help: "From Square Payroll's yearly report, in January. Type them in below.", done: said("wages") !== null && said("payrollTaxes") !== null },
        { text: "Business miles", help: "Type them in below.", done: said("milesFirstHalf") !== null || said("milesSecondHalf") !== null },
        { text: "Your own cards you put on the shelf", help: "What you paid for them. Type 0 below if there were none.", done: said("ownCards") !== null },
        { text: "Stock you kept for yourself", help: "What it cost. Type 0 below if there was none.", done: said("takenHome") !== null },
        { text: "Mystery payments", help: unnamedTotal ? `${usd(unnamedTotal)} left the bank with no reason. They're listed below.` : "All explained.", done: !unnamedTotal },
    );
    return list;
}

export async function scheduleC({ year } = {}) {
    const today = dayKey(Date.now());
    const y = Number(year) || (today.slice(5, 7) <= "10" ? Number(today.slice(0, 4)) - 1 : Number(today.slice(0, 4)));
    const [entries, rows, trades, copies, before, handed, drawerRefunds] = await Promise.all([
        listEntries({ limit: 100000 }),
        // Not the line-by-line stock list: the screen never needs it.
        db.query("SELECT sales, stock - 'lines' AS stock, stock_at, answers FROM tax_year WHERE year = $1", [y]),
        // What the shop gave for cards over the counter. The card vault's buy-backs are a game balance, not a purchase.
        db.query(
            `SELECT COALESCE(SUM(cash_total - cash_in_total), 0)::float AS cash,
                    COALESCE(SUM(gift_card_total), 0)::float AS gift_cards,
                    COALESCE(SUM(credit_total), 0)::float AS swapped
               FROM trade WHERE source <> 'vault_buyback' AND to_char(traded_at AT TIME ZONE '${ZONE}', 'YYYY') = $1`, [String(y)]),
        db.query("SELECT taken_on::text AS day FROM tax_year_copy WHERE year = $1 ORDER BY taken_on DESC LIMIT 1", [y]),
        db.queryOne("SELECT sales->'consignorsOwed' AS owed FROM tax_year WHERE year = $1", [y - 1]),
        // Stock bought partly with our own cards: the whole price is booked as a buy, so whatever cash didn't cover was cards.
        db.queryOne(
            `SELECT COALESCE(SUM(GREATEST(ABS(e.amount) - COALESCE(c.paid, 0), 0)), 0)::float AS cards
               FROM ledger_entry e
               LEFT JOIN (SELECT entry_id, ABS(SUM(amount)) AS paid FROM cash_ledger GROUP BY entry_id) c ON c.entry_id = e.entry_id
              WHERE e.type = 'Inventory'
                AND ((e.payment_method ILIKE 'cash on hand' AND e.notes LIKE '%Traded product:%') OR e.payment_method LIKE 'Trade:%')
                AND to_char(to_timestamp(e.date_ms / 1000.0) AT TIME ZONE '${ZONE}', 'YYYY') = $1`, [String(y)]),
        db.query("SELECT entry_id, ABS(amount)::float AS paid FROM cash_ledger WHERE source = 'refund' AND amount < 0 AND to_char(occurred_on, 'YYYY') = $1", [String(y)]),
    ]);
    const row = rows[0] || {};
    const sales = row.sales || null;
    const stock = row.stock || null;
    const answers = row.answers || {};
    const said = (k) => (answers[k] === null || answers[k] === undefined ? null : Number(answers[k]));
    const inYear = entries.filter((e) => dayKey(e.date).startsWith(`${y}-`));
    const recon = reconcileSpend(inYear);
    const spent = (...names) => sum(recon.buckets.filter((b) => names.includes(b.bucket)), (b) => b.amount);

    // The rule's "Consignor payouts" also catches every bare Venmo, which could be a stock buy. Only a named one counts.
    const consignorPaid = sum(inYear.filter((e) => e.type === "Expense" && !isPlaidRow(e) && /consign/i.test(e.description || "")), (e) => Math.abs(e.amount));
    // Their share of what sold is a cost the day it sells, so add what's still owed and leave out what was last year's.
    const owedNow = Array.isArray(sales?.consignorsOwed) ? sales.consignorsOwed : [];
    const consignorOwed = sum(owedNow, (c) => c.owed);
    const consignorShare = consignorPaid + consignorOwed - sum(Array.isArray(before?.owed) ? before.owed : [], (c) => c.owed);
    // Bank rows with no name on them. Nothing here is deducted until somebody says what it was.
    const unnamed = inYear.filter((e) => e.type === "Expense" && isPlaidRow(e) && Math.abs(e.amount) >= 20 && !recon.twins.has(e.entryId))
        .filter((e) => classifySpendRow(e).rule === "unidentified" || /^venmo$/i.test((e.description || "").trim()))
        .map((e) => ({ date: dayKey(e.date), amount: r2(Math.abs(e.amount)), name: (e.description || "").trim() || "No name from the bank" }))
        .sort((a, b) => b.amount - a.amount);
    // Stock charged twice within a week for the same money: a pending charge and its final one, or a buy typed in twice.
    // Still counted, because two real orders can match; the screen lists them so somebody looks.
    const stockRows = inYear.filter((e) => Math.abs(e.amount) >= 100 && !recon.twins.has(e.entryId) && classifySpendRow(e).bucket === "Inventory & stock")
        .sort((a, b) => a.date - b.date);
    const doubles = [];
    const used = new Set();
    for (const [i, a] of stockRows.entries()) {
        const b = used.has(a.entryId) ? null : stockRows.slice(i + 1).find((x) => !used.has(x.entryId)
            && Math.round(x.amount * 100) === Math.round(a.amount * 100) && x.date - a.date <= 7 * 864e5 && isPlaidRow(x) === isPlaidRow(a));
        if (!b) continue;
        used.add(b.entryId);
        doubles.push({ date: dayKey(a.date), again: dayKey(b.date), amount: r2(Math.abs(a.amount)), name: (a.description || "").trim() });
    }
    doubles.sort((a, b) => b.amount - a.amount);
    const bigGear = inYear.filter((e) => e.type === "Expense" && e.category === "Fixtures" && Math.abs(e.amount) > DE_MINIMIS);
    const gear = spent("Fixtures") - sum(bigGear, (e) => Math.abs(e.amount));

    const bought = spent("Inventory & stock");
    // ⚠️ A SWAP IS A SALE AND A PURCHASE. Goods handed over for cards ring up in Square at $0, so without adding them to line 1
    // the shop looks like it paid for the cards and gave the goods away: $15,574 of false loss in 2026. A trade paid with a
    // gift card needs nothing here: the sale is counted when the card is spent.
    // Cards handed to a supplier are the same thing, but that buy is already in the books, so only the sale half is added.
    const swapped = (trades[0]?.swapped || 0) + (handed?.cards || 0);
    const traded = (trades[0]?.cash || 0) + (trades[0]?.gift_cards || 0) + (trades[0]?.swapped || 0);
    const purchases = bought + traded + (said("ownCards") || 0) - (said("takenHome") || 0);
    const cogs = stock ? purchases + consignorShare - stock.cost : null;
    const credit = sales?.storeCredit || 0;
    // Refunds paid from the drawer never reach Square. Some are in the books and some only in the cash log, so count each entry once.
    const handRefunds = inYear.filter((e) => e.type === "Expense" && !isPlaidRow(e) && /customer refund/i.test(e.description || ""));
    const cashRefunds = sum(handRefunds, (e) => Math.abs(e.amount))
        + sum(drawerRefunds.filter((c) => !handRefunds.some((e) => e.entryId === c.entry_id)), (c) => c.paid);
    const returns = sales ? sales.returns + cashRefunds : null;
    const sold = sales ? sales.net + swapped - credit - cashRefunds : null;
    const gross = sales ? sold + returns : null;
    const income = sales && cogs !== null ? sold - cogs : null;

    const rate = MILE_RATES[y];
    const miles = said("milesFirstHalf") !== null || said("milesSecondHalf") !== null;
    const car = miles && rate ? (said("milesFirstHalf") || 0) * rate.firstHalf + (said("milesSecondHalf") || 0) * rate.secondHalf : null;
    const payrollPaid = spent("Wages", "Payroll tax");
    const payrollSaid = said("wages") !== null && said("payrollTaxes") !== null;
    const dec31 = countedAtClose(row.stock_at, y);

    const L = (line, label, amount, status, note = null) => ({ line, label, amount: amount === null ? null : r2(amount), status, note });
    const other = [
        ["Shop equipment under $2,500 each", gear], ["Software and website", spent("Software & hosting")],
        ["Shipping", spent("Shipping")], ["Bank charges", spent("Bank charges")], ["Startup costs", spent("Startup")], ["Dues", spent("Dues")],
    ].filter(([, a]) => a > 0);
    const expenses = [
        L("8", "Advertising", spent("Advertising"), "ready"),
        L("9", "Car and truck", car, "you", miles ? null : "Type in your miles below."),
        L("10", "Commissions and fees", sales ? sales.square + sales.marketplace : null, "ready",
            sales ? `Square ${usd(sales.square)}, TCGplayer and Whatnot ${usd(sales.marketplace)}. Whatnot's part is an estimate until its report comes in.` : null),
        L("13", "Depreciation", sum(bigGear, (e) => Math.abs(e.amount)), "ready", bigGear.length ? "Equipment over $2,500." : "Nothing you bought cost over $2,500, so it's all under Other expenses."),
        L("15", "Insurance", spent("Insurance", "Workers comp"), "check", spent("Workers comp") ? `Includes ${usd(spent("Workers comp"))} the bank calls Labor & Industry. It may really be a sales tax payment.` : null),
        L("20b", "Rent", spent("Rent"), "ready"),
        L("21", "Repairs", spent("Repairs & services"), "ready"),
        L("22", "Supplies", spent("Supplies"), "ready"),
        L("23", "Taxes and licenses", said("payrollTaxes"), "you", said("payrollTaxes") === null ? "Type in the shop's payroll taxes below. Sales tax does not go here." : "Payroll taxes. Sales tax does not go here."),
        L("24a", "Travel", spent("Travel"), "ready"),
        L("25", "Utilities", spent("Internet"), "ready"),
        L("26", "Wages", payrollSaid ? said("wages") : payrollPaid, payrollSaid ? "ready" : "you",
            payrollSaid ? null : "This is what left the bank for wages and payroll taxes together. The form needs them split: type both in below."),
        L("27b", "Other expenses", sum(other, (o) => o[1]), "ready", other.map(([n, a]) => `${n} ${usd(a)}`).join(", ")),
    ];
    const totalExpenses = sum(expenses, (l) => l.amount);
    const net = income === null ? null : income - totalExpenses;

    const unnamedTotal = r2(sum(unnamed, (u) => u.amount));
    const countedOn = row.stock_at ? dayKey(new Date(row.stock_at).getTime()) : null;
    // The four numbers, in Luke's words. The official lines are in `sections`.
    const simple = {
        rows: net === null ? [] : [
            { label: "What you sold, after refunds", amount: r2(sold) },
            { label: "What that stuff cost you", amount: r2(-cogs) },
            { label: "Bills for running the shop", amount: r2(-totalExpenses) },
        ],
        tax: taxOnTop(net, y),
        todo: toDo({ y, today, said, unnamedTotal }),
        saved: { copyOn: copies[0]?.day || null, countedOn, final: !!dec31, stockCost: stock ? r2(stock.cost) : null, units: stock?.units ?? null },
    };

    return {
        year: y,
        simple,
        squareAsOf: row.stock_at || null,
        net: net === null ? null : r2(net),
        sections: [
            { title: "Income", lines: [
                L("1", "Gross receipts", gross, "check", `Everything rung up in Square, with TCGplayer and Whatnot, before fees and without sales tax. Includes ${usd(swapped)} of things you swapped for cards, which Square rings at $0. Leaves out ${usd(credit)} paid with store credit, which was never new money. Compare it with the 1099-K forms you get in January.`),
                L("2", "Returns", returns, "ready", cashRefunds ? `Includes ${usd(cashRefunds)} given back in cash.` : null),
                L("4", "Cost of goods sold", cogs, "check", "From the stock section below."),
                L("7", "Gross income", income, "check"),
            ] },
            { title: "Expenses", lines: [...expenses, L("28", "Total expenses", totalExpenses, "check"), L("31", "Profit or loss", net, "check")] },
            { title: "Stock", lines: [
                L("35", "Stock on January 1", 0, "ready", "The shop opened this year."),
                L("36", "Stock you bought", purchases, "check", `Buys ${usd(bought)}, trade-ins ${usd(traded)}.`),
                L("39", "Consignors' share", consignorShare, "check",
                    `Paid ${usd(consignorPaid)}, still owed ${usd(consignorOwed)}${owedNow.length ? ` (${owedNow.map((c) => `${c.name} ${usd(c.owed)}`).join(", ")})` : ""}.`),
                L("41", "Stock left on December 31, at cost", stock ? stock.cost : null, dec31 ? "ready" : "check",
                    stock ? `${dec31 ? "Saved on December 31." : "Tonight's count so far. It saves itself on December 31."} ${stock.guessedItems ? `${stock.guessedItems} items have no cost on record, so ${usd(stock.guessedCost)} of this is a guess.` : ""}`.trim() : null),
                L("42", "Cost of goods sold", cogs, "check"),
            ] },
        ],
        header: [
            { line: "B", label: "Business code", value: "459120 (hobby, toy and game stores)" },
            { line: "F", label: "Accounting method", value: "Cash or accrual. Pick one the first year and keep it." },
            { line: "H", label: "Started this year", value: y === 2026 ? "Yes" : "No" },
            { line: "I", label: "Paid anyone $2,000 or more who isn't an employee", value: "If yes, they need a 1099-NEC" },
        ],
        questions: ANSWERS.map((a) => ({ ...a, value: said(a.key) })),
        unnamed: { total: unnamedTotal, rows: unnamed },
        doubles: { total: r2(sum(doubles, (d) => d.amount)), rows: doubles },
        facts: { swapped: r2(swapped), salesTax: sales?.salesTax ?? null, payrollPaid: r2(payrollPaid) },
    };
}

function usd(n) {
    return Number(n || 0).toLocaleString("en-US", { style: "currency", currency: "USD" });
}
