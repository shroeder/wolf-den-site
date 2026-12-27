// ── A TCGPLAYER SALE'S SQUARE LINES, POINTED AT THE CARDS THAT REALLY SOLD ───────────────────────────────────
// Square is rung up from the sale email, by name, and a completed Square order can't be edited. TCGplayer's own order,
// read minutes later, says exactly which product each line was. Luke, 2026-12-27: five One Piece cards listed and sold
// within half an hour showed on Today as Uncategorized, with no cost. The fix is a sale_line_remap row per line, which
// the phone, reports v2 and the FIFO reconciler all apply. No imports, so a script can run the same rule.

/**
 * squareLines are in the order of `items` (the email's), because square-order.js rings them up that way; `lines` are
 * the corrected ones, named "<email name> - #<number>". Returns [{ uid, variationId }] for lines that need pointing.
 */
export function pairSaleLines({ items, lines, squareLines }) {
    if (!items?.length || items.length !== squareLines?.length) return [];
    const left = (lines || []).filter((l) => l?.variationId);
    const out = [];
    items.forEach((it, i) => {
        const at = left.findIndex((l) => l.condition === it.condition && Number(l.qty || 1) === Number(it.qty || 1)
            && (l.name === it.name || String(l.name).startsWith(`${it.name} - #`)));
        if (at < 0) return;
        const [hit] = left.splice(at, 1);
        if (squareLines[i].catalog_object_id !== hit.variationId) out.push({ uid: squareLines[i].uid, variationId: hit.variationId });
    });
    return out;
}
