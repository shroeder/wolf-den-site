import "server-only";

import { randomUUID } from "node:crypto";

import { shared, TTL } from "@/lib/marketplace/shared-cache.js";
import { createServerLogger } from "@/lib/server-logger";
import { patientFetch } from "@/lib/square-patient-fetch.js";

const SQUARE_API_BASE = "https://connect.squareup.com";
const DEFAULT_SALES_LOOKBACK_DAYS = 90;
const DEFAULT_MYSTERY_PACK_ITEM_ID = "XGXASEUSGRYBX2XQDIKVU4FA";
// The shop "Just In" tab surfaces variations Square stamped as created within this window.
const SHOP_NEW_ITEMS_LOOKBACK_HOURS = 24;
// Keep the "Just In" tab from filling with bulk single commons: a scanned single (TCG-<id> SKU)
// only shows there at/above this dollar value. Sealed product, supplies, etc. always show. This
// mirrors the Discord broadcast's single gate (DISCORD_SINGLE_MIN_PRICE), at a higher threshold.
const SHOP_NEW_TAB_SINGLE_MIN_PRICE = 50;
const squareLogger = createServerLogger({ source: "api", subsystem: "square" });

const normalizeLookbackDays = (value) => {
    const nextValue = Number(value);

    if (!Number.isFinite(nextValue) || nextValue <= 0) {
        return DEFAULT_SALES_LOOKBACK_DAYS;
    }

    return Math.floor(nextValue);
};

const toDisplayName = (itemName, variationName) => {
    if (!variationName || variationName === "Regular") {
        return itemName;
    }

    return `${itemName} - ${variationName}`;
};

const normalizeMoney = (amount) => Number(amount || 0) / 100;
const toAmountCents = (amountDollars) => Math.round(Number(amountDollars || 0) * 100);

const chunk = (values, size) => {
    const chunks = [];

    for (let index = 0; index < values.length; index += size) {
        chunks.push(values.slice(index, index + size));
    }

    return chunks;
};

const getCatalogImageId = (item, variation) => {
    const variationImageId = variation.item_variation_data?.image_ids?.[0];

    if (variationImageId) {
        return variationImageId;
    }

    return item.item_data?.image_ids?.[0] || null;
};

async function getImageUrlLookup(imageIds) {
    const urls = new Map();

    for (const batch of chunk(imageIds, 1000)) {
        if (!batch.length) {
            continue;
        }

        const payload = await squareFetch("/v2/catalog/batch-retrieve", {
            method: "POST",
            body: JSON.stringify({
                object_ids: batch,
            }),
        });

        for (const object of payload.objects || []) {
            if (object.type !== "IMAGE") {
                continue;
            }

            if (object.id && object.image_data?.url) {
                urls.set(object.id, object.image_data.url);
            }
        }
    }

    return urls;
}

function getSquareHeaders() {
    squareLogger.info("square.env.validation.started", {
        step: "env_validation_started",
    });

    const accessToken = process.env.SQUARE_ACCESS_TOKEN;

    if (!accessToken) {
        squareLogger.error("square.env.validation.failed", {
            step: "env_validation_failed",
            reason: "missing_square_access_token",
        });

        throw new Error("Missing Square access token.");
    }

    squareLogger.info("square.env.validation.passed", {
        step: "env_validation_passed",
    });

    const headers = {
        Authorization: `Bearer ${accessToken}`,
        "Content-Type": "application/json",
    };

    if (process.env.SQUARE_API_VERSION) {
        headers["Square-Version"] = process.env.SQUARE_API_VERSION;
    }

    return headers;
}

// Exported so the cost-sync reconciler can reuse the ONE Square client — its base url, headers, logging and
// error shape — rather than standing up a second one that would drift from this on the first change.
export async function squareFetch(path, init = {}) {
    const endpoint = path.split("?")[0];

    squareLogger.info("square.api_call.started", {
        step: "square_api_call_started",
        endpoint,
        method: init.method || "GET",
    });

    try {
        const response = await patientFetch(`${SQUARE_API_BASE}${path}`, {
            ...init,
            headers: {
                ...getSquareHeaders(),
                ...(init.headers || {}),
            },
            cache: "no-store",
        });
        const payload = await response.json().catch(() => null);

        if (!response.ok) {
            const squareCode = payload?.errors?.[0]?.code;

            squareLogger.error("square.api_call.failed", {
                step: "square_api_call_failed",
                endpoint,
                status: response.status,
                squareCode,
            });

            // Carry Square's own explanation. "status 400" alone sends you back to the API to ask what was
            // wrong with the payload; the detail says it outright.
            const squareDetail = payload?.errors?.[0]?.detail;
            const error = new Error(
                `Square request failed for ${path} with status ${response.status}.${squareDetail ? ` ${squareDetail}` : ""}`,
            );

            error.squareStatus = response.status;
            error.squareCode = squareCode;
            error.squareDetail = squareDetail;

            throw error;
        }

        squareLogger.info("square.api_call.succeeded", {
            step: "square_api_call_succeeded",
            endpoint,
            status: response.status,
        });

        return payload;
    } catch (error) {
        if (error instanceof Error && !error.message.startsWith("Square request failed for")) {
            squareLogger.error("square.api_call.failed", error, {
                step: "square_api_call_failed",
                endpoint,
            });
        }

        throw error;
    }
}

export function getSquareLocationId() {
    const locationId = process.env.SQUARE_LOCATION_ID;

    squareLogger.info("square.location.env.validation.started", {
        step: "env_validation_started",
    });

    if (!locationId) {
        squareLogger.error("square.location.env.validation.failed", {
            step: "env_validation_failed",
            reason: "missing_square_location_id",
        });

        throw new Error("Missing Square location ID.");
    }

    squareLogger.info("square.location.env.validation.passed", {
        step: "env_validation_passed",
    });

    return locationId;
}

function normalizeCustomerEmail(value) {
    const normalized = String(value || "").trim().toLowerCase();

    return normalized || null;
}

function splitFullName(fullName) {
    const normalized = String(fullName || "").trim();

    if (!normalized) {
        return {
            givenName: null,
            familyName: null,
        };
    }

    const parts = normalized.split(/\s+/).filter(Boolean);

    if (parts.length === 1) {
        return {
            givenName: parts[0],
            familyName: null,
        };
    }

    return {
        givenName: parts.slice(0, -1).join(" "),
        familyName: parts[parts.length - 1],
    };
}

export async function findSquareCustomerByEmail(email) {
    const normalizedEmail = normalizeCustomerEmail(email);

    if (!normalizedEmail) {
        return null;
    }

    const payload = await squareFetch("/v2/customers/search", {
        method: "POST",
        body: JSON.stringify({
            query: {
                filter: {
                    email_address: {
                        exact: normalizedEmail,
                    },
                },
                sort: {
                    field: "CREATED_AT",
                    order: "DESC",
                },
            },
            limit: 1,
        }),
    });

    return payload.customers?.[0] || null;
}

export async function getSquareCustomerById(customerId) {
    const normalizedCustomerId = String(customerId || "").trim();

    if (!normalizedCustomerId) {
        return null;
    }

    const payload = await squareFetch(`/v2/customers/${normalizedCustomerId}`);

    return payload.customer || null;
}

export async function upsertSquareCustomerProfile({
    preferredCustomerId,
    allowEmailLookup = true,
    email,
    name,
    phone,
    addressLine1,
    addressLine2,
    city,
    state,
    postalCode,
    country,
}) {
    const normalizedEmail = normalizeCustomerEmail(email);

    if (!normalizedEmail) {
        throw new Error("Missing customer email.");
    }

    const { givenName, familyName } = splitFullName(name);
    const preferredId = String(preferredCustomerId || "").trim();
    const existingCustomer = preferredId
        ? await getSquareCustomerById(preferredId).catch(() => null)
        : (allowEmailLookup ? await findSquareCustomerByEmail(normalizedEmail) : null);
    const address = {
        address_line_1: String(addressLine1 || "").trim() || undefined,
        address_line_2: String(addressLine2 || "").trim() || undefined,
        locality: String(city || "").trim() || undefined,
        administrative_district_level_1: String(state || "").trim().toUpperCase() || undefined,
        postal_code: String(postalCode || "").trim() || undefined,
        country: String(country || "US").trim().toUpperCase() || "US",
    };

    const payload = {
        email_address: normalizedEmail,
        phone_number: String(phone || "").trim() || undefined,
        given_name: givenName || undefined,
        family_name: familyName || undefined,
        address,
    };

    if (existingCustomer?.id) {
        const updated = await squareFetch(`/v2/customers/${existingCustomer.id}`, {
            method: "PUT",
            body: JSON.stringify(payload),
        });

        return updated.customer || null;
    }

    const created = await squareFetch("/v2/customers", {
        method: "POST",
        body: JSON.stringify({
            ...payload,
            idempotency_key: randomUUID(),
        }),
    });

    return created.customer || null;
}

