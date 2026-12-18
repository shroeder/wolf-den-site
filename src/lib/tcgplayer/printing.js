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
