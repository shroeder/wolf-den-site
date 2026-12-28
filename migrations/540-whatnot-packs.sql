-- Pack rips: a whatnot_card row can be a sealed pack sold by the dozen at a fixed price, not just one photographed card.
-- quantity = how many are held for the show (out of Square's count); live_at = when they went up, so only that show's sales count.
ALTER TABLE whatnot_card ADD COLUMN IF NOT EXISTS kind TEXT NOT NULL DEFAULT 'card';
ALTER TABLE whatnot_card ADD COLUMN IF NOT EXISTS quantity INTEGER NOT NULL DEFAULT 1;
ALTER TABLE whatnot_card ADD COLUMN IF NOT EXISTS live_at TIMESTAMPTZ;
CREATE UNIQUE INDEX IF NOT EXISTS whatnot_card_one_pack_row ON whatnot_card (variation_id) WHERE kind = 'pack';
