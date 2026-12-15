-- A TCGplayer sale goes into the same ship queue as a website order (the Orders screen in the admin/employee
-- app), so whoever is on shift sees it, packs it and marks it shipped. See src/lib/tcgplayer/ship-queue.js.
ALTER TABLE shop_orders ADD COLUMN IF NOT EXISTS tcg_order_number TEXT;
ALTER TABLE shop_orders ADD COLUMN IF NOT EXISTS tcg_ship_by DATE;
CREATE UNIQUE INDEX IF NOT EXISTS shop_orders_tcg_order_number ON shop_orders (tcg_order_number) WHERE tcg_order_number IS NOT NULL;
ALTER TABLE tcg_sale ADD COLUMN IF NOT EXISTS shop_order_id UUID;
