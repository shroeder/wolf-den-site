// ── ⚠️ PURE, AND NOT server-only ────────────────────────────────────────────────────────────────────────────
// The vault screen counts down to this deadline and says how long the window is, so the CLIENT reads
// VAULT_HOLD_DAYS. An `import "server-only"` here would break the build the moment VaultClient imported it —
// which is the correct outcome, and the reason this file holds a rule and no data access. Same shape as
// grove-recipes.js: the screen and the server read the same constants, so neither can quote a different
// number at the member than the one the sweep enforces.
//
// ── ⚠️ ITS OWN MODULE SO IT HAS NO IMPORTS TO CYCLE ON ──────────────────────────────────────────────────────
// Both vault.js and packs.js need this rule, and they already import each other's halves — vault.js takes
// `releasableAt` from packs.js, and packs.js is where a card is first written into the vault. Putting the
// rule in either one makes that a cycle. A leaf module with no dependencies cannot.
// ── HOW LONG A CARD SITS IN THE VAULT ───────────────────────────────────────────────────────────────────────
// Luke, 2027-01-01: "We shouldn't have cards older than 7 days in the vault... auto-sell is the most appropriate form of
// action... as long as we make sure they know." (It was 3 days from 2026-11-12, but counted from the END of the 7-day
// credit hold and restarted by a cancelled order, so a card could sit 10 to 12 days.)
//
// While a card is held the physical single is off the shelf and unsellable. Order it inside the window (shipped or
// collected) and it is yours, or it trades back at the counter rate and the credit comes home.
export const VAULT_HOLD_DAYS = 7;
/** How long before the sale the member is emailed. */
export const VAULT_WARN_DAYS = 2;

/**
 * When a card's window closes: 7 days from the moment it was kept. NOTHING MOVES IT LATER, not new credit and not a
 * cancelled order.
 *
 * ⚠️ THIS IS ONLY FAIR BECAUSE A CARD CAN BE ORDERED WHILE ITS CREDIT IS STILL SETTLING. The credit hold (§12) is also
 * 7 days, so if ordering waited for it, anybody who bought credit and ripped straight away could never keep a card.
 * The hold now stops the card LEAVING (settlingUntil in vault.js), not the member claiming it.
 */
export function vaultExpiryAt(from = Date.now()) {
    return new Date(new Date(from).getTime() + VAULT_HOLD_DAYS * 864e5);
}
