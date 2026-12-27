import "server-only";

import { squareFetch } from "@/lib/consignment/square.js";
import { db } from "@/lib/db";
import { pairSaleLines } from "@/lib/tcgplayer/line-remap.js";

// ── WHICH CARD THE BUYER ACTUALLY BOUGHT ─────────────────────────────────────────────────────────────────────
// TCGplayer's sale email names a card ("Slowpoke", Lightly Played) but not which printing, so at sale time
// square-order.js can only match by name. On 2026-12-26 an order for four DIFFERENT Slowpokes and two different
// Riolus showed one Slowpoke picture four times and one Riolu picture twice, and four cards sitting in the shop
// were nearly refunded as missing (Luke: "i only go by pictures").
//
// TCGplayer's own order (read by the phone for the address) carries the product id, number and real price of every
// line, and tcg_listing knows which of our copies was listed as that product + condition. So when the order is read,
// the lines are rewritten from it: picture, number, price, and which copy is sold.

const productImage = (pid) => `https://product-images.tcgplayer.com/fit-in/437x437/${pid}.jpg`;
// The listings a sale closes are closed seconds after it is recorded; a wrong guess is only undone inside this window.
const SALE_WINDOW_MS = 10 * 60 * 1000;

/**
 * "Pokemon - EX Team Rocket Returns: Slowpoke - #76/109 - Lightly Played" → { name: "Slowpoke - #76/109", condition }.
 * The email's names say where the card name starts: set names and card names can both contain ": ".
 * ⚠️ The name stays exactly as TCGplayer spells it: the app's partial refund finds the line by it (TcgClient.kt).
 */
export function splitProductName(full, emailItems = []) {
    const text = String(full || "").trim();
    const hit = emailItems
        .filter((i) => i?.name && i?.condition && text.endsWith(` - ${i.condition}`))
        .map((i) => ({ i, at: text.lastIndexOf(`: ${i.name} - `) }))
        .filter((h) => h.at >= 0)
        .sort((a, b) => b.i.name.length - a.i.name.length)[0];
    if (hit) {
        return { name: text.slice(hit.at + 2, text.length - hit.i.condition.length - 3), condition: hit.i.condition };
    }
    const cut = text.lastIndexOf(" - ");
    const head = cut > 0 ? text.slice(0, cut) : text;
    const colon = head.lastIndexOf(": ");
    return { name: colon >= 0 ? head.slice(colon + 2) : head, condition: cut > 0 ? text.slice(cut + 3) : "" };
}

function asArray(json) {
    if (Array.isArray(json)) return json;
    try { return JSON.parse(json || "[]"); } catch { return []; }
}

/** Works out the corrected lines without writing anything. Null = nothing to correct. */
export async function planOrderLines(orderNumber, order) {
    const products = (order?.products || []).filter((p) => p?.productId && p?.name);
    if (!orderNumber || order?.orderNumber !== orderNumber || !products.length) return null;
    const sale = await db.queryOne(`SELECT * FROM tcg_sale WHERE order_number = $1`, [orderNumber]);
    const shop = await db.queryOne(`SELECT id, items_json, fulfillment_status, status FROM shop_orders WHERE tcg_order_number = $1`, [orderNumber]);
    if (!sale || !shop || shop.fulfillment_status !== "unfulfilled" || shop.status !== "completed") return null;
    const items = asArray(shop.items_json);
    // Already corrected, or a card on it was already refunded here: leave it as it is.
    if (items.some((i) => i.tcgProductId || i.outOfStock || i.shortQuantity)) return null;

    const guessed = [...new Set(asArray(sale.lines).map((l) => l.variationId).filter(Boolean))];
    const saleAt = new Date(sale.created_at);
    const windowEnd = new Date(saleAt.getTime() + SALE_WINDOW_MS);
    // Copies that could be this sale's: still listed since before it, or closed by it.
    const copies = await db.query(
        `SELECT l.variation_id, l.product_id, l.condition, l.quantity, l.active, l.listed_at, f.image_url, f.category_names
           FROM tcg_listing l LEFT JOIN inventory_feed f ON f.variation_id = l.variation_id
          WHERE l.product_id = ANY($1)
            AND ((l.active AND l.listed_at <= $2)
                 OR (l.variation_id = ANY($3) AND l.ended_reason = 'sold_tcg' AND l.ended_at BETWEEN $2 AND $4))
          ORDER BY l.active ASC, l.listed_at`,
        [products.map((p) => String(p.productId)), saleAt, guessed, windowEnd]
    );
    const used = new Set();
    const sold = [];
    const wanted = products.map((p) => {
        const qty = Math.max(1, Math.round(Number(p.quantity) || 1));
        return { p, ...splitProductName(p.name, asArray(sale.items)), qty, need: qty, mine: [] };
    });
    // Exact condition for every line first; then the same card in another condition (its row was moved since).
    for (const exact of [true, false]) {
        for (const w of wanted) {
            for (const c of copies) {
                if (w.need <= 0) break;
                if (used.has(c.variation_id) || String(c.product_id) !== String(w.p.productId)) continue;
                if (exact && c.condition !== w.condition) continue;
                const take = c.active ? Math.min(w.need, Math.max(1, Number(c.quantity) || 1)) : 1;
                used.add(c.variation_id);
                w.mine.push(c);
                if (c.active) sold.push({ variationId: c.variation_id, take });
                w.need -= take;
            }
        }
    }
    const lines = wanted.map(({ p, name, condition, qty, mine }) => {
        const cents = Math.round(Number(p.extendedPrice) * 100);
        return {
            name, condition, qty, cents: Number.isFinite(cents) ? cents : null,
            productId: String(p.productId), variationId: mine[0]?.variation_id || null,
            imageUrl: mine[0]?.image_url || productImage(p.productId),
            categoryName: mine[0]?.category_names || null,
        };
    });
    const newItems = lines.map((l) => ({
        name: `${l.name} (${l.condition})`,
        quantity: l.qty,
        priceCents: l.cents != null ? Math.round(l.cents / l.qty) : null,
        lineTotalCents: l.cents,
        catalogObjectId: l.variationId,
        imageUrl: l.imageUrl,
        categoryName: l.categoryName,
        tcgProductId: l.productId,
    }));
    return {
        orderNumber, shopOrderId: shop.id, saleAt, windowEnd, items: newItems, sold,
        lines: lines.map(({ name, condition, qty, cents, variationId, productId }) => ({ name, condition, qty, cents, variationId, productId })),
        // Closed as sold on the strength of the name alone, and not what was bought: still listed on TCGplayer.
        reopen: guessed.filter((v) => !used.has(v)),
    };
}

