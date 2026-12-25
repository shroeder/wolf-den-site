import "server-only";

import { db } from "@/lib/db";

// ── A TCGPLAYER SALE, IN THE SHIP QUEUE ──────────────────────────────────────────────────────────────────────
// The admin/employee app's Orders screen is where the shop already packs, scans the label and marks orders
// shipped, and its "orders waiting" reminder already nags about anything unfulfilled. So a TCGplayer sale gets
// a shop_orders row and lands in that same list, instead of a second queue somebody has to remember to look at.
//
// What is DIFFERENT about it, and why each piece is set the way it is:
//   - status 'completed': the Orders screen lists paid orders. The money is already in Square (square-order.js)
//     as its own order; this row carries no square_payment_id, so nothing that reads shop_orders for money
//     (FIFO's item lookup, the "Shop order <uuid>" expansion) ever sees it.
//   - inventory_adjusted_at set: the listing already took the card out of Square stock; nothing may take it again.
//   - no address: TCGplayer's sale email does not carry the buyer's address. It is on the packing slip in the
//     TCGplayer seller portal, so the app shows an "Open on TCGplayer" button instead of buying a label.
//   - no customer email: marking it shipped must not try to email anybody — TCGplayer tells its own buyer.
export async function queueTcgSaleForShipping(orderNumber) {
    const sale = await db.queryOne(`SELECT * FROM tcg_sale WHERE order_number = $1`, [orderNumber]);
    if (!sale || sale.shop_order_id) return null;

    const lines = Array.isArray(sale.lines) && sale.lines.length
        ? sale.lines
        : (sale.items || []).map((i) => ({ name: i.name, condition: i.condition, qty: i.qty, variationId: null, cents: null }));
    const ids = lines.map((l) => l.variationId).filter(Boolean);
    const feed = ids.length
        ? await db.query(`SELECT variation_id, image_url, category_names FROM inventory_feed WHERE variation_id = ANY($1)`, [ids])
        : [];
    const byId = new Map(feed.map((r) => [r.variation_id, r]));
    // A line not matched to a Square item has no Square picture: TCGplayer's own, by the product's exact name
    // (Luke, 2026-12-24: "Doesnt show picture, need picture", Pikachu - 94/123 (Diamond & Pearl)).
    const unpictured = lines.filter((l) => !byId.get(l.variationId)?.image_url).map((l) => l.name).filter(Boolean);
    const cat = unpictured.length
        ? await db.query(`SELECT DISTINCT ON (name) name, image_url, set_id, number FROM tcg_cards WHERE name = ANY($1) AND image_url IS NOT NULL ORDER BY name, id`, [unpictured])
        : [];
    // TCGplayer has no picture yet for some new printings: the URL answers 403 (Luke, 2026-12-25: "Cant see pic",
    // Oshawott (Master Ball Pattern)). Same set + same number is the same artwork, so borrow a sibling's picture.
    const byName = new Map();
    for (const r of cat) byName.set(r.name, await workingImage(r));

    const items = lines.map((l) => {
        const qty = Number(l.qty) || 1;
        const f = byId.get(l.variationId);
        return {
            name: `${l.name} (${l.condition})`,
            quantity: qty,
            priceCents: l.cents != null ? Math.round(l.cents / qty) : null,
            lineTotalCents: l.cents ?? null,
            catalogObjectId: l.variationId || null,
            imageUrl: f?.image_url || byName.get(l.name) || null,
            categoryName: Array.isArray(f?.category_names) ? f.category_names[0] || null : null,
        };
    });
    const total = Number(sale.total_cents) || 0;
    const shipping = 99;

    const row = await db.queryOne(
        `INSERT INTO shop_orders (
            catalog_object_id, item_name, quantity, subtotal_cents, online_fee_cents, total_cents, shipping_cents,
            idempotency_key, items_json, fulfillment_mode, shipping_validation_status, customer_name,
            status, inventory_adjusted_at, tcg_order_number, tcg_ship_by, created_at
        ) VALUES ($1, $2, $3, $4, 0, $5, $6, $7, $8::jsonb, 'shipping', 'not_required', 'TCGplayer buyer',
                  'completed', NOW(), $9, $10, $11)
        ON CONFLICT (tcg_order_number) WHERE tcg_order_number IS NOT NULL DO NOTHING
        RETURNING id`,
        [
            items[0]?.catalogObjectId || "TCGPLAYER", items[0]?.name || "TCGplayer order",
            items.reduce((s, i) => s + i.quantity, 0), Math.max(0, total - shipping), total, shipping,
            `tcg-${orderNumber}`, JSON.stringify(items), orderNumber, sale.ship_by, sale.created_at,
        ]
    );
    const id = row?.id || (await db.queryOne(`SELECT id FROM shop_orders WHERE tcg_order_number = $1`, [orderNumber]))?.id;
    if (id) await db.query(`UPDATE tcg_sale SET shop_order_id = $2 WHERE order_number = $1`, [orderNumber, id]);
    // THE alert for a TCGplayer sale. Sent here, when the order is actually on the phone's Orders screen, and
    // shaped exactly like a web order's (same sound, taps into Orders). Luke: "We just want to know when orders
    // happen." Only on the insert that created the row, so a retry never re-alerts.
    if (row?.id) {
        const { sendAdminPush } = await import("@/lib/push/send.js");
        const res = await sendAdminPush({
            title: "🛒 New TCGplayer order",
            body: `${items.map((i) => i.name).join(", ")} · $${(total / 100).toFixed(2)} · Ship`,
            route: "shopOrders",
            data: { orderId: row.id },
            sound: { kind: "order" },
            channels: ["full", "employee"],
        }).catch((e) => ({ error: String(e?.message || e) }));
        console.log("tcg order push", orderNumber, JSON.stringify(res));
    }
    // The address and TCGplayer's real fee are only on its order page: the driver copies them over.
    const { enqueueTcgTask } = await import("@/lib/tcgplayer/tasks.js");
    await enqueueTcgTask("fetch_order", { order: orderNumber }, `fetch:${orderNumber}`).catch(() => {});
    // Sold there, so these copies are no longer listed.
    for (const vid of ids) {
        await db.query(
            `UPDATE tcg_listing SET active = FALSE, quantity = 0, ended_at = NOW(), ended_reason = 'sold_tcg'
              WHERE variation_id = $1 AND active`, [vid]
        ).catch(() => {});
    }
    return id;
}

/** Queue every recorded sale not yet in the ship queue. */
export async function queueTcgSalesForShipping() {
    const pending = await db.query(`SELECT order_number FROM tcg_sale WHERE shop_order_id IS NULL ORDER BY created_at`);
    const out = [];
    for (const { order_number } of pending) {
        try { out.push({ order: order_number, shopOrderId: await queueTcgSaleForShipping(order_number) }); }
        catch (err) { out.push({ order: order_number, error: String(err?.message || err) }); }
    }
    return out;
}

async function loads(url) {
    try {
        const res = await fetch(url, { method: "HEAD", signal: AbortSignal.timeout(4000) });
        return res.ok;
    } catch {
        return false;
    }
}

async function workingImage(card) {
    if (await loads(card.image_url)) return card.image_url;
    if (!card.set_id || !card.number) return card.image_url;
    const sibs = await db.query(
        `SELECT image_url FROM tcg_cards WHERE set_id = $1 AND number = $2 AND image_url IS NOT NULL AND image_url <> $3 ORDER BY id`,
        [card.set_id, card.number, card.image_url]
    );
    for (const s of sibs) if (await loads(s.image_url)) return s.image_url;
    return card.image_url;
}
