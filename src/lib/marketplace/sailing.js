import "server-only";

import { db } from "@/lib/db";
import { luckyChance } from "@/lib/marketplace/fortune.js";
import { fortuneFor } from "@/lib/marketplace/fortune-server.js";
import { groveToolPct } from "@/lib/marketplace/grove-tools.js";
import { addChests, CHEST_TIERS, CHEST_ORDER } from "@/lib/marketplace/chests.js";
import { getChestArt } from "@/lib/marketplace/chest-art.js";
import { DIG_CONSOLATION, shardCoin } from "@/lib/marketplace/dig-values.js";
import { getPetSpriteData, getPetSpriteLevelData, pickPetSpriteForLevel } from "@/lib/marketplace/pet-sprite.js";
import { awardXp, levelForXp } from "@/lib/marketplace/xp.js";
import { grantConsumable, CONSUMABLES } from "@/lib/marketplace/consumables.js";
import { grantItem, getEquippedStats, getEquippedIds } from "@/lib/marketplace/inventory.js";
import { itemById, ITEMS, STAT_META, sumItemSea, isTradeLocked, randomDropPool } from "@/lib/marketplace/items.js";
import { sumPieceSea, COLLECTION_PIECES } from "@/lib/marketplace/collection-pieces.js";
import { ENCOUNTERS, ENCOUNTER_MARKS, encounterById, encounterArt, encounterZones, lootPreview } from "@/lib/marketplace/encounters.js";
import { limbPoints } from "@/lib/marketplace/monster-parts.js";
import { getOwnedPieceIds, getOwnedSetIds, grantPiece } from "@/lib/marketplace/collection-owned.js";
import { collectibleById } from "@/lib/marketplace/collectibles.js";
import { avatarImageUrl } from "@/lib/marketplace/avatar-cosmetics.js";
import { isOwner } from "@/lib/marketplace/owner.js";
import { AMMO, AMMO_LIST, ammoById, COMBAT_TRACKS, shipProfile, foeProfile,
         gunsFor, accuracyFor, rakeFor, hullHitsFor, hullBonusForBoat, initBattleState, resolveVolley, sanitizeAims,
         SAILS_MAX, GUN_HP, matchupOdds, hullGrade, foeAims, foePlanks, BATTLE_STATE_V,
         GUN_TRACKS, gunHpFor, gunDmgChance, gunAccBonus, gunUpgradeCost, resolveReckoning, resolveRepair, resolveBrace, gunArt, gunStage, gunArtFlip, gunStageFromLevel, GUN_ART_FACES_LEFT_STAGES,
         SHIP_ABILITY_LIST, shipAbilitiesAt, DOUBLE_SHOT_CHANCE,
         gunAmmoUnlocked, GUN_MARK_AMMO, GUN_ART_STAGES,
         RECKONING_AT, RECKONING_NAME, reckoningReady } from "@/lib/marketplace/ship-battle.js";
import { ZONE_LIST, zonesOn, zoneKeyFromArt } from "@/lib/marketplace/ship-zones.js";
import { hasPower, equippedPowers, claimPowerUse, powerUsesLeft, powerRoll, oneIn } from "@/lib/marketplace/ascension-powers.js";
import { consumableSpriteMap } from "@/lib/marketplace/consumable-sprites.js";
import { FLEET, MAX_FLEET_RANK, fleetShip, fleetReward, defenceReward, fleetView, fleetArt, fleetCaptain, fleetRankForShip, fleetDeckOf } from "@/lib/marketplace/fleet.js";
import { boatDeck } from "@/lib/marketplace/deck-lines.js";
import { getSavedPorts, getSavedHulls, portsWithSaved, facing } from "@/lib/marketplace/gun-ports-store.js";
import { DEFAULT_AVATAR_URL } from "@/lib/marketplace/avatar-options.js";
import { setSeaBonus, setRaidBonus, setDoublesRaidGold, setOpeningReckoning, ITEM_SETS } from "@/lib/marketplace/sets.js";
import { itemSpriteFor, itemSpriteMap } from "@/lib/marketplace/item-sprites.js";
import { petLevelForXp } from "@/lib/marketplace/pet-level.js";
import { grantEventBadge, getBadgeSea } from "@/lib/marketplace/badges.js";
import { getEquippedUtilTotals } from "@/lib/marketplace/item-affix.js";
import { bumpQuestProgress } from "@/lib/marketplace/quests.js";
import { grantCandy } from "@/lib/marketplace/candy.js";
import { rollTicket } from "@/lib/marketplace/gachapon.js";
import { dropSeedFrom, grantSeedFromBand } from "@/lib/marketplace/farm-crops.js";
import { trackActivity } from "@/lib/marketplace/activity.js";
import { sendWebPush } from "@/lib/push/web-push.js";
import { logCoin } from "@/lib/marketplace/coins.js";
import { maybeGrantSeaFightPet } from "@/lib/marketplace/pet-drops.js";
// Fishing lives in its own module (species table + the cast/bite/reel rules); it reads back into sailing.js only
// via a dynamic import for grantDoubloons, so this static import can't cycle.
import { fishingView, castLine, landFish, denFishRecords, denTopCatches, FISH_TRACKS, FISH_TRACK_COL } from "@/lib/marketplace/fishing.js";
import { surpriseChest, SURPRISE_WEIGHT } from "@/lib/marketplace/chests.js";

// ── YOU DIG UP A CHEST. THAT IS THE WHOLE MODEL. ─────────────────────────────────────────────────────────────
// It used to be shards: a dig paid 2-3 fragments, ten of a tier fused into that tier's chest, and six other
// systems rained fragments in as well. So the thing you actually unearthed was a token for a chest, the chest
// itself arrived later on a different screen, and "how do I get a chest" had a seven-part answer.
//
// Now: uncover the chest and it IS yours, at the tier that was buried. The board slices that tier's REAL art,
// so what you are brushing the dirt off is the object you are about to own rather than a generic prop.
//
// CHESTS COME FROM DIGGING AND NOWHERE ELSE. Every other source that used to pay fragments pays its own
// system's currency now (doubloons at sea, laurels in the arena) — see the note over grantSeaSpoils below.
//
// THE ARITHMETIC, because this looked like a fivefold buff and is not: 699 voyages have been dug on prod and
// 607 chests were forged against them, i.e. ~0.87 chests per dig ALREADY — the shards were never the
// bottleneck, the six side-sources were doing most of the work. One chest per completed dig lands within a
// few percent of where the economy already sits, PROVIDED the side-sources stop paying chest-currency. Those
// two halves have to ship together or this is a large, quiet inflation.
const DIG_DOUBLOONS_PER_STRIKE = 8;   // a lucky Strike used to be a bonus shard; it is coin now
// What a chest you FAILED to finish is worth, per tier — scaled by how much you actually got uncovered.
// Deliberately well under the chest itself: this is the consolation for running out of stamina, not an
// alternative way to farm. Lives in dig-values.js because sea encounters price off the same table.
// A dug shard's tier is rolled from the chosen voyage DURATION (longer = better), never above the cap for now.
// wooden = common · iron = pretty rare · gold (the cap) = very rare. Higher tiers exist but don't drop yet.
const FRAGMENT_TIER_CAP = "mythic"; // long trips reach one step past gold; short/standard stay lower
const fragmentArt = (tier) => `/images/sailing/fragment-${tier}.png`;

// Three embark durations: trip time = your (Speed-shortened) base voyage × mult; longer trips roll better
// shards. `frag` = tier weights (each option's own ceiling). Plain consts (no env) so they're easy to tune.
// ── THE LONGER TRIP IS A BETTER CHEST, NOT A BETTER LOTTERY TICKET ───────────────────────────────────────────
// These were weights on the same wide table: every option could still bury a WOODEN chest, so a twelve-hour
// run came back with the same thing a four-hour one did seven times in ten, and the twenty-four-hour one
// better than half the time. What a member was actually buying with the extra twenty hours was a slightly
// kinder roll, which is not a choice — it is the same choice at a worse rate.
//
// Luke's call: the second option is ALWAYS iron, and the third is gold or mythic. The short haul keeps its
// spread, because something has to be the cheap one. The gold-to-mythic ratio is the 15:3 the old table
// already used, so mythic stays the thing you hope for rather than the thing you expect.
export const VOYAGE_OPTIONS = [
    { id: "short", label: "Short haul", mult: 1, frag: { wooden: 88, iron: 12 } },        // ~4h
    { id: "standard", label: "Standard run", mult: 3, frag: { iron: 100 } },              // ~12h — always iron
    { id: "long", label: "Long expedition", mult: 6, frag: { gold: 83, mythic: 17 } },    // ~24h — gold or mythic
];

// ── THE CHARTED ISLAND ───────────────────────────────────────────────────────────────────────────────────────
// What three broken captains buy. Deliberately NOT a fourth entry in VOYAGE_OPTIONS: that list is the picker,
// and a charted island is not a longer voyage you choose — it is a place you were TOLD about, and the only way
// to reach it is to have made somebody say where it is.
//
// ⚠️ IT IS MEANT TO OUTGROW THE THREE ABOVE. Luke: "its a unique dig with unique rewards, eventually we replace
// the voyage stuff with this." So it is built as the SUCCESSOR rather than the top rung — its own board, its
// own payout, its own backdrop — and the three durations stay exactly as they are until it is ready to take
// over. Nothing here changes an ordinary voyage by a single number.
export const CHARTED_VOYAGE = {
    id: "charted", label: "A charted island", mult: 4,
    // Better than a long expedition can roll, and it can roll the top on its own.
    frag: { gold: 55, mythic: 45 },
};
/** Everything a stored `voyage_quality` can be. The picker still only ever offers VOYAGE_OPTIONS. */
export const ALL_VOYAGES = [...VOYAGE_OPTIONS, CHARTED_VOYAGE];

// SAILING — dispatch your boat on a ONE-WAY voyage to a mysterious island; when it lands you play an
// excavation dig minigame (ESO-style: a grid of dirt, a limited stamina budget, an Augur "hot/cold" locator)
// trying to unearth a treasure-chest FRAGMENT before you run out. Win or fail, you return to port and can set
// sail again. Speed shortens the voyage; Luck adds dig stamina. Owner-gated while in development.

// Base voyage = 4 hours (the SHORT option). Standard = 12h, Long = 24h (see VOYAGE_OPTIONS mults).
export const BASE_VOYAGE_MS = 4 * 60 * 60 * 1000; // 4h base (SHORT option); standard/long multiply this
const SPEED_OFF_MS_PER_LEVEL = 2 * 60 * 1000;  // Speed shaves a FLAT 2 minutes off each voyage, per level
const SPEED_MIN_PER_LEVEL = 2;                 // ^ shown on the card
const MIN_VOYAGE_MS = 30 * 60 * 1000;          // a voyage never dips below 30 minutes
// FIVE boat upgrade tracks — all travel/loot/raid, NO dig count (that's a separate system). Each maxes at 20
// → 100 upgrade levels → the boat changes FORM every 10 levels across BOAT_TIERS (11) distinct arts, and each
// form unlocks a permanent perk (see MILESTONES). Fortune lives in the legacy luck_level column; Luck (now a
// WAVES stat) in find_level; Raiding (raid-dodge) in raid_level.
export const MAX_SPEED_LEVEL = 20;
export const MAX_FORTUNE_LEVEL = 20;
export const MAX_RARITY_LEVEL = 20;
export const MAX_LUCK_LEVEL = 20;
export const MAX_RAID_LEVEL = 20;
const LEVELS_PER_FORM = 10;
const BOAT_TIERS = 11;

// ── RAIDS ── once/day you can raid a passing ship: a full-screen auto-battle. Win → gold (+ a rare item copy);
// lose → shed some gold. The "Raiding" upgrade track gives a small chance the daily raid isn't consumed.
// The old raid reward design (flat win gold, a gold penalty on defeat, a 0.5% chance to copy one of their
// items) is gone — a raid pays out of the FLEET table now, matched to the rank the rival's ship resembles.
// One reward design, so there is one thing to balance rather than two pulling against each other.
// ── RAIDING IS UNDER CONSTRUCTION ────────────────────────────────────────────────────────────────────────────
// SHIP BATTLES ARE PUBLIC (2026-08-09). Raiding was rebuilt from captain-vs-captain into ship-vs-ship, and the
// whole surface spent that rebuild behind `raidsEnabled` (= the dev allow-list) — the CTA, the target list, the
// buy-another-raid, the Cunning track, the incoming-raid reports and the quest/daily tasks. The gate and every
// one of its doors are gone; what is left is the feature.
//
const RAID_DODGE_BASE = 0.005, RAID_DODGE_PER = 0.0025; // 0.5% + 0.25%/level to NOT use up the daily raid
const raidDodgeChance = (lvl = 0) => RAID_DODGE_BASE + Math.max(0, lvl) * RAID_DODGE_PER;
const raidDodgePct = (lvl = 0) => Math.round(raidDodgeChance(lvl) * 1000) / 10; // one-decimal % for the card
// Daily raid allowance: BASE + ship perks (Celestial Sovereign +1) + set bonus. Count-based so >1/day works.
// Base raised 1 → 3: one raid a day made the whole raiding system a single tap you could miss entirely, and the
// upgrade track + Dread Corsair bonus had almost nothing to sit on top of.
const BASE_RAIDS_PER_DAY = 5; // covers fleet AND member raids since they share one pool (was 3 + a separate 3)
const raidsPerDay = (level = 1, setBonus = 0) => BASE_RAIDS_PER_DAY + boatPerks(level).bonusRaids + Math.max(0, setBonus);
const raidsUsedToday = (row) => (row?.raid_used_today ? (row?.raid_count || 0) : 0); // count only counts if it's TODAY's
// Full-set raid extras (Dread Corsair capstone): +1 raid/day and double raid-win gold. A COLLECTION set —
// assembling it is the achievement, so it counts what you own rather than what is in your slots.
async function equippedRaidExtras(buyerId) {
    const owned = await getOwnedSetIds(buyerId).catch(() => []);
    // ──── AND THE AMMONITE DOES NOT TIRE ────────────────────────────────────────
    // `neverturns` is counted in RAIDS, not percent — /25, so 25 is one extra a day and the ceiling of 75
    // is three. It joins `bonusRaids`, which is the set-bonus term, so it reaches BOTH callers of this
    // function (the raid gate and the sailing screen that shows how many you have left) for free. Putting it
    // at the gate alone would have given you raids the screen never admitted you had.
    //
    // Deliberately throughput and not power: nothing here touches guns, hull, accuracy or the matchmaker, so
    // an ancient shell of a pet cannot distort who you are matched against or what a volley does.
    let petRaids = 0;
    try {
        const { getPetSystemPerk } = await import("@/lib/marketplace/pet-combat.js");
        petRaids = Math.floor((Number(await getPetSystemPerk(buyerId, "neverturns")) || 0) / 25);
    } catch { /* no companion, no extra raids */ }
    return { bonusRaids: setRaidBonus(owned) + petRaids, doubleGold: setDoublesRaidGold(owned) };
}
// Spent your daily raid? Buy another. Cost DOUBLES with each reset that day. FREE while testing — flip
// RAID_RESET_PAID true (+ tune base) before release.
const RAID_RESET_PAID = true;       // resets cost gold now (testing freebies concluded)
const RAID_RESET_BASE = 300;        // first same-day reset costs this, then doubles each time
const RAID_RESET_MULT = 2;
const raidResetCost = (resetsToday = 0) => (RAID_RESET_PAID ? Math.round(RAID_RESET_BASE * Math.pow(RAID_RESET_MULT, Math.max(0, resetsToday))) : 0);
// Sailing achievement badge thresholds — kept HIGH on purpose (these are meant to be a grind / rare feats).
const BADGE_RAID_MARAUDER = 25, BADGE_RAID_SCOURGE = 100, BADGE_DIG_EXCAVATOR = 50, BADGE_VOYAGER = 100;
// Raid DEFENSE: when an attacker loses, the defender earns this cut of what the attacker lost, plus a small
// chance at gear (rarity weighted toward the bottom, up to epic). Badges are hard — you must be raided + win.
// The defender's cut was a share of the raider's gold penalty. There is no penalty any more — losing costs
// the battle and nothing else, as it does against the fleet — so there is nothing to take a share OF. The
// defender still gets the report and the badges for driving somebody off.
const BADGE_RAID_DEFENDER = 10, BADGE_RAID_BASTION = 50;
// Milestone thresholds for the newer sailing badges (waving, marine encounters, early voyages).
const BADGE_WAVE_FRIENDLY = 25, BADGE_WAVE_AMBASSADOR = 100, BADGE_WAVE_BELOVED = 500;
const BADGE_ENC_TESTED = 10, BADGE_ENC_VETERAN = 50, BADGE_FIRST_VOYAGE = 1, BADGE_SAIL_REGULAR = 25;
// Master Excavator. Kept at the 50 its description already promised — the badge is being pointed at a new
// mechanic, not made easier, and the old target was written for a model that took TEN fragments per chest.
// Against digging, where one finished dig is one chest, 50 is a real haul without being a grind.
const BADGE_CHESTS_FOUND = 50;
// Activity-earned COSMETICS (granted into mkt_cosmetic_unlock, idempotent). Kept modest — the owner dislikes
// grind — so they land well before the hard achievement badges. Art (CSS) is added in a later pass by id.
const COSMETIC_SAILOR_VOYAGES = 10;  // "Seasoned Sailor" border
const COSMETIC_WARBORN_WINS = 10;    // "Warborn" border
const COSMETIC_HOARD_FORGES = 10;    // "Buried Hoard" background

// After the free once-a-day tailwind is spent, extra tailwinds can be bought with gold — and the price DOUBLES
// for each extra one caught this voyage (wind_recharges), so spamming tailwinds gets expensive fast.
export const WIND_RECHARGE_COST = 500; // base cost of the FIRST extra tailwind
const windRechargeCost = (n = 0) => WIND_RECHARGE_COST * Math.pow(2, Math.max(0, n));

// ── Waves ── greet a passing member a few times a day for a little XP/coins + a small travel cut.
const WAVES_PER_DAY = 3;               // base daily waves; LUCK adds more (see wavesPerDay)
const WAVE_LUCK_PER = 4;               // Luck: +1 wave every this many Luck levels (max Luck 20 → +5 waves)
// Waving at a passing sailor is a courtesy, not an accomplishment — 261 waves a week at 25 XP was quietly a
// top-eight XP source for an action with no cost and no risk.
const WAVE_XP = 12;
const WAVE_COINS = 10;
const WAVE_SHAVE_MS = 2 * 60 * 1000; // 2 minutes off the remaining voyage
// Luck (find_level) is now a WAVES stat: more greetings per day, not a digging aid.
const wavesPerDay = (luckLevel = 0) => WAVES_PER_DAY + Math.floor(Math.max(0, luckLevel) / WAVE_LUCK_PER);

// ── Marine encounters ── FORTUNE now drives the chance a voyage rolls an encounter at its halfway mark
// (repurposed from "+buried fragments"). It is a FIGHT now — it pushes your phone and stops the voyage dead
// until you answer it. See encounters.js for the table and resolveDueEncounter() for the interruption.
// The most sailing time one encounter can give back. A fight is minutes; the gap between it being pushed and
// being answered can be a whole night's sleep, and crediting THAT pushed the arrival past where the member had
// already seen the boat land.
const ENCOUNTER_PAUSE_CAP_MS = 10 * 60 * 1000;
// How often a lure or a charm buries a SECOND chest. Not a certainty — an item that always doubled the best
// outcome in the feature would be the only thing anyone ever spent doubloons on.
const LURE_TWIN_CHANCE = 0.35;
const ENCOUNTER_BASE = 0.35;          // base chance the FIRST mark of a voyage has something waiting
const ENCOUNTER_PER_FORTUNE = 0.015;  // +1.5% per Fortune level → +30% at max (20)
const ENCOUNTER_CHANCE_CAP = 0.65;    // Fortune can raise the encounter chance up to this cap
function encounterChance(fortuneLevel = 0) {
    return Math.min(ENCOUNTER_CHANCE_CAP, ENCOUNTER_BASE + Math.max(0, fortuneLevel) * ENCOUNTER_PER_FORTUNE);
}
// The encounter TABLE now lives in encounters.js — twenty of them, each a real fight with its own stats and
// its own named loot, rather than eight emoji with a weighted drop list.

function pickWeighted(list) {
    const total = list.reduce((s, x) => s + x.w, 0) || 1;
    let r = Math.random() * total;
    for (const x of list) { r -= x.w; if (r <= 0) return x; }
    return list[list.length - 1];
}

// ── Gold Merchant island event ── a rare gold-clad showman who greets you when you LAND (before the dig):
// a coin-catch minigame for gold, a discounted exclusive shop, and a rare shot at his exclusive elephant pet.
const MERCHANT_BASE_CHANCE = 0.05;   // base chance the Gold Merchant appears on a landing
const MERCHANT_GOLD_FLOOR = 10;      // minimum coin-minigame payout (just for playing)
const MERCHANT_GOLD_CEIL = 200;      // safety cap only — the game's scoring is tuned to land ~150 on a great run
const MERCHANT_PET_ENCOUNTERS = 10;  // the elephant pet unlocks on your 10th meeting with the Gold Merchant
const MERCHANT_PET_ID = "elephant_spear";
const MERCHANT_PET_RARITY = "legendary";
// Elephant find bonus by EQUIPPED pet level (1..5): +1% → +5%.
const MERCHANT_PET_FIND = [0, 0.01, 0.02, 0.03, 0.04, 0.05];
// ── HIS STOCK, AND WHY IT IS CHEAP ───────────────────────────────────────────────────────────────────────────
// A 5%-per-landing showman you meet a handful of times a month has to be WORTH stopping for, and at 25-35% off
// he was not: the Tome of Wisdom came to 975 against 1,500 in a shop you can open any time you like, for a
// saving of about one coin-toss. Every price was roughly twice what it should have been for a once-in-a-blue-
// moon event, so this is a flat two-thirds off instead — the Tome lands at 495, and meeting him actually means
// something.
//
// ONE discount for the whole cart, rather than a per-item number, because there is nothing to tune per item:
// the interesting thing about a ware is what it does, not whether the showman feels 25% or 35% generous today.
const MERCHANT_DISCOUNT = 0.67;
// Where a ware is buyable in the ordinary shop, its base IS the shop price — read from CONSUMABLES rather than
// copied here, so the discount can never quietly drift into a markup when a shop price moves. The drop-only
// ones have no shop price to read, so they carry a notional value: what the piece would sell for if it were
// stocked, which is what the percentage is honestly a discount FROM.
const MERCHANT_STOCK = [
    { id: "treat_wild", base: 1600 },        // drop-only
    { id: "treat_marrow", base: 3200 },      // drop-only
    { id: "spin_golden_ticket", base: 2400 },// drop-only
    { id: "scroll_wisdom" },                 // 1,500 in the shop
    { id: "pot_secondwind" },                // 3,200 in the shop
    { id: "stone_ember" },                   // 3,500 in the shop
];
const wareBase = (s) => s.base ?? CONSUMABLES[s.id]?.price ?? 1000;
// Rounded to the nearest 5 — a showman shouts "495", not "494.7". Priced by a FUNCTION, not by whatever number
// happened to be written into merchant_json when the offer was rolled: an offer sits in that column until the
// next voyage, so a price change that only touched the roll would leave every merchant already on a beach
// selling at yesterday's prices, and there is no reason for the player to care which side of a deploy they
// landed on. Read, display and charge all call this.
const warePrice = (id) => {
    const s = MERCHANT_STOCK.find((w) => w.id === id);
    return s ? Math.max(1, Math.round((wareBase(s) * (1 - MERCHANT_DISCOUNT)) / 5) * 5) : null;
};

// ── LEVEL-CORRECT PET ART FOR A SET OF MEMBERS ───────────────────────────────────────────────────────────────
// Everywhere a pet appears on a boat -- the captain's, the fleet on the horizon, both sides of a raid, the
// defence log -- it used getPetSpriteData() alone, which only holds the Lv1 BASE sprite. So a fully evolved pet
// still sailed in its starter form for every member on screen. The farm and the boss scene already show the
// sprite for the pet's CURRENT level; this brings sailing in line.
//
// Takes [{ buyerId, petId }] and returns buyerId -> { url, flip }, with one query for all the levels rather
// than one per member.
async function petArtByBuyer(pairs) {
    const wanted = (pairs || []).filter((p) => p?.buyerId && p?.petId);
    if (!wanted.length) return {};
    const [base, levels, xpRows] = await Promise.all([
        getPetSpriteData().catch(() => ({})),
        getPetSpriteLevelData().catch(() => ({})),
        // Two plain arrays rather than a record[] of interpolated pairs -- the pair form would have to build
        // SQL literals out of ids. This over-fetches a little (any listed member x any listed pet) and the
        // exact pair is matched in JS below.
        db.query(
            `SELECT buyer_id, pet_id, xp, look_level FROM mkt_pet_level
              WHERE buyer_id = ANY($1::text[]) AND pet_id = ANY($2::text[])`,
            [[...new Set(wanted.map((w) => String(w.buyerId)))], [...new Set(wanted.map((w) => String(w.petId)))]]
        ).catch(() => []),
    ]);
    const xpFor = new Map((xpRows || []).map((r) => [`${r.buyer_id}|${r.pet_id}`, Number(r.xp) || 0]));
    // Keyed the same way, off the same rows — a chosen look costs this path no extra query at all.
    const lookFor = new Map((xpRows || []).map((r) => [`${r.buyer_id}|${r.pet_id}`, Number(r.look_level) || 0]));
    // Both captains' crews in one query — a battle draws two pets, not two hundred.
    const { stoneMapForMembers } = await import("@/lib/marketplace/pet-ascension.js");
    const crewStones = await stoneMapForMembers(wanted.map((w) => w.buyerId).filter(Boolean)).catch(() => new Map());
    const out = {};
    for (const w of wanted) {
        const lvl = petLevelForXp(xpFor.get(`${w.buyerId}|${w.petId}`) || 0, collectibleById(w.petId)?.rarity);
        const art = pickPetSpriteForLevel(base[w.petId], levels[w.petId], lvl, (crewStones.get(w.buyerId) || {})[w.petId] || null,
            lookFor.get(`${w.buyerId}|${w.petId}`) || null);
        if (art?.url) out[w.buyerId] = { url: art.url, flip: art.flip === true };
    }
    return out;
}

// The equipped elephant pet's merchant-find bonus (0 if it isn't equipped).
async function merchantFindBonus(buyerId) {
    const b = await db.queryOne(`SELECT featured_collectible FROM mkt_buyer WHERE id = $1`, [buyerId]).catch(() => null);
    if (b?.featured_collectible !== MERCHANT_PET_ID) return 0;
    const xpRow = await db.queryOne(`SELECT xp FROM mkt_pet_level WHERE buyer_id = $1 AND pet_id = $2`, [buyerId, MERCHANT_PET_ID]).catch(() => null);
    const lvl = petLevelForXp(xpRow?.xp || 0, MERCHANT_PET_RARITY);
    return MERCHANT_PET_FIND[Math.max(1, Math.min(5, lvl))] || 0;
}

// ── SEA AFFINITY ── equipped GEAR + PET grant sailing-only effect POINTS (broadside/ironclad/plunder/bounty/dredge/trove/tailwind).
// Aggregated here and converted to real effects by seaEffects(). Never touches boss power. Pet points scale by
// the equipped pet's level (1..5 → ~0.36x..1.0x), mirroring the elephant's merchant-find bonus.
export async function equippedSeaAffinity(buyerId) {
    // Must list EVERY real SEA_META effect key — the merges below use `for (k in sea)`, so any key missing here
    // is silently dropped. (This previously seeded only plunder/dredge/bulwark/tailwind, so broadside, ironclad,
    // bounty and trove were always 0 for BOTH gear and pets — Turtle/Marlin/Anglerfish etc. did nothing. The
    // old `bulwark` key wasn't a real effect and is removed.)
    const sea = { broadside: 0, ironclad: 0, plunder: 0, bounty: 0, dredge: 0, trove: 0, tailwind: 0, angling: 0 };
    if (!buyerId) return sea;
    const [bySlot, me, ownedIds] = await Promise.all([
        getEquippedIds(buyerId).catch(() => ({})),
        db.queryOne(`SELECT featured_collectible FROM mkt_buyer WHERE id = $1`, [buyerId]).catch(() => null),
        getOwnedSetIds(buyerId).catch(() => []),
    ]);
    // Worn gear's sea affixes, PLUS the affix on every Corsair piece you own. Trophies cannot be equipped at
    // all, so the loadout alone would drop them and the collection panel's "+4 Tailwind" would be a lie. They
    // come from their own table now, so the two are summed separately rather than through one id list.
    const ownedPieces = await getOwnedPieceIds(buyerId).catch(() => []);
    const gear = sumItemSea(Object.values(bySlot || {}));
    const trophySea = sumPieceSea(ownedPieces);
    for (const k in sea) sea[k] += (gear[k] || 0) + (trophySea[k] || 0);
    // ── ⚠️ THE SET TIERS READ GEAR TOO, AND THE PER-PIECE AFFIX ABOVE DOES NOT ──────────────────────────
    // Two different questions off two different lists, and they are easy to collapse into one by accident.
    // The affix above is a TROPHY'S OWN STAT and only trophies have one, so it reads mkt_user_collection.
    // A set TIER asks "how many of this set do you own", and three of the collection sets are made of real
    // ITEMS (the Hallowe'en three) rather than trophies — so asking the trophy table alone answered 0 for
    // them and their need-2 and need-4 tiers paid nothing at all, silently, while their CAPSTONES worked
    // fine because those already read getOwnedSetIds.
    //
    // No Hallowe'en set is a SEA set, so this line changes nothing today — it is changed anyway so the three
    // readers stay identical and the next item-based collection cannot land half-working.
    const setSea = setSeaBonus(await getOwnedSetIds(buyerId).catch(() => []));
    for (const k in sea) sea[k] += setSea[k] || 0;
    const petId = me?.featured_collectible;
    const pet = petId ? collectibleById(petId) : null;
    if (pet?.sea) {
        const xpRow = await db.queryOne(`SELECT xp FROM mkt_pet_level WHERE buyer_id = $1 AND pet_id = $2`, [buyerId, petId]).catch(() => null);
        const lvl = Math.max(1, Math.min(5, petLevelForXp(xpRow?.xp || 0, pet.rarity)));
        for (const k in sea) sea[k] += Math.round((pet.sea[k] || 0) * (0.2 + 0.16 * lvl));
    }
    // Earned SAILING/raiding/digging BADGES add sea affinity too (their thematic bonus).
    const badgeSea = await getBadgeSea(buyerId).catch(() => ({}));
    for (const k in sea) sea[k] += badgeSea[k] || 0;
    // Rare Forge "attunement" sea affixes (Dredge / Trove / Tailwind) on equipped gear add points too.
    const utilSea = (await getEquippedUtilTotals(buyerId).catch(() => ({ sea: {} }))).sea || {};
    for (const k in sea) sea[k] += utilSea[k] || 0;
    // ── THE EQUIPPED PET'S SIGNATURE ── `sea_plunder`, carried by the Tidecaller, the Corsair's Parrot and
    // the Croc. Its card has always read "+X% gold from raids and the sea merchant" and NOTHING read the key:
    // it was the one pet system-perk in the game with no consumer, so three signature abilities were a
    // sentence on a card. Delivered as BOUNTY points rather than a bolted-on multiplier — bounty is already
    // "+3% raid/merchant gold per point" (see seaEffects), so v/3 points is exactly the v% the card promises,
    // and it inherits the same +60% cap instead of quietly sailing past it.
    // Imported here rather than at the top for the same reason its three neighbours in this file are
    // (following_sea, seafaring, beachcomber): pet-combat pulls in the combat stack, and sailing is already
    // on the other end of that chain.
    const { getPetSystemPerk } = await import("@/lib/marketplace/pet-combat.js");
    const plunderPct = await getPetSystemPerk(buyerId, "sea_plunder").catch(() => 0);
    if (plunderPct > 0) sea.bounty += plunderPct / 3;
    return sea;
}
// Sea-affinity POINTS → real effects. Plain tunable numbers (no env). Stackers are CAPPED so the rare gear that
// carries them stays special and can't trivialise a system.
function seaEffects(sea = {}) {
    return {
        // Raiding
        raidDmgMult: 1 + Math.min(0.4, (sea.broadside || 0) * 0.02),     // Broadside: +2% raid volley damage/pt (cap +40%)
        raidDmgReduction: Math.min(0.45, (sea.ironclad || 0) * 0.015),   // Ironclad: −1.5% incoming raid damage/pt (cap −45%)
        // Plunder used to raise the odds of copying a beaten crew's gear. That reward is gone, so rather than
        // leave the stat dead — and the Dread Corsair set advertising a bonus that does nothing — it now
        // fattens what a raid actually pays: +2% per point on the purse, capped at +50%.
        plunderBonus: Math.min(0.5, (sea.plunder || 0) * 0.02),
        goldBonus: Math.min(0.6, (sea.bounty || 0) * 0.03),             // Bounty: +3% raid/merchant gold/pt (cap +60%)
        // Digging
        digProcBonus: Math.min(0.18, (sea.dredge || 0) * 0.01),         // Dredge: +1% dig-tool proc/pt (cap +18%)
        fragBonus: Math.min(0.6, (sea.trove || 0) * 0.03),             // Trove: +3% dig DOUBLOONS/pt (cap +60%) — the name is older than the currency
        // Voyages
        voyageSpeed: Math.min(0.15, (sea.tailwind || 0) * 0.01),        // Tailwind: −1% voyage time/pt (cap −15%)
        bonusWaves: Math.floor((sea.tailwind || 0) / 4),                // Tailwind: +1 daily wave per 4 points
        // Fishing — Angling buys casts and tilts the species roll. The curve itself lives in fishing.js
        // (anglingEffects) since both effects are consumed there; this just passes the raw points through.
        angling: sea.angling || 0,
    };
}

// Roll the merchant ONCE per voyage, lazily, at the "arrived" interstitial (landed, no dig yet, not rolled).
// merchant_json: NULL = not rolled; {none:true} = rolled/no merchant; an object = the merchant is here.
// `guarantee` forces the merchant WITHOUT spending a Treasure Map — it is how Market Day gets its restock.
// Before maps stacked, both did the same thing (set the boolean) because a boolean cannot tell the two apart;
// now that it is a count, a free restock that wrote the column would overwrite a member's banked maps and a
// restock that decremented it would charge them a map for a power they paid for with something else.
async function rollMerchant(buyerId, retry = 0, { guarantee = false } = {}) {
    const row = await readRow(buyerId);
    if (!row || row.dig_state || row.merchant_json != null) return;
    // A PAUSED VOYAGE HAS NOT ARRIVED. The clock stops while something is alongside, and `returns_at` is only
    // pushed forward when the fight ends — so between those two moments the stored arrival time can pass
    // while the boat is, in fact, still being boarded.
    const arrived = row.departed_at && row.returns_at && !row.encounter_paused_at
        && Date.now() >= new Date(row.returns_at).getTime();
    if (!arrived) return;

    // ── ASCENSION POWERS ON A LANDING ────────────────────────────────────────────────────────────────────────
    // This is the one hook in the file that fires EXACTLY ONCE PER VOYAGE — merchant_json is the latch, and it
    // is set unconditionally at the end of this function. Anything "one voyage in three" belongs here; put it
    // on the dig or the collect and it fires per fragment or per re-read instead.
    const landfall = await equippedPowers(buyerId);
    if (landfall.has("salvager_s_claim") && oneIn(3)) {
        const pool = randomDropPool();
        const pick = pool[Math.floor(Math.random() * pool.length)];
        if (pick) await grantItem(buyerId, pick.id, { source: "sail_salvage" }).catch(() => {});
    }
    // The Full Manifest draws from the locker — but NOT the whole locker. The Elixir and the Sands are
    // re-redemption tokens for real merchandise (see the note on LOCKER), which is why they are priced at five
    // thousand doubloons. A power that hands one out free is the same hole in the till by another door.
    if (landfall.has("full_manifest") && oneIn(3)) {
        const safe = LOCKER_LIST.filter((l) => !MANIFEST_EXCLUDED.has(l.id));
        const pick = safe[Math.floor(Math.random() * safe.length)];
        if (pick) await grantConsumable(buyerId, pick.consumable, 1).catch(() => {});
    }

    // ⚠️ A COUNT, NOT A FLAG. See mig460 — Treasure Maps bank the way Lucky Lures do, so this column holds how
    // many are waiting and this landing spends exactly one of them.
    const maps = Number(row.force_merchant) || 0;
    const forced = guarantee || maps > 0; // a Treasure Map (or Market Day) guarantees the merchant this landing
    // luckyChance passes a forced 1 straight back out — a Treasure Map is a guarantee, not a probability.
    const chance = forced ? 1 : luckyChance(MERCHANT_BASE_CHANCE + await merchantFindBonus(buyerId), await fortuneFor(buyerId).catch(() => 0));
    let offer = { none: true };
    if (Math.random() < chance) {
        const stock = [...MERCHANT_STOCK].sort(() => Math.random() - 0.5).slice(0, 3).map((s) => {
            const c = CONSUMABLES[s.id] || {};
            return { id: s.id, name: c.name || s.id, emoji: c.emoji || "🧪", desc: c.desc || "", price: warePrice(s.id), off: Math.round(MERCHANT_DISCOUNT * 100) };
        });
        // The pet is earned by MEETING the merchant MERCHANT_PET_ENCOUNTERS times (set below), not by the minigame.
        offer = { shop: stock, minigamePlayed: false, goldWon: 0, perfect: false, petGranted: null };
    }
    // Guard on merchant_json IS NULL so concurrent reads roll it exactly once.
    //
    // ── THE MAP IS SPENT BY THE ROLL, NOT BEFORE IT ──────────────────────────────────────────────────────
    // `force_merchant` used to be cleared the moment we got this far, in its own statement, twenty lines above
    // the write that actually delivers the merchant. Anything that lost the race to that write — a second
    // concurrent read of the same landing — therefore burned somebody's Treasure Map and produced nothing.
    // Clearing it in the SAME guarded update means the flag and the shelf are one decision: the roll that wins
    // spends the map, and a roll that does not win leaves it in the pack for the next landing.
    // ── AND THE FLAG IS COMPARED, NOT JUST CLEARED ───────────────────────────────────────────────────────
    // ⚠️ THE SECOND HALF OF THE SAME RACE. Clearing the map in this guarded write closed the case where two
    // reads of one landing both delivered — but `forced` is read twenty lines above and the flag was cleared
    // here UNCONDITIONALLY, so the other order was still open: a roll that read the flag as false, then a
    // Treasure Map applied while this function was deciding, then this write landing "no merchant today" AND
    // turning the map off. The map was spent, nothing came of it, and the guarantee was gone.
    //
    // GrayKitsune, 25 August: "I used a treasure map that never activated the merchant, I thought it would
    // pop on the next one and it didnt, just vanished instead." SoullessShiitake hit the same thing on the
    // 7th. Both are this window, which is small and is exactly as wide as one landing's page load.
    //
    // So the update only fires while the column still reads the way this roll decided against, which makes the
    // read and the spend one atomic decision. A roll that loses that comparison lost to a map, so it rolls
    // again — once — and that second pass sees the map and honours it.
    //
    // ⚠️ THE COMPARISON IS THE EXACT COUNT, AND IT HAS TO BE. As a boolean this compared TRUE/FALSE, which
    // could not see a third map arriving while two were already banked. `COALESCE(force_merchant, 0) = $3`
    // notices any change at all, so every version of that race ends in a re-roll rather than a silent loss.
    //
    // And the spend is ONE, not a clear: a landing honours one map and leaves the rest in the bank. `spend` is
    // 0 when a free guarantee (Market Day) is what forced this roll — see the note on the signature.
    const spend = !guarantee && maps > 0 ? 1 : 0;
    const rolled = await db.queryOne(
        `UPDATE mkt_sailing SET merchant_json = $2::jsonb,
                force_merchant = GREATEST(0, COALESCE(force_merchant, 0) - $4), updated_at = NOW()
          WHERE buyer_id = $1 AND merchant_json IS NULL AND COALESCE(force_merchant, 0) = $3
          RETURNING buyer_id`,
        [buyerId, JSON.stringify(offer), maps, spend]).catch(() => null);
    if (!rolled && retry < 1) {
        const again = await readRow(buyerId).catch(() => null);
        // Only when the shelf is still empty: a lost race against another DELIVERY is the case the guard was
        // already handling correctly and must not be rolled a second time.
        if (again && again.merchant_json == null) return rollMerchant(buyerId, retry + 1, { guarantee });
    }
    if (rolled && !offer.none) {
        await grantEventBadge(buyerId, "merchant_met").catch(() => {}); // "Gold Rush" — met the merchant
        // Count the encounter; the exclusive elephant pet unlocks on the MERCHANT_PET_ENCOUNTERS-th meeting.
        const cnt = await db.queryOne(`UPDATE mkt_sailing SET merchant_encounters = merchant_encounters + 1 WHERE buyer_id = $1 RETURNING merchant_encounters`, [buyerId]).catch(() => null);
        if ((cnt?.merchant_encounters || 0) === MERCHANT_PET_ENCOUNTERS) {
            await db.query(`INSERT INTO mkt_cosmetic_unlock (buyer_id, category, ref) VALUES ($1, 'pet', $2) ON CONFLICT DO NOTHING`, [buyerId, MERCHANT_PET_ID]).catch(() => {});
            // Flag it on this offer so the merchant screen celebrates the unlock right now.
            await db.query(`UPDATE mkt_sailing SET merchant_json = merchant_json || jsonb_build_object('petGranted', $2::text, 'petMilestone', TRUE) WHERE buyer_id = $1`, [buyerId, MERCHANT_PET_ID]).catch(() => {});
        }
    }
}

