-- ── TOWN ORDERS ──────────────────────────────────────────────────────────────────────────────────────────────
-- Three crop requests per member per store day (farm-orders.js). Written the first time the board is read that
-- day, so what you were asked for cannot change under you, and delivery is checked against the stored row.
CREATE TABLE IF NOT EXISTS mkt_farm_order (
    buyer_id     UUID NOT NULL,
    day          DATE NOT NULL,
    slot         SMALLINT NOT NULL,          -- 0 small, 1 medium, 2 large
    items        JSONB NOT NULL,             -- [{ "crop": "corn", "qty": 4 }, ...]
    reward       JSONB NOT NULL,             -- { "gold": 120, "xp": 40, "chest": "iron" }
    delivered_at TIMESTAMPTZ,
    created_at   TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    PRIMARY KEY (buyer_id, day, slot)
);

-- ── CROSSBRED CROPS FOUND ────────────────────────────────────────────────────────────────────────────────────
-- The first time a member crossbreeds each hybrid (farm-crops.js harvestPlot). Drives the Seed Almanac.
CREATE TABLE IF NOT EXISTS mkt_farm_hybrid (
    buyer_id  UUID NOT NULL,
    hybrid_id TEXT NOT NULL,
    found_at  TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    PRIMARY KEY (buyer_id, hybrid_id)
);
