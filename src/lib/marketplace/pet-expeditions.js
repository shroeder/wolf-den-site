import "server-only";

import { db } from "@/lib/db";
import { collectibleById } from "@/lib/marketplace/collectibles.js";
import { PET_PERKS, PERK_META } from "@/lib/marketplace/pet-perks.js";
import { petLevelForXp, addPetXpById } from "@/lib/marketplace/pet-level.js";
import { getPetSpriteData, getPetSpriteLevelData, pickPetSpriteForLevel } from "@/lib/marketplace/pet-sprite.js";
import { RARITY_RANK } from "@/lib/marketplace/rarity.js";
import { SEEDS, grantSeedFromBand } from "@/lib/marketplace/farm-crops.js";
import { FISH } from "@/lib/marketplace/fishing.js";
import { addToPantry } from "@/lib/marketplace/cooking.js";
import { addParts } from "@/lib/marketplace/crafting.js";
import { partName } from "@/lib/marketplace/forge-parts.js";
import { addChests } from "@/lib/marketplace/chests.js";
import { awardXp } from "@/lib/marketplace/xp.js";
import { logCoin } from "@/lib/marketplace/coins.js";
import { mint } from "@/lib/marketplace/gold-rate.js";
import { trackActivity } from "@/lib/marketplace/activity.js";
import { bumpQuestProgress } from "@/lib/marketplace/quests.js";
import { hasPower } from "@/lib/marketplace/ascension-powers.js";
import { standIsPlaced } from "@/lib/marketplace/petting-stand.js";
import { getPetSystemPerk } from "@/lib/marketplace/pet-combat.js";

// ── PET EXPEDITIONS ──────────────────────────────────────────────────────────────────────────────────────────
// Luke: "the whole idea of having to log in and pet and rate people's farms is really annoying." Petting and
// rating were daily chores with their own budgets, recharges, whistles and tokens built on top. This replaces
// them: send a pet somewhere for 2, 8 or 24 hours, collect what it brings back whenever you next look.
//
// Every pet you own can go, not just the equipped one, so the collection finally does something besides sit
// in a list. Where a pet does best comes from its perk: a farm pet is at home in the fields, a sea pet on the
// coast, a forge or fighting pet in the old workings. Rarer and higher-level pets bring back more.
//
// Nothing here is daily. A trip waits, finished, until you collect it, so there is nothing to miss.

export const ZONES = {
    fields: {
        id: "fields", name: "The Far Fields",
        blurb: "Crops for the pantry and the odd seed.",
        suits: ["farm", "kitchen", "town"],
    },
    coast: {
        id: "coast", name: "Driftwood Coast",
        blurb: "Fish for the kitchen, washed up or caught.",
        suits: ["sea"],
    },
    mine: {
        id: "mine", name: "The Old Workings",
        blurb: "Forge parts dug out of the dark.",
        suits: ["forge", "econ", "proc", "stat", "strike"],
    },
};

// [hours, gold before mint, pet XP, loot units, player XP, seed chance (fields), chest odds]
// Pet XP is held well under what the equipped pet earns in a day (~710 for a dedicated player): three slots on
// overnight trips is about 780, spread across three pets rather than piled on one, so the long level ramp in
// pet-level.js stays a chase.
export const DURATIONS = {
    2: { hours: 2, label: "2 hours", gold: 60, petXp: 40, units: 2, xp: 10, seed: 0.15, chest: null },
    8: { hours: 8, label: "8 hours", gold: 180, petXp: 120, units: 5, xp: 25, seed: 0.4, chest: { chance: 0.15, tiers: { wooden: 80, iron: 20 } } },
    24: { hours: 24, label: "24 hours", gold: 400, petXp: 260, units: 10, xp: 50, seed: 0.8, chest: { chance: 0.4, tiers: { iron: 70, gold: 30 } } },
};

