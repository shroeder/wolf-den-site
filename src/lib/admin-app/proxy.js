import "server-only";

import { NextResponse } from "next/server";

import { verifyAdminApiKey } from "@/lib/admin/admin-auth";
import { requireAdminAppAuth } from "@/lib/admin-app/auth";
import { hasPermission } from "@/lib/admin-app/permissions";
import { getDecryptedCredential, resolveOpenAiKey, resolveSquareAccessToken, upsertIntegration } from "@/lib/admin-app/integrations";
import { db } from "@/lib/db";
import { logGeneration, logText } from "@/lib/marketplace/ai-ledger.js";
import { createServerLogger } from "@/lib/server-logger";
import { expandShopOrderLines } from "@/lib/admin-app/shop-order-lines.js";
import { annotateFifoCosts } from "@/lib/admin-app/fifo-annotate.js";
import { remapSaleLines } from "@/lib/admin-app/sale-remap.js";
import { realFeesInPayments } from "@/lib/whatnot/ledger.js";

const proxyLogger = createServerLogger({ source: "api", subsystem: "admin-app-proxy" });

// The single flagship store (The Wolf Den) whose credentials come from Vercel env. Cached per process.
let flagshipStoreIdCache;
async function flagshipStoreId() {
    if (flagshipStoreIdCache === undefined) {
        const row = await db.queryOne(
            "SELECT id FROM stores WHERE uses_env_credentials = TRUE ORDER BY created_at ASC LIMIT 1"
        );
        flagshipStoreIdCache = row?.id || null;
    }
    return flagshipStoreIdCache;
}

const P = {
    LEDGER_VIEW: "ledger.view",
    CASH_VIEW: "cash.view",
    TRADES_VIEW: "trades.view",
    TRADES_EDIT: "trades.edit",
    COGS_VIEW: "cogs.view",
    INVENTORY_SCAN: "inventory.scan",
    LABELS_PRINT: "labels.print",
    MYSTERY_MANAGE: "mystery.manage",
    CONSIGNORS_MANAGE: "consignors.manage",
    REPORTS_VIEW: "reports.view",
    BANKING_VIEW: "banking.view",
    AI_USE: "ai.use",
};

/**
 * Scoped pass-through proxies. The phone holds NO upstream secrets; it sends the
 * real upstream path to us, we verify the staff session + an allowlisted path →
 * required-permission rule, then forward with the server-held credential.
 *
 * Each upstream defines:
 *  - resolveBaseUrl(): the upstream origin
 *  - rules: [{ prefix, anyOf }] — first matching prefix wins; caller needs ANY
 *    of `anyOf`. A path that matches no rule is rejected (not allowlisted).
 *  - applyAuth({ headers, bodyText }) -> { headers, bodyText, capture? }: inject the secret.
 *    `capture` is an optional async fn run ONLY if the upstream answers 2xx — for work that must not
 *    happen on a rejected call (Plaid's token capture).
 */