export function toCheckoutProfileFromSquareCustomer(customer) {
    if (!customer) {
        return null;
    }

    const fullName = [customer.given_name, customer.family_name].filter(Boolean).join(" ").trim();

    return {
        name: fullName || null,
        email: customer.email_address || null,
        phone: customer.phone_number || null,
        addressLine1: customer.address?.address_line_1 || null,
        addressLine2: customer.address?.address_line_2 || null,
        city: customer.address?.locality || null,
        state: customer.address?.administrative_district_level_1 || null,
        postalCode: customer.address?.postal_code || null,
        country: customer.address?.country || null,
    };
}

export async function listConsignorCatalog(categoryId) {
    const variations = [];
    const imageIds = new Set();
    let cursor = null;

    do {
        const params = new URLSearchParams({ types: "ITEM" });

        if (cursor) {
            params.set("cursor", cursor);
        }

        const payload = await squareFetch(`/v2/catalog/list?${params.toString()}`);

        for (const item of payload.objects || []) {
            if (item.type !== "ITEM") {
                continue;
            }

            // Square returns category as item_data.category_id (legacy) or
            // item_data.categories[].id (current API). Check both.
            const legacyCategoryId = item.item_data?.category_id;
            const categoriesArray = item.item_data?.categories || [];
            const matchesCategory =
                legacyCategoryId === categoryId ||
                categoriesArray.some((c) => c.id === categoryId);

            if (!matchesCategory) {
                continue;
            }

            for (const variation of item.item_data?.variations || []) {
                const imageId = getCatalogImageId(item, variation);

                if (imageId) {
                    imageIds.add(imageId);
                }

                variations.push({
                    id: variation.id,
                    name: toDisplayName(item.item_data?.name || "Unnamed Item", variation.item_variation_data?.name),
                    price: normalizeMoney(variation.item_variation_data?.price_money?.amount),
                    imageId,
                });
            }
        }

        cursor = payload.cursor || null;
    } while (cursor);

    const imageUrlLookup = await getImageUrlLookup(Array.from(imageIds));

    squareLogger.info("square.catalog.list.completed", {
        categoryId,
        variationCount: variations.length,
    });

    return variations.map((variation) => ({
        id: variation.id,
        name: variation.name,
        price: variation.price,
        imageUrl: variation.imageId ? imageUrlLookup.get(variation.imageId) || null : null,
    }));
}

// Given Square variation ids, return Map(variationId -> string[] of the parent item's category ids).
// Used to attribute an off-Square trade-out to a consignor (whose items all live under one Square
// category). Mirrors the category detection in listConsignorCatalog / listShopInventory: an item can
// carry a legacy `category_id`, a `reporting_category`, and/or a `categories[]` array.
export async function resolveVariationCategories(variationIds) {
    const ids = Array.from(new Set((variationIds || []).map((id) => String(id || "")).filter(Boolean)));
    const result = new Map();

    if (!ids.length) {
        return result;
    }

    const collectItemCategories = (itemCategories, item) => {
        if (!item || item.type !== "ITEM" || !item.id) {
            return;
        }
        const data = item.item_data || {};
        const set = new Set();
        if (data.category_id) set.add(data.category_id);
        if (data.reporting_category?.id) set.add(data.reporting_category.id);
        for (const category of data.categories || []) {
            if (category?.id) set.add(category.id);
        }
        itemCategories.set(item.id, set);
    };

    for (const batch of chunk(ids, 900)) {
        if (!batch.length) {
            continue;
        }

        const payload = await squareFetch("/v2/catalog/batch-retrieve", {
            method: "POST",
            body: JSON.stringify({ object_ids: batch, include_related_objects: true }),
        });

        const itemCategories = new Map(); // itemId -> Set(categoryId)
        for (const obj of payload.related_objects || []) collectItemCategories(itemCategories, obj);
        for (const obj of payload.objects || []) collectItemCategories(itemCategories, obj);

        for (const obj of payload.objects || []) {
            if (obj.type !== "ITEM_VARIATION" || !obj.id) {
                continue;
            }
            const itemId = obj.item_variation_data?.item_id;
            const cats = itemId ? itemCategories.get(itemId) : null;
            result.set(obj.id, cats ? Array.from(cats) : []);
        }
    }

    return result;
}

export async function getInventoryCounts(variationIds) {
    const locationId = getSquareLocationId();

    const totals = new Map();

    for (const batch of chunk(variationIds, 1000)) {
        if (!batch.length) {
            continue;
        }

        const payload = await squareFetch("/v2/inventory/counts/batch-retrieve", {
            method: "POST",
            body: JSON.stringify({
                catalog_object_ids: batch,
                location_ids: [locationId],
                states: ["IN_STOCK"],
            }),
        });

        for (const count of payload.counts || []) {
            if (count.state !== "IN_STOCK") {
                continue;
            }

            const current = totals.get(count.catalog_object_id) || 0;
            const nextValue = current + Number(count.quantity || 0);

            totals.set(count.catalog_object_id, nextValue);
        }
    }

    return totals;
}

// ── WRITING OFF A CARD THAT IS NOT IN THE CASE ──────────────────────────────────────────────────────────────
// Luke, 2026-11-13: "we need something in both apps to manually verify what we have for singles, that way we
// can conclusively say what we dont have."
//
// ⚠️ IN_STOCK -> WASTE, NOT IN_STOCK -> SOLD, AND THE DIFFERENCE IS THE BOOKS. A write-off is a unit that is
// simply gone: no customer, no money, no revenue line. Recording it as SOLD would consume the card's FIFO
// cost layer as cost-of-goods against a sale that never happened, which shows up as margin on revenue that
// does not exist — stock-moves.js already reads IN_STOCK -> NONE as exactly this, "a unit that is simply
// gone", so the ledger understands the transition it is being handed.
//
// Best-effort and per-line, like the sale adjustment it sits next to: one refused write-off must not abandon
// the rest of an audit somebody is halfway through.
export async function writeOffInventory(items, { idempotencyKey } = {}) {
    const locationId = getSquareLocationId();
    const occurredAt = new Date().toISOString();

    const changes = [];
    for (const item of items || []) {
        const catalogObjectId = String(item?.catalogObjectId || "").trim();
        const quantity = Math.floor(Number(item?.quantity || 0));
        if (!catalogObjectId || catalogObjectId === "cart" || quantity < 1) continue;
        changes.push({
            type: "ADJUSTMENT",
            adjustment: {
                catalog_object_id: catalogObjectId,
                location_id: locationId,
                // WASTE, not NONE: Square refuses IN_STOCK -> NONE ("Unsupported adjustment state transition",
                // Eric's first write-off, 2026-12-16). stock-moves.js reads WASTE as "simply gone" too.
                from_state: "IN_STOCK",
                to_state: "WASTE",
                quantity: String(quantity),
                occurred_at: occurredAt,
            },
        });
    }
    if (!changes.length) return { applied: 0 };

    const results = [];
    for (const batch of chunk(changes, 100)) {
        const payload = await squareFetch("/v2/inventory/changes/batch-create", {
            method: "POST",
            body: JSON.stringify({
                idempotency_key: `${idempotencyKey || randomUUID()}-wo-${results.length}`,
                changes: batch,
            }),
        });
        results.push(...(payload?.counts || []));
    }
    return { applied: changes.length, counts: results };
}

/**
 * What a person just counted on the shelf, as the new truth. PHYSICAL_COUNT, because the phone knows a total and not a
 * change; stock-moves.js already reads a short count as units that are simply gone.
 */
export async function setShelfCount(variationId, quantity) {
    const payload = await squareFetch("/v2/inventory/changes/batch-create", {
        method: "POST",
        body: JSON.stringify({
            idempotency_key: randomUUID(),
            changes: [{
                type: "PHYSICAL_COUNT",
                physical_count: {
                    catalog_object_id: variationId,
                    location_id: getSquareLocationId(),
                    state: "IN_STOCK",
                    quantity: String(quantity),
                    occurred_at: new Date().toISOString(),
                },
            }],
        }),
    });
    return payload?.counts || [];
}

// Move sold quantities out of IN_STOCK so an online-purchased card can't be double-sold in-store.
// Records an ADJUSTMENT (IN_STOCK -> SOLD) per line. `items` is [{ catalogObjectId, quantity }].
// Best-effort: callers should not fail a completed order if this throws (payment already captured).
export async function adjustInventoryForSale(items, { idempotencyKey } = {}) {
    const locationId = getSquareLocationId();
    const occurredAt = new Date().toISOString();

    const changes = [];
    for (const item of items || []) {
        const catalogObjectId = String(item?.catalogObjectId || "").trim();
        const quantity = Math.floor(Number(item?.quantity || 0));

        // Skip the synthetic "cart" placeholder row and anything without a real variation id.
        if (!catalogObjectId || catalogObjectId === "cart" || quantity < 1) {
            continue;
        }

        changes.push({
            type: "ADJUSTMENT",
            adjustment: {
                catalog_object_id: catalogObjectId,
                location_id: locationId,
                from_state: "IN_STOCK",
                to_state: "SOLD",
                quantity: String(quantity),
                occurred_at: occurredAt,
            },
        });
    }

    if (!changes.length) {
        return { applied: 0 };
    }

    const results = [];
    // Square caps this endpoint at 100 changes per request.
    for (const batch of chunk(changes, 100)) {
        const payload = await squareFetch("/v2/inventory/changes/batch-create", {
            method: "POST",
            body: JSON.stringify({
                idempotency_key: `${idempotencyKey || randomUUID()}-${results.length}`,
                changes: batch,
            }),
        });

        results.push(...(payload?.counts || []));
    }

    return { applied: changes.length, counts: results };
}

