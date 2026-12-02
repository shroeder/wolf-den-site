import "server-only";

import { db } from "@/lib/db";
import { hasUnlock } from "@/lib/marketplace/casino-perks.js";
import { halloweenOn } from "@/lib/marketplace/owner.js";
import { awardXp } from "@/lib/marketplace/xp.js";
import { trackActivity } from "@/lib/marketplace/activity.js";
import { grantConsumable, CONSUMABLES, dishPetXp } from "@/lib/marketplace/consumables.js";
import { RECIPES, MASTER_RECIPES, FULL_BOOK, recipeById, recipeBookFor } from "@/lib/marketplace/cooking-recipes.js";
import { grantEventBadge } from "@/lib/marketplace/badges.js";
import { isOwner } from "@/lib/marketplace/owner.js";
import { SEEDS, ALL_CROPS } from "@/lib/marketplace/farm-crops.js";
import { FISH, fishById } from "@/lib/marketplace/fishing.js";
import { COOK_ODDS_KEYS, collectibleById, petCookPassive, petPassiveLevelMult } from "@/lib/marketplace/collectibles.js";
import { petLevelForXp } from "@/lib/marketplace/pet-level.js";
import { addChests, CHEST_TIERS } from "@/lib/marketplace/chests.js";
import { getChestArt } from "@/lib/marketplace/chest-art.js";
import { PART_TIERS } from "@/lib/marketplace/crafting.js";
import { addParts } from "@/lib/marketplace/crafting.js";
import { grantSeed } from "@/lib/marketplace/farm-crops.js";
import { logCoin } from "@/lib/marketplace/coins.js";
import { bumpQuestProgress } from "@/lib/marketplace/quests.js";
import { grantCandy } from "@/lib/marketplace/candy.js";
import { rollTicket } from "@/lib/marketplace/gachapon.js";
import { equippedPowers, oneIn, claimPowerUse, powerUsesLeft, ASCENSION_POWERS } from "@/lib/marketplace/ascension-powers.js";
import { surpriseChest, SURPRISE_WEIGHT } from "@/lib/marketplace/chests.js";
import { mealText, mealEffect } from "@/lib/marketplace/meals.js";
import { masteryFor, masteryFloor } from "@/lib/marketplace/kitchen-mastery.js";
import { activeMeal, dishShelf } from "@/lib/marketplace/meals-server.js";

// What the member's OWNED kitchen pets add, as flat percentage points on each odds key. Owned, not equipped —
// same rule the Forge set uses, so collecting them is the reward rather than juggling which one is out.
async function petCookBonus(buyerId) {
    const [owned, xpRows] = await Promise.all([
        db.query(`SELECT ref FROM mkt_cosmetic_unlock WHERE buyer_id = $1 AND category = 'pet'`, [buyerId]).catch(() => []),
        db.query(`SELECT pet_id, xp FROM mkt_pet_level WHERE buyer_id = $1`, [buyerId]).catch(() => []),
    ]);
    const xp = Object.fromEntries(xpRows.map((r) => [r.pet_id, r.xp]));
    const out = {};
    for (const row of owned) {
        const pet = collectibleById(row.ref);
        const cp = petCookPassive(pet);
        if (!cp) continue;
        const scaled = cp.value * petPassiveLevelMult(petLevelForXp(xp[row.ref] || 0, pet?.rarity));
        if (cp.stat === "kitchen_master") {
            // The Gourmand Dragon lifts every key at once, at half weight each.
            for (const k of COOK_ODDS_KEYS) out[k] = (out[k] || 0) + scaled * 0.5;
        } else out[cp.stat] = (out[cp.stat] || 0) + scaled;
    }
    // Stored as points; the cook maths wants fractions.
    for (const k of Object.keys(out)) out[k] = out[k] / 100;
    return out;
}

// ═══ THE KITCHEN ═════════════════════════════════════════════════════════════════════════════════════════════
//
// Farming and fishing already pay you — that stays, it reads as selling the surplus and the economy is balanced
// on it. What's new is that you also KEEP the crop and the catch, and those are the ingredients here.
//
// A recipe is LEARNED, never listed. They turn up wherever anything else turns up: chests, digs, raids, the
// merchant, the odd harvest. A recipe has a TIER, and the tier picks which pool the dish is rolled from — so a
// recipe you already know is still worth cooking, because you don't know what you're getting.
//
// The upgrade tracks are the same shape as the boat and the rail: four of them, five levels each, priced on a
// square curve, each doing one legible thing.

// OPEN TO EVERYONE. Any signed-in member can cook. The recipe economy lives in each feature's own reward table
// now — RECIPE_BANDS below says only which TIERS a source may teach; the odds belong to the chest, the wheel,
// the seam and the ladder that pay them out.
export const COOK_UNLOCKED = (buyerId) => Boolean(buyerId);

export const MAX_TRACK = 5;

// ── NO DAILY CAP ─────────────────────────────────────────────────────────────────────────────────────────────
// Cooking used to be five a day (plus whatever Big Pot bought). That cap is gone for everyone: cook as much as
// you have ingredients for. The real limit was always the pantry — you have to farm, fish and prep your way to
// a dish — and stacking an arbitrary counter on top of a resource cost just meant logging in to spend five
// taps and leaving. The ingredient chain is the pacing.
//
// Big Pot was the "extra cooks each day" track, which the removal made meaningless. Rather than refund it or
// leave a dead upgrade on the screen, it keeps its column and its levels and now does what its NAME always
// suggested: a bigger pot makes more food. Anyone who bought it keeps every level they paid for.
//
// The four tracks now split cleanly, one per axis, with no overlap:
//   Heat      — a better TIER of dish
//   Seasoning — a second WHOLE dish
//   Big Pot   — MORE of whatever the dish makes
//   Larder    — the dish costs you NOTHING
// ── AND ALL THREE ROLLS ARE CUT ──────────────────────────────────────────────────────────────────────────────
// Luke: "cooking needs a nerf. we need to nerf the chance it makes double and the chance it upgrades a tier
// and the chance it doesn't use ingredients."
//
// Measured on the real kitchen before touching them — the top eight cooks hold, in track terms:
//
//     heat 24%   season 24%   larder 18%   (Shroeder, 396 cooks)
//
// and every one of those stacks a pet passive and an equipped kitchen perk ON TOP of the track, so the odds a
// player actually plays are meaningfully higher than the cap printed here. Three multiplicative freebies at a
// quarter each is why a shelf of 600 ingredients turns into a pile of dishes: a cook that costs nothing, pays
// twice and comes out a tier better is worth roughly six of the one the recipe describes.
//
// Cut about a third off each track's per-level and its ceiling. NOT the execution terms further down: a
// flawless cook still bumps a tier outright and still improves the double, because skill paying out is the
// thing the minigame is for and the file's own note says both halves have to survive.
export const COOK_TRACKS = {
    heat:   { max: MAX_TRACK, per: 0.04, cap: 0.20, kind: "pct", name: "Heat",      icon: "/images/cooking/track-heat.png",   desc: "Chance the dish comes out one tier better than the recipe." },
    season: { max: MAX_TRACK, per: 0.05, cap: 0.25, kind: "pct", name: "Seasoning", icon: "/images/cooking/track-season.png", desc: "Chance the dish pays out TWICE — double whatever it makes." },
    // "boost", not "pct": the other three are ROLLS the card labels "Chance", and Big Pot is not a roll —
    // every level is felt on every cook. Labelling it "Chance 30%" would have read as a 30%% shot at nothing.
    // BIG POT FEEDS THE HALL. Finding an axis for this took two goes, both wrong for the same reason:
    //   · as +% QUANTITY it was Seasoning — nearly every reward here is quantity ONE, so "+24% of 1" resolved
    //     through probabilistic rounding into "a 24% chance of 2", which is Seasoning's effect at Seasoning's
    //     odds for nearly double the gold
    //   · as a lift to the reward RUNG it was Heat, which already sells "one tier better than the recipe" —
    //     tier versus rung is a distinction only this file can see, and a player reads both as "better stuff"
    //
    // Quantity belongs to Seasoning, quality to Heat, and ingredients to Larder. The axis nothing touches is
    // what COOKING ITSELF is worth: a bigger pot feeds more people, so the cook learns more. It is the only
    // track that pays out even on a dish whose reward you did not want, which is a real reason to buy it.
    batch:  { max: MAX_TRACK, per: 0.10, cap: 0.50, kind: "boost", name: "Big Pot",   icon: "/images/cooking/track-pot.png",    desc: "A bigger pot feeds the whole hall — more cooking XP from every dish." },
    larder: { max: MAX_TRACK, per: 0.02, cap: 0.10, kind: "pct", name: "Larder",    icon: "/images/cooking/track-larder.png", desc: "Chance a cook doesn't use up its ingredients at all." },
};
export const TRACK_COL = { heat: "heat_level", season: "season_level", batch: "batch_level", larder: "larder_level" };
export const trackValue = (t, lvl) => Math.min(COOK_TRACKS[t].cap, Math.max(0, Number(lvl) || 0) * COOK_TRACKS[t].per);
export const trackCost = (lvl) => 400 * (Number(lvl) + 1) * (Number(lvl) + 1);

// ── WHAT A DISH IS WORTH ─────────────────────────────────────────────────────────────────────────────────────
// EXECUTION PICKS THE RUNG. Each tier is an ordered LADDER of rewards, worst at the bottom, best at the top,
// and how well you cook decides how high up it you land. Cook badly and you get the bottom rung; cook flawlessly
// and you get the top one.
//
// The first version was a weighted lottery — the same list, but which entry you got was random and your timing
// only bought a small chance at the NEXT TIER's table. Displayed as a sorted list it read exactly like a ladder,
// so it taught players a rule the code didn't implement: you'd cook a perfect run, get the cheapest thing on the
// list, and have no way to understand why. A lottery you can't influence also makes the minigame pointless.
//
// So: the ladder is the reward, timing is the climb, and the tier bump on a flawless run moves you to the NEXT
// ladder entirely. Order matters in these arrays — index 0 is the consolation, the last entry is the prize.
//
// ── AND SEEDS ARE NOT ON FOUR OF THESE LADDERS ANY MORE ──────────────────────────────────────────────────────
// Luke: "these seeds should not ever be a reward for cooking unless it's the secret tier and top execution."
//
// They sat at INDEX 0 of tiers 1 through 4 — the consolation rung — so the kitchen's answer to a fumbled cook
// was farm seeds, every single time, at every tier anybody can reach. The farm's rarity curve is the thing
// that pays for: a Star Fruit is a mythic crop with a 43-hour grow, and tier 4 handed one over for cooking
// badly. Four ladders' worth of failure was quietly the best seed source in the game.
//
// Now the only seed the kitchen pays is a Star Fruit, and it stays on the Master's ladder — which needs the
// Master's Book to reach at all. It is no longer the TOP rung of it: see the ladder note below.
// Every page in the base book, by id. The kitchen board starts from RECIPES and then adds back the GATED
// pages this member has actually learned — see getKitchenState — so it needs to know which ids are base ones
// without naming the gated books one at a time. Built once at import, not per request.
const BASE_RECIPE_IDS = new Set(RECIPES.map((r) => r.id));

export const TIERS = [
    {
        tier: 1, name: "Simple", color: "#cfd8e3",
        rewards: [
            { kind: "gold", min: 90, max: 160 },
            { kind: "parts", partTier: 1, min: 2, max: 4 },
            { kind: "consumable", id: "treat_snack" },
            { kind: "consumable", id: "treat_bone" },
            { kind: "consumable", id: "farm_growth_tonic" },
            { kind: "chest", chestTier: "wooden" },
        ],
    },
    {
        tier: 2, name: "Hearty", color: "#7ec8ff",
        rewards: [
            { kind: "gold", min: 220, max: 380 },
            { kind: "parts", partTier: 2, min: 2, max: 4 },
            { kind: "consumable", id: "scroll_wisdom" },
            { kind: "consumable", id: "treat_snack" },
            { kind: "consumable", id: "sail_tailwind_charm" },
            { kind: "chest", chestTier: "iron" },
        ],
    },
    {
        tier: 3, name: "Fine", color: "#c9a2ff",
        rewards: [
            { kind: "gold", min: 240, max: 400 },
            { kind: "parts", partTier: 3, min: 2, max: 4 },
            { kind: "consumable", id: "treat_toy" },
            { kind: "consumable", id: "farm_harvest_charm" },
            { kind: "spin", n: 1 },
            { kind: "chest", chestTier: "gold" },
        ],
    },
    {
        tier: 4, name: "Exquisite", color: "#ffd75e",
        rewards: [
            { kind: "gold", min: 420, max: 680 },
            { kind: "parts", partTier: 4, min: 2, max: 3 },
            { kind: "consumable", id: "treat_feast" },
            { kind: "consumable", id: "farm_fertilizer_crate" },
            { kind: "consumable", id: "sail_treasure_map" },
            { kind: "spin", n: 2 },
            { kind: "chest", chestTier: "mythic" },
        ],
    },
    {
        // The top ladder. Its last two rungs are the reason to build a legendary ingredient chain at all.
        tier: 5, name: "Legendary", color: "#ff9ec4",
        rewards: [
            { kind: "gold", min: 700, max: 1100 },
            { kind: "parts", partTier: 5, min: 2, max: 4 },
            { kind: "consumable", id: "farm_fertilizer_haul" },
            { kind: "consumable", id: "treat_golden" },
            { kind: "spin", n: 3 },
            { kind: "chest", chestTier: "mythic" },
            // ── WHY THIS IS NOT A CREATION TOKEN ─────────────────────────────────────────────────────────
            // It was one, and it should never have been. A Creation token is bought with REAL MONEY — it is
            // the only paid-only resource in the game — so putting one on a reward ladder means the kitchen
            // mints dollars. Exactly one ever dropped (Kaishiern's, 2026-08-13, off a Stormpot) and it went
            // straight into the bug that lost it.
            //
            // The rung it occupied is the second-best on the best ladder in the game, so the replacement has
            // to carry that weight without being purchasable: an enshrinement stone is the rarest thing a pet
            // can be given, it is already earnable (a deep seam, a dig, a boss kill, the dungeons) and buying
            // one costs about three weeks of doubloons or laurels. Which stone is rolled, because Light and
            // Dark are a real choice per pet and handing over a fixed one would quietly decide it for them.
            { kind: "stone" },
            { kind: "chest", chestTier: "ascendant" },
        ],
    },
    {
        // ── THE MASTER'S LADDER ──────────────────────────────────────────────────────
        // Only reachable by somebody holding the Master's Book, because nothing outside it cooks at tier 6.
        // The whole point of a bought tier is that it climbs past the one you had: its prize rung is an
        // ascendant chest, the best thing any ladder pays, and everything under it is at Legendary's level
        // or above. The one rung that ISN'T is the consolation seed — read the note on it.
        tier: 6, name: "Master", color: "#ff7a3d",
        rewards: [
            // ── THE ONLY SEED THE KITCHEN PAYS, AND IT IS THE CONSOLATION ────────────────────────────────
            // This was rung 7 — the top of the last ladder — and that made the ladder climb DOWNWARDS at
            // the finish: Master's Book, a flawless cook and the jackpot roll, all of it to be handed one
            // seed standing on top of an ascendant chest. GrayKitsune reported it twice, 2026-09-14 and
            // 2026-10-31: "a legendary recipe can take 30+ and this is 1". He is exactly right — Starfruit
            // Ambrosia, Sunlit Whale Course and Fallen Star Plate each cost 30 starfruit once `p_essence`
            // is followed down the chain, so the best outcome of the best ladder was 1/30th of one dish's
            // inputs, as a seed, 43 hours from being a fruit.
            //
            // Luke's call, 2026-10-31: reorder only. The seed still drops at the same rate from the same
            // ladder — no new starfruit enters the game and none leaves — it is simply the rung a fumbled
            // Master cook lands on instead of the rung a perfect one does. That is about what one seed is
            // worth, and the ladder now climbs the whole way.
            //
            // Scarcity is still the argument FOR it being here at all, and it survives the move: tier 6
            // needs the Master's Book before a pot is lit, so this remains the one place outside the farm
            // a Star Fruit comes from. Two knock-ons, both wanted:
            //   · Head Chef floors the rung at 1 (see payout below), so that power now trades the seed away
            //     for never landing on a consolation — a real choice rather than a strict gain.
            //   · It is the one rung on this ladder that does NOT beat the Legendary ladder's prize, which
            //     is the price of keeping supply flat. Raising the count instead would have been new
            //     starfruit, and that needs the 3-day daily total measured first.
            { kind: "seed", pool: ["starfruit"], min: 1, max: 1 },
            { kind: "parts", partTier: 5, min: 4, max: 6 },
            { kind: "consumable", id: "treat_golden" },
            { kind: "consumable", id: "farm_fertilizer_haul" },
            { kind: "spin", n: 3 },
            { kind: "chest", chestTier: "mythic" },
            { kind: "chest", chestTier: "ascendant" },
        ],
    },
];
export const tierMeta = (t) => TIERS[Math.max(0, Math.min(TIERS.length - 1, (Number(t) || 1) - 1))];

