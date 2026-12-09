import { parcelEstimate } from "@/lib/shipping/easypost";

// ── ⚠️ ONE ANSWER TO "WHAT DOES THIS LISTING WEIGH", SHARED BY EVERY PLACE GOOGLE READS ──────────────────
// The Merchant feed sent shipping_weight from 2026-11-12, and on 2026-12-08 Merchant Center still flagged
// 2.3K products (93%) "Missing shipping weight". The flagged titles ("Genesis Device", "Traumatic Critique")
// are not the feed's titles, so Google is building those products from something other than the feed —
// the product pages themselves. The pages carried a Product + Offer in JSON-LD with no weight at all.
//
// So the weight lives here and BOTH the feed and the page's structured data read it. Square holds no weight
// for any item (checked: the only custom attribute is "WolfDen Unit Cost"), and the EasyPost estimator is the
// figure the shop actually bills a label against — so it is the only honest source.
// [[balance-constants-never-copied]]
//
// One unit, in a box: parcelEstimate takes a basket, so it is handed a basket of one, which includes the
// packaging and safety factor. Whole ounces — the estimate is not more precise than that.
export function listingWeightOz({ name, categoryNames = [], price }) {
    const estimate = parcelEstimate([{
        name,
        categoryName: (categoryNames || []).join(" "),
        priceCents: Math.round(Number(price || 0) * 100),
        quantity: 1,
    }]);
    return Math.max(1, Math.round(estimate.weight));
}
