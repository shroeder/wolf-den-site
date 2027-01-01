import "server-only";

import { randomUUID } from "node:crypto";

import { db } from "@/lib/db";
import { INSURE_OVER_CENTS, getShippingRates, insuranceCostCents, isEasyPostEnabled } from "@/lib/shipping/easypost";
import { trackActivity } from "@/lib/marketplace/activity.js";
import { tierByKey } from "@/lib/marketplace/pack-rarity.js";
import { releasableAt } from "@/lib/marketplace/packs.js";
import { addCredit, spendCredit } from "@/lib/marketplace/store-credit.js";
import { buyBackCents } from "@/lib/marketplace/buyback.js";
import { completeBuyBack } from "@/lib/marketplace/vault-restock.js";
import { poolByKey } from "@/lib/marketplace/pack-pools.js";
import { vaultOpenFor } from "@/lib/marketplace/vault-gate.js";
import { sendVaultSoldEmail, sendVaultWarningEmail } from "@/lib/marketplace/email.js";
import { sendWebPush } from "@/lib/push/web-push.js";
import { VAULT_WARN_DAYS } from "@/lib/marketplace/vault-hold.js";
import { createServerLogger } from "@/lib/server-logger";

const logger = createServerLogger({ source: "api", subsystem: "vault" });

// ── THE CARD VAULT ───────────────────────────────────────────────────────────────────────────────────────────
// Cards a member pulled and kept. They can sell any of them back for store credit at any time, ship them, or
// collect them from the shop.
//
// ⚠️ A VAULT CARD IS A REAL CARD IN OUR BUILDING. Everything here moves physical stock or real money, so every
// transition is guarded on the row's current status rather than on what the client believed when it rendered.

const money = (cents) => Math.max(0, Math.round(Number(cents) || 0));
function toVaultCard(row) {
    const tier = tierByKey(row.tier);
    return {
        id: row.id,
        name: row.card_name,
        subtitle: [row.set_name, row.card_number, row.condition].filter(Boolean).join(" · "),
        setName: row.set_name,
        cardNumber: row.card_number,
        condition: row.condition,
        imageUrl: row.image_url,
        tier: row.tier,
        tierLabel: tier.label,
        glow: tier.glow,
        edge: tier.edge,
        valueCents: money(row.current_value_cents),
        // ⚠️ SENT, NOT DERIVED — the same rule as the pack payload. Two numbers live on a vault card now and
        //    they are not interchangeable: what it is WORTH, and what we would PAY for it.
        sellBackCents: buyBackCents(money(row.current_value_cents)),
        pulledValueCents: money(row.pulled_value_cents),
        status: row.status,
        orderId: row.order_id || null,
        // Null means releasable now. A date means the credit that bought it has not settled yet (§12).
        releasableAt: row.releasable_at || null,
        releasable: !row.releasable_at || new Date(row.releasable_at) <= new Date(),
        pulledAt: row.created_at,
        // ── ⚠️ THE DEADLINE IS SENT AS AN INSTANT, AND THE COUNTDOWN IS THE CLIENT'S JOB ────────────
        // Sending "2 days left" would freeze the moment the payload was built — a tab left open would sit
        // at "2 days left" through the sale itself, which is the one number on this screen that must never
        // be stale. The client ticks it. `expiresAt` is null for anything not on the clock (an ordered
        // card), and the UI reads that as "no timer" rather than as "expired".
        expiresAt: row.status === "held" ? row.expires_at || null : null,
    };
}

/**
 * ── ⚠️ THE ONLY WAY A CARD LEAVES THE VAULT INTO A MEMBER'S HANDS ────────────────────────────────────────────
 * Until this existed the vault had exactly two exits: sold back, or a member-placed order — and the order path
 * only ever went 'held' → 'on_order' → ('held' again, on cancel). NOTHING anywhere moved a card to a terminal
 * state when the member actually walked out with it.
 *
 * What that cost, on 2026-10-29: Anamarisa collected nine cards at the counter, Eric marked the shelf jobs
 * Done in the employee app, and all nine stayed 'held' in her vault — still listed, still carrying a sell-back
 * price. $122 of cards she was holding in her hand and could also have sold back to us for credit.
 *
 * Luke: "When Eric marks them as picked up or done or whatever, they should definitely get removed from her
 * card vault. Otherwise, she can just sell them back and exploit the system."
 *
 * ⚠️ 'collected' IS DELIBERATELY NOT 'sold_back'. The refund path next door reuses 'sold_back' for a missing
 * bag, which is honest there — the member got credit. Here the member got the CARD, and a row that claims we
 * bought it back would put a sale in the books that never happened. The two must stay distinguishable in the
 * ledger for exactly as long as anybody asks "where did this card go".
 *
 * ⚠️ MATCHES 'held' AND 'on_order'. A card can be handed over at the counter whether or not the member ever
 * raised an order for it, and both were sellable-after-the-fact in their own way: 'held' directly, 'on_order'
 * by cancelling the order first. Closing one door and not the other would have left the exploit intact.
 */
