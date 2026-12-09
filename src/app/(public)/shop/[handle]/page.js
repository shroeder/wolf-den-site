import Link from "next/link";
import { notFound } from "next/navigation";

import { getInventoryItem } from "@/lib/inventory-feed/feed";
import { productHandle, variationIdFromHandle } from "@/lib/inventory-feed/product-url";
import { SITE_URL } from "@/lib/site";
import { listingWeightOz } from "@/lib/shipping/listing-weight";
import ShopProductBuy from "@/components/ShopProductBuy";
import { isSingleName } from "@/lib/single-discount";
import { getItemRule, preorderDateLabel } from "@/lib/shop-item-rules.js";

// Regenerate each product's static HTML at most every 30 min (inventory reconcile runs ~every 15).
export const revalidate = 1800;

const currency = new Intl.NumberFormat("en-US", { style: "currency", currency: "USD" });

function describe(item) {
    const category = item.categoryNames.length ? ` — ${item.categoryNames.join(", ")}` : "";
    const priced = item.price != null ? ` for ${currency.format(item.price)}` : "";
    const stock = item.inStock ? "In stock now" : "Currently out of stock";
    return `${item.name}${category}${priced} at The Wolf Den in Montgomery, MN. ${stock}.`.slice(0, 300);
}

export async function generateMetadata({ params }) {
    const { handle } = await params;
    const item = await getInventoryItem(variationIdFromHandle(handle));

    if (!item) {
        return { title: "Product | The Wolf Den", robots: { index: false, follow: true } };
    }

    const canonical = `/shop/${productHandle(item.name, item.variationId)}`;
    const description = describe(item);

    return {
        title: `${item.name} | The Wolf Den`,
        description,
        alternates: { canonical },
        // Only let Google index it while it's in stock; keep the URL alive (noindex, not 404) once sold.
        robots: item.inStock ? undefined : { index: false, follow: true },
        openGraph: {
            title: item.name,
            description,
            url: canonical,
            type: "website",
            images: item.imageUrl ? [item.imageUrl] : undefined,
        },
    };
}

