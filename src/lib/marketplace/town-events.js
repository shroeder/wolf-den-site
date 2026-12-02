import "server-only";

import { HALLOWEEN_PUBLIC } from "@/lib/marketplace/halloween.js";
import { db } from "@/lib/db";
import { logCoin } from "@/lib/marketplace/coins.js";
import { broadcastToEveryone } from "@/lib/push/broadcast.js";
import { storeStatus } from "@/lib/marketplace/store-hours.js";
import { bandTable, GRADE_RANK } from "@/lib/marketplace/timing.js";
import { CHIEFTAIN_WAVE, accrueSharedFoePassive, engageEnemy, liveFighterCount, partyOn, releaseEnemy, sharedHitFor, spawnWave, strikeEnemy, swarmState } from "@/lib/marketplace/town-swarm.js";
import { bumpTownQuest } from "@/lib/marketplace/town-quests.js";
import { getSetting } from "@/lib/settings.js";
import { getEquippedStats, getEquippedIds, grantSalvageFodder } from "@/lib/marketplace/inventory.js";
import { getPetCombatBonus } from "@/lib/marketplace/pet-combat.js";
import { hasPower } from "@/lib/marketplace/ascension-powers.js";
import { getEquippedUtilTotals } from "@/lib/marketplace/item-affix.js";
import { rollWeaponSkill } from "@/lib/marketplace/raid-skills.js";
import { grantCandy } from "@/lib/marketplace/candy.js";
import { rollTicket } from "@/lib/marketplace/gachapon.js";
import { awardXp } from "@/lib/marketplace/xp.js";
import { getTownBonuses } from "@/lib/marketplace/town-projects.js";
import { addChests } from "@/lib/marketplace/chests.js";
import { checkTownRaidBadges } from "@/lib/marketplace/town-badges.js";
import { maybeGrantRaidPet } from "@/lib/marketplace/pet-drops.js";
import { mint } from "@/lib/marketplace/gold-rate.js";
import { trackActivity } from "@/lib/marketplace/activity.js";

const randInt = (a, b) => a + Math.floor(Math.random() * (b - a + 1));

// ── TOWN EVENTS ─────────────────────────────────────────────────────────────────────────────────────────────
// Admin-triggered communal encounters that spawn in the plaza (a bandit raid, etc.). Everyone in town attacks a
// shared HP pool; when it drops (or the timer runs out) rewards are paid to every fighter, scaled by how much
// damage they personally dealt (active participation = bigger share). Alerts the whole membership via push.

// hp = one WAVE's health; `enemies` roam the plaza and thin out as the wave's hp drops. When a wave is cleared
// before the minimum, reinforcements arrive (hp refills) — so the fight lasts long enough for people to show up.
// hp = one WAVE's health, split across `enemies` — tuned so each foe soaks a few hits (not a one-shot) for a
// real brawl. Rewards are CAPPED per fighter (see RAID_MAX_GOLD / RAID_PARTICIPATION_XP), so bigger pools just
// mean more fighters can share, never a jackpot for one person.
export const TOWN_EVENT_TYPES = {
    bandit_raid: {
        name: "Bandit Raid", emoji: "🗡️", hp: 2400, enemies: 6, rewardGold: 2500, durationMin: 14, duelPower: 16,
        pushTitle: "🗡️ Bandits are raiding the Wolf Den!", pushBody: "They're in the plaza — rush the Town and fight them off for gold!",
    },
    goblin_swarm: {
        name: "Goblin Swarm", emoji: "👺", hp: 2000, enemies: 8, rewardGold: 1800, durationMin: 12, duelPower: 13,
        pushTitle: "👺 A goblin swarm hit the Town!", pushBody: "Pile into the plaza and drive them out — loot for everyone who fights!",
    },
    // ── THREE MORE, AND EACH ONE WANTS A DIFFERENT ANSWER ────────────────────────────────────────────────
    // Bandits and goblins are the same fight with different portraits: a line of brawlers you work through.
    // Now that a raider is fought on the arena engine, a faction can have a SHAPE — its roster leans on one
    // archetype, so the kit that walked through the goblins is the wrong kit here.
    //
    //   FROST PACK    fast and fragile. Duelists and berserkers, almost no armour, and a LOT of them. If you
    //                 built to out-last things you will be bled to death by something you could one-shot.
    //   DROWNED CREW  the sea's leftovers. Walls and brutes, heavy and slow. Nothing you swing lands for much
    //                 — the answer is sunder, pierce, or patience you have not got, because the raid has a clock.
    //   HOLLOW COURT  spellcasters. Balanced bodies with real abilities and the longest health pools, which
    //                 makes it the one raid where YOUR cooldowns and element matter more than your Might.
    frost_pack: {
        name: "Frost Pack", emoji: "🐺", hp: 2200, enemies: 10, rewardGold: 2200, durationMin: 12, duelPower: 12,
        pushTitle: "🐺 A frost pack came down on the Den!", pushBody: "They are fast and there are a lot of them — get to the plaza before they scatter.",
    },
    drowned_crew: {
        name: "The Drowned Crew", emoji: "🌊", hp: 2900, enemies: 6, rewardGold: 2900, durationMin: 15, duelPower: 19,
        pushTitle: "🌊 Something came up the beach and into the plaza.", pushBody: "Heavy, slow and hard to hurt. Bring something that cuts armour.",
    },
    // HALLOWE'EN ONLY since 2026-12-02. Luke: "i just want it only to be on during halloween" — a court of
    // candle-bearers, wraiths and an undead king reads as the season, and it was still running in December.
    // `season` takes it out of the year-round draw; in October it joins the Hallowe'en skirmishes.
    hollow_court: {
        season: "halloween",
        name: "The Hollow Court", emoji: "🕯️", hp: 3200, enemies: 7, rewardGold: 3400, durationMin: 16, duelPower: 21,
        pushTitle: "🕯️ The Hollow Court is holding session in the plaza.", pushBody: "They are casting. Your element and your cooldowns decide this one.",
    },
    // ── THE HALLOWE'EN THREE ─────────────────────────────────────────────────────────────────────────
    // Luke: "let's add 3 of theme. One thats a big old boss one, other two are the build up ones."
    //
    // They are a SEQUENCE and the tuning says so. The Husk Tide is the cheapest and the fastest — a lot of
    // thin bodies, the lowest duelPower on the floor, the one a member two weeks old can help with. The
    // Candle Wake is the hard skirmish: casters, long health pools, the raid where your element decides it.
    // And the Thresher is what both of them were heralds of.
    //
    // ⚠️ `season: "halloween"` IS THE WHOLE GATE AND IT IS CHECKED IN pickSpawnKind, NOT HERE. A town raid is
    // GLOBAL — it pushes every member's phone and fills the plaza — so these must not spawn while the event
    // is only up for the owner. That is the one place in the game where halloweenOn(buyerId) is the WRONG
    // question: there is no buyer, and a seasonal raid firing during a private preview would announce the
    // whole event to the Den a month early.
    husk_tide: {
        name: "The Husk Tide", emoji: "🌾", season: "halloween",
        hp: 2300, enemies: 11, rewardGold: 2300, durationMin: 12, duelPower: 13,
        pushTitle: "🌾 The field got up and walked into the plaza.",
        pushBody: "Husks, and a great many of them. They are not tough — there are just more than you think.",
    },
    candle_wake: {
        name: "The Candle Wake", emoji: "🕯️", season: "halloween",
        hp: 3100, enemies: 7, rewardGold: 3300, durationMin: 16, duelPower: 20,
        pushTitle: "🕯️ Something came up out of the barrow and it is holding a wake.",
        pushBody: "They are slow, they are heavy and they are carrying their own coffins. Bring something that cuts.",
    },
    // The second BOSS RAID. Same shape as the golem — one huge shared target, passive DPS for being in the
    // square, timing strikes on top — because that is the property Luke wanted bosses to have: "bosses of
    // raids should always include everyone." A seasonal boss that only the fastest tappers could contribute
    // to would be the one raid of the year that most of the Den watched.
    //
    // 560,000 against the golem's 520,000: the same 5-10 people, 5-10 minutes window, nudged up because by
    // the time this runs the Den has had a month of Hallowe'en gear out of the crypt and the gachapon.
    the_thresher: {
        name: "The Thresher", emoji: "🪓", season: "halloween", boss: true, siege: true,
        hp: 560000, testHp: 56000, rewardGold: 4500, durationMin: 20,
        pushTitle: "🪓 THE THRESHER IS STANDING IN THE PLAZA.",
        pushBody: "It is the size of the Town Hall and it is holding a blade. Everybody out, all at once.",
    },
    // The golem is a BOSS RAID (not a skirmish): ONE huge shared boss everyone strikes together, its HP bar drains
    // for the whole pack, and killing it ENDS the raid. No per-hit rewards — only a rich completion reward.
    // Two damage sources, both requiring you to be IN THE SQUARE (see accrueSquarePassive + bossRaidStrike):
    //   · passive DPS — just being present chips away, so nobody has to grind taps
    //   · timing strikes — a Forge-style sweeping bar; better timing, bigger hit
    // HP is tuned so 5-10 people bring it down in roughly 5-10 minutes. See RAID_TUNING below for the maths;
    // change HP and the tuning note together or the fight silently drifts out of that window again.
    treasure_golem: {
        name: "Treasure Golem", emoji: "💎", boss: true, siege: true, hp: 520000, testHp: 52000, rewardGold: 4000, durationMin: 20,
        pushTitle: "💎 A Treasure Golem BOSS lumbered into Town!", pushBody: "It's MASSIVE — the whole pack has to rally and bring it down together. Rush the plaza!",
    },
};