// Dig board.
const DIG_COLS = 4;
const DIG_ROWS = 4;
const DIG_MAX_DEPTH = 3;      // layers of dirt over every tile — you chip straight down through them
const BASE_STAMINA = 12;      // digs per voyage (flat; extend mid-dig with "buy more digs")
const RARITY_UPGRADE_PER_LEVEL = 0.005; // Rarity: +0.5%/level chance the chest BURIED on the island is a tier better
const DIG_REFILL = 5;         // extra digs you can buy mid-excavation
const DIG_REFILL_COST = 300;  // base cost of the FIRST refill; DOUBLES per refill bought this dig (board.refills)
const digRefillCost = (n = 0) => DIG_REFILL_COST * Math.pow(2, Math.max(0, n));

// ── DIGGING UPGRADES (separate from the boat) ── five gold-leveled tracks. Each track's PER-LEVEL value ×
// its MAX level = the cap Luke asked for.
export const DIG_TRACKS = {
    stamina:   { max: 10, per: 1,    cap: 10,   kind: "count" }, // +1 dig per trip / level
    pierce:    { max: 5,  per: 0.03, cap: 0.15, kind: "pct" },   // dig clears ALL layers of a tile — 15% max
    strike:    { max: 5,  per: 0.006, cap: 0.03, kind: "pct" },  // a dig strikes a lucky bonus fragment — 3% max (was 10%, far too rich)
    efficient: { max: 5,  per: 0.04, cap: 0.20, kind: "pct" },   // a tool doesn't spend its stamina charge — 20% max
    detonator: { max: 5,  per: 0.01, cap: 0.05, kind: "pct" },   // a dig spawns a free explosion — 5% max
};
const digTrackValue = (t, lvl) => Math.min(DIG_TRACKS[t].cap, Math.max(0, lvl) * DIG_TRACKS[t].per);

// Area-clear TOOLS — no longer selected/charged. They fire as RANDOM PROCS on a dig, each clearing a cols×rows
// patch `layers` deep. Unlocked by CHEST-POINTS (chests you've forged, weighted by tier: 1/2/3/4). You can
// INVEST gold to raise a tool's proc chance up to TOOL_MAX_LEVEL (each level costs exponentially more).
// Tools unlock off DIG UPGRADE LEVELS — the total you've put into the five excavation tracks (30 available:
// stamina 10, pierce/strike/efficient/detonator 5 each).
//
// They used to unlock off "chest points": chests you'd forged, weighted 1-4 by tier, needing 12 / 30 / 100 /
// 400. That number lived nowhere the player could watch it climb, came from a different system entirely, and
// 400 weighted chests is a number nobody could relate to a goal. Now it's the thing directly above the tools
// on the same screen — invest in digging, and digging tools open up. You can see exactly how close you are.
const DIG_TOOLS = [
    { id: "wide",      name: "Wide Dig",   emoji: "🪓", sprite: "/images/sailing/tool-wide.webp",      unlockPoints: 3,  cols: 2, rows: 2, layers: 1 },
    { id: "deep",      name: "Deep Blast", emoji: "💥", sprite: "/images/sailing/tool-deep.webp",      unlockPoints: 8,  cols: 2, rows: 2, layers: 2 },
    { id: "quake",     name: "Quake",      emoji: "🌋", sprite: "/images/sailing/tool-quake.webp",     unlockPoints: 15, cols: 3, rows: 3, layers: 1 },
    { id: "cataclysm", name: "Cataclysm",  emoji: "☄️", sprite: "/images/sailing/tool-cataclysm.webp", unlockPoints: 24, cols: 3, rows: 3, layers: 2 },
];
// Total levels invested across the five excavation tracks — the tools' unlock currency.
const digUpgradeLevels = (row) => Object.values(DIG_TRACK_COL).reduce((n, col) => n + (Number(row?.[col]) || 0), 0);
const DIG_LEVELS_TOTAL = 30;
const TOOL_PROC_BASE = 0.015;      // 1.5% per unlocked tool at level 0 …
const TOOL_PROC_PER_LEVEL = 0.007; // … +0.7%/level → 5% when maxed
const TOOL_MAX_LEVEL = 5;
const toolProcChance = (lvl = 0) => TOOL_PROC_BASE + Math.min(TOOL_MAX_LEVEL, Math.max(0, lvl)) * TOOL_PROC_PER_LEVEL;
const toolUpgradeCost = (lvl = 0) => Math.round(250 * Math.pow(2.2, Math.max(0, lvl))); // 250 → 550 → 1210 → 2662 → 5856
// Tier-weighted chest points, 1-4. This used to be paid by FORGING a chest, and when forging went it
// stopped being written by anything at all — which quietly froze the DIGGERS LEADERBOARD it ranks.
// Kaishiern spotted the gap from the outside ("the boat upgrades need to be adjusted"). A chest you
// dug up now scores exactly what a forged one did, so nobody's standing moved and the board is
// climbable again.
const CHEST_POINT_WEIGHT = (tierKey) => Math.min(4, Math.max(1, CHEST_ORDER.indexOf(tierKey) + 1));
const unlockedTools = (points = 0) => DIG_TOOLS.filter((t) => points >= t.unlockPoints);
const DIG_TRACK_COL = { stamina: "dig_stamina_level", pierce: "dig_pierce_level", strike: "dig_strike_level", efficient: "dig_efficient_level", detonator: "dig_detonator_level" };
function digTrackView(row, t) {
    const lvl = row?.[DIG_TRACK_COL[t]] || 0;
    const def = DIG_TRACKS[t];
    return { level: lvl, max: def.max, cost: upgradeCost(lvl), maxed: lvl >= def.max, kind: def.kind, cap: def.cap, valueNow: digTrackValue(t, lvl), valueNext: digTrackValue(t, lvl + 1) };
}
function digUpgradesView(row) {
    const stamLvl = row?.dig_stamina_level || 0;
    return {
        stamina: { ...digTrackView(row, "stamina"), digsNow: digStamina(stamLvl), digsNext: digStamina(stamLvl + 1) },
        pierce: digTrackView(row, "pierce"),
        strike: digTrackView(row, "strike"),
        efficient: digTrackView(row, "efficient"),
        detonator: digTrackView(row, "detonator"),
    };
}
// Tool INVEST view — each tool's unlock state (by chest-points), current proc %, and next invest level/cost.
function toolsView(row) {
    const points = digUpgradeLevels(row);
    const levels = (row && typeof row.dig_tool_levels === "object" && row.dig_tool_levels) || {};
    const tools = DIG_TOOLS.map((t) => {
        const lvl = Number(levels[t.id]) || 0;
        const unlocked = points >= t.unlockPoints;
        return {
            id: t.id, name: t.name, emoji: t.emoji, sprite: t.sprite, area: `${t.cols}×${t.rows}`, layers: t.layers,
            tiles: t.cols * t.rows * t.layers,
            unlocked, unlockPoints: t.unlockPoints,
            // How close you are, so the lock isn't a mystery.
            toUnlock: Math.max(0, t.unlockPoints - points),
            level: lvl, max: TOOL_MAX_LEVEL, maxed: lvl >= TOOL_MAX_LEVEL,
            procNow: toolProcChance(lvl), procNext: toolProcChance(lvl + 1), cost: toolUpgradeCost(lvl),
        };
    });
    return { points, pointsTotal: DIG_LEVELS_TOTAL, tools, nextUnlock: tools.find((t) => !t.unlocked) || null };
}

// The 8 boat FORMS. Reaching each level unlocks a new hull art (BOAT_ART[tier]) + a permanent perk applied by
// boatPerks(). Perks are cumulative and reuse the existing engine knobs so they're cheap + safe.
const MILESTONES = [
    { level: 10, tier: 2, name: "Swift Cutter", perk: "The buried chest sits one dirt layer shallower", buried: 1 },
    { level: 20, tier: 3, name: "Trade Brig", perk: "Voyages are 10% faster", voyage: 0.9 },
    // WAS "a forged chest is upgraded a tier". Forging is gone — you dig the real chest up now — so this read as
    // a perk for a thing that no longer exists, which is how GrayKitsune and ValkyrieSylve both found it. The
    // PERK never stopped working: `chest` feeds the same buried-chest tier roll it always did (boatPerks →
    // rarityPct). Only the sentence was left behind, the same way the Ghost Ship's was at level 80.
    { level: 30, tier: 4, name: "Trade-Wind Schooner", perk: "+12% chance the buried chest is a tier better", chest: 0.12 },
    { level: 40, tier: 5, name: "Gilded Galleon", perk: "15% chance a tailwind isn't used up", windSave: 0.15 },
    { level: 50, tier: 6, name: "Iron Man-o'-War", perk: "One corner of the chest always breaks the surface", surface: true },
    { level: 60, tier: 7, name: "Arcane Frigate", perk: "Voyages are another 10% faster", voyage: 0.9 },
    { level: 70, tier: 8, name: "Dragon Ship", perk: "Chest one layer shallower + 12% chance it is a tier better", buried: 1, chest: 0.12 },
    // WAS "forge chests with 8 fragments instead of 10". Forging is gone, so this became a perk that read
    // well and moved nothing. Repointed to chest-upgrade chance, which the tier roll genuinely consumes.
    { level: 80, tier: 9, name: "Ghost Ship", perk: "+15% chance the buried chest is a tier better", chest: 0.15 },
    { level: 90, tier: 10, name: "Leviathan Dreadnought", perk: "Maw of the Deep — every dig hauls back bonus doubloons; 5% chance a dig doesn't use a charge", voyageFrags: 2, digSave: 0.05 },
    { level: 100, tier: 11, name: "Celestial Warship", perk: "Celestial Sovereign — +1 raid per day, a guaranteed opening critical, and a stun each fight", bonusRaids: 1, openingCrit: true, raidStun: true },
];

const BOAT_ART = {
    1: "/images/sailing/boat-tier1-wood.png",
    2: "/images/sailing/boat-tier2-cutter.png",
    3: "/images/sailing/boat-tier3-brig.png",
    4: "/images/sailing/boat-tier4-schooner.png",
    5: "/images/sailing/boat-tier5-galleon.png",
    6: "/images/sailing/boat-tier6-manowar.png",
    7: "/images/sailing/boat-tier7-arcane.png",
    8: "/images/sailing/boat-tier8-dragon.png",
    9: "/images/sailing/boat-tier9-ghost.png",
    10: "/images/sailing/boat-tier10-leviathan.png",
    11: "/images/sailing/boat-tier11-celestial.png",
};
export const OCEAN_BG = "/images/sailing/ocean-bg.png";
export const DIG_BG = "/images/sailing/dig-bg.png";
export const ISLAND_ART = "/images/sailing/island.png";
// Ten scrolling sky/seascapes — the client randomly picks one per app open, so the horizon varies (sunset,
// night, storm, fog…) each session and scrolls behind the boat while sailing.
const SKY_BGS = ["sunset", "sunrise", "night", "storm", "fog", "clearday", "goldenhour", "dusk", "overcast", "aurora"]
    .map((t) => `/images/sailing/sky-${t}.png`);
// Dig-pit backdrop hints at the RARITY of the duration you chose (short→plain, standard→gold, long→mythic).
const DIG_BGS = { short: "/images/sailing/dig-short.png", standard: "/images/sailing/dig-standard.png", long: "/images/sailing/dig-long.png",
    // A charted island has to LOOK like somewhere else or the whole loop lands you on the same beach.
    charted: "/images/sailing/dig-charted.png" };

// --- pure curves ---------------------------------------------------------------------------------------
// A new boat form every LEVELS_PER_FORM levels, capped at BOAT_TIERS distinct arts (level 80 → tier 9).
export function boatTier(level) { return Math.min(BOAT_TIERS, Math.floor(Math.max(1, level) / LEVELS_PER_FORM) + 1); }
export function boatArt(level) {
    // Show the highest boat art at/below this tier (so un-minted higher tiers fall back to the last real one).
    for (let t = boatTier(level); t >= 1; t--) if (BOAT_ART[t]) return BOAT_ART[t];
    return BOAT_ART[1];
}
// The boat's current FORM name (the highest milestone reached); the tier-1 starter has no milestone.
export function boatName(level) {
    let name = "Wooden Dinghy";
    for (const m of MILESTONES) if (level >= m.level) name = m.name;
    return name;
}
// A member's SHIP summary for their public profile (name, level, form, hull art). null if they've never
// sailed (no mkt_sailing row) — so it only shows for members who actually have a boat.
export async function getPublicShip(buyerId) {
    if (!buyerId) return null;
    const row = await db
        .queryOne(
            `SELECT COALESCE(speed_level,0) AS speed_level, COALESCE(luck_level,0) AS luck_level,
                    COALESCE(rarity_level,0) AS rarity_level, COALESCE(find_level,0) AS find_level,
                    COALESCE(raid_level,0) AS raid_level, COALESCE(voyages_completed,0) AS voyages_completed
               FROM mkt_sailing WHERE buyer_id = $1`,
            [buyerId]
        )
        .catch(() => null);
    if (!row) return null;
    const level = boatLevelFromUpgrades(row.speed_level, row.luck_level, row.rarity_level, row.find_level, row.raid_level);
    return {
        name: boatName(level),
        level,
        tier: boatTier(level),
        forms: BOAT_TIERS,
        art: boatArt(level),
        voyages: row.voyages_completed,
    };
}
// Cumulative milestone perks unlocked at this boat level.
function boatPerks(level) {
    const p = { buried: 0, voyageMult: 1, chestBonus: 0, surface: false, windSave: 0,
        digSave: 0, raidStun: false, voyageFrags: 0, openingCrit: false, bonusRaids: 0 };
    for (const m of MILESTONES) {
        if (level < m.level) break;
        if (m.buried) p.buried += m.buried;
        if (m.voyage) p.voyageMult *= m.voyage;
        if (m.chest) p.chestBonus += m.chest;
        if (m.surface) p.surface = true;
        if (m.windSave) p.windSave = Math.max(p.windSave, m.windSave);
        if (m.digSave) p.digSave = Math.max(p.digSave, m.digSave);
        if (m.raidStun) p.raidStun = true;
        if (m.voyageFrags) p.voyageFrags += m.voyageFrags;
        if (m.openingCrit) p.openingCrit = true;
        if (m.bonusRaids) p.bonusRaids += m.bonusRaids;
    }
    return p;
}
// The 8 boat forms for the UI: each milestone with its unlock level, perk, and unlocked/current state.
function boatFormsView(level) {
    return MILESTONES.map((m) => ({
        level: m.level, tier: m.tier, name: m.name, perk: m.perk,
        art: BOAT_ART[m.tier] || BOAT_ART[1],
        unlocked: level >= m.level,
        current: level >= m.level && (m.level === 80 || level < m.level + LEVELS_PER_FORM), // the freshest unlocked form
    }));
}
function rawVoyageMs(speedLevel = 0) {
    return Math.max(MIN_VOYAGE_MS, BASE_VOYAGE_MS - Math.max(0, speedLevel) * SPEED_OFF_MS_PER_LEVEL);
}
// Voyage time including the boat's speed-perk milestones.
export function voyageDurationMs(speedLevel = 0, level = 1) {
    return Math.max(MIN_VOYAGE_MS, Math.round(rawVoyageMs(speedLevel) * boatPerks(level).voyageMult));
}
// Progressive cost — each level costs quadratically more than the last.
function upgradeCost(nextLevel) { return 100 * (nextLevel + 1) * (nextLevel + 1); }

// ── ⚠️ THE BOAT'S FIVE TRACKS ARE HALF PRICE, AND ONLY THE BOAT'S ───────────────────────────────────────────
// Luke: "Ship upgrades are a bit too expensive, it's the most expensive upgrade track by far."
//
// He is right, and the arithmetic is worse than "a bit". The boat is the only thing in the game with FIVE
// tracks that each run to twenty, so the same curve that is a modest sink on a five-level dig track becomes
// the biggest gold sink there is. Measured against what the Den actually holds:
//
//     boat level 60 ... 310,600 gold      (a third of every coin in the game, for one person)
//     boat level 90 ... 1,022,100 gold
//     every coin held by all 161 members ... 940,749
//
// So the rung at ninety cost more than the entire money supply, and the top sailor — Eric D, boat 51 — had
// spent 192,500 getting a little past half way. That became acute the moment the ability ladder landed on
// boat levels 30/60/90: two of the three rungs were priced out of existence.
//
// ⚠️ THE BOAT TRACKS ONLY. Digging and fishing come down the SAME buy path and shared this function, and
// their tracks stop at five or ten levels, so the curve was never the problem there — cutting them too would
// be repricing two features nobody complained about. They keep upgradeCost; the five boat tracks get this.
function boatUpgradeCost(nextLevel) { return 50 * (nextLevel + 1) * (nextLevel + 1); }
const BOAT_TRACKS = new Set(["speed", "fortune", "rarity", "luck", "raid"]);
const costForTrack = (kind, nextLevel) =>
    (BOAT_TRACKS.has(String(kind)) ? boatUpgradeCost : upgradeCost)(nextLevel);
// Dig count is a DIGGING upgrade (not a boat lever): base budget + the Stamina track.
function digStamina(staminaLevel = 0) { return BASE_STAMINA + Math.round(digTrackValue("stamina", staminaLevel)); }
// The boat's level is EARNED BY UPGRADING, not by digging: one level per upgrade level bought across 5 tracks.
// Exported so the expedition can work out which of the eleven hulls to draw off a row it is already reading,
// rather than restating the sum — see [[reuse-the-rule-never-restate-it]].
export function boatLevelFromUpgrades(s = 0, f = 0, r = 0, l = 0, rd = 0) {
    return 1 + Math.max(0, s) + Math.max(0, f) + Math.max(0, r) + Math.max(0, l) + Math.max(0, rd);
}

// ── THE BOARDS ───────────────────────────────────────────────────────────────────────────────────────────────
// Two leaderboards, asked for by a member in the survey: whose boat is the biggest, and who has dug the most
// out of the sand. Everything they need is already on mkt_sailing, so this is one query per board and no new
// state to keep in step.
//
// The FLEET board ranks BOAT LEVEL — the sum of the five upgrade tracks — because that is what the boat you can
// see on screen actually is. Voyages break ties, so between two identical hulls the one that has been out more
// places higher.
//
// The DIG board ranks CHEST POINTS, not chests forged. Points are tier-weighted (a mythic chest is worth four
// times a wooden one), so ranking on the raw count would make a hundred wooden chests beat twenty-five mythic
// ones — a board that rewards grinding the shallowest possible dig, which is the opposite of what digging is
// for. Forged count still shows, as the human-readable number next to it.
//
// Both boards exclude members who have never done the thing: a wall of zeroes is not a leaderboard.
const BOARD_LIMIT = 25;
export async function sailingBoards(viewerId = null) {
    const [fleet, dig] = await Promise.all([
        db.query(
            `SELECT s.buyer_id,
                    COALESCE(NULLIF(b.display_name, ''), b.alias) AS who, b.alias,
                    b.avatar_url, b.avatar_config, b.avatar_cosmetics,
                    (1 + GREATEST(s.speed_level,0) + GREATEST(s.luck_level,0) + GREATEST(s.rarity_level,0)
                       + GREATEST(s.find_level,0) + GREATEST(s.raid_level,0))::int AS level,
                    COALESCE(s.voyages_completed, 0)::int AS voyages,
                    COALESCE(s.raids_won, 0)::int AS raids
               FROM mkt_sailing s JOIN mkt_buyer b ON b.id = s.buyer_id
              WHERE COALESCE(s.voyages_completed, 0) > 0
                 OR COALESCE(s.speed_level,0) + COALESCE(s.luck_level,0) + COALESCE(s.rarity_level,0)
                  + COALESCE(s.find_level,0) + COALESCE(s.raid_level,0) > 0
              ORDER BY level DESC, voyages DESC
              LIMIT $1`, [BOARD_LIMIT]
        ).catch(() => []),
        db.query(
            `SELECT s.buyer_id,
                    COALESCE(NULLIF(b.display_name, ''), b.alias) AS who, b.alias,
                    b.avatar_url, b.avatar_config, b.avatar_cosmetics,
                    COALESCE(s.chest_points, 0)::int AS points,
                    COALESCE(s.chests_forged, 0)::int AS forged
               FROM mkt_sailing s JOIN mkt_buyer b ON b.id = s.buyer_id
              WHERE COALESCE(s.chest_points, 0) > 0
              ORDER BY points DESC, forged DESC
              LIMIT $1`, [BOARD_LIMIT]
        ).catch(() => []),
    ]);
    const mark = (rows, extra) => rows.map((r, i) => ({
        place: i + 1,
        who: r.who || "Member",
        alias: r.alias || null,
        // A board of names is a spreadsheet; a board of FACES is people you know you can catch.
        avatar: avatarImageUrl(r.avatar_config, r.avatar_cosmetics) || r.avatar_url || DEFAULT_AVATAR_URL,
        you: viewerId ? String(r.buyer_id) === String(viewerId) : false,
        ...extra(r),
    }));
    // WHO HAS FOUGHT DEEPEST. Depth first, then wins: two captains stuck on the same rung are separated by how
    // much they have actually fought, not by who arrived first.
    const battles = await db.query(
        `SELECT s.buyer_id,
                COALESCE(NULLIF(b.display_name, ''), b.alias) AS who, b.alias,
                b.avatar_url, b.avatar_config, b.avatar_cosmetics,
                COALESCE(s.fleet_best, 0)::int AS depth,
                COALESCE(s.fleet_wins, 0)::int AS wins
           FROM mkt_sailing s JOIN mkt_buyer b ON b.id = s.buyer_id
          WHERE COALESCE(s.fleet_best, 0) > 0
          ORDER BY depth DESC, wins DESC
          LIMIT $1`, [BOARD_LIMIT]
    ).catch(() => []);

    const boards = {
        fleet: mark(fleet, (r) => ({ level: r.level, voyages: r.voyages, raids: r.raids, art: boatArt(r.level), form: boatName(r.level) })),
        dig: mark(dig, (r) => ({ points: r.points, forged: r.forged })),
        battle: mark(battles, (r) => ({ depth: r.depth, wins: r.wins, ship: fleetShip(r.depth)?.name || null })),
    };

    // WHERE YOU PLACED, if you didn't make the visible top. A board that can't tell you your own position is a
    // wall of other people's names — and "you're 41st" is the number that makes someone want to climb.
    const me = { fleet: null, dig: null, battle: null };
    if (viewerId && !boards.fleet.some((r) => r.you)) me.fleet = await placeOf(viewerId, "fleet");
    if (viewerId && !boards.dig.some((r) => r.you)) me.dig = await placeOf(viewerId, "dig");
    if (viewerId && !boards.battle.some((r) => r.you)) me.battle = await placeOf(viewerId, "battle");

    // HOW MANY PEOPLE ARE ON EACH BOARD. "4th" is a number; "4th of 63 captains" is a standing.
    const counts = await db.queryOne(
        `SELECT COUNT(*) FILTER (WHERE COALESCE(voyages_completed,0) > 0
                                    OR COALESCE(speed_level,0) + COALESCE(luck_level,0) + COALESCE(rarity_level,0)
                                     + COALESCE(find_level,0) + COALESCE(raid_level,0) > 0)::int AS fleet,
                COUNT(*) FILTER (WHERE COALESCE(chest_points,0) > 0)::int AS dig,
                COUNT(*) FILTER (WHERE COALESCE(fleet_best,0) > 0)::int AS battle
           FROM mkt_sailing`
    ).catch(() => null);
    return { ...boards, me, totals: {
        fleet: Number(counts?.fleet || boards.fleet.length),
        dig: Number(counts?.dig || boards.dig.length),
        battle: Number(counts?.battle || boards.battle.length),
    } };
}

// One member's standing on a board. RANK() over the same ordering the board uses, so the number it reports can
// never disagree with the list above it.
async function placeOf(viewerId, board) {
    const lvl = `(1 + GREATEST(s.speed_level,0) + GREATEST(s.luck_level,0) + GREATEST(s.rarity_level,0)
                   + GREATEST(s.find_level,0) + GREATEST(s.raid_level,0))`;
    if (board === "battle") {
        const row = await db.queryOne(
            `WITH r AS (
                 SELECT buyer_id, COALESCE(fleet_best,0)::int AS depth, COALESCE(fleet_wins,0)::int AS wins,
                        RANK() OVER (ORDER BY COALESCE(fleet_best,0) DESC, COALESCE(fleet_wins,0) DESC) AS place
                   FROM mkt_sailing WHERE COALESCE(fleet_best,0) > 0)
             SELECT place::int, depth, wins FROM r WHERE buyer_id = $1`, [viewerId]
        ).catch(() => null);
        if (!row) return null;
        const who = await db.queryOne(`SELECT COALESCE(NULLIF(display_name, ''), alias) AS who, avatar_url, avatar_config, avatar_cosmetics FROM mkt_buyer WHERE id = $1`, [viewerId]).catch(() => null);
        return {
            place: Number(row.place), who: who?.who || "You", you: true,
            avatar: avatarImageUrl(who?.avatar_config, who?.avatar_cosmetics) || who?.avatar_url || DEFAULT_AVATAR_URL,
            depth: row.depth, wins: row.wins, ship: fleetShip(row.depth)?.name || null,
        };
    }
    const sql = board === "fleet"
        ? `WITH r AS (
               SELECT s.buyer_id, ${lvl}::int AS level, COALESCE(s.voyages_completed,0)::int AS voyages,
                      RANK() OVER (ORDER BY ${lvl} DESC, COALESCE(s.voyages_completed,0) DESC) AS place
                 FROM mkt_sailing s
                WHERE COALESCE(s.voyages_completed,0) > 0 OR ${lvl} > 1)
           SELECT place::int, level, voyages FROM r WHERE buyer_id = $1`
        : `WITH r AS (
               SELECT s.buyer_id, COALESCE(s.chest_points,0)::int AS points, COALESCE(s.chests_forged,0)::int AS forged,
                      RANK() OVER (ORDER BY COALESCE(s.chest_points,0) DESC, COALESCE(s.chests_forged,0) DESC) AS place
                 FROM mkt_sailing s
                WHERE COALESCE(s.chest_points,0) > 0)
           SELECT place::int, points, forged FROM r WHERE buyer_id = $1`;
    const row = await db.queryOne(sql, [viewerId]).catch(() => null);
    if (!row) return null;
    const who = await db.queryOne(`SELECT COALESCE(NULLIF(display_name, ''), alias) AS who, avatar_url, avatar_config, avatar_cosmetics FROM mkt_buyer WHERE id = $1`, [viewerId]).catch(() => null);
    const base = {
        place: Number(row.place), who: who?.who || "You", you: true,
        avatar: avatarImageUrl(who?.avatar_config, who?.avatar_cosmetics) || who?.avatar_url || DEFAULT_AVATAR_URL,
    };
    return board === "fleet"
        ? { ...base, level: row.level, voyages: row.voyages, art: boatArt(row.level), form: boatName(row.level) }
        : { ...base, points: row.points, forged: row.forged };
}

// --- dig board -----------------------------------------------------------------------------------------
function randInt(n) { return Math.floor(Math.random() * n); }
function weightedPickW(weights) {
    const total = Object.values(weights).reduce((s, w) => s + w, 0);
    let r = Math.random() * total;
    for (const [k, w] of Object.entries(weights)) { if ((r -= w) < 0) return k; }
    return Object.keys(weights)[0];
}

// The shallowest the chest can sit (in dirt layers). Luck no longer touches digging — this is a flat cap.
function fragMaxDepth() { return DIG_MAX_DEPTH; }

// ── DIG DIFFICULTY — a "steady & matched" ramp: the board, treasure count, dirt depth all grow with your
// Excavation level (voyages completed), and your Sense budget grows too, so it stays a fair-but-hard hunt
// rather than trivialising as you unlock. All knobs are plain consts — tune freely, no env vars. ──
const DIG_MAX_SIZE = 8;                 // biggest square board (mobile-friendly)
const DIG_TIER_EVERY = 8;              // +1 difficulty tier per this many voyages
const DIG_MAX_TIER = 6;
function digTier(voyages = 0) { return Math.min(DIG_MAX_TIER, 1 + Math.floor(Math.max(0, voyages) / DIG_TIER_EVERY)); }
// Grid = big enough to hide the fixed 3-wide chest with room; bigger at higher tiers = the same chest hides
// better = harder. (Kept modest so tiles stay tappable on mobile.)
// The board kept growing only to tier 3 (capped at 7) while DIG_MAX_SIZE said 8 — so tiers 4-6 were the same
// board as tier 3. Let it reach 8.
function digSize(tier) { return Math.min(DIG_MAX_SIZE, 4 + tier); } // t1=5 … t4+=8
function digDepthMax(tier) { return tier >= 5 ? 5 : tier >= 3 ? 4 : 3; } // deeper dirt as you go
// Scan charges (the detector) — deliberately FEW ("a couple"), so a scan is a precious "feel it out" moment,
// not a solve-the-grid tool. Scales with board difficulty (tier), NOT Luck. Tune freely.
function digSenseBudget(tier) {
    // Scans used to INCREASE with tier (3 → 4 → 5), which inverted the whole curve: the board stopped growing
    // at tier 3 while the detector kept getting better, so tiles-per-scan fell from 12.3 to 9.8 and the dig got
    // EASIER the further you progressed. Difficulty is meant to climb. Fewer scans on bigger boards.
    return Math.max(2, 4 - Math.floor(Math.max(0, tier - 1) / 2)); // t1-2: 4, t3-4: 3, t5-6: 2
}
// A scan's HEAT for a tile: how CLOSE the nearest treasure is (Chebyshev distance) → 3 hot / 2 warm / 1 cool
// / 0 cold. Feeling-based, not a neighbour-count — "am I close?" reads instantly.
function senseHeat(board, r, c) {
    let best = Infinity;
    for (const [fr, fc] of board.frag) { const d = Math.max(Math.abs(fr - r), Math.abs(fc - c)); if (d < best) best = d; }
    return best <= 1 ? 3 : best === 2 ? 2 : best === 3 ? 1 : 0;
}

// ── THE CHEST — a literal buried treasure chest (a 2×N rectangle) is what you're uncovering. Hot/cold homes in
// on it; digging its cells reveals the chest piece-by-piece (corners, iron bands, the lock). Fragments are an
// ABSTRACTED reward (a few per chest, by tier + how much you exposed) — NOT one-per-cell. ──
// The chest footprint is FIXED at 2×2 so the real chest SPRITE (dig-chest.png, square) slices cleanly across
// the four tiles and assembles into a recognizable chest as you uncover it.
const CHEST_ROWS = 2, CHEST_COLS = 2;
function placeChest(rows, cols) {
    const H = CHEST_ROWS, W = CHEST_COLS;
    const r0 = randInt(Math.max(1, rows - H + 1));
    const c0 = randInt(Math.max(1, cols - W + 1));
    const cells = [];
    for (let r = 0; r < H; r++) for (let c = 0; c < W; c++) cells.push([r0 + r, c0 + c]);
    return { cells, H, W, r0, c0 };
}
// REAL consumables scattered as 1×1 buried finds — the chest is the goal, but you grab whatever you dig up on
// the way. Mid/low-value buyables + a few drop-only treats (kept modest so it's a nice bonus, not a firehose).
const DIG_ITEM_POOL = [
    "pot_adrenaline", "stone_storm", "scroll_wisdom", "treat_bone", "treat_snack", "treat_toy",
    "spin_lucky_coin", "treat_wild", "pot_secondwind", "treat_feast",
];
const digItemCount = (tier, bonus = 0) => Math.min(5 + bonus, 2 + Math.floor(tier / 2) + bonus); // 2 (t1) … 5 (t6), +Beachcomber
// One-shot SAILING RELICS that can drop (rarely) at the end of a dig — the map/drum/lure/etc.
const SAIL_RELIC_DROPS = ["sail_war_drum", "sail_treasure_map", "sail_lucky_lure", "sail_storm_bottle", "sail_kraken_bait"];

function newBoard(row, petStamina = 0, petFinds = 0, divinersRod = false, boardPowers = null, fortune = 0) {
    const fortuneLevel = row?.luck_level || 0;
    const luckLevel = row?.find_level || 0;
    const level = boatLevelFromUpgrades(row?.speed_level || 0, fortuneLevel, row?.rarity_level || 0, luckLevel, row?.raid_level || 0);
    // The hunt scales with Excavation level (voyages): bigger board, more treasure, deeper dirt at higher tiers.
    // ── AND A CHARTED ISLAND IS NOT THE SAME DIG ─────────────────────────────────────────────────────
    // Three captains told you where this is, so it is bigger ground, buried deeper, and it holds TWO of
    // them rather than one. The grade — the three men's stars added up, 3 to 15 — is what decides how much
    // of each, so a chart made of small men is a modest island and one made of admirals is not.
    //
    // ⚠️ THE STAMINA HAS TO MOVE WITH THE BOARD. A wider, deeper board on the same dig budget is not a
    // better island, it is the same island you are allowed to see less of — which is how a reward turns
    // into a tax. The extra digs are granted below, in the same block that grants Deep Ballast's.
    const charted = Number(row?.chart_grade) || 0;
    const chartStep = charted ? Math.max(1, Math.round(charted / 4)) : 0;   // 1 at grade 3 … 4 at grade 15
    const tier = Math.min(6, digTier(row?.voyages_completed || 0) + chartStep);
    const size = digSize(tier) + (charted ? 1 : 0);
    const rows = size, cols = size;
    const maxDepth = digDepthMax(tier) + (charted ? 1 : 0);
    // Every tile is a stack of 1–maxDepth dirt layers you chip through. A literal CHEST (a 2×N rectangle) is
    // buried; a SCAN reads how close it is (hot→cold), and digging its cells uncovers the chest piece-by-piece.
    const depth = Array.from({ length: rows }, () => Array.from({ length: cols }, () => 1 + randInt(maxDepth)));
    const perks = boatPerks(level);
    const chest = placeChest(rows, cols);
    const frag = chest.cells;             // the chest's tiles (kept named `frag` so downstream unearth logic holds)
    const chestBox = { H: chest.H, W: chest.W, r0: chest.r0, c0: chest.c0 };
    const shape = "chest";
    // The chest is ONE tier (rolled from the voyage duration + Rarity); the fragment REWARD is abstracted from
    // this tier + how much of the chest you expose (see finishDig) — not one fragment per cell.
    const quality = row?.voyage_quality || "standard";
    const artifactTier = rollFragmentTier(quality, row?.rarity_level || 0, level);
    // ONE tier, named on the board. The client slices THIS tier's real chest art across the buried cells, so
    // the thing you brush the dirt off is the object you are about to own — a gold chest looks like a gold
    // chest while it is still in the ground.
    const fragTiers = frag.map(() => artifactTier);
    // ── TWO CHESTS DOWN THERE ────────────────────────────────────────────────────────────────────────────
    // What the Lucky Lure and the Prospector's Charm buy. They used to swell the CONSOLATION — the coin a dig
    // pays for a chest you did NOT finish — which meant a 600-gold charm was worth nothing to anybody who digs
    // well, and paid out only when you played badly. Eric D: "is it possible for the prospector charm and
    // lucky lure to give something even if we hit the chest? Cause I hit the chest every time."
    //
    // Now they bury a SECOND chest. Decided here rather than at the payout so the board can announce it while
    // there is still dirt to move: knowing two are down there is the reason to spend the stamina.
    // `> 0` and not `=== true`: a lure is a COUNT now, so a second one banks instead of overwriting the
    // first — see mig400 and the note in consumables.js. Reading it as a boolean here would have quietly
    // stopped charming anything the moment the column changed type.
    // A charted island always holds two. That is the thing three confessions bought, and it must not be a
    // roll — a reward you had to break three men for cannot sometimes not be there.
    const twinChest = charted > 0
        || ((Number(row?.dig_lure) || 0) > 0 && Math.random() < luckyChance(LURE_TWIN_CHANCE, fortune));
    // A flat cap on how deep a chest tile can be; the "first strike guaranteed" perk forces one cell to the surface.
    const cap = Math.min(fragMaxDepth(), maxDepth);
    // Beachhead: a third of sites arrive half dug, so the shallow layers over the chest are already gone.
    //
    // MUST BE DECLARED ABOVE THE forEach BELOW. It was ten lines further down, and `forEach` runs its callback
    // SYNCHRONOUSLY — so every dig hit the temporal dead zone, newBoard threw, begin_dig 500'd, and the "Dig
    // for treasure" button did nothing for everybody. `lint:undef` cannot see this: the name IS declared in
    // scope, so no-undef has nothing to say about it.
    const halfDug = boardPowers?.has?.("beachhead") && Math.random() < 1 / 3;
    // `perks.buried` shallows the chest (Swift Cutter, Dragon Ship). It used to feed fragmentsBuried(), which
    // this file already flagged as dead — so those two milestones bought nothing at all. Here the engine
    // reads it: fewer layers over the chest is directly more chests finished.
    // Chartwright (primordial) reads here too. Its old effect — halving the forge cost — died with forging,
    // and a top-tier power that moves no number is the most expensive kind of dead code in this codebase.
    const shallow = Math.max(0, perks.buried || 0) + (boardPowers?.has?.("chartwright") ? 2 : 0);
    frag.forEach(([fr, fc], i) => { depth[fr][fc] = (perks.surface && i === 0) || halfDug ? 1 : Math.max(1, (1 + randInt(cap)) - shallow); });
    // Scatter real consumable ITEMS (1×1) on random non-chest tiles — bonus finds you dig up along the way.
    const chestSet = new Set(frag.map(([fr, fc]) => `${fr},${fc}`));
    const free = [];
    for (let r = 0; r < rows; r++) for (let c = 0; c < cols; c++) if (!chestSet.has(`${r},${c}`)) free.push([r, c]);
    for (let i = free.length - 1; i > 0; i--) { const j = randInt(i + 1); [free[i], free[j]] = [free[j], free[i]]; }
    // Diviner's Rod fills the ground. `petFinds` is already the "more scattered finds" lever, so the power
    // rides the same number rather than inventing a parallel one.
    const finds = digItemCount(tier, petFinds) + (divinersRod ? digItemCount(tier, petFinds) : 0);
    const items = free.slice(0, Math.min(free.length, finds)).map(([r, c]) => ({ r, c, id: DIG_ITEM_POOL[randInt(DIG_ITEM_POOL.length)] }));
    const dug = Array.from({ length: rows }, () => Array.from({ length: cols }, () => false));
    const sensed = Array.from({ length: rows }, () => Array.from({ length: cols }, () => -1)); // -1 = un-scanned; else the heat
    // petStamina comes from the caller: every owned seafaring pet adds digs, and since 2026-09-10 there is
    // NO ceiling on the total — see SYSTEM_PASSIVE_CAP, which no longer holds a seafaring entry and which
    // records what a full collection is worth. Passed in because newBoard is synchronous and it is a query.
    // Deep Ballast buys four more digs; Twice-Landed makes landfall twice, which is a second board's worth of
    // digging on the same island rather than a second island — the board is the island, so doubling the budget
    // is what "twice" means here.
    let stamina = digStamina(row?.dig_stamina_level || 0) + (tier - 1) * 2 + petStamina;
    if (boardPowers?.has?.("deep_ballast")) stamina += 4;
    // See the note by `charted` above: the board grew, so the budget grows with it.
    if (charted) stamina += 3 + chartStep * 2;
    if (boardPowers?.has?.("twice_landed")) stamina *= 2;
    const maxSenses = digSenseBudget(tier);
    // Bake the digging-upgrade proc chances + unlocked tools onto the board so every dig can apply them.
    const up = {
        pierce: digTrackValue("pierce", row?.dig_pierce_level || 0),
        strike: digTrackValue("strike", row?.dig_strike_level || 0),
        efficient: digTrackValue("efficient", row?.dig_efficient_level || 0),
        detonator: digTrackValue("detonator", row?.dig_detonator_level || 0),
        digSave: boatPerks(level).digSave, // Leviathan (tier 10) perk: chance a dig doesn't cost a charge
    };
    // Unlocked tools (by chest-points) baked onto the board with each one's PROC chance, so every dig can roll them.
    const toolLevels = (row && typeof row.dig_tool_levels === "object" && row.dig_tool_levels) || {};
    const tools = unlockedTools(digUpgradeLevels(row)).map((t) => ({ id: t.id, name: t.name, emoji: t.emoji, cols: t.cols, rows: t.rows, layers: t.layers, proc: toolProcChance(Number(toolLevels[t.id]) || 0) }));
    return { v: 2, tier, cols, rows, depth, maxDepth, frag, fragTiers, chestTier: artifactTier, shape, artifactTier, chestBox, twinChest, items, dug, sensed, stamina, maxStamina: stamina, senses: maxSenses, maxSenses, status: "active", up, tools, bonus: 0,
        // Carried on the board so the dig screen can say where it is standing and finishDig can pay it.
        charted: charted || 0 };
}

