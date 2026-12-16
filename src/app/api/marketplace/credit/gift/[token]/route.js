import { NextResponse } from "next/server";

import { getAuthenticatedBuyer } from "@/lib/marketplace/buyer-session.js";
import { claimApologyCredit } from "@/lib/shop/out-of-stock.js";
import { withRequestLogging } from "@/lib/server-logger";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

// POST from the claim page's plain form: claim the $5 for the signed-in member, then back to the page to say so.
export async function POST(request, { params }) {
    return withRequestLogging(request, "POST /api/marketplace/credit/gift/[token]", async ({ logger, internalError }) => {
        try {
            const { token } = await params;
            const page = new URL(`/marketplace/credit/gift/${encodeURIComponent(token)}`, request.url);
            const buyer = await getAuthenticatedBuyer();
            if (!buyer) {
                return NextResponse.redirect(new URL(`/marketplace/login?returnTo=${encodeURIComponent(page.pathname)}`, request.url), 303);
            }
            const res = await claimApologyCredit(token, buyer.id);
            logger.info("marketplace.credit.gift.claim", { ok: res.ok, error: res.error || null });
            page.searchParams.set(res.ok ? "claimed" : "error", res.ok ? "1" : res.error);
            return NextResponse.redirect(page, 303);
        } catch (error) {
            return internalError(error, { event: "marketplace.credit.gift.failure" });
        }
    });
}