const HIT_THROTTLE_MS = 1000;  // 1-second cooldown between taps
const FLAT_MIN_GOLD = 25;      // everyone who lands a hit gets at least this
const RAID_MAX_GOLD = 500;     // per-fighter gold CAP (a raid is a nice bonus, not a jackpot)
const RAID_PARTICIPATION_XP = 250; // XP each fighter earns when the raid resolves (the raid's main draw is XP now)
// ── DUELS (skirmish raids) ── clicking a foe starts a back-and-forth exchange. Win → a small reward + a low loot
// chance; your FIRST fight of a raid always drops a chest (thanks for coming down); a loss still pays a little.
const DUEL_THROTTLE_MS = 700;
// Measured from a real raid before this change: 108 duels paid one member 3,951 gold and ~3,240 XP, because the
// per-duel drip was UNCAPPED and cleared waves refilled forever. The stated intent was "a nice bonus, not a
// jackpot" (RAID_MAX_GOLD 500) — but that cap only ever guarded the completion payout, so the drip sailed past it
// by ~8x. Two changes: smaller per-kill spoils, and a real per-raid ceiling enforced below.
// Raised after the drip was cut too far. Killing a foe paid 7 gold and 6 XP with a 6% chest chance — so a
// whole raid's worth of duels felt like nothing happened, and the loot roll effectively never fired: 6% on a
// win means most people cleared several waves and saw not one chest. Roughly doubled, with the chest chance
// tripled so a raid reliably produces a couple.
//
// The per-raid CEILINGS below are what actually guard the economy (DUEL_GOLD_BUDGET / DUEL_XP_BUDGET), so
// raising the per-kill rate makes a raid feel generous without raising what one person can extract from it.
const DUEL_WIN_XP = 11;
const DUEL_WIN_GOLD = 16;
// Losing a plaza duel pays NOTHING. It used to pay 5 gold "so a loss is never nothing", which is the same
// mistake the Arena made in laurels: a defeat that pays is a defeat worth farming. Turning up still pays — the
// raid's completion tiers pay every fighter who took part, including the one who barely swung — but the fight
// you lost is not itself an income.
const DUEL_LOSS_GOLD = 0;
// 0.18 -> 0.07. The word in the old comment was "also", which is the tell: a duel already pays gold and XP
// and this was a chest on top. It stays — a raider dropping something they carried is exactly the kind of
// found moment a chest belongs to — but at a rate that makes it loot rather than a wage.
const DUEL_LOOT_CHANCE = 0.07;  // chance a WIN also drops a low-tier chest
// ── SALVAGE FODDER ── goblins and bandits are the Den's scrap heap. The Forge consumes gear to make parts, but
// every other gear source is slow or one-per-lifetime, so smiths run dry of things to melt. A won duel now has a
// real chance to drop a junk COMMON/RARE piece straight into your bags — worth almost nothing equipped, which is
// exactly the point: it's fuel. Renewable because salvaging destroys the item, making it droppable again.
const DUEL_FODDER_CHANCE = 0.14;    // a won duel drops junk gear this often
const DUEL_FODDER_ELITE_BONUS = 0.16; // + this much when the foe was an elite/chieftain (tougher foe, better scrap)
// The ceiling that actually binds: total duel spoils ONE fighter can take from ONE raid. Past this, foes still
// die and still count for damage, badges and quests — there's just no more loot to farm out of a treadmill.
const DUEL_GOLD_BUDGET = 600;
// Was 700/day. Duels were the single biggest XP source in the game (567 of them in a week) and they're
// grindable on one screen, so the daily ceiling comes down rather than the per-duel payout — a member who
// duels a lot still gets the fun, just not the levels.
// 450/day made duelling the biggest XP source in the game — 567 duels a week, 15,060 XP, 10.2% of everything
// earned by everyone. It is also the most repeatable thing available, which is the combination that levels
// people fast. The BUDGET is the right lever rather than the per-win amount: a win still feels the same, the
// day just stops paying sooner.
const DUEL_XP_BUDGET = 280;
// ── BOSS RAID (the golem) ── everyone strikes a shared HP pool; killing it ends the raid. No per-hit rewards —
// only a fat COMPLETION reward to everyone who joined the fight (clearly better than a skirmish raid).
// The FLOOR for a swing, not the cadence. The client now earns its cooldown: a pixel-perfect hit re-arms in
// ~1.0s and a glancing one in ~2.4s (STRIKE_COOLDOWN_MS below), so a flat 2600 server throttle would have
// rejected every good swing as "too_fast". Sits just under the fastest client cooldown to leave room for
// latency, and still stops a scripted client hammering the endpoint.
//
// 900 left only 100ms of headroom under the 1.0s pixel-perfect cooldown, and the gap it actually measures is
// last_hit_at → next arrival. last_hit_at used to be written by the upsert at the END of this handler, so the
// several Neon round trips above it were charged to the PLAYER: a 150ms handler turned the real requirement
// into 1050ms and rejected a legitimately re-armed swing. last_hit_at is now stamped at handler entry (below),
// and this floor drops to 750 so ordinary network jitter can't eat the margin either.
const BOSS_STRIKE_THROTTLE_MS = 750;

// How long until you can swing again, BY GRADE. Timing already decided how hard you hit; making it decide how
// OFTEN you hit is what turns the bar from a damage roll into a rhythm you can get better at. Shared with the
// client (sent back on every strike) so the button and the server can never disagree about when you re-arm.
export const STRIKE_COOLDOWN_MS = { pixel: 1000, perfect: 1250, great: 1550, good: 1900, miss: 2400 };

// ── COMBO CHAINS + STRIKE PROCS ──────────────────────────────────────────────────────────────────────────────
// The timing bar is one axis: how close to centre. That's fine, but it means every swing is an island — the
// tenth good hit feels exactly like the first. Two layers on top, both riding execution you're already doing:
//
//   COMBO   consecutive GOOD-or-better swings stack a multiplier. Break the chain and it resets to 1.
//           Nothing is lost when it breaks — you just stop earning the bonus — which keeps the
//           no-punishment rule while giving a run of clean hits a shape.
//   PROCS   a clean swing can randomly fire something loud. Better grade AND longer combo = better odds,
//           so procs are a payoff for execution rather than a slot machine bolted on the side.
//
// Combo state lives on the hit row (`combo`), not in memory, so it survives a refresh and can't be faked by
// a client that just stops sending misses.
const COMBO_STEP = 0.12;          // +12% damage per link
const COMBO_MAX = 2.2;            // hard ceiling on the multiplier
const COMBO_MIN_GRADE = "good";   // this grade or better keeps the chain alive
// Procs, rarest first — the first one that hits wins. `base` is the chance at combo 1 on a PERFECT swing;
// a longer chain scales it up, a merely-good swing scales it down.
const STRIKE_PROCS = [
    { key: "shatter", base: 0.010, mult: 4.0, label: "💥 SHATTERED THE PLATING!", tell: "Its armour cracks wide open." },
    { key: "quake", base: 0.022, mult: 2.6, label: "🌋 GROUND QUAKE!", tell: "The whole plaza shakes." },
    { key: "sunder", base: 0.045, mult: 1.9, label: "⚡ SUNDERING BLOW!", tell: "You find the seam." },
    { key: "rally", base: 0.070, mult: 1.45, label: "🐺 THE PACK RALLIES!", tell: "The wolves howl with you." },
];
// A perfect swing on a long chain is where the good stuff lives.
function rollStrikeProc(gradeKey, combo) {
    const rank = GRADE_RANK[gradeKey] ?? 0;
    if (rank < 2) return null;                       // great or better only
    const gradeScale = rank >= 4 ? 1.8 : rank >= 3 ? 1.25 : 0.6;
    const comboScale = 1 + Math.min(9, Math.max(0, combo - 1)) * 0.22;
    for (const p of STRIKE_PROCS) {
        if (Math.random() < p.base * gradeScale * comboScale) return p;
    }
    return null;
}

// ── RAID_TUNING ──────────────────────────────────────────────────────────────────────────────────────────────
// Target: 5-10 people kill the golem in 5-10 minutes, EITHER by playing the timing game or by passive DPS
// alone. Measured base hit power is ~153 per swing (from the first real golem kill: 5 fighters, 250k, 13.9 min).
//
//   Passive only — nobody touching the minigame, HP 260k, rate 0.6:
//      5 present → 260k / (5 x 153 x 0.6)  = ~9.4 min
//     10 present → 260k / (10 x 153 x 0.6) = ~4.7 min
//   Everyone timing well on top (avg "great" x2.6, one swing per 2.6s ⇒ +153/sec each):
//      5 present → ~4.0 min      10 present → ~2.0 min
//
// So presence alone lands in the asked-for window, and skill is the accelerator rather than the requirement.
// Duration is 20 min, so a thin turnout can still fail. Retune HP, the rate and this note TOGETHER — the
// numbers above are the only record of why these values are what they are.
const PASSIVE_RATE_PER_SEC = 0.6;    // multiplier on the member's own hit power, per second in the square
const PASSIVE_MAX_CATCHUP_S = 30;    // never credit more than this from one poll gap (tab left open, etc.)
// Timing grades. Widths from lib/marketplace/timing.js so the raid bar feels like every other bar in the game;
// the multipliers are the raid's own. Server-authoritative: the client sends its distance-from-centre, we grade
// it here and clamp, so a tampered client can't claim PERFECT every time.
const STRIKE_GRADES = bandTable({
    pixel: { mult: 5.0, label: "PIXEL PERFECT" },
    perfect: { mult: 3.6, label: "PERFECT" },
    great: { mult: 2.6, label: "GREAT" },
    good: { mult: 1.6, label: "GOOD" },
});
const STRIKE_MISS = { key: "miss", mult: 0.5, label: "GLANCING" };
const gradeForDist = (dist) => STRIKE_GRADES.find((g) => dist <= g.max) || STRIKE_MISS;
// RAID COMPLETION TIERS. Everyone who fought gets paid — showing up is never punished — but not the same
// amount: the flat 900/800/gold-chest meant the wolf who landed 88 strikes and the one who stood in the square
// doing nothing walked away identical.
//
// Your tier comes from a BLEND of your share of the pack's damage and its strikes, weighted toward damage.
// Damage alone would just pay out whoever owns the best gear; a low-level wolf who swung 68 times is
// contributing, and the strike share says so even when their numbers are small. Taking the better of the two
// instead of blending was too soft — it let a 2.5%-damage fighter tie a 13%-damage one. Both shares sum to 1
// across the pack, so a threshold reads as "this fraction of the work": in a six-wolf raid the average share
// is ~17%, which puts Champion meaningfully above average and Recruit where someone barely swung.
const RAID_DAMAGE_WEIGHT = 0.7; // remainder is the strike share
// XP CUT ~40% (2026-08-06), and a further 25% (2026-08-09). Over 30 days the raid minted more player XP than any
// other action in the game — 38k across 45 fightersworth, an average of 844 each — while a harvest paid 8 and a
// salvage 10. The first cut brought the average payout to 522, which was still the third-biggest XP source in
// the game off ten payouts a day. The raid should be the best hour you spend, not worth more than a week of
// everything else; the GOLD is untouched at both cuts, because the gold faucet's problem is elsewhere (the farm),
// and the chests are what people actually turn up for.
const RAID_TIERS = [
    { key: "champion", min: 0.25, gold: 1500, xp: 585, chest: "gold", label: "Champion" },
    { key: "veteran", min: 0.12, gold: 1000, xp: 395, chest: "gold", label: "Veteran" },
    { key: "fighter", min: 0.04, gold: 650, xp: 260, chest: "iron", label: "Fighter" },
    { key: "recruit", min: 0, gold: 350, xp: 135, chest: "wooden", label: "Recruit" },
];
// One step down the chest ladder when the boss escapes the timer (the gold/XP already take BOSS_ESCAPE_MULT).
const CHEST_DOWNGRADE = { gold: "iron", iron: "wooden", wooden: "wooden" };
const tierForShare = (share) => RAID_TIERS.find((t) => share >= t.min) || RAID_TIERS[RAID_TIERS.length - 1];
const BOSS_ESCAPE_MULT = 0.4;     // if the boss survives the timer, fighters get this fraction of the reward
// Per-tap damage from the player's real equipped stats (+ pet), with a crit roll and a chance at a weapon-skill
// proc. Server-authoritative so a cheating client can't inflate it. Returns { damage, crit, proc }.
async function computeRaidHit(buyerId) {
    const [stats, pet, ids, util] = await Promise.all([
        getEquippedStats(buyerId).catch(() => ({})),
        getPetCombatBonus(buyerId).catch(() => ({ stats: {} })),
        getEquippedIds(buyerId).catch(() => ({})),
        getEquippedUtilTotals(buyerId).catch(() => ({ raidDmg: 0 })),
    ]);
    const ps = pet?.stats || {};
    const might = (stats.might || 0) + (ps.might || 0);
    const ferocity = (stats.ferocity || 0) + (ps.ferocity || 0);
    // Base scales with your offense; even a bare hero deals a little. Small jitter so numbers feel alive.
    let dmg = 8 + might * 0.85 + ferocity * 0.5;
    // A plaza-fighter companion boosts TOWN raids only — deliberately not the weekly boss, so a rally pet is a
    // real choice rather than a strictly-better damage pet. getPetCombatBonus is already loaded above.
    dmg *= 1 + Math.min(0.5, (pet?.system?.town_rally || 0) / 100);
    dmg *= 0.9 + Math.random() * 0.2;
    // Crit
    const critChance = Math.min(0.75, (stats.crit_chance || 0) + (ps.crit_chance || 0));
    const crit = Math.random() < critChance;
    if (crit) dmg *= 1.5 + ((stats.crit_power || 0) + (ps.crit_power || 0)) / 100;
    // Weapon skill proc (big bonus + a snazzy callout)
    const proc = rollWeaponSkill(ids?.main_hand || null);
    if (proc) dmg *= proc.mult;
    // Raid Fury forge attunement — flat % boost to every raid strike.
    if (util.raidDmg > 0) dmg *= 1 + util.raidDmg / 100;
    return { damage: Math.max(1, Math.round(dmg)), crit, proc };
}
// An event runs at least this long (waves refill until then) so it's a real gathering, not an instant kill.
const MIN_ACTIVE_MS = 150000;        // ~2.5 min for a real (pushed) event
const MIN_ACTIVE_SILENT_MS = 45000;  // shorter for owner silent-tests so you're not stuck fighting for minutes

