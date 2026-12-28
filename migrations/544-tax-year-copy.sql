-- Dated copies of everything the tax form is built from: the finished form, every book entry, every trade, and the shelf
-- item by item with names. The books stay editable after New Year's; these don't change. Never overwrite an older date.
CREATE TABLE IF NOT EXISTS tax_year_copy (
    year INTEGER NOT NULL,
    taken_on DATE NOT NULL,
    data JSONB NOT NULL,
    taken_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    PRIMARY KEY (year, taken_on)
);
