-- ── PET EXPEDITIONS ──────────────────────────────────────────────────────────────────────────────────────────
-- Replaces the daily petting and farm-rating chores (pet-expeditions.js). A member sends a pet out to one of
-- three places for 2, 8 or 24 hours; it comes back with loot that fits the place and XP for the pet.
--
-- pet_owner_id is the member who OWNS the pet. It equals buyer_id unless the pet was borrowed from somebody
-- else, in which case the owner's pet gets a share of the XP and the owner a cut of the gold.
CREATE TABLE IF NOT EXISTS mkt_pet_expedition (
    id           BIGSERIAL PRIMARY KEY,
    buyer_id     UUID NOT NULL,
    pet_id       TEXT NOT NULL,
    pet_owner_id UUID NOT NULL,
    zone         TEXT NOT NULL,
    hours        SMALLINT NOT NULL,
    started_at   TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    ends_at      TIMESTAMPTZ NOT NULL,
    claimed_at   TIMESTAMPTZ,
    loot         JSONB
);

-- The open trips for a member: what the screen reads, and the slot count.
CREATE INDEX IF NOT EXISTS mkt_pet_expedition_open ON mkt_pet_expedition (buyer_id) WHERE claimed_at IS NULL;

-- One trip at a time per pet, per member sending it. A member borrowing your pet does not stop you sending
-- your own; it is their copy of the walk.
CREATE UNIQUE INDEX IF NOT EXISTS mkt_pet_expedition_one_trip
    ON mkt_pet_expedition (buyer_id, pet_owner_id, pet_id) WHERE claimed_at IS NULL;