// Resolve the board's status after a mutation. Finding the chest NO LONGER ends the dig on its own — you keep
// digging for the scattered buried items until you're out of stamina, everything's uncovered, or you tap Finish.
// Win = you unearthed at least one thing (chest cell, lucky Strike bonus, or a buried item).
function resolveBoard(board) {
    const found = board.frag.filter(([fr, fc]) => board.depth[fr][fc] === 0).length;
    const chestDone = found >= board.frag.length;
    const itemsLeft = (board.items || []).filter((it) => (board.depth[it.r]?.[it.c] ?? 0) > 0).length;
    const gotItem = (board.items || []).some((it) => (board.depth[it.r]?.[it.c] ?? 1) === 0);
    board.chestDone = chestDone;
    board.itemsLeft = itemsLeft;
    if (board.stamina <= 0) {
        board.status = (found + (board.bonus || 0)) >= 1 || gotItem ? "won" : "lost";
    } else if (chestDone && itemsLeft === 0) {
        board.status = "won"; // chest fully uncovered AND nothing else is buried — there's nothing left to dig
    }
    // else: stay ACTIVE — the chest may be done, but buried items remain to find (or nothing's found yet).
    return found;
}
// Finish the dig early (the player taps "Finish"): resolve as a win if anything was unearthed, else a loss.
function forceResolve(board) {
    const found = board.frag.filter(([fr, fc]) => board.depth[fr][fc] === 0).length;
    const gotItem = (board.items || []).some((it) => (board.depth[it.r]?.[it.c] ?? 1) === 0);
    board.status = (found + (board.bonus || 0)) >= 1 || gotItem ? "won" : "lost";
    return board;
}

// Server-authoritative dig — chips one layer off a tile, plus the digging-upgrade procs (pierce / strike /
// detonator). Returns the mutated board.
function applyDig(board, r, c) {
    if (board.status !== "active" || board.stamina <= 0) return board;
    if (r < 0 || c < 0 || r >= board.rows || c >= board.cols) return board;
    if (board.depth[r][c] <= 0) return board; // already chipped to the bottom — never wastes a dig
    board.stamina -= 1;
    const up = board.up || {};
    board.chargeSaved = !!(up.digSave && Math.random() < up.digSave); // Leviathan perk: refund this dig's charge
    if (board.chargeSaved) board.stamina += 1;
    board.dug[r][c] = true;
    // Pierce: this dig breaks through EVERY remaining layer of the tile at once (else just one).
    if (up.pierce && Math.random() < up.pierce) board.depth[r][c] = 0;
    else board.depth[r][c] -= 1;
    // Strike: a lucky bonus fragment (no location tell — it's just extra loot on this swing).
    if (up.strike && Math.random() < up.strike) board.bonus = (board.bonus || 0) + 1;
    // Detonator: a free explosion clears the 3×3 around the dig by one layer.
    if (up.detonator && Math.random() < up.detonator) {
        for (let dr = -1; dr <= 1; dr++) for (let dc = -1; dc <= 1; dc++) {
            const nr = r + dr, nc = c + dc;
            if (nr >= 0 && nr < board.rows && nc >= 0 && nc < board.cols && board.depth[nr][nc] > 0) { board.depth[nr][nc] -= 1; board.dug[nr][nc] = true; }
        }
    }
    // TOOLS now fire as random PROCS on the dig — each unlocked tool rolls its chance and, if it hits, clears
    // its patch for free (no selecting, no charge). Record the last one that fired for a client flourish.
    board.toolProc = null;
    for (const tool of board.tools || []) {
        if (tool.proc && Math.random() < tool.proc + (up.efficient || 0)) { clearPatch(board, tool, r, c); board.toolProc = tool.id; } // Efficient adds to every tool's proc chance
    }
    resolveBoard(board);
    return board;
}

// Clear a tool's cols×rows patch anchored at (r,c), `layers` deep. Shared by the dig procs.
function clearPatch(board, tool, r, c) {
    for (let dr = 0; dr < tool.rows; dr++) for (let dc = 0; dc < tool.cols; dc++) {
        const nr = r + dr, nc = c + dc;
        if (nr >= 0 && nr < board.rows && nc >= 0 && nc < board.cols) {
            board.dug[nr][nc] = true;
            board.depth[nr][nc] = Math.max(0, board.depth[nr][nc] - tool.layers);
        }
    }
}

// SENSE (the detector): spend one probe to reveal a tile's clue = how many treasures sit in its 8 neighbours
// (Minesweeper-style). Doesn't dig, doesn't end the game — just information. Re-probing a tile is a free no-op.
function applySense(board, r, c) {
    if (board.status !== "active") return board;
    if (r < 0 || c < 0 || r >= board.rows || c >= board.cols) return board;
    if (!board.sensed) board.sensed = Array.from({ length: board.rows }, () => Array.from({ length: board.cols }, () => -1));
    if (board.sensed[r][c] >= 0) return board;           // already scanned
    if ((board.senses || 0) <= 0) return board;          // out of scans
    board.senses -= 1;
    board.sensed[r][c] = senseHeat(board, r, c);         // 3 hot / 2 warm / 1 cool / 0 cold
    return board;
}

// The client-safe view of a board. Reveals each tile's remaining rock depth (so the layers can be drawn) and
// nothing about where the fragments are — a tile only flags `found` once it's been chipped to the bottom AND it
// hid a fragment. No pointer, no shimmer: the board never tells you where to dig next.
function boardView(board) {
    const maxDepth = board.maxDepth || DIG_MAX_DEPTH;
    const fragSet = new Set(board.frag.map(([r, c]) => `${r},${c}`));
    const itemAt = new Map((board.items || []).map((it) => [`${it.r},${it.c}`, it.id]));
    const tiles = [];
    for (let r = 0; r < board.rows; r++) {
        const row = [];
        for (let c = 0; c < board.cols; c++) {
            const isFound = fragSet.has(`${r},${c}`) && board.depth[r][c] === 0;
            // A found chest cell's position WITHIN the chest (rr/rc + dims) → the client draws that piece
            // (corner bracket / iron band / lock). Only sent for uncovered cells, so it's not a spoiler.
            const cb = board.chestBox;
            const chestPos = isFound && cb ? { rr: r - cb.r0, rc: c - cb.c0, H: cb.H, W: cb.W } : null;
            // A dug 1×1 item tile reveals the real consumable's emoji/name (a bonus find on the way to the chest).
            const itemId = board.depth[r][c] === 0 ? itemAt.get(`${r},${c}`) : null;
            const item = itemId ? { id: itemId, emoji: CONSUMABLES[itemId]?.emoji || "🎁", name: CONSUMABLES[itemId]?.name || "Item" } : null;
            row.push({
                depth: board.depth[r][c],   // rock layers still on top (drives the stacked-slab drawing)
                maxDepth,
                dug: board.dug[r][c],
                found: isFound,             // a chest cell uncovered at the bottom
                chestPos,                   // where in the chest this cell sits (for the drawing), or null
                item,                       // a real consumable uncovered here (emoji/name), or null
                sense: board.sensed && board.sensed[r][c] >= 0 ? board.sensed[r][c] : null, // scan HEAT (0–3), or null
            });
        }
        tiles.push(row);
    }
    const found = board.frag.filter(([r, c]) => board.depth[r][c] === 0).length;
    const chestDone = found >= board.frag.length;
    const itemsLeft = (board.items || []).filter((it) => (board.depth[it.r]?.[it.c] ?? 0) > 0).length;
    return { cols: board.cols, rows: board.rows, maxDepth, tier: board.tier || 1,
        // WHICH CHEST IS DOWN THERE. The client slices this tier's real art across the buried cells
        // instead of one generic prop, so a gold chest looks like a gold chest while still in the dirt.
        chestTier: board.chestTier || board.artifactTier || "wooden",
        shape: board.shape || null, stamina: board.stamina, maxStamina: board.maxStamina, senses: board.senses ?? 0, maxSenses: board.maxSenses ?? 0, status: board.status, tiles, buried: board.frag.length, found, bonus: board.bonus || 0, toolProc: board.toolProc || null, chestDone, itemsLeft,
        // The lure's promise, on the board while it still matters.
        twinChest: Boolean(board.twinChest) };
}

// --- state ---------------------------------------------------------------------------------------------
// `buyerId` is passed explicitly rather than read off `row`: a member who has never opened Sailing has NO
// mkt_sailing row, so `row` is null and `row?.buyer_id` is undefined — which used to fail the fishing gate and
// erase the entire feature for them. Callers that only want `.status`/`.level` can still omit it.
// `baits` is handed in for the same reason gunDeck and the recipe shelf are: it is a pantry query and this
// function is synchronous on purpose.
function decorate(row, chestArt = {}, bonusWaves = 0, raidSetBonus = 0, angling = 0, sky = null, buyerId = null, collections = [], consumableArt = {}, gunDeck = null, pieces = [], hulls = null, marketDay = false, recipeShop = null, baits = [], baitCookable = [], deepFish = false, charts = 0) {
    const speedLevel = row?.speed_level || 0;
    const fortuneLevel = row?.luck_level || 0; // Fortune is stored in the legacy luck_level column
    const rarityLevel = row?.rarity_level || 0;
    const luckLevel = row?.find_level || 0;    // "Luck" = Waves stat (find_level column)
    const raidLevel = row?.raid_level || 0;    // "Raiding" = raid-dodge track (raid_level column)
    const level = boatLevelFromUpgrades(speedLevel, fortuneLevel, rarityLevel, luckLevel, raidLevel); // earned by upgrading, never digging

    const departedAt = row?.departed_at ? new Date(row.departed_at).getTime() : null;
    const arrivesAt = row?.returns_at ? new Date(row.returns_at).getTime() : null; // returns_at = island arrival
    const dig = row?.dig_state || null;
    const now = Date.now();

    // THE CLOCK IS STOPPED while something is alongside. `returns_at` is not moved until the fight ends, so a
    // long stand-off would otherwise walk the boat right past its own arrival and land it mid-battle.
    const pausedAt = row?.encounter_paused_at ? new Date(row.encounter_paused_at).getTime() : null;
    const clock = pausedAt ? Math.min(now, pausedAt) : now;

    let status = "idle";
    if (dig && dig.status === "active") status = "digging";
    else if (departedAt && arrivesAt) status = clock >= arrivesAt ? "arrived" : "sailing";

    // Progress is REMAINING-based (how close to arrival vs. the ORIGINAL planned trip) so a tailwind — which
    // shortens the remaining time — visibly jumps the boat forward. Elapsed-based math left it pinned at 0
    // until the trip collapsed. Fall back to the current span for legacy voyages with no stored voyage_ms.
    const voyageTotalMs = Number(row?.voyage_ms) || (departedAt && arrivesAt ? Math.max(1, arrivesAt - departedAt) : 0);
    let progress = 0;
    if (status === "sailing" && arrivesAt && voyageTotalMs > 0) progress = Math.min(0.999, Math.max(0, 1 - (arrivesAt - clock) / voyageTotalMs));
    else if (status === "arrived" || status === "digging") progress = 1;

    const rarityPct = (lvl) => Math.min(90, Math.round((Math.max(0, lvl) * RARITY_UPGRADE_PER_LEVEL + boatPerks(level).chestBonus) * 100));
    return {
        level, maxLevel: boatLevelFromUpgrades(MAX_SPEED_LEVEL, MAX_FORTUNE_LEVEL, MAX_RARITY_LEVEL, MAX_LUCK_LEVEL, MAX_RAID_LEVEL),
        tier: boatTier(level), boatTiers: BOAT_TIERS, boatArt: boatArt(level),
        forms: boatFormsView(level),
        oceanBg: OCEAN_BG, digBg: DIG_BGS[row?.voyage_quality] || DIG_BG, islandArt: ISLAND_ART,
        skies: SKY_BGS, // the client picks one at random per app open + scrolls it while sailing
        voyageTotalMs, // original planned trip length, for the remaining-based progress bar
        voyagesCompleted: row?.voyages_completed || 0,
        // Every chest tier's real art, so the dig board can draw the one that is actually buried.
        chestArtMap: chestArt,
        // Embark duration choices — trip time + which shards each favours — for the "set sail" picker.
        voyageOptions: VOYAGE_OPTIONS.map((o) => ({
            id: o.id, label: o.label,
            ms: Math.round(voyageDurationMs(speedLevel, level) * o.mult),
            topTier: Object.keys(o.frag)[Object.keys(o.frag).length - 1],
            // The WORST it can be, so the picker can say "always iron" rather than "up to iron" for an
            // option that can no longer bury anything else. Sent alongside topTier; equal means guaranteed.
            floorTier: Object.keys(o.frag)[0],
        })),
        digRefill: { amount: DIG_REFILL, cost: digRefillCost(row?.dig_state?.refills || 0) },
        // Banked free upgrades (a Grove boss drop). buyUpgrade spends one before any gold on a boat, dig or Rail
        // track, so the buttons have to say so: without this a member's upgrades just silently cost nothing.
        freeUpgrades: Math.max(0, Number(row?.free_upgrades) || 0),
        // The boat's FOUR travel/loot levers — all boat-exclusive. Each carries its per-level effect + current/next value.
        speed: {
            level: speedLevel, max: MAX_SPEED_LEVEL, cost: boatUpgradeCost(speedLevel), maxed: speedLevel >= MAX_SPEED_LEVEL,
            minPerLevel: SPEED_MIN_PER_LEVEL, voyageNow: voyageDurationMs(speedLevel, level), voyageNext: voyageDurationMs(speedLevel + 1, level),
        },
        fortune: {
            level: fortuneLevel, max: MAX_FORTUNE_LEVEL, cost: boatUpgradeCost(fortuneLevel), maxed: fortuneLevel >= MAX_FORTUNE_LEVEL,
            encounterNow: Math.round(encounterChance(fortuneLevel) * 100), encounterNext: Math.round(encounterChance(fortuneLevel + 1) * 100),
        },
        rarity: {
            level: rarityLevel, max: MAX_RARITY_LEVEL, cost: boatUpgradeCost(rarityLevel), maxed: rarityLevel >= MAX_RARITY_LEVEL,
            pctNow: rarityPct(rarityLevel), pctNext: rarityPct(rarityLevel + 1),
        },
        // ── LUCK BUYS A WAVE EVERY FOUR LEVELS, NOT EVERY LEVEL ─────────────────────────────────────────
        // Two things were wrong with what this card said. It excluded `bonusWaves` (Tailwind sea affinity),
        // so it disagreed with the Waves panel three inches below it — and because a wave only lands every
        // WAVE_LUCK_PER levels, three purchases in four showed the same number on both sides of the arrow with
        // nothing saying why. ValkyrieSylve bought Luck 5 expecting a wave: 4 → 4, because 4 and 5 are the same
        // step. The level was not wasted (every track level is a boat level, and boat levels unlock the forms),
        // but the card had no way to say so.
        //
        // `wavesAt` is the level the NEXT wave actually arrives at, so the client can name the real price of one
        // instead of drawing an arrow between two identical numbers.
        luck: {
            level: luckLevel, max: MAX_LUCK_LEVEL, cost: boatUpgradeCost(luckLevel), maxed: luckLevel >= MAX_LUCK_LEVEL,
            wavesNow: wavesPerDay(luckLevel) + bonusWaves, wavesNext: wavesPerDay(luckLevel + 1) + bonusWaves,
            perLevels: WAVE_LUCK_PER,
            wavesAt: Math.min(MAX_LUCK_LEVEL, (Math.floor(luckLevel / WAVE_LUCK_PER) + 1) * WAVE_LUCK_PER),
        },
        raiding: {
            level: raidLevel, max: MAX_RAID_LEVEL, cost: boatUpgradeCost(raidLevel), maxed: raidLevel >= MAX_RAID_LEVEL,
            pctNow: raidDodgePct(raidLevel), pctNext: raidDodgePct(raidLevel + 1),
        },
        // Daily raids (count-based so the Celestial Sovereign / set perks can grant more than one).
        raid: (() => {
            const cap = raidsPerDay(level, raidSetBonus);
            const used = raidsUsedToday(row);
            return {
                // Both flags are constants now that ship battles are public. They are still sent because a
                // client cached from before the launch reads them, and one that never sees `enabled: true`
                // would keep the whole surface hidden until it reloaded.
                enabled: true, underConstruction: false,
                usedToday: used >= cap, available: used < cap, used, cap,
                dodgePct: raidDodgePct(raidLevel),
                canStun: boatPerks(level).raidStun,
                // Raids pay out of the fleet table now — the client reads the reward off the target row
                // rather than being told a flat range that no longer exists.
                // Buy-another-raid: cost escalates with each reset that day (free while testing).
                reset: { cost: raidResetCost(row?.raid_reset_is_today ? (row?.raid_resets || 0) : 0), free: !RAID_RESET_PAID },
            };
        })(),
        // SHIP BATTLES — the gun deck, the racks, the fleet and the purse.
        combat: combatView(row, level, consumableArt, gunDeck, pieces, hulls, recipeShop),
        voyageMs: voyageDurationMs(speedLevel, level),
        // Digging upgrade system (separate from the boat).
        digUpgrades: digUpgradesView(row),
        digTools: toolsView(row), // chest-point-unlocked proc tools + invest state
        // The Dread Corsair chase, shown on the screen its bonuses pay out on (see CollectionPanel). Passed
        // IN rather than fetched here — decorate() is synchronous, and reaching for the database from inside
        // a view builder is how a render turns into a query cascade.
        collections,
        status, progress, departedAt, arrivesAt,
        // Waves — greet a passing sailor a few times a day (only meaningful mid-voyage).
        waves: {
            max: wavesPerDay(luckLevel) + bonusWaves, // Tailwind sea-affinity adds bonus daily waves
            left: Math.max(0, wavesPerDay(luckLevel) + bonusWaves - (row?.wave_is_today ? (row?.wave_count || 0) : 0)),
            xp: WAVE_XP, coins: WAVE_COINS, minutes: WAVE_SHAVE_MS / 60000,
        },
        // SOMETHING IS ALONGSIDE. Its own surface rather than part of `combat`: any voyage can be interrupted
        // by an encounter, and the boat has to be able to answer whatever else is or isn't on the screen. It
        // stood alone through the whole ship-battle rebuild for exactly that reason.
        encounter: (() => {
            if (!row?.encounter_active) return null;
            const enc = encounterById(row.encounter_active);
            const b = readBattle(row);
            if (!enc || !b) return null;
            return {
                id: enc.id, name: enc.name, cls: enc.cls, kind: enc.kind, tier: enc.tier, blurb: enc.blurb,
                art: encounterArt(enc.id),
                loot: lootPreview(enc.loot, chestArt, Object.fromEntries(Object.entries(CONSUMABLES).map(
                    ([id, c]) => [id, { name: c.name, emoji: c.emoji, art: consumableArt[id] || null }]))),
                battle: { ...buildBattleView(b.state, b.meta, { row, hulls }), events: [], over: false },
            };
        })(),
        // Deliberately NOT sending where the marks are. A tick on the progress bar would be a nice wordless
        // cue, and it would also tell you on departure that this voyage is safe — which is most voyages, and
        // which is the whole tension gone.
        // The Gold Merchant offer, if he showed up this landing (shown at "arrived", before the dig). Prices are
        // re-read from the table on the way out rather than served from the stored offer — see warePrice.
        merchant: (row && row.merchant_json && !row.merchant_json.none)
            ? {
                ...row.merchant_json,
                // `bought` rides along per ware so the button can say "bought today" instead of failing on tap.
                shop: (row.merchant_json.shop || []).map((s) => ({
                    ...s,
                    price: warePrice(s.id) ?? s.price,
                    off: Math.round(MERCHANT_DISCOUNT * 100),
                    bought: merchantBoughtSet(row).has(s.id),
                })),
            }
            : null,
        merchantGold: { floor: MERCHANT_GOLD_FLOOR, ceil: MERCHANT_GOLD_CEIL },
        // MARKET DAY (an ascension power): a restock on demand, once a day. `false` for everyone not wearing
        // the piece, so the button is simply not drawn rather than drawn and refused.
        marketDay,
        // Once-a-day "favorable winds" boost (shaves an hour off the trip) — only offered mid-voyage.
        windAvailable: status === "sailing" && !row?.wind_used_today,
        // After the free one is spent, extra tailwinds can be bought for this much gold (0 while testing).
        windRecharge: { cost: windRechargeCost(row?.wind_recharges || 0) },
        dig: status === "digging" ? boardView(dig) : null,
        // Fishing — offered at sea AND docked. fishingView is PURE off this same row, so the log, the daily
        // cast count and anything currently on the line all come along for free with no extra query.
        // A null here removes the whole surface: SailingClient guards every fishing affordance on
        // `state.fishing`, so members see no rail button, no scene, no trace of it — which is exactly what
        // happened to the 36 members who had no sailing row when this read `row?.buyer_id`.
        // The bait shelf rides with the fishing view: the picker that spends one has to be able to list what
        // you are carrying, and fishingView is synchronous (it reads the row) so it cannot fetch a pantry.
        // The bait shelf rides with the fishing view, because the picker that spends one has to list what you
        // are carrying — and each entry carries its own tilt, so the number shown is the number applied.
        fishing: fishingUnlocked(buyerId || row?.buyer_id)
            ? { ...fishingView(row, angling, status, deepFish), baits, baitCookable }
            : null,
    };
}

// The single gate for the fishing minigame.
//
// Shut on 2026-08-18 for the rework — a float you watch instead of a timing bar, things that come up fighting,
// and everything breaking the surface beside the boat — and OPEN AGAIN the same day now that the rework and
// its rewards have landed. Kept as a function rather than deleted, for the third time: the cast/land/records
// actions, the /marketplace/fishing page, the nav entry, the rail upgrade tracks, the daily quest and the
// profile log all route through this one predicate, so closing the door is one return value rather than a
// hunt through six files. That has been worth it twice now.
export function fishingUnlocked(buyerId) {
    return Boolean(buyerId);
}

async function readRow(buyerId) {
    // Compute "did they already use today's favorable-winds boost" in SQL (store-local day) to sidestep the
    // JS-Date-from-a-DATE-column timezone trap.
    return db.queryOne(
        `SELECT *, (wind_day = (NOW() AT TIME ZONE 'America/Chicago')::date) AS wind_used_today,
                (wave_day = (NOW() AT TIME ZONE 'America/Chicago')::date) AS wave_is_today,
                (raid_day = (NOW() AT TIME ZONE 'America/Chicago')::date) AS raid_used_today,
                (raid_reset_day = (NOW() AT TIME ZONE 'America/Chicago')::date) AS raid_reset_is_today,
                (fleet_day = (NOW() AT TIME ZONE 'America/Chicago')::date) AS fleet_is_today,
                -- fish_is_today was MISSING, and castsUsed() reads it: without it every view reported zero
                -- casts spent, so the screen said "13/13 casts left today" while the server — which reads the
                -- row through readFishRow, where the flag IS computed — refused with out_of_casts.
                (fish_day = (NOW() AT TIME ZONE 'America/Chicago')::date) AS fish_is_today,
                -- Same reason, same trap: compared in SQL so today means the STORE's today, not the server's.
                (merchant_buy_day = (NOW() AT TIME ZONE 'America/Chicago')::date) AS merchant_buys_are_today
           FROM mkt_sailing WHERE buyer_id = $1`,
        [buyerId]
    ).catch(() => null);
}

// ── SOMETHING IS ALONGSIDE ───────────────────────────────────────────────────────────────────────────────────
// An encounter used to resolve itself: you looked at your phone later and a modal told you what had already
// happened. It is a fight now, so this function's job changed completely — it does not decide an outcome, it
// STOPS THE BOAT and opens a battle, then gets out of the way.
//
// The voyage clock freezes at `encounter_paused_at` and does not start again until the fight is over, at
// which point `returns_at` is pushed forward by exactly the time you took. A trip is not made longer by being
// interrupted; it is made longer by you leaving the interruption sitting there, which is your business.

// ── HOW OFTEN, NOT JUST HOW NEAR ─────────────────────────────────────────────────────────────────────────────
// How likely each tier in the band is, relative to the one you are rated for. The band was always right; the
// odds inside it were flat, and flat is what made sailing feel like a losing streak.
//
// A pool of "one tier either side" picked UNIFORMLY means the tier above you is a third of everything you
// meet — so The Wolfpack, a tier 3, came for a level-8 boat exactly as often as a Reef Crawler did, and the
// stretch fight stopped being an occasional bad afternoon and became the average one. Members read that as
// "you lose at sea", which is the wrong lesson and also not the design.
//
// Above you is now one meeting in nine rather than one in three. It is still there — a voyage you might not
// win is the reason an encounter is worth anything — it is just no longer the thing you expect.
const ENC_TIER_WEIGHT = { "-1": 4, 0: 4, "1": 1 };

/**
 * Difficulty near what you can actually FIGHT with, so a fresh captain never opens with the Elder.
 *
 * ── AND "WHAT YOU CAN FIGHT WITH" IS NOT YOUR BOAT LEVEL ─────────────────────────────────────────────────────
 * This scaled off boat level alone, and boat level comes from SAILING — from sending the boat out over and
 * over, which everyone does because it is the idle half of the feature. Your broadside comes from the Cannons
 * track, which is a separate thing you have to choose to buy. So a captain at boat level 32 who had never
 * touched Cannons was thrown at tier 5 — nine guns and thirty-six planks — while sailing with the two barrels
 * everybody starts with. That is the whole of "everyone is getting their shit kicked in by the ships with 9
 * guns": the game was measuring how much they had sailed and matching them on how much they had ARMED.
 *
 * Weighted toward guns because guns are what end a fight; hull only decides how long you last while losing.
 */
function pickEncounterFor(boatLevel = 1, gunLevel = 0, hullLevel = 0) {
    const kit = Math.min(1,
        (Math.max(0, Number(gunLevel) || 0) / COMBAT_TRACKS.guns.max) * 0.65
        + (Math.max(0, Number(hullLevel) || 0) / COMBAT_TRACKS.hull.max) * 0.35);
    const want = Math.max(1, Math.min(5, 1 + Math.round(kit * 4)));
    // One tier either side, so there is variety without a cliff.
    const pool = ENCOUNTERS.filter((e) => Math.abs(e.tier - want) <= 1);
    const list = pool.length ? pool : ENCOUNTERS;
    // The TIER is drawn first and the foe uniformly within it, rather than weighting each row: the tiers hold
    // four encounters apiece today, and weighting rows would silently re-tune every one of these odds the day
    // somebody adds a fifth to one tier.
    const tiers = [...new Set(list.map((e) => e.tier))];
    const weightOf = (t) => ENC_TIER_WEIGHT[String(t - want)] ?? 1;
    let r = Math.random() * tiers.reduce((s, t) => s + weightOf(t), 0);
    const tier = tiers.find((t) => (r -= weightOf(t)) < 0) ?? tiers[tiers.length - 1];
    const band = list.filter((e) => e.tier === tier);
    return band[randInt(band.length)].id;
}

/** The marks on this voyage, as a live array. */
const encMarks = (row) => (Array.isArray(row?.encounter_marks) ? row.encounter_marks : []);

/**
 * Every boat at sea with an encounter due, opened and pushed — WITHOUT waiting for its owner to open the page.
 *
 * The per-member resolver below still runs on every read (it is the belt to this braces, and it covers the
 * five-minute gap between ticks). But a lazy-only resolver meant the encounter BEGAN when you looked, so the
 * push announcing it arrived at the same instant as the modal — which is a notification about something you
 * are already staring at, and is exactly what Luke reported.
 *
 * Deliberately narrow: only rows that are mid-voyage, not digging, not already in a fight. Nothing else is
 * touched, and each member is resolved independently so one failure cannot stop the sweep.
 */
export async function resolveDueEncountersForAll() {
    const rows = await db.query(
        `SELECT buyer_id FROM mkt_sailing
          WHERE departed_at IS NOT NULL
            AND encounter_active IS NULL AND encounter_paused_at IS NULL
            AND battle_state IS NULL AND dig_state IS NULL
          LIMIT 500`
    ).catch(() => []);
    let opened = 0;
    for (const r of rows) {
        const before = await readRow(r.buyer_id).catch(() => null);
        await resolveDueEncounter(r.buyer_id).catch(() => {});
        const after = await readRow(r.buyer_id).catch(() => null);
        if (!before?.encounter_active && after?.encounter_active) opened += 1;
    }
    return { checked: rows.length, opened };
}

/**
 * Open the battle for the first mark that is due and unfought. A no-op unless one is actually waiting.
 * Still called on every read of sailing state too — that covers the gap between cron ticks.
 */
async function resolveDueEncounter(buyerId) {
    const row = await readRow(buyerId);
    if (!row || !row.departed_at) return;
    if (row.dig_state) return;                 // ashore digging — nothing can come alongside
    if (row.encounter_active) return;          // one is already open and waiting on the player
    if (row.battle_state) return;              // never stack an encounter on top of a fleet fight
    const marks = encMarks(row);
    if (!marks.length) return;
    const due = marks.find((m) => !m.done && m.at && Date.now() >= new Date(m.at).getTime());
    if (!due) return;

    const enc = encounterById(due.enc);
    if (!enc) return;

    // CLAIM IT AND STOP THE CLOCK in one statement, so two tabs cannot both open the same fight.
    const claimed = await db.queryOne(
        `UPDATE mkt_sailing SET encounter_active = $2, encounter_paused_at = NOW(), updated_at = NOW()
          WHERE buyer_id = $1 AND encounter_active IS NULL AND encounter_paused_at IS NULL
            AND battle_state IS NULL AND dig_state IS NULL
          RETURNING buyer_id`,
        [buyerId, enc.id]
    ).catch(() => null);
    if (!claimed) return;

    await openEncounterBattle(buyerId, enc, row);

    // Tell the phone. This is the entire reason a fight can interrupt a voyage at all — an encounter you are
    // not told about is an encounter that stalls your trip until you happen to look.
    await sendWebPush(buyerId, {
        kind: "sailing",
        title: `${enc.kind === "monster" ? "Something surfaced" : "Sail on the horizon"}`,
        body: `${enc.name} — ${enc.blurb} Your voyage is stopped until you deal with it.`,
        url: "/marketplace/sailing", tag: "sail-encounter", data: { type: "sail_encounter", enc: enc.id },
    }).catch(() => {});
}

/**
 * Build the battle state for an encounter and save it under meta.kind.
 *
 * ⚠️ `kind` AND `extra` EXIST SO THE ISLANDS DO NOT NEED A SECOND COMBAT SYSTEM. An island warden is an
 * ENCOUNTERS-shaped object so everything below — the profiles, the limb points, the
 * zone map, the gun stages — works on it with nothing changed. What differs is only where the art lives and
 * who gets told when it ends, which is what these two arguments carry.
 */
export async function openEncounterBattle(buyerId, enc, row, { kind = "encounter", extra = {}, art = null } = {}) {
    const me = await db.queryOne(
        `SELECT alias, display_name, avatar_sprite_url, avatar_sprite_flip, featured_collectible FROM mkt_buyer WHERE id = $1`,
        [buyerId]
    ).catch(() => null);
    const fired = openingLoadout(row);
    const mine = await myShipProfile(buyerId, { ...row, loadout: fired }, me?.display_name || me?.alias || "Your ship");
    const foeArt = art || enc.art || encounterArt(enc.id);
    const foe = foeProfile({
        name: enc.name, art: foeArt, flavor: enc.blurb,
        rank: enc.tier * 3, guns: enc.guns, hits: enc.hits, accuracy: enc.accuracy, rake: enc.rake, ammo: enc.ammo,
    });

    const crew = await petArtByBuyer([{ buyerId, petId: me?.featured_collectible }]);
    const savedPorts = await getSavedPorts().catch(() => ({}));
    const myTier = boatTier(mine.boatLevel);
    const meta = {
        kind, encId: enc.id, encKind: enc.kind, tier: enc.tier, ...extra,
        meProfile: { openingCrit: mine.openingCrit, stun: mine.stun, name: mine.name, boatLevel: mine.boatLevel, gunLevel: row?.gun_level || 0,
            gunneryLevel: row?.gunnery_level || 0, hullLevel: row?.hull_level || 0, ammo: fired, art: mine.art,
            sea: await equippedSeaAffinity(buyerId).catch(() => ({})), gunStats: mine.gunStats || null },
        foeProfile: { ...enc, fleet: true, hits: enc.hits, art: foeArt },
        // ── THE GUNS' OWN DATA, ON THE SIDE THAT DRAWS THEM ──────────────────────────────────────────
        // decorate() reads gunStats/gunLevel off THIS object to pick each barrel's stage sprite, and
        // they only ever existed on meProfile — so `stats` was null and gunStageFromLevel(undefined)
        // returned stage 1 for every gun on both ships, every fight. Twelve levels into a barrel and
        // the fight drew the same iron pipe as a fresh one.
        me: { gunStats: mine.gunStats || null, gunLevel: row?.gun_level || 0,
            name: mine.name, art: mine.art, guns: mine.guns, hp: mine.hp, ammo: mine.ammo.id, level: mine.boatLevel,
            deck: boatDeck(myTier),
            ports: portsWithSaved(savedPorts, `boat:${myTier}`, boatDeck(myTier), mine.guns),
            rider: me?.avatar_sprite_url || null,
            riderFlip: me?.avatar_sprite_flip === true,
            pet: crew[buyerId] || null },
        // A MONSTER HAS PARTS, THEY ARE JUST NOT A SHIP'S. It has no rigging and no gun ports — but it does
        // have LIMBS, and the engine has always given a foe one attack per live gun, so its arms have been its
        // broadside from the day encounters shipped. What was missing is that `ports: []` meant you could not
        // AIM at one: they hit you every round and there was nothing to shoot back at but the body.
        //
        // Limb markers are arranged rather than measured (see monster-parts.js) because a creature's arms are
        // wherever the artist put them on thirty-odd different sprites, and a hand-placed table would rot the
        // first time one was redrawn.
        foe: { gunLevel: Math.max(0, (enc.tier || 1) * 3 - 2),   // no gun rows on an encounter — its tier implies the mark
            name: enc.name, cls: enc.cls, art: foeArt, guns: enc.guns, hp: enc.hits,
            ammo: enc.ammo, boss: enc.tier >= 5, flavor: enc.blurb, mirror: false,
            deck: 42, rider: null, riderFlip: false, pet: null,
            ports: enc.kind === "monster" ? limbPoints(enc.guns) : [],
            limb: enc.kind === "monster" ? (enc.limb || "default") : null,
            zones: encounterZones(enc) },
    };
    // `sys: false` is what turns the foe from a ship into an animal — see initBattleState.
    const state = initBattleState(mine, { ...foe, sys: enc.kind !== "monster" });
    // BEAT TO QUARTERS. The Gunner's Commission capstone hands you a charged Reckoning at the opening bell —
    // one free unanswered broadside before she has fired a shot. Applied here rather than in the engine so a
    // fleet ladder fight is unaffected: the set is bought with doubloons, which only encounters pay.
    if (setOpeningReckoning(await getOwnedPieceIds(buyerId).catch(() => []))) state.me.reck = RECKONING_AT;
    state.theirNext = planFoeRound(state, mine, foe);
    await saveBattle(buyerId, state, meta);
}

/** Pay out an encounter and let the voyage go again. `reckoning` is true if the last shot was the free volley. */
/**
 * Hand over one encounter's loot table.
 *
 * ⚠️ ONE GRANTER FOR BOTH PATHS, AND THAT IS THE WHOLE POINT OF IT EXISTING. The win branch has always paid
 * five kinds -- doubloons, fragments, a chest, a consumable, parts -- and The Quiet Passage, which promises
 * "keeps the spoils", had its own little loop that paid ONE of them. ValkyrieSylve asked what the power even
 * does; the answer was often nothing at all, because a good half of the encounter tables carry no doubloons
 * whatsoever (fragments plus a treat, parts plus fragments) and those paid out a flat zero.
 *
 * Same bug the card game already learned: a second copy of a payout that drops lines nobody notices, because
 * the half that is there looks right.
 *
 * `doubleDoubloons` is The Prize Court, which says "one encounter in three pays its DOUBLOONS twice" -- so it
 * rides the doubloon branch only, and only where it already did: a fight you won.
 */
