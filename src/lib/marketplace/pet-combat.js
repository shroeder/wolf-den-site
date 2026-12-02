import "server-only";

import { db } from "@/lib/db";
import { levelForXp } from "@/lib/marketplace/xp.js";
import { COLLECTIBLES, collectibleById, isCollectibleUnlocked } from "@/lib/marketplace/collectibles.js";
import { combinePetBonuses, SYSTEM_PERK_CAP } from "@/lib/marketplace/pet-perks.js";
import { mealEffect, MEAL_KIND_PREFIX, MEAL_CAP_MULT } from "@/lib/marketplace/meals.js";
import { getPetXpMap, getPetXpForBuyers, levelsFromXpMap } from "@/lib/marketplace/pet-level.js";

// A member's pet combat/economy bonus: passive stats from every OWNED pet + the equipped pet's signature
// perk. Dependency-light (db + collectibles + pet-perks) so boss.js can use it without an import cycle.
export async function getPetCombatBonus(buyerId) {
    if (!buyerId) return { stats: {}, economy: {}, proc: {} };
    const [buyer, rows, petXp, mealRow] = await Promise.all([
        db.queryOne(
            `SELECT COALESCE(xp,0) AS xp, featured_collectible, whistle_pet,
                    (whistle_day = (NOW() AT TIME ZONE 'America/Chicago')::date) AS whistle_today
               FROM mkt_buyer WHERE id = $1`, [buyerId]).catch(() => null),
        db.query(`SELECT ref FROM mkt_cosmetic_unlock WHERE buyer_id = $1 AND category = 'pet'`, [buyerId]).catch(() => []),
        getPetXpMap(buyerId).catch(() => ({})),
        // The meal you are eating (meals.js). Read here so every system that asks getPetSystemPerk gets it.
        db.queryOne(
            `SELECT kind FROM mkt_user_boost WHERE buyer_id = $1 AND kind LIKE 'meal:%' AND expires_at > NOW()
              ORDER BY expires_at DESC LIMIT 1`, [buyerId]).catch(() => null),
    ]);
    const level = levelForXp(buyer?.xp || 0).level;
    const granted = new Set(rows.map((r) => r.ref));
    const owned = COLLECTIBLES.filter((p) => isCollectibleUnlocked(p, level, { owned: granted }));
    const equipped = buyer?.featured_collectible ? collectibleById(buyer.featured_collectible) : null;
    // ENSHRINED pets are the fourth input and the reason level 6 exists: their actives apply whether the pet
    // is equipped or not, which is the whole answer to swapping four times a day.
    const { getEnshrined } = await import("@/lib/marketplace/pet-ascension.js");
    const enshrined = await getEnshrined(buyerId).catch(() => []);
    const { equippedPowers } = await import("@/lib/marketplace/ascension-powers.js");
    const powers = await equippedPowers(buyerId);
    // THE WHISTLE — the pet you put down today is still working. The "is it still today" comparison is done in
    // SQL rather than by building a JS Date from the DATE column: read through JS that column is a day behind
    // on Vercel, which is the bug that once made the daily check-in unclaimable.
    const lingering = powers.has("whistle") && buyer?.whistle_today
        && buyer.whistle_pet && buyer.whistle_pet !== buyer.featured_collectible
        ? collectibleById(buyer.whistle_pet)
        : null;
    const bonus = combinePetBonuses(owned, equipped, levelsFromXpMap(petXp), enshrined, powers, lingering);
    // ── A MEAL SITS ON TOP OF THE PET, NOT INSIDE ITS CEILING ────────────────────────────────────────────
    // Inside the pet cap, anybody with a maxed pet in that niche would eat and feel nothing. On top of it, held
    // to MEAL_CAP_MULT x that cap so a pet and a meal together cannot run away with the system.
    const meal = mealRow ? mealEffect(String(mealRow.kind).slice(MEAL_KIND_PREFIX.length)) : null;
    if (meal) {
        bonus.system = { ...(bonus.system || {}) };
        for (const [k, v] of Object.entries(meal.values)) {
            const cap = SYSTEM_PERK_CAP[k];
            const sum = (Number(bonus.system[k]) || 0) + v;
            bonus.system[k] = cap == null ? sum : Math.min(cap * MEAL_CAP_MULT, sum);
        }
    }
    return bonus;
}