// ── WHY THIS IS ALSO ON THE CRON NOW ─────────────────────────────────────────────────────────────────────────
// This was lazy and ONLY lazy: it ran when somebody loaded the Town. A boss raid ends the instant its HP hits
// zero, mid-fight, with people looking — so its "raid over" push always went out on time. A SKIRMISH raid never
// ends on a clear; it runs to its timer and is resolved by whoever next opens the Town. If that is nobody, the
// raid sits `active` forever, the completion rewards are never paid, and the push announcing the end never
// fires at all. Which is exactly the report: the bandit and chieftain raids do not tell you when they finish.
//
// Exported and called from the 15-minute town cron as well, so a raid finishes when it FINISHES rather than
// when somebody happens to look.
export async function resolveExpiredEvents() {
    const rows = await db.query(`SELECT id FROM mkt_town_event WHERE status = 'active' AND ends_at < NOW()`).catch(() => []);
    for (const r of rows) await resolveTownEvent(r.id, "expired").catch(() => {});
    // Counted rather than silent: the cron reports it, so "raids are not ending" is answerable from the job log
    // instead of by noticing that nobody got paid.
    return { resolved: rows.length, ids: rows.map((r) => Number(r.id)) };
}

// A raid runs for its FULL duration — clearing a wave NEVER ends it; reinforcements always arrive (refill hp +
// bump the wave counter) until the timer (`ends_at`) expires. Returns { hp, wave }.
async function refillWave(ev) {
    // ⚠️ TWO THINGS CALL THEMSELVES "wave" AND THIS IS THE OLD ONE. meta.wave is the pre-swarm boss counter —
    // a raid ran its full duration and this ticked up forever as the hp bar refilled. The SWARM has its own
    // wave (mkt_town_enemy.wave, 1..CHIEFTAIN_WAVE) and that is the one the fight actually runs on.
    //
    // Left unbounded it reached 31 on a live raid while every foe was still in swarm wave 5, and the plaza
    // header dutifully printed "wave 31" — a number that meant nothing to anybody reading it. Clamped so the
    // two counters cannot disagree by more than the swarm's own length.
    const wave = Math.min(CHIEFTAIN_WAVE, (Number(ev.meta?.wave) || 1) + 1);
    const row = await db.queryOne(
        `UPDATE mkt_town_event SET hp = hp_max, meta = jsonb_set(COALESCE(meta, '{}'::jsonb), '{wave}', to_jsonb($2::int))
          WHERE id = $1 AND status = 'active' RETURNING hp`,
        [ev.id, wave]
    ).catch(() => null);
    return { hp: row?.hp ?? ev.hp_max, wave };
}

// The current active event (+ your damage + the top fighters), or null. Shape is town-state friendly.
export async function getActiveTownEvent(buyerId) {
    await resolveExpiredEvents();
    let ev = await db.queryOne(`SELECT * FROM mkt_town_event WHERE status = 'active' ORDER BY started_at DESC LIMIT 1`).catch(() => null);
    if (!ev) return null;
    const isBoss = Boolean(ev.meta?.boss);
    if (ev.hp <= 0) {
        if (isBoss) { await resolveTownEvent(ev.id, "defeated").catch(() => {}); return null; } // boss down → raid over
        // Skirmish: a cleared wave refills; the raid runs until its timer, never ends on a clear.
        const w = await refillWave(ev);
        ev = { ...ev, hp: w.hp, meta: { ...ev.meta, wave: w.wave } };
    }
    const type = TOWN_EVENT_TYPES[ev.kind] || {};
    const isSiege = Boolean(ev.meta?.siege);
    // PRESENCE = DAMAGE. This runs on the member's own town poll, which is exactly the proof that they're stood
    // in the square, so passive DPS accrues here rather than on a cron. It can finish the boss off, in which
    // case the raid is over and there's nothing left to report.
    if (buyerId && isSiege) {
        const passive = await accrueSquarePassive(buyerId, { id: ev.id, siege: true }).catch(() => null);
        if (passive) {
            if (passive.hp <= 0) return null;
            ev = { ...ev, hp: passive.hp };
        }
    }
    // THE SHARED SWARM. Skirmishes now use a server-side roster so every client draws the same foes in the same
    // places and can see who is locked onto each one. Wave 1 is spawned lazily on first read, so an event created
    // before this existed still gets a roster.
    let swarm = null;
    if (!isBoss) {
        // ── STANDING AT THE CHIEFTAIN IS FIGHTING IT ─────────────────────────────────────────────────────
        // Same rule the golem runs on, pointed at the shared foe instead of the event: the poll IS the proof
        // you are in the square. It means nobody is idle at the boss — including somebody who just lost their
        // bout and is waiting to go again — and it is what makes a full plaza feel like a full plaza.
        if (buyerId) {
            const blow = await computeRaidHit(buyerId).catch(() => null);
            const chip = await accrueSharedFoePassive(buyerId, ev.id, blow?.damage || 1).catch(() => null);
            // A chip can land the killing blow, and then it owes the raid the same ending a won duel gives it.
            // Without this the boss dies and the fight just carries on — measured on a live raid: meta.wave
            // went to 7, a wave that does not exist, repopulated with wave-1 goblins.
            if (chip?.waveCleared) {
                if (chip.wave >= CHIEFTAIN_WAVE) { await resolveTownEvent(ev.id, "defeated").catch(() => {}); return null; }
                const fighters = await liveFighterCount(ev.id).catch(() => 1);
                await spawnWave(ev.id, chip.wave + 1, fighters).catch(() => {});
            }
        }
        swarm = await swarmState(ev.id, buyerId, ev.kind).catch(() => null);
        if (!swarm || swarm.remaining === 0) {
            const fighters = await liveFighterCount(ev.id).catch(() => 1);
            const nextWave = swarm?.wave ? Math.min(CHIEFTAIN_WAVE, swarm.wave + 1) : 1;
            await spawnWave(ev.id, nextWave, fighters).catch(() => {});
            swarm = await swarmState(ev.id, buyerId, ev.kind).catch(() => null);
        }
    }
    // The pack on the boss. Only fetched when there IS one, so an ordinary wave costs nothing extra.
    const party = swarm?.enemies?.some((x) => x.shared)
        ? await partyOn(ev.id, buyerId).catch(() => [])
        : [];
    const enemies = Number(ev.meta?.enemies) || 6;
    const [mine, top, count] = await Promise.all([
        buyerId ? db.queryOne(`SELECT damage, hits, passive_damage FROM mkt_town_event_hit WHERE event_id = $1 AND buyer_id = $2`, [ev.id, buyerId]).catch(() => null) : Promise.resolve(null),
        db.query(`SELECT h.buyer_id, h.damage, b.display_name, b.alias FROM mkt_town_event_hit h JOIN mkt_buyer b ON b.id = h.buyer_id WHERE h.event_id = $1 ORDER BY h.damage DESC LIMIT 5`, [ev.id]).catch(() => []),
        db.queryOne(`SELECT COUNT(*)::int AS n FROM mkt_town_event_hit WHERE event_id = $1`, [ev.id]).catch(() => ({ n: 0 })),
    ]);
    // Who is ACTUALLY swinging right now (struck in the last 90s). Needed for EVERY raid, not just the boss:
    // the plaza uses it to show a skirmish fighter as "fighting" rather than defaulting them to "around town",
    // which made people standing shoulder to shoulder in the same fight look like they weren't there.
    const fr = await db.query(
        `SELECT h.buyer_id, h.damage, b.display_name, b.alias, b.avatar_sprite_url, b.avatar_sprite_flip
           FROM mkt_town_event_hit h JOIN mkt_buyer b ON b.id = h.buyer_id
          WHERE h.event_id = $1 AND h.last_hit_at > NOW() - INTERVAL '90 seconds'
          ORDER BY h.damage DESC LIMIT 14`, [ev.id]
    ).catch(() => []);
    const activeFighters = fr.map((r) => ({ id: r.buyer_id, name: r.display_name || (r.alias ? `@${r.alias}` : "Wolf"), sprite: r.avatar_sprite_url || null, flip: r.avatar_sprite_url ? r.avatar_sprite_flip === true : false, damage: Number(r.damage) || 0 }));
    const bossFighters = isBoss ? activeFighters : [];
    return {
        id: Number(ev.id), kind: ev.kind, name: ev.name, emoji: type.emoji || "⚔️", boss: isBoss, siege: isSiege,
        hp: ev.hp, hpMax: ev.hp_max, endsAt: ev.ends_at, startedAt: ev.started_at, rewardGold: ev.reward_gold,
        enemies, enemiesLeft: ev.hp <= 0 ? 0 : Math.max(1, Math.ceil((ev.hp / ev.hp_max) * enemies)),
        hpPct: ev.hp_max ? Math.max(0, Math.round((ev.hp / ev.hp_max) * 100)) : 0,
        wave: Number(ev.meta?.wave) || 1, minMs: Number(ev.meta?.minMs) || MIN_ACTIVE_MS,
        myDamage: mine?.damage || 0, myHits: mine?.hits || 0, myPassive: mine?.passive_damage || 0,
        fighterCount: count?.n || 0,
        fighters: (top || []).map((t) => ({ name: t.display_name || (t.alias ? `@${t.alias}` : "Wolf"), damage: t.damage })),
        bossFighters,
        // Everyone swinging right now, boss or skirmish — the plaza reads this to label them as fighting.
        activeFighterIds: activeFighters.map((f) => String(f.id)),
        swarm, // shared foe roster (skirmishes only): positions, per-foe HP, and who's locked onto each
        // Everyone who has landed something recently, for the pack drawn on a shared boss. Empty on an
        // ordinary wave, so the plaza can just check whether it has one.
        party,
        totalWaves: swarm?.totalWaves ?? null,
    };
}

