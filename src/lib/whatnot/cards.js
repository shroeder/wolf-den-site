import "server-only";

import { randomUUID } from "node:crypto";

import { getInventoryCounts } from "@/lib/consignment/square";
import { db } from "@/lib/db";
import { setCounts } from "@/lib/tcgplayer/listing.js";
import { connected, whatnot, WhatnotError } from "@/lib/whatnot/client.js";

// ── CARDS FOR A WHATNOT SHOW ─────────────────────────────────────────────────────────────────────────────────
// The app photographs front and back, matches the card to its Square item, and saves it here (migrations/537). Putting
// it in the show makes one Whatnot auction per physical card and takes that one copy out of Square's count, so it
// can't also sell in the store or online. Unsold afterwards: putBack() takes it out of the show and restores the copy.
// The API can't start an auction; that's done live, in Whatnot.

// Whatnot's published category ids (github.com/Whatnot-Inc/product-taxonomy). 138 = "Kickstarter & Other Cards".
const CATEGORY = [[/pok/i, "2"], [/magic/i, "9"], [/yu-?gi/i, "8"], [/one piece/i, "567"], [/dragon ball/i, "12"],
    [/star wars/i, "467"], [/riftbound/i, "2015"]];
const categoryId = (game) => CATEGORY.find(([rx]) => rx.test(game))?.[1] || "138";

const CONDITION_ATTR = "84";
const POKEMON_LANGUAGE_ATTR = "937";
// Whatnot's own spelling is "Light Played".
const CONDITION = { NM: ["Near Mint", "Near Mint"], LP: ["Light Played", "Lightly Played"], MP: ["Moderately Played", "Moderately Played"],
    HP: ["Heavily Played", "Heavily Played"], DMG: ["Damaged", "Damaged"] };
const conditionOf = (name) => CONDITION[name.match(/\b(NM|LP|MP|HP|DMG)\b(?=\s*(\([^)]*\))?\s*$)/)?.[1]] || null;
const languageOf = (name) => name.match(/\((Japanese|German|French|Italian|Spanish|Portuguese|Korean|Dutch|Polish)\)/i)?.[1] || "English";

const PROFILE_NAME = "Wolf Den single card";
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const patch = (id, sets, values = []) =>
    db.query(`UPDATE whatnot_card SET ${sets}, updated_at = NOW() WHERE id = $1`, [id, ...values]);

export async function upcomingShows() {
    const [live, scheduled] = await Promise.all(["live", "scheduled"].map((s) => whatnot(`/shows?status=${s}&limit=20`)));
    return [...(live.data || []), ...(scheduled.data || [])]
        .map((s) => ({
            id: s.id, title: s.title, status: s.status, startsAt: s.scheduled_start_at,
            when: s.status === "live" ? "Live now" : s.scheduled_start_at
                ? new Date(s.scheduled_start_at).toLocaleString("en-US", { timeZone: "America/Chicago", weekday: "short", month: "short", day: "numeric", hour: "numeric", minute: "2-digit" })
                : "",
        }))
        .sort((a, b) => String(a.startsAt).localeCompare(String(b.startsAt)));
}

export async function listCards() {
    return db.query(
        `SELECT id::float AS id, variation_id AS "variationId", name, store_price::float AS "storePrice", start_price AS "startPrice",
                front_url AS front, back_url AS back, show_id AS "showId", last_error AS "lastError",
                CASE WHEN status = 'publishing' AND updated_at < NOW() - interval '2 minutes' THEN 'ready' ELSE status END AS status
           FROM whatnot_card
          WHERE kind = 'card' AND (status IN ('ready', 'publishing', 'live') OR (status = 'sold' AND updated_at > NOW() - interval '3 days'))
          ORDER BY id DESC LIMIT 500`
    );
}

