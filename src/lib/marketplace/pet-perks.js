// Each pet's EQUIPPED signature perk — a unique, flavor-named ability (not just a stat). Perks map to real
// mechanics that feed the boss fight (see pet-combat.js + boss.js). Client-safe (no server-only / db) so the
// pets page can render them and the server can compute combat bonuses from the same source.
import { effectFor } from "@/lib/marketplace/pet-ascension-effects.js";
import { fortunePct } from "@/lib/marketplace/fortune.js";
import { petPassive, petSpecialPassive, petBroadPassives, petActiveLevelMult, petPassiveLevelMult } from "@/lib/marketplace/collectibles.js";

export const PET_ACTIVE_BY_RARITY = { common: 3, rare: 5, epic: 8, legendary: 12, mythic: 16, ascendant: 22, eternal: 30 };
// Passive gold income rate: each gold_find point → this many gold/hour. Single source of truth shared by the
// income settler (pet-income.js) and the perk/owned-bonus display. Nerfed to 1/5 of the original 2.
export const GOLD_PER_POINT = 0.4;
const FIRST_HIT_BY_RARITY = { common: 1.3, rare: 1.5, epic: 1.8, legendary: 2.2, mythic: 2.6, ascendant: 3.0, eternal: 3.5 };
// ──── THE THREE CELESTIAL KEYS GET THEIR OWN CURVE ──────────────────────────────────
// ⚠️ WITHOUT THIS, LEVELLING THEM DOES NOTHING. Everything not listed in petPerkValue falls through to
// PET_ACTIVE_BY_RARITY, which pays 22 at ascendant and 30 at eternal — and the level curve runs x1 to x3.5.
// So an ability whose sensible ceiling is 25 STARTS at 22 and hits the cap at Lv2, leaving Lv2→Lv6 flat:
//
//     hoarder      Lv1 22  Lv2 25  Lv3 25  Lv4 25  Lv5 25  Lv6 25    (as it was, before its own curve)
//
// That is the Gilded Magpie's problem (see its note above) arriving on three brand-new pets at once, and on
// the Magpie it was accepted because chest_luck IS that bird. Here it would mean the three rarest pets in the
// game are the three where levelling is pointless, which is the opposite of what a chase pet is for.
//
// These are new keys, so they get a base sized against their OWN ceiling rather than a generic one: low
// enough that x3 at Lv5 lands just under the cap, so every single rung is worth something.
// ── HAGGLING, ON ITS OWN CURVE AND A LOW ONE ─────────────────────────────────────────────────────────────────
// ⚠️ THE CAP WAS A FLOOR, NOT A CEILING. town_haggle fell through PET_ACTIVE_BY_RARITY, and at the enshrined
// level multiplier (x3.5) that curve produced 69.3 for the Lodestar, 56 for the Bandit King's Shade, 50.4 for
// the Radiant Phoenix and 42 for the Merchant's Guard — against a cap of 30. Four of the five haggle stones in
// the game blew through the ceiling on their own, so enshrining any of them landed on exactly the same number
// and an ASCENDANT pet worth 69 raw paid precisely what a LEGENDARY worth 42 paid. That is the stone caps
// erasing rarity, in the one place a member has already made an irreversible choice.
//
// Luke: "everything should give a lot less ... and thirty percent cap." The cap stays 30 and the curve comes
// down under it, so 30 is something one combination approaches rather than the number everybody gets:
//   enshrined (x3.5) at scale 0.9 → epic 11.0 · legendary 15.8 · mythic 22.1 · ascendant 28.4 · eternal 34.6
// Only an eternal, and an ascendant at full scale, touch the ceiling at all. Every rung below it is now worth
// a different amount, which is what the rarity was supposed to be buying.
//
// Its own curve rather than a scale tweak on the five stones, because the stones are authored per pet and a
// sixth added tomorrow would arrive back at the old numbers. See SYSTEM_PERK_CAP.town_haggle.
const HAGGLE_BY_RARITY = { common: 1.5, rare: 2.5, epic: 3.5, legendary: 5, mythic: 7, ascendant: 9, eternal: 11 };
const HOARDER_BY_RARITY = { legendary: 8, mythic: 10, ascendant: 12, eternal: 14 };
// ⚠️ SIZED AGAINST THE DISCOUNT THAT ALREADY EXISTS. The Counter has paid a trophy discount since the
// casino pets shipped — 1.5% a pet, 0.5% a badge, hard-capped at 15% for the whole floor — and that file
// argues at length that a discount is the ONLY safe casino lever, because anything touching a payout table
// has to be re-priced against the ceiling every time. It is right, so this joins it rather than inventing a
// second mechanism, and it is sized like one: a Lv5 Lodestar is worth about five casino pets and no more.
const HOUSEFAVOUR_BY_RARITY = { legendary: 1.8, mythic: 2.2, ascendant: 2.6, eternal: 3.2 };
// ⚠️ THIS ONE IS COUNTED IN RAIDS, NOT PERCENT. The consumer divides by 25, so the ladder has to land on
// whole numbers at sensible rungs: 25 -> +1 raid, 50 -> +2, 75 -> +3. An eternal pet starts at 25 (one extra
// raid from the day you get it) and reaches three at Lv5. A percentage would have paid nothing until Lv3,
// which is the "no pity progress bars" problem in reverse — a ladder whose bottom rungs are decoration.
const NEVERTURNS_BY_RARITY = { legendary: 25, mythic: 25, ascendant: 25, eternal: 25 };
const ERUPT_BY_RARITY = {
    common: { chance: 0.08, mult: 1.5 }, rare: { chance: 0.1, mult: 1.6 }, epic: { chance: 0.12, mult: 1.8 },
    legendary: { chance: 0.15, mult: 2.0 }, mythic: { chance: 0.18, mult: 2.3 }, ascendant: { chance: 0.2, mult: 2.6 }, eternal: { chance: 0.25, mult: 3.0 },
};
// Cool mechanics (not stat sticks): chance to strike twice; big damage on a low-HP boss; bonus for hitting early.
// ── BLEED, AND WHAT IT IS WORTH ──────────────────────────────────────────────────────────────────────────────
// `bleed` is the chance a landed blow opens a wound; the wound then ticks for a share of the blow that made
// it. `bleed_leech` is how much of that ticking comes back to you as health — AND it carries a smaller bleed
// chance of its own, which is not decoration:
//
// ⚠️ A LEECH WITH NO BLEED IS A DEAD STONE, and the two stones are mutually exclusive. Spend the Lightstone
// for "your bleeds heal you" and, unless your class tree has already bought Rend, you own a share of nothing.
// That is exactly the fault the sweep in scripts/pet-stone-check.mjs was written to catch. So the Light one
// draws blood too — less of it — and the choice is pressure against sustain rather than a thing against
// nothing.
//
// Quoted at the BASE. applyPerk multiplies by the pet's level (x3.5 at the enshrined level), so a common's
// 0.04 is 14% in the ring and an eternal's 0.115 reaches the ceiling.
// How much bleed the LEECH ability brings on its own, as a share of the dedicated one. Half: enough that the
// Lightstone works with nothing else bought, little enough that the Darkstone is still the bleeding one.
export const BLEED_LEECH_OWN = 0.5;

// ⚠️ TWO PER CENT IS LUKE'S NUMBER AND IT IS THE NUMBER. The first cut of this priced the wound against the
// "+21% damage" it replaced and came out at 14%, on the reasoning that the stone should not be worth less
// than it used to be. That reasoning was mine and it was not asked for: he had the card in front of him and
// said "2 percent bleed chance, 2 percent bleed leach". A base is what the CARD shows divided by the
// enshrined level multiplier of 3.5, so a common's 0.0057 prints as 2%, and the ladder climbs from there.
const BLEED_BY_RARITY = {
    common: 0.0057, rare: 0.0071, epic: 0.0086, legendary: 0.01, mythic: 0.0114, ascendant: 0.0129, eternal: 0.0143,
};
const BLEED_LEECH_BY_RARITY = {
    common: 0.0057, rare: 0.0071, epic: 0.0086, legendary: 0.01, mythic: 0.0114, ascendant: 0.0129, eternal: 0.0143,
};
const CHAIN_BY_RARITY = { common: 0.08, rare: 0.1, epic: 0.15, legendary: 0.2, mythic: 0.28, ascendant: 0.35, eternal: 0.45 };
const EXECUTE_BY_RARITY = { common: 0.15, rare: 0.2, epic: 0.3, legendary: 0.45, mythic: 0.65, ascendant: 0.85, eternal: 1.1 };
const FIRSTBLOOD_BY_RARITY = { common: 0.15, rare: 0.2, epic: 0.35, legendary: 0.5, mythic: 0.7, ascendant: 0.9, eternal: 1.2 };
// Onslaught (opener) — bonus while the boss is FRESH (above 75% HP). The mirror of execute; a distinct proc so
// elite openers (the Phoenix) don't clone a low-HP finisher.
const ONSLAUGHT_BY_RARITY = { common: 0.15, rare: 0.2, epic: 0.3, legendary: 0.45, mythic: 0.65, ascendant: 0.85, eternal: 1.1 };

