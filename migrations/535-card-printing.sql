-- Every printing detail the scan collected, per Square variation (Luke, 2026-12-18: "we need to save all variant
-- information. Since we're collecting it, that needs to get saved somewhere so that we can reference it again").
-- The product id already carries borderless / showcase / stamped (each its own TCGplayer product); what it can't
-- carry is the FINISH (foil, reverse holofoil, 1st edition) and the language, which used to be dropped after the
-- price was picked. The SKU stays "TCG-<id>": eight readers on the site match it exactly.
CREATE TABLE IF NOT EXISTS card_printing (
  variation_id TEXT PRIMARY KEY,
  product_id BIGINT,
  finish TEXT,
  descriptors TEXT[] NOT NULL DEFAULT '{}',
  language TEXT,
  game TEXT,
  source TEXT,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