async function grantEncounterLoot(buyerId, loot, { doubleDoubloons = false, passage = false } = {}) {
    const spoils = [];
    for (const l of loot || []) {
        if (l.kind === "doubloons") {
            const n = l.n * (doubleDoubloons && oneIn(3) ? 2 : 1);
            await db.query(`UPDATE mkt_sailing SET doubloons = COALESCE(doubloons,0) + $2 WHERE buyer_id = $1`, [buyerId, n]).catch(() => {});
            spoils.push({ kind: "doubloons", n, ...(passage ? { passage: true } : {}) });
        } else if (l.kind === "fragment") {
            // Was a chest shard; pays coin now, scaled by the tier it would have been so a rich encounter
            // still reads richer than a poor one.
            const coin = shardCoin(l.tier || "wooden", l.n || 1);
            await grantDoubloons(buyerId, coin).catch(() => {});
            spoils.push({ kind: "doubloons", n: coin, ...(passage ? { passage: true } : {}) });
        } else if (l.kind === "chest") {
            await addChests(buyerId, { [l.tier]: 1 }, { source: passage ? "sail_passage" : "sail_encounter" }).catch(() => {});
            spoils.push({ kind: "chest", tier: l.tier, ...(passage ? { passage: true } : {}) });
        } else if (l.kind === "consumable") {
            // ── SAY WHAT IT WAS ─────────────────────────────────────────────────────────────────────────
            // This pushed the id and nothing else, so the victory card printed the literal word
            // "consumable" with no sprite beside it -- every other spoil on that screen names itself and
            // shows its art. Luke: "sprites and readout of actually what we got".
            const { CONSUMABLES } = await import("@/lib/marketplace/consumables.js");
            // ── AN ID THE CATALOGUE DOES NOT KNOW IS A BUG, AND IT USED TO BE AN INVISIBLE ONE ──────────
            // grantConsumable returns silently for an unknown id and this line fell back to printing that
            // id, so a typo in a loot table paid the player NOTHING and told them so in a slug: the Drowned
            // Admiral's "scroll_enchant" (the Quartermaster's name for it, not the consumable's) shipped
            // that way and a member photographed it. An unknown id now says so in the log instead of being
            // swallowed, and never puts a raw slug in front of a player.
            const known = CONSUMABLES[l.id];
            if (!known) {
                console.error(JSON.stringify({ level: "error", event: "sail.loot.unknown_consumable",
                    subsystem: "sailing", consumableId: l.id,
                    note: "loot table names a consumable the catalogue has no key for — nothing was granted" }));
            }
            if (known) await grantConsumable(buyerId, l.id, 1).catch(() => {});
            const art = known
                ? await db.queryOne(`SELECT url FROM mkt_consumable_sprite WHERE consumable_id = $1`, [l.id]).catch(() => null)
                : null;
            if (known) spoils.push({ kind: "consumable", id: l.id, n: 1, name: known.name, sprite: art?.url || null, ...(passage ? { passage: true } : {}) });
        } else if (l.kind === "parts") {
            try {
                const { addParts } = await import("@/lib/marketplace/crafting.js");
                await addParts(buyerId, l.tier, l.n);
                spoils.push({ kind: "parts", tier: l.tier, n: l.n, ...(passage ? { passage: true } : {}) });
            } catch { /* the Forge is optional */ }
        }
    }
    return spoils;
}

async function finishEncounterBattle(buyerId, meta, res, { reckoning = false } = {}) {
    const enc = encounterById(meta.encId);
    const spoils = [];
    // ── ASCENSION POWERS ON AN ENCOUNTER ─────────────────────────────────────────────────────────────────
    // The Prize Court pays the doubloons twice, one fight in three. The Kraken's Toll pays you for a MONSTER
    // you did not have to beat — the loot table only fires on a win, so it is added here rather than folded
    // into the win branch below. The Full Manifest is a locker item on a third of voyages, claimed after.
    const encPowers = await equippedPowers(buyerId);
    if (enc?.kind === "monster" && !res.win && encPowers.has("kraken_s_toll")) {
        const toll = 40 + (enc.tier || 1) * 20;
        await db.query(`UPDATE mkt_sailing SET doubloons = COALESCE(doubloons,0) + $2 WHERE buyer_id = $1`, [buyerId, toll]).catch(() => {});
        spoils.push({ kind: "doubloons", n: toll, toll: true });
    }
    if (enc && res.win) {
        spoils.push(...await grantEncounterLoot(buyerId, enc.loot, { doubleDoubloons: encPowers.has("prize_court") }));
        // XP and coin scale with what you actually beat.
        const xp = 30 + (enc.tier * 34);
        await awardXp(buyerId, "sail_encounter", { points: xp, gold: 12 + enc.tier * 9 }).catch(() => {});
        spoils.push({ kind: "xp", n: xp });

        // The chase. Five pets exist only behind a win at sea, and the odds ride on the tier of what you sank.
        const pet = await maybeGrantSeaFightPet(buyerId, { tier: enc.tier }).catch(() => null);
        if (pet) spoils.push({ kind: "pet", id: pet.id, name: pet.name, rarity: pet.rarity, color: pet.color });
    }

    // ── THE CLOCK STARTS AGAIN, BUT ONLY FOR THE FIGHT ──────────────────────────────────────────────────
    // `returns_at` moved forward by exactly how long the boat sat still, and the comment's "only the time you
    // left it waiting does" is the bug: an encounter is PUSHED to you the moment it comes due, whether or not
    // you are awake. So a boat that met something at 2am and was answered at 8am had its arrival shoved six
    // hours later — and the member had already watched it land. GrayKitsune: "I wake up, it says I am ready to
    // dig. I click on it and have a battle with a fish which I win. Now I have 2 hours until dig even though
    // it was ready before the battle."
    //
    // The pause is credited up to ENCOUNTER_PAUSE_CAP_MS — long enough that a fight genuinely fought never
    // costs sailing time, short enough that sleeping through one cannot. Anything past the cap was not the
    // fight taking time, it was the member living their life.
    const done = encMarks(await readRow(buyerId)).map((m) => (m.enc === meta.encId && !m.done ? { ...m, done: true } : m));
    await db.query(
        `UPDATE mkt_sailing
            SET returns_at = returns_at + LEAST(
                    NOW() - COALESCE(encounter_paused_at, NOW()),
                    ($4 || ' milliseconds')::interval
                ),
                encounter_paused_at = NULL, encounter_active = NULL,
                encounter_marks = $2::jsonb,
                encounters_fought = COALESCE(encounters_fought,0) + 1,
                encounters_won = COALESCE(encounters_won,0) + $3,
                encounters_total = COALESCE(encounters_total,0) + 1,
                updated_at = NOW()
          WHERE buyer_id = $1`,
        [buyerId, JSON.stringify(done), res.win ? 1 : 0, String(ENCOUNTER_PAUSE_CAP_MS)]
    ).catch(() => {});

    // THE BESTIARY. A count cannot answer "have you beaten all twenty", so the ids are kept — which is also
    // what makes the last badge a chase rather than a wait: it asks you to go and find the four you have been
    // sailing past, not to grind the one you are comfortable with.
    if (res.win) {
        await db.query(
            `UPDATE mkt_sailing
                SET encounters_beaten = CASE WHEN encounters_beaten @> $2::jsonb THEN encounters_beaten
                                             ELSE encounters_beaten || $2::jsonb END
              WHERE buyer_id = $1`,
            [buyerId, JSON.stringify([meta.encId])]
        ).catch(() => {});
    }
    // The Quiet Passage: a lost encounter costs nothing. Encounters do not spend a sortie (that is raids), so
    // what losing actually costs is the fight itself — this hands the spoils over anyway, one time in three.
    //
    // ⚠️ THE WHOLE TABLE, NOT JUST THE COINS. This had its own loop that paid the doubloons line and silently
    // skipped the other four kinds, and the encounter tables are mostly those other four -- "fragments and a
    // treat", "parts and fragments" -- so on a large share of encounters the power fired and paid NOTHING.
    // ValkyrieSylve: "What does that mean lol what encounters?" It was doing less than it said on every one.
    if (!res.win && encPowers.has("quiet_passage") && oneIn(3) && enc) {
        spoils.push(...await grantEncounterLoot(buyerId, enc.loot, { passage: true }));
    }

    const tally = await readRow(buyerId);
    const won = tally?.encounters_won || 0;
    const fought = tally?.encounters_fought || 0;
    const beaten = Array.isArray(tally?.encounters_beaten) ? tally.encounters_beaten : [];
    if (fought >= BADGE_ENC_TESTED) await grantEventBadge(buyerId, "sea_tested").catch(() => {});
    if (fought >= BADGE_ENC_VETERAN) await grantEventBadge(buyerId, "sea_veteran").catch(() => {});
    if (won >= 1) await grantEventBadge(buyerId, "first_blood_sea").catch(() => {});
    if (won >= 25) await grantEventBadge(buyerId, "monster_hunter").catch(() => {});
    if (res.win && enc?.tier >= 5) await grantEventBadge(buyerId, "leviathan_slayer").catch(() => {});
    // Not a scratch: your timber is untouched. Planks, specifically — canvas and a dismounted gun do not
    // count, or a monster fight (which can only ever hit your hull) would be the only place to earn it.
    if (res.win && res.state?.me?.hp >= res.state?.me?.max) await grantEventBadge(buyerId, "sea_unscathed").catch(() => {});
    if (res.win && reckoning) await grantEventBadge(buyerId, "reckoning_kill").catch(() => {});
    if (ENCOUNTERS.every((e) => beaten.includes(e.id))) await grantEventBadge(buyerId, "full_bestiary").catch(() => {});

    await trackActivity(buyerId, "sail_encounter", { type: meta.encId, outcome: res.win ? "win" : "lose", tier: enc?.tier || 0 }).catch(() => {});
    return spoils;
}

// `skyKey` is the ambiance sky the CLIENT says it's rendering. It is accepted for call-site compatibility and
// then ignored for anything that matters: the fishing weather gate now resolves server-side from the sky over
// the shop (fishing.js denSkies), because gating on the member's own weather needed a location grant most
// members never gave, which silently made nine of the twenty-four species uncatchable for them.
export async function getSailingState(buyerId, skyKey = null) {
    void skyKey;
    await resolveDueEncounter(buyerId).catch(() => {}); // apply a due encounter (once) so "checking back" surfaces it
    await rollMerchant(buyerId).catch(() => {}); // roll the Gold Merchant once at the arrival interstitial
    const [row, goldRow, others, chestArt, sea, raidExtras, chestRows] = await Promise.all([
        readRow(buyerId),
        db.queryOne(`SELECT COALESCE(gold, 0) AS gold FROM mkt_buyer WHERE id = $1`, [buyerId]).catch(() => null),
        // Everyone else sails the horizon behind you — a REAL member riding their REAL ship + pet. Every member
        // has at least the starter hull; if they've bought boat upgrades we show that form. Ordered by recent
        // activity so you see LIVE players, not always the same top-XP account.
        db.query(
            `SELECT b.id, b.alias, b.avatar_sprite_url, b.avatar_sprite_flip, b.avatar_url, b.featured_collectible,
                    COALESCE(s.speed_level, 0) AS speed_level, COALESCE(s.luck_level, 0) AS luck_level,
                    COALESCE(s.rarity_level, 0) AS rarity_level, COALESCE(s.find_level, 0) AS find_level,
                    COALESCE(s.raid_level, 0) AS raid_level
               FROM mkt_buyer b
               LEFT JOIN mkt_sailing s ON s.buyer_id = b.id
              WHERE b.id <> $1 AND b.alias IS NOT NULL
                AND (b.avatar_sprite_url IS NOT NULL OR b.avatar_url IS NOT NULL)
              ORDER BY b.last_seen_at DESC NULLS LAST, COALESCE(b.xp, 0) DESC
              LIMIT 24`,
            [buyerId]
        ).catch(() => []),
        getChestArt().catch(() => ({})),
        equippedSeaAffinity(buyerId),
        equippedRaidExtras(buyerId),
        // What is actually in the hold. Read straight rather than through getChests(), which also runs the
        // level-chest SYNC (a write) and re-fetches the art this batch is already fetching one line above.
        db.query(`SELECT tier, count FROM mkt_user_chest WHERE buyer_id = $1 AND count > 0`, [buyerId]).catch(() => []),
    ]);
    const seaEff = seaEffects(sea);
    const fleetPetArt = await petArtByBuyer((others || []).map((o) => ({ buyerId: o.id, petId: o.featured_collectible })));
    const fleet = (others || []).map((o) => {
        const pet = fleetPetArt[o.id] || null;
        return {
            art: boatArt(boatLevelFromUpgrades(o.speed_level, o.luck_level, o.rarity_level, o.find_level, o.raid_level)),
            name: o.alias,
            rider: o.avatar_sprite_url || o.avatar_url || null,
            // Only the AI sprite needs the face-right mirror; the built avatar already faces forward.
            riderFlip: o.avatar_sprite_url ? o.avatar_sprite_flip === true : false,
            pet: pet?.url || null,
            petFlip: pet?.flip === true,
        };
    });
    // Only pad if literally nobody else has a hero yet, so the horizon isn't dead empty in early testing.
    for (const t of [1, 2, 1]) if (fleet.length < 3) fleet.push({ art: BOAT_ART[t] || BOAT_ART[1], name: null, rider: null, riderFlip: false, pet: null, petFlip: false });
    // Pick the random horizon backdrop HERE (server-side) so it's baked into the first paint — the client no
    // longer flips from a default to the chosen one on load.
    const sky = SKY_BGS[Math.floor(Math.random() * SKY_BGS.length)];
    // The Doubloon Shop sells real consumables, so it needs their real sprites. Fetched HERE, where
    // awaiting is allowed, and handed to the view builder like every other art map.
    const consumableArt = await consumableSpriteMap().catch(() => ({}));
    // The Corsair collection, fetched here where awaiting is allowed, then handed to the view builder.
    const collections = await (async () => {
        const [{ collectionsForFeature }, { getOwnedSetIds: ownedForSets }] = await Promise.all([
            import("@/lib/marketplace/sets.js"),
            import("@/lib/marketplace/collection-owned.js"),
        ]);
    // ⚠️ THE PANEL MUST ASK THE SAME QUESTION THE BONUS ASKS. This read getOwnedPieceIds, with a comment
    // saying collections count TROPHIES and that reading the item bag would report every set as 0. That was
    // true when every collection set was made of trophies. It is not any more: the three Hallowe'en sets
    // (Hollowed Harvest, Gravebound, The Unquiet) are made of real ITEMS, which live in mkt_user_item — so
    // the trophy table reported exactly the 0 the comment was warning about, and the inversion was invisible
    // because the BONUS reads getOwnedSetIds and was paying out correctly the whole time. A member could hold
    // three pieces of The Unquiet, be getting its wheel luck, and see "0/5 found" on the screen that exists
    // to show the chase.
    //
    // getOwnedSetIds is gear + trophies, and it is the function every set bonus in the game already goes
    // through, so panel and payout now agree by construction rather than by two call sites staying in step.
    // It costs one extra query on a screen-load path, which is the right trade for a number that was wrong.
        return collectionsForFeature("sea", await ownedForSets(buyerId).catch(() => []));
    })().catch(() => []);
    // The gun deck is a query, and decorate() is synchronous on purpose — fetched here and handed in, the
    // same way chest art and collections are.
    const gunDeck = await gunDeckView(buyerId, row).catch(() => null);   // your guns are how you fight an encounter
    const pieces = await pieceShop(buyerId).catch(() => []);   // the Quartermaster is public — see combatView
    // Where every hull's guns sit and which way its art faces, for the battle this state may be handing back.
    const hulls = await getSavedHulls().catch(() => ({ ports: {}, flip: {} }));
    // ── THE STONE ON THE SHELF ── the floor under the luck. Stones drop from four things including the dig,
    // but randomness eventually hands somebody nothing for a month, and a chase item you cannot chase is a
    // wall rather than a chase. Priced at roughly a month of deciding this is what you are saving for.
    const { STONES: PET_STONES, STONE_PRICE_DOUBLOONS: STONE_DUB } = await import("@/lib/marketplace/pet-stones.js");
    const { getStones: getPetStones } = await import("@/lib/marketplace/pet-ascension.js");
    const stoneShop = {
        price: STONE_DUB,
        held: await getPetStones(buyerId).catch(() => ({ light: 0, dark: 0 })),
        stones: Object.values(PET_STONES),
    };
    // `owner` carries exactly ONE thing now that ship battles are public: whether to draw the gun-placement
    // workshop door in the yard. That route is owner-only and 404s for everybody else, so a link every member
    // can see is a dead end with a nice icon on it.
    // The recipe shelf. IMPORTED LAZILY, and it has to stay that way: cooking.js imports SEEDS and grantSeed
    // from this file, so a static import back the other way is a cycle — and under ESM a cycle resolves to
    // `undefined` at call time rather than failing the build, which is how the Kitchen page went down once
    // already. Same rule as the pantry hook in farm-crops.js and fishing.js.
    const recipeShop = await (async () => {
        const { RECIPE_PRICE_DOUBLOONS, recipeProgress } = await import("@/lib/marketplace/cooking.js");
        // knowsAll is derived from the progress rather than asked for separately — two queries answering the
        // same question is how two counters end up disagreeing on the same screen.
        const p = await recipeProgress(buyerId);
        return { price: RECIPE_PRICE_DOUBLOONS, knowsAll: p.shopKnown >= p.shopTotal, knowsBook: p.known >= p.total, ...p };
    })().catch(() => null);
    // LAZY, like every other reach into cooking.js from this file — the note on the recipe shelf above spells
    // out why: cooking imports SEEDS and grantSeed from farm-crops, and a static edge back would be a cycle.
    const baits = await import("@/lib/marketplace/cooking.js")
        .then((m) => m.baitStock(buyerId))
        .catch(() => []);
    // ── AND WHAT YOU COULD MAKE WITHOUT LEAVING THE RAIL ─────────────────────────────────────────────────
    // An empty bait box and a pantry full of what bait is made of used to mean a trip to the Kitchen and back.
    // Same lazy import and the same reason as the shelf above it.
    // One primary-key read; the compendium below is built from it.
    const deepFish = await hasUnlock(buyerId, "fish_deep").catch(() => false);
    const baitCookable = await import("@/lib/marketplace/cooking.js")
        .then((m) => m.cookableNow(buyerId, new Set(["bait"])))
        .catch(() => []);
    // ── WHO IS STANDING ON THE BOAT ──────────────────────────────────────────────────────────────────────
    // The member's own hero sprite, at the top level, because the fishing scene draws them on the deck holding
    // the rod. It already existed inside the ship-battle payload as `me.rider` — but that is built only when a
    // battle is open, so fishing could not reach it and was drawing a rod with nobody behind it.
    const heroRow = await db.queryOne(
        `SELECT avatar_sprite_url, avatar_sprite_flip FROM mkt_buyer WHERE id = $1`, [buyerId]
    ).catch(() => null);
    // ── HOW MANY CHARTS ARE WAITING ──────────────────────────────────────────────────────────────────────
    // ⚠️ ONE COUNT, AND ONLY FOR THE OWNER. This is on the sailing state, which every member loads on every
    // visit to the harbour — so an ungated query here would be a round trip the whole Den pays for a feature
    // only one person can see. See the note on CPU in CLAUDE.md: the lever that matters is queries per
    // request, and the cheapest query is the one that is not made.
    // ── AND WHETHER THE BRIG WANTS YOU ───────────────────────────────────────────────────────────────
    // ⚠️ CHARTS ONLY, AND ONLY FOR THE OWNER. This used to count the man below decks as well, and name him,
    // so a banner could tell you the page was blocked until you had interrogated him. There is no such step
    // any more — he hands the chart over as you take him — so what is left is the one number the helm needs.
    //
    // It rides the query that was already here rather than getting its own, and it is NOT a nav badge: a
    // badge in site chrome that reads a feature endpoint bills that feature on every page for every member
    // forever (see check:chrome and CLAUDE.md).
    return { ...decorate(row, chestArt, seaEff.bonusWaves, raidExtras.bonusRaids, seaEff.angling, null, buyerId, collections, consumableArt, gunDeck, pieces, hulls, (await powerUsesLeft(buyerId, "market_day")) > 0,
        recipeShop, baits, baitCookable, deepFish, 0), gold: goldRow?.gold || 0, fleet, sky, sea, stoneShop, owner: isOwner(buyerId),
        // ── THE PURSE, WHERE YOU CAN SEE IT ──────────────────────────────────────────────────────────
        // Sunflower Jinxx: "it gives boat stat lvl 22, then has dabloons and gold but the dabloons is always
        // 0. I can't see how many I have unless I look in the quartermaster." Always 0 is exactly right: the
        // strip read a top-level `doubloons` that nothing ever set, while the real figure lived inside the
        // ship-battle payload — which is built only when a battle is OPEN. So the one number the deck shows
        // you all the time was the one number that could never be right.
        doubloons: Number(row?.doubloons || 0),
        hero: { art: heroRow?.avatar_sprite_url || null, flip: heroRow?.avatar_sprite_flip === true },
        // CHEST_ORDER, not the row order, so "best held" means the same thing here as everywhere else.
        chestsHeld: (() => {
            const c = Object.fromEntries((chestRows || []).map((r) => [r.tier, Number(r.count) || 0]));
            return CHEST_ORDER.filter((t) => c[t] > 0).map((t) => ({ tier: t, count: c[t], name: CHEST_TIERS[t]?.label || t, art: chestArt[t] || null }));
        })() };
}

export async function startVoyage(buyerId, optionId = "standard") {
    const row = await readRow(buyerId);
    const state = decorate(row);
    if (state.status !== "idle") return { ok: false, error: "busy", ...(await getSailingState(buyerId)) };
    // ── ⚠️ THE OLD CHARTED VOYAGE IS CLOSED, AND IT HAS TO BE REFUSED HERE ──────────────────────────────
    // A chart buys an EXPEDITION now (see expedition.js): open it, plot it, thirty seconds of sailing, then
    // walk the island. The sixteen-hour trip to the ordinary dig board is gone from the helm.
    //
    // Gone from the HELM is not gone. Luke tapped the charted option sixteen minutes after the expedition
    // deployed — from a tab that had been open since before it — and a page carrying the old bundle posted
    // the old action quite happily. It spent his grade-5 Certainty, his best chart, on a ten-hour timer to a
    // dig board. A client is never the place a door is closed; this is.
    //
    // ⚠️ CHARTED_VOYAGE ITSELF STAYS in ALL_VOYAGES. Voyages started under the old path are still in flight
    // and still have to resolve when they land — deleting the quality would pay a charted dig in plain iron.
    // What is refused is STARTING a new one.
    if (optionId === "charted") {
        return { ok: false, error: "use_expedition", ...(await getSailingState(buyerId)) };
    }

    // Nothing here spends a chart any more — expedition.js is the only thing that does.
    const chart = null;
    const opt = VOYAGE_OPTIONS.find((o) => o.id === optionId) || VOYAGE_OPTIONS[1];
    let voyageSpeed = seaEffects(await equippedSeaAffinity(buyerId)).voyageSpeed; // Tailwind shortens the trip
    // Following Sea: a companion shortens it further, capped at 25% so a 4h voyage lands at 3h. Added to
    // Tailwind rather than multiplied — MIN_VOYAGE_MS below is the real floor either way.
    try {
        const { getPetSystemPerk } = await import("@/lib/marketplace/pet-combat.js");
        voyageSpeed += (await getPetSystemPerk(buyerId, "following_sea")) / 100;
    } catch { /* no companion, no speed-up */ }
    // Press-Ganged Crew halves it, and The Press Gang lands the day's first voyage instantly. Both read here
    // because this is the one line that decides how long a trip takes.
    const sailPowers = await equippedPowers(buyerId);
    if (sailPowers.has("press_ganged_crew")) voyageSpeed = 1 - (1 - voyageSpeed) * 0.5;
    let ms = Math.max(MIN_VOYAGE_MS, Math.round(voyageDurationMs(state.speed.level, state.level) * opt.mult * (1 - voyageSpeed)));
    // The Press Gang: one voyage a day comes home the moment it leaves. Claimed off the shared ledger rather
    // than inferred from the activity log — an activity row is written for every voyage, so "have you sailed
    // today" answered "yes" after the first ordinary trip and the power could never fire again that day.
    if (await claimPowerUse(buyerId, "press_gang")) ms = MIN_VOYAGE_MS;
    // THREE CHANCES, NOT ONE. Each mark is rolled independently against the Fortune-scaled chance, scaled
    // down for the later two — a second fight in a voyage should feel like luck and a third like a story.
    // Kraken Bait still guarantees the first. Difficulty is drawn near your own boat level so a fresh captain
    // is not handed the Elder in their first hour.
    const forcedEnc = row?.force_encounter === true;
    const chance = encounterChance(state.fortune.level);
    const marks = [];
    ENCOUNTER_MARKS.forEach((mk, i) => {
        const hit = (i === 0 && forcedEnc) || Math.random() < chance * mk.weight;
        if (!hit) return;
        marks.push({ at: new Date(Date.now() + Math.round(ms * mk.at)).toISOString(),
            enc: pickEncounterFor(state.level, row?.gun_level || 0, row?.hull_level || 0), done: false });
    });
    const encMs = null;   // the old single-mark column is retired; `encounter_marks` carries them now
    await db.query(
        `INSERT INTO mkt_sailing (buyer_id, departed_at, returns_at, dig_state, voyage_quality, voyage_ms, encounter_at, encounter_result, wind_recharges, updated_at)
         VALUES ($1, NOW(), NOW() + ($2 || ' milliseconds')::interval, NULL, $3, $4,
                 CASE WHEN $5::bigint IS NULL THEN NULL ELSE NOW() + ($5 || ' milliseconds')::interval END, NULL, 0, NOW())
         -- $6, $7 and $8 are read by the DO UPDATE below; a first-ever voyage has no chart to carry.
         ON CONFLICT (buyer_id) DO UPDATE SET departed_at = NOW(), returns_at = NOW() + ($2 || ' milliseconds')::interval,
                 dig_state = NULL, voyage_quality = $3, voyage_ms = $4,
                 encounter_at = CASE WHEN $5::bigint IS NULL THEN NULL ELSE NOW() + ($5 || ' milliseconds')::interval END,
                 encounter_result = NULL, merchant_json = NULL, wind_recharges = 0, force_encounter = FALSE, arrival_notified = FALSE, idle_notified_at = NULL,
                 encounter_marks = $6::jsonb, encounter_paused_at = NULL, encounter_active = NULL,
                 chart_id = $7, chart_grade = $8, updated_at = NOW()`,
        [buyerId, String(ms), opt.id, ms, encMs, JSON.stringify(marks), chart?.id || null, chart?.grade || null]
    ).catch(() => {});
    await bumpQuestProgress(buyerId, "voyage_start", 1).catch(() => {}); // "Set sail" daily quest
    await trackActivity(buyerId, "sail_voyage", { option: opt.id, hours: Math.round(ms / 3600000) }).catch(() => {});
    return { ok: true, ...(await getSailingState(buyerId)) };
}

// Does sailing need the player's attention? (Landed & waiting to dig, or an unacknowledged encounter.) Drives
// the red-alert dot on the Sailing nav pill + hub tile.
export async function sailingNeedsAttention(buyerId) {
    if (!buyerId) return false;
    const row = await db.queryOne(
        `SELECT (departed_at IS NOT NULL AND returns_at IS NOT NULL AND returns_at <= NOW() AND dig_state IS NULL
                 AND encounter_paused_at IS NULL) AS landed,
                (encounter_result IS NOT NULL) AS enc,
                -- UNUSED CASTS. Fishing's whole problem is that it happens during a voyage nobody is watching:
                -- you set sail, close the tab, and the ten free casts quietly expire. This lights the Sailing
                -- pill while the boat is out (or moored) and you still have a line to throw, which is the only
                -- moment the nudge is actionable.
                (departed_at IS NOT NULL AND dig_state IS NULL
                 AND COALESCE(CASE WHEN fish_day = (NOW() AT TIME ZONE 'America/Chicago')::date
                                   THEN fish_casts ELSE 0 END, 0) < 10) AS castsleft
           FROM mkt_sailing WHERE buyer_id = $1`,
        [buyerId],
    ).catch(() => null);
    return Boolean(row && (row.landed || row.enc || row.castsleft));
}

// Casts still unthrown today, for the nav nudge. Deliberately separate from the boolean above so the pill can
// say "3 casts" rather than just glowing — a number people can act on beats a dot they learn to ignore.
export async function unusedCasts(buyerId) {
    if (!buyerId) return 0;
    const row = await db.queryOne(
        `SELECT departed_at, dig_state, fish_line_level, fish_lure_level, fish_net_level, fish_gaff_level,
                COALESCE(fish_casts, 0) AS fish_casts, COALESCE(fish_recharges, 0) AS fish_recharges,
                (fish_day = (NOW() AT TIME ZONE 'America/Chicago')::date) AS fish_is_today,
                -- Same reason, same trap: compared in SQL so today means the STORE's today, not the server's.
                (merchant_buy_day = (NOW() AT TIME ZONE 'America/Chicago')::date) AS merchant_buys_are_today
           FROM mkt_sailing WHERE buyer_id = $1`,
        [buyerId],
    ).catch(() => null);
    if (!row?.departed_at || row.dig_state) return 0;   // only while there's actually a rail to fish from
    const sea = await equippedSeaAffinity(buyerId).catch(() => ({}));
    const { castsFor } = await import("@/lib/marketplace/fishing.js");
    // Through castsFor like everything else. This did its own castsPerDay() sum and left out bought recharges,
    // so the nav pill under-counted for anyone who had paid for an extra cast.
    return castsFor(row, seaEffects(sea).angling).left;
}

// CRON: push members whose voyage just LANDED (once each) so they come back to dig. Voyages resolve lazily on
// read, so this is the only place that can nudge a player whose app is closed. Atomic claim per row = no dupes.
export async function runSailingArrivals() {
    const due = await db.query(
        `SELECT buyer_id FROM mkt_sailing
          WHERE departed_at IS NOT NULL AND returns_at IS NOT NULL AND returns_at <= NOW()
            AND dig_state IS NULL AND arrival_notified = FALSE AND encounter_paused_at IS NULL
          LIMIT 500`,
    ).catch(() => []);
    let pushed = 0;
    let delivered = 0;
    for (const r of due) {
        const claimed = await db.queryOne(
            `UPDATE mkt_sailing SET arrival_notified = TRUE
              WHERE buyer_id = $1 AND arrival_notified = FALSE AND returns_at <= NOW() AND dig_state IS NULL
                AND encounter_paused_at IS NULL
              RETURNING buyer_id`,
            [r.buyer_id],
        ).catch(() => null);
        if (!claimed) continue;
        // Record what the push actually did. `pushed` counts rows we claimed; `delivered` counts browsers that
        // really got it — when those two diverge, the channel is broken and the job says so instead of
        // reporting a cheerful success while reaching nobody.
        const res = await sendWebPush(r.buyer_id, {
            kind: "sailing",
            title: "🏝️ Land ho!",
            body: "Your boat reached the island — head ashore and dig for buried treasure.",
            url: "/marketplace/sailing", tag: "sail-arrival", data: { type: "sail_arrival" },
        }).catch(() => ({ sent: 0, error: true }));
        pushed += 1;
        delivered += Number(res?.sent) || 0;
    }
    return { checked: due.length, pushed, delivered };
}

// How long the boat can sit unattended before we nudge, and how often a nudge may repeat while it stays that
// way (so it's a reminder, not a nag). `idle_notified_at` is the shared "last nudge" stamp for BOTH reminders
// below, which is why a single repeat window governs them.
const SAIL_IDLE_AFTER_HOURS = 3;
const SAIL_IDLE_REPEAT_HOURS = 20;

// Nudge anyone whose boat is waiting on them. Two dead-ends, one cadence:
//
//   1. LANDED, TREASURE UNDUG — runSailingArrivals() fires exactly ONCE per voyage (arrival_notified latches
//      TRUE and only clears on the next departure). A player who landed and didn't dig then fell into a hole:
//      the arrival latch was spent, and reminder 2 below could never see them because a landed boat still
//      carries departed_at. They got no nudge again, ever. That hole is why idle_notified_at had never been
//      stamped once in production, with 14 players stranded in it — the oldest for a week.
//   2. DOCKED, NOT SAILING — dig finished, boat home, player hasn't sent it back out.
//
// Both claim atomically (stamp only if still due) so overlapping cron ticks can't double-send, and neither
// touches updated_at — that column is reminder 2's idle clock, and re-stamping it would defer it forever.
export async function runSailingIdleReminders() {
    const after = String(SAIL_IDLE_AFTER_HOURS);
    const repeat = String(SAIL_IDLE_REPEAT_HOURS);
    let pushed = 0;
    let delivered = 0;

    // sendWebPush never throws and reports {sent}. Count REAL deliveries, not loop iterations — discarding that
    // result is exactly how a dead push channel keeps reporting success while reaching nobody.
    const nudge = async (buyerId, push) => {
        const res = await sendWebPush(buyerId, push).catch(() => ({ sent: 0, error: true }));
        pushed += 1;
        delivered += Number(res?.sent) || 0;
    };

    // ── 1. Landed, but the treasure is still in the ground ──────────────────────────────────────────────────
    // No voyages_completed gate here: that counter only increments once a dig FINISHES, so requiring it would
    // skip everyone stranded on their very first voyage — the players most worth bringing back.
    const stranded = await db.query(
        `SELECT buyer_id FROM mkt_sailing
          WHERE departed_at IS NOT NULL AND returns_at IS NOT NULL AND dig_state IS NULL
            AND returns_at < NOW() - ($1 || ' hours')::interval
            AND (idle_notified_at IS NULL OR idle_notified_at < NOW() - ($2 || ' hours')::interval)
          LIMIT 500`,
        [after, repeat],
    ).catch(() => []);
    for (const r of stranded) {
        const claimed = await db.queryOne(
            `UPDATE mkt_sailing SET idle_notified_at = NOW()
              WHERE buyer_id = $1 AND departed_at IS NOT NULL AND dig_state IS NULL AND returns_at <= NOW()
                AND encounter_paused_at IS NULL
                AND (idle_notified_at IS NULL OR idle_notified_at < NOW() - ($2 || ' hours')::interval)
              RETURNING buyer_id`,
            [r.buyer_id, repeat],
        ).catch(() => null);
        if (!claimed) continue;
        await nudge(r.buyer_id, {
            kind: "sailing",
            title: "🏝️ Your treasure is still buried",
            body: "Your crew landed but never dug. Grab a shovel — the loot is waiting.",
            url: "/marketplace/sailing", tag: "sail-dig", data: { type: "sail_dig" },
        });
    }

    // ── 2. Docked and idle — "you forgot to sail" ───────────────────────────────────────────────────────────
    // voyages_completed > 0 here so a never-sailed account isn't pestered. Cleared when a new voyage departs.
    const idle = await db.query(
        `SELECT buyer_id FROM mkt_sailing
          WHERE departed_at IS NULL AND dig_state IS NULL AND voyages_completed > 0
            AND updated_at < NOW() - ($1 || ' hours')::interval
            AND (idle_notified_at IS NULL OR idle_notified_at < NOW() - ($2 || ' hours')::interval)
          LIMIT 500`,
        [after, repeat],
    ).catch(() => []);
    for (const r of idle) {
        // Atomic claim — stamp idle_notified_at only if it's still due, so overlapping cron ticks can't double-send.
        const claimed = await db.queryOne(
            `UPDATE mkt_sailing SET idle_notified_at = NOW()
              WHERE buyer_id = $1 AND departed_at IS NULL AND dig_state IS NULL
                AND (idle_notified_at IS NULL OR idle_notified_at < NOW() - ($2 || ' hours')::interval)
              RETURNING buyer_id`,
            [r.buyer_id, repeat],
        ).catch(() => null);
        if (!claimed) continue;
        await nudge(r.buyer_id, {
            kind: "sailing",
            title: "⛵ Your boat is docked",
            body: "It's ready to set sail — send it on a voyage to haul back treasure.",
            url: "/marketplace/sailing", tag: "sail-idle", data: { type: "sail_idle" },
        });
    }

    return { strandedChecked: stranded.length, idleChecked: idle.length, idlePushed: pushed, idleDelivered: delivered };
}

// Wave to a passing sailor — up to WAVES_PER_DAY/day, each a little XP + coins + a small travel-time cut.
// Atomic: the WHERE enforces mid-voyage + the daily cap so rapid taps can't overspend.
export async function waveAtSailor(buyerId) {
    const row = await readRow(buyerId);
    const state = decorate(row);
    if (state.status !== "sailing") return { ok: false, error: "not_sailing", ...(await getSailingState(buyerId)) };
    const cap = wavesPerDay(row?.find_level || 0) + seaEffects(await equippedSeaAffinity(buyerId)).bonusWaves; // Luck + Tailwind raise the daily wave cap
    const waved = await db.queryOne(
        `UPDATE mkt_sailing
            SET wave_count = CASE WHEN wave_day = (NOW() AT TIME ZONE 'America/Chicago')::date THEN wave_count + 1 ELSE 1 END,
                wave_day = (NOW() AT TIME ZONE 'America/Chicago')::date,
                waves_total = COALESCE(waves_total, 0) + 1,
                returns_at = GREATEST(NOW(), returns_at - ($2 || ' milliseconds')::interval),
                updated_at = NOW()
          WHERE buyer_id = $1 AND dig_state IS NULL AND returns_at IS NOT NULL AND returns_at > NOW()
            AND (wave_day IS DISTINCT FROM (NOW() AT TIME ZONE 'America/Chicago')::date OR wave_count < $3)
          RETURNING wave_count, waves_total`,
        [buyerId, String(WAVE_SHAVE_MS), cap]
    ).catch(() => null);
    if (!waved) return { ok: false, error: "no_waves", ...(await getSailingState(buyerId)) };
    await awardXp(buyerId, "sail_wave", { points: WAVE_XP, gold: WAVE_COINS }).catch(() => {});
    await bumpQuestProgress(buyerId, "wave", 1).catch(() => {}); // "Greet a passing sailor" daily quest
    await trackActivity(buyerId, "sail_wave", {}).catch(() => {});
    // Every real action in the game rolls for a top-tier chest — see surpriseChest. Tiny, and
    // nothing says it is coming.
    await surpriseChest(buyerId, "sailing", SURPRISE_WEIGHT.normal).catch(() => {});
    // Milestone badges for friendliness (cumulative waves).
    const wt = waved.waves_total || 0;
    if (wt >= BADGE_WAVE_FRIENDLY) await grantEventBadge(buyerId, "wave_friendly").catch(() => {});
    if (wt >= BADGE_WAVE_AMBASSADOR) await grantEventBadge(buyerId, "wave_ambassador").catch(() => {});
    if (wt >= BADGE_WAVE_BELOVED) await grantEventBadge(buyerId, "wave_beloved").catch(() => {});
    return { ok: true, waved: { xp: WAVE_XP, coins: WAVE_COINS, minutes: WAVE_SHAVE_MS / 60000 }, ...(await getSailingState(buyerId)) };
}