/** Rewrites an order's lines from TCGplayer's own order, and closes the copies that really sold. */
export async function correctOrderLines(orderNumber, order) {
    const plan = await planOrderLines(orderNumber, order);
    if (!plan) return { corrected: false };
    // The guard makes a second phone reading the same order at the same moment a no-op.
    const row = await db.queryOne(
        `UPDATE shop_orders SET items_json = $2::jsonb, catalog_object_id = $3, item_name = $4, updated_at = NOW()
          WHERE id = $1 AND fulfillment_status = 'unfulfilled' AND items_json::text NOT LIKE '%tcgProductId%' RETURNING id`,
        [plan.shopOrderId, JSON.stringify(plan.items), plan.items[0].catalogObjectId || "TCGPLAYER", plan.items[0].name]
    );
    if (!row) return { corrected: false };
    await db.query(`UPDATE tcg_sale SET lines = $2 WHERE order_number = $1`, [orderNumber, JSON.stringify(plan.lines)]);
    for (const s of plan.sold) {
        await db.query(
            `UPDATE tcg_listing SET quantity = GREATEST(0, quantity - $2), active = quantity - $2 > 0,
                    ended_at = CASE WHEN quantity - $2 > 0 THEN ended_at ELSE NOW() END,
                    ended_reason = CASE WHEN quantity - $2 > 0 THEN ended_reason ELSE 'sold_tcg' END
              WHERE variation_id = $1 AND active`,
            [s.variationId, s.take]
        );
    }
    if (plan.reopen.length) {
        await db.query(
            `UPDATE tcg_listing SET active = TRUE, quantity = GREATEST(1, quantity), ended_at = NULL, ended_reason = NULL
              WHERE variation_id = ANY($1) AND NOT active AND ended_reason = 'sold_tcg' AND ended_at BETWEEN $2 AND $3`,
            [plan.reopen, plan.saleAt, plan.windowEnd]
        );
    }
    // The order itself is right by now: a report that couldn't be re-pointed must not undo that.
    await remapSquareLines(orderNumber).catch((e) => console.error("tcg square lines", orderNumber, e?.message));
    return { corrected: true, reopened: plan.reopen.length, unmatched: plan.lines.filter((l) => !l.variationId).length };
}

/** Points the sale's Square lines at the corrected cards, so category, name and cost follow in every report. */
export async function remapSquareLines(orderNumber) {
    const sale = await db.queryOne(`SELECT square_order_id, items, lines FROM tcg_sale WHERE order_number = $1`, [orderNumber]);
    if (!sale?.square_order_id) return 0;
    const { order } = await squareFetch(`/v2/orders/${sale.square_order_id}`);
    const pairs = pairSaleLines({ items: asArray(sale.items), lines: asArray(sale.lines), squareLines: order?.line_items });
    if (!pairs.length) return 0;
    const cat = await squareFetch("/v2/catalog/batch-retrieve", {
        method: "POST", body: JSON.stringify({ object_ids: pairs.map((p) => p.variationId), include_related_objects: true }),
    });
    const itemName = new Map((cat?.related_objects || []).filter((o) => o.type === "ITEM").map((o) => [o.id, o.item_data?.name]));
    const nameOf = new Map((cat?.objects || []).map((v) => [v.id, itemName.get(v.item_variation_data?.item_id)]));
    let n = 0;
    for (const { uid, variationId } of pairs) {
        if (!nameOf.get(variationId)) continue;
        await db.query(
            `INSERT INTO sale_line_remap (order_id, line_uid, variation_id, item_name, note) VALUES ($1, $2, $3, $4, $5)
             ON CONFLICT (order_id, line_uid) DO UPDATE SET variation_id = $3, item_name = $4, note = $5`,
            [sale.square_order_id, uid, variationId, nameOf.get(variationId), `TCGplayer ${orderNumber}`]
        );
        // Costed already as the card first guessed: drop it, and the next read costs the right one.
        await db.query(`DELETE FROM cogs_fifo_cost WHERE order_id = $1 AND line_uid = $2 AND variation_id <> $3`,
            [sale.square_order_id, uid, variationId]);
        n++;
    }
    return n;
}
