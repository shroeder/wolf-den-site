// Builds the TCGplayer reprice job that runs in Luke's signed-in Chrome on the shop PC (Claude in Chrome,
// javascript_tool on any store.tcgplayer.com/admin page). TCGplayer has no API for us; the browser session is the
// only way in, so this prints a self-contained script: our active listings + store prices, and the rule.
//
//   node scripts/tcg-reprice-browser.mjs > C:/path/job.js     then paste job.js into javascript_tool
//
// The job starts in the background (javascript_tool gives up after 45s) and writes progress to window.__rp;
// read it back with `JSON.stringify(window.__rp)` until running is false.
//
// THE RULE (Luke): be the cheapest by a cent, shipping included. When we're already cheapest, come up to a cent
// under the next seller. Never under $10 ($8 for Magic), never under half the store price or 70% of the current
// price in one go, never over 1.3x the store price or $1,000, nothing under 2 cents, and the listed total stays
// under $4,950 (TCGplayer Level 2 caps the store at $5,000 and LOCKS it past that).
//
// ⚠️ ONE SAVE PER LOAD of the product's manage page: the page is fetched right before each save, always.
import { readFileSync } from "fs";
import { createRequire } from "module";

const require = createRequire(import.meta.url);
const { neon } = require("@neondatabase/serverless");

function dbUrl() {
    for (const f of [".env.local", "../accounting_app/.env"]) {
        try {
            const m = readFileSync(new URL(`../${f}`, import.meta.url), "utf8").match(/^DATABASE_URL=(.*)$/m);
            if (m) return m[1].trim().replace(/^"|"$/g, "");
        } catch { /* next */ }
    }
    throw new Error("DATABASE_URL not found");
}

const sql = neon(dbUrl());
const rows = await sql.query(
    `SELECT l.product_id, l.condition, MIN(f.price)::float AS store
       FROM tcg_listing l JOIN inventory_feed f ON f.variation_id = l.variation_id
      WHERE l.active GROUP BY 1, 2`
);
const L = (rows.rows ?? rows).map((r) => [Number(r.product_id), r.condition, Number(r.store)]);

const job = `
const L = ${JSON.stringify(L)};
const CAP = 4950;
window.__rp = { running: true, n: 0, lowest: 0, changed: [], held: 0, fail: [], value: 0 };
(async () => {
  const R = window.__rp; const r2 = x => Math.round(x * 100) / 100;
  const plan = [];
  for (const [pid, cond, store] of L) {
    try {
      const h = await (await fetch("/admin/product/manage/" + pid)).text();
      const row = JSON.parse(h.match(/searchResults: (\\[[\\s\\S]*?\\]),\\s*\\n/)[1]).find(r => r.ConditionName === cond && r.Quantity > 0);
      if (!row) continue;
      R.n++; R.value += row.Price * row.Quantity;
      const our = row.Price, ship = row.ShippingPrice ?? 0.99;
      const other = row.SellerHasLowestPrice
        ? (row.NextLowestPrice ? row.NextLowestPrice + (row.NextLowestPriceShipping || 0) : 0)
        : (row.LowestPrice ? row.LowestPrice + (row.LowestShipping || 0) : 0);
      if (row.SellerHasLowestPrice) R.lowest++;
      if (!other) continue;
      const min = row.CategoryName === "Magic" ? 8 : 10;
      const lo = Math.max(min, 0.5 * store, 0.7 * our), hi = Math.min(1.3 * store, 1000);
      if (hi < lo) { R.held++; continue; }
      const want = r2(other - 0.01 - ship);
      const to = r2(Math.min(hi, Math.max(lo, want)));
      // Never RAISE past the target: a floor above it would put us over the next seller (Germination Practicum,
      // $5.70 -> $8.00 against a $6.70 seller, the first time this ran).
      if (Math.abs(to - our) < 0.02 || (to > our && (to > want || !row.SellerHasLowestPrice))) { R.held++; continue; }
      plan.push({ pid, cond, our, to, name: row.ProductName, qty: row.Quantity });
    } catch (e) { R.fail.push(pid + ": read " + e.message); }
  }
  // Drops first, then raises while the listed total stays under the cap.
  plan.sort((a, b) => (a.to - a.our) - (b.to - b.our));
  for (const p of plan) {
    const delta = (p.to - p.our) * p.qty;
    if (delta > 0 && R.value + delta > CAP) { R.held++; continue; }
    try {
      const h = await (await fetch("/admin/product/manage/" + p.pid)).text();
      const row = JSON.parse(h.match(/searchResults: (\\[[\\s\\S]*?\\]),\\s*\\n/)[1]).find(r => r.ConditionName === p.cond && r.Quantity > 0);
      if (!row) continue;
      const body = { productQuantityPrices: [{ ProductId: row.ProductId, ProductName: row.ProductName, AddToQuantity: 0, ConditionQuantityPrices: [{ ProductConditionId: row.ProductConditionId, ConditionId: row.ConditionId, ChannelId: 0, CategoryName: row.CategoryName, Quantity: row.Quantity, Price: p.to, ExistingQuantity: 0, StorePriceCustomId: row.StorePriceCustomId, ReserveQuantity: 0 }] }] };
      const ok = await new Promise(rs => $.post("/admin/product/updateinventory", body).done(d => rs(d && d.success === true)).fail(x => rs("HTTP " + x.status)));
      if (ok === true) { R.changed.push(p.name + ": " + p.our + " -> " + p.to); R.value += delta; }
      else R.fail.push(p.name + ": " + ok);
      await new Promise(r => setTimeout(r, 400));
    } catch (e) { R.fail.push(p.name + ": " + e.message); }
  }
  R.value = r2(R.value); R.running = false;
})();
"started " + L.length;
`;
process.stdout.write(job);
