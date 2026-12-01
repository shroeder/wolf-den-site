import "server-only";

import { db } from "@/lib/db";
import { GLINT_DECOS, HALLOWEEN_DECOS, decorationById } from "@/lib/marketplace/decorations.js";
import { HALLOWEEN_PUBLIC } from "@/lib/marketplace/halloween.js";
import { grantDecoration } from "@/lib/marketplace/farm-decorations.js";
import { trackActivity } from "@/lib/marketplace/activity.js";
import { awardXp } from "@/lib/marketplace/xp.js";
import { addChests, CHEST_TIERS } from "@/lib/marketplace/chests.js";
import { getChestArt } from "@/lib/marketplace/chest-art.js";
import { checkGlimmerBadges } from "@/lib/marketplace/town-badges.js";

// ── THE HIDDEN SHINY GLINT ───────────────────────────────────────────────────────────────────────────────────
// A rare sparkle that drifts through the Town background 0-2× a day. It's barely visible (tiny + faint, tucked up
// in the sky/rooftops), lingers a few hours, and the FIRST member to spot and tap it claims a source-exclusive
// decoration. Shared: one winner, then it vanishes for everyone. Pure "were you paying attention?" delight.

// Where a glimmer can appear: the roofline of each town landmark (x matches TOWN_BUILDINGS, y is just above the
// building so it catches the light on the roof/eaves). Keep these in step with TOWN_BUILDINGS if the street
// layout changes, or glimmers will start floating beside buildings instead of on them.
const SHINY_SPOTS = [
    { x: 4, y: 40, at: "the Tavern roof" },
    { x: 15, y: 38, at: "the Boss Arena banner" },
    { x: 26, y: 36, at: "the Forge chimney" },
    { x: 37, y: 37, at: "the Auction House gable" },
    { x: 48, y: 39, at: "the General Store awning" },
    { x: 59, y: 38, at: "the Docks mast" },
    { x: 70, y: 40, at: "the Farm silo" },
    { x: 81, y: 37, at: "the Vault gable" },
    { x: 92, y: 39, at: "the Festival Stage rigging" },
];

// The glimmer appears at most twice a day, lasts 3 hours, and exactly ONE person in the whole Den can ever claim
// each one. A decoration alone was too thin a prize for that — especially for a member who doesn't care about
// farming — so it also pays gold, XP and a chest.
const SHINY_GOLD = 750;
const SHINY_XP = 500;
const SHINY_CHEST = "gold";

// ── A DECORATION, OR THE CONSOLATION HAUL ────────────────────────────────────────────────────────────────────
// Luke: "you farm the glimmer, right? And you're hoping to get some of these rare items, but sometimes you just
// get like a couple mythic chests and some gold instead." So a claim is a roll: most of the time a decoration
// you do NOT own yet (guaranteed new — never a duplicate), otherwise a haul that is good in its own right.
// Owning every decoration that has art means always the haul.
const SHINY_DECO_CHANCE = 0.6;
const SHINY_HAUL_CHESTS = { mythic: 2 };
const SHINY_HAUL_GOLD = 1500;

// ── TUNED TO THE CRON THAT ACTUALLY RUNS ─────────────────────────────────────────────────────────────────────
// In thirteen days this spawned nine times and was claimed ONCE — by the account that shipped it, forty-three
// minutes after the first one appeared. Eight of nine faded untouched and no member has ever seen one. Three
// reasons, and none of them was "nobody was paying attention":
//
//   THE ODDS WERE WRITTEN FOR A CRON THAT DOES NOT EXIST. 0.02 was "per 15-min tick (~1/day)", but
//   `/api/jobs/town-hours` is scheduled `0,30 * * * *` — every THIRTY minutes, 48 ticks a day, so the real
//   rate was 0.96/day against an intended ~2. Measured over the live table: 0.82/day. The constant now matches
//   the schedule that exists rather than the one the comment imagined; if the cron cadence ever changes, this
//   number has to change with it.
//
//   THE DAILY CAP COUNTED MORE THAN A DAY. See the window in maybeSpawnShiny.
//
//   THREE HOURS IS NOT LONG ENOUGH at one glint a day. It has to overlap with somebody actually standing in
//   the plaza, and the plaza is not busy at 4am. Six hours roughly doubles the chance that the window and a
//   member coincide without making the glint any easier to SEE, which is the part that should stay hard.
const SHINY_MAX_PER_DAY = 2;
const SHINY_TTL_HOURS = 6;           // an unclaimed glint fades after a few hours
const SHINY_SPAWN_CHANCE = 0.04;     // per 30-min cron tick (~2/day avg, capped at SHINY_MAX_PER_DAY)

