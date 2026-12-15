-- A TCGplayer sale becomes a Square order paid with an EXTERNAL "TCGplayer" tender, so it lands in the same
-- sales reports as the register. See src/lib/tcgplayer/square-order.js.
ALTER TABLE tcg_sale ADD COLUMN IF NOT EXISTS square_order_id TEXT;
ALTER TABLE tcg_sale ADD COLUMN IF NOT EXISTS square_payment_id TEXT;
ALTER TABLE tcg_sale ADD COLUMN IF NOT EXISTS square_error TEXT;
ALTER TABLE tcg_sale ADD COLUMN IF NOT EXISTS fee_cents INTEGER;      -- TCGplayer's cut, estimated from its fee schedule
ALTER TABLE tcg_sale ADD COLUMN IF NOT EXISTS lines JSONB;           -- [{ name, variationId|null, cents }] as sent to Square