export async function collectVaultCards({ buyerId = null, cardIds = null, packOpenId = null, orderId = null, by = "staff" }) {
    const where = [];
    const args = [];
    if (buyerId) { args.push(buyerId); where.push(`buyer_id = $${args.length}`); }
    if (cardIds?.length) { args.push(cardIds); where.push(`id = ANY($${args.length}::uuid[])`); }
    if (packOpenId) { args.push(packOpenId); where.push(`pack_open_id = $${args.length}`); }
    if (orderId) { args.push(orderId); where.push(`order_id = $${args.length}`); }
    // ⚠️ A GUARD, NOT A CONVENIENCE. With no selector this would collect every card in the table, and the
    // callers below build their selectors from request bodies.
    if (!where.length) return [];

    args.push(String(by || "staff").slice(0, 60));
    const byArg = `$${args.length}`;
    const rows = await db.query(
        `UPDATE mkt_vault_card
         SET status = 'collected', collected_at = NOW(), collected_by = ${byArg}, updated_at = NOW()
         WHERE ${where.join(" AND ")} AND status IN ('held', 'on_order')
         RETURNING id, buyer_id, card_name, current_value_cents, order_id, pack_open_id, mystery_card_id`,
        args
    );
    // ── THE SHELF QUEUE AND SHOP ORDERS FINISH TOGETHER ──────────────────────────────────────────────────────
    // A pickup sits in both lists, and closing one left the other open: a card already handed over still read as
    // owed, one "can't find it" away from a refund (Luke, 2026-12-30: they should work "like all other normal
    // orders"). A shipping order isn't finished here; it still needs its label.
    if (rows.length) {
        await db.query(
            `UPDATE mkt_pack_pull_task t SET status = 'done', done_at = NOW(), done_by = $2
              WHERE t.status = 'open' AND t.kind IN ('pull', 'find')
                AND EXISTS (SELECT 1 FROM mkt_vault_card v WHERE v.id = ANY($1::uuid[])
                             AND v.pack_open_id = t.pack_open_id AND v.mystery_card_id = t.mystery_card_id)`,
            [rows.map((r) => r.id), String(by || "staff").slice(0, 60)]
        ).catch((e) => logger.warn("vault.collect.close_task_failed", { message: e?.message }));
        const orderIds = [...new Set(rows.map((r) => r.order_id).filter(Boolean))];
        if (orderIds.length) {
            await db.query(
                `UPDATE shop_orders o SET fulfillment_status = 'picked_up', fulfilled_at = NOW(), archived_at = NOW(), updated_at = NOW()
                  WHERE o.id = ANY($1::uuid[]) AND o.vault_order AND o.fulfillment_mode = 'pickup'
                    AND o.fulfillment_status IN ('unfulfilled', 'ready')
                    AND NOT EXISTS (SELECT 1 FROM mkt_vault_card v WHERE v.order_id = o.id AND v.status = 'on_order')`,
                [orderIds]
            ).catch((e) => logger.warn("vault.collect.finish_order_failed", { message: e?.message }));
        }
    }
    // One event per card so the member's own vault history says where it went, in the same list that
    // already shows them opening and selling. A silent disappearance is the thing support cannot answer.
    for (const r of rows) {
        await db.query(
            `INSERT INTO mkt_vault_event (buyer_id, action, credit_delta_cents, meta)
             VALUES ($1, 'collected', 0, $2)`,
            [r.buyer_id, JSON.stringify({ card: r.card_name, valueCents: r.current_value_cents, by })]
        ).catch(() => {});
    }
    return rows;
}

/** Said by every "out of stock" button on a ripped card's order: the refund for those is the pack price, on the queue. */
export const VAULT_MISSING = "This is a ripped card. If you can't find it, open Shelf Queue and mark it not found there: that refunds the pack.";

/** Everything the vault screen needs, in one read. */
export async function getVault(buyerId) {
    if (!vaultOpenFor(buyerId)) return null;

    const [cards, events, order, lifetime] = await Promise.all([
        db.query(
            `SELECT id, card_name, set_name, card_number, condition, image_url, tier,
                    pulled_value_cents, current_value_cents, status, order_id, releasable_at, created_at,
                    expires_at
             FROM mkt_vault_card
             WHERE buyer_id = $1 AND status IN ('held', 'on_order')
             ORDER BY current_value_cents DESC, created_at DESC`,
            [buyerId]
        ),
        db.query(
            `SELECT id, action, credit_delta_cents, meta, created_at
             FROM mkt_vault_event
             WHERE buyer_id = $1
             ORDER BY created_at DESC
             LIMIT 60`,
            [buyerId]
        ),
        db.query(
            `SELECT o.id, o.fulfillment_mode, o.fulfillment_status, o.status, o.tracking_number,
                    o.shipping_carrier, o.total_cents, o.created_at,
                    COUNT(v.id)::int AS card_count,
                    MIN(v.expires_at) FILTER (WHERE v.status = 'on_order') AS sells_back_at,
                    MAX(v.releasable_at) FILTER (WHERE v.status = 'on_order' AND v.releasable_at > NOW()) AS settling_until
             FROM shop_orders o
             JOIN mkt_vault_card v ON v.order_id = o.id
             WHERE v.buyer_id = $1
             GROUP BY o.id
             ORDER BY o.created_at DESC
             LIMIT 25`,
            [buyerId]
        ),
        // ── ⚠️ ITS OWN AGGREGATE, NOT A SUM OVER `events` ───────────────────────────────────────────────
        // The obvious move is to add up the sold_back rows already in hand and save a round trip. That list
        // is `LIMIT 60`, so the lifetime figure would be right for everybody until somebody's sixty-first
        // event and then silently start shrinking — a number that goes DOWN when you sell another card.
        // A quiet wrong answer costs more than a query on a page a member opened on purpose.
        //
        // It cannot come from mkt_vault_card.sold_back_cents either: selling at the reveal never creates a
        // vault card, so half the history lives only in the event table.
        db.queryOne(
            `SELECT COALESCE(SUM(credit_delta_cents), 0)::int AS cents
             FROM mkt_vault_event
             WHERE buyer_id = $1 AND action = 'sold_back' AND credit_delta_cents > 0`,
            [buyerId]
        ),
    ]);

    const mapped = cards.map(toVaultCard);
    const held = mapped.filter((c) => c.status === "held");
    const onOrder = mapped.filter((c) => c.status === "on_order");

    return {
        held,
        onOrder,
        orders: order.map((o) => ({
            id: o.id,
            mode: o.fulfillment_mode,
            fulfillmentStatus: o.fulfillment_status,
            status: o.status,
            trackingNumber: o.tracking_number,
            carrier: o.shipping_carrier,
            totalCents: money(o.total_cents),
            cardCount: o.card_count,
            createdAt: o.created_at,
            // The card's own 7 days keep running while it is on order. Cancelling after this sells it back.
            sellsBackAt: o.sells_back_at || null,
            settlingUntil: o.settling_until || null,
            // ⚠️ Luke's call: a PICKUP order can be self-cancelled right up until it is picked up — even once
            //    staff have prepared it. A prepared-then-cancelled order raises a re-file task so the cards do
            //    not sit in a holding bag the system believes are back in the vault.
            canCancel: o.fulfillment_mode === "pickup"
                && !["picked_up", "cancelled"].includes(o.fulfillment_status),
        })),
        history: events.map((e) => ({
            id: Number(e.id),
            action: e.action,
            creditDeltaCents: Number(e.credit_delta_cents || 0),
            meta: e.meta || null,
            at: e.created_at,
        })),
        totals: {
            heldCount: held.length,
            heldValueCents: held.reduce((sum, c) => sum + c.valueCents, 0),
            // ⚠️ SUMMED PER CARD, NEVER RATED ON THE TOTAL. buyBackCents rounds up to a quarter, so rating a
            //    basket once pays less than rating each card — selling five together would quietly be worth
            //    less than selling them one at a time.
            heldSellBackCents: held.reduce((sum, c) => sum + c.sellBackCents, 0),
            onOrderCount: onOrder.length,
            // Everything this member has ever taken back in credit. It only goes up, which is the point:
            // it is the one number on this screen that always reads as winning, and it is simply true.
            earnedBackCents: Number(lifetime?.cents || 0),
        },
    };
}

