// Parse TCGplayer's "Your TCGplayer.com items of <card> have sold!" email.
//
// The body (2026-12-15, first real sale) reads:
//
//   Order: F6683862-D85D08-066B7
//   Order Total: $36.75
//   ORDER DETAILS
//   See all >
//   1 Badgermole Cub/Near Mint
//   Remember to ship this order no later than 48 hours after the order date of 12/15/2026.
//
// One line per item: "<qty> <name>/<condition>". The name can itself contain "/" (split cards), so the
// condition is taken from the END of the line. "See all >" means a long order may list only some items here;
// the order number is what matters, and the full order is one click away on TCGplayer.

const CONDITIONS = ["Near Mint", "Lightly Played", "Moderately Played", "Heavily Played", "Damaged"];

export function isTcgSaleEmail({ subject = "", text = "" }) {
    return /items of .+ have sold/i.test(subject) && /tcgplayer/i.test(`${subject}\n${text}`);
}

export function htmlToText(html = "") {
    return String(html)
        .replace(/<(script|style)[\s\S]*?<\/\1>/gi, "")
        .replace(/<br\s*\/?>/gi, "\n")
        .replace(/<\/(p|div|tr|li|h\d|table)>/gi, "\n")
        .replace(/<[^>]+>/g, "")
        .replace(/&nbsp;/g, " ")
        .replace(/&amp;/g, "&")
        .replace(/&#39;|&apos;/g, "'")
        .replace(/&quot;/g, '"')
        .replace(/&lt;/g, "<")
        .replace(/&gt;/g, ">")
        .replace(/[ \t]+/g, " ")
        .replace(/\n\s*\n+/g, "\n");
}

function toIsoDate(mdY) {
    const m = String(mdY || "").match(/^(\d{1,2})\/(\d{1,2})\/(\d{4})$/);
    return m ? `${m[3]}-${m[1].padStart(2, "0")}-${m[2].padStart(2, "0")}` : null;
}

function addDays(iso, n) {
    if (!iso) return null;
    const d = new Date(`${iso}T12:00:00Z`);
    d.setUTCDate(d.getUTCDate() + n);
    return d.toISOString().slice(0, 10);
}

export function parseTcgSaleEmail(text) {
    const t = String(text || "").replace(/\r/g, "");
    const orderNumber = (t.match(/Order(?: number)?:?\s*\n?\s*([A-Z0-9]{6,}-[A-Z0-9]{4,}-[A-Z0-9]{3,})/i) || [])[1] || null;
    const total = (t.match(/Order Total:\s*\$\s*([\d,]+\.\d{2})/i) || [])[1];
    const orderDate = toIsoDate((t.match(/order date of (\d{1,2}\/\d{1,2}\/\d{4})/i) || [])[1]);

    const items = [];
    const condAlt = CONDITIONS.join("|");
    // ⚠️ ANY PRINTING after the base condition: Magic says "Near Mint Foil", Pokemon "Near Mint Holofoil", "Near Mint
    // Reverse Holofoil", "Near Mint 1st Edition Holofoil". Only "Foil" was known, which dropped every item of the 6th and
    // 7th sales (2026-12-16). The printing words never contain "/", so the card name keeps its own slashes.
    const printing = "(?:\\s+[^/\\n]+?)?";
    const lineRe = new RegExp(`^\\s*(\\d+)\\s+(.+)\\/((?:${condAlt})${printing})\\s*$`, "i");
    // The plain-text part puts the quantity on its OWN line ("1" then "Card/Near Mint"); the HTML part puts them
    // on one. Read both shapes — the first parser only knew the one-line form and dropped every item of the
    // 4th and 5th sales (2026-12-15).
    const nameRe = new RegExp(`^\\s*(.+)\\/((?:${condAlt})${printing})\\s*$`, "i");
    const lines = t.split("\n").map((l) => l.trim()).filter(Boolean);
    for (let i = 0; i < lines.length; i++) {
        const m = lines[i].match(lineRe);
        if (m) {
            items.push({ qty: Number(m[1]), name: m[2].trim(), condition: m[3].trim() });
            continue;
        }
        if (/^\d+$/.test(lines[i]) && i + 1 < lines.length) {
            const n = lines[i + 1].match(nameRe);
            if (n) {
                items.push({ qty: Number(lines[i]), name: n[1].trim(), condition: n[2].trim() });
                i++;
            }
        }
    }

    // ── SAFETY NET ──────────────────────────────────────────────────────────────────────────────────────────
    // Twice now the email said something the strict reader didn't know (quantity on its own line; "Holofoil"), and
    // both times the sale sat stuck with no cards. If the strict reader finds nothing, read the ORDER DETAILS block
    // loosely: a line that is only a number, then "<card>/<anything>" — the card is everything before the LAST "/",
    // which is where TCGplayer puts the condition. A guessed condition still rings the right card up; no cards rings
    // up nothing.
    if (!items.length) {
        const start = lines.findIndex((l) => /^ORDER DETAILS$/i.test(l));
        const end = lines.findIndex((l, i) => i > start && /^Remember to ship/i.test(l));
        const block = start >= 0 ? lines.slice(start + 1, end > start ? end : undefined) : [];
        for (let i = 0; i < block.length - 1; i++) {
            if (!/^\d+$/.test(block[i])) continue;
            const line = block[i + 1];
            const cut = line.lastIndexOf("/");
            if (cut <= 0) continue;
            items.push({ qty: Number(block[i]), name: line.slice(0, cut).trim(), condition: line.slice(cut + 1).trim() || "Unknown" });
            i++;
        }
    }

    return {
        orderNumber,
        totalCents: total ? Math.round(Number(total.replace(/,/g, "")) * 100) : null,
        orderDate,
        shipBy: addDays(orderDate, 2),
        items,
    };
}
