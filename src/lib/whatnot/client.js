import "server-only";

// Whatnot's official Seller API v2 (developers.whatnot.com). WHATNOT_API_KEY is a personal access token the account
// owner makes in the Whatnot developer dashboard: scopes read:shows, read/write:inventory, read/write:merchandising.
const BASE = "https://api.whatnot.com/seller-api/rest/v2";

export const connected = () => Boolean(process.env.WHATNOT_API_KEY);

export class WhatnotError extends Error {
    constructor(message, status) { super(message); this.status = status; }
}

const PLAIN = {
    "seller-not-approved": "Whatnot hasn't approved this account to use its API yet.",
    "product-creation-disabled": "Whatnot hasn't turned on creating listings through its API for this account.",
    "product-update-disabled": "Whatnot hasn't turned on changing listings through its API for this account.",
    "inventory-writes-disabled": "Whatnot hasn't turned on setting stock through its API for this account.",
    "seller-verification-required": "Whatnot wants the account verified first. Check the Whatnot seller dashboard.",
};

function explain(status, body) {
    if (status === 401) return "Whatnot didn't accept the key. It may be wrong or expired.";
    if (PLAIN[body?.type]) return PLAIN[body.type];
    if (body?.type === "missing-scope") return `The Whatnot key is missing a permission: ${[].concat(body.required_scopes || []).join(", ")}`;
    if (Array.isArray(body?.detail)) return "Whatnot: " + body.detail.map((d) => `${(d.loc || []).slice(1).join(".")} ${d.msg}`).join("; ");
    return `Whatnot: ${body?.detail || body?.title || `error ${status}`}`;
}

export async function whatnot(path, { method = "GET", body } = {}) {
    if (!connected()) throw new WhatnotError("The Whatnot key isn't set up yet.", 503);
    for (let attempt = 0; ; attempt++) {
        const res = await fetch(BASE + path, {
            method,
            headers: {
                Authorization: `Bearer ${process.env.WHATNOT_API_KEY.trim()}`,
                Accept: "application/json",
                ...(body ? { "Content-Type": "application/json" } : {}),
            },
            body: body ? JSON.stringify(body) : undefined,
            cache: "no-store",
            signal: AbortSignal.timeout(20000),
        });
        if (res.status === 429 && attempt < 4) {
            await new Promise((r) => setTimeout(r, (Number(res.headers.get("retry-after")) || 1) * 1000 * (attempt + 1)));
            continue;
        }
        const text = await res.text();
        let json = null;
        try { json = text ? JSON.parse(text) : {}; } catch { /* not JSON: explain() falls back to the status */ }
        if (!res.ok) throw new WhatnotError(explain(res.status, json), res.status);
        return json || {};
    }
}

/** What the key may read, by asking: { orders: "ok" | the reason not, ... }. Nothing from the answers is kept. */
export async function keyAccess() {
    const names = ["shows", "products", "orders", "shipments", "customers"];
    const said = await Promise.all(names.map((n) => whatnot(`/${n}?limit=1`).then(() => "ok", (e) => `${e.status || ""} ${e.message}`.trim())));
    return Object.fromEntries(names.map((n, i) => [n, said[i]]));
}