// Perk mechanic → how it reads. STAT/econ perks add to the buff totals; proc perks fire on your strike.
export const PERK_META = {
    might: { icon: "⚔️", kind: "stat" },
    crit_chance: { icon: "🎯", kind: "stat" },
    crit_power: { icon: "💥", kind: "stat" },
    ferocity: { icon: "🔥", kind: "stat" },
    tenacity: { icon: "🛡️", kind: "stat" },
    pierce: { icon: "🗡️", kind: "stat" },
    fortune: { icon: "🍀", kind: "stat" },
    extra_strike: { icon: "⚡", kind: "strike" },
    first_hit: { icon: "🗡️", kind: "proc" },
    erupt: { icon: "🌋", kind: "proc" },
    chain_strike: { icon: "🌀", kind: "proc" },
    execute: { icon: "☠️", kind: "proc" },
    onslaught: { icon: "🌅", kind: "proc" },
    first_blood: { icon: "🩸", kind: "proc" },
    // ── THE WOLF'S TWO ───────────────────────────────────────────────────────────────────────────────────
    // Luke, on the Wolf Pup: "whats a wolf all about, seems like bleeding chance for dark and bleed leach as
    // light." The arena has carried a full bleed track for a while — a stack is a share of the blow that lit
    // it, ticking for BLEED_TURNS — and nothing outside the skill tree could ever set it. These are the first
    // two abilities that can.
    //
    // ⚠️ BLEED IS AN ARENA MECHANIC. The boss fight has no damage over time at all, so a pet built on this
    // pays in the ring and not against the weekly boss. That is a real narrowing against "+21% damage", and
    // it is deliberate here because the wolf IS the ring; it is not a shape to copy onto a farm pet.
    bleed: { icon: "🩸", kind: "proc" },
    bleed_leech: { icon: "🩸", kind: "proc" },
    xp_gain: { icon: "✨", kind: "econ" },
    gold_find: { icon: "💰", kind: "econ" },
    // ── SYSTEM PERKS ─────────────────────────────────────────────────────────────────────────────────────
    // Every active perk above points at the boss fight. 98 pets, 14 keys, all combat — so a farmer, a sailor
    // and an angler all chose their companion off the same list of damage modifiers, and the newer half of the
    // game had no pet that cared about it. These do.
    farm_yield:   { icon: "🌾", kind: "farm" },
    farm_speed:   { icon: "⏱️", kind: "farm" },
    farm_seed:    { icon: "🌱", kind: "farm" },
    angler_bite:  { icon: "🎣", kind: "sea" },
    angler_size:  { icon: "📏", kind: "sea" },
    sea_dredge:   { icon: "⚓", kind: "sea" },
    sea_plunder:  { icon: "🏴", kind: "sea" },
    kitchen_heat: { icon: "🔥", kind: "kitchen" },
    kitchen_larder:{ icon: "🧺", kind: "kitchen" },
    kitchen_portion:{ icon: "🍲", kind: "kitchen" },
    kitchen_prep:  { icon: "🔪", kind: "kitchen" },
    forge_spark:  { icon: "🔨", kind: "forge" },
    forge_salvage:{ icon: "♦", kind: "forge" },
    town_haggle:  { icon: "🧳", kind: "town" },
    town_rally:   { icon: "🏘️", kind: "town" },
    chest_luck:   { icon: "🧰", kind: "econ" },
    hoarder:      { icon: "⛏️", kind: "econ" },
    housefavour:  { icon: "🎰", kind: "econ" },
    neverturns:   { icon: "⚓", kind: "econ" },
    // ── The eight designed in review ─────────────────────────────────────────────────────────────────────
    green_thumb:  { icon: "🌿", kind: "farm" },
    pack_visit:   { icon: "🐕", kind: "farm" },
    truffle_hog:  { icon: "🐖", kind: "farm" },
    night_angler: { icon: "🌙", kind: "sea" },
    second_wind:  { icon: "💨", kind: "sea" },
    storm_sense:  { icon: "⛈️", kind: "sea" },
    following_sea:{ icon: "🌊", kind: "sea" },
    beachcomber:  { icon: "🏖️", kind: "sea" },
    recipe_nose:  { icon: "📜", kind: "kitchen" },
    // ── THE PASSIVE STATS, AS GRAFT TARGETS ──────────────────────────────────────────────────────────────
    // These are normally carried by every owned pet rather than granted by an ability, so they were never in
    // this table — nothing looked one up. A Lightstone that teaches a seahorse to hold a line grafts
    // `reelStrength`, and without an entry here the card rendered with no icon and, worse, no sentence at all.
    seedLuck:     { icon: "🌱", kind: "farm" },
    growSpeed:    { icon: "⏱️", kind: "farm" },
    petXp:        { icon: "🐾", kind: "farm" },
    angling:      { icon: "🎣", kind: "sea" },
    reelStrength: { icon: "🪢", kind: "sea" },
    seafaring:    { icon: "🧭", kind: "sea" },
};

// petId → { name, key }. The NAME is the flavor; the KEY is the mechanic. (Passive stat lives in
// collectibles.js PET_PASSIVE_STAT — every pet is a unique passive+active pairing.)
// An enshrined pet's active is worth what a level-6 pet's active is worth, because it IS one.
const PET_ENSHRINED_LEVEL = 6;

