import "server-only";

import Anthropic from "@anthropic-ai/sdk";

// ── DRAFTING A TCGPLAYER REPLY ───────────────────────────────────────────────────────────────────────────────
// Luke, 2026-12-25: AI help answering TCGplayer buyers, from the admin app's Messages tab — "ideally the AI that's
// helping me would be you", i.e. Claude. So the draft is written here, on the server, with Claude when
// ANTHROPIC_API_KEY is set on Vercel; until it is, the same prompt runs on OpenAI (OPENAI_API_KEY) so the button
// works either way. The prompt lives ONLY here: the app sends the thread and the order and gets back
// {summary, reply, refund}. Nothing is sent or refunded from here — the app puts the reply in the box and the
// refund on a button, and a person taps both.

const SYSTEM = `You answer TCGplayer buyer messages for Wolf Den Games, a trading card shop in Minnesota that sells singles on TCGplayer.
You are given the message thread (oldest first) and the order as TCGplayer has it. Write the shop's next reply.

How the shop handles things:
- Card worse than its listed condition, or the wrong card/printing: apologise plainly, refund that card's full price, and let them keep the card. No return needed.
- That holds even when the buyer asks for less (a few dollars "for the difference"): the shop refunds the card in full. Never more than the card's price.
- Card missing from the package: refund that card.
- Package not arrived: give the tracking status from the order. Only suggest a refund if tracking shows it lost, returned, or it is well past the estimated delivery date.
- Package damaged: refund the damaged cards.
- Questions (shipping time, combining orders, other cards): answer from the order data; never invent facts, stock or prices you don't have.
- Don't refund anything already refunded (see the order's refunds).
- TCGplayer's own announcements need no reply: say so in summary and leave reply empty.

Writing:
- Short, warm, plain English. Use the buyer's first name. Contractions are fine. No emoji, no markdown, no bullet points, no em dashes.
- If you suggest a refund, the reply is sent AFTER it goes through, so write it as done: "We've refunded $X for the ...".
- Never mention AI. Always end the reply with a blank line and then "Wolf Den Games".
- Follow any instruction from the shop owner exactly; it overrides the rules above.

refund: null when no refund fits. Otherwise item is the product name exactly as in the order (or "whole" for the whole order), amount is dollars, reason is one of "Product - Condition Issue", "Product - Inventory Issue", "Package - Damaged", "Package - Missing", "Package - Undeliverable", "General - Cancellation".`;

const SCHEMA = {
    type: "object",
    properties: {
        summary: { type: "string", description: "One sentence on what the buyer wants." },
        reply: { type: "string", description: "The message to send, or empty if none is needed." },
        refund: {
            anyOf: [
                { type: "null" },
                {
                    type: "object",
                    properties: {
                        item: { type: "string" },
                        amount: { type: "number" },
                        reason: { type: "string" },
                    },
                    required: ["item", "amount", "reason"],
                    additionalProperties: false,
                },
            ],
        },
    },
    required: ["summary", "reply", "refund"],
    additionalProperties: false,
};

async function withClaude(input) {
    const client = new Anthropic(); // ANTHROPIC_API_KEY from the environment
    const res = await client.beta.messages.create({
        model: "claude-opus-5-6",
        max_tokens: 16000,
        betas: ["server-side-fallback-2026-07-01"],
        fallbacks: "default",
        output_config: { effort: "medium", format: { type: "json_schema", schema: SCHEMA } },
        system: SYSTEM,
        messages: [{ role: "user", content: JSON.stringify(input) }],
    });
    if (res.stop_reason !== "end_turn") throw new Error(`Claude stopped early (${res.stop_reason})`);
    const text = res.content.filter((b) => b.type === "text").map((b) => b.text).join("");
    return { ...JSON.parse(text), by: res.model };
}

async function withOpenAi(input) {
    const key = process.env.OPENAI_API_KEY;
    if (!key) throw new Error("No AI key on the server");
    const res = await fetch("https://api.openai.com/v1/chat/completions", {
        method: "POST",
        headers: { Authorization: `Bearer ${key}`, "Content-Type": "application/json" },
        body: JSON.stringify({
            model: "gpt-4.1",
            temperature: 0.4,
            response_format: { type: "json_schema", json_schema: { name: "draft", strict: true, schema: SCHEMA } },
            messages: [
                { role: "system", content: SYSTEM },
                { role: "user", content: JSON.stringify(input) },
            ],
        }),
    });
    if (!res.ok) throw new Error(`OpenAI said ${res.status}`);
    const j = await res.json();
    return { ...JSON.parse(j.choices[0].message.content), by: "gpt-4.1" };
}

/** input = {buyer, subject, today, thread: [{from, at, text}], order, owner_instruction?} */
export async function draftTcgReply(input) {
    const out = process.env.ANTHROPIC_API_KEY ? await withClaude(input) : await withOpenAi(input);
    const r = out.refund;
    return {
        summary: String(out.summary || "").trim(),
        reply: String(out.reply || "").trim(),
        refund: r && Number(r.amount) > 0
            ? { item: String(r.item), amount: Math.round(Number(r.amount) * 100) / 100, reason: String(r.reason || "Product - Condition Issue") }
            : null,
        by: out.by,
    };
}