const rint = (a, b) => a + Math.floor(Math.random() * (b - a + 1));

// Neither forge parts nor chests carry a `rarity` of their own — parts have a tier number and chests a name —
// but the reward list colours every entry by rarity, so the ladder reads at a glance. These map each onto the
// shared rarity scale.
const PART_RARITY = ["common", "common", "rare", "epic", "legendary"];
const CHEST_RARITY = {
    wooden: "common", iron: "rare", gold: "epic", mythic: "legendary",
    ascendant: "mythic", eternal: "ascendant", celestial: "eternal", primordial: "eternal",
};

/**
 * One rung of a reward ladder, described for display: name, blurb, rarity colour, and a sprite where one exists.
 *
 * Used both to render the whole ladder on a recipe card and to describe the single rung a finished cook landed
 * on, so the promise and the payoff are worded by the same code and can't drift apart.
 *
 * `art` carries the sprite maps (consumables/parts/chests/crops), passed in rather than looked up here because
 * the caller already builds them once per request instead of once per reward.
 */
// Where a reward kind falls back to when its real sprite is missing. These used to be emoji — the OS's
// artwork, different on every device, sitting in the middle of hand-painted game art. Every one is a real
// sprite now, and `ui/` holds the ones no single feature owns.
export const KIND_FALLBACK = {
    gold: "/images/ui/coin.png",
    parts: "/images/ui/parts.png",
    chest: "/images/ui/chest.png",
    seed: "/images/ui/seed.png",
    spin: "/images/nav/spin.png",
    stone: "/images/nav/pets.png",
    consumable: "/images/ui/potion.png",
    prep: "/images/cooking/prep.png",
    dish: "/images/cooking/dish.png",
    crop: "/images/nav/farm.png",
};

export function rewardLabel(r, art = {}) {
    const { consumables = {}, parts = {}, chests = {}, crops = {} } = art;
    switch (r.kind) {
        case "gold":
            return { name: `${r.min.toLocaleString()}–${r.max.toLocaleString()} gold`, desc: "Straight into your purse.", rarity: "common", fallback: KIND_FALLBACK.gold };
        case "parts": {
            const m = PART_TIERS.find((p) => p.tier === r.partTier) || PART_TIERS[0];
            return { name: `${m.name} ×${r.min}–${r.max}`, desc: "Forge parts — salvage fodder for enhancing your gear.", rarity: PART_RARITY[m.tier - 1] || "common", sprite: parts[r.partTier] || null, fallback: KIND_FALLBACK.parts };
        }
        case "chest": {
            const m = CHEST_TIERS[r.chestTier] || {};
            return { name: m.label || "Chest", desc: "Opens for gear at that chest's rarity odds.", rarity: CHEST_RARITY[r.chestTier] || "common", sprite: chests[r.chestTier] || null, fallback: KIND_FALLBACK.chest };
        }
        case "seed": {
            const first = r.pool[0];
            // "Seeds ×1–1" is how a fixed quantity rendered, which reads as a broken range rather than a
            // count. A range only gets printed when there is one.
            const qty = r.min === r.max ? `×${r.min}` : `×${r.min}–${r.max}`;
            return { name: `Seeds ${qty}`, desc: `Farm seeds: ${r.pool.map((x) => SEEDS[x]?.name || x).join(", ")}.`, rarity: SEEDS[first]?.rarity || "common", sprite: crops[`crop:${first}`] || null, fallback: KIND_FALLBACK.seed };
        }
        case "spin":
            // Threshold moved with the counts. The top spin rung is 3 now, not 8, so `>= 5` would have made
            // every spin reward on every ladder read as "rare" and the epic colour unreachable — a card that
            // can never show one of its states is the same defect as a number nothing reads.
            return { name: `${r.n} wheel spin${r.n === 1 ? "" : "s"}`, desc: "Spend them on the Daily Spin.", rarity: r.n >= 3 ? "epic" : "rare", fallback: KIND_FALLBACK.spin };
        case "recipe":
            return { name: "A new recipe", desc: "A page for the book — something new you can cook.", rarity: "epic", fallback: KIND_FALLBACK.dish };
        case "stone":
            return { name: "An Enshrinement Stone", desc: "Light or Dark — makes one pet's signature ability permanent, whether it's equipped or not.", rarity: "mythic", fallback: KIND_FALLBACK.stone };
        case "consumable": {
            const c = CONSUMABLES[r.id] || {};
            return { name: c.name || r.id, desc: c.desc || "", rarity: "rare", sprite: consumables[r.id] || null, fallback: KIND_FALLBACK.consumable };
        }
        default:
            return { name: "Something", desc: "", rarity: "common" };
    }
}

/**
 * Which rung a run lands on, 0..n-1.
 *
 * Mostly deterministic — a 70% run reliably lands around 70% up the ladder, which is what makes the list
 * readable as a promise. `lift` (the Heat track + the Hearth Cat) nudges it up, and there's a single-rung
 * wobble so two identical runs aren't identical, but a good cook is never dumped on the bottom rung by luck.
 */
// ── THE TOP OF THE LADDER IS A ROLL, NOT A DESTINATION ───────────────────────────────────────────────────────
// Quality used to map STRAIGHT onto the rung, so a perfect cook paid the top prize every single time. The
// trouble with that is the minigame is learnable: over three days 87% of all cooks landed in the top two
// quality bands, because once you have the timing you simply have it. At ~107 cooks a day that is ninety-odd
// jackpot payouts a day, which is how mythic chests, spins and new recipes became something you FARM.
//
// Luke: "cooking needs to get solved. its just far too rewarding. I really love cooking though and how
// rewarding it is." Both of those have to survive, so this does not touch the minigame, the XP, or the middle
// of the ladder. A good cook still pays gold, parts, treats and chests — every rung it always did. (Seeds are
// no longer among them below tier 6; see the note on TIERS.)
//
// What changes is that the JACKPOT BAND — the top rungs, where the mythic chest and the spins live — becomes
// a CHANCE you become eligible for rather than a thing you are owed. Cook badly and you cannot reach it at
// all; cook perfectly and you are rolling for it. Skill decides whether you are in the running, which is what
// makes it feel earned, and the dice decide whether it lands, which is what stops it being a farm.
//
// Deliberately NOT a daily cap and NOT a cooldown: both punish the person who likes the feature most, and
// this game does not do that. The rate comes down about fivefold; the moment stays a moment.
const JACKPOT_RUNGS = 2;        // how many rungs off the top are the real prizes
const JACKPOT_CHANCE = 0.22;    // ...and how often a cook good enough to reach them actually does

// ── AND THE PLAYER HAS TO BE TOLD WHICH OF THOSE HAPPENED ────────────────────────────────────────────────────
// Sunflower Jinxx, in the plaza: "I got 100% on my timing for cooking and it only gave me rung 5. Are those
// stuck? I just cooked like 5 different things and all of them were rung 5."
//
// Nothing was stuck. On a seven-rung ladder the band floor IS rung 5, so a flawless cook that rolls the 22%
// and misses lands on 5 every time — five in a row is a 29% evening, which is to say an ordinary one. The
// mechanic is doing exactly what it was designed to do.
//
// The BUG is that nothing said so. The recipe card promised "top rung for a flawless one", which is false —
// a flawless run buys a TICKET to the top rungs, not the top rung — and the reveal showed a perfect timing
// score beside a mid-ladder prize with no explanation, so the only available reading was "my timing did not
// count". A hidden roll that silently overrides visible skill is indistinguishable from a broken feature, and
// it got reported as one.
//
// So this returns what happened rather than just where you landed, and the reveal says it out loud.
export function rungFor(quality, n, lift = 0) {
    const q = Math.max(0, Math.min(1, Number(quality) || 0));
    const base = q * (n - 1) + lift * (n - 1);
    const wobble = Math.random() < 0.25 ? (Math.random() < 0.5 ? -1 : 1) : 0;
    const rung = Math.max(0, Math.min(n - 1, Math.round(base) + wobble));
    // A short ladder has no room for a jackpot band; leave those exactly as they were.
    const floorOfBand = n - 1 - JACKPOT_RUNGS;
    if (n <= JACKPOT_RUNGS + 1 || rung <= floorOfBand) return { rung, reachedBand: false, missedBand: false };
    // Earned the right to roll. Missing it drops you to the best rung BELOW the band — still a good cook,
    // still a real reward, just not the one everybody was farming.
    const won = Math.random() < JACKPOT_CHANCE;
    return { rung: won ? rung : floorOfBand, reachedBand: true, missedBand: !won, chance: JACKPOT_CHANCE };
}
// ── PREPPED INGREDIENTS ───────────────────────────────────────────────────────────────────────────
// The depth layer. Raw crops and fish go INTO these, and these go into the real dishes — so a legendary plate
// isn't "own three rare things", it's a chain you had to build. They live in the same pantry as everything else
// (kind 'prep'), which means one inventory, one screen and one set of rules rather than a parallel system.
export const PREPS = {
    p_flour:     { name: "Stoneground Flour", rarity: "common" },
    p_dough:     { name: "Risen Dough",       rarity: "common" },
    p_butter:    { name: "Churned Butter",    rarity: "common" },
    p_stock:     { name: "Fish Stock",        rarity: "common" },
    p_brine:     { name: "Brined Cockles",    rarity: "common" },
    p_jam:       { name: "Berry Jam",         rarity: "rare" },
    p_syrup:     { name: "Golden Syrup",      rarity: "rare" },
    p_puree:     { name: "Pumpkin Puree",     rarity: "rare" },
    p_wine:      { name: "Dark Wine",         rarity: "rare" },
    p_smoked:    { name: "Smoked Fillet",     rarity: "epic" },
    p_roe:       { name: "Cured Roe",         rarity: "epic" },
    p_chilli:    { name: "Urchin Fire Oil",   rarity: "epic" },
    p_essence:   { name: "Star Essence",      rarity: "legendary" },
    p_leviathan: { name: "Leviathan Marrow",  rarity: "legendary" },
    // ── THE MASTER'S TWO ───────────────────────────────────────────────────────────────────────────
    // Made only by tier-6 preps, which only exist for somebody holding the Master's Book. They are in THIS
    // table rather than a gated one because a pantry row has to be nameable: the gate is on learning the
    // recipe that makes them, and an ingredient the kitchen cannot name is a blank line in your own pantry.
    // They were missing entirely at first, which made every tier-6 dish uncookable in practice.
    p_emberash:  { name: "Ember Ash",         rarity: "mythic" },
    p_goldleaf:  { name: "Beaten Gold Leaf",  rarity: "mythic" },
    // The deep kitchen's one prep. Same reasoning as the Master's two directly above: the gate belongs on
    // the recipe that makes it, never on the pantry's ability to say its name — an ingredient the kitchen
    // cannot name is a blank line in your own stores, and that is how every tier-6 dish was uncookable
    // before those two were added.
    p_abyssoil:  { name: "Abyss Oil",         rarity: "legendary" },
};
export const prepMeta = (id) => PREPS[id] || null;

// ── BAIT ─────────────────────────────────────────────────────────────────────────────────────────────────────
// Twenty dishes the Kitchen cooks FOR THE WATER. A bait is not a third kind of thing bolted onto cooking — it
// is a dish whose output goes to the pantry like a prep, and whose only use is that fishing will spend one.
//
// WHAT IT DOES, MECHANICALLY. `tilt` is added to fishing's `rareTilt`, which is the multiplier already
// applied to every non-common species' odds:  weight = odds * (1 + rareTilt). That is the same number the
// Angling track, the Lure upgrade and a sea pet's bite feed, so bait is measured in a unit the game already
// has rather than inventing a parallel one. The Lure track tops out around 3 and Full Creel — a once-a-day
// ascension power — is worth 9, so the ladder below (1 → 7) sits deliberately underneath the best power in
// the game and above an ordinary upgrade.
//
// COOKING A BAIT IS A CHOICE, NOT A FREEBIE. Every one of these eats ingredients that could have been a dish
// instead, and the good ones eat the same legendary preps the top of the recipe book wants. That is the whole
// trade: a Star Essence spent on bait is a Star Essence not spent on the Kitchen's own ladder.
export const BAITS = {
    // Tier 1 — what you make out of what the farm already gives you.
    b_dough_ball:   { name: "Dough Ball",          rarity: "common",    tilt: 1.0, blurb: "It sinks, it swells, it works. Barely." },
    b_worm_pot:     { name: "Potted Worms",        rarity: "common",    tilt: 1.2, blurb: "Dug out of the carrot bed. Nobody watched." },
    b_bread_crust:  { name: "Baited Crust",        rarity: "common",    tilt: 1.4, blurb: "Yesterday's flatbread, put to better use." },
    b_corn_kernel:  { name: "Sweet Kernels",       rarity: "common",    tilt: 1.6, blurb: "Sweet enough that something always comes." },
    // Tier 2 — the first baits worth carrying.
    b_jam_paste:    { name: "Berry Paste",         rarity: "rare",      tilt: 2.0, blurb: "Sticky, red, and it clouds the water beautifully." },
    b_cockle_mash:  { name: "Cockle Mash",         rarity: "rare",      tilt: 2.3, blurb: "Brined, crushed, and frankly appalling." },
    b_syrup_pellet: { name: "Syrup Pellets",       rarity: "rare",      tilt: 2.6, blurb: "They dissolve slow and pull things up from the dark." },
    b_pumpkin_chum: { name: "Pumpkin Chum",        rarity: "rare",      tilt: 3.0, blurb: "A whole roast pumpkin, over the side." },
    // Tier 3 — you are fishing for something specific now.
    b_smoked_strip: { name: "Smoked Strips",       rarity: "epic",      tilt: 3.5, blurb: "Two days over green wood, cut thin." },
    b_roe_cluster:  { name: "Roe Cluster",         rarity: "epic",      tilt: 3.9, blurb: "Cured roe, bound in a knot of net." },
    b_wine_soaked:  { name: "Wine-Soaked Bait",    rarity: "epic",      tilt: 4.3, blurb: "Dark wine, six months in the barrel, wasted on fish." },
    b_fire_oil:     { name: "Fire-Oil Drizzle",    rarity: "epic",      tilt: 4.7, blurb: "Urchin oil. The water goes warm around it." },
    // Tier 4 — the good stuff, and it costs what the good stuff costs.
    b_glass_minnow: { name: "Glass Minnow",        rarity: "legendary", tilt: 5.1, blurb: "Carved, oiled, and it swims better than it should." },
    b_deep_lure:    { name: "Deepwater Lure",      rarity: "legendary", tilt: 5.5, blurb: "Weighted for the cold layer nothing ordinary visits." },
    b_marrow_paste: { name: "Marrow Paste",        rarity: "legendary", tilt: 5.9, blurb: "Leviathan marrow. It should not smell like that." },
    b_storm_chum:   { name: "Storm Chum",          rarity: "legendary", tilt: 6.3, blurb: "Only worth throwing when the sky is wrong." },
    // Tier 5 — four baits that are a decision, not a stock item.
    b_star_bait:    { name: "Star-Cut Bait",       rarity: "mythic",    tilt: 6.7, blurb: "Star fruit, cut on the cross. It glows under the surface." },
    b_kraken_ink:   { name: "Kraken Ink Chum",     rarity: "mythic",    tilt: 7.0, blurb: "Whatever comes for this was already looking for you." },
    b_tidewyrm_cut: { name: "Tidewyrm Cut",        rarity: "mythic",    tilt: 7.3, blurb: "You are using a monster to catch a monster." },
    b_leviathan_ch: { name: "Leviathan's Chum",    rarity: "mythic",    tilt: 7.6, blurb: "The whole bucket. The sea notices." },
};

