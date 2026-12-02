import "server-only";

import { db } from "@/lib/db";
import { SEEDS, seedById } from "@/lib/marketplace/farm-crops.js";
import { spendFromPantry, addToPantry } from "@/lib/marketplace/cooking.js";
import { awardXp } from "@/lib/marketplace/xp.js";
import { logCoin } from "@/lib/marketplace/coins.js";
import { addChests } from "@/lib/marketplace/chests.js";
import { mint } from "@/lib/marketplace/gold-rate.js";
import { trackActivity } from "@/lib/marketplace/activity.js";
import { storeDay } from "@/lib/marketplace/store-day.js";

// ── TOWN ORDERS ──────────────────────────────────────────────────────────────────────────────────────────────
// Luke wanted farming to have depth past "tap it when it's ready". Crops had no use on the farm itself, so the
// only planning a farmer ever did was which seed pays best. Three orders a day — small, medium, large — ask for
// specific crops from the pantry, so it pays to plant for the board.
//
// Built from crops this member has actually grown (any pantry row, empty or not), so nobody is asked for Star
// Fruit before they have ever seen one. Written to mkt_farm_order the first time the board is read each store
// day, so the request cannot change under you, and delivery checks the stored row rather than re-deriving it.
//
// Base crops only: a hybrid order would mostly be unfillable, and hybrids have their own chase.

const RANK = { common: 0, rare: 1, epic: 2, legendary: 3, mythic: 4 };
// How many of a crop one line asks for, by rarity. A day's ordinary farming fills them.
const LINE_QTY = { common: 6, rare: 4, epic: 3, legendary: 2, mythic: 1 };
// [label, lines, gold multiple of the crops' base sell, chest]. Gold goes through mint() like every faucet.
// Measured against today's 24 active farmers: roughly 600 gold per member per day if all three are filled.
const SIZES = [
    { label: "Small order", lines: 1, mult: 1.0, chest: "wooden", qtyMult: 1 },
    { label: "Medium order", lines: 2, mult: 1.2, chest: "iron", qtyMult: 1 },
    { label: "Large order", lines: 2, mult: 1.5, chest: "gold", qtyMult: 1.5 },
];
// The people placing the orders. Flavour only: one per slot, picked by the day.
const CUSTOMERS = [
    ["the Tavern cook", "the Baker", "a hungry traveller"],
    ["the Festival Stage", "the General Store", "the Docks crew"],
    ["the Mayor's banquet", "the Harvest Guild", "a visiting merchant"],
];

// Small deterministic PRNG so the board for (member, day) is stable even if two reads race the insert.
function seeded(str) {
    let h = 2166136261;
    for (let i = 0; i < str.length; i += 1) { h ^= str.charCodeAt(i); h = Math.imul(h, 16777619); }
    return () => { h = Math.imul(h ^ (h >>> 15), 2246822507); h = Math.imul(h ^ (h >>> 13), 3266489909); h ^= h >>> 16; return (h >>> 0) / 4294967296; };
}

export function buildOrders(buyerId, day, known) {
    const rand = seeded(`${buyerId}:${day}`);
    const pool = (known.length ? known : ["wheat", "carrot", "potato"])
        .filter((id) => SEEDS[id])
        .sort((a, b) => RANK[SEEDS[a].rarity] - RANK[SEEDS[b].rarity]);
    const pick = (arr) => arr[Math.floor(rand() * arr.length)];
    const third = Math.max(1, Math.ceil(pool.length / 3));
    const low = pool.slice(0, third);
    const mid = pool.slice(Math.max(0, third - 1), Math.max(third + 1, pool.length - third + 1));
    const high = pool.slice(-third);
    // Small: an easy crop. Medium: one easy, one from the middle. Large: leads with one of your best crops.
    const bands = [[low], [low, mid], [high, mid]];
    return SIZES.map((size, slot) => {
        const lines = [];
        for (let i = 0; i < size.lines; i += 1) {
            const band = bands[slot][Math.min(i, bands[slot].length - 1)];
            let crop = pick(band);
            if (lines.some((l) => l.crop === crop)) crop = pick(pool.filter((c) => !lines.some((l) => l.crop === c))) || crop;
            if (lines.some((l) => l.crop === crop)) continue;
            lines.push({ crop, qty: Math.max(1, Math.round(LINE_QTY[SEEDS[crop].rarity] * size.qtyMult)) });
        }
        const base = lines.reduce((s, l) => s + SEEDS[l.crop].sell * l.qty, 0);
        const xp = Math.round(lines.reduce((s, l) => s + SEEDS[l.crop].xp * l.qty, 0) * 0.5);
        return { slot, items: lines, reward: { gold: mint(Math.round(base * size.mult), "farm_order"), xp, chest: size.chest } };
    });
}

