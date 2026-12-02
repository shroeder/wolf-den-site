-- The Experiment Pot (kitchen-experiment.js): every three-ingredient combination a member has tried, so the
-- notebook remembers it and the pot never takes ingredients twice for the same guess.
CREATE TABLE IF NOT EXISTS mkt_kitchen_experiment (
    buyer_id   UUID NOT NULL,
    combo      TEXT NOT NULL,
    hint       SMALLINT NOT NULL DEFAULT 0,
    found      TEXT,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    PRIMARY KEY (buyer_id, combo)
);
CREATE INDEX IF NOT EXISTS mkt_kitchen_experiment_recent ON mkt_kitchen_experiment (buyer_id, created_at DESC);

-- Mastery and Experiment Pot badges. Art comes through the normal badge pipeline.
INSERT INTO mkt_badge (slug, label, description, icon, color, sort_order, admin_only, drop_only, secret) VALUES
    ('cook_signature',        'Signature Dishes', 'Earned a gold star on 10 dishes',             '🥇', '#ffd75e', 262, FALSE, FALSE, FALSE),
    ('cook_house',            'House Specials',   'Earned a gold star on 30 dishes',             '🏅', '#ffd75e', 263, FALSE, FALSE, FALSE),
    ('cook_perfected',        'The Whole Menu',   'Earned a gold star on every dish in the book', '👑', '#ffd75e', 264, FALSE, FALSE, FALSE),
    ('cook_experiment_first', 'Mad Scientist',    'Found a secret recipe in the Experiment Pot',  '🧪', '#c9a2ff', 265, FALSE, FALSE, FALSE),
    ('cook_experiment_all',   'Secret Cookbook',  'Found all twelve secret recipes',              '📕', '#c9a2ff', 266, FALSE, FALSE, FALSE)
ON CONFLICT (slug) DO UPDATE
    SET label = EXCLUDED.label, description = EXCLUDED.description, icon = EXCLUDED.icon, color = EXCLUDED.color;
