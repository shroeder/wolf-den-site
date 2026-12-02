import "server-only";

import { db } from "@/lib/db";
import { CONSUMABLES } from "@/lib/marketplace/consumables.js";
import { mealEffect, mealText, MEAL_KIND_PREFIX } from "@/lib/marketplace/meals.js";
import { trackActivity } from "@/lib/marketplace/activity.js";

// The server half of meals.js. Stored in the shared mkt_user_boost table (the brews and the Town hangout live
// there too) as kind "meal:<dishId>" — one row, because only one meal applies at a time, and the dish id is all
// that is needed to know what it does.

/** The meal you are eating right now, or null. */
export async function activeMeal(buyerId) {
    if (!buyerId) return null;
    const row = await db.queryOne(
        `SELECT kind, expires_at FROM mkt_user_boost
          WHERE buyer_id = $1 AND kind LIKE 'meal:%' AND expires_at > NOW()
          ORDER BY expires_at DESC LIMIT 1`, [buyerId]).catch(() => null);
    if (!row) return null;
    const dishId = String(row.kind).slice(MEAL_KIND_PREFIX.length);
    const e = mealEffect(dishId);
    if (!e) return null;
    return {
        dishId, dishName: CONSUMABLES[dishId]?.name || dishId,
        family: e.family, name: e.name, system: e.system, values: e.values,
        text: mealText(dishId), expiresAt: new Date(row.expires_at).toISOString(),
    };
}

/** key -> percentage points from the active meal. What pet-combat.js adds onto the pet perks. */
export async function activeMealBonus(buyerId) {
    const m = await activeMeal(buyerId);
    return m ? m.values : {};
}

/** Eat one dish from the stash. Replaces whatever meal was active. */
export async function eatDish(buyerId, dishId) {
    if (!buyerId || !dishId) return { ok: false, error: "bad_request" };
    const e = mealEffect(dishId);
    if (!e || CONSUMABLES[dishId]?.kind !== "dish") return { ok: false, error: "not_a_dish" };
    const spent = await db.queryOne(
        `UPDATE mkt_user_consumable SET count = count - 1
          WHERE buyer_id = $1 AND consumable_id = $2 AND count >= 1 RETURNING count`,
        [buyerId, dishId]).catch(() => null);
    if (!spent) return { ok: false, error: "none_left" };
    await db.query(`DELETE FROM mkt_user_boost WHERE buyer_id = $1 AND kind LIKE 'meal:%'`, [buyerId]).catch(() => {});
    await db.query(
        `INSERT INTO mkt_user_boost (buyer_id, kind, magnitude, expires_at)
         VALUES ($1, $2, $3, NOW() + make_interval(hours => $4::int))`,
        [buyerId, `${MEAL_KIND_PREFIX}${dishId}`, 1, e.hours]).catch(() => {});
    await trackActivity(buyerId, "meal_eaten", { dishId, family: e.family, hours: e.hours }).catch(() => {});
    return { ok: true, left: Number(spent.count) || 0, meal: await activeMeal(buyerId) };
}

/** Dishes in the stash, with what each would do if eaten. For the Kitchen's table. */
export async function dishShelf(buyerId) {
    if (!buyerId) return [];
    const rows = await db.query(
        `SELECT consumable_id, count FROM mkt_user_consumable WHERE buyer_id = $1 AND count > 0`, [buyerId]).catch(() => []);
    return (rows || [])
        .filter((r) => CONSUMABLES[r.consumable_id]?.kind === "dish")
        .map((r) => {
            const def = CONSUMABLES[r.consumable_id];
            const e = mealEffect(r.consumable_id);
            return { id: r.consumable_id, name: def.name, tier: def.tier, count: Number(r.count), family: e?.family, mealName: e?.name, text: mealText(r.consumable_id) };
        })
        .sort((a, b) => (b.tier || 0) - (a.tier || 0) || a.name.localeCompare(b.name));
}