/**
 * Sell cards back to us for store credit, at the counter's trade rate — see buyback.js.
 *
 * ⚠️ THE CREDIT GOES OUT FIRST, AND THE SQUARE RESTOCK IS BEST-EFFORT AFTER IT. That ordering is deliberate:
 * the member's money is the part that has to be right, and a Square outage must not leave somebody holding
 * neither the card nor the credit. A restock that fails leaves a loud warning and a card for a human to put
 * back — recoverable. A credit that fails after we took the card is not.
 */
export async function sellVaultCards({ buyerId, cardIds, auto = false }) {
    // ⚠️ THE SWEEP BYPASSES THE DOOR, AND ONLY THE SWEEP. vaultOpenFor is a question about whether a member
    //    may USE the vault; closing the flag must not strand cards that are already on the clock, nor leave
    //    the shop holding singles it can no longer sell because an expiry sweep silently stopped running.
    if (!auto && !vaultOpenFor(buyerId)) return { ok: false, error: "closed" };
    const ids = (Array.isArray(cardIds) ? cardIds : []).filter(Boolean).slice(0, 50);
    if (!ids.length) return { ok: false, error: "nothing_selected" };

    // Guarded on status: a card already in an order, or already sold, cannot be sold again. The UPDATE is the
    // claim — two taps can only win once.
    const claimed = await db.query(
        `UPDATE mkt_vault_card
         SET status = 'sold_back', sold_back_at = NOW(), updated_at = NOW()
         WHERE buyer_id = $1 AND id = ANY($2::uuid[]) AND status = 'held'
         RETURNING id, card_name, set_name, card_number, condition, image_url,
                   square_variation_id, current_value_cents, tier, mystery_card_id`,
        [buyerId, ids]
    );
    if (!claimed.length) return { ok: false, error: "nothing_sellable" };

    // ── ⚠️ A CARD SOLD BACK IS NO LONGER OWED, SO ITS SHELF TASK GOES ──────────────────────────────────────
    // The reveal's sell button already did this (packs.js); this path, the vault's own sell-back and the
    // expiry sweep, did not. Five shelf singles sold back from the vault minutes after opening sat in the
    // queue for ten days as "5 cards owed to members", pushing both phones every morning (2026-11-26).
    // Same rule as the reveal: a shelf single never moved, so its `find` is simply done; a bag is still
    // sealed in the tub with our card inside, so its `pull` becomes a re-shelve.
    const soldPoolIds = claimed.map((c) => c.mystery_card_id).filter(Boolean);
    if (soldPoolIds.length) {
        await db
            .query(
                `UPDATE mkt_pack_pull_task
                    SET status = 'done', done_at = NOW(), done_by = 'system',
                        note = 'Sold back from the vault before it was found — the card never left the case'
                  WHERE status = 'open' AND kind = 'find' AND mystery_card_id = ANY($1::uuid[])`,
                [soldPoolIds]
            )
            .catch((error) => logger.warn("vault.sell.find_task_close_failed", { message: error?.message }));
        await db
            .query(
                `UPDATE mkt_pack_pull_task
                    SET kind = 'reshelve', note = 'Sold back from the vault — open the bag and re-shelve the card'
                  WHERE status = 'open' AND kind = 'pull' AND mystery_card_id = ANY($1::uuid[])`,
                [soldPoolIds]
            )
            .catch((error) => logger.warn("vault.sell.pull_task_reshelve_failed", { message: error?.message }));
    }

    // ⚠️ sold_back_cents IS WHAT WE PAID, NOT WHAT THE CARD WAS WORTH. It used to be set to
    //    current_value_cents inside the claiming UPDATE, which was correct only while the rate was 100%.
    //    Written here instead, from buyBackCents, so the column cannot silently keep meaning "market" —
    //    the History tab reads it back as "sold back for $X" and would have been off by 40% forever.
    //
    // ⚠️ AND IT IS RATED PER CARD, NEVER ON THE TOTAL. buyBackCents rounds up to a quarter, so rating a
    //    basket once pays less than rating each card and adding them up — the member would be quietly
    //    charged for selling two cards together instead of one at a time.
    const payouts = new Map(claimed.map((c) => [c.id, buyBackCents(money(c.current_value_cents))]));
    for (const card of claimed) {
        await db
            .query(`UPDATE mkt_vault_card SET sold_back_cents = $2 WHERE id = $1`, [card.id, payouts.get(card.id)])
            .catch(() => {});
    }

    const totalCents = claimed.reduce((sum, c) => sum + payouts.get(c.id), 0);
    const ref = `vault:${randomUUID()}`;
    const balanceCents = await addCredit(buyerId, totalCents, "vault_sellback", ref, {
        cards: claimed.map((c) => c.card_name),
    });

    for (const card of claimed) {
        await db
            .query(
                `INSERT INTO mkt_vault_event (buyer_id, vault_card_id, action, credit_delta_cents, meta)
                 VALUES ($1, $2, 'sold_back', $3, $4)`,
                [
                    buyerId,
                    card.id,
                    payouts.get(card.id),
                    JSON.stringify({
                        card: card.card_name, marketCents: money(card.current_value_cents),
                        // What the History tab reads to say "the time ran out" rather than implying
                        // the member pressed something they do not remember pressing.
                        ...(auto ? { auto: true, reason: "expired" } : {}),
                    }),
                ]
            )
            .catch(() => {});
    }

    // ── ⚠️ WHICH POOL EACH CARD CAME OUT OF ─────────────────────────────────────────────────────────────
    // A vault card does not carry its pool; the pool row it was pulled from does. One lookup rather than a
    // column, because this is the only place that needs it — and it is the place the category bug lived:
    // without it a Magic single re-created on this path comes back as a Pokémon one.
    const poolByCard = new Map();
    const poolRowIds = claimed.map((c) => c.mystery_card_id).filter(Boolean);
    if (poolRowIds.length) {
        const rows = await db
            .query(`SELECT id, pool FROM mystery_bag_cards WHERE id = ANY($1::uuid[])`, [poolRowIds])
            .catch(() => []);
        for (const r of rows) poolByCard.set(r.id, r.pool);
    }

    // ── The card becomes sellable again, and the trade ledger learns we bought it ──────────────────────────
    // ⚠️ THE SAME FUNCTION THE REVEAL'S SELL BUTTON CALLS. Those two were separate once and immediately
    //    disagreed: selling at the reveal restocked nothing, recorded no cost and posted no trade. One
    //    payout, one path.
    const restocked = await completeBuyBack({
        buyerId,
        cards: claimed.map((card) => ({
            squareVariationId: card.square_variation_id,
            name: card.card_name,
            subtitle: [card.set_name, card.card_number, card.condition].filter(Boolean).join(" · "),
            setName: card.set_name,
            cardNumber: card.card_number,
            condition: card.condition,
            imageUrl: card.image_url,
            // ⚠️ A VAULT CARD REMEMBERS WHICH POOL IT CAME OUT OF, through the pool row it was pulled from.
            //    This is the path the category bug actually lived on: hold a Magic single, let its sold-out
            //    item get deleted, sell it back a week later, and the restock re-creates it — as Pokémon,
            //    unless somebody says otherwise. See categoryForVariation in vault-restock.js.
            categoryName: poolByKey(poolByCard.get(card.mystery_card_id))?.category || null,
            // ⚠️ MARKET, NOT THE PAYOUT — completeBuyBack re-rates it into what we paid. The card goes back
            //    on the shelf at what it is worth.
            valueCents: money(card.current_value_cents),
            vaultCardId: card.id,
        })),
    }).catch((error) => {
        logger.error("vault.sell.buyback_failed", error, { buyerId });
        return [];
    });

    for (const { card, result } of restocked) {
        if (result?.variationId && result.variationId !== card.squareVariationId) {
            await db
                .query(`UPDATE mkt_vault_card SET square_variation_id = $2 WHERE id = $1`,
                    [card.vaultCardId, result.variationId])
                .catch(() => {});
        }
    }

    await trackActivity(buyerId, "vault_sellback", { cents: totalCents, count: claimed.length, auto }).catch(() => {});
    logger.info("vault.sell.success", { buyerId, count: claimed.length, totalCents, auto });

    return { ok: true, soldCount: claimed.length, creditedCents: totalCents, balanceCents };
}

