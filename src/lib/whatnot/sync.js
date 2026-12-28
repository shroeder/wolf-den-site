import "server-only";

import { db } from "@/lib/db";
import { keyAccess } from "@/lib/whatnot/client.js";
import { syncLedger } from "@/lib/whatnot/ledger.js";
import { syncOrders } from "@/lib/whatnot/orders.js";
import { syncShipments } from "@/lib/whatnot/shipments.js";

/** The 5-minute job: orders, then packages, then money. Keeps a note of how it went and what the key may read. */
export async function runSync() {
    const last = await db.queryOne(`SELECT access, access_at FROM whatnot_sync WHERE id = 1`);
    const stale = !last?.access || Object.values(last.access).some((v) => v !== "ok") || Date.now() - new Date(last.access_at) > 36e5;
    const access = stale ? await keyAccess() : last.access;
    const step = async (name, run) => (access[name] === "ok" ? run().catch((e) => ({ errors: [`${name}: ${e.message}`] })) : { errors: [`${name}: ${access[name]}`] });
    // One after another: a package needs its orders, and the money needs both.
    const orders = await step("orders", syncOrders);
    const packages = await step("shipments", syncShipments);
    const money = await step("reports", async () => ({ report: await syncLedger(), errors: [] }));
    const result = { ...orders, ...packages, ...money, errors: [...orders.errors, ...packages.errors, ...money.errors] };
    await db.query(
        `INSERT INTO whatnot_sync (id, ran_at, result, access, access_at) VALUES (1, NOW(), $1::jsonb, $2::jsonb, NOW())
         ON CONFLICT (id) DO UPDATE SET ran_at = NOW(), result = $1::jsonb, access = $2::jsonb,
             access_at = CASE WHEN $3 THEN NOW() ELSE whatnot_sync.access_at END`,
        [JSON.stringify(result), JSON.stringify(access), stale]
    );
    return { result, access };
}