// Read the shop's sales-tax rate straight from Square so online orders are taxed at the exact same
// rate as the counter — no hardcoded number to keep in sync. Sums the enabled additive tax objects
// (a single-location shop normally has just one, e.g. "Sales Tax 7.375%"). Returns a decimal
// (0.07375). Env SHOP_TAX_RATE overrides this entirely if the owner ever wants to force a rate.
// Cached in-memory for an hour so we don't hit the catalog on every cart render.
const DEFAULT_SHOP_TAX_RATE = 0.06875; // MN state base — only used if Square + env both give nothing
let shopTaxRateCache = { rate: null, fetchedAt: 0 };
const SHOP_TAX_RATE_TTL_MS = 60 * 60 * 1000;

export async function getShopSalesTaxRate() {
    const override = Number(process.env.SHOP_TAX_RATE);
    if (Number.isFinite(override) && override >= 0 && override < 0.2) {
        return override;
    }

    const now = Date.now();
    if (shopTaxRateCache.rate !== null && now - shopTaxRateCache.fetchedAt < SHOP_TAX_RATE_TTL_MS) {
        return shopTaxRateCache.rate;
    }

    try {
        let cursor = null;
        let summed = 0;
        let found = false;

        do {
            const params = new URLSearchParams({ types: "TAX" });
            if (cursor) {
                params.set("cursor", cursor);
            }

            const payload = await squareFetch(`/v2/catalog/list?${params.toString()}`);

            for (const obj of payload?.objects || []) {
                const tax = obj?.tax_data;
                if (!tax || tax.enabled === false) {
                    continue;
                }
                // Only "additive" taxes get added on top of the price (what a customer pays extra).
                if (tax.inclusion_type && tax.inclusion_type !== "ADDITIVE") {
                    continue;
                }

                const pct = Number(tax.percentage);
                if (Number.isFinite(pct) && pct > 0) {
                    summed += pct / 100;
                    found = true;
                }
            }

            cursor = payload?.cursor || null;
        } while (cursor);

        // Sanity clamp so a misconfigured Square (e.g. many stacked taxes) can't wildly overcharge.
        const rate = found && summed > 0 && summed < 0.15 ? summed : DEFAULT_SHOP_TAX_RATE;
        shopTaxRateCache = { rate, fetchedAt: now };
        return rate;
    } catch (error) {
        squareLogger.warn("square.tax_rate.fetch_failed", {
            errorMessage: error instanceof Error ? error.message : "unknown_error",
        });
        return shopTaxRateCache.rate !== null ? shopTaxRateCache.rate : DEFAULT_SHOP_TAX_RATE;
    }
}

export async function searchSalesForVariations(variationLookup, options = {}) {
    const locationId = getSquareLocationId();

    const lookbackDays = normalizeLookbackDays(options.lookbackDays);
    const parsedStart = options.startAt ? new Date(options.startAt) : null;
    const parsedEnd = options.endAt ? new Date(options.endAt) : null;
    const hasCustomWindow = parsedStart instanceof Date && !Number.isNaN(parsedStart.getTime()) && parsedEnd instanceof Date && !Number.isNaN(parsedEnd.getTime());
    const startDate = hasCustomWindow
        ? parsedStart.toISOString()
        : new Date(Date.now() - lookbackDays * 24 * 60 * 60 * 1000).toISOString();
    const endDate = hasCustomWindow ? parsedEnd.toISOString() : new Date().toISOString();
    const aggregates = new Map();
    let cursor = null;
    let totalOrdersFound = 0;
    let totalMatchingLineItems = 0;
    let totalReturnLineItems = 0;

    do {
        const payload = await squareFetch("/v2/orders/search", {
            method: "POST",
            body: JSON.stringify({
                location_ids: [locationId],
                cursor,
                query: {
                    filter: {
                        state_filter: {
                            states: ["COMPLETED"],
                        },
                        date_time_filter: {
                            closed_at: {
                                start_at: startDate,
                                end_at: endDate,
                            },
                        },
                    },
                    sort: {
                        sort_field: "CLOSED_AT",
                        sort_order: "DESC",
                    },
                },
            }),
        });

        const orders = payload.orders || [];

        totalOrdersFound += orders.length;

        for (const order of orders) {
            // --- Aggregate gross sales from completed line items ---
            for (const lineItem of order.line_items || []) {
                const variationId = lineItem.catalog_object_id;
                const variation = variationLookup.get(variationId);

                if (!variation) {
                    continue;
                }

                totalMatchingLineItems++;

                const current = aggregates.get(variationId) || {
                    name: variation.name,
                    imageUrl: variation.imageUrl || null,
                    quantitySold: 0,
                    quantityReturned: 0,
                    grossRevenue: 0,
                    refundedRevenue: 0,
                    revenue: 0,
                    lastSoldAt: null,
                };
                const quantitySold = Number(lineItem.quantity || 0);
                // Consignor revenue must reflect what the item ACTUALLY sold for, net of any
                // discount/comp applied at the register — NOT the sticker price. Square keeps the
                // discount separate from the line's gross, so: net = gross_sales_money − total_discount_money.
                // (The Wolf Den taxes ADDITIVELY, so gross_sales_money is already pre-tax — no tax to back out.)
                // A 100%-off comp → $0 owed; a 20%-off sale → the consignor's cut of the discounted price.
                // Fall back to base_price × qty (minus discount) only if Square omits gross_sales_money.
                const grossCents = Number(lineItem.gross_sales_money?.amount ?? (Number(lineItem.base_price_money?.amount || 0) * quantitySold));
                const discountCents = Number(lineItem.total_discount_money?.amount || 0);
                const grossRevenue = normalizeMoney(Math.max(0, grossCents - discountCents));
                const soldAt = order.closed_at || order.updated_at || null;

                current.quantitySold += quantitySold;
                current.grossRevenue += grossRevenue;

                if (soldAt && (!current.lastSoldAt || soldAt > current.lastSoldAt)) {
                    current.lastSoldAt = soldAt;
                }

                aggregates.set(variationId, current);
            }

            // --- Deduct return/refund amounts from order.returns[].return_line_items ---
            // Square attaches return_line_items directly to the original completed order,
            // providing per-variation refund attribution without a separate Refunds API call.
            for (const orderReturn of order.returns || []) {
                for (const returnLineItem of orderReturn.return_line_items || []) {
                    const variationId = returnLineItem.catalog_object_id;

                    if (!variationLookup.has(variationId)) {
                        continue;
                    }

                    totalReturnLineItems++;

                    const current = aggregates.get(variationId) || {
                        name: variationLookup.get(variationId).name,
                        imageUrl: variationLookup.get(variationId).imageUrl || null,
                        quantitySold: 0,
                        quantityReturned: 0,
                        grossRevenue: 0,
                        refundedRevenue: 0,
                        revenue: 0,
                        lastSoldAt: null,
                    };

                    current.quantityReturned += Number(returnLineItem.quantity || 0);
                    current.refundedRevenue += normalizeMoney(
                        returnLineItem.gross_return_money?.amount ?? returnLineItem.total_money?.amount
                    );

                    aggregates.set(variationId, current);
                }
            }
        }

        cursor = payload.cursor || null;
    } while (cursor);

    // Compute net revenue for each variation (floor at 0 to avoid negative display values)
    let totalGross = 0;
    let totalRefunded = 0;

    for (const entry of aggregates.values()) {
        totalGross += entry.grossRevenue;
        totalRefunded += entry.refundedRevenue;
        entry.revenue = Math.max(0, entry.grossRevenue - entry.refundedRevenue);
    }

    squareLogger.info("consignment.square.sales_summary", {
        ordersFound: totalOrdersFound,
        matchingLineItems: totalMatchingLineItems,
        returnLineItems: totalReturnLineItems,
        grossRevenue: Number(totalGross.toFixed(2)),
        refundedRevenue: Number(totalRefunded.toFixed(2)),
        netRevenue: Number((totalGross - totalRefunded).toFixed(2)),
        variationCount: aggregates.size,
    });

    return Array.from(aggregates.values()).sort((left, right) => right.revenue - left.revenue || left.name.localeCompare(right.name));
}

