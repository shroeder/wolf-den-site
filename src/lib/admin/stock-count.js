import "server-only";

import { shiftWindow } from "@/lib/admin-app/timeclock.js";
import { getInventoryCounts, setShelfCount } from "@/lib/consignment/square";
import { db } from "@/lib/db";
import { sendAdminPush } from "@/lib/push/send.js";
import { createServerLogger } from "@/lib/server-logger";
import { getSetting, setSetting } from "@/lib/settings.js";

const logger = createServerLogger({ source: "api", subsystem: "stock-count" });

// ── COUNTING THE WHOLE SHOP, ONE CATEGORY AT A TIME ─────────────────────────────────────────────────────────
// Luke, 2026-12-28: "it has to be like a checklist, so he goes through each category of items and counts all of it."
//
// stock-audit.js looks for single cards that went missing: have it, or don't. This takes a NUMBER, for everything on the
// shelf, and writes it to Square. Both keep their looks in mkt_stock_audit.
//
// ⚠️ DECEMBER 31 IS THE TAX COUNT. What Square says at 11:50 PM that night becomes the year-end stock (schedule-c.js), so
// that day has its own round, reminders, and a report to Luke.

const ZONE = "America/Chicago";
const SETTING_STATE = "stock_count_reminder_state";
const SETTING_FINISHED = "stock_count_finished_round";
const dayKey = (d = new Date()) => new Intl.DateTimeFormat("en-CA", { timeZone: ZONE, year: "numeric", month: "2-digit", day: "2-digit" }).format(d);

// Pre-orders haven't arrived and event seats aren't things. Same two that stockAtCost leaves out.
const ON_SHELF = "f.name !~* '^\\[pre-?order\\]' AND f.category_names !~* '^events?$'";

/** The round today belongs to, and any earlier one whose looks still count. */
export function countRound(day = dayKey()) {
    const [year, month, date] = day.split("-");
    if (month === "12" && Number(date) >= 26) return { round: `${year}-year-end`, also: `${year}-year-end`, yearEnd: true, year: Number(year) };
    return { round: `${year}-${month}`, also: `${year}-${month}`, yearEnd: false, year: Number(year) };
}

// An item whose count looked wrong. Marked by hand in mkt_stock_audit.note; it sits in its own list, first, until he counts it again.
const RECHECK = "recheck";
const RECHECK_LIST = "Check these again";

// One row per item with its look, if it had one. A "skipped" is not a look, and neither is one waiting for a second count.
const ROWS = `
    SELECT f.variation_id, f.name, f.image_url, f.price::float AS price, f.quantity, f.consigned,
           CASE WHEN a.note = '${RECHECK}' THEN '${RECHECK_LIST}' ELSE f.category_names END AS category,
           CASE WHEN a.note = '${RECHECK}' THEN a.quantity END AS doubted,
           CASE WHEN a.note IS DISTINCT FROM '${RECHECK}' THEN a.quantity END AS counted, a.expected,
           CASE WHEN a.note IS DISTINCT FROM '${RECHECK}' THEN a.status END AS status, a.verified_at
      FROM inventory_feed f
      LEFT JOIN LATERAL (
            SELECT * FROM mkt_stock_audit x
             WHERE x.variation_id = f.variation_id AND x.round IN ($1, $2) AND x.status <> 'skipped'
             ORDER BY x.verified_at DESC LIMIT 1) a ON TRUE
     WHERE ${ON_SHELF} AND ((f.in_stock AND f.quantity > 0) OR a.round = $1)`;

