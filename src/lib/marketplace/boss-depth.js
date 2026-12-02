import "server-only";

import { db } from "@/lib/db";
import { BOSS_PARTS, PART_KEYS, PHASE_NAMES, RELIC, isPart, partHp, phaseForFrac, relicPct } from "@/lib/marketplace/boss-parts.js";
import { ELEMENT_KEYS, weaknessInfo } from "@/lib/marketplace/boss-weakness.js";
import { trackActivity } from "@/lib/marketplace/activity.js";
import { grantEventBadge } from "@/lib/marketplace/badges.js";
import { partName } from "@/lib/marketplace/forge-parts.js";

// The server half of boss-parts.js. See that file for the design; this is storage and the moments that matter
// (a part breaking, the boss changing form, a relic forged), each said once in the news room by the Arbiter.

const say = async (text) => {
    const { postSystemChat } = await import("@/lib/marketplace/system-chat.js");
    await postSystemChat(text, "milestone").catch(() => {});
};

/** { head: { dealt, need, broken, brokenBy }, ... } for one boss. */
export async function bossParts(boss) {
    if (!boss?.id) return null;
    const rows = await db.query(
        `SELECT p.part, p.dealt, p.broken_at, COALESCE(b.display_name, b.alias) AS breaker
           FROM boss_part p LEFT JOIN mkt_buyer b ON b.id = p.broken_by
          WHERE p.boss_id = $1`, [boss.id]).catch(() => []);
    const by = new Map((rows || []).map((r) => [r.part, r]));
    const need = partHp(boss.max_hp);
    return Object.fromEntries(PART_KEYS.map((k) => {
        const r = by.get(k);
        return [k, { dealt: Math.min(need, Number(r?.dealt) || 0), need, broken: Boolean(r?.broken_at), brokenBy: r?.breaker || null }];
    }));
}

/** What the broken parts do for everybody: { critChance, autoMult, strikes }. */
export function breakEffects(parts) {
    const fx = { critChance: 0, autoMult: 1, strikes: 0 };
    for (const k of PART_KEYS) {
        if (!parts?.[k]?.broken) continue;
        const b = BOSS_PARTS[k].broken;
        fx.critChance += b.critChance || 0;
        fx.autoMult *= b.autoMult || 1;
        fx.strikes += b.strikes || 0;
    }
    return fx;
}
export async function breakEffectsFor(boss) {
    return breakEffects(await bossParts(boss).catch(() => null));
}

/** Damage struck into a part. Breaks it the moment its bar fills; the breaker gets shards and the news. */
export async function recordPartDamage(boss, buyerId, part, damage) {
    if (!boss?.id || !buyerId || !isPart(part) || !(damage > 0)) return null;
    const need = partHp(boss.max_hp);
    await db.query(
        `INSERT INTO boss_part (boss_id, part, dealt) VALUES ($1, $2, $3)
         ON CONFLICT (boss_id, part) DO UPDATE SET dealt = boss_part.dealt + EXCLUDED.dealt`,
        [boss.id, part, Math.round(damage)]).catch(() => {});
    const broke = await db.queryOne(
        `UPDATE boss_part SET broken_at = NOW(), broken_by = $3
          WHERE boss_id = $1 AND part = $2 AND broken_at IS NULL AND dealt >= $4 RETURNING part`,
        [boss.id, part, buyerId, need]).catch(() => null);
    if (!broke) return null;
    await addShards(buyerId, boss.id, RELIC.breakShards);
    await grantEventBadge(buyerId, "boss_part_breaker").catch(() => {});
    await trackActivity(buyerId, "boss_part_broken", { boss: boss.name, part }).catch(() => {});
    const who = await db.queryOne(`SELECT COALESCE(display_name, alias) AS n FROM mkt_buyer WHERE id = $1`, [buyerId]).catch(() => null);
    const def = BOSS_PARTS[part];
    await say(`${who?.n || "Somebody"} broke ${boss.name}'s ${def.name.toLowerCase()}. ${def.broken.name}: ${def.broken.text} until it falls.`);
    return { part, name: def.name, effect: def.broken.text };
}

/** Move the boss to the phase its health says, and its weak element with it. Safe to call after any damage. */
export async function advancePhase(bossId) {
    const boss = await db.queryOne(`SELECT id, name, hp, max_hp, phase, weakness FROM boss_event WHERE id = $1 AND defeated_at IS NULL`, [bossId]).catch(() => null);
    if (!boss) return null;
    const want = phaseForFrac(Number(boss.hp) / Math.max(1, Number(boss.max_hp)));
    const have = Number(boss.phase) || 1;
    if (want <= have) return null;
    const choices = ELEMENT_KEYS.filter((e) => e !== boss.weakness);
    const next = choices[Math.floor(Math.random() * choices.length)];
    // Guarded on the old phase, so two strikes crossing the line together move it once.
    const moved = await db.queryOne(
        `UPDATE boss_event SET phase = $2, weakness = $3 WHERE id = $1 AND phase = $4 AND defeated_at IS NULL RETURNING id`,
        [bossId, want, next, have]).catch(() => null);
    if (!moved) return null;
    const el = weaknessInfo(next);
    await say(`${boss.name} is ${PHASE_NAMES[want].toLowerCase()}. It's weak to ${el?.label || next} now.`);
    return { phase: want, weakness: next };
}