// ── FISHING ────────────────────────────────────────────────────────────────────────────────────────────
// Thin wrappers so the fishing actions return the full sailing state like every other mutator, and so the ANGLING
// points and the voyage status are resolved here (fishing.js stays free of the sea-affinity plumbing).
export async function fishCast(buyerId, { sky = null, bait = null } = {}) {
    if (!fishingUnlocked(buyerId)) return { ok: false, error: "not_available" };
    void sky; // the weather gate is resolved server-side now — see getSailingState's note
    const [row, sea] = await Promise.all([readRow(buyerId), equippedSeaAffinity(buyerId)]);
    const status = decorate(row).status;
    // The bait rides through to the species roll, where it is spent. Passed rather than resolved here: this
    // wrapper's job is the sea-affinity plumbing, and fishing.js owns what a cast is worth.
    const res = await castLine(buyerId, { status, angling: seaEffects(sea).angling, bait });
    return { ...res, ...(await getSailingState(buyerId)) };
}

export async function fishLand(buyerId, { quality = 0, missed = false, sky = null } = {}) {
    if (!fishingUnlocked(buyerId)) return { ok: false, error: "not_available" };
    const res = await landFish(buyerId, { quality, missed });
    if (res.ok && res.landed) {
        // A landed fish is a sailing daily too — same metric pump the rest of the feature uses.
        await bumpQuestProgress(buyerId, "fish", 1).catch(() => {});
    // ── CANDY ────────────────────────────────────────────────────────────────────────────────────────
    // One of the event's faucets. Named rather than hooked onto trackActivity, and capped by the day's
    // total rather than per action — see candy.js for why both of those are the whole design.
        await grantCandy(buyerId, "fish").catch(() => {});
        await rollTicket(buyerId, "fish").catch(() => {});
    }
    // ORDER MATTERS AND IT BITES. The sailing state is spread LAST because the screen needs its fresh values
    // (gold balance, casts, status) to win — but that means every key the catch shares with it gets
    // overwritten, and both have `gold`. The catch's `gold` is the payout; the state's is the member's whole
    // balance. Anything rendering res.gold shows a wallet where a reward should be.
    // `catchResult` is the untouched result and is what the UI must read. Do not "simplify" it away.
    return { ...res, catchResult: res.landed ? res : null, ...(await getSailingState(buyerId, sky)) };
}

// The Den-wide boards. Re-exported so the route has one import surface, and gated too — they'd otherwise
// advertise an unreleased feature (and its whole species list) to anyone who asks.
//   records → biggest ever landed, per species
//   top     → the leaderboard: best catches in the Den, scored against each species' own maximum
/** Buy one more cast for today. Thin pass-through so the route keeps a single fishing entry point. */
export const fishRecharge = async (buyerId) => {
    const { buyRecharge } = await import("@/lib/marketplace/fishing.js");
    return buyRecharge(buyerId);
};

export const fishRecords = async (buyerId) => {
    if (!fishingUnlocked(buyerId)) return { records: [], top: [] };
    // What this member is not allowed to know exists. The record board is already built off the ordinary
    // species list; the top-catch board ranks real rows and needs telling.
    const { hiddenRefsFor } = await import("@/lib/marketplace/locked-content.js");
    const hidden = await hiddenRefsFor(buyerId).catch(() => null);
    const deep = await hasUnlock(buyerId, "fish_deep").catch(() => false);
    const [records, top] = await Promise.all([denFishRecords({ deep }), denTopCatches(25, hidden)]);
    return { records, top };
};

// Acknowledge (dismiss) a resolved encounter's recap — clears it so it never shows again.
// `ackEncounter` is gone with the recap it dismissed. An encounter is not something you acknowledge now — it
// is something you fight, and it clears itself when the last gun stops (see finishEncounterBattle).

// ── RAIDS ──────────────────────────────────────────────────────────────────────────────────────────────
const RAID_TARGET_COLS = `b.id, b.alias, b.display_name, b.avatar_sprite_url, b.avatar_sprite_flip, b.avatar_url, b.featured_collectible,
                COALESCE(s.speed_level,0) AS speed_level, COALESCE(s.luck_level,0) AS luck_level,
                COALESCE(s.rarity_level,0) AS rarity_level, COALESCE(s.find_level,0) AS find_level,
                COALESCE(s.raid_level,0) AS raid_level,
                COALESCE(s.gun_level,0) AS gun_level, COALESCE(s.gunnery_level,0) AS gunnery_level,
                COALESCE(s.hull_level,0) AS hull_level, COALESCE(s.loadout,'round') AS loadout`;
// The ladder lives in rarity.js — twelve copies of it stopped at eternal, and a missing rarity
// ranks below common in silence rather than throwing.
import { RARITY_RANK as RAID_RARITY_RANK } from "@/lib/marketplace/rarity.js";
import { mint } from "@/lib/marketplace/gold-rate.js";
import { hasUnlock } from "@/lib/marketplace/casino-perks.js";

// Fetch a SPECIFIC target the player chose (validated: a real, other member).
async function raidTargetById(buyerId, targetId) {
    if (!targetId) return null;
    return db.queryOne(
        `SELECT ${RAID_TARGET_COLS}
           FROM mkt_buyer b LEFT JOIN mkt_sailing s ON s.buyer_id = b.id
          WHERE b.id = $2 AND b.id <> $1 AND b.alias IS NOT NULL`,
        [buyerId, targetId]
    ).catch(() => null);
}


// A fighter's non-zero equipped stats, in display order, for the battle card.
// Run the once-a-day raid: a SHIP battle against another member's boat and gun deck. Win → gold (+ a chance to
// copy one random item of theirs; they keep it). Lose → 10–100 gold, and the defender takes a cut for repelling
// you. The raid-dodge track (raid_level) gives a small chance the daily raid isn't consumed.
export async function doRaid(buyerId, targetId = null) {
    const row = await readRow(buyerId);
    // Same as the fleet: an open fight resumes rather than silently refusing. See doFleetBattle.
    const openNow = readBattle(row);
    if (openNow) {
        return { ok: true, resumed: true,
            battle: { ...(await battleView(openNow.state, openNow.meta, { row })), events: [], over: false },
            ...(await getSailingState(buyerId)) };
    }
    const myLevel = boatLevelFromUpgrades(row?.speed_level || 0, row?.luck_level || 0, row?.rarity_level || 0, row?.find_level || 0, row?.raid_level || 0);
    const raidExtras = await equippedRaidExtras(buyerId); // Dread Corsair: +1 raid/day, double win gold
    if (raidsUsedToday(row) >= raidsPerDay(myLevel, raidExtras.bonusRaids)) return { ok: false, error: "no_raid", ...(await getSailingState(buyerId)) };
    // ALWAYS AN EXPLICIT OPPONENT. There used to be a "pick anybody" fallback here for the case where the
    // player had not chosen from the list; matchmaking always names who it found, so an unnamed raid is now a
    // bug rather than a shrug.
    const target = await raidTargetById(buyerId, targetId);
    if (!target) return { ok: false, error: "no_target", ...(await getSailingState(buyerId)) };

    const foeLevel = boatLevelFromUpgrades(target.speed_level, target.luck_level, target.rarity_level, target.find_level, target.raid_level);
    const [me, mySea] = await Promise.all([
        db.queryOne(`SELECT alias, display_name, avatar_sprite_url, avatar_sprite_flip, avatar_url, featured_collectible FROM mkt_buyer WHERE id = $1`, [buyerId]).catch(() => null),
        equippedSeaAffinity(buyerId),
    ]);
    const fired = openingLoadout(row);
    const mine = await myShipProfile(buyerId, { ...row, loadout: fired }, me?.display_name || me?.alias || "Your ship");
    const theirs = shipProfile({
        openingCrit: boatPerks(foeLevel).openingCrit, stun: boatPerks(foeLevel).raidStun,
        name: target.display_name || target.alias || "Rival ship", boatLevel: foeLevel,
        gunLevel: target.gun_level || 0, gunneryLevel: target.gunnery_level || 0, hullLevel: target.hull_level || 0,
        ammo: target.loadout || "round", art: boatArt(foeLevel),
    });

    // The raid is spent at the OPENING (unless cunning saves it), so a losing fight cannot be abandoned and
    // re-rolled by closing the tab.
    const dodged = Math.random() < raidDodgeChance(row?.raid_level || 0);
    await db.query(`INSERT INTO mkt_sailing (buyer_id) VALUES ($1) ON CONFLICT (buyer_id) DO NOTHING`, [buyerId]).catch(() => {});
    if (!dodged) await db.query(
        `UPDATE mkt_sailing
            SET raid_count = CASE WHEN raid_day = (NOW() AT TIME ZONE 'America/Chicago')::date THEN raid_count + 1 ELSE 1 END,
                raid_day = (NOW() AT TIME ZONE 'America/Chicago')::date, updated_at = NOW()
          WHERE buyer_id = $1`, [buyerId]).catch(() => {});
    await bumpQuestProgress(buyerId, "raid_do", 1).catch(() => {});
    // ── CANDY ────────────────────────────────────────────────────────────────────────────────────────
    // One of the event's faucets. Named rather than hooked onto trackActivity, and capped by the day's
    // total rather than per action — see candy.js for why both of those are the whole design.
    await grantCandy(buyerId, "raid").catch(() => {});
    await rollTicket(buyerId, "raid").catch(() => {});
    // AND `ship_battle`, because the player did not choose this. There is ONE button — the opponent list was
    // deliberately removed and matchOpponent decides between a fleet ship and a rival captain — so a bounty
    // that ticked only on the fleet half was completable by luck and by nothing else. That is exactly why
    // nobody could work out how to finish "Fight the fleet": there was nothing to work out.
    await bumpQuestProgress(buyerId, "ship_battle", 1).catch(() => {});

    const crew = await petArtByBuyer([
        { buyerId, petId: me?.featured_collectible },
        { buyerId: target.id, petId: target.featured_collectible },
    ]);
    // Hand-placed batteries for both hulls, one query, same as the fleet path.
    const savedPorts = await getSavedPorts().catch(() => ({}));
    const meta = {
        kind: "raid", targetId: target.id, dodged,
        targetName: target.display_name || target.alias,
        meProfile: { openingCrit: mine.openingCrit, stun: mine.stun, name: mine.name, boatLevel: myLevel, gunLevel: row?.gun_level || 0,
            gunneryLevel: row?.gunnery_level || 0, hullLevel: row?.hull_level || 0, ammo: fired, art: mine.art, sea: mySea,
            gunStats: mine.gunStats || null },
        foeProfile: { name: theirs.name, boatLevel: foeLevel, gunLevel: target.gun_level || 0,
            gunneryLevel: target.gunnery_level || 0, hullLevel: target.hull_level || 0,
            ammo: target.loadout || "round", art: boatArt(foeLevel) },
        // DECK LINE AND GUNS, same as a fleet fight. This block had neither, so a rival battle drew no cannons
        // at all and stood both crews at the fallback deck height rather than on their own hull — the fleet
        // path got both when the guns were added and this one was simply missed. Two members fighting each
        // other is the MORE common battle, so the version with no guns on it was the one most people saw.
        // ── THE GUNS' OWN DATA, ON THE SIDE THAT DRAWS THEM ──────────────────────────────────────────
        // decorate() reads gunStats/gunLevel off THIS object to pick each barrel's stage sprite, and
        // they only ever existed on meProfile — so `stats` was null and gunStageFromLevel(undefined)
        // returned stage 1 for every gun on both ships, every fight. Twelve levels into a barrel and
        // the fight drew the same iron pipe as a fresh one.
        me: { gunStats: mine.gunStats || null, gunLevel: row?.gun_level || 0,
            name: mine.name, art: mine.art, guns: mine.guns, hp: mine.hp, ammo: mine.ammo.id, level: myLevel,
            deck: boatDeck(boatTier(myLevel)),
            ports: portsWithSaved(savedPorts, `boat:${boatTier(myLevel)}`, boatDeck(boatTier(myLevel)), mine.guns),
            rider: me?.avatar_sprite_url || null,
            riderFlip: me?.avatar_sprite_flip === true,
            pet: crew[buyerId] || null },
        foe: { gunLevel: target?.gun_level || 0,   // a rival has a real gun track; draw what they bought
            name: theirs.name, cls: `boat level ${foeLevel}`, art: theirs.art, guns: theirs.guns, hp: theirs.hp,
            ammo: theirs.ammo.id, boss: false, mirror: true, flavor: "A passing ship, and everything they are carrying.",
            deck: boatDeck(boatTier(foeLevel)),
            ports: portsWithSaved(savedPorts, `boat:${boatTier(foeLevel)}`, boatDeck(boatTier(foeLevel)), theirs.guns),
            rider: target.avatar_sprite_url || null,
            riderFlip: target.avatar_sprite_flip === true,
            pet: crew[target.id] || null },
    };
    const state = initBattleState(mine, theirs);
    state.theirNext = planFoeRound(state, mine, theirs);
    await saveBattle(buyerId, state, meta);
    return { ok: true, battle: { ...(await battleView(state, meta, { row })), events: [], over: false }, ...(await getSailingState(buyerId)) };
}

// Paying out a finished RAID. ONE REWARD POOL: a rival's ship is matched to the fleet rank it most resembles
// and paid out of the same table as everything else. The old raid-specific design — a flat 25-75 gold, a 0.5%
// chance to copy one of their items, a gold penalty on defeat and a cut of that penalty to the defender — is
// gone. Two reward designs meant two things to balance against each other forever, and the raid half was the
// weaker of them: it could not pay doubloons, so raiding made you worse at raiding.
//
// What that costs, said plainly: there is no longer any way to take a piece of another member's gear. That was
// the most distinctive thing about a raid, and it is the price of having one reward design.
//
// Losing costs the battle and nothing else, exactly as it does against the fleet. No gold penalty means there
// is nothing to pay a defender a share OF, so the defender's bounty goes with it — they still get the report
// and the badges for driving somebody off.
// ── HER CAPTAIN, AFTER ANY WIN AGAINST A SHIP ────────────────────────────────────────────────────────────────
// Luke: "I wanna be able to interrogate no matter what happens. Like, if I win, then I get to interrogate. If
// I lose, then I don't. even if I sink the ship with the hull, I still get to interrogate."
//
// Sinking her has never blocked it — the rule was already "win, and he is offered" — but it only ran on the
// FLEET ladder. A sea encounter and a raid on a rival's boat are both ship fights that end in a win, and
// neither offered anybody. The two NPC finishers now call one function, which is also where the owner gate
// and the room check live: a gate written three times is a gate that will be true in two places one day.
//
// ⚠️ AND NOT A RAID ON A MEMBER — see the note in finishRaidBattle. NPC ships only.
//
// ⚠️ SHIPS ONLY. A kraken has no captain, and the encounter table says which is which — `kind: "monster"`.
// Offering to interrogate a swarm of eels is worse than offering nothing.
//
// Best-effort and always AFTER the purse is paid: this only ever ADDS an offer, so a failure in here costs a
// capture and can never cost a win.
// ── AND THE SEA IS SHUT UNTIL HE HAS TALKED ──────────────────────────────────────────────────────────────────
// Luke: "Sailing is literally... you sail, you fight, you interrogate, and then you get to go again ... You
// can't move on from sailing until you interrogate them. If you click sailing or if you leave and you come
// back to sailing, you're still stuck on the interrogation until you finish."
//
// ── TAKING HER CAPTAIN ───────────────────────────────────────────────────────────────────────────────────────
// ⚠️ THIS USED TO BE TWO FUNCTIONS AND A GATE IN FOUR PLACES. `captainBlocking` shut the sea, both raids and
// the fleet until the man below decks had been interrogated, and `maybeOfferCaptain` refused to take a second
// captain while the first was still waiting. Both are gone with the minigame: there is nothing to wait for, so
// there is nothing to block and no queue to manage. Luke: "you capture the captain, and he gives you the
async function finishRaidBattle(buyerId, meta, res) {
    const spoils = [];
    if (res.win) {
        const rank = fleetRankForShip({ guns: meta.foe?.guns, hp: meta.foe?.hp });
        // `boss: false` — see fleetReward. A rival's boat is matched to the nearest fleet rank BY HULL, and
        // ranks 5, 10 and 15 are bosses, so a member whose boat sat near one of those hulls was paying out the
        // Man-o'-War bonus to whoever raided them.
        const reward = fleetReward(rank, { first: true, boss: false });
        // Plunder (sea affinity, chiefly the Dread Corsair set) fattens the purse off a beaten crew.
        const sea = await equippedSeaAffinity(buyerId).catch(() => ({}));
        const bonus = 1 + seaEffects(sea).plunderBonus;
        for (const k of ["doubloons", "gold", "xp", "fragments"]) {
            if (reward[k]) reward[k] = Math.max(1, Math.round(reward[k] * bonus));
        }
        const paid = await payFleetReward(buyerId, reward);
        spoils.push(...paid);

        const wonRow = await db.queryOne(`UPDATE mkt_sailing SET raids_won = COALESCE(raids_won, 0) + 1 WHERE buyer_id = $1 RETURNING raids_won`, [buyerId]).catch(() => null);
        const wins = wonRow?.raids_won || 0;
        if (wins >= BADGE_RAID_MARAUDER) await grantEventBadge(buyerId, "raid_marauder").catch(() => {});
        if (wins >= BADGE_RAID_SCOURGE) await grantEventBadge(buyerId, "raid_scourge").catch(() => {});
        if (res.state.myHp >= res.state.myMax) await grantEventBadge(buyerId, "raid_untouchable").catch(() => {});
        if (wins >= COSMETIC_WARBORN_WINS) await db.query(`INSERT INTO mkt_cosmetic_unlock (buyer_id, category, ref) VALUES ($1, 'border', 'warborn') ON CONFLICT DO NOTHING`, [buyerId]).catch(() => {});
    } else if (meta.targetId) {
        // The defender is told they drove somebody off, and it counts toward their badges — but there is no
        // purse attached, because the raider no longer loses one.
        // DEFENDING PAYS. It banked `gold: 0` — the row existed only to tell the defender it happened — so the
        // one thing in ship battles you do not choose to do was the one thing that paid nothing. Doubloons
        // rather than coin, because they are the only currency the gun deck takes, and this is the only way
        // to earn them without spending a daily raid of your own.
        // ── AND IT PAYS WHAT BEATING THAT HULL IS WORTH ──────────────────────────────────────────
        // The rank is the ATTACKER'S ship, not the defender's: what the defender did was beat the boat that
        // came at them, so that boat is what it is worth. meta.me carries the raider's guns and hull.
        //
        // The comment that used to sit here said "the defender gets a roll too … leaving it out would have
        // made the one system where you can be on the receiving end the one system that never pays a
        // windfall" — and then no roll followed it. Only a counter was incremented. The intent was written
        // down and never built; this is it, built. See [[declared-but-never-read]].
        const defRank = fleetRankForShip({ guns: meta.me?.guns, hp: meta.me?.hp });
        const defReward = defenceReward(defRank);
        const defSpoils = defReward ? await payFleetReward(meta.targetId, defReward).catch(() => []) : [];
        const defDoubloons = defSpoils.find((x) => x.kind === "doubloons")?.n || 0;
        const defGold = defSpoils.find((x) => x.kind === "gold")?.n || 0;
        await db.query(
            `INSERT INTO mkt_raid_defense (defender_id, attacker_id, gold, doubloons, gear_item_id, spoils)
             VALUES ($1, $2, $3, $4, NULL, $5::jsonb)`,
            [meta.targetId, buyerId, defGold, defDoubloons, JSON.stringify(defSpoils)]
        ).catch(() => {});
        const defRow = await db.queryOne(
            `INSERT INTO mkt_sailing (buyer_id, raids_defended) VALUES ($1, 1)
             ON CONFLICT (buyer_id) DO UPDATE SET raids_defended = COALESCE(mkt_sailing.raids_defended, 0) + 1 RETURNING raids_defended`,
            [meta.targetId]
        ).catch(() => null);
        const defended = defRow?.raids_defended || 0;
        if (defended >= BADGE_RAID_DEFENDER) await grantEventBadge(meta.targetId, "raid_defender").catch(() => {});
        if (defended >= BADGE_RAID_BASTION) await grantEventBadge(meta.targetId, "raid_bastion").catch(() => {});
    }
    if (meta.dodged) spoils.push({ kind: "free", n: 1 });
    await trackActivity(buyerId, "sail_raid", { outcome: res.win ? "win" : "lose", foe: meta.targetName, rank: res.win ? fleetRankForShip({ guns: meta.foe?.guns, hp: meta.foe?.hp }) : null }).catch(() => {});
    // ⚠️ NO CAPTAIN FROM A RAID ON ANOTHER MEMBER. Luke: "Probably only when its an npc." A rival's boat is
    // somebody's boat — putting a person you can message in irons below your deck is a different game from
    // taking a King's officer off a fleet ship, and the brig's whole loop is built on a man who is nobody.
    // The fleet ladder and the sea encounters are the two NPC paths and they are the two that offer.
    return spoils;
}

// The "you got raided (and won)" welcome-back report: every raid you repelled since you last saw it, grouped
// by attacker, with their hero card, how many times you beat them, gold earned, and any gear you took. Reading
// it marks the entries seen so it only pops once.
/**
 * Fold a pile of spoils arrays into one hand.
 *
 * ⚠️ COUNTED LINES ADD; NAMED ONES LIST. Two repels paying 14 and 19 doubloons is one line reading 33, because
 * that is what arrived in the purse — but two repels each coughing up a different cutlass is two cutlasses,
 * and summing them into "2 loot" would throw away the only part of the reward with a name on it. The parts
 * line keeps the BEST tier it saw rather than the last, so a report holding a tier-2 and a tier-5 does not
 * describe itself by the smaller one.
 */
function mergeSpoils(rows) {
    const counted = new Map();   // kind -> { kind, n, tier }
    const named = [];
    for (const arr of rows.flat()) {
        for (const sp of (Array.isArray(arr) ? arr : [arr])) {
            if (!sp || !sp.kind) continue;
            if (sp.kind === "loot" || sp.kind === "seed" || sp.kind === "chest") { named.push(sp); continue; }
            const at = counted.get(sp.kind);
            if (at) {
                at.n += Number(sp.n) || 0;
                if (sp.tier != null) at.tier = Math.max(at.tier ?? 0, Number(sp.tier) || 0);
            } else {
                counted.set(sp.kind, { kind: sp.kind, n: Number(sp.n) || 0, ...(sp.tier != null ? { tier: Number(sp.tier) || 0 } : {}) });
            }
        }
    }
    const order = ["doubloons", "gold", "xp", "parts"];
    return [
        ...order.map((k) => counted.get(k)).filter((x) => x && x.n > 0),
        ...[...counted.values()].filter((x) => !order.includes(x.kind) && x.n > 0),
        ...named,
    ];
}

export async function getUnseenRaidDefenses(buyerId) {
    if (!buyerId) return { defenses: [], totalGold: 0, totalDoubloons: 0, totalWins: 0 };
    const rows = await db
        .query(
            `SELECT attacker_id, COUNT(*)::int AS n, COALESCE(SUM(gold), 0)::int AS gold,
                    COALESCE(SUM(doubloons), 0)::int AS doubloons,
                    array_remove(array_agg(gear_item_id), NULL) AS gears,
                    COALESCE(jsonb_agg(spoils) FILTER (WHERE spoils IS NOT NULL), '[]'::jsonb) AS spoils
               FROM mkt_raid_defense WHERE defender_id = $1 AND seen_at IS NULL
              GROUP BY attacker_id ORDER BY n DESC, doubloons DESC`,
            [buyerId]
        )
        .catch(() => []);
    if (!rows.length) return { defenses: [], totalGold: 0, totalDoubloons: 0, totalWins: 0 };
    const ids = rows.map((r) => r.attacker_id);
    const buyers = await db.query(`SELECT id, display_name, alias, COALESCE(xp,0) AS xp, avatar_sprite_url, avatar_sprite_flip, equipped_border, featured_collectible FROM mkt_buyer WHERE id = ANY($1)`, [ids]).catch(() => []);
    const byId = new Map((buyers || []).map((b) => [b.id, b]));
    const defencePetArt = await petArtByBuyer((buyers || []).map((b) => ({ buyerId: b.id, petId: b.featured_collectible })));
    const defenses = rows.map((r) => {
        const b = byId.get(r.attacker_id) || {};
        const pet = defencePetArt[b.id] || null;
        const gear = (r.gears || []).map((id) => { const d = itemById(id); return d ? { name: d.name, rarity: d.rarity } : null; }).filter(Boolean);
        return {
            attacker: {
                name: b.display_name || b.alias || "A raider",
                alias: b.alias || null,
                level: levelForXp(b.xp || 0).level,
                avatarUrl: b.avatar_sprite_url || null,
                avatarFlip: b.avatar_sprite_url ? b.avatar_sprite_flip === true : false,
                border: b.equipped_border && b.equipped_border !== "none" ? b.equipped_border : null,
                petUrl: pet?.url || null,
                petFlip: pet?.flip === true,
            },
            count: r.n,
            gold: r.gold,
            doubloons: r.doubloons,
            gear,
            // Pre-441 repels have no spoils column. They banked doubloons all the same, so they are described
            // by the one line they actually paid rather than shown as an empty hand.
            spoils: (Array.isArray(r.spoils) && r.spoils.length)
                ? mergeSpoils([r.spoils])
                : (r.doubloons ? [{ kind: "doubloons", n: r.doubloons }] : []),
        };
    });
    await db.query(`UPDATE mkt_raid_defense SET seen_at = NOW() WHERE defender_id = $1 AND seen_at IS NULL`, [buyerId]).catch(() => {});
    return {
        defenses,
        totalGold: rows.reduce((s, r) => s + r.gold, 0),
        totalDoubloons: rows.reduce((s, r) => s + r.doubloons, 0),
        totalWins: rows.reduce((s, r) => s + r.n, 0),
        // The whole take across every raider, which is the headline the report leads with. Built from the
        // per-attacker hands that were just computed, so a pre-441 repel's doubloons-only fallback is counted
        // here too rather than dropping out of the total because its row had no spoils column.
        total: mergeSpoils(defenses.map((d) => d.spoils)),
    };
}

// Buy back your daily raid after it's spent. Cost DOUBLES with each reset that day (free while testing). Clears
// raid_day so the raid is available again, and bumps the per-day reset counter that drives the escalating price.
// ── SHIP BATTLES: THE GUN DECK, THE FLEET AND THE QUARTERMASTER ──────────────────────────────────────────────
// Combat progression is bought with DOUBLOONS, not gold. Gold is minted by half the game — letting it buy
// gunnery would mean the best warship in the Den belongs to whoever farms the most rather than to whoever
// fights. Doubloons only come out of a ship battle, so the gun deck is paid for at sea.
// ONE ALLOWANCE FOR BOTH KINDS OF BATTLE. The fleet and member raids used to hold separate daily budgets —
// 3 sorties here, 3-to-5 raids there — which meant they were never competing and neither choice cost anything.
// A single pool makes every battle a decision: climb the ladder, or go and take somebody's cargo.
//
// It rides on the RAID counter (raid_count / raid_day) rather than a new one, so everything already attached
// to it keeps working and now applies to both: the Celestial hull's +1, the Dread Corsair's +1, Cunning's
// chance not to spend the battle at all, and buying another when you run out.
const BASE_RAIDS_PER_DAY_NOTE = "see BASE_RAIDS_PER_DAY — raised when the fleet joined this pool";
const COMBAT_COST_BASE = 18;          // doubloons for the first level of a combat track
const COMBAT_COST_STEP = 1.55;        // each level costs this much more than the last
export const combatUpgradeCost = (level = 0) => Math.round(COMBAT_COST_BASE * Math.pow(COMBAT_COST_STEP, Math.max(0, level)));

const ammoStock = (row) => (row && typeof row.ammo === "object" && row.ammo) || {};
const ammoCount = (row, id) => (ammoById(id).basic ? Infinity : Number(ammoStock(row)[id]) || 0);

// Everything the ship-battle screens read: the gun deck, what is in the racks, the fleet and the purse. The
// `ladder` flag that used to gate the fleet and the Cunning track went with the launch gate — a member sees
// all of it now.
function combatView(row, boatLevel, consumableArt = {}, gunDeck = null, pieceShop_ = [], hulls = null, recipeShop = null) {
    const gun = row?.gun_level || 0, gunnery = row?.gunnery_level || 0, hull = row?.hull_level || 0;
    const stock = ammoStock(row);
    const loaded = ammoById(row?.loadout || "round");
    const depth = row?.fleet_depth || 0;
    return {
        doubloons: row?.doubloons || 0,
        // The ship as it actually fights, in the same numbers the battle uses — no hidden maths on a screen
        // whose whole job is to let you decide what to buy next.
        ship: {
            guns: gunsFor(gun),
            hullGrade: hullGrade(hullHitsFor(hull, boatLevel)),
            accuracy: Math.round(accuracyFor(gunnery, boatLevel) * 100),
            hp: hullHitsFor(hull, boatLevel),
            boatLevel,
            // The free planks, named so the yard can show what the boat itself is giving you. A reward
            // nobody can point at is not one -- see hullBonusForBoat.
            hullFromBoat: hullBonusForBoat(boatLevel),
        },
        // Every barrel you own, priced — the yard draws these ON the ship.
        gunDeck,
        // THE QUARTERMASTER. Moved off the ammunition tab, which no longer exists — ammunition is unlocked on
        // the gun deck now, so the shop that used to live beside it needed a home of its own.
        shop: { pieces: pieceShop_, gamble: { price: GAMBLE_PRICE, table: GAMBLE_TABLE }, piecePrice: PIECE_PRICE },
        tracks: [
            ...Object.values(COMBAT_TRACKS).map((t) => {
                const level = row?.[t.col] || 0;
                return {
                    key: t.key, name: t.name, icon: t.icon, desc: t.desc, currency: "doubloons",
                    level, max: t.max, maxed: level >= t.max,
                    cost: level >= t.max ? null : combatUpgradeCost(level),
                    // WHAT THE LEVEL YOU OWN IS ACTUALLY WORTH. Cunning has carried a live figure ("1.8% free")
                    // since it moved into this list and the three combat tracks had none, so the only way to
                    // find out what a level of Gunnery had bought you was to open a battle and squint at it.
                    effect: t.key === "guns" ? `${gunsFor(level)} guns`
                        : t.key === "gunnery" ? (() => {
                            // ── SAY WHEN THE ACCURACY HALF IS FINISHED ───────────────────────────────
                            // accuracyFor clamps at 0.96, and it climbs with BOAT LEVEL as well as with
                            // this track — so a developed captain is over the cap by gunnery 5 or 6 and
                            // every level after that buys no accuracy at all. Three of the Den’s four top
                            // sailors are there now, one of them at a raw 103%. GrayKitsune, in the plaza:
                            // "I know I’ve spent my doubloons on accuracy upgrades... causing me to still
                            // fail the same amount as if I had no accuracy upgrades at all." He was right,
                            // and the yard was still quoting him the same 96% before and after the purchase.
                            //
                            // The track is NOT dead past that point — rake keeps climbing to level 11 — so
                            // this says which half is still paying rather than pretending both are.
                            const raw = 0.70 + Math.max(0, level) * 0.035 + Math.max(0, boatLevel - 1) * 0.004;
                            const acc = Math.round(accuracyFor(level, boatLevel) * 100);
                            return `${acc}% to hit${raw >= 0.96 ? " (maxed)" : ""} · ${Math.round(rakeFor(level) * 100)}% rake`;
                        })()
                        : `${hullHitsFor(level, boatLevel)} planks to shoot away` + (hullBonusForBoat(boatLevel) ? ` (incl. +${hullBonusForBoat(boatLevel)} from boat level)` : ""),
                };
            }),
            // Cunning is a combat lever too — it decides whether a battle costs you your daily sortie — so it
            // belongs with the guns rather than three cards away in the BOAT upgrade list, where it sat purely
            // because it happens to be an older track bought with gold.
            (() => {
                const level = row?.raid_level || 0;
                return {
                    key: "cunning", name: "Cunning", icon: "GiSpyglass", action: "upgrade_raid", currency: "gold",
                    desc: "Sea-dog nerve — a chance a raid does not use up your daily raid.",
                    level, max: MAX_RAID_LEVEL, maxed: level >= MAX_RAID_LEVEL,
                    cost: level >= MAX_RAID_LEVEL ? null : boatUpgradeCost(level),
                    effect: `${raidDodgePct(level)}% free`,
                    // It goes through buyUpgrade, so a banked Grove upgrade pays for it before any gold does.
                    freeLeft: Math.max(0, Number(row?.free_upgrades) || 0),
                };
            })(),
        ],
        ammo: AMMO_LIST.map((a) => ({
            id: a.id, name: a.name, icon: a.icon, blurb: a.blurb, basic: a.basic, price: a.price,
            count: a.basic ? null : (Number(stock[a.id]) || 0),
            loaded: loaded.id === a.id,
        })),
        loadout: loaded.id,
        // The prize locker: what a purse of doubloons can be spent on outside the ship itself. Affordability is
        // resolved here so the panel and the purchase agree — a tile that looks buyable and then refuses is the
        // bug this avoids.
        locker: LOCKER_LIST.map((l) => ({
            id: l.id, name: l.name, blurb: l.blurb, price: l.price, kind: l.kind, tier: l.tier || null,
            icon: l.icon || null,
            canAfford: (row?.doubloons || 0) >= l.price,
            // ITS OWN PAINTED ART. Every one of these is a real consumable with a sprite in
            // mkt_consumable_sprite, and the shop was drawing the generic teal potion for all five — so the
            // counter showed the same bottle of mystery liquid five times, priced from 75 to 12,000.
            art: (l.consumable && consumableArt[l.consumable]) || null,
        })),
        // A page from the recipe book, for doubloons. `knowsAll` is resolved by the caller because combatView is
        // synchronous and the answer is a query — the same reason marketDay is handed in rather than read here.
        recipe: recipeShop,
        fleet: {
            depth, best: row?.fleet_best || 0, max: MAX_FLEET_RANK,
            wins: row?.fleet_wins || 0, losses: row?.fleet_losses || 0,
            cleared: depth >= MAX_FLEET_RANK,
            ships: fleetView(depth),
        },
        // A battle you walked away from — closed the tab, locked the phone, reloaded. The sortie is already
        // spent, so this fight is the only one you have; handing it back on every state read is what lets the
        // screen put you straight back on deck instead of leaving a saved fight nobody can reach.
        openBattle: (() => { const b = readBattle(row); return b ? { ...buildBattleView(b.state, b.meta, { row, hulls }), events: [], over: false } : null; })(),
    };
}

// The player's profile for a battle: their boat, their gun deck, their sea affinity and what is loaded.
// ── ONE ROW PER GUN ──────────────────────────────────────────────────────────────────────────────────────────
// Absent rows read as level zero, so a fresh captain needs nothing inserted and a new barrel bought from the
// Cannons track arrives unupgraded without anyone having to create it.
export async function gunStatsFor(buyerId) {
    const rows = await db.query(
        `SELECT gun_index, hp_level, dmg_level, acc_level FROM mkt_sailing_gun WHERE buyer_id = $1`, [buyerId]
    ).catch(() => []);
    const out = [];
    for (const r of rows) {
        out[Number(r.gun_index)] = {
            hp: Number(r.hp_level) || 0, dmg: Number(r.dmg_level) || 0, acc: Number(r.acc_level) || 0,
        };
    }
    return out;
}

async function myShipProfile(buyerId, row, name) {
    const boatLevel = boatLevelFromUpgrades(row?.speed_level || 0, row?.luck_level || 0, row?.rarity_level || 0, row?.find_level || 0, row?.raid_level || 0);
    const sea = await equippedSeaAffinity(buyerId).catch(() => ({}));
    const gunStats = await gunStatsFor(buyerId);
    const perks = boatPerks(boatLevel);
    return shipProfile({
        gunStats,
        openingCrit: perks.openingCrit,
        stun: perks.raidStun,
        name: name || "Your ship",
        boatLevel,
        gunLevel: row?.gun_level || 0,
        gunneryLevel: row?.gunnery_level || 0,
        hullLevel: row?.hull_level || 0,
        ammo: row?.loadout || "round",
        art: boatArt(boatLevel),
        sea,
    });
}

// WHAT THE GUNS START LOADED WITH. This used to SPEND a round of the loaded ammunition here, at the opening,
// because a battle fired one type from first broadside to last. Every gun is loaded individually now and the
// stock is walked down shot by shot inside shipBattleVolley — so this is only the default the scene offers,
// and a captain who never touches the rack picker fights the whole battle on round shot for free.
const openingLoadout = (row) => {
    const def = ammoById(row?.loadout || "round");
    return def.basic || ammoCount(row, def.id) > 0 ? def.id : "round";
};

// Pay out a fleet win. Deliberately a HAND of things, most of which spend somewhere else in the game — the
// fleet should move whatever else you are working on, not just its own counter.
// ⚠️ EXPORTED because the islands pay through it too. A charted expedition hands out the same hand of things
// a fleet win does — coin, parts, a chest, experience — and a second granting function beside this one would
// be a second place to forget `gold: 0` on awardXp (see [[awardxp-gold-tracks-xp-landmine]]). One payer.
export async function payFleetReward(buyerId, reward) {
    const out = [];
    if (reward.doubloons) {
        await db.query(`UPDATE mkt_sailing SET doubloons = COALESCE(doubloons,0) + $2 WHERE buyer_id = $1`, [buyerId, reward.doubloons]).catch(() => {});
        out.push({ kind: "doubloons", n: reward.doubloons });
    }
    if (reward.gold) {
        reward.gold = mint(reward.gold, "ship_battle"); // written back so `out` reports the real figure
        const paid = await db.queryOne(`UPDATE mkt_buyer SET gold = gold + $2 WHERE id = $1 RETURNING gold`, [buyerId, reward.gold]).catch(() => null);
        await logCoin(buyerId, reward.gold, "ship_battle", { balanceAfter: paid?.gold }).catch(() => {});
        out.push({ kind: "gold", n: reward.gold });
    }
    // gold: 0 is load-bearing — awardXp pays gold 1:1 with points otherwise, and the gold is paid above.
    if (reward.xp) { await awardXp(buyerId, "ship_battle", { points: reward.xp, gold: 0 }).catch(() => {}); out.push({ kind: "xp", n: reward.xp }); }
    if (reward.fragments) {
        // Was a chest shard, tiered by how hard the fight was. Pays coin now on the same curve, so sinking the
        // flagship still reads richer than sinking a fishing boat.
        //
        // ONE DOUBLOON ROW, NOT TWO. This is the second place a battle mints doubloons and it used to push its
        // own chip, so the card showed "+34 doubloons" and "+10 doubloons" side by side — the same currency,
        // twice, for reasons that are ours and not the player's. The purse is added to the row already there.
        const coin = shardCoin(reward.fragTier || "wooden", reward.fragments);
        await grantDoubloons(buyerId, coin).catch(() => {});
        const purse = out.find((x) => x.kind === "doubloons");
        if (purse) purse.n += coin;
        else out.push({ kind: "doubloons", n: coin });
    }
    if (reward.parts) {
        try {
            const { addParts } = await import("@/lib/marketplace/crafting.js");
            await addParts(buyerId, reward.parts.tier, reward.parts.n);
            out.push({ kind: "parts", n: reward.parts.n, tier: reward.parts.tier });
        } catch { /* the Forge is optional — a battle never fails for it */ }
    }
    if (reward.chest) { await addChests(buyerId, { [reward.chest]: 1 }, { source: "ship_battle" }).catch(() => {}); out.push({ kind: "chest", tier: reward.chest }); }
    // The battle's own reward table said seed; this picks which. "ship_battle" was never a declared source,
    // so every won battle that promised a seed handed over nothing.
    // `sid` is the seed OBJECT, not an id — it was pushed whole under `id`, so the row carried no `name` and
    // ShipBattleScene fell through to "a seed for the farm" on every win that paid a named one. Same family of
    // slip as the fishing haul: this function returns { seedId, name, emoji, rarity }.
    if (reward.seed) {
        const sd = await grantSeedFromBand(buyerId, "ship_battle").catch(() => null);
        if (sd) out.push({ kind: "seed", id: sd.seedId || null, name: sd.name || null, emoji: sd.emoji || null, rarity: sd.rarity || null });
    }
    // PLUNDER — something off their deck. Uncommon by design and weighted hard toward common: the fleet is not
    // meant to out-supply the Forge or the chests, it is meant to occasionally hand you a story. The rank sets
    // both the odds and the ceiling, so a fishing cutter can only ever cough up something ordinary.
    if (reward.loot && Math.random() < reward.loot.chance) {
        const r = reward.loot.maxRank || 1;
        const weights = r >= 13 ? { common: 30, rare: 38, epic: 25, legendary: 7 }
            : r >= 9 ? { common: 42, rare: 40, epic: 16, legendary: 2 }
            : r >= 5 ? { common: 60, rare: 33, epic: 7 }
            : { common: 82, rare: 18 };
        const total = Object.values(weights).reduce((s, w) => s + w, 0);
        let roll = Math.random() * total;
        let rarity = "common";
        for (const [k, w] of Object.entries(weights)) { roll -= w; if (roll <= 0) { rarity = k; break; } }
        // No trophy filter needed: collection pieces are not items any more, so they cannot be in this pool.
        const pool = randomDropPool((i) => i.rarity === rarity && !i.charged);
        const pick = pool.length ? pool[Math.floor(Math.random() * pool.length)] : null;
        if (pick) {
            await grantItem(buyerId, pick.id, "ship_battle").catch(() => {});
            out.push({ kind: "loot", id: pick.id, name: pick.name, rarity: pick.rarity, slot: pick.slot || null });
        }
    }
    return out;
}

