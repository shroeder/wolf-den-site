-- ⚠️ UNUSED since the revert the same day: Square stock already decides the rip pool (a card at 0 is out).
-- Kept because it is applied in production; the table is harmless and empty of readers.
-- Shelf cards held OUT of the Virtual Rips pool (pack-holdout.js). The pool is every non-consigned single on the
-- shelf, so a card listed for sale somewhere else (TCGplayer) is still pullable — one copy, two buyers. A row
-- here removes that Square variation from pricing, odds, the "what's inside" sheet and the draw alike.
CREATE TABLE IF NOT EXISTS mkt_pack_holdout (
    variation_id TEXT PRIMARY KEY,   -- inventory_feed.variation_id (Square variation)
    reason TEXT NOT NULL,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- Umbreon (13) Neo Discovery 13/75 HP, listed on TCGplayer 2026-12-14.
INSERT INTO mkt_pack_holdout (variation_id, reason)
VALUES ('C3VWMCQ4DQZF7JFNHOCBSFQS', 'Listed on TCGplayer')
ON CONFLICT (variation_id) DO NOTHING;
