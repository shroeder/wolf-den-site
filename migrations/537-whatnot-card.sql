-- One row per PHYSICAL card photographed for a Whatnot show (Luke, 2026-12-27: "we need actual evidence of the
-- front and back of cards, and we need to integrate it into Whatnot"). Two copies = two rows, two listings.
--   ready       photographed and matched, not on Whatnot
--   publishing  being put up right now (updated_at older than 2 minutes = that attempt died; it can be retried)
--   live        an auction in the show; this copy is out of Square's count (stock_out)
--   sold        Whatnot shows none left; stays out of Square's count
--   removed     taken off this list
CREATE TABLE IF NOT EXISTS whatnot_card (
    id BIGSERIAL PRIMARY KEY,
    variation_id TEXT NOT NULL,
    tcg_product_id BIGINT,
    name TEXT NOT NULL,
    game TEXT NOT NULL,
    store_price NUMERIC(10, 2),
    start_price INTEGER NOT NULL CHECK (start_price >= 1),
    front_url TEXT NOT NULL,
    back_url TEXT NOT NULL,
    status TEXT NOT NULL DEFAULT 'ready',
    stock_out BOOLEAN NOT NULL DEFAULT FALSE,
    whatnot_product_id TEXT,
    whatnot_variant_id TEXT,
    show_id TEXT,
    last_error TEXT,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS whatnot_card_status ON whatnot_card (status);
