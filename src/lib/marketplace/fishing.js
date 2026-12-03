import "server-only";

import { db } from "@/lib/db";
import { luckyChance } from "@/lib/marketplace/fortune.js";
import { fortuneFor } from "@/lib/marketplace/fortune-server.js";
import { groveToolPct } from "@/lib/marketplace/grove-tools.js";
import { shopIsOpenNow } from "@/lib/marketplace/store-hours.js";
import { hasUnlock } from "@/lib/marketplace/casino-perks.js";
import { HALLOWEEN_PUBLIC } from "@/lib/marketplace/halloween.js";
import { baitById, spendFromPantry } from "@/lib/marketplace/cooking.js";
import { awardXp } from "@/lib/marketplace/xp.js";
import { logCoin } from "@/lib/marketplace/coins.js";
import { addChests } from "@/lib/marketplace/chests.js";
import { trackActivity } from "@/lib/marketplace/activity.js";
import { grantEventBadge } from "@/lib/marketplace/badges.js";
import { hasPower, oneIn, equippedPowers, powerRoll } from "@/lib/marketplace/ascension-powers.js";
import { mint } from "@/lib/marketplace/gold-rate.js";
import { COIN_ICON } from "@/lib/coin-icon";
import { surpriseChest, SURPRISE_WEIGHT } from "@/lib/marketplace/chests.js";

// ── FISHING ──────────────────────────────────────────────────────────────────────────────────────────────────
// A voyage is four hours of nothing happening. That dead time is where fishing lives: while the boat is at sea
// (or docked at the island before you dig), you can drop a line over the rail.
//
// The loop is three beats and takes about fifteen seconds:
//   CAST   you pick a spot; the server rolls what's down there and how long it takes to notice your bait.
//   BITE   the line twitches at a moment you can't predict. Tap.
//   REEL   a tension band sweeps; keep the line in the green. How well you reel decides how BIG the fish is.
//
// Two design rules, both from things that went wrong elsewhere in the game:
//
//   1. NOTHING IS PUNISHED. A sloppy reel lands a smaller fish, never nothing. Miss the bite entirely and the
//      fish "steals your bait" — and the cast is REFUNDED, because losing a limited daily resource to a
//      half-second reaction window is the exact kind of forced-timing pressure this game deliberately avoids.
//   2. THE PRIZE IS THE LOG, NOT THE GOLD. Payouts here are small on purpose (a good catch is worth less than a
//      single raid duel). What you're actually playing for is a filled-in Fishing Log, a personal best for every
//      species, and your name on the Den's record board. That scales forever without inflating the economy.
//
// The fish is rolled SERVER-side at cast time and parked in `fish_state`, so the client cannot reroll for a
// rarer one, and the landing is guarded by an atomic clear of that column so a resubmit can't double-pay.

// ── THE SPECIES ──────────────────────────────────────────────────────────────────────────────────────────────
// odds     percentage chance of being what bites — the whole table sums to 100
// lb       [min, max] weight in pounds; personal bests and the record board are measured here
// gold/xp  paid at the TOP of the weight range and scaled down by how heavy yours actually was
//
// `odds` is the ONLY thing deciding what bites. No voyage gates, no weather gates, no unlock ladder — the sea
// is the same for a first-day member and a hundred-voyage veteran, and rarity is expressed purely as odds.
// That was a deliberate reversal: gating meant most of the roster was invisible for weeks (and, when the gate
// was weather, invisible forever for anyone who declined a location prompt).
//
// `lb` is the weight range in pounds. Fishing records are kept by weight everywhere in the real world, and the
// catch screen compares yours against the species best, so weight is the unit the whole feature speaks.
// ── WHAT A CAST IS WORTH ─────────────────────────────────────────────────────────────────────────────────────
// The gold and xp columns below are the ORIGINAL hand-authored ones, kept exactly as written so the shape of
// the table — which fish is worth more than which — stays where it was. PAYOUT is applied on top.
//
// Measured before touching it: a fish averaged 14 gold, a common paid FIVE, and twelve casts came to about 124
// gold for the day. One tier-1 cooking dish pays 90-160 and cooking has no daily cap, so a full day at the rail
// was worth roughly one cheap plate. That is not a reward, it is a rounding error, and it is why fishing read
// as something to tick off rather than something to do.
//
// x3 puts a common at 15, a day at ~370, and a mythic at ~775 — in the same conversation as the other loops
// without becoming the best of them. Deliberately not the 5x that would have matched cooking outright: fishing
// also pays gear, chests, seeds, recipes and doubloons on the side, and those are the half people actually
// remember.
const PAYOUT = 3;
const F = (id, name, emoji, rarity, odds, lb, gold, xp) => ({ id, name, emoji, rarity, odds, lb,
    gold: Math.round(gold * PAYOUT), xp: Math.round(xp * PAYOUT) });

// PAYOUT TUNING, and the story behind these numbers so nobody re-derives them from scratch:
//
// The first pass paid 150-300 gold a day. That got cut by 75% on the belief that fishing had handed out a
// 2,000-gold catch — but the ledger showed the catches themselves paid 4 and 27 gold. The jackpot was two
// one-time BADGES (fish_first + fish_record_holder, 120 each) firing on the very first cast. The cut was made
// on a false premise and left a full day of fishing worth 30-58 gold, under half of one daily quest.
//
// These sit at roughly HALF the original: a day lands around 60-120 gold, a mythic near 300. Still well under
// a daily quest at 110-140, so it can't be farmed as an income source, but a legendary is worth landing and a
// mythic — which shows up about twice a month — actually feels like an event.
// Odds are literal percentages of a catch and sum to 100, so the table can be read straight down without doing
// any arithmetic: a Sardine is 14 casts in 100, a Leviathan Fry is 1 in 500.
// TEN NEW SPECIES (asked for in the survey — "Id love more fish species"). 24 -> 34.
//
// Every band's TOTAL is unchanged: common still 62, rare 28, epic 8, legendary 1.6, mythic 0.4. The existing
// species were shaved to make room rather than the bands being widened, because the band totals ARE the
// economy — widening `epic` to fit two more epics would quietly make every day's fishing more valuable, and
// nothing else in the game moved to pay for it. More things to find; the same odds of finding something good.
export const FISH = [
    // ── COMMON · 62% of catches ──
    F("fish_sardine", "Sardine", "🐟", "common", 9.0, [0.1, 0.8], 4, 4),
    F("fish_perch", "Silver Perch", "🐟", "common", 8.5, [0.4, 3.0], 4, 4),
    F("fish_mackerel", "Mackerel", "🐟", "common", 8.0, [0.8, 6.0], 6, 6),
    F("fish_crab", "Rock Crab", "🦀", "common", 7.5, [0.5, 4.0], 6, 6),
    F("fish_squid", "Bay Squid", "🦑", "common", 7.5, [1.0, 9.0], 8, 6),
    F("fish_herring", "Silver Herring", "🐟", "common", 7.5, [0.2, 1.6], 5, 5),
    F("fish_cockle", "Sand Cockle", "🐚", "common", 7.0, [0.1, 0.6], 5, 5),
    F("fish_smelt", "River Smelt", "🐟", "common", 7.0, [0.1, 1.1], 5, 4),

    // ── RARE · 28% ──
    F("fish_snapper", "Ruby Snapper", "🐠", "rare", 3.5, [2.0, 16.0], 14, 10),
    F("fish_shrimp", "Tiger Prawn", "🦐", "rare", 3.5, [0.2, 1.5], 12, 8),
    F("fish_pufferfish", "Pufferfish", "🐡", "rare", 3.2, [1.0, 7.0], 16, 10),
    F("fish_lobster", "Blue Lobster", "🦞", "rare", 3.2, [1.5, 12.0], 20, 14),
    F("fish_octopus", "Reef Octopus", "🐙", "rare", 3.0, [3.0, 34.0], 18, 12),
    F("fish_moonfish", "Moonfish", "🌙", "rare", 3.0, [2.0, 24.0], 20, 14),
    F("fish_eel", "Ribbon Eel", "🐍", "rare", 3.0, [1.0, 9.0], 18, 12),
    F("fish_seabass", "Kelp Bass", "🐟", "rare", 2.9, [3.0, 26.0], 16, 11),
    F("fish_urchin", "Fire Urchin", "🌰", "rare", 2.7, [0.3, 2.4], 22, 15),

    // ── EPIC · 8% ──
    F("fish_swordfish", "Swordfish", "🗡️", "epic", 1.4, [45, 700], 40, 26),
    F("fish_tuna", "Bluefin Tuna", "🐟", "epic", 1.3, [60, 900], 36, 24),
    F("fish_manta", "Manta Ray", "🪁", "epic", 1.2, [150, 2400], 46, 30),
    F("fish_stormpike", "Storm Pike", "⚡", "epic", 1.2, [6, 48], 48, 32),
    F("fish_anglerfish", "Anglerfish", "🏮", "epic", 1.1, [2, 18], 44, 28),
    F("fish_sunfish", "Ocean Sunfish", "☀️", "epic", 0.9, [300, 4200], 50, 34),
    F("fish_lionfish", "Emberfin Lionfish", "🦁", "epic", 0.9, [1.5, 14], 52, 34),

    // ── LEGENDARY · 1.6% ──
    F("fish_shark", "Great White", "🦈", "legendary", 0.40, [400, 2800], 96, 66),
    F("fish_dolphin", "Ghost Dolphin", "🐬", "legendary", 0.35, [180, 700], 88, 60),
    F("fish_marlin", "Black Marlin", "🐟", "legendary", 0.32, [220, 1600], 104, 72),
    F("fish_coelacanth", "Coelacanth", "🦴", "legendary", 0.28, [60, 240], 120, 84),
    F("fish_narwhal", "Frost Narwhal", "🦄", "legendary", 0.25, [900, 3600], 130, 90),

    // ── MYTHIC · 0.4% — five of these exist in the whole ocean ──
    F("fish_whale", "Sunlit Whale", "🐋", "mythic", 0.12, [4000, 40000], 210, 156),
    F("fish_kraken", "Kraken Spawn", "🦑", "mythic", 0.09, [300, 4200], 240, 180),
    F("fish_leviathan", "Leviathan Fry", "🐉", "mythic", 0.08, [500, 6000], 280, 204),
    F("fish_starfish", "Fallen Star", "⭐", "mythic", 0.06, [0.5, 9.0], 300, 228),
    F("fish_tidewyrm", "Tidewyrm Hatchling", "🐲", "mythic", 0.05, [700, 8000], 320, 240),
];

// ── THE DEEP WATER CHARTS ────────────────────────────────────────────────────────
// Six species that do not exist for anybody who has not bought the charts (15,000 chips, at the Counter).
//
// A SEPARATE LIST, NOT SIX MORE ROWS IN `FISH`. That is the whole design and it is not tidiness — `FISH`
// feeds the compendium, FISH_COUNT, the "caught them all" badge and the odds column. Appending to it would
// put six fish nobody can catch into everybody's log and move the badge out of reach for every member who
// has not paid. The gate is therefore additive: an owner rolls against FISH + DEEP_FISH, everyone else rolls
// against FISH, and nothing anywhere filters a full list down for display.
//
// THE ODDS SIT ON TOP. Their weights total 9.1 against the base table's 100, so an owner sees a deep-water
// fish about one cast in twelve; the ordinary table's internal balance is untouched, exactly as it was when
// the ten new species were added. What you buy is MORE water, not better odds in the water you had.
const DEEP_FISH = [
    F("fish_lanternjaw", "Lanternjaw", "\u{1F41F}", "rare", 3.2, [4, 40], 30, 22),
    F("fish_glassfin", "Glass Fin Ray", "\u{1F420}", "rare", 2.6, [8, 70], 38, 26),
    F("fish_bonecrab", "Abyssal Bone Crab", "\u{1F980}", "epic", 1.8, [20, 180], 74, 48),
    F("fish_gulper", "Black Gulper", "\u{1F41F}", "epic", 1.0, [60, 520], 120, 70),
    F("fish_hadaloctopus", "Hadal Octopus", "\u{1F419}", "legendary", 0.4, [180, 1600], 240, 130),
    F("fish_lightless", "The Lightless Thing", "\u{1F41A}", "mythic", 0.1, [900, 11000], 520, 300),
];

// ── WHAT IS IN THE WATER ONLY IN OCTOBER ─────────────────────────────────────────────────────────────────
// Four species that exist while the Halloween event is on and at no other time. SAME SHAPE AS DEEP_FISH and
// for the same reasons, which are worth restating because getting either one wrong is a permanent mistake:
//
// ⚠️ NOT FOUR MORE ROWS IN `FISH`. `FISH` is the compendium, FISH_COUNT, the odds column and the denominator
// behind "34 of 34 species logged". Putting a seasonal fish in it would move the finish line for every member
// who did not fish in October — and unlike the deep charts, which are a shelf you can always go and buy, a
// month that has ended cannot be bought. It would be a completion nobody can ever complete again.
//
// THE ODDS SIT ON TOP, exactly like the charts: 6.0 against the base table's 100, so a Halloween species is
// about one cast in eighteen and the ordinary table's internal balance is untouched. A cast still lands one
// fish — the event adds things to FIND, not casts and not income.
//
// Paid at their own band's going rate rather than above it. The deep species pay a premium because they cost
// 15,000 chips; these cost nothing, and a seasonal fish that out-earns the ocean turns a costume into a
// payday. Compare fish_eel (rare, 18), fish_stormpike (epic, 48), fish_marlin (legendary, 104) and
// fish_starfish (mythic, 300) — these sit beside them, not above.
//
// ⚠️ GATED ON HALLOWEEN_PUBLIC ALONE, NOT ON `town_halloween`. The costume toggle is a preference about how
// your world LOOKS; this is content. A member who prefers the undecorated plaza must not quietly lose four
// species for it — the chests make exactly the same distinction, and for the same reason.
const HALLOWEEN_FISH = [
    F("fish_hw_wickfish", "Wickfish", "\u{1F56F}️", "rare", 3.20, [0.6, 5.0], 18, 12),
    F("fish_hw_bonepike", "Bone Pike", "\u{1F9B4}", "epic", 1.90, [4, 36], 48, 32),
    F("fish_hw_gourdfin", "Gourdfin", "\u{1F383}", "legendary", 0.72, [30, 260], 110, 76),
    F("fish_hw_drownedcrown", "The Drowned Crown", "\u{1F451}", "mythic", 0.18, [200, 2600], 300, 224),
];
export const HALLOWEEN_FISH_IDS = HALLOWEEN_FISH.map((f) => f.id);
const IS_HALLOWEEN_FISH = new Set(HALLOWEEN_FISH_IDS);