export const PET_PERKS = {
    // ── THE LONG ROAD'S TWO ───────────────────────────────────────────────────────────────────────────────
    // A season pet has to be worth the climb without being a reason the climb is mandatory: somebody who never
    // walks the Road must not end up behind. Both of these are keys that already exist and already have a
    // tuned value curve, so neither is stronger than an equivalent-rarity pet from any other source — the
    // exclusivity is that you cannot GET them, not that they hit harder.
    //
    // Checked against the twin report at the bottom of `npm run check:rewards` before shipping, which is the
    // whole lesson from Sable's first two (they shipped as numeric copies of the Stormcrow and the Unicorn).
    // ──── THE THREE FROM THE BEST CHESTS ──────────────────────────────────────────────
    // Every other pet in this table picks an EXISTING key and is made unique by rarity, which is why so many
    // of the comments above are the trail of a key being rejected for twinning something. That approach has
    // run out of room at the top: at ascendant and eternal there is almost nothing left un-taken, and Luke
    // asked for bonuses that are actually unique rather than the last free slot on a shared ladder.
    //
    // So these three are NEW keys with their own code, the way `forgemaster` and `kitchen_master` already
    // are. Each one is consumed at a real call site (chests.js twice, combinePetBonuses once) — the Den's
    // most expensive recurring bug is an ability printed on a card that no code reads, so none of these was
    // written until the thing it describes was working.
    // ⚠️ THE FIRST CUT OF THESE THREE ALL POINTED AT CHEST LOOT, and one of them multiplied every other
    // pet you own. Luke: "I dont like altering chest loot. I like it buffing existing systems like casino
    // sailing digging raiding arena farm etc. dont like buffing all pets thats too op." Both notes are right,
    // and the second one is the sharper: an ability that scales with the size of your collection is worth
    // nothing to a new member and unbounded to an old one, which is not a pet, it is a multiplier.
    //
    // So each one now lands in ONE system, and deliberately in a system with no pet presence at all. Before
    // this, nothing in the game gave a pet perk to the mine, the casino or the raid — every existing key
    // serves the farm, fishing, sailing's voyages, the kitchen, the forge or the town.
    vaultwyrm: { name: "Knows The Good Rock", key: "hoarder" },        // the mine
    lodestar: { name: "Drawn To The Lights", key: "housefavour" },     // the casino
    ammonite: { name: "Does Not Tire", key: "neverturns" },            // sea raids

    road_cur: { name: "Never Stops Walking", key: "onslaught" },
    gate_moth: { name: "Finds the Latch", key: "chest_luck" },

    // ── THE CASINO'S FIVE ─────────────────────────────────────────────────────────────────────────────────
    // These had no entry, so petPerk() handed all five the "Companion" fallback and three of them the same
    // `fortune` key — the rarest pets on the floor, sharing one generic ability between them.
    //
    // Every key here was picked from the pairs NOT already taken at that pet's rarity, so none of them is a
    // numeric duplicate of a pet that already exists. That check is the whole lesson from Sable's three.
    copper_paw: { name: "Copper Luck", key: "gold_find" },
    // Third key tried, and the first two failures are the lesson: town_haggle at epic was already exactly the
    // Flamingo, and second_wind pays 1 at EVERY rarity so it twinned the Field Mouse the moment it was set.
    // A flat key can never be made unique by rarity. Checked by brute force against the real resolver in the
    // end, not against petPerkValue, which does not account for the clamping petPerk applies.
    tallyman: { name: "Keeps the Book", key: "pack_visit" },
    // KEPT on chest_luck knowing it caps at 20 by Lv3. For a magpie the ability IS the character — it finds
    // treasure — and the cap belongs to the key rather than to this pet. Written down so the next person does
    // not read the flat top of its ladder as a bug.
    gilded_magpie: { name: "Magpie's Take", key: "chest_luck" },
    // NOT extra_strike, however well the name fits: that key pays 1 at every single rarity, so every pet
    // carrying it is a numeric twin of every other and no rarity can make it unique. crit_chance is free at
    // legendary and is the same idea by another route -- the deal goes your way.
    croupiers_cat: { name: "Deals You One More", key: "crit_chance" },
    night_auditor: { name: "Counts What You Are Owed", key: "fortune" },

    // ── SABLE'S THREE ─────────────────────────────────────────────────────────────────────────────────────
    // The VIP lounge's own pets. Named for what the lounge is: money that finds you, luck you did not earn,
    // and somebody at the end of the bar who notices everything. Keys chosen to match each one's activeStat
    // so the shelf card and the perk agree — a pet advertised as "gold find" whose ability was about crits
    // would be a third version of the same bug.
    // gold_find made it an exact copy of the Stormcrow -- same key, same base, same ceiling -- because the
    // value comes from petPerkValue(rarity, key) and epic gold_find was already spoken for. chest_luck is
    // free at epic and is nearer the point anyway: a ferret that knows which floorboard the chips roll under
    // is not earning wages, it is finding things.
    // ── AND BACK TO chest_luck, EYES OPEN ────────────────────────────────────────────────────────────
    // Fourth key for this one. The trail is worth keeping because each step was wrong for a different reason:
    //
    //   gold_find    an exact copy of the Stormcrow — same key, same base, same ceiling.
    //   chest_luck   unique, but CAPPED at 20, so it stopped improving at Lv4.
    //   truffle_hog  unique and uncapped — and its sentence is "8% chance the LOOT PIG comes back", with a
    //                pig icon, on a ferret. Luke saw the card: the mechanics were fine and it read as
    //                nonsense. A pet's ability is text before it is a number.
    //
    // chest_luck says "+8% chance any chest you open rolls on the NEXT rarity up", with a chest icon, which
    // is exactly what a ferret that knows which floorboard the chips roll under should do — and chests are
    // what chips buy, so it is the right ability for something sold on a casino floor.
    //
    // THE CAP IS ACCEPTED, not overlooked. It climbs 8 → 12 → 16 → 20 and then holds from Lv4. That ceiling
    // is a deliberate economy limit on rarity promotion (see PROC_CAP) and raising it to suit one pet would
    // be tuning the chest table from the wrong end. Two of the eight casino pets share this key now — the
    // Ferret at 8 and the Magpie at 12 — which is fine and rather fitting: they are both finders, and they
    // are not numeric twins.
    house_ferret: { name: "Under the Floorboards", key: "chest_luck" },
    // fortune at legendary was already BOTH the Unicorn and the Spirit Fox, so this was the third copy of one
    // number. town_haggle is free and is what never being asked to leave actually buys you: everyone gives
    // you the better price.
    // town_haggle caps at 30 — same problem. pack_visit is uncapped to 42 and says what the hint says: a lynx
    // nobody asks to leave is one the pack keeps coming round to.
    velvet_lynx: { name: "Never Asked to Leave", key: "pack_visit" },
    midnight_crane: { name: "Misses Nothing", key: "xp_gain" },


    // ── The twenty that fell through ──────────────────────────────────────────────────────────────────────
    // These had NO entry here, so petPerk() fell back to { name: "Companion", key: activeStat || "fortune" }.
    // A mythic fishing pet whose signature ability was called "Companion". Worse for the kitchen five: their
    // activeStat is a cooking key, which perkDesc has no case for (blank description) and which add() drops
    // (no effect) — so the rarest pets in the game displayed an empty perk that did nothing.
    //
    // Each one now points at the system it was earned in.
    // Kitchen
    pantry_mouse: { name: "Squirreled Away", key: "kitchen_larder" },
    copper_kettle: { name: "Second Boil", key: "kitchen_prep" },
    hearth_cat: { name: "Banked Embers", key: "kitchen_heat" },
    spice_moth: { name: "Second Helping", key: "kitchen_portion" },
    gourmand_dragon: { name: "Gourmand's Palate", key: "recipe_nose" },
    // The stockade pet. "first_blood" because the thing you learn in the boards is to swing before they do.
    super_devil: { name: "Grudge", key: "first_blood" },
    // Fishing
    reef_seahorse: { name: "Reef Sense", key: "angler_bite" },
    lantern_jelly: { name: "Lantern Glow", key: "sea_dredge" },
    deep_angler: { name: "Deepwater Pull", key: "angler_size" },
    tidecaller: { name: "Call the Tide", key: "sea_plunder" },
    // Town raids
    warbanner_wolf: { name: "Warbanner", key: "town_rally" },
    goblin_warchief: { name: "Warchief's Roar", key: "town_rally" },
    bandit_shade: { name: "Cutpurse", key: "chest_luck" },
    golem_heart: { name: "Forgeheart", key: "forge_salvage" },
    // Chest-found sea creatures
    corsair_parrot: { name: "Corsair's Share", key: "sea_plunder" },
    marlin: { name: "Billfish Run", key: "angler_size" },
    anglerfish: { name: "Luring Light", key: "angler_bite" },
    sea_wyrm: { name: "Wyrm's Trench", key: "sea_dredge" },
    // ── THE TEN THAT STILL FELL THROUGH ───────────────────────────────────────────────────────────────────
    // The mine's five and the ship's five were never added here, so petPerk() still handed them the same
    // `{ name: "Companion", key: activeStat }` the twenty above were rescued from — an epic sea turtle whose
    // signature ability was called "Companion". Found by GrayKitsune noticing the downstream half of it: with
    // no authored ability there was nothing for a Lightstone to be about, so both of its stones came out of
    // the dull fallback and one was strictly weaker than the other.
    //
    // Each points at the system it was earned in, exactly as the twenty do.
    // The mine
    tunnel_worm: { name: "Follows the Seam", key: "xp_gain" },
    pit_beetle: { name: "Pit-Bred", key: "ferocity" },
    cinder_scarab: { name: "Cinder Shell", key: "crit_power" },
    geode_sprite: { name: "Geode Sense", key: "fortune" },
    deep_golem: { name: "Weight of the Deep", key: "might" },
    // The ship
    powder_monkey: { name: "Powder Runner", key: "crit_chance" },
    ironback: { name: "Ironclad Hide", key: "might" },
    stormcrow: { name: "Storm-Picked", key: "gold_find" },
    chain_shrike: { name: "Chainshot", key: "crit_power" },
    bosun_shade: { name: "The Bosun's Call", key: "ferocity" },
    // Prestige achievement pets
    spirit_fox: { name: "Spirit's Favour", key: "fortune" },
    runebound_drake: { name: "Runebound", key: "forge_spark" },
    radiant_phoenix: { name: "Radiant Fortune", key: "chest_luck" },
    // Level
    bunny: { name: "Burrow Bounty", key: "farm_yield" }, frog: { name: "Tongue Lash", key: "first_hit" }, chick: { name: "Scratch & Peck", key: "farm_seed" },
    kitten: { name: "Nine Lives", key: "crit_chance" }, fox_kit: { name: "Sly Strike", key: "crit_chance" }, wolf_pup: { name: "Pack Instinct", key: "might" },
    owl: { name: "Night Study", key: "xp_gain" }, bear_cub: { name: "Bear Hug", key: "might" }, raven: { name: "Hoard Sense", key: "chest_luck" },
    serpent: { name: "Venom Fang", key: "crit_power" }, fawn: { name: "Gentle Graze", key: "farm_speed" }, bat: { name: "Echolocate", key: "crit_chance" },
    scorpion: { name: "Stinger", key: "crit_power" }, tiger_cub: { name: "Ambush", key: "first_hit" }, seahorse: { name: "Shallows Sense", key: "angler_bite" },
    eagle: { name: "Keen Eye", key: "crit_chance" }, lion_cub: { name: "Pouncing Roar", key: "first_hit" }, gorilla: { name: "Plaza Bruiser", key: "town_rally" },
    croc: { name: "River Plunder", key: "sea_plunder" }, hydra: { name: "Hydra Heads", key: "chain_strike" }, griffin: { name: "Sky Dive", key: "execute" },
    unicorn: { name: "Wish Granted", key: "fortune" }, dragon_whelp: { name: "Ember Burst", key: "erupt" }, pegasus: { name: "Tailwind", key: "xp_gain" },
    baby_rex: { name: "Apex Bite", key: "execute" }, sky_whale: { name: "Leviathan Wake", key: "angler_size" }, chameleon: { name: "Prismatic Hex", key: "crit_power" },
    elder_dragon: { name: "Cataclysm", key: "execute" },
    // Shop
    penguin: { name: "Cold Diver", key: "sea_dredge" }, hedgehog: { name: "Sharp Bargain", key: "town_haggle" }, sheep: { name: "Golden Fleece", key: "farm_yield" },
    crab: { name: "Seabed Sifter", key: "sea_dredge" }, turtle: { name: "Deep Hauler", key: "angler_size" }, parrot: { name: "Recipe Mimic", key: "recipe_nose" },
    dolphin: { name: "Pod Scout", key: "angler_bite" }, monkey: { name: "Quick Hands", key: "kitchen_heat" }, panda: { name: "Bamboo Glut", key: "farm_yield" },
    kangaroo: { name: "Plaza Kick", key: "town_rally" },
    // Achievement
    ladybug: { name: "Aphid Patrol", key: "farm_speed" }, bee: { name: "Pollinator", key: "farm_yield" }, sloth: { name: "Slow Ripening", key: "farm_seed" },
    beaver: { name: "Irrigator", key: "farm_speed" }, raccoon: { name: "Pantry Raider", key: "kitchen_larder" }, flamingo: { name: "Struts the Plaza", key: "town_haggle" },
    toucan: { name: "Sweet Tooth", key: "recipe_nose" },
    // Forge (earned at The Forge)
    ember_whelp: { name: "Ember Spark", key: "forge_spark" }, cinder_hound: { name: "Scrap Nose", key: "forge_salvage" },
    anvil_golem: { name: "Hammerfall", key: "forge_salvage" }, molten_salamander: { name: "Magma Temper", key: "forge_spark" },
    forgeheart_wyrm: { name: "Forgefire", key: "onslaught" },
    // Chest
    tropical_fish: { name: "Reef Caller", key: "angler_bite" }, axolotl: { name: "Silt Sifter", key: "sea_dredge" }, butterfly: { name: "Lucky Flutter", key: "chest_luck" },
    squid: { name: "Ink Ambush", key: "crit_chance" }, jellyfish: { name: "Sting Surge", key: "erupt" }, octopus: { name: "Eight Arms", key: "extra_strike" },
    // Boss
    vulture: { name: "Circling Death", key: "first_blood" }, minotaur: { name: "Charge", key: "first_blood" }, centaur: { name: "Opening Volley", key: "first_hit" },
    imp: { name: "Hellfire", key: "erupt" }, polar_bear: { name: "Frozen Crush", key: "execute" }, mammoth: { name: "Trample", key: "extra_strike" },
    wyvern: { name: "Dive Bomb", key: "first_hit" }, sea_serpent: { name: "Tidal Wrath", key: "chain_strike" }, fairy: { name: "Pixie Ambush", key: "first_blood" },
    kraken: { name: "Tentacle Flurry", key: "chain_strike" },
    // Elite
    molten_phoenix: { name: "Rebirth Flame", key: "onslaught" }, eternal_wolf: { name: "Spirit Frenzy", key: "extra_strike" }, bounty_hound: { name: "On the Hunt", key: "first_blood" },
    // Merchant (its signature ability — boosting Gold-Merchant find chance — is applied in sailing.js, not combat)
    elephant_spear: { name: "Merchant's Nose", key: "gold_find", note: "Unique: while equipped, boosts your chance to find the Gold Merchant at sea (+1% per pet level, up to +5%)." },
    // Farm/pastoral pets — a farm passive (in collectibles PET_PASSIVE_STAT) PLUS a combat active so they still
    // fight. Actives are ordinary combat keys (nothing farm-specific here).
    // ── THE CARD ROOM'S FOUR ───────────────────────────────────────────────────────────────────────────────
    // ⚠️ ADDED WITH SIGNATURES THIS TIME — AND I STILL SHIPPED THEM WITHOUT. These four went in with the card
    // levels and fell straight into petPerk()'s "Companion" fallback, which is the fifth time this table has
    // been extended and the fifth time the new pets arrived nameless. SoullessShiitake found the downstream
    // half: with no authored ability there is nothing for a stone to be ABOUT, so both of a pet's stones came
    // out of the same dull default and one was strictly weaker. "The Chalk Hare lightstone ability is exactly
    // the same as its darkstone ability, just weaker (+17.5 fortune vs +26.3 fortune)."
    //
    // Every key checked against the real resolver for a numeric twin at that pet's rarity; all four were free.
    chalk_hare: { name: "Keeps the Tally", key: "fortune" },
    cellar_jay: { name: "Takes the Shine", key: "housefavour" },
    pit_marten: { name: "Knows Every Way In", key: "ferocity" },
    ivory_adder: { name: "Never Seen It Move", key: "crit_chance" },

    // ── PATRONAGE · THE FIVE BOUGHT AT THE COUNTER ────────────────────────────────────────────────────────
    // Added WITH their signatures rather than after somebody notices, which is the fourth time this table has
    // been extended and the first time it was not a rescue: the kitchen five, the fishing four, the mine's
    // five and the ship's five all shipped with petPerk()'s "Companion" fallback first. A legendary sabrecat
    // whose signature ability is called "Companion" is the same bug every time.
    //
    // Every key below was checked against the REAL resolver for a numeric twin at that pet's rarity — the
    // lesson written down above Sable's three — and each one was free. town_haggle on the Copper Stag is the
    // point of the whole ladder in one ability: the first rung is the counter starting to recognise you, and
    // what that is worth is a better price.
    copper_stag: { name: "Knows Your Face", key: "town_haggle" },
    ledger_lynx: { name: "Kept Accounts", key: "xp_gain" },
    silver_ram: { name: "Lowered Horns", key: "ferocity" },
    vault_sabrecat: { name: "Sleeps On It", key: "hoarder" },
    den_warden: { name: "The House Wolf", key: "ferocity" },
    honeybee: { name: "Following Wind", key: "following_sea" }, barn_cat: { name: "Night Prowler", key: "night_angler" },
    piglet: { name: "Truffle Snout", key: "truffle_hog" }, hen: { name: "Broody Hen", key: "green_thumb" },
    spring_lamb: { name: "Spring Lamb", key: "pack_visit" }, scarecrow_crow: { name: "Storm Caller", key: "storm_sense" },
    field_mouse: { name: "Quick Whiskers", key: "second_wind" }, golden_goose: { name: "Beachcomber", key: "beachcomber" },
};

