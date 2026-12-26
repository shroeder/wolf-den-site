import "server-only";

import { db } from "@/lib/db";

// ── WHICH PRINTING A SQUARE ITEM IS ──────────────────────────────────────────────────────────────────────────
// migrations/535-card-printing.sql. Written by the app at intake (what the scan picked: finish, variant tags,
// language) and again whenever someone picks a printing on the TCG screen; read by the TCG queue/cards so a
// foil goes up as a foil without anyone choosing it twice.

/** Upsert printings. items: [{ variationId, productId, finish, descriptors, language, game }] */
export async function savePrintings(items, source = "scan") {
    let saved = 0;
    for (const it of items || []) {
        if (!it?.variationId) continue;
        await db.query(
            `INSERT INTO card_printing (variation_id, product_id, finish, descriptors, language, game, source, updated_at)
             VALUES ($1, $2, $3, $4, $5, $6, $7, NOW())
             ON CONFLICT (variation_id) DO UPDATE SET
               product_id = COALESCE(EXCLUDED.product_id, card_printing.product_id),
               finish = COALESCE(EXCLUDED.finish, card_printing.finish),
               descriptors = CASE WHEN cardinality(EXCLUDED.descriptors) > 0 THEN EXCLUDED.descriptors ELSE card_printing.descriptors END,
               language = COALESCE(EXCLUDED.language, card_printing.language),
               game = COALESCE(EXCLUDED.game, card_printing.game),
               source = EXCLUDED.source, updated_at = NOW()`,
            [String(it.variationId), Number(it.productId) || null, it.finish ? String(it.finish).toLowerCase() : null,
                (it.descriptors || []).map(String), it.language || null, it.game || null, it.source || source]
        );
        saved++;
    }
    return { ok: true, saved };
}

export async function printingsFor(variationIds) {
    const ids = (variationIds || []).filter(Boolean).map(String);
    if (!ids.length) return [];
    return db.query(
        `SELECT variation_id AS "variationId", product_id::float AS "productId", finish, descriptors, language, game
           FROM card_printing WHERE variation_id = ANY($1)`,
        [ids]
    );
}

/**
 * Every printing of the card [productId] is, from the site's TCGplayer catalogue (tcg_cards): the same base name
 * (bracketed treatment stripped) in the same set — borderless, showcase, extended art — plus the same base name AND
 * number in any other set — Promo Pack (planeswalker stamp), Prerelease, other stamped parallels. The card first.
 * Luke, 2026-12-18: Overlord of the Balemurk DSK 113 offered no stamped version; it's filed under "Promo Pack:
 * Duskmourn" (PPDSK 113), which the phone's own family grouping never reached.
 */
// A lettered number is a separate printing: "Jirachi - XY67a" (Alternate Art Promos, ~$313) of "Jirachi - XY67"
// (XY Promos, ~$37). The name carries the number, so the base name drops a trailing " - <number>" as well as any
// "(...)", and a number one letter off counts as the same card. Luke, 2026-12-24: the Jirachi still listed as XY67.
export async function printingsOf(productId) {
    const paren = (col) => `lower(trim(regexp_replace(${col}, '\\s*\\([^)]*\\)', '', 'g')))`;
    // " - XY67a" and " - 80/113" both come off: "Lucario - 80/113 (Cosmos Holo)" is a printing of Lucario 80/113.
    const bare = (col) => `regexp_replace(${paren(col)}, '\\s+-\\s+[a-z]*[0-9]+[a-z]?(/[a-z]*[0-9]+)?$', '')`;
    const num0 = (col) => `lower(regexp_replace(coalesce(${col}, ''), '(^|/)([A-Za-z]*)0+([0-9])', '\\1\\2\\3', 'g'))`;
    const rows = await db.query(
        `WITH me AS (
           SELECT c.id, c.set_id, c.game, c.number, ${paren("c.name")} AS base, ${bare("c.name")} AS bare,
                  lower(regexp_replace(c.number, '([0-9])[A-Za-z]$', '\\1')) AS stem
             FROM tcg_cards c WHERE c.id = $1
         )
         SELECT c.id::float AS "productId", c.name, s.name AS "setName", c.number AS "collectorNumber", (c.id = me.id) AS mine
           FROM tcg_cards c JOIN tcg_sets s ON s.id = c.set_id, me
          WHERE c.game = me.game
            AND ((${paren("c.name")} = me.base AND (c.set_id = me.set_id OR (me.number IS NOT NULL AND c.number = me.number)))
              OR (me.number IS NOT NULL AND ${bare("c.name")} = me.bare AND ${num0("c.number")} = ${num0("me.number")})
              OR (me.number IS NOT NULL AND ${bare("c.name")} = me.bare
                  AND (lower(c.number) = me.stem OR (c.number ~ '[0-9][A-Za-z]$' AND lower(left(c.number, -1)) = me.stem))))
          ORDER BY (c.id = me.id) DESC, (c.set_id = me.set_id) DESC, c.name`,
        [Number(productId)]
    );
    return rows.map(({ mine, ...r }) => r);
}