export const baitById = (id) => BAITS[String(id || "")] || null;

// The recipe book itself is pure data and lives in its own module so consumables.js can read it without
// importing this one (see cooking-recipes.js). IMPORTED as well as re-exported: this file reads RECIPES and
// recipeById in a dozen places, and `export ... from` alone re-exports without binding either name here.
export { RECIPES, MASTER_RECIPES, recipeById, recipeBookFor };


// Where a recipe can drop from. Weighted by tier so the good ones stay rare.
//
// Nudged toward the bottom and middle of the book: 40/28/18/10/4 -> 46/32/20/9/3. This changes the MIX, not
// the volume — the audited ~1.9 recipes per member per week is untouched, so nothing about how often a recipe
// appears has moved. What shifts is which one you get. It matters most inside the upper bands, where a source
// that can teach tiers 3-5 now lands on tier 3 about 63% of the time instead of 56%.
// Tier 6 is rarer than Legendary by a wide margin. It has to be: there are eight master pages against a
// hundred-odd ordinary ones, they are only in range from the top chest, and the whole point of the book is
// that finishing it is a long job rather than a purchase.
const DROP_WEIGHT = { 1: 46, 2: 32, 3: 20, 4: 9, 5: 3, 6: 1 };

// ── WHERE RECIPES COME FROM ──────────────────────────────────────────────────────────────────────────────────
//
// They used to come from exactly ONE place: a 4% roll on a farm harvest. Everything else in the game — chests,
// digs, the boss, raids, the sea, the forge — dropped nothing, which made the whole recipe book a farming
// reward and left the top tiers reachable by grinding one screen.
//
// Each source now declares the BAND it can drop from. A wooden chest can't cough up a Legendary recipe no
// matter how many you open; the top tiers only come out of things you can't farm on demand — a boss kill, an
// ascendant chest, a deep dig, a raid win. That's what makes owning one mean something.
// Measured against real 7-day volumes (scripts/audit-recipe-rates.mjs), not guessed. The first pass ran at
// 194.8 recipes/wk across 55 active members = 3.54 each, a full 64-recipe book in 18 weeks — and chests plus
// harvest were 53% of every drop, so "spread it across all the systems" had in practice become "farm and open
// chests". These rates land ~1.9/member/wk (a book in ~33 weeks) with chests+harvest down to 42%.
//
// The high-VOLUME actions are cut hardest: harvest, chests, spin, pet bonding and salvage fire hundreds of
// times a week each, so a rate that looks small there swamps everything else. The low-volume, deliberate ones
// (digging, the forge, a rare deal) are RAISED — they were contributing single digits, which is exactly the
// problem, because those are the moments worth remembering.
//
// Re-run the audit after any change here; the tier BANDS below are separate and stay as they are — a wooden
// chest still cannot yield a Legendary, so the top tiers remain gated by band regardless of rate.
// WHERE A RECIPE CAN COME FROM — the tier BAND only. The odds are not here any more.
//
// This used to be a table of {min, max, chance}, and every feature called tryRecipeDrop() at the end of its
// handler: harvest a crop, roll a hidden 1.5%; open a chest, roll a hidden 2.5% ALONGSIDE whatever the chest
// actually contained. So a recipe was never something a system gave you — it was a coin flip bolted to the
// side of eighteen different handlers, which is exactly why finding one felt arbitrary. It wasn't the chest's
// loot table. It wasn't the wheel. It was a parallel lottery nobody could see.
//
// Now a recipe is an OUTCOME inside each feature's own reward table, drawn like any other prize, and the
// feature decides its own odds the same way it decides everything else it pays out. All that lives here is
// which tiers a given source is allowed to teach — a wooden chest still cannot cough up a Legendary recipe
// however many you open.
export const RECIPE_BANDS = {
    chest_wooden: { min: 1, max: 2 },
    chest_iron:   { min: 2, max: 3 },
    chest_gold:   { min: 2, max: 3 },
    // ── THE ONLY BAND THAT REACHES THE MASTER TIER ───────────────────────────────────────────────────
    // 6 rather than 5, and it is not a gate being loosened: the BOOK decides what is in range, so for
    // everybody who has not bought the Master's Book there is no tier 6 in their book and this reads
    // exactly as 3-5 always did. For an owner it is the one place master pages come from — the top chest,
    // and Sable's page behind the rope, which draws from this same band.
    chest_high:   { min: 3, max: 6 },   // mythic and above
    // ── ⚠️ THE TOP TWO TIERS ARE FOUND, NEVER FARMED ────────────────────────────────────────────────
    // Luke: "it should not give you the best tiers ... the top two tiers, you cannot get them unless you
    // find them naturally. You shouldn't be able to farm those. They're meant to be pretty rare."
    //
    // The casino's winnings ladder and Sable's page both drew `chest_high`, which reaches tier 6 — so the
    // rarest pages in the game, the eight Master ones included, were on a rung that pays out again every
    // time a number goes up. Eric won 5,693,534 and that entitled him to twelve of them; the complete book
    // arrived without him finding anything.
    //
    // This is the same shelf one tier short of the top. Tiers 5 and 6 now come only from a mythic-or-better
    // CHEST and from the weekly boss — things you open or beat, not things a total unlocks.
    //
    // ⚠️ IT IS A SEPARATE BAND ON PURPOSE. Lowering chest_high itself would have taken the top of the book
    // away from the chests as well, and a chest is exactly the "found naturally" case this is protecting.
    claimed_high: { min: 3, max: 4 },
    seam:         { min: 1, max: 3 },   // the mine's bag — a page pressed in the rock
    seam_deep:    { min: 3, max: 4 },   // a rich seam
    dig:          { min: 2, max: 3 },
    dig_deep:     { min: 3, max: 4 },
    fish:         { min: 1, max: 3 },   // a sealed bottle
    spin:         { min: 1, max: 3 },
    // ── THE COUNTER ──────────────────────────────────────────────────────────────────────────────────────
    // A page thrown in with a card purchase, scaled by the receipt the same way the rest of the haul is.
    // It tops out at 4: the Master tier and the Legendary pages stay where they were — bosses, raids and deep
    // seams — because a shop receipt is the ON-RAMP to the book, not a way to buy the end of it. Same
    // reasoning as the `shop` band directly below.
    patron_plain:  { min: 1, max: 2 },
    patron_good:   { min: 1, max: 3 },
    patron_rich:   { min: 2, max: 4 },
    patron_lavish: { min: 3, max: 4 },
    // ── NO `cook` BAND ───────────────────────────────────────────────────────────────────────────────────
    // Cooking used to teach recipes: a rung on the Hearty and Fine ladders, band 1-3, on the reasoning that
    // "cooking teaches you the next thing to cook". Luke's call to remove it. A dish now pays what a dish
    // pays — gold, parts, seeds, consumables, spins, chests — and the book is filled by the seven sources
    // that still teach: chests, fish, seams, digs, the wheel, raids and the boss.
    //
    // The band is gone with the rungs deliberately. A named band with no caller reads as a live source to
    // whoever audits the recipe economy next, and scripts/audit-recipe-rates.mjs counts exactly that.
    raid_win:     { min: 3, max: 4 },
    town_raid:    { min: 3, max: 4 },
    boss_kill:    { min: 4, max: 5 },   // weekly, shared, and the route to the top tiers
    // BOUGHT, with doubloons at the Quartermaster or laurels at the Armoury.
    //
    // ⚠️ THIS USED TO BE THE WHOLE BOOK (1-5), argued for on the grounds that DROP_WEIGHT leans hard on the
    // bottom anyway so a purchase was "reliably a tier 1 or 2 and just occasionally something you would never
    // otherwise see". Luke's call, and it is the better line: a shop is the ON-RAMP, not a lottery ticket for
    // Legendary pages. "this should only be active if you dont have the first 2 tiers, and only allow the
    // first 2 tiers to get from the button." The top tiers come from bosses, raids and deep seams, which is
    // where the interesting ones should come from.
    shop:         { min: 1, max: 2 },
};

// What a random recipe costs. The two prices hold the same ratio the pet stones already set (4,000 doubloons
// against 7,500 laurels), so neither counter is the obviously correct one to use — and the laurel price lands
// exactly on the Armoury's middle crate, which is the tier a permanent unlock belongs beside.
export const RECIPE_PRICE_DOUBLOONS = 400;
// 750 -> 2,500. Recipes were far and away the biggest laurel sink and priced like the smallest: 71 bought in
// three days against 24 Armoury crates in the same window, which is not a choice between two counters, it is one
// counter with a queue. At 750 a page cost less than a third of the cheapest crate while being the thing
// everybody actually wanted.
export const RECIPE_PRICE_LAURELS = 2500;

/**
 * Teach a recipe from a source's band. Call this WHEN THE FEATURE'S OWN TABLE HAS ALREADY DECIDED to pay one
 * out — there is no chance roll in here, on purpose. The odds belong to the chest, the wheel, the seam.
 *
 * Returns the recipe when it was new to them, else null (they already know everything in that band), so the
 * caller can fall back to another prize rather than paying out nothing.
 */
export async function grantRecipeReward(buyerId, band, { strict = false, favour = null } = {}) {
    const def = RECIPE_BANDS[band];
    if (!buyerId || !def) return null;
    // A page off the water leans to BAIT unless the caller says otherwise — see `favour` on rollRecipe for why
    // it is a lean and not a lock. Defaulted by band so every fishing drop point gets it without each one
    // having to remember; there are several and one of them would have been missed.
    const lean = favour || (band === "fish" ? "bait" : null);
    // `band` IS the source — every caller already passes the name of the thing that dropped it (spin, fish,
    // seam_deep, boss_kill, town_raid, a chest's tier). It was being used to pick the rarity and then thrown
    // away, which is why the card could never say where the page came from.
    return learnRecipe(buyerId, null, { min: def.min, max: def.max, strict, favour: lean }, band);
}

/**
 * Is there anything left to sell this member? Read BEFORE any currency is taken.
 *
 * A shop that charges for a book somebody has already finished is a shop that steals, and the alternative —
 * charge, roll, refund — leaves a hole where a crash between the two halves keeps the money. neon() has no
 * transactions (see the note in buyLocker), so the check has to come first and the grant has to be the very
 * next thing.
 */
/**
 * How much of the book they have, by tier.
 *
 * The shelf used to sell "a recipe" against no context at all: a heading, a sentence and a price. Sixty-four
 * pages exist and a member had no way to know that, no way to see how many they held, and therefore no reason
 * to want another one — the purchase was a coin toss with a price on it rather than a gap being filled.
 *
 * One query, counted in JS against the authored list, so the tier split cannot drift from RECIPES.
 */
// ── ⚠️ WHICH SHELVES THIS MEMBER MAY BE TAUGHT FROM ─────────────────────────────────────────────────────────
// Three unlocks, one question, asked in one place. Written out at each call site it would be three chances
// for a roll to quietly include a page whose ingredients the member cannot obtain — which is the exact
// failure the note above MASTER_RECIPES exists to prevent.
async function booksFor(buyerId) {
    if (!buyerId) return { master: false, charts: false, halloween: false };
    const [master, charts] = await Promise.all([
        hasUnlock(buyerId, "recipe_master").catch(() => false),
        hasUnlock(buyerId, "fish_deep").catch(() => false),
    ]);
    return { master, charts, halloween: halloweenOn(buyerId) };
}

export async function recipeProgress(buyerId) {
    // BUILT FROM THE MEMBER'S OWN BOOK. Tier 6 is not in anybody's denominator until they have bought it,
    // so "34 of 34" stays a real completion instead of quietly becoming 34 of 42.
    const books = await booksFor(buyerId);
    const book = recipeBookFor(books);
    const total = book.length;
    const tiers = TIERS.filter((t) => t.tier <= 5 || books.master).map((t) => ({
        tier: t.tier, name: t.name, color: t.color,
        total: book.filter((r) => r.tier === t.tier).length, known: 0,
    }));
    if (!buyerId) return { known: 0, total, tiers };
    const rows = await db.query(`SELECT recipe_id FROM mkt_recipe_known WHERE buyer_id = $1`, [buyerId]).catch(() => []);
    const have = new Set(rows.map((r) => r.recipe_id));
    for (const r of book) {
        if (!have.has(r.id)) continue;
        const t = tiers.find((x) => x.tier === r.tier);
        if (t) t.known += 1;
    }
    // What the SHOP can still teach, so the button and the server agree about when it is finished. Derived
    // from the band rather than hardcoded to "two", or the two would drift the moment the band moves.
    const shopBand = RECIPE_BANDS.shop;
    const inBand = tiers.filter((t) => t.tier >= shopBand.min && t.tier <= shopBand.max);
    return {
        known: tiers.reduce((n, t) => n + t.known, 0), total, tiers,
        shopKnown: inBand.reduce((n, t) => n + t.known, 0),
        shopTotal: inBand.reduce((n, t) => n + t.total, 0),
        shopTiers: inBand.map((t) => t.name),
    };
}

export async function hasUnknownRecipe(buyerId, band = null) {
    if (!buyerId) return false;
    const known = await db.query(`SELECT recipe_id FROM mkt_recipe_known WHERE buyer_id = $1`, [buyerId]).catch(() => []);
    // Against the member's OWN book, for the same reason the roll is: an owner who knows every ordinary page
    // in a band still has master pages to find in it, and this answering "no" would close the shop on them.
    const BOOK_FOR = recipeBookFor(await booksFor(buyerId));
    // ── ASK ABOUT THE TIERS THE SOURCE CAN ACTUALLY TEACH ────────────────────────────────────────────────
    // Counting the WHOLE book meant the shop stayed open, and charging, long after it had run out of anything
    // it was allowed to hand over — you would pay 2,500 laurels for a roll that could only fail.
    const def = band ? RECIPE_BANDS[band] : null;
    if (!def) return known.length < BOOK_FOR.length;
    const have = new Set((known || []).map((r) => r.recipe_id));
    return BOOK_FOR.some((r) => r.tier >= def.min && r.tier <= def.max && !have.has(r.id));
}

/**
 * Hand over a bought recipe. Returns the recipe, or null if they somehow knew them all by the time it ran.
 *
 * The REVEAL is not this function's business and is deliberately not returned to the caller to display: a
 * found recipe is pending state (see the note above pendingRecipeReveals), and the site-wide watcher pays it
 * out wherever the member happens to be standing. Buying one at the Quartermaster therefore gets exactly the
 * same card as finding one in a bottle, for free, and there is only ever one celebration to maintain.
 */
export async function grantBoughtRecipe(buyerId) {
    return grantRecipeReward(buyerId, "shop", { strict: true });
}