// ── JUST THE LINES IN THE CART ───────────────────────────────────────────────────────────────────────────
// Luke: "The add to cart features takes a really long time" / "Loading my cart takes fucking way long too."
// Measured on production before changing anything: 9.4s cold, 0.24s warm.
//
// ⚠️ THE CART WAS WALKING THE ENTIRE SQUARE CATALOGUE TO PRICE THREE LINES. getCartSummary called
// listShopInventory() -- every category, then every item under every category, cursor by cursor, then the
// inventory counts and image URLs for all seventeen hundred variations -- and then threw all of it away
// except the handful of ids actually in the basket. The shared() cache in front of it is per-lambda, so a
// cold instance pays the whole bill, and most requests land on a cold instance.
//
// That is family A exactly as CLAUDE.md describes it: "a caller reaching for the most convenient existing
// function instead of the narrowest one... good reuse instinct and it bills a fortune."
//
// ⚠️ IT READS SQUARE, NOT inventory_feed, AND THAT IS DELIBERATE. The mirror would be one SQL query and
// faster still -- but it is refreshed on the hour and the half hour, and this map decides the price the
// customer is CHARGED. Trading a correct price for a fast one is not a performance fix, it is a pricing
// bug with a stopwatch. Same source of truth as before; three calls instead of twenty-four.
export async function getCartInventory(variationIds = []) {
    const ids = [...new Set((variationIds || []).filter(Boolean).map(String))];
    const out = new Map();
    if (!ids.length) return out;

    // 1. The variations, and their parent items in the same response.
    const related = new Map();
    const variations = [];
    // Square caps a batch retrieve at 1000 ids; a cart cannot approach that, but chunking keeps this
    // honest if it is ever reused somewhere that can.
    for (let i = 0; i < ids.length; i += 500) {
        const payload = await squareFetch("/v2/catalog/batch-retrieve", {
            method: "POST",
            body: JSON.stringify({ object_ids: ids.slice(i, i + 500), include_related_objects: true }),
        });
        for (const o of payload.objects || []) if (o.type === "ITEM_VARIATION") variations.push(o);
        for (const o of payload.related_objects || []) related.set(o.id, o);
    }
    if (!variations.length) return out;

    // 2. Category names for whatever those items are filed under — usually one or two objects.
    const categoryIdsWanted = new Set();
    for (const v of variations) {
        const item = related.get(v.item_variation_data?.item_id);
        for (const c of item?.item_data?.categories || []) if (c?.id) categoryIdsWanted.add(c.id);
        if (item?.item_data?.category_id) categoryIdsWanted.add(item.item_data.category_id);
    }
    const categoryNames = new Map();
    if (categoryIdsWanted.size) {
        const payload = await squareFetch("/v2/catalog/batch-retrieve", {
            method: "POST",
            body: JSON.stringify({ object_ids: [...categoryIdsWanted] }),
        }).catch(() => ({}));
        for (const o of payload.objects || []) {
            if (o.type === "CATEGORY" && o.category_data?.name) categoryNames.set(o.id, o.category_data.name);
        }
    }

    // 3. Counts and images, both already batched helpers.
    const counts = await getInventoryCounts(variations.map((v) => v.id));
    const imageIds = new Set();
    for (const v of variations) {
        const item = related.get(v.item_variation_data?.item_id);
        const imageId = item ? getCatalogImageId(item, v) : null;
        if (imageId) imageIds.add(imageId);
    }
    const imageUrlLookup = await getImageUrlLookup([...imageIds]);

    for (const v of variations) {
        const item = related.get(v.item_variation_data?.item_id);
        const catIds = [
            ...(item?.item_data?.categories || []).map((c) => c?.id).filter(Boolean),
            ...(item?.item_data?.category_id ? [item.item_data.category_id] : []),
        ];
        const imageId = item ? getCatalogImageId(item, v) : null;
        out.set(v.id, {
            id: v.id,
            name: toDisplayName(item?.item_data?.name || "Unnamed Item", v.item_variation_data?.name),
            price: normalizeMoney(v.item_variation_data?.price_money?.amount),
            sku: v.item_variation_data?.sku || null,
            imageId,
            createdAt: v.created_at || item?.created_at || null,
            quantity: counts.get(v.id) || 0,
            imageUrl: imageId ? imageUrlLookup.get(imageId) || null : null,
            // ⚠️ THE FIRST CATEGORY NAME, WHICH IS WHAT THE OLD MAP ENDED UP WITH TOO. toInventoryMap
            // overwrote the entry once per category an item appeared in, so the LAST one won; both are
            // arbitrary when an item is in several, and only categoryIds is actually load-bearing (the
            // consignment check is keyed on ids, not names).
            categoryName: catIds.map((id) => categoryNames.get(id)).find(Boolean) || null,
            categoryIds: catIds,
        });
    }
    return out;
}

export async function listShopInventory() {
    // 1. Fetch all categories
    const categories = new Map();
    {
        let cursor = null;

        do {
            const params = new URLSearchParams({ types: "CATEGORY" });

            if (cursor) {
                params.set("cursor", cursor);
            }

            const payload = await squareFetch(`/v2/catalog/list?${params.toString()}`);

            for (const obj of payload.objects || []) {
                if (obj.type === "CATEGORY" && obj.id && obj.category_data?.name) {
                    categories.set(obj.id, obj.category_data.name);
                }
            }

            cursor = payload.cursor || null;
        } while (cursor);
    }

    // 2. Fetch all items and group variations by category
    const itemsByCategory = new Map();
    const allVariationIds = [];
    const imageIds = new Set();

    {
        let cursor = null;

        do {
            const params = new URLSearchParams({ types: "ITEM" });

            if (cursor) {
                params.set("cursor", cursor);
            }

            const payload = await squareFetch(`/v2/catalog/list?${params.toString()}`);

            for (const item of payload.objects || []) {
                if (item.type !== "ITEM") {
                    continue;
                }

                if (isMysteryCatalogItem(item)) {
                    continue;
                }

                // Collect all category IDs from both legacy and current API fields
                const legacyCategoryId = item.item_data?.category_id;
                const categoriesArray = item.item_data?.categories || [];
                const categoryIds = new Set([
                    ...(legacyCategoryId ? [legacyCategoryId] : []),
                    ...categoriesArray.map((c) => c.id),
                ]);

                for (const categoryId of categoryIds) {
                    if (!categories.has(categoryId)) {
                        continue;
                    }

                    if (!itemsByCategory.has(categoryId)) {
                        itemsByCategory.set(categoryId, []);
                    }

                    for (const variation of item.item_data?.variations || []) {
                        const imageId = getCatalogImageId(item, variation);

                        if (imageId) {
                            imageIds.add(imageId);
                        }

                        allVariationIds.push(variation.id);
                        itemsByCategory.get(categoryId).push({
                            id: variation.id,
                            name: toDisplayName(item.item_data?.name || "Unnamed Item", variation.item_variation_data?.name),
                            price: normalizeMoney(variation.item_variation_data?.price_money?.amount),
                            sku: variation.item_variation_data?.sku || null,
                            imageId,
                            createdAt: variation.created_at || item.created_at || null,
                        });
                    }
                }
            }

            cursor = payload.cursor || null;
        } while (cursor);
    }

    // 3. Get inventory counts for all variations
    const counts = await getInventoryCounts(allVariationIds);
    const imageUrlLookup = await getImageUrlLookup(Array.from(imageIds));

    // 4. Build result — only categories/items that have in-stock quantity
    const result = [];
    const nowMs = Date.now();
    const newItemCutoffMs = nowMs - SHOP_NEW_ITEMS_LOOKBACK_HOURS * 60 * 60 * 1000;
    const newItemsById = new Map();

    for (const [categoryId, categoryName] of categories) {
        const variations = itemsByCategory.get(categoryId) || [];
        const inStock = variations
            .map((v) => ({
                ...v,
                quantity: counts.get(v.id) || 0,
                imageUrl: v.imageId ? imageUrlLookup.get(v.imageId) || null : null,
            }))
            .filter((v) => v.quantity > 0)
            .sort((a, b) => a.name.localeCompare(b.name));

        for (const item of inStock) {
            const createdTime = Date.parse(item.createdAt || "");

            if (Number.isNaN(createdTime) || createdTime < newItemCutoffMs) {
                continue;
            }

            // Gate low-value scanned singles so the tab isn't a pile of bulk commons. A single
            // (TCG-<id> SKU) only shows at/above the threshold; everything else always shows.
            const isSingle = TCG_SKU_PATTERN.test(String(item.sku || "").trim());

            if (isSingle && !(typeof item.price === "number" && item.price >= SHOP_NEW_TAB_SINGLE_MIN_PRICE)) {
                continue;
            }

            if (!newItemsById.has(item.id)) {
                newItemsById.set(item.id, item);
            }
        }

        if (inStock.length > 0) {
            result.push({ id: categoryId, name: categoryName, items: inStock });
        }
    }

    const newItems = Array.from(newItemsById.values()).sort((a, b) => a.name.localeCompare(b.name));

    if (newItems.length > 0) {
        result.push({
            id: "new-just-in",
            name: "Just In (24h)",
            items: newItems,
        });
    }

    result.sort((a, b) => a.name.localeCompare(b.name));

    squareLogger.info("square.shop_inventory.list.completed", {
        categoryCount: result.length,
        totalItems: result.reduce((sum, c) => sum + c.items.length, 0),
    });

    return result;
}

// ── ONE CATALOGUE, AND EACH CALLER SAYS HOW STALE IT WILL TAKE ───────────────────────────────────────────────
// listShopInventory() is TWENTY-FOUR sequential Square calls, ~280 ms each — seven seconds. Three request
// paths need the same catalogue, and they do NOT agree on staleness, so the TTL belongs to the CALLER rather
// than to this function:
//
//   · /shop          TTL.ART  (5 min) — a storefront listing, beside a "Just in" strip a cron refreshes every 30.
//   · the cart       TTL.CART (60 s)  — money-adjacent, so a tighter window.
//   · checkout       NOT CACHED       — it charges from what it reads. It calls listShopInventory() directly.
//
// shared() compares the entry's age against the ttl the CALLER passes, so one key serves all of them: the cart
// refreshes an entry older than a minute, /shop reuses whatever is under five, and both get the fresh result.
// The crons (reconcile, product alerts) also stay uncached — they write a feed from the truth.
export const SHOP_CATALOGUE_KEY = "shop:catalogue";