const strip0 = (s) => s.replace(/(^|\/)([A-Za-z]*)0+(\d)/g, "$1$2$3");
const words = (s) => new Set(String(s || "").toLowerCase().split(/[^a-z0-9]+/).filter((w) => w.length > 2));

/**
 * The phone's own catalogue couldn't match a scan: try the whole catalogue here by what the scan read — the
 * collector number, then the card name, then the set name to break ties. Oversize/jumbo sets are never candidates.
 * Returns the best match (`best`, null when it's a tie) and up to 6 `options` for the person to pick from.
 */
export async function identifyScan(query, game) {
    const q = String(query || "").replace(/[\u2018\u2019`]/g, "'");
    const num = q.match(/\b([A-Za-z]{0,5}\d{1,4}[a-z]?)\s*\/\s*([A-Za-z]{0,5}\d{1,4})\b/);
    const lone = num ? null : q.match(/(?:#|\bno\.?\s*)?\b(\d{1,4}[a-z]?)\b/i);
    if (!num && !lone) return { best: null, options: [] };
    const full = num ? strip0(`${num[1]}/${num[2]}`).toLowerCase() : null;
    const first = strip0(num ? num[1] : lone[1]).toLowerCase();
    const byNumber = (g) => db.query(
        `SELECT c.id AS "productId", c.name, c.number AS "collectorNumber", c.image_url AS image, c.market_price::float AS market,
                s.id AS "groupId", s.category_id::int AS "categoryId", s.name AS "setName", s.abbreviation AS "setCode"
           FROM tcg_cards c JOIN tcg_sets s ON s.id = c.set_id
          WHERE c.game = $1 AND s.name !~* '\\m(jumbo|oversized?)\\M'
            AND lower(regexp_replace(regexp_replace(coalesce(c.number, ''), '\\s', '', 'g'), '(^|/)([a-z]*)0+([0-9])', '\\1\\2\\3', 'gi'))
                ${full ? "= $2" : "~ ('^' || $2 || '(/|$)')"}
          LIMIT 200`,
        [g, full || first]
    );
    const rows = await byNumber(game);
    const qw = words(q);
    const lq = q.toLowerCase();
    const score = (list) => list
        .map((r) => {
            const base = r.name.replace(/\s*\(.*?\)\s*/g, " ").replace(/\s+-\s+\S+$/, "").trim().toLowerCase();
            const nameHit = base && lq.includes(base) ? 10 : [...words(base)].filter((w) => qw.has(w)).length * 3;
            const setHit = [...words(r.setName)].filter((w) => qw.has(w)).length;
            return { ...r, productId: Number(r.productId), groupId: Number(r.groupId), score: nameHit + setHit, nameHit };
        })
        .filter((r) => r.nameHit > 0)
        .sort((a, b) => b.score - a.score);
    let scored = score(rows);
    // A JAPANESE CARD'S NAME IS THE PART THE SCAN GETS WRONG. Luke, 2026-12-26: a Japanese Ceruledge, SV8a 070/187,
    // read as "Skeledirge sv8a 070/187" every time, was asked for among the English cards, and came back as nothing.
    // Its set code and number were right. So when no card at this number has the name that was read:
    //   1. the Japanese card at this number that DOES have the name;
    //   2. whatever the printed set code + number say, English or Japanese, whatever the name;
    //   3. no set code read: the Japanese cards at this number, when only one set has it.
    // 2 and 3 go against the name, so they are offered with pictures, never taken on their own.
    if (full && (game === "pokemon" || game === "pokemon-japan") && !scored.some((r) => r.nameHit >= 10)) {
        const japan = game === "pokemon-japan" ? rows : await byNumber("pokemon-japan");
        const named = score(japan).filter((r) => r.nameHit >= 10);
        if (named.length) {
            scored = named;
        } else {
            const codes = new Set(lq.split(/[^a-z0-9]+/).filter((w) => /[a-z]/.test(w)));
            const pool = game === "pokemon-japan" ? rows : [...rows, ...japan];
            const coded = pool.filter((r) => r.setCode && codes.has(String(r.setCode).toLowerCase()));
            const oneSet = new Set(japan.map((r) => String(r.groupId))).size === 1 && (game === "pokemon-japan" || !rows.length);
            const offer = coded.length ? coded : oneSet ? japan : [];
            if (offer.length) {
                return { best: null, options: offer.slice(0, 6).map((r) => ({ ...r, productId: Number(r.productId), groupId: Number(r.groupId) })) };
            }
        }
    }
    // The number misread ("7/82" for 76/82, Luke 2026-12-24) leaves no card of that name: find it by NAME, within
    // sets of the same size when the read had one ("/82"), and only a card whose whole name is in the read.
    if (!scored.some((r) => r.nameHit >= 10)) {
        const long = [...qw].filter((w) => w.length > 3 && !/^\d/.test(w)).sort((x, y) => y.length - x.length)[0];
        if (long) {
            // Tries, most to least sure: same set size ("/82"), then same card number ("21/" when the set size was
            // misread: Wooper 21/116 read as "21/149", Luke 2026-12-24), then the name alone (offered, not taken).
            const den = num ? strip0(num[2]).toLowerCase().replace(/^[a-z]*/, "") : null;
            const numr = strip0(num ? num[1] : lone ? lone[1] : "").toLowerCase();
            const tries = [
                den && ["lower(regexp_replace(coalesce(c.number, ''), '^.*/[a-z]*0*', '')) = $3", den],
                numr && ["lower(regexp_replace(regexp_replace(coalesce(c.number, ''), '/.*$', ''), '^([a-z]*)0+([0-9])', '\\1\\2')) = $3", numr],
                ["TRUE", null],
            ].filter(Boolean);
            for (const [cond, arg] of tries) {
                const byName = await db.query(
                    `SELECT c.id AS "productId", c.name, c.number AS "collectorNumber", c.image_url AS image, c.market_price::float AS market,
                            s.id AS "groupId", s.category_id::int AS "categoryId", s.name AS "setName", s.abbreviation AS "setCode"
                       FROM tcg_cards c JOIN tcg_sets s ON s.id = c.set_id
                      WHERE c.game = $1 AND s.name !~* '\\m(jumbo|oversized?)\\M' AND c.name ILIKE $2 AND ${arg == null ? "TRUE" : cond}
                      LIMIT 200`,
                    arg == null ? [game, `%${long}%`] : [game, `%${long}%`, arg]
                );
                const named = score(byName).filter((r) => r.nameHit >= 10);
                if (named.length) {
                    scored = named;
                    if (arg == null) return { best: null, options: scored.slice(0, 6) };
                    break;
                }
            }
        }
    }
    const best = scored.length && (scored.length === 1 || scored[0].score > scored[1].score) ? scored[0] : null;
    return { best, options: scored.slice(0, 6) };
}