// Lookups resolve EVERY list. A pantry row, a record on the board and a cooking ingredient all key off an id
// that is already in the member's own data, so failing to resolve one would break an owner's kitchen rather
// than protect anything — and in November it would break it for everybody who fished in October. Rolling is
// what is gated, not naming.
const ALL_FISH = [...FISH, ...DEEP_FISH, ...HALLOWEEN_FISH];
// EXPORTED so locked-content.js can build the "may this member see this ref" gate off the real list rather
// than a copy of it. Ids only — the species themselves stay private, because a caller that can read a deep
// fish's name and weight is a caller that can leak them.
export const DEEP_FISH_IDS = DEEP_FISH.map((f) => f.id);
const BY_ID = new Map(ALL_FISH.map((f) => [f.id, f]));
export const fishById = (id) => BY_ID.get(id) || null;
export const FISH_COUNT = FISH.length;

/**
 * The member's PERMANENT table — the one the log, the odds column and the species denominator are built from.
 * Owners get the deep water folded in; nobody else can see that it exists.
 *
 * ⚠️ NO SEASONAL SPECIES HERE, deliberately. This is the list that answers "how many are there", and that
 * answer has to read the same in November as it did in October.
 */
export const fishTableFor = (deep) => (deep ? [...FISH, ...DEEP_FISH] : FISH);

/**
 * The table a CAST rolls against — the permanent one plus whatever the season has put in the water. Separate
 * from fishTableFor because the two questions genuinely differ for one month a year: what can I catch today,
 * versus what my collection is measured against.
 */
export const rollTableFor = (deep) => (HALLOWEEN_PUBLIC ? [...fishTableFor(deep), ...HALLOWEEN_FISH] : fishTableFor(deep));

const RARITY_ORDER = ["common", "rare", "epic", "legendary", "mythic"];
const RARITY_RANK = Object.fromEntries(RARITY_ORDER.map((r, i) => [r, i]));

// ── TUNING ───────────────────────────────────────────────────────────────────────────────────────────────────
const CASTS_PER_DAY = 5;             // the daily allowance
const CASTS_PER_ANGLING = 4;         // +1 cast per this many Angling points (sea affinity)
// ── THE CEILING THAT ATE THE UPGRADE ─────────────────────────────────────────────────────────────────────────
// 10 was written as "however much ANGLING you stack" — a ceiling on a free stat that comes off gear. But it
// caps the whole sum, and base(5) + a maxed Line(5) is already 10, so the cap started eating the thing people
// PAY GOLD FOR. Reproduced against live rows: everyone at Line 4-5 with any Angling at all was pinned at 10,
// and buying the next Line level moved their casts by zero. A member reported exactly that ("I'm level 4/5 for
// casts but didn't get any more casts per day") and she was right — she had bought nothing.
//
// 15 is the number the track's own comment claims twenty lines below ("a fully-invested angler gets 15 casts a
// day rather than 10"), and it is the number that makes every purchasable level do something: 5 base + 5 Line
// + 5 from Angling at its own cap. The ceiling still exists — it just no longer sits underneath the shop.
const CASTS_MAX = 15;
const BITE_MIN_MS = 900;             // the line twitches somewhere in this window — unpredictable on purpose
const BITE_MAX_MS = 4200;
const BITE_GRACE_MS = 12000;         // after which the fish has clearly gone (the cast is refunded)
// Rarity weighting: a plain cast is mostly commons. Angling tilts it, and so does a LURE consumable if we ever
// add one. Multiplicative on the weight of anything above common.
const RARE_TILT_PER_ANGLING = 0.035; // +3.5% weight to non-common fish per Angling point
const RARE_TILT_CAP = 0.9;
// (The old SIZE_FROM_QUALITY / SIZE_FROM_ROLL blend lived here. It made size a foregone conclusion — see
// weightFor, where the reel now shapes the distribution instead of averaging into the answer.)
// ── THE HAUL ─────────────────────────────────────────────────────────────────────────────────────────────────
// Every cast rolls ONE bonus alongside the fish (or nothing, which is still the most common outcome). Rolled as
// a single weighted table rather than a stack of independent chances, so the odds are legible and a cast can't
// accidentally pay out four things at once.
//
// Rarer fish shift the table toward the good end — a mythic on the line is the moment to hand out something
// memorable — but even a Sardine can drop a seed or a fragment, so an ordinary cast is never truly empty.
//
// Balance: fishing is FIVE casts a day, not ten, so each cast pays better than it used to. But the first pass
// at that overshot badly: paired with a gear ladder that GUARANTEED the top rarity (see GEAR_ODDS), three casts
// could produce a purple and an orange. These sit between the old table and that overcorrection; the rarity
// fix does most of the work.
//
// Gear and chests still sit under the rates the Forge and the dig pay: fishing should feed those loops, not
// replace them.
// 80% of casts bring up a FISH. The other 20% bring up TREASURE INSTEAD — you pulled something off the sea
// floor rather than out of it. Not both: a cast is one or the other, so "what's on the line?" always has a
// real answer and hauling up a chest is its own moment rather than a footnote under a Sardine.
// ── SOMETHING THAT FIGHTS BACK ───────────────────────────────────────────────────────────────────────────────
// Luke: "you can fish up monsters and get in battles... you actually see everything pop up out of the water as
// you haul it in on your ship."
//
// So a cast has a third outcome. Not a fish, not a chest — a thing on the end of the line that comes up angry,
// and the haul animation is the same one either way: whatever is hooked breaks the surface and you find out
// what it is at the moment it clears the water.
//
// THE FIGHT IS THE ARENA'S, not a new one. `startFishingBout` builds these through statsForPower and
// npcAbilities and hands the bout to the same renderer the plaza raid and the Road use (ArenaClient in
// boutOnly mode). Your class, your tree, your gear and your element all mean exactly what they mean
// everywhere else, and you can genuinely lose. Luke asked for the existing system and this is it — a second
// combat model for fishing would be a second thing to balance and a second thing to get wrong.
//
// THE ART ALREADY EXISTED. Every one of these is a creature plate from public/images/sailing/enc, drawn for
// the marine-encounter table. Only the CREATURES are used — that folder also holds ships (revenue cutters,
// smugglers, corsairs), and you do not hook a sloop on a fishing line.
//
// Power is a gear budget in the same unit as everything else in the arena (best-in-slot is 644), so these are
// legible against the Road: the shallow ones are an early-Road fight, the deep ones are a real one.
export const FISH_MONSTER_CHANCE = 0.08;
// `archetype` MUST be a real key from arena-npc's ARCHETYPES (balanced/brute/wall/duelist/berserker).
// statsForPower falls back to Balanced for anything it does not recognise, silently — so a made-up key here
// would ship eight monsters that all fight identically and nothing would ever say so.
export const FISH_MONSTERS = [
    { id: "reef_crawler", name: "Reef Crawler", tier: 1, power: 110, archetype: "wall", element: "earth",
        art: "/images/sailing/enc/reef_crabs.png",
        blurb: "It came up holding the hook. It does not intend to give it back." },
    { id: "glass_eels", name: "Glass Eel Bloom", tier: 1, power: 150, archetype: "berserker", element: "water",
        art: "/images/sailing/enc/glass_eels.png",
        blurb: "Hundreds of them came up with the line, and they are already aboard." },
    { id: "shalefin", name: "Shalefin", tier: 2, power: 240, archetype: "wall", element: "earth",
        art: "/images/sailing/enc/shalefin.png",
        blurb: "An armoured ray the size of a door, and it landed on your deck." },
    { id: "anglerdeep", name: "The Anglerdeep", tier: 3, power: 360, archetype: "berserker", element: "shadow",
        art: "/images/sailing/enc/anglerdeep.png",
        blurb: "Its own light came up first. You watched it rise for a long time." },
    { id: "reef_drake", name: "Reef Drake", tier: 3, power: 450, archetype: "duelist", element: "fire",
        art: "/images/sailing/enc/reef_drake.png",
        blurb: "It was not hooked. It followed the hook up to see who was pulling." },
    { id: "gravebell", name: "Gravebell", tier: 4, power: 560, archetype: "wall", element: "shadow",
        art: "/images/sailing/enc/gravebell.png",
        blurb: "The tolling started before it surfaced. Everything else in the water left." },
    { id: "kraken_young", name: "Young Kraken", tier: 4, power: 680, archetype: "berserker", element: "water",
        art: "/images/sailing/enc/kraken_young.png",
        blurb: "Only one arm is aboard so far." },
    { id: "world_serpent", name: "The World Serpent", tier: 5, power: 900, archetype: "duelist", element: "storm",
        art: "/images/sailing/enc/world_serpent.png",
        blurb: "The line went taut and the horizon moved. You should not have caught this." },
];
/**
 * WHAT BEATING ONE IS WORTH.
 *
 * Called once, from finishBout, when a hooked monster is put down — the same shape the plaza uses, where the
 * ARENA runs the fight and the feature that started it owns the spoils. None of the Arena's own economy (VP,
 * laurels, the ladder, the streak) belongs to a thing you pulled out of the water, and none of it is touched.
 *
 * Scaled off the monster's tier and nothing else, so the payout is legible from the card you were shown before
 * the fight started. A loss pays nothing and costs nothing beyond the cast — the cast was already spent when it
 * surfaced, and charging twice for the most interesting outcome in the water is how you teach people to stop
 * hooking things.
 */
export async function payFishingMonster(buyerId, monsterId, won) {
    const m = fishMonsterById(monsterId);
    if (!buyerId || !m || !won) return null;
    const gold = mint(120 * m.tier, "fishing");
    const xp = 40 * m.tier;
    // One chest, at a tier the fight earned. The same ladder the dig and the treasure table use, so a Kraken
    // paying a gold chest means the same thing here as it does anywhere else.
    const chest = m.tier >= 5 ? "mythic" : m.tier >= 4 ? "gold" : m.tier >= 3 ? "iron" : "wooden";
    const paid = await db.queryOne(
        `UPDATE mkt_buyer SET gold = gold + $2 WHERE id = $1 RETURNING gold`, [buyerId, gold]
    ).catch(() => null);
    await logCoin(buyerId, gold, "fishing", { balanceAfter: paid?.gold, meta: { monster: m.id } }).catch(() => {});
    await awardXp(buyerId, "fishing", { points: xp, gold: 0, meta: { monster: m.id } }).catch(() => {});
    await addChests(buyerId, { [chest]: 1 }, { source: "fishing", meta: { monster: m.id } }).catch(() => {});
    await trackActivity(buyerId, "fish_monster_won", { monster: m.id, tier: m.tier, gold, xp, chest }).catch(() => {});
    return { gold, xp, chest, name: m.name };
}

export const fishMonsterById = (id) => FISH_MONSTERS.find((m) => m.id === String(id)) || null;

// Which monster a cast turns up. `tilt` is the same rare-tilt every other roll on a cast reads — better bait
// and a levelled Lure pull DEEPER, so the thing that comes up is the thing the water was asked for.
export function rollFishMonster(tilt = 0) {
    const reach = Math.max(1, Math.min(5, 1 + Math.floor(Math.max(0, tilt) / 2) + (Math.random() < 0.25 ? 1 : 0)));
    const pool = FISH_MONSTERS.filter((m) => m.tier <= reach);
    return pool[Math.floor(Math.random() * pool.length)] || FISH_MONSTERS[0];
}

export const TREASURE_CHANCE = 0.20;

// What the treasure is, when it isn't a fish. Percentages of that 20%.
//
// Rebalanced toward LOOT. Gear was 8% and chests 3.6%, so hauling something you could actually equip was a
// once-a-week event and the table read as fragments-and-seeds with a rumour of treasure attached. Gear is now
// 22% and chests 9% — a bit over 30% of treasure hauls put a real object in your hands — with the extra taken
// out of fragments and seeds, which were the two things nobody was short of.
// A treasure haul was a real object nearly half the time (gear 28 + chest 14). Fragments and seeds are what the
// sea floor should mostly give up; gear is the exception you remember.
const TREASURE = { fragment: 25, seed: 26, consumable: 27, gear: 12, chest: 6, pet: 1, recipe: 3 };

