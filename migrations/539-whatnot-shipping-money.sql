-- Whatnot packages in the app's Shop Orders, and Whatnot's own money figures (Luke, 2026-12-27: "Continue do all the work").
-- One shop_orders row per Whatnot shipment; src/lib/whatnot/shipments.js. No street address is ever stored: it's on their label.
ALTER TABLE shop_orders ADD COLUMN IF NOT EXISTS whatnot_shipment_id TEXT;
ALTER TABLE shop_orders ADD COLUMN IF NOT EXISTS whatnot JSONB;   -- { status, dropoffDue, shipAfter, needs, url, updatedAt, itemsAt, announced, labelAskedAt }
CREATE UNIQUE INDEX IF NOT EXISTS shop_orders_whatnot_shipment ON shop_orders (whatnot_shipment_id) WHERE whatnot_shipment_id IS NOT NULL;
ALTER TABLE whatnot_order ADD COLUMN IF NOT EXISTS refunded_cents INTEGER NOT NULL DEFAULT 0;  -- refunded in Square so far
ALTER TABLE whatnot_order ADD COLUMN IF NOT EXISTS real_fee_cents INTEGER;      -- from the financial report; NULL = fee_cents is still an estimate
ALTER TABLE whatnot_order ADD COLUMN IF NOT EXISTS cancel_reason TEXT;          -- set when WE cancelled it: a damaged or missing card must not go back in stock
ALTER TABLE whatnot_order ADD COLUMN IF NOT EXISTS giveaway_cost_cents INTEGER; -- typed in, for a giveaway that wasn't one of our photographed cards
-- Whatnot's financial report, line by line (src/lib/whatnot/ledger.js). Signed cents. No buyer details.
CREATE TABLE IF NOT EXISTS whatnot_ledger (
    ledger_id TEXT PRIMARY KEY,
    type TEXT NOT NULL,
    at TIMESTAMPTZ,
    order_id TEXT,
    shipment_id TEXT,
    show_id TEXT,
    amount_cents INTEGER NOT NULL,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS whatnot_ledger_order ON whatnot_ledger (order_id);
ALTER TABLE whatnot_sync ADD COLUMN IF NOT EXISTS report_id TEXT;
ALTER TABLE whatnot_sync ADD COLUMN IF NOT EXISTS report_read_at TIMESTAMPTZ;
