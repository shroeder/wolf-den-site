import "server-only";

import { db } from "@/lib/db";
import { SEEDS } from "@/lib/marketplace/farm-crops.js";
import { fishById } from "@/lib/marketplace/fishing.js";
import { ORE_TIERS, oreArt, SMELT_BASE_COST } from "@/lib/marketplace/mining.js";
import { partName, partSprite } from "@/lib/marketplace/forge-parts.js";
import { cookingSprites, spendFromPantry, addToPantry } from "@/lib/marketplace/cooking.js";
import { bankToProject, projectSummary } from "@/lib/marketplace/town-projects.js";
import { logCoin } from "@/lib/marketplace/coins.js";
import { addChests } from "@/lib/marketplace/chests.js";
import { mint } from "@/lib/marketplace/gold-rate.js";
import { grantEventBadge } from "@/lib/marketplace/badges.js";
import { postSystemChat } from "@/lib/marketplace/system-chat.js";
import { trackActivity } from "@/lib/marketplace/activity.js";
import { storeDay } from "@/lib/marketplace/store-day.js";
import { getChestArt } from "@/lib/marketplace/chest-art.js";

// ── TOWN COMMISSIONS ─────────────────────────────────────────────────────────────────────────────────────────
// Town projects were a gold pot. Nineteen members a week claimed the Wishing Well and three put anything in,
// because a gift of gold into a shared total is not something you feel. So each week the town posts three
// commissions for GOODS — crops, fish, ore, forge parts — the things every other screen already makes.
//
//   · You are paid for what you hand over, at the good's base value, so giving is never a loss.
//   · No one member can fill one alone (CAP_SHARE), so a filled commission is the town's, not one hoarder's.
//   · When it fills, its project gets a real chunk of its next level, and everyone who helped gets a chest —
//     the biggest giver a better one.
//
// The week is the store week (Monday, America/Chicago). Rows are written the first time anyone reads the week,
// so the asks cannot shift under people mid-week.

const SLOTS = 3;
const CAP_SHARE = 4;            // nobody may give more than 1/4 of a commission
const WORTH_FRAC = 0.35;        // a filled commission banks 35% of its project's next level
const HELPER_CHEST = "iron";
const TOP_CHEST = "gold";

// What each family asks for, and how many. Sized against the Den's own stock and weekly output (Dec 2026):
// a few days of ordinary play across four or five members fills one.
const FAMILIES = {
    crop: {
        projects: ["greenhouse", "well", "prosperity"],
        pool: [["wheat", 400], ["carrot", 400], ["potato", 400], ["strawberry", 250], ["corn", 250], ["grape", 150], ["pumpkin", 150]],
    },
    fish: {
        projects: ["tavern", "well", "prosperity"],
        pool: ["fish_mackerel", "fish_herring", "fish_squid", "fish_perch", "fish_sardine", "fish_smelt", "fish_snapper",
            "fish_eel", "fish_shrimp", "fish_seabass", "fish_lobster", "fish_octopus"].map((id) => [id, 120]),
    },
    ore: {
        projects: ["garrison", "market", "prosperity"],
        pool: [["1", 300], ["2", 150], ["3", 100]],
    },
    part: {
        projects: ["market", "garrison", "prosperity"],
        pool: [["1", 500], ["2", 400], ["3", 300]],
    },
};

function seeded(str) {
    let h = 2166136261;
    for (let i = 0; i < str.length; i += 1) { h ^= str.charCodeAt(i); h = Math.imul(h, 16777619); }
    return () => { h = Math.imul(h ^ (h >>> 15), 2246822507); h = Math.imul(h ^ (h >>> 13), 3266489909); h ^= h >>> 16; return (h >>> 0) / 4294967296; };
}

/** The store week's Monday, as YYYY-MM-DD, and seconds until the next one. */
export function storeWeek(now = new Date()) {
    const { dayKey, resetInSecs } = storeDay(now);
    const d = new Date(`${dayKey}T00:00:00Z`);
    const back = (d.getUTCDay() + 6) % 7;
    const monday = new Date(d.getTime() - back * 86400000).toISOString().slice(0, 10);
    return { week: monday, endsInSecs: resetInSecs + (6 - back) * 86400 };
}

/** Gold one unit is worth: the same base value the rest of the game pays for it. */
function unitValue(kind, ref) {
    if (kind === "crop") return SEEDS[ref]?.sell || 0;
    if (kind === "fish") return fishById(ref)?.gold || 0;
    if (kind === "ore") return ORE_TIERS[Number(ref)]?.gold || 0;
    if (kind === "part") return (ORE_TIERS[Number(ref)]?.gold || 0) * SMELT_BASE_COST;
    return 0;
}