/**
 * A companion with the recipe_nose perk makes a feature's recipe outcome likelier. Features multiply their own
 * weight/chance by this rather than each re-reading the perk.
 */
export async function recipeLuck(buyerId) {
    try {
        const { getPetSystemPerk } = await import("@/lib/marketplace/pet-combat.js");
        const { groveToolPct } = await import("@/lib/marketplace/grove-tools.js");
        const [nose, knife] = await Promise.all([
            getPetSystemPerk(buyerId, "recipe_nose"),
            // The Grove's knife. Additive with the pet's nose rather than multiplied over it, which is the
            // same choice the pick and the rod made: both of these already stack with the band weights, and
            // a tool that scaled the product would be worth more than the kitchen.
            groveToolPct(buyerId, "knife").catch(() => 0),
        ]);
        const pct = (Number(nose) || 0) + (Number(knife) || 0);
        return pct > 0 ? 1 + pct / 100 : 1;
    } catch { return 1; }
}


/**
 * Roll a recipe the member doesn't know yet, optionally restricted to a tier band.
 *
 * Falls back to the full pool when the band is exhausted — once you know every Legendary recipe a boss kill
 * should still give you something rather than silently nothing.
 */
// `favour` LEANS THE ROLL TOWARD ONE KIND OF RECIPE WITHOUT LOCKING THE OTHERS OUT.
//
// A page found on the water should usually be a bait: that is the thing the sea teaches, it is the one recipe
// kind fishing itself consumes, and a bottle washing up with instructions for a Kraken Feast is a stranger
// story than one carrying a way to bait a hook. But "usually" is the point — pulling up a dish recipe out of
// the deep is a nice surprise and locking it to bait would turn a discovery into a vending machine.
//
// Implemented as a WEIGHT multiplier on the existing tier weights, so the tier bands, the already-known filter
// and the strict fallback all keep working exactly as they did.
const FAVOUR_MULT = 6;
export function rollRecipe(known = [], { min = 1, max = 5, strict = false, favour = null, book = RECIPES } = {}) {
    const have = new Set(known);
    // ── THE BOOK IS PASSED IN, NOT ASSUMED ───────────────────────────────────────────────────────────────
    // This read RECIPES directly, which is the ordinary book — tier 6 was not in it, so no source in the
    // game could ever roll a master page and the only way to hold one was the mass-teach that used to fire
    // on purchase. Handing the book in is what lets the Master's Book be an UNLOCK rather than a delivery:
    // an owner's book has tier 6 in it and everybody else's does not, so the same roll, from the same
    // sources, quietly reaches further for the people who bought the door.
    const all = book.filter((r) => !have.has(r.id));
    if (!all.length) return null;
    const banded = all.filter((r) => r.tier >= min && r.tier <= max);
    // ── `strict` REFUSES RATHER THAN WIDENS ──────────────────────────────────────────────────────────────
    // The fallback below is right for a chest or a boss: once you know every Legendary page, a kill should
    // still give you SOMETHING. It is wrong for a shop that is only allowed to sell two tiers — the buy gate
    // checks the band first, but a race (the last Hearty page learned elsewhere between the check and the
    // roll) would otherwise hand over a Legendary from a 2,500-laurel button that promised everyday cooking.
    if (!banded.length && strict) return null;
    const pool = banded.length ? banded : all;
    const weigh = (r) => (DROP_WEIGHT[r.tier] || 1) * (favour && r.kind === favour ? FAVOUR_MULT : 1);
    const total = pool.reduce((s, r) => s + weigh(r), 0);
    let n = Math.random() * total;
    for (const r of pool) { n -= weigh(r); if (n <= 0) return r; }
    return pool[pool.length - 1];
}

// ── INGREDIENTS ──────────────────────────────────────────────────────────────────────────────────────────────
// Everything resolves to a SPRITE, never an emoji. Raw ingredients reuse art the game already owns — crops from
// mkt_town_art (`crop_<id>_ripe`), fish from the PNGs on disk — and only the prepped ingredients and the dishes
// needed drawing. `fallback` is a sprite path too: if a sprite row is ever missing the answer is still a piece
// of our own art, not whatever glyph the player's phone happens to ship.
// ALL_CROPS, not SEEDS: a crossbred crop in the pantry is a real crop (see HYBRID_SEEDS in farm-crops.js).
const cropMeta = (ref) => ALL_CROPS[ref] || null;
// fishById, not FISH.find — a Deep Water species is a real ingredient once its owner has landed it, and
// failing to resolve one here would break that member's kitchen rather than protect anything. What is
// gated is CATCHING them; naming one already sitting in your pantry is not a leak.
const fishMeta = (ref) => fishById(ref) || null;
export function ingredientMeta(ref, sprites = {}) {
    const pr = PREPS[ref];
    if (pr) return { ref, kind: "prep", name: pr.name, fallback: KIND_FALLBACK.prep, rarity: pr.rarity, sprite: sprites[ref] || null };
    const ba = BAITS[ref];
    if (ba) return { ref, kind: "bait", name: ba.name, fallback: KIND_FALLBACK.prep, rarity: ba.rarity, sprite: sprites[ref] || null };
    const c = cropMeta(ref);
    if (c) return { ref, kind: "crop", name: c.name, fallback: KIND_FALLBACK.crop, rarity: c.rarity, sprite: sprites[`crop:${ref}`] || null };
    const f = fishMeta(ref);
    if (f) return { ref, kind: "fish", name: f.name, fallback: `/images/fish/${f.id}.png`, rarity: f.rarity, sprite: `/images/fish/${f.id}.png` };
    return { ref, kind: "crop", name: ref, fallback: KIND_FALLBACK.crop, rarity: "common", sprite: null };
}

/** Every sprite the Kitchen needs, in one read: cooking art keyed by ref, plus the crop art from the town. */
// Exported for the Market, which sells the same three kinds of goods and must draw them the same way. The
// crop keys are prefixed `crop:` and fish resolve to a path rather than a row — quietly rebuilding that
// mapping over there would be a second, slightly-wrong version of this map.
export async function cookingSprites() {
    const [own, crops] = await Promise.all([
        db.query(`SELECT ref, url FROM mkt_cooking_sprite`).catch(() => []),
        db.query(`SELECT art_key, url FROM mkt_town_art WHERE art_key LIKE 'crop_%_ripe'`).catch(() => []),
    ]);
    const map = Object.fromEntries(own.map((r) => [r.ref, r.url]));
    for (const c of crops) {
        const id = String(c.art_key).replace(/^crop_/, "").replace(/_ripe$/, "");
        map[`crop:${id}`] = c.url;
    }
    return map;
}

/** Add to the pantry. Called by the farm on harvest and by fishing on a landing. Best-effort, never throws. */
export async function addToPantry(buyerId, kind, ref, qty = 1) {
    if (!buyerId || !ref || qty <= 0) return;
    await db.query(
        `INSERT INTO mkt_pantry (buyer_id, kind, ref, qty) VALUES ($1, $2, $3, $4)
         ON CONFLICT (buyer_id, kind, ref) DO UPDATE SET qty = mkt_pantry.qty + EXCLUDED.qty`,
        [buyerId, kind, ref, Math.round(qty)]
    ).catch(() => {});
}

/**
 * What bait this member is carrying, ready for the picker that spends it.
 *
 * The tilt is read off the BAITS catalog rather than stored on the row, so the number the picker shows and the
 * number the cast applies are the same number — a bait cannot advertise a boost fishing does not pay.
 */
// ── WHAT COULD YOU MAKE, RIGHT NOW, WITHOUT LEAVING THE SCREEN ───────────────────────────────────────────────
// One answer, two callers. The water asks it about BAIT — you are standing at the rail with an empty bait box
// and the ingredients for three in your pantry, and the current answer is "walk to the Kitchen". The Kitchen
// asks it about PREPS — a dish wants Risen Dough you do not have, you have everything Risen Dough needs, and
// the current answer is "go and cook that first, then come back".
//
// Both are the same question and neither is worth a trip. Luke: "if we already know the ingredients you have
// and what bait recipes you have and which ones you can fulfill and how many of each, maybe we could just do
// it quickly from fishing" — and the same for preps inside a cook.
//
// `kinds` is a Set so the two callers ask for what they need and nothing else; `max` is how many times over
// your shelf could pay for it, which is the number that makes a "make three" button honest.
export async function cookableNow(buyerId, kinds = new Set(["bait"])) {
    if (!buyerId) return [];
    const [known, pantry, sprites] = await Promise.all([
        db.query(`SELECT recipe_id FROM mkt_recipe_known WHERE buyer_id = $1`, [buyerId]).catch(() => []),
        db.query(`SELECT ref, qty FROM mkt_pantry WHERE buyer_id = $1 AND qty > 0`, [buyerId]).catch(() => []),
        cookingSprites().catch(() => ({})),
    ]);
    const have = new Map(pantry.map((r) => [r.ref, Number(r.qty) || 0]));
    const knownIds = new Set(known.map((r) => r.recipe_id));
    const out = [];
    // FULL_BOOK, not RECIPES. Every row here is already gated on knownIds, so widening the source cannot show
    // anybody a page they do not hold — and narrowing it to the ordinary book meant a master or season recipe
    // you own was missing from the one list that answers "what can I cook right now".
    for (const r of FULL_BOOK) {
        if (!kinds.has(r.kind) || !knownIds.has(r.id)) continue;
        const need = Object.entries(r.need || {});
        if (!need.length) continue;
        // How many times over the shelf covers it. Zero means the row is still worth SHOWING — "you are two
        // Kelp short" is more use than the recipe silently not being there.
        let max = Infinity;
        const missing = [];
        for (const [ref, qty] of need) {
            const held = have.get(ref) || 0;
            max = Math.min(max, Math.floor(held / qty));
            if (held < qty) missing.push({ ...ingredientMeta(ref, sprites), need: qty, held });
        }
        const outMeta = ingredientMeta(r.out, sprites);
        out.push({
            id: r.id, kind: r.kind, name: r.name, tier: r.tier,
            makes: { ref: r.out, name: outMeta.name, sprite: outMeta.sprite || outMeta.fallback || null },
            sprite: sprites[r.id] || null,
            max: Number.isFinite(max) ? max : 0,
            missing,
            need: need.map(([ref, qty]) => ({ ...ingredientMeta(ref, sprites), qty, held: have.get(ref) || 0 })),
        });
    }
    // Best first: what you can actually make, then by how much of it.
    return out.sort((a, b) => (b.max > 0) - (a.max > 0) || b.max - a.max || a.tier - b.tier);
}

export async function baitStock(buyerId) {
    if (!buyerId) return [];
    const [rows, sprites] = await Promise.all([
        db.query(`SELECT ref, qty FROM mkt_pantry WHERE buyer_id = $1 AND kind = 'bait' AND qty > 0`, [buyerId]).catch(() => []),
        cookingSprites().catch(() => ({})),
    ]);
    return rows
        .map((r) => {
            const def = BAITS[r.ref];
            if (!def) return null;
            return { id: r.ref, name: def.name, rarity: def.rarity, tilt: def.tilt, blurb: def.blurb || "", qty: Number(r.qty) || 0, sprite: sprites[r.ref] || null };
        })
        .filter(Boolean)
        .sort((a, b) => a.tilt - b.tilt);
}

/**
 * Take exactly one thing off the shelf, or report that it was not there.
 *
 * The conditional `qty >= $3` is the whole of it: two casts fired at once cannot both spend the last bait,
 * because the second UPDATE matches no row and returns nothing. A read-then-write would have let them.
 */
export async function spendFromPantry(buyerId, kind, ref, qty = 1) {
    if (!buyerId || !ref || qty <= 0) return false;
    const got = await db.queryOne(
        `UPDATE mkt_pantry SET qty = qty - $4
          WHERE buyer_id = $1 AND kind = $2 AND ref = $3 AND qty >= $4 RETURNING qty`,
        [buyerId, kind, ref, Math.round(qty)]
    ).catch(() => null);
    return Boolean(got);
}

// ── SUBSTITUTING OFF THE SHELF ───────────────────────────────────────────────────────────────────────────────
// Two ascension powers let a recipe be satisfied with something other than what it asked for. Both need the
// same thing: pull `qty` units out of the pantry from whatever is actually on it.
//
// Biggest stack first, so a substitution eats the thing you have too much of rather than the last of something
// rare. Refs the recipe itself asked for are SKIPPED — otherwise a dish short on one line would quietly eat the
// ingredients it had already set aside for the others.
//
// All-or-nothing: if the shelf can't cover it, everything taken goes straight back. Returns the taken list in
// the same shape the caller's refund loop expects, or null.
const STANDING_RECIPE_PER_DAY = 2;
const SUBSTITUTION_PER_DAY = 3;
// The Tasting Menu's ceiling. A pantry-heavy feast can cover a lot of small recipes at once, and a menu that
// paid twenty rungs off one cook would out-earn every other power on the list by an order of magnitude.
const TASTING_MENU_MAX = 4;

async function takeAnyFromPantry(buyerId, qty, skip = {}) {
    const rows = await db.query(
        `SELECT ref, qty FROM mkt_pantry WHERE buyer_id = $1 AND qty > 0 ORDER BY qty DESC`,
        [buyerId]
    ).catch(() => []);
    const taken = [];
    let need = Math.max(0, Math.round(Number(qty) || 0));
    for (const r of rows) {
        if (need <= 0) break;
        if (skip[r.ref] != null) continue;
        const n = Math.min(need, Number(r.qty) || 0);
        if (n <= 0) continue;
        const got = await db.queryOne(
            `UPDATE mkt_pantry SET qty = qty - $3 WHERE buyer_id = $1 AND ref = $2 AND qty >= $3 RETURNING qty`,
            [buyerId, r.ref, n]
        ).catch(() => null);
        if (!got) continue;
        taken.push({ kind: ingredientMeta(r.ref).kind, ref: r.ref, qty: n });
        need -= n;
    }
    if (need > 0) {
        for (const t of taken) await addToPantry(buyerId, t.kind, t.ref, t.qty);
        return null;
    }
    return taken;
}

// ── THE REVEAL ───────────────────────────────────────────────────────────────────────────────────────────────
// Finding a recipe is PENDING STATE, not a return value.
//
// learnRecipe has always returned the recipe "so callers can announce it", and of the ~18 drop points most
// discarded it — boss kills, the forge, salvage, daily deals, pet bonds, raid wins and cooking itself all
// called it bare. The three that did keep it put it in an API response no client component read. The book just
// grew in silence.
//
// So the announcement stops being each caller's job. A row with celebrated_at IS NULL is a debt; the
// site-wide RecipeFoundWatcher pays it wherever the member happens to be, then acknowledges. A new drop point
// gets the celebration for free by doing nothing.