// The scaled value for a perk mechanic at a rarity. Proc perks return an object.
// ── CAPS ──────────────────────────────────────────────────────────────────────────────────────────────────
// PET_ACTIVE_BY_RARITY runs 3 (common) to 30 (eternal), and the Lv5 active multiplier is x3 — so an eternal
// pet at Lv5 lands on NINETY before any consumer sees it. Uncapped that reads as "90% chance an enhance costs
// no parts", "90% chance a cook consumes nothing", "90% of chests promote a rarity". Each of those breaks the
// system it points at.
//
// Two of the fifteen happened to be capped because a Math.min got written at the call site. That's not a
// policy, it's luck, and it's the wrong place for it — a cap belongs where the value is produced, once, where
// you can read them all together and see the shape.
//
// Numbers chosen so a maxed top-rarity companion is clearly the best in its niche without removing the system:
// a 30% double-harvest is a great pet, a 90% one means you stop noticing harvests.
export const SYSTEM_PERK_CAP = {
    farm_yield: 30,     // double-harvest chance
    farm_speed: 25,     // crop grow-time reduction
    farm_seed: 25,      // bonus seed on harvest
    angler_bite: 25,    // tilt toward rarer fish
    angler_size: 20,    // measured length
    sea_dredge: 20,     // treasure instead of a fish
    sea_plunder: 35,    // raid + sea-merchant gold
    kitchen_heat: 25,   // tier bump
    kitchen_larder: 12, // free ingredients — halved with the Larder track; the two stack into one roll
    kitchen_portion: 30, // second helping — doubles the whole reward, so it stays under a third
    kitchen_prep: 35,    // an extra prepped ingredient; cheapest of the kitchen perks, so the loosest
    recipe_nose: 40,    // multiplies drop odds that are already small
    forge_spark: 20,    // free enhance — the most abusable, so the tightest
    forge_salvage: 30,  // double parts
    town_haggle: 30,    // merchant discount
    town_rally: 40,     // town-raid damage
    chest_luck: 20,     // rarity promotion
    // ──── THE THREE CELESTIAL KEYS ──────────────────────────────────────────────────
    // Ceilings chosen against what each one actually does to a chest, not by feel:
    // All three sit just above x3 of their base (see the curves at the top of this file), so a Lv5 pet
    // reaches its ceiling and not before — every rung of the ladder buys something.
    hoarder: 38,        // the rank FLOOR at the rock face, as a percent of a perfect swing. Above ~40 a bad
                        // run starts out-paying a good one, which would remove the reason to swing well
    housefavour: 8,     // a SECOND discount at the Counter, capped separately from the floor's own 15% so a
                        // pet cannot be the reason that ceiling moves for everybody. A sink either way — it
                        // mints nothing, it buys the same upgrades sooner
    neverturns: 75,     // COUNTED IN RAIDS: /25 at the consumer, so this ceiling is three extra a day
    green_thumb: 40,    // added to an expedition's seed chance in the Far Fields (rating, its old home, is retired)
    pack_visit: 50,     // share of an expedition's pet XP, never more than half
    truffle_hog: 100,   // +100% = the 2x ceiling agreed in review
    night_angler: 30,   // only applies outside store hours
    second_wind: 1,     // binary — one free recharge, not a scaling percentage
    storm_sense: 25,    // only applies in real rain
    following_sea: 25,  // agreed cap: a 4h voyage lands at 3h, not 2h26
    beachcomber: 20,    // /10 in the description -> +2 finds at cap
};

// ── THE PROC CEILINGS, IN ONE PLACE ──────────────────────────────────────────────────────────────────────────
// These were written inline at the point of use — `cap(v * aMult, 1.2)` — which was fine while the only thing
// that read them was the engine. The enshrining panel has to show what a stone WOULD do before an irreversible
// choice, and it was computing that number without the ceilings: the Molten Phoenix's Darkstone advertised
// "+170% damage" against an onslaught cap of 120%. A card that overstates by fifty points on a permanent
// decision is worse than no card. One table, read by both.
// Every key applyPerk resolves with best() — a second source replaces rather than adds. Derived below from
// PROC_CAP so adding a capped proc automatically marks it, plus extra_strike which is capped differently.
export const PROC_CAP = {
    erupt: 0.6,          // the chance, not the multiplier
    chain_strike: 0.6,
    execute: 1.2,
    onslaught: 1.2,
    first_blood: 1.2,
    // ── THE ONE THAT WAS NEVER CAPPED ────────────────────────────────────────────────────────────────────
    // first_hit is a MULTIPLIER rather than a chance or a percentage, so it was written as
    // `1 + (v - 1) * aMult` and — alone among the six — never passed through cap(). Pet level scales aMult
    // freely, and the strongest pet in the Den had reached x4.60 on the day’s opening strike. Every other
    // proc has had a ceiling since the day it was written; this is that ceiling.
    first_hit: 2.5,      // the multiplier itself, not an increment
    // The chance a blow opens a wound, and how much of the wound comes back as health. Both are shares, and
    // both are ceilinged well under the engine's own clamp so a pet can never be the whole of either.
    // Proportionate to the ladder rather than to the engine's own clamp: the top rung prints 5%, so a ceiling
    // of 40 sat twenty times above anything reachable and read as nonsense beside the number it capped.
    bleed: 0.08,
    bleed_leech: 0.08,
};

// extra_strike is resolved with best() too but is capped by its own daily roll rather than by PROC_CAP,
// so it is named here explicitly instead of being inferred.
const MAX_WINS_KEYS = new Set([...Object.keys(PROC_CAP), "extra_strike"]);

export function petPerkValue(rarity, key) {
    if (key === "extra_strike") return 1; // a pet grants EXACTLY one extra daily strike — never rarity/level-scaled
    if (key === "first_hit") return FIRST_HIT_BY_RARITY[rarity] || 1.5;
    if (key === "town_haggle") return HAGGLE_BY_RARITY[rarity] || 3.5;
    if (key === "hoarder") return HOARDER_BY_RARITY[rarity] || 8;
    if (key === "housefavour") return HOUSEFAVOUR_BY_RARITY[rarity] || 5;
    if (key === "neverturns") return NEVERTURNS_BY_RARITY[rarity] || 25;
    if (key === "erupt") return ERUPT_BY_RARITY[rarity] || ERUPT_BY_RARITY.epic;
    if (key === "bleed") return BLEED_BY_RARITY[rarity] || BLEED_BY_RARITY.epic;
    if (key === "bleed_leech") return BLEED_LEECH_BY_RARITY[rarity] || BLEED_LEECH_BY_RARITY.epic;
    if (key === "chain_strike") return CHAIN_BY_RARITY[rarity] || 0.1;
    if (key === "execute") return EXECUTE_BY_RARITY[rarity] || 0.3;
    if (key === "onslaught") return ONSLAUGHT_BY_RARITY[rarity] || 0.3;
    if (key === "first_blood") return FIRSTBLOOD_BY_RARITY[rarity] || 0.3;
    return PET_ACTIVE_BY_RARITY[rarity] || 3;
}