/** What one unit actually pays a giver, after the gold mint rate. */
const payPerUnit = (kind, ref) => mint(unitValue(kind, ref), "town_commission");

function goodMeta(kind, ref, sprites = {}) {
    if (kind === "crop") return { name: SEEDS[ref]?.name || ref, sprite: sprites[`crop:${ref}`] || null };
    if (kind === "fish") return { name: fishById(ref)?.name || ref, sprite: `/images/fish/${ref}.png` };
    if (kind === "ore") return { name: ORE_TIERS[Number(ref)]?.ore || "Ore", sprite: oreArt(Number(ref)) };
    return { name: partName(Number(ref)), sprite: partSprite(Number(ref)) };
}

// ── STOCK: how much of a good a member holds, and taking/returning it ────────────────────────────────────────
async function heldOf(buyerId, kind, ref) {
    if (kind === "crop" || kind === "fish") {
        const r = await db.queryOne(`SELECT qty FROM mkt_pantry WHERE buyer_id = $1 AND kind = $2 AND ref = $3`, [buyerId, kind, ref]).catch(() => null);
        return Number(r?.qty) || 0;
    }
    if (kind === "ore") {
        const r = await db.queryOne(`SELECT qty FROM mkt_ore WHERE buyer_id = $1 AND tier = $2`, [buyerId, Number(ref)]).catch(() => null);
        return Number(r?.qty) || 0;
    }
    const r = await db.queryOne(`SELECT count FROM mkt_salvage_part WHERE buyer_id = $1 AND tier = $2`, [buyerId, Number(ref)]).catch(() => null);
    return Number(r?.count) || 0;
}

// Conditional on the stock being there, so two taps cannot both spend the last of it.
async function takeGood(buyerId, kind, ref, n) {
    if (kind === "crop" || kind === "fish") return spendFromPantry(buyerId, kind, ref, n);
    if (kind === "ore") {
        return Boolean(await db.queryOne(`UPDATE mkt_ore SET qty = qty - $3 WHERE buyer_id = $1 AND tier = $2 AND qty >= $3 RETURNING qty`, [buyerId, Number(ref), n]).catch(() => null));
    }
    return Boolean(await db.queryOne(`UPDATE mkt_salvage_part SET count = count - $3 WHERE buyer_id = $1 AND tier = $2 AND count >= $3 RETURNING count`, [buyerId, Number(ref), n]).catch(() => null));
}

async function returnGood(buyerId, kind, ref, n) {
    if (kind === "crop" || kind === "fish") return addToPantry(buyerId, kind, ref, n);
    if (kind === "ore") return db.query(`UPDATE mkt_ore SET qty = qty + $3 WHERE buyer_id = $1 AND tier = $2`, [buyerId, Number(ref), n]).catch(() => {});
    return db.query(`UPDATE mkt_salvage_part SET count = count + $3 WHERE buyer_id = $1 AND tier = $2`, [buyerId, Number(ref), n]).catch(() => {});
}

// ── THE WEEK'S BOARD ─────────────────────────────────────────────────────────────────────────────────────────
async function ensureWeek(week) {
    const rows = await db.query(`SELECT * FROM mkt_town_commission WHERE week = $1 ORDER BY slot`, [week]).catch(() => []);
    if (rows.length >= SLOTS) return rows;
    const rand = seeded(`town-commission:${week}`);
    const all = Object.keys(FAMILIES);
    for (let i = all.length - 1; i > 0; i -= 1) { const j = Math.floor(rand() * (i + 1)); [all[i], all[j]] = [all[j], all[i]]; }
    const families = all.slice(0, SLOTS);
    const used = new Set();
    for (let slot = 0; slot < families.length; slot += 1) {
        const fam = FAMILIES[families[slot]];
        let pool = fam.pool;
        if (families[slot] === "fish") pool = pool.filter(([id]) => fishById(id));
        const [ref, need] = pool[Math.floor(rand() * pool.length)];
        // The family's own project first, then its fallbacks; a different project per slot where possible.
        let project = null;
        for (const id of fam.projects) {
            const s = await projectSummary(id);
            if (s && !s.maxed && !used.has(id)) { project = s; break; }
        }
        if (!project) project = await projectSummary("prosperity");
        if (!project) continue;
        used.add(project.id);
        const worth = Math.max(500, Math.round((project.cost || 5000) * WORTH_FRAC));
        await db.query(
            `INSERT INTO mkt_town_commission (week, slot, project_id, kind, ref, need, worth) VALUES ($1, $2, $3, $4, $5, $6, $7)
             ON CONFLICT (week, slot) DO NOTHING`,
            [week, slot, project.id, families[slot], String(ref), need, worth],
        ).catch(() => {});
    }
    return db.query(`SELECT * FROM mkt_town_commission WHERE week = $1 ORDER BY slot`, [week]).catch(() => []);
}

