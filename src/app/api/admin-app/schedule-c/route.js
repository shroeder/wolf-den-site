import { NextResponse } from "next/server";

import { verifyAdminApiKey } from "@/lib/admin/admin-auth";
import { saveAnswer, scheduleC } from "@/lib/admin-app/schedule-c.js";
import { withRequestLogging } from "@/lib/server-logger";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 60;

const goodYear = (y) => Number.isInteger(y) && y >= 2026 && y <= 2100;

// GET /api/admin-app/schedule-c[?year=]  the business tax form, line by line. Opened by hand; nothing polls it.
export async function GET(request) {
    return withRequestLogging(request, "GET /api/admin-app/schedule-c", async ({ logger, internalError }) => {
        const authError = verifyAdminApiKey(request, logger);
        if (authError) return authError;
        try {
            const asked = new URL(request.url).searchParams.get("year");
            if (asked && !goodYear(Number(asked))) return NextResponse.json({ error: "Pick a year from 2026 on." }, { status: 400 });
            return NextResponse.json(await scheduleC({ year: asked ? Number(asked) : undefined }), { headers: { "Cache-Control": "no-store" } });
        } catch (error) {
            return internalError(error, { event: "admin.scheduleC.failure" });
        }
    });
}

// POST { year, key, value }  one number only Luke knows. Answers with the form refigured.
export async function POST(request) {
    return withRequestLogging(request, "POST /api/admin-app/schedule-c", async ({ logger, internalError }) => {
        const authError = verifyAdminApiKey(request, logger);
        if (authError) return authError;
        try {
            const body = await request.json().catch(() => ({}));
            const year = Number(body.year);
            if (!goodYear(year)) return NextResponse.json({ error: "Pick a year from 2026 on." }, { status: 400 });
            try { await saveAnswer({ year, key: String(body.key || ""), value: body.value }); }
            catch (error) {
                if (/Unknown field|Enter a number/.test(error.message)) return NextResponse.json({ error: error.message }, { status: 400 });
                throw error;
            }
            return NextResponse.json(await scheduleC({ year }), { headers: { "Cache-Control": "no-store" } });
        } catch (error) {
            return internalError(error, { event: "admin.scheduleC.save_failure" });
        }
    });
}
