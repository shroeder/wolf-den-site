import "server-only";

import { db } from "@/lib/db";

// ── WHERE TCGPLAYER'S MONEY IS ───────────────────────────────────────────────────────────────────────────────
// Luke, 2026-12-30: "how much is pending and how much is in transit and how much is actually in the bank confirmed
// as one bar."
//   pending   TCGplayer hasn't sent it yet (its own estimates, after fees and refunds)
//   transit   TCGplayer sent it, the bank doesn't show it
//   bank      a deposit from TCGplayer for that exact amount is in the bank rows
//
// ⚠️ TCGPLAYER SAYING "COMPLETED" IS NOT THE BANK. Its email said $786.21 "was completed" while the bank had nothing.
// Only a ledger_entry row imported from the bank (external_id) moves a payout to "bank".

/** Bank covers this many days, or it would grow for ever and squeeze the other two off the bar. */
export const BANK_DAYS = 30;

const ISO = /^\d{4}-\d{2}-\d{2}$/;
const cents = (n) => (Number.isFinite(Number(n)) ? Math.round(Number(n)) : 0);
const sum = (rows) => rows.reduce((t, r) => t + r.cents, 0);
const clean = (rows) => (Array.isArray(rows) ? rows : []).slice(0, 500).map((r) => ({
    initiated: ISO.test(r?.initiated || "") ? r.initiated : null,
    arrives: ISO.test(r?.arrives || "") ? r.arrives : null,
    orders: cents(r?.orders),
    cents: cents(r?.cents),
}));

/** What the phone just read off TCGplayer's Payments page. */
export async function savePayouts({ pending, sent }) {
    for (const p of clean(sent)) {
        if (!p.initiated || p.cents <= 0) continue;
        await db.query(
            `INSERT INTO tcg_payout (initiated_on, amount_cents, arrives_on, orders) VALUES ($1::date, $2, $3::date, $4)
             ON CONFLICT (initiated_on, amount_cents) DO UPDATE SET arrives_on = EXCLUDED.arrives_on, orders = EXCLUDED.orders`,
            [p.initiated, p.cents, p.arrives, p.orders]
        );
    }
    await db.query(
        `INSERT INTO tcg_payout_pending (id, items, read_at) VALUES (1, $1::jsonb, NOW())
         ON CONFLICT (id) DO UPDATE SET items = EXCLUDED.items, read_at = NOW()`,
        [JSON.stringify(clean(pending).filter((p) => p.cents !== 0))]
    );
}

/** Each payout takes one bank deposit of the same amount, on or after the day it was sent. Oldest first. */
export function matchDeposits(payouts, deposits) {
    const free = [...deposits].sort((a, b) => a.on.localeCompare(b.on));
    return [...payouts].sort((a, b) => a.initiated.localeCompare(b.initiated)).map((p) => {
        const i = free.findIndex((d) => d.cents === p.cents && d.on >= p.initiated);
        return { ...p, bankedOn: i < 0 ? null : free.splice(i, 1)[0].on };
    });
}

export async function payoutSummary() {
    const [payouts, deposits, pendingRow] = await Promise.all([
        db.query(`SELECT to_char(initiated_on, 'YYYY-MM-DD') AS initiated, to_char(arrives_on, 'YYYY-MM-DD') AS arrives,
                         orders, amount_cents AS cents FROM tcg_payout`),
        // The two one-off "ACCTVERIFY" pennies are TCGplayer testing the account, not a payout.
        db.query(`SELECT to_char(to_timestamp(date_ms / 1000.0) AT TIME ZONE 'America/Chicago', 'YYYY-MM-DD') AS on_day,
                         ROUND(ABS(amount::numeric) * 100)::int AS cents
                    FROM ledger_entry
                   WHERE type = 'Income' AND external_id IS NOT NULL
                     AND description ILIKE '%tcgplayer%' AND description NOT ILIKE '%acctverify%'`),
        db.queryOne(`SELECT items, read_at,
                            to_char(read_at AT TIME ZONE 'America/Chicago', 'Mon FMDD FMHH12:MI AM') AS read_label
                       FROM tcg_payout_pending WHERE id = 1`),
    ]);
    const matched = matchDeposits(payouts, deposits.map((d) => ({ on: d.on_day, cents: d.cents })));
    const since = new Date(Date.now() - BANK_DAYS * 86400000).toISOString().slice(0, 10);
    const pending = pendingRow?.items || [];
    const transit = matched.filter((p) => !p.bankedOn);
    const bank = matched.filter((p) => p.bankedOn && p.bankedOn >= since);
    return {
        read: Boolean(pendingRow), readAt: pendingRow?.read_at || null, readLabel: pendingRow?.read_label || null,
        bankDays: BANK_DAYS,
        pendingCents: sum(pending), transitCents: sum(transit), bankCents: sum(bank),
        pending, transit, bank: bank.reverse(),
    };
}
