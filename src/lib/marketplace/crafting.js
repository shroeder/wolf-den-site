import "server-only";

import { db } from "@/lib/db";
import { luckyChance } from "@/lib/marketplace/fortune.js";
import { fortuneFor } from "@/lib/marketplace/fortune-server.js";
import { groveToolPct } from "@/lib/marketplace/grove-tools.js";
import { itemById, STAT_META, describeStats, mergeStats, statValue, AFFIX_POOL, affixCeiling, isIntrinsicStat, pickWeightedAffix, FORGE, ascendedIdOf, canAscendItem, isAscendedId } from "@/lib/marketplace/items.js";
import { PART_TIERS } from "@/lib/marketplace/forge-parts.js";
import { rarityRank } from "@/lib/marketplace/rarity.js";
import { itemsOfSet, setOfItem, isCollectionSetItem } from "@/lib/marketplace/sets.js";
import { getEquippedIds, grantItem } from "@/lib/marketplace/inventory.js";
import { pieceById } from "@/lib/marketplace/collection-pieces.js";
import { getOwnedPieceIds, grantPiece } from "@/lib/marketplace/collection-owned.js";
import { itemSpriteMap } from "@/lib/marketplace/item-sprites.js";
import { awardXp } from "@/lib/marketplace/xp.js";
import { trackActivity } from "@/lib/marketplace/activity.js";
import { logCoin } from "@/lib/marketplace/coins.js";
import { grantEventBadge, getBadgeForge } from "@/lib/marketplace/badges.js";
import { MAX_FORGE_LEVEL } from "@/lib/marketplace/forge-rank.js";
import { collectibleById, petForgePassive, petPassiveLevelMult, FORGE_ODDS_KEYS } from "@/lib/marketplace/collectibles.js";
import { petLevelForXp } from "@/lib/marketplace/pet-level.js";
import { rollUtil, parseUtil, describeUtil, getEquippedUtilTotals, UTIL_BASE_CHANCE } from "@/lib/marketplace/item-affix.js";
import { getElementOverrides, describeItemElements, reforgeCost, DUAL_ELEMENT_CHANCE } from "@/lib/marketplace/item-element.js";
import { ELEMENTS } from "@/lib/marketplace/boss-weakness.js";
import { equippedPowers, oneIn, claimPowerUse } from "@/lib/marketplace/ascension-powers.js";
import { surpriseChest, SURPRISE_WEIGHT } from "@/lib/marketplace/chests.js";

// ── The Forge (owner-gated blacksmith): salvage → tiered parts → combine → enhance equipped gear via a timing
// mini-game. The Forge is LIVE FOR EVERY SIGNED-IN MEMBER — this line used to say the actions were
// owner-gated, which was true of the phase-1 build and has not been true for a long time. The route
// (api/marketplace/crafting) checks a session and nothing more.

// The AI-painted blacksmith-hearth backdrop for the whole experience (generated once, hardcoded like FARM_BG).
export const HEARTH_BG = "https://zqwkiqdxm2nnwwst.public.blob.vercel-storage.com/marketplace/forge/hearth-1785047633350.png";

// The parts catalog moved to forge-parts.js — a PURE module, so client screens (the mining smelt reveal)
// can draw the real sprites instead of re-typing the names. Re-exported here for existing callers.
export { PART_TIERS } from "@/lib/marketplace/forge-parts.js";

const MAX_TIER = 5;
const COMBINE_COST = 5; // 5 of tier N → 1 of tier N+1
// A forged stat tops out at +40% of its BASE value (min +1). Keeps a fully-forged item a MODEST upgrade — never
// the old runaway doubling. Past the cap the item still LEVELS (prestige border) but gains no more raw stats.
// The forge's own numbers live in items.js so arena-npc.js can build a rung that has actually been forged.
// ── NO PER-STAT CAP ──────────────────────────────────────────────────────────────────────────────────────────
// Luke, 2026-08-22: "no caps." A forged line grows for as long as you keep feeding it parts.
//
// What is still enforced, because it is a different rule and not a cap on a number: a piece can only hold
// affixCeiling(rarity) LINES. The forge fills empty sockets and does not drill new ones — otherwise a common
// item ends up carrying every stat in the game, which erases the rarity ladder from the other end. That is a
// limit on how many things a piece does, not on how big any of them gets.

// Salvaging a piece of gear → which tier + how many parts, by rarity.
//
// ⚠️ EVERY RARITY ON THE LADDER MUST BE IN HERE, AND THE MISS FAILS UPWARD. This table stopped at `eternal`
// while the ladder grew two rungs above it, and `rarityTier`'s old `|| 1` turned that gap into the cheapest
// possible answer: enhancing a CELESTIAL piece asked for Cinder Scrap, the tier-1 material, and salvaging one
// paid out the common rate. Five combines separate tier 1 from tier 5 (5^4 = 625), so the best gear in the
// game was being forged at 1/625th of its intended price — celestial_robe reached +13 for 632 Cinder Scrap
// against the 395,000 Cinder-equivalent that is actually meant to cost.
//
// rarity.js opens with the warning that predicted exactly this ("a celestial item would … reforge at the
// fallback price — and every one of those failures is silent"). The entries below close today's gap; the
// fallback below makes the NEXT rung added fail safe instead of free.
const SALVAGE = {
    common: { tier: 1, min: 1, max: 2 },
    rare: { tier: 2, min: 1, max: 3 },
    epic: { tier: 3, min: 2, max: 3 },
    legendary: { tier: 4, min: 2, max: 4 },
    mythic: { tier: 5, min: 3, max: 5 },
    ascendant: { tier: 5, min: 4, max: 6 },
    eternal: { tier: 5, min: 5, max: 7 },
    celestial: { tier: 5, min: 7, max: 10 },
    primordial: { tier: 5, min: 10, max: 14 },
};
// ── AN UNKNOWN RARITY COSTS THE MOST, NOT THE LEAST ──────────────────────────────────────────────────────────
// A rarity this table has never heard of is either a typo or a rung somebody added above the top. Pricing it
// at tier 1 makes the second case a free upgrade path that nobody notices until a member has ridden it; pricing
// it at MAX_TIER makes it expensive and visible. Wrong-and-expensive gets reported. Wrong-and-free does not.
const rarityTier = (r) => SALVAGE[r]?.tier || (rarityRank(r) > rarityRank("common") ? MAX_TIER : 1);
const randInt = (a, b) => a + Math.floor(Math.random() * (b - a + 1));
const GRADE_RANK = { good: 1, great: 2, perfect: 3, pixel: 4 };

// Move an item's Forge ENHANCEMENT (level + stat bonus + best grade) to a new owner when the item changes
// hands via trade or the auction house — so an enhanced piece stays enhanced for whoever holds it. No-op if the
// item was never enhanced. Deletes the old owner's row and upserts the new owner's.
export async function transferItemEnhancement(fromId, toId, itemId) {
    if (!fromId || !toId || !itemId || fromId === toId) return;
    const row = await db.queryOne(`DELETE FROM mkt_item_enhance WHERE buyer_id = $1 AND item_id = $2 RETURNING level, stat_bonus, best_grade, util`, [fromId, itemId]).catch(() => null);
    if (!row) return;
    const statBonus = typeof row.stat_bonus === "string" ? row.stat_bonus : JSON.stringify(row.stat_bonus || {});
    const util = row.util == null ? null : (typeof row.util === "string" ? row.util : JSON.stringify(row.util));
    await db.query(
        `INSERT INTO mkt_item_enhance (buyer_id, item_id, level, stat_bonus, best_grade, util, updated_at)
         VALUES ($1, $2, $3, $4::jsonb, $5, $6::jsonb, NOW())
         ON CONFLICT (buyer_id, item_id) DO UPDATE SET level = EXCLUDED.level, stat_bonus = EXCLUDED.stat_bonus, best_grade = EXCLUDED.best_grade, util = EXCLUDED.util, updated_at = NOW()`,
        [toId, itemId, row.level, statBonus, row.best_grade, util]
    ).catch(() => {});
}

// A member's enhancement levels keyed by item_id (for showing "⚒️ +N" on tradeable/listed gear).
export async function enhanceLevelsFor(buyerId, itemIds = []) {
    if (!buyerId || !itemIds.length) return {};
    const rows = await db.query(`SELECT item_id, level FROM mkt_item_enhance WHERE buyer_id = $1 AND item_id = ANY($2) AND level > 0`, [buyerId, itemIds]).catch(() => []);
    return Object.fromEntries(rows.map((r) => [r.item_id, Number(r.level) || 0]));
}

// Full enhancement details keyed by item_id: { level, bonus: {stat→+amount} } — so a card can show the exact
// forge bonus and the effective (base + forge) totals.
export async function enhanceDetailsFor(buyerId, itemIds = []) {
    if (!buyerId || !itemIds.length) return {};
    const rows = await db.query(`SELECT item_id, level, stat_bonus, util FROM mkt_item_enhance WHERE buyer_id = $1 AND item_id = ANY($2) AND level > 0`, [buyerId, itemIds]).catch(() => []);
    const out = {};
    for (const r of rows) out[r.item_id] = { level: Number(r.level) || 0, bonus: (typeof r.stat_bonus === "string" ? (() => { try { return JSON.parse(r.stat_bonus); } catch { return {}; } })() : (r.stat_bonus || {})), util: describeUtil(r.util) };
    return out;
}

// Blacksmith's Regalia — the "salvaging set". Pieces drop rarely from salvaging, and FINDING them is what pays:
// it is a COLLECTION now (sets.js `regalia`), so the bonus is permanent on ownership and the pieces are never
// worn, sold, salvaged or traded. It was the last non-combat set that still made you keep a forging kit and a
// fighting kit and swap between them — on five epic pieces whose combat stats you gave up to salvage well.
// The ids come from sets.js so this file never keeps a second copy of the list.
const REGALIA_IDS = itemsOfSet("regalia");
const REGALIA_DROP = 0.001; // per-salvage chance to receive an unowned Regalia piece (0.1% — a rare treasure)
// The affix pool a slot may take. Never extra_strike (a boss-only convenience), and never a stat the piece
// has no business carrying — a sword does not grant health, a helm does not sharpen your edge.
// ── ONE POOL, THE SAME ONE THE ITEMS USE ─────────────────────────────────────────────────────────────────────
// This was slot-gated — weapons rolled offence, armour rolled staying-power — and that stopped being true the
// moment items.js dropped its own slot gates on Luke's call: "there's no affixes that can only spawn on
// certain pieces." Leaving it here would have meant a helm that CAN carry Pierce could never be forged toward
// it, which is the two halves of one system disagreeing about the rules.
//
// Imported rather than restated, so there is exactly one list and the forge can never fall behind the
// catalogue when a stat is added.
const ARMOUR_SLOTS = new Set(["helmet", "chest", "belt", "boots", "back", "off_hand"]);
const addablePoolFor = () => AFFIX_POOL.filter((k) => k !== "extra_strike");

