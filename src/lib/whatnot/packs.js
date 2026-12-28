import "server-only";

import { randomUUID } from "node:crypto";

import { getInventoryCounts } from "@/lib/consignment/square";
import { db } from "@/lib/db";
import { setCounts } from "@/lib/tcgplayer/listing.js";
import { leaveShow, upcomingShows, putBack } from "@/lib/whatnot/cards.js";
import { connected, whatnot, WhatnotError } from "@/lib/whatnot/client.js";

// ── PACK RIPS ────────────────────────────────────────────────────────────────────────────────────────────────
// Luke, 2026-12-27: "We're going to do pack rips... list all of our Pokemon packs on Whatnot, and I'll go through and
// double check the quantity on all of them." One Buy It Now listing per pack, sold only while the show is live. He types
// what he physically counted; ALL of those leave Square's count, so the store and the website can't sell a pack that's on
// the stream. putBackPacks() returns what didn't sell. One whatnot_card row per pack (kind = 'pack'), reused every show.

const PROFILE_NAME = "Wolf Den booster pack";
const cdn = (id) => `https://tcgplayer-cdn.tcgplayer.com/product/${id}_in_1000x1000.jpg`;
// Whatnot won't list anything without a photo, and these have none in Square.
const PHOTO = [[/destined rivals/i, cdn(624683)], [/twilight masquerade/i, cdn(543843)], [/black bolt/i, cdn(630434)]];
const photoOf = (p) => p.image_url || PHOTO.find(([rx]) => rx.test(p.name))?.[1] || null;
// Sealed boxes he sells in the show too: any item that has a kind = 'pack' row. Each has its own shipping size (ounces and
// inches, rounded up), because a box on a pack's two-ounce label is postage out of his pocket. First match wins.
const BOXES = [
    [/\b\d+\/\d+\b/, { size: "Wolf Den single card", oz: 1, dims: [7, 5, 1], about: "Single card. You get the exact card shown on stream." }],
    [/ultra.?premium/i, { size: "Wolf Den ultra premium box", oz: 96, dims: [18, 14, 7] }],
    [/\btin\b/i, { size: "Wolf Den tin", oz: 24, dims: [10, 8, 5] }],
    [/booster bundle/i, { size: "Wolf Den booster bundle", oz: 12, dims: [8, 6, 4] }],
    [/elite trainer|\betb\b/i, { size: "Wolf Den elite trainer box", oz: 48, dims: [12, 10, 6] }],
    [/collection|box/i, { size: "Wolf Den collection box", oz: 32, dims: [15, 11, 4] }],
];
const boxOf = (name) => BOXES.find(([rx]) => rx.test(name))?.[1];
const IS_PACK = `(EXISTS (SELECT 1 FROM whatnot_card k WHERE k.variation_id = f.variation_id AND k.kind = 'pack') OR ((f.category_names ~* 'pokemon booster packs' OR (f.category_names ~* 'pokemon sealed' AND f.name ~* 'booster pack'))
    AND f.name !~* 'blister|triple pack|bundle|box'))`;

export function packTitle(name) {
    const clean = name.replace(/\s+/g, " ").replace(/scarlett/i, "Scarlet").replace(/pok[eé]mon( tcg:?)?/i, "").replace(/^\s*TCG /i, "").replace(/ single (?=(booster )?pack)/i, " ").trim();
    return "Pokemon " + clean.replace(/\b[a-z]/g, (c, i) => (i && clean[i - 1] !== " " ? c : c.toUpperCase()));
}

const patch = (id, sets, values = []) =>
    db.query(`UPDATE whatnot_card SET ${sets}, updated_at = NOW() WHERE id = $1`, [id, ...values]);

/** Packs bought on Whatnot from this row since it went up. */
async function takenFrom(card) {
    const rows = await db.query(
        `SELECT o.status, SUM((l->>'qty')::int)::int AS n FROM whatnot_order o, jsonb_array_elements(o.lines) l
          WHERE (l->>'cardId')::bigint = $1 AND o.placed_at >= $2 GROUP BY 1`, [card.id, card.live_at || new Date(0)]);
    return Object.fromEntries(rows.map((r) => [r.status, r.n]));
}

