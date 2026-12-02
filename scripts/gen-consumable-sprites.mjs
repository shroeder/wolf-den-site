// Sprites for the 16 consumables that never had one.
//
// Every consumable is meant to show its own painted art; the ones without a row in mkt_consumable_sprite fall
// back to a generic teal potion. That is why a Fertilizer Crate came out of the mine looking like a bottle of
// mystery liquid — and why two of them in one haul looked like the same thing twice.
//
// Usage: node scripts/gen-consumable-sprites.mjs [id …]   (no args = every consumable missing art)
//
// House rule: never ask for outlines-as-rims, sticker edges or drop shadows — they bake a white halo into the
// cutout. Bold INK CONTOUR is the wanted look. And nothing that invites lettering: a labelled bottle or an
// unfurled scroll comes back with misspelled words printed on it.
import fs from "node:fs";
import { register } from "node:module";
import sharp from "sharp";
import { neon } from "@neondatabase/serverless";
import { put } from "@vercel/blob";
import "./lib/ai-trace.mjs";

const props = fs.readFileSync("C:/Users/Luke/Projects/accounting_app/local.properties", "utf8");
const OPENAI_KEY = props.match(/OPENAI_API_KEY=(.+)/)?.[1]?.trim();
const env = fs.readFileSync("C:/Users/Luke/Projects/accounting_app/.env", "utf8");
const DB_URL = env.match(/^DATABASE_URL=(.+)$/m)?.[1]?.trim().replace(/^"|"$/g, "");
const BLOB_TOKEN = env.match(/^BLOB_READ_WRITE_TOKEN=(.+)$/m)?.[1]?.trim().replace(/^"|"$/g, "");
if (!OPENAI_KEY) throw new Error("no OPENAI_API_KEY");
if (!DB_URL) throw new Error("no DATABASE_URL");
if (!BLOB_TOKEN) throw new Error("no BLOB_READ_WRITE_TOKEN");
const sql = neon(DB_URL);

// The model comes from the app, never retyped here — gpt-image-1 is retired and answers "does not exist".
register("./lib/app-loader.mjs", import.meta.url);
const { IMAGE_MODEL } = await import("@/lib/marketplace/image-model.js");

const BASE =
    "cel-shaded cartoon game asset, bold clean dark ink contours and rich saturated color, mobile RPG art style, "
    + "ONE single object, centered, shown ENTIRELY within the frame with generous empty margin on all four sides, "
    + "nothing cropped or touching any edge, three-quarter view, polished and glossy, "
    + "absolutely NO text, NO letters, NO words, NO numbers, NO labels, NO writing of any kind anywhere, "
    + "fully TRANSPARENT background — no ground, no scene, no shadow, no border, no sticker edge.";