/** Recipes this member has found but never been shown, oldest first, with everything the modal needs. */
export async function pendingRecipeReveals(buyerId) {
    if (!buyerId) return [];
    const rows = await db.query(
        `SELECT recipe_id, source FROM mkt_recipe_known
          WHERE buyer_id = $1 AND celebrated_at IS NULL
          ORDER BY learned_at ASC LIMIT 5`,
        [buyerId]
    ).catch(() => []);
    if (!rows.length) return [];

    const sprites = await cookingSprites().catch(() => ({}));
    // ── AND WHERE IT LEAVES THE BOOK ────────────────────────────────────────────────────────────────────
    // The reveal used to be an island: a card with a dish on it, and nothing connecting it to the sixty-three
    // other pages. The single best thing about finding one is watching the count move, so the card is handed
    // the collection and counts UP to it on screen. `book.known` already includes everything in this batch —
    // the rows exist the moment they were learned — so each card in a queue subtracts its own position to
    // show the number as it stood when that page turned up.
    const book = await recipeProgress(buyerId).catch(() => null);
    return rows.map((r, i) => {
        const rec = recipeById(r.recipe_id);
        if (!rec) return null;
        const t = tierMeta(rec.tier);
        return {
            id: rec.id,
            name: rec.name,
            kind: rec.kind,
            flavor: rec.flavor,
            tier: rec.tier,
            tierName: t.name,
            tierColor: t.color,
            // "18 → 19 of 64", counted from where this specific page landed in the batch.
            book: book ? { total: book.total, before: Math.max(0, book.known - (rows.length - i)) } : null,
            source: r.source || null,
            sprite: sprites[rec.id] || null,
            fallback: rec.kind === "prep" ? KIND_FALLBACK.prep : KIND_FALLBACK.dish,
            // What it asks for, so the modal answers "can I cook this now?" instead of only "you found a thing".
            needs: Object.entries(rec.need).map(([ref, qty]) => {
                const m = ingredientMeta(ref, sprites);
                return { ref, qty, name: m.name, sprite: m.sprite, fallback: m.fallback };
            }),
            // A prep says what it produces; a dish pays from its tier's ladder.
            makes: rec.kind === "prep"
                ? { name: PREPS[rec.out]?.name || rec.out, sprite: sprites[rec.out] || null, fallback: KIND_FALLBACK.prep }
                : rec.kind === "bait"
                    ? { name: BAITS[rec.out]?.name || rec.out, sprite: sprites[rec.out] || null, fallback: KIND_FALLBACK.prep,
                        // The number is generated from the bait's own tilt rather than typed on the card, so a
                        // retune can never leave the Kitchen advertising a boost fishing does not pay.
                        note: `+${(BAITS[rec.out]?.tilt || 0).toFixed(1)} rarity when you cast with it` }
                    : null,
        };
    }).filter(Boolean);
}

/** Mark reveals as shown. Called the moment the modal opens, so it fires exactly once even if the tab dies. */
export async function ackRecipeReveals(buyerId, ids = []) {
    if (!buyerId) return { ok: false };
    const list = (Array.isArray(ids) ? ids : []).filter((x) => typeof x === "string").slice(0, 20);
    if (!list.length) return { ok: true, acked: 0 };
    await db.query(
        `UPDATE mkt_recipe_known SET celebrated_at = NOW()
          WHERE buyer_id = $1 AND celebrated_at IS NULL AND recipe_id = ANY($2)`,
        [buyerId, list]
    ).catch(() => {});
    return { ok: true, acked: list.length };
}

/** Teach a recipe. Returns the recipe when it was NEW to them, else null — so callers can announce it. */
export async function learnRecipe(buyerId, recipeId = null, band = undefined, source = null) {
    if (!buyerId) return null;
    const knownRows = await db.query(`SELECT recipe_id FROM mkt_recipe_known WHERE buyer_id = $1`, [buyerId]).catch(() => []);
    const known = knownRows.map((r) => r.recipe_id);
    // Which book this member is rolling out of, read at the moment of the roll rather than passed in by the
    // caller — every source in the game learns recipes through here, and a gate each of them had to remember
    // to apply is a gate one of them would forget.
    const rec = recipeId ? recipeById(recipeId) : rollRecipe(known, { ...(band || {}), book: recipeBookFor(await booksFor(buyerId)) });
    if (!rec || known.includes(rec.id)) return null;
    // ── AND WHERE IT CAME FROM ───────────────────────────────────────────────────────────────────────────
    // The reveal is site-wide and fires off a poll, so it can land a beat after the thing that dropped it —
    // and with nothing on the card naming the source, an explained drop is indistinguishable from a random
    // one. Recorded here so the card can say "Out of the wheel" rather than nothing at all.
    const ins = await db.queryOne(
        `INSERT INTO mkt_recipe_known (buyer_id, recipe_id, source) VALUES ($1, $2, $3) ON CONFLICT DO NOTHING RETURNING recipe_id`,
        [buyerId, rec.id, source || null]
    ).catch(() => null);
    if (!ins) return null;
    await trackActivity(buyerId, "recipe_learned", { recipe: rec.id, tier: rec.tier }).catch(() => {});
    await cookingBadges(buyerId).catch(() => {});
    return rec;
}

// Cooking badges are granted at the moment they're earned rather than through the auto-rule sweep, which is
// how fishing does it: the counters live on mkt_kitchen and mkt_recipe_known, not in getMemberMetrics, and
// duplicating them there just to drive a rule would be two sources of truth for the same number.
async function cookingBadges(buyerId, ctx = {}) {
    const row = await db.queryOne(
        `SELECT (SELECT COALESCE(cooks_total,0) FROM mkt_kitchen WHERE buyer_id = $1)::int AS cooks,
                (SELECT COALESCE(best_dish_tier,0) FROM mkt_kitchen WHERE buyer_id = $1)::int AS best,
                (SELECT COUNT(*) FROM mkt_recipe_known WHERE buyer_id = $1)::int AS recipes,
                (SELECT COALESCE(SUM(qty),0) FROM mkt_pantry WHERE buyer_id = $1)::int AS stock,
                (SELECT COALESCE(preps_total,0) FROM mkt_kitchen WHERE buyer_id = $1)::int AS preps,
                (SELECT COALESCE(tiers_cooked,0) FROM mkt_kitchen WHERE buyer_id = $1)::int AS tiers,
                (SELECT COALESCE(best_quality,0) FROM mkt_kitchen WHERE buyer_id = $1) AS bestq,
                (SELECT COALESCE(best_chain,0) FROM mkt_kitchen WHERE buyer_id = $1)::int AS bestchain`,
        [buyerId]
    ).catch(() => null);
    if (!row) return;
    const g = (slug) => grantEventBadge(buyerId, slug).catch(() => {});
    // THRESHOLDS. A badge is a milestone, not a participation token — the first pass handed out three of these
    // inside an afternoon. At five cooks a day these are roughly: a fortnight, a couple of months, half a year,
    // and a capstone you have to actually keep playing for.
    if (row.cooks >= 1) await g("cook_first");            // day one, deliberately — the "you found it" badge
    if (row.cooks >= 100) await g("cook_apprentice");     // ~3 weeks
    if (row.cooks >= 500) await g("cook_chef");           // ~3 months
    if (row.cooks >= 1000) await g("cook_thousand");      // ~6 months
    if (row.cooks >= 2500) await g("cook_master");        // the long one
    if (row.recipes >= 25) await g("cook_collector");
    if (row.recipes >= RECIPES.length) await g("cook_librarian");
    if (row.best >= 5) await g("cook_legendary");
    if (row.stock >= 500) await g("cook_forager");
    if (row.preps >= 200) await g("cook_prep");
    // 0b11111 = one dish cooked at every tier.
    if ((row.tiers & 31) === 31) await g("cook_every_tier");
    if (Number(row.bestq) >= 0.92) await g("cook_perfect");
    // FIVE, not ten. The minigame is five steps, so ten was unreachable — the badge could never be earned by
    // anyone. Five means every step of a cook graded Great or better: a genuinely clean run.
    if (row.bestchain >= 5) await g("cook_chain");
    if (ctx.recipeId === "r_grand_feast") await g("cook_grand");
    if (ctx.recipeId === "r_wolfs_table") await g("cook_wolfs");
    // MASTERY (kitchen-mastery.js) — gold stars on dishes. Tier-weighted thresholds, so it is counted here off
    // the per-recipe cook counts rather than in SQL.
    const cooked = await db.query(
        `SELECT recipe_id, COALESCE(times_cooked,0)::int AS n FROM mkt_recipe_known WHERE buyer_id = $1 AND times_cooked > 0`,
        [buyerId]).catch(() => []);
    const goldIds = new Set((cooked || []).filter((k) => {
        const rec = recipeById(k.recipe_id);
        return rec?.kind === "dish" && masteryFor(rec.tier, k.n).stars >= 3;
    }).map((k) => k.recipe_id));
    if (goldIds.size >= 10) await g("cook_signature");
    if (goldIds.size >= 30) await g("cook_house");
    const baseDishes = RECIPES.filter((r) => r.kind === "dish");
    if (baseDishes.length && baseDishes.every((r) => goldIds.has(r.id))) await g("cook_perfected");
}

// The three you start with. An empty recipe book is a dead screen — you can't cook, so you can't learn what
// cooking IS, so there's no reason to come back. These are all wheat/root basics you'll have ingredients for.
export const STARTER_RECIPES = ["k_flour", "r_porridge", "r_roast_roots"];

// WHERE a recipe is found. Derived rather than hand-tagged so it can't drift from the ingredients: a dish built
// out of fish is found at sea, a dish built out of crops is found in the field, and the top tiers come out of
// the same chests everything else rare does. Shown on the locked card so "undiscovered" is a lead, not a wall.
export function recipeSource(rec) {
    if (!rec) return { key: "farm", label: "Found while working the farm" };
    if (rec.secret) return { key: "experiment", label: "Discovered in the Experiment Pot" };
    const refs = Object.keys(rec.need || {});
    const fishy = refs.some((r) => r.startsWith("fish_"));
    if (rec.tier >= 5) return { key: "chest", label: "Gold & mythic chests, and the Gold Merchant" };
    if (rec.tier === 4) return { key: "chest", label: "Iron & gold chests, island digs and raids" };
    if (fishy) return { key: "sea", label: "Found while fishing and on voyages" };
    return { key: "farm", label: "Found while working the farm" };
}

const today = () => db.queryOne(`SELECT (NOW() AT TIME ZONE 'America/Chicago')::date::text AS d`).then((r) => r?.d);

async function kitchenRow(buyerId) {
    const created = await db.queryOne(
        `INSERT INTO mkt_kitchen (buyer_id) VALUES ($1) ON CONFLICT DO NOTHING RETURNING buyer_id`, [buyerId]
    ).catch(() => null);
    // First time through, hand over the basics. Done here rather than in a migration so it also covers anyone
    // who reaches the Kitchen later, and ON CONFLICT DO NOTHING means it can never re-grant.
    if (created) {
        for (const id of STARTER_RECIPES) {
            await db.query(`INSERT INTO mkt_recipe_known (buyer_id, recipe_id) VALUES ($1, $2) ON CONFLICT DO NOTHING`, [buyerId, id]).catch(() => {});
        }
    }
    return db.queryOne(
        `SELECT *, (cook_day = (NOW() AT TIME ZONE 'America/Chicago')::date) AS cooked_today FROM mkt_kitchen WHERE buyer_id = $1`,
        [buyerId]
    ).catch(() => null);
}

/** Everything the Kitchen screen needs, in one call. */
// ── THE FOUR PAGES EVERYBODY STARTS WITH ─────────────────────────────────────────────────────────────────────
// Bait shipped as twenty DROP-ONLY recipes in a pool of ninety-eight, and it is the only thing that feeds the
// fishing bait picker. Two days later the whole Den knew 564 recipes between them and exactly THREE of them
// were bait — so for practically everybody, including the owner, the picker simply never appeared and there
// was no way to find out why. Luke, trying his own feature: "there was no bait select, is this because I have
// no bait?" Yes, and there was no route to any.
//
// The four tier-1 baits are starter pages now — a dough ball, a pot of worms, a crust and some kernels, which
// are the tutorial of bait and read that way ("the first thing anybody learns to throw"). The other sixteen
// still drop. Same idea as the starter seed bag: the first rung of a ladder should not be a lottery ticket.
//
// Written on every kitchen open rather than once at signup, so the members who already exist get them without
// a migration and a re-run costs nothing.
const STARTER_BAIT = ["kb_dough_ball", "kb_worms", "kb_crust", "kb_kernels"];
async function grantStarterBait(buyerId) {
    if (!buyerId) return;
    await db.query(
        `INSERT INTO mkt_recipe_known (buyer_id, recipe_id, source)
         SELECT $1, r, 'starter' FROM unnest($2::text[]) AS r
         ON CONFLICT DO NOTHING`,
        [buyerId, STARTER_BAIT]
    ).catch(() => {});
}