function regaliaBonus(ownedCount) {
    if (ownedCount >= 5) return { tier: 2, doubleBonus: 0.15, flatParts: 1, label: "Full set: +15% double-parts & +1 part per salvage" };
    if (ownedCount >= 3) return { tier: 1, doubleBonus: 0.1, flatParts: 0, label: "3 pieces: +10% double-parts chance" };
    return { tier: 0, doubleBonus: 0, flatParts: 0, label: "Find 3 pieces for a salvage bonus" };
}

// Owner-buyable forge upgrades. `per` = effect per level; `steady_hand` levels are combo-saves + band-widening
// applied client-side in the mini-game. Cost is gold, climbing per level.
export const FORGE_UPGRADES = {
    efficient: { name: "Efficient Salvage", desc: "Chance for DOUBLE parts when you salvage.", max: 5, per: 0.0233, base: 250, unit: "%" },
    keen_eye: { name: "Keen Eye", desc: "Chance for a BONUS higher-tier part on salvage.", max: 5, per: 0.0167, base: 300, unit: "%" },
    masters_touch: { name: "Master's Touch", desc: "Chance an enhancement improves ONE MORE STAT than your score earned.", max: 5, per: 0.015, base: 400, unit: "%" },
    steady_hand: { name: "Steady Hand", desc: "Chance a slip won't break your combo when you enhance.", max: 5, per: 0.05, base: 350, unit: "%" },
    transmute: { name: "Transmuter's Boon", desc: "Chance a combine yields TWO parts instead of one (+1% per level).", max: 5, per: 0.01, base: 300, unit: "%" },
    attune: { name: "Attunement", desc: "Chance an enhancement ATTUNES the piece — rolling a rare bonus stat for a spin-off feature (farm, pet XP, raids, sailing or the forge). +1% per level.", max: 5, per: 0.01, base: 500, unit: "%" },
};
// Themed icon + short effect label per perk, so the Perks list renders with the shared upgrade UI (like ship/dig/farm).
const UPG_EMOJI = { efficient: "🛠️", keen_eye: "👁️", masters_touch: "✨", steady_hand: "🖐️", transmute: "⚗️", attune: "🔮" };
const UPG_EFF_LABEL = { efficient: "Double-part chance", keen_eye: "Bonus-part chance", masters_touch: "Extra-stat chance", steady_hand: "Combo-save chance", transmute: "Double-combine chance", attune: "Attune chance" };
// Gold cost of the NEXT level: affordable base, doubling each level — mirrors the sailing/dig upgrade curves.
const upgCost = (u, level) => Math.round(u.base * Math.pow(2, level));
async function upgradeLevels(buyerId) {
    const rows = await db.query(`SELECT key, level FROM mkt_forge_upgrade WHERE buyer_id = $1`, [buyerId]).catch(() => []);
    const m = {};
    for (const r of rows) m[r.key] = r.level;
    return m;
}
// Perk odds = bought upgrade levels + forge bonus (badge + pet contributions; both in percentage POINTS).
const chance = (upg, key, bf) => (FORGE_UPGRADES[key].per * (upg[key] || 0)) + ((bf && bf[key]) || 0) / 100;

// Forge odds granted by every OWNED forge pet (efficient / keen_eye / masters_touch / steady_hand), summed and
// level-scaled like the pets page — in percentage POINTS, same units as getBadgeForge so they merge cleanly.
async function petForgeBonus(buyerId) {
    const [ownedRows, xpRows] = await Promise.all([
        db.query(`SELECT ref FROM mkt_cosmetic_unlock WHERE buyer_id = $1 AND category = 'pet'`, [buyerId]).catch(() => []),
        db.query(`SELECT pet_id, xp FROM mkt_pet_level WHERE buyer_id = $1`, [buyerId]).catch(() => []),
    ]);
    const xpMap = Object.fromEntries(xpRows.map((r) => [r.pet_id, r.xp]));
    const out = {};
    for (const row of ownedRows) {
        const fp = petForgePassive(collectibleById(row.ref));
        if (!fp) continue;
        const scaled = fp.value * petPassiveLevelMult(petLevelForXp(xpMap[row.ref] || 0, collectibleById(row.ref)?.rarity));
        if (fp.stat === "forgemaster") {
            // Forgeheart Wyrm's unique passive: a slice of its power boosts EVERY forge odd, not just one.
            const each = scaled * 0.5;
            for (const k of FORGE_ODDS_KEYS) out[k] = (out[k] || 0) + each;
        } else {
            out[fp.stat] = (out[fp.stat] || 0) + scaled;
        }
    }
    return out;
}
// Combined forge bonus (earned badges + owned forge pets) — the single object the odds math reads.
async function getForgeBonus(buyerId) {
    const [badge, pet] = await Promise.all([getBadgeForge(buyerId).catch(() => ({})), petForgeBonus(buyerId).catch(() => ({}))]);
    const out = { ...(badge || {}) };
    for (const [k, v] of Object.entries(pet || {})) out[k] = (out[k] || 0) + v;
    return out;
}

// Buy the next level of a forge upgrade (gold sink).
export async function buyForgeUpgrade(buyerId, key) {
    const u = FORGE_UPGRADES[key];
    if (!buyerId || !u) return { ok: false, error: "bad_upgrade" };
    const cur = (await upgradeLevels(buyerId))[key] || 0;
    if (cur >= u.max) return { ok: false, error: "maxed" };
    const cost = upgCost(u, cur);
    const paid = await db.queryOne(`UPDATE mkt_buyer SET gold = gold - $2 WHERE id = $1 AND gold >= $2 RETURNING gold`, [buyerId, cost]).catch(() => null);
    if (!paid) return { ok: false, error: "no_gold", ...(await getForgeState(buyerId)) };
    await logCoin(buyerId, -cost, "forge_upgrade", { balanceAfter: paid.gold, meta: { key, level: cur + 1 } }).catch(() => {});
    await db.query(`INSERT INTO mkt_forge_upgrade (buyer_id, key, level) VALUES ($1,$2,1) ON CONFLICT (buyer_id, key) DO UPDATE SET level = mkt_forge_upgrade.level + 1`, [buyerId, key]).catch(() => {});
    await logCraft(buyerId, "upgrade", { meta: { key, level: cur + 1 } });
    // Mastery badges: maxing THIS perk earns Artisan; maxing every perk earns Grandmaster.
    if (cur + 1 >= u.max) {
        grantEventBadge(buyerId, "forge_artisan").catch(() => {});
        const after = await upgradeLevels(buyerId);
        if (Object.keys(FORGE_UPGRADES).every((k) => (after[k] || 0) >= FORGE_UPGRADES[k].max)) grantEventBadge(buyerId, "forge_grandmaster").catch(() => {});
    }
    return { ok: true, key, level: cur + 1, ...(await getForgeState(buyerId)) };
}

// Enhance cost: parts of the item's rarity tier, quantity RAMPS UP each time you re-forge the same piece.
// Base 6, then increments of +4, +6, +8 and capped at +8/level → 6, 10, 16, 24, 32, 40, 48 … so deeper
// forges on an already-enhanced item cost progressively more. (level = the piece's current enhance level.)
function enhanceCost(item, level) {
    let qty = 6;
    for (let k = 0; k < level; k += 1) qty += Math.min(8, 4 + 2 * k);
    return { tier: rarityTier(item.rarity), qty };
}

async function logCraft(buyerId, action, { itemId = null, tier = null, score = null, grade = null, meta = null } = {}) {
    await db
        .query(`INSERT INTO mkt_craft_event (buyer_id, action, item_id, tier, score, grade, meta) VALUES ($1,$2,$3,$4,$5,$6,$7::jsonb)`, [buyerId, action, itemId, tier, score, grade, meta ? JSON.stringify(meta) : null])
        .catch(() => {});
}
export async function addParts(buyerId, tier, n) {
    if (n <= 0) return;
    await db
        .query(`INSERT INTO mkt_salvage_part (buyer_id, tier, count) VALUES ($1,$2,$3) ON CONFLICT (buyer_id, tier) DO UPDATE SET count = mkt_salvage_part.count + $3`, [buyerId, tier, n])
        .catch(() => {});
}
async function partCounts(buyerId) {
    const rows = await db.query(`SELECT tier, count FROM mkt_salvage_part WHERE buyer_id = $1`, [buyerId]).catch(() => []);
    const m = {};
    for (const r of rows) m[r.tier] = r.count;
    return m;
}
const parseBonus = (raw) => (typeof raw === "string" ? (() => { try { return JSON.parse(raw); } catch { return {}; } })() : raw || {});
// The `claimed` JSONB is an ARRAY — coerce to a real array (parseBonus defaults to {}, which isn't iterable).
const parseClaimed = (raw) => { const p = parseBonus(raw); return Array.isArray(p) ? p : []; };

// Log a forge open (for the admin adoption/abandonment funnel). Best-effort.
export async function logForgeOpen(buyerId) {
    if (buyerId) await logCraft(buyerId, "open_forge", {});
}

// ── Daily forge quests (owner-only, lives in the forge) ──
const DAY = "(NOW() AT TIME ZONE 'America/Chicago')::date";
const DAILY_FIELDS = new Set(["salvages", "enhances", "combines", "best_grade"]);
// ── ⚠️ A GOLD LABEL IS DERIVED, NEVER TYPED ─────────────────────────────────────────────────────────────────
// Anamarisa, 2026-11-01: "The forge's daily task to hit 4 perfect strikes did not pay out 250 gold. There is
// only 139 gold in my bank after claiming it."
//
// She was right and the receipt proves it: 14 + 125 = 139. On 2026-08-25 the gold faucet was halved across
// the board (f4312422) — the `reward` values were halved and the `rewardLabel` STRINGS WERE NOT. For ten
// weeks the Forge advertised +150 and +250 while paying 75 and 125, which is the shop promising a number and
// handing over half of it.
//
// ⚠️ SO THE LABEL IS NOT A STRING ANY MORE. Two descriptions of one fact drift the first time either is
// touched, and this pair drifted inside a single commit. A gold reward now renders from the gold, and the
// next person to re-tune the faucet cannot leave the sign behind. [[reuse-the-rule-never-restate-it]]
//
// ⚠️ AND THE PAYOUT IS LEFT ALONE. Raising 125 back to 250 would quietly undo a deliberate 50% nerf to the
// mint rate — that is Luke's lever, not a bug fix. See [[gold-mint-rate-lever]].
const DAILIES = [
    { key: "salvage3", label: "Salvage 3 pieces of gear", field: "salvages", need: 3, reward: { gold: 75 } },
    { key: "enhance1", label: "Enhance a piece of gear", field: "enhances", need: 1, reward: { partTier: 2, partN: 2 }, rewardLabel: "+2 Iron Filings" },
    { key: "perfect", label: "Land a Perfect+ strike", field: "best_grade", need: 3, reward: { gold: 125 } },
];

