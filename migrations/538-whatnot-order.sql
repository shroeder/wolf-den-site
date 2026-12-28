-- Whatnot sales, brought into Square (Luke, 2026-12-27: "we don't want to accidentally double sell, so we have to delist
-- and relist and handle refunds"). One row per Whatnot order; src/lib/whatnot/orders.js. Amounts are Whatnot's own, in cents.
CREATE TABLE IF NOT EXISTS whatnot_order (
    order_id TEXT PRIMARY KEY,
    status TEXT NOT NULL,              -- pending | pending_fulfillment | completed | cancelled | failed
    kind TEXT,                         -- auction | buy_it_now | giveaway | other
    show_id TEXT,
    buyer TEXT,                        -- username only, and only if Whatnot allows it
    url TEXT,
    item_cents INTEGER NOT NULL,       -- what the cards sold for, after our own coupon: the money that is ours
    shipping_cents INTEGER NOT NULL,   -- buyer's shipping and tax go to Whatnot, never to us
    tax_cents INTEGER NOT NULL,
    total_cents INTEGER NOT NULL,
    fee_cents INTEGER,                 -- estimated until Whatnot's financial report is read
    lines JSONB,                       -- [{ itemId, cardId, variationId, name, qty, cents, shipmentId }]
    placed_at TIMESTAMPTZ,
    whatnot_updated_at TIMESTAMPTZ,
    square_order_id TEXT,
    square_payment_id TEXT,
    square_refund_id TEXT,
    stock_at TIMESTAMPTZ,              -- when Square's own decrement was undone (the copy already left at listing)
    stock_done BOOLEAN NOT NULL DEFAULT FALSE,
    settled_status TEXT,               -- the status everything above was last carried out for
    error TEXT,
    working_until TIMESTAMPTZ,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
ALTER TABLE whatnot_card ADD COLUMN IF NOT EXISTS sold_order_id TEXT;
-- Webhook deliveries already seen. Ids only: the bodies can carry a buyer's name and address.
CREATE TABLE IF NOT EXISTS whatnot_event (
    webhook_id TEXT PRIMARY KEY,
    topic TEXT NOT NULL,
    subject_id TEXT,
    happened_at TIMESTAMPTZ,
    received_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    processed_at TIMESTAMPTZ,
    error TEXT
);
-- One row: how the last check went and what the key is allowed to read.
CREATE TABLE IF NOT EXISTS whatnot_sync (
    id INTEGER PRIMARY KEY DEFAULT 1 CHECK (id = 1),
    ran_at TIMESTAMPTZ,
    result JSONB,
    access JSONB,
    access_at TIMESTAMPTZ
);