export async function getKitchenState(buyerId) {
    if (!COOK_UNLOCKED(buyerId)) return { unlocked: false };
    await grantStarterBait(buyerId);
    const [row, pantryRows, knownRows, goldRow, sprites, art, conRows, chestArt, seedRows,
        subLeft, standingLeft] = await Promise.all([
        kitchenRow(buyerId),
        db.query(`SELECT kind, ref, qty FROM mkt_pantry WHERE buyer_id = $1 AND qty > 0`, [buyerId]).catch(() => []),
        db.query(`SELECT recipe_id, times_cooked FROM mkt_recipe_known WHERE buyer_id = $1`, [buyerId]).catch(() => []),
        db.queryOne(`SELECT COALESCE(gold,0) AS gold FROM mkt_buyer WHERE id = $1`, [buyerId]).catch(() => null),
        cookingSprites(),
        db.queryOne(`SELECT url FROM mkt_town_art WHERE art_key = 'kitchen'`).catch(() => null),
        db.query(`SELECT consumable_id, url FROM mkt_consumable_sprite`).catch(() => []),
        getChestArt().catch(() => ({})),
        // The SEED BAG. A crop you're short of is a very different situation depending on whether you already
        // hold its seed, and the farm's bag chips read "Carrot ×7" — the crop's name for what is actually a
        // seed. So "I need a carrot but the farm says I have 7" is the obvious reading, and the Kitchen was
        // silent about it. It can now say "plant one" instead of the generic "grow it on the farm".
        db.query(`SELECT seed_id, count FROM mkt_farm_seed WHERE buyer_id = $1 AND count > 0`, [buyerId]).catch(() => []),
        // ── ⚠️ THE TWO POWERS THAT COVER A SHORT LINE, READ WHERE THE BOARD IS BUILT ─────────────────────
        // ValkyrieSylve: "My ascendant belt says i can substitute one ingredient i dont have for one i do
        // have, however, theres is no way for me to use the ability when cooking. Nothing shows up for it."
        //
        // She is exactly right, and it is not a cosmetic gap — the ability was UNREACHABLE. The cook button
        // is disabled unless `canCook`, and `canCook` demanded every line be in the pantry. The Substitution
        // only fires when a line comes up SHORT, so the one state that triggers it was the one state the
        // button refused to let her reach. Both powers have worked in cook() since the day they shipped and
        // neither could ever be invoked from the screen.
        //
        // Read here rather than inside the recipe loop: one call per power per request, not one per recipe,
        // and powerUsesLeft returns 0 without a query at all when the power isn't worn.
        powerUsesLeft(buyerId, "substitution", SUBSTITUTION_PER_DAY).catch(() => 0),
        powerUsesLeft(buyerId, "standing_recipe", STANDING_RECIPE_PER_DAY).catch(() => 0),
    ]);
    // One bundle of art for every reward kind, built once per request rather than per recipe row.
    const rewardArt = {
        consumables: Object.fromEntries(conRows.map((r) => [r.consumable_id, r.url])),
        parts: Object.fromEntries(PART_TIERS.map((t) => [t.tier, t.sprite])),
        chests: Object.fromEntries(Object.entries(chestArt || {}).map(([k, v]) => [k, typeof v === "string" ? v : v?.url || null])),
        crops: sprites,
    };
    const have = new Map(pantryRows.map((r) => [r.ref, Number(r.qty)]));
    const seedBag = new Map(seedRows.map((r) => [r.seed_id, Number(r.count) || 0]));
    const cookedMap = new Map(knownRows.map((r) => [r.recipe_id, Number(r.times_cooked) || 0]));
    const usedToday = row?.cooked_today ? Number(row.cooks_today) || 0 : 0;

    // ── THE ORDINARY BOOK, PLUS WHATEVER ELSE YOU ACTUALLY HOLD ─────────────────────────────────────────
    // The kitchen lists every ordinary page whether you know it or not, because seeing what is still missing
    // is most of what the screen is for. That is exactly wrong for the two GATED books: a master page you have
    // not bought and a season page you have not climbed to must not be advertised (see casino-perks.js — "a
    // locked feature must not appear in a list"). So they are added only when `cookedMap` already has them,
    // which is the same known-set the rest of this function reads.
    //
    // Without this a recipe you own was not in your kitchen: learnable, cookable by id, and invisible.
    //
    // ── ⚠️ DERIVED FROM FULL_BOOK, NOT A LIST OF THE GATED BOOKS ────────────────────────────────────────
    // It WAS that list — `[...MASTER_RECIPES, ...SEASON_RECIPES]` — and it went stale the same night two more
    // gated books were added. The deep-water kitchen's seven pages and October's three went into FULL_BOOK,
    // into recipeBookFor and into every roll, and nobody thought to add them here, so a member could be
    // taught one, have it counted, and never find it at the stove. GrayKitsune, the morning after:
    //
    //   "I've obtained some of the new recipes but cannot find them in list when I go to cook things."
    //
    // Anything in the resolution book that is not in the base list is a gated page, whichever book it came
    // from — so a new one is covered the day it is authored and this line never needs editing again. The
    // `cookedMap.has` filter is still the gate: an unlearned page stays invisible.
    const alsoKnown = FULL_BOOK.filter((r) => !BASE_RECIPE_IDS.has(r.id) && cookedMap.has(r.id));
    const recipes = [...RECIPES, ...alsoKnown].map((r) => {
        const known = cookedMap.has(r.id);
        const need = Object.entries(r.need).map(([ref, qty]) => {
            const m = ingredientMeta(ref, sprites);
            const held = have.get(ref) || 0;
            // A prepped ingredient you're short of is not a dead end — say WHICH recipe makes it so the card
            // can link straight there. Raw ingredients get the place you go to gather them instead.
            const maker = m.kind === "prep" ? RECIPES.find((x) => x.out === ref) : null;
            // Seeds you hold for this crop. A recipe wants the HARVESTED produce, so holding the seed isn't
            // the same as having the ingredient — but it does change the advice from "go find one" to
            // "plant one", and it explains the mismatch on the spot.
            const seeds = m.kind === "crop" ? (seedBag.get(ref) || 0) : 0;
            return {
                ...m, qty, held, enough: held >= qty, seeds,
                madeBy: maker ? { id: maker.id, name: maker.name } : null,
                gather: m.kind === "crop"
                    ? { href: "/marketplace/farm", label: seeds > 0 ? `You have ${seeds} ${m.name} seed${seeds === 1 ? "" : "s"} — plant one and harvest it` : `Grow ${m.name} on the farm` }
                    : m.kind === "fish" ? { href: "/marketplace/fishing", label: "Catch it out at sea" } : null,
            };
        });
        // ── BAIT HAS AN `out` TOO ────────────────────────────────────────────────────────────────────────
        // This asked "is it a prep?" when the real question is "does it make a specific thing?". Bait does —
        // it is shaped exactly like a prep, which its own definition says — so it fell through to `null`, and
        // a null `makes` is what the card treats as "this rolls a reward ladder". A bait recipe therefore
        // opened onto the dish ladder's explanation followed by an EMPTY ladder, and never once named the bait
        // it produces or what that bait is worth.
        const outMeta = (r.kind === "prep" || r.kind === "bait") ? ingredientMeta(r.out, sprites) : null;
        const outBait = r.kind === "bait" ? BAITS[r.out] : null;
        return {
            id: r.id, name: r.name, tier: r.tier, flavor: r.flavor, kind: r.kind,
            sprite: sprites[r.id] || null,
            tierName: tierMeta(r.tier).name, tierColor: tierMeta(r.tier).color,
            known, timesCooked: cookedMap.get(r.id) || 0,
            // Bronze / silver / gold from cooking it (kitchen-mastery.js). Dishes only: a prep has no ladder.
            mastery: r.kind === "dish" ? masteryFor(r.tier, cookedMap.get(r.id) || 0) : null,
            // Shown on a LOCKED card too: what it is, what it's for, and where to go looking.
            source: recipeSource(r),
            // A prep says exactly what it makes; a dish says which pool it rolls from. Either way there is no
            // guessing about what pressing the button gets you.
            // `note` is what the card says about it. A prep is an ingredient for the next recipe; a bait is
            // spent on a cast and its whole point is the rarity it buys you, so it says the number.
            makes: outMeta ? {
                ref: outMeta.ref, name: outMeta.name, sprite: outMeta.sprite,
                note: outBait
                    ? `bait for the water, worth +${(outBait.tilt || 0).toFixed(1)} rarity on a cast.`
                    : "a prepped ingredient other recipes call for.",
            } : null,
            // What a dish can actually pay, with the gold floor stated separately — the roll is a bonus ON TOP
            // of a guaranteed purse, and hiding that made cooking look like a lottery with a lot of blanks.
            // What the PLATE is worth to a pet. The ladder below is what the cook pays; this is the dish itself,
            // which you keep and can feed. Sent per recipe so the card can state the number before you spend
            // the ingredients — the reveal already says it afterwards, which is the wrong end for a decision.
            petXp: r.kind === "dish" ? dishPetXp(r.tier) : 0,
            // What it does if you EAT it instead (meals.js) — the other use a dish has.
            meal: r.kind === "dish" ? { name: mealEffect(r.id)?.name || null, text: mealText(r.id) } : null,
            payout: r.kind === "dish" ? {
                // In LADDER order — bottom rung first. Sorting by anything else would go straight back to
                // implying a lottery.
                pool: tierMeta(r.tier).rewards.map((x, i) => ({ ...rewardLabel(x, rewardArt), rung: i + 1 })),
            } : null,
            need,   // shown whether known or not — what a recipe wants is the useful half of the hint
            canCook: known && need.every((n) => n.enough),
            // ── WHAT A POWER WOULD COVER, SAID BEFORE THE BUTTON IS PRESSED ──────────────────────────
            // Mirrors cook()'s loop exactly, because a promise the card makes and the kitchen then breaks is
            // worse than no promise. In that loop a short line is paid for with the FULL line quantity taken
            // from anything else on the shelf, never the shortfall — the pantry UPDATE failed, so nothing was
            // deducted for that line — and `takeAnyFromPantry` skips every ref the recipe itself asked for so
            // a dish cannot eat the ingredients it had already set aside.
            //
            // The Standing Recipe is claimed once and then covers every short line; The Substitution is
            // claimed once and covers exactly ONE. So standing is tried first and only falls through to the
            // substitution when a single line is short.
            cover: (() => {
                if (!known || need.every((n) => n.enough)) return null;
                const short = need.filter((n) => !n.enough);
                let spare = 0;
                for (const [ref, qty] of have) { if (r.need[ref] == null) spare += Number(qty) || 0; }
                const want = short.reduce((a, n) => a + n.qty, 0);
                if (standingLeft > 0 && spare >= want) {
                    return { power: "standing_recipe", name: ASCENSION_POWERS.standing_recipe.name,
                        uses: standingLeft, lines: short.map((n) => n.name) };
                }
                if (subLeft > 0 && short.length === 1 && spare >= short[0].qty) {
                    return { power: "substitution", name: ASCENSION_POWERS.substitution.name,
                        uses: subLeft, lines: [short[0].name] };
                }
                return null;
            })(),
            // ── COULD IT COOK IF IT MADE ITS OWN PREPS FIRST? ────────────────────────────────────────
            // Named on the recipe so the card can offer the chain without a second round trip, and so the
            // button can say what it will actually do — "makes 2 Risen Dough first" rather than a bare
            // "cook" that quietly spends four other things. Only counts a prep this member KNOWS and can
            // afford; one level deep, matching cookWithPrereqs.
            chainable: (() => {
                if (!known || need.every((n) => n.enough)) return null;
                const spend = new Map(have);
                const steps = [];
                for (const n of need) {
                    const short = n.qty - n.held;
                    if (short <= 0) continue;
                    const maker = RECIPES.find((x) => x.out === n.ref && (x.kind === "prep" || x.kind === "bait"));
                    if (!maker || !cookedMap.has(maker.id)) return null;
                    for (let i = 0; i < short; i += 1) {
                        const ok = Object.entries(maker.need || {}).every(([r2, q2]) => (spend.get(r2) || 0) >= q2);
                        if (!ok) return null;
                        for (const [r2, q2] of Object.entries(maker.need || {})) spend.set(r2, (spend.get(r2) || 0) - q2);
                        steps.push(maker.name);
                    }
                }
                if (!steps.length) return null;
                // Counted, not listed twice — "2x Risen Dough" rather than the same name printed twice.
                const tally = steps.reduce((m, x) => m.set(x, (m.get(x) || 0) + 1), new Map());
                return { steps: [...tally].map(([name, n]) => ({ name, n })) };
            })(),
        };
    }).sort((a, b) => a.tier - b.tier || a.name.localeCompare(b.name));

    // ── AND WHETHER SOMEBODY IS SELLING THE ONE YOU ARE SHORT OF ─────────────────────────────────────────
    // Standing in a recipe missing one Manta Ray, the useful answer is not "catch it out at sea" when three
    // are sitting on the board a tap away. Luke: "if I'm missing an ingredient but it's on the market it
    // should tell me and allow me to buy it from here."
    //
    // ONE query for the whole screen, not one per recipe: the refs are collected across every known recipe
    // first. Only shortfalls on recipes you KNOW — a locked recipe's ingredient list is a hint, not a
    // shopping list, and offering to buy for it would sell people goods for a dish they cannot cook.
    //
    // Imported dynamically because market.js imports THIS file for ingredientMeta and the pantry; a static
    // import here would close that circle.
    const shortRefs = [];
    for (const r of recipes) {
        if (!r.known) continue;
        for (const n of r.need) if (!n.enough) shortRefs.push(n.ref);
    }
    if (shortRefs.length) {
        const { marketStallsByRef } = await import("@/lib/marketplace/market.js");
        const stalls = await marketStallsByRef(buyerId, shortRefs).catch(() => ({}));
        for (const r of recipes) {
            if (!r.known) continue;
            for (const n of r.need) {
                const lots = !n.enough ? stalls[n.ref] : null;
                if (!lots || !lots.length) continue;
                n.market = {
                    lots,                                                   // cheapest first, already ordered
                    units: lots.reduce((a, l) => a + l.qty, 0),             // everything on the board, by unit
                    from: lots[0].unitGold,                                 // cheapest per-unit price showing
                    shortBy: Math.max(0, n.qty - n.held),
                };
            }
        }
    }

    return {
        unlocked: true,
        art: art?.url || null,
        // THE KETTLE. Its stage is your TOTAL upgrade levels across all four tracks (0-20), so every purchase
        // moves you toward a visibly better pot instead of only a number in a list. Five stages, back-loaded so
        // the last one is genuinely earned.
        kettle: (() => {
            const total = Object.values(TRACK_COL).reduce((n, col) => n + (Number(row?.[col]) || 0), 0);
            const stage = total >= 16 ? 5 : total >= 11 ? 4 : total >= 6 ? 3 : total >= 2 ? 2 : 1;
            const next = [2, 6, 11, 16][stage - 1] ?? null;
            return { stage, total, max: 20, sprite: sprites[`kettle_${stage}`] || null, nextAt: stage < 5 ? next : null };
        })(),
        gold: Number(goldRow?.gold) || 0,
        level: Math.floor(Math.sqrt((Number(row?.cook_xp) || 0) / 40)) + 1,
        cookXp: Number(row?.cook_xp) || 0,
        cooksTotal: Number(row?.cooks_total) || 0,
        bestTier: Number(row?.best_dish_tier) || 0,
        bestQuality: Number(row?.best_quality) || 0,
        bestChain: Number(row?.best_chain) || 0,
        prepsTotal: Number(row?.preps_total) || 0,
        // Kept as a count of what you've done today, NOT an allowance. There is no cap; `left` is gone rather
        // than set to Infinity, so anything still reading it fails loudly instead of quietly gating a button.
        cooks: { today: usedToday },
        pantry: pantryRows
            .map((r) => ({ ...ingredientMeta(r.ref, sprites), qty: Number(r.qty) }))
            .sort((a, b) => a.kind.localeCompare(b.kind) || b.qty - a.qty),
        pantryTotal: pantryRows.reduce((s, r) => s + Number(r.qty), 0),
        recipes,
        // ── BOTH NUMBERS OFF THE SAME LIST, OR THEY CANNOT ADD UP ────────────────────────────────────
        // ⚠️ `known` was knownRows.length (every page you hold, master and season pages included) while
        // `recipeTotal` was RECIPES.length (the ordinary book alone) — two counts of two different books
        // printed as one fraction. ValkyrieSylve: "Recipe page says it's 96/98 recipes, but when hiding
        // recipes, it says 3 are hidden. Is there a secret 99th recipe?" There is not: she held 95 of the
        // 98 ordinary pages plus one season page, so 95 + 3 hidden = 98 and the numerator was counting a
        // page the denominator had never heard of. SoullessShiitake worked that out in-channel before I
        // got to it, which is the third time this month somebody has answered a report for me.
        //
        // `recipes` is the list the screen draws and the list `hiddenCount` counts, so both halves of the
        // fraction come off it now and found + hidden is the total by construction.
        known: recipes.filter((r) => r.known).length,
        recipeTotal: recipes.length,
        tracks: Object.entries(COOK_TRACKS).map(([id, def]) => {
            const level = Number(row?.[TRACK_COL[id]]) || 0;
            return {
                id, name: def.name, icon: def.icon, desc: def.desc, kind: def.kind,
                level, max: def.max, maxed: level >= def.max, cost: trackCost(level),
                valueNow: trackValue(id, level), valueNext: trackValue(id, level + 1), cap: def.cap,
            };
        }),
        // The tier rule, surfaced so it never has to be guessed at from play.
        bump: {
            chance: Math.min(0.95, trackValue("heat", row?.heat_level) + 0.18),
            flawlessAt: 92,
        },
        isOwner: isOwner(buyerId),
        // MEALS (meals.js): what you are eating now, and the dishes you could eat.
        meal: await activeMeal(buyerId).catch(() => null),
        table: await dishShelf(buyerId).catch(() => []),
        // The Experiment Pot's notebook. Dynamic: kitchen-experiment.js imports this file for the pantry.
        experiment: await import("@/lib/marketplace/kitchen-experiment.js").then((m) => m.experimentState(buyerId)).catch(() => null),
    };
}

/**
 * Cook a dish.
 *
 * Ingredients are taken with a CONDITIONAL update per line — `qty = qty - n WHERE qty >= n` — so a double-tap
 * can't cook twice off one set of ingredients. The daily counter is claimed the same way, before anything is
 * granted, for the same reason.
 */