export async function listPacks() {
    const rows = await db.query(
        `SELECT f.variation_id, f.name, f.image_url, f.price::float AS price, f.quantity::int AS square, f.consigned, c.unit_cost_cents AS cost,
                w.id::float AS id, w.status, w.quantity AS held, w.start_price, w.stock_out, w.live_at, w.last_error, w.updated_at
           FROM inventory_feed f
           LEFT JOIN whatnot_card w ON w.variation_id = f.variation_id AND w.kind = 'pack'
           LEFT JOIN wolfden_item_cost c ON c.variation_id = f.variation_id
          WHERE ${IS_PACK} AND (f.quantity > 0 OR w.stock_out) ORDER BY lower(f.name)`);
    return Promise.all(rows.map(async (r) => {
        const taken = r.status === "live" ? await takenFrom(r) : {};
        const stuck = r.status === "publishing" && Date.now() - new Date(r.updated_at) > 2 * 6e4;
        return {
            variationId: r.variation_id, id: r.id, name: packTitle(r.name), image: photoOf(r), square: r.square, storePrice: r.price,
            // Held after an attempt that never got an answer: those packs aren't in Square's count any more.
            count: r.stock_out ? r.held : r.square, price: r.stock_out ? r.start_price : Math.max(1, Math.ceil(r.price || 1)),
            cost: r.cost == null ? null : Number(r.cost), status: stuck ? "ready" : r.status || "ready", sold: (taken.pending_fulfillment || 0) + (taken.completed || 0),
            lastError: r.last_error, consigned: Boolean(r.consigned),
        };
    }));
}

async function shippingProfile(title) {
    const box = boxOf(title), name = box?.size || PROFILE_NAME, [length, width, height] = box?.dims || [7, 5, 1];
    const { data } = await whatnot("/shipping/dimension_profiles?limit=50");
    const mine = (data || []).find((p) => p.name?.startsWith(name) && p.active !== false);
    // An opened pack in sleeves and a mailer is over an ounce.
    return mine ? { id: mine.id } : { name, weight: { value: box?.oz || 2, unit: "ounce" }, dimensions: { length, width, height, unit: "inch" } };
}

async function giveBack(card, quantity) {
    const have = (await getInventoryCounts([card.variation_id])).get(card.variation_id) || 0;
    if (quantity > 0) await setCounts([{ variationId: card.variation_id, quantity: have + quantity }], `wn-pback-${card.id}-${Date.now()}`);
    // Already known to the feed, so coming back from a show isn't announced on Discord as a restock.
    await db.query(`UPDATE inventory_feed SET quantity = $2, in_stock = $2 > 0, updated_at = NOW() WHERE variation_id = $1`, [card.variation_id, have + quantity]);
    await patch(card.id, "stock_out = FALSE");
}

