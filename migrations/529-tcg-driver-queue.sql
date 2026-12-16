-- The TCGplayer driver: a cloud worker (Projects/tcg-driver, on Fly) that logs in to the seller portal and does
-- what TCGplayer has no API for. Everything it does is a row here, written by the site and the app, so the
-- worker never decides anything on its own: it reads a task, does exactly that, and writes back what happened.
CREATE TABLE IF NOT EXISTS tcg_task (
    id BIGSERIAL PRIMARY KEY,
    kind TEXT NOT NULL,                     -- fetch_order | mark_shipped | refund | delist
    payload JSONB NOT NULL DEFAULT '{}',
    dedupe_key TEXT UNIQUE,                 -- the same request twice is one task
    status TEXT NOT NULL DEFAULT 'pending', -- pending | running | done | failed | blocked
    attempts INTEGER NOT NULL DEFAULT 0,
    last_error TEXT,
    result JSONB,
    run_after TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    done_at TIMESTAMPTZ
);
CREATE INDEX IF NOT EXISTS tcg_task_pending ON tcg_task (run_after) WHERE status = 'pending';

-- The worker's logged-in browser session, so it does not log in from scratch every run (a fresh login from a
-- datacenter every hour is exactly the pattern that gets flagged).
CREATE TABLE IF NOT EXISTS tcg_driver_session (
    id BOOLEAN PRIMARY KEY DEFAULT TRUE CHECK (id),
    storage_state JSONB,
    last_login_at TIMESTAMPTZ,
    last_run_at TIMESTAMPTZ,
    last_status TEXT
);

-- Which Square variations are listed on TCGplayer, as what. A store sale of one of these must come off TCGplayer.
CREATE TABLE IF NOT EXISTS tcg_listing (
    variation_id TEXT PRIMARY KEY,
    product_id TEXT NOT NULL,               -- TCGplayer productId (the TCG-<id> SKU)
    condition TEXT NOT NULL,                -- TCGplayer row name, e.g. 'Near Mint' or 'Near Mint Foil'
    quantity INTEGER NOT NULL DEFAULT 1,    -- copies of THIS variation in the TCGplayer row
    active BOOLEAN NOT NULL DEFAULT TRUE,
    listed_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    ended_at TIMESTAMPTZ,
    ended_reason TEXT                       -- sold_tcg | sold_store | delisted
);
CREATE INDEX IF NOT EXISTS tcg_listing_product ON tcg_listing (product_id, condition) WHERE active;
