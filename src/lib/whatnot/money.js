// Whatnot's amounts, in cents. No imports, so a script can check the same rules.
const cents = (m) => Math.round(Number(m?.amount || 0) * 100);

/** What each part of an order was. `item` = the buyer's total less their shipping and tax: our sale, after any coupon of ours. */
export function orderMoney(amounts) {
    const shipping = cents(amounts?.shipping), tax = cents(amounts?.tax), total = cents(amounts?.total);
    return { shipping, tax, total, item: Math.max(0, total - shipping - tax) };
}

/** The order's sale split over its items by price, adding up exactly. */
export function splitCents(total, weights) {
    const sum = weights.reduce((a, b) => a + b, 0);
    let left = total;
    return weights.map((w, i) => {
        const c = i === weights.length - 1 ? left : Math.round(sum ? (total * w) / sum : total / weights.length);
        left -= c;
        return c;
    });
}

/** Whatnot's published cut: 8% of the sale, plus 2.9% + 30c of everything the buyer paid. The financial report is the truth. */
export const estimateFee = ({ item, total }) => (item > 0 ? Math.min(item, Math.round(item * 0.08 + total * 0.029) + 30) : 0);