/**
 * The value a consumer should actually use — capped, and after the pet's level multiplier.
 *
 * Consumers must go through combinePetBonuses/getPetSystemPerk rather than reading raw values, so the cap can
 * never be skipped by a call site that forgot about it.
 */
export function capSystemPerk(key, value) {
    const cap = SYSTEM_PERK_CAP[key];
    return cap == null ? value : Math.min(cap, value);
}

// ── AN ENSHRINED ABILITY IS NOT "WHILE EQUIPPED" ─────────────────────────────────────────────────────────────
// SoullessShiitake: "for level 6 pets, some of the lightstone abilities have the verbiage that its only while
// the pet it equipped, is that true?" It is not true, and the sentence saying so was making Lightstones look
// strictly worse than Darkstones on exactly the pets whose ability is an earner or a farm passive.
//
// pet-stones.js states the contract in as many words: "enshrining keeps the ability PERMANENTLY, whether that
// pet is equipped or not. That is the promise, and it is the same promise on both." combinePetBonuses honours
// it — an enshrined pet is applied whether or not it is out. Only the DESCRIPTION disagreed, because it is
// generated from one switch that is also used for ordinary equipped pets, where "while equipped" is correct.
//
// Rewritten at the end rather than case by case, so a clause added to a new perk tomorrow is covered too.
// ── AND WHAT THE CEILING IS ──────────────────────────────────────────────────────────────────────────────────
// Luke: "every cap should be shown ... ideally you show the cap whenever you show a stat."
//
// ⚠️ A CAPPED NUMBER WITH NO CEILING NEXT TO IT IS A LIE OF OMISSION, and this game has just proved it twice
// over. Four of the five haggle stones paid 42-69 into a cap of 30, so the card said one thing and the engine
// paid another, and nobody could see it — a member comparing an ascendant stone against a legendary one was
// choosing between two numbers that were secretly identical. The same shape as the 203 stone cards that
// understated the engine by 3.5x. Showing the cap is what makes a ladder legible: you can see the rung you
// are on AND the top of it.
//
// Done HERE because every pet card, every owned-bonus line and the enshrining panel all come out of this one
// function — a cap appended at a call site would be a cap on one screen.
const CAP_SUFFIX = (key, v) => {
    const cap = SYSTEM_PERK_CAP[key] ?? PROC_CAP[key];
    if (cap == null) return "";
    // ⚠️ THE UNITS ARE NOT ALL THE SAME AND first_hit IS THE ODD ONE. PROC_CAP holds chances (erupt 0.6,
    // chain 0.6) and damage fractions (execute 1.2) which read as percentages, but first_hit is the
    // MULTIPLIER itself — 2.5 means x2.5, and rendering it the same way would have printed "cap 250" under a
    // line that says "deals x1.3 damage". A ceiling shown in the wrong unit is worse than no ceiling.
    if (key === "first_hit") {
        const at = Number(v) >= cap - 0.01;
        return at ? ` · at the ×${cap} cap` : ` · cap ×${cap}`;
    }
    // ⚠️ AND TWO MORE ARE DESCRIBED IN A DERIVED UNIT. perkDescRaw divides these down before it writes the
    // sentence — beachcomber by 10 into FINDS, neverturns by 25 into RAIDS — so printing the raw ceiling put
    // two different units in one line. GrayKitsune: "'# extra finds each dig' ... say max 20 ... I am
    // guessing that max 20 is +20 Beachcomber, not +20 finds each dig. Wording needs fixed." It was, and it
    // is the same fault first_hit above was fixed for: a ceiling shown in the wrong unit is worse than none.
    const PER = { beachcomber: 10, neverturns: 25 };
    if (PER[key]) {
        const top = Math.max(1, Math.round(cap / PER[key]));
        const mine = Math.max(1, Math.round(Number(v) / PER[key]));
        return mine >= top ? ` · at the ${top} cap` : ` · cap ${top}`;
    }
    const shown = PROC_CAP[key] != null && SYSTEM_PERK_CAP[key] == null ? Math.round(cap * 100) : cap;
    const at = Number(v) >= Number(shown) - 0.05;
    return at ? ` · at the ${shown} cap` : ` · cap ${shown}`;
};

function perkDesc(key, v, level = 1, { enshrined = false } = {}) {
    const raw = perkDescRaw(key, v, level);
    if (typeof raw !== "string") return raw;
    const line = enshrined
        ? raw.replace(/while equipped/g, "whether it is out or not").replace(/at the equipped rate/g, "at the enshrined rate")
        : raw;
    return line + CAP_SUFFIX(key, v);
}

function perkDescRaw(key, v, level = 1) {
    switch (key) {
        case "might": return `+${v}% damage — passive auto-damage AND your daily strike`;
        case "crit_chance": return `+${v}% crit chance — passive and your daily strike`;
        case "crit_power": return `+${v}% crit damage — passive and your daily strike`;
        case "tenacity": return `+${v} Tenacity — multiplies the armour you are wearing`;
        case "pierce": return `+${v} Pierce — ${(v * 0.5).toFixed(1)}% of your damage ignores armour`;
        case "ferocity": return `+${v}% PASSIVE auto-damage only (24/7)`;
        case "fortune": return `+${v} Fortune — ${fortunePct(v)} better drop rates everywhere, and steadier damage rolls`;
        case "extra_strike": { const c = Math.min(100, 20 + 20 * (Math.max(1, level) - 1)); return `${c}% chance for an extra daily strike${c < 100 ? " — rises to 100% by Lv 5" : " (maxed — every day!)"}`; }
        case "first_hit": return `Your first MANUAL strike each day (your daily boss tap) deals ×${v} damage — passive auto-damage isn't affected`;
        case "erupt": return `${Math.round(v.chance * 100)}% chance your strike erupts for ×${v.mult}`;
        case "bleed": return `${Math.round(v * 100)}% chance your blow opens a wound that keeps bleeding — in the arena`;
        case "bleed_leech": return `Their bleeding feeds you: ${Math.round(v * 100)}% of every bleed tick comes back as health, and your blows draw blood ${Math.round(v * BLEED_LEECH_OWN * 100)}% of the time — in the arena`;
        case "chain_strike": return `${Math.round(v * 100)}% chance your strike lands TWICE`;
        case "execute": return `+${Math.round(v * 100)}% damage when the boss is below 30% HP`;
        case "onslaught": return `+${Math.round(v * 100)}% damage while the boss is above 75% HP`;
        case "first_blood": return `+${Math.round(v * 100)}% damage if you're among the first 3 to hit the boss today`;
        // Earner stats generate passive income over time (see pet-income.js: 1 xp-pt→1 XP/hr, 1 gold-pt→2 gold/hr
        // at the equipped rate, and more as the pet levels), paid out when you next check in.
        case "xp_gain": return `Earns you passive XP — about +${v}/hr while equipped (more as it levels), paid when you check in`;
        case "gold_find": return `Earns you passive gold — about +${Math.max(1, Math.round(v * GOLD_PER_POINT))}/hr while equipped (more as it levels), paid when you check in`;
        // FARM passives (pastoral pets) — help the farm, not the boss. Shown when the pet is equipped as a farm companion.
        case "seedLuck": return `+${v}% seed luck on your farm while equipped — more seeds found and kept`;
        case "growSpeed": return `−${v}% crop grow time on your farm while equipped`;
        case "petXp": return `+${v}% pet XP from tending your farm while equipped`;
        case "angling": return `+${v} angling — your casts hook better fish`;
        case "reelStrength": return `+${v} reel strength — big fish are far less likely to break the line`;
        // ── THERE IS NO CEILING ON THIS ONE ANY MORE ────────────────────────────────────────────────────
        // ⚠️ THIS LINE USED TO END "(capped at +4 across your whole collection)" AND THAT WAS THE PROBLEM
        // BEING DESCRIBED RATHER THAN THE ANSWER TO IT. GrayKitsune, who owns four of the six seafaring
        // pets: "I obtained a Jellyfish which gives +4 Seafaring and pet stats still only say +4.. and I
        // also stayed at the same amount of total digs as I had before obtaining the pet." He filed that
        // as a bug, was told it was the cap working, said it again, was told again, and said it a third
        // time. Luke's call, in the end: "seafaring is capped but shouldn't be."
        //
        // So every sea pet counts now, and this sentence says so. See SYSTEM_PASSIVE_CAP for what a full
        // collection is actually worth, which is a great deal.
        case "seafaring": return `+${v} dig stamina on every voyage — that many more holes before you are done, and every seafaring pet you own adds its own`;
        // ── SYSTEM PERKS ─────────────────────────────────────────────────────────────────────────────────
        // Every one states the exact number and exactly what it changes. "+2 seed luck" tells a member nothing;
        // "1 harvest in 12 comes up double" tells them whether they want it.
        case "farm_yield": return `About 1 harvest in ${Math.max(2, Math.round(100 / v))} comes up DOUBLE while equipped (+${v}% double-harvest chance)`;
        case "farm_speed": return `Your crops finish ${v}% sooner while equipped — a 12h crop lands about ${Math.round(12 * v / 100 * 60)} min early`;
        case "farm_seed": return `+${v}% chance a harvest also drops a SEED while equipped`;
        case "angler_bite": return `+${v}% chance a cast hooks a rarer fish than it should have`;
        case "angler_size": return `Every fish you land measures +${v}% longer — counts for records and the log`;
        case "sea_dredge": return `+${v}% chance a dig turns up treasure instead of dirt`;
        case "sea_plunder": return `+${v}% gold from raids and the sea merchant`;
        case "kitchen_heat": return `+${v}% chance a cooked dish comes out one whole TIER better`;
        case "kitchen_larder": return `+${v}% chance a cook uses up NO ingredients at all`;
        case "kitchen_portion": return `+${v}% chance a cook makes a SECOND helping — the same dish twice`;
        case "kitchen_prep": return `+${v}% chance prepping an ingredient yields an extra one`;
        case "forge_spark": return `+${v}% chance an enhance at the Forge doesn't consume its parts`;
        case "forge_salvage": return `+${v}% parts from every salvage`;
        case "town_haggle": return `${v}% off everything the travelling merchant and the gold shop sell`;
        case "town_rally": return `+${v}% damage on town raids — the plaza skirmishes, not the weekly boss`;
        case "chest_luck": return `+${v}% chance any chest you open rolls on the NEXT rarity up`;
        // The celestial three, each naming its system out loud. None of them touches a chest.
        case "hoarder": return `At the rock face your worst swings still pay: the mine treats any run scoring `
            + `under ${v}% as ${v}%`;
        case "housefavour": return `Everything at the Counter costs ${v}% less, on top of whatever the floor's `
            + `own trophies already take off`;
        case "neverturns": return `+${Math.floor(v / 25)} sea raid${Math.floor(v / 25) === 1 ? "" : "s"} a day`;
        case "recipe_nose": return `+${v}% chance anything that can drop a recipe does`;
        // ── The eight designed in review. Each states the number AND what it buys you. ────────────────────
        case "green_thumb": return `+${v}% chance a trip to the Far Fields brings back a seed too`;
        case "pack_visit": return `Every expedition you collect also gives YOUR equipped pet ${v}% of that trip's pet XP`;
        // The pig is a ONCE-PER-DAY claim, not a spawn timer — so "1.5x as often" would be meaningless. At
        // 100 (the cap) it comes back every day; below that it's a chance. That IS the agreed 2x.
        case "truffle_hog": return v >= 100
            ? `The Loot Pig comes back for a SECOND visit every day`
            : `${v}% chance the Loot Pig comes back for a second visit the same day`;
        case "night_angler": return `+${v}% gold and XP from any cast made while the shop is closed`;
        case "second_wind": return `Your first cast recharge each day is FREE (normally ${100} gold)`;
        case "storm_sense": return `While it's actually raining over the shop, fish run +${v}% bigger and rarer`;
        case "following_sea": return `Your voyages finish ${v}% sooner — a 4h trip lands about ${Math.round(4 * v / 100 * 60)} min early`;
        case "beachcomber": { const n = Math.max(1, Math.round(v / 10)); return `+${n} extra buried find${n === 1 ? "" : "s"} scattered through every dig`; }
        default: return "";
    }
}