/** What a daily pays, said once, from the reward itself. */
const dailyRewardLabel = (d) => d.rewardLabel || (d.reward?.gold ? `+${d.reward.gold} gold` : "");
async function bumpDaily(buyerId, field, amount = 1) {
    if (!DAILY_FIELDS.has(field)) return;
    await db.query(`INSERT INTO mkt_forge_daily (buyer_id, day) VALUES ($1, ${DAY}) ON CONFLICT (buyer_id, day) DO NOTHING`, [buyerId]).catch(() => {});
    if (field === "best_grade") await db.query(`UPDATE mkt_forge_daily SET best_grade = GREATEST(best_grade, $2) WHERE buyer_id = $1 AND day = ${DAY}`, [buyerId, amount]).catch(() => {});
    else await db.query(`UPDATE mkt_forge_daily SET ${field} = ${field} + $2 WHERE buyer_id = $1 AND day = ${DAY}`, [buyerId, amount]).catch(() => {});
}
export async function claimForgeDaily(buyerId, key) {
    const q = DAILIES.find((x) => x.key === key);
    if (!buyerId || !q) return { ok: false, error: "bad" };
    const row = await db.queryOne(`SELECT salvages, enhances, combines, best_grade, claimed FROM mkt_forge_daily WHERE buyer_id = $1 AND day = ${DAY}`, [buyerId]).catch(() => null);
    const prog = Number(row?.[q.field] || 0);
    const claimed = new Set(parseClaimed(row?.claimed));
    if (prog < q.need) return { ok: false, error: "not_done", ...(await getForgeState(buyerId)) };
    if (claimed.has(key)) return { ok: false, error: "claimed", ...(await getForgeState(buyerId)) };
    claimed.add(key);
    await db.query(`UPDATE mkt_forge_daily SET claimed = $2::jsonb WHERE buyer_id = $1 AND day = ${DAY}`, [buyerId, JSON.stringify([...claimed])]).catch(() => {});
    if (q.reward.gold) { const p = await db.queryOne(`UPDATE mkt_buyer SET gold = gold + $2 WHERE id = $1 RETURNING gold`, [buyerId, q.reward.gold]).catch(() => null); await logCoin(buyerId, q.reward.gold, "forge_daily", { balanceAfter: p?.gold, meta: { key } }).catch(() => {}); }
    if (q.reward.partTier) await addParts(buyerId, q.reward.partTier, q.reward.partN || 1);
    await awardXp(buyerId, "forge_daily", { points: 20, gold: 0 }).catch(() => {});
    await logCraft(buyerId, "daily", { meta: { key } });
    return { ok: true, key, ...(await getForgeState(buyerId)) };
}

// Count of forge daily tasks that are DONE but unclaimed — for the Forge nav attention badge.
export async function forgeDailyClaimable(buyerId) {
    if (!buyerId) return 0;
    const row = await db.queryOne(`SELECT salvages, enhances, combines, best_grade, claimed FROM mkt_forge_daily WHERE buyer_id = $1 AND day = ${DAY}`, [buyerId]).catch(() => null);
    if (!row) return 0;
    const claimed = new Set(parseClaimed(row.claimed));
    return DAILIES.filter((q) => Number(row[q.field] || 0) >= q.need && !claimed.has(q.key)).length;
}

// ── Salvage an unequipped owned item into parts ──
export async function salvageItem(buyerId, itemId) {
    const item = itemById(itemId);
    if (!buyerId || !item) return { ok: false, error: "bad_item" };
    const equippedSet = new Set(Object.values(await getEquippedIds(buyerId)));
    if (equippedSet.has(itemId)) return { ok: false, error: "equipped" };
    // A collection piece is a permanent bonus wearing an item's clothes. Melting one down for 40% of its parts
    // would quietly delete that bonus, and nobody makes that trade knowingly.
    // ⚠️ THIS WAS A COMMENT WITH NO CHECK UNDER IT. See isCollectionSetItem — the eight migrated collections
    // are protected by not resolving as items at all, and the three Hallowe'en ones are real items that fell
    // straight through to the DELETE on the next line.
    if (isCollectionSetItem(itemId)) return { ok: false, error: "collection_piece" };
    const del = await db.queryOne(`DELETE FROM mkt_user_item WHERE buyer_id = $1 AND item_id = $2 RETURNING item_id`, [buyerId, itemId]).catch(() => null);
    if (!del) return { ok: false, error: "not_owned" };
    // The jewel is yours, not the item's — it comes back to the bag rather than leaving with the piece.
    try { const { reclaimGems } = await import("@/lib/marketplace/jeweller.js"); await reclaimGems(buyerId, itemId, "salvage"); } catch { /* no bench, no gems */ }
    // Mark it SOLD (same as selling) so an auto-granted LEVEL item is never re-granted — otherwise you could
    // salvage it, have syncLevelItems hand it back on the next gear load, and salvage it again for infinite parts.
    await db.query(`INSERT INTO mkt_sold_item (buyer_id, item_id) VALUES ($1, $2) ON CONFLICT DO NOTHING`, [buyerId, itemId]).catch(() => {});
    // Read the item's enhancement BEFORE dropping it — salvaging an upgraded item melts down and recovers part
    // of the parts you forged into it (~40%), on top of the base salvage.
    const enhRow = await db.queryOne(`SELECT level FROM mkt_item_enhance WHERE buyer_id = $1 AND item_id = $2`, [buyerId, itemId]).catch(() => null);
    const enhLevel = enhRow?.level || 0;
    await db.query(`DELETE FROM mkt_item_enhance WHERE buyer_id = $1 AND item_id = $2`, [buyerId, itemId]).catch(() => {}); // the item is gone — drop its enhancement
    // ⚠️ A RARITY THIS TABLE DOES NOT KNOW IS A RUNG ABOVE THE TOP, NOT A COMMON. Falling back to
    // SALVAGE.common is what made the rarest gear in the game melt down into 1-2 Cinder Scrap; the
    // ladder only ever grows upward, so an unknown rarity resolves to its highest entry.
    const cfg = SALVAGE[item.rarity] || (rarityRank(item.rarity) > rarityRank("common") ? SALVAGE.primordial : SALVAGE.common);
    const upg = await upgradeLevels(buyerId);
    const bf = await getForgeBonus(buyerId); // earned forge badges + owned forge pets boost salvage odds
    // Blacksmith's Regalia salvage bonus — OWNED, not worn (it is a collection). The same read feeds the drop
    // roll at the bottom of this function, so the set is queried once.
    // Regalia lives in mkt_user_collection now, not the item bag. Narrowed to the regalia ids on purpose —
    // getOwnedPieceIds returns EVERY trophy you hold, and counting a Delver's lamp toward the salvage bonus
    // would hand out the full-set perk to anyone with five pieces of anything.
    const ownedReg = new Set((await getOwnedPieceIds(buyerId).catch(() => [])).filter((id) => REGALIA_IDS.includes(id)));
    const rb = regaliaBonus(ownedReg.size);
    let n = randInt(cfg.min, cfg.max);
    let doubled = false;
    // A forge companion's salvage perk stacks with Efficient Salvage and the Regalia set.
    let forgePet = { salvage: 0, spark: 0 };
    try {
        const { getPetSystemPerk } = await import("@/lib/marketplace/pet-combat.js");
        const [sv, sp] = await Promise.all([
            getPetSystemPerk(buyerId, "forge_salvage"),
            getPetSystemPerk(buyerId, "forge_spark"),
        ]);
        forgePet = { salvage: sv, spark: sp };
    } catch { /* no companion, no bonus */ }
    // Twice-Struck is a flat one-in-three double on top of Efficient Salvage, the Regalia and the companion.
    const salvagePowers = await equippedPowers(buyerId);
    // The Grove's hammer, on the same additive footing as the Efficient Salvage upgrade, the Regalia set
    // bonus and the forge pet.
    const hammerPct = (await groveToolPct(buyerId, "hammer").catch(() => 0)) / 100;
    if (Math.random() < chance(upg, "efficient", bf) + rb.doubleBonus + forgePet.salvage / 100 + hammerPct
        || (salvagePowers.has("twice_struck") && oneIn(3))) { n *= 2; doubled = true; }
    n += rb.flatParts;
    // Melt-down recovery: ~40% of the parts forged into this item (same tier as its salvage parts).
    let enhanceBonus = 0;
    if (enhLevel > 0) {
        let invested = 0;
        for (let l = 0; l < enhLevel; l += 1) invested += enhanceCost(item, l).qty;
        enhanceBonus = Math.max(1, Math.round(invested * 0.4));
        n += enhanceBonus;
    }
    await addParts(buyerId, cfg.tier, n);
    let bonusTier = null;
    if (cfg.tier < MAX_TIER && Math.random() < chance(upg, "keen_eye", bf)) { await addParts(buyerId, cfg.tier + 1, 1); bonusTier = cfg.tier + 1; } // Keen Eye
    // Rare Regalia piece drop (the "salvaging set" loop) — only pieces you don't own yet.
    let regaliaDrop = null;
    const unowned = REGALIA_IDS.filter((r) => !ownedReg.has(r));
    if (unowned.length && Math.random() < luckyChance(REGALIA_DROP, await fortuneFor(buyerId).catch(() => 0))) { const pick = unowned[Math.floor(Math.random() * unowned.length)]; await grantPiece(buyerId, pick, "forge").catch(() => {}); regaliaDrop = pieceById(pick)?.name || pick; }
    // Salvaging is done in bulk — 585 times a week — so this reads small per action and lands as 5% of all XP.
    const xp = 4 + cfg.tier * 3;
    await awardXp(buyerId, "craft_salvage", { points: xp, gold: 0 }).catch(() => {});
    await trackActivity(buyerId, "craft_salvage", { itemId, rarity: item.rarity, tier: cfg.tier, parts: n, doubled, bonusTier, enhanceBonus, enhLevel, regaliaDrop }).catch(() => {});
    // Every real action in the game rolls for a top-tier chest — see surpriseChest. Tiny, and
    // nothing says it is coming.
    await surpriseChest(buyerId, "forge_salvage", SURPRISE_WEIGHT.normal).catch(() => {});

    await logCraft(buyerId, "salvage", { itemId, tier: cfg.tier, meta: { rarity: item.rarity, parts: n, doubled, bonusTier, enhanceBonus, enhLevel, regaliaDrop } });
    await bumpDaily(buyerId, "salvages", 1);
    grantEventBadge(buyerId, "forge_first").catch(() => {});
    return { ok: true, gained: { tier: cfg.tier, n }, doubled, bonusTier, enhanceBonus, enhLevel, regaliaDrop, xp, ...(await getForgeState(buyerId)) };
}