const UPSTREAMS = {
    square: {
        resolveBaseUrl: () => "https://connect.squareup.com",
        rules: [
            { prefix: "/v2/catalog", anyOf: [P.INVENTORY_SCAN, P.LABELS_PRINT, P.REPORTS_VIEW, P.COGS_VIEW, P.MYSTERY_MANAGE, P.CONSIGNORS_MANAGE] },
            { prefix: "/v2/inventory", anyOf: [P.INVENTORY_SCAN, P.REPORTS_VIEW, P.COGS_VIEW, P.TRADES_EDIT, P.MYSTERY_MANAGE] },
            { prefix: "/v2/orders", anyOf: [P.REPORTS_VIEW, P.COGS_VIEW, P.CONSIGNORS_MANAGE, P.MYSTERY_MANAGE] },
            { prefix: "/v2/payments", anyOf: [P.REPORTS_VIEW, P.COGS_VIEW, P.CONSIGNORS_MANAGE] },
            { prefix: "/v2/gift-cards", anyOf: [P.TRADES_EDIT, P.TRADES_VIEW, P.REPORTS_VIEW] },
            { prefix: "/v2/locations", anyOf: [P.INVENTORY_SCAN, P.LABELS_PRINT, P.REPORTS_VIEW, P.COGS_VIEW, P.MYSTERY_MANAGE, P.CONSIGNORS_MANAGE, P.TRADES_EDIT] },
        ],
        applyAuth: async ({ headers, bodyText, storeId }) => {
            // The store's OWN Square token (env fallback ONLY for the flagship store).
            const token = await resolveSquareAccessToken(storeId);
            if (!token) throw new ProxyConfigError("square_not_connected");
            headers.set("Authorization", `Bearer ${token}`);
            if (process.env.SQUARE_API_VERSION) {
                headers.set("Square-Version", process.env.SQUARE_API_VERSION);
            }
            return { headers, bodyText };
        },
    },
    openai: {
        resolveBaseUrl: () => "https://api.openai.com",
        rules: [
            { prefix: "/v1", anyOf: [P.AI_USE] },
        ],
        applyAuth: async ({ headers, bodyText, storeId }) => {
            // Per-store OpenAI key (env fallback ONLY for the flagship store).
            const token = await resolveOpenAiKey(storeId);
            if (!token) throw new ProxyConfigError("openai_not_connected");
            headers.set("Authorization", `Bearer ${token}`);
            return { headers, bodyText };
        },
    },
    plaid: {
        resolveBaseUrl: () => {
            const env = (process.env.PLAID_ENV || "production").trim().toLowerCase();
            return `https://${env}.plaid.com`;
        },
        rules: [
            { prefix: "/link", anyOf: [P.BANKING_VIEW] },
            { prefix: "/item", anyOf: [P.BANKING_VIEW] },
            { prefix: "/transactions", anyOf: [P.BANKING_VIEW] },
            { prefix: "/accounts", anyOf: [P.BANKING_VIEW] },
            { prefix: "/institutions", anyOf: [P.BANKING_VIEW] },
        ],
        // Plaid: vendor client_id/secret stay global; the per-store item access_token
        // is injected from store_integrations for non-/link data calls.
        applyAuth: async ({ headers, bodyText, storeId, path }) => {
            const clientId = process.env.PLAID_CLIENT_ID || "";
            const secret = process.env.PLAID_SECRET || "";
            if (!clientId || !secret) throw new ProxyConfigError("plaid_not_configured");

            // Set below if there is a token worth saving; handleProxy runs it only on a 2xx.
            let capture = null;
            let payload = {};
            if (bodyText) {
                try {
                    payload = JSON.parse(bodyText);
                } catch {
                    throw new ProxyConfigError("plaid_invalid_body");
                }
            }
            payload.client_id = clientId;
            payload.secret = secret;

            if (!path.startsWith("/link")) {
                const plaidCred = await getDecryptedCredential(storeId, "plaid");
                const stored = plaidCred?.credential?.access_token || null;
                // ── THE TOKEN WAS PASSING THROUGH HERE AND BEING THROWN AWAY ────────────────────────
                // The ledger app predates this proxy: it exchanged its own public_token and keeps the
                // item access_token in the phone's `plaid_prefs`, sending it in the body of every
                // /transactions and /accounts call. store_integrations — the table built to hold exactly
                // this — stayed EMPTY, because the only writer is the /integrations/plaid/exchange
                // endpoint and the app never calls it.
                //
                // So the bank was reachable from one phone and from nowhere else. Nothing server-side
                // could read an account: no script, no report, no cron. Luke's personal checking (…041)
                // sits on this same item next to the business checking, and asking "what did I pay
                // Anthropic from personal?" had no answer anywhere but that handset.
                //
                // The token is already in our hands on every call, already going to Plaid, and
                // store_integrations already encrypts it at rest (AES-256-GCM, same scheme the exchange
                // endpoint uses). So capture it in passing. Nothing is forwarded that wasn't before.
                const fromApp = typeof payload.access_token === "string" && payload.access_token
                    ? payload.access_token
                    : null;

                // The CLIENT'S token wins when it sends one. Injecting the stored copy over the top
                // would mean a re-link on the phone gets silently overridden by the stale token we
                // captured before it — the app would hold a good token and be unable to use it.
                if (fromApp) {
                    if (storeId && fromApp !== stored) {
                        // ⚠️ ONLY A TOKEN PLAID HAS JUST ACCEPTED IS WORTH KEEPING. Persisting here —
                        // before the upstream call — stored whatever arrived, and the first thing that
                        // reached this code was a deliberately fake token used to prove the capture was
                        // live: Plaid answered INVALID_ACCESS_TOKEN and the junk was saved anyway.
                        //
                        // The phone is unharmed either way (its own token wins, above), but every
                        // server-side reader — script, report, cron — would take the dead token and get
                        // nothing, which reads as "the bank link is broken" rather than "we saved
                        // garbage". So the write is handed back as a closure and run by handleProxy only
                        // after a 2xx. The closure keeps `fromApp`/`stored` in scope, so confirming the
                        // token costs no second read.
                        capture = async () => {
                            try {
                                await upsertIntegration(storeId, "plaid", {
                                    credentialObject: { access_token: fromApp },
                                    // Preserve a known item_id; the body never carries one.
                                    metadata: plaidCred?.metadata || {},
                                });
                                proxyLogger.info("admin_app.proxy.plaid.token_captured", {
                                    storeId,
                                    replaced: Boolean(stored),
                                });
                            } catch (error) {
                                // Capturing the token is a convenience for everything OTHER than this
                                // request. It must never be the reason the banking screen goes blank.
                                proxyLogger.error("admin_app.proxy.plaid.token_capture_failed", error, { storeId });
                            }
                        };
                    }
                } else if (stored) {
                    payload.access_token = stored;
                }
            }

            headers.set("Content-Type", "application/json");
            return { headers, bodyText: JSON.stringify(payload), capture };
        },
    },
};

