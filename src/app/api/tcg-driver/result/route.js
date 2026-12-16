import { NextResponse } from "next/server";

import { driverAuthorized, saveFetchedOrder, saveShipResult } from "@/lib/tcgplayer/driver-api.js";

export const dynamic = "force-dynamic";

// The Chrome add-on posts what it read from TCGplayer here.
export async function POST(request) {
    if (!driverAuthorized(request)) return NextResponse.json({ error: "unauthorized" }, { status: 401 });
    const body = await request.json().catch(() => ({}));
    if (body.kind === "fetch_order") return NextResponse.json(await saveFetchedOrder(Number(body.taskId), body.order));
    if (body.kind === "mark_shipped") return NextResponse.json(await saveShipResult(Number(body.taskId), body));
    return NextResponse.json({ ok: false, error: "unknown kind" }, { status: 400 });
}