// ── END-OF-RAID RECAP ────────────────────────────────────────────────────────────────────────────────────────
// The itemised wrap-up for the most recently finished raid: who fought, what each of them dealt, and exactly
// what YOU walked away with. Previously the recap was assembled client-side from strike responses and skipped
// entirely on a boss kill, so anyone who didn't land the final blow saw nothing at all — no damage, no rewards.
// Durably close the end-of-raid recap for one fighter, so it stops coming back on every refresh.
export async function markRaidRecapSeen(buyerId, eventId) {
    if (!buyerId || !eventId) return { ok: false, error: "bad_request" };
    await db.query(
        `UPDATE mkt_town_event_hit SET recap_seen_at = NOW()
          WHERE event_id = $1 AND buyer_id = $2 AND recap_seen_at IS NULL`,
        [eventId, buyerId]
    ).catch(() => {});
    return { ok: true };
}

export async function lastRaidRecap(buyerId) {
    if (!buyerId) return null;
    const ev = await db.queryOne(
        `SELECT id, kind, name, status, hp_max, defeated_at, meta
           FROM mkt_town_event
          WHERE status <> 'active' AND defeated_at > NOW() - INTERVAL '10 minutes'
            AND COALESCE(meta->>'silent','false') <> 'true'
          ORDER BY defeated_at DESC LIMIT 1`
    ).catch(() => null);
    if (!ev) return null;

    // Only show it to people who actually took part — otherwise a passer-by gets a recap for a fight they
    // never joined.
    const mine = await db.queryOne(
        `SELECT damage, hits, passive_damage, reward_gold, reward_xp, reward_chest, reward_tier, rewarded, recap_seen_at
           FROM mkt_town_event_hit WHERE event_id = $1 AND buyer_id = $2`,
        [ev.id, buyerId]
    ).catch(() => null);
    // ── ⚠️ YOU WERE LATE, AND THE PLAZA USED TO SAY NOTHING AT ALL ───────────────────────────────────────
    // Sunflower Jinxx: "I think the raid notifs are busted, I was on the site, went to town the SECOND it
    // popped up and nothing."
    //
    // The notification was not busted. Candle Wake #129 was summoned at 01:00 and the pack felled it at
    // 01:08; she posted at 01:12. Nothing had failed — she was four minutes late to a fight that is MEANT to
    // be killable in eight. But the only thing that distinguishes "you missed it" from "the push lied to you"
    // is a plaza that says so, and this returned null to everyone who had not swung, so an arrival one minute
    // late and a broken notification look exactly alike. She had fought the previous eight raids in a row;
    // this is the reading anyone would make.
    //
    // A `missed` recap carries no board, no payout and nothing to dismiss — it is one sentence of orientation.
    // Only for someone who was not in the fight, because a fighter already gets the real recap below.
    if (!mine) {
        const secs = Math.max(0, Math.round((Date.now() - new Date(ev.defeated_at).getTime()) / 1000));
        return {
            missed: true, id: Number(ev.id), name: ev.name,
            emoji: (TOWN_EVENT_TYPES[ev.kind] || {}).emoji || "⚔️",
            killed: ev.status === "defeated", agoSecs: secs,
        };
    }
    // Already closed it once — don't hand it back. The dismissal used to live in a client-side ref, which meant
    // every remount inside this 10-minute window (a refresh, or just walking back into the Town) popped the
    // recap again with no way to make it stop.
    if (mine.recap_seen_at) return null;

    // WAIT FOR THE PAYOUT before showing anyone anything. resolveTownEvent flips the event to `defeated`
    // FIRST and only then walks the fighters granting gold, XP, chests, badges and pet rolls — dozens of
    // awaits. This recap becomes visible the instant that status flips, so a poll landing mid-payout returned
    // a recap with reward_gold = 0, and the client caches the first recap it sees for an event forever. Result:
    // a felled Treasure Golem showed a full damage board and "No payout on this one" — permanently — to people
    // who had in fact each been paid 900 gold, 800 XP and a gold chest.
    //
    // Returning null here just means the client asks again a second later, by which point it's settled.
    if (!mine.rewarded) return null;

    const board = await db.query(
        `SELECT h.buyer_id, h.damage, h.hits, h.passive_damage,
                COALESCE(NULLIF(b.display_name,''), b.alias, 'Wolf') AS name,
                b.avatar_sprite_url, b.avatar_sprite_flip
           FROM mkt_town_event_hit h LEFT JOIN mkt_buyer b ON b.id = h.buyer_id
          WHERE h.event_id = $1 ORDER BY h.damage DESC LIMIT 12`,
        [ev.id]
    ).catch(() => []);

    const total = board.reduce((s, r) => s + (Number(r.damage) || 0), 0);
    const myRank = board.findIndex((r) => String(r.buyer_id) === String(buyerId)) + 1;
    const type = TOWN_EVENT_TYPES[ev.kind] || {};

    return {
        eventId: Number(ev.id),
        name: ev.name,
        emoji: type.emoji || "⚔️",
        killed: ev.status === "defeated",
        fighters: board.length,
        totalDamage: total,
        me: {
            damage: Number(mine.damage) || 0,
            hits: Number(mine.hits) || 0,
            passive: Number(mine.passive_damage) || 0,
            rank: myRank || null,
            share: total ? Math.round(((Number(mine.damage) || 0) / total) * 100) : 0,
            gold: Number(mine.reward_gold) || 0,
            xp: Number(mine.reward_xp) || 0,
            chest: mine.reward_chest || null,
            tier: mine.reward_tier || null,
            tierLabel: RAID_TIERS.find((t) => t.key === mine.reward_tier)?.label || null,
            rewarded: Boolean(mine.rewarded),
        },
        board: board.map((r, i) => ({
            rank: i + 1,
            name: r.name,
            damage: Number(r.damage) || 0,
            hits: Number(r.hits) || 0,
            passive: Number(r.passive_damage) || 0,
            sprite: r.avatar_sprite_url || null,
            flip: r.avatar_sprite_url ? r.avatar_sprite_flip === true : false,
            isYou: String(r.buyer_id) === String(buyerId),
        })),
    };
}

// Admin/owner: spawn an event (one active at a time). Alerts everyone via web + app push UNLESS `silent`
// (a quiet test spawn — no notifications go out, and the resolution push is suppressed too).
export async function spawnTownEvent(kind = "bandit_raid", { silent = false } = {}) {
    const type = TOWN_EVENT_TYPES[kind];
    if (!type) return { ok: false, error: "unknown_kind" };
    const existing = await db.queryOne(`SELECT id FROM mkt_town_event WHERE status = 'active' LIMIT 1`).catch(() => null);
    if (existing) return { ok: false, error: "already_active" };
    // Boss raids get a huge shared HP pool (a much smaller one for silent owner-tests so they're soloable).
    const spawnHp = type.boss ? (silent ? (type.testHp || type.hp) : type.hp) : type.hp;
    const row = await db.queryOne(
        `INSERT INTO mkt_town_event (kind, name, status, hp_max, hp, reward_gold, ends_at, meta)
         VALUES ($1, $2, 'active', $3, $3, $4, NOW() + ($5 || ' minutes')::interval, $6) RETURNING id`,
        // `siege` must be stamped here — siegeTick reads it off meta to decide whether an event accrues passive
        // damage, so a missing flag would silently mean no siege ever ticks.
        [kind, type.name, spawnHp, type.rewardGold, String(type.durationMin), JSON.stringify({ silent: Boolean(silent), boss: Boolean(type.boss), siege: Boolean(type.siege), enemies: type.enemies || 6, minMs: silent ? MIN_ACTIVE_SILENT_MS : MIN_ACTIVE_MS, wave: 1 })]
    ).catch(() => null);
    if (!row) return { ok: false, error: "spawn_failed" };
    // Rally the whole pack — browser push + phone-app push, both deep-linking to the Town. These MUST be
    // awaited: on Vercel the handler's response freezes the instance, so a fire-and-forget push is killed
    // mid-flight and nobody ever hears about the raid. The send counts ride back out so the cron response
    // (and the owner's spawn button) actually shows whether anyone was reached.
    let push = null;
    if (!silent) {
        push = await broadcastToEveryone({
            kind: "raid", title: type.pushTitle, body: type.pushBody,
            url: "/marketplace/town", route: "town", tag: "town-event", data: { type: "town_event" },
        });
        // Stamp the reach onto the event so the admin Raids screen can show whether anyone was actually told,
        // instead of leaving it to be inferred from turnout. `pushOwner` is the count that was missing: the
        // owner's phone is an app_device, which nothing in the game used to send to.
        await db.query(`UPDATE mkt_town_event SET meta = meta || $2::jsonb WHERE id = $1`,
            [row.id, JSON.stringify({ pushWeb: push.web, pushApp: push.app, pushOwner: push.owner })]).catch(() => {});
    }
    return { ok: true, id: Number(row.id), name: type.name, silent: Boolean(silent), push };
}

// Owner/admin: force-end the active event (for testing) — closes it out so a new one can be spawned. No reward
// payout; the client's raid-conclusion recap still fires so the wrap-up flow can be tested too.
export async function endTownEvent() {
    const rows = await db.query(`UPDATE mkt_town_event SET status = 'expired', defeated_at = NOW() WHERE status = 'active' RETURNING id`).catch(() => []);
    return { ok: true, ended: rows.length };
}

// Whether the auto opening-events are live. Controlled by a DB setting (owner toggle in the Town Hall) rather
// than a Vercel env var — kept between us, flippable without touching the dashboard.
export async function townEventsLive() {
    return String((await getSetting("town_events_live", "")) || "").trim() === "1";
}

// ── A BOSS IS NOT A COIN TOSS ────────────────────────────────────────────────────────────────────────────────
// Both spawn paths picked uniformly out of TOWN_EVENT_TYPES, so the Treasure Golem was one roll in six and
// nothing guaranteed it ever came up. It did not: the last boss raid was #37 on 9 August and the twenty-seven
// events after it were all skirmishes. Simulated, a golem-free run that long is a 0.73% outcome — improbable
// enough to be worth not leaving to chance, whether this one was luck or a stretch of hand-picked spawns.
//
// Luke: "I feel like bosses of raids should always include everyone" — and the golem is the raid that does.
// It is the one with passive DPS for simply being in the square, so nobody has to out-tap anybody to take
// part. A raid type with that property should not be able to go three weeks without appearing.
//
// So it is a CADENCE, not a roll: if no boss has run in BOSS_EVERY_DAYS, the next spawn is the boss. Otherwise
// the ordinary kinds roll among themselves and the golem stays out of the draw, so it never doubles up.
const BOSS_EVERY_DAYS = 7;

