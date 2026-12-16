import { NextResponse } from "next/server";

import { driverAuthorized, nextJobs } from "@/lib/tcgplayer/driver-api.js";

export const dynamic = "force-dynamic";

// The Chrome add-on asks for work here every minute. See src/lib/tcgplayer/driver-api.js.
export async function GET(request) {
    if (!driverAuthorized(request)) return NextResponse.json({ error: "unauthorized" }, { status: 401 });
    return NextResponse.json(await nextJobs());
}
