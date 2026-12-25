import { NextResponse } from "next/server";

import { requireAdminAccess } from "@/lib/admin/admin-auth";
import { withRequestLogging } from "@/lib/server-logger";
import { draftTcgReply } from "@/lib/tcgplayer/message-draft.js";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 120;

// The admin app's "Write a reply with AI" on a TCGplayer message (see message-draft.js).
export async function POST(request) {
    return withRequestLogging(request, "POST /api/admin/tcg/messages/draft", async ({ logger, internalError }) => {
        const authError = await requireAdminAccess(request, "marketplace.manage", logger);
        if (authError) return authError;
        try {
            const body = await request.json().catch(() => ({}));
            if (!Array.isArray(body?.thread) || !body.thread.length) {
                return NextResponse.json({ error: "thread is required." }, { status: 400 });
            }
            const draft = await draftTcgReply(body);
            logger?.info?.({ event: "admin.tcg.messages.draft", by: draft.by, refund: !!draft.refund });
            return NextResponse.json(draft);
        } catch (error) {
            return internalError(error, { event: "admin.tcg.messages.draft.failure" });
        }
    });
}