export function listShopInventoryShared(ttl = TTL.ART) {
    return shared(SHOP_CATALOGUE_KEY, ttl, listShopInventory);
}

// Scanned cards are pushed to Square with SKU "TCG-<tcgplayerProductId>"
// (accounting_app SquareTransactionsService.buildSquareVariationSku). This matches that pattern.
const TCG_SKU_PATTERN = /^TCG-(\d+)$/i;

/**
 * Scan the Square catalog for variations whose SKU encodes a tcgplayer product id and that
 * currently have stock. Returns a Map of tcgplayer productId -> in-stock quantity, used to
 * match against "Looking For" wishlists. Lean counterpart to listShopInventory (which discards
 * SKUs and only groups by category).
 */
export async function listInStockTcgSkus() {
    const skuByVariationId = new Map();
    const productIdByVariationId = new Map();

    let cursor = null;

    do {
        const params = new URLSearchParams({ types: "ITEM" });

        if (cursor) {
            params.set("cursor", cursor);
        }

        const payload = await squareFetch(`/v2/catalog/list?${params.toString()}`);

        for (const item of payload.objects || []) {
            if (item.type !== "ITEM" || isMysteryCatalogItem(item)) {
                continue;
            }

            for (const variation of item.item_data?.variations || []) {
                const sku = variation.item_variation_data?.sku || "";
                const match = TCG_SKU_PATTERN.exec(sku.trim());

                if (!match) {
                    continue;
                }

                skuByVariationId.set(variation.id, sku);
                productIdByVariationId.set(variation.id, Number(match[1]));
            }
        }

        cursor = payload.cursor || null;
    } while (cursor);

    const counts = await getInventoryCounts(Array.from(skuByVariationId.keys()));
    const quantityByProductId = new Map();

    for (const [variationId, productId] of productIdByVariationId) {
        const quantity = counts.get(variationId) || 0;

        if (quantity > 0) {
            quantityByProductId.set(productId, (quantityByProductId.get(productId) || 0) + quantity);
        }
    }

    squareLogger.info("square.tcg_skus.list.completed", {
        matchedVariations: skuByVariationId.size,
        inStockProducts: quantityByProductId.size,
    });

    return quantityByProductId;
}

const LISTING_SEALED_KEYWORDS = ["sealed", "box", "booster", "elite trainer", "blister", "pack", "bundle", "case", "tin", "collection"];
const LISTING_CONDITION_RE = /\s+(NM|LP|MP|HP|DMG)\s*$/i;

// Server-side equivalent of the admin app's fetchListingSyncRows: in-stock items shaped as
// marketplace listing rows (catalog id from the TCG- SKU, condition from the title, kind from the
// Square category). `bindings` (Map of Square item id -> catalog product id) also pulls in
// sealed/accessories that have no TCG- SKU but were bound via an approved AI match. Used by the cron.
export async function listTcgListingRows(bindings = new Map()) {
    const categories = new Map();
    let cursor = null;
    do {
        const params = new URLSearchParams({ types: "CATEGORY" });
        if (cursor) params.set("cursor", cursor);
        const payload = await squareFetch(`/v2/catalog/list?${params.toString()}`);
        for (const o of payload.objects || []) {
            if (o.type === "CATEGORY" && o.id && o.category_data?.name) {
                categories.set(o.id, String(o.category_data.name).toLowerCase());
            }
        }
        cursor = payload.cursor || null;
    } while (cursor);

    const items = [];
    const variationIds = [];
    cursor = null;
    do {
        const params = new URLSearchParams({ types: "ITEM" });
        if (cursor) params.set("cursor", cursor);
        const payload = await squareFetch(`/v2/catalog/list?${params.toString()}`);
        for (const item of payload.objects || []) {
            if (item.type !== "ITEM" || isMysteryCatalogItem(item)) continue;
            if (item.item_data?.is_archived) continue;
            const variation = item.item_data?.variations?.[0];
            if (!variation) continue;
            const sku = (variation.item_variation_data?.sku || "").trim();
            const match = TCG_SKU_PATTERN.exec(sku);
            let productId = match ? Number(match[1]) : null;
            if (!productId) {
                const bound = bindings.get(item.id);
                if (bound) productId = Number(bound);
            }
            if (!productId) continue;
            const categoryId =
                item.item_data?.category_id ||
                item.item_data?.categories?.[0]?.id ||
                item.item_data?.reporting_category?.id ||
                null;
            items.push({
                variationId: variation.id,
                productId,
                title: item.item_data?.name || "",
                price: Number(variation.item_variation_data?.price_money?.amount || 0) / 100,
                categoryId,
            });
            variationIds.push(variation.id);
        }
        cursor = payload.cursor || null;
    } while (cursor);

    const counts = await getInventoryCounts(variationIds);

    const rows = [];
    for (const it of items) {
        const qty = counts.get(it.variationId) || 0;
        if (qty <= 0) continue;
        const categoryName = it.categoryId ? categories.get(it.categoryId) || "" : "";
        const kind = LISTING_SEALED_KEYWORDS.some((k) => categoryName.includes(k)) ? "sealed" : "single";
        const conditionMatch = LISTING_CONDITION_RE.exec(it.title.trim());
        const condition = kind === "single" ? (conditionMatch ? conditionMatch[1].toUpperCase() : "NM") : null;
        rows.push({
            catalogProductId: String(it.productId),
            kind,
            condition,
            title: it.title,
            price: it.price,
            quantity: qty,
        });
    }
    return rows;
}

function normalizeName(value) {
    return String(value || "")
        .trim()
        .toLowerCase();
}

function isLikelyMysteryLabel(value) {
    const normalized = normalizeName(value);

    if (!normalized) {
        return false;
    }

    const hasMystery = normalized.includes("mystery");
    const hasPackOrBag = normalized.includes("pack") || normalized.includes("bag");

    return hasMystery && hasPackOrBag;
}

function getConfiguredMysteryVariationIds() {
    const configured = process.env.MYSTERY_BAG_PACK_VARIATION_IDS || process.env.MYSTERY_BAG_PACK_VARIATION_ID || "";

    return new Set(
        configured
            .split(",")
            .map((value) => value.trim())
            .filter(Boolean)
    );
}

function isMysteryCatalogItem(item) {
    if (!item || item.type !== "ITEM") {
        return false;
    }

    const configuredItemId = process.env.SQUARE_MYSTERY_BAG_ITEM_ID || DEFAULT_MYSTERY_PACK_ITEM_ID;

    if (configuredItemId && item.id === configuredItemId) {
        return true;
    }

    if (isLikelyMysteryLabel(item.item_data?.name)) {
        return true;
    }

    const configuredSingleVariationId = String(process.env.SQUARE_MYSTERY_BAG_VARIATION_ID || "").trim();
    const configuredVariationIds = getConfiguredMysteryVariationIds();

    for (const variation of item.item_data?.variations || []) {
        if (!variation?.id) {
            continue;
        }

        if (configuredSingleVariationId && variation.id === configuredSingleVariationId) {
            return true;
        }

        if (configuredVariationIds.has(variation.id)) {
            return true;
        }

        if (isLikelyMysteryLabel(variation.item_variation_data?.name)) {
            return true;
        }

        if (isLikelyMysteryLabel(variation.item_variation_data?.sku)) {
            return true;
        }
    }

    return false;
}

function selectVariationForItem(item) {
    const variations = item?.item_data?.variations || [];

    if (!variations.length) {
        return null;
    }

    const preferredVariationName = normalizeName(process.env.SQUARE_MYSTERY_BAG_VARIATION_NAME || "regular");
    const exactMatch = variations.find(
        (variation) => normalizeName(variation?.item_variation_data?.name) === preferredVariationName
    );

    if (exactMatch) {
        return exactMatch;
    }

    const pricedVariation = variations.find(
        (variation) => Number(variation?.item_variation_data?.price_money?.amount || 0) > 0
    );

    return pricedVariation || variations[0];
}

function toMysteryBagPrice(variation) {
    const amount = variation?.item_variation_data?.price_money?.amount;

    if (!Number.isFinite(Number(amount)) || Number(amount) <= 0) {
        return null;
    }

    return normalizeMoney(amount);
}

function getNameMatchScore(itemName, query) {
    if (!itemName || !query) {
        return 0;
    }

    if (itemName === query) {
        return 3;
    }

    if (itemName.startsWith(query)) {
        return 2;
    }

    if (itemName.includes(query)) {
        return 1;
    }

    return 0;
}