// ── Combine 5 of a tier → 1 of the next ──
export async function combineParts(buyerId, tier) {
    const t = Number(tier);
    if (!buyerId || !(t >= 1 && t < MAX_TIER)) return { ok: false, error: "bad_tier" };
    const paid = await db.queryOne(`UPDATE mkt_salvage_part SET count = count - $3 WHERE buyer_id = $1 AND tier = $2 AND count >= $3 RETURNING count`, [buyerId, t, COMBINE_COST]).catch(() => null);
    if (!paid) return { ok: false, error: "not_enough", ...(await getForgeState(buyerId)) };
    // Transmuter's Boon: 1% per level chance the combine yields TWO of the next tier — plus any Forge Yield
    // attunement on your equipped gear stacks on top.
    const upg = await upgradeLevels(buyerId).catch(() => ({}));
    const util = await getEquippedUtilTotals(buyerId).catch(() => ({ forgeYield: 0 }));
    const made = 1 + (Math.random() < chance(upg, "transmute", null) + (util.forgeYield || 0) / 100 ? 1 : 0);
    await addParts(buyerId, t + 1, made);
    await awardXp(buyerId, "craft_combine", { points: 8, gold: 0 }).catch(() => {});
    await logCraft(buyerId, "combine", { tier: t, meta: { to: t + 1, made } });
    await bumpDaily(buyerId, "combines", 1);
    if (t + 1 >= MAX_TIER) grantEventBadge(buyerId, "forge_emberheart").catch(() => {});
    return { ok: true, made: t + 1, madeCount: made, doubled: made > 1, ...(await getForgeState(buyerId)) };
}

// ── BULK: melt every spare piece of one rarity ───────────────────────────────────────────────────────────────
// Clearing a bag one tap at a time is the actual cost of playing the Forge — forty commons is forty confirms.
//
// What it deliberately WON'T touch, because bulk is where an accident is expensive and irreversible:
//   • anything EQUIPPED (salvageItem refuses these anyway)
//   • anything ENHANCED — you spent parts putting them in; a bulk button should never be the thing that
//     decides a +7 was junk
//   • anything CHARGED — those are in-store perks with real-world value attached
// Each piece still goes through salvageItem(), so every roll, bonus, daily and Regalia drop behaves exactly as
// it does one at a time. This is a loop, not a second implementation of salvaging.
export async function salvageAllOfRarity(buyerId, rarity) {
    if (!buyerId || !SALVAGE[rarity]) return { ok: false, error: "bad_rarity" };
    const [ownedRows, equipped, enhRows] = await Promise.all([
        db.query(`SELECT item_id FROM mkt_user_item WHERE buyer_id = $1`, [buyerId]).catch(() => []),
        getEquippedIds(buyerId).catch(() => ({})),
        db.query(`SELECT item_id FROM mkt_item_enhance WHERE buyer_id = $1 AND level > 0`, [buyerId]).catch(() => []),
    ]);
    const equippedSet = new Set(Object.values(equipped || {}));
    const enhanced = new Set((enhRows || []).map((r) => r.item_id));
    const targets = (ownedRows || [])
        .map((r) => r.item_id)
        .filter((id) => {
            const it = itemById(id);
            // ⚠️ AND NEVER A COLLECTION PIECE. salvageItem refuses one now, but filtering here as well keeps
            // it out of `targets` — otherwise a "salvage all legendary" counts ten refusals as a silent skip
            // and reports a batch that quietly did less than it offered to.
            if (isCollectionSetItem(id)) return false;
            return it && it.rarity === rarity && !equippedSet.has(id) && !enhanced.has(id) && !it.charged;
        });
    if (!targets.length) return { ok: false, error: "nothing_to_salvage", ...(await getForgeState(buyerId)) };

    const parts = {};
    const names = [];
    const drops = [];
    let doubled = 0;
    for (const id of targets) {
        const r = await salvageItem(buyerId, id).catch(() => null);
        if (!r?.ok) continue;                       // already gone, or refused — skip it, never abort the batch
        names.push(itemById(id)?.name || id);
        // salvageItem returns `gained` as ONE {tier, n} and reports a Keen Eye bonus part separately as a
        // bare tier number. Both have to be tallied or the recap under-reports what actually landed.
        if (r.gained) parts[r.gained.tier] = (parts[r.gained.tier] || 0) + (r.gained.n || 0);
        if (r.bonusTier) parts[r.bonusTier] = (parts[r.bonusTier] || 0) + 1;
        if (r.doubled) doubled += 1;
        if (r.regaliaDrop) drops.push(r.regaliaDrop);
    }
    return {
        ok: true, count: names.length, names, rarity, doubled,
        // `tally`, NOT `parts`: getForgeState spreads last and carries its own `parts` (the tier catalog), so a
        // key called `parts` here is silently overwritten and the recap loses everything it just counted.
        tally: Object.entries(parts).map(([tier, n]) => ({ tier: Number(tier), n })).sort((a, b) => a.tier - b.tier),
        regaliaDrops: drops,
        ...(await getForgeState(buyerId)),
    };
}

// ── BULK: combine every set of five at one tier ──────────────────────────────────────────────────────────────
// Same reasoning as above — a stack of 60 Iron Filings is twelve identical taps. Loops the real combineParts so
// Transmuter's Boon and the Forge Yield attunement still roll per combine rather than being averaged away.
export async function combineAllAtTier(buyerId, tier) {
    const t = Number(tier);
    if (!buyerId || !(t >= 1 && t < MAX_TIER)) return { ok: false, error: "bad_tier" };
    const have = await db.queryOne(`SELECT count FROM mkt_salvage_part WHERE buyer_id = $1 AND tier = $2`, [buyerId, t]).catch(() => null);
    const runs = Math.floor((have?.count || 0) / COMBINE_COST);
    if (runs < 1) return { ok: false, error: "not_enough", ...(await getForgeState(buyerId)) };
    let made = 0, doubled = 0;
    for (let i = 0; i < runs; i += 1) {
        const r = await combineParts(buyerId, t).catch(() => null);
        if (!r?.ok) break;                          // ran out mid-loop (shouldn't happen) — stop cleanly
        made += r.madeCount || 1;
        if (r.doubled) doubled += 1;
    }
    return { ok: true, runs, made, doubled, from: t, to: t + 1, ...(await getForgeState(buyerId)) };
}

// ── Enhance an equipped item — the mini-game's execution drives the roll ──
// quality: 0..1 execution perfection · grade: headline grade (good|great|perfect|pixel) · combo: best combo run.

// ── HOW MANY LINES A PIECE CAN STILL GAIN ────────────────────────────────────────────────────────────────────
// GrayKitsune ran a Rare ring to +6 and found the stats had stopped moving at +5, with nothing warning him.
// The per-stat cap that caused that is gone (see the note at the top of this file), so the stats never stop.
//
// What remains is the SOCKET count: a piece holds affixCeiling(rarity) lines, and once they are full the
// forge can only make what is there bigger — which it now does forever. Reported here so a card can say so
// before a pixel-perfect run is spent hoping for a brand-new stat that cannot land.
export function forgeCeiling(item, bonus = {}) {
    if (!item) return { socketsLeft: 0, full: false };
    const existing = Object.keys(item.stats || {})
        .filter((k) => STAT_META[k] && k !== "extra_strike" && !isIntrinsicStat(k));
    const forgedNew = Object.keys(bonus).filter((k) => !existing.includes(k)).length;
    const socketsLeft = Math.max(0, affixCeiling(item.rarity) - existing.length - forgedNew);
    // `full` means this piece can gain no more LINES — every stat it has still grows without limit.
    return { socketsLeft, full: socketsLeft <= 0 };
}