/** Everything the Town Hall needs to draw the board, for one member. */
export async function townCommissionsState(buyerId) {
    const { week, endsInSecs } = storeWeek();
    const rows = await ensureWeek(week);
    if (!rows.length) return { week, endsInSecs, commissions: [] };
    const [sprites, gifts, mine, chestArt] = await Promise.all([
        cookingSprites().catch(() => ({})),
        db.query(
            `SELECT g.slot, g.qty, COALESCE(NULLIF(b.display_name, ''), b.alias) AS who
               FROM mkt_town_commission_gift g JOIN mkt_buyer b ON b.id = g.buyer_id
              WHERE g.week = $1 AND g.qty > 0 ORDER BY g.qty DESC`, [week],
        ).catch(() => []),
        buyerId ? db.query(`SELECT slot, qty FROM mkt_town_commission_gift WHERE week = $1 AND buyer_id = $2`, [week, buyerId]).catch(() => []) : [],
        getChestArt().catch(() => ({})),
    ]);
    const projects = Object.fromEntries(await Promise.all([...new Set(rows.map((r) => r.project_id))].map(async (id) => [id, await projectSummary(id)])));
    const out = [];
    for (const r of rows) {
        const meta = goodMeta(r.kind, r.ref, sprites);
        const givers = gifts.filter((g) => Number(g.slot) === Number(r.slot));
        const given = Number(mine.find((m) => Number(m.slot) === Number(r.slot))?.qty) || 0;
        const need = Number(r.need);
        const cap = Math.ceil(need / CAP_SHARE);
        const p = projects[r.project_id];
        out.push({
            slot: Number(r.slot), kind: r.kind, ref: r.ref, name: meta.name, sprite: meta.sprite,
            need, have: Number(r.have), filled: Boolean(r.filled_at),
            perUnit: payPerUnit(r.kind, r.ref), cap,
            worth: Number(r.worth),
            // What the fill is worth to the project, as the share of its next level a member can picture.
            worthPct: p?.cost ? Math.min(100, Math.round((Number(r.worth) / p.cost) * 100)) : null,
            project: p ? { id: p.id, name: p.name, level: p.level } : { id: r.project_id, name: r.project_id, level: 0 },
            you: buyerId ? { given, room: Math.max(0, Math.min(cap - given, need - Number(r.have))), held: await heldOf(buyerId, r.kind, r.ref) } : null,
            top: givers.slice(0, 3).map((g) => ({ name: g.who || "A member", qty: Number(g.qty) })),
            helpers: givers.length,
        });
    }
    const art = (k) => { const v = chestArt?.[k]; return typeof v === "string" ? v : v?.url || null; };
    return { week, endsInSecs, commissions: out, chests: { helper: { tier: HELPER_CHEST, art: art(HELPER_CHEST) }, top: { tier: TOP_CHEST, art: art(TOP_CHEST) } } };
}