// ── THE SWEEP ───────────────────────────────────────────────────────────────────────────────────────────────
// Luke: cards auto-sell after 7 days (vault-hold.js).
//
// ⚠️ IT CALLS sellVaultCards. IT DOES NOT WRITE A SALE. That function is four separate jobs — rate the card,
// move the credit, write the history row, put the single back on the shelf and post the trade — and a second
// implementation of "sell a vault card" would be wrong in a different way within a month. The house has paid
// for exactly this twice: the reveal's sell button and the vault's were separate once and immediately
// disagreed (restocked nothing, recorded no cost, posted no trade), and the note above sellVaultCards still
// says so. [[atomic-split-into-steps-drops-lines]]
//
// ⚠️ ONE CALL PER MEMBER, NOT PER CARD. sellVaultCards rates each card individually inside a basket, so a
// member whose three cards expire in the same hour gets one credit event and one history entry rather than
// three — and buyBackCents still rounds per card, so grouping costs them nothing.
//
// ⚠️ AND IT NEVER TOUCHES A CARD THAT IS NOT `held`. The guard is in sellVaultCards' own claiming UPDATE as
// well as in the query below, which is deliberate belt-and-braces: a card that got ordered between this
// SELECT and that UPDATE must lose the race, because the member has already decided to keep it.
/** Email and push everyone whose card sells back within VAULT_WARN_DAYS. Once per card, one message per member. */
export async function warnExpiringVaultCards() {
    // The UPDATE is the claim, so two overlapping runs cannot both send.
    const due = await db.query(
        `UPDATE mkt_vault_card SET expiry_warned_at = NOW()
          WHERE status = 'held' AND expiry_warned_at IS NULL
            AND expires_at > NOW() AND expires_at <= NOW() + make_interval(days => $1)
        RETURNING id, buyer_id, card_name, current_value_cents, expires_at`,
        [VAULT_WARN_DAYS]
    ).catch((error) => {
        logger.error("vault.warn.query_failed", error);
        return [];
    });
    let sent = 0;
    for (const [buyerId, cards] of Map.groupBy(due, (c) => c.buyer_id)) {
        const member = await memberContact(buyerId);
        const expiresAt = cards.map((c) => new Date(c.expires_at)).sort((a, b) => a - b)[0];
        const emailed = await sendVaultWarningEmail(member?.email, { name: member?.display_name, cards: cards.map(forEmail), expiresAt })
            .catch((error) => { logger.error("vault.warn.email_failed", error, { buyerId }); return false; });
        const pushed = await sendWebPush(buyerId, {
            title: "Your vault card sells back soon",
            body: `${cards.length === 1 ? cards[0].card_name : `${cards.length} cards`} will sell back for store credit unless you order ${cards.length === 1 ? "it" : "them"}.`,
            url: "/marketplace/vault", tag: "vault-expiry", kind: "order",
        });
        if (emailed || pushed?.sent) { sent += 1; continue; }
        // Nobody was told: give the claim back so the next hourly run tries again.
        logger.warn("vault.warn.not_delivered", { buyerId, cards: cards.length });
        await db.query(`UPDATE mkt_vault_card SET expiry_warned_at = NULL WHERE id = ANY($1::uuid[])`, [cards.map((c) => c.id)]).catch(() => {});
    }
    return { warned: sent };
}