// ── REROLL ONE STAT, NOT THE WHOLE HAND ──────────────────────────────────────────────────────────────────────
// Luke: "you can enhance or reroll a stat to a different one specifically." The whole-spread reroll is a
// gamble; this is a decision. You point at the line you do not want, its points move to a different stat, and
// everything else on the piece stays exactly where it is.
//
// The points are CONSERVED, same as the full reroll — a targeted swap cannot shrink the item either. What you
// are buying is direction, so it is priced per point rather than per item.
export async function rerollStat(buyerId, itemId, stat) {
    const item = itemById(itemId);
    if (!item) return { ok: false, error: "unknown_item" };
    const cur = await db.queryOne(
        `SELECT level, stat_bonus FROM mkt_item_enhance WHERE buyer_id = $1 AND item_id = $2`, [buyerId, itemId]
    ).catch(() => null);
    if (!cur) return { ok: false, error: "not_enhanced" };

    const before = parseBonus(cur.stat_bonus);
    const key = String(stat || "");
    const points = Number(before[key]) || 0;
    if (points <= 0) return { ok: false, error: "no_such_stat" };
    // THE GATE IS HERE AS WELL AS ON THE SCREEN. A rule enforced only in the UI is not enforced — see the
    // ownerOnly landmine — and this one is destructive: a swapped-away Armour line cannot be swapped back,
    // because the pool a roll lands in has never contained it.
    if (isIntrinsicStat(key)) return { ok: false, error: "intrinsic_stat" };

    // Guarded spend first — no transactions on this driver, so a swap that rolled before it charged would be
    // free every time the charge failed.
    const cost = rerollStatCost(item, Number(cur.level) || 0);
    const paid = await db.queryOne(
        `UPDATE mkt_salvage_part SET count = count - $3 WHERE buyer_id = $1 AND tier = $2 AND count >= $3 RETURNING count`,
        [buyerId, cost.tier, cost.qty]
    ).catch(() => null);
    if (!paid) return { ok: false, error: "not_enough_parts", cost };

    // Somewhere the forge has not already put points — but a stat the item was BORN with is fair game, and the
    // points stack onto it.
    //
    // GrayKitsune swapped a forged +15 Vitality off a Timeless Amulet and could never get it back: this used to
    // exclude the item's own stats too, and that amulet is born with Vitality, so the one stat they wanted was
    // the one stat no swap could ever land on. A forged bonus on a built-in stat is exactly what they had before
    // the swap, so landing there is a return, not a new power. It also never adds a line, so the affix ceiling
    // is safe.
    const taken = new Set(Object.keys(before));
    const options = addablePoolFor().filter((k) => !taken.has(k));
    const next = { ...before };
    delete next[key];
    if (options.length) {
        // Weighted, not uniform: a swap should not be an even chance at the rarest affix in the game.
        const to = pickWeightedAffix(options);
        // THE WHOLE VALUE MOVES. A swap is a RELOCATION of points already earned, not a new award, so the
        // per-stat forge cap deliberately does not apply here.
        //
        // It used to, back when there was one. capOf() was `max(3, base * FRAC)` — and a swap can only ever
        // target a stat the item does NOT have at base, so `base` was always 0 and the cap was always the
        // floor of 3. (The per-stat cap is gone entirely now; this note is kept because it explains why the
        // line count is conserved.) Every swap on this
        // screen therefore capped at +3: a hard-won +7 Crit Chance came back as +3 of something and +4 left
        // stranded on the old line. That is the exact opposite of what a swap is for — nobody re-aims a big
        // roll in order to shrink it — and it also QUIETLY GREW THE AFFIX COUNT, because the leftover kept the
        // old key alive while the new one was added, pushing pieces past their rarity's ceiling one swap at a
        // time. Carrying the full value fixes both: the line count is now exactly conserved.
        //
        // It cannot be used to exceed any budget, because the item's total forged points are unchanged.
        next[to] = points;
        await db.query(
            `UPDATE mkt_item_enhance SET stat_bonus = $3::jsonb, updated_at = NOW() WHERE buyer_id = $1 AND item_id = $2`,
            [buyerId, itemId, JSON.stringify(next)]
        ).catch(() => {});
        // The LABEL as well as the key, so the reveal can say "Pierce" rather than "pierce".
        return { ok: true, cost, from: key, fromLabel: STAT_META[key]?.label || key,
            to, toLabel: STAT_META[to]?.label || to, points: next[to] };
    }
    // Nothing left to swap into — the piece already carries everything. Hand the parts back rather than
    // charging for a swap that cannot happen.
    await db.query(
        `UPDATE mkt_salvage_part SET count = count + $3 WHERE buyer_id = $1 AND tier = $2`,
        [buyerId, cost.tier, cost.qty]
    ).catch(() => {});
    return { ok: false, error: "nothing_to_swap_to" };
}

// ── A SWAP IS PAID IN PARTS, LIKE EVERY OTHER FORGE ACTION ───────────────────────────────────────────────────
// Luke: "swapping stats should cost fragments relative to the current upgrade level of the item." Gold was the
// wrong currency — the Forge runs on salvaged parts and gold made a swap something you bought elsewhere and
// spent here. Parts make it something you FORGE, and it competes with enhancing for the same pile.
//
// Priced off the item's own enhance level through the SAME curve that prices an enhance, at half. So a +6
// piece costs meaningfully more to re-aim than a +1, a swap is always cheaper than the next level on that
// piece, and the tier of part is the one that piece already eats — no second economy to learn.
export const rerollStatCost = (item, level = 0) => {
    const base = enhanceCost(item, Math.max(0, Number(level) || 0));
    return { tier: base.tier, qty: Math.max(2, Math.round(base.qty / 2)) };
};