// Each one described as an OBJECT, not by its effect — "a crate of fertilizer" reads at 40px, "your next five
// harvests roll better" does not.
const SUBJECTS = {
    // ⚠️ THE TICKET NEEDS A PICTURE MORE THAN MOST OF THESE DO. It is the rarest drop in the event and the
    // only thing in the game that opens the gachapon, so it is the one item a member will go looking for in
    // their bag — and an item with no sprite falls back to an emoji, which this game does not use in its UI.
    hw_ticket: "a heavy brass arcade token stamped with a grinning jack-o'-lantern face in relief, milled edge, warm worn metal with a little tarnish in the recesses",

    forge_power_scroll: "A tightly ROLLED scroll of cream parchment bound with a glowing orange cord, faint sparks rising from its ends. Completely rolled — no flat face, no writing surface",
    forge_enchant_scroll: "A tightly ROLLED violet-tinged scroll bound with a silver cord set with a small glowing purple gem, motes of magic drifting off it. Completely rolled — no flat face",
    sail_war_drum: "A squat wooden WAR DRUM with taut hide, iron banding and rope lacing, two carved beaters resting across the top",
    sail_treasure_map: "A rolled and weathered pirate MAP tied with twine, one corner curled to show a scrap of coastline and a small red X — only a coastline squiggle and the X, no lettering",
    sail_lucky_lure: "An ornate FISHING LURE — polished silver spoon blade, a bright feather tuft and a tiny four-leaf clover charm on the ring",
    sail_storm_bottle: "A corked glass BOTTLE with a tiny thundercloud swirling inside it, faint lightning flickering behind the glass, sea-grey and electric blue",
    sail_kraken_bait: "A hunk of glistening dark bait on a heavy iron hook, purple ink smeared across it, a few small tentacle scraps clinging on",
    farm_growth_tonic: "A round glass FLASK of bright green tonic with a cork stopper, a tiny seedling sprouting from the liquid inside, warm sunlight through the glass",
    farm_harvest_charm: "A rustic braided-straw CHARM in a circle, bound with red thread and hung with three golden wheat ears and a small brass bell",
    farm_fertilizer_crate: "A small wooden CRATE with slatted sides, packed with rich dark soil and pellets, a garden trowel stuck in the top and a green shoot poking out",
    farm_fertilizer_haul: "A large overflowing wooden CRATE of dark fertile soil and pellets, a burlap sack slumped against its side spilling more, clearly a big load",
    farm_pet_whistle: "A small brass PET WHISTLE on a red braided cord, polished and gleaming, a tiny paw print embossed on its side",
    farm_kindness_token: "A warm gold COIN-LIKE TOKEN stamped with a simple heart in relief, softly glowing, a sprig of green ribbon tied through a hole at its top",
    sail_tailwind_charm: "A carved pale-wood wind CHARM shaped like a curling gust, hung with three small silver bells and a white feather, wisps of air curling around it",
    sail_prospectors_charm: "A weathered brass PROSPECTOR'S CHARM — a tiny crossed pick and pan on a leather thong, with a small raw gold nugget wired to it",
    sail_raiding_horn: "A curved ox HORN banded with dark iron and bound in leather cord, a war-worn drinking-and-signalling horn",
    // Luke: "it should look sweet. It'll be like a stone, like a prismatic stone." Described as a rough-cut
    // crystal rather than a cut jewel so it does not read as a shop gem at 40px — the silhouette has to say
    // "raw thing you FOUND", because that is the only way anybody gets one.
    prismatic_stone: "A single rough-cut PRISMATIC STONE the size of a fist — a raw angular crystal, its broad facets splitting light into bands of orange, magenta, cyan and gold like the inside of an opal, a molten orange core burning deep inside it, crisp bright specular highlights along the sharpest edges, three or four tiny chips of the same crystal floating just off its surface. Uncut and natural, not a jeweller's gemstone, no setting, no metal, no ring. Rendered as a GLOSSY THREE-DIMENSIONAL object with soft depth, rich internal reflections and refraction through the crystal, only a thin dark contour where it needs one — not flat vector art and not a thick cartoon outline",
    // ── THE CANDY ────────────────────────────────────────────────────────────────────────────────────
    // The commonest thing a Hallowe'en chest pays, and all six were falling back to the generic teal potion —
    // so the usual outcome of opening the event's own chest looked like a bottle of mystery liquid. Sweets
    // are the easy case for the house rule at the top of this file: none of them has a label to misspell.
    candy_corn: "Three CANDY CORN sweets in a small loose pile — tapered triangular candies banded white at the tip, orange in the middle and yellow at the base, glossy and waxy",
    candy_caramel_apple: "A CARAMEL APPLE on a short wooden stick — a round red apple thickly coated in glossy amber caramel with a drip running down one side, chopped nuts pressed into the coating",
    candy_sour_worm: "A single gummy SOUR WORM curled into an S — a ribbed translucent jelly worm banded lime green and cherry red, thickly dusted with sour sugar crystals",
    candy_chocolate_skull: "A small SKULL moulded from dark chocolate, glossy and rounded with soft edges, a hairline crack across the crown and a dusting of cocoa",
    candy_popcorn_ball: "A round POPCORN BALL bound together with amber syrup, individual popped kernels bulging all over its surface, catching the light",
    candy_licorice_bat: "A soft black LICORICE sweet shaped like a BAT with spread scalloped wings, glossy and slightly squashed, lightly dusted with sugar",
    // ── ALL HALLOWS' RELICS ──────────────────────────────────────────────────────────────────────────
    // Objects, not effects, like the rest of this map. The almanac is CLOSED and CLASPED on purpose: the
    // house note at the top of this file says an unfurled scroll comes back with misspelled words printed on
    // it, and an open book is the same trap with more surface to write on.
    hw_whetstone: "A rectangular dark-grey WHETSTONE block with worn rounded corners and a honed groove down its face, bound at one end with a strip of black leather, a line of orange ember-light burning along its sharpened edge and a wisp of smoke curling off it",
    hw_soul_cake: "A small round spiced SOUL CAKE — a golden-brown baked bun dusted with sugar, plump dark currants pressed into the top in a simple cross shape, one bite of warm crumb showing at its edge",
    hw_black_almanac: "A thick CLOSED BOOK bound in cracked black leather, held shut by two tarnished brass clasps, its page edges stained dark and gilded, a faint violet glow leaking from between the pages. Firmly closed — no open pages, no visible writing surface",
    // From the Kitchen's Experiment Pot when the three ingredients were wrong.
    mystery_stew: "A chunky clay STEW POT, glazed brown with a chipped rim, brimming with a thick murky green-brown stew, odd chunks of vegetable and a single fish tail poking out of it, one fat bubble bursting on the surface and a curl of steam rising",
    delve_second_descent:"A heavy antique BRASS KEY, warm golden metal with dark tarnish in the crevices, its bow a circle of four interlocking rings and its bit cut with four distinct wards, bright cyan light burning in the cuts and along the shaft, strong highlights down one edge, older than any lock still standing",
};