/** Hand over up to `qty` of a commission's good. Paid now; the fill pays everyone who helped. */
export async function giveToCommission(buyerId, slot, qty) {
    if (!buyerId) return { ok: false, error: "not_signed_in" };
    const { week } = storeWeek();
    const rows = await ensureWeek(week);
    const c = rows.find((r) => Number(r.slot) === Number(slot));
    if (!c) return { ok: false, error: "no_commission" };
    if (c.filled_at) return { ok: false, error: "filled" };
    const need = Number(c.need);
    const cap = Math.ceil(need / CAP_SHARE);
    const mineRow = await db.queryOne(`SELECT qty FROM mkt_town_commission_gift WHERE week = $1 AND slot = $2 AND buyer_id = $3`, [week, c.slot, buyerId]).catch(() => null);
    const given = Number(mineRow?.qty) || 0;
    const held = await heldOf(buyerId, c.kind, c.ref);
    const n = Math.min(Math.floor(Number(qty) || 0), cap - given, need - Number(c.have), held);
    if (cap - given <= 0) return { ok: false, error: "your_share_done" };
    if (held <= 0) return { ok: false, error: "none_held" };
    if (n <= 0) return { ok: false, error: "bad_amount" };

    if (!(await takeGood(buyerId, c.kind, c.ref, n))) return { ok: false, error: "none_held" };
    // Conditional, so two givers racing the last few cannot overfill it. A loser gets the goods back.
    const moved = await db.queryOne(
        `UPDATE mkt_town_commission SET have = have + $3 WHERE week = $1 AND slot = $2 AND filled_at IS NULL AND have + $3 <= need RETURNING have, need`,
        [week, c.slot, n],
    ).catch(() => null);
    if (!moved) { await returnGood(buyerId, c.kind, c.ref, n); return { ok: false, error: "try_again" }; }

    // Per unit, then times n, so the card's "each" and the payout are the same number.
    const gold = n * payPerUnit(c.kind, c.ref);
    const paid = gold > 0 ? await db.queryOne(`UPDATE mkt_buyer SET gold = gold + $2 WHERE id = $1 RETURNING gold`, [buyerId, gold]).catch(() => null) : null;
    if (gold > 0) await logCoin(buyerId, gold, "town_commission", { balanceAfter: paid?.gold, meta: { week, slot: Number(c.slot), kind: c.kind, ref: c.ref, qty: n } }).catch(() => {});
    await db.query(
        `INSERT INTO mkt_town_commission_gift (week, slot, buyer_id, qty, paid) VALUES ($1, $2, $3, $4, $5)
         ON CONFLICT (week, slot, buyer_id) DO UPDATE SET qty = mkt_town_commission_gift.qty + EXCLUDED.qty,
             paid = mkt_town_commission_gift.paid + EXCLUDED.paid, updated_at = NOW()`,
        [week, c.slot, buyerId, n, gold],
    ).catch(() => {});
    await trackActivity(buyerId, "town_commission", { week, slot: Number(c.slot), kind: c.kind, ref: c.ref, qty: n, gold }).catch(() => {});

    let fill = null;
    if (Number(moved.have) >= Number(moved.need)) fill = await settleFill(week, c);
    return { ok: true, given: n, gold, goldAfter: paid?.gold ?? null, fill, ...(await townCommissionsState(buyerId)) };
}

// Exactly one caller wins the filled_at stamp and pays out; everyone else sees it already settled.
async function settleFill(week, c) {
    const won = await db.queryOne(
        `UPDATE mkt_town_commission SET filled_at = NOW() WHERE week = $1 AND slot = $2 AND filled_at IS NULL AND have >= need RETURNING worth`,
        [week, c.slot],
    ).catch(() => null);
    if (!won) return null;
    const banked = await bankToProject(c.project_id, Number(won.worth));
    const givers = await db.query(
        `SELECT g.buyer_id, g.qty, COALESCE(NULLIF(b.display_name, ''), b.alias) AS who
           FROM mkt_town_commission_gift g JOIN mkt_buyer b ON b.id = g.buyer_id
          WHERE g.week = $1 AND g.slot = $2 AND g.qty > 0 ORDER BY g.qty DESC, g.updated_at ASC`, [week, c.slot],
    ).catch(() => []);
    const top = givers[0] || null;
    for (const g of givers) {
        const isTop = top && g.buyer_id === top.buyer_id;
        await addChests(g.buyer_id, { [isTop ? TOP_CHEST : HELPER_CHEST]: 1 }, { source: "town_commission" }).catch(() => {});
        await grantEventBadge(g.buyer_id, "town_commission_first").catch(() => {});
        if (isTop) await grantEventBadge(g.buyer_id, "town_commission_top").catch(() => {});
    }
    const meta = goodMeta(c.kind, c.ref);
    const p = await projectSummary(c.project_id);
    const lvl = banked.leveledTo ? ` It reached level ${banked.leveledTo}.` : "";
    await postSystemChat(
        `⚖️ The town filled its ${meta.name} commission. ${givers.length} member${givers.length === 1 ? "" : "s"} pitched in, and ${top?.who || "someone"} gave the most. ${p?.name || "The project"} got ${Number(won.worth).toLocaleString()} gold of building.${lvl}`,
        "milestone",
    ).catch(() => {});
    return { project: p?.name || c.project_id, leveledTo: banked.leveledTo, helpers: givers.length };
}
