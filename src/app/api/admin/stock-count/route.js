import { NextResponse } from "next/server";

import { requireAdminAccess } from "@/lib/admin/admin-auth";
import { countChecklist, countItems, findItems, saveCount } from "@/lib/admin/stock-count.js";
import { withRequestLogging } from "@/lib/server-logger";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

// GET                 the checklist of categories
// GET ?category=...   everything to count in one
// GET ?find=...       something on the shelf that isn't on the list
// POST { variationId, count, shown, by }   one counted item, written to Square. Both apps; same permission as stock-audit.
export async function GET(request) {
    return withRequestLogging(request, "GET /api/admin/stock-count", async ({ logger, internalError }) => {
        const authError = await requireAdminAccess(request, "marketplace.manage", logger);
        if (authError) return authError;
        try {
            const params = new URL(request.url).searchParams;
            const data = params.has("find") ? await findItems(params.get("find"))
                : params.has("category") ? await countItems(params.get("category"))
                : await countChecklist();
            return NextResponse.json(data, { headers: { "Cache-Control": "no-store" } });
        } catch (error) {
            return internalError(error, { event: "stock_count.list_failed" });
        }
    });
}

export async function POST(request) {
    return withRequestLogging(request, "POST /api/admin/stock-count", async ({ logger, internalError }) => {
        const authError = await requireAdminAccess(request, "marketplace.manage", logger);
        if (authError) return authError;
        try {
            const body = await request.json().catch(() => ({}));
            const result = await saveCount({ variationId: body.variationId, count: body.count, shown: body.shown, by: body.by || null });
            return NextResponse.json(result, { status: result.ok ? 200 : 400 });
        } catch (error) {
            return internalError(error, { event: "stock_count.save_failed" });
        }
    });
}
