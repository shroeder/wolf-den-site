// ── MEALS: EAT WHAT YOU COOK ─────────────────────────────────────────────────────────────────────────────────
// Luke: "lets add more depth to the kitchen" → "Build meals". Until this a dish had one use, feeding a pet, so
// the Kitchen was a loot converter with a minigame and nothing else in the game cared what you cooked.
//
// Now you can EAT a dish yourself for a timed buff in another system. One meal at a time; eating another
// replaces it. A better dish (higher tier) is stronger and lasts longer.
//
// ── THE BUFF RIDES THE PET-PERK CHANNEL, DELIBERATELY ────────────────────────────────────────────────────────
// Farming, fishing, digging, raiding, the Forge and chests already ask one question — getPetSystemPerk(id, key)
// — and every one of those read points goes through getPetCombatBonus. The meal is added there (pet-combat.js),
// so it lands everywhere the pet perk of the same name lands, with no second hook in any system to forget.
// [[reuse-the-rule-never-restate-it]]
//
// It sits ON TOP of the pet perk, not inside its ceiling — otherwise anybody with a maxed pet in that niche
// would eat and get nothing. The combined value is held to MEAL_CAP_MULT x the pet ceiling instead.
//
// This module is pure (no db) so the Kitchen card, the reveal and the server all describe a dish the same way.

import { FULL_BOOK } from "@/lib/marketplace/cooking-recipes.js";

/** Strength (percentage points on the family's main key) and duration (hours), by dish tier. */
export const MEAL_TIER = {
    1: { pct: 3, hours: 1 },
    2: { pct: 5, hours: 2 },
    3: { pct: 8, hours: 3 },
    4: { pct: 12, hours: 4 },
    5: { pct: 16, hours: 6 },
    6: { pct: 22, hours: 8 },
};
// Fail upward, like every tier ladder in the kitchen: an unmapped tier takes the top rung, never the bottom.
const TOP_TIER = Math.max(...Object.keys(MEAL_TIER).map(Number));
export const mealTier = (tier) => MEAL_TIER[tier] ?? MEAL_TIER[TOP_TIER];

/** Pet ceiling x this = the most a pet AND a meal together can reach on one key. */
export const MEAL_CAP_MULT = 1.5;

// Each family: the keys it lifts and how much of the tier's pct each gets. Sentences are written per key so the
// card names exactly what applies.
export const MEAL_FAMILIES = {
    farmhand: {
        name: "Farmhand's meal", system: "the farm",
        keys: { farm_speed: 1, farm_yield: 0.5 },
        say: { farm_speed: (v) => `crops planted now grow ${v}% faster`, farm_yield: (v) => `+${v}% double-harvest chance` },
    },
    angler: {
        name: "Angler's meal", system: "fishing",
        keys: { angler_bite: 1, angler_size: 0.75 },
        say: { angler_bite: (v) => `+${v}% chance of a rarer fish`, angler_size: (v) => `fish measure ${v}% longer` },
    },
    sailor: {
        name: "Sailor's meal", system: "the sea",
        keys: { sea_plunder: 1, sea_dredge: 0.5 },
        say: { sea_plunder: (v) => `+${v}% gold from raids and the sea merchant`, sea_dredge: (v) => `+${v}% chance a cast hauls up treasure` },
    },
    smith: {
        name: "Smith's meal", system: "the Forge",
        keys: { forge_salvage: 1, forge_spark: 0.5 },
        say: { forge_salvage: (v) => `+${v}% parts from salvage`, forge_spark: (v) => `+${v}% chance an enhance costs no parts` },
    },
    feast: {
        name: "Feast", system: "chests",
        keys: { chest_luck: 0.75 },
        say: { chest_luck: (v) => `+${v}% chance a chest rolls a rarity higher` },
    },
};

const BY_OUT = new Map(FULL_BOOK.filter((r) => r.out).map((r) => [r.out, r]));
const isFish = (ref) => String(ref).startsWith("fish_");

// Resolve a recipe's ingredients down to raw units of fish and crop, through preps, so a dish made of a fish
// stock counts as fish. Three levels is deeper than any chain in the book.
function rawUnits(need, depth = 0, acc = { fish: 0, crop: 0 }) {
    for (const [ref, qty] of Object.entries(need || {})) {
        const prep = depth < 3 ? BY_OUT.get(ref) : null;
        if (prep) rawUnits(prep.need, depth + 1, acc);
        else if (isFish(ref)) acc.fish += Number(qty) || 0;
        else acc.crop += Number(qty) || 0;
    }
    return acc;
}

// A stable coin-flip per recipe, so a fish dish is an angler's OR a sailor's meal and stays that way.
function flip(id) {
    let h = 0;
    for (let i = 0; i < id.length; i += 1) h = (h * 31 + id.charCodeAt(i)) >>> 0;
    return h % 2 === 0;
}

/** Which family a dish belongs to, from what it is made of. Fish dishes feed the water, crop dishes the land. */
export function mealFamily(recipe) {
    if (!recipe) return "feast";
    const { fish, crop } = rawUnits(recipe.need);
    const share = fish / Math.max(1, fish + crop);
    if (share >= 0.5) return flip(recipe.id) ? "angler" : "sailor";
    if (share <= 0.2) return flip(recipe.id) ? "farmhand" : "smith";
    return "feast";
}

const MEAL_BY_DISH = new Map(FULL_BOOK.filter((r) => r.kind === "dish").map((r) => [r.id, mealFamily(r)]));
const TIER_BY_DISH = new Map(FULL_BOOK.filter((r) => r.kind === "dish").map((r) => [r.id, r.tier]));

/** The values a dish gives when eaten, key -> percentage points. Null for anything that is not a dish. */
export function mealEffect(dishId) {
    const fam = MEAL_BY_DISH.get(dishId);
    if (!fam) return null;
    const { pct, hours } = mealTier(TIER_BY_DISH.get(dishId));
    const def = MEAL_FAMILIES[fam];
    const values = Object.fromEntries(Object.entries(def.keys).map(([k, w]) => [k, Math.round(pct * w * 10) / 10]));
    return { family: fam, name: def.name, system: def.system, hours, values };
}

/** What a dish does if eaten, as one line for a card. */
export function mealText(dishId) {
    const e = mealEffect(dishId);
    if (!e) return null;
    const def = MEAL_FAMILIES[e.family];
    const parts = Object.entries(e.values).map(([k, v]) => def.say[k](v));
    return `${parts.join(", ")} for ${e.hours} hour${e.hours === 1 ? "" : "s"}`;
}

export const MEAL_KIND_PREFIX = "meal:";