export const BASE_SLOTS = 3;
// A borrowed pet's owner: their pet gets this share of the trip's pet XP, and they get this cut of the gold.
const LEND_XP_SHARE = 0.5;
const LEND_GOLD_SHARE = 0.15;
// Being well suited to the place is worth half again.
const SUITED_MULT = 1.5;

const weightedPick = (weights) => {
    const entries = Object.entries(weights).filter(([, w]) => w > 0);
    const total = entries.reduce((s, [, w]) => s + w, 0);
    let r = Math.random() * total;
    for (const [k, w] of entries) { r -= w; if (r < 0) return k; }
    return entries[0][0];
};

/** The perk family a pet belongs to (farm, sea, forge, ...), read from its signature perk. */
export function petKind(petId) {
    const def = collectibleById(petId);
    const key = PET_PERKS[petId]?.key || def?.activeStat || "fortune";
    return PERK_META[key]?.kind || "stat";
}

/** Which zone this pet is at home in. Every family has one. */
export function homeZone(petId) {
    const kind = petKind(petId);
    return Object.values(ZONES).find((z) => z.suits.includes(kind))?.id || "mine";
}

/** How much a pet brings back, before the zone: rarity and level, and half again at home. */
export function petPower(petId, level, zone) {
    const rank = RARITY_RANK[collectibleById(petId)?.rarity || "common"] || 0;
    const base = 1 + 0.12 * rank + 0.08 * (Math.max(1, Number(level) || 1) - 1);
    return base * (homeZone(petId) === zone ? SUITED_MULT : 1);
}

async function slotCount(buyerId) {
    const [stand, gate] = await Promise.all([
        standIsPlaced(buyerId).catch(() => false),
        hasPower(buyerId, "open_gate").catch(() => false),
    ]);
    return BASE_SLOTS + (stand ? 1 : 0) + (gate ? 1 : 0);
}

// Other members' equipped pets, from members seen in the last three days. Twelve is plenty to pick from.
async function borrowable(buyerId) {
    const rows = await db.query(
        `SELECT b.id, COALESCE(b.display_name, b.alias, 'Member') AS name, b.alias, b.featured_collectible AS pet_id,
                COALESCE(l.xp, 0) AS xp
           FROM mkt_buyer b
           LEFT JOIN mkt_pet_level l ON l.buyer_id = b.id::text AND l.pet_id = b.featured_collectible
          WHERE b.id <> $1 AND b.alias IS NOT NULL AND b.featured_collectible IS NOT NULL
            AND b.last_seen_at > NOW() - INTERVAL '3 days'
          ORDER BY b.last_seen_at DESC NULLS LAST
          LIMIT 12`,
        [buyerId]).catch(() => []);
    return (rows || [])
        .filter((r) => collectibleById(r.pet_id))
        .map((r) => {
            const def = collectibleById(r.pet_id);
            return { ownerId: r.id, ownerName: r.name, petId: r.pet_id, name: def.name, rarity: def.rarity, level: petLevelForXp(r.xp, def.rarity) };
        });
}

// What a pet brings back on each trip: finds and gold, by the same formula claimExpeditions pays with (units and
// gold are fixed by pet power; only WHICH crops, fish or parts is rolled). Sent per pet so the card shows the
// number where the choice is made, and it moves when you change the place or the length.
function haulFor(petId, level) {
    const out = {};
    for (const z of Object.keys(ZONES)) {
        const power = petPower(petId, level, z);
        out[z] = {};
        for (const d of Object.values(DURATIONS)) {
            out[z][d.hours] = { finds: Math.max(1, Math.round(d.units * power)), gold: mint(Math.round(d.gold * power), "pet_expedition") };
        }
    }
    return out;
}