// ── COOK THE THINGS THE THING NEEDS ──────────────────────────────────────────────────────────────────────────
// A dish that wants two Risen Dough and finds none used to be a dead end with a link on it: go to the prep,
// cook it, come back, find your place again. Every ingredient of that dough was already on the shelf. Luke:
// "if you have prep ingredients you need that you have the ingredients to make, maybe instead of having to go
// make them you could just make them as all as part of one transaction."
//
// A LOOP OVER cookRecipe AND NOTHING ELSE. Every portion roll, every pet bonus, every power, every XP line is
// the ordinary cook — a second implementation of "what does cooking a prep give you" would drift, and it would
// drift on the path nobody watches. Preps are one press now (they have no ladder to roll), so each runs at
// quality 1, exactly as pressing the button would.
//
// ONE LEVEL DEEP, deliberately. A prep whose own ingredients are preps you also lack is a chain nobody asked
// for and a spend nobody can see the end of; that case still says what is missing and sends you to the recipe.
//
// It is NOT atomic, because nothing here can be — the driver has no transactions (see market.js). Each prep is
// its own guarded spend, so the worst case is that the preps got made and the dish did not, which leaves you
// holding the preps. That is the failure worth having.
export async function cookWithPrereqs(buyerId, recipeId, { quality = null, chain = 0 } = {}) {
    const rec = recipeById(recipeId);
    if (!rec) return { ok: false, error: "unknown_recipe" };

    const [pantry, known] = await Promise.all([
        db.query(`SELECT ref, qty FROM mkt_pantry WHERE buyer_id = $1 AND qty > 0`, [buyerId]).catch(() => []),
        db.query(`SELECT recipe_id FROM mkt_recipe_known WHERE buyer_id = $1`, [buyerId]).catch(() => []),
    ]);
    const have = new Map(pantry.map((r) => [r.ref, Number(r.qty) || 0]));
    const knownIds = new Set(known.map((r) => r.recipe_id));

    // What this dish is short of, and which of those shortfalls a recipe you KNOW could cover.
    const made = [];
    for (const [ref, qty] of Object.entries(rec.need || {})) {
        const short = qty - (have.get(ref) || 0);
        if (short <= 0) continue;
        const maker = RECIPES.find((x) => x.out === ref && (x.kind === "prep" || x.kind === "bait"));
        if (!maker || !knownIds.has(maker.id)) continue;
        // Can the shelf pay for the maker, `short` times over? Checked against a WORKING copy of the pantry so
        // two preps competing for the same flour cannot both be promised.
        for (let i = 0; i < short; i += 1) {
            const affordable = Object.entries(maker.need || {}).every(([r2, q2]) => (have.get(r2) || 0) >= q2);
            if (!affordable) break;
            // eslint-disable-next-line no-await-in-loop
            const r = await cookRecipe(buyerId, maker.id, { quality: 1, chain: 0 });
            if (!r?.ok) break;
            for (const [r2, q2] of Object.entries(maker.need || {})) have.set(r2, (have.get(r2) || 0) - q2);
            have.set(ref, (have.get(ref) || 0) + (r.portions || 1));
            made.push({ id: maker.id, name: maker.name, out: ref, portions: r.portions || 1 });
        }
    }

    const res = await cookRecipe(buyerId, recipeId, { quality, chain });
    // The preps are reported whether or not the dish went through, because they were really cooked and the
    // ingredients really left the shelf. A silent spend is the one outcome this must never produce.
    return { ...res, prereqs: made };
}

export async function cookRecipe(buyerId, recipeId, { quality = null, chain = 0 } = {}) {
    if (!COOK_UNLOCKED(buyerId)) return { ok: false, error: "locked" };
    const rec = recipeById(recipeId);
    if (!rec) return { ok: false, error: "unknown_recipe" };

    const knownRow = await db.queryOne(`SELECT recipe_id, COALESCE(times_cooked, 0) AS times_cooked FROM mkt_recipe_known WHERE buyer_id = $1 AND recipe_id = $2`, [buyerId, recipeId]).catch(() => null);
    if (!knownRow) return { ok: false, error: "not_learned" };

    const row = await kitchenRow(buyerId);
    const day = await today();
    // Count the cook. This used to be a CLAIM — the same statement with `AND cooks_today < $3`, which is what
    // enforced the daily cap. With the cap gone it is pure telemetry: it still rolls over at midnight CT so
    // "cooked today" means what it says, and it can no longer refuse anybody a cook.
    await db.query(
        `UPDATE mkt_kitchen
            SET cooks_today = CASE WHEN cook_day IS DISTINCT FROM $2::date THEN 1 ELSE cooks_today + 1 END,
                cook_day = $2::date, updated_at = NOW()
          WHERE buyer_id = $1`,
        [buyerId, day]
    ).catch(() => {});

    // The Larder can spare the ingredients entirely — rolled once for the whole dish, not per line, so a cook
    // either costs you everything it should or nothing at all.
    // Read once, up here, because the Larder roll below needs it too — and `a < b + c || 0` parses as
    // `(a < b + c) || 0`, so writing it inline both double-queried and silently discarded the pet's help.
    const petBonus = await petCookBonus(buyerId).catch(() => ({}));
    // MUST be resolved here, above the Larder roll. This block used to sit ~40 lines further down, next to the
    // heat/portion rolls that also read it — but the Larder roll on the very next line reads .larder, and `let`
    // hoists WITHOUT initialising, so every cook died on "Cannot access 'equippedKitchen' before initialization"
    // before it could return anything. The route 500'd, the client saw no `ok`, and no result card was ever
    // shown. Keep this above the first read: the four kitchen perks are one fact and belong together, up front.
    let equippedKitchen = { heat: 0, larder: 0, portion: 0, prep: 0 };
    try {
        const { getPetSystemPerk } = await import("@/lib/marketplace/pet-combat.js");
        const [h, l, po, pr] = await Promise.all([
            getPetSystemPerk(buyerId, "kitchen_heat"),
            getPetSystemPerk(buyerId, "kitchen_larder"),
            getPetSystemPerk(buyerId, "kitchen_portion"),
            getPetSystemPerk(buyerId, "kitchen_prep"),
        ]);
        equippedKitchen = { heat: h, larder: l, portion: po, prep: pr };
    } catch { /* no companion, no bonus */ }
    // ── ASCENSION POWERS ON A COOK ───────────────────────────────────────────────────────────────────────
    // The Banked Fire makes every third cook free. Counted off the member's own cook tally rather than a die,
    // so "every third" is literally every third — a roll would have made it a 1-in-3 chance, which is a
    // different promise and a worse one.
    const cookPowers = await equippedPowers(buyerId);
    const bankedFire = cookPowers.has("banked_fire") && ((Number(row?.cooks_total) || 0) + 1) % 3 === 0;
    const freeCook = bankedFire
        || Math.random() < trackValue("larder", row?.larder_level) + (petBonus.thrifty || 0) + equippedKitchen.larder / 100;
    const substituted = [];
    if (!freeCook) {
        const taken = [];
        // The Standing Recipe (twice a day, the whole dish) and The Substitution (three times a day, ONE
        // line) both cover a short ingredient out of whatever else is on the shelf. Claimed LAZILY — only
        // once a line actually comes up short — so a day's uses are never spent on a cook that had the
        // ingredients all along.
        let standing = null;   // null = not asked yet, so the claim happens at most once per cook
        let subUsed = false;
        for (const [ref, qty] of Object.entries(rec.need)) {
            const meta = ingredientMeta(ref);
            const got = await db.queryOne(
                `UPDATE mkt_pantry SET qty = qty - $3 WHERE buyer_id = $1 AND ref = $2 AND qty >= $3 RETURNING qty`,
                [buyerId, ref, qty]
            ).catch(() => null);
            if (got) { taken.push({ kind: meta.kind, ref, qty }); continue; }

            if (standing === null && cookPowers.has("standing_recipe")) {
                standing = await claimPowerUse(buyerId, "standing_recipe", STANDING_RECIPE_PER_DAY);
            }
            let subbed = standing ? await takeAnyFromPantry(buyerId, qty, rec.need) : null;
            let by = subbed ? "standing_recipe" : null;
            if (!subbed && !subUsed && cookPowers.has("substitution")
                && (await claimPowerUse(buyerId, "substitution", SUBSTITUTION_PER_DAY))) {
                subUsed = true;
                subbed = await takeAnyFromPantry(buyerId, qty, rec.need);
                if (subbed) by = "substitution";
            }
            if (subbed) {
                taken.push(...subbed);
                // ⚠️ SAY IT HAPPENED. An ability whose only evidence is a line item NOT appearing is an
                // ability nobody believes they have — which is the complaint that reopened this code.
                // Named with what it covered and what it ate, so the trade is legible after the fact.
                substituted.push({
                    power: by, name: ASCENSION_POWERS[by].name, need: meta.name,
                    used: subbed.map((t) => `${t.qty}× ${ingredientMeta(t.ref).name}`),
                });
                continue;
            }

            // Put back whatever we already took — a half-consumed cook is worse than a failed one.
            for (const t of taken) await addToPantry(buyerId, t.kind, t.ref, t.qty);
            await db.query(`UPDATE mkt_kitchen SET cooks_today = GREATEST(0, cooks_today - 1) WHERE buyer_id = $1`, [buyerId]).catch(() => {});
            return { ok: false, error: "missing_ingredients", missing: meta.name };
        }
    }

    // ── OUTCOME ──────────────────────────────────────────────────────────────────────────────────────────
    // `quality` is the timing run, 0..1, exactly like the forge's temper. It is clamped and treated as
    // UNTRUSTED — it arrives from the client, so it can only ever improve the odds within fixed bounds, never
    // hand out a tier directly. A cook with no minigame result (an old client, a scripted call) is treated as
    // an average run rather than a failure.
    const conSprites = Object.fromEntries(
        (await db.query(`SELECT consumable_id, url FROM mkt_consumable_sprite`).catch(() => [])).map((r) => [r.consumable_id, r.url])
    );
    // Chef's Pick: one dish a day is cooked to perfect timing without playing the minigame. Claimed atomically
    // so it is genuinely once — a rationed power resolved by a plain read would double on a double-tap.
    const chefsPick = await claimPowerUse(buyerId, "chef_s_pick");
    const q = chefsPick ? 1 : (quality == null ? 0.5 : Math.max(0, Math.min(1, Number(quality) || 0)));
    const chainN = Math.max(0, Math.min(50, Math.floor(Number(chain) || 0)));

    // HOW YOU REACH A HIGHER TIER — the rule, in one place, because it wasn't obvious from playing:
    //
    //   · The RECIPE sets the floor. A tier-2 recipe pays from the tier-2 table no matter how well you cook it.
    //   · A good run buys a CHANCE at one tier higher, stacked with the Heat track and the Hearth Cat.
    //   · A FLAWLESS run (92%+) guarantees it.
    //
    // So the ceiling is the recipe you have the ingredients for, +1 — never "five taps for the best table". The
    // guarantee at the top is the point of the minigame having a skill ceiling at all: without it a perfect run
    // was a coin flip, which makes practising feel pointless.
    const FLAWLESS = 0.92;
    const bumpChance = trackValue("heat", row?.heat_level) + Math.max(0, q - 0.5) * 0.36 + (petBonus.hot_hands || 0) + equippedKitchen.heat / 100;
    // The Hot Stone is a flat one-in-three tier bump on top of whatever Heat and the Hearth Cat already buy.
    const bumped = q >= FLAWLESS || Math.random() < bumpChance || (cookPowers.has("hot_stone") && oneIn(3));
    const tier = Math.min(TIERS.length, rec.tier + (bumped ? 1 : 0));

    let made = null;
    let goldPaid = 0;
    const alsoMade = [];   // The Tasting Menu's ride-along dishes, so the result card can name them
    let portions = 1 + (Math.random() < trackValue("season", row?.season_level) + Math.max(0, q - 0.7) * 0.3 + (petBonus.generous || 0) + equippedKitchen.portion / 100 ? 1 : 0);
    // The Copper Pot is a second helping one cook in four; The Big Pot makes the helping itself bigger one in
    // three. Two different levers on purpose — portions is "how many", potLift is "how much of each".
    if (cookPowers.has("copper_pot") && oneIn(4)) portions += 1;

    // THE BIG POT. Seasoning gives you a second DISH; the pot makes the dish you cooked BIGGER. It multiplies
    // the serving rather than rolling for one, so every level is felt on every cook instead of being a coin
    // flip you mostly lose.
    //
    // serve() folds the second helping and the pot size into one number, and rounds PROBABILISTICALLY: at +30%
    // a two-part reward is 2.6, which pays 3 about sixty percent of the time instead of always truncating to 2.
    // Flat rounding would have thrown away the entire upgrade on every reward small enough to matter.
    // Big Pot no longer touches quantity — see the note on the track table. It rides on cooking XP now, so
    // `serve` is portions only and potLift is applied where the XP is worked out.
    const potLift = trackValue("batch", row?.batch_level) + (cookPowers.has("big_pot") && oneIn(3) ? 1 : 0);
    const potMult = 1;
    const serve = (n) => {
        const exact = Math.max(0, Number(n) || 0) * portions * potMult;
        const whole = Math.floor(exact);
        return Math.max(1, whole + (Math.random() < exact - whole ? 1 : 0));
    };

    const spriteMap = await cookingSprites();
    if (rec.kind === "bait") {
        // ── COOKED FOR THE WATER ─────────────────────────────────────────────────────────────────────────
        // A bait lands in the pantry like a prep, because that is the shape of it: a thing you cook in order
        // to spend it somewhere else. It gets the portion roll for the same reason every other output does —
        // a good cook makes more of what they were making.
        const b = BAITS[rec.out] || {};
        await addToPantry(buyerId, "bait", rec.out, serve(1));
        made = {
            kind: "bait", id: rec.out, name: b.name || rec.out,
            desc: `Bait for the water — worth +${(b.tilt || 0).toFixed(1)} rarity on a cast.`,
            rarity: b.rarity || "common", sprite: spriteMap[rec.out] || null,
        };
    } else if (rec.kind === "prep") {
        // A prep hands back an INGREDIENT, not a consumable — a good run just makes more of it.
        // Prep Cook (Copper Kettle) is its own roll on top of the portion roll — prepping is the grind, so the
        // pet that helps with it should be felt on the prep chain specifically.
        const prepBonus = (Math.random() < ((petBonus.prep_cook || 0) + equippedKitchen.prep / 100) ? 1 : 0)
            + (cookPowers.has("prep_bench") && oneIn(3) ? 1 : 0);
        portions += prepBonus;
        await addToPantry(buyerId, "prep", rec.out, serve(1));
        const m = PREPS[rec.out];
        made = { kind: "prep", id: rec.out, name: m?.name || rec.out, desc: "A prepped ingredient other recipes call for.", sprite: spriteMap[rec.out] || null };
    } else {
        // ONE roll from the tier's table, which spans the Forge, chests, the farm, sailing, the wheel and
        // Creations rather than only the consumables that happened to exist first. Gold is one of the entries,
        // not a guaranteed purse on top — cooking shouldn't mint money on a timer.
        const ladder = tierMeta(tier).rewards;
        const rollOutcome = rungFor(q, ladder.length, petBonus.hot_hands || 0);
        let rung = rollOutcome.rung;
        // The Head Chef takes the consolation rung off your ladder entirely — a floor, never a jackpot.
        if (cookPowers.has("head_chef") && ladder.length > 1) rung = Math.max(1, rung);
        // MASTERY (kitchen-mastery.js): each star on this dish lifts the floor one rung, stopping below the
        // jackpot band. Stars are read from the count BEFORE this cook, so the cook that earns a star is not
        // the one it pays out on.
        const mStars = masteryFor(rec.tier, knownRow?.times_cooked || 0).stars;
        const mFloor = masteryFloor(mStars, ladder.length);
        const masteryLifted = mFloor > rung;
        if (masteryLifted) rung = mFloor;
        const r = ladder[rung];
        const lbl = rewardLabel(r, {
            consumables: conSprites,
            parts: Object.fromEntries(PART_TIERS.map((t) => [t.tier, t.sprite])),
            chests: await getChestArt().then((a) => Object.fromEntries(Object.entries(a || {}).map(([k, v]) => [k, typeof v === "string" ? v : v?.url || null]))).catch(() => ({})),
            crops: spriteMap,
        });
        // ONE RUNG, PAID. Extracted from the branch it used to be written inline in, because The Tasting Menu
        // pays several rungs in a row — the alternative was a second copy of this switch, which would have
        // drifted from the first the next time a reward kind was added to a ladder.
        const payRung = async (rw, forRecipe, tierN) => {
        switch (rw.kind) {
            case "gold": {
                const bonusN = serve(rint(rw.min, rw.max));
                const p2 = await db.queryOne(`UPDATE mkt_buyer SET gold = gold + $2 WHERE id = $1 RETURNING gold`, [buyerId, bonusN]).catch(() => null);
                await logCoin(buyerId, bonusN, "cooking", { balanceAfter: p2?.gold, meta: { recipe: forRecipe.id, tier: tierN } }).catch(() => {});
                goldPaid += bonusN;
                break;
            }
            // ── WHAT A SECOND HELPING IS, AND WHAT IT IS NOT ─────────────────────────────────────────
            // `portions` is the Seasoning track's second helping, and it was applied to EVERY reward kind.
            // That is right for what a bigger pot can sensibly hold more of — gold, forge parts, seeds,
            // consumables — and wrong for the three rungs that are not food at all:
            //
            //   SPIN      a wheel token is currency; the wheel pays about 1,000 gold a pull. Tier 5's spin
            //             rung was EIGHT of them and then multiplied by portions, so one cook handed over 24
            //             spins — about 24,000 gold, which is $120 of store credit.
            //   CHEST     multiplying a mythic chest by pot size is a windfall multiplier, and chest volume
            //             is the thing we just spent a week halving.
            //   STONE     an enshrinement stone is a once-in-weeks unlock, not an ingredient. (This rung used
            //             to be a CREATION token, which was worse than un-doubleable — it was bought with real
            //             money and had no business on a reward ladder at all. See the tier-5 ladder.)
            //
            // The track still lands on five of the eight rungs in most tiers, which is where a second helping
            // reads as a second helping instead of as a jackpot multiplier.
            case "parts": await addParts(buyerId, rw.partTier, serve(rint(rw.min, rw.max))).catch(() => {}); break;
            case "chest": await addChests(buyerId, { [rw.chestTier]: 1 }, { source: "cooking", meta: { recipe: forRecipe.id } }).catch(() => {}); break;
            case "seed": {
                const id = rw.pool[Math.floor(Math.random() * rw.pool.length)];
                for (let i = 0, n = serve(rint(rw.min, rw.max)); i < n; i += 1) await grantSeed(buyerId, id).catch(() => {});
                break;
            }
            // Cooking teaching you the next thing to cook is the one recipe source that was always thematically
            // right — it just wasn't ON the ladder, it was a 4.5% roll after the fact. Now it is a rung.
            case "recipe": {
                const learned = await grantRecipeReward(buyerId, rw.band).catch(() => null);
                if (!learned) { // knows them all in this band — pay the rung below rather than nothing
                    const g = 240 + tierN * 60;
                    const p3 = await db.queryOne(`UPDATE mkt_buyer SET gold = gold + $2 WHERE id = $1 RETURNING gold`, [buyerId, g]).catch(() => null);
                    await logCoin(buyerId, g, "cooking", { balanceAfter: p3?.gold, meta: { recipe: forRecipe.id, fallback: true } }).catch(() => {});
                    goldPaid += g;
                }
                break;
            }
            case "spin": await db.query(`UPDATE mkt_buyer SET spin_tokens = COALESCE(spin_tokens,0) + $2 WHERE id = $1`, [buyerId, rw.n]).catch(() => {}); break;
            // Rolled, not fixed: Light and Dark are a genuine per-pet decision, and handing over a specific one
            // would make that choice for them. Never multiplied by portions — see the note above.
            case "stone": {
                const { grantStone } = await import("@/lib/marketplace/pet-ascension.js");
                await grantStone(buyerId, Math.random() < 0.5 ? "light" : "dark", 1, "cooking").catch(() => {});
                break;
            }
            case "consumable": await grantConsumable(buyerId, rw.id, serve(1)).catch(() => {}); break;
            default: break;
        }
        };
        await payRung(r, rec, tier);

        // ── THE TASTING MENU ─────────────────────────────────────────────────────────────────────────────
        // Once a day, the ingredients this dish used also make every OTHER dish you know they could have
        // made — every known recipe whose whole shopping list is covered by this one's. Each pays a rung off
        // its OWN tier's ladder, so a humble side dish riding along with a feast still pays like a side dish.
        //
        // Preps are excluded: they hand back an ingredient rather than a reward, and a menu that quietly
        // refilled the pantry with the thing you just spent would be a loop, not a bonus.
        if (cookPowers.has("tasting_menu") && (await claimPowerUse(buyerId, "tasting_menu"))) {
            const knownIds = new Set((await db.query(`SELECT recipe_id FROM mkt_recipe_known WHERE buyer_id = $1`, [buyerId]).catch(() => [])).map((k) => k.recipe_id));
            const covered = RECIPES.filter((other) => other.id !== rec.id && other.kind !== "prep" && knownIds.has(other.id)
                && Object.entries(other.need).every(([ref, n]) => (rec.need[ref] || 0) >= n));
            for (const other of covered.slice(0, TASTING_MENU_MAX)) {
                const oLadder = tierMeta(other.tier).rewards;
                await payRung(oLadder[rungFor(q, oLadder.length, petBonus.hot_hands || 0).rung], other, other.tier);
                alsoMade.push({ id: other.id, name: other.name, tier: other.tier, sprite: spriteMap[other.id] || null });
            }
        }
        // ── AND THE PLATE ITSELF ─────────────────────────────────────────────────────────────────────────
        // The dish is now a consumable you own, and feeding it to your equipped pet is what it is for (see
        // DISH_PET_XP in consumables.js for the tier numbers and how they were sized). This is IN ADDITION to
        // the ladder rung above — nothing that used to pay out stopped paying.
        //
        // Deliberately outside payRung: a rung goes through `serve()` and is multiplied by `portions`, and the
        // Tasting Menu pays a rung for every other dish the ingredients covered. Pet XP should follow the dish
        // you actually cooked, once, so the number on the card is the number you get.
        const dishXp = rec.kind === "dish" ? dishPetXp(rec.tier) : 0;
        await grantConsumable(buyerId, rec.id, 1).catch(() => {});
        made = { kind: "dish", id: rec.id, name: rec.name, desc: lbl.desc,
            // `missedBand` is the near-miss: you cooked well enough to be in the running for the top rungs and
            // the roll went the other way. Sent so the reveal can SAY that, instead of showing a perfect
            // timing score beside a mid-ladder prize and leaving the player to conclude the ladder is broken.
            reward: { ...lbl, kind: r.kind, rung: rung + 1, rungs: ladder.length, masteryLifted, masteryStars: mStars,
                reachedBand: rollOutcome.reachedBand, missedBand: rollOutcome.missedBand,
                bandChance: rollOutcome.chance || null },
            sprite: spriteMap[rec.id] || null, petXp: dishXp,
            meal: rec.kind === "dish" ? { name: mealEffect(rec.id)?.name || null, text: mealText(rec.id) } : null };
    }

    // Big Pot rides here — the one axis Seasoning, Heat and Larder all leave alone.
    const xp = Math.round(8 * tier * (0.7 + q * 0.6) * (1 + potLift));
    await db.query(
        `UPDATE mkt_kitchen
            SET cook_xp = cook_xp + $2,
                cooks_total = cooks_total + 1,
                preps_total = preps_total + $5,
                best_dish_tier = GREATEST(best_dish_tier, $3),
                best_quality = GREATEST(best_quality, $4),
                best_chain = GREATEST(best_chain, $6),
                tiers_cooked = tiers_cooked | $7,
                updated_at = NOW()
          WHERE buyer_id = $1`,
        [buyerId, xp, tier, q, rec.kind === "prep" ? 1 : 0, chainN, 1 << (tier - 1)]
    ).catch(() => {});
    await db.query(`UPDATE mkt_recipe_known SET times_cooked = times_cooked + 1 WHERE buyer_id = $1 AND recipe_id = $2`, [buyerId, recipeId]).catch(() => {});
    await awardXp(buyerId, "cooking", { points: xp, gold: 0, meta: { recipe: rec.id, tier } }).catch(() => {});
    await trackActivity(buyerId, "cooked", { recipe: rec.id, tier, made: made.id, portions, bumped, freeCook, quality: q, chain: chainN }).catch(() => {});
    // Every real action in the game rolls for a top-tier chest — see surpriseChest. Tiny, and
    // nothing says it is coming.
    await surpriseChest(buyerId, "cooking", SURPRISE_WEIGHT.normal).catch(() => {});
    await cookingBadges(buyerId, { recipeId, quality: q, chain: chainN }).catch(() => {});
    // Daily bounties. A prep counts for the prep task, a dish for the dish task, and a run graded "perfect" or
    // better counts for the skill one — so the three tasks can't all be cleared by the same three taps.
    await bumpQuestProgress(buyerId, rec.kind === "prep" ? "cook_prep" : "cook_dish", 1).catch(() => {});
    // ── CANDY ────────────────────────────────────────────────────────────────────────────────────────
    // One of the event's faucets. Named rather than hooked onto trackActivity, and capped by the day's
    // total rather than per action — see candy.js for why both of those are the whole design.
    await grantCandy(buyerId, "cook").catch(() => {});
    await rollTicket(buyerId, "cook").catch(() => {});
    if (q >= 0.72) await bumpQuestProgress(buyerId, "cook_clean", 1).catch(() => {});

    return {
        ok: true,
        made: { ...made, tier, tierName: tierMeta(tier).name, tierColor: tierMeta(tier).color },
        portions, bumped, freeCook, xp, quality: q, chain: chainN, goldPaid, alsoMade,
        substituted: substituted.length ? substituted : null,
        grade: q >= 0.92 ? "flawless" : q >= 0.72 ? "perfect" : q >= 0.45 ? "good" : "rough",
        ...(await getKitchenState(buyerId)),
    };
}

