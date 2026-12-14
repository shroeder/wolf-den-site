// ── CARDS HELD OUT OF THE RIP POOL ───────────────────────────────────────────────────────────────────────────
// Luke, 2026-12-14, after the first TCGplayer listing: the card was still in the Virtual Rips pool — one copy
// that could sell online AND be pulled in a pack. A row in mkt_pack_holdout (migration 525) takes a Square
// variation out of the pool.
//
// ⚠️ EVERY POOL QUERY USES THIS, the same as `NOT consigned`: pricing (shelfPoolStats), the odds board, the
// "what's inside" sheet, the weight model (poolUnits) and the draw (pickWeightedVariation). Leaving it out of
// any one of them prices or shows a pool the draw does not match.
export const notHeldOut = (column = "variation_id") =>
    `NOT EXISTS (SELECT 1 FROM mkt_pack_holdout ho WHERE ho.variation_id = ${column})`;
