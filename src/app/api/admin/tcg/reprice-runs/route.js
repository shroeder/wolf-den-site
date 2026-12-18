import { NextResponse } from "next/server";

import { requireAdminAccess } from "@/lib/admin/admin-auth";
import { db } from "@/lib/db";
import { withRequestLogging } from "@/lib/server-logger";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

// The admin app's reprice run log (TcgReprice.report / the Reprice tab). Prices are saved phone → TCGplayer, so
// this is the only proof the 30-minute timer runs and what it changed.

export async function POST(request) {
    return withRequestLogging(request, "POST /api/admin/tcg/reprice-runs", async ({ logger, internalError }) => {
        const authError = await requireAdminAccess(request, "marketplace.manage", logger);
        if (authError) return authError;
        try {
            const b = await request.json().catch(() => ({}));
            const source = b.source === "manual" ? "manual" : "auto";
            const changes = Array.isArray(b.changes) ? b.changes.slice(0, 1000) : [];
            const kept = Number.isFinite(Number(b.kept)) ? Math.trunc(Number(b.kept)) : null;
            const valueAfter = Number.isFinite(Number(b.valueAfter)) ? Number(b.valueAfter) : null;
            await db.query(
                `INSERT INTO tcg_reprice_run (source, device, kept, value_after, changes, error)
                 VALUES ($1, $2, $3, $4, $5::jsonb, $6)`,
                [source, String(b.device || "").slice(0, 100) || null, kept, valueAfter, JSON.stringify(changes),
                    b.error ? String(b.error).slice(0, 300) : null]
            );
            // The price the phone saved is the price on record, so the TCG Cards list shows what TCGplayer shows.
            const saved = changes.filter((c) => c && c.ok !== false && Number(c.productId) > 0 && Number.isFinite(Number(c.to)));
            if (saved.length) {
                await db.query(
                    `UPDATE tcg_listing l SET price = c.newp
                       FROM unnest($1::text[], $2::text[], $3::numeric[]) AS c(pid, cond, newp)
                      WHERE l.active AND l.product_id = c.pid AND l.condition = c.cond`,
                    [saved.map((c) => String(c.productId)), saved.map((c) => String(c.condition || "")), saved.map((c) => Number(c.to))]
                );
            }
            return NextResponse.json({ ok: true });
        } catch (error) {
            return internalError(error, { event: "admin.tcg.reprice_runs.post.failure" });
        }
    });
}

export async function GET(request) {
    return withRequestLogging(request, "GET /api/admin/tcg/reprice-runs", async ({ logger, internalError }) => {
        const authError = await requireAdminAccess(request, "marketplace.manage", logger);
        if (authError) return authError;
        try {
            const rows = await db.query(
                `SELECT id, at, source, device, kept, value_after::float AS value_after, changes, error,
                        to_char(at AT TIME ZONE 'America/Chicago', 'Mon FMDD FMHH12:MI AM') AS at_label
                   FROM tcg_reprice_run ORDER BY at DESC LIMIT 30`
            );
            return NextResponse.json({
                runs: rows.map((r) => ({
                    id: Number(r.id), at: r.at, atLabel: r.at_label, source: r.source, device: r.device,
                    kept: r.kept, valueAfter: r.value_after, changes: r.changes || [], error: r.error,
                })),
            });
        } catch (error) {
            return internalError(error, { event: "admin.tcg.reprice_runs.get.failure" });
        }
    });
}