// Landing a rare FISH still sweetens things — but as a bonus on top, and only for the genuinely rare ones, so
// a mythic is never a bare fish with no story attached.
// Common and rare catches used to be `nothing: 100` — the overwhelming majority of casts, paying a fish and a
// shrug. They now carry a real chance of white/blue gear, which is the loot people actually want to see early
// and the cheapest thing in the game to hand out: low-rarity items are plentiful and quickly duplicated, so
// grantFishingGear skips anything already owned.
// A common fish paid GEAR 40% of the time, so a five-cast day handed out gear most days. The bonus is still
// there — a cast is rarely empty — it is just far more often fragments or a consumable than a weapon.
// `nothing` WAS THE BIGGEST SLICE ON THE COMMONEST CATCH, and commons are 62% of everything landed — so about
// a quarter of ALL casts paid five gold and no more. A quarter of a feature being a dead press is the whole
// reason it felt like nothing was happening out there.
//
// Every catch gives something now. `nothing` is gone from the top three bands entirely and the weight went to
// doubloons, which is the small, frequent, always-welcome outcome — a cast should hand you SOMETHING even when
// it is not a story. The rarer bands keep their sweeter odds on top.
const FISH_BONUS = {
    common: { doubloons: 52, gear: 12, consumable: 22, recipe: 2, chest: 1 },
    rare: { doubloons: 46, gear: 15, consumable: 22, chest: 4, recipe: 3 },
    epic: { doubloons: 40, gear: 18, consumable: 22, chest: 8, recipe: 5 },
    legendary: { doubloons: 33, consumable: 26, gear: 18, chest: 12, recipe: 8, pet: 1 },
    mythic: { doubloons: 24, consumable: 26, gear: 20, chest: 17, pet: 4, recipe: 9 },
};
// How many fragments a fragment-drop is worth, by fish rarity.
const FRAGMENT_COUNT = { common: 1, rare: 1, epic: 2, legendary: 3, mythic: 5 };
// Coin per step of that table now the treasure wedge pays doubloons instead of chest shards.
//
// ── THE ANCHOR HAD GONE STALE ────────────────────────────────────────────────────────────────────────────
// This was 3, chosen when "a ship battle pays ~12" so that a mythic haul was most of a fight. Measured today
// a ship battle pays 19 doubloons for a re-fight, 44 for a first sinking and 94 for the flagship — and
// MISSING a wooden chest while digging hands over 18 as a consolation prize. So a treasure haul, the good
// outcome on one cast in five, paid 3: a sixth of what the game gives you for failing at something else.
// Luke: "man these fishing rewards are stingy." He was reading a number that had been left behind.
//
// EIGHT re-anchors it against what the rest of the sea actually pays: a common haul is 8, a mythic is 40 —
// just under a first sinking, which is what "most of a fight" was always supposed to mean. It stays below a
// battle per event, which is correct, because a cast is one of twelve a day and a sortie is one of a few.
const FISH_DOUBLOONS_PER_STEP = 8;
// Which chest a chest-drop gives. Wooden is the floor so a common's rare chest hit isn't better than a raid's,
// and gold (tier 3) is the CEILING — fishing shouldn't out-drop a raid or the boss, it should just pay out
// more often than it did.
const CHEST_TIER = { common: "wooden", rare: "wooden", epic: "iron", legendary: "gold", mythic: "gold" };
// Consumables fishing can hand out: sailing relics, farm supplies and pet treats. Deliberately NOT the combat
// potions — fishing shouldn't be a route to boss damage, and every one of these feeds a loop fishing touches.
// Rarer fish draw from the back of this list, so a mythic hands out a Kraken Bait rather than a Pet Treat.
const FISH_CONSUMABLES = [
    "treat_bone", "farm_growth_tonic", "treat_snack", "farm_fertilizer_crate", "spin_lucky_coin",
    "farm_harvest_charm", "sail_lucky_lure", "treat_feast", "farm_fertilizer_haul", "sail_war_drum",
    "sail_treasure_map", "sail_storm_bottle", "treat_mythic", "sail_kraken_bait",
];
// ── WHY THE LIST GOT LONGER ──────────────────────────────────────────────────────────────────────────────────
// Luke: "fishing seems to give a lot of harvest charms, honestly we should get a little more variety when it's
// a non fish."
//
// He is describing the arithmetic exactly. The reach for an ordinary catch capped this list at five, and the
// pick is uniform — so the Harvest Charm was a flat one-in-five of every consumable haul, forever. Five things
// is not a table, it is a rotation you notice within a week.
//
// Five more are threaded in at the tiers they belong to rather than appended at the end, so the good relics
// stay attached to the good fish and it is the SHALLOW end that gets most of the new variety, which is where
// the repetition was being felt.
// How far up that list a rarity can reach (index cap), so the good relics stay attached to the good fish.
// Widened with the list, so every rarity draws from a genuinely bigger pool than it did: a common cast now
// picks one of five rather than one of three, and a mythic reaches the whole table.
const CONSUMABLE_REACH = { common: 4, rare: 7, epic: 9, legendary: 11, mythic: 13 };
// How many seeds a treasure haul brings up, and the band it draws them from. Starts at rare — the floor of a
// once-in-twenty-casts haul should not be a Corn.
const SEED_HAUL = 4;
const FISHING_SEED_BAND = { rare: 42, epic: 40, legendary: 15, mythic: 3 };

// One weighted pick off any of the tables above.
function pickWeighted(table) {
    const entries = Object.entries(table || {});
    const total = entries.reduce((a, [, w]) => a + w, 0);
    if (!total) return "nothing";
    let r = Math.random() * total;
    for (const [kind, w] of entries) { r -= w; if (r <= 0) return kind; }
    return "nothing";
}
// The equipped companion's sea perks. Fetched once per cast rather than per roll.
async function seaPetPerks(buyerId) {
    try {
        const { getPetSystemPerk } = await import("@/lib/marketplace/pet-combat.js");
        const [bite, size, dredge, angling, reel] = await Promise.all([
            getPetSystemPerk(buyerId, "angler_bite"),
            getPetSystemPerk(buyerId, "angler_size"),
            getPetSystemPerk(buyerId, "sea_dredge"),
            // The two PASSIVES — summed across every owned fishing pet, not just the equipped one.
            getPetSystemPerk(buyerId, "angling"),
            getPetSystemPerk(buyerId, "reelStrength"),
        ]);
        // Storm Sense only pays when it's genuinely raining over the shop; Night Angler only outside opening
        // hours. Both are checked here so a cast pays the same way whichever perk is doing the work.
        const [storm, night] = await Promise.all([
            getPetSystemPerk(buyerId, "storm_sense"),
            getPetSystemPerk(buyerId, "night_angler"),
        ]);
        const stormOn = storm > 0 && await denIsRaining();
        const nightOn = night > 0 && !shopIsOpen();
        return {
            bite: bite + angling + (stormOn ? storm : 0),
            size: size + reel + (stormOn ? storm : 0),
            dredge,
            payoutBonus: nightOn ? night / 100 : 0,
        };
    } catch { return { bite: 0, size: 0, dredge: 0, payoutBonus: 0 }; }
}

// ── REAL-WORLD CONDITIONS FOR THE ANGLING PERKS ──────────────────────────────────────────────────────────────
// Night Fishing and Storm Sense both key off the world outside. Resolved against the SHOP's coordinates, not
// the member's — gating on a member's own weather needs a location grant most people never give, and two
// members fishing "together" seeing different weather reads as a bug.
const DEN_LAT = 44.4383, DEN_LON = -93.5836;
// ── THE SHOP'S OWN HOURS, NOT A COPY OF THEM ─────────────────────────────────────────────────────────────────
// This carried its own STORE_HOURS table, with a comment claiming it "matches the site's opening hours". It
// did not: it had Sunday closing at 3 PM while store-hours.js had 5 PM, so the angling perks ran on a shop
// that shut two hours before the real one. A copied constant runs a second, wrong game — and this one was
// wrong for as long as it existed.
const shopIsOpen = (now = new Date()) => shopIsOpenNow(now);
// Rain/drizzle/showers/thunder in the WMO code table open-meteo returns.
const RAINY = (code) => (code >= 51 && code <= 67) || (code >= 80 && code <= 82) || (code >= 95 && code <= 99);
async function denIsRaining() {
    try {
        const { skyAt } = await import("@/lib/marketplace/sky.js");
        const sky = await skyAt({ lat: DEN_LAT, lon: DEN_LON });
        return sky ? RAINY(sky.weatherCode) : false;
    } catch { return false; }
}

const rollTreasure = () => pickWeighted(TREASURE);
// `doubloons` is the same wedge the table used to call `fragment` — grantHaul has paid coin for it since
// chests stopped being assembled from shards. Renamed here so the table says what the player receives.
const rollFishBonus = (rarity) => pickWeighted(FISH_BONUS[rarity] || FISH_BONUS.common);

// Grant one haul entry and describe it for the client. Best-effort throughout: failing to hand over a bonus
// must never cost the member the thing they just landed. `tier` scales the reward and is the fish's rarity for
// a bonus, or the treasure's own rolled tier when the cast came up treasure instead of a fish.
// ── ART FOR A TREASURE HAUL ──────────────────────────────────────────────────────────────────────────────────
//
// This was CALLED in six places and DEFINED in none. Under ESM that's a ReferenceError at call time, and every
// call site sits inside `grantHaul`, whose result is `.catch(() => null)`-ed by the caller — so the throw was
// swallowed and the cast reported treasure with no prize. Worse, the last commit to touch it added the call to
// the FRAGMENT path, which is the fallback used when a real haul can't be granted, so the safety net broke too
// and every treasure since paid out literally nothing.
//
// Each kind reads the art the game already owns. A missing row is null, not a throw: no art should ever cost
// somebody their reward — that's the whole failure being fixed here.
// Where each prize LANDS. Fishing scatters rewards across four other screens — fragments onto the boat, seeds
// into the farm bag, gear into the pack, pets into the pet list — and the reveal named none of them. A member
// hauled up fragments two days running and asked the whole Den "I don't know where they went lol", which is a
// reward that may as well not have paid out.

async function haulSprite(kind, id = null, chestTier = null) {
    try {
        if (kind === "fragment" || kind === "doubloons") {
            const r = await db.queryOne(`SELECT url FROM mkt_town_art WHERE art_key = 'chest_fragment'`).catch(() => null);
            return r?.url || null;
        }
        if (kind === "seed" && id) {
            const r = await db.queryOne(`SELECT url FROM mkt_town_art WHERE art_key = $1`, [`crop_${id}_ripe`]).catch(() => null);
            return r?.url || null;
        }
        if (kind === "consumable" && id) {
            const r = await db.queryOne(`SELECT url FROM mkt_consumable_sprite WHERE consumable_id = $1`, [id]).catch(() => null);
            return r?.url || null;
        }
        if (kind === "gear" && id) {
            const r = await db.queryOne(`SELECT url FROM mkt_item_sprite WHERE item_id = $1`, [id]).catch(() => null);
            return r?.url || null;
        }
        if (kind === "chest" && chestTier) {
            const { getChestArt } = await import("@/lib/marketplace/chest-art.js");
            const art = await getChestArt().catch(() => ({}));
            const v = art?.[chestTier];
            return (typeof v === "string" ? v : v?.url) || null;
        }
        // A recipe's art is its finished DISH, keyed by the recipe id in mkt_cooking_sprite. Without this the
        // reveal fell through to the generic key emoji — so the one haul that teaches you something looked
        // like a placeholder next to a fish with a painted sprite, which is the exact complaint the fragment
        // and chest art were added to fix. The bottle is the wrapper; the dish is the prize.
        if (kind === "recipe" && id) {
            const r = await db.queryOne(`SELECT url FROM mkt_cooking_sprite WHERE ref = $1`, [id]).catch(() => null);
            return r?.url || null;
        }
        if (kind === "pet" && id) {
            const { getPetSpriteData } = await import("@/lib/marketplace/pet-sprite.js");
            const map = await getPetSpriteData().catch(() => ({}));
            return map?.[id]?.url || null;
        }
    } catch { /* art is a nicety; the reward is not */ }
    return null;
}

