-- One row per TCGplayer reprice run from the admin app: the 30-minute timer's ("auto") and Reprice all's
-- ("manual"). The prices themselves are saved phone → TCGplayer and never pass through the site, so this log is
-- the only place to see that the timer is running and what it changed. `changes` = [{productId, name, condition,
-- qty, from, to, ok}]. A run that stopped (signed out, error) has `error` and no changes.
CREATE TABLE IF NOT EXISTS tcg_reprice_run (
    id BIGSERIAL PRIMARY KEY,
    at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    source TEXT NOT NULL,
    device TEXT,
    kept INTEGER,
    value_after NUMERIC(10, 2),
    changes JSONB NOT NULL DEFAULT '[]'::jsonb,
    error TEXT
);
CREATE INDEX IF NOT EXISTS tcg_reprice_run_at ON tcg_reprice_run (at DESC);