const memberContact = (buyerId) =>
    db.queryOne(`SELECT email, display_name FROM mkt_buyer WHERE id = $1`, [buyerId]).catch(() => null);
const forEmail = (c) => ({ name: c.card_name, creditCents: buyBackCents(money(c.current_value_cents)) });

export async function sweepExpiredVaultCards({ limit = 200, now = new Date() } = {}) {
    const due = await db.query(
        `SELECT buyer_id, id
           FROM mkt_vault_card
          WHERE status = 'held' AND expires_at IS NOT NULL AND expires_at <= $1
          ORDER BY expires_at
          LIMIT $2`,
        [now, limit]
    ).catch((error) => {
        logger.error("vault.sweep.query_failed", error);
        return [];
    });
    if (!due.length) return { ok: true, members: 0, cards: 0, creditedCents: 0 };

    const byBuyer = new Map();
    for (const row of due) {
        if (!byBuyer.has(row.buyer_id)) byBuyer.set(row.buyer_id, []);
        byBuyer.get(row.buyer_id).push(row.id);
    }

    let cards = 0;
    let creditedCents = 0;
    const failed = [];
    for (const [buyerId, cardIds] of byBuyer) {
        // ⚠️ `auto` RIDES THROUGH TO THE HISTORY ROW. A member scrolling their vault history has to be able
        //    to tell a sale they made from one the clock made for them; without it both read as "sold back"
        //    and the screen looks like it invented a transaction.
        const res = await sellVaultCards({ buyerId, cardIds, auto: true }).catch((error) => {
            logger.error("vault.sweep.sell_failed", error, { buyerId });
            return null;
        });
        if (!res?.ok) { failed.push({ buyerId, error: res?.error || "threw" }); continue; }
        cards += res.soldCount;
        creditedCents += res.creditedCents;
        const member = await memberContact(buyerId);
        await sendVaultSoldEmail(member?.email, { name: member?.display_name, count: res.soldCount, creditedCents: res.creditedCents })
            .catch((error) => logger.error("vault.sweep.email_failed", error, { buyerId }));
    }

    logger.info("vault.sweep.done", { members: byBuyer.size, cards, creditedCents, failed: failed.length });
    return { ok: true, members: byBuyer.size, cards, creditedCents, failed };
}

/**
 * The day an ORDERED card may leave, if its credit is still settling (§12); null when it may go now.
 *
 * ⚠️ EVERY STAFF DOOR THAT HANDS OVER OR SHIPS AN ORDER ASKS THIS FIRST: the order's status, its label, the shelf queue
 * and the counter hand-over. Members may order during the hold, so these are what keeps the card in the building.
 */