// EXPORTED for the casino, which pays the same kinds of prize a haul does — chests, doubloons, consumables,
// recipes, gear, pets. A second granting function would be a second place for "give this member a thing" to
// drift, and this one already knows every awkward case: a recipe they own falls back to doubloons, gear that
// cannot be granted becomes a fragment, a seed comes from the band table.
export async function grantHaul(buyerId, kind, tier = "common") {
    if (!kind || kind === "nothing") return null;
    // ── A SEALED BOTTLE IS A CATCH, NOT A COINCIDENCE ────────────────────────────────────────────────────
    // This used to be a separate 0.6% roll fired a few lines above the haul, so the line landed a fish AND,
    // unrelatedly, a recipe. It is a wedge in the same table as the gear, the fragment and the chest now: you
    // land a bottle INSTEAD of one of those, which is what "one of the things the line can land" means.
    if (kind === "recipe") {
        const { grantRecipeReward } = await import("@/lib/marketplace/cooking.js");
        const rec = await grantRecipeReward(buyerId, "fish").catch(() => null);
        // Knows every recipe the sea can teach? The bottle is empty and the fragment takes its place, rather
        // than the haul silently paying nothing.
        if (!rec) return grantHaul(buyerId, "fragment", tier);
        return {
            kind: "recipe", label: `A sealed bottle — ${rec.name}`, recipe: rec.id,
            where: "Written into your recipe book",
            spriteUrl: await haulSprite("recipe", rec.id),
        };
    }
    if (kind === "fragment" || kind === "doubloons") {
        // WAS a chest shard. Chests come only from digging now, so the line pays DOUBLOONS — which suits
        // fishing better anyway: you are hauling coin off the sea floor, not a piece of a chest that assembles
        // itself two screens away. Scaled by the catch's rarity on the same curve the shard count used.
        const n = (FRAGMENT_COUNT[tier] || 1) * FISH_DOUBLOONS_PER_STEP;
        const { grantDoubloons } = await import("@/lib/marketplace/sailing.js");
        await grantDoubloons(buyerId, n).catch(() => {});
        return { kind: "doubloons", label: `${n} Doubloon${n === 1 ? "" : "s"}`, emoji: COIN_ICON, n, where: "Stored on your boat", spriteUrl: "/images/sailing/doubloon.png" };
    }
    if (kind === "seed") {
        // KEPT, because this one is not a bolt-on: `seed` is a wedge in the treasure table above, so the line
        // brings up a seed INSTEAD of a fragment or a chest. The bolt-on that went was a second, separate
        // dropSeedFrom fired on every cast regardless of what the haul rolled.
        // The haul table has ALREADY decided this cast is a seed, so this only picks which one. It used to
        // call dropSeedFrom("fishing") — a source the seed table never declared — so it returned null every
        // single time and the haul paid nothing at all.
        // ── A BAG, NOT A SINGLE SEED ─────────────────────────────────────────────────────────────────────
        // Luke: "fishing should have a higher floor. getting corn is weak sauce, it should give you like a bag
        // of mid tier seeds."
        //
        // A treasure haul is one cast in five, and a quarter of THOSE are seeds — so this line fires about
        // once in twenty casts, and paying it a single Corn made the rarest ordinary outcome in fishing feel
        // like nothing happened. It hands over SEED_HAUL of them now, drawn from a band that starts at rare
        // rather than at common: the floor is a handful of middling seeds instead of one weak one.
        //
        // Rolled individually rather than as N of one kind, because a bag of five different seeds is a thing
        // to go and plant and a bag of five Corn is still Corn.
        const { grantSeedFromBand } = await import("@/lib/marketplace/farm-crops.js");
        const bag = [];
        for (let i = 0; i < SEED_HAUL; i += 1) {
            const one = await grantSeedFromBand(buyerId, FISHING_SEED_BAND).catch(() => null);
            if (one) bag.push(one);
        }
        const seed = bag[0] || null;
        // `seedId`, NOT `id`. grantSeedFromBand returns { seedId, name, emoji, rarity } and this read `seed.id`,
        // which is undefined on every seed it has ever paid — so the sprite lookup was handed nothing and came
        // back null. What the member then watched was the RISE's no-sprite fallback, which is a treasure chest:
        // a chest came up out of the water and the card underneath it said "Potato", drawn as the bare emoji.
        // Luke: "it shows a potato but I reeled up a chest?". The art was there the whole time.
        const seedId = seed?.seedId || seed?.id || null;
        if (!seed) return null;
        // Named in full when the bag holds more than one kind, so the card says what was actually hauled up
        // rather than naming the first and quietly adding four more.
        const names = [...new Set(bag.map((b) => b.name).filter(Boolean))];
        const label = bag.length > 1
            ? `${bag.length} seeds — ${names.slice(0, 3).join(", ")}${names.length > 3 ? " and more" : ""}`
            : (seed.name || "Seed");
        return { kind: "seed", label, emoji: seed.emoji || "🌱", id: seedId, n: bag.length,
            where: bag.length > 1 ? `${bag.length} added to your seed bag` : "Added to your seed bag",
            spriteUrl: await haulSprite("seed", seedId) };
    }
    if (kind === "consumable") {
        const pool = FISH_CONSUMABLES.slice(0, (CONSUMABLE_REACH[tier] ?? 2) + 1);
        const id = pool[randInt(pool.length)];
        const { grantConsumable, CONSUMABLES } = await import("@/lib/marketplace/consumables.js");
        await grantConsumable(buyerId, id, 1).catch(() => {});
        const def = CONSUMABLES?.[id];
        return { kind: "consumable", label: def?.name || "Supply", emoji: def?.emoji || "🧪", id, where: "Added to your supplies", spriteUrl: await haulSprite("consumable", id) };
    }
    if (kind === "gear") {
        const item = await grantFishingGear(buyerId, tier).catch(() => null);
        // The whole item — the reveal gives gear a real card now, so it needs the slot and the stats too.
        return item ? { kind: "gear", label: item.name, id: item.id, rarity: item.rarity, slot: item.slot,
            stats: item.stats, icon: item.icon, where: "Added to your gear bag", spriteUrl: await haulSprite("gear", item.id) } : null;
    }
    if (kind === "chest") {
        const chest = CHEST_TIER[tier] || "wooden";
        await addChests(buyerId, { [chest]: 1 }, { source: "fishing" }).catch(() => {});
        return { kind: "chest", label: `${chest[0].toUpperCase()}${chest.slice(1)} Chest`, emoji: "🗝️", tier: chest, where: "Waiting in your chests", spriteUrl: await haulSprite("chest", null, chest) };
    }
    if (kind === "pet") {
        const { maybeGrantFishingPet } = await import("@/lib/marketplace/pet-drops.js");
        const pet = await maybeGrantFishingPet(buyerId, tier).catch(() => null);
        return pet ? { kind: "pet", label: pet.name, emoji: "🐾", id: pet.id, rarity: pet.rarity, where: "Joined your pets", spriteUrl: await haulSprite("pet", pet.id) } : null;
    }
    return null;
}

// How good a treasure haul is. Rolled independently of the fish table so pulling up a chest doesn't need a
// mythic on the line — but weighted so most of what the sea gives up is ordinary.
// TWO FILTERS MULTIPLIED, and that is what hid the good outcomes. The chest wedge is 6% of treasure and
// treasure is 20% of casts — so a chest was 1.2% of casts, and at 62% common tier it was a WOODEN chest almost
// nine times in ten. A gold chest worked out at roughly one every forty days. The interesting results existed
// and were invisible.
// Shifted up so the tier roll stops being a second tax on an already-rare wedge. A common haul is still the
// usual answer; it is just no longer two thirds of everything.
const TREASURE_TIER = { common: 44, rare: 32, epic: 17, legendary: 5.5, mythic: 1.5 };

// ── HELPERS ──────────────────────────────────────────────────────────────────────────────────────────────────
const clamp01 = (n) => Math.max(0, Math.min(1, Number(n) || 0));
const round1 = (n) => Math.round(n * 10) / 10;
const randInt = (n) => Math.floor(Math.random() * n);

// A random piece of gear the member doesn't already own, at a rarity the fish deserves. Mirrors how chests
// pick: never hand out a duplicate, and fall back down the rarity ladder rather than giving nothing.
// Fish rarity → the gear rarities it can pull, best first. Ascendant/eternal are never in reach: those are the
// Forge's and the raid's to give, and fishing should feed those loops rather than short-circuit them.
// This was a fallback CHAIN — take the first rarity with anything unowned left in it — which is not a rarity
// roll, it is a GUARANTEE of the top entry, because there is always an unowned Epic. An epic fish always paid
// an epic; a legendary always paid a legendary. (grantMiningGear had the identical bug.)
//
// It rolls now, and the chain survives only as what it should always have been: where to look when the rolled
// rarity has nothing left to give. Ascendant/eternal stay out of reach — those are the Forge's and the raid's.
const GEAR_ODDS = {
    common:    [["common", 100]],
    rare:      [["rare", 14], ["common", 86]],
    epic:      [["epic", 8], ["rare", 30], ["common", 62]],
    legendary: [["legendary", 5], ["epic", 20], ["rare", 40], ["common", 35]],
    mythic:    [["mythic", 4], ["legendary", 16], ["epic", 38], ["rare", 42]],
};
async function grantFishingGear(buyerId, fishRarity) {
    const [{ randomDropPool }, { grantItem }] = await Promise.all([
        import("@/lib/marketplace/items.js"),
        import("@/lib/marketplace/inventory.js"),
    ]);
    const table = GEAR_ODDS[fishRarity] || GEAR_ODDS.common;
    const total = table.reduce((n, [, w]) => n + w, 0);
    let roll = Math.random() * total;
    let rolled = table[table.length - 1][0];
    for (const [rarity, w] of table) { roll -= w; if (roll <= 0) { rolled = rarity; break; } }
    const ladder = [rolled, ...table.map(([x]) => x).filter((x) => x !== rolled)];

    const owned = new Set((await db.query(`SELECT item_id FROM mkt_user_item WHERE buyer_id = $1`, [buyerId]).catch(() => [])).map((r) => r.item_id));
    for (const rarity of ladder) {
        const pool = randomDropPool((i) => i.rarity === rarity && !owned.has(i.id));
        if (!pool.length) continue;
        const item = pool[randInt(pool.length)];
        await grantItem(buyerId, item.id, "fishing").catch(() => {});
        // The WHOLE item — the reveal gives gear a real card, so it needs the art, the slot and the stats.
        return { id: item.id, name: item.name, rarity: item.rarity, slot: item.slot || null, stats: item.stats || null, icon: item.icon || null };
    }
    return null;
}

// ── THE RAIL: FISHING UPGRADES ───────────────────────────────────────────────────────────────────────────────
// Bought with gold at the Rail, on the same cost curve as the boat and excavation tracks. Fishing previously
// had no progression at all — Angling came only from gear and badges, so there was nothing to work toward.
//
// Each track buys a different KIND of fishing rather than just "more of it", so they don't collapse into one
// obvious purchase order:
//
//   line  more casts        — the plainest and most wanted, so it's the most expensive per point of value
//   lure  rarer species     — stacks with Angling's tilt, and it's the one that fills the log
//   net   more treasure     — turns fishing toward loot instead of collection
//   gaff  a better floor    — takes the sting out of a fumbled reel without touching the ceiling
//
// Deliberately capped modestly: a fully-invested angler gets 15 casts a day rather than 10, not 40, because
// casts are the input to every other reward in the feature.
export const FISH_TRACKS = {
    // `art` is a painted sprite in /images/sailing/tracks; `icon` stays as the fallback glyph only.
    line: { max: 5, per: 1, cap: 5, kind: "count", name: "Line", art: "line", icon: "🎣", desc: "Extra casts each day." },
    lure: { max: 5, per: 0.05, cap: 0.25, kind: "pct", name: "Lure", art: "lure", icon: "✨", desc: "Better odds of a rarer species." },
    net: { max: 5, per: 0.02, cap: 0.10, kind: "pct", name: "Net", art: "net", icon: "🪣", desc: "More casts bring up treasure ALONGSIDE the fish." },
        // "Floors the size" reads as REDUCES it — ValkyrieSylve, in the plaza: "What does Gaff do in the rail
    // now?" It sets a floor UNDER the size, and the reason that is worth buying is one screen away: a
    // fish’s payout runs 45% of its species value at the small end to full value at the top, so a bigger
    // minimum is straightforwardly more gold and XP. Say the effect, not the mechanism.
    // Gaff does TWO things now, and the second one is the only track effect you can actually feel: it widens
    // your bar in the reel (see bandFor in FishingScene). Worth saying on the card -- an upgrade that changes
    // the fight in your hands sells itself, and every other track here is a number you take on trust.
    gaff: { max: 5, per: 0.05, cap: 0.25, kind: "pct", name: "Gaff", art: "gaff", icon: "🪝", desc: "A wider bar in the reel, and land it cleanly and the fish is never a small one — size is what a catch pays." },
};
export const FISH_TRACK_COL = {
    line: "fish_line_level", lure: "fish_lure_level", net: "fish_net_level", gaff: "fish_gaff_level",
};
export const fishTrackValue = (t, lvl) => Math.min(FISH_TRACKS[t].cap, Math.max(0, Number(lvl) || 0) * FISH_TRACKS[t].per);
// Pull every track's level off the sailing row in one go.
export function fishTrackLevels(row) {
    const out = {};
    for (const t of Object.keys(FISH_TRACKS)) out[t] = Number(row?.[FISH_TRACK_COL[t]]) || 0;
    return out;
}

// Angling points → the two things they buy.
export function anglingEffects(angling = 0) {
    const pts = Math.max(0, Number(angling) || 0);
    return {
        bonusCasts: Math.floor(pts / CASTS_PER_ANGLING),
        rareTilt: Math.min(RARE_TILT_CAP, pts * RARE_TILT_PER_ANGLING),
    };
}

export const castsPerDay = (angling = 0, lineLevel = 0) =>
    Math.min(CASTS_MAX, CASTS_PER_DAY + anglingEffects(angling).bonusCasts + fishTrackValue("line", lineLevel));

// ── BUYING MORE CASTS ────────────────────────────────────────────────────────────────────────────────────────
// Once the day's allowance is spent you can buy another cast with gold. The price DOUBLES each time within the
// day (100 → 200 → 400 …), which is what keeps this from being a way to farm the treasure table flat:
// the first is an easy yes, the fourth is a real decision, and a big balance buys sharply less than it looks.
// Resets with the daily allowance, off the same fish_day, so "today" has exactly one definition.
// Base is deliberately low: the first extra cast should be an easy yes at any balance — the doubling is what
// does the limiting, not the entry price.
export const RECHARGE_BASE = 100;
export const RECHARGE_MAX_PER_DAY = 6; // 100+200+400+800+1600+3200 = 6,300 gold to max out a day
export const rechargeCost = (bought = 0) => RECHARGE_BASE * (2 ** Math.max(0, bought));
const rechargesToday = (row) => (row?.fish_is_today ? Number(row.fish_recharges) || 0 : 0);

// Total casts available today = the earned allowance plus anything bought.
const castsAvailable = (row, angling, lineLevel) => castsPerDay(angling, lineLevel) + rechargesToday(row);

