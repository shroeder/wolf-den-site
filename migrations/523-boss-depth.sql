-- Boss depth (boss-parts.js / boss-depth.js): weak points, phases and relics.

-- Damage struck into each part of a boss, and who broke it.
CREATE TABLE IF NOT EXISTS boss_part (
    boss_id    UUID NOT NULL REFERENCES boss_event(id) ON DELETE CASCADE,
    part       TEXT NOT NULL,
    dealt      BIGINT NOT NULL DEFAULT 0,
    broken_at  TIMESTAMPTZ,
    broken_by  UUID,
    PRIMARY KEY (boss_id, part)
);

-- Which form the boss is in. Its weak element moves with it (boss_event.weakness is rewritten on a change).
ALTER TABLE boss_event ADD COLUMN IF NOT EXISTS phase SMALLINT NOT NULL DEFAULT 1;
-- Portraits for the later forms: {"2": url, "3": url}. A missing one falls back to image_url.
ALTER TABLE boss_event ADD COLUMN IF NOT EXISTS phase_art JSONB NOT NULL DEFAULT '{}'::jsonb;

-- Shards of a specific boss, and the relics forged from them. One relic per boss per member.
CREATE TABLE IF NOT EXISTS mkt_boss_shard (
    buyer_id UUID NOT NULL,
    boss_id  UUID NOT NULL,
    n        INT NOT NULL DEFAULT 0,
    PRIMARY KEY (buyer_id, boss_id)
);
CREATE TABLE IF NOT EXISTS mkt_boss_relic (
    buyer_id  UUID NOT NULL,
    boss_id   UUID NOT NULL,
    boss_name TEXT NOT NULL,
    element   TEXT,
    image_url TEXT,
    forged_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    PRIMARY KEY (buyer_id, boss_id)
);

INSERT INTO mkt_badge (slug, label, description, icon, color, sort_order, admin_only, drop_only, secret) VALUES
    ('boss_part_breaker', 'Bone Breaker',  'Landed the strike that broke part of a boss', '🦴', '#e0443a', 143, FALSE, FALSE, FALSE),
    ('boss_relic_first',  'Relic Keeper',  'Forged a relic from a boss you fought',       '🏺', '#c9a2ff', 144, FALSE, FALSE, FALSE),
    ('boss_relic_five',   'Reliquary',     'Forged five boss relics',                     '🗿', '#ffd75e', 145, FALSE, FALSE, FALSE)
ON CONFLICT (slug) DO UPDATE
    SET label = EXCLUDED.label, description = EXCLUDED.description, icon = EXCLUDED.icon, color = EXCLUDED.color;
