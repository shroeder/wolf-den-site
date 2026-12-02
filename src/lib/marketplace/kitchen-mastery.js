// ── RECIPE MASTERY ───────────────────────────────────────────────────────────────────────────────────────────
// Luke: "Build both". Once you knew a recipe there was no reason to cook it again except the loot roll, so the
// book was a list you finished. Now each DISH earns stars as you cook it — bronze, silver, gold — and each star
// raises the lowest rung of the reward ladder that dish can land on. A mastered dish never pays the
// consolation prize.
//
// Counted off mkt_recipe_known.times_cooked, which the kitchen has kept for every cook since it opened, so
// everybody's stars are already earned the day this ships.
//
// The floor stops BELOW the jackpot band (cooking.js rungFor): mastery makes a bad cook decent, it never
// hands out the top two rungs. Those stay a flawless run and a roll.
//
// Pure — the recipe card, the reveal and the cook all read the same numbers.

// Cooks to reach [bronze, silver, gold], by dish tier. Higher tiers cost far more to cook (see TIER_COST in
// cooking-recipes.js), so they need fewer.
export const MASTERY_STEPS = {
    1: [5, 15, 40],
    2: [4, 12, 30],
    3: [3, 10, 25],
    4: [3, 8, 20],
    5: [2, 6, 15],
    6: [2, 5, 12],
};
const TOP = Math.max(...Object.keys(MASTERY_STEPS).map(Number));
export const masterySteps = (tier) => MASTERY_STEPS[tier] ?? MASTERY_STEPS[TOP];
export const STAR_NAMES = ["", "Bronze", "Silver", "Gold"];

/** { stars 0-3, name, cooks, next (cooks to the next star, or null at gold) } */
export function masteryFor(tier, timesCooked) {
    const steps = masterySteps(tier);
    const n = Math.max(0, Number(timesCooked) || 0);
    const stars = steps.filter((s) => n >= s).length;
    return { stars, name: STAR_NAMES[stars], cooks: n, next: stars < 3 ? steps[stars] : null };
}

/** The lowest rung index this dish can land on, given its stars and the ladder's length. */
export function masteryFloor(stars, ladderLength, jackpotRungs = 2) {
    const highestAllowed = Math.max(0, ladderLength - 1 - jackpotRungs);
    return Math.min(Math.max(0, Number(stars) || 0), highestAllowed);
}
