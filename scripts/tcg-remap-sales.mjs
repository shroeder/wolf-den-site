#!/usr/bin/env node
// Points past TCGplayer sales' Square lines at the cards that really sold (src/lib/tcgplayer/line-remap.js), for sales
// read before the site did it itself. Dry run unless --apply.
//   node --env-file=.env.local scripts/tcg-remap-sales.mjs [--apply]
import { Pool } from "@neondatabase/serverless";
import { pairSaleLines } from "../src/lib/tcgplayer/line-remap.js";

const apply = process.argv.includes("--apply");
const sq = async (path, body) => (await fetch("https://connect.squareup.com" + path, {
    method: "POST", headers: { Authorization: `Bearer ${process.env.SQUARE_ACCESS_TOKEN}`, "Content-Type": "application/json" }, body: JSON.stringify(body),
})).json();
const chunks = (a, n) => Array.from({ length: Math.ceil(a.length / n) }, (_, i) => a.slice(i * n, i * n + n));
const db = new Pool({ connectionString: process.env.DATABASE_URL });
const { rows: sales } = await db.query("SELECT order_number, square_order_id, items, lines FROM tcg_sale WHERE square_order_id IS NOT NULL AND lines::text LIKE '%productId%'");
const orders = new Map();
for (const c of chunks(sales.map((s) => s.square_order_id), 100)) for (const o of (await sq("/v2/orders/batch-retrieve", { order_ids: c })).orders || []) orders.set(o.id, o);
const { rows: have } = await db.query("SELECT order_id, line_uid FROM sale_line_remap");
const done = new Set(have.map((h) => `${h.order_id}|${h.line_uid}`));
const fixes = [];
for (const s of sales) {
    const squareLines = orders.get(s.square_order_id)?.line_items || [];
    for (const p of pairSaleLines({ items: s.items, lines: s.lines, squareLines })) {
        if (done.has(`${s.square_order_id}|${p.uid}`)) continue;
        const li = squareLines.find((l) => l.uid === p.uid);
        fixes.push({ ...p, order: s.square_order_id, number: s.order_number, was: li.name, loose: !li.catalog_object_id });
    }
}
const names = new Map();
for (const c of chunks([...new Set(fixes.map((f) => f.variationId))], 500)) {
    const r = await sq("/v2/catalog/batch-retrieve", { object_ids: c, include_related_objects: true });
    const item = new Map((r.related_objects || []).filter((o) => o.type === "ITEM").map((o) => [o.id, o.item_data.name]));
    for (const v of r.objects || []) names.set(v.id, item.get(v.item_variation_data.item_id));
}
for (const f of fixes) console.log(f.loose ? "LOOSE" : "WRONG", f.was, "->", names.get(f.variationId) || "(deleted from Square)");
console.log(`${sales.length} sales read, ${fixes.length} lines to fix`);
if (apply) for (const f of fixes) {
    if (!names.get(f.variationId)) continue;
    await db.query(`INSERT INTO sale_line_remap (order_id, line_uid, variation_id, item_name, note) VALUES ($1,$2,$3,$4,$5) ON CONFLICT DO NOTHING`,
        [f.order, f.uid, f.variationId, names.get(f.variationId), `TCGplayer ${f.number}`]);
    await db.query("DELETE FROM cogs_fifo_cost WHERE order_id = $1 AND line_uid = $2 AND variation_id <> $3", [f.order, f.uid, f.variationId]);
}
await db.end();
