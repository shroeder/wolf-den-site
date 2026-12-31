// ── CLEAR SOLD-OUT GHOSTS OUT OF THE SQUARE CATALOG ─────────────────────────────────────────────────────────
// Sold-out items stay in Square and clutter the register. This deletes items whose every variation is at zero or
// below, after making sure our own table holds their cost and a full copy of each is on disk.
//
//   node scripts/square-purge-soldout.mjs                 dry run: prints counts, writes the list
//   node scripts/square-purge-soldout.mjs --save-costs    also copies missing costs (adds only, never overwrites)
//   node scripts/square-purge-soldout.mjs --apply         deletes. Refuses if any cost Square knows is not saved.
//
// Kept on purpose: anything live on TCGplayer (0 in Square BY DESIGN), consigned, on Whatnot, in a vault, on a
// pre-order, on an unshipped order, bound to a game reward, with a shop rule, being re-counted, named in our code,
// or (unless it is a single) sold in the last 60 days, since that is still a product we ring up.
import fs from "node:fs";
import { neon } from "@neondatabase/serverless";

const has = (f) => process.argv.includes(f);
const APPLY = has("--apply"), SAVE = has("--save-costs");
const APP = "C:/Users/Luke/Projects/accounting_app/";
const TOKEN = fs.readFileSync(APP + "local.properties", "utf8").match(/^SQUARE_ACCESS_TOKEN\s*=\s*(.+)$/m)[1].trim();
const sql = neon(fs.readFileSync(APP + ".env", "utf8").match(/DATABASE_URL\s*=\s*"?([^"\r\n]+)"?/)[1]);
const LOC = "L8WYW1RYVANBQ", OUT = "C:/Users/Luke/Projects/square-backups/";
const H = { Authorization: `Bearer ${TOKEN}`, "Content-Type": "application/json", "Square-Version": "2025-01-23" };

async function api(path, body) {
    for (let i = 0; ; i++) {
        const r = await fetch(`https://connect.squareup.com/v2${path}`, { method: body ? "POST" : "GET", headers: H, body: body && JSON.stringify(body) });
        if ((r.status === 429 || r.status >= 500) && i < 5) { await new Promise((s) => setTimeout(s, 1000 * 2 ** i)); continue; }
        const j = await r.json();
        if (!r.ok) throw new Error(`Square ${r.status} ${path}: ${JSON.stringify(j).slice(0, 300)}`);
        return j;
    }
}
async function pages(call, key) {
    const out = []; let cursor;
    do { const j = await call(cursor); out.push(...(j[key] || [])); cursor = j.cursor; } while (cursor);
    return out;
}
const since = new Date(Date.now() - 60 * 864e5).toISOString();
const [objs, counts, orders] = await Promise.all([
    pages((c) => api(`/catalog/list?types=ITEM,CATEGORY${c ? `&cursor=${encodeURIComponent(c)}` : ""}`), "objects"),
    pages((cursor) => api("/inventory/counts/batch-retrieve", { location_ids: [LOC], states: ["IN_STOCK"], limit: 1000, cursor }), "counts"),
    pages((cursor) => api("/orders/search", { location_ids: [LOC], limit: 500, cursor, query: { filter: { state_filter: { states: ["COMPLETED"] }, date_time_filter: { closed_at: { start_at: since, end_at: new Date().toISOString() } } }, sort: { sort_field: "CLOSED_AT", sort_order: "DESC" } } }), "orders"),
]);
const cats = Object.fromEntries(objs.filter((o) => o.type === "CATEGORY").map((o) => [o.id, o.category_data.name]));
const inv = Object.fromEntries(counts.map((c) => [c.catalog_object_id, Number(c.quantity)]));
const sold = new Set(orders.flatMap((o) => (o.line_items || []).map((l) => l.catalog_object_id)));
const vars = (i) => i.item_data.variations || [];
const cat = (i) => cats[i.item_data.reporting_category?.id || i.item_data.categories?.[0]?.id] || "(none)";
const single = (i) => /single|bulk/i.test(cat(i));