export async function settlingUntil({ orderId = null, packOpenId = null, buyerId = null, cardIds = null }) {
    const row = await db.queryOne(
        `SELECT MAX(releasable_at) AS until FROM mkt_vault_card
          WHERE status = 'on_order' AND releasable_at > NOW()
            AND (order_id = $1::uuid OR pack_open_id = $2::uuid
                 OR (buyer_id = $3::uuid AND ($4::uuid[] IS NULL OR id = ANY($4::uuid[]))))`,
        [orderId, packOpenId, buyerId, cardIds?.length ? cardIds : null]
    );
    return row?.until || null;
}

const settleDay = (at) => new Date(at).toLocaleDateString("en-US", { month: "short", day: "numeric", timeZone: "America/Chicago" });
export const settlingMessage = (at) => `Keep this card here until ${settleDay(at)}. The store credit that paid for it is still clearing.`;

/** Which of these held cards can leave today (`ready`) and which are waiting on their credit (`held`, §12). */
export async function releasableCards(buyerId, cardIds) {
    const rows = await db.query(
        `SELECT id, card_name, current_value_cents, releasable_at, square_variation_id,
                card_number, set_name, condition, image_url
         FROM mkt_vault_card
         WHERE buyer_id = $1 AND id = ANY($2::uuid[]) AND status = 'held'`,
        [buyerId, cardIds]
    );
    const now = new Date();
    return {
        ready: rows.filter((r) => !r.releasable_at || new Date(r.releasable_at) <= now),
        held: rows.filter((r) => r.releasable_at && new Date(r.releasable_at) > now),
    };
}

/** Refresh the hold stamp on every held card — used after a credit purchase settles. */
export async function refreshReleaseHold(buyerId) {
    const at = await releasableAt(buyerId);
    // Only the release date moves. The sell-back deadline never does: see vaultExpiryAt.
    await db
        .query(
            `UPDATE mkt_vault_card SET releasable_at = $2, updated_at = NOW()
              WHERE buyer_id = $1 AND status = 'held'`,
            [buyerId, at]
        )
        .catch(() => {});
}

// ── GETTING THE CARDS OUT OF THE BUILDING ────────────────────────────────────────────────────────────────────
// A vault shipment is a row in `shop_orders`, not a parallel order system. That one decision is what puts it
// on the admin and employee orders screens that already exist, with no new screen to build.

const PICKUP = "pickup";
const SHIPPING = "shipping";

/**
 * Quote a shipment before the member commits to it.
 *
 * ⚠️ THE QUOTE INCLUDES INSURANCE AND THE RATE DOES NOT. EasyPost bills insurance when the LABEL IS BOUGHT,
 * so a price built from the rate alone is short by exactly that much — and we would absorb the difference on
 * precisely the shipments where it is largest. The estimate is added here and the figure is remembered on the
 * order so the label purchase charges what the member was told.
 */
export async function quoteVaultShipping({ buyerId, cardIds, toAddress }) {
    if (!vaultOpenFor(buyerId)) return { ok: false, error: "closed" };

    const split = await releasableCards(buyerId, cardIds || []);
    const ready = [...split.ready, ...split.held];
    if (!ready.length) return { ok: false, error: "nothing_selected" };

    const declaredCents = ready.reduce((sum, c) => sum + money(c.current_value_cents), 0);
    const insured = declaredCents >= INSURE_OVER_CENTS;
    const insuranceCents = insured ? insuranceCostCents(declaredCents) : 0;

    if (!isEasyPostEnabled()) {
        return { ok: false, error: "shipping_unavailable" };
    }

    // One parcel: cards are light and flat, so the existing weight model is already right for them.
    const quote = await getShippingRates({
        toAddress,
        items: ready.map(() => ({ quantity: 1, catalogObjectId: "vault-card" })),
    }).catch(() => null);
    if (!quote?.rates?.length) return { ok: false, error: "no_rates" };

    return {
        ok: true,
        shipmentId: quote.shipmentId,
        declaredCents,
        insured,
        insuranceCents,
        cardCount: ready.length,
        rates: quote.rates.map((r) => ({
            ...r,
            // What the member will actually be charged, which is the only number worth showing them.
            totalCents: r.amountCents + insuranceCents,
        })),
    };
}

/**
 * Create the order. Pickup is free; shipping is paid in store credit or left for a card charge.
 *
 * ⚠️ THE CARDS ARE CLAIMED BEFORE ANYTHING IS CHARGED, and the claim is a guarded UPDATE on status='held'.
 * A card that is already on another order, or already sold back, simply is not claimed — so two taps cannot
 * put one card on two orders.
 */