async function ensureOrders(buyerId, day) {
    const have = await db.query(
        `SELECT slot, items, reward, delivered_at FROM mkt_farm_order WHERE buyer_id = $1 AND day = $2 ORDER BY slot`,
        [buyerId, day]).catch(() => []);
    if ((have || []).length >= SIZES.length) return have;
    const knownRows = await db.query(`SELECT ref FROM mkt_pantry WHERE buyer_id = $1 AND kind = 'crop'`, [buyerId]).catch(() => []);
    const built = buildOrders(buyerId, day, (knownRows || []).map((r) => r.ref));
    for (const o of built) {
        await db.query(
            `INSERT INTO mkt_farm_order (buyer_id, day, slot, items, reward) VALUES ($1, $2, $3, $4::jsonb, $5::jsonb)
             ON CONFLICT (buyer_id, day, slot) DO NOTHING`,
            [buyerId, day, o.slot, JSON.stringify(o.items), JSON.stringify(o.reward)]).catch(() => {});
    }
    return db.query(
        `SELECT slot, items, reward, delivered_at FROM mkt_farm_order WHERE buyer_id = $1 AND day = $2 ORDER BY slot`,
        [buyerId, day]).catch(() => []);
}

/** Today's board: three orders, what each needs, what you have of it, and what it pays. */
export async function getFarmOrders(buyerId) {
    if (!buyerId) return null;
    const { dayKey, resetInSecs } = storeDay();
    const [rows, pantry, art] = await Promise.all([
        ensureOrders(buyerId, dayKey),
        db.query(`SELECT ref, qty FROM mkt_pantry WHERE buyer_id = $1 AND kind = 'crop'`, [buyerId]).catch(() => []),
        db.query(`SELECT art_key, url FROM mkt_town_art WHERE art_key LIKE 'crop_%_ripe'`).catch(() => []),
    ]);
    const held = Object.fromEntries((pantry || []).map((r) => [r.ref, Number(r.qty) || 0]));
    const sprite = Object.fromEntries((art || []).map((r) => [String(r.art_key).replace(/^crop_/, "").replace(/_ripe$/, ""), r.url]));
    const names = seeded(`${buyerId}:${dayKey}:who`);
    const orders = (rows || []).map((r) => {
        const items = (r.items || []).map((l) => ({
            crop: l.crop, qty: l.qty, have: held[l.crop] || 0,
            name: seedById(l.crop)?.name || l.crop, rarity: seedById(l.crop)?.rarity || "common", sprite: sprite[l.crop] || null,
        }));
        const who = CUSTOMERS[r.slot] || CUSTOMERS[0];
        return {
            slot: r.slot, label: SIZES[r.slot]?.label || "Order", customer: who[Math.floor(names() * who.length)],
            items, reward: r.reward, delivered: Boolean(r.delivered_at),
            ready: !r.delivered_at && items.every((i) => i.have >= i.qty),
        };
    });
    return { orders, resetInSecs };
}

/** Hand over one order's crops from the pantry and collect its reward. All-or-nothing. */
export async function deliverFarmOrder(buyerId, slot) {
    if (!buyerId) return { ok: false, error: "bad_request" };
    const { dayKey } = storeDay();
    const row = await db.queryOne(
        `SELECT items, reward, delivered_at FROM mkt_farm_order WHERE buyer_id = $1 AND day = $2 AND slot = $3`,
        [buyerId, dayKey, Number(slot)]).catch(() => null);
    if (!row) return { ok: false, error: "no_order" };
    if (row.delivered_at) return { ok: false, error: "already_delivered" };
    // Take every line, or put back what was taken and stop.
    const taken = [];
    for (const l of row.items || []) {
        if (await spendFromPantry(buyerId, "crop", l.crop, l.qty)) taken.push(l);
        else {
            for (const t of taken) await addToPantry(buyerId, "crop", t.crop, t.qty);
            return { ok: false, error: "missing_crops" };
        }
    }
    // Claim it atomically — a double tap that got past the read above still pays once.
    const claimed = await db.queryOne(
        `UPDATE mkt_farm_order SET delivered_at = NOW() WHERE buyer_id = $1 AND day = $2 AND slot = $3 AND delivered_at IS NULL RETURNING slot`,
        [buyerId, dayKey, Number(slot)]).catch(() => null);
    if (!claimed) {
        for (const t of taken) await addToPantry(buyerId, "crop", t.crop, t.qty);
        return { ok: false, error: "already_delivered" };
    }
    const reward = row.reward || {};
    const gold = Number(reward.gold) || 0;
    const paid = gold > 0
        ? await db.queryOne(`UPDATE mkt_buyer SET gold = gold + $2, updated_at = NOW() WHERE id = $1 RETURNING gold`, [buyerId, gold]).catch(() => null)
        : null;
    if (paid) await logCoin(buyerId, gold, "farm_order", { balanceAfter: paid.gold, meta: { slot: Number(slot) } }).catch(() => {});
    if (reward.xp > 0) await awardXp(buyerId, "farm_order", { points: reward.xp, gold: 0 }).catch(() => {});
    if (reward.chest) await addChests(buyerId, { [reward.chest]: 1 }, { source: "farm_order" }).catch(() => {});
    await trackActivity(buyerId, "farm_order", { slot: Number(slot), gold, chest: reward.chest || null }).catch(() => {});
    return { ok: true, slot: Number(slot), reward, goldAfter: paid ? Number(paid.gold) : null, ...(await getFarmOrders(buyerId)) };
}
