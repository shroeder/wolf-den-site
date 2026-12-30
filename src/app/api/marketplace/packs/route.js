import { NextResponse } from "next/server";

import { getAuthenticatedBuyer } from "@/lib/marketplace/buyer-session.js";
import { packPoolSummary, resumePendingOpen } from "@/lib/marketplace/packs.js";
import { getStoreCredit } from "@/lib/marketplace/store-credit.js";
import { vaultSummary } from "@/lib/marketplace/vault.js";
import { hasOpenedBefore } from "@/lib/marketplace/pack-weights.js";
import { bagsOpenFor, shelfPacksOpenFor, vaultOpenFor } from "@/lib/marketplace/vault-gate.js";
import { beatsPriceBp, poolByKey, poolStates, shelfPoolCards } from "@/lib/marketplace/pack-pools.js";
import { withRequestLogging } from "@/lib/server-logger";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const noStore = (body, init = {}) =>
    NextResponse.json(body, { ...init, headers: { "Cache-Control": "no-store", ...(init.headers || {}) } });

// Door 4 of 9 (docs/virtual-packs-and-the-card-vault.md §16.2). The pool itself is PUBLIC — /mystery-bags has
// listed it card by card for months and this feature does not take that away. What is gated is the ability to
// open one online, so a signed-out or un-invited reader gets the board and nothing about the button.
export async function GET(request) {
    return withRequestLogging(request, "GET /api/marketplace/packs", async ({ internalError }) => {
        try {
            const buyer = await getAuthenticatedBuyer().catch(() => null);
            if (!buyer || !vaultOpenFor(buyer.id)) {
                return noStore({ error: "Not found." }, { status: 404 });
            }

            // ⚠️ THE PICKER'S POOLS ARE FETCHED ONLY FOR SOMEBODY WHO MAY SEE THEM. A shelf pool is
            //    owner-gated; listing them to everybody and refusing the tap is the ownerOnly landmine —
            //    leaky one way, dead the other. shelfPacksOpenFor is asked once, here.
            const [pool, balanceCents, pending, shelf, vault, opened] = await Promise.all([
                packPoolSummary(),
                getStoreCredit(buyer.id),
                resumePendingOpen(buyer.id),
                shelfPacksOpenFor(buyer.id) ? poolStates() : Promise.resolve([]),
                // For the vault CTA. One aggregate — it rides the existing Promise.all rather than
                // adding a round trip to a screen that already does four.
                vaultSummary(buyer.id),
                // Whether the first-open promise is still theirs to claim. It is STATED on the screen
                // rather than applied silently — see the note where it renders.
                hasOpenedBefore(buyer.id),
            ]);

            // The carousel (§9): the bags first because they are the house product, then every shelf pool
            // the member may open. A CLOSED pool is still listed — it says "back soon" rather than
            // vanishing, so a member who saw it yesterday is not left wondering what they imagined.
            // ⚠️ DROPPED, NOT LISTED-AND-CLOSED. A "back soon" tile is right for a pool that emptied; it is
            // wrong for one deliberately withdrawn, where it would advertise a product nobody can buy. See
            // bags-gate.js — the whole $20 bag is off until Luke turns it back on.
            const pools = [
                // ⚠️ AND AN EMPTY BAG IS DROPPED TOO. The bags are off for members, so the only person who
                // saw this tile was Luke via the preview — as "0 inside · Resting", first in the carousel.
                // Luke, 2026-11-21: "Can u hide this". It comes back by itself when the bag is restocked.
                ...(bagsOpenFor(buyer.id) && pool.remaining > 0 ? [{
                    key: "bags", brand: "Wolf Den Mystery Bag", priceCents: pool.priceCents,
                    art: poolByKey("bags")?.art || null,
                    units: pool.remaining, open: pool.remaining > 0 && pool.priceTrusted !== false,
                    closedReason: pool.remaining > 0 ? null : "empty",
                    maxCents: pool.cards?.[0]?.valueCents ?? 0,
                    medianCents: null,
                    cards: pool.cards || [],
                }] : []),
                ...(await Promise.all(shelf.map(async (p) => ({
                    key: p.key, brand: p.brand, priceCents: p.priceCents, units: p.units, art: p.art,
                    open: p.open, closedReason: p.closedReason,
                    maxCents: p.maxCents, medianCents: p.medianCents,
                    // ── THE ODDS BOARD — AND IT MUST BE *THEIR* ODDS BOARD ────────────────────────
                    // The only thing that honestly separates three tiers off one shelf, which is exactly
                    // why it has to describe the draw this member will actually get.
                    //
                    // ⚠️ A FIRST OPEN DRAWS ON A DIFFERENT POPULATION. It uses first_open_alpha over only
                    //    the cards at or above the first-open floor, so the ordinary board overstates the
                    //    cheap bands for somebody who cannot draw them: on mtg10 it advertised "common,
                    //    35.1%" to a member for whom a common was impossible. The mean is identical by
                    //    design and the drift is in their favour, but shown odds that are not drawn odds
                    //    is the one thing this feature cannot be loose about.
                    bandOdds: (!opened && (p.firstOpenBandOdds || []).length ? p.firstOpenBandOdds : p.bandOdds) || [],
                    // So the sheet can say WHY their board is different, instead of quietly showing
                    // another one. "Your first pack can't give you junk" is worth saying out loud.
                    // 0 when it removes nothing (the $15s, whose ordinary floor is already this high).
                    firstOpenFloorCents: !opened && p.firstOpenFloorCents > p.bandLoCents ? p.firstOpenFloorCents : 0,
                    // ⚠️ EACH POOL CARRIES ITS OWN CONTENTS. The sheet used to read one global card list
                    //    because there was one pool; with a carousel that would show the BAGS' cards under a
                    //    Pokémon pack — the one screen on this feature whose entire job is being accurate
                    //    about what you are buying.
                    // ⚠️ A CLOSED POOL STILL LISTS ITS CONTENTS. The first cut withheld them, so the sheet
                    //    said "Yu-Gi-Oh Singles — 51 inside" over an empty list. Nothing about why a pool is
                    //    resting is secret, and a member who can see the fifty-one cards can see for
                    //    themselves that the pack is worth coming back for.
                    cards: await shelfPoolCards(poolByKey(p.key)),
                    // §9.2 — the real figure, one tap in behind "what's inside", never on the carousel face.
                    beatsBp: await (!opened && p.firstOpenFloorCents > 0
                        ? beatsPriceBp(poolByKey(p.key), p.priceCents, p.firstOpenAlpha, p.firstOpenFloorCents)
                        : beatsPriceBp(poolByKey(p.key), p.priceCents, p.alpha)),
                })))),
            ];

            return noStore({
                open: true,
                pool,
                pools,
                balanceCents,
                canOpen: pool.remaining > 0 && balanceCents >= pool.priceCents,
                shortfallCents: Math.max(0, pool.priceCents - balanceCents),
                // An open the member walked away from mid-reveal. The card is already theirs and already paid
                // for; the only thing outstanding is which of the two buttons they press.
                pending,
                vault,
                firstOpen: !opened,
            });
        } catch (error) {
            return internalError(error, { event: "packs.list.failure" });
        }
    });
}