export async function enhanceItem(buyerId, itemId, { quality = 0, grade = "good", combo = 0, useScroll = false } = {}) {
    const item = itemById(itemId);
    if (!buyerId || !item) return { ok: false, error: "bad_item" };
    if (!new Set(Object.values(await getEquippedIds(buyerId))).has(itemId)) return { ok: false, error: "not_equipped" };
    const cur = await db.queryOne(`SELECT level, stat_bonus, best_grade, util FROM mkt_item_enhance WHERE buyer_id = $1 AND item_id = $2`, [buyerId, itemId]).catch(() => null);
    const level = cur?.level || 0;
    const enhancePowers = await equippedPowers(buyerId);
    if (level >= MAX_FORGE_LEVEL) return { ok: false, error: "maxed", ...(await getForgeState(buyerId)) }; // peak enchantment reached
    const { tier, qty } = enhanceCost(item, level);
    // A POWER SCROLL is a free enhance — consume one instead of salvaged parts.
    let usedScroll = false;
    if (useScroll) {
        const sc = await db.queryOne(`UPDATE mkt_user_consumable SET count = count - 1 WHERE buyer_id = $1 AND consumable_id = 'forge_power_scroll' AND count > 0 RETURNING count`, [buyerId]).catch(() => null);
        if (!sc) return { ok: false, error: "no_scroll", ...(await getForgeState(buyerId)) };
        usedScroll = true;
    } else {
        // A forge companion's spark perk can spare the parts entirely — the pet card states the exact chance.
        let sparked = false;
        try {
            const { getPetSystemPerk } = await import("@/lib/marketplace/pet-combat.js");
            const spark = await getPetSystemPerk(buyerId, "forge_spark");
            sparked = spark > 0 && Math.random() < spark / 100;
            // The Cold Hammer spares the parts outright on every third enhance. Counted off the item's own
            // level rather than rolled, so "every third" means every third.
            if (!sparked && enhancePowers.has("cold_hammer") && (level + 1) % 3 === 0) sparked = true;
        } catch { /* no companion, no bonus */ }
        if (!sparked) {
            const paid = await db.queryOne(`UPDATE mkt_salvage_part SET count = count - $3 WHERE buyer_id = $1 AND tier = $2 AND count >= $3 RETURNING count`, [buyerId, tier, qty]).catch(() => null);
            if (!paid) return { ok: false, error: "not_enough", need: { tier, qty }, ...(await getForgeState(buyerId)) };
        }
    }
    const q = Math.max(0, Math.min(1, Number(quality) || 0));
    // SKILL TIERS — the mini-game score decides how many stat points you forge AND how they SPREAD. Higher tiers
    // add BREADTH (more stats); a flawless run can add brand-new stats to the item (up to four total):
    //   T1 (score ≥25%): +1 to ONE stat.
    //   T2 (≥50%): +1 to TWO stats — or +2 to the one, if the item has only a single stat.
    //   T3 (≥75%): +1 to THREE stats — adding a NEW stat if the item only had two (all three if it has three).
    //   T4 (≥92%, "perfection"): +1 to FOUR stats — adding new stats up to four total (all four if it has four).
    // Below 25% the forge WHIFFS: no stat gain (it still levels + grants XP). Each stat is capped so it can't run
    // away. Master's Touch bumps you up one tier.
    let scenario = q >= 0.92 ? 4 : q >= 0.75 ? 3 : q >= 0.5 ? 2 : q >= 0.25 ? 1 : 0;
    // ── ASCENSION POWERS ON AN ENHANCE ───────────────────────────────────────────────────────────────────
    // The Whetstone guarantees ONE critical success a day — the top scenario, which is what a critical is here.
    // The Smith's Certainty stops a whiff being a wasted swing: below the threshold it lifts you to the first
    // real band rather than nothing, which is the "costs you nothing and may be tried again" on the card.
    if (await claimPowerUse(buyerId, "whetstone")) scenario = 4;
    if (enhancePowers.has("smith_s_certainty") && scenario === 0) scenario = 1;
    const upg = await upgradeLevels(buyerId);
    const bf = await getForgeBonus(buyerId); // earned forge badges + owned forge pets boost double-gain odds
    // ── MASTER'S TOUCH ADDS A STAT; IT HAS NEVER DOUBLED ANYTHING ───────────────────────────────────────
    // Three places called it "TWICE the gains" / "DOUBLE!" and the code has always done this: one skill
    // tier up, which is one MORE STAT improved, not a bigger number on each. Kaishiern, reading the
    // result screen: "I got masters touch and three stats increased. The three stats were only moved up
    // one point. Nothing was doubled. So what did masters touch do?" It gave him the third stat — the
    // words were the only thing wrong, and they are fixed here and on the screen.
    //
    // ⚠️ AND IT COULD NOT FIRE ON A FLAWLESS RUN. Tier 4 is the top, so min(4, 4+1) is 4 — the roll won
    // and changed nothing while still announcing itself. Claiming it only when the tier actually moves is
    // the honest half; whether it should do something ELSE up there is a balance call and not this one.
    let doubled = false;
    if (scenario > 0 && scenario < 4 && Math.random() < chance(upg, "masters_touch", bf)) { scenario = scenario + 1; doubled = true; }
    // The Master's Mark: one enhance in three advances TWO levels instead of one.
    const doubleLevel = enhancePowers.has("master_s_mark") && oneIn(3);

    // ── THE PIECE'S OWN NUMBERS ARE NOT AFFIXES, AND `apply` CANNOT TELL ─────────────────────────────────
    // `apply` adds ONE WHOLE POINT to whatever it is handed. That is the
    // right arithmetic for Might or Pierce, which are counted in points. It is catastrophic for the stats
    // counted in something else:
    //
    //   speed          runs 0.87 to 2.33 across the entire Den. +3 took a Heavy Cleaver from 0.93/s to
    //                  3.93/s — four times the attack rate, so four times the damage, off one enhance.
    //   block_chance   is stored 0..1. +2 made a shield 220% to block.
    //
    // base_damage and armor were double-dipping too: a point from here AND the proportional lift below,
    // which is the one that is actually meant to raise them.
    //
    // So the affix pool is affixes only. isIntrinsicStat is the same predicate the reforge list and the
    // reforge server both refuse on — one answer to "is this the item or a bonus on it".
    const existing = Object.keys(item.stats || {})
        .filter((k) => STAT_META[k] && k !== "extra_strike" && !isIntrinsicStat(k));
    // ── WHAT A FORGE MAY ADD, BY SLOT ────────────────────────────────────────────────────────────────────
    // This was five stats for every item, which predates Vitality/Tenacity/Precision/Pierce — so the forge
    // could not roll any of the new gear stats at all, and every item's addable pool was identical.
    //
    // SLOT-GATED ON PURPOSE, and it is the load-bearing rule: if a weapon can roll Vitality and a helm can
    // roll Pierce, then after enough forging every slot does everything and slots stop meaning anything. The
    // variance work is only preserved if the pool respects what the piece IS.
    const ADDABLE = addablePoolFor();
    // ── THE FORGE FILLS EMPTY SOCKETS, IT DOES NOT DRILL NEW ONES ────────────────────────────────────────
    // A piece is born with affixesBornWith(rarity) stats and can hold affixCeiling(rarity) — the gap is the
    // sockets the Forge may fill, and once they are full it can only make what is there BIGGER. Without this
    // a common item could be forged until it carried every stat in the game, which erases the rarity ladder
    // from the other end.
    const forgedNew = Object.keys(parseBonus(cur?.stat_bonus)).filter((k) => !existing.includes(k)).length;
    const socketsLeft = Math.max(0, affixCeiling(item.rarity) - existing.length - forgedNew);
    const newPool = socketsLeft > 0 ? ADDABLE.filter((k) => !existing.includes(k)) : [];
    // What the piece already carried from earlier enhances, kept apart from nextBonus because nextBonus is
    // about to be mutated and `isNew` below has to compare against the state BEFORE this swing.
    const priorBonus = parseBonus(cur?.stat_bonus);
    const nextBonus = { ...priorBonus };
    // No cap. A line grows for as long as you feed it — see the note at the top of this file.
    const gained = {};
    const apply = (k) => { nextBonus[k] = (nextBonus[k] || 0) + 1; gained[k] = (gained[k] || 0) + 1; };
    if (scenario > 0) {
        // Reach `scenario` DISTINCT stats: existing first, then (T3+) add brand-new stats to fill the count.
        //
        // ── WHICH ONES IS A ROLL, NOT A LIST ─────────────────────────────────────────────────────────
        // This was `existing.slice(0, scenario)` — the first N affixes in the item's catalogue order, every
        // single time. So a piece's fate was fixed the moment it was authored: affixes one and two grew on
        // every enhance and affix five could never be touched at all, which on an eternal (born with five)
        // or a primordial (six) meant a third of the piece was frozen for its whole life. Two identical
        // swords forged twenty-one times came out identical, and the only decision the forge offered was
        // how many stats moved, never which.
        //
        // Drawn at random instead, so forging a piece is a thing that can go well or badly on its own terms.
        //
        // AND IT DRAWS ONLY FROM THE ONES STILL UNDER THEIR CAP. Picking blind would spend a hard-won
        // pixel-perfect run on a stat that is already finished — `apply` no-ops at the cap, so that is not a
        // smaller gain, it is nothing at all. Drawing from the capped ones as a fallback would be worse than
        // useless: it would FILL the target list, and a full list stops the T3+ branch below from filling an
        // empty socket, so a nearly-finished piece would stop growing one enhance before it had to. Left
        // short instead, so a maxed-out piece spends its good rolls adding lines rather than repeating them.
        // Every stat is always eligible now — nothing is ever finished, so nothing is ever skipped.
        const draw = [...existing];
        const targets = [];
        while (targets.length < scenario && draw.length) {
            targets.push(draw.splice(Math.floor(Math.random() * draw.length), 1)[0]);
        }
        if (scenario >= 3) {
            const pool = [...newPool];
            // Same rule filling an empty socket as swapping one.
            while (targets.length < scenario && pool.length) {
                const pick = pickWeightedAffix(pool);
                targets.push(pool.splice(pool.indexOf(pick), 1)[0]);
            }
        }
        const stack = targets.length ? targets : (existing.length ? existing : ["might"]);
        // ── AND THE PIECE ITSELF GETS BETTER ─────────────────────────────────────────────────────────
        // Enhancing used to move only the AFFIXES — a +12 sword swung for exactly what a +0 sword swung for,
        // because base damage was not something the forge could touch. Now every successful enhance adds a
        // share of the piece's OWN BASE: 3-5% for a weapon's base damage, 5-8% for a piece of armour.
        //
        // Measured against the base, not the current value, so it is LINEAR — ten levels is ten times the
        // step, not a compounding curve that runs away at the top. It was exempt from the old per-stat cap for the same
        // reason: that cap exists to stop an affix outgrowing the item, and this IS the item.
        const baseKey = item.slot === "main_hand" ? "base_damage"
            : ARMOUR_SLOTS.has(item.slot) ? "armor" : null;
        if (baseKey) {
            const [lo, hi] = baseKey === "base_damage" ? FORGE.WEAPON_PER_LEVEL : FORGE.ARMOUR_PER_LEVEL;
            const base = Number(item.stats?.[baseKey]) || 0;
            const step = Math.max(1, Math.round(base * (lo + Math.random() * (hi - lo))));
            nextBonus[baseKey] = (nextBonus[baseKey] || 0) + step;
            gained[baseKey] = (gained[baseKey] || 0) + step;
        }
        targets.forEach(apply);
        for (let i = 0, extra = scenario - targets.length; i < extra; i += 1) apply(stack[i % stack.length]); // leftover points double up (e.g. a 1-stat item at T2)
    }
    const forgedKeys = Object.keys(nextBonus).filter((k) => (nextBonus[k] || 0) > 0);
    // Stats no longer max out. What a piece CAN run out of is sockets — no more new lines, only bigger ones.
    const allMaxed = socketsLeft <= 0;
    const bestGrade = (GRADE_RANK[grade] || 0) > (GRADE_RANK[cur?.best_grade] || 0) ? grade : cur?.best_grade || grade;
    // RARE ATTUNEMENT ROLL — a lucky enhance can add (or level up) a bonus utility affix that helps a spin-off
    // feature. Base chance + a bonus for a flawless strike + the Attunement forge upgrade. One affix per item.
    // Grade bonuses cut to 0.4x with the rest of the attunement rate — see UTIL_BASE_CHANCE.
    const utilChance = UTIL_BASE_CHANCE + (grade === "pixel" ? 0.024 : grade === "perfect" ? 0.012 : 0) + chance(upg, "attune", bf);
    const { next: nextUtil, result: utilRoll } = rollUtil(parseUtil(cur?.util), utilChance);
    const utilJson = nextUtil ? JSON.stringify(nextUtil) : null;
    await db
        .query(
            `INSERT INTO mkt_item_enhance (buyer_id, item_id, level, stat_bonus, best_grade, util, updated_at) VALUES ($1,$2,$3,$4::jsonb,$5,$6::jsonb,NOW())
             ON CONFLICT (buyer_id, item_id) DO UPDATE SET level = $3, stat_bonus = $4::jsonb, best_grade = $5, util = $6::jsonb, updated_at = NOW()`,
            // The Master's Mark advances two levels instead of one, still bounded by MAX_FORGE_LEVEL.
            [buyerId, itemId, Math.min(MAX_FORGE_LEVEL, level + (doubleLevel ? 2 : 1)), JSON.stringify(nextBonus), bestGrade, utilJson]
        )
        .catch(() => {});
    await db.query(`UPDATE mkt_buyer SET equipment_updated_at = NOW() WHERE id = $1`, [buyerId]).catch(() => {}); // nudge the hero-sprite redraw
    const xp = 12 + Math.round(q * 48) + (grade === "pixel" ? 15 : grade === "perfect" ? 8 : 0);
    await awardXp(buyerId, "craft_enhance", { points: xp, gold: 0 }).catch(() => {});
    await trackActivity(buyerId, "craft_enhance", { itemId, level: level + 1, grade, quality: q, combo }).catch(() => {});

    await logCraft(buyerId, "enhance", { itemId, tier, score: Math.round(q * 1000), grade, meta: { level: level + 1, gained, combo, doubled } });
    await bumpDaily(buyerId, "enhances", 1);
    await bumpDaily(buyerId, "best_grade", GRADE_RANK[grade] || 1);
    grantEventBadge(buyerId, "forge_first").catch(() => {});
    if (grade === "pixel") grantEventBadge(buyerId, "forge_pixel").catch(() => {});
    if (level + 1 >= 10) grantEventBadge(buyerId, "forge_plus10").catch(() => {});
    const ec = await db.queryOne(`SELECT COUNT(*)::int AS n FROM mkt_craft_event WHERE buyer_id = $1 AND action = 'enhance'`, [buyerId]).catch(() => null);
    if ((ec?.n || 0) >= 10) grantEventBadge(buyerId, "forge_smith").catch(() => {});
    if ((ec?.n || 0) >= 50) grantEventBadge(buyerId, "forge_master").catch(() => {});
    // statLines let the reveal show the additive math plainly (base + forge = total) for every stat — INCLUDING
    // stats this forge just ADDED (base 0), flagged isNew so the reveal can call them out.
    // The piece's OWN numbers lead, flagged so the reveal can say "the weapon got better" rather than listing
    // its damage as though it were one more affix.
    const INTRINSIC = new Set(["base_damage", "armor", "speed", "block_chance"]);
    const statKeys = Array.from(new Set([...existing, ...forgedKeys]))
        .sort((a, z) => (INTRINSIC.has(a) ? 0 : 1) - (INTRINSIC.has(z) ? 0 : 1));
    const statLines = statKeys.map((k) => ({ key: k, label: STAT_META[k]?.label || k, icon: STAT_META[k]?.icon || "", suffix: STAT_META[k]?.suffix || "", base: item.stats?.[k] || 0, forge: nextBonus[k] || 0, gained: gained[k] || 0,
        // ── NEW MEANS THE PIECE DID NOT HAVE THIS LINE, NOT "IT IS NOT AN AFFIX" ──────────────────────
        // This read `!existing.includes(k)`, and `existing` is the AFFIX list — it filters intrinsic
        // stats out on purpose, so a piece of armour reported its own armour as a brand-new stat on
        // every enhance it ever had. Sunflower: "every gear enhancement it always says 1 new stat and
        // it's always armor. Like it always is considered new." Every armour wearer in the Den has been
        // told that, every time, since the base lift shipped.
        //
        // A line is new when the piece had neither a base value nor a forged one before this swing.
        isNew: !(Number(item.stats?.[k]) > 0) && !(Number(priorBonus[k]) > 0),
        intrinsic: INTRINSIC.has(k) }));
    // The attunement outcome for the reveal: what (if anything) got rolled, plus the item's resulting affix.
    const attune = utilRoll ? { ...describeUtil(nextUtil), isNew: Boolean(utilRoll.isNew), upgraded: Boolean(utilRoll.upgraded) } : null;
    if (attune) grantEventBadge(buyerId, "forge_attuned").catch(() => {});
    return { ok: true, itemId, level: level + 1, gained: describeStats(gained), statLines, attune, util: describeUtil(nextUtil), allMaxed, scenario, doubled, usedScroll, xp, grade, ...(await getForgeState(buyerId)) };
}

