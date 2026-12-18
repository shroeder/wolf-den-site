-- The price we listed at, so the TCG screen can show and edit every live listing.
ALTER TABLE tcg_listing ADD COLUMN IF NOT EXISTS price NUMERIC;
UPDATE tcg_listing l SET price = q.listed_price FROM (
  SELECT DISTINCT ON (product_id) product_id, listed_price FROM tcg_list_queue WHERE status = 'listed' AND listed_price IS NOT NULL ORDER BY product_id, resolved_at DESC
) q WHERE l.active AND l.price IS NULL AND l.product_id = q.product_id::text;