// The current live (unclaimed, unexpired) glint, or null. Shape is town-state friendly. x/y are % positions;
// y is kept high so it hides among the rooftops/sky. No reward info leaks — that's rolled at claim time.
// ── WHAT THE GLINT CAN BE ────────────────────────────────────────────────────────────────────────────────
// ⚠️ ONE LIST, READ TWICE. The "which of these do they already hold" query and the pick BOTH read this — with
// two expressions the seasonal ones could be excluded from the held-check and then picked anyway, handing a
// member a duplicate of something they own and calling it a find.
const GLINT_POOL = HALLOWEEN_PUBLIC ? [...GLINT_DECOS, ...HALLOWEEN_DECOS] : GLINT_DECOS;

export async function getActiveShiny() {
    const row = await db.queryOne(
        `SELECT id, x, y FROM mkt_town_shiny WHERE claimed_by IS NULL AND expires_at > NOW() ORDER BY spawned_at DESC LIMIT 1`
    ).catch(() => null);
    return row ? { id: Number(row.id), x: Number(row.x), y: Number(row.y) } : null;
}

// Cron: maybe spawn a glint. At most one live at a time, at most SHINY_MAX_PER_DAY per day, small per-tick chance.
export async function maybeSpawnShiny() {
    const [live, todayRow] = await Promise.all([
        db.queryOne(`SELECT id FROM mkt_town_shiny WHERE claimed_by IS NULL AND expires_at > NOW() LIMIT 1`).catch(() => null),
        // "TODAY" IN CHICAGO, AS AN INSTANT. `spawned_at > (NOW() AT TIME ZONE 'America/Chicago')::date`
        // compared a timestamptz against a bare date, so Postgres widened the date to midnight in the SERVER's
        // zone — UTC — which is 7pm the previous evening in Chicago. The cap was counting a 29-hour window and
        // suppressing the next day's first glints on the strength of last night's. Converting back through the
        // zone gives the actual Chicago midnight.
        db.queryOne(
            `SELECT COUNT(*)::int AS n FROM mkt_town_shiny
              WHERE spawned_at >= ((NOW() AT TIME ZONE 'America/Chicago')::date::timestamp AT TIME ZONE 'America/Chicago')`
        ).catch(() => ({ n: 0 })),
    ]);
    if (live) return { skipped: "already_live" };
    if ((todayRow?.n || 0) >= SHINY_MAX_PER_DAY) return { skipped: "daily_cap" };
    if (Math.random() >= SHINY_SPAWN_CHANCE) return { skipped: "no_roll" };
    // Perch it on an actual LANDMARK rather than a random patch of sky — a glimmer on the Forge roof or the
    // Vault's gable reads as something hidden in the town you have to go and find. Purely random coordinates
    // left it floating in empty blue, which looked like a UI artefact instead of a secret.
    const spot = SHINY_SPOTS[Math.floor(Math.random() * SHINY_SPOTS.length)];
    const x = Math.round((spot.x + (Math.random() * 4 - 2)) * 10) / 10;  // ±2% jitter so it isn't pixel-identical
    const y = Math.round((spot.y + (Math.random() * 4 - 2)) * 10) / 10;
    const row = await db.queryOne(
        `INSERT INTO mkt_town_shiny (x, y, expires_at) VALUES ($1, $2, NOW() + ($3 || ' hours')::interval) RETURNING id`,
        [x, y, String(SHINY_TTL_HOURS)]
    ).catch(() => null);
    return { spawned: Boolean(row), id: row ? Number(row.id) : null };
}