// The full equipped perk for a pet: name + mechanic + scaled value + human description.
export function petPerk(pet) {
    const def = PET_PERKS[pet.id] || { name: "Companion", key: pet.activeStat || "fortune" };
    // Capped here as well as in combinePetBonuses: a card that advertises 90% while the game pays 30% is a
    // worse bug than the uncapped value, because it looks deliberate.
    const value = capSystemPerk(def.key, petPerkValue(pet.rarity, def.key));
    const meta = PERK_META[def.key] || { icon: "🐾" };
    const desc = perkDesc(def.key, value, pet.level || 1) + (def.note ? `. ${def.note}` : "");
    return { name: def.name, key: def.key, icon: meta.icon, value, desc, note: def.note || null };
}

// ── WHAT THE SIGNATURE IS WORTH AT A GIVEN LEVEL ─────────────────────────────────────────────────────────────
// The one function anything OUTSIDE the engine should use to say what an equipped pet is doing. It exists
// because the level-up card was not using it: that card showed the pet's `activeStat` scaled by level — a
// number the game never applies, because combinePetBonuses uses the pet's authored PERK key and only falls
// back to activeStat when there is no perk. Kangaroo's activeStat is `might`, so the card cheerfully
// advertised "+24 Might" while the pet actually grants Plaza Kick, +8% damage on town raids.
//
// GrayKitsune spotted it: "is this a hidden active (not shown on pet panel), or a visual bug?" A visual bug —
// and the panel was the half that was right.
//
// Capped exactly the way the engine caps, because a card advertising 90% while the game pays 30% is worse
// than an uncapped number: it looks deliberate.
export function petPerkAt(pet, level) {
    if (!pet) return null;
    const perk = petPerk(pet);
    const mult = petActiveLevelMult(level);
    const at = Math.max(1, Number(level) || 1);
    const hi = PROC_CAP[perk.key];
    // ⚠️ NOT EVERY PERK VALUE IS A NUMBER, AND THIS ASSUMED THEY ALL WERE. `erupt` is authored as
    // { chance, mult } — the chance grows with the pet's level and the multiplier does not — so multiplying
    // the whole object by a level factor produced Number({...}) = NaN, the `|| 0` quietly turned that into 0,
    // and perkDesc then read .chance and .mult off the number zero. Every pet carrying it printed
    // "NaN% chance your strike erupts for ×undefined" on its card, on its owner's public profile and in the
    // level-up banner. GrayKitsune, on the Jellyfish.
    //
    // ascensionEffectView twenty lines below already knew this — "Erupt is the one perk whose value is an
    // object" — and scaled the CHANCE alone. This is the same rule, in the other place that needed it.
    // `scaled` stays a NUMBER because two callers do arithmetic on it; for a proc that number is the chance.
    if (perk.value && typeof perk.value === "object") {
        const chance = Math.min(hi ?? Infinity, (Number(perk.value.chance) || 0) * mult);
        return {
            ...perk, level: at, scaled: Math.round(chance * 1000) / 1000,
            desc: perkDesc(perk.key, { ...perk.value, chance }, at),
        };
    }
    const raw = (Number(perk.value) || 0) * mult;
    const capped = hi != null ? Math.min(hi, raw) : capSystemPerk(perk.key, raw);
    // ⚠️ AND THE SENTENCE HAS TO MOVE WITH THE NUMBER. `perk.desc` is built by petPerk() at the pet's BASE
    // value, so a card showing it at Lv5 printed the Lv1 wording — beside a label that reads "grows as it
    // levels". Harmless-looking on a percentage and outright wrong on an ability counted in whole units: the
    // Ammonite gives three sea raids at Lv5 and its card said one.
    // Regenerated from `capped` for the same reason ascensionEffectView generates rather than stores: the one
    // number the player is shown should be the number the engine is about to apply.
    const scaled = Math.round(capped * 10) / 10;
    return { ...perk, level: at, scaled, desc: perkDesc(perk.key, scaled, at) };
}

// ── WHAT A STONE WOULD DO TO THIS PET, IN WORDS ──────────────────────────────────────────────────────────────
// Generated, never typed. The enshrining panel has to show BOTH stones at their real numbers before an
// irreversible choice is made, and a hand-written line is a line that goes stale the first time a multiplier
// moves. So the sentence comes out of the same perkDesc() the pet's own card uses, fed the value the engine
// will actually apply.
export function ascensionEffectView(pet, stone) {
    if (!pet) return null;
    const eff = effectFor(pet.id, stone);
    const ownKey = (PET_PERKS[pet.id] || {}).key || pet.activeStat || "fortune";
    const key = eff.kind === "graft" ? eff.key : ownKey;
    const factor = eff.kind === "graft" ? (Number(eff.scale) || 1) : (Number(eff.mult) || 1);
    const raw = petPerkValue(pet.rarity, key);
    // Erupt is the one perk whose value is an object. Scaling it means scaling the CHANCE — multiplying the
    // damage multiplier as well would compound two numbers that were balanced separately.
    // Capped the way the ENGINE caps, not the way the old card did. A system perk goes through capSystemPerk, a
    // proc through PROC_CAP; anything left is an uncapped stat. Rounded to a tenth because an amplify of 2.2 on
    // a whole number produces things like "+6.6000000000000005/hr", which is a number nobody wrote.
    const round1 = (x) => Math.round(x * 10) / 10;
    // ⚠️ AND A SHARE IS NOT ROUNDED TO A TENTH. round1 exists because an amplify of 2.2 on a whole number
    // produces "+6.6000000000000005/hr"; applied to a PROC it rounds 0.14 to 0.1, which is ten percentage
    // points thrown away on a card whose whole job is the number. Every proc chance was being quoted in
    // multiples of ten per cent — the Jellyfish's 42% read as 40, the Wolf Pup's 14% as 10.
    const share = (x) => Math.round(x * 1000) / 1000;
    const procCap = PROC_CAP[key];
    // ──── AND THE LEVEL MULTIPLIER, WHICH THIS CARD HAS NEVER APPLIED ──────────────────
    // ⚠️ 203 OF 211 STONE CARDS UNDERSTATED WHAT THE ENGINE PAYS, nearly all of them by exactly 3.5x.
    // An enshrined ability is applied by combinePetBonuses at PET_ENSHRINED_LEVEL — `applyActive(pet,
    // PET_ENSHRINED_LEVEL, mult)` — and applyPerk multiplies by petActiveLevelMult(6) = 3.5 before capping.
    // This card multiplied the Lv1 base by the stone's factor and stopped, so the Bunny's Lightstone read
    // "+2.7 farm_seed" against an engine that pays 9.5, and the Lodestar's read "+22 Fortune" against 92.
    //
    // The direction is the merciful one — nobody was sold a number they did not get — but it is the same
    // class of fault as the overstatement this whole function was rewritten to fix, and on the same
    // irreversible screen: a member choosing a stone was comparing two numbers, both wrong, against a
    // ceiling that only one of them was anywhere near. Two stones that both look capped are not a choice.
    //
    // So the shapes below mirror applyPerk branch for branch rather than approximating it. first_hit is a
    // MULTIPLIER and grows as `1 + (v-1)*mult`; erupt scales its chance only; extra_strike is its own ladder
    // and reaches certainty at this level. Everything else is v * mult, capped where the engine caps.
    const lvl = petActiveLevelMult(PET_ENSHRINED_LEVEL);
    const gain = factor * lvl;
    const scaled = raw && typeof raw === "object"
        ? { ...raw, chance: share(Math.min(procCap ?? 1, raw.chance * gain)) }
        : key === "first_hit"
            ? round1(Math.min(PROC_CAP.first_hit, 1 + (raw - 1) * gain))
            : key === "extra_strike"
                ? round1(Math.min(1, (0.2 + 0.2 * (PET_ENSHRINED_LEVEL - 1)) * factor))
                // A proc ceiling of 1 or less means the value is a SHARE, so it keeps its thousandths.
                : (procCap != null && procCap <= 1)
                    ? share(Math.min(procCap, raw * gain))
                    : round1(procCap != null ? Math.min(procCap, raw * gain) : capSystemPerk(key, raw * gain));
    const meta = PERK_META[key] || { icon: "🐾" };
    return {
        stone,
        name: eff.name,
        kind: eff.kind,
        key,
        icon: meta.icon,
        // A grafted ability is a SECOND thing the pet learns; an amplified one is the thing it already did,
        // harder. Worth saying which, because it changes whether the pet's own card still tells the whole story.
        adds: eff.kind === "graft",
        // ── ⚠️ WHETHER A SECOND SOURCE OF THIS ABILITY DOES ANYTHING ────────────────────────────────
        // applyPerk resolves every proc with best(), so a second source REPLACES rather than adds — the
        // stronger one applies and the weaker is wasted. That is deliberate and is not changing here.
        //
        // What was wrong is that it was invisible at the only moment it matters. GrayKitsune enshrined a
        // Hydra with a Lightstone for "Another Head", which grafts extra_strike, while his Octopus
        // signature already WAS extra_strike: "The text doesnt mention cap 1 or I wouldn't have enshrined
        // Hydra, and probably would have raised a different pet entirely." A stone spent on an ability he
        // already had, with nothing on the panel to warn him.
        //
        // 49 graft effects across ten proc keys carry the same trap, so this is computed once from the
        // cap table rather than written into 49 notes that would drift apart within a season.
        stacks: !MAX_WINS_KEYS.has(key),
        value: scaled,
        // Enshrined, so the wording must not promise a leash it does not have — see perkDesc.
        desc: perkDesc(key, scaled, PET_ENSHRINED_LEVEL, { enshrined: true }),
        note: eff.note || null,
    };
}