export async function createVaultOrder({
    buyerId, cardIds, mode, shipping = null, shipmentId = null, rateId = null,
    shippingCents = 0, insuranceCents = 0, payWithCredit = true,
}) {
    if (!vaultOpenFor(buyerId)) return { ok: false, error: "closed" };
    const fulfillment = mode === SHIPPING ? SHIPPING : PICKUP;
    const ids = (Array.isArray(cardIds) ? cardIds : []).filter(Boolean).slice(0, 50);
    if (!ids.length) return { ok: false, error: "nothing_selected" };

    // ⚠️ A CARD STILL SETTLING CAN BE ORDERED, it just can't leave yet (settlingUntil). Ordering is how a member keeps
    //    a card, and the 7-day clock does not wait for the credit.
    const split = await releasableCards(buyerId, ids);
    const ready = [...split.ready, ...split.held];
    if (!ready.length) return { ok: false, error: "nothing_selected" };
    const readyFrom = split.held.map((h) => new Date(h.releasable_at)).sort((a, b) => b - a)[0] || null;

    const costCents = fulfillment === SHIPPING ? money(shippingCents) + money(insuranceCents) : 0;

    // Shipping is charged BEFORE the order exists, so a failed payment leaves nothing half-made.
    if (costCents > 0 && payWithCredit) {
        const spent = await spendCredit(buyerId, costCents, "spend_online", `vault-ship:${buyerId}`, {
            cards: ready.length,
        });
        if (!spent.ok) return { ok: false, error: "insufficient_credit", neededCents: costCents };
    }

    // Who it's for. The order screen showed a dash, so nobody at the counter could tell whose pickup it was
    // (Luke, 2026-12-30). Their marketplace name, else their email.
    const buyer = await db
        .queryOne(`SELECT COALESCE(NULLIF(TRIM(display_name), ''), email) AS name FROM mkt_buyer WHERE id = $1`, [buyerId])
        .catch(() => null);

    const itemsJson = ready.map((c) => ({
        catalogObjectId: c.square_variation_id || "vault-card",
        name: c.card_name,
        imageUrl: c.image_url || null,
        quantity: 1,
        // ⚠️ ZERO. The card was paid for when the pack was opened; a vault shipment carries no merchandise
        //    revenue, and billing it again would charge a member twice for one card.
        unitPriceCents: 0,
        vaultCardId: c.id,
        // ── ⚠️ WHAT ACTUALLY IDENTIFIES A CARD ───────────────────────────────────────────────────
        // The name alone does not. "Pikachu" is several hundred different objects at several hundred
        // different prices; set, number and condition are the three that pin it to one. The order row is
        // the only record of what was in a shipment once the cards have left the vault, and the
        // confirmation email renders straight off it -- so a list that says only "Pikachu x 1" is a
        // receipt nobody can check a parcel against.
        setName: c.set_name || null,
        cardNumber: c.card_number || null,
        condition: c.condition || null,
        // What it was worth on the day it left. Not a charge -- see the zero above -- but the member is
        // being handed something with a value and a receipt that hides it is a worse receipt.
        valueCents: money(c.current_value_cents),
    }));

    const order = await db.queryOne(
        `INSERT INTO shop_orders
            (catalog_object_id, item_name, quantity, subtotal_cents, online_fee_cents, tax_cents,
             shipping_cents, insurance_cents, total_cents, idempotency_key, items_json, fulfillment_mode,
             shipping_name, shipping_email, shipping_phone, shipping_address_line1, shipping_address_line2,
             shipping_city, shipping_state, shipping_postal_code, shipping_country,
             easypost_shipment_id, easypost_rate_id, customer_email, customer_name, vault_order, status, square_status)
         VALUES ('VAULT', $1, $2, 0, 0, $3, $4, $5, $6, $7, $8::jsonb, $9,
                 $10, $11, $12, $13, $14, $15, $16, $17, $18, $19, $20, $11, $21, TRUE, 'completed', 'VAULT')
         RETURNING id, created_at`,
        [
            `Vault ${fulfillment === PICKUP ? "pickup" : "shipment"} (${ready.length} card${ready.length === 1 ? "" : "s"})${readyFrom ? `, not before ${settleDay(readyFrom)}` : ""}`,
            ready.length,
            // ⚠️ subtotal is 0, so the taxable base is the SHIPPING alone (§7.4). Tax on the cards was taken
            //    at the open; charging it again here would tax one card twice.
            0,
            money(shippingCents),
            money(insuranceCents),
            costCents,
            `vault-${randomUUID()}`,
            JSON.stringify(itemsJson),
            fulfillment,
            shipping?.name || null, shipping?.email || null, shipping?.phone || null,
            shipping?.addressLine1 || null, shipping?.addressLine2 || null, shipping?.city || null,
            shipping?.state || null, shipping?.postalCode || null, shipping?.country || "US",
            shipmentId, rateId, buyer?.name || null,
        ]
    );

    const claimed = await db.query(
        `UPDATE mkt_vault_card
         SET status = 'on_order', order_id = $3, updated_at = NOW()
         WHERE buyer_id = $1 AND id = ANY($2::uuid[]) AND status = 'held'
         RETURNING id, card_name, mystery_card_id`,
        [buyerId, ready.map((r) => r.id), order.id]
    );

    // ⚠️ AN ORDER ON AN UN-PULLED BAG JUMPS THE QUEUE. There is no deadline on the pull queue (Luke's call),
    //    so the order IS the signal that somebody is about to turn up for a card still sealed in a bag.
    //    Without this, "no deadline" becomes a member at the counter while someone digs through a tub.
    await db
        .query(
            `UPDATE mkt_pack_pull_task
             SET promoted = TRUE
             WHERE status = 'open'
               AND mystery_card_id = ANY($1::uuid[])`,
            [claimed.map((c) => c.mystery_card_id).filter(Boolean)]
        )
        .catch(() => {});

    await db
        .query(
            `INSERT INTO mkt_vault_event (buyer_id, action, credit_delta_cents, meta)
             VALUES ($1, 'ordered', $2, $3)`,
            [buyerId, -costCents, JSON.stringify({ orderId: order.id, mode: fulfillment, cards: claimed.length })]
        )
        .catch(() => {});

    await trackActivity(buyerId, "vault_order", { mode: fulfillment, cards: claimed.length }).catch(() => {});
    logger.info("vault.order.created", { buyerId, orderId: order.id, mode: fulfillment, cards: claimed.length });

    return {
        ok: true,
        orderId: order.id,
        mode: fulfillment,
        cardCount: claimed.length,
        chargedCents: costCents,
        readyFrom,
    };
}