/** The checklist: every category, what's done, and what to do next. */
export async function countChecklist() {
    const { round, also, yearEnd } = countRound();
    const rows = await db.query(
        `SELECT category, BOOL_OR(consigned) AS consigned, COUNT(*)::int AS items, COUNT(status)::int AS done,
                COALESCE(SUM(price * quantity), 0)::float AS value,
                COUNT(*) FILTER (WHERE counted IS NOT NULL AND counted <> expected)::int AS fixed
           FROM (${ROWS}) r GROUP BY category`, [round, also]);
    // Sealed first, singles after, consignors last: the most money per minute of counting, and a consignor's stock isn't ours.
    const rank = (c) => (c.name === RECHECK_LIST ? -1 : c.consigned ? 2 : /single/i.test(c.name) ? 1 : 0);
    const categories = rows
        .map((c) => ({ name: c.category, items: c.items, done: c.done, fixed: c.fixed, consigned: Boolean(c.consigned), value: c.value }))
        .sort((a, b) => rank(a) - rank(b) || b.value - a.value)
        .map(({ value, ...c }) => c);
    const ours = categories.filter((c) => !c.consigned);
    const items = ours.reduce((n, c) => n + c.items, 0);
    const done = ours.reduce((n, c) => n + c.done, 0);
    const again = ours.find((c) => c.name === RECHECK_LIST)?.items || 0;
    return {
        ok: true, round, yearEnd,
        title: yearEnd ? "Year-end stock count" : "Stock count",
        intro: yearEnd
            ? [
                ...(again ? [`Great work on the count. ${again} of them came out far from what Square had, so please look for those once more: the back room, the case, the shelves, and opened boxes. They're in the first list, "${RECHECK_LIST}". If your number was right, enter it again. Then do anything else that still has some left.`] : []),
                "Why this matters: the shop's taxes depend on exactly what's on the shelf when the year ends. We only get one shot, because once January sales start nobody can go back and check.",
                "If Square says we have something we don't, the shop pays tax on stuff that isn't there. So the real number is always the right answer, even when it's lower. Coming up short isn't a problem. Guessing is.",
                "How it works: go top to bottom and finish before you leave Thursday. The most valuable things come first, so if time runs short you've already done the ones that matter most. Every number saves as you go, so you can stop to help a customer and pick up where you left off.",
            ].join("\n\n")
            : "Go top to bottom. The most valuable things come first in every list.",
        first: [
            "Pull every card and box that's already sold and waiting to go out. Don't count those.",
            "If something looks short, check the back room, the case and the shelves before you type the number.",
            "Not sure about something? Ask Luke. Don't guess.",
        ],
        categories, items, done, left: items - done, next: ours.find((c) => c.done < c.items)?.name || null,
    };
}

const itemOut = (r) => ({
    id: r.variation_id, name: r.doubted == null ? r.name : `${r.name} (Square had ${r.expected}, you counted ${r.doubted})`, image: r.image_url || null, price: r.price, category: r.category,
    square: Number(r.quantity) || 0, counted: r.status ? (r.counted ?? Number(r.quantity) ?? 0) : null,
});

export async function countItems(category) {
    const { round, also } = countRound();
    const rows = await db.query(`SELECT * FROM (${ROWS}) r WHERE category = $3 ORDER BY price DESC NULLS LAST, name`, [round, also, category]);
    return { ok: true, category, items: rows.map(itemOut) };
}

/** Something on the shelf that the list doesn't have, because Square thinks there are none. */
export async function findItems(text) {
    const { round, also } = countRound();
    const words = String(text || "").trim().split(/\s+/).filter(Boolean).slice(0, 6);
    if (!words.length) return { ok: true, items: [] };
    const rows = await db.query(
        `SELECT f.variation_id, f.name, f.image_url, f.price::float AS price, f.quantity, f.category_names AS category,
                a.quantity AS counted, a.status
           FROM inventory_feed f
           LEFT JOIN mkt_stock_audit a ON a.variation_id = f.variation_id AND a.round = $1 AND a.status <> 'skipped'
          WHERE ${ON_SHELF} AND $2::text IS NOT NULL AND f.name ILIKE ALL($3)
          ORDER BY f.in_stock DESC, f.updated_at DESC LIMIT 30`,
        [round, also, words.map((w) => `%${w.replace(/[\\%_]/g, "\\$&")}%`)]);
    return { ok: true, items: rows.map(itemOut) };
}

/**
 * One counted item. `shown` is the number that was on the phone when they counted.
 *
 * ⚠️ SQUARE IS ASKED AGAIN FIRST. The list is up to half an hour old and the register is open while he counts. If the
 * number moved and his count doesn't match the new one, he looks again; otherwise a sale made mid-count is put back.
 */
export async function saveCount({ variationId, count, shown, by = null }) {
    const id = String(variationId || "").trim();
    const n = Number(count);
    if (!id) return { ok: false, error: "Which item?" };
    if (!Number.isInteger(n) || n < 0 || n > 9999) return { ok: false, error: "Type a whole number." };
    const item = await db.queryOne("SELECT name, price FROM inventory_feed WHERE variation_id = $1", [id]);
    if (!item) return { ok: false, error: "That item isn't in the shop's list anymore. Go back and open the list again." };

    const live = (await getInventoryCounts([id])).get(id) || 0;
    if (live !== Number(shown) && live !== n) {
        await db.query("UPDATE inventory_feed SET quantity = $2, in_stock = $3, updated_at = NOW() WHERE variation_id = $1", [id, live, live > 0]);
        return { ok: true, moved: true, square: live, message: `Square just changed to ${live}, so one may have sold while you were counting. Count it again.` };
    }
    // Square first: if it refuses, nothing is ticked off and the item stays on the list.
    if (live !== n) {
        await setShelfCount(id, n);
        await db.query("UPDATE inventory_feed SET quantity = $2, in_stock = $3, updated_at = NOW() WHERE variation_id = $1", [id, n, n > 0]);
    }
    const { round } = countRound();
    // A second look keeps what Square said before the FIRST one, so the report still shows what the count changed.
    await db.query(
        `INSERT INTO mkt_stock_audit (variation_id, round, status, quantity, expected, name, price_cents, verified_by)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
         ON CONFLICT (round, variation_id) DO UPDATE
            SET status = EXCLUDED.status, quantity = EXCLUDED.quantity, verified_by = EXCLUDED.verified_by, verified_at = NOW(), note = NULL`,
        [id, round, n > 0 ? "present" : "missing", n, live, item.name, Math.round(Number(item.price || 0) * 100), by]);
    if (live !== n) logger.info("stock_count.corrected", { variationId: id, from: live, to: n });
    if (countRound().yearEnd) await tellFinished().catch((error) => logger.warn("finished alert failed", { message: error?.message }));
    return { ok: true, square: n, counted: n };
}