// ── A BATTLE IS FOUGHT A ROUND AT A TIME ─────────────────────────────────────────────────────────────────────
// The first cut resolved the whole thing in one call and played it back, which looked fine and felt like
// nothing: you pressed Engage and watched a replay of a fight you had no part in. Now the server opens a
// battle, hands back the two ships, and waits for an ORDER. Each order resolves one exchange.
//
// The state lives on the row (mkt_sailing.battle_state) rather than in memory, so a locked screen or a reload
// mid-fight does not lose the battle — and one battle at a time per member is the anti-cheat, because the
// sortie is spent the moment the state appears and you cannot open a second fight to shop for a better opening.
// GUNS ARE RESOLVED AT VIEW TIME, NOT AT BATTLE START. They used to be written into the meta when the fight
// was created, which meant a battle already in progress when the code changed came back for round after round
// with a bare deck — and the fleet path got ports before the rival path did, so member-vs-member fights (the
// common ones) had none at all. Deriving them on every read makes a stored meta's age irrelevant: any fight,
// however old, draws the guns the ship is holding right now.
const withGuns = (side, hulls) => {
    if (!side) return side;
    const deck = side.deck ?? (side.art?.includes("/fleet/") ? 30 : boatDeck(1));
    // ── AN ENCOUNTER IS NOT A PLAYER BOAT ────────────────────────────────────────────────────────────────
    // This tested only for "/fleet/" and fell through to `boat:<tier>` for everything else — and encounter art
    // lives at /images/sailing/enc/<id>.png. So the Drowned Admiral was being drawn with a PLAYER'S gun
    // layout, keyed off a tier derived from her level: nine barrels arranged for a hull that is not hers, on a
    // key nobody could ever have placed because the lab does not offer player boats for enemy ships.
    const art = side.art?.includes("/enc/")
        ? `enc:${side.art.split("/").pop().replace(/\.png$/, "")}`
        : side.art?.includes("/fleet/")
            ? side.art.split("/").pop().replace(/\.png$/, "")
            : `boat:${boatTier(side.level || 1)}`;
    // ── WHICH WAY THE DRAWING FACES ──────────────────────────────────────────────────────────────────────
    // Resolved here, at view time, for the same reason the guns are: `mirror` was written into the meta when
    // the battle opened, so a hull marked as flipped would not straighten up until every fight in progress
    // had ended. It is a property of the ART, and the art is read fresh on every round.
    // ── EVERY BARREL DRAWS ITSELF ────────────────────────────────────────────────────────────────────────
    // The battle drew one generic deck-cannon.png for every gun on every ship, so the four stage sprites — the
    // whole point of pouring levels into ONE gun — only ever appeared on the gun-deck screen. Upgrade a barrel
    // to Mark II and the fight showed you the same iron pipe as everybody else.
    //
    // Your own guns have real per-gun rows, so each one draws its own mark. A foe has no per-gun rows (fleet
    // ships and encounters never did, and a rival's are not fetched into the meta), so their whole battery
    // shows the mark their gun track has bought.
    const stats = Array.isArray(side.gunStats) ? side.gunStats : null;
    const ports = side.ports?.length ? side.ports : portsWithSaved(hulls?.ports || {}, art, deck, side.guns || 1);
    // Your own battery has a row per gun, so every barrel draws the mark IT has earned. A foe has no per-gun
    // rows — fleet ships and encounters never had any, and a rival's are not carried into the meta — so the
    // whole battery shows the mark their gun track has bought.
    const stageOf = (i) => (stats ? gunStage(stats[i] || {}) : gunStageFromLevel(side.gunLevel));
    return {
        ...side, deck,
        mirror: facing(hulls?.flip, art, side.mirror),
        ports,
        // Paired with `ports` by index. `flip` normalises a sprite that was drawn pointing left — ship-battle.js
        // owns the fact that stages 2 and 3 face the other way to 1 and 4.
        gunArts: ports.map((_, i) => {
            const st = stageOf(i);
            return { url: `/images/sailing/gun/cannon-${st}.png`, flip: GUN_ART_FACES_LEFT_STAGES.has(st) };
        }),
    };
};
// EVERYTHING THE SCENE NEEDS TO LET YOU AIM. The client hit-tests taps against the same measured zone maps the
// server resolves with (ship-zones.js), so the aiming is instant and the arbitration is still ours: what comes
// back here is which zones each hull HAS, what state its systems are in, and what is in the racks.
// ── THE SAVED HULLS WERE NEVER BEING READ ────────────────────────────────────────────────────────────────────
// This took `{ saved }` and not one of its eleven callers passed it, so `saved` was `{}` every single time. Your
// own boat survived that by accident — its ports are baked into the meta when the fight opens, where a saved
// placement HAD been read — but the enemy's are resolved here, which means every gun placed on an encounter
// ship in the lab was written to the database, read back by the lab, and then ignored by the battle.
//
// So the view fetches them itself rather than trusting a caller to remember. One query per read of a fight,
// against a table with a few dozen rows, and it cannot be forgotten at a twelfth call site.
// decorate() is synchronous on purpose (see its own note about reaching for the database from inside it), so
// the view splits in two: a pure builder that takes the hulls it was handed, and an async wrapper that fetches
// them for the ten callers that CAN await. decorate is the one caller that passes its own.
const buildBattleView = (st, meta, { row = null, hulls = null } = {}) => ({
    // YOUR GUNNERY, so the scene can put a real hit percentage on every target marker. It is the same number
    // the server will roll against (hitChance in ship-battle.js) rather than a client-side guess at it — a
    // marker that advertises 74% and then resolves at something else is worse than showing nothing.
    myAccuracy: shipProfile(meta.meProfile || {}).accuracy,
    // WHAT SHE IS TRAINING ON, this round, before you commit. Rolled when the round opened (planFoeRound) and
    // held on the state, so what you are shown is the order she will actually fire — not a guess, and not a
    // second roll that could disagree with the one that resolves.
    theirNext: Array.isArray(st.theirNext) ? st.theirNext : null,
    // The damage multipliers, so the aiming screen can predict what a shot would do. Armour used to live here
    // too and is gone: a ball that lands is a plank, full stop.
    stats: (() => {
        const mine = shipProfile(meta.meProfile || {});
        const theirs = meta.foe || {};
        return {
            me: { dmgMult: mine.dmgMult ?? 1, dmgTaken: mine.dmgTaken ?? 1 },
            foe: { dmgMult: 1, dmgTaken: 1 },
        };
    })(),
    kind: meta.kind, rank: meta.rank ?? null, first: meta.first ?? false,
    // gunStats rides on meProfile rather than on `me`, and it is what decides which mark each barrel draws.
    // Read from there instead of adding a field to `me`, so battles already in progress pick it up too.
    me: withGuns({ ...meta.me, gunStats: meta.meProfile?.gunStats || null }, hulls),
    // Battles saved before the fleet had captains carry no rider in their meta, and they outlive a deploy — so
    // a fight resumed across it would come back to an empty enemy deck. Fill it from the rank rather than
    // migrating the jsonb: these rows are transient and a read is the cheaper place to be forgiving.
    foe: withGuns(
        meta.kind === "fleet" && meta.foe && !meta.foe.rider && meta.rank
            ? { ...meta.foe, rider: fleetCaptain(fleetShip(meta.rank)), riderFlip: false, gunLevel: meta.foeProfile?.gunLevel || 0 }
            : { ...meta.foe, gunLevel: meta.foeProfile?.gunLevel || 0 },
        hulls,
    ),
    myHp: st.me.hp, foeHp: st.foe.hp, myMax: st.me.max, foeMax: st.foe.max,
    round: st.round,
    gauge: st.gauge,
    // WHAT EACH SHIP HAS LEFT TO LOSE. Canvas and every individual barrel — the scene draws both on the
    // hulls themselves (shredded sails, a dismounted gun), which is what makes aiming somewhere other than
    // the hull legible without reading a stat block.
    sys: {
        me: { sails: st.me.sails, guns: st.me.guns },
        // `has: false` on a living thing. It keeps `sails` internally for evasion, but there is no canvas and
        // no gun deck on a kraken to show a condition chip for — the scene draws only its timber, which for an
        // animal is the animal.
        foe: { sails: st.foe.sails, guns: st.foe.guns, has: st.foe.sys !== false },
    },
    caps: { sails: SAILS_MAX, gun: GUN_HP },
    // THE RECKONING. How many of your balls have gone wide, and what it takes to spend it. See ship-battle.
    // `ready` is the whole rule, decided once here rather than by each surface re-deriving it: the meter has to
    // be full AND a round has to have passed since the last one (RECKONING_GAP). `cooling` separates "keep
    // missing" from "wait a round", which are different sentences on the button.
    reck: { at: RECKONING_AT, n: Math.max(0, Math.min(RECKONING_AT, st.me.reck || 0)), name: RECKONING_NAME,
        ready: reckoningReady(st.me, st.round),
        cooling: (st.me.reck || 0) >= RECKONING_AT && !reckoningReady(st.me, st.round) },
    // HERS, because she fires one now. A free unanswered broadside that arrives with no warning is not
    // difficulty, it is a surprise — and the whole design of this fight is that every number deciding it is on
    // screen before you commit. Same shape as yours so the card can read it without a special case.
    foeReck: { at: RECKONING_AT, n: Math.max(0, Math.min(RECKONING_AT, st.foe.reck || 0)), name: RECKONING_NAME,
        ready: reckoningReady(st.foe, st.round),
        cooling: (st.foe.reck || 0) >= RECKONING_AT && !reckoningReady(st.foe, st.round) },
    // ── THE BOAT'S OWN LADDER, AS THE SCENE READS IT ────────────────────────────────────────────────────
    // Unlocked by boat level and spent once a battle each. `unlocked` comes off the same profile the engine
    // gates on, so a button can never offer something the resolver will refuse. `braced` is the armed state
    // rather than the spent one — the scene says "nothing will touch you this round" while it is standing.
    abilities: {
        repair: { unlocked: Boolean(meta.meProfile ? shipProfile(meta.meProfile).canRepair : false),
            used: Boolean(st.me.repaired), level: 30,
            canUse: Boolean(meta.meProfile ? shipProfile(meta.meProfile).canRepair : false)
                && !st.me.repaired && st.me.hp < st.me.max },
        brace: { unlocked: Boolean(meta.meProfile ? shipProfile(meta.meProfile).canBrace : false),
            used: Boolean(st.me.bracedUsed), armed: Boolean(st.me.braced), level: 60,
            canUse: Boolean(meta.meProfile ? shipProfile(meta.meProfile).canBrace : false) && !st.me.bracedUsed },
        doubleShot: { unlocked: Boolean(meta.meProfile ? shipProfile(meta.meProfile).doubleShot : false),
            chance: DOUBLE_SHOT_CHANCE, level: 90 },
    },
    // Each gun's own ceiling — a barrel with Iron on it holds more hits than the one beside it, and the
    // scene has to read "1 of 3" against the right number.
    gunMax: { me: st.me.gunMax || null, foe: st.foe.gunMax || null },
    // Which parts each hull actually has, measured off its own art — a marker for a part the sprite does
    // not have would be a button that does nothing.
    zones: {
        me: zonesOn(zoneKeyFromArt(meta.me?.art, meta.me?.level)),
        // An encounter states its own — a monster has no rigging and no gun ports, so the only thing on it to
        // aim at is the animal. Everything else is measured off the sprite as before.
        foe: meta.foe?.zones || zonesOn(zoneKeyFromArt(meta.foe?.art, meta.foe?.level)),
    },
    zoneInfo: ZONE_LIST.map((z) => ({ id: z.id, name: z.name, icon: z.icon, tint: z.tint, effect: z.effect, blurb: z.blurb })),
    // THE RACKS. One round is spent per volley, so the scene shows what is left as you pick.
    rack: AMMO_LIST.map((a) => ({
        id: a.id, name: a.name, icon: a.icon, basic: a.basic, tint: a.id, price: a.price,
        count: a.basic ? null : Number(ammoStock(row)[a.id]) || 0,
    })),
    loadout: row?.loadout || "round",
});

const battleView = async (st, meta, opts = {}) =>
    buildBattleView(st, meta, { ...opts, hulls: await getSavedHulls().catch(() => ({ ports: {}, flip: {} })) });

// Rebuild both profiles from the stored meta, so a round resolved an hour later fights the same two ships.
function profilesFrom(meta) {
    // meProfile carries gunStats from the opening (see the battle openers) so the resolver keeps rolling the
    // barrels you built rather than a flat battery.
    return { me: shipProfile(meta.meProfile), foe: meta.foeProfile.fleet ? foeProfile(meta.foeProfile) : shipProfile(meta.foeProfile) };
}

async function saveBattle(buyerId, state, meta) {
    await db.query(`INSERT INTO mkt_sailing (buyer_id) VALUES ($1) ON CONFLICT (buyer_id) DO NOTHING`, [buyerId]).catch(() => {});
    await db.query(`UPDATE mkt_sailing SET battle_state = $2::jsonb, updated_at = NOW() WHERE buyer_id = $1`,
        [buyerId, state ? JSON.stringify({ state, meta }) : null]).catch(() => {});
}
// A SAVED FIGHT FROM AN OLDER SHAPE IS NOT RESUMABLE. The state has been through three shapes now — flat
// `myHp`/`myLeaks`, then two sides with rudders and leaks, and now two sides with canvas and guns. There is
// nothing sensible to migrate a half-fought battle INTO, so anything but the current `v` is dropped and the
// player gets a fresh fight instead of a screen that cannot draw itself.
// SHE LAYS HER GUNS WHEN THE ROUND OPENS, not when it resolves.
//
// Her orders used to be rolled inside resolveVolley, at the instant the shooting started — so you committed
// your whole broadside blind and only learned what she had gone for afterwards. She was a dice roll wearing a
// captain's hat. Deciding her aim up front and SHOWING it is the difference between a battle and a slot
// machine: you can see three barrels bearing on your canvas and choose to press the attack anyway, or spend a
// round taking those guns off her first.
//
// Stored on the battle state as `theirNext`. A fight saved before this simply has no plan and the resolver
// rolls one the old way.
function planFoeRound(meState, meProfile, foeProfile2) {
    try {
        const orders = foeAims(meProfile, foeProfile2, meState);
        return Array.isArray(orders) ? orders : null;
    } catch { return null; }
}

const readBattle = (row) => {
    const b = row?.battle_state;
    if (!b) return null;
    const parsed = typeof b === "string" ? (() => { try { return JSON.parse(b); } catch { return null; } })() : b;
    if (!parsed?.state || !parsed?.meta) return null;
    // ONLY THE CURRENT SCALE, and read off the SAME constant the engine writes. v3 counted a hull in hundreds
    // of hit points; v4 counts it in planks, so a v3 fight left mid-battle is not upgradable — it is
    // unreadable — and must not load. Comparing against a literal here is what made this a live bug twice
    // over: once when the writer moved to v4 and this still said 3, and again when the resolver turned out to
    // be stamping its own hardcoded 3 on every write-back.
    return parsed.state.v === BATTLE_STATE_V && parsed.state.me && parsed.state.foe ? parsed : null;
};

// COMMIT THE VOLLEY — your whole broadside goes at the part you picked, they answer, and the fight waits
// again. When it ends, this is also where the spoils are paid, exactly once, because the state row is
// cleared in the same breath.
//
// NOTHING THE CLIENT SENDS IS TRUSTED. It may name a zone this hull does not have, a cannon that is already
// wreckage, or a rack it emptied two rounds ago — sanitizeAims corrects each of those to an honest round shot
// at the hull rather than refusing the volley, because a fight that will not resolve is worse than a shot
// that went somewhere dull.
export async function shipBattleVolley(buyerId, aim) {
    const row = await readRow(buyerId);
    const open = readBattle(row);
    if (!open) return { ok: false, error: "no_battle", ...(await getSailingState(buyerId)) };
    const { me, foe } = profilesFrom(open.meta);

    // NOTHING IS SPENT AND NOTHING IS CHOSEN. The round each barrel loads follows from its MARK and the part
    // you aimed it at (see ammoForShot) — so there is no stock to walk down, no purchase to make mid-fight
    // and no picker to get wrong. What used to be a rack of counts is now the gun deck.
    const laid = sanitizeAims(open.state, "me", aim, {
        // An encounter states its own targets; everything else is measured off the sprite. A monster answers
        // with ["hull"] only, so a client asking to shoot its sails is corrected to a shot into the animal.
        zonesAllowed: open.meta.foe?.zones || zonesOn(zoneKeyFromArt(open.meta.foe?.art, open.meta.foe?.level)),
        gunStats: me.gunStats,
    });

    const res = resolveVolley(me, foe, open.state, laid, { foeOrders: open.state.theirNext });

    if (!res.over) {
        // Her orders for the round you are about to aim into, rolled against the deck she just left you with.
        res.state.theirNext = planFoeRound(res.state, me, foe);
        await saveBattle(buyerId, res.state, open.meta);
        const after = await readRow(buyerId);
        return {
            ok: true,
            battle: { ...(await battleView(res.state, open.meta, { row: after })), events: res.events, over: false,
                yourAim: res.mine, theirAim: res.theirs },
            ...(await getSailingState(buyerId)),
        };
    }

    // ── The fight is over. Clear the state FIRST so a double-tap cannot pay twice. ──
    await saveBattle(buyerId, null, null);
    const meta = open.meta;
    let reward = [];
    if (meta.kind === "encounter") reward = await finishEncounterBattle(buyerId, meta, res);
    else if (meta.kind === "fleet") reward = await finishFleetBattle(buyerId, meta, res);
    else reward = await finishRaidBattle(buyerId, meta, res);

    return {
        ok: true,
        battle: {
            ...(await battleView(res.state, meta, { row: await readRow(buyerId) })), events: res.events, over: true,
            win: res.win, sunk: res.sunk, struck: Boolean(res.struck), reward,
            yourAim: res.mine, theirAim: res.theirs,
        },
        ...(await getSailingState(buyerId)),
    };
}

// ── THE TWO THINGS THE BOAT ITSELF LETS YOU DO ───────────────────────────────────────────────────────────────
// Neither costs the round, for the same reason the Reckoning does not: against a battery doing eleven planks
// a round, an action that skipped your broadside would cost more than it gave. What limits them is that there
// is exactly one of each per battle. Her orders survive both — you acted inside the round, you did not skip
// it — which is the rule shipBattleReckoning already established.
//
// One shared body, because the two differ only in which resolver they call and the shape of what they log.
// Writing them out twice is how the saved-state handling in one of them ends up a line behind the other.
async function shipBattleAction(buyerId, resolve, flag) {
    const row = await readRow(buyerId);
    const open = readBattle(row);
    if (!open) return { ok: false, error: "no_battle", ...(await getSailingState(buyerId)) };
    const { me, foe } = profilesFrom(open.meta);

    const res = resolve(me, foe, open.state);
    if (!res.ok) return { ok: false, error: res.error || "not_ready", ...(await getSailingState(buyerId)) };

    res.state.theirNext = open.state.theirNext || planFoeRound(res.state, me, foe);
    await saveBattle(buyerId, res.state, open.meta);
    const after = await readRow(buyerId);
    return {
        ok: true,
        battle: {
            ...(await battleView(res.state, open.meta, { row: after })),
            events: res.events, over: false, [flag]: true, healed: res.healed ?? null,
        },
        ...(await getSailingState(buyerId)),
    };
}

/** Carpenter's Crew — half the hull back, once a battle. Boat level 30. */
export const shipBattleRepair = (buyerId) => shipBattleAction(buyerId, resolveRepair, "repaired");

/** Brace for It — one round where nothing she throws finds you. Boat level 60. */
export const shipBattleBrace = (buyerId) => shipBattleAction(buyerId, resolveBrace, "braced");

// ── SPENDING THE RECKONING ───────────────────────────────────────────────────────────────────────────────────
// The free volley the miss meter pays for. It does not consume the round and she does not answer it, so it
// cannot be folded into shipBattleVolley — it is its own thing, and the state it writes keeps whatever orders
// she had already trained on you for the round you are still in.
export async function shipBattleReckoning(buyerId) {
    const row = await readRow(buyerId);
    const open = readBattle(row);
    if (!open) return { ok: false, error: "no_battle", ...(await getSailingState(buyerId)) };
    const { me, foe } = profilesFrom(open.meta);

    const res = resolveReckoning(me, foe, open.state);
    if (!res.ok) return { ok: false, error: res.error || "not_ready", ...(await getSailingState(buyerId)) };

    if (!res.over) {
        // Her orders survive: you took a free shot inside the round, you did not skip it.
        res.state.theirNext = open.state.theirNext || planFoeRound(res.state, me, foe);
        await saveBattle(buyerId, res.state, open.meta);
        const after = await readRow(buyerId);
        return {
            ok: true,
            battle: { ...(await battleView(res.state, open.meta, { row: after })), events: res.events, over: false, reckoning: true },
            ...(await getSailingState(buyerId)),
        };
    }

    await saveBattle(buyerId, null, null);
    const meta = open.meta;
    const reward = meta.kind === "encounter"
        ? await finishEncounterBattle(buyerId, meta, res, { reckoning: true })
        : meta.kind === "fleet"
            ? await finishFleetBattle(buyerId, meta, res)
            : await finishRaidBattle(buyerId, meta, res);
    return {
        ok: true,
        battle: {
            ...(await battleView(res.state, meta, { row: await readRow(buyerId) })), events: res.events, over: true,
            win: res.win, sunk: res.sunk, struck: Boolean(res.struck), reward, reckoning: true,
        },
        ...(await getSailingState(buyerId)),
    };
}

// ── FINDING A FIGHT ──────────────────────────────────────────────────────────────────────────────────────────
// One button. You do not pick an opponent off a list any more and you do not climb a ladder rung by rung — you
// press Battle and the sea hands you somebody your own size.
//
// The list was the wrong shape for two reasons. It made the first decision of the feature a comparison of
// fifteen rows before you had fought once, and it meant the fleet had to be unlocked IN ORDER while rivals were
// always available — two halves of one button obeying different rules.
//
// "Your own size" is NOT the rank a ship resembles. That was the first attempt and it was measured wrong:
// fleetRankForShip matches on raw guns and hull, but a designed pirate of the same size also carries better
// gunnery, so an "equal" match was one a plain broadside won 2% of the time. The sim said a mid
// build met its fair fight two rungs below its own number, and a fresh boat three.
//
// So the match is made on the ODDS instead — matchupOdds, the same read the opponent rows used to print on
// themselves — and aimed a little in the PLAYER'S favour. This is a reward-bearing fight against the world,
// not a ladder: an even coin toss every time is not what "found you a fight" should feel like.
const TARGET_ODDS = 0.56;   // a shade in your favour
const SHORTLIST = 7;        // how many of the closest matches go in the hat
const RIVAL_WEIGHT = 1.5;   // a real ship is a better story than a designed one, when there is one your size
// How often a sortie is against the FLEET rather than another captain. A guaranteed share rather than an
// emergent one — see matchOpponent for why the old weighting could and did fall to zero. A third, because the
// fleet is fifteen hand-designed ships with names and a ladder, and one in three keeps that content alive
// without turning the sea into a single-player game.
// How many sorties must pass before the same captain can come up again. Seven, per Luke — long enough that
// the sea feels populated rather than like one person in different hats.
const RIVAL_COOLDOWN = 7;
const FLEET_SHARE = 0.34;

async function matchOpponent(buyerId, myGuns, myHull, myAccuracy, myDepth = 0) {
    // ── NOT THE SAME CAPTAIN AGAIN ───────────────────────────────────────────────────────────────────────
    // Luke: "if I fight in a ship battle I won't fight that same opponent for at least 7 turns." Drawing at
    // random from thirty rivals means the same face keeps surfacing, and a sea full of members reads like a
    // sea of one person. Anyone fought in the last RIVAL_COOLDOWN sorties is excluded outright.
    //
    // The exclusion is a FILTER, not a re-roll: re-rolling until you get somebody new would loop forever once
    // a small Den has been fought through. If the cooldown empties the pool, it is dropped for this sortie —
    // better a repeat than no fight.
    const recent = await db.query(
        `SELECT defender_id AS id FROM mkt_raid_defense
          WHERE attacker_id = $1 AND defender_id IS NOT NULL
          ORDER BY created_at DESC LIMIT $2`,
        [buyerId, RIVAL_COOLDOWN]
    ).catch(() => []);
    const skip = recent.map((r) => r.id).filter(Boolean);

    // ── AND THE FLEET, WHICH THIS RULE NEVER COVERED ─────────────────────────────────────────────────────
    // The exclusion above reads mkt_raid_defense.defender_id, and a designed ship has no buyer row — so the
    // fifteen fleet captains were never in it. A third of sorties are fleet (FLEET_SHARE), drawn from the
    // THREE closest with the nearest weighted hardest, so the same captain came back roughly every third
    // fight. Luke: "I got the same encounter like once in three fights, and I thought I told you I don't
    // want the same encounter for at least seven fights."
    //
    // Every battle already records the foe by NAME in its activity row, so the same seven-sortie window works
    // for both kinds without a schema change — and it counts SORTIES, not member-sorties, which is what the
    // rule always meant: seven fights, whoever they were against.
    // ── AND IT HAS NEVER ONCE EXCLUDED A SHIP ────────────────────────────────────────────────────────────
    // This read `sail_raid` rows and matched on meta->>'foe'. A fleet battle does not write one: it settles
    // through finishFleetBattle, which logs `ship_battle_end` and records a RANK, not a name. So skipNames has
    // only ever contained members, the fleet exclusion was empty on every sortie since it was written, and the
    // comment above it — "every battle already records the foe by NAME in its activity row, so the same
    // seven-sortie window works for both kinds" — was describing something that was not true.
    //
    // Which is why Luke's original report survived its own fix: "I got the same encounter like once in three
    // fights, and I thought I told you I don't want the same encounter for at least seven fights." It still
    // did. GrayKitsune, five weeks later: "its usually one I have already beaten."
    //
    // Both kinds of sortie, in one window, ordered together — seven FIGHTS, whoever they were against, which
    // is what the rule always meant.
    const lastFought = await db.query(
        `SELECT meta->>'foe' AS foe, meta->>'rank' AS rank FROM mkt_activity_event
          WHERE buyer_id = $1 AND event IN ('sail_raid', 'ship_battle_end')
          ORDER BY created_at DESC LIMIT $2`,
        [buyerId, RIVAL_COOLDOWN]
    ).catch(() => []);
    const skipNames = new Set(lastFought.map((r) => r.foe).filter(Boolean));
    // A fleet ship is identified by its rung. `sail_raid` rows carry a `rank` too — the rank a RIVAL's ship
    // resembles — so only rows without a foe name are read as fleet sorties.
    const skipRanks = new Set(lastFought.filter((r) => !r.foe && r.rank != null).map((r) => Number(r.rank)));
    const draw = async (excluding) => db.query(
        `SELECT ${RAID_TARGET_COLS}
           FROM mkt_buyer b LEFT JOIN mkt_sailing s ON s.buyer_id = b.id
          WHERE b.id <> $1 AND b.alias IS NOT NULL AND (b.avatar_sprite_url IS NOT NULL OR b.avatar_url IS NOT NULL)
            AND ($2::uuid[] IS NULL OR NOT (b.id = ANY($2::uuid[])))
          ORDER BY random() LIMIT 30`,
        [buyerId, excluding.length ? excluding : null]
    ).catch(() => []);
    let rivals = await draw(skip);
    if (!rivals.length && skip.length) rivals = await draw([]);   // tiny Den — a repeat beats no fight

    // NEAREST FIRST, not "near enough". Weighting every candidate by its distance from the target reads well
    // and fails badly at the edges: a brand-new captain with one gun is outmatched by the entire fleet, every
    // distance is large and similar, and the weights flatten into a lottery — measured at a 10% win rate,
    // with rank 15 turning up as often as rank 2. Shortlisting the CLOSEST few and drawing from those is
    // fair wherever you stand, because it asks who is nearest rather than who is close.
    const dist = (o) => Math.abs(o - TARGET_ODDS);
    const mine = { myGuns, myHull, myAcc: myAccuracy };
    // A captain fought inside the window is dropped from the pool outright, the same filter the rivals get.
    //
    // ── AND NOT THE SAME SHIP FOREVER EITHER ─────────────────────────────────────────────────────────────
    // `foePlanks`, NOT `f.hp`. The catalogue's hp is a dead field — the fight counts a hull in planks — and
    // feeding a 280-POINT ship to a model holding a 15-PLANK player told it Gull's Folly was a coin flip and
    // the rest of the fleet was unwinnable. It then dutifully aimed at the coin flip: 152 of the Den's 268
    // battles were rank 1, and ranks 6 through 15 had never been fought by anybody. Luke: "the fights I get
    // in are repetitive and not challenging at all."
    //
    // The ladder is also WALKED rather than skipped: only ranks up to two past your depth are in the pool, so
    // a captain who has outgrown the bottom climbs into the ships above it instead of being handed the
    // flagship and marking every rung between as beaten.
    const reach = Math.min(MAX_FLEET_RANK, (Number(myDepth) || 0) + 2);
    const fleetPool = FLEET.filter((f) => f.rank <= reach && !skipNames.has(f.name) && !skipRanks.has(f.rank));
    const fleetFallback = FLEET.filter((f) => f.rank <= reach);
    const all = (fleetPool.length ? fleetPool : (fleetFallback.length ? fleetFallback : FLEET)).map((f) => ({
        kind: "fleet", rank: f.rank, boost: 1, name: f.name,
        // +0.1 on their accuracy, the same lift foeProfile gives a designed ship when it actually fights.
        d: dist(matchupOdds({ ...mine, guns: f.guns, hull: foePlanks(f), acc: Math.min(0.96, f.accuracy + 0.1) })),
    }));
    for (const r of rivals) {
        const level = boatLevelFromUpgrades(r.speed_level, r.luck_level, r.rarity_level, r.find_level, r.raid_level);
        const guns = gunsFor(r.gun_level || 0), hull = hullHitsFor(r.hull_level || 0, level);
        all.push({
            kind: "rival", id: r.id, boost: RIVAL_WEIGHT,
            d: dist(matchupOdds({ ...mine, guns, hull, acc: accuracyFor(r.gunnery_level || 0, level) })),
        });
    }
    // ── THE KIND IS DECIDED FIRST, AND THEN WHO ──────────────────────────────────────────────────────────
    // Same failure as the arena's, from the same shape of code. One shortlist of the seven closest with real
    // captains weighted RIVAL_WEIGHT above designed ships meant that on a Den with ninety captains, all seven
    // seats went to people — so the fleet, which is the whole reason there are fifteen designed ships with
    // names, effectively stopped appearing. Luke: "its always players make it so we fight npcs sometimes".
    //
    // FLEET_SHARE of sorties are against the fleet now, guaranteed, and the distance weighting is left to do
    // the thing it is good at: choosing WHICH ship of that kind. If one kind is empty the other takes the roll.
    const closest = (kind, n, reorder = null) => {
        const sorted = all.filter((c) => c.kind === kind).sort((a, z) => a.d - z.d);
        // The reorder runs on the WHOLE sorted list, before the slice — otherwise a ship that has to be on
        // the list could be cut by the slice a line before it gets promoted onto it.
        const pool = (reorder ? reorder(sorted) : sorted).slice(0, n);
        const weighted = pool.map((c, i) => ({ ...c, w: c.boost / (1 + i) }));
        let roll = Math.random() * weighted.reduce((sum, c) => sum + c.w, 0);
        return weighted.find((c) => (roll -= c.w) <= 0) || weighted[0] || null;
    };
    // FIVE, not three. The cooldown removes whoever you just fought, but a shortlist of three weighted
    // boost/(1+i) still puts most of the remaining weight on one ship — the two halves of "the same encounter
    // again" are the missing filter AND the narrow pool.
    // ── AND THE NEXT RUNG HAS TO BE ON THE LIST ──────────────────────────────────────────────────────────
    // The shortlist takes the ships whose odds sit closest to TARGET_ODDS, which is a shade in your favour.
    // A rung you have NOT beaten is, by construction, the hardest thing in the pool — so its odds are the
    // furthest from "a shade in your favour", and it is exactly what an odds-nearest shortlist throws away.
    //
    // Measured on GrayKitsune's real numbers (depth 8, reach 10) over sixty draws: ranks 4,5,6,7,8 and never
    // once 9 or 10. His actual history says the same — thirty-eight fleet fights, none above rank 8. The
    // ladder could not advance, for anybody, which is why rank 12 has been fought three times in the Den's
    // history and ranks 14 and 15 never at all. GrayKitsune: "there is still a lot of tiers of battles in the
    // ladder I have never fought."
    //
    // So the next unbeaten rung is put at the FRONT of the fleet shortlist, ahead of the odds sort. It is the
    // one fight that moves the ladder, and a ladder nobody can climb is fifteen ships of wasted art. Every
    // other seat still goes to the nearest-odds ships, and the cooldown above still applies to it — beat it
    // or lose to it and the next seven sorties look elsewhere.
    const nextRung = Math.min(MAX_FLEET_RANK, (Number(myDepth) || 0) + 1);
    const promote = (list) => {
        const i = list.findIndex((c) => c.kind === "fleet" && c.rank === nextRung);
        if (i <= 0) return list;                 // absent (on cooldown, or already top) or already first
        return [list[i], ...list.slice(0, i), ...list.slice(i + 1)];
    };
    const fleet = closest("fleet", 5, promote);
    const rival = closest("rival", SHORTLIST);
    if (!rival) return fleet;
    if (!fleet) return rival;
    return Math.random() < FLEET_SHARE ? fleet : rival;
}

/** THE ONE WAY INTO A FIGHT. Matches you, then opens the battle — the two paths underneath (a designed fleet
 *  ship, another member's ship) are unchanged, because the fight itself never cared which it was. */
export async function doBattle(buyerId) {
    const row = await readRow(buyerId);
    // An unfinished fight owns this button — the sortie is already spent on it, so hand it straight back.
    const openNow = readBattle(row);
    if (openNow) {
        return { ok: true, resumed: true,
            battle: { ...(await battleView(openNow.state, openNow.meta, { row })), events: [], over: false },
            ...(await getSailingState(buyerId)) };
    }
    const myLevel = boatLevelFromUpgrades(row?.speed_level || 0, row?.luck_level || 0, row?.rarity_level || 0, row?.find_level || 0, row?.raid_level || 0);
    const extras = await equippedRaidExtras(buyerId);
    if (raidsUsedToday(row) >= raidsPerDay(myLevel, extras.bonusRaids)) return { ok: false, error: "no_battles", ...(await getSailingState(buyerId)) };

    const myGuns = gunsFor(row?.gun_level || 0), myHull = hullHitsFor(row?.hull_level || 0, myLevel);
    const match = await matchOpponent(buyerId, myGuns, myHull,
        accuracyFor(row?.gunnery_level || 0, myLevel), row?.fleet_depth || 0);
    return match.kind === "rival" ? doRaid(buyerId, match.id) : doFleetBattle(buyerId, match.rank);
}