async function pickSpawnKind() {
    // ⚠️ SEASONAL KINDS ARE OUT OF THE DRAW UNLESS THE SEASON IS PUBLIC. A raid is the loudest thing this
    // game does — it pushes every phone and fills the plaza — so it is gated on HALLOWEEN_PUBLIC rather than
    // on halloweenOn(buyer): there is no buyer here, and a Hallowe'en raid firing during the owner's private
    // preview would announce the entire event to the Den weeks early. The flag is the same one that decides
    // whether the plaza is dressed at all.
    const inSeason = (k) => !TOWN_EVENT_TYPES[k].season || (TOWN_EVENT_TYPES[k].season === "halloween" && HALLOWEEN_PUBLIC);
    const kinds = Object.keys(TOWN_EVENT_TYPES).filter(inSeason);

    // ── IN SEASON, THE SEASON *IS* THE RAIDS ────────────────────────────────────────────────────────
    // Luke: "the theme should be halloween raids."
    //
    // Seasonal kinds REPLACE the year-round ones rather than joining them. Letting them merely join the pool
    // is the version that looks right in the diff and wrong in the plaza: the Den would spend October being
    // called out for a bandit raid every other siren, in a town painted for Hallowe'en, with a seasonal
    // currency that bandits do not drop. An event that only themes half of the thing it is an event for reads
    // as the theme failing to apply, not as variety.
    //
    // Variety does not actually suffer — two seasonal skirmishes and a seasonal boss is the same count the
    // year-round roster offers, and they are swapped back the moment the flag goes down.
    //
    // ⚠️ APPLIED PER-BUCKET, NOT TO `kinds` WHOLESALE. A season with skirmishes but no boss of its own must
    // still be able to draw the year-round boss, or adding a seasonal skirmish next year would silently
    // switch the boss raid off for the length of that event.
    const seasonal = (list) => {
        const only = list.filter((k) => TOWN_EVENT_TYPES[k].season);
        return only.length ? only : list;
    };
    const bosses = seasonal(kinds.filter((k) => TOWN_EVENT_TYPES[k].boss));
    const ordinary = seasonal(kinds.filter((k) => !TOWN_EVENT_TYPES[k].boss));
    if (bosses.length) {
        const recent = await db.queryOne(
            `SELECT id FROM mkt_town_event
              WHERE (meta->>'boss') = 'true' AND started_at > NOW() - ($1 || ' days')::interval LIMIT 1`,
            [String(BOSS_EVERY_DAYS)],
        ).catch(() => null);
        if (!recent) return bosses[Math.floor(Math.random() * bosses.length)];
    }
    const pool = ordinary.length ? ordinary : kinds;
    return pool[Math.floor(Math.random() * pool.length)];
}

// Cron tick: right after the shop physically OPENS (Thu–Sun), auto-spawn a town event so members get pinged
// to come down while the Den is open — a foot-traffic driver. DORMANT until the owner flips town_events_live,
// because the Town is owner-gated during the build and we must not push the membership to a town they can't enter.
export async function runTownHoursTick() {
    if (!(await townEventsLive())) return { skipped: "not_live" };
    const status = storeStatus();
    if (!status.open || status.minutesSinceOpen > 20) return { skipped: "not_just_opened", open: status.open };
    const [active, recent] = await Promise.all([
        db.queryOne(`SELECT id FROM mkt_town_event WHERE status = 'active' LIMIT 1`).catch(() => null),
        db.queryOne(`SELECT id FROM mkt_town_event WHERE started_at > NOW() - INTERVAL '30 minutes' LIMIT 1`).catch(() => null),
    ]);
    if (active || recent) return { skipped: "event_recent" };
    const kind = await pickSpawnKind();
    const res = await spawnTownEvent(kind);
    return { spawned: res.ok ? kind : null, push: res.push || null, error: res.error || null };
}

// Per-15-min spawn chance by CENTRAL hour — concentrated in the evening (~5–8pm CT) when the most members are
// around, a light chance mid-day/evening, and nothing overnight. Tune freely.
function spawnChanceForHour(h) {
    if (h < 10) return 0;              // overnight / early morning — quiet
    if (h >= 17 && h <= 20) return 0.16; // 5–8pm CT peak
    if (h >= 12 && h <= 21) return 0.05; // afternoon / evening
    return 0.02;                        // late morning / late night
}

// Cron tick (every ~15 min): a WEIGHTED-RANDOM chance to spawn a random town event, biased toward the evening
// (Central). Gated behind town_events_live (the Town is owner-only during the build). At most one event at a
// time, and none within 9 hours of the last, so they stay special.
export async function maybeSpawnRandomEvent() {
    if (!(await townEventsLive())) return { skipped: "not_live" };
    const [active, recent] = await Promise.all([
        db.queryOne(`SELECT id FROM mkt_town_event WHERE status = 'active' LIMIT 1`).catch(() => null),
        // ── THE REAL THROTTLE ────────────────────────────────────────────────────────────────────────────
        // Luke: "the town events are like 3x too frequent." This cooldown is what actually sets the rate, not
        // the per-tick chance below: at a 16% roll every 15 minutes a peak-hours event fires within the first
        // half hour the window reopens, so the gap between raids has effectively BEEN this number. Tripled.
        db.queryOne(`SELECT id FROM mkt_town_event WHERE started_at > NOW() - INTERVAL '9 hours' LIMIT 1`).catch(() => null),
    ]);
    if (active || recent) return { skipped: "event_recent" };
    const h = Number(new Date().toLocaleString("en-US", { timeZone: "America/Chicago", hour: "2-digit", hour12: false })) % 24;
    const chance = spawnChanceForHour(h);
    if (!chance || Math.random() >= chance) return { skipped: "no_roll", hour: h, chance };
    const kind = await pickSpawnKind();
    const res = await spawnTownEvent(kind);
    return { spawned: res.ok ? kind : null, hour: h, chance, push: res.push || null, error: res.error || null };
}

// Land an attack on the raid. `move` is the timed-strike tier (weak/normal/good/perfect) or "power" (ability).
// Throttled per member; clearing a wave sends reinforcements — or wins the raid once the minimum time has passed.
export async function attackTownEvent(buyerId, eventId, move = "normal") {
    if (!buyerId) return { ok: false, error: "not_signed_in" };
    // This runs on EVERY strike — with a 2.6s cooldown and a full raid that's hundreds a minute — and it used
    // to make five round-trips in a row. The first three are independent: the event row, this member's hit row,
    // and the damage calculation (computeRaidHit is read-only, so computing it before the throttle check is
    // free — a throttled strike just discards a number it would have waited for anyway).
    const [ev, prior, hit] = await Promise.all([
        db.queryOne(`SELECT id, hp, hp_max, started_at, meta FROM mkt_town_event WHERE id = $1 AND status = 'active'`, [eventId]).catch(() => null),
        db.queryOne(`SELECT last_hit_at, combo FROM mkt_town_event_hit WHERE event_id = $1 AND buyer_id = $2`, [eventId, buyerId]).catch(() => null),
        computeRaidHit(buyerId),
    ]);
    if (!ev) return { ok: false, error: "no_event" };
    if (prior?.last_hit_at && Date.now() - new Date(prior.last_hit_at).getTime() < HIT_THROTTLE_MS) {
        return { ok: false, error: "too_fast", hp: ev.hp };
    }
    const dmg = hit.damage;
    // Both writes need dmg but not each other — different tables, no ordering between them.
    const [updated, mine] = await Promise.all([
        db.queryOne(`UPDATE mkt_town_event SET hp = GREATEST(0, hp - $2) WHERE id = $1 AND status = 'active' RETURNING hp`, [eventId, dmg]).catch(() => null),
        db.queryOne(
            `INSERT INTO mkt_town_event_hit (event_id, buyer_id, damage, hits, last_hit_at) VALUES ($1, $2, $3, 1, NOW())
             ON CONFLICT (event_id, buyer_id) DO UPDATE SET damage = mkt_town_event_hit.damage + $3, hits = mkt_town_event_hit.hits + 1, last_hit_at = NOW()
             RETURNING damage, hits`,
            [eventId, buyerId, dmg]
        ).catch(() => null),
    ]);
    if (Number(mine?.hits) === 1) await trackActivity(buyerId, "raid_join", { eventId, wave: Number(ev.meta?.wave) || 1 }).catch(() => {});
    bumpTownQuest(buyerId, "rally", 1).catch(() => {});
    // The recipe moved into the duel's own loot roll below — one outcome, not a second roll on top.
    let hp = updated?.hp ?? ev.hp;
    const defeated = false; // raids run their full duration now — a cleared wave just refills
    let wave = Number(ev.meta?.wave) || 1;
    if (hp <= 0) {
        const w = await refillWave(ev);
        hp = w.hp;
        wave = w.wave;
    }
    const reward = null;
    return {
        ok: true, damage: dmg, crit: Boolean(hit.crit), proc: hit.proc || null,
        hp, defeated, wave, reward,
        myDamage: Number(mine?.damage || dmg), myHits: Number(mine?.hits || 1),
        clearedWave: (updated?.hp ?? 0) <= 0 && !defeated,
    };
}