// ── Full forge state for the UI ──
export async function getForgeState(buyerId) {
    if (!buyerId) return null;
    const [bySlot, parts, ownedRows, enhRows, spriteMap, upg, bf, goldRow] = await Promise.all([
        getEquippedIds(buyerId),
        partCounts(buyerId),
        db.query(`SELECT item_id FROM mkt_user_item WHERE buyer_id = $1`, [buyerId]).catch(() => []),
        db.query(`SELECT item_id, level, stat_bonus, best_grade, util FROM mkt_item_enhance WHERE buyer_id = $1`, [buyerId]).catch(() => []),
        itemSpriteMap().catch(() => ({})),
        upgradeLevels(buyerId),
        getForgeBonus(buyerId).catch(() => ({})), // earned forge badges + owned forge pets boost displayed + real odds
        db.queryOne(`SELECT COALESCE(gold,0) AS gold FROM mkt_buyer WHERE id = $1`, [buyerId]).catch(() => null),
    ]);
    const dRow = await db.queryOne(`SELECT salvages, enhances, combines, best_grade, claimed FROM mkt_forge_daily WHERE buyer_id = $1 AND day = ${DAY}`, [buyerId]).catch(() => null);
    const claimedSet = new Set(parseClaimed(dRow?.claimed));
    const dailies = DAILIES.map((q) => { const prog = Number(dRow?.[q.field] || 0); return { key: q.key, label: q.label, need: q.need, progress: Math.min(prog, q.need), done: prog >= q.need, claimed: claimedSet.has(q.key), rewardLabel: dailyRewardLabel(q) }; });
    const equippedIds = new Set(Object.values(bySlot));
    // Everything in the bag, for counting how much of a set a piece belongs to you already hold.
    const ownedIds = new Set((ownedRows || []).map((r) => r.item_id));
    const enhById = new Map();
    for (const r of enhRows) enhById.set(r.item_id, { level: r.level, bonus: parseBonus(r.stat_bonus), bestGrade: r.best_grade, util: r.util });
    // Effective totals = the item's base stats plus whatever the forge added. Local rather than imported: this is
    // three lines and auction.js keeps its own copy for the same reason.
    // Fetched HERE rather than down by the Attune tab that used to be its only consumer: `dress` builds the
    // Enhance and Salvage lists too, and both of those now carry the element so the marker can ride the corner
    // of a forge card. Reading it after `dress` had already run would have shipped those two tabs the base
    // element and quietly told a member their reforged piece was still fire.
    const elemOver = await getElementOverrides(buyerId).catch(() => ({}));
    const dress = (id) => {
        const it = itemById(id);
        if (!it) return null;
        const enh = enhById.get(id);
        return {
            id, name: it.name, slot: it.slot, rarity: it.rarity, icon: it.icon, flavor: it.flavor || null, sprite: spriteMap[id] || null,
            elements: describeItemElements(id, elemOver[id]),
            stats: describeStats(it.stats), salvageTier: rarityTier(it.rarity),
            // RAW effective totals (base + any forge bonus), keyed by stat, so the client can diff this piece
            // against whatever is in the same slot. The `stats` string above is already rendered and can't be
            // subtracted from anything — deciding whether to melt a piece down means seeing the actual delta.
            statMap: mergeStats(it.stats || {}, enh?.bonus || {}),
            level: enh?.level || 0, bonus: enh?.bonus ? describeStats(enh.bonus) : null, bestGrade: enh?.bestGrade || null,
            // WHICH lines the forge is responsible for, raw. `bonus` above is a rendered string and the card
            // used to print it as a whole second block of stats underneath the first — see the note on the
            // card. Keyed, the same figure can be shown ON the line it belongs to instead.
            forgedMap: enh?.bonus || null,
            // No sockets left: this piece can still grow every line it has, forever, but it cannot gain a
            // NEW one — so a pixel-perfect run spent hoping for a brand-new stat cannot land. Said on the
            // card, before the parts go in. See forgeCeiling.
            socketsFull: forgeCeiling(it, enh?.bonus || {}).full,
            // What a reroll of THIS item would cost, from the same function that charges for it — a card that
            // prints one price and a server that takes another is the oldest bug in this codebase.
            // The forged lines themselves, so the modal can offer them one at a time rather than only
            // all-or-nothing. Each carries its own price from the same function that charges for it.
            // A piece's OWN stat is never offered: rolling a sword's Damage into Fortune leaves a sword that
            // does not cut. isIntrinsicStat is the same predicate the server refuses on, so the list can
            // never offer a swap the server would reject.
            forged: enh?.bonus
                ? Object.entries(enh.bonus).filter(([k, v]) => (Number(v) || 0) > 0 && !isIntrinsicStat(k))
                    .map(([k, v]) => ({ stat: k, label: STAT_META[k]?.label || k, n: Number(v), cost: rerollStatCost(it, enh?.level || 0) }))
                : [],
            rerollPoints: enh?.bonus ? Object.values(enh.bonus).reduce((n, v) => n + (Number(v) || 0), 0) : 0,
            util: describeUtil(enh?.util),
            // ── IS THIS PART OF A SET? ────────────────────────────────────────────────────────────────────
            // The Forge is the one screen in the game where being wrong is irreversible, and it was the one
            // screen that would not tell you. `have` counts what you own of that set INCLUDING this piece, so
            // the card can say "you would be down to 3 of 5" rather than making anybody do the arithmetic.
            set: (() => {
                const st = setOfItem(id);
                if (!st) return null;
                const items = st.items || [];
                return {
                    name: st.name,
                    total: items.length,
                    have: items.filter((x) => ownedIds.has(x)).length,
                    collection: Boolean(st.collection),
                };
            })(),
        };
    };
    // ── ⚠️ AND NOT A COLLECTION PIECE ───────────────────────────────────────────────────────────────────
    // This said "no trophy filter: mkt_user_item holds gear only now, so a Forgeplate cannot appear in this
    // list at all" — true of the eight migrated collections and false of the three Hallowe'en ones, which are
    // real items and sit in that table alongside ordinary gear.
    //
    // So the Forge offered them as scrap, promised the Mythril Dust they would yield, and the server then
    // refused — Luke, holding two of them: "I can't salvage these." That is precisely the failure the note at
    // the top of collection-pieces.js was written about ("the Forge spent months offering a Forgeplate as
    // scrap that the server then refused"), returning because the assumption that made it impossible stopped
    // being true. A list that offers what the till will not take is worse than one that is simply short.
    //
    // Filtered here rather than only guarded in salvageItem, which is what I shipped first: the guard stops
    // the loss, it does not stop the lie.
    const salvage = (ownedRows || []).map((r) => r.item_id)
        .filter((id) => !equippedIds.has(id) && !isCollectionSetItem(id))
        .map(dress).filter(Boolean)
        .map((d) => { const cfg = SALVAGE[d.rarity] || SALVAGE.common; return { ...d, salvageMin: cfg.min, salvageMax: cfg.max }; })
        .sort((a, b) => b.salvageTier - a.salvageTier || a.name.localeCompare(b.name));
    const enhance = Object.values(bySlot).map((id) => { const d = dress(id); if (!d) return null; const c = enhanceCost(itemById(id), d.level); const maxed = d.level >= MAX_FORGE_LEVEL; return { ...d, cost: c, have: parts[c.tier] || 0, affordable: (parts[c.tier] || 0) >= c.qty, maxed }; }).filter(Boolean).sort((a, b) => b.level - a.level || a.slot.localeCompare(b.slot));
    const partList = PART_TIERS.map((p) => ({ ...p, count: parts[p.tier] || 0, canCombine: (parts[p.tier] || 0) >= COMBINE_COST && p.tier < MAX_TIER }));
    // Blacksmith's Regalia collection (the salvaging set).
    //
    // READ THE COLLECTION TABLE, not the gear table. This asked mkt_user_item whether you owned a Forgeplate —
    // and pieces moved OUT of mkt_user_item into mkt_user_collection, which is exactly what the comment on the
    // salvage list nine lines above says. That list got fixed in the migration and this did not, so the panel
    // reported 0/5 to everybody who owned pieces (3 members do; Luke holds the Forgeplate and the Cinderstride
    // Boots, both `source: migrated`, so the migration itself carried them over correctly).
    //
    // It was NOT only cosmetic: regFound also feeds the salvageOdds preview below, so the double-part odds the
    // Forge quoted you were the odds for owning nothing. The salvage itself was always right — salvageItem
    // reads getOwnedPieceIds — so members with pieces were being paid the bonus while being told they had none.
    //
    // itemById is null for these ids now too (they are pieces, not items), which is why name/slot/icon came
    // back as the raw id. pieceById is the registry that still knows them.
    const ownedPieceSet = new Set(await getOwnedPieceIds(buyerId).catch(() => []));
    const regaliaPieces = REGALIA_IDS.map((id) => { const p = pieceById(id); return { id, name: p?.name || id, rarity: p?.rarity || null, icon: p?.icon || null, flavor: p?.flavor || null, sprite: spriteMap[id] || null, owned: ownedPieceSet.has(id) }; });
    const regFound = regaliaPieces.filter((r) => r.owned).length;
    const regaliaTiers = [
        { need: 3, effect: "+10% double-parts chance on salvage", active: regFound >= 3 },
        { need: 5, effect: "+15% double-parts & +1 part every salvage", active: regFound >= 5 },
    ];
    const regalia = { pieces: regaliaPieces, owned: regFound, total: REGALIA_IDS.length, bonus: regaliaBonus(regFound), tiers: regaliaTiers, dropRate: REGALIA_DROP };
    // Odds shown in the salvage preview modal (so the reward feels earned, not random).
    const rbNow = regaliaBonus(regFound);
    const salvageOdds = {
        doublePct: Math.round((chance(upg, "efficient", bf) + rbNow.doubleBonus) * 100),
        bonusPartPct: Math.round(chance(upg, "keen_eye", bf) * 100),
        regaliaFlat: rbNow.flatParts,
        regaliaDropPct: regaliaPieces.some((p) => !p.owned) ? +(REGALIA_DROP * 100).toFixed(1) : 0,
    };
    const upgrades = Object.entries(FORGE_UPGRADES).map(([key, u]) => {
        const level = upg[key] || 0;
        const pct = (lv) => `${Math.round(u.per * lv * 100)}%`;
        const saves = (lv) => `${lv} save${lv === 1 ? "" : "s"}`;
        const eff = u.unit === "%"
            ? { label: UPG_EFF_LABEL[key], now: level ? pct(level) : "—", next: pct(level + 1) }
            : { label: UPG_EFF_LABEL[key], now: level ? saves(level) : "—", next: saves(level + 1) };
        return { key, name: u.name, emoji: UPG_EMOJI[key], desc: u.desc, level, max: u.max, unit: u.unit, cost: level >= u.max ? null : upgCost(u, level), effect: u.unit === "%" ? pct(level) : `${level}`, eff };
    });
    // ── Attune (elemental reforge) — every OWNED piece + its current element(s) + the gold cost to reforge it. ──
    const reforgeItems = (ownedRows || []).map((r) => r.item_id).map((id) => {
        const it = itemById(id);
        if (!it) return null;
        return { id, name: it.name, slot: it.slot, rarity: it.rarity, icon: it.icon, sprite: spriteMap[id] || null, elements: describeItemElements(id, elemOver[id]), cost: reforgeCost(it.rarity), equipped: equippedIds.has(id) };
    }).filter(Boolean).sort((a, b) => rarityTier(b.rarity) - rarityTier(a.rarity) || a.name.localeCompare(b.name));
    // Forge scrolls held (Power = free enhance, Enchant = add an affinity).
    const scrollRows = await db.query(`SELECT consumable_id, count FROM mkt_user_consumable WHERE buyer_id = $1 AND consumable_id IN ('forge_power_scroll','forge_enchant_scroll','prismatic_stone') AND count > 0`, [buyerId]).catch(() => []);
    const scrollCount = (cid) => Number(scrollRows.find((r) => r.consumable_id === cid)?.count || 0);
    const reforge = { items: reforgeItems, elements: Object.values(ELEMENTS).map((e) => ({ key: e.key, label: e.label, emoji: e.emoji, color: e.color })), dualChance: Math.round(DUAL_ELEMENT_CHANCE * 100), enchantScrolls: scrollCount("forge_enchant_scroll") };
    // ── Ascend (the Prismatic Stone) — every OWNED piece that can still be raised, and exactly what raising it
    // would do to each of its numbers. The before/after is computed HERE rather than in the client because the
    // raised piece is a real catalogue item: the answer is known exactly, so showing an estimate would be a
    // worse version of something we can simply read off. A member spending the rarest drop in the game gets to
    // see the actual result before they spend it.
    const ascendItems = (ownedRows || []).map((r) => r.item_id).map((id) => {
        const it = itemById(id);
        if (!it || !canAscendItem(it)) return null;
        const raised = itemById(ascendedIdOf(id));
        if (!raised) return null;
        const keys = [...new Set([...Object.keys(it.stats || {}), ...Object.keys(raised.stats || {})])];
        const gains = keys.map((k) => {
            const from = Number(it.stats?.[k]) || 0;
            const to = Number(raised.stats?.[k]) || 0;
            if (!to || to === from) return null;
            // Formatted with statValue, the same helper every other stat readout in the game goes through.
            // Sent raw, block_chance reached the confirm dialog as "0.4 -> 0.413" — a number a member has no
            // way to read, on the one screen where they are deciding whether to spend the rarest item in the
            // game. It is a percentage everywhere else and it is a percentage here.
            const suffix = STAT_META[k]?.suffix && !["block_chance"].includes(k) ? STAT_META[k].suffix : "";
            return {
                key: k, label: STAT_META[k]?.label || k, icon: STAT_META[k]?.icon || null,
                from, to, isNew: !from,
                fromText: from ? `${statValue(k, from)}${suffix}` : null,
                toText: `${statValue(k, to)}${suffix}`,
            };
        }).filter(Boolean);
        return {
            id, name: it.name, slot: it.slot, rarity: it.rarity, icon: it.icon,
            sprite: spriteMap[id] || null, equipped: equippedIds.has(id),
            to: { id: raised.id, name: raised.name, rarity: raised.rarity },
            gains,
        };
    }).filter(Boolean).sort((a, b) => rarityTier(b.rarity) - rarityTier(a.rarity) || a.name.localeCompare(b.name));
    const ascend = { items: ascendItems, stones: scrollCount("prismatic_stone") };

    return { parts: partList, salvage, enhance, reforge, ascend, upgrades, dailies, regalia, salvageOdds, steadyHandChance: chance(upg, "steady_hand", bf), gold: goldRow?.gold || 0, powerScrolls: scrollCount("forge_power_scroll"), enchantScrolls: scrollCount("forge_enchant_scroll"), prismaticStones: scrollCount("prismatic_stone"), combineCost: COMBINE_COST, maxTier: MAX_TIER, hearthBg: HEARTH_BG };
}