/** `count` = packs physically counted; `seen` = what Square said on the screen when they were counted. */
export async function publishPack({ variationId, count, price, seen, showId }) {
    const n = Math.trunc(Number(count)), dollars = Math.round(Number(price));
    if (!showId) return { ok: false, error: "Pick a show first." };
    if (!(n >= 1 && n <= 5000)) return { ok: false, error: "How many are there?" };
    if (!(dollars >= 1)) return { ok: false, error: "The price has to be at least $1." };
    if (!connected()) return { ok: false, error: "The Whatnot key isn't set up yet." };
    const f = await db.queryOne(`SELECT f.* FROM inventory_feed f WHERE f.variation_id = $1 AND ${IS_PACK}`, [variationId]);
    if (!f) return { ok: false, error: "That isn't a pack we have in Square." };
    if (f.consigned) return { ok: false, error: "It's a consignor's, so a Whatnot sale wouldn't pay them. Leave it out." };
    const photo = photoOf(f);
    if (!photo) return { ok: false, error: "It needs a photo in Square first." };
    await db.query(
        `INSERT INTO whatnot_card (variation_id, name, game, store_price, start_price, front_url, back_url, kind, quantity)
         VALUES ($1, $2, 'Pokemon', $3, $4, $5, '', 'pack', 0) ON CONFLICT (variation_id) WHERE kind = 'pack' DO NOTHING`,
        [variationId, packTitle(f.name), f.price, dollars, photo]);
    // One attempt at a time, or a double tap makes two listings of the same packs.
    const card = await db.queryOne(
        `UPDATE whatnot_card SET status = 'publishing', last_error = NULL, updated_at = NOW()
          WHERE variation_id = $1 AND kind = 'pack' AND (status = 'ready' OR (status = 'publishing' AND updated_at < NOW() - interval '2 minutes')) RETURNING *`, [variationId]);
    if (!card) return { ok: false, error: "Those are already going up or in a show." };
    let out = card.stock_out;
    try {
        if (!out) {
            const have = (await getInventoryCounts([variationId])).get(variationId) || 0;
            if (have !== Number(seen)) throw new WhatnotError(`Square went from ${seen} to ${have} since you counted. Check the count and try again.`, 409);
            await patch(card.id, "quantity = $2, start_price = $3, front_url = $4", [n, dollars, photo]);
            await setCounts([{ variationId, quantity: 0 }], `wn-pout-${card.id}-${Date.now()}`);
            await patch(card.id, "stock_out = TRUE");
            out = true;
        } else await patch(card.id, "quantity = $2, start_price = $3", [n, dollars]);
        const productId = card.whatnot_product_id || (await whatnot("/products", {
            method: "POST",
            body: {
                title: card.name, description: boxOf(card.name) ? boxOf(card.name).about || "Factory-sealed." : "One factory-sealed booster pack, opened live on stream. You get every card in it.",
                external_id: `wolfden-${card.id}`, category: { id: "2" }, attributes: [], media: [{ url: photo, alt: card.name }],
                dimension_profile: await shippingProfile(card.name),
            },
        })).id;
        await patch(card.id, "whatnot_product_id = $2", [productId]);
        const variantId = card.whatnot_variant_id || (await whatnot(`/products/${productId}/variants`)).data?.[0]?.id;
        if (!variantId) throw new WhatnotError("Whatnot made the listing without anything to price. Try again.", 409);
        await patch(card.id, "whatnot_variant_id = $2", [variantId]);
        const inv = await whatnot("/inventory/set", { method: "POST", body: { items: [{ variant_id: variantId, quantity: n, idempotency_key: randomUUID() }] } });
        const st = inv.results?.[0]?.status;
        if (st !== "applied" && st !== "already_applied") throw new WhatnotError(`Whatnot wouldn't set the stock (${st || "no answer"}).`, 409);
        const setPrice = () => whatnot(`/products/${productId}/variants`, {
            method: "PATCH", body: { variants: [{ id: variantId, external_id: variationId, price: { amount: `${dollars}.00`, currency: "USD" } }] },
        });
        await setPrice();
        for (let i = 0, photos = 0; !photos; i++) {
            if (i === 12) throw new WhatnotError("Whatnot hasn't loaded the photo yet. Try again in a minute.", 409);
            if (i) await new Promise((r) => setTimeout(r, 2000));
            photos = (await whatnot(`/products/${productId}`)).media?.length || 0;
        }
        // Counted from here, so a sale in the first second is still this show's.
        await patch(card.id, "live_at = NOW()");
        // Live only: a pack bought off the profile page the next day couldn't be ripped for anybody.
        await whatnot(`/merchandising/products/${productId}`, {
            method: "POST", body: { transaction_type: "buy_it_now", reserve_for_live: true, shows: { strategy: "REPLACE", show_ids: [showId] } },
        });
        await patch(card.id, "status = 'live', show_id = $2", [showId]);
        return { ok: true };
    } catch (e) {
        // A clear refusal means it isn't up: the packs go back. No answer means it might be, so they stay held.
        if (e instanceof WhatnotError && e.status < 500 && out) {
            await giveBack(card, n).catch((err) => { e.message += ` Its Square count also needs +${n} (${err.message}).`; });
        }
        const why = e instanceof WhatnotError ? e.message : `Didn't finish: ${e.message}`;
        await patch(card.id, "status = 'ready', last_error = $2", [why.slice(0, 400)]);
        return { ok: false, error: why };
    }
}

