import { NextResponse } from "next/server";

import { driverAuthorized, listingsForReprice } from "@/lib/tcgplayer/driver-api.js";

export const dynamic = "force-dynamic";

// The Chrome add-on's "Reprice all" reads the product list from here.
export async function GET(request) {
    if (!driverAuthorized(request)) return NextResponse.json({ error: "unauthorized" }, { status: 401 });
    return NextResponse.json({ listings: await listingsForReprice() });
}