// ── THE PRISMATIC STONE: RAISE A PIECE TO ASCENDANT ──────────────────────────────────────────────────────────
// Luke: "an item that lets you upgrade the rarity of a piece of gear when you're in the forge area, but only
// to whatever the orange rarity is, ascended."
//
// The catalogue has no family ladders — there is no mythic version of the Iron Helm to promote a piece INTO —
// so the upgraded piece is a real catalogue entry built for exactly this: the Ascended twin, derived from the
// parent by the same passes that derive everything else (see items.js). Because it is a real item with a real
// id, every screen, trade, auction, set bonus and combat path in the codebase already understands it, and
// none of them needed a per-instance rarity threaded through them.
//
// WHICH MEANS RAISING A PIECE IS A RENAME. Ownership, forge enhancement, elemental affinity, sockets and the
// slot it is worn in are all keyed (buyer_id, item_id) — so moving the id moves all of it, and the piece
// stays enhanced, stays attuned, stays socketed and stays ON. That is the difference between an upgrade and
// handing somebody a different item.
//
// ⚠️ ONE STATEMENT, because this driver has no transactions (neon over HTTP). A CTE chain is atomic at the
// statement level, so a piece can never end up half-moved: enhanced as the new id while still owned as the
// old one. And the stone is consumed FIRST but REFUNDED if the move does not land — losing the rarest drop in
// the game to a failed write is the one outcome worth writing extra code to prevent.
export async function ascendItem(buyerId, itemId) {
    if (!buyerId || !itemId) return { ok: false, error: "not_signed_in" };
    const item = itemById(itemId);
    if (!item) return { ok: false, error: "bad_item" };
    if (isAscendedId(itemId)) return { ok: false, error: "already_ascended" };
    // The cap is the feature. Anything at ascendant or above, anything charged, and anything carrying a
    // real-world perk has no twin and is refused here rather than failing obscurely below.
    if (!canAscendItem(item)) return { ok: false, error: "cannot_ascend" };
    const newId = ascendedIdOf(itemId);
    const raised = itemById(newId);
    if (!raised) return { ok: false, error: "cannot_ascend" };

    const owns = await db.queryOne(`SELECT 1 FROM mkt_user_item WHERE buyer_id = $1 AND item_id = $2`, [buyerId, itemId]).catch(() => null);
    if (!owns) return { ok: false, error: "not_owned" };
    // mkt_user_item is UNIQUE (buyer_id, item_id). Someone who raised this piece before and has since found
    // another copy of the base would collide on the rename, so it is caught here with a sentence that says
    // what happened instead of a constraint violation.
    const dupe = await db.queryOne(`SELECT 1 FROM mkt_user_item WHERE buyer_id = $1 AND item_id = $2`, [buyerId, newId]).catch(() => null);
    if (dupe) return { ok: false, error: "already_own_ascended" };

    const stone = await db.queryOne(
        `UPDATE mkt_user_consumable SET count = count - 1 WHERE buyer_id = $1 AND consumable_id = 'prismatic_stone' AND count > 0 RETURNING count`,
        [buyerId]
    ).catch(() => null);
    if (!stone) return { ok: false, error: "no_stone" };

    const moved = await db.queryOne(
        `WITH owned AS (
             UPDATE mkt_user_item SET item_id = $3 WHERE buyer_id = $1 AND item_id = $2 RETURNING 1
         ), enh AS (
             UPDATE mkt_item_enhance SET item_id = $3 WHERE buyer_id = $1 AND item_id = $2 RETURNING 1
         ), elem AS (
             UPDATE mkt_item_element SET item_id = $3 WHERE buyer_id = $1 AND item_id = $2 RETURNING 1
         ), sock AS (
             UPDATE mkt_item_socket SET item_id = $3 WHERE buyer_id = $1 AND item_id = $2 RETURNING 1
         ), worn AS (
             UPDATE mkt_user_equipment SET item_id = $3 WHERE buyer_id = $1 AND item_id = $2 RETURNING 1
         )
         SELECT (SELECT COUNT(*) FROM owned)::int AS owned,
                (SELECT COUNT(*) FROM enh)::int   AS enhanced,
                (SELECT COUNT(*) FROM worn)::int  AS worn,
                (SELECT COUNT(*) FROM sock)::int  AS sockets`,
        [buyerId, itemId, newId]
    ).catch(() => null);

    if (!Number(moved?.owned)) {
        // Put the stone back. Nothing moved, so nothing is half-done — the member simply still holds it.
        await db.query(
            `UPDATE mkt_user_consumable SET count = count + 1 WHERE buyer_id = $1 AND consumable_id = 'prismatic_stone'`,
            [buyerId]
        ).catch(() => {});
        return { ok: false, error: "ascend_failed" };
    }

    await trackActivity(buyerId, "ascend_item", { from: itemId, to: newId, rarity: item.rarity }).catch(() => {});
    grantEventBadge(buyerId, "forge_ascendant");

    return {
        ok: true,
        from: { id: itemId, name: item.name, rarity: item.rarity, stats: item.stats || {} },
        to: { id: newId, name: raised.name, rarity: raised.rarity, stats: raised.stats || {} },
        keptEnhancement: Number(moved.enhanced) > 0,
        stillWorn: Number(moved.worn) > 0,
        sockets: Number(moved.sockets) || 0,
        stonesLeft: Number(stone.count) || 0,
    };
}