const argv = process.argv.slice(2);
// Drops flag VALUES as well as flags. Without the second clause "--quality medium" left "medium" behind as an
// id to generate, and the run politely reported "skip medium — no subject written" rather than the flag
// silently eating the real argument, which is the version of this bug that wastes a generation.
const only = argv.filter((a, i) => !a.startsWith("--") && !(i > 0 && argv[i - 1] === "--quality"));
// Every consumable so far was drawn at "low" and they hold up at 256px, so that stays the default — passing
// --quality medium is for the handful of pieces where the extra facet detail is the point.
const qAt = argv.indexOf("--quality");
// Medium by default now: on the house model it costs less than gpt-image-1's low did. NEVER high.
const QUALITY = qAt > -1 && argv[qAt + 1] === "low" ? "low" : "medium";
const rows = await sql`SELECT consumable_id FROM mkt_consumable_sprite`;
const have = new Set(rows.map((r) => r.consumable_id));
const todo = (only.length ? only : Object.keys(SUBJECTS)).filter((id) => only.length || !have.has(id));
// Three a run, at most.
if (todo.length > 3) {
    console.log(`${todo.length} to draw; this draws at most 3 a run. Name up to three: ${todo.join(" ")}`);
    process.exit(1);
}

console.log(`Generating ${todo.length} consumable sprite(s)…`);
const shrink = (buf) => sharp(buf).resize(256, 256, { fit: "contain", background: { r: 0, g: 0, b: 0, alpha: 0 } })
    .png({ compressionLevel: 9 }).toBuffer();

for (const id of todo) {
    const subject = SUBJECTS[id];
    if (!subject) { console.log(`  skip ${id} — no subject written`); continue; }
    const resp = await fetch("https://api.openai.com/v1/images/generations", {
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: `Bearer ${OPENAI_KEY}` },
        body: JSON.stringify({ model: IMAGE_MODEL, prompt: `${subject}. ${BASE}`, size: "1024x1024", background: "transparent", output_format: "png", quality: QUALITY, n: 1 }),
    });
    if (!resp.ok) { console.log(`  FAILED ${id}: ${resp.status} ${(await resp.text()).slice(0, 140)}`); continue; }
    const b64 = (await resp.json())?.data?.[0]?.b64_json;
    if (!b64) { console.log(`  FAILED ${id}: no image`); continue; }
    const png = await shrink(Buffer.from(b64, "base64"));
    const blob = await put(`marketplace/consumables/${id}-${Date.now()}.png`, png, {
        access: "public", token: BLOB_TOKEN, contentType: "image/png",
    });
    await sql`INSERT INTO mkt_consumable_sprite (consumable_id, url) VALUES (${id}, ${blob.url})
              ON CONFLICT (consumable_id) DO UPDATE SET url = EXCLUDED.url`;
    console.log(`  ✓ ${id}`);
}
console.log("done");