/** Everything the Expeditions screen shows: slots, trips out, pets at home, pets you could borrow. */
export async function getExpeditions(buyerId) {
    if (!buyerId) return null;
    const [trips, owned, slots, lendable, sprites, levelSprites] = await Promise.all([
        db.query(
            `SELECT e.id, e.pet_id, e.pet_owner_id, e.zone, e.hours, e.started_at, e.ends_at,
                    COALESCE(l.xp, 0) AS xp, COALESCE(o.display_name, o.alias, 'Member') AS owner_name
               FROM mkt_pet_expedition e
               LEFT JOIN mkt_pet_level l ON l.buyer_id = e.pet_owner_id::text AND l.pet_id = e.pet_id
               LEFT JOIN mkt_buyer o ON o.id = e.pet_owner_id
              WHERE e.buyer_id = $1 AND e.claimed_at IS NULL ORDER BY e.ends_at`,
            [buyerId]).catch(() => []),
        db.query(
            `SELECT u.ref AS pet_id, COALESCE(l.xp, 0) AS xp
               FROM mkt_cosmetic_unlock u
               LEFT JOIN mkt_pet_level l ON l.buyer_id = u.buyer_id::text AND l.pet_id = u.ref
              WHERE u.buyer_id = $1 AND u.category = 'pet'`,
            [buyerId]).catch(() => []),
        slotCount(buyerId),
        borrowable(buyerId),
        getPetSpriteData().catch(() => ({})),
        getPetSpriteLevelData().catch(() => ({})),
    ]);
    const spriteFor = (id, level) => pickPetSpriteForLevel(sprites[id], levelSprites[id], level)?.url || null;
    const now = Date.now();
    const out = (trips || []).map((t) => {
        const def = collectibleById(t.pet_id);
        const level = petLevelForXp(t.xp, def?.rarity || "common");
        const borrowed = String(t.pet_owner_id) !== String(buyerId);
        return {
            id: Number(t.id), petId: t.pet_id, name: def?.name || t.pet_id, rarity: def?.rarity || "common", level,
            sprite: spriteFor(t.pet_id, level), zone: t.zone, hours: Number(t.hours),
            startedAt: new Date(t.started_at).toISOString(), endsAt: new Date(t.ends_at).toISOString(),
            ready: new Date(t.ends_at).getTime() <= now,
            borrowedFrom: borrowed ? t.owner_name : null,
        };
    });
    const away = new Set(out.filter((t) => !t.borrowedFrom).map((t) => t.petId));
    const pets = (owned || [])
        .filter((r) => collectibleById(r.pet_id))
        .map((r) => {
            const def = collectibleById(r.pet_id);
            const level = petLevelForXp(r.xp, def.rarity);
            return { id: r.pet_id, name: def.name, rarity: def.rarity, level, sprite: spriteFor(r.pet_id, level), home: homeZone(r.pet_id), away: away.has(r.pet_id), haul: haulFor(r.pet_id, level) };
        })
        .sort((a, b) => (a.away - b.away) || (RARITY_RANK[b.rarity] || 0) - (RARITY_RANK[a.rarity] || 0) || b.level - a.level);
    const borrowOut = out.some((t) => t.borrowedFrom);
    return {
        slots, used: out.length,
        zones: Object.values(ZONES).map(({ id, name, blurb }) => ({ id, name, blurb })),
        durations: Object.values(DURATIONS).map((d) => ({ hours: d.hours, label: d.label, chest: d.chest ? Math.round(d.chest.chance * 100) : 0 })),
        trips: out, pets,
        borrowOut,
        borrowable: lendable.map((b) => ({ ...b, sprite: spriteFor(b.petId, b.level), home: homeZone(b.petId), haul: haulFor(b.petId, b.level) })),
    };
}

