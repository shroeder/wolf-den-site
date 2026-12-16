import { NextResponse } from "next/server";

import { sendAdminPush } from "@/lib/push/send.js";

// The TCGplayer driver (Projects/tcg-driver, on Fly) calls this when it stops or a task needs a person:
// a human check at login, a refund screen it has not seen, a task that failed three times.
export async function POST(request) {
    const secret = process.env.TCG_DRIVER_SECRET;
    if (!secret || request.headers.get("x-driver-secret") !== secret) {
        return NextResponse.json({ error: "unauthorized" }, { status: 401 });
    }
    const { title, body } = await request.json().catch(() => ({}));
    await sendAdminPush({
        title: String(title || "TCGplayer driver").slice(0, 120),
        body: String(body || "").slice(0, 300),
        channels: ["full"],
    });
    return NextResponse.json({ ok: true });
}
