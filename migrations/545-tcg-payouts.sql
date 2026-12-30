-- TCGplayer's money, for the bar on the app's TCG Integration screen. The phone reads TCGplayer's Payments page
-- (it has the sign-in, the server can't) and sends what it saw here. "In the bank" is never stored: it is worked
-- out from the bank's own rows in ledger_entry every time (src/lib/tcgplayer/payouts.js).
CREATE TABLE IF NOT EXISTS tcg_payout (
    initiated_on DATE NOT NULL,
    amount_cents INTEGER NOT NULL,
    arrives_on DATE,
    orders INTEGER,
    first_seen_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    PRIMARY KEY (initiated_on, amount_cents)
);
-- One row: the payouts TCGplayer hasn't sent yet, replaced on every read (they are estimates and move).
CREATE TABLE IF NOT EXISTS tcg_payout_pending (
    id INTEGER PRIMARY KEY DEFAULT 1 CHECK (id = 1),
    items JSONB NOT NULL DEFAULT '[]'::jsonb,
    read_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