/** Both stones for a pet, for the side-by-side panel. */
export const ascensionChoice = (pet) => ({ light: ascensionEffectView(pet, "light"), dark: ascensionEffectView(pet, "dark") });

// A handful of marquee pets carry a REAL-WORLD store perk (honor/staff-honored, like the charged-item
// rewards). Placeholder benefits — confirm the exact reward + policy with the owner before promoting.
export const PET_REAL_WORLD = {
    eternal_wolf: "Founder's Companion — show this pet in-store for 10% off one single purchase each month.",
    molten_phoenix: "Phoenix Patron — claim one free common booster pack each month, in-store.",
    bounty_hound: "On the Hunt — priority (front-of-line) on trade-in appraisals.",
};
export const petRealWorld = (pet) => PET_REAL_WORLD[pet?.id] || null;

// Combine a member's whole menagerie into combat/economy bonuses. PURE — feed it owned pet objects + the
// equipped pet. Passives (all owned) stack, each SCALED by that pet's level (levelByPet[id], default 1 →
// Lv1 ×1 … Lv5 ×5); the equipped pet adds its signature perk on top (procs are NOT level-scaled).
// The perk keys that belong to a SYSTEM rather than the boss fight. Kept as a set so combinePetBonuses can
// route them without a second list to forget to update.
// ── SYSTEM PASSIVES ───────────────────────────────────────────────────────────────────────────────────────
// Stats that belong to a system rather than the boss, carried by EVERY OWNED pet rather than the equipped one.
//
// These already existed in PET_PASSIVE_STAT, but combinePetBonuses' add() only writes combat/econ keys and
// silently dropped them — so the only place a pastoral pet's seedLuck was ever read was farmBonuses, which
// looks at featured_collectible alone. Sixteen pastoral pets in your collection did nothing; the one you had
// out did. That is an equipped bonus wearing the word "passive".
//
// Routed into the `system` bucket now, summed across the whole menagerie, so collecting actually pays.
export const SYSTEM_PASSIVE_STATS = new Set([
    "seedLuck", "growSpeed", "petXp",   // farm
    "angling", "reelStrength",          // fishing
    "seafaring",                        // sailing — dig stamina, UNCAPPED since 2026-09-10, see below
]);
// Ceilings on the OWNED total. A full collection at Lv5 with an aura lands near 29 on the farm stats today, so
// 30 keeps a complete menagerie at roughly its current best while stopping a future pet from pushing past it.
export const SYSTEM_PASSIVE_CAP = {
    seedLuck: 30, growSpeed: 30, petXp: 30, angling: 25, reelStrength: 25,
    // ── ⚠️ SEAFARING IS DELIBERATELY ABSENT, AND THAT IS A DECISION, NOT AN OMISSION ──────────────────
    // It was 4. GrayKitsune reported the +4 ceiling three times — "seafaring on pets is not working
    // correctly and seems capped at 4" — and was told, by me, in the bugs channel, that it was a
    // deliberate ceiling and not a fault. Luke: "seafaring is capped but shouldn't be." He is the one
    // who decides that, so the entry is gone and the sum is whatever the collection is worth.
    //
    // ⚠️ WHAT THAT IS WORTH, MEASURED, because the number is large and the next person to read this
    // should not have to find it out from a dig: six pets carry seafaring — tropical fish +1, squid +4,
    // jellyfish +4, octopus +6, sea serpent +6, kraken +9 — which is +30 for a complete set at level one
    // and +60 at level five, where the passive multiplier is x2. The base budget is 12 digs plus up to
    // +10 from the Excavation track, so a finished collection roughly QUADRUPLES a maxed captain's dig.
    //
    // If that turns out to be too much, this is the whole dial: put `seafaring: 25` back and it lines up
    // with angling and reelStrength. Nothing else needs touching — capSystemPerk and the menagerie
    // aura's Long Table multiplier both read this table and only this table.
};

export const SYSTEM_PERK_KEYS = new Set([
    "farm_yield", "farm_speed", "farm_seed",
    "angler_bite", "angler_size", "sea_dredge", "sea_plunder",
    "kitchen_heat", "kitchen_larder", "kitchen_portion", "kitchen_prep", "recipe_nose",
    "forge_spark", "forge_salvage",
    "town_haggle", "town_rally", "chest_luck",
    "hoarder", "housefavour", "neverturns",
    "green_thumb", "pack_visit", "truffle_hog",
    "night_angler", "second_wind", "storm_sense", "following_sea", "beachcomber",
]);

/**
 * `powers` is the member's ascension power set. Three of them change what a menagerie is worth, and this is
 * the one place that answer is computed:
 *   THE SECOND BOWL      the EQUIPPED pet's passive counts twice
 *   THE SHEPHERD'S CROOK an ENSHRINED pet's passive counts twice
 *   THE LONG TABLE       the menagerie ceiling is half again as high
 * All three are conditional — take the gear off and the pack is ordinary again.
 */