async function findMysteryBagVariationByName(nameQuery) {
    const normalizedNameQuery = normalizeName(nameQuery);

    if (!normalizedNameQuery) {
        return null;
    }

    let cursor = null;
    let bestCandidate = null;

    do {
        const params = new URLSearchParams({ types: "ITEM" });

        if (cursor) {
            params.set("cursor", cursor);
        }

        const payload = await squareFetch(`/v2/catalog/list?${params.toString()}`);

        for (const item of payload.objects || []) {
            if (item.type !== "ITEM") {
                continue;
            }

            if (item.is_deleted) {
                continue;
            }

            const itemName = normalizeName(item.item_data?.name);
            const matchScore = getNameMatchScore(itemName, normalizedNameQuery);

            if (matchScore === 0) {
                continue;
            }

            const variation = selectVariationForItem(item);
            const price = toMysteryBagPrice(variation);

            if (!variation || price === null) {
                continue;
            }

            const updatedAt = item.updated_at || variation.updated_at || null;

            if (!bestCandidate) {
                bestCandidate = {
                    variation,
                    itemName: item.item_data?.name || null,
                    matchScore,
                    updatedAt,
                };
                continue;
            }

            if (matchScore > bestCandidate.matchScore) {
                bestCandidate = {
                    variation,
                    itemName: item.item_data?.name || null,
                    matchScore,
                    updatedAt,
                };
                continue;
            }

            if (matchScore === bestCandidate.matchScore) {
                const currentTime = Date.parse(updatedAt || "");
                const bestTime = Date.parse(bestCandidate.updatedAt || "");

                if (!Number.isNaN(currentTime) && (Number.isNaN(bestTime) || currentTime > bestTime)) {
                    bestCandidate = {
                        variation,
                        itemName: item.item_data?.name || null,
                        matchScore,
                        updatedAt,
                    };
                }
            }
        }

        cursor = payload.cursor || null;
    } while (cursor);

    return bestCandidate;
}

export async function getMysteryBagPriceFromSquare() {
    const priceInfo = await getMysteryBagPriceInfoFromSquare();

    return priceInfo.price;
}

export async function getMysteryBagPriceInfoFromSquare() {
    const variationId = process.env.SQUARE_MYSTERY_BAG_VARIATION_ID;
    const itemId = process.env.SQUARE_MYSTERY_BAG_ITEM_ID || DEFAULT_MYSTERY_PACK_ITEM_ID;
    const nameQuery = process.env.SQUARE_MYSTERY_BAG_NAME || "mystery pack";

    if (variationId) {
        const payload = await squareFetch(`/v2/catalog/object/${variationId}`);
        const variation = payload?.object;
        const price = toMysteryBagPrice(variation);

        if (price !== null) {
            return {
                price,
                source: "square_variation_id",
            };
        }
    }

    if (itemId) {
        const payload = await squareFetch(`/v2/catalog/object/${itemId}`);
        const variation = selectVariationForItem(payload?.object);
        const price = toMysteryBagPrice(variation);

        if (price !== null) {
            return {
                price,
                source: "square_item_id",
            };
        }
    }

    const matchedCandidate = await findMysteryBagVariationByName(nameQuery);
    const price = toMysteryBagPrice(matchedCandidate?.variation);

    if (price !== null) {
        return {
            price,
            source: "square_name_match",
            matchedItemName: matchedCandidate?.itemName || null,
        };
    }

    return {
        price: null,
        source: "square_not_found",
    };
}

// `cached` is opt-in and OFF by default: this answers "is there stock?", so a caller that has not thought
// about staleness gets the live answer. The cart passes it — see the comment on getCartSummary.
export async function findShopItemByVariationId(variationId, { cached = false } = {}) {
    const normalizedVariationId = String(variationId || "").trim();

    if (!normalizedVariationId) {
        return null;
    }

    // ── ⚠️ ONE VARIATION, ASKED FOR BY ID ───────────────────────────────────────────────────────────
    // This walked the WHOLE catalogue — every category, every item, counts and images for seventeen
    // hundred variations — and then ran .find() for a single id. It is called on every add-to-cart and
    // every quantity change, which is the other half of Luke's "the add to cart features takes a really
    // long time": narrowing getCartSummary alone left the endpoint bimodal at 0.7s or 9.6s, because this
    // was still here behind the same per-lambda cache.
    //
    // getCartInventory answers the same question off the same API in about a second, so the `cached`
    // branch has nothing left to buy and both paths are live.
    const inventory = await getCartInventory([normalizedVariationId]);
    const found = inventory.get(normalizedVariationId);
    // ⚠️ OUT-OF-STOCK MUST STILL READ AS NOT FOUND. The old walk only ever contained items with
    // quantity > 0 (listShopInventory filters them out), so every caller treats "absent" as "cannot be
    // bought" — the cart route checks `!item || item.quantity < 1` and 409s. A batch retrieve has no such
    // filter and happily returns a sold-out variation, so the filter has to be restated here or a sold-out
    // item becomes addable.
    if (found && Number(found.quantity) > 0) {
        return found;
    }

    return null;
}

// Create a Square ORDER (so a charge is itemized and shows up under a catalog item/category in reports).
// `lineItems` are raw Square line_item objects. Returns the created order (with its id). Best-effort caller
// should fall back to a bare payment if this throws.
export async function createSquareOrder({ lineItems = [], referenceId, idempotencyKey } = {}) {
    if (!Array.isArray(lineItems) || !lineItems.length) throw new Error("No line items for order.");
    const payload = await squareFetch("/v2/orders", {
        method: "POST",
        body: JSON.stringify({
            idempotency_key: String(idempotencyKey || "").trim() || randomUUID(),
            order: {
                location_id: getSquareLocationId(),
                reference_id: referenceId || undefined,
                line_items: lineItems,
            },
        }),
    });
    return payload.order || null;
}

// Resolve the Square catalog variation to itemize store-credit purchases against, so they land under a
// "Store Credit" item/category in Square reports. Auto-provisions it: an env override wins; otherwise we
// search the catalog by name; otherwise we CREATE a "Store Credit" category + a variable-price, NON-taxable
// item (variable so we can charge any top-up amount; non-taxable so the order total matches the payment).
// Memoized per warm instance. Returns the variation id, or null if the token lacks catalog write (caller
// then falls back to a plain, un-itemized charge).
let _storeCreditVariationId = null;
export async function getStoreCreditVariationId() {
    const override = String(process.env.SQUARE_STORE_CREDIT_VARIATION_ID || "").trim();
    if (override) return override;
    if (_storeCreditVariationId) return _storeCreditVariationId;
    try {
        // Already in the catalog? Find the item by exact name and use its first variation.
        const found = await squareFetch("/v2/catalog/search", {
            method: "POST",
            body: JSON.stringify({
                object_types: ["ITEM"],
                query: { exact_query: { attribute_name: "name", attribute_value: "Store Credit" } },
                limit: 1,
            }),
        }).catch(() => null);
        const existingVar = found?.objects?.[0]?.item_data?.variations?.[0]?.id;
        if (existingVar) {
            _storeCreditVariationId = existingVar;
            return existingVar;
        }

        // Create the category first, then the item that references it.
        const cat = await squareFetch("/v2/catalog/object", {
            method: "POST",
            body: JSON.stringify({
                idempotency_key: randomUUID(),
                object: { type: "CATEGORY", id: "#wd-store-credit-cat", category_data: { name: "Store Credit" } },
            }),
        }).catch(() => null);
        const categoryId = cat?.catalog_object?.id || null;

        const item = await squareFetch("/v2/catalog/object", {
            method: "POST",
            body: JSON.stringify({
                idempotency_key: randomUUID(),
                object: {
                    type: "ITEM",
                    id: "#wd-store-credit-item",
                    item_data: {
                        name: "Store Credit",
                        description: "Online store-credit top-up (redeemable in store or online).",
                        is_taxable: false,
                        // Link the category on BOTH the legacy `category_id` AND the newer `reporting_category`
                        // — Square's item/category SALES REPORT keys off reporting_category, so category_id
                        // alone leaves the item "Uncategorized" in reports. (An item that already exists in the
                        // catalog won't be re-created here; set its Reporting Category once in the Square
                        // dashboard, or set SQUARE_STORE_CREDIT_VARIATION_ID.)
                        ...(categoryId ? { category_id: categoryId, reporting_category: { id: categoryId } } : {}),
                        variations: [
                            {
                                type: "ITEM_VARIATION",
                                id: "#wd-store-credit-var",
                                item_variation_data: {
                                    item_id: "#wd-store-credit-item",
                                    name: "Online",
                                    pricing_type: "VARIABLE_PRICING",
                                },
                            },
                        ],
                    },
                },
            }),
        });
        const variationId = item?.catalog_object?.item_data?.variations?.[0]?.id || null;
        _storeCreditVariationId = variationId;
        return variationId;
    } catch (error) {
        // No catalog write access (or a transient failure) — caller falls back to a plain charge.
        squareLogger.error("square.store_credit_item.provision_failed", { step: "store_credit_item_provision_failed", message: error instanceof Error ? error.message : "unknown" });
        return null;
    }
}

