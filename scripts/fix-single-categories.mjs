#!/usr/bin/env node
// Singles filed under another game's Square category, moved to their own (Luke, 2026-12-27). Dry run unless --apply.
//   node --env-file=.env.local scripts/fix-single-categories.mjs [--apply]
// Only moves an item sitting in one of OUR singles categories; consignors' and sealed ones are left alone, except the
// few sealed products named below. Saves what it changed next to the console output so it can be put back.
import { Pool } from "@neondatabase/serverless";

const WANT = {
    pokemon: "Pokemon Single Card", "pokemon-japan": "Pokemon Single Card", magic: "Magic Single Card", yugioh: "Yu-Gi-Oh Single",
    "one-piece": "One Piece Single", "final-fantasy": "Final Fantasy TCG Single", "dragon-ball-fusion": "DBZ Single Card",
    "star-wars-unlimited": "Star Wars Unlimited Single", riftbound: "Riftbound Single",
};
const SEALED = { 697970: "Riftbound Sealed", 714486: "Riftbound Sealed", 710968: "Star Wars Sealed", 666577: "One piece sealed" };
const apply = process.argv.includes("--apply");
const sq = async (path, body) => {
    const r = await fetch("https://connect.squareup.com" + path, {
        method: body ? "POST" : "GET",
        headers: { Authorization: `Bearer ${process.env.SQUARE_ACCESS_TOKEN}`, "Content-Type": "application/json" },
        body: body && JSON.stringify(body),
    });
    const j = await r.json();
    if (!r.ok) throw new Error(JSON.stringify(j.errors));
    return j;
};
const db = new Pool({ connectionString: process.env.DATABASE_URL });
const cats = new Map(), items = [];
let cursor;
do {
    const p = await sq("/v2/catalog/list?types=CATEGORY,ITEM" + (cursor ? `&cursor=${cursor}` : ""));
    for (const o of p.objects || []) o.type === "CATEGORY" ? cats.set(o.id, o.category_data.name) : items.push(o);
    cursor = p.cursor;
} while (cursor);
const pidOf = (i) => Number(i.item_data.variations?.map((v) => v.item_variation_data.sku?.match(/^TCG-(\d+)/)?.[1]).find(Boolean)) || null;
const { rows } = await db.query("SELECT id::text AS id, game FROM tcg_cards WHERE id = ANY($1::bigint[])", [items.map(pidOf).filter(Boolean)]);
await db.end();
const game = new Map(rows.map((r) => [Number(r.id), r.game]));
const ours = new Set(Object.values(WANT));
const moves = [];
for (const i of items) {
    const pid = pidOf(i), now = cats.get(i.item_data.reporting_category?.id) || null;
    const want = SEALED[pid] || (ours.has(now) ? WANT[game.get(pid)] : null);
    if (want && want !== now) moves.push({ i, now, want });
}
const tally = {};
for (const m of moves) { const k = `${m.now} -> ${m.want}`; tally[k] = (tally[k] || 0) + 1; }
console.log(moves.length, tally);
if (apply) {
    const id = (n) => [...cats].find(([, v]) => v === n)?.[0];
    for (const n of new Set(moves.map((m) => m.want))) {
        if (id(n)) continue;
        const r = await sq("/v2/catalog/object", { idempotency_key: `category-${n.toLowerCase()}`, object: { type: "CATEGORY", id: "#C", category_data: { name: n } } });
        cats.set(r.catalog_object.id, n);
        console.log("created category", n);
    }
    console.log("BEFORE", JSON.stringify(moves.map((m) => [m.i.id, m.now])));
    for (const { i, want } of moves) {
        i.item_data.categories = [{ id: id(want) }];
        i.item_data.reporting_category = { id: id(want) };
        delete i.item_data.category_id;
    }
    await sq("/v2/catalog/batch-upsert", { idempotency_key: `cat-fix-${Date.now()}`, batches: [{ objects: moves.map((m) => m.i) }] });
    console.log("moved", moves.length);
}
