-- A listing TCGplayer never showed (ended_reason 'never_listed') stays on the TCG screen, with its picture, until
-- someone answers it — List again or Keep in store (Luke, 2026-12-18: "Can it remind me in the tcg area with a
-- picture"). seen_at is that answer.
ALTER TABLE tcg_listing ADD COLUMN IF NOT EXISTS seen_at TIMESTAMPTZ;