export async function addCard({ variationId, productId, name, game, storePrice, startPrice, front, back }) {
    if (!variationId) return { ok: false, error: `${name || "That card"} isn't in Square. Add it there first.` };
    if (!/^https:\/\//.test(front || "") || !/^https:\/\//.test(back || "")) return { ok: false, error: "Both photos are needed." };
    const row = await db.queryOne(
        `INSERT INTO whatnot_card (variation_id, tcg_product_id, name, game, store_price, start_price, front_url, back_url)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8) RETURNING id::float AS id`,
        [variationId, Number(productId) || null, name, game || "", storePrice ?? null, Math.max(1, Math.round(Number(startPrice) || 1)), front, back]
    );
    return { ok: true, id: row.id };
}

export async function setStartPrice(id, price) {
    const p = Math.round(Number(price));
    if (!(p >= 1)) return { ok: false, error: "The starting bid has to be at least $1." };
    const row = await db.queryOne(
        `UPDATE whatnot_card SET start_price = $2, updated_at = NOW() WHERE id = $1 AND kind = 'card' AND status = 'ready' RETURNING id`, [id, p]);
    return row ? { ok: true } : { ok: false, error: "That card is already in the show." };
}

/** Every waiting card's starting bid at once: a percentage of its store price, whole dollars, never under $1 (0 = $1 each). */
export async function setAllStartPrices(percent) {
    const pct = Number(percent);
    if (!(pct >= 0 && pct <= 500)) return { ok: false, error: "Pick a percentage between 0 and 500." };
    // A card with no store price keeps the bid it has: there's nothing to take a percentage of.
    await db.query(
        `UPDATE whatnot_card SET start_price = GREATEST(1, ROUND(COALESCE(store_price, 0) * $1::numeric / 100))::int, updated_at = NOW()
          WHERE kind = 'card' AND status = 'ready' AND (store_price IS NOT NULL OR $1::numeric = 0)`, [pct]);
    return { ok: true };
}

/** This one copy leaves Square's count, or says why it can't. */
async function takeFromSquare(card) {
    const listed = await db.queryOne(`SELECT 1 FROM tcg_listing WHERE variation_id = $1 AND active`, [card.variation_id]);
    if (listed) throw new WhatnotError("It's listed on TCGplayer. Delist it there first, or it could sell twice.", 409);
    const feed = await db.queryOne(`SELECT consigned FROM inventory_feed WHERE variation_id = $1`, [card.variation_id]);
    if (feed?.consigned) throw new WhatnotError("It's a consignor's card, so a Whatnot sale wouldn't pay them. Leave it out.", 409);
    const have = (await getInventoryCounts([card.variation_id])).get(card.variation_id) || 0;
    if (have < 1) throw new WhatnotError("Square says none in stock. Fix the count there first.", 409);
    await setCounts([{ variationId: card.variation_id, quantity: have - 1 }], `wn-out-${card.id}-${Date.now()}`);
    await patch(card.id, "stock_out = TRUE");
}

export async function returnToSquare(card) {
    const have = (await getInventoryCounts([card.variation_id])).get(card.variation_id) || 0;
    await setCounts([{ variationId: card.variation_id, quantity: have + 1 }], `wn-back-${card.id}-${Date.now()}`);
    await patch(card.id, "stock_out = FALSE");
}

const ounces = (w) => Number(w?.value) * ({ ounce: 1, pound: 16, gram: 0.03527, kilogram: 35.27 }[w?.unit] ?? NaN);

/**
 * Whatnot's own light profile when one is known, else ours. First-Class letter mail (about $1 against $3-4) isn't
 * offered on listings with a custom shipping profile. The API lists only the seller's own profiles, so Whatnot's is
 * found on a listing made by hand in Whatnot with one of its standard weights.
 */
async function shippingProfile() {
    const { data: products } = await whatnot("/products?limit=50");
    const theirs = (products || []).map((p) => p.dimension_profile)
        .filter((d) => d?.id && d.ownership === "whatnot" && d.active !== false && ounces(d.weight) <= 1)
        .sort((a, b) => ounces(b.weight) - ounces(a.weight))[0];
    if (theirs) return { id: theirs.id };
    const { data } = await whatnot("/shipping/dimension_profiles?limit=50");
    const mine = (data || []).find((p) => p.name?.startsWith(PROFILE_NAME) && p.active !== false);
    if (mine) return { id: mine.id };
    return { name: PROFILE_NAME, weight: { value: 1, unit: "ounce" }, dimensions: { length: 7, width: 5, height: 0.5, unit: "inch" } };
}

async function createProduct(card) {
    const cond = conditionOf(card.name);
    const category = categoryId(card.game);
    const attributes = [];
    if (cond) attributes.push({ id: CONDITION_ATTR, value: cond[0] });
    if (category === "2") attributes.push({ id: POKEMON_LANGUAGE_ATTR, value: languageOf(card.name) });
    const product = await whatnot("/products", {
        method: "POST",
        body: {
            title: card.name,
            description: [cond && `Condition: ${cond[1]}.`, "The photos show the front and back of the actual card you'll receive."].filter(Boolean).join(" "),
            external_id: `wolfden-${card.id}`,
            category: { id: category },
            attributes,
            media: [{ url: card.front_url, alt: "Front" }, { url: card.back_url, alt: "Back" }],
            dimension_profile: await shippingProfile(),
        },
    });
    await patch(card.id, "whatnot_product_id = $2", [product.id]);
    return product.id;
}

export async function publish(id, showId) {
    if (!showId) return { ok: false, error: "Pick a show first." };
    if (!connected()) return { ok: false, error: "The Whatnot key isn't set up yet." };
    // One attempt at a time: a double tap must not make two auctions of one card.
    const card = await db.queryOne(
        `UPDATE whatnot_card SET status = 'publishing', last_error = NULL, updated_at = NOW()
          WHERE id = $1 AND kind = 'card' AND (status = 'ready' OR (status = 'publishing' AND updated_at < NOW() - interval '2 minutes')) RETURNING *`, [id]);
    if (!card) return { ok: false, error: "That card is already going up or in a show." };
    let out = card.stock_out;
    try {
        // Square first: a card that can't be spared never reaches Whatnot.
        if (!out) { await takeFromSquare(card); out = true; }
        const productId = card.whatnot_product_id || await createProduct(card);
        const variantId = card.whatnot_variant_id || (await whatnot(`/products/${productId}/variants`)).data?.[0]?.id;
        if (!variantId) throw new WhatnotError("Whatnot made the listing without anything to price. Try again.", 409);
        await patch(card.id, "whatnot_variant_id = $2", [variantId]);
        await whatnot(`/products/${productId}/variants`, {
            method: "PATCH",
            body: { variants: [{ id: variantId, external_id: card.variation_id, price: { amount: `${card.start_price}.00`, currency: "USD" } }] },
        });
        const inv = await whatnot("/inventory/set", {
            method: "POST", body: { items: [{ variant_id: variantId, quantity: 1, idempotency_key: randomUUID() }] },
        });
        const st = inv.results?.[0]?.status;
        if (st !== "applied" && st !== "already_applied") throw new WhatnotError(`Whatnot wouldn't set the stock (${st || "no answer"}).`, 409);
        // Photos import in the background, and a listing can't go up without one. Wait for both, then go; if the
        // back never arrives, stop rather than list a card with half its evidence.
        let photos = 0;
        for (let i = 0; i < 12 && photos < 2; i++) {
            if (i) await sleep(2000);
            photos = (await whatnot(`/products/${productId}`)).media?.length || 0;
        }
        if (photos < 2) throw new WhatnotError(`Whatnot has only loaded ${photos} of the 2 photos. Try again in a minute.`, 409);
        await whatnot(`/merchandising/products/${productId}`, {
            method: "POST", body: { transaction_type: "auction", shows: { strategy: "REPLACE", show_ids: [showId] } },
        });
        await patch(card.id, "status = 'live', show_id = $2", [showId]);
        return { ok: true };
    } catch (e) {
        // A clear refusal means it isn't up: give the copy back. No answer (timeout, 5xx) means it might be, so the
        // copy stays held and the next try carries on from here.
        const refused = e instanceof WhatnotError && e.status < 500;
        if (refused && out) {
            await returnToSquare(card).catch((err) => { e.message += ` Its Square count also needs +1 (${err.message}).`; });
        }
        const why = e instanceof WhatnotError ? e.message : `Didn't finish: ${e.message}`;
        await patch(card.id, "status = 'ready', last_error = $2", [why.slice(0, 400)]);
        return { ok: false, error: why };
    }
}

/** No longer for sale on Whatnot. The listing itself stays there, out of every show. */
export async function leaveShow(card) {
    await whatnot(`/merchandising/products/${card.whatnot_product_id}`, {
        method: "POST", body: { shows: { strategy: "REPLACE", show_ids: [] } },
    });
}

/** After the show: sold cards are marked sold; an unsold one leaves the show and goes back into Square's count. */
export async function putBack(id) {
    const card = await db.queryOne(`SELECT * FROM whatnot_card WHERE id = $1 AND kind = 'card' AND status = 'live'`, [id]);
    if (!card) return { ok: false, error: "That card isn't in a show." };
    const v = (await whatnot(`/products/${card.whatnot_product_id}/variants`)).data?.find((x) => x.id === card.whatnot_variant_id);
    if (!v) return { ok: false, error: "Couldn't find it on Whatnot, so nothing was changed. Check it there." };
    // Its orders say more than the count: a failed payment can leave 0 there on a card we still have.
    const orders = (await db.query(
        `SELECT status FROM whatnot_order WHERE lines @> jsonb_build_array(jsonb_build_object('cardId', $1::int))`, [card.id])).map((o) => o.status);
    if (orders.includes("pending")) return { ok: false, error: "A buyer's payment for it is still going through. Try again in a few minutes." };
    const gone = v.inventory.available_quantity < 1 && !(orders.length && orders.every((s) => s === "failed" || s === "cancelled"));
    if (gone) {
        await patch(card.id, "status = 'sold'");
        return { ok: true, sold: true };
    }
    await leaveShow(card);
    const claimed = await db.queryOne(
        `UPDATE whatnot_card SET status = 'ready', show_id = NULL, updated_at = NOW() WHERE id = $1 AND status = 'live' RETURNING id`, [id]);
    if (claimed && card.stock_out) await returnToSquare(card);
    return { ok: true, sold: false };
}

export async function removeCard(id) {
    const card = await db.queryOne(`SELECT * FROM whatnot_card WHERE id = $1 AND kind = 'card' AND status = 'ready'`, [id]);
    if (!card) return { ok: false, error: "Take it out of the show first." };
    // Its Whatnot draft goes too. 404 = already gone.
    if (card.whatnot_product_id) {
        await whatnot(`/products/${card.whatnot_product_id}`, { method: "DELETE" }).catch((e) => { if (e.status !== 404) throw e; });
    }
    if (card.stock_out) await returnToSquare(card);
    await patch(card.id, "status = 'removed'");
    return { ok: true };
}