// End a raid when its timer expires. Rewards are handed out PER DUEL as they're fought (see duelRaidEnemy), so
// this just closes the event out and rallies a "raid's over" note. Atomic status flip guards against double-close.
async function resolveTownEvent(eventId, outcome) {
    const ev = await db.queryOne(
        `UPDATE mkt_town_event SET status = $2, defeated_at = CASE WHEN $2 = 'defeated' THEN NOW() ELSE defeated_at END
          WHERE id = $1 AND status = 'active' RETURNING *`,
        [eventId, outcome === "defeated" ? "defeated" : "expired"]
    ).catch(() => null);
    if (!ev) return; // someone else already closed it
    const hits = await db.query(`SELECT buyer_id, damage, hits FROM mkt_town_event_hit WHERE event_id = $1`, [eventId]).catch(() => []);
    const n = hits.length;
    // The single top damager (for the prestige "Top Dog" badge on a boss kill).
    const topId = hits.length ? hits.reduce((a, b) => (Number(b.damage) > Number(a.damage) ? b : a)).buyer_id : null;
    // BOSS RAID: a fat COMPLETION reward to everyone who joined (full on a kill; a fraction if it escaped the timer).
    if (ev.meta?.boss) {
        const killed = outcome === "defeated";
        const mult = killed ? 1 : BOSS_ESCAPE_MULT;
        // Contribution shares. Damage AND strikes, because they measure different things: damage is mostly your
        // gear, strikes are how much you actually turned up and played. Your tier takes the kinder of the two.
        const totalDamage = hits.reduce((s, h) => s + (Number(h.damage) || 0), 0);
        const totalStrikes = hits.reduce((s, h) => s + (Number(h.hits) || 0), 0);
        for (const h of hits) {
            const dmgShare = totalDamage > 0 ? (Number(h.damage) || 0) / totalDamage : 0;
            const hitShare = totalStrikes > 0 ? (Number(h.hits) || 0) / totalStrikes : 0;
            const share = RAID_DAMAGE_WEIGHT * dmgShare + (1 - RAID_DAMAGE_WEIGHT) * hitShare;
            // The pack's single biggest damage dealer is a Champion by definition — they carried the kill, and
            // in a big raid their raw share can still land under the threshold.
            const isTop = killed && String(h.buyer_id) === String(topId);
            const tier = isTop ? RAID_TIERS[0] : tierForShare(share);
            const gold = Math.round(tier.gold * mult);
            const xp = Math.round(tier.xp * mult);
            const chest = killed ? tier.chest : (CHEST_DOWNGRADE[tier.chest] || "wooden");
            if (gold > 0) {
                const paid = await db.queryOne(`UPDATE mkt_buyer SET gold = gold + $2 WHERE id = $1 RETURNING gold`, [h.buyer_id, gold]).catch(() => null);
                await logCoin(h.buyer_id, gold, "boss_raid", { balanceAfter: paid?.gold, ref: String(eventId), meta: { tier: tier.key } }).catch(() => {});
            }
            // gold: 0 is load-bearing — awardXp pays gold 1:1 with points otherwise, and this runs per fighter.
            if (xp > 0) await awardXp(h.buyer_id, "boss_raid", { points: xp, gold: 0, dedupeKey: `boss_raid:${eventId}:${h.buyer_id}` }).catch(() => {});
            await addChests(h.buyer_id, { [chest]: 1 }, { source: "boss_raid" }).catch(() => {});
            // ── ⚠️ THE ONE ACTIVITY THAT PAID NOTHING INTO THE EVENT ─────────────────────────────
            // Candy and gachapon tokens were wired into boss strikes, dungeon clears, arena wins, chest
            // opens, fishing, harvests, mining, cooking, trick-or-treat doors and SAILING raids — and not
            // into town raids, which is the biggest single thing the Den does together. A member rallied
            // into the plaza for a sixteen-minute fight during a Hallowe'en event and came away with less
            // seasonal currency than one harvest. Both are gated on halloweenOn inside their own modules,
            // so these two lines do nothing at all when the event is down.
            await grantCandy(h.buyer_id, "town_raid").catch(() => {});
            await rollTicket(h.buyer_id, "town_raid").catch(() => {});
            // Record WHAT they got, not just the gold — the end-of-raid recap itemises this, and without the xp
            // and chest stored there's nothing to show anyone who didn't land the killing blow.
            await db.query(
                `UPDATE mkt_town_event_hit SET rewarded = TRUE, reward_gold = $3, reward_xp = $4, reward_chest = $5, reward_tier = $6
                  WHERE event_id = $1 AND buyer_id = $2`,
                [eventId, h.buyer_id, gold, xp, chest, tier.key]
            ).catch(() => {});
            // Hard raid/boss badges + the very-rare raid-exclusive pet drop (best odds on a kill).
            await checkTownRaidBadges(h.buyer_id, { topDamagerOnKill: killed && h.buyer_id === topId }).catch(() => {});
            await maybeGrantRaidPet(h.buyer_id, { boss: true, killed }).catch(() => {});
        }
        await announceRaidOver(ev, {
            title: killed ? `🏆 ${ev.name} FELLED!` : `💨 ${ev.name} escaped`,
            body: killed
                ? `The pack brought it down — ${n} ${n === 1 ? "wolf" : "wolves"} share the spoils!`
                : "It slipped away, but everyone who fought earned a share.",
        });
        return;
    }
    // Skirmish raid over. Per-duel spoils were already paid as they fought; the COMPLETION bonus now scales with
    // how far the pack actually pushed, so clearing waves is worth something and a raid that stalled in wave 1
    // doesn't pay like a Chieftain kill. Waves cleared is the honest measure of the fight.
    const clearedWaves = await db.queryOne(
        `SELECT COALESCE(MAX(wave), 0)::int AS w FROM mkt_town_enemy
          WHERE event_id = $1 AND died_at IS NOT NULL
            AND NOT EXISTS (SELECT 1 FROM mkt_town_enemy o WHERE o.event_id = $1 AND o.wave = mkt_town_enemy.wave AND o.died_at IS NULL)`,
        [eventId]
    ).catch(() => null);
    const waves = Number(clearedWaves?.w || 0);
    const chieftainDown = waves >= CHIEFTAIN_WAVE;
    // 0 waves → participation only; each wave adds a slice; the Chieftain pays the full purse.
    const progress = chieftainDown ? 1 : Math.min(1, waves / CHIEFTAIN_WAVE);
    const compGold = mint(Math.round(RAID_MAX_GOLD * progress), "raid_complete");
    const compXp = Math.round(RAID_PARTICIPATION_XP * (0.35 + 0.65 * progress)); // showing up is always worth XP

    for (const h of hits) {
        if (compGold > 0) {
            const paid = await db.queryOne(`UPDATE mkt_buyer SET gold = gold + $2 WHERE id = $1 RETURNING gold`, [h.buyer_id, compGold]).catch(() => null);
            await logCoin(h.buyer_id, compGold, "raid_complete", { balanceAfter: paid?.gold, ref: String(eventId), meta: { waves, chieftainDown } }).catch(() => {});
        }
        if (compXp > 0) await awardXp(h.buyer_id, "raid_complete", { points: compXp, gold: 0, dedupeKey: `raid_complete:${eventId}:${h.buyer_id}` }).catch(() => {});
        // Same two lines as the boss raid above, and for the same reason — see the note there.
        await grantCandy(h.buyer_id, "town_raid").catch(() => {});
        await rollTicket(h.buyer_id, "town_raid").catch(() => {});
        await db.query(
            `UPDATE mkt_town_event_hit SET rewarded = TRUE, reward_gold = COALESCE(reward_gold,0) + $3, reward_xp = COALESCE(reward_xp,0) + $4
              WHERE event_id = $1 AND buyer_id = $2`,
            [eventId, h.buyer_id, compGold, compXp]
        ).catch(() => {});
        await checkTownRaidBadges(h.buyer_id).catch(() => {});
        // A Chieftain kill is the real achievement, so it carries the better pet odds.
        await maybeGrantRaidPet(h.buyer_id, { boss: chieftainDown, killed: chieftainDown }).catch(() => {});
    }
    await announceRaidOver(ev, {
        title: chieftainDown ? `🏆 ${ev.name} broken!` : `✅ ${ev.name} over`,
        body: chieftainDown
            ? `The Chieftain is down! ${n} ${n === 1 ? "wolf" : "wolves"} share the full purse.`
            : `Pushed to wave ${waves} of ${CHIEFTAIN_WAVE} — ${n} ${n === 1 ? "wolf" : "wolves"} share the spoils.`,
    });
}

/**
 * Tell everyone a raid is over — on BOTH channels, and record who was reached.
 *
 * The spawn announcement has always gone out on the browser AND the phone app. The end announcement went out on
 * the browser only, on both raid paths, so the app told you a raid had started and then never mentioned it
 * again. There was no way to notice either, because spawn stamps its reach onto the event row and the
 * resolution stamped nothing — the admin Raids screen could show how many heard it begin and had no column at
 * all for how many heard it end. Both fixed here, in one place, so the two announcements cannot drift again.
 *
 * Awaited, like the spawn push: on Vercel the handler's response freezes the instance and a fire-and-forget
 * push is killed mid-flight.
 */
async function announceRaidOver(ev, { title, body }) {
    if (ev?.meta?.silent) return;
    const push = await broadcastToEveryone({
        kind: "raid", title, body,
        // ── A DIFFERENT TAG FROM THE SPAWN, AND THAT IS THE WHOLE FIX ────────────────────────────────────
        // A web push `tag` is a COLLAPSE KEY: a newer notification with the same tag REPLACES the older one in
        // the tray (see web-push.js). Both the "a raid has landed" push and this one were tagged "town-event",
        // so the result notification quietly overwrote the summons. Anybody who did not happen to look at
        // their phone during the raid itself saw exactly one notification — the one telling them it was over.
        //
        // Luke, having watched a whole raid come and go: "this boss spawned and the only notification I got
        // was that he died." Nothing failed to send; meta on that event records pushWeb 31 for BOTH. The second
        // one ate the first.
        //
        // The boss broadcasts already got this right ("boss" vs "boss-defeated"); the plaza raid did not.
        url: "/marketplace/town", route: "town", tag: "town-event-end", data: { type: "town_event_end" },
    });
    await db.query(`UPDATE mkt_town_event SET meta = meta || $2::jsonb WHERE id = $1`,
        [ev.id, JSON.stringify({ endPushWeb: push.web, endPushApp: push.app, endPushOwner: push.owner })]).catch(() => {});
}

// ── PASSIVE DPS FOR BEING IN THE SQUARE ──────────────────────────────────────────────────────────────────────
// Standing in the plaza during a boss raid chips away on its own, so nobody has to grind taps to take part.
// Driven by the member's own town poll rather than a cron: the poll IS the proof they're present, and a 15-min
// cron is far too coarse for a fight meant to last 5-10 minutes.
//
// Rate scales off their real hit power, so gear and pets matter here exactly as they do when swinging.
export async function accrueSquarePassive(buyerId, event) {
    if (!buyerId || !event?.id || !event?.siege) return null;
    // First poll of this raid just starts their clock — otherwise they'd be credited for time before arriving.
    const row = await db.queryOne(
        `INSERT INTO mkt_town_event_hit (event_id, buyer_id, damage, hits, last_passive_at) VALUES ($1, $2, 0, 0, NOW())
         ON CONFLICT (event_id, buyer_id) DO UPDATE SET last_passive_at = COALESCE(mkt_town_event_hit.last_passive_at, NOW())
         RETURNING EXTRACT(EPOCH FROM (NOW() - last_passive_at))::float AS secs`,
        [Number(event.id), buyerId]
    ).catch(() => null);
    const secs = Math.min(PASSIVE_MAX_CATCHUP_S, Math.max(0, Number(row?.secs) || 0));
    if (secs < 1) return null;

    const hit = await computeRaidHit(buyerId).catch(() => null);
    const dmg = Math.max(1, Math.round((hit?.damage || 1) * PASSIVE_RATE_PER_SEC * secs));

    const updated = await db.queryOne(
        `UPDATE mkt_town_event SET hp = GREATEST(0, hp - $2) WHERE id = $1 AND status = 'active' RETURNING hp, hp_max`,
        [Number(event.id), dmg]
    ).catch(() => null);
    if (!updated) return null;

    await db.query(
        `UPDATE mkt_town_event_hit
            SET damage = damage + $3, passive_damage = passive_damage + $3, last_passive_at = NOW()
          WHERE event_id = $1 AND buyer_id = $2`,
        [Number(event.id), buyerId, dmg]
    ).catch(() => {});

    const hp = Number(updated.hp);
    if (hp <= 0) await resolveTownEvent(Number(event.id), "defeated").catch(() => {});
    return { passive: dmg, hp, hpMax: Number(updated.hp_max) };
}