/** Buy a level on an upgrade track. Gold is taken conditionally, so it can never go negative. */
export async function upgradeKitchen(buyerId, track) {
    if (!COOK_UNLOCKED(buyerId)) return { ok: false, error: "locked" };
    const def = COOK_TRACKS[track];
    if (!def) return { ok: false, error: "bad_track" };
    const row = await kitchenRow(buyerId);
    const col = TRACK_COL[track];
    const level = Number(row?.[col]) || 0;
    if (level >= def.max) return { ok: false, error: "maxed" };
    const cost = trackCost(level);
    const paid = await db.queryOne(`UPDATE mkt_buyer SET gold = gold - $2 WHERE id = $1 AND gold >= $2 RETURNING gold`, [buyerId, cost]).catch(() => null);
    if (!paid) return { ok: false, error: "not_enough_gold" };
    await db.query(`UPDATE mkt_kitchen SET ${col} = ${col} + 1, updated_at = NOW() WHERE buyer_id = $1`, [buyerId]).catch(() => {});
    await trackActivity(buyerId, "kitchen_upgrade", { track, to: level + 1, cost }).catch(() => {});
    return { ok: true, track, level: level + 1, ...(await getKitchenState(buyerId)) };
}

// ── OWNER TEST TOOLS ─────────────────────────────────────────────────────────────────────────────────────────
// The feature can't be judged from an empty pantry with no recipes, and waiting real days for crops to grow to
// find that out is not a test. Owner-only, and gated on the same isOwner the whole feature is.
export async function devStock(buyerId, what = "all") {
    if (!isOwner(buyerId)) return { ok: false, error: "forbidden" };
    if (what === "recipes" || what === "all") {
        for (const r of RECIPES) {
            await db.query(`INSERT INTO mkt_recipe_known (buyer_id, recipe_id) VALUES ($1, $2) ON CONFLICT DO NOTHING`, [buyerId, r.id]).catch(() => {});
        }
    }
    if (what === "ingredients" || what === "all") {
        // Enough of everything to cook every recipe several times over.
        for (const ref of Object.keys(SEEDS)) await addToPantry(buyerId, "crop", ref, 25);
        for (const f of FISH) await addToPantry(buyerId, "fish", f.id, 15);
    }
    return { ok: true, ...(await getKitchenState(buyerId)) };
}

/** Wipe the owner's kitchen back to nothing, so the empty state and the unlock flow can be checked too. */
export async function devReset(buyerId) {
    if (!isOwner(buyerId)) return { ok: false, error: "forbidden" };
    await db.query(`DELETE FROM mkt_pantry WHERE buyer_id = $1`, [buyerId]).catch(() => {});
    await db.query(`DELETE FROM mkt_recipe_known WHERE buyer_id = $1`, [buyerId]).catch(() => {});
    await db.query(`DELETE FROM mkt_kitchen WHERE buyer_id = $1`, [buyerId]).catch(() => {});
    return { ok: true, ...(await getKitchenState(buyerId)) };
}

/**
 * Another member's recipe book, for their public profile.
 *
 * Shows the same shape the Kitchen shows you about yourself: what they've found, what they haven't, and how far
 * along they are. Browsing someone with a fuller book is the point — it's the thing that makes you want to go
 * looking for the one you're missing.
 *
 * GATED ON THE VIEWER, not the owner. The Kitchen is still owner-only, so this returns null for anyone who
 * can't cook yet — otherwise a profile page would advertise an unreleased feature to everybody.
 *
 * Names only for recipes they DON'T have: it says what exists to chase without handing over the tier's reward
 * ladder, which is what the Kitchen is for.
 */
export async function getMemberRecipeBook(viewerId, ownerId) {
    if (!COOK_UNLOCKED(viewerId) || !ownerId) return null;
    const rows = await db.query(`SELECT recipe_id, times_cooked FROM mkt_recipe_known WHERE buyer_id = $1`, [ownerId]).catch(() => []);
    const known = new Map(rows.map((r) => [r.recipe_id, Number(r.times_cooked) || 0]));
    const sprites = await cookingSprites().catch(() => ({}));
    const byTier = new Map();
    for (const r of RECIPES) {
        const t = Number(r.tier) || 1;
        if (!byTier.has(t)) byTier.set(t, { tier: t, name: tierMeta(t).name, color: tierMeta(t).color, have: 0, total: 0, recipes: [] });
        const g = byTier.get(t);
        g.total += 1;
        const has = known.has(r.id);
        if (has) g.have += 1;
        g.recipes.push({ id: r.id, name: r.name, kind: r.kind, has, timesCooked: has ? known.get(r.id) : 0, sprite: has ? sprites[r.id] || null : null });
    }
    const tiers = [...byTier.values()].sort((a, b) => a.tier - b.tier);
    return { known: known.size, total: RECIPES.length, cooked: [...known.values()].reduce((n, v) => n + v, 0), tiers };
}

// ── BUYING THE BOOK TEACHES IT ───────────────────────────────────────────────────────
// All eight pages, at once, because no other source is allowed to teach tier 6 (see RECIPE_BANDS) and a
// 25,000-chip purchase that then made you grind for the pages would be two prices for one thing.
//
// ON CONFLICT DO NOTHING so re-running it is free — the perk grant and this call are separate writes and
// there is no transaction to bind them (neon HTTP has none), so this has to be safe to repeat.
// ── THE MASTER'S BOOK IS A DOOR, NOT A DELIVERY ──────────────────────────────────────────────────────────────
// This used to INSERT every master recipe into the buyer's known list the moment they paid, which handed over
// all eight pages at once and fired eight "recipe found" cards back to back. Luke, having bought it: "this
// should not give you all the recipes, it simply unlocks the ability to find them and see them... buying this
// does not give you any recipes."
//
// He is right and it is the difference between an unlock and a purchase. The perk row is the whole product:
// it puts tier 6 into recipeBookFor, which is what every roll in the game now draws from and what every
// recipe count is measured against — so an owner starts at nought out of eight and finds them the way every
// other page in the book is found. Somebody who has not bought it cannot roll one, cannot see one, and cannot
// tell from any screen in the game that the tier is there at all.
//
// Nothing calls this any more and nothing should. It is left as a comment rather than a function because a
// function that grants a whole tier is exactly the kind of thing that gets called again by accident.