// Claim the glint — atomic first-tap-wins. Grants a random source-exclusive "glint" decoration to the winner.
export async function claimShiny(buyerId, shinyId) {
    if (!buyerId) return { ok: false, error: "not_signed_in" };
    // ── A COLLECTIBLE SHOULD TRY TO GIVE YOU ONE YOU HAVEN'T GOT ─────────────────────────────────────────
    // The draw was uniform over all eight with no regard for what you already own, so the rarest thing a
    // member can do in a day could hand back a duplicate — and duplicates just increment a quantity on a
    // decoration you can only place once.
    //
    // Kaishiern: "The glimmer has given me only wishing stars for the last four times I've found it. Is it
    // broken or am I just really unlucky all of a sudden?" Checked against every glint ever claimed: twelve
    // draws, five of them the Wishing Star, three of the eight never seen. That is a 1.5% run rather than a
    // fault — he was unlucky — but the shape of the draw is what let a 1.5% run cost him four prizes instead
    // of one.
    //
    // So it prefers what you do not own, exactly as a chest does, and falls back to the full pool only when
    // you hold all eight — at which point a duplicate is the honest answer.
    // Only decorations that already have a sprite can be handed out — a new one goes live when its art lands,
    // never as a bare emoji on the prize card.
    const [ownedRows, artRows] = await Promise.all([
        db.query(
            `SELECT deco_id FROM mkt_deco_owned WHERE buyer_id = $1 AND deco_id = ANY($2::text[]) AND qty > 0`,
            [buyerId, GLINT_POOL],
        ).catch(() => []),
        db.query(`SELECT deco_id FROM mkt_deco_sprite WHERE deco_id = ANY($1::text[])`, [GLINT_POOL]).catch(() => []),
    ]);
    const held = new Set((ownedRows || []).map((r) => r.deco_id));
    const drawn = new Set((artRows || []).map((r) => r.deco_id));
    const fresh = GLINT_POOL.filter((id) => drawn.has(id) && !held.has(id));
    const reward = fresh.length && Math.random() < SHINY_DECO_CHANCE
        ? fresh[Math.floor(Math.random() * fresh.length)]
        : null; // null = the haul
    const claimed = await db.queryOne(
        `UPDATE mkt_town_shiny SET claimed_by = $1, claimed_at = NOW(), reward_deco = $2
          WHERE id = $3 AND claimed_by IS NULL AND expires_at > NOW() RETURNING id`,
        [buyerId, reward, shinyId]
    ).catch(() => null);
    if (!claimed) return { ok: false, error: "gone" }; // someone else got it (or it faded)
    if (!reward) {
        const gold = SHINY_HAUL_GOLD;
        await awardXp(buyerId, "shiny_claim", { points: SHINY_XP, gold }).catch(() => {});
        await addChests(buyerId, SHINY_HAUL_CHESTS, { source: "shiny_glint" }).catch(() => {});
        await trackActivity(buyerId, "shiny_claim", { decoId: null, gold, xp: SHINY_XP, chests: SHINY_HAUL_CHESTS }).catch(() => {});
        await checkGlimmerBadges(buyerId).catch(() => {});
        const art = await getChestArt().catch(() => ({}));
        const [[tier, count]] = Object.entries(SHINY_HAUL_CHESTS);
        return { ok: true, deco: null, haul: { tier, count, label: CHEST_TIERS[tier]?.label || "Chest", sprite: art?.[tier] || null },
            gold, xp: SHINY_XP, chest: null };
    }
    await grantDecoration(buyerId, reward, 1, "glint").catch(() => {});
    // Spotting it is the rarest thing a member can do in a day, so it pays like it: gold, XP and a Gold Chest on
    // top of the source-exclusive decoration. awardXp handles the gold so the coin ledger stays consistent.
    await awardXp(buyerId, "shiny_claim", { points: SHINY_XP, gold: SHINY_GOLD }).catch(() => {});
    await addChests(buyerId, { [SHINY_CHEST]: 1 }, { source: "shiny_glint" }).catch(() => {});
    await trackActivity(buyerId, "shiny_claim", { decoId: reward, gold: SHINY_GOLD, xp: SHINY_XP }).catch(() => {});
    await checkGlimmerBadges(buyerId).catch(() => {});
    const d = decorationById(reward);
    // ── ⚠️ THE PRIZE CARD HAS TO SHOW THE THING YOU GET ─────────────────────────────────────────────
    // Kaishiern: "I clicked on the glimmer this morning and it said it gave me an Aura Orb which looked
    // like a purple/pink crystal ball. The Aurora Orb is a circle with blue and green swirls."
    //
    // Both of those are the same decoration. The card was drawing the EMOJI — for this one 🔮, which the
    // phone renders as a purple-pink crystal ball — while the farm draws the painted sprite, which is the
    // blue-and-green aurora he already owned. So the reward screen advertised an object that does not
    // exist and the thing that arrived looked like something else. Every one of these has real art; see
    // no-emoji-in-ui, which this card predates.
    const sprite = d
        ? (await db.queryOne(`SELECT url FROM mkt_deco_sprite WHERE deco_id = $1`, [d.id]).catch(() => null))?.url || null
        : null;
    return {
        ok: true,
        deco: d ? { id: d.id, name: d.name, emoji: d.emoji, sprite, rarity: d.rarity, buff: d.buff } : { id: reward },
        gold: SHINY_GOLD, xp: SHINY_XP, chest: SHINY_CHEST,
    };
}