// Strike the BOSS RAID (the golem): everyone hits ONE shared HP pool. No per-hit reward — killing it ends the raid
// and pays the completion reward (resolveTownEvent). Returns the boss's new HP + your running damage.
export async function bossRaidStrike(buyerId, eventId, dist = null) {
    if (!buyerId) return { ok: false, error: "not_signed_in" };
    // Stamp the swing at ARRIVAL. Everything below (gear lookup, HP update, the upsert itself) is our latency,
    // not the player's cadence — writing NOW() at the end billed it to them and rejected re-armed swings.
    const arrivedAt = new Date();
    const ev = await db.queryOne(`SELECT id, hp, hp_max, meta FROM mkt_town_event WHERE id = $1 AND status = 'active'`, [eventId]).catch(() => null);
    if (!ev || !ev.meta?.boss) return { ok: false, error: "no_boss" };
    const prior = await db.queryOne(`SELECT last_hit_at, combo FROM mkt_town_event_hit WHERE event_id = $1 AND buyer_id = $2`, [eventId, buyerId]).catch(() => null);
    if (prior?.last_hit_at && Date.now() - new Date(prior.last_hit_at).getTime() < BOSS_STRIKE_THROTTLE_MS) return { ok: false, error: "too_fast", hp: ev.hp };
    const hit = await computeRaidHit(buyerId);
    // Grade the swing HERE from the raw distance-from-centre the client reports. Grading server-side (and
    // clamping the distance) means a tampered client can't simply claim PIXEL PERFECT on every swing.
    // No timing info (a swing with no bar) is treated as a glancing blow — but a distance of EXACTLY 0 is the
    // best swing in the game, and `|| 0.5` was folding that into the miss band: dead centre came back GLANCING
    // with a 2.4s cooldown while the client had already graded it PIXEL PERFECT at 1.0s. Test for null, not
    // for falsiness.
    const clamped = dist == null || Number.isNaN(Number(dist)) ? 0.5 : Math.min(0.5, Math.max(0, Number(dist)));
    const grade = gradeForDist(clamped);

    // COMBO. A good-or-better swing extends the chain; anything worse resets it to 1. Read from the row so it
    // survives a refresh and a client can't hold a chain open by simply never reporting its misses.
    const kept = (GRADE_RANK[grade.key] ?? 0) >= GRADE_RANK[COMBO_MIN_GRADE];
    const priorCombo = Math.max(0, Number(prior?.combo) || 0);
    const combo = kept ? priorCombo + 1 : 0;
    const comboMult = Math.min(COMBO_MAX, 1 + Math.max(0, combo - 1) * COMBO_STEP);

    // PROC. Rolled off the grade AND the chain, so it's a reward for a run of clean hits rather than a lottery.
    const proc = kept ? rollStrikeProc(grade.key, combo) : null;

    const dmg = Math.max(1, Math.round(hit.damage * grade.mult * comboMult * (proc?.mult || 1)));
    const updated = await db.queryOne(`UPDATE mkt_town_event SET hp = GREATEST(0, hp - $2) WHERE id = $1 AND status = 'active' RETURNING hp`, [eventId, dmg]).catch(() => null);
    const mine = await db.queryOne(
        `INSERT INTO mkt_town_event_hit (event_id, buyer_id, damage, hits, combo, last_hit_at) VALUES ($1, $2, $3, 1, $4, $5)
         ON CONFLICT (event_id, buyer_id) DO UPDATE SET damage = mkt_town_event_hit.damage + $3, hits = mkt_town_event_hit.hits + 1, combo = $4, last_hit_at = $5
         RETURNING damage, hits`,
        [eventId, buyerId, dmg, combo, arrivedAt]
    ).catch(() => null);
    bumpTownQuest(buyerId, "rally", 1).catch(() => {});
    const hp = updated?.hp ?? ev.hp;
    let killed = false;
    let myReward = null;
    if (hp <= 0) {
        await resolveTownEvent(eventId, "defeated").catch(() => {});
        killed = true;
        // Read back what the finisher ACTUALLY earned. Rewards are tiered by contribution now, so this can no
        // longer be assumed — the wolf who lands the last hit isn't necessarily the one who carried the fight.
        const paid = await db.queryOne(
            `SELECT reward_gold, reward_xp, reward_chest, reward_tier FROM mkt_town_event_hit WHERE event_id = $1 AND buyer_id = $2`,
            [eventId, buyerId]
        ).catch(() => null);
        myReward = {
            gold: Number(paid?.reward_gold) || 0,
            xp: Number(paid?.reward_xp) || 0,
            chest: paid?.reward_chest || null,
            tier: paid?.reward_tier || null,
            tierLabel: RAID_TIERS.find((t) => t.key === paid?.reward_tier)?.label || null,
        };
    }
    return {
        ok: true, damage: dmg, crit: Boolean(hit.crit), proc: hit.proc || null,
        grade: grade.key, gradeLabel: grade.label, mult: grade.mult,
        // The server owns the cooldown too, so the button can never re-arm before the throttle would accept it.
        cooldownMs: STRIKE_COOLDOWN_MS[grade.key] ?? STRIKE_COOLDOWN_MS.miss,
        combo, comboMult: Math.round(comboMult * 100) / 100, comboBroken: !kept && priorCombo >= 3,
        strikeProc: proc ? { key: proc.key, label: proc.label, tell: proc.tell, mult: proc.mult } : null,
        hp, hpMax: ev.hp_max, hpPct: ev.hp_max ? Math.max(0, Math.round((hp / ev.hp_max) * 100)) : 0,
        myDamage: Number(mine?.damage || dmg), killed,
        reward: myReward,
    };
}

// A back-and-forth exchange (like the ship battles): both open at 100 HP and trade blows scaled by their power,
// with crits + randomness so it's never a lock. Returns the full turn-by-turn script for the client to animate.
function simulateDuel({ myPower, foePower, myCrit = 0, myCritPow = 30 }) {
    let me = 100, foe = 100;
    const events = [];
    const swing = (power, crit, critPow) => {
        let dmg = (8 + randInt(0, 7)) * (1 + Math.max(0, power) * 0.012);
        const isCrit = Math.random() < Math.min(0.55, Math.max(0, crit) / 100);
        if (isCrit) dmg *= 1.5 + Math.max(0, critPow) / 100;
        return { dmg: Math.max(1, Math.round(dmg)), crit: isCrit };
    };
    for (let round = 0; round < 30 && me > 0 && foe > 0; round += 1) {
        const a = swing(myPower, myCrit, myCritPow);
        foe = Math.max(0, foe - a.dmg);
        events.push({ side: "me", dmg: a.dmg, crit: a.crit, me, foe });
        if (foe <= 0) break;
        const b = swing(foePower, 8, 30);
        me = Math.max(0, me - b.dmg);
        events.push({ side: "foe", dmg: b.dmg, crit: b.crit, me, foe });
    }
    return { win: foe <= 0 ? me > 0 : me >= foe, events, myHp: me, foeHp: foe };
}

// Fight ONE foe: a duel exchange. Win → small XP + coin + a low loot chance; a loss pays a little consolation.
// Your FIRST duel of a raid always drops a low-tier chest (thanks for coming down to play). Wins drain the wave
// (which just refills — the raid runs its full timer).
// enemyId targets a specific foe on the shared roster; the duel claims it, then drops it on a win.
/**
 * Resolve one encounter in a town raid — the spoils, the shared roster, the wave, the quests, the badges.
 *
 * `decided` is how a RAID BOUT gets paid. The fight itself no longer has to happen in here: a goblin is fought
 * on the arena engine now, with your class and your skills (see startTownBout), and when that bout ends the
 * winner is already known. Rather than a second copy of every payout — chests, scrap, the wave advance, the
 * chieftain, the raid-won celebration — the bout hands the result to this, which has always owned all of it.
 *
 * Passing `decided` also skips the timing grade and the duel simulation, which is the entire point: there is
 * no timing bar in a raid any more.
 */