/** Out of the show, and what's left goes back in Square. Run after an order sync. */
export async function putBackPack(id) {
    const card = await db.queryOne(`SELECT * FROM whatnot_card WHERE id = $1 AND kind = 'pack' AND status = 'live'`, [id]);
    if (!card) return { ok: false, error: "Those packs aren't in a show." };
    if ((await takenFrom(card)).pending) return { ok: false, error: "A buyer's payment for one is still going through. Try again in a few minutes." };
    // Off sale first, then count: a sale between the two would be missed the other way round.
    await leaveShow(card);
    const v = (await whatnot(`/products/${card.whatnot_product_id}/variants`)).data?.find((x) => x.id === card.whatnot_variant_id);
    if (!v) return { ok: false, error: "They're out of the show, but Whatnot didn't say how many are left. Try again." };
    const taken = await takenFrom(card);
    const sold = (taken.pending_fulfillment || 0) + (taken.completed || 0), cancelled = taken.cancelled || 0;
    // A cancelled pack may already be ripped, so it is never assumed to be back on the shelf.
    const left = Math.max(0, Math.min(v.inventory.available_quantity, card.quantity - sold - cancelled));
    const claimed = await db.queryOne(
        `UPDATE whatnot_card SET status = 'ready', show_id = NULL, updated_at = NOW() WHERE id = $1 AND status = 'live' RETURNING id`, [id]);
    if (claimed && card.stock_out) await giveBack(card, left);
    return { ok: true, left, sold: card.quantity - left - cancelled, cancelled };
}

/** New prices on what's already in the show: packs_for = {"prices": {variationId: dollars}}. Touches the price and nothing else. */
async function repriceAsked(asked) {
    if (!(await db.queryOne(`UPDATE whatnot_sync SET packs_for = NULL WHERE id = 1 AND packs_for = $1 RETURNING id`, [asked]))) return null;
    const priced = await Promise.all(Object.entries(JSON.parse(asked).prices).map(async ([v, dollars]) => {
        const card = await db.queryOne(`SELECT * FROM whatnot_card WHERE variation_id = $1 AND kind = 'pack' AND status = 'live'`, [v]);
        if (!card) return { v, ok: false, error: "Not in a show" };
        if (!(Number.isInteger(dollars) && dollars >= 1)) return { v, name: card.name, ok: false, error: "Not a price" };
        try {
            const path = `/products/${card.whatnot_product_id}/variants`;
            await whatnot(path, { method: "PATCH", body: { variants: [{ id: card.whatnot_variant_id, external_id: v, price: { amount: `${dollars}.00`, currency: "USD" } }] } });
            await patch(card.id, "start_price = $2", [dollars]);
            const now = (await whatnot(path)).data?.find((x) => x.id === card.whatnot_variant_id)?.price?.amount;
            return { v, name: card.name, ok: Number(now) === dollars, was: card.start_price, now };
        } catch (e) { return { v, name: card.name, ok: false, error: e.message }; }
    }));
    await db.query(`UPDATE whatnot_sync SET packs_result = $1::jsonb WHERE id = 1`, [JSON.stringify({ at: new Date(), priced })]);
    return { priced: priced.filter((p) => p.ok).length, of: priced.length };
}

/**
 * Every pack in stock into the show named in whatnot_sync.packs_for, at Square's count and store price. Asked for once:
 * the request is cleared when the show is found, and stays while it isn't there yet. packs_for is the show's name, or
 * {"show": name, "only": {variationId: {price, count}}} for just those; count is what he counted, or left out for Square's.
 */
