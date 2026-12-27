import { put } from "@vercel/blob";
import { NextResponse } from "next/server";

import { requireAdminAccess } from "@/lib/admin/admin-auth";
import { withRequestLogging } from "@/lib/server-logger";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

// One side of a card for a Whatnot listing. The body is the JPEG itself, already downscaled by the app (Vercel caps a
// body near 4.5 MB). Public because Whatnot fetches it by URL.
export async function POST(request) {
    return withRequestLogging(request, "POST /api/admin/whatnot/photo", async ({ logger, internalError }) => {
        const authError = await requireAdminAccess(request, "marketplace.manage", logger);
        if (authError) return authError;
        try {
            const bytes = Buffer.from(await request.arrayBuffer());
            if (bytes[0] !== 0xff || bytes[1] !== 0xd8) return NextResponse.json({ error: "That isn't a JPEG photo." }, { status: 415 });
            if (bytes.length > 4 * 1024 * 1024) return NextResponse.json({ error: "That photo is too big." }, { status: 413 });
            const side = new URL(request.url).searchParams.get("side") === "back" ? "back" : "front";
            const blob = await put(`whatnot/${side}.jpg`, bytes, { access: "public", contentType: "image/jpeg", addRandomSuffix: true });
            return NextResponse.json({ ok: true, url: blob.url });
        } catch (error) {
            return internalError(error, { event: "admin.whatnot.photo.failure" });
        }
    });
}