const empty = objs.filter((o) => o.type === "ITEM" && vars(o).length && vars(o).every((v) => inv[v.id] !== undefined && inv[v.id] <= 0));
const ids = empty.flatMap((i) => [i.id, ...vars(i).map((v) => v.id)]);

// No .catch here: a keep-list query that fails must stop the run, not quietly protect nothing.
const KEEP = {
    "on TCGplayer": `SELECT variation_id v FROM tcg_listing WHERE active AND variation_id = ANY($1)`,
    consigned: `SELECT variation_id v FROM inventory_feed WHERE consigned AND variation_id = ANY($1)`,
    Whatnot: `SELECT variation_id v FROM whatnot_card WHERE variation_id = ANY($1)`,
    vault: `SELECT square_variation_id v FROM mkt_vault_card WHERE collected_at IS NULL AND sold_back_at IS NULL AND square_variation_id = ANY($1)`,
    "pre-order": `SELECT variation_id v FROM shop_preorder_holds WHERE variation_id = ANY($1)`,
    "unshipped order": `SELECT catalog_object_id v FROM shop_orders WHERE fulfilled_at IS NULL AND status NOT IN ('cancelled','canceled','refunded','failed') AND catalog_object_id = ANY($1)
        UNION SELECT l->>'catalogObjectId' FROM shop_orders, jsonb_array_elements(CASE WHEN jsonb_typeof(items_json::jsonb)='array' THEN items_json::jsonb ELSE '[]'::jsonb END) l
        WHERE fulfilled_at IS NULL AND status NOT IN ('cancelled','canceled','refunded','failed') AND l->>'catalogObjectId' = ANY($1)`,
    "shop rule": `SELECT variation_id v FROM shop_item_rules WHERE variation_id = ANY($1)`,
    "game reward": `SELECT square_item_id v FROM mkt_square_binding WHERE square_item_id = ANY($1)`,
    "being re-counted": `SELECT variation_id v FROM mkt_stock_audit WHERE note = 'recheck' AND variation_id = ANY($1)`,
    "pack card in play": `SELECT square_variation_id v FROM mystery_bag_cards WHERE status NOT IN ('sold','removed') AND square_variation_id = ANY($1)`,
};
const keep = Object.fromEntries(await Promise.all(Object.entries(KEEP).map(async ([k, q]) => [k, new Set((await sql.query(q, [ids])).map((r) => r.v))])));
const consignCats = new Set((await sql.query(`SELECT square_category_id v FROM consignors WHERE square_category_id IS NOT NULL`)).map((r) => r.v));
const walk = (d) => fs.readdirSync(d, { withFileTypes: true }).flatMap((e) => e.isDirectory() ? walk(`${d}/${e.name}`) : /\.(js|jsx|mjs|kt)$/.test(e.name) ? [`${d}/${e.name}`] : []);
const named = new Set([...walk("src"), ...walk(APP + "app/src/main"), ".env.local", APP + "local.properties", APP + ".env"].filter((f) => fs.existsSync(f)).flatMap((f) => fs.readFileSync(f, "utf8").match(/\b[A-Z0-9]{24}\b/g) || []));

const why = {}, go = [];
for (const i of empty) {
    const all = [i.id, ...vars(i).map((v) => v.id)];
    const catIds = [i.item_data.reporting_category?.id, i.item_data.category_id, ...(i.item_data.categories || []).map((c) => c.id)];
    const reason = Object.keys(keep).find((k) => all.some((x) => keep[k].has(x)))
        || (catIds.some((c) => consignCats.has(c)) && "consigned")
        || (all.some((x) => named.has(x)) && "named in our code")
        || (!single(i) && all.some((x) => sold.has(x)) && "sold in last 60 days, not a single");
    if (reason) (why[reason] ||= []).push(i); else go.push(i);
}
const tally = (l, f) => Object.entries(l.reduce((a, x) => ((a[f(x)] = (a[f(x)] || 0) + 1), a), {})).sort((a, b) => b[1] - a[1]);
console.log(`Items at zero or below: ${empty.length}\nKEEP:`, Object.fromEntries(Object.entries(why).map(([k, l]) => [k, l.length])));
console.log(`DELETE: ${go.length} (${go.filter(single).length} singles, ${go.filter((i) => !single(i)).length} other, ${go.filter((i) => i.item_data.is_archived).length} already archived, ${go.filter((i) => vars(i).some((v) => inv[v.id] < 0)).length} negative)`);
console.log(tally(go, cat).map(([k, n]) => `${k} ${n}`).join(" | "));

