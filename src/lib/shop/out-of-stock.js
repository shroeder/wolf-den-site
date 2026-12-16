import "server-only";

import { randomBytes } from "crypto";

import { getSquareLocationId, squareFetch } from "@/lib/consignment/square";
import { db } from "@/lib/db";
import { addCredit } from "@/lib/marketplace/store-credit.js";
import { enqueueTcgTask } from "@/lib/tcgplayer/tasks.js";

// ── WE SOLD A CARD WE DON'T HAVE ─────────────────────────────────────────────────────────────────────────────
// Luke, 2026-12-16: "a common occurrence is that we just don't have the cards". The order is refunded by the
// cancel route; this is the rest of it. The card is not on the shelf, so Square must stop selling it and
// TCGplayer must stop listing it, or the next buyer gets the same apology.

export const APOLOGY_CREDIT_CENTS = 500;

function parseItems(itemsJson) {
    try {
        return Array.isArray(itemsJson) ? itemsJson : JSON.parse(itemsJson || "[]");
    } catch {
        return [];
    }
}

/** Every card in the order: Square count to 0, and every copy off TCGplayer (queued; the app does it). */
export async function zeroOutOrderStock(order) {
    const ids = [...new Set(parseItems(order.items_json).map((i) => String(i?.catalogObjectId || "").trim()))]
        .filter((id) => id && id !== "cart");
    if (!ids.length) return { zeroed: 0, delisted: 0 };

    const now = new Date().toISOString();
    await squareFetch("/v2/inventory/changes/batch-create", {
        method: "POST",
        body: JSON.stringify({
            idempotency_key: `oos-${order.id}`,
            changes: ids.map((id) => ({
                type: "PHYSICAL_COUNT",
                physical_count: {
                    catalog_object_id: id, state: "IN_STOCK", location_id: getSquareLocationId(),
                    quantity: "0", occurred_at: now,
                },
            })),
        }),
    });

    let delisted = 0;
    for (const id of ids) {
        // Any listing of this card, active or not: a card sold on TCGplayer may already have closed its row,
        // and its leftover copies are still up there. removeCopies clamps, so a big qty means "all of them".
        const l = await db.queryOne(
            `SELECT product_id, condition FROM tcg_listing WHERE variation_id = $1 ORDER BY active DESC LIMIT 1`, [id]
        );
        if (!l) continue;
        await enqueueTcgTask(
            "delist",
            { productId: l.product_id, condition: l.condition, qty: 9999, variationId: id, why: `out of stock, order ${order.id}` },
            `oos:${order.id}:${id}`
        );
        await db.query(
            `UPDATE tcg_listing SET quantity = 0, active = false, ended_at = COALESCE(ended_at, NOW()),
                    ended_reason = COALESCE(ended_reason, 'out_of_stock')
              WHERE variation_id = $1 AND active`,
            [id]
        );
        delisted++;
    }
    return { zeroed: ids.length, delisted };
}

/** The one-time $5 for this order. Asking twice returns the same link. */
export async function apologyCreditToken(orderId, cents = APOLOGY_CREDIT_CENTS) {
    const token = randomBytes(18).toString("base64url");
    const row = await db.queryOne(
        `INSERT INTO shop_apology_credit (token, order_id, cents) VALUES ($1, $2, $3)
         ON CONFLICT (order_id) DO UPDATE SET order_id = EXCLUDED.order_id RETURNING token`,
        [token, orderId, cents]
    );
    return row.token;
}

export async function getApologyCredit(token) {
    if (!token) return null;
    return db.queryOne(`SELECT token, cents, claimed_by, claimed_at FROM shop_apology_credit WHERE token = $1`, [token]);
}

/** Claim it for this member. Atomic: two taps, or two people with the same email, get it once between them. */
export async function claimApologyCredit(token, buyerId) {
    const row = await db.queryOne(
        `UPDATE shop_apology_credit SET claimed_by = $2, claimed_at = NOW()
          WHERE token = $1 AND claimed_at IS NULL RETURNING cents, order_id`,
        [token, buyerId]
    );
    if (!row) {
        const existing = await getApologyCredit(token);
        return { ok: false, error: existing ? "already_claimed" : "not_found" };
    }
    const balance = await addCredit(buyerId, row.cents, "out_of_stock_apology", String(row.order_id));
    return { ok: true, cents: row.cents, balanceCents: balance };
}
