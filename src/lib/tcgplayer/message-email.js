// Parse TCGplayer's "TCGplayer.com: Message from Buyer for Order: <order>" email (from tcgzen@tcgplayer.com).
//
// The body (2026-12-24, a real one, names changed):
//
//   You've received a new message in your TCGplayer account. To read and respond ... visit the Message Center.
//   Order Details:
//   Pat Buyer: $63.49
//   Order Number: F6683862-9224D3-ECC0D
//   Subject: Condition Issue
//   Hello,
//   I received my order and ...
//   Respond to This Buyer
//   For more information ...
//
// Only the subject line decides that it IS a buyer message, so a reworded body still alerts, just with less in it.

const SUBJECT = /message from buyer for order/i;

export function isTcgMessageEmail({ subject = "", from = "" }) {
    return SUBJECT.test(subject) && /tcgplayer/i.test(`${subject} ${from}`);
}

export function parseTcgMessageEmail({ subject = "", text = "" }) {
    const body = String(text).replace(/\r/g, "");
    const orderNumber = `${subject}\n${body}`.match(/\b[0-9A-F]{8}-[0-9A-F]{6}-[0-9A-F]{5}\b/i)?.[0]?.toUpperCase() || null;
    const buyer = body.match(/Order Details:\s*\n+\s*([^\n]+?):\s*\$/i)?.[1]?.trim() || null;
    const m = body.match(/^[ \t]*Subject:[ \t]*([^\n]*)\n([\s\S]*?)(?:^[^\n]*Respond to This Buyer|^[^\n]*For more information|$(?![\s\S]))/im);
    return {
        orderNumber,
        buyer,
        topic: m?.[1]?.trim() || null,
        message: m?.[2]?.replace(/\s+/g, " ").trim() || null,
    };
}