/** Send one of your pets, or one borrowed from another member, out on a trip. */
export async function sendExpedition(buyerId, { petId, zone, hours, ownerId = null }) {
    if (!buyerId || !petId) return { ok: false, error: "bad_request" };
    if (!ZONES[zone]) return { ok: false, error: "bad_zone" };
    const dur = DURATIONS[Number(hours)];
    if (!dur) return { ok: false, error: "bad_duration" };
    const owner = ownerId && String(ownerId) !== String(buyerId) ? String(ownerId) : String(buyerId);
    const borrowing = owner !== String(buyerId);
    if (borrowing) {
        // Only the pet that member has equipped right now — the same list the screen offers.
        const lender = await db.queryOne(
            `SELECT featured_collectible FROM mkt_buyer WHERE id = $1 AND alias IS NOT NULL`, [owner]).catch(() => null);
        if (!lender || lender.featured_collectible !== petId) return { ok: false, error: "not_lendable" };
    } else {
        const has = await db.queryOne(
            `SELECT 1 AS ok FROM mkt_cosmetic_unlock WHERE buyer_id = $1 AND category = 'pet' AND ref = $2`, [buyerId, petId]).catch(() => null);
        if (!has) return { ok: false, error: "not_owned" };
    }
    const [open, slots] = await Promise.all([
        db.query(`SELECT pet_owner_id FROM mkt_pet_expedition WHERE buyer_id = $1 AND claimed_at IS NULL`, [buyerId]).catch(() => []),
        slotCount(buyerId),
    ]);
    if ((open || []).length >= slots) return { ok: false, error: "no_slot" };
    if (borrowing && (open || []).some((r) => String(r.pet_owner_id) !== String(buyerId))) return { ok: false, error: "one_borrow" };
    const row = await db.queryOne(
        `INSERT INTO mkt_pet_expedition (buyer_id, pet_id, pet_owner_id, zone, hours, ends_at)
         VALUES ($1, $2, $3, $4, $5::smallint, NOW() + make_interval(hours => $6::int))
         ON CONFLICT DO NOTHING RETURNING id`,
        // Hours passed twice on purpose: one parameter used as both a smallint and an int makes Postgres refuse
        // the statement ("inconsistent types deduced for parameter"), and the catch would read it as already_out.
        [buyerId, petId, owner, zone, dur.hours, dur.hours]).catch(() => null);
    if (!row) return { ok: false, error: "already_out" };
    await trackActivity(buyerId, "expedition_send", { petId, zone, hours: dur.hours, borrowed: borrowing || undefined }).catch(() => {});
    await bumpQuestProgress(buyerId, "expedition_send", 1).catch(() => {});
    if (borrowing) {
        await trackActivity(buyerId, "expedition_borrow", { petId, owner }).catch(() => {});
        await bumpQuestProgress(buyerId, "expedition_borrow", 1).catch(() => {});
    }
    return { ok: true, ...(await getExpeditions(buyerId)) };
}