// ── A SORTIE AGAINST THE FLEET ───────────────────────────────────────────────────────────────────────────────
// Fight the next rank down the ladder, or re-fight one already sunk for a reduced purse. Win and the ladder
// advances; lose and you have spent a sortie and nothing else — the fleet never takes a rung back.
export async function doFleetBattle(buyerId, rank = null) {
    const row = await readRow(buyerId);
    // ONE FIGHT AT A TIME — but a battle already open is not a reason to do NOTHING. Walking away from a fight
    // (closing the tab, a reload) left a saved battle that no screen reopened, so every later tap on Battle
    // came back `battle_in_progress` and the button looked broken. The sortie is already spent on that fight;
    // hand it back and put them on deck to finish it.
    const openNow = readBattle(row);
    if (openNow) {
        return { ok: true, resumed: true,
            battle: { ...(await battleView(openNow.state, openNow.meta, { row })), events: [], over: false },
            ...(await getSailingState(buyerId)) };
    }
    const myBattleLevel = boatLevelFromUpgrades(row?.speed_level || 0, row?.luck_level || 0, row?.rarity_level || 0, row?.find_level || 0, row?.raid_level || 0);
    const extras = await equippedRaidExtras(buyerId);
    if (raidsUsedToday(row) >= raidsPerDay(myBattleLevel, extras.bonusRaids)) return { ok: false, error: "no_battles", ...(await getSailingState(buyerId)) };
    const depth = row?.fleet_depth || 0;
    // Matchmaking always names a rank; an unqualified call falls back to the next unbeaten rung. No rung is
    // locked any more — being handed a ship your own size IS the progression.
    const want = rank == null ? Math.min(MAX_FLEET_RANK, depth + 1) : Number(rank);
    if (!Number.isFinite(want) || want < 1 || want > MAX_FLEET_RANK) return { ok: false, error: "bad_rank", ...(await getSailingState(buyerId)) };
    const ship = fleetShip(want);
    if (!ship) return { ok: false, error: "bad_rank", ...(await getSailingState(buyerId)) };

    const me = await db.queryOne(`SELECT alias, display_name, avatar_sprite_url, avatar_sprite_flip, avatar_url, featured_collectible FROM mkt_buyer WHERE id = $1`, [buyerId]).catch(() => null);
    const fired = openingLoadout(row);
    const mine = await myShipProfile(buyerId, { ...row, loadout: fired }, me?.display_name || me?.alias || "Your ship");
    const foe = foeProfile(ship);
    const first = want > depth;

    // The battle is spent HERE, at the opening, not at the end — otherwise a fight you are losing can be
    // abandoned by closing the tab and re-rolled for free. Cunning can save it, exactly as it does for a raid:
    // one pool, one set of rules.
    const dodged = Math.random() < raidDodgeChance(row?.raid_level || 0);
    await db.query(`INSERT INTO mkt_sailing (buyer_id) VALUES ($1) ON CONFLICT (buyer_id) DO NOTHING`, [buyerId]).catch(() => {});
    if (!dodged) await db.query(
        `UPDATE mkt_sailing
            SET raid_count = CASE WHEN raid_day = (NOW() AT TIME ZONE 'America/Chicago')::date THEN raid_count + 1 ELSE 1 END,
                raid_day = (NOW() AT TIME ZONE 'America/Chicago')::date, updated_at = NOW()
          WHERE buyer_id = $1`, [buyerId]).catch(() => {});

    const crew = await petArtByBuyer([{ buyerId, petId: me?.featured_collectible }]);
    // Hand-placed batteries for BOTH hulls in one query. Falls back to the source table, then to the even
    // spread, so an empty table still puts guns on a deck rather than leaving it bare.
    const savedPorts = await getSavedPorts().catch(() => ({}));
    const myTier = boatTier(mine.boatLevel);
    const meta = {
        kind: "fleet", rank: want, first,
        meProfile: { openingCrit: mine.openingCrit, stun: mine.stun, name: mine.name, boatLevel: mine.boatLevel, gunLevel: row?.gun_level || 0,
            gunneryLevel: row?.gunnery_level || 0, hullLevel: row?.hull_level || 0, ammo: fired, art: mine.art,
            sea: await equippedSeaAffinity(buyerId).catch(() => ({})), gunStats: mine.gunStats || null },
        foeProfile: { ...ship, fleet: true },
        // ── THE GUNS' OWN DATA, ON THE SIDE THAT DRAWS THEM ──────────────────────────────────────────
        // decorate() reads gunStats/gunLevel off THIS object to pick each barrel's stage sprite, and
        // they only ever existed on meProfile — so `stats` was null and gunStageFromLevel(undefined)
        // returned stage 1 for every gun on both ships, every fight. Twelve levels into a barrel and
        // the fight drew the same iron pipe as a fresh one.
        me: { gunStats: mine.gunStats || null, gunLevel: row?.gun_level || 0,
            name: mine.name, art: mine.art, guns: mine.guns, hp: mine.hp, ammo: mine.ammo.id, level: mine.boatLevel,
            // Your own hull's deck line, so your hero stands on the boat rather than hovering over it, and the
            // battery it carries — one drawn cannon per gun you actually own.
            deck: boatDeck(myTier),
            ports: portsWithSaved(savedPorts, `boat:${myTier}`, boatDeck(myTier), mine.guns),
            rider: me?.avatar_sprite_url || null,
            riderFlip: me?.avatar_sprite_flip === true,
            pet: crew[buyerId] || null },
        foe: { gunLevel: Math.max(0, (ship?.rank || 1) * 2),   // fleet ships have no rows either; rank implies it
            name: foe.name, cls: ship.cls, art: fleetArt(ship), guns: foe.guns, hp: foe.hp, ammo: foe.ammo.id,
            boss: Boolean(ship.boss), flavor: ship.flavor, mirror: false, deck: fleetDeckOf(ship),
            ports: portsWithSaved(savedPorts, ship.art, fleetDeckOf(ship), foe.guns),
            // Their captain on deck, mirrored by the scene so they face your ship.
            rider: fleetCaptain(ship), riderFlip: false, pet: null },
    };
    const state = initBattleState(mine, foe);
    state.theirNext = planFoeRound(state, mine, foe);
    await saveBattle(buyerId, state, meta);

    await trackActivity(buyerId, "ship_battle", { rank: want, ship: ship.name, ammo: fired, first }).catch(() => {});
    await bumpQuestProgress(buyerId, "ship_battle", 1).catch(() => {});

    return { ok: true, battle: { ...(await battleView(state, meta, { row })), events: [], over: false }, ...(await getSailingState(buyerId)) };
}

// Paying out a finished FLEET battle — called once, from shipBattleVolley, after the state row is cleared.
async function finishFleetBattle(buyerId, meta, res) {
    const want = meta.rank, first = meta.first;
    const row = await readRow(buyerId);
    const depth = row?.fleet_depth || 0;
    const reward = res.win ? fleetReward(want, { first }) : null;
    const paid = res.win ? await payFleetReward(buyerId, reward) : [];
    await db.query(
        `UPDATE mkt_sailing
            SET fleet_depth = GREATEST(COALESCE(fleet_depth,0), $2::int),
                fleet_best = GREATEST(COALESCE(fleet_best,0), $2::int),
                fleet_wins = COALESCE(fleet_wins,0) + $3::int,
                fleet_losses = COALESCE(fleet_losses,0) + $4::int,
                updated_at = NOW()
          WHERE buyer_id = $1`,
        [buyerId, res.win && first ? want : depth, res.win ? 1 : 0, res.win ? 0 : 1]
    ).catch(() => {});
    await trackActivity(buyerId, "ship_battle_end", { rank: want, win: res.win, sunk: res.sunk, struck: Boolean(res.struck), rounds: res.state.round }).catch(() => {});
    if (res.win) {
        const depthNow = Math.max(depth, first ? want : depth);
        if (depthNow >= 1) await grantEventBadge(buyerId, "fleet_first_blood").catch(() => {});
        if (depthNow >= 5) await grantEventBadge(buyerId, "fleet_meg").catch(() => {});
        if (depthNow >= 10) await grantEventBadge(buyerId, "fleet_tithe").catch(() => {});
        if (depthNow >= MAX_FLEET_RANK) await grantEventBadge(buyerId, "fleet_admiral").catch(() => {});
        if (res.state.myHp >= res.state.myMax) await grantEventBadge(buyerId, "fleet_unscathed").catch(() => {});
    }
    return paid;
}

// ── MARKET DAY ───────────────────────────────────────────────────────────────────────────────────────────────
// "The travelling merchant restocks for you, on demand, once a day."
//
// The merchant is rolled ONCE per voyage at the moment you land (rollMerchant), and merchant_json is the latch
// that stops it rolling again. Restocking is therefore clearing the latch and rolling a fresh one — with
// force_merchant set, because a restock that produces "no merchant today" is not a restock.
//
// Once a day, claimed atomically, so a double-tap cannot produce two shelves. And only when you are ASHORE:
// the merchant is somebody you meet on the island, and conjuring one mid-crossing would make the landing —
// the whole beat the roll exists to decorate — mean nothing.
/**
 * THE TREASURE MAP, APPLIED — "your next landing meets the Gold Merchant".
 *
 * The map sets `force_merchant` and the landing spends it (rollMerchant). That is correct while you are still
 * at sea, and it is silently wrong the moment you are ASHORE: the merchant for this landing has already been
 * rolled and latched into merchant_json, so rollMerchant returns at its first guard, and the map sits in the
 * column doing nothing you can see until some later voyage. SoullessShiitake used one and said, reasonably,
 * that it glitched — from the outside a guarantee that produces no merchant and no explanation is a bug
 * whichever voyage it was quietly saved for.
 *
 * So: at sea, the flag rides to the landing as it always did. Ashore with the shelf already rolled and no dig
 * begun, the latch is cleared and re-rolled on the spot — the same move Market Day makes, for the same reason.
 * Ashore and already digging, the landing is over and the map honestly belongs to the next one.
 *
 * Returns the sentence to show the member, so the message matches what actually happened.
 */
export async function applyTreasureMap(buyerId) {
    // ⚠️ BANKS, rather than overwrites — mig460. As a boolean this threw away every map after the first, which
    // is the whole of Sunflower's report: she used three and met one merchant. The sentences below say the
    // stack, because a second map that is visibly worth something is the point of banking them.
    const bank = await db.queryOne(
        `UPDATE mkt_sailing SET force_merchant = COALESCE(force_merchant, 0) + 1 WHERE buyer_id = $1
          RETURNING force_merchant`, [buyerId]).catch(() => null);
    const marks = Number(bank?.force_merchant) || 1;
    const held = marks > 1 ? ` You are holding ${marks} marks now — one for each of your next ${marks} landings.` : "";
    const row = await readRow(buyerId);
    const ashore = row?.departed_at && row?.returns_at && !row.encounter_paused_at
        && Date.now() >= new Date(row.returns_at).getTime();
    // ⚠️ THESE TWO SENTENCES USED TO SAY THE MAP WAS STILL IN THE PACK. It is not — useConsumable spends it
    // before this function is reached, and what carries forward is the MARK it leaves, not the paper. A
    // player told "the map is in your pack" who then cannot find one reasonably concludes it was eaten.
    if (!ashore) return `The map is spent and the mark is set — the Gold Merchant will be waiting when you make landfall.${held}`;
    if (row?.dig_state) return `You have already started digging here, so the mark holds for your next landing instead.${held}`;
    // Ashore, shelf already decided: tear it up and roll again, with the map's guarantee in force.
    await db.query(`UPDATE mkt_sailing SET merchant_json = NULL, updated_at = NOW() WHERE buyer_id = $1`, [buyerId]).catch(() => {});
    await rollMerchant(buyerId).catch(() => {});
    // marks - 1: the one this landing just spent is gone, the rest are still in the bank.
    const rest = marks > 1 ? ` ${marks - 1} more ${marks === 2 ? "mark is" : "marks are"} banked for your next landings.` : "";
    return `The Gold Merchant is on the beach — go and see what's on the cart.${rest}`;
}

export async function marketDay(buyerId) {
    if (!buyerId) return { ok: false, error: "not_signed_in" };
    const row = await readRow(buyerId);
    const ashore = row?.departed_at && row?.returns_at && !row.encounter_paused_at
        && Date.now() >= new Date(row.returns_at).getTime();
    if (!ashore) return { ok: false, error: "not_ashore", ...(await getSailingState(buyerId)) };
    if (!(await claimPowerUse(buyerId, "market_day"))) return { ok: false, error: "no_market_day", ...(await getSailingState(buyerId)) };
    // ⚠️ THE GUARANTEE IS PASSED, NOT WRITTEN. This used to set force_merchant, which was free while the column
    // was a boolean and is theft now it is a count: writing it would overwrite a member's banked Treasure Maps,
    // and leaving the write in place while the roll decrements would charge them a map for a power they bought
    // with a daily use. rollMerchant's `guarantee` forces the shelf and spends nothing.
    await db.query(`UPDATE mkt_sailing SET merchant_json = NULL, updated_at = NOW() WHERE buyer_id = $1`, [buyerId]).catch(() => {});
    await rollMerchant(buyerId, 0, { guarantee: true }).catch(() => {});
    await trackActivity(buyerId, "market_day", {}).catch(() => {});
    return { ok: true, ...(await getSailingState(buyerId)) };
}

// ── THE QUARTERMASTER ────────────────────────────────────────────────────────────────────────────────────────
export async function buyAmmo(buyerId, ammoId, qty = 10) {
    const def = AMMO[String(ammoId)];
    if (!def || def.basic) return { ok: false, error: "bad_ammo", ...(await getSailingState(buyerId)) };
    const n = Math.max(1, Math.min(200, Number(qty) || 10));
    const cost = def.price * n;
    const row = await readRow(buyerId);
    if ((row?.doubloons || 0) < cost) return { ok: false, error: "not_enough_doubloons", ...(await getSailingState(buyerId)) };
    const stock = { ...ammoStock(row), [def.id]: (Number(ammoStock(row)[def.id]) || 0) + n };
    await db.query(
        `UPDATE mkt_sailing SET doubloons = COALESCE(doubloons,0) - $2, ammo = $3::jsonb, updated_at = NOW()
          WHERE buyer_id = $1 AND COALESCE(doubloons,0) >= $2`,
        [buyerId, cost, JSON.stringify(stock)]
    ).catch(() => {});
    await trackActivity(buyerId, "buy_ammo", { ammo: def.id, n, cost }).catch(() => {});
    return { ok: true, ...(await getSailingState(buyerId)) };
}

// ── THE PRIZE LOCKER ─────────────────────────────────────────────────────────────────────────────────────────
// Doubloons only ever bought the three combat tracks and ammo, which made them a closed loop: you fought to
// buy the things that make you fight. Nothing outside sailing ever wanted them, so a full purse was just a
// number on a panel once the tracks were maxed.
//
// These two sinks were chosen because each fills a hole that actually exists rather than inventing a want:
//
//   CHESTS — level-up chests were cut to the cadence the Rewards Track advertises (a Gold Chest every tenth
//   level, see chests.js), which was the honest number but left a real gap where a dependable chest source
//   used to be. This refills it with something EARNED BY PLAYING rather than by levelling, and plunder buying
//   plunder is the one thing a pirate's purse should obviously do.
//
//   ENCHANT SCROLLS — permanently add an element to a piece of gear, and until now they dropped ONLY from
//   chests. So the item that feeds the elemental affinity system (and the gear markers members just asked
//   for) was the one thing nobody could deliberately go and get. This is the first route to one that is a
//   decision rather than luck, and it ties ship combat to gear progression — the cross-system link the
//   currency was missing.
//
// Priced off what a battle actually pays: roughly a dozen doubloons a win, so an Iron chest is two or three
// fights, a Gold chest most of a week, and a scroll is a genuine save-up.
// NOT CHESTS. A chest already falls out of the boss, the delves, the mine, the sea, the dailies and the wheel
// — selling one here is a shortcut to something the game hands you anyway, and it would make the shop a
// vending machine rather than a reason to sail.
//
// Every line below is a REAL ORPHAN: an item that exists, does something worth wanting, and has no route you
// can choose. All five drop only out of a chest — a random roll inside a random drop — so until now you could
// not decide to go and get one no matter how well you played. That is the gap this fills.
//
// Deliberately NOT stocked: the forty-five `source: "admin"` items. Those are the real-world store perks —
// credit tokens, snack tokens, line-cutter, box breaks, grading — and letting anybody convert game currency
// into real store credit is not a design decision, it is a hole in the till.
//
// ⚠️ AND THE SAME RULE REACHES TWO ITEMS THAT ARE STOCKED. The Elixir and the Sands do not LOOK like store
// perks, but a charged item IS one — the charge is what you take to the counter — so an item that recharges or
// un-cools one is a re-redemption token for real merchandise. Priced at 65 and 45 they were the admin hole
// through a side door, and cheaper than a scroll. They are five figures now: reachable in principle, so the
// shop is honest about them existing, and never an accident. Anything added here that touches `charged`,
// `charges` or a cooldown on a charged item belongs in this bracket — check before you price it.
//
// `icon` is the FALLBACK only. Every one of these has a painted sprite in mkt_consumable_sprite and the shelf
// draws that; the glyph is what shows if a sprite is ever missing, so no card is ever a nameplate with a hole
// above it.
export const LOCKER = {
    scroll_enchant: { id: "scroll_enchant", kind: "consumable", consumable: "forge_enchant_scroll", name: "Enchantment Scroll", price: 1000, icon: "GiScrollUnfurled",
        blurb: "Permanently adds an element of your choice to a piece of gear. Chest-only until now." },
    scroll_ancient: { id: "scroll_ancient", kind: "consumable", consumable: "scroll_ancient", name: "Ancient Codex", price: 500, icon: "GiSpellBook",
        blurb: "2,000 XP on the spot. The only one in the game you can walk up and buy." },
    // 150 -> 1000. Luke: "bottled fury should be 1k." It was the cheapest thing on the counter and the most
    // valuable: 6,500 GOLD in the shop, against the Ancient Codex's 5,000 — which sits here at 500. At 150 a
    // doubloon bought forty-three gold of triple strike damage while every other row bought about ten, so the
    // voyage's whole payout was worth more spent here than anywhere else in the game.
    pot_fury: { id: "pot_fury", kind: "consumable", consumable: "pot_fury", name: "Bottled Fury", price: 1000, icon: "GiPotionBall",
        blurb: "Triple your daily strike damage for six hours. Save it for a boss you mean to hurt." },
    elixir_renewal: { id: "elixir_renewal", kind: "consumable", consumable: "elixir_renewal", name: "Elixir of Renewal", price: 5000, icon: "GiHealthPotion",
        blurb: "Fully recharges an in-store perk you thought was spent. Real merchandise — priced like it." },
    sands_of_time: { id: "sands_of_time", kind: "consumable", consumable: "sands_of_time", name: "Sands of Time", price: 5000, icon: "GiSandsOfTime",
        blurb: "Use an in-store perk again today instead of waiting out its cooldown. Real merchandise." },
};
export const LOCKER_LIST = Object.values(LOCKER);
// What The Full Manifest may NOT pull off the shelf. Both of these recharge or un-cool a charged item, and a
// charge is a real-merchandise redemption at the counter — the two lines the shop deliberately prices at five
// thousand doubloons. Anything added to LOCKER that touches `charged`, `charges` or a cooldown belongs here.
export const MANIFEST_EXCLUDED = new Set(["elixir_renewal", "sands_of_time"]);

// What repelling one raid is worth now lives in fleet.js as defenceReward(), beside the table it takes its
// share of. The flat DEFENCE_DOUBLOONS = 12 that used to sit here is gone: a single number could not scale
// with who attacked you, and the screen was rendering the row's `gold` column anyway, so what the member
// actually read was "+0".

// -- COLLECTION PIECES, FOR DOUBLOONS -------------------------------------------------------------------------
// The non-combat sets pay for being OWNED, and most of their pieces only come out of chests — so a set you are
// two pieces short of is a set you can only wait for. A flat price and a list of what you are missing turns
// that into something you can go and do. Priced high on purpose: 1,000 doubloons is many sinkings, so it is
// what you save for rather than how you fill a set.
export const PIECE_PRICE = 1000;

/** Every collection piece you do NOT own, priced. */
// ── THE MANIFEST ─────────────────────────────────────────────────────────────────────────────────────────────
// You buy a SET, not a piece.
//
// It listed all forty-odd unowned pieces as one flat scroll of identical thousand-doubloon cards, which asked
// the wrong question twice over. First, it is forty cards to read before you can decide anything. Second, and
// worse, picking WHICH piece is not a decision anyone has information to make: the pieces inside a set are
// interchangeable until the set is finished, and the only thing that pays out is finishing it.
//
// So the shelf is one card per unfinished set, showing how far along you are, and the quartermaster picks
// which piece comes out of the crate. That turns a list into a progress bar you can push, and it makes the
// purchase legible without a word of explanation: you can see what you are two pieces short of.
export async function pieceShop(buyerId) {
    const owned = new Set(await getOwnedPieceIds(buyerId).catch(() => []));
    // Pieces with painted art live in mkt_item_sprite alongside gear (see scripts/gen-piece-sprites); the ones
    // without keep their glyph. Cached five minutes in the sprite module, so this costs nothing per open.
    const sprites = await itemSpriteMap().catch(() => ({}));
    const sets = new Map();
    for (const p of COLLECTION_PIECES) {
        if (!sets.has(p.set)) sets.set(p.set, []);
        sets.get(p.set).push(p);
    }
    return [...sets.entries()]
        .map(([setId, pieces]) => {
            const def = ITEM_SETS.find((x) => x.id === setId);
            const have = pieces.filter((p) => owned.has(p.id)).length;
            return {
                id: setId,
                name: def?.name || setId,
                feature: def?.feature || null,
                have, total: pieces.length,
                done: have >= pieces.length,
                price: PIECE_PRICE,
                // What FINISHING it pays, in the set's own words. The card is a progress bar, and a progress
                // bar with no stated prize is just a chore — this is the reason to push it.
                capstone: def?.capstone?.desc || null,
                // Every piece, in order, owned or not — the card draws them as a row of slots, which is the
                // whole explanation of what buying does. A silhouette you do not have yet is a better
                // description of a collection than any sentence about one.
                pieces: pieces.map((p) => ({ id: p.id, name: p.name, icon: p.icon, rarity: p.rarity,
                                             art: sprites[p.id] || null, owned: owned.has(p.id) })),
            };
        })
        // Closest to finished first: the set you are one piece short of is the one you came here for.
        .sort((a, b) => Number(a.done) - Number(b.done)
            || (b.have / b.total) - (a.have / a.total)
            || a.name.localeCompare(b.name));
}

// Buy the next piece of a SET. Which piece is the quartermaster's business, not yours.
export async function buyPiece(buyerId, setId) {
    // NOT GATED. The under-construction gate covers the FLEET LADDER — the thing still being built. This is
    // the doubloon economy, and doubloons come off encounters, which every member fights. Gating it would mint
    // a currency with nowhere to spend it.
    const inSet = COLLECTION_PIECES.filter((p) => p.set === String(setId));
    if (!inSet.length) return { ok: false, error: "bad_item", ...(await getSailingState(buyerId)) };
    const owned = new Set(await getOwnedPieceIds(buyerId).catch(() => []));
    const pool = inSet.filter((p) => !owned.has(p.id));
    if (!pool.length) return { ok: false, error: "already_owned", ...(await getSailingState(buyerId)) };

    // Charge first and conditionally — neon() has no transactions, so the guard lives inside the UPDATE.
    const paid = await db.queryOne(
        `UPDATE mkt_sailing SET doubloons = COALESCE(doubloons,0) - $2, updated_at = NOW()
          WHERE buyer_id = $1 AND COALESCE(doubloons,0) >= $2 RETURNING doubloons`,
        [buyerId, PIECE_PRICE]
    ).catch(() => null);
    if (!paid) return { ok: false, error: "not_enough_doubloons", ...(await getSailingState(buyerId)) };

    // PICKED AFTER THE CHARGE, and re-read rather than reused: two crates opened at once would otherwise both
    // roll against the same stale `owned` set and could hand out the same piece twice for two thousand.
    const fresh = new Set(await getOwnedPieceIds(buyerId).catch(() => []));
    const live = inSet.filter((p) => !fresh.has(p.id));
    const def = (live.length ? live : pool)[randInt(live.length || pool.length)];
    await grantPiece(buyerId, def.id, "doubloon_shop").catch(() => {});
    await trackActivity(buyerId, "buy_piece", { id: def.id, set: setId, cost: PIECE_PRICE, currency: "doubloons" }).catch(() => {});

    const setDef = ITEM_SETS.find((x) => x.id === String(setId));
    const nowHave = inSet.filter((p) => fresh.has(p.id) || p.id === def.id).length;
    return {
        ok: true,
        // Everything the reveal needs in one payload — including whether that was the last one, because
        // finishing a set is the entire point of the shelf and it should not read like any other purchase.
        bought: {
            id: def.id, name: def.name, rarity: def.rarity, icon: def.icon, flavor: def.flavor || null,
            art: await itemSpriteFor(def.id).catch(() => null),
            set: setId, setName: setDef?.name || setId,
            have: nowHave, total: inSet.length, completed: nowHave >= inSet.length,
            capstone: nowHave >= inSet.length ? (setDef?.capstone?.desc || null) : null,
        },
        ...(await getSailingState(buyerId)),
    };
}

// -- THE GAMBLE -------------------------------------------------------------------------------------------
// A cheap roll on a chest, weighted hard to the bottom. The point is not the expected value, it is finding out
// what you got — which is why the client makes an occasion of the reveal. Four tiers only: everything above
// mythic belongs to bosses and the Forge, and a 250-doubloon lever must never be the best road to it.
export const GAMBLE_PRICE = 250;
export const GAMBLE_TABLE = [
    { tier: "wooden", w: 56 },
    { tier: "iron", w: 27 },
    { tier: "gold", w: 13 },
    { tier: "mythic", w: 4 },
];

export async function gambleChest(buyerId) {
    const paid = await db.queryOne(
        `UPDATE mkt_sailing SET doubloons = COALESCE(doubloons,0) - $2, updated_at = NOW()
          WHERE buyer_id = $1 AND COALESCE(doubloons,0) >= $2 RETURNING doubloons`,
        [buyerId, GAMBLE_PRICE]
    ).catch(() => null);
    if (!paid) return { ok: false, error: "not_enough_doubloons", ...(await getSailingState(buyerId)) };
    const pick = pickWeighted(GAMBLE_TABLE);
    await addChests(buyerId, { [pick.tier]: 1 }, { source: "doubloon_gamble" }).catch(() => {});
    await trackActivity(buyerId, "gamble_chest", { tier: pick.tier, cost: GAMBLE_PRICE }).catch(() => {});
    const art = await getChestArt().catch(() => ({}));
    return {
        ok: true,
        // Everything the reveal needs in one payload, so the modal never goes back for the picture.
        won: {
            tier: pick.tier,
            label: CHEST_TIERS[pick.tier]?.label || pick.tier,
            color: CHEST_TIERS[pick.tier]?.color || "#ffd75e",
            image: art[pick.tier] || null,
        },
        ...(await getSailingState(buyerId)),
    };
}

/** Buy one thing out of the prize locker with doubloons. */
export async function buyLocker(buyerId, id) {
    const def = LOCKER[String(id)];
    if (!def) return { ok: false, error: "bad_item", ...(await getSailingState(buyerId)) };
    // Charge FIRST and conditionally, so two taps on a slow connection cannot buy two chests for one purse.
    // neon() has no transactions, so the guard has to live in the UPDATE itself rather than around it.
    const paid = await db.queryOne(
        `UPDATE mkt_sailing SET doubloons = COALESCE(doubloons,0) - $2, updated_at = NOW()
          WHERE buyer_id = $1 AND COALESCE(doubloons,0) >= $2 RETURNING doubloons`,
        [buyerId, def.price]
    ).catch(() => null);
    if (!paid) return { ok: false, error: "not_enough_doubloons", ...(await getSailingState(buyerId)) };
    // Granted after the charge landed, using the same table the rest of the game reads rather than bespoke SQL.
    await db.query(
        `INSERT INTO mkt_user_consumable (buyer_id, consumable_id, count) VALUES ($1, $2, 1)
         ON CONFLICT (buyer_id, consumable_id) DO UPDATE SET count = mkt_user_consumable.count + 1`,
        [buyerId, def.consumable]
    ).catch(() => {});
    await trackActivity(buyerId, "buy_locker", { id: def.id, cost: def.price }).catch(() => {});
    return { ok: true, bought: def.name, ...(await getSailingState(buyerId)) };
}

/**
 * A RECIPE OFF THE QUARTERMASTER, for doubloons. Same purchase the Armoury sells for laurels.
 *
 * Which one you get is a roll, weighted hard toward the bottom of the book — you are buying a page, not
 * choosing one. What you see is the ordinary recipe-found card, because the grant goes through the same
 * pending-reveal path everything else uses; nothing here has to know how to celebrate.
 *
 * CHECKED BEFORE CHARGED. A member who already knows every recipe is refused with their purse intact rather
 * than paid back afterwards — neon() has no transactions, so a charge-then-refund has a window where a crash
 * keeps the money.
 */
export async function buyRecipe(buyerId) {
    const { hasUnknownRecipe, grantBoughtRecipe, RECIPE_PRICE_DOUBLOONS } = await import("@/lib/marketplace/cooking.js");
    if (!(await hasUnknownRecipe(buyerId, "shop"))) {
        return { ok: false, error: "knows_them_all", ...(await getSailingState(buyerId)) };
    }
    const paid = await db.queryOne(
        `UPDATE mkt_sailing SET doubloons = COALESCE(doubloons,0) - $2, updated_at = NOW()
          WHERE buyer_id = $1 AND COALESCE(doubloons,0) >= $2 RETURNING doubloons`,
        [buyerId, RECIPE_PRICE_DOUBLOONS]
    ).catch(() => null);
    if (!paid) return { ok: false, error: "not_enough_doubloons", ...(await getSailingState(buyerId)) };

    const got = await grantBoughtRecipe(buyerId).catch(() => null);
    if (!got) {
        // The only way here is a race with another source teaching them the last one. Put it back.
        await db.query(`UPDATE mkt_sailing SET doubloons = COALESCE(doubloons,0) + $2 WHERE buyer_id = $1`, [buyerId, RECIPE_PRICE_DOUBLOONS]).catch(() => {});
        return { ok: false, error: "knows_them_all", ...(await getSailingState(buyerId)) };
    }
    await trackActivity(buyerId, "buy_recipe", { currency: "doubloons", cost: RECIPE_PRICE_DOUBLOONS, recipe: got.id }).catch(() => {});
    return { ok: true, bought: got.name, ...(await getSailingState(buyerId)) };
}

// What is in the racks for the next battle. Loading a type you have none of is refused here rather than
// silently swapped at fire time, so the loadout screen never lies about what you are about to shoot.
export async function setLoadout(buyerId, ammoId) {
    const def = AMMO[String(ammoId)];
    if (!def) return { ok: false, error: "bad_ammo", ...(await getSailingState(buyerId)) };
    const row = await readRow(buyerId);
    if (!def.basic && ammoCount(row, def.id) <= 0) return { ok: false, error: "no_stock", ...(await getSailingState(buyerId)) };
    await db.query(`INSERT INTO mkt_sailing (buyer_id) VALUES ($1) ON CONFLICT (buyer_id) DO NOTHING`, [buyerId]).catch(() => {});
    await db.query(`UPDATE mkt_sailing SET loadout = $2, updated_at = NOW() WHERE buyer_id = $1`, [buyerId, def.id]).catch(() => {});
    return { ok: true, ...(await getSailingState(buyerId)) };
}

// ── THE GUN DECK, FOR THE YARD ───────────────────────────────────────────────────────────────────────────────
// One entry per barrel you actually own, each carrying its three tracks priced and described, plus where the
// gun sits on the drawn hull so the yard can put the card ON the cannon rather than in a list beside it.
export async function gunDeckView(buyerId, row) {
    const r = row || (await readRow(buyerId));
    const boatLevel = boatLevelFromUpgrades(r?.speed_level || 0, r?.luck_level || 0, r?.rarity_level || 0, r?.find_level || 0, r?.raid_level || 0);
    const n = gunsFor(r?.gun_level || 0);
    const stats = await gunStatsFor(buyerId);
    const tier = boatTier(boatLevel);
    const saved = await getSavedPorts().catch(() => ({}));
    const ports = portsWithSaved(saved, `boat:${tier}`, boatDeck(tier), n);
    return {
        art: boatArt(boatLevel),
        deck: boatDeck(tier),
        doubloons: r?.doubloons || 0,
        guns: Array.from({ length: n }, (_, i) => {
            const lv = stats[i] || { hp: 0, dmg: 0, acc: 0 };
            return {
                index: i,
                port: ports[i] || { x: 0.5, y: 0.5 },
                hits: gunHpFor(lv.hp),
                // The barrel's own portrait, which changes every four levels you put into it.
                art: gunArt(lv),
                stage: gunStage(lv),
                spent: (lv.hp || 0) + (lv.dmg || 0) + (lv.acc || 0),
                // AMMUNITION IS THE GUN DECK NOW. A barrel's mark decides what it can load; the part you aim
                // at decides which of those it loads. Four more levels is a new round, which is the reason to
                // pour them into ONE gun rather than spread them.
                ammo: gunAmmoUnlocked(lv).map((id) => {
                    const a = ammoById(id);
                    return { id, name: a.name, icon: a.icon, blurb: a.blurb };
                }),
                nextAmmo: (() => {
                    const st = gunStage(lv);
                    if (st >= GUN_ART_STAGES) return null;
                    const id = GUN_MARK_AMMO[st];
                    const a = id ? ammoById(id) : null;
                    const spent = (lv.hp || 0) + (lv.dmg || 0) + (lv.acc || 0);
                    return a ? { id, name: a.name, blurb: a.blurb, inLevels: (st * 4) - spent } : null;
                })(),
                tracks: Object.values(GUN_TRACKS).map((t) => {
                    const level = lv[t.key] || 0;
                    return {
                        key: t.key, name: t.name, icon: t.icon, desc: t.desc,
                        level, max: t.max, maxed: level >= t.max,
                        cost: level >= t.max ? null : gunUpgradeCost(level),
                        effect: t.effect(level),
                        next: level >= t.max ? null : t.effect(level + 1),
                    };
                }),
            };
        }),
    };
}

// Buy one level of one track on ONE gun.
export async function upgradeGun(buyerId, gunIndex, track) {
    const def = GUN_TRACKS[String(track)];
    const idx = Math.floor(Number(gunIndex));
    if (!def || !Number.isFinite(idx) || idx < 0) return { ok: false, error: "bad_upgrade", ...(await getSailingState(buyerId)) };
    const row = await readRow(buyerId);
    // You cannot put iron into a barrel you have not bought — the Cannons track decides how many exist.
    if (idx >= gunsFor(row?.gun_level || 0)) return { ok: false, error: "no_such_gun", ...(await getSailingState(buyerId)) };

    const stats = await gunStatsFor(buyerId);
    const level = (stats[idx] || {})[def.key] || 0;
    if (level >= def.max) return { ok: false, error: "maxed", ...(await getSailingState(buyerId)) };
    const cost = gunUpgradeCost(level);

    const paid = await db.queryOne(
        `UPDATE mkt_sailing SET doubloons = COALESCE(doubloons,0) - $2, updated_at = NOW()
          WHERE buyer_id = $1 AND COALESCE(doubloons,0) >= $2 RETURNING doubloons`,
        [buyerId, cost]
    ).catch(() => null);
    if (!paid) return { ok: false, error: "not_enough_doubloons", ...(await getSailingState(buyerId)) };

    const col = `${def.key}_level`;
    await db.query(
        `INSERT INTO mkt_sailing_gun (buyer_id, gun_index, ${col}) VALUES ($1, $2, 1)
         ON CONFLICT (buyer_id, gun_index) DO UPDATE SET ${col} = mkt_sailing_gun.${col} + 1, updated_at = NOW()`,
        [buyerId, idx]
    ).catch(() => {});
    await trackActivity(buyerId, "buy_upgrade", { track: `gun_${def.key}`, gun: idx, level: level + 1, cost, currency: "doubloons" }).catch(() => {});
    return { ok: true, ...(await getSailingState(buyerId)) };
}

export async function upgradeCombat(buyerId, track) {
    const def = COMBAT_TRACKS[String(track)];
    if (!def) return { ok: false, error: "bad_upgrade", ...(await getSailingState(buyerId)) };
    const row = await readRow(buyerId);
    const level = row?.[def.col] || 0;
    if (level >= def.max) return { ok: false, error: "maxed", ...(await getSailingState(buyerId)) };
    const cost = combatUpgradeCost(level);
    const paid = await db.queryOne(
        `UPDATE mkt_sailing SET doubloons = COALESCE(doubloons,0) - $2, ${def.col} = ${def.col} + 1, updated_at = NOW()
          WHERE buyer_id = $1 AND COALESCE(doubloons,0) >= $2 RETURNING doubloons`,
        [buyerId, cost]
    ).catch(() => null);
    if (!paid) return { ok: false, error: "not_enough_doubloons", ...(await getSailingState(buyerId)) };
    await trackActivity(buyerId, "buy_upgrade", { track: `ship_${def.key}`, level: level + 1, cost, currency: "doubloons" }).catch(() => {});
    return { ok: true, ...(await getSailingState(buyerId)) };
}

export async function resetRaid(buyerId) {
    const row = await readRow(buyerId);
    const myLevel = boatLevelFromUpgrades(row?.speed_level || 0, row?.luck_level || 0, row?.rarity_level || 0, row?.find_level || 0, row?.raid_level || 0);
    const { bonusRaids } = await equippedRaidExtras(buyerId);
    if (raidsUsedToday(row) < raidsPerDay(myLevel, bonusRaids)) return { ok: false, error: "not_used", ...(await getSailingState(buyerId)) }; // still have raids left
    const resetsToday = row?.raid_reset_is_today ? (row?.raid_resets || 0) : 0;
    const cost = raidResetCost(resetsToday);
    if (cost > 0) {
        const paid = await db.queryOne(`UPDATE mkt_buyer SET gold = gold - $2, updated_at = NOW() WHERE id = $1 AND gold >= $2 RETURNING gold`, [buyerId, cost]).catch(() => null);
        if (!paid) return { ok: false, error: "not_enough_gold", ...(await getSailingState(buyerId)) };
        await logCoin(buyerId, -cost, "cooldown_skip", { meta: { kind: "raid_reset" }, balanceAfter: paid.gold }).catch(() => {});
    }
    await trackActivity(buyerId, "cooldown_skip", { kind: "raid_reset", cost }).catch(() => {});
    await db.query(
        `UPDATE mkt_sailing
            SET raid_count = GREATEST(0, raid_count - 1),
                raid_resets = CASE WHEN raid_reset_day = (NOW() AT TIME ZONE 'America/Chicago')::date THEN raid_resets + 1 ELSE 1 END,
                raid_reset_day = (NOW() AT TIME ZONE 'America/Chicago')::date,
                updated_at = NOW()
          WHERE buyer_id = $1`,
        [buyerId]
    ).catch(() => {});
    return { ok: true, raidReset: true, spent: cost, ...(await getSailingState(buyerId)) };
}

// ── Gold Merchant actions ──────────────────────────────────────────────────────────────────────────────
// The coin-catch minigame result. `collected` = gold caught (clamped [floor, ceil]); `perfect` = the client's
// flawless flag (caught EVERY coin AND never took a hit). Perfect earns the "Coin Virtuoso" badge and a 10%
// shot at the exclusive elephant pet. Paid + resolved ONCE (atomic guard on minigamePlayed). Owner-gated, so
// the client-reported score/perfect are trusted for now.
export async function merchantMinigame(buyerId, collected, perfectFlag) {
    const row = await readRow(buyerId);
    const m = row?.merchant_json;
    if (!m || m.none) return { ok: false, error: "no_merchant", ...(await getSailingState(buyerId)) };
    // Bounty boosts merchant payout too — and so does the Grove's sextant, which is this map's "sea fortune".
    const bounty = seaEffects(await equippedSeaAffinity(buyerId)).goldBonus
        + (await groveToolPct(buyerId, "sextant").catch(() => 0)) / 100;
    const base = Math.max(MERCHANT_GOLD_FLOOR, Math.min(MERCHANT_GOLD_CEIL, Math.round(Number(collected) || 0)));
    const gold = mint(Math.round(base * (1 + bounty)), "merchant_minigame");
    const perfect = Boolean(perfectFlag);
    // The pet is NOT tied to the minigame anymore (it unlocks on the 10th encounter, in rollMerchant). A perfect
    // run just earns the badge + the gold. Preserve any petGranted flag the offer already carries (10th meeting).
    const won = await db.queryOne(
        `UPDATE mkt_sailing
            SET merchant_json = merchant_json || jsonb_build_object('minigamePlayed', TRUE, 'goldWon', $2::int, 'perfect', $3::boolean),
                updated_at = NOW()
          WHERE buyer_id = $1 AND merchant_json IS NOT NULL AND (merchant_json->>'minigamePlayed')::boolean IS NOT TRUE
          RETURNING buyer_id`,
        [buyerId, gold, perfect]
    ).catch(() => null);
    if (!won) return { ok: false, error: "already_played", ...(await getSailingState(buyerId)) };
    await db.query(`UPDATE mkt_buyer SET gold = gold + $2, updated_at = NOW() WHERE id = $1`, [buyerId, gold]).catch(() => {});
    await logCoin(buyerId, gold, "merchant_minigame", { meta: { perfect } }).catch(() => {});
    if (perfect) await grantEventBadge(buyerId, "merchant_perfect").catch(() => {}); // "Coin Virtuoso"
    await trackActivity(buyerId, "sail_merchant", { gold, perfect }).catch(() => {});
    return { ok: true, goldWon: gold, perfect, ...(await getSailingState(buyerId)) };
}