export async function duelRaidEnemy(buyerId, eventId, enemyId = null, dist = null, { decided = null } = {}) {
    if (!buyerId) return { ok: false, error: "not_signed_in" };
    // started_at is needed by the XP budget below — XP events carry no raid ref, so "this raid" means "since it
    // started". Without it the window falls back to an hour and bleeds a previous raid's XP into this one's cap.
    const ev = await db.queryOne(`SELECT id, hp, hp_max, meta, kind, name, started_at FROM mkt_town_event WHERE id = $1 AND status = 'active'`, [eventId]).catch(() => null);
    if (!ev) return { ok: false, error: "no_event" };
    const prior = await db.queryOne(`SELECT last_hit_at, combo FROM mkt_town_event_hit WHERE event_id = $1 AND buyer_id = $2`, [eventId, buyerId]).catch(() => null);
    if (prior?.last_hit_at && Date.now() - new Date(prior.last_hit_at).getTime() < DUEL_THROTTLE_MS) return { ok: false, error: "too_fast" };
    const firstDuel = !prior;
    // Your combat power for the exchange (gear + pet offense + Raid Fury attunement).
    const [stats, pet, util] = await Promise.all([
        getEquippedStats(buyerId).catch(() => ({})),
        getPetCombatBonus(buyerId).catch(() => ({ stats: {} })),
        getEquippedUtilTotals(buyerId).catch(() => ({ raidDmg: 0 })),
    ]);
    const ps = pet?.stats || {};
    const might = (stats.might || 0) + (ps.might || 0);
    const ferocity = (stats.ferocity || 0) + (ps.ferocity || 0);
    const critC = Math.min(60, (stats.crit_chance || 0) + (ps.crit_chance || 0));
    const critP = (stats.crit_power || 0) + (ps.crit_power || 0) || 30;
    let myPower = 6 + might * 0.9 + ferocity * 0.6;
    myPower *= 1 + (util.raidDmg || 0) / 100;
    // TIMING. Graded server-side from the reported distance-from-centre and clamped, so a tampered client can't
    // claim PIXEL PERFECT every swing. A clean strike roughly doubles your power for the exchange; a glancing one
    // halves it — which is what makes the fight skill rather than a stat roll.
    const grade = dist == null ? { key: null, label: null, mult: 1 } : gradeForDist(Math.min(0.5, Math.max(0, Number(dist))));
    const timingMult = dist == null ? 1 : 0.5 + (grade.mult / STRIKE_GRADES[0].mult) * 1.5; // glancing 0.65x → pixel 2.0x
    myPower *= timingMult;
    const type = TOWN_EVENT_TYPES[ev.kind] || {};
    // A BOUT ALREADY FOUGHT IS NOT SIMULATED AGAIN. `decided` carries the outcome of a real arena-engine fight
    // and the foe's remaining health, so everything below reads it exactly as it read the old simulation.
    const sim = decided
        ? { win: Boolean(decided.win), foeHp: decided.win ? 0 : Math.max(0, Math.min(100, Number(decided.foeHpPct) ?? 100)), events: [] }
        : simulateDuel({ myPower, foePower: type.duelPower || 16, myCrit: critC, myCritPow: critP });
    // Record participation (damage this exchange = foe HP removed; hits = duels won — powers the leaderboard).
    const dealt = Math.round(100 - sim.foeHp);
    const mine = await db.queryOne(
        `INSERT INTO mkt_town_event_hit (event_id, buyer_id, damage, hits, last_hit_at) VALUES ($1, $2, $3, $4, NOW())
         ON CONFLICT (event_id, buyer_id) DO UPDATE SET damage = mkt_town_event_hit.damage + $3, hits = mkt_town_event_hit.hits + $4, last_hit_at = NOW()
         RETURNING damage, hits`,
        [eventId, buyerId, dealt, sim.win ? 1 : 0]
    ).catch(() => null);
    bumpTownQuest(buyerId, "rally", 1).catch(() => {});

    // Which foe the blow actually landed on. Usually the one tapped; on a redirect it is the one engageEnemy
    // handed over instead, and the screen needs to know so it kills the right body on the board.
    let struck = enemyId;
    const loot = [];
    // (Chests are RARE from skirmish foes now — only the occasional lucky win-drop below, no guaranteed chest.)

    let xp = 0, coin = 0;
    let hp = ev.hp, wave = Number(ev.meta?.wave) || 1;
    let cleared = null; // "wave" | "chieftain" | "raid_won" — drives the client's celebration
    if (sim.win) {
        xp = DUEL_WIN_XP + randInt(0, 10);
        coin = DUEL_WIN_GOLD + randInt(0, 14);
        // Low loot chance on a win.
        // ── ONE LOOT ROLL, TWO THINGS IT CAN BE ──────────────────────────────────────────────────────────
        // A raider drops what they were carrying: usually a chest, sometimes a page torn out of something.
        // The recipe used to be its own 4.5% roll fired further up, so a win could pay both.
        if (Math.random() < DUEL_LOOT_CHANCE) {
            let paid = null;
            if (Math.random() < 0.22) {
                const { grantRecipeReward } = await import("@/lib/marketplace/cooking.js");
                const rec = await grantRecipeReward(buyerId, "town_raid").catch(() => null);
                if (rec) paid = { kind: "recipe", label: `A torn page — ${rec.name}`, emoji: "📜", recipe: rec.id };
            }
            if (!paid) {
                await addChests(buyerId, { wooden: 1 }, { source: "town_raid_loot" }).catch(() => {});
                paid = { kind: "chest", tier: "wooden", label: "Wooden Chest", emoji: "🧰" };
            }
            loot.push(paid);
        }
        // Kill the REAL foe on the shared roster (claim → strike), so the whole plaza sees the same board change.
        let foeKind = null;
        if (enemyId) {
            const claim = await engageEnemy(buyerId, enemyId).catch(() => null);
            if (claim?.ok) {
                // ── STRIKE THE FOE YOU WERE GIVEN, NOT THE ONE YOU ASKED FOR ─────────────────────────
                // engageEnemy REDIRECTS. If the foe you named is dead or held by somebody else it claims a
                // free one instead and says so — deliberately, because "you may not hit that bandit" is an
                // honest and useless answer. It returns the id it actually claimed.
                //
                // This line then struck `enemyId`, the one that was asked for and refused. So on every
                // redirect the damage went to a foe this member does not hold — one already dead (the blow
                // lands on nothing and the plaza sees no change) or one somebody else is mid-fight with —
                // while the foe actually claimed for them was never touched and stayed locked to their name.
                //
                // Sunflower Jinxx, after a raid: "It's still giving me a different mob than what I click on
                // multiple times a raid. I killed 83 this time and I'd say about 15 times it was not what I
                // clicked on, nor was it one near by." The redirect picks `ORDER BY slot LIMIT 1` — the
                // lowest slot in the wave — which is why the foe it lands on is never the one beside you.
                //
                // `foeId` is the claim's own id everywhere below: the strike, the shared-boss unit, and what
                // goes back to the screen so it animates the body that actually fell.
                const foeId = claim.enemyId ?? enemyId;
                struck = foeId;
                foeKind = claim.kind || null;
                // A won duel drops an ordinary foe outright. A SHARED boss takes one unit instead — see
                // sharedHitFor — because otherwise the first bout to finish kills it whatever its health is,
                // and everybody else's fight was decoration.
                const share = sharedHitFor(claim.kind);
                const st = await strikeEnemy(buyerId, foeId, share || claim.hpMax).catch(() => null);
                if (st?.ok && st.waveCleared) {
                    // Wave down. Next wave, or the chieftain, or — after the chieftain — the raid is WON.
                    if (st.wave >= CHIEFTAIN_WAVE) {
                        await resolveTownEvent(eventId, "defeated").catch(() => {});
                        cleared = "raid_won";
                    } else {
                        const fighters = await liveFighterCount(eventId).catch(() => 1);
                        await spawnWave(eventId, st.wave + 1, fighters).catch(() => {});
                        cleared = st.wave + 1 >= CHIEFTAIN_WAVE ? "chieftain" : "wave";
                        wave = st.wave + 1;
                    }
                }
            }
        }
        // SCRAP. A tougher foe was carrying better junk, so elites and the chieftain drop more often. This is
        // outside the gold/XP ceiling on purpose: the cap exists to stop gold farming, and fodder is the one
        // reward a smith is SUPPOSED to grind for. It self-limits anyway — you can only be dropped gear you
        // don't already own, so the supply is exactly "however much you've melted down".
        const elite = foeKind === "elite" || foeKind === "chieftain";
        if (Math.random() < DUEL_FODDER_CHANCE + (elite ? DUEL_FODDER_ELITE_BONUS : 0)) {
            const junk = await grantSalvageFodder(buyerId, { source: "raid_drop" }).catch(() => null);
            if (junk) loot.push({ kind: "gear", itemId: junk.id, label: junk.name, rarity: junk.rarity, emoji: junk.rarity === "rare" ? "⚙️" : "🔩" });
        }
        // Keep the legacy shared HP bar in step so the raid HUD still reads sensibly.
        const perEnemy = Math.max(1, Math.round((ev.hp_max || 600) / (type.enemies || 6)));
        const upd = await db.queryOne(`UPDATE mkt_town_event SET hp = GREATEST(0, hp - $2) WHERE id = $1 AND status = 'active' RETURNING hp`, [eventId, perEnemy]).catch(() => null);
        hp = Math.max(0, upd?.hp ?? ev.hp);
    } else {
        coin = DUEL_LOSS_GOLD; // never nothing
        // AND THE FOE GOES BACK ON THE BOARD. Losing used to keep the claim, so a foe you could not beat stayed
        // locked to you — unclickable by anyone else — until you left the plaza for 45 seconds. Whoever is
        // holding up the wave is exactly the person least able to free it.
        if (enemyId) await releaseEnemy(buyerId, enemyId).catch(() => {});
    }

    // ── THE PER-RAID CEILING ─────────────────────────────────────────────────────────────────────────────────
    // Clamp to what's left of this fighter's budget for THIS raid, counted from what the ledger says they've
    // already taken. Foes still die, damage still counts, badges and quests still progress — the farm is what
    // stops. Reading the ledger means the cap survives a refresh, a second device, and a server restart.
    const spent = await db.queryOne(
        `SELECT COALESCE(SUM(delta), 0)::int AS gold FROM mkt_coin_event
          WHERE buyer_id = $1 AND reason = 'town_duel' AND ref = $2 AND delta > 0`,
        [buyerId, String(eventId)]
    ).catch(() => null);
    // THE FREE COMPANY doubles the ceiling — both halves of it, because the gold budget and the XP budget are
    // one promise about how much a raid can pay and lifting only one would read as a bug. It moves the CAP,
    // never the per-duel payout: a fight still pays what a fight pays, the day just stops paying later.
    const budgetX = (await hasPower(buyerId, "free_company")) ? 2 : 1;
    const goldLeft = Math.max(0, DUEL_GOLD_BUDGET * budgetX - Number(spent?.gold || 0));
    const xpSpent = await db.queryOne(
        `SELECT COALESCE(SUM(points), 0)::int AS xp FROM mkt_xp_event
          WHERE buyer_id = $1 AND action = 'town_duel' AND created_at > $2`,
        [buyerId, ev.started_at || new Date(Date.now() - 3600000)]
    ).catch(() => null);
    const xpLeft = Math.max(0, DUEL_XP_BUDGET * budgetX - Number(xpSpent?.xp || 0));
    // ── ⚠️ "CAPPED" AND "JUST RAN OUT" ARE DIFFERENT SENTENCES, AND ONLY ONE IS WORTH SAYING ────────────
    // Sunflower Jinxx: "Anyone notice how every raid mob you kill always says 'Raid spoils are done for the
    // day - the fight still counts'. What is that referring to?"
    //
    // It was telling the truth and telling it far too often. The XP budget is 280 against an average 17 a
    // kill, so it is dry after about sixteen — and members are doing a hundred and thirty in two days, which
    // meant the same sentence on more than a hundred consecutive recaps. A notice repeated that many times
    // stops being information and becomes furniture; Sunflower had read it so many times she no longer knew
    // what it referred to, which is the clearest possible evidence it was not working.
    //
    // So it fires on the TRANSITION: the fight that actually crossed the line still says so, and the fights
    // afterwards stay quiet. Nothing about the budget or the payout changes here — this is only about when
    // the member is told.
    const cappedGold = coin > 0 && goldLeft <= 0;
    const cappedXp = xp > 0 && xpLeft <= 0;
    const crossedGold = coin > 0 && goldLeft > 0 && coin > goldLeft;
    const crossedXp = xp > 0 && xpLeft > 0 && xp > xpLeft;
    coin = mint(Math.min(coin, goldLeft), "town_duel");
    xp = Math.min(xp, xpLeft);

    if (coin > 0) {
        const paid = await db.queryOne(`UPDATE mkt_buyer SET gold = gold + $2 WHERE id = $1 RETURNING gold`, [buyerId, coin]).catch(() => null);
        await logCoin(buyerId, coin, "town_duel", { balanceAfter: paid?.gold, ref: String(eventId) }).catch(() => {});
    }
    if (xp > 0) await awardXp(buyerId, "town_duel", { points: xp, gold: 0 }).catch(() => {});

    return {
        ok: true, win: sim.win, events: sim.events, reward: { xp, coin, loot }, firstDuel, hp, wave,
        // The foe that actually took the blow — see the redirect note above. The client marks THIS one dying.
        struck, redirected: String(struck) !== String(enemyId),
        wins: Number(mine?.hits || 0), foeEmoji: type.emoji || "🗡️", cleared,
        grade: grade.key, gradeLabel: grade.label,
        // Tell the client the spoils are done, so it can say so instead of silently paying zero — but only
        // on the fight that ran them out. `cappedNow` is kept separately for anything that wants the state
        // rather than the event.
        capped: crossedGold || crossedXp,
        cappedNow: cappedGold || cappedXp,
    };
}