// Pure: manual-damage multiplier from a combined stats object (Might, Crit chance/power, Extra strike),
// baselined against the 25%/×2.5 crit already in memberDailyDamage. Ferocity is NOT included here — GEAR
// ferocity is 24/7 auto-damage; callers fold PET ferocity into Might before calling.
/**
 * The equipped pet's SYSTEM perk value for one key, or 0.
 *
 * One call for every system that wants to ask "does this member's companion help here?", so a farm or a forge
 * doesn't need to know anything about how pet perks are stored.
 */
export async function getPetSystemPerk(buyerId, key) {
    if (!buyerId || !key) return 0;
    const bonus = await getPetCombatBonus(buyerId).catch(() => null);
    return Number(bonus?.system?.[key]) || 0;
}

export function manualStatMultiplier(stats = {}) {
    const mightMult = 1 + (stats.might || 0) / 100;
    const p = Math.min(0.9, 0.25 + (stats.crit_chance || 0) / 100);
    const m = 2.5 + (stats.crit_power || 0) / 100;
    const critFactor = ((1 - p) + p * m) / 1.375;
    const strikes = 1 + (stats.extra_strike || 0);
    return mightMult * critFactor * strikes;
}

// Pure: extra multiplier from equipped-pet procs, amortized over the day's strikes, for boss sizing.
export function procMultiplier(proc = {}, strikes = 1) {
    const eruptFactor = proc.eruptChance ? 1 + proc.eruptChance * ((proc.eruptMult || 1) - 1) : 1;
    const firstHit = proc.firstHitMult ? 1 + (proc.firstHitMult - 1) / Math.max(1, strikes) : 1;
    const chain = proc.chainChance ? 1 + proc.chainChance : 1;              // chance to double a strike
    const execute = proc.executePct ? 1 + proc.executePct * 0.2 : 1;        // only the low-HP tail of the fight
    const firstBlood = proc.firstBloodPct ? 1 + proc.firstBloodPct * 0.12 : 1; // occasional (early attackers)
    return eruptFactor * firstHit * chain * execute * firstBlood;
}

// Batch (2 queries): each member's raw pet bonus (stats + proc) → Map<buyerId, {stats, proc}>. For boss sizing.
export async function getPackPetBonuses() {
    const [members, unlocks, petXpByBuyer, enshrinedRows] = await Promise.all([
        db.query(`SELECT id, COALESCE(xp, 0) AS xp, featured_collectible FROM mkt_buyer WHERE alias IS NOT NULL`).catch(() => []),
        db.query(`SELECT buyer_id, ref FROM mkt_cosmetic_unlock WHERE category = 'pet'`).catch(() => []),
        getPetXpForBuyers().catch(() => new Map()),
        // ONE query for the whole pack rather than one per member — this runs to size the boss against
        // everybody, and a per-member round trip here is how a nightly job turns into a minute.
        db.query(`SELECT buyer_id, pet_id, stone FROM mkt_pet_enshrined`).catch(() => []),
    ]);
    const enshrinedByBuyer = new Map();
    for (const r of enshrinedRows) {
        const pet = collectibleById(r.pet_id);
        if (!pet) continue;
        if (!enshrinedByBuyer.has(r.buyer_id)) enshrinedByBuyer.set(r.buyer_id, []);
        enshrinedByBuyer.get(r.buyer_id).push({ petId: r.pet_id, stone: r.stone, pet });
    }
    const byBuyer = new Map();
    for (const u of unlocks) {
        if (!byBuyer.has(u.buyer_id)) byBuyer.set(u.buyer_id, new Set());
        byBuyer.get(u.buyer_id).add(u.ref);
    }
    const out = new Map();
    for (const mem of members) {
        const level = levelForXp(mem.xp || 0).level;
        const granted = byBuyer.get(mem.id) || new Set();
        const owned = COLLECTIBLES.filter((p) => isCollectibleUnlocked(p, level, { owned: granted }));
        const equipped = mem.featured_collectible ? collectibleById(mem.featured_collectible) : null;
        out.set(mem.id, combinePetBonuses(owned, equipped, levelsFromXpMap(petXpByBuyer.get(mem.id) || {}), enshrinedByBuyer.get(mem.id) || []));
    }
    return out;
}