// ── SHARDS AND RELICS ────────────────────────────────────────────────────────────────────────────────────────
export async function addShards(buyerId, bossId, n) {
    if (!buyerId || !bossId || !(n > 0)) return;
    await db.query(
        `INSERT INTO mkt_boss_shard (buyer_id, boss_id, n) VALUES ($1, $2, $3)
         ON CONFLICT (buyer_id, boss_id) DO UPDATE SET n = mkt_boss_shard.n + EXCLUDED.n`,
        [buyerId, bossId, n]).catch(() => {});
}

/** Everybody who struck a boss gets the kill's shards. One statement for the whole roster. */
export async function awardKillShards(bossId) {
    await db.query(
        `INSERT INTO mkt_boss_shard (buyer_id, boss_id, n)
         SELECT DISTINCT buyer_id, $1::uuid, $2::int FROM boss_hit WHERE boss_id = $1 AND kind = 'manual'
         ON CONFLICT (buyer_id, boss_id) DO UPDATE SET n = mkt_boss_shard.n + EXCLUDED.n`,
        [bossId, RELIC.killShards]).catch(() => {});
}

export async function myRelics(buyerId) {
    if (!buyerId) return [];
    return db.query(`SELECT boss_id, boss_name, element, image_url, forged_at FROM mkt_boss_relic WHERE buyer_id = $1 ORDER BY forged_at`, [buyerId]).catch(() => []);
}

/** % strike damage your relics add against a boss weak to `element`. */
export async function relicBonusPct(buyerId, element) {
    return relicPct(await myRelics(buyerId), element);
}

/** The relic shelf for the boss screen: forged relics, and every boss you hold shards of. */
export async function relicState(buyerId) {
    if (!buyerId) return null;
    const [relics, shards, steel] = await Promise.all([
        myRelics(buyerId),
        db.query(
            `SELECT s.boss_id, s.n, e.name, e.weakness, e.image_url, e.defeated_at
               FROM mkt_boss_shard s JOIN boss_event e ON e.id = s.boss_id
              WHERE s.buyer_id = $1 ORDER BY e.started_at DESC LIMIT 20`, [buyerId]).catch(() => []),
        db.queryOne(`SELECT count FROM mkt_salvage_part WHERE buyer_id = $1 AND tier = $2`, [buyerId, RELIC.costPartTier]).catch(() => null),
    ]);
    const forged = new Set(relics.map((r) => r.boss_id));
    const steelN = Number(steel?.count) || 0;
    return {
        cost: { shards: RELIC.costShards, parts: RELIC.costParts, partName: partName(RELIC.costPartTier), have: steelN },
        pctEach: RELIC.pctEach, pctCap: RELIC.pctCap,
        relics: relics.map((r) => ({ bossId: r.boss_id, name: r.boss_name, element: weaknessInfo(r.element), imageUrl: r.image_url })),
        shards: (shards || []).filter((s) => !forged.has(s.boss_id)).map((s) => ({
            bossId: s.boss_id, name: s.name, n: Number(s.n) || 0, imageUrl: s.image_url, fallen: Boolean(s.defeated_at),
            canForge: Number(s.n) >= RELIC.costShards && steelN >= RELIC.costParts,
        })),
    };
}

/** Forge a boss's relic. Its element is the one the boss was weak to when it fell (or is weak to now). */
export async function forgeRelic(buyerId, bossId) {
    if (!buyerId || !bossId) return { ok: false, error: "bad_request" };
    const boss = await db.queryOne(`SELECT id, name, weakness, image_url FROM boss_event WHERE id = $1`, [bossId]).catch(() => null);
    if (!boss) return { ok: false, error: "no_boss" };
    const have = await db.queryOne(`SELECT 1 AS x FROM mkt_boss_relic WHERE buyer_id = $1 AND boss_id = $2`, [buyerId, bossId]).catch(() => null);
    if (have) return { ok: false, error: "already" };
    const shards = await db.queryOne(
        `UPDATE mkt_boss_shard SET n = n - $3 WHERE buyer_id = $1 AND boss_id = $2 AND n >= $3 RETURNING n`,
        [buyerId, bossId, RELIC.costShards]).catch(() => null);
    if (!shards) return { ok: false, error: "shards" };
    const steel = await db.queryOne(
        `UPDATE mkt_salvage_part SET count = count - $3 WHERE buyer_id = $1 AND tier = $2 AND count >= $3 RETURNING count`,
        [buyerId, RELIC.costPartTier, RELIC.costParts]).catch(() => null);
    if (!steel) {
        await addShards(buyerId, bossId, RELIC.costShards);
        return { ok: false, error: "parts" };
    }
    await db.query(
        `INSERT INTO mkt_boss_relic (buyer_id, boss_id, boss_name, element, image_url) VALUES ($1, $2, $3, $4, $5)
         ON CONFLICT (buyer_id, boss_id) DO NOTHING`,
        [buyerId, bossId, boss.name, boss.weakness, boss.image_url]).catch(() => {});
    const n = (await myRelics(buyerId)).length;
    if (n >= 1) await grantEventBadge(buyerId, "boss_relic_first").catch(() => {});
    if (n >= 5) await grantEventBadge(buyerId, "boss_relic_five").catch(() => {});
    await trackActivity(buyerId, "boss_relic_forged", { boss: boss.name, element: boss.weakness }).catch(() => {});
    return { ok: true, relics: await relicState(buyerId) };
}