class ProxyConfigError extends Error {
    constructor(code) {
        super(code);
        this.code = code;
    }
}

function matchRule(rules, path) {
    return rules.find((rule) => path === rule.prefix || path.startsWith(`${rule.prefix}/`) || path.startsWith(rule.prefix)) || null;
}

// Headers we forward from the client request to the upstream. We intentionally
// drop Authorization (replaced) and hop-by-hop / host headers.
const FORWARD_HEADERS = ["content-type", "accept", "idempotency-key", "openai-beta"];

// Record one proxied OpenAI call in the AI ledger. Reads the model/size/quality out of the request the app
// already sent and the token counts out of the response OpenAI already returned — nothing here is estimated.
//
// Every OpenAI call the admin app makes through this proxy is covered by this one function: the entry
// interpreter, the realized-COGS reader, the chat orchestrator, the catalog resolver. None of them need to
// know the ledger exists. Attributed to the signed-in staff member, because the admin app is a person holding
// a phone rather than an unattended job.
async function logProxiedOpenAi({ path, requestBody, responseBody, status, user }) {
    let req = null;
    let res = null;
    try { req = requestBody ? JSON.parse(requestBody) : null; } catch { req = null; }
    try { res = responseBody ? JSON.parse(responseBody) : null; } catch { res = null; }
    const who = user?.name || user?.email || "admin app";
    const label = `Admin app — ${String(path).replace("/v1/", "")}`;
    const failed = status >= 400;

    if (String(path).includes("/images/")) {
        await logGeneration({
            model: req?.model || "gpt-image-1", size: req?.size, quality: req?.quality,
            edit: String(path).includes("/edits"), source: "app/openai", label, prompt: req?.prompt,
            origin: "admin", buyerLabel: who,
            ok: !failed, error: failed ? String(responseBody).slice(0, 300) : null,
        });
        return;
    }
    await logText({
        model: res?.model || req?.model, usage: res?.usage, source: "app/openai", label,
        origin: "admin", buyerLabel: who,
        ok: !failed, error: failed ? String(responseBody).slice(0, 300) : null,
    });
}

/**
 * @param {Request} request
 * @param {"square"|"openai"|"plaid"} upstreamKey
 * @param {{ params: Promise<{ path?: string[] }> }} context
 */