/** The year-end count is done: tell Luke, once a year, with what it found. Runs on every save, so it lands on the last one. */
async function tellFinished({ list = null, dryRun = false } = {}) {
    const l = list || await countChecklist();
    if (l.left || !l.items || (await getSetting(SETTING_FINISHED, null)) === l.round) return null;
    const found = await db.queryOne(
        `SELECT COUNT(*) FILTER (WHERE quantity < expected)::int AS short, COUNT(*) FILTER (WHERE quantity > expected)::int AS extra
           FROM mkt_stock_audit WHERE round = $1`, [l.round]);
    const alert = {
        title: "Stock count finished",
        body: `All ${l.items} items are counted. ${found.short} came up short and ${found.extra} had more than Square thought. Ask Claude to go over it with you.`,
    };
    if (!dryRun) {
        await setSetting(SETTING_FINISHED, l.round);
        await sendAdminPush({ ...alert, route: "stockAudit", sound: { kind: "reminder" }, data: { type: "stock_count", key: "finished" }, channels: ["full", "employee"] });
    }
    return alert;
}

/**
 * December 31 only. Rides the half-hourly timeclock job.
 * Before opening, then hourly while the shop is open, then every half hour from an hour before close until it's done.
 */
export async function runStockCountReminders({ dryRun = false, now = new Date(), win = shiftWindow(now) } = {}) {
    const day = dayKey(now);
    if (day.slice(5) !== "12-31") return { skipped: "not_december_31" };
    const [list, raw] = await Promise.all([countChecklist(), getSetting(SETTING_STATE, null)]);
    let state = {};
    try { state = (typeof raw === "string" ? JSON.parse(raw) : raw) || {}; } catch { state = {}; }
    if (state.day !== day) state = { day };
    const sent = [];
    const push = async (key, title, body, channels) => {
        sent.push({ key, title, body, channels });
        if (!dryRun) await sendAdminPush({ title, body, route: "stockAudit", sound: { kind: "reminder" }, data: { type: "stock_count", key }, channels }).catch(() => {});
    };
    const since = (at) => (at ? (now.getTime() - at) / 60000 : Infinity);
    const minute = Number(new Intl.DateTimeFormat("en-US", { timeZone: ZONE, hour: "2-digit", hour12: false }).format(now)) % 24 * 60
        + Number(new Intl.DateTimeFormat("en-US", { timeZone: ZONE, minute: "2-digit" }).format(now));
    const closing = win.open ? win.untilClose != null && win.untilClose <= 60 : !win.preOpen;

    if (!list.left) {
        const alert = await tellFinished({ list, dryRun });
        if (alert) sent.push({ key: "finished", ...alert, channels: ["full", "employee"] });
    } else if (win.preOpen) {
        if (win.untilOpen <= 45 && !state.start) {
            await push("start", "Year-end stock count today", `The shop's taxes depend on tonight's count, and we only get one shot. ${list.left} items to go, most valuable first. Tap to start.`, ["employee"]);
            state.start = now.getTime(); state.last = now.getTime();
        }
    } else if (minute < 23 * 60 + 45) {
        // A few minutes' slack: the job never lands on the exact second it did last time.
        if (since(state.last) >= (closing ? 25 : 55)) {
            await push("nag", closing ? "Finish the stock count before you go" : "Stock count",
                `${list.done} of ${list.items} counted, ${list.left} to go. Next: ${list.next}.`, ["employee"]);
            state.last = now.getTime();
        }
        if (closing && !state.owner) {
            await push("owner", "Stock count isn't finished", `${list.left} of ${list.items} items are still uncounted. It has to be in Square by 11:50 tonight.`, ["full"]);
            state.owner = now.getTime();
        }
        // He may go home with some left. Luke should hear that too, while there's still time to do something about it.
        if (minute >= 22 * 60 && !state.ownerLate) {
            await push("owner_late", "Stock count stopped short", `${list.done} of ${list.items} items were counted. The other ${list.left} keep Square's number. Ask Claude to go over it with you.`, ["full"]);
            state.ownerLate = now.getTime();
        }
    }
    if (!dryRun && sent.length) await setSetting(SETTING_STATE, JSON.stringify(state));
    return { day, left: list.left, sent };
}
