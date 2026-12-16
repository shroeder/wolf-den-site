import Link from "next/link";
import { redirect } from "next/navigation";

import { getAuthenticatedBuyer } from "@/lib/marketplace/buyer-session.js";
import { getApologyCredit } from "@/lib/shop/out-of-stock.js";

export const dynamic = "force-dynamic";
export const metadata = {
    title: "Your store credit | Wolf Den",
    robots: { index: false, follow: false },
};

function dollars(cents) {
    return `$${(cents / 100).toFixed(2).replace(/\.00$/, "")}`;
}

// The link in the out-of-stock apology email (src/lib/shop/out-of-stock.js). Claiming is a button, not the
// page load, so an email scanner opening the link can't spend it.
export default async function GiftCreditPage({ params, searchParams }) {
    const { token } = await params;
    const sp = await searchParams;
    const path = `/marketplace/credit/gift/${encodeURIComponent(token)}`;
    const buyer = await getAuthenticatedBuyer().catch(() => null);
    if (!buyer) redirect(`/marketplace/login?returnTo=${encodeURIComponent(path)}`);

    const gift = await getApologyCredit(token).catch(() => null);
    const amount = gift ? dollars(gift.cents) : "";
    let body;
    if (!gift) {
        body = <p className="muted">That link doesn&apos;t match any credit. Reply to the email and we&apos;ll sort it out.</p>;
    } else if (sp?.claimed) {
        body = <p>Done: {amount} is on your account. <Link href="/shop">Spend it in the shop</Link> or ask for it at the counter.</p>;
    } else if (gift.claimed_at) {
        body = <p className="muted">This {amount} has already been claimed. See your balance on the <Link href="/marketplace/credit">store credit page</Link>.</p>;
    } else {
        body = (
            <form method="post" action={`/api/marketplace/credit/gift/${encodeURIComponent(token)}`}>
                <p>Sorry we let you down. Here&apos;s {amount} in store credit to spend on anything, online or in the shop.</p>
                <button type="submit" className="btn-gold">Claim {amount}</button>
            </form>
        );
    }
    return (
        <div className="stack reveal">
            <section className="card">
                <h1 style={{ marginTop: 0 }}>Your store credit</h1>
                {body}
            </section>
        </div>
    );
}