/**
 * The member cancels their own pickup order.
 *
 * ⚠️ ALLOWED RIGHT UP UNTIL PICKUP, INCLUDING AFTER STAFF HAVE PREPARED IT (Luke's call). Which means a
 * cancelled order can leave sleeved cards sitting in a holding bag that the system now believes are back in
 * the vault — so a prepared order raises a RE-FILE task on the same queue as the pulls. Without that, the tub
 * and the database quietly part company and nobody finds out until somebody goes looking for a card.
 *
 * Shipping orders are not self-cancellable: a bought label is real money, and that falls back to the existing
 * request-cancel review.
 */
export async function cancelVaultOrder({ buyerId, orderId, staff = false }) {
    // Staff can cancel a shipping one too, and don't know the member's id: it's on the cards.
    if (staff) {
        const own = await db.queryOne(`SELECT buyer_id FROM mkt_vault_card WHERE order_id = $1 LIMIT 1`, [orderId]);
        buyerId = own?.buyer_id || null;
        if (!buyerId) return { ok: false, error: "nothing_to_cancel" };
    } else if (!vaultOpenFor(buyerId)) return { ok: false, error: "closed" };

    const order = await db.queryOne(
        `SELECT id, fulfillment_mode, fulfillment_status, shipping_cents, insurance_cents, total_cents
         FROM shop_orders WHERE id = $1 AND vault_order = TRUE`,
        [orderId]
    );
    if (!order) return { ok: false, error: "not_found" };
    if (!staff && order.fulfillment_mode !== PICKUP) return { ok: false, error: "shipping_order" };
    if (["picked_up", "shipped", "cancelled"].includes(order.fulfillment_status)) {
        return { ok: false, error: "too_late" };
    }

    const wasPrepared = order.fulfillment_status === "ready";

    // The clock never stopped while this was on order, so the card comes back with the deadline it already had. Past it,
    // it sells back below rather than waiting for the next hourly sweep; the vault screen says so before the tap.
    const returned = await db.query(
        `UPDATE mkt_vault_card
         SET status = 'held', order_id = NULL, updated_at = NOW()
         WHERE buyer_id = $1 AND order_id = $2 AND status = 'on_order'
         RETURNING id, card_name, mystery_card_id, expires_at`,
        [buyerId, orderId]
    );
    if (!returned.length) return { ok: false, error: "nothing_to_cancel" };

    await db.query(
        `UPDATE shop_orders
         SET fulfillment_status = 'cancelled', updated_at = NOW(),
             status = CASE WHEN $2::boolean THEN status ELSE 'canceled' END -- the Cancelled tab lists 'completed' ones
         WHERE id = $1`,
        [orderId, staff]
    );

    if (wasPrepared) {
        for (const card of returned) {
            await db
                .query(
                    `INSERT INTO mkt_pack_pull_task (pack_open_id, mystery_card_id, bag_sku, kind, note)
                     SELECT o.id, $1, COALESCE(c.variation_sku, c.card_id), 'refile',
                            'Pickup order cancelled after it was prepared — put this card back'
                     FROM mkt_vault_card v
                     JOIN mystery_bag_cards c ON c.id = v.mystery_card_id
                     JOIN mkt_pack_open o ON o.id = v.pack_open_id
                     WHERE v.id = $2
                     LIMIT 1`,
                    [card.mystery_card_id, card.id]
                )
                .catch((error) => logger.warn("vault.cancel.refile_failed", { message: error?.message }));
        }
        logger.info("vault.cancel.refile_raised", { orderId, cards: returned.length });
    }

    await db
        .query(
            `INSERT INTO mkt_vault_event (buyer_id, action, credit_delta_cents, meta)
             VALUES ($1, 'cancelled', 0, $2)`,
            [buyerId, JSON.stringify({ orderId, cards: returned.length, wasPrepared })]
        )
        .catch(() => {});

    const expired = returned.filter((c) => c.expires_at && new Date(c.expires_at) <= new Date()).map((c) => c.id);
    const sold = expired.length
        ? await sellVaultCards({ buyerId, cardIds: expired, auto: true }).catch((error) => {
            logger.error("vault.cancel.sell_failed", error, { buyerId, orderId }); // still held: the sweep gets it
            return null;
        })
        : null;

    logger.info("vault.order.cancelled", { buyerId, orderId, cards: returned.length, wasPrepared, sold: sold?.soldCount || 0 });
    return { ok: true, buyerId, returnedCount: returned.length, soldCount: sold?.soldCount || 0, creditedCents: sold?.creditedCents || 0, wasPrepared, chargedCents: money(order.total_cents) };
}

/**
 * How many cards the member is holding, and what they are worth — for a CTA that has to earn its place.
 *
 * ⚠️ THE SAME PREDICATE getVault USES, deliberately: status IN ('held','on_order'). A count that disagrees
 * with the screen it links to is worse than no count, and 'held' alone would drop cards already on their way
 * to the member — who would read that as the vault losing them.
 *
 * Cheap on purpose (one aggregate, no rows) because it is read on a screen that is not the vault.
 */
export async function vaultSummary(buyerId) {
    if (!buyerId || !vaultOpenFor(buyerId)) return null;
    const row = await db
        .queryOne(
            `SELECT COUNT(*)::int AS cards, COALESCE(SUM(current_value_cents), 0)::bigint AS cents
               FROM mkt_vault_card
              WHERE buyer_id = $1 AND status IN ('held', 'on_order')`,
            [buyerId]
        )
        .catch(() => null);
    if (!row) return null;
    return { cards: Number(row.cards) || 0, valueCents: Number(row.cents) || 0 };
}
