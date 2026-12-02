import "server-only";

import { db } from "@/lib/db";
import { SECRET_RECIPES } from "@/lib/marketplace/cooking-recipes.js";
import { ingredientMeta, spendFromPantry, addToPantry, learnRecipe } from "@/lib/marketplace/cooking.js";
import { grantConsumable } from "@/lib/marketplace/consumables.js";
import { trackActivity } from "@/lib/marketplace/activity.js";
import { grantEventBadge } from "@/lib/marketplace/badges.js";

// ── THE EXPERIMENT POT ───────────────────────────────────────────────────────────────────────────────────────
// Luke: "Build both". Pantries were sitting at one to two and a half thousand ingredients with nothing asking
// for them. The pot takes any three different ingredients — one of each — and either:
//   · they are exactly the three in one of the twelve secret recipes (SECRET_RECIPES) → you learn that page, or
//   · they are not → a Mystery Stew (pet food) and a HINT: how many of the three sit together in a secret
//     page you have not found yet. "Two of these belong together" is the whole game: keep two, swap one.
//
// Every combination you try is written to mkt_kitchen_experiment, so the notebook remembers for you and the pot
// refuses to take ingredients for a combination you have already tried.

export const EXPERIMENT_SIZE = 3;
const comboKey = (refs) => [...refs].sort().join("+");

const HINT_TEXT = {
    0: "None of these belong in a secret recipe you haven't found.",
    1: "One of these is in a secret recipe you haven't found.",
    2: "Two of these belong together in a secret recipe. The third is wrong.",
};
export const hintText = (n) => HINT_TEXT[Math.max(0, Math.min(2, Number(n) || 0))];

async function foundSecrets(buyerId) {
    const rows = await db.query(
        `SELECT recipe_id FROM mkt_recipe_known WHERE buyer_id = $1 AND recipe_id = ANY($2)`,
        [buyerId, SECRET_RECIPES.map((r) => r.id)]).catch(() => []);
    return new Set((rows || []).map((r) => r.recipe_id));
}

/** The notebook: what you have found, and the last tries with their hints. */
export async function experimentState(buyerId) {
    if (!buyerId) return null;
    const [found, tries] = await Promise.all([
        foundSecrets(buyerId),
        db.query(
            `SELECT combo, hint, found, created_at FROM mkt_kitchen_experiment
              WHERE buyer_id = $1 ORDER BY created_at DESC LIMIT 30`, [buyerId]).catch(() => []),
    ]);
    const name = (ref) => ingredientMeta(ref).name;
    return {
        total: SECRET_RECIPES.length,
        found: found.size,
        pages: SECRET_RECIPES.map((r) => found.has(r.id)
            ? { id: r.id, found: true, name: r.name, tier: r.tier, ingredients: Object.keys(r.need).map(name) }
            : { id: r.id, found: false, tier: r.tier }),
        tries: (tries || []).map((t) => {
            const refs = String(t.combo).split("+");
            return {
                combo: t.combo, refs, names: refs.map(name),
                found: t.found ? SECRET_RECIPES.find((r) => r.id === t.found)?.name || null : null,
                hint: t.found ? null : hintText(t.hint), hintN: t.found ? null : Number(t.hint),
            };
        }),
    };
}

/** Put three ingredients in the pot. */
export async function runExperiment(buyerId, refsIn) {
    if (!buyerId) return { ok: false, error: "bad_request" };
    const refs = [...new Set((Array.isArray(refsIn) ? refsIn : []).map((r) => String(r || "")).filter(Boolean))];
    if (refs.length !== EXPERIMENT_SIZE) return { ok: false, error: "need_three" };
    const metas = refs.map((r) => ingredientMeta(r));
    // Bait is cooked to be thrown in the sea; it is not something you cook WITH.
    if (metas.some((m) => !["crop", "fish", "prep"].includes(m.kind))) return { ok: false, error: "not_an_ingredient" };
    const combo = comboKey(refs);

    const [tried, found] = await Promise.all([
        db.queryOne(`SELECT hint, found FROM mkt_kitchen_experiment WHERE buyer_id = $1 AND combo = $2`, [buyerId, combo]).catch(() => null),
        foundSecrets(buyerId),
    ]);
    if (tried) return { ok: false, error: "tried", hint: tried.found ? null : hintText(tried.hint) };
    const set = new Set(refs);
    const match = SECRET_RECIPES.find((r) => {
        const keys = Object.keys(r.need);
        return keys.length === set.size && keys.every((k) => set.has(k));
    });
    if (match && found.has(match.id)) return { ok: false, error: "known", name: match.name };

    // One of each, all or nothing.
    const taken = [];
    for (let i = 0; i < refs.length; i += 1) {
        if (await spendFromPantry(buyerId, metas[i].kind, refs[i], 1)) taken.push(i);
        else {
            for (const j of taken) await addToPantry(buyerId, metas[j].kind, refs[j], 1);
            return { ok: false, error: "missing", name: metas[i].name };
        }
    }

    let hint = null;
    let learned = null;
    if (match) {
        learned = await learnRecipe(buyerId, match.id, undefined, "experiment").catch(() => null);
    } else {
        // How many of the three sit together in one secret page still to be found.
        hint = Math.max(0, ...SECRET_RECIPES.filter((r) => !found.has(r.id))
            .map((r) => Object.keys(r.need).filter((k) => set.has(k)).length));
        hint = Math.min(2, hint);
        await grantConsumable(buyerId, "mystery_stew", 1).catch(() => {});
    }
    await db.query(
        `INSERT INTO mkt_kitchen_experiment (buyer_id, combo, hint, found) VALUES ($1, $2, $3, $4)
         ON CONFLICT (buyer_id, combo) DO NOTHING`,
        [buyerId, combo, hint ?? 0, match ? match.id : null]).catch(() => {});
    await trackActivity(buyerId, "kitchen_experiment", { combo, found: match?.id || null, hint }).catch(() => {});

    if (match) {
        const nowFound = found.size + 1;
        if (nowFound >= 1) await grantEventBadge(buyerId, "cook_experiment_first").catch(() => {});
        if (nowFound >= SECRET_RECIPES.length) await grantEventBadge(buyerId, "cook_experiment_all").catch(() => {});
    }
    return {
        ok: true,
        found: match ? { id: match.id, name: match.name, tier: match.tier, learned: Boolean(learned) } : null,
        hint: hint == null ? null : hintText(hint), hintN: hint,
        stew: !match,
        notebook: await experimentState(buyerId),
    };
}