// Resolve the Square catalog variation to itemize CREATION-TOKEN purchases against, so they land under a
// "Creation Tokens" item/category in Square reports (same approach as store credit). Auto-provisions it: an
// env override wins; otherwise we find it by name; otherwise we CREATE a "Creation Tokens" category + a
// variable-price, NON-taxable item (variable so any bundle price fits; non-taxable so the order total matches
// the payment). Memoized per warm instance. Returns the variation id, or null if the token lacks catalog
// write (caller then falls back to a plain, un-itemized charge).
let _creationTokensVariationId = null;
export async function getCreationTokensVariationId() {
    const override = String(process.env.SQUARE_CREATION_TOKENS_VARIATION_ID || "").trim();
    if (override) return override;
    if (_creationTokensVariationId) return _creationTokensVariationId;
    try {
        const found = await squareFetch("/v2/catalog/search", {
            method: "POST",
            body: JSON.stringify({
                object_types: ["ITEM"],
                query: { exact_query: { attribute_name: "name", attribute_value: "Creation Tokens" } },
                limit: 1,
            }),
        }).catch(() => null);
        const existingVar = found?.objects?.[0]?.item_data?.variations?.[0]?.id;
        if (existingVar) {
            _creationTokensVariationId = existingVar;
            return existingVar;
        }

        const cat = await squareFetch("/v2/catalog/object", {
            method: "POST",
            body: JSON.stringify({
                idempotency_key: randomUUID(),
                object: { type: "CATEGORY", id: "#wd-creation-tokens-cat", category_data: { name: "Creation Tokens" } },
            }),
        }).catch(() => null);
        const categoryId = cat?.catalog_object?.id || null;

        const item = await squareFetch("/v2/catalog/object", {
            method: "POST",
            body: JSON.stringify({
                idempotency_key: randomUUID(),
                object: {
                    type: "ITEM",
                    id: "#wd-creation-tokens-item",
                    item_data: {
                        name: "Creation Tokens",
                        description: "Online Creation-token bundle (in-game creative currency).",
                        is_taxable: false,
                        // Set BOTH legacy category_id AND reporting_category — Square's item/category sales
                        // report keys off reporting_category, so category_id alone leaves it "Uncategorized".
                        ...(categoryId ? { category_id: categoryId, reporting_category: { id: categoryId } } : {}),
                        variations: [
                            {
                                type: "ITEM_VARIATION",
                                id: "#wd-creation-tokens-var",
                                item_variation_data: {
                                    item_id: "#wd-creation-tokens-item",
                                    name: "Online",
                                    pricing_type: "VARIABLE_PRICING",
                                },
                            },
                        ],
                    },
                },
            }),
        });
        const variationId = item?.catalog_object?.item_data?.variations?.[0]?.id || null;
        _creationTokensVariationId = variationId;
        return variationId;
    } catch (error) {
        squareLogger.error("square.creation_tokens_item.provision_failed", { step: "creation_tokens_item_provision_failed", message: error instanceof Error ? error.message : "unknown" });
        return null;
    }
}

// ── AN ONLINE SALE, ITEMISED, SO SQUARE KNOWS WHAT IT WAS ────────────────────────────────────────────────────
// Luke: "why is it being billed as a custom amount" — and "I just want this fixed."
//
// Every web order used to reach Square as a single nameless CUSTOM_AMOUNT: one lump, `tax_money: 0`, no
// category, no item. The money was always right — the customer was charged the correct tax and it landed in
// the deposit — but SQUARE'S OWN SALES-TAX REPORT SHOWED ZERO FOR IT. File from Square's numbers and every
// online order is missing from the return. $27.48 of collected tax was invisible that way.
//
// So the order is built properly first and the payment is attached to it:
//
//   line_items       the merchandise, with its catalog id so Square recognises the item and its category
//   taxes            the sales tax AS TAX, order-scoped, so it lands in tax_money where the report reads it
//   service_charges  shipping and the online fee, TOTAL_PHASE so they sit after tax and are not taxed
//   discounts        store credit spent, so the order total equals what the card is actually charged
//
// ⚠️ IT RETURNS null ON ANY DOUBT, AND THE CALLER FALLS BACK TO THE LUMP. This is the live payment path: the
// worst outcome here is not a mis-filed tax line, it is a customer who cannot buy. Every failure — Square
// refusing the order, a rounding disagreement of one cent between our tax maths and Square's, a missing
// location — returns null and the sale goes through exactly the way it does today. An improvement to the
// books must never be able to take the till down.
export async function createSquareShopOrder({
    items = [],
    subtotalCents = 0,
    taxCents = 0,
    taxRate = 0,
    shippingCents = 0,
    insuranceCents = 0,
    onlineFeeCents = 0,
    discountCents = 0,
    referenceId = null,
    idempotencyKey,
}) {
    try {
        const locationId = getSquareLocationId();
        if (!locationId || !idempotencyKey) return null;

        // ⚠️ STORE CREDIT IS A TENDER, NOT A DISCOUNT, AND SQUARE CANNOT BE TOLD THAT ON AN ORDER. Modelled
        // as an order discount — the only shape the Orders API offers here — Square applies it to the line
        // items BEFORE tax, so $20 of credit on this order drops the sales tax from $12.54 to $11.06 and the
        // total to $173.20. That is not a rounding quibble; it is under-collecting tax because somebody paid
        // with credit, which is the opposite of what credit is. Spending a gift card does not make a purchase
        // cheaper, it pays for it.
        //
        // Rather than ship a wrong tax line, an order with credit on it falls back to the lump charge — the
        // behaviour it has today. check-square-order-total.mjs holds Square to this.
        if (Number(discountCents) > 0) return null;

        const money = (c) => ({ amount: Math.round(Number(c) || 0), currency: "USD" });

        const lineItems = (items || []).map((it, i) => {
            const qty = Math.max(1, Math.round(Number(it?.quantity) || 1));
            const unit = Math.round(Number(it?.priceCents) || 0);
            return {
                uid: `li-${i}`,
                name: String(it?.name || "Item").slice(0, 500),
                quantity: String(qty),
                // ⚠️ BOTH the catalog id AND an explicit price. The id is what lets Square attribute the sale
                // to the right item and reporting category — the thing the ledger could never find. The price
                // is sent anyway because the shop sells at a discount sometimes, and an order priced from the
                // catalogue instead of from the cart would total something the card was never charged.
                ...(it?.catalogObjectId ? { catalog_object_id: String(it.catalogObjectId) } : {}),
                base_price_money: money(unit),
            };
        });
        if (!lineItems.length) return null;

        const serviceCharges = [];
        if (shippingCents > 0) {
            // ⚠️ SUBTOTAL_PHASE AND taxable, NOT TOTAL_PHASE. Minnesota taxes delivery on a taxable sale, and
            // a TOTAL_PHASE charge is applied AFTER tax and cannot be taxed at all — so shipping has to join
            // the subtotal for Square to tax it, exactly as shopTaxableBaseCents does on our side. The two
            // must agree: if Square's base differs from ours by so much as a penny the order total stops
            // matching the card charge and the whole itemisation silently falls back to a lump.
            serviceCharges.push({
                uid: "sc-ship", name: "Shipping", amount_money: money(shippingCents),
                calculation_phase: "SUBTOTAL_PHASE", taxable: true,
            });
        }
        if (insuranceCents > 0) {
            // ⚠️ TOTAL_PHASE AND NOT TAXABLE, which is the opposite of shipping above and is a deliberate
            // call rather than a copy. Minnesota taxes DELIVERY charges; insurance is cover on the goods,
            // not a charge for moving them, so it is treated like the online processing fee — outside the
            // taxable base, and flagged to Luke rather than decided here. If that reading is wrong the fix
            // is two words (SUBTOTAL_PHASE, taxable: true) plus the matching change in shop-tax-base.js,
            // and both have to move together or Square's total stops matching the card charge.
            serviceCharges.push({
                uid: "sc-insure", name: "Shipping insurance", amount_money: money(insuranceCents),
                calculation_phase: "TOTAL_PHASE", taxable: false,
            });
        }
        if (onlineFeeCents > 0) {
            serviceCharges.push({
                uid: "sc-fee", name: "Online processing fee", amount_money: money(onlineFeeCents),
                calculation_phase: "TOTAL_PHASE", taxable: false,
            });
        }

        const order = {
            location_id: locationId,
            reference_id: referenceId ? String(referenceId).slice(0, 40) : undefined,
            line_items: lineItems,
            ...(serviceCharges.length ? { service_charges: serviceCharges } : {}),
            ...(taxCents > 0 && taxRate > 0 ? {
                taxes: [{
                    uid: "tax-1",
                    name: "Sales Tax",
                    // A percentage, not a fixed amount — Square computes tax on the line items itself, which
                    // is what makes it a real tax line in its reporting rather than a number we asserted.
                    percentage: String(Number((taxRate * 100).toFixed(5))),
                    type: "ADDITIVE",
                    scope: "ORDER",
                }],
            } : {}),
            // No discounts: see the guard above on store credit.
        };

        const payload = await squareFetch("/v2/orders", {
            method: "POST",
            body: JSON.stringify({ idempotency_key: `${idempotencyKey}-order`, order }),
        });

        const created = payload?.order;
        const orderId = created?.id;
        const totalCents = Number(created?.total_money?.amount);
        if (!orderId || !Number.isFinite(totalCents)) return null;

        return {
            orderId,
            totalCents,
            taxCents: Number(created?.total_tax_money?.amount) || 0,
        };
    } catch {
        // Deliberately silent to the caller: it checks for null and takes the old path.
        return null;
    }
}