export async function handleProxy(request, upstreamKey, context) {
    const upstream = UPSTREAMS[upstreamKey];

    if (!upstream) {
        return NextResponse.json({ error: "unknown_upstream" }, { status: 404 });
    }

    // Two ways in: the single-store flagship app authenticates with the shared admin key (no login) and
    // acts as owner; or a per-user staff session (if login is ever added) with checked permissions.
    const usingSharedKey = request.headers.get("x-admin-key")
        ? verifyAdminApiKey(request, proxyLogger) === null
        : false;

    let session;
    if (usingSharedKey) {
        session = { user: { id: "flagship-app", storeId: await flagshipStoreId() }, effectivePermissions: [] };
    } else {
        const auth = await requireAdminAppAuth(request, proxyLogger);
        if (auth.response) {
            return auth.response;
        }
        session = auth.session;
    }

    const { path: pathSegments = [] } = (await context.params) || {};
    const path = `/${pathSegments.join("/")}`;

    const rule = matchRule(upstream.rules, path);

    if (!rule) {
        proxyLogger.warn("admin_app.proxy.not_allowlisted", { upstreamKey, path });
        return NextResponse.json({ error: "path_not_allowed" }, { status: 403 });
    }

    const permitted = usingSharedKey || rule.anyOf.some((perm) => hasPermission(session.effectivePermissions, perm));

    if (!permitted) {
        proxyLogger.warn("admin_app.proxy.permission_denied", {
            upstreamKey,
            path,
            userId: session.user.id,
            anyOf: rule.anyOf,
        });
        return NextResponse.json({ error: "forbidden" }, { status: 403 });
    }

    const method = request.method.toUpperCase();
    const hasBody = method !== "GET" && method !== "HEAD" && method !== "DELETE";
    // Binary bodies (e.g. Square catalog image multipart uploads) must be forwarded as RAW BYTES.
    // Reading them with request.text() corrupts the image, which silently dropped every uploaded
    // card image once Square moved behind this proxy. JSON/text bodies still go through as text so
    // per-service applyAuth (e.g. Plaid) can inspect/modify them.
    const reqContentType = request.headers.get("content-type") || "";
    const isBinaryBody = hasBody && (
        reqContentType.startsWith("multipart/") ||
        reqContentType.startsWith("image/") ||
        reqContentType.includes("application/octet-stream")
    );
    let bodyText = hasBody && !isBinaryBody ? await request.text() : null;
    const bodyBytes = isBinaryBody ? Buffer.from(await request.arrayBuffer()) : null;

    let headers = new Headers();
    for (const name of FORWARD_HEADERS) {
        const value = request.headers.get(name);
        if (value) headers.set(name, value);
    }

    // Work an upstream wants done only if its call SUCCEEDS (see the Plaid token capture). Optional —
    // most upstreams return nothing here.
    let capture = null;

    try {
        ({ headers, bodyText, capture = null } = await upstream.applyAuth({
            headers,
            bodyText,
            storeId: session.user.storeId,
            path,
        }));
    } catch (error) {
        if (error instanceof ProxyConfigError) {
            proxyLogger.error("admin_app.proxy.config_error", error, { upstreamKey, code: error.code });
            return NextResponse.json({ error: error.code }, { status: 502 });
        }
        throw error;
    }

    const search = new URL(request.url).search || "";
    const targetUrl = `${upstream.resolveBaseUrl()}${path}${search}`;

    let upstreamResponse;
    try {
        upstreamResponse = await fetch(targetUrl, {
            method,
            headers,
            body: isBinaryBody ? bodyBytes : bodyText,
        });
    } catch (error) {
        proxyLogger.error("admin_app.proxy.upstream_unreachable", error, { upstreamKey, path });
        return NextResponse.json({ error: "upstream_unreachable" }, { status: 502 });
    }

    let responseBody = await upstreamResponse.text();

    // The upstream accepted the call, so anything applyAuth wanted to keep is now known-good — the Plaid
    // item access_token being the one case. Deliberately after the response and never before it: a
    // credential the vendor has just rejected is worse than none, because every later reader takes the
    // dead one and reports a broken bank link instead of a missing one.
    if (capture && upstreamResponse.ok) {
        await capture();
    }

    // ── ONLINE ORDERS ARRIVE AS ONE ANONYMOUS LUMP, AND THIS IS WHERE THEY ARE PUT BACK TOGETHER ─────────
    // The website charges a single payment per basket without creating an itemised Square order, so Square
    // invents one unnamed CUSTOM_AMOUNT line carrying only "Shop order <uuid>". Every report downstream then
    // shows "Unknown Product · cost $0.00 · 97% margin".
    //
    // The phone reads Square THROUGH this proxy, so repairing it here fixes every screen at once with no app
    // release — and it repairs orders already placed, which nothing else can: a paid Square order is
    // immutable. See shop-order-lines.js for why the money is held exactly and when it refuses.
    if (upstreamKey === "square" && upstreamResponse.ok && path.startsWith("/v2/orders")) {
        responseBody = await expandShopOrderLines(responseBody)
            .catch(() => responseBody);   // a reporting nicety must never be able to break the report

        // ── AND WHAT EACH LINE ACTUALLY COST ─────────────────────────────────────────────────────────
        // FIFO cost belongs on the SALE, not on the item: it depends on how many of that item were sold
        // before it. The reconciler has already worked each one out; this hangs it on the line the app is
        // about to read. Added alongside the existing fields, never in place of them.
        // A line rung on the wrong item is pointed at the right one FIRST (sale_line_remap), so the cost
        // below is worked out for the item it should have been.
        responseBody = await remapSaleLines(responseBody)
            .catch(() => responseBody);
        responseBody = await annotateFifoCosts(responseBody)
            .catch(() => responseBody);
    }

    // Whatnot's real fee, once its financial report has it, in place of the estimate the sale was rung up with.
    if (upstreamKey === "square" && upstreamResponse.ok && path.startsWith("/v2/payments")) {
        responseBody = await realFeesInPayments(responseBody).catch(() => responseBody);
    }

    // Everything the admin app sends to OpenAI comes through here, so this one place covers the whole app —
    // the entry interpreter, the COGS reader, the chat orchestrator, the catalog resolver — without any of
    // those services knowing the ledger exists. Attributed to the signed-in staff member, since the app is a
    // person holding a phone, not an unattended job.
    if (upstreamKey === "openai") {
        await logProxiedOpenAi({ path, requestBody: bodyText, responseBody, status: upstreamResponse.status, user: session.user })
            .catch(() => { /* never let bookkeeping change what the app gets back */ });
    }

    proxyLogger.info("admin_app.proxy.forwarded", {
        upstreamKey,
        path,
        method,
        status: upstreamResponse.status,
        userId: session.user.id,
    });

    return new NextResponse(responseBody, {
        status: upstreamResponse.status,
        headers: {
            "Content-Type": upstreamResponse.headers.get("content-type") || "application/json",
            "Cache-Control": "no-store",
        },
    });
}