export async function listAllAsked() {
    const asked = (await db.queryOne(`SELECT packs_for FROM whatnot_sync WHERE id = 1`))?.packs_for;
    if (!asked) return null;
    if (asked.startsWith('{"prices"')) return repriceAsked(asked);
    const { show: wanted, only } = asked.startsWith("{") ? JSON.parse(asked) : { show: asked };
    const shows = await upcomingShows();
    const show = shows.find((s) => s.title.toLowerCase().includes(wanted.toLowerCase()));
    const note = (r) => db.query(`UPDATE whatnot_sync SET packs_result = $1::jsonb WHERE id = 1`, [JSON.stringify({ at: new Date(), ...r })]);
    if (!show) { await note({ waiting: true, shows: shows.map((s) => s.title) }); return null; }
    if (!(await db.queryOne(`UPDATE whatnot_sync SET packs_for = NULL WHERE id = 1 AND packs_for = $1 RETURNING id`, [asked]))) return null;
    const todo = (await listPacks()).filter((p) => p.status === "ready" && !p.consigned && p.count > 0 && (only ? only[p.variationId] : !boxOf(p.name)))
        .map((p) => (only ? { ...p, count: p.count, ...only[p.variationId] } : p));
    const done = [];
    const one = async (p) => {
        const r = await publishPack({ variationId: p.variationId, count: p.count, price: p.price, seen: p.square, showId: show.id }).catch((e) => ({ ok: false, error: e.message }));
        done.push({ name: p.name, count: p.count, price: p.price, ...r });
        await note({ show: show.title, showId: show.id, of: todo.length, done });
    };
    // The first alone: it makes the shipping size the rest reuse.
    if (todo.length) await one(todo[0]);
    const rest = todo.slice(1);
    await Promise.all([0, 1, 2, 3].map(async () => { while (rest.length) await one(rest.shift()); }));
    return { show: show.title, up: done.filter((d) => d.ok).length, of: todo.length };
}

/** Off Whatnot for good, listing and all. `keep` puts what's left back in Square; otherwise there were none, and it stays at zero. */
async function dropPack(variationId, keep) {
    const card = await db.queryOne(`SELECT * FROM whatnot_card WHERE variation_id = $1 AND kind = 'pack'`, [variationId]);
    if (!card) return { ok: false, error: "Not on Whatnot" };
    if (card.status === "live") await leaveShow(card);
    const taken = await takenFrom(card);
    const bought = Object.entries(taken).reduce((a, [s, n]) => a + (s === "failed" || s === "cancelled" ? 0 : n), 0);
    // An order needs its listing to be found again, so one that sold only leaves the show.
    if (card.whatnot_product_id && !Object.keys(taken).length) {
        await whatnot(`/products/${card.whatnot_product_id}`, { method: "DELETE" }).catch((e) => { if (e.status !== 404) throw e; });
        await patch(card.id, "whatnot_product_id = NULL, whatnot_variant_id = NULL");
    }
    if (card.stock_out && keep) await giveBack(card, Math.max(0, card.quantity - bought));
    await patch(card.id, "status = 'ready', show_id = NULL, stock_out = FALSE");
    if (!keep) await db.query(`UPDATE inventory_feed SET quantity = 0, in_stock = FALSE, updated_at = NOW() WHERE variation_id = $1`, [variationId]);
    return { ok: true, bought };
}

/** The packs named in whatnot_sync.packs_drop. One that fails stays asked for, and is tried again next time. */
export async function dropAllAsked() {
    const asked = (await db.queryOne(`SELECT packs_drop FROM whatnot_sync WHERE id = 1`))?.packs_drop;
    if (!asked || !Object.keys(asked).length) return null;
    const out = {};
    await Promise.all(Object.entries(asked).map(async ([v, keep]) => {
        const single = await db.queryOne(`SELECT id FROM whatnot_card WHERE variation_id = $1 AND kind = 'card' AND status = 'live'`, [v]);
        out[v] = await (single ? putBack(single.id) : dropPack(v, keep)).catch((e) => ({ ok: false, error: e.message }));
        if (out[v].ok) await db.query(`UPDATE whatnot_sync SET packs_drop = packs_drop - $1::text WHERE id = 1`, [v]);
    }));
    await db.query(`UPDATE whatnot_sync SET packs_result = $1::jsonb WHERE id = 1`, [JSON.stringify({ at: new Date(), dropped: out })]);
    return out;
}