// ── THE ROLL ─────────────────────────────────────────────────────────────────────────────────────────────────
// Every species is in the water on every cast. Angling still tilts the odds toward the good stuff, because a
// stat that does nothing is worse than no stat — but it can only ever bend the curve, never unlock a species.
function rollSpecies(rareTilt = 0, deep = false) {
    // `rareTilt` already includes the Lure track — see castLine. `deep` folds in the Deep Water Charts, and
    // rollTableFor folds in the Halloween species for as long as the event is on.
    const table = rollTableFor(deep);
    const weights = table.map((f) => f.odds * (f.rarity === "common" ? 1 : 1 + rareTilt));
    const total = weights.reduce((a, b) => a + b, 0);
    let r = Math.random() * total;
    for (let i = 0; i < table.length; i++) { r -= weights[i]; if (r <= 0) return table[i]; }
    return table[table.length - 1];
}

// ── HOW BIG IS IT? ───────────────────────────────────────────────────────────────────────────────────────────
// Your reel shifts the ODDS. It does not set the answer.
//
// It used to be a straight blend — 62% your reel, 38% a pre-rolled number — which made the size a foregone
// conclusion: the live meter counted up during the reel and the reveal just restated it. Nothing to find out.
//
// Reeling well then shaped the whole distribution, which was too much the other way — it made a good reel the
// main author of the size, just probabilistically instead of directly.
//
// What it does now: the size is the pre-rolled `roll` (uniform, committed at cast so it can't be rerolled) and
// nothing else. A good reel only puts a FLOOR under it — a perfect reel guarantees you won't land in the
// bottom third of the range, and does nothing whatsoever to the top end. Your ceiling is luck, always. Reeling
// well just means fewer embarrassments.
//
// It is also deliberately INVISIBLE: no live score, no percentage, no meter. You fish; you find out what you
// caught when it surfaces. Watching a number tick up was what killed the reveal in the first place.
// What a flawless reel is worth in RARITY, as opposed to size. Deliberately the same 0.75 gate the treasure
// bump uses, so "a clean reel" means one thing everywhere in this file.
const REEL_PROMOTE_AT = 0.75;
const REEL_PROMOTE_MAX = 0.35;   // at a perfect reel, this often it comes up one tier rarer
const SIZE_CURVE = 1.6;          // big specimens stay genuinely rare
const REEL_FLOOR = 0.35;         // the most a flawless reel can lift the bottom, before the curve

// THERE IS NO MAXIMUM. `lb` is the TYPICAL range for the species, not a ceiling — and roughly one cast in
// forty pushes past the top of it, occasionally by a lot.
//
// A hard cap made the chase self-defeating: land one near the top and the honest read is "that's the biggest
// this gets, no point trying again". Every record, in fishing and in life, exists to be beaten. So the tail is
// open: the overshoot itself is rolled, most trophies clear the range by a little, and once in a great while
// something comes up that nobody has a frame of reference for.
const TROPHY_CHANCE = 0.025;     // how often a catch escapes the typical range at all
const TROPHY_MAX = 1.9;          // and the most it can multiply the range's span by
function weightFor(species, roll, quality, gaff = 0) {
    const [min, max] = species.lb;
    // Gaff widens what a good landing is worth at the bottom end — still nothing at all to the ceiling.
    const floor = clamp01(quality) * (REEL_FLOOR + fishTrackValue("gaff", gaff));
    const t = Math.max(clamp01(roll), floor);
    let scaled = Math.pow(t, SIZE_CURVE);
    // The overshoot rides on a SEPARATE roll, so it isn't just "the top of the distribution" — a trophy is its
    // own event and can surprise you off an unremarkable reel.
    if (Math.random() < TROPHY_CHANCE) {
        // Skewed hard toward small overshoots; the monsters are the tail of the tail.
        scaled = 1 + (TROPHY_MAX - 1) * Math.pow(Math.random(), 2.6);
    }
    const lb = min + (max - min) * scaled;
    return lb < 10 ? Math.round(lb * 100) / 100 : round1(lb);
}
// Where this fish sits in its species' TYPICAL range. Used internally to scale the payout and to rank the
// leaderboard — never shown as a "% of max", because a percentage of a maximum tells you you've nearly
// finished, which is the opposite of what a record board is for.
//
// Not clamped at 1 any more: a trophy that beats the typical range scores above 1.0 and outranks everything
// inside it, which is exactly right.
const percentileOf = (species, lb) => Math.max(0, Math.pow(
    Math.max(0, (Number(lb) - species.lb[0])) / Math.max(0.0001, species.lb[1] - species.lb[0]), 1 / SIZE_CURVE,
));

// ── THE LOG ──────────────────────────────────────────────────────────────────────────────────────────────────
// fish_log is `{ [speciesId]: { n, best, firstAt } }` on mkt_sailing — a JSONB map rather than a row per catch,
// because the log is read on every sailing state load and a map is one column instead of a join.
const logOf = (row) => (row && row.fish_log) || {};

async function readFishRow(buyerId) {
    return db.queryOne(
        // The four Rail track levels are load-bearing here, not decoration: castLine computes the daily cap
        // through fishTrackLevels(row), and without these columns every level reads 0. A member with Line 3
        // saw "2/13 casts left" from the view (which reads the full row) while castLine allowed only 10 and
        // refused with out_of_casts at 11. Two different answers to "how many casts do I get".
        `SELECT buyer_id, voyages_completed, fish_state, fish_log, fish_caught,
                fish_line_level, fish_lure_level, fish_net_level, fish_gaff_level,
                COALESCE(fish_casts, 0) AS fish_casts,
                COALESCE(fish_recharges, 0) AS fish_recharges,
                (fish_day = (NOW() AT TIME ZONE 'America/Chicago')::date) AS fish_is_today
           FROM mkt_sailing WHERE buyer_id = $1`,
        [buyerId]
    ).catch(() => null);
}

// Casts already spent TODAY. The day comparison happens in SQL (store-local) because building a JS Date from a
// Postgres DATE column reads today as yesterday on Vercel — that bug already broke the daily check-in once.
const castsUsed = (row) => (row?.fish_is_today ? Number(row.fish_casts) || 0 : 0);

// THE ONE ANSWER to "how many casts do I have". Every screen and every gate reads it through here, off the row
// plus the angling points — nothing else adds up its own total.
//
// Three places used to do that arithmetic separately, each with its own idea of what counted, and they
// disagreed in public: a member watched the Sailing tab say "6/16 casts left" while the Fishing tab said
// "0/10" and the server refused the cast outright. The Rail's Line level was missing from one path, the bought
// recharges from another. A number a player is asked to act on cannot have three opinions behind it.
export function castsFor(row, angling = 0) {
    const max = castsAvailable(row, angling, fishTrackLevels(row).line);
    const used = castsUsed(row);
    return { used, max, left: Math.max(0, max - used), bought: rechargesToday(row) };
}

// ── CLIENT VIEW ──────────────────────────────────────────────────────────────────────────────────────────────
// PURE function off the sailing row — no extra query, so this is free to include in every sailing state load.
// `status` is the voyage status decorate() already computed. Fishing is offered at sea AND docked — the only
// state that blocks it is `digging`, when you're ashore on the island with a shovel rather than on the boat.
// `deep` — does this member hold the Deep Water Charts. Passed IN rather than read here because this
// function is synchronous by design (see the note on decorate()). False for everybody who has not
// bought them, which is what keeps the six deep species out of the log, out of the odds column and
// out of the "species known" denominator.
export function fishingView(row, angling = 0, status = "idle", deep = false) {
    const log = logOf(row);
    const lv = fishTrackLevels(row);
    const { max, used, bought } = castsFor(row, angling);
    const hooked = row?.fish_state || null;
    const table = fishTableFor(deep);
    // ── WHAT COUNTS TOWARD "34 OF 34" ────────────────────────────────────────────────────────────────
    // ⚠️ THE MEMBER'S OWN TABLE, not every key in the log. This used to be Object.keys(log).length, which
    // counts anything that has ever been landed — so the first member to catch a Halloween species would
    // have read "35 of 34 species logged". Seasonal fish are a shelf beside the collection, never a part
    // of its denominator, and the numerator has to agree with that or the pair stops meaning anything.
    const caughtIds = table.filter((f) => log[f.id]).map((f) => f.id);
    // ── THE SEASONAL SHELF ───────────────────────────────────────────────────────────────────────────
    // On the list while the event is running, and afterwards only if you actually landed it. A fish you
    // caught never disappears out of your own book — that is the whole reward for having been here — but
    // one you never met stops being advertised the moment the water goes back to normal.
    const seasonRows = HALLOWEEN_FISH.filter((f) => HALLOWEEN_PUBLIC || log[f.id]);
    return {
        // Docked counts. This used to require being at sea, which silently hid the whole feature from anyone
        // who hadn't sent their boat out — they'd open Sailing, see no fishing anywhere, and have no way to
        // know why. The client's own error copy already said "at sea or docked"; only the gate disagreed.
        available: status !== "digging",
        casts: { used, max, left: Math.max(0, max - used), bought },
        // Offered only once the day's casts are gone — buying while you still have some would just be a worse
        // way to spend gold, and reads as a trap.
        recharge: {
            available: used >= max && bought < RECHARGE_MAX_PER_DAY,
            cost: rechargeCost(bought),
            bought,
            maxPerDay: RECHARGE_MAX_PER_DAY,
        },
        angling,
        // Something is on the line right now (survives a refresh mid-cast — you can always come back and reel).
        hooked: hooked ? { castAt: hooked.castAt, biteAt: hooked.biteAt, graceMs: BITE_GRACE_MS } : null,
        biteWindow: { minMs: BITE_MIN_MS, maxMs: BITE_MAX_MS, graceMs: BITE_GRACE_MS },
        // The Rail's upgrade tracks, priced and levelled like the boat/dig ones.
        tracks: Object.keys(FISH_TRACKS).map((t) => {
            const def = FISH_TRACKS[t], level = lv[t];
            return {
                id: t, name: def.name, icon: def.icon, art: def.art || null, desc: def.desc, kind: def.kind,
                level, max: def.max, maxed: level >= def.max, cost: 100 * (level + 1) * (level + 1),
                valueNow: fishTrackValue(t, level), valueNext: fishTrackValue(t, level + 1), cap: def.cap,
            };
        }),
        totalCaught: Number(row?.fish_caught) || 0,
        speciesKnown: caughtIds.length,
        // The denominator moves with the table. An owner is chasing 40 species, everyone else 34 — and a
        // non-owner's "34 of 34" stays a real completion rather than silently becoming 34 of 40. October
        // does not move it either; see the note on HALLOWEEN_FISH.
        speciesTotal: table.length,
        // The event's own count, kept apart from the one above so neither can spoil the other. Null when
        // there is nothing seasonal to show, which is how the client knows to draw no shelf at all.
        season: seasonRows.length
            ? { key: "halloween", label: "All Hallows' catch", open: HALLOWEEN_PUBLIC,
                known: seasonRows.filter((f) => log[f.id]).length, total: HALLOWEEN_FISH.length }
            : null,
        // The full log, always — this is the actual reward, so it should never be a second round-trip. Every
        // species shows its real odds, because within the water you can actually fish there is nothing to
        // spoil, and "1 in 500" is a better hook than a vague hint about deeper water.
        //
        // BUILT FROM THE MEMBER'S OWN TABLE, not filtered from the full one. A filter is one forgotten call
        // away from listing six fish nobody outside the Counter is supposed to know exist.
        log: [...table, ...seasonRows].map((f) => {
            const e = log[f.id];
            return {
                id: f.id, name: f.name, emoji: f.emoji, rarity: f.rarity,
                lb: f.lb, gold: f.gold, odds: f.odds,
                caught: Number(e?.n) || 0,
                best: e?.best ? Number(e.best) : null,
                // Tagged rather than sorted into a second list: every tab in the log grid reads this one
                // array, and a parallel array is a second thing to remember in three places.
                ...(IS_HALLOWEEN_FISH.has(f.id) ? { season: "halloween" } : {}),
            };
        }),
    };
}

// ── CAST ─────────────────────────────────────────────────────────────────────────────────────────────────────
// Spends a cast, rolls the fish, and parks it on the line. Returns only the bite TIMING — never the species,
// because the surprise of what surfaces is most of the fun.
// The Tide Table's bank: whole days you did not fish, times the daily allowance, capped at a week.
//
// Read from SQL rather than by building a JS Date off fish_day — the comment on castsUsed says exactly why,
// and that bug has already broken the daily check-in once. The row does not carry fish_day at all (only the
// boolean fish_is_today), so the gap is asked for directly.
async function bankedCasts(buyerId, dailyMax) {
    const row = await db.queryOne(
        `SELECT GREATEST(0, ((NOW() AT TIME ZONE 'America/Chicago')::date - fish_day) - 1)::int AS missed
           FROM mkt_sailing WHERE buyer_id = $1 AND fish_day IS NOT NULL`,
        [buyerId]
    ).catch(() => null);
    return Math.min(7, Number(row?.missed) || 0) * Math.max(1, dailyMax);
}