// Roll what one finished trip brings back, and pay it. Returns the loot as shown to the player.
async function payTrip(buyerId, trip) {
    const dur = DURATIONS[Number(trip.hours)] || DURATIONS[2];
    const def = collectibleById(trip.pet_id);
    const levelRow = await db.queryOne(
        `SELECT xp FROM mkt_pet_level WHERE buyer_id = $1::text AND pet_id = $2`, [String(trip.pet_owner_id), trip.pet_id]).catch(() => null);
    const level = petLevelForXp(levelRow?.xp || 0, def?.rarity || "common");
    const power = petPower(trip.pet_id, level, trip.zone);
    const suited = homeZone(trip.pet_id) === trip.zone;
    const units = Math.max(1, Math.round(dur.units * power));
    const loot = { zone: trip.zone, suited, items: [], gold: 0, petXp: 0, seed: null, chest: null };

    if (trip.zone === "fields") {
        const bases = Object.keys(SEEDS);
        const weights = suited ? { common: 60, rare: 30, epic: 10 } : { common: 72, rare: 24, epic: 4 };
        const got = {};
        for (let i = 0; i < units; i += 1) {
            const rarity = weightedPick(weights);
            const pool = bases.filter((id) => SEEDS[id].rarity === rarity);
            const id = pool.length ? pool[Math.floor(Math.random() * pool.length)] : "wheat";
            got[id] = (got[id] || 0) + 1;
        }
        for (const [id, qty] of Object.entries(got)) {
            await addToPantry(buyerId, "crop", id, qty).catch(() => {});
            loot.items.push({ kind: "crop", ref: id, name: SEEDS[id].name, rarity: SEEDS[id].rarity, qty });
        }
        // Broody Hen and friends: the seed perk now lives here, since rating is gone.
        const thumb = await getPetSystemPerk(buyerId, "green_thumb").catch(() => 0);
        const seedChance = Math.min(0.95, dur.seed * (suited ? 1.25 : 1) + (Number(thumb) || 0) / 100);
        if (Math.random() < seedChance) loot.seed = await grantSeedFromBand(buyerId, { common: 70, rare: 25, epic: 5 }).catch(() => null);
    } else if (trip.zone === "coast") {
        const weights = suited ? { common: 60, rare: 30, epic: 10 } : { common: 75, rare: 22, epic: 3 };
        const got = {};
        for (let i = 0; i < units; i += 1) {
            const rarity = weightedPick(weights);
            const pool = FISH.filter((f) => f.rarity === rarity);
            const f = pool.length ? pool[Math.floor(Math.random() * pool.length)] : FISH[0];
            got[f.id] = (got[f.id] || 0) + 1;
        }
        for (const [id, qty] of Object.entries(got)) {
            const f = FISH.find((x) => x.id === id);
            await addToPantry(buyerId, "fish", id, qty).catch(() => {});
            loot.items.push({ kind: "fish", ref: id, name: f?.name || id, rarity: f?.rarity || "common", qty, sprite: `/images/fish/${id}.png` });
        }
    } else {
        const weights = suited ? { 1: 50, 2: 35, 3: 15 } : { 1: 65, 2: 28, 3: 7 };
        const got = {};
        for (let i = 0; i < units; i += 1) { const t = weightedPick(weights); got[t] = (got[t] || 0) + 1; }
        for (const [tier, qty] of Object.entries(got)) {
            await addParts(buyerId, Number(tier), qty).catch(() => {});
            loot.items.push({ kind: "part", ref: Number(tier), name: partName(Number(tier)), qty });
        }
    }

    // Gold, through mint like every faucet. A lender's cut is minted separately, on top.
    const gold = mint(Math.round(dur.gold * power), "pet_expedition");
    if (gold > 0) {
        const paid = await db.queryOne(`UPDATE mkt_buyer SET gold = gold + $2, updated_at = NOW() WHERE id = $1 RETURNING gold`, [buyerId, gold]).catch(() => null);
        if (paid) await logCoin(buyerId, gold, "pet_expedition", { balanceAfter: paid.gold, meta: { trip: Number(trip.id) } }).catch(() => {});
        loot.gold = gold;
        loot.goldAfter = paid ? Number(paid.gold) : null;
    }

    if (dur.chest && Math.random() < dur.chest.chance) {
        const tier = weightedPick(dur.chest.tiers);
        await addChests(buyerId, { [tier]: 1 }, { source: "pet_expedition" }).catch(() => {});
        loot.chest = tier;
    }

    // The pet's XP. Borrowed: the owner's pet earns its share, on the owner's account.
    const borrowed = String(trip.pet_owner_id) !== String(buyerId);
    const petXp = Math.round(dur.petXp * (borrowed ? LEND_XP_SHARE : 1));
    const lvl = await addPetXpById(String(trip.pet_owner_id), trip.pet_id, petXp).catch(() => null);
    loot.petXp = petXp;
    loot.leveled = Boolean(lvl?.leveled);
    loot.level = lvl?.level || level;
    if (borrowed) {
        const cut = mint(Math.round(dur.gold * power * LEND_GOLD_SHARE), "pet_expedition");
        if (cut > 0) {
            const p = await db.queryOne(`UPDATE mkt_buyer SET gold = gold + $2, updated_at = NOW() WHERE id = $1 RETURNING gold`, [trip.pet_owner_id, cut]).catch(() => null);
            if (p) await logCoin(String(trip.pet_owner_id), cut, "pet_expedition_lend", { balanceAfter: p.gold, meta: { trip: Number(trip.id), borrower: buyerId } }).catch(() => {});
        }
        await trackActivity(String(trip.pet_owner_id), "pet_lent", { petId: trip.pet_id, borrower: buyerId, gold: cut }).catch(() => {});
    }

    // Spring Lamb and friends: the equipped pet takes a share of what expeditions earn, now there is no
    // visiting XP for it to share in.
    const pack = Number(await getPetSystemPerk(buyerId, "pack_visit").catch(() => 0)) || 0;
    if (pack > 0) {
        const eq = await db.queryOne(`SELECT featured_collectible FROM mkt_buyer WHERE id = $1`, [buyerId]).catch(() => null);
        if (eq?.featured_collectible && eq.featured_collectible !== trip.pet_id) {
            await addPetXpById(buyerId, eq.featured_collectible, Math.round(dur.petXp * pack / 100)).catch(() => {});
        }
    }

    await awardXp(buyerId, "pet_expedition", { points: dur.xp, gold: 0 }).catch(() => {});
    await trackActivity(buyerId, "expedition_claim", { petId: trip.pet_id, zone: trip.zone, hours: Number(trip.hours), gold, borrowed: borrowed || undefined }).catch(() => {});
    await bumpQuestProgress(buyerId, "expedition_claim", 1).catch(() => {});
    return { id: Number(trip.id), petId: trip.pet_id, name: def?.name || trip.pet_id, ...loot };
}