// ── WHAT YOU HAVE ALREADY BOUGHT FROM HIM TODAY ──────────────────────────────────────────────────────────────
// Day-stamped and cleared lazily on read, exactly like every other daily budget here (pettings, ratings,
// raids, waves): no cron, no midnight job, and a stale stamp resets itself the first time anyone looks.
const SDAY = "(NOW() AT TIME ZONE 'America/Chicago')::date";
// What the ROW says you have bought today, without another query. Trusts the SQL-computed day flag rather
// than comparing a Postgres DATE to a JS Date, which reads as yesterday on a UTC server.
function merchantBoughtSet(row) {
    if (!row || row.merchant_buys_are_today !== true) return new Set();
    const raw = row.merchant_bought;
    const list = typeof raw === "string" ? JSON.parse(raw || "[]") : (raw || []);
    return new Set(Array.isArray(list) ? list : []);
}
async function merchantBoughtToday(buyerId) {
    const r = await db
        .queryOne(
            `UPDATE mkt_sailing
                SET merchant_bought = CASE WHEN merchant_buy_day = ${SDAY} THEN merchant_bought ELSE '[]'::jsonb END,
                    merchant_buy_day = ${SDAY}
              WHERE buyer_id = $1
              RETURNING merchant_bought`,
            [buyerId]
        )
        .catch(() => null);
    const raw = r?.merchant_bought;
    const list = typeof raw === "string" ? JSON.parse(raw || "[]") : (raw || []);
    return new Set(Array.isArray(list) ? list : []);
}

// Buy one of the merchant's discounted exclusive consumables. Price comes from the STOCK TABLE (never the
// client, and never the number frozen into his rolled offer) so it can't be spoofed or go stale.
//
// ONE OF EACH PER DAY. He is two-thirds off precisely because meeting him is rare, and those two facts were
// fighting: one lucky landing let you buy the same discounted ware until your gold ran out, which turns a rare
// event into a vending machine. The limit is per ITEM, not per visit — his three wares are still three
// purchases, you just cannot stand there buying the same Tome eleven times.
export async function merchantBuy(buyerId, itemId) {
    const row = await readRow(buyerId);
    const m = row?.merchant_json;
    if (!m || m.none) return { ok: false, error: "no_merchant", ...(await getSailingState(buyerId)) };
    const item = (m.shop || []).find((s) => s.id === itemId);
    if (!item) return { ok: false, error: "not_stocked", ...(await getSailingState(buyerId)) };
    const bought = await merchantBoughtToday(buyerId);
    if (bought.has(itemId)) return { ok: false, error: "already_bought_today", ...(await getSailingState(buyerId)) };
    const price = warePrice(item.id) ?? item.price;
    // Claim the day's slot for this ware BEFORE taking the gold, guarded on the item not already being in the
    // list — two taps racing each other can't both get through, and a refund is easier than an un-grant.
    const claimed = await db
        .queryOne(
            `UPDATE mkt_sailing SET merchant_bought = merchant_bought || to_jsonb($2::text)
              WHERE buyer_id = $1 AND merchant_buy_day = ${SDAY} AND NOT (merchant_bought ? $2::text)
              RETURNING buyer_id`,
            [buyerId, itemId]
        )
        .catch(() => null);
    if (!claimed) return { ok: false, error: "already_bought_today", ...(await getSailingState(buyerId)) };
    const paid = await db.queryOne(`UPDATE mkt_buyer SET gold = gold - $2 WHERE id = $1 AND gold >= $2 RETURNING gold`, [buyerId, price]).catch(() => null);
    if (!paid) {
        // Couldn't afford it — hand the day's slot back rather than charging them a purchase they never made.
        await db.query(`UPDATE mkt_sailing SET merchant_bought = merchant_bought - $2::text WHERE buyer_id = $1`, [buyerId, itemId]).catch(() => {});
        return { ok: false, error: "not_enough_gold", ...(await getSailingState(buyerId)) };
    }
    await logCoin(buyerId, -price, "merchant_buy", { meta: { name: item.name }, balanceAfter: paid.gold }).catch(() => {});
    await grantConsumable(buyerId, itemId, 1).catch(() => {});
    await trackActivity(buyerId, "sail_merchant_buy", { name: item.name, cost: price }).catch(() => {});
    return { ok: true, bought: { id: item.id, name: item.name, emoji: item.emoji }, ...(await getSailingState(buyerId)) };
}

// Once-a-day favorable winds: shave an hour off the remaining voyage (clamped so it can only reach "arrived",
// never overshoot). Atomic — the WHERE enforces once-per-store-day and that a voyage is actually in progress.
export async function favorableWind(buyerId) {
    const preRow = await readRow(buyerId).catch(() => null);
    const remainingMs = preRow?.returns_at ? new Date(preRow.returns_at).getTime() - Date.now() : 0;
    const shavedMinutes = Math.round(Math.min(Math.max(0, remainingMs), 60 * 60 * 1000) / 60000);
    const updated = await db.queryOne(
        `UPDATE mkt_sailing
            SET returns_at = GREATEST(NOW(), returns_at - interval '1 hour'),
                wind_day = (NOW() AT TIME ZONE 'America/Chicago')::date, updated_at = NOW()
          WHERE buyer_id = $1 AND dig_state IS NULL
            AND returns_at IS NOT NULL AND returns_at > NOW()
            AND wind_day IS DISTINCT FROM (NOW() AT TIME ZONE 'America/Chicago')::date
          RETURNING returns_at`,
        [buyerId]
    ).catch(() => null);
    if (!updated) return { ok: false, error: "unavailable", ...(await getSailingState(buyerId)) };
    await trackActivity(buyerId, "cooldown_skip", { kind: "favorable_wind" }).catch(() => {});
    // Milestone perk (Trade-Wind Schooner): chance the tailwind ISN'T consumed — clear wind_day so it's free again.
    const save = boatPerks(decorate(await readRow(buyerId)).level).windSave;
    let windRefunded = false;
    if (save > 0 && Math.random() < save) {
        await db.query(`UPDATE mkt_sailing SET wind_day = NULL WHERE buyer_id = $1`, [buyerId]).catch(() => {});
        windRefunded = true;
    }
    return { ok: true, windRefunded, shavedMinutes, ...(await getSailingState(buyerId)) };
}

// Paid re-use of the tailwind once the free daily one is spent: charge gold, then shave another hour off the
// remaining voyage. Free while WIND_RECHARGE_COST is 0 (testing). Only valid mid-voyage.
export async function rechargeWind(buyerId) {
    const row = await readRow(buyerId);
    const state = decorate(row);
    if (state.status !== "sailing") return { ok: false, error: "not_sailing", ...(await getSailingState(buyerId)) };
    const returnsAt = row?.returns_at ? new Date(row.returns_at).getTime() : 0;
    const remainingMs = returnsAt - Date.now();
    // Nothing meaningful left to shave → DON'T charge (guards the "took my gold, did nothing" case).
    if (remainingMs <= 90 * 1000) return { ok: false, error: "almost_there", ...(await getSailingState(buyerId)) };
    const cost = windRechargeCost(row?.wind_recharges || 0); // escalates: each extra tailwind this voyage costs double

    // BUYING A TAILWIND HAS NEVER WORKED. The affordability check read `state.gold`, and `state` is
    // decorate(row) over a mkt_sailing row — gold lives on mkt_buyer and decorate has never set it. So the
    // value was always `undefined`, `(undefined || 0)` was always 0, `0 < cost` was always true, and every
    // player who tried to catch an extra tailwind was told they were broke no matter what they held. Reported
    // in Den chat by Teegs ("it tells me I don't have enough gold but I in fact have plenty").
    //
    // The spend is also the guarded atomic UPDATE every other purchase in this file already uses. The old one
    // was `GREATEST(0, gold - cost)` with no `gold >= cost` in the WHERE — which clamps at zero instead of
    // refusing, so once the check above was fixed a double-tap could still have shaved two hours for the price
    // of one. Charge first, then shave; refund if the shave turns out to be impossible.
    let paid = null;
    if (cost > 0) {
        paid = await db.queryOne(
            `UPDATE mkt_buyer SET gold = gold - $2 WHERE id = $1 AND gold >= $2 RETURNING gold`,
            [buyerId, cost]
        ).catch(() => null);
        if (!paid) return { ok: false, error: "not_enough_gold", ...(await getSailingState(buyerId)) };
    }

    // Shave up to an hour, but never more than what's left — so it ALWAYS produces a real, visible jump.
    const shaveMs = Math.min(remainingMs, 60 * 60 * 1000);
    const updated = await db.queryOne(
        `UPDATE mkt_sailing
            SET returns_at = returns_at - ($2 || ' milliseconds')::interval, wind_recharges = COALESCE(wind_recharges, 0) + 1, updated_at = NOW()
          WHERE buyer_id = $1 AND dig_state IS NULL AND returns_at IS NOT NULL AND returns_at > NOW()
          RETURNING returns_at`,
        [buyerId, shaveMs]
    ).catch(() => null);
    if (!updated) {
        // Lost the race (arrived, or started digging between the two writes) — give the gold straight back
        // rather than charging for a tailwind that never blew.
        if (paid) await db.query(`UPDATE mkt_buyer SET gold = gold + $2 WHERE id = $1`, [buyerId, cost]).catch(() => {});
        return { ok: false, error: "unavailable", ...(await getSailingState(buyerId)) };
    }
    if (cost > 0) {
        await logCoin(buyerId, -cost, "cooldown_skip", { meta: { kind: "wind_recharge" }, balanceAfter: paid?.gold }).catch(() => {});
    }
    await trackActivity(buyerId, "cooldown_skip", { kind: "wind_recharge", cost }).catch(() => {});
    return { ok: true, spent: cost, shavedMinutes: Math.round(shaveMs / 60000), ...(await getSailingState(buyerId)) };
}

// Grant treasure-chest fragment(s) of a TIER to a member (Cheer proc, fishing, the spin wheel). Upserts the
// sailing row first, since a member may never have sailed. Returns the tier info so callers can name the prize.
// ── WHAT THE OLD FRAGMENT SOURCES PAY NOW ────────────────────────────────────────────────────────────────────
// Chests come from DIGGING and nowhere else. Six other systems used to rain chest-fragments in — fishing, the
// fleet, sea encounters, a boss proc, delve runs and the arena ladder — which is the real reason 699 digs had
// produced 607 chests: the shards were never the bottleneck. Each of those pays its OWN system's currency now,
// so the reward still lands and the chest economy has exactly one tap feeding it.
//
// Doubloons for anything at sea. A ship battle pays ~12, which is the scale to price against.
export async function grantDoubloons(buyerId, n = 1) {
    const amount = Math.max(0, Math.round(Number(n) || 0));
    if (!buyerId || amount <= 0) return 0;
    await db.query(
        `INSERT INTO mkt_sailing (buyer_id, doubloons) VALUES ($1, $2)
         ON CONFLICT (buyer_id) DO UPDATE SET doubloons = COALESCE(mkt_sailing.doubloons, 0) + $2, updated_at = NOW()`,
        [buyerId, amount]
    ).catch(() => {});
    return amount;
}

// Buy DIG_REFILL more digs for the active excavation with gold. Atomic gold spend; only valid mid-dig.
export async function buyDigs(buyerId) {
    const row = await readRow(buyerId);
    const board = row?.dig_state;
    if (!board || board.status !== "active") return { ok: false, error: "not_digging", ...(await getSailingState(buyerId)) };
    const cost = digRefillCost(board.refills || 0); // escalates: each refill this dig costs double the last
    if (cost > 0) {
        const paid = await db.queryOne(`UPDATE mkt_buyer SET gold = gold - $2 WHERE id = $1 AND gold >= $2 RETURNING gold`, [buyerId, cost]).catch(() => null);
        if (!paid) return { ok: false, error: "not_enough_gold", ...(await getSailingState(buyerId)) };
        await logCoin(buyerId, -cost, "buy_digs", { balanceAfter: paid.gold }).catch(() => {});
    }
    board.stamina += DIG_REFILL;
    board.maxStamina += DIG_REFILL;
    board.refills = (board.refills || 0) + 1;
    await db.query(`UPDATE mkt_sailing SET dig_state = $2, updated_at = NOW() WHERE buyer_id = $1`, [buyerId, JSON.stringify(board)]).catch(() => {});
    await trackActivity(buyerId, "buy_digs", { cost, refills: board.refills }).catch(() => {});
    return { ok: true, spent: cost, ...(await getSailingState(buyerId)) };
}

export async function beginDig(buyerId) {
    const row = await readRow(buyerId);
    const state = decorate(row);
    if (state.status !== "arrived") return { ok: false, error: "not_arrived", ...(await getSailingState(buyerId)) };
    let petStamina = 0;
    try {
        const { getPetSystemPerk } = await import("@/lib/marketplace/pet-combat.js");
        petStamina = Math.round(await getPetSystemPerk(buyerId, "seafaring"));
    } catch { /* no pets, no bonus */ }
    let petFinds = 0;
    try {
        const { getPetSystemPerk } = await import("@/lib/marketplace/pet-combat.js");
        // /10 to match the description: 20 at cap -> +2 finds.
        petFinds = Math.max(0, Math.round((await getPetSystemPerk(buyerId, "beachcomber")) / 10));
    } catch { /* no companion, no extra finds */ }
    const boardPowers = await equippedPowers(buyerId);
    // newBoard lays the site out synchronously, so its luck is handed in rather than fetched inside.
    const board = newBoard(row, petStamina, petFinds, boardPowers.has("diviner_s_rod"), boardPowers, await fortuneFor(buyerId).catch(() => 0));
    // Sea affinity (Dredge, from equipped gear/pet) raises every dig-tool's proc chance for this excavation.
    const eff = seaEffects(await equippedSeaAffinity(buyerId));
    if (eff.digProcBonus && board.up) board.up.efficient = (board.up.efficient || 0) + eff.digProcBonus;
    // Starting the dig leaves the merchant behind — clear his offer.
    await db.query(`UPDATE mkt_sailing SET dig_state = $2, merchant_json = NULL, updated_at = NOW() WHERE buyer_id = $1`, [buyerId, JSON.stringify(board)]).catch(() => {});
    return { ok: true, ...(await getSailingState(buyerId)) };
}

// The tier one step up the ladder, but never past the fragment cap.
function nextTierCapped(tier) {
    const capIdx = CHEST_ORDER.indexOf(FRAGMENT_TIER_CAP);
    const i = CHEST_ORDER.indexOf(tier);
    return i >= 0 && i < capIdx ? CHEST_ORDER[i + 1] : tier;
}
// Roll one dug shard's tier from the voyage's duration weights, with a small Rarity chance to bump it up a
// tier (never past the cap).
function rollFragmentTier(qualityId, rarityLevel = 0, level = 1) {
    // ALL_VOYAGES, not VOYAGE_OPTIONS — a charted island is a quality the picker never offers, and looking it
    // up in the picker's list would silently fall through to `standard` and pay a charted dig in plain iron.
    const opt = ALL_VOYAGES.find((o) => o.id === qualityId) || VOYAGE_OPTIONS[1];
    const weights = opt.frag;
    const total = Object.values(weights).reduce((a, b) => a + b, 0) || 1;
    let r = Math.random() * total;
    let tier = "wooden";
    for (const [t, w] of Object.entries(weights)) { r -= w; if (r <= 0) { tier = t; break; } }
    const bump = Math.min(0.9, Math.max(0, rarityLevel) * RARITY_UPGRADE_PER_LEVEL + boatPerks(level).chestBonus);
    if (Math.random() < bump) tier = nextTierCapped(tier);
    return tier;
}
// Resolve a finished dig: each shard unearthed (+ lucky Strike bonuses) rolls a TIER from the voyage's chosen
// duration, then merges into the per-tier hold. Clears the voyage + board.
async function finishDig(buyerId, board) {
    // ── A STONE IN THE DIRT ── one of the four sources (see pet-stones.js). On the DIG rather than on the
    // voyage, because a dig is the part you actually play; a voyage is a timer you come back to.
    const { rollStone } = await import("@/lib/marketplace/pet-ascension.js");
    const { STONE_SOURCES } = await import("@/lib/marketplace/pet-stones.js");
    // ── WHAT A CHARTED ISLAND HOLDS THAT NO VOYAGE DOES ──────────────────────────────────────────────
    // The stone is the difference. On an ordinary dig it is a small chance, which is right — a stone
    // should be a morning that went unusually well. Three broken captains is not luck, it is a bill
    // somebody paid, so a charted island hands one over: chance 1 rather than STONE_SOURCES.sail_dig.
    //
    // ⚠️ THE STONE IS THE UNIQUE PART, NOT THE MULTIPLIER. The temptation was to make this dig pay the
    // same things faster, which is how an ordinary voyage becomes pointless and the whole loop collapses
    // into "only ever sail charted". It pays a DIFFERENT thing instead, and the ordinary voyage keeps its
    // own job. Same reasoning as the note on CHARTED_VOYAGE.
    const chartGradeHere = Number(board?.charted) || 0;
    const stoneSrc = chartGradeHere ? "sail_charted" : "sail_dig";
    const digStone = await rollStone(buyerId, STONE_SOURCES[stoneSrc].chance, stoneSrc).catch(() => null);
    // ── AND THE FOUR RAREST CHESTS ── on the DIG, for the same reason the stone is: a dig is the part you
    // actually play. Sailing was one of the systems named by name, and it pays in loot rather than in coin,
    // so there is no ledger line for the sweep to have sat beside — it had to be placed here by hand.
    const row = await readRow(buyerId);
    const level = decorate(row).level;
    const quality = row?.voyage_quality || "standard";
    const rarityLevel = row?.rarity_level || 0;
    // Reward is ABSTRACTED from the chest tier + how much of it you EXPOSED — not one fragment per cell. A fully
    // uncovered chest gives (2 + tier) fragments (t1=3 … t6=8), scaled down if you only got part of it.
    const total = board.frag.length;
    const uncovered = board.frag.filter(([fr, fc]) => board.depth[fr][fc] === 0).length;
    const chestTier = board.chestTier || (board.fragTiers && board.fragTiers[0]) || rollFragmentTier(quality, rarityLevel, level);
    const digSea = seaEffects(await equippedSeaAffinity(buyerId));
    const lureMult = (Number(row?.dig_lure) || 0) > 0 ? 1.5 : 1;
    // ── THE CHEST, OR COIN FOR HOW CLOSE YOU GOT ─────────────────────────────────────────────────────────
    // Expose every cell of it and the chest is yours, at the tier that was buried. Fall short and the dig
    // still pays — doubloons scaled by how much dirt you moved — because a dig that pays nothing after a
    // stamina's worth of effort is the punishing shape we don't ship.
    const fullyUnearthed = total > 0 && uncovered >= total;
    const exposure = total > 0 ? uncovered / total : 0;
    const chestWon = fullyUnearthed ? chestTier : null;
    // The lure buried a second one of the same tier — finishing the dig takes both out of the ground.
    const chestCount = chestWon && board.twinChest ? 2 : 1;
    if (chestWon) {
        await addChests(buyerId, { [chestWon]: chestCount }, { source: "sail_dig", meta: { tier: chestWon, twin: chestCount > 1 } }).catch(() => {});
        // The diggers board ranks on this. Nothing wrote it between forging being removed and here.
        //
        // `chests_forged` is written in the SAME statement, and it counts chests FOUND now. It was written by
        // the old fuse-ten-fragments screen and by nothing since that screen was removed — so it was read in
        // three places and incremented in none, which left the Trophy Room's "Chests forged" record sitting at
        // zero for all 76 diggers and left two badges hanging off a number that could never move.
        await db.query(
            `UPDATE mkt_sailing SET chest_points = COALESCE(chest_points, 0) + $2,
                                    chests_forged = COALESCE(chests_forged, 0) + $3
              WHERE buyer_id = $1`,
            [buyerId, CHEST_POINT_WEIGHT(chestWon) * chestCount, chestCount]).catch(() => {});
    }
    // Trove (sea affinity), Lucky Lure and Maw (the Leviathan's perk) used to swell the shard count. There is
    // no shard count any more, so they swell the CONSOLATION instead — the only number a dig still pays by
    // degree. Left on the chest itself they would have had nothing to multiply and would have gone silently
    // dead, which is this codebase's most expensive bug.
    // The Grove's shovel, additive with Trove for the same reason as every other tool: these already stack
    // with a lure multiplier, and a tool that scaled the product would outgrow the dig.
    const shovelPct = (await groveToolPct(buyerId, "shovel").catch(() => 0)) / 100;
    const consolation = fullyUnearthed || exposure <= 0 ? 0 : Math.max(1, Math.round(
        (DIG_CONSOLATION[chestTier] || 18) * exposure * (1 + digSea.fragBonus + shovelPct) * lureMult
    ));
    const strikeCoin = (board.bonus || 0) * DIG_DOUBLOONS_PER_STRIKE;
    const mawCoin = (boatPerks(level).voyageFrags || 0) * DIG_DOUBLOONS_PER_STRIKE;
    const doubloonsWon = consolation + strikeCoin + (uncovered > 0 ? mawCoin : 0);
    if (doubloonsWon > 0) {
        await db.query(`UPDATE mkt_sailing SET doubloons = COALESCE(doubloons,0) + $2 WHERE buyer_id = $1`, [buyerId, doubloonsWon]).catch(() => {});
    }
    // Grant every real ITEM you dug up along the way, and gather them for the recap.
    const foundItems = (board.items || []).filter((it) => board.depth[it.r]?.[it.c] === 0);
    for (const it of foundItems) await grantConsumable(buyerId, it.id, 1).catch(() => {});
    const itemTally = {};
    for (const it of foundItems) itemTally[it.id] = (itemTally[it.id] || 0) + 1;
    // Every consumable has its own painted sprite in mkt_consumable_sprite; the recap was showing the emoji
    // fallback (a generic 🎁 for anything unmapped) for things that have real art sitting right there.
    const digArt = await consumableSpriteMap().catch(() => ({}));
    const itemsHaul = Object.entries(itemTally).map(([id, n]) => ({ id, n, name: CONSUMABLES[id]?.name || id, emoji: CONSUMABLES[id]?.emoji || "🎁", art: digArt[id] || null }));
    const won = Boolean(chestWon) || doubloonsWon > 0 || foundItems.length > 0;
    // NOTE: digging does NOT level the boat — but voyages_completed drives the EXCAVATION level (tool unlocks).
    await db.query(
        `UPDATE mkt_sailing
            SET dig_state = NULL, departed_at = NULL, returns_at = NULL, voyage_quality = NULL,
                -- The chart is spent the moment the island is dug, not the moment it is sailed to, so a
                -- voyage that never got dug does not quietly eat one.
                chart_id = NULL, chart_grade = NULL,
                -- ONE charge, not all of them. This cleared the flag outright, which was correct while it
                -- was a boolean and is the whole bug now that a member can hold five.
                dig_lure = GREATEST(0, dig_lure - 1),
                voyages_completed = voyages_completed + 1, updated_at = NOW()
          WHERE buyer_id = $1`,
        [buyerId]
    ).catch(() => {});
    // Rare bonus find: a one-shot SAILING RELIC (kept uncommon so they stay special) — the treasure-map/drum/etc.
    // ── WHAT THE SAND GIVES UP ───────────────────────────────────────────────────────────────────────────
    // One roll, and the page is one of the things it can be. It used to be a second roll fired thirty lines
    // below this one, so a dig could turn up a relic AND, separately, a recipe — the bolt-on shape.
    let relicFound = null;
    let digRecipe = null;
    const digSeeds = [];
    if (won && Math.random() < 0.08) {
        const deep = (board.tier || 1) >= 3;
        // A waterlogged page comes up in place of the relic, more often the deeper the board.
        if (Math.random() < (deep ? 0.35 : 0.2)) {
            const { grantRecipeReward } = await import("@/lib/marketplace/cooking.js");
            digRecipe = await grantRecipeReward(buyerId, deep ? "dig_deep" : "dig").catch(() => null);
        }
        // SEEDS, in the same chain and never alongside — a dug-up chest either taught you something, turned
        // up a relic, or held something growing. Deeper boards reach the better band, exactly as the recipe
        // does one line above.
        if (!digRecipe && Math.random() < (deep ? 0.30 : 0.22)) {
            const { grantSeedFromBand } = await import("@/lib/marketplace/farm-crops.js");
            const n = deep ? 3 : 2;
            for (let i = 0; i < n; i += 1) {
                const one = await grantSeedFromBand(buyerId, deep ? "sail_dig_deep" : "sail_dig").catch(() => null);
                if (one) digSeeds.push(one);
            }
        }
        // Nothing left for the sea to teach and nothing growing? The relic takes its place rather than the
        // dig paying nothing.
        if (!digRecipe && !digSeeds.length) { relicFound = SAIL_RELIC_DROPS[randInt(SAIL_RELIC_DROPS.length)]; await grantConsumable(buyerId, relicFound, 1).catch(() => {}); }
    }
    // Achievement badges: voyage milestones (first, 25, 100) + fully uncovering a deep chest (tier 3+) in one dig.
    const voyagesNow = (row?.voyages_completed || 0) + 1;
    if (voyagesNow >= BADGE_FIRST_VOYAGE) await grantEventBadge(buyerId, "first_voyage").catch(() => {});
    if (voyagesNow >= BADGE_SAIL_REGULAR) await grantEventBadge(buyerId, "sail_regular").catch(() => {});
    if (voyagesNow >= BADGE_VOYAGER) await grantEventBadge(buyerId, "sail_voyager").catch(() => {});
    // Earned cosmetic: the "Seasoned Sailor" border for sticking with voyages (idempotent).
    if (voyagesNow >= COSMETIC_SAILOR_VOYAGES) await db.query(`INSERT INTO mkt_cosmetic_unlock (buyer_id, category, ref) VALUES ($1, 'border', 'sailor') ON CONFLICT DO NOTHING`, [buyerId]).catch(() => {});
    if (uncovered >= total && (board.tier || 1) >= 3) await grantEventBadge(buyerId, "dig_cleansweep").catch(() => {});
    // ── THE THREE THAT WERE STILL WAITING FOR THE FORGE ──────────────────────────────────────────────────
    // Luke: "for the 3 that dont apply. rework to be find chest centric."
    //
    // dig_excavator, dig_goldtouch and raid_plunderer were the only three badges in the game that NOTHING
    // granted. All three were written for the old model — dig up fragments, fuse ten of a tier into a chest on
    // a second screen — and when that was replaced by "uncover the chest and it IS yours", the mechanic their
    // descriptions named stopped existing. They kept their holders and lost their route.
    //
    // Pointed at the thing that replaced forging, which is this function. Their labels survive the move
    // intact: you still excavate, the touch is still golden, and a mythic chest out of the sand is still
    // plunder. Descriptions updated to match in migration 423.
    if (chestWon) {
        const rank = CHEST_ORDER.indexOf(chestWon);
        if (rank >= CHEST_ORDER.indexOf("gold")) await grantEventBadge(buyerId, "dig_goldtouch").catch(() => {});
        if (rank >= CHEST_ORDER.indexOf("mythic")) await grantEventBadge(buyerId, "raid_plunderer").catch(() => {});
        // Read back rather than added up here: the UPDATE above is the one place the count moves, so asking it
        // what the number now is cannot disagree with what was stored.
        const found = await db.queryOne(`SELECT COALESCE(chests_forged, 0)::int AS n FROM mkt_sailing WHERE buyer_id = $1`, [buyerId]).catch(() => null);
        if ((Number(found?.n) || 0) >= BADGE_CHESTS_FOUND) await grantEventBadge(buyerId, "dig_excavator").catch(() => {});
    }
    await bumpQuestProgress(buyerId, "dig_done", 1).catch(() => {}); // "Dig up buried treasure" daily quest
    await trackActivity(buyerId, "sail_dig", { chest: chestWon, doubloons: doubloonsWon, tier: board.tier || 1, relic: relicFound || null }).catch(() => {});
    const state = await getSailingState(buyerId);
    // THE CHEST ITSELF, with its real art — the recap shows the thing you now own, not a pile of tokens for it.
    const chestArt = await getChestArt().catch(() => ({}));
    const ct = chestWon ? (CHEST_TIERS[chestWon] || {}) : null;
    const chest = chestWon
        // `n` so the recap can say TWO rather than showing one chest and quietly banking a second.
        ? { tier: chestWon, name: ct.label || chestWon, emoji: ct.emoji || "🎁", color: ct.color || "#b08a52", art: chestArt[chestWon] || null, n: chestCount }
        : null;
    // Reveal where the chest actually was, so players learn how scanning maps to the buried chest.
    const reveal = { rows: board.rows, cols: board.cols, cells: board.frag, dugCells: board.frag.filter(([fr, fc]) => board.depth[fr][fc] === 0) };
    const relic = relicFound ? { id: relicFound, name: CONSUMABLES[relicFound]?.name || relicFound, emoji: CONSUMABLES[relicFound]?.emoji || "🎁", art: digArt[relicFound] || null, desc: CONSUMABLES[relicFound]?.desc || "" } : null;
    const seeds = digSeeds.length ? digSeeds.map((x) => ({ id: x.seedId, name: x.name, emoji: x.emoji, rarity: x.rarity })) : null;
    return { ok: true, result: { won, chest, doubloons: doubloonsWon, uncovered, total, bonus: board.bonus || 0, items: itemsHaul, relic, seeds, shape: board.shape || null, fullArtifact: fullyUnearthed, reveal, stone: digStone }, ...state };
}
async function persistDig(buyerId, board) {
    await db.query(`UPDATE mkt_sailing SET dig_state = $2, updated_at = NOW() WHERE buyer_id = $1`, [buyerId, JSON.stringify(board)]).catch(() => {});
    // A mid-dig tap returns ONLY the board.
    //
    // This used to end in `...(await getSailingState(buyerId))`, so every single tile tap re-ran the whole
    // sailing screen: resolveDueEncounter, rollMerchant, the 24-row fleet JOIN, the pet-sprite map, the chest
    // art map, sea affinity and raid extras — roughly eight queries and two art maps, none of which can change
    // while you're stood on an island with a shovel. That round-trip is why digging felt sluggish; the board
    // itself is one UPDATE.
    //
    // `partial` tells the client to MERGE rather than replace, since everything else it already has is still
    // valid. finishDig still returns the full state — that's when rewards, level and forged chests land.
    return { ok: true, partial: true, status: "digging", dig: boardView(board) };
}

export async function digAt(buyerId, r, c) {
    const row = await readRow(buyerId);
    const board = row?.dig_state;
    if (!board || board.status !== "active") return { ok: false, error: "not_digging", ...(await getSailingState(buyerId)) };
    applyDig(board, Number(r), Number(c));
    return (board.status === "won" || board.status === "lost") ? finishDig(buyerId, board) : persistDig(buyerId, board);
}

// The player taps "Finish" to end the dig early (e.g. they've got the chest + what items they want).
export async function endDig(buyerId) {
    const row = await readRow(buyerId);
    const board = row?.dig_state;
    if (!board || board.status !== "active") return { ok: false, error: "not_digging", ...(await getSailingState(buyerId)) };
    forceResolve(board);
    return finishDig(buyerId, board);
}

// Probe a tile with the treasure sense (reveals its neighbour-treasure clue). Never ends the dig.
export async function senseAt(buyerId, r, c) {
    const row = await readRow(buyerId);
    const board = row?.dig_state;
    if (!board || board.status !== "active") return { ok: false, error: "not_digging", ...(await getSailingState(buyerId)) };
    applySense(board, Number(r), Number(c));
    return persistDig(buyerId, board);
}

// Invest gold to raise an unlocked tool's proc chance by one level (up to TOOL_MAX_LEVEL).
export async function upgradeTool(buyerId, toolId) {
    const row = await readRow(buyerId);
    const tool = DIG_TOOLS.find((t) => t.id === String(toolId));
    if (!tool) return { ok: false, error: "bad_tool", ...(await getSailingState(buyerId)) };
    if (digUpgradeLevels(row) < tool.unlockPoints) return { ok: false, error: "locked", ...(await getSailingState(buyerId)) };
    const levels = (row && typeof row.dig_tool_levels === "object" && row.dig_tool_levels) || {};
    const lvl = Number(levels[tool.id]) || 0;
    if (lvl >= TOOL_MAX_LEVEL) return { ok: false, error: "maxed", ...(await getSailingState(buyerId)) };
    const cost = toolUpgradeCost(lvl);
    const paid = await db.queryOne(`UPDATE mkt_buyer SET gold = gold - $2, updated_at = NOW() WHERE id = $1 AND gold >= $2 RETURNING gold`, [buyerId, cost]).catch(() => null);
    if (!paid) return { ok: false, error: "not_enough_gold", ...(await getSailingState(buyerId)) };
    await logCoin(buyerId, -cost, "upgrade", { meta: { kind: "dig_tool", tool: tool.id }, balanceAfter: paid.gold }).catch(() => {});
    const next = { ...levels, [tool.id]: lvl + 1 };
    await db.query(`INSERT INTO mkt_sailing (buyer_id) VALUES ($1) ON CONFLICT (buyer_id) DO NOTHING`, [buyerId]).catch(() => {});
    await db.query(`UPDATE mkt_sailing SET dig_tool_levels = $2::jsonb, updated_at = NOW() WHERE buyer_id = $1`, [buyerId, JSON.stringify(next)]).catch(() => {});
    await trackActivity(buyerId, "buy_upgrade", { kind: "dig_tool", tool: tool.id, level: lvl + 1, cost }).catch(() => {});
    return { ok: true, ...(await getSailingState(buyerId)) };
}

// The four boat upgrade tracks → their DB columns + level caps. Fortune lives in the legacy luck_level column;
// the "Luck" (early-find) lever lives in find_level.
const UPGRADE_COLS = {
    speed: "speed_level", fortune: "luck_level", rarity: "rarity_level", luck: "find_level", raid: "raid_level",
    // Digging tracks (separate system):
    dig_stamina: "dig_stamina_level", dig_pierce: "dig_pierce_level", dig_strike: "dig_strike_level",
    dig_efficient: "dig_efficient_level", dig_detonator: "dig_detonator_level",
    // Fishing tracks (the Rail) — same buy path, same cost curve.
    ...Object.fromEntries(Object.entries(FISH_TRACK_COL).map(([t, col]) => [`fish_${t}`, col])),
};
const UPGRADE_MAX = {
    speed: MAX_SPEED_LEVEL, fortune: MAX_FORTUNE_LEVEL, rarity: MAX_RARITY_LEVEL, luck: MAX_LUCK_LEVEL, raid: MAX_RAID_LEVEL,
    dig_stamina: DIG_TRACKS.stamina.max, dig_pierce: DIG_TRACKS.pierce.max, dig_strike: DIG_TRACKS.strike.max,
    dig_efficient: DIG_TRACKS.efficient.max, dig_detonator: DIG_TRACKS.detonator.max,
    ...Object.fromEntries(Object.entries(FISH_TRACKS).map(([t, def]) => [`fish_${t}`, def.max])),
};

async function buyUpgrade(buyerId, kind) {
    const col = UPGRADE_COLS[kind];
    if (!col) return { ok: false, error: "bad_upgrade", ...(await getSailingState(buyerId)) };
    const row = await readRow(buyerId);
    const cur = row?.[col] || 0;
    if (cur >= UPGRADE_MAX[kind]) return { ok: false, error: "maxed", ...(await getSailingState(buyerId)) };
    // The Shipwright's Debt settles one upgrade in three for you. Rolled BEFORE the gold is taken, so a free
    // one goes through even when the purse is short — a debt the yard eats is not a discount you have to
    // afford first.
    // A free upgrade banked from a Grove boss, spent BEFORE the Shipwright's Debt is rolled — rolling
    // first would sometimes hand the upgrade over for nothing and still take the credit, which is the player
    // paying a hyper-rare for a coin flip they had already won.
    // ⚠️ DEBITED CONDITIONALLY IN ONE STATEMENT. A read-then-write would let two upgrades in the same second
    // both see the same single credit, and this driver has no transactions.
    const banked = await db.queryOne(
        `UPDATE mkt_sailing SET free_upgrades = free_upgrades - 1, updated_at = NOW()
          WHERE buyer_id = $1 AND free_upgrades > 0 RETURNING free_upgrades`, [buyerId],
    ).catch(() => null);
    const onTheYard = banked ? false : await powerRoll(buyerId, "shipwright_s_debt", 3);
    const cost = (banked || onTheYard) ? 0 : costForTrack(kind, cur);
    await db.query(`INSERT INTO mkt_sailing (buyer_id) VALUES ($1) ON CONFLICT (buyer_id) DO NOTHING`, [buyerId]).catch(() => {});
    const paid = cost === 0
        ? { gold: null }
        : await db.queryOne(`UPDATE mkt_buyer SET gold = gold - $2 WHERE id = $1 AND gold >= $2 RETURNING gold`, [buyerId, cost]).catch(() => null);
    if (!paid) return { ok: false, error: "not_enough_gold", ...(await getSailingState(buyerId)) };
    if (cost > 0) await logCoin(buyerId, -cost, "upgrade", { meta: { kind }, balanceAfter: paid.gold }).catch(() => {});
    await trackActivity(buyerId, "buy_upgrade", { track: kind, level: cur + 1, cost }).catch(() => {});
    await db.query(`UPDATE mkt_sailing SET ${col} = ${col} + 1, updated_at = NOW() WHERE buyer_id = $1`, [buyerId]).catch(() => {});
    // Achievement badges (hard): commanding the two apex hulls (Leviathan tier 10 @ lvl 90, Celestial tier 11 @ lvl 100).
    const lv = boatLevelFromUpgrades((row?.speed_level || 0) + (kind === "speed" ? 1 : 0), (row?.luck_level || 0) + (kind === "fortune" ? 1 : 0), (row?.rarity_level || 0) + (kind === "rarity" ? 1 : 0), (row?.find_level || 0) + (kind === "luck" ? 1 : 0), (row?.raid_level || 0) + (kind === "raid" ? 1 : 0));
    const tier = boatTier(lv);
    if (tier >= 10) await grantEventBadge(buyerId, "sail_leviathan").catch(() => {});
    if (tier >= 11) await grantEventBadge(buyerId, "sail_admiral").catch(() => {});
    // Mastery badges: maxing THIS track earns Shipwright; maxing every boat + dig track earns Sovereign.
    if (cur + 1 >= UPGRADE_MAX[kind]) {
        await grantEventBadge(buyerId, "sail_shipwright").catch(() => {});
        const allMaxed = Object.entries(UPGRADE_COLS).every(([k, c]) => ((row?.[c] || 0) + (c === col ? 1 : 0)) >= UPGRADE_MAX[k]);
        if (allMaxed) await grantEventBadge(buyerId, "sail_sovereign").catch(() => {});
    }
    // freeUpgrade says WHICH free it was. Note that nothing reads onTheYard either - the Shipwright's Debt
    // has always eaten a cost without saying so. Both are reported here so the counter can say it when
    // somebody wires that message; the Grove at least announces the credit at the moment it drops.
    return { ok: true, spent: cost, onTheYard, freeUpgrade: Boolean(banked), ...(await getSailingState(buyerId)) };
}
export const upgradeSpeed = (buyerId) => buyUpgrade(buyerId, "speed");
export const upgradeFortune = (buyerId) => buyUpgrade(buyerId, "fortune");
export const upgradeRarity = (buyerId) => buyUpgrade(buyerId, "rarity");
export const upgradeLuck = (buyerId) => buyUpgrade(buyerId, "luck"); // the "Luck" (waves) lever
// The "Raiding" (raid-dodge) lever.
export const upgradeRaid = (buyerId) => buyUpgrade(buyerId, "raid");
export const upgradeDig = (buyerId, track) => buyUpgrade(buyerId, `dig_${track}`); // digging tracks
// Rail tracks — gated like the rest of fishing, so nobody can buy into an unreleased feature.
export const upgradeFishing = (buyerId, track) => (fishingUnlocked(buyerId)
    ? buyUpgrade(buyerId, `fish_${track}`)
    : Promise.resolve({ ok: false, error: "not_available" }));
