-- One row per tax year: Square's side of Schedule C (sales, fees, and the stock on the shelf at cost), rewritten every night
-- just before midnight, so the last write of the year IS the December 31 stock count. "answers" is what only Luke knows.
CREATE TABLE IF NOT EXISTS tax_year (
    year INTEGER PRIMARY KEY,
    sales JSONB,
    stock JSONB,
    stock_at TIMESTAMPTZ,
    answers JSONB NOT NULL DEFAULT '{}'::jsonb,
    updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