/** Collect every finished trip (or one, by id). Each trip is claimed atomically, so a double tap pays once. */
export async function claimExpeditions(buyerId, id = null) {
    if (!buyerId) return { ok: false, error: "bad_request" };
    const claimed = await db.query(
        `UPDATE mkt_pet_expedition SET claimed_at = NOW()
          WHERE buyer_id = $1 AND claimed_at IS NULL AND ends_at <= NOW() ${id ? "AND id = $2" : ""}
          RETURNING id, pet_id, pet_owner_id, zone, hours`,
        id ? [buyerId, Number(id)] : [buyerId]).catch(() => []);
    if (!(claimed || []).length) return { ok: false, error: "nothing_ready" };
    const results = [];
    for (const t of claimed) {
        const r = await payTrip(buyerId, t).catch(() => null);
        if (r) {
            results.push(r);
            await db.query(`UPDATE mkt_pet_expedition SET loot = $2::jsonb WHERE id = $1`, [t.id, JSON.stringify(r)]).catch(() => {});
        }
    }
    const goldAfter = [...results].reverse().find((r) => r.goldAfter != null)?.goldAfter ?? null;
    return { ok: true, results, goldAfter, ...(await getExpeditions(buyerId)) };
}

/** Bring a pet home early. Nothing is paid: it did not get there. */
export async function recallExpedition(buyerId, id) {
    if (!buyerId || !id) return { ok: false, error: "bad_request" };
    const row = await db.queryOne(
        `DELETE FROM mkt_pet_expedition WHERE buyer_id = $1 AND id = $2 AND claimed_at IS NULL AND ends_at > NOW() RETURNING id`,
        [buyerId, Number(id)]).catch(() => null);
    if (!row) return { ok: false, error: "not_found" };
    return { ok: true, ...(await getExpeditions(buyerId)) };
}

/** For a nav badge or a farm nudge: how many trips are back and waiting. One query. */
export async function expeditionsReady(buyerId) {
    if (!buyerId) return 0;
    const r = await db.queryOne(
        `SELECT COUNT(*)::int AS n FROM mkt_pet_expedition WHERE buyer_id = $1 AND claimed_at IS NULL AND ends_at <= NOW()`,
        [buyerId]).catch(() => null);
    return Number(r?.n) || 0;
}
