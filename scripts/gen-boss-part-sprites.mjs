// Sprites for the boss's weak points and relic shards (boss-parts.js). Drawn once into public/images/boss.
//
// Shown at ~36px on the target cards, so each is ONE object with a loud silhouette, and they read as parts OF a
// monster — not as items you could own, which is why none of the card-item claws and scales were borrowed.
//
// Usage: node scripts/gen-boss-part-sprites.mjs [file …]   (no args = whatever is missing; at most 3 a run)
import fs from "node:fs";
import { register } from "node:module";
import sharp from "sharp";
import "./lib/ai-trace.mjs";

register("./lib/app-loader.mjs", import.meta.url);
const { IMAGE_MODEL } = await import("@/lib/marketplace/image-model.js");

const props = fs.readFileSync("C:/Users/Luke/Projects/accounting_app/local.properties", "utf8");
const key = props.match(/OPENAI_API_KEY=(.+)/)?.[1]?.trim();
if (!key) throw new Error("no OPENAI_API_KEY");

const BASE =
    "cel-shaded cartoon game asset, bold clean dark ink contours and rich saturated color, mobile RPG art style, "
    + "ONE single object, centered, shown ENTIRELY within the frame with generous empty margin on all four sides, "
    + "nothing cropped or touching any edge, three-quarter view, "
    + "fully TRANSPARENT background — no ground, no scene, no shadow, no text, no border, no sticker edge.";

const ASSETS = [
    { file: "part-head.png", prompt: `The HEAD of a fearsome monster seen alone — a horned, scaled beast skull-head with two glowing angry eyes and bared fangs, a red target crosshair faintly painted on its brow. ${BASE}` },
    { file: "part-hide.png", prompt: `A curved slab of thick monster HIDE — overlapping dark armoured scales on leathery skin, one scale cracked open showing a glowing weak spot underneath. ${BASE}` },
    { file: "part-legs.png", prompt: `One massive clawed monster LEG — a thick scaled limb ending in a huge three-toed foot with curved black talons, braced as if stomping. ${BASE}` },
    { file: "relic-shard.png", prompt: `A jagged SHARD of a fallen monster — a dark fang-like crystal fragment with a deep crimson glow burning inside it, a thin crack of light running down its length, a few tiny embers drifting off it. ${BASE}` },
];

const OUT = "public/images/boss";
fs.mkdirSync(OUT, { recursive: true });
const only = process.argv.slice(2);
const todo = ASSETS.filter((a) => (only.length ? only.includes(a.file) : !fs.existsSync(`${OUT}/${a.file}`)));
if (todo.length > 3) {
    console.log(`${todo.length} to draw; at most 3 a run. Name them: ${todo.map((a) => a.file).join(" ")}`);
    process.exit(1);
}
for (const a of todo) {
    const resp = await fetch("https://api.openai.com/v1/images/generations", {
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: `Bearer ${key}` },
        body: JSON.stringify({ model: IMAGE_MODEL, prompt: a.prompt, size: "1024x1024", background: "transparent", output_format: "png", quality: "medium", n: 1 }),
    });
    if (!resp.ok) { console.log(`FAILED ${a.file}: ${resp.status} ${(await resp.text()).slice(0, 160)}`); continue; }
    const b64 = (await resp.json())?.data?.[0]?.b64_json;
    if (!b64) { console.log(`FAILED ${a.file}: no image`); continue; }
    const png = await sharp(Buffer.from(b64, "base64")).resize(256, 256, { fit: "contain", background: { r: 0, g: 0, b: 0, alpha: 0 } }).png({ compressionLevel: 9 }).toBuffer();
    fs.writeFileSync(`${OUT}/${a.file}`, png);
    console.log(`wrote ${OUT}/${a.file}`);
}
