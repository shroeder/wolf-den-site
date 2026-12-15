-- TCGplayer sales, captured off the "Your TCGplayer.com items of X have sold!" email.
--
-- TCGplayer gives new sellers no API, so the sale email is the only signal we get. Gmail forwards anything from
-- tcgplayer.com to an address on orders.wolfdengamingmn.com; Resend receives it and posts to
-- /api/webhooks/resend-inbound, which stores the email here and records the sale. Runs on Vercel, not a PC.

-- Every email that arrives at orders.wolfdengamingmn.com, raw, so nothing is lost if the parser misses a shape
-- (and so Gmail's forwarding-confirmation code can be read back out).
CREATE TABLE IF NOT EXISTS inbound_email (
    id TEXT PRIMARY KEY,                -- Resend received-email id
    from_address TEXT,
    to_addresses TEXT[],
    subject TEXT,
    text_body TEXT,
    html_body TEXT,
    kind TEXT,                          -- 'tcg_sale' | 'gmail_forward_confirm' | 'other'
    error TEXT,                         -- parse failure, if any
    received_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS tcg_sale (
    order_number TEXT PRIMARY KEY,      -- e.g. F6683862-D85D08-066B7
    email_id TEXT REFERENCES inbound_email(id),
    order_date DATE,
    ship_by DATE,                       -- TCGplayer: ship within 48 hours of the order date
    total_cents INTEGER,
    items JSONB NOT NULL DEFAULT '[]',  -- [{ qty, name, condition }]
    shipped_at TIMESTAMPTZ,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS tcg_sale_unshipped ON tcg_sale (ship_by) WHERE shipped_at IS NULL;
