import "server-only";

import { db } from "@/lib/db";
import { BUFF_CAP, emptyFarmBuffs } from "@/lib/marketplace/decorations.js";
import { placedDecoBuffs } from "@/lib/marketplace/farm-decorations.js";
import { getEquippedIds } from "@/lib/marketplace/inventory.js";
import { getOwnedSetIds } from "@/lib/marketplace/collection-owned.js";
import { sumItemFarm } from "@/lib/marketplace/items.js";
import { sumPieceFarm } from "@/lib/marketplace/collection-pieces.js";
import { getOwnedPieceIds } from "@/lib/marketplace/collection-owned.js";
import { setFarmBonus } from "@/lib/marketplace/sets.js";
import { collectibleById, petFarmPassive } from "@/lib/marketplace/collectibles.js";
import { getBadgeFarm } from "@/lib/marketplace/badges.js";
import { getEquippedUtilTotals } from "@/lib/marketplace/item-affix.js";

// ── UNIFIED FARM BONUS AGGREGATOR ─────────────────────────────────────────────────────────────────────────
// The single source the farm reads for passive bonuses. Returns the SAME { growSpeed, seedLuck, harvestLuck,
// petXp, fertPower, goldHarvest } % shape as decorationBuffs, but summed from THREE sources:
//   (a) PLACED DECORATIONS   — placedDecoBuffs (existing behaviour, unchanged)
//   (b) GEAR AFFIXES        — the `farm` affix block on equipped items PLUS every farm collection piece you own
//                              (items.js affinityItemIds — a collection piece can't be worn, so its own affix
//                               would otherwise be unreachable)
//   (c) EQUIPPED PET         — the pastoral pet's farm passive (collectibles.js petFarmPassive)
// The per-stat BUFF_CAP (shared with decorations) is applied to the COMBINED total, so gear + pet can't blow
// past the ceiling decorations already respect. Gear farm affixes and pet farm passives are quarantined from
// boss combat (they live outside item `stats` / the pet combat aggregator), so this only ever feeds farming.
// Stat points over their caps become a bumper-harvest chance (double gold AND double crop). A curve, not a
// line: the top farmers already spill 400-560 points, so a linear rate maxed them out on day one and their
// next decoration did nothing again. This approaches 15% and never reaches it — 60 over is ~2.7%, 260 is
// ~8%, 550 is ~12% — so every extra point still moves the number.
export const BUMPER_MAX = 0.15;
const BUMPER_SCALE = 300;
export const bumperChance = (buffs) => BUMPER_MAX * (1 - Math.exp(-(Number(buffs?.overflow) || 0) / BUMPER_SCALE));

export async function farmBonuses(buyerId) {
    const out = emptyFarmBuffs();
    if (!buyerId) return out;
    const [deco, bySlot, buyer, badgeFarm, utilTotals, ownedIds] = await Promise.all([
        placedDecoBuffs(buyerId).catch(() => emptyFarmBuffs()),
        getEquippedIds(buyerId).catch(() => ({})),
        db.queryOne(`SELECT featured_collectible FROM mkt_buyer WHERE id = $1`, [buyerId]).catch(() => null),
        getBadgeFarm(buyerId).catch(() => ({})), // (d) earned FARMING/pet badges add farm bonuses too
        getEquippedUtilTotals(buyerId).catch(() => ({ farm: {} })), // (e) rare Forge "attunement" farm affixes on equipped gear
        getOwnedSetIds(buyerId).catch(() => []), // (b2) the farm COLLECTION sets count what you own, not what you wear
    ]);
    const equippedList = Object.values(bySlot || {});
    // Worn gear's farm affixes plus every Harvester/Forager trophy you own. Trophies live in their own table
    // and cannot be worn, so the two are summed from two sources and added together.
    const ownedPieces = await getOwnedPieceIds(buyerId).catch(() => []);
    const gearFarm = sumItemFarm(equippedList);
    const trophyFarm = sumPieceFarm(ownedPieces);
    for (const k of Object.keys(trophyFarm)) gearFarm[k] = (gearFarm[k] || 0) + trophyFarm[k];
    // (b2) FARM set tiers (Harvester / Forager). COLLECTION sets: owning the piece is what counts, so this
    // reads the owned list — nobody has to keep a farming loadout to farm well any more.
    // ── ⚠️ THE SET TIERS READ GEAR TOO, AND THE PER-PIECE AFFIX ABOVE DOES NOT ──────────────────────────
    // Two different questions off two different lists, and they are easy to collapse into one by accident.
    // The affix above is a TROPHY'S OWN STAT and only trophies have one, so it reads mkt_user_collection.
    // A set TIER asks "how many of this set do you own", and three of the collection sets are made of real
    // ITEMS (the Hallowe'en three) rather than trophies — so asking the trophy table alone answered 0 for
    // them and their need-2 and need-4 tiers paid nothing at all, silently, while their CAPSTONES worked
    // fine because those already read getOwnedSetIds.
    //
    // getOwnedSetIds is gear + trophies, and collectedCounts only counts sets flagged `collection`, so no
    // combat set can creep in through this door.
    const setFarm = setFarmBonus(await getOwnedSetIds(buyerId).catch(() => []));
    const utilFarm = utilTotals.farm || {};
    // (a) decorations + (b) equipped gear farm affixes + (b2) farm set bonuses + (d) farm/pet badges + (e) forge attunements
    for (const k of Object.keys(out)) out[k] = (deco[k] || 0) + (gearFarm[k] || 0) + (setFarm[k] || 0) + (badgeFarm[k] || 0) + (utilFarm[k] || 0);
    // (c) equipped pet farm passive (pastoral pets only) — value by rarity
    const pet = buyer?.featured_collectible ? collectibleById(buyer.featured_collectible) : null;
    const petFarm = petFarmPassive(pet);
    // (f) THE WHOLE MENAGERIE — every owned pastoral pet, not just the one you have out. These stats sat in
    // PET_PASSIVE_STAT (the "passive" map) but the only reader was this function, which looks at the equipped
    // pet alone — so owning sixteen pastoral pets did nothing. Capped in combinePetBonuses, then folded in
    // here under the same BUFF_CAP as everything else.
    let ownedFarm = {};
    try {
        const { getPetCombatBonus } = await import("@/lib/marketplace/pet-combat.js");
        ownedFarm = (await getPetCombatBonus(buyerId))?.system || {};
    } catch { ownedFarm = {}; }
    for (const k of ["seedLuck", "growSpeed", "petXp"]) {
        if (ownedFarm[k]) out[k] = (out[k] || 0) + ownedFarm[k];
    }
    if (petFarm && out[petFarm.stat] != null) out[petFarm.stat] += petFarm.value;
    // Cap the combined total per stat (same ceiling decorations already enforce) — but remember what spilled
    // over. Decorations alone can supply twice the gold cap, so a capped farmer's next decoration did nothing
    // at all. The spill becomes a BUMPER HARVEST chance (see harvestCrop), so every point still counts.
    // Non-enumerable so every reader that walks the six stats keeps seeing exactly six.
    let overflow = 0;
    for (const k of Object.keys(out)) { overflow += Math.max(0, out[k] - BUFF_CAP[k]); out[k] = Math.min(BUFF_CAP[k], out[k]); }
    Object.defineProperty(out, "overflow", { value: overflow, enumerable: false });
    return out;
}