export async function castLine(buyerId, { status = "sailing", angling = 0, bait = null } = {}) {
    if (!buyerId) return { ok: false, error: "not_signed_in" };
    if (status === "digging") return { ok: false, error: "not_at_sea" }; // ashore with a shovel, not on the boat
    const row = await readFishRow(buyerId);
    if (!row) return { ok: false, error: "no_ship" };
    if (row.fish_state) return { ok: false, error: "already_cast" };
    const lv = fishTrackLevels(row);
    // castsAvailable, NOT castsPerDay — a member who has paid for an extra cast must actually get it. This is
    // the same trap that once let the view promise "2/13 left" while the mutator refused at 11.
    let max = castsFor(row, angling).max;
    // The Tide Table banks what you did not spend, up to a week's worth. `fish_day` already tells us the last
    // day fished, so the bank is the days missed times the daily allowance — no new column.
    if (await hasPower(buyerId, "tide_table")) max += await bankedCasts(buyerId, max);
    if (castsUsed(row) >= max) return { ok: false, error: "out_of_casts" };
    // The Chummed Water refunds every fifth cast — decided here, applied to the counter below, so a refunded
    // cast never has to be un-spent after the fact.
    const refundCast = (castsUsed(row) + 1) % 5 === 0 && await hasPower(buyerId, "chummed_water");

    // Fish or treasure is decided HERE, at cast time, along with everything else that matters — the client
    // learns which it was only when it surfaces.
    // Sea companions: dredge widens the treasure window, bite pushes toward rarer species, size stretches the
    // measurement. All three are stated exactly on the pet card.
    const seaPets = await seaPetPerks(buyerId);
// The Dredge Net turns one cast in four into treasure outright — read beside the roll it replaces.
    const dredgeNet = await hasPower(buyerId, "dredge_net");
    // Fortune widens the treasure window on top of the Net track and a dredging pet. The SPECIES roll is
    // deliberately left alone: Angling, Lure and bait are the stats built to pull a rarer fish, and a luck
    // stat that also did their job would make three tracks redundant. Fortune finds THINGS, not fish.
    // ⚠️ THE NET TRACK IS NO LONGER IN THIS ROLL. It used to add up to +10% here, which meant every level of
    // it bought you FEWER FISH -- the perk's own description said so out loud ("treasure instead of a fish")
    // and the best two anglers in the Den read that and refused to level it. Kaishiern: "I think the fishing
    // perk that increases odds of getting treasure instead of fish should be changed to increase odds of
    // getting treasure WITH a fish not instead of. Otherwise people will choose not to level it like Valk and
    // I." A track people deliberately avoid is not a choice, it is a trap. It rolls a SEPARATE bonus below.
    let isTreasure = (dredgeNet && oneIn(4))
        // The Grove's rod. ⚠️ ADDED TO THE CHANCE, NOT MULTIPLIED INTO IT — multiplying a 20% base by a
        // tool that climbs twenty maps would end at a certainty, and a treasure that always comes up is not
        // treasure. +3% a tier, flat, on top of the pets.
        || Math.random() < luckyChance(
            TREASURE_CHANCE + seaPets.dredge / 100 + (await groveToolPct(buyerId, "rod").catch(() => 0)) / 100,
            await fortuneFor(buyerId).catch(() => 0),
        );
    // ── ASCENSION POWERS ON A CAST ───────────────────────────────────────────────────────────────────────
    // Every one of these decides WHAT IS ON THE LINE, so they all read at the species roll rather than being
    // scattered through the reel. Cold Bait and The Full Creel are first-cast-of-the-day powers, so they need
    // the used count, which is already in hand two lines up.
    const castPowers = await equippedPowers(buyerId);
    const firstCastToday = castsUsed(row) === 0;
    // ── BAIT, SPENT HERE ─────────────────────────────────────────────────────────────────────────────────
    // The Kitchen cooks twenty of them and this is the only thing that spends one. It is CONSUMED before the
    // roll and only if the pantry actually held it — a bait that failed to leave the shelf must not tilt the
    // water, or the shelf becomes infinite.
    //
    // It adds to `rareTilt`, the multiplier already applied to every non-common species' odds, which is the
    // same number Angling, the Lure track and a sea pet's bite feed. Measured in the game's own unit rather
    // than a parallel one, so its worth is legible against the things beside it.
    let baitUsed = null;
    if (bait) {
        const def = baitById(bait);
        if (def) {
            const spent = await spendFromPantry(buyerId, "bait", bait, 1).catch(() => false);
            if (spent) baitUsed = { id: bait, name: def.name, tilt: def.tilt, rarity: def.rarity };
        }
    }
    // ── ⚠️ BAIT BUYS A FISH ──────────────────────────────────────────────────────────────────────────────
    // Sunflower Jinxx: "Would it be possible to make it if you use bait you actually get a fish? I made the
    // glass minnow bait that uses star essence and I got 8 dabloons." Bait is COOKED -- it costs ingredients,
    // sometimes star essence -- and it is sold as tilting the species roll. Spending one and being handed
    // doubloons off the sea floor instead of a fish is the cast eating the ingredient and giving nothing the
    // bait was for. A bait cast is a fishing cast now; the treasure roll is skipped entirely.
    // Only when the pantry actually gave one up: a bait that failed to leave the shelf must not buy anything.
    if (baitUsed) isTreasure = false;
    // And the Net track pays here instead -- treasure ALONGSIDE the fish, on a cast that is still a fish.
    const bonusTreasure = !isTreasure && Math.random() < fishTrackValue("net", lv.net);

    let rareTilt = anglingEffects(angling).rareTilt + fishTrackValue("lure", lv.lure) + seaPets.bite / 100
        + (baitUsed?.tilt || 0);
    if (castPowers.has("long_haul") && oneIn(4)) rareTilt += 2;        // two tiers rarer than it rolled
    if (castPowers.has("full_creel") && firstCastToday) rareTilt += 9; // the rarest thing in the water
    // Read once per cast rather than per roll — the retry loop below can roll eight times.
    const deep = await hasUnlock(buyerId, "fish_deep").catch(() => false);
    let species = rollSpecies(rareTilt, deep);
    // Cold Bait: the day's first cast cannot land a common. Re-rolled rather than promoted, so the fish is a
    // real one off the table instead of a common wearing another tier's name.
    if (castPowers.has("cold_bait") && firstCastToday) {
        for (let i = 0; i < 8 && species.rarity === "common"; i += 1) species = rollSpecies(rareTilt + 3, deep);
    }
    // ── AND SOMETIMES IT IS NOT A FISH AT ALL ────────────────────────────────────────────────────────────
    // Rolled AFTER the species and the treasure, and it overrides both: a cast is one thing, the way treasure
    // is one thing. `rareTilt` is passed so bait and a levelled Lure pull deeper — the water gives back what
    // it was asked for.
    // ── AND NOT AT ALL WHILE COMBAT IS SHUT ──────────────────────────────────────────────────────────────
    // A hooked monster is an arena fight, so while fighting is off it must not even SPAWN — refusing it at
    // the fight door would leave the cast dangling on a creature nobody can take. The cast turns up a fish
    // instead, which is what it would have been.
    const { combatOpenFor } = await import("@/lib/marketplace/arena.js");
    // ── AND YOUR BAIT DOES NOT SUMMON A WORSE ONE ────────────────────────────────────────────────────────
    // `rareTilt` used to be passed here, on the reasoning that "the water gives back what it was asked for".
    // What it actually did: spend a mythic bait, and the monster that overrides your catch is pulled from a
    // deeper band — a harder fight, more often lost, and the rare fish your bait just bought is discarded
    // either way. Luke: "people are saying bait makes the outcome worse." On a cast that turned up a
    // monster, it did: better tackle bought a stronger opponent and threw away the thing it was for.
    //
    // A monster is now the same monster whatever you baited with. Bait tilts the SPECIES roll, which is what
    // it is sold as doing, and nothing else.
    const monster = (combatOpenFor(buyerId) && Math.random() < FISH_MONSTER_CHANCE)
        ? rollFishMonster(0) : null;
    const state = {
        species: species.id,
        monster: monster ? monster.id : null,
        treasure: !monster && isTreasure ? { kind: rollTreasure(), tier: pickWeighted(TREASURE_TIER) } : null,
        // Rides with the fish rather than replacing it — see the Net note at the treasure roll.
        bonusTreasure: !monster && bonusTreasure ? { kind: rollTreasure(), tier: pickWeighted(TREASURE_TIER) } : null,
        roll: Math.round(Math.random() * 1000) / 1000,     // the luck half of the final weight
        castAt: Date.now(),
        biteAt: Date.now() + Math.round(BITE_MIN_MS + Math.random() * (BITE_MAX_MS - BITE_MIN_MS)),
    };
    // One statement spends the cast AND puts the fish on the line, guarded on fish_state IS NULL so two taps
    // can't both cast. The day roll-over is handled inline: a stale fish_day resets the counter to 1.
    const cast = await db.queryOne(
        `UPDATE mkt_sailing
            SET fish_state = $2::jsonb,
                fish_casts = CASE WHEN fish_day = (NOW() AT TIME ZONE 'America/Chicago')::date
                                  THEN COALESCE(fish_casts, 0) + ${refundCast ? 0 : 1} ELSE ${refundCast ? 0 : 1} END,
                -- fish_recharges MUST roll over here too. This statement stamped fish_day forward while
                -- leaving yesterday's paid recharges sitting in the row, so the moment you cast on a new day
                -- they became "today's" recharges: a one-off purchase of N casts turned into +N casts EVERY
                -- day, forever, and rechargeCost() kept reading the same stale count so the price never fell
                -- back to 100 either. Caught by GrayKitsune, who bought 4 and had 14 casts the next day
                -- without spending. The recharge purchase below always got this right; the cast never did.
                fish_recharges = CASE WHEN fish_day = (NOW() AT TIME ZONE 'America/Chicago')::date
                                      THEN COALESCE(fish_recharges, 0) ELSE 0 END,
                fish_day = (NOW() AT TIME ZONE 'America/Chicago')::date,
                updated_at = NOW()
          WHERE buyer_id = $1 AND fish_state IS NULL
          RETURNING fish_casts`,
        [buyerId, JSON.stringify(state)]
    ).catch(() => null);
    if (!cast) return { ok: false, error: "already_cast" };

    return {
        ok: true,
        // `fight` is the rarity of what's on the line — and ONLY that. The client uses it to make a monster
        // pull harder and run more often, so the fight itself telegraphs that something big is down there.
        // The species is deliberately withheld until it surfaces; that reveal is the whole payoff.
        // On a treasure cast the fight reads off the treasure's tier, so the weight in your hands never lies.
        cast: {
            castAt: state.castAt,
            biteAt: state.biteAt,
            graceMs: BITE_GRACE_MS,
            fight: state.treasure ? (state.treasure.tier || "common") : species.rarity,
        },
        castsLeft: Math.max(0, max - (Number(cast.fish_casts) || 0)),
        // WHAT THE BAIT BOUGHT, reported by the function that spent it. It was briefly attached to the
        // LANDING instead, which is a different function that never sees `baitUsed` — lint:undef caught that
        // before it shipped. The cast is the moment it leaves the shelf, so the cast is what says so.
        bait: baitUsed,
    };
}