// Costs: same precedence as capture-item-costs, but gaps only.
const costOf = (o) => {
    const a = Object.entries(o.custom_attribute_values || {}).find(([k]) => k.includes("unit_cost"))?.[1]?.number_value;
    if (Number(a) > 0) return { cents: Math.round(Number(a) * 100), source: "square_attr" };
    const p = o.item_variation_data.item_variation_vendor_infos?.[0]?.item_variation_vendor_info_data?.price_money?.amount;
    return Number(p) > 0 ? { cents: Number(p), source: "square_vendor" } : null;
};
const gv = go.flatMap((i) => vars(i).map((v) => ({ i, v })));
const have = async () => new Set((await sql.query(`SELECT variation_id v FROM wolfden_item_cost WHERE variation_id = ANY($1)`, [gv.map((x) => x.v.id)])).map((r) => r.v));
let saved = await have();
let gap = gv.filter((x) => !saved.has(x.v.id) && costOf(x.v));
console.log(`Costs: ${saved.size} already ours, ${gap.length} only in Square, ${gv.length - saved.size - gap.length} with no cost anywhere`);
if (SAVE && gap.length) {
    const c = gap.map((x) => costOf(x.v));
    await sql.query(`INSERT INTO wolfden_item_cost (variation_id, unit_cost_cents, source, item_name, sku, from_deleted)
        SELECT v, c, s, n, k, false FROM unnest($1::text[], $2::int[], $3::text[], $4::text[], $5::text[]) t(v, c, s, n, k) ON CONFLICT (variation_id) DO NOTHING`,
        [gap.map((x) => x.v.id), c.map((x) => x.cents), c.map((x) => x.source), gap.map((x) => x.i.item_data.name), gap.map((x) => x.v.item_variation_data.sku || null)]);
    saved = await have(); gap = gap.filter((x) => !saved.has(x.v.id));
    console.log(`Saved. Still missing: ${gap.length}`);
}
fs.mkdirSync(OUT, { recursive: true });
const stamp = new Date().toISOString().replace(/[:.]/g, "-");
fs.writeFileSync(`${OUT}soldout-${stamp}.json`, JSON.stringify({ cats, counts: Object.fromEntries(gv.map((x) => [x.v.id, inv[x.v.id]])), items: go }));
const row = (i, r) => [r, cat(i), i.item_data.name, vars(i).map((v) => (v.item_variation_data.price_money?.amount || 0) / 100).join("/"), vars(i).map((v) => inv[v.id]).join("/"), i.id].map((x) => `"${String(x).replace(/"/g, '""')}"`).join(",");
fs.writeFileSync(`${OUT}soldout-list.csv`, "\ufeff" + ["What,Category,Item,Price,Qty,Square ID", ...go.filter((i) => !single(i)).map((i) => row(i, "delete")), ...go.filter(single).map((i) => row(i, "delete")), ...Object.entries(why).flatMap(([k, l]) => l.map((i) => row(i, `keep: ${k}`)))].join("\r\n"));
console.log(`Backup and list in ${OUT}`);
console.log("Not singles, to delete:\n" + go.filter((i) => !single(i)).map((i) => `${i.item_data.name} [${cat(i)}] ${vars(i).map((v) => inv[v.id])}`).join("\n"));

if (!APPLY) { console.log("DRY RUN: nothing deleted."); process.exit(0); }
if (gap.length) throw new Error(`${gap.length} costs are not saved yet. Run --save-costs first.`);
let n = 0;
for (let i = 0; i < go.length; i += 100) n += ((await api("/catalog/batch-delete", { object_ids: go.slice(i, i + 100).map((x) => x.id) })).deleted_object_ids || []).length;
console.log(`Deleted ${n} objects (items plus variations).`);