export function combinePetBonuses(ownedPets = [], equippedPet = null, levelByPet = {}, enshrined = [], powers = null, lingeringPet = null) {
    // `add()` drops anything not already a key here, so tenacity has to be seeded or the six pets
    // carrying it would read beautifully on the card and grant nothing.
    const stats = { might: 0, vitality: 0, crit_chance: 0, crit_power: 0, ferocity: 0, fortune: 0, tenacity: 0, pierce: 0, extra_strike: 0 };
    const economy = { xp_gain: 0, gold_find: 0 };
    const proc = {};
    // System perks land here rather than in stats/economy, which only know about combat. `add()` silently
    // drops anything it doesn't recognise, so without this bucket every farm/sea/kitchen/forge/town perk
    // would read beautifully on the pet card and do absolutely nothing.
    const system = {};
    const add = (k, v) => {
        if (k in economy) economy[k] += v;
        else if (k in stats) stats[k] += v;
    };
    // PASSIVE: every owned pet's small themed bonus, scaled only GENTLY by level (Lv5 ×2) — a broad menagerie
    // bonus, not the main driver. Top-rarity pets add a SECOND passive stat (dual affinity) and the best
    // MENAGERIE AURA among them amplifies the whole passive total.
    let aura = 0;
    for (const pet of ownedPets) {
        const p = petPassive(pet);
        // The hard ones pay wider — see petBroadPassives. Added at the same level scaling as the pet's own
        // passive, through the same `add()`, so nothing here can grant a stat the accumulator does not know.
        for (const extra of petBroadPassives(pet)) add(extra.stat, extra.value);
        // The Second Bowl and The Shepherd's Crook each double ONE pet's passive — the one you carry, and the
        // ones you have enshrined. A pet that is both counts twice, not four times: they are the same promise
        // about the same pet, so the larger of the two applies rather than the product.
        const isEquipped = equippedPet && pet.id === equippedPet.id;
        const isEnshrined = enshrined.some((e) => e?.petId === pet.id);
        const twice = (powers?.has?.("second_bowl") && isEquipped) || (powers?.has?.("shepherd_s_crook") && isEnshrined);
        const lm = petPassiveLevelMult(Math.max(1, Number(levelByPet[pet.id]) || 1)) * (twice ? 2 : 1);
        // System stats go to the `system` bucket; add() would drop them. Everything else is combat/econ.
        if (SYSTEM_PASSIVE_STATS.has(p.stat)) system[p.stat] = (system[p.stat] || 0) + p.value * lm;
        else add(p.stat, p.value * lm);
        const sp = petSpecialPassive(pet);
        if (sp) {
            if (sp.secondStat) add(sp.secondStat, sp.secondValue * lm);
            if (sp.aura > aura) aura = sp.aura;
        }
    }
    // ── THE LIGHTSTONE'S PACK AURA IS GONE ───────────────────────────────────────────────────────────────
    // It used to add √n × 12% here, capped at 50%. Measured against the biggest real collection in the Den
    // (thirteen pets) one Lightstone moved Might by half a point — it multiplied a passive total small enough
    // to round away, and only bit past twenty-five pets, which nobody owns. Invisible now and ungovernable
    // later. What a stone does is per pet and authored (pet-ascension-effects.js); the aura below is the
    // mythic menagerie aura only, which is what it always should have been.
    aura = Math.min(0.9, aura);
    // Menagerie aura amplifies the accumulated PASSIVE totals (applied before the equipped active is layered on).
    if (aura > 0) {
        for (const k of Object.keys(stats)) stats[k] = Math.round(stats[k] * (1 + aura));
        for (const k of Object.keys(economy)) economy[k] = Math.round(economy[k] * (1 + aura));
    }
    // ACTIVE: the equipped pet's signature perk, scaled by ITS level (Lv5 ×3) — the payoff for leveling one
    // pet. Proc magnitudes scale too (chances capped so they stay sane).
    // ── THE ACTIVE PERK ─────────────────────────────────────────────────────────────────────────────────
    // One function, applied to the equipped pet AND to every enshrined one, because an enshrined ability is
    // not a copy of the active — it IS the active, still running with the pet back in the box. Writing it
    // twice would have been the surest way to end up with two subtly different abilities under one name.
    //
    // `boost` is the stone's multiplier: 1 for the pet in your hands and for a Lightstone, 1.5 for a
    // Darkstone. Proc CHANCES stay capped after the boost — a 150% of a 60% cap is still a coin you can lose.
    // ── ONE ACTIVE PER PERK KEY, THE BEST ONE ────────────────────────────────────────────────────────────
    // The `best()` guard below only ever covered the PROC map, and stat perks went through add(), which sums.
    // So an enshrined pet that was also equipped paid its stat active TWICE — the exact double the promise
    // rules out, and invisible unless you measure it (scripts/check-enshrined-merge.mjs, which did).
    //
    // Actives are collected here first, keyed by perk, taking the highest, and applied once at the end. Two
    // different enshrined pets with the SAME perk also collapse to the better of the two, which is the same
    // rule and the one that stops a stack of enshrinements from multiplying.
    const activeBest = {};
    // ── ONE APPLIER, ANY ABILITY ─────────────────────────────────────────────────────────────────────────
    // This used to read the pet's own perk key off PET_PERKS and could apply nothing else. A Lightstone that
    // GRAFTS a second ability onto a pet (see pet-ascension-effects.js) needs to run an arbitrary key at that
    // pet's rarity — and it has to run down this exact path, not a parallel one, or a grafted ability would
    // skip the caps and the best-of merge and become the one effect in the game nobody had tested.
    const applyPerk = (key, rarity, level, boost = 1) => {
        const def = { key };
        const v = petPerkValue(rarity, def.key);
        const aMult = petActiveLevelMult(Math.max(1, Number(level) || 1)) * boost;
        const cap = (x, hi) => Math.min(hi, x);
        const best = (k, x) => { proc[k] = Math.max(proc[k] || 0, x); };
        if (def.key === "first_hit") best("firstHitMult", cap(1 + (v - 1) * aMult, PROC_CAP.first_hit));
        else if (def.key === "erupt") { best("eruptChance", cap(v.chance * aMult, PROC_CAP.erupt)); proc.eruptMult = Math.max(proc.eruptMult || 0, v.mult); }
        else if (def.key === "bleed") best("bleedChance", cap(v * aMult, PROC_CAP.bleed));
        else if (def.key === "bleed_leech") {
            best("bleedLeech", cap(v * aMult, PROC_CAP.bleed_leech));
            // ⚠️ AND ITS OWN TEETH. See the note on BLEED_LEECH_OWN — a share of nothing is a dead stone.
            best("bleedChance", cap(v * BLEED_LEECH_OWN * aMult, PROC_CAP.bleed));
        }
        else if (def.key === "chain_strike") best("chainChance", cap(v * aMult, PROC_CAP.chain_strike));
        else if (def.key === "execute") best("executePct", cap(v * aMult, PROC_CAP.execute));
        else if (def.key === "onslaught") best("onslaughtPct", cap(v * aMult, PROC_CAP.onslaught));
        else if (def.key === "first_blood") best("firstBloodPct", cap(v * aMult, PROC_CAP.first_blood));
        else if (def.key === "extra_strike") {
            // Extra strike is a CHANCE (rolled once/day), not a flat count — so leveling the pet always feels
            // like an upgrade: 20% at Lv1 → 100% at Lv5 (an extra strike every day). boss.js does the roll.
            const eqLevel = Math.max(1, Number(level) || 1);
            best("extraStrikeChance", Math.min(1, (0.2 + 0.2 * (eqLevel - 1)) * boost));
        } else if (SYSTEM_PERK_KEYS.has(def.key)) {
            system[def.key] = Math.max(system[def.key] || 0, capSystemPerk(def.key, v * aMult));
        } else if (SYSTEM_PASSIVE_STATS.has(def.key)) {
            // A GRAFTED passive stat. These are normally carried by every owned pet rather than granted by an
            // ability, so they never came down this path — and without this branch they would fall through to
            // activeBest and be silently dropped by add(), which only knows combat and economy keys. That is
            // the whole "declared but never read" failure in one line, so it is handled rather than avoided.
            system[def.key] = (system[def.key] || 0) + v * aMult;
        } else {
            activeBest[def.key] = Math.max(activeBest[def.key] || 0, v * aMult);
        }
    };
    const applyActive = (pet, level, boost = 1) =>
        applyPerk((PET_PERKS[pet.id] || {}).key || pet.activeStat || "fortune", pet.rarity, level, boost);

    // ACTIVE: the equipped pet's signature perk, scaled by ITS level (Lv5 ×3) — the payoff for leveling one
    // pet. Proc magnitudes scale too (chances capped so they stay sane).
    // ── THREE ASCENSION POWERS ON THE ONE PET YOU CARRY ──────────────────────────────────────────────────
    // The Beast's Share runs the ability at the strength of the level above — read straight off the level,
    // because petActiveLevelMult is the only thing that turns a level into a magnitude.
    //
    // The Second Sitting says the ability fires twice one time in three. An ability here is a STANDING VALUE,
    // not an event — this function is pure, and it drives the pet card and the boss sizing as well as the
    // damage — so a die rolled inside it would make the card flicker between reloads and make the nightly boss
    // maths unreproducible. "Twice, one time in three" is therefore spent where it is felt: a third again on
    // the magnitude, which is the same thing over any run of days and is stable to look at.
    if (equippedPet) {
        const lv = (levelByPet[equippedPet.id] || 1) + (powers?.has?.("beast_s_share") ? 1 : 0);
        applyActive(equippedPet, lv, powers?.has?.("second_sitting") ? 4 / 3 : 1);
    }
    // THE WHISTLE — the pet swapped out today, still working. Run at its own level and with no boost: it is
    // the same ability it had in the slot, not a better one, and best() collapses it against the current pet
    // if they happen to share a perk.
    if (lingeringPet) applyActive(lingeringPet, levelByPet[lingeringPet.id] || 1);

    // ── ENSHRINED ── the whole point of level 6. These run whether the pet is in your hands or in the box,
    // which is what stops the swapping. An enshrined pet that ALSO happens to be equipped is applied once,
    // not twice: `best()` takes the higher of the two rather than adding them, so carrying your own enshrined
    // pet around is neither a bonus nor a penalty — it simply stops mattering, which is the promise.
    //
    // ── AND THE STONE IS PER PET NOW ─────────────────────────────────────────────────────────────────────
    // Both stones KEEP the ability — that is what enshrining means, and it is true whichever rock you spend.
    // What differs is what happens on top, and it differs per pet: AMPLIFY runs the pet's own ability at a
    // multiplier chosen against that ability's own ceiling, GRAFT gives it a second one. A grafted ability is
    // applied through applyPerk at the pet's own rarity, so it is capped and merged like any other.
    for (const e of enshrined) {
        const pet = e?.pet;
        if (!pet) continue;
        const eff = effectFor(pet.id, e.stone);
        applyActive(pet, PET_ENSHRINED_LEVEL, eff?.kind === "amplify" ? (Number(eff.mult) || 1) : 1);
        if (eff?.kind === "graft" && eff.key) {
            applyPerk(eff.key, pet.rarity, PET_ENSHRINED_LEVEL, Number(eff.scale) || 1);
        }
    }
    // Applied ONCE, after every active has had its say. This is the line that makes "enshrined and equipped"
    // and "enshrined" the same number.
    for (const [k, v] of Object.entries(activeBest)) add(k, v);
    // Cap the OWNED totals. The aura above amplifies stats/economy but deliberately not these — a menagerie
    // aura multiplying a farm bonus that already stacks over sixteen pets compounds twice.
    // The Long Table raises the menagerie ceiling by half. The cap still exists — it is the thing being bought,
    // and removing it outright was cut in an earlier pass for exactly that reason.
    const capMult = powers?.has?.("long_table") ? 1.5 : 1;
    for (const k of Object.keys(system)) {
        if (SYSTEM_PASSIVE_CAP[k] != null) system[k] = Math.min(SYSTEM_PASSIVE_CAP[k] * capMult, system[k]);
    }
    return { stats, economy, proc, system };
}
