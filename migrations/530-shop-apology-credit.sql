-- "Sorry, we were out of that card": $5 of store credit, offered in the apology email for an order we could not
-- fill. One row per order, claimed once by whichever signed-in member opens the link first.
CREATE TABLE IF NOT EXISTS shop_apology_credit (
    token TEXT PRIMARY KEY,
    order_id UUID NOT NULL UNIQUE,
    cents INTEGER NOT NULL,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    claimed_by UUID,
    claimed_at TIMESTAMPTZ
);
