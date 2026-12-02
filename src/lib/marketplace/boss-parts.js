// ── BOSS DEPTH: WEAK POINTS, PHASES, RELICS ──────────────────────────────────────────────────────────────────
// Luke, "all 3". The boss was the widest-reaching thing in the Den (25 of ~30 weekly players) and the thinnest:
// one tap a day whose result was decided entirely by gear. Three layers on it, all pure rules here so the strike,
// the screen and the passive tick read the same numbers.
//
// 1. WEAK POINTS. Your strikes go at a part: the head, the hide or the legs. Each favours a different build
//    (crits, the boss's weak element, or neither), so the card can show YOUR number at each and the choice is
//    real. Each part has a shared break bar, and breaking one changes the fight for everybody until the kill.
// 2. PHASES. At two thirds and one third health the boss changes form and its weak ELEMENT moves. That reuses
//    boss_event.weakness rather than adding a second element system: every reader of that column (the strike,
//    the passive tick, the screen, set capstones) follows the phase with no change of its own.
// 3. RELICS. Every strike pays a shard of THAT boss. Enough shards and some Tempered Steel forge its relic, one
//    per boss, kept forever, and each relic adds strike damage against any later boss weak to the element it
//    fell to. Separate from mkt_boss_trophy, which is the statue the top dealer gets.

export const BOSS_PARTS = {
    head: {
        key: "head", name: "Head", favours: "crits",
        broken: { name: "Dazed", text: "+10% crit chance on every strike", critChance: 10 },
    },
    hide: {
        key: "hide", name: "Hide", favours: "the weak element",
        broken: { name: "Exposed", text: "+20% passive damage for everyone", autoMult: 1.2 },
    },
    legs: {
        key: "legs", name: "Legs", favours: "nothing in particular",
        broken: { name: "Hobbled", text: "+1 strike a day for everyone", strikes: 1 },
    },
};
export const PART_KEYS = Object.keys(BOSS_PARTS);
export const DEFAULT_PART = "legs";
export const isPart = (k) => Object.prototype.hasOwnProperty.call(BOSS_PARTS, k);

// Each part breaks after this share of the boss's max HP has been struck INTO it. Calibrated on the last eight
// bosses: strikes deal ~55% of a boss over its life, so 4% a part breaks the first one within days of a fresh
// boss when the Den focuses it, and ~10 days in when it does not.
export const PART_HP_FRAC = 0.04;
export const partHp = (maxHp) => Math.max(1, Math.round(Number(maxHp || 0) * PART_HP_FRAC));

// What aiming at a part does to one swing. Outside BOSS_MULT_CAP on purpose, like the whetstone: a choice that
// did nothing for anyone whose gear already reaches the ceiling would not be a choice for the people who play
// most. The numbers are small for that reason.
//   head  a crit lands x1.35, anything else x0.85 — pays above ~30% crit chance
//   hide  doubles your element bonus — pays when your gear matches the boss's weakness
//   legs  a flat x1.08 — the safe pick when neither applies
const HEAD_CRIT = 1.35;
const HEAD_MISS = 0.85;
const LEGS = 1.08;
export function targetMult(part, { crit = false, elemBonus = 0 } = {}) {
    if (part === "head") return crit ? HEAD_CRIT : HEAD_MISS;
    if (part === "hide") { const b = Math.max(0, elemBonus); return (1 + 2 * b) / (1 + b); }
    return LEGS;
}
/** The average of targetMult over many swings, for the card. critProb 0..1, elemBonus 0..1.5. */
export function expectedTargetMult(part, { critProb = 0.25, elemBonus = 0 } = {}) {
    if (part === "head") return critProb * HEAD_CRIT + (1 - critProb) * HEAD_MISS;
    return targetMult(part, { elemBonus });
}

// ── PHASES ───────────────────────────────────────────────────────────────────────────────────────────────────
export const PHASE_NAMES = { 1: "", 2: "Enraged", 3: "Desperate" };
export function phaseForFrac(frac) {
    const f = Number(frac);
    if (!(f >= 0)) return 1;
    if (f > 2 / 3) return 1;
    if (f > 1 / 3) return 2;
    return 3;
}

// ── RELICS ───────────────────────────────────────────────────────────────────────────────────────────────────
export const RELIC = {
    shardsPerStrike: 1,
    breakShards: 3,      // the strike that breaks a part
    killShards: 5,       // everyone who struck it, when it falls
    costShards: 20,
    costPartTier: 3,     // Tempered Steel
    costParts: 10,
    pctEach: 3,          // strike damage vs a boss weak to the relic's element
    pctCap: 15,
};
/** % strike damage from relics against a boss weak to `element`. relics = [{ element }]. */
export function relicPct(relics, element) {
    if (!element) return 0;
    const n = (relics || []).filter((r) => r.element === element).length;
    return Math.min(RELIC.pctCap, n * RELIC.pctEach);
}