// ── LAND IT ──────────────────────────────────────────────────────────────────────────────────────────────────
// `quality` is the reel score the client reports (0..1), clamped here — the same trust model as the forge's
// enhance minigame and the merchant's coin game. `missed` means the bite window elapsed untapped.
export async function landFish(buyerId, { quality = 0, missed = false } = {}) {
    if (!buyerId) return { ok: false, error: "not_signed_in" };
    // Atomically TAKE the fish off the line. Whoever lands this owns the catch; a resubmit finds nothing.
    //
    // It has to be a CTE rather than the obvious `UPDATE … SET fish_state = NULL … RETURNING fish_state`, because
    // RETURNING hands back the NEW row — which is the NULL we just wrote, not the fish. (Caught by running this
    // against prod before shipping: every single catch came back "nothing_on_the_line".) The SELECT … FOR UPDATE
    // reads and locks the row, the UPDATE clears it, and both happen in one statement, so it stays a race-proof
    // single claim.
    const taken = await db.queryOne(
        `WITH hooked AS (
             SELECT buyer_id, fish_state, COALESCE(fish_casts, 0) AS fish_casts, fish_log, voyages_completed, fish_gaff_level
               FROM mkt_sailing WHERE buyer_id = $1 AND fish_state IS NOT NULL FOR UPDATE
         ), cleared AS (
             UPDATE mkt_sailing s SET fish_state = NULL, updated_at = NOW()
               FROM hooked h WHERE s.buyer_id = h.buyer_id RETURNING s.buyer_id
         )
         SELECT h.fish_state, h.fish_casts, h.fish_log, h.voyages_completed FROM hooked h`,
        [buyerId]
    ).catch(() => null);
    if (!taken?.fish_state) return { ok: false, error: "nothing_on_the_line" };
    // jsonb normally arrives parsed; tolerate a string in case a driver path hands it back raw.
    const state = typeof taken.fish_state === "string" ? (JSON.parse(taken.fish_state) || {}) : taken.fish_state;
    // ── AND A CLEAN REEL REACHES DEEPER ──────────────────────────────────────────────────────────────────
    // Luke: "make the bar help get rarer stuff." Until now the reel only ever put a FLOOR under the size —
    // land it perfectly and you were promised a fish that was not embarrassing, which is a strange thing to
    // be excellent at. Treasure has always worked the other way: a clean reel bumps its tier a step (see
    // below). The species had no such thing, so the same reel improved a chest and did nothing for a fish.
    //
    // It is a CHANCE, not a promotion, and it starts where the treasure bump starts. Below 0.75 nothing
    // happens at all; at a flawless reel it is REEL_PROMOTE_MAX. One tier only, and mythic has nowhere to
    // go — the ceiling is still luck, which is the rule the size roll is built on.
    let species = fishById(state.species) || FISH[0];
    const promoteQ = clamp01(quality);
    if (promoteQ >= REEL_PROMOTE_AT && species.rarity !== "mythic") {
        const over = (promoteQ - REEL_PROMOTE_AT) / (1 - REEL_PROMOTE_AT);
        if (Math.random() < over * REEL_PROMOTE_MAX) {
            const up = RARITY_ORDER[RARITY_RANK[species.rarity] + 1];
            const pool = FISH.filter((f) => f.rarity === up);
            if (pool.length) species = pool[Math.floor(Math.random() * pool.length)];
        }
    }

    // MISSED THE BITE. It took the bait and left — and the cast comes back, because a limited daily resource
    // should never evaporate on a reaction test.
    const elapsed = Date.now() - Number(state.biteAt || 0);
    if (missed || elapsed > BITE_GRACE_MS) {
        await db.query(
            `UPDATE mkt_sailing SET fish_casts = GREATEST(0, COALESCE(fish_casts, 0) - 1) WHERE buyer_id = $1`,
            [buyerId]
        ).catch(() => {});
        await trackActivity(buyerId, "fish_missed", { species: species.id }).catch(() => {});
        return { ok: true, landed: false, refunded: true, message: "It stole your bait and slipped away — cast refunded." };
    }

    // ── SOMETHING THAT FIGHTS BACK ───────────────────────────────────────────────────────────────────────────
    // The line is already cleared above, so the monster is OFF the hook and on the deck — the fight is a
    // separate press (fish_fight) rather than being started from inside the haul. Two reasons: the haul
    // animation has to finish and be looked at before a fight screen covers it, and a bout that begins inside
    // a landing has no way to answer "you already have a fight open" without unwinding the catch.
    //
    // The cast is SPENT. Hooking a leviathan and being told the cast was refunded because you had to fight it
    // would read as a punishment for the most interesting outcome in the water.
    if (state.monster) {
        const m = fishMonsterById(state.monster);
        if (m) {
            await trackActivity(buyerId, "fish_monster", { monster: m.id, tier: m.tier }).catch(() => {});
            return {
                ok: true, landed: false, monster: {
                    id: m.id, name: m.name, tier: m.tier, blurb: m.blurb, art: m.art,
                    element: m.element, power: m.power,
                },
            };
        }
    }

    // ── TREASURE ─────────────────────────────────────────────────────────────────────────────────────────────
    // One cast in five pulls up something off the sea floor INSTEAD of a fish. No species, no log entry, no
    // record — just the thing itself. Reeling well still matters: a clean reel upgrades the tier one step, so
    // the minigame is never irrelevant.
    if (state.treasure) {
        const q0 = clamp01(quality);
        const tierOrder = RARITY_ORDER;
        let tier = state.treasure.tier || "common";
        if (q0 >= 0.75) tier = tierOrder[Math.min(tierOrder.length - 1, tierOrder.indexOf(tier) + 1)];
        const haul = await grantHaul(buyerId, state.treasure.kind, tier).catch(() => null);
        // A haul that couldn't be granted (every gear item already owned, say) pays a fragment rather than
        // handing back an empty net.
        const prize = haul || await grantHaul(buyerId, "fragment", tier).catch(() => null);
        await trackActivity(buyerId, "fish_treasure", { kind: prize?.kind || "none", tier, quality: q0 }).catch(() => {});
        // Every real action in the game rolls for a top-tier chest — see surpriseChest. Tiny, and
        // nothing says it is coming.
        await surpriseChest(buyerId, "fishing_dig", SURPRISE_WEIGHT.normal).catch(() => {});
        return { ok: true, landed: true, treasure: true, tier, prize, quality: q0 };
    }

    // ── THE CATCH ────────────────────────────────────────────────────────────────────────────────────────────
    const q = clamp01(quality);
    // Gaff comes off the row we just claimed, so a member who levels it mid-cast still gets the old floor.
    const gaffLvl = Number(taken.fish_gaff_level) || 0;
    // Resolved ONCE here and reused below. `seaPets` further up belongs to castLine — a different function —
    // and referencing it from landFish threw a ReferenceError on every single reel-in, which consumed the cast
    // (spent in castLine) and then failed to land anything.
    const seaPets = await seaPetPerks(buyerId);
    const cm = weightFor(species, state.roll, q, gaffLvl) * (1 + seaPets.size / 100);   // pounds; column renamed to lb in mig287
    // ── ASCENSION POWERS ON A LANDING ────────────────────────────────────────────────────────────────────
    // The Gaff refunds the cast when the fish beats your personal best; The Tithe of Scales drops a fragment on
    // every landing. Both read here because both need the fish in hand.
    const landPowers = await equippedPowers(buyerId);
    if (landPowers.has("tithe_of_scales")) {
        await grantHaul(buyerId, "fragment", pickWeighted(TREASURE_TIER)).catch(() => {});
    }
    if (landPowers.has("gaff")) {
        const best = await db.queryOne(
            `SELECT MAX(lb)::float AS lb FROM mkt_fish_catch WHERE buyer_id = $1 AND species = $2`,
            [buyerId, species.id]
        ).catch(() => null);
        if (!best?.lb || cm > best.lb) {
            await db.query(
                `UPDATE mkt_sailing SET fish_casts = GREATEST(0, COALESCE(fish_casts, 0) - 1) WHERE buyer_id = $1`,
                [buyerId]
            ).catch(() => {});
        }
    }
    const pct = percentileOf(species, cm);
    // Payout scales from 45% of the species value at the small end to full value at the top of its typical
    // range — and beyond, for a trophy that clears it, which is the one place the overshoot pays extra.
    const scale = 0.45 + 0.55 * Math.min(1.6, pct);
    // Night Angler pays more for a cast made while the shop is shut — see seaPetPerks. Folded in at the
    // declaration so every downstream consumer (the haul, the log, the coin ledger) sees the same figure.
    // The Lantern doubles a cast made while the shop is shut. Rides the same closed-hours check the Night
    // Angler pet already uses, so "closed" means one thing in this file.
    let nightMult = 1 + (seaPets.payoutBonus || 0);
    if (!shopIsOpen() && await hasPower(buyerId, "lantern")) nightMult *= 2;
    // The Fishmonger's Standing Order pays one fish in three at the next rarity's price. `gold` is per-species,
    // so "the next rarity up" is the same species valued one band higher — a flat 1.6x, which is what the gap
    // between adjacent bands averages across the table.
    let gold = Math.max(1, Math.round(species.gold * scale * nightMult));
    if (await powerRoll(buyerId, "fishmonger_s_standing_order", 3)) gold = Math.round(gold * 1.6);
    // Minted LAST, after the scale, the night bonus and the Standing Order, so every multiplier still does
    // what it says and only the final figure is halved. awardXp is told `minted` below because of this line.
    gold = mint(gold, "fishing");
    const xp = Math.max(1, Math.round(species.xp * scale * nightMult));

    const log = (taken.fish_log && typeof taken.fish_log === "object") ? taken.fish_log : {};
    const prev = log[species.id] || null;
    const firstEver = !prev;
    const personalBest = !prev || cm > Number(prev.best || 0);

    // Merge the log entry in SQL so a concurrent catch can't clobber the map.
    const entry = { n: (Number(prev?.n) || 0) + 1, best: personalBest ? cm : Number(prev.best), firstAt: prev?.firstAt || new Date().toISOString() };
    await db.query(
        `UPDATE mkt_sailing
            SET fish_log = COALESCE(fish_log, '{}'::jsonb) || jsonb_build_object($2::text, $3::jsonb),
                fish_caught = COALESCE(fish_caught, 0) + 1,
                updated_at = NOW()
          WHERE buyer_id = $1`,
        [buyerId, species.id, JSON.stringify(entry)]
    ).catch(() => {});

    // Every catch is also a row on the record board — that's the social half of the feature, and it makes the
    // "biggest in the Den" board possible without any extra bookkeeping.
    await db.query(
        `INSERT INTO mkt_fish_catch (buyer_id, species, lb, quality) VALUES ($1, $2, $3, $4)`,
        [buyerId, species.id, cm, Math.round(q * 1000) / 1000]
    ).catch(() => {});
    // YOU KEEP THE FISH. The gold below is still paid — it reads as selling the catch — but the fish itself
    // goes to the pantry so the Kitchen can cook with it, exactly like a harvested crop.
    //
    // Lazy import, and it must stay lazy: cooking.js imports FISH from this file, so importing it back
    // statically is a cycle, and an ESM cycle yields `undefined` at call time instead of failing the build.
    const { addToPantry, grantRecipeReward, recipeLuck } = await import("@/lib/marketplace/cooking.js");
    // The Cellar Key: one landing in three puts a second copy of the fish on the pantry shelf.
    await addToPantry(buyerId, "fish", species.id, (await powerRoll(buyerId, "cellar_key", 3)) ? 2 : 1).catch(() => {});

    // awardXp pays the gold too, so Happy Hour / prosperity multipliers apply consistently with everything
    // else. `minted` because the caller already sized it (gold-rate.js); `reason` so the one credit books
    // ONE ledger row, under "fishing". This used to call logCoin as well, which counted the same coins
    // twice - once here and once as xp_accrual - and made those two rows in the coin economy overlap.
    await awardXp(buyerId, "sail_fish", {
        points: xp, gold, minted: true,
        reason: "fishing", coinMeta: { species: species.id, cm, quality: q },
    }).catch(() => {});

    // ── THE HAUL ─────────────────────────────────────────────────────────────────────────────────────────────
    const extras = [];
    const kind = rollFishBonus(species.rarity);
    const got = await grantHaul(buyerId, kind, species.rarity).catch(() => null);
    if (got) extras.push(got);

    // ── ASCENSION POWERS ON A LANDING ────────────────────────────────────────────────────────────────────────
    // Two Hooks lands a SECOND fish of the same species; The Trawl brings up one of every fish sharing this
    // one's rarity. Both resolve HERE rather than back at the cast, because everything a landing needs — the
    // size roll, the log merge, the pantry copy, the payout — is already settled by this point, and running a
    // second pass through the cast would also re-roll the bottle and the haul, which are once-per-cast.
    //
    // A bonus fish is a TYPICAL one: it takes the middle of its species' range rather than rolling, so a power
    // can never hand out a trophy or a Den record. Those stay things you have to actually catch.
    const castPowers = await equippedPowers(buyerId);
    const bonusFish = [];
    if (castPowers.has("trawl") && oneIn(5)) bonusFish.push(...FISH.filter((f) => f.rarity === species.rarity && f.id !== species.id));
    else if (castPowers.has("two_hooks") && oneIn(3)) bonusFish.push(species);
    for (const sp of bonusFish) {
        const size = round1((sp.lb[0] + sp.lb[1]) / 2);
        const bonusGold = mint(Math.max(1, Math.round(sp.gold * 0.7 * nightMult)), "fishing");
        const was = log[sp.id] || null;
        await db.query(
            `UPDATE mkt_sailing
                SET fish_log = COALESCE(fish_log, '{}'::jsonb) || jsonb_build_object($2::text, $3::jsonb),
                    fish_caught = COALESCE(fish_caught, 0) + 1,
                    updated_at = NOW()
              WHERE buyer_id = $1`,
            [buyerId, sp.id, JSON.stringify({ n: (Number(was?.n) || 0) + 1, best: Math.max(size, Number(was?.best) || 0), firstAt: was?.firstAt || new Date().toISOString() })]
        ).catch(() => {});
        await addToPantry(buyerId, "fish", sp.id, 1).catch(() => {});
        await awardXp(buyerId, "sail_fish", {
            points: Math.max(1, Math.round(sp.xp * 0.7)), gold: bonusGold, minted: true,
            reason: "fishing", coinMeta: { species: sp.id, bonus: true },
        }).catch(() => {});
        extras.push({ kind: "fish", label: `${sp.name} — ${size}cm`, gold: bonusGold });
    }
    if (bonusFish.length) await checkFishingBadges(buyerId).catch(() => {});

    // ── ⚠️ THE NET'S BONUS, PAID WITH THE FISH ───────────────────────────────────────────────────────────
    // The Net track no longer replaces a catch, so its treasure is granted HERE, on a cast that already put a
    // fish in the boat. Same grantHaul and same reel-quality upgrade the replacement treasure gets, so the
    // minigame still matters; it simply arrives as well as the fish instead of instead of it.
    let netHaul = null;
    if (state.bonusTreasure) {
        let bTier = state.bonusTreasure.tier || "common";
        if (q >= 0.75) bTier = RARITY_ORDER[Math.min(RARITY_ORDER.length - 1, RARITY_ORDER.indexOf(bTier) + 1)];
        netHaul = await grantHaul(buyerId, state.bonusTreasure.kind, bTier).catch(() => null);
        // Same fallback as the replacement treasure: something you already own pays a fragment rather than
        // reporting a prize the member never receives.
        netHaul = netHaul || await grantHaul(buyerId, "fragment", bTier).catch(() => null);
        if (netHaul) await trackActivity(buyerId, "fish_net_bonus", { kind: netHaul.kind || "none", tier: bTier }).catch(() => {});
    }
    await trackActivity(buyerId, "fish_caught", { species: species.id, rarity: species.rarity, cm, quality: q, gold, xp, firstEver, personalBest }).catch(() => {});
    // Every real action in the game rolls for a top-tier chest — see surpriseChest. Tiny, and
    // nothing says it is coming.
    await surpriseChest(buyerId, "fishing", SURPRISE_WEIGHT.normal).catch(() => {});
    await checkFishingBadges(buyerId).catch(() => {});

    // Is this the biggest one in the whole Den? Checked after the insert, so it includes this catch.
    const denBest = await db.queryOne(
        `SELECT buyer_id, lb FROM mkt_fish_catch WHERE species = $1 ORDER BY lb DESC, caught_at ASC LIMIT 1`,
        [species.id]
    ).catch(() => null);
    const denRecord = denBest && String(denBest.buyer_id) === String(buyerId) && Number(denBest.lb) === cm;

    return {
        ok: true, landed: true,
        fish: { id: species.id, name: species.name, emoji: species.emoji, rarity: species.rarity, lb: cm, range: species.lb },
        // No percentage-of-max is sent any more — nothing displays one. `beatsRange` marks the genuine
        // freaks (heavier than the species' typical range) and denBest gives the record to beat.
        beatsRange: cm > species.lb[1],
        denBest: denBest ? Number(denBest.lb) : null,
        gold, xp, extras,
        // The Net's haul, so the reel screen can show it beside the fish rather than paying it silently.
        netHaul,
        quality: q,
        firstEver, personalBest, denRecord,
        previousBest: prev?.best ? round1(Number(prev.best)) : null,
    };
}