export default async function ShopProductPage({ params }) {
    // Same flag the shop grid reads. This page never checked it, which is the whole bug: it was hard-wired to
    // the pre-online-store phone CTA regardless of whether the store could take the order.
    const paymentsEnabled = process.env.NEXT_PUBLIC_PAYMENTS_ENABLED === "true";
    const { handle } = await params;
    const item = await getInventoryItem(variationIdFromHandle(handle));
    // One extra query on a page that already reads the catalogue, and only for the product being looked
    // at. Returns null for the overwhelming majority of items, which carry no rules at all.
    const rule = await getItemRule(item?.variationId).catch(() => null);

    if (!item) {
        notFound();
    }

    const url = `${SITE_URL}/shop/${productHandle(item.name, item.variationId)}`;

    const isSingle = isSingleName(item.name);

    // ⚠️ GOOGLE READS THIS PAGE AS A PRODUCT SOURCE, so it has to say what the thing weighs — see
    // listing-weight.js. Same number the Merchant feed sends, declared twice: on the Product, and on the
    // Offer's shipping details, which is the field Merchant Center's shipping_weight check maps to.
    const weight = {
        "@type": "QuantitativeValue",
        value: listingWeightOz(item),
        unitCode: "ONZ",
    };

    const jsonLd = {
        "@context": "https://schema.org",
        "@type": "Product",
        name: item.name,
        weight,
        ...(item.imageUrl ? { image: [item.imageUrl] } : {}),
        ...(item.categoryNames.length ? { category: item.categoryNames[0] } : {}),
        ...(item.price != null
            ? {
                  offers: {
                      "@type": "Offer",
                      // The structured-data offer quotes the catalog price, because that is what is charged.
                      price: Number(item.price || 0).toFixed(2),
                      priceCurrency: "USD",
                      availability: item.inStock
                          ? "https://schema.org/InStock"
                          : "https://schema.org/OutOfStock",
                      url,
                      seller: { "@type": "Store", name: "The Wolf Den" },
                      shippingDetails: {
                          "@type": "OfferShippingDetails",
                          weight,
                          shippingDestination: { "@type": "DefinedRegion", addressCountry: "US" },
                      },
                  },
              }
            : {}),
    };

    return (
        <div className="stack reveal">
            <section className="card">
                <p className="mkt-breadcrumb">
                    <Link href="/shop">← Back to the shop</Link>
                </p>
                <div className="mkt-product-head">
                    <div className="mkt-product-art">
                        {item.imageUrl ? (
                            // eslint-disable-next-line @next/next/no-img-element
                            <img src={item.imageUrl} alt={item.name} className="mkt-product-image" />
                        ) : (
                            <div className="mkt-product-image mkt-card-image-empty" aria-hidden="true" />
                        )}
                    </div>
                    <div className="mkt-product-info">
                        <h1>{item.name}</h1>
                        {item.categoryNames.length > 0 && (
                            <p className="muted">{item.categoryNames.join(" · ")}</p>
                        )}
                        {item.price != null && (
                            <p className="mkt-market-price">
                                <strong>{currency.format(item.price)}</strong>
                            </p>
                        )}
                        <p className="muted">
                            {/* ⚠️ A PRE-ORDER IS NOT "IN STOCK AT OUR MONTGOMERY STORE", AND SAYING BOTH IS
                                WORSE THAN SAYING NEITHER. Square carries the units as on-hand so the thing
                                is buyable at all, which means item.inStock is true for a box that is not in
                                the building — and this line sat directly above the pre-order notice flatly
                                contradicting it. The customer has to decide which of two sentences from the
                                same shop to believe, one line apart. */}
                            {rule?.preorderArrivesOn
                                ? `On pre-order${item.quantity > 1 ? ` · ${item.quantity} available` : ""} — not in the shop yet`
                                : item.inStock
                                ? `In stock${item.quantity > 1 ? ` · ${item.quantity} available` : ""} at our Montgomery, MN store`
                                : "Currently out of stock"}
                        </p>
                        {isSingle && (
                            <p className="muted" style={{ fontSize: "0.8rem", marginTop: "0.5rem" }}>
                                Condition is graded in-house to the best of our ability; the image is
                                representative and minor wear consistent with the listed grade may be present.
                            </p>
                        )}
                        {/* ── THE SELLING RULES, SAID UP FRONT ────────────────────────────────────
                            ⚠️ THE PRODUCT PAGE IS WHERE THIS HAS TO BE SAID. The cart forces pickup and
                            checkout refuses a shipping order, so nothing can get through wrongly — but a
                            customer who only finds out at the till that the thing they drove a decision
                            around cannot be posted has been treated badly by a shop that knew all along.
                            Two short lines, before the Add to cart button rather than after it. */}
                        {rule?.pickupOnly ? (
                            <p className="shop-rule-note shop-rule-pickup">
                                In-store pickup only {"\u2014"} we{"\u2019"}re holding these for people coming into the shop in
                                Montgomery, so this one can{"\u2019"}t be shipped.
                            </p>
                        ) : null}
                        {rule?.limitPerCustomer ? (
                            <p className="shop-rule-note shop-rule-limit">
                                Limit {rule.limitPerCustomer} per customer, and you{"\u2019"}ll need to be signed in to buy it.
                            </p>
                        ) : null}
                        {/* ── A PRE-ORDER SAYS SO BEFORE THE BUTTON, NOT AFTER THE MONEY ──────────
                            ⚠️ AND IT IS THE LOUDEST OF THE THREE, because it is the only one that is
                            true of the ORDER rather than of the shop. Pickup-only and a per-customer
                            limit can be discovered at the cart and nobody is out of pocket. A customer
                            who finds out after paying that the thing is not in the building, and will not
                            move for three weeks, has been sold something they did not agree to buy. */}
                        {rule?.preorderArrivesOn ? (
                            <p className="shop-rule-note shop-rule-preorder">
                                <strong>Pre-order {"\u2014"} arrives {preorderDateLabel(rule.preorderArrivesOn)}.</strong>{" "}
                                You can order it now and pay now. It won{"\u2019"}t ship or be ready to collect until it
                                reaches the shop, and we{"\u2019"}ll email you the moment it does. Anything else you order
                                with it travels at the same time.
                            </p>
                        ) : null}
                        <ShopProductBuy
                            catalogObjectId={item.variationId}
                            inStock={Boolean(item.inStock) && Number(item.quantity || 0) > 0}
                            paymentsEnabled={paymentsEnabled}
                        />
                    </div>
                </div>
            </section>

            <script type="application/ld+json" dangerouslySetInnerHTML={{ __html: JSON.stringify(jsonLd) }} />
        </div>
    );
}
