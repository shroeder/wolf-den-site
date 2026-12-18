-- Cards waiting for someone to put a hand on them before they go up on TCGplayer (Luke, 2026-12-17, after an
-- out-of-stock refund streak put the store on TCGplayer's refund hold: "a queue in the employee and admin app to
-- register them after first manually confirming we have the card in which case we will hit a button to list it").
--
-- One row per TCGplayer product + condition + foil (copies in several Square variations go up together).
--   pending  waiting to be checked; NOT for sale anywhere (Square stays at 0 for ones taken off TCGplayer)
--   listed   someone had it in hand and the app listed it (then tcg_listing has it)
--   store    someone had it and kept it for the store: Square count put back
--   missing  nobody could find it: Square stays at 0
-- tcg_condition is TCGplayer's own condition name when we know it ("Near Mint Holofoil"), so a card that was
-- listed before goes back up as the same printing.
CREATE TABLE IF NOT EXISTS tcg_list_queue (
    id BIGSERIAL PRIMARY KEY,
    product_id BIGINT NOT NULL,
    name TEXT NOT NULL,
    condition TEXT NOT NULL DEFAULT 'Near Mint',
    tcg_condition TEXT,
    foil BOOLEAN NOT NULL DEFAULT FALSE,
    game TEXT,
    variation_ids TEXT[] NOT NULL,
    qty INTEGER NOT NULL DEFAULT 1,
    store_price NUMERIC(10, 2),
    source TEXT NOT NULL,
    status TEXT NOT NULL DEFAULT 'pending',
    added_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    resolved_at TIMESTAMPTZ,
    resolved_by TEXT,
    listed_price NUMERIC(10, 2)
);
CREATE UNIQUE INDEX IF NOT EXISTS tcg_list_queue_pending ON tcg_list_queue (product_id, condition, foil) WHERE status = 'pending';