// ── BADGES ───────────────────────────────────────────────────────────────────────────────────────────────────
// Counted off the catch table and the log, so the numbers can't drift from what actually happened.
export async function checkFishingBadges(buyerId) {
    if (!buyerId) return;
    const num = (v) => Number(v) || 0;
    const row = await db.queryOne(
        `SELECT COALESCE(fish_caught, 0) AS n, fish_log FROM mkt_sailing WHERE buyer_id = $1`, [buyerId]
    ).catch(() => null);
    const n = num(row?.n);
    const log = (row?.fish_log && typeof row.fish_log === "object") ? row.fish_log : {};
    // ── ⚠️ COUNT SPECIES, NOT KEYS ───────────────────────────────────────────────────────────────────
    // This was `Object.keys(log).length`, and a fish_log keeps the id of everything you have ever landed —
    // including species that have since been renamed or removed. Five members carry dead ids. ValkyrieSylve
    // carried three (fish_gulper, fish_bonecrab, fish_lightless), so her log held 34 keys against 34 living
    // species and the completionist badge fired while she was still missing the Kraken, the Starfish and the
    // Tidewyrm. She reported it herself: "I have not caught every species however, and it doesn't seem fair
    // for me to have it."
    //
    // The tell was that memberFishLog already filters `FISH.filter(f => log[f.id])` — so her own screen said
    // 31 of 34 while the badge said finished. Two counts of one thing, and the one that paid out was wrong.
    const known = FISH.filter((f) => log[f.id]).length;

    if (n >= 1) await grantEventBadge(buyerId, "fish_first").catch(() => {});
    if (n >= 50) await grantEventBadge(buyerId, "fish_angler").catch(() => {});
    if (n >= 250) await grantEventBadge(buyerId, "fish_master").catch(() => {});
    if (known >= 10) await grantEventBadge(buyerId, "fish_naturalist").catch(() => {});
    // ⚠️ EVERY SPECIES, ASKED AS A SET. `known >= FISH_COUNT` is the same statement only while the count is
    // honest, and the whole defect above was the count going dishonest. `every` cannot drift: it is the
    // sentence the badge prints.
    if (FISH.every((f) => log[f.id])) await grantEventBadge(buyerId, "fish_complete").catch(() => {});
    // Landed one of the four mythics.
    const mythics = FISH.filter((f) => f.rarity === "mythic").map((f) => f.id);
    if (mythics.some((id) => log[id])) await grantEventBadge(buyerId, "fish_deepwater").catch(() => {});
    // Landed something BIGGER than its species' typical range — a genuine freak of a fish. Was "within 2% of
    // the maximum", which stopped meaning anything once the range stopped being a ceiling.
    const trophy = FISH.some((f) => { const e = log[f.id]; return e && Number(e.best) > f.lb[1]; });
    if (trophy) await grantEventBadge(buyerId, "fish_trophy").catch(() => {});
    // Holding the Den record for any species right now — but only where a record was actually CONTESTED.
    //
    // On an empty board the first person to catch anything automatically "holds its record", so this secret
    // prestige badge fired on the very first cast of the feature (a 14cm Sardine) and paid out 120 gold for
    // nothing. Every new member would have got the same freebie. The species now needs catches from at least
    // two different members before its record means anything.
    const holds = await db.queryOne(
        `WITH contested AS (
             SELECT species FROM mkt_fish_catch GROUP BY species HAVING COUNT(DISTINCT buyer_id) >= 2
         ), leaders AS (
             SELECT DISTINCT ON (c.species) c.species, c.buyer_id
               FROM mkt_fish_catch c JOIN contested x ON x.species = c.species
              ORDER BY c.species, c.lb DESC, c.caught_at ASC
         )
         SELECT 1 FROM leaders WHERE buyer_id = $1 LIMIT 1`,
        [buyerId]
    ).catch(() => null);
    if (holds) await grantEventBadge(buyerId, "fish_record_holder").catch(() => {});
}

// ── SOMEONE ELSE'S LOG ───────────────────────────────────────────────────────────────────────────────────────
// For the member inspection screen. A collection nobody else can look at is half a collection — the whole
// point of filling one in is that it can be shown off, and comparing your Marlin against theirs is the reason
// to keep casting after you've seen every species.
//
// Returns only what's been CAUGHT: an empty species list on someone else's profile would hand out the full
// roster of an unreleased feature, and it reads as a list of their failures rather than their trophies.
export async function memberFishLog(buyerId) {
    if (!buyerId) return null;
    const row = await db.queryOne(
        `SELECT fish_log, COALESCE(fish_caught, 0) AS n FROM mkt_sailing WHERE buyer_id = $1`, [buyerId],
    ).catch(() => null);
    const log = (row?.fish_log && typeof row.fish_log === "object") ? row.fish_log : {};
    const caught = FISH
        .filter((f) => log[f.id])
        .map((f) => ({
            id: f.id, name: f.name, emoji: f.emoji, rarity: f.rarity,
            caught: Number(log[f.id]?.n) || 0,
            best: log[f.id]?.best ? Number(log[f.id].best) : null,
            beatsRange: Number(log[f.id]?.best || 0) > f.lb[1],
        }))
        .sort((a, b) => RARITY_RANK[b.rarity] - RARITY_RANK[a.rarity] || (b.best || 0) - (a.best || 0));
    return { total: Number(row?.n) || 0, known: caught.length, species: FISH_COUNT, caught };
}

// ── TOP CATCHES ──────────────────────────────────────────────────────────────────────────────────────────────
// The board people actually want: the best catches in the Den, ranked against each other.
//
// Ranking on raw cm would be a whale leaderboard and nothing else — a Sunlit Whale's floor (900cm) is larger
// than a Great White's ceiling, so no other species could ever appear. Instead every catch is scored on how
// close it came to ITS OWN species maximum, which is the thing that actually took skill and luck. A 21.8cm
// Sardine at 99% of possible beats a middling whale, and the board stays winnable from the first cast.
// Rarity breaks ties, so a perfect Kraken still outranks a perfect Sardine.
// ── AND IT ONLY RANKS WHAT THE VIEWER IS ALLOWED TO KNOW ABOUT ───────────────────────────────────────────────
// denFishRecords below maps over FISH, so it was never able to leak — but this one starts from CATCH ROWS and
// resolves each species with fishById, which reads the full table. One owner landing a deep-water species put
// its name, its weight and its picture on a board every member can see, which is exactly the thing the Charts
// are sold on not doing. Luke: "you shouldn't even know about their existence."
//
// `hidden` is passed in rather than read here: this is a pure ranking function and fishRecords already knows
// who is asking.
export async function denTopCatches(limit = 25, hidden = null) {
    const rows = await db.query(
        `SELECT c.buyer_id, c.species, c.lb, c.caught_at,
                COALESCE(NULLIF(b.display_name, ''), b.alias) AS who, b.alias
           FROM mkt_fish_catch c LEFT JOIN mkt_buyer b ON b.id = c.buyer_id
          ORDER BY c.lb DESC LIMIT 600`
    ).catch(() => []);
    return (rows || [])
        .map((r) => {
            if (hidden && hidden.has(r.species)) return null;
            const f = fishById(r.species);
            if (!f) return null;
            return {
                species: f.id, name: f.name, emoji: f.emoji, rarity: f.rarity,
                lb: Number(r.lb), max: f.lb[1],
                pct: Math.round(percentileOf(f, Number(r.lb)) * 100),
                who: r.who || null, alias: r.alias || null, at: r.caught_at || null,
            };
        })
        .filter(Boolean)
        .sort((a, b) => (b.pct - a.pct) || (RARITY_RANK[b.rarity] - RARITY_RANK[a.rarity]) || (b.lb - a.lb))
        .slice(0, Math.max(1, Math.min(100, limit)));
}

// ── THE RECORD BOARD ─────────────────────────────────────────────────────────────────────────────────────────
// Biggest of every species anyone in the Den has ever landed. This is the leaderboard the log is chasing.
export async function denFishRecords({ deep = false } = {}) {
    const rows = await db.query(
        `SELECT DISTINCT ON (c.species) c.species, c.lb, c.caught_at,
                COALESCE(NULLIF(b.display_name, ''), b.alias) AS who, b.alias
           FROM mkt_fish_catch c LEFT JOIN mkt_buyer b ON b.id = c.buyer_id
          ORDER BY c.species, c.lb DESC, c.caught_at ASC`
    ).catch(() => []);
    const byId = new Map((rows || []).map((r) => [r.species, r]));
    // ── THE SEASONAL SPECIES ARE ON THE BOARD TOO ────────────────────────────────────────────────────
    // While the event runs, because four unclaimed records is the best thing this board can say to a member
    // in October — and afterwards for as long as somebody holds one, because a record is a trophy and a
    // trophy does not expire with the month.
    //
    // The deep six are still absent, and that is not an oversight: this board is public, and a public page
    // listing species only a Counter customer can reach is the leak the whole DEEP_FISH split exists to stop.
    const season = HALLOWEEN_FISH.filter((f) => HALLOWEEN_PUBLIC || byId.has(f.id));
    // A member who owns the charts DOES know the deep six exist, so their board lists them: the same table
    // their log is built from (fishTableFor), never a filtered full list.
    return [...fishTableFor(deep), ...season].map((f) => {
        const r = byId.get(f.id);
        return {
            id: f.id, name: f.name, emoji: f.emoji, rarity: f.rarity, max: f.lb[1],
            record: r ? Number(r.lb) : null,
            who: r?.who || null, alias: r?.alias || null,
            at: r?.caught_at || null,
        };
    });
}


// ── BUY AN EXTRA CAST ────────────────────────────────────────────────────────────────────────────────────────
// Spends gold for one more cast today. Deliberately only offered once the free allowance is gone, and the
// counter resets with the day so tomorrow starts at 1,000 again.
export async function buyRecharge(buyerId) {
    if (!buyerId) return { ok: false, error: "bad_request" };
    // Angling ADDS casts, so it has to be the real value here — treating it as 0 would understate the cap and
    // offer a paid recharge to someone who still has free casts left.
    const { equippedSeaAffinity } = await import("@/lib/marketplace/sailing.js");
    const [row, sea] = await Promise.all([readFishRow(buyerId), equippedSeaAffinity(buyerId).catch(() => ({}))]);
    const angling = Number(sea?.angling) || 0;
    if (!row) return { ok: false, error: "no_ship" };
    const lv = fishTrackLevels(row);
    const used = castsUsed(row);
    let max = castsFor(row, angling).max;
    // The Tide Table banks what you did not spend, up to a week's worth. `fish_day` already tells us the last
    // day fished, so the bank is the days missed times the daily allowance — no new column.
    if (await hasPower(buyerId, "tide_table")) max += await bankedCasts(buyerId, max);
    if (used < max) return { ok: false, error: "still_have_casts" };
    const bought = rechargesToday(row);
    if (bought >= RECHARGE_MAX_PER_DAY) return { ok: false, error: "recharge_maxed" };

    // Second Wind: a companion makes the FIRST recharge of the day free. Only the first — the cost doubles
    // each time, so waiving a later one would be worth thousands rather than a hundred.
    let cost = rechargeCost(bought);
    if (bought === 0) {
        try {
            const { getPetSystemPerk } = await import("@/lib/marketplace/pet-combat.js");
            if (await getPetSystemPerk(buyerId, "second_wind") > 0) cost = 0;
        } catch { /* no companion, normal price */ }
    }
    // Conditional spend: the WHERE clause is the balance check, so two taps can't both succeed on one balance.
    const paid = await db.queryOne(
        `UPDATE mkt_buyer SET gold = gold - $2 WHERE id = $1 AND COALESCE(gold, 0) >= $2 RETURNING gold`,
        [buyerId, cost],
    ).catch(() => null);
    if (!paid) return { ok: false, error: "not_enough_gold", cost };

    // Stamp fish_day alongside, so a recharge bought before the first cast of a new day still counts as today's.
    await db.query(
        `UPDATE mkt_sailing
            SET fish_recharges = CASE WHEN fish_day = (NOW() AT TIME ZONE 'America/Chicago')::date
                                      THEN COALESCE(fish_recharges, 0) + 1 ELSE 1 END,
                fish_day = (NOW() AT TIME ZONE 'America/Chicago')::date
          WHERE buyer_id = $1`,
        [buyerId],
    ).catch(() => {});
    await logCoin(buyerId, -cost, "fishing_recharge", { meta: { bought: bought + 1 } }).catch(() => {});
    await trackActivity(buyerId, "fish_recharge", { cost, bought: bought + 1 }).catch(() => {});
    return { ok: true, cost, gold: paid.gold, bought: bought + 1, nextCost: rechargeCost(bought + 1) };
}