export async function createSquareCardPayment({
    sourceId,
    amountCents,
    idempotencyKey,
    note,
    referenceId,
    orderId = null,
}) {
    const normalizedSourceId = String(sourceId || "").trim();
    const normalizedAmountCents = Number(amountCents || 0);
    const normalizedIdempotencyKey = String(idempotencyKey || "").trim();

    if (!normalizedSourceId) {
        throw new Error("Missing payment source id.");
    }

    if (!Number.isFinite(normalizedAmountCents) || normalizedAmountCents <= 0) {
        throw new Error("Invalid payment amount.");
    }

    if (!normalizedIdempotencyKey) {
        throw new Error("Missing payment idempotency key.");
    }

    const payload = await squareFetch("/v2/payments", {
        method: "POST",
        body: JSON.stringify({
            source_id: normalizedSourceId,
            idempotency_key: normalizedIdempotencyKey,
            location_id: getSquareLocationId(),
            amount_money: {
                amount: Math.round(normalizedAmountCents),
                currency: "USD",
            },
            autocomplete: true,
            note: note || undefined,
            reference_id: referenceId || undefined,
            order_id: orderId || undefined,
        }),
    });

    return payload.payment || null;
}

export async function getSquarePaymentById(paymentId) {
    const normalizedPaymentId = String(paymentId || "").trim();

    if (!normalizedPaymentId) {
        return null;
    }

    const payload = await squareFetch(`/v2/payments/${normalizedPaymentId}`);

    return payload.payment || null;
}

// Refund a completed Square payment (full or partial). Returns the refund object.
export async function refundSquarePayment({ paymentId, amountCents, reason, idempotencyKey }) {
    const normalizedPaymentId = String(paymentId || "").trim();
    const normalizedAmountCents = Math.round(Number(amountCents || 0));

    if (!normalizedPaymentId) {
        throw new Error("Missing payment id to refund.");
    }
    if (!Number.isFinite(normalizedAmountCents) || normalizedAmountCents <= 0) {
        throw new Error("Invalid refund amount.");
    }

    const payload = await squareFetch("/v2/refunds", {
        method: "POST",
        body: JSON.stringify({
            idempotency_key: String(idempotencyKey || "").trim() || randomUUID(),
            payment_id: normalizedPaymentId,
            amount_money: { amount: normalizedAmountCents, currency: "USD" },
            reason: reason ? String(reason).slice(0, 192) : undefined,
        }),
    });

    return payload.refund || null;
}

// Put sold quantities back into IN_STOCK (the reverse of adjustInventoryForSale) — used when an order
// is cancelled/refunded so the item is sellable again. Best-effort; mirrors the sale adjustment.
export async function restockInventoryForCancel(items, { idempotencyKey } = {}) {
    const locationId = getSquareLocationId();
    const occurredAt = new Date().toISOString();

    const changes = [];
    for (const item of items || []) {
        const catalogObjectId = String(item?.catalogObjectId || "").trim();
        const quantity = Math.floor(Number(item?.quantity || 0));
        if (!catalogObjectId || catalogObjectId === "cart" || quantity < 1) {
            continue;
        }
        changes.push({
            type: "ADJUSTMENT",
            adjustment: {
                catalog_object_id: catalogObjectId,
                location_id: locationId,
                // Square rejects SOLD -> IN_STOCK ("Unsupported adjustment state transition"). Adding a
                // unit back to sellable stock is a NONE -> IN_STOCK receive; the prior SOLD record stays
                // as history, and the net IN_STOCK count returns to what it was before the sale.
                from_state: "NONE",
                to_state: "IN_STOCK",
                quantity: String(quantity),
                occurred_at: occurredAt,
            },
        });
    }

    if (!changes.length) {
        return { applied: 0 };
    }

    const results = [];
    for (const batch of chunk(changes, 100)) {
        const payload = await squareFetch("/v2/inventory/changes/batch-create", {
            method: "POST",
            body: JSON.stringify({
                idempotency_key: `${idempotencyKey || randomUUID()}-restock-${results.length}`,
                changes: batch,
            }),
        });
        results.push(...(payload?.counts || []));
    }

    return { applied: changes.length, counts: results };
}

export function calculateOnlineFeeCents(subtotalAmountDollars) {
    const subtotalCents = toAmountCents(subtotalAmountDollars);

    if (subtotalCents <= 0) {
        return 0;
    }

    return Math.round(subtotalCents * 0.035);
}

export function toPriceCents(amountDollars) {
    return toAmountCents(amountDollars);
}

export async function getSquareCatalogObjectById(objectId) {
    const normalizedId = String(objectId || "").trim();

    if (!normalizedId) {
        return null;
    }

    const payload = await squareFetch(`/v2/catalog/object/${normalizedId}`);

    return payload?.object || null;
}

/**
 * Fetch just enough about a single variation to render a new-arrival message: display name, price,
 * SKU (for the single-card gate), and image URL. One catalog call with include_related_objects=true
 * pulls the parent ITEM (name/image_ids) and the IMAGE objects alongside the variation, so no second
 * round-trip is needed. The lean per-variation counterpart to findShopItemByVariationId (which lists
 * the entire catalog). Returns null if the id isn't an item variation.
 */
export async function getShopVariationDetails(variationId) {
    const normalizedId = String(variationId || "").trim();

    if (!normalizedId) {
        return null;
    }

    const payload = await squareFetch(
        `/v2/catalog/object/${normalizedId}?include_related_objects=true`
    );
    const object = payload?.object;

    if (!object || object.type !== "ITEM_VARIATION") {
        return null;
    }

    const related = payload?.related_objects || [];
    const variationData = object.item_variation_data || {};
    const parentItem =
        related.find((o) => o.type === "ITEM" && o.id === variationData.item_id) ||
        related.find((o) => o.type === "ITEM") ||
        null;

    const imageId = getCatalogImageId(parentItem || { item_data: {} }, object);
    const imageUrl = imageId
        ? related.find((o) => o.type === "IMAGE" && o.id === imageId)?.image_data?.url || null
        : null;

    const priceAmount = variationData.price_money?.amount;

    return {
        id: normalizedId,
        name: toDisplayName(parentItem?.item_data?.name || "New Item", variationData.name),
        price: typeof priceAmount === "number" ? normalizeMoney(priceAmount) : null,
        sku: variationData.sku || null,
        imageUrl,
    };
}

/**
 * Per-variation IN-STOCK increase timestamps from Square's own inventory-change history (the source
 * of truth for "what counts went up", rather than any local snapshot). Pulls ADJUSTMENT and
 * PHYSICAL_COUNT changes at our location since `updatedAfter` (ISO string) and returns a Map of
 * variationId -> latest occurred-at epoch ms for changes that ADDED in-stock quantity:
 *   - ADJUSTMENT with to_state === "IN_STOCK" and quantity > 0 (stock received / returned), or
 *   - PHYSICAL_COUNT setting state "IN_STOCK" (a manual recount that establishes on-hand).
 * Sales (to_state SOLD) and other decreases are ignored. Paginates via cursor.
 */
export async function getInStockIncreaseTimes(updatedAfter) {
    const locationId = getSquareLocationId();
    const latestByVariation = new Map();
    let cursor = null;

    do {
        const body = {
            location_ids: [locationId],
            types: ["ADJUSTMENT", "PHYSICAL_COUNT"],
            updated_after: updatedAfter,
        };

        if (cursor) {
            body.cursor = cursor;
        }

        const payload = await squareFetch("/v2/inventory/changes/batch-retrieve", {
            method: "POST",
            body: JSON.stringify(body),
        });

        for (const change of payload.changes || []) {
            let variationId = null;
            let occurredAt = null;
            let isIncrease = false;

            if (change.type === "ADJUSTMENT" && change.adjustment) {
                const adjustment = change.adjustment;

                variationId = adjustment.catalog_object_id;
                occurredAt = adjustment.occurred_at;
                isIncrease = adjustment.to_state === "IN_STOCK" && Number(adjustment.quantity) > 0;
            } else if (change.type === "PHYSICAL_COUNT" && change.physical_count) {
                const physicalCount = change.physical_count;

                variationId = physicalCount.catalog_object_id;
                occurredAt = physicalCount.occurred_at;
                isIncrease = physicalCount.state === "IN_STOCK";
            }

            if (!isIncrease || !variationId || !occurredAt) {
                continue;
            }

            const occurredMs = new Date(occurredAt).getTime();

            if (Number.isNaN(occurredMs)) {
                continue;
            }

            const prior = latestByVariation.get(variationId);

            if (prior == null || occurredMs > prior) {
                latestByVariation.set(variationId, occurredMs);
            }
        }

        cursor = payload.cursor || null;
    } while (cursor);

    return latestByVariation;
}

export async function getSquareOrder(orderId) {
    const normalizedId = String(orderId || "").trim();

    if (!normalizedId) {
        return null;
    }

    const payload = await squareFetch(`/v2/orders/${normalizedId}`);

    return payload?.order || null;
}

export async function deleteSquareCatalogObject(objectId) {
    const normalizedId = String(objectId || "").trim();

    if (!normalizedId) {
        return null;
    }

    return squareFetch(`/v2/catalog/object/${normalizedId}`, { method: "DELETE" });
}