"use client";

import Link from "next/link";
import { PERK_SYSTEM } from "@/lib/marketplace/acts.js";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import * as Gi from "react-icons/gi";

import ArenaClient from "@/components/ArenaClient";
import GourdfatherStall from "@/components/GourdfatherStall";
import { knockHaptic, knockSound, snatcherDropSound, snatcherHaptic, snatcherSound, stopTownAudio } from "@/components/town/town-audio.js";
import TavernInterior from "@/components/TavernInterior";
import SceneMusic from "@/components/SceneMusic";
import QuestDialogue from "@/components/town/QuestDialogue";
import CoinCta from "@/components/CoinCta";
import { bandLeftPct, bandPct, gradeKeyForDist } from "@/lib/marketplace/timing.js";
import { STAT_META, statParts, describeSea, describeFarm } from "@/lib/marketplace/items.js";
import { useVisiblePoll } from "@/lib/use-visible-poll.js";
import NoticeBody from "@/components/NoticeBody";
import Coin from "@/components/Coin";
import TownCommissions from "@/components/TownCommissions";
import Glyph from "@/components/Glyph";

// ── THE WOLF DEN TOWN — side-scrolling social plaza ───────────────────────────────────────────────────────
// A wide cobblestone street you scroll along (camera follows your hero sprite). Other recently-active members
// walk it too, as their own hero sprites, with a live status. Buildings line the street and fast-travel into
// each system. A roster overlay lets you see who's doing what without walking. Movement is smooth via CSS
// transitions (poll + tween — no canvas / websockets). Positions are % of the WIDE world; y is a ground band.

// ── HOW WIDE THE STREET IS ───────────────────────────────────────────────────────────────────────────────────
// This was a FIXED 2900px, chosen when there were nine buildings. spaceOut() spreads however many buildings you
// can see evenly across 4..92% of it, so every new one made the street tighter rather than longer: at nine the
// gap was 284px, comfortably clear of the 244px a sprite can occupy, but by fourteen (the Kitchen, Dungeons,
// the Arena and the Market all arrived since) it was 182px and the buildings were overlapping each other.
//
// So the width is DERIVED now: hold the per-building gap at the density that was proven to work and let the
// street grow instead. PER_SLOT is the whole design decision; at nine buildings this returns 2905px, i.e. the
// street nobody complained about, which is the check that the arithmetic is right.
const WORLD_MIN = 2900;
const PER_SLOT = 284;      // px between neighbours — the nine-building spacing, kept as buildings are added
// ⚠️ A MIRROR OF worldWidthFor IN town.js, AND IT IS A FALLBACK ONLY. The street's width now travels in the
// payload as `worldW`, because this copy is what squashed the town: it still held the OLD "spread the objects
// across 4..92%" rule (`SPREAD = 88`) long after town.js replaced it with constant spacing plus a real margin
// at each end. The two formulas disagreed by a third.
//
// It cannot be imported — town.js is "server-only" — so if PER_SLOT or the margin ever moves, it moves in BOTH
// files or this one silently compresses the street again the first time a payload arrives without worldW.
const EDGE_MARGIN = Math.round(PER_SLOT * 1.5);
const worldWidthFor = (slots) => Math.max(WORLD_MIN, PER_SLOT * Math.max(0, slots - 1) + EDGE_MARGIN * 2);
const GROUND = 72;      // % from top where building BASES sit (avatars walk in front, lower/foreground)
const spriteTransform = (flip, facing) => ((Boolean(flip) !== (facing === -1)) ? "scaleX(-1)" : "none");
const dist = (a, b) => Math.hypot(a.x - b.x, a.y - b.y);
const clamp = (v, lo, hi) => Math.max(lo, Math.min(hi, v));
// Mirror-tiled parallax rows: enough tiles to always span the full WORLD_W (2200px) even when the scene is short
// (tiles are sized by height, so a small phone viewport → narrow tiles → need more of them). Over-tiling is free —
// extras just overflow the world and are clipped by the scene.
const TILES = (n) => Array.from({ length: n }, (_, i) => i);
// Which town-art sprite each raid kind uses (falls back to the event emoji until the art is generated).
// ⚠️ ONLY THE BOSS RAIDS AND THE TWO OLDEST SKIRMISHES ARE IN HERE, and that is not an oversight — a
// skirmish draws its foes from the faction roster (foe_<art>_<role>) and only a BOSS has one portrait for
// the whole raid. frost_pack, drowned_crew, hollow_court and the two Hallowe'en skirmishes are all absent
// for the same reason.
const EVENT_ART = { bandit_raid: "bandit", goblin_swarm: "goblin", treasure_golem: "golem", the_thresher: "thresher" };
const CAT_LABEL = { civic: "🏛️ Civic", building: "🏚️ Buildings", service: "🧭 Services", unlock: "🌟 New buildings" };
// Pretty relative timestamp for the plaza chat log ("just now", "5m", "3h", then a date).
const relTime = (iso) => {
    const t = new Date(iso).getTime();
    if (!t) return "";
    const s = Math.max(0, Math.floor((Date.now() - t) / 1000));
    if (s < 45) return "just now";
    if (s < 3600) return `${Math.floor(s / 60)}m`;
    if (s < 86400) return `${Math.floor(s / 3600)}h`;
    if (s < 604800) return `${Math.floor(s / 86400)}d`;
    return new Date(t).toLocaleDateString(undefined, { month: "short", day: "numeric" });
};
// Town Development projects → their card sprite (replaces the emoji when the art exists). tavern reuses the
// plaza tavern building sprite; vault/festival reuse the same art that becomes their unlocked plaza building.
const PROJECT_ART = { prosperity: "prosperity", depth: "townscape", tavern: "tavern", market: "trading_post", garrison: "garrison", vault: "vault", festival: "festival" };
// A message that's just emoji (a reaction/emote) pops as a floating emote instead of a text bubble.
const isEmoteMsg = (s) => Boolean(s && [...s.trim()].length <= 4 && !/[a-z0-9]/i.test(s) && /\p{Extended_Pictographic}/u.test(s));
// Compact "time left" for the hangout buff pill (e.g. 5400 → "1h 30m", 240 → "4m").
const fmtLeft = (secs) => { const s = Math.max(0, Math.round(secs || 0)); const h = Math.floor(s / 3600); const m = Math.floor((s % 3600) / 60); return h ? `${h}h ${m}m` : `${Math.max(1, m)}m`; };

// Rarity colors/labels for the gear-gamble reveal (Tier 1-4 = common/rare/epic/legendary).
const RARITY_META = {
    common: { label: "Common", color: "#c2c9d4", glow: "rgba(194,201,212,0.65)", stars: 1 },
    rare: { label: "Rare", color: "#4aa3ff", glow: "rgba(74,163,255,0.8)", stars: 2 },
    epic: { label: "Epic", color: "#b878ff", glow: "rgba(184,120,255,0.85)", stars: 3 },
    legendary: { label: "Legendary", color: "#ffcf3a", glow: "rgba(255,207,58,0.92)", stars: 4 },
};

// The item's real stat block for a reveal — combat stats as chips, its signature ability, elemental affinity,
// and any spin-off (sea/farm) affinities. So the win shows exactly what you got, not just a name.
export function RevealStats({ item }) {
    if (!item) return null;
    const stats = Object.entries(item.stats || {}).filter(([k]) => STAT_META[k]);
    const els = item.elements || [];
    const sea = item.sea ? describeSea(item.sea) : "";
    const farm = item.farm ? describeFarm(item.farm) : "";
    return (
        <div className="tw-reveal-stats">
            {stats.length ? (
                <div className="tw-reveal-chips">
                    {stats.map(([k, v]) => {
                        const p = statParts(k, v);
                        return <span key={k} className={`tw-reveal-chip${p.intrinsic ? " is-own" : ""}`} title={p.desc}>{p.icon} {p.value} {p.label}</span>;
                    })}
                </div>
            ) : null}
            {els.length ? (
                <div className="tw-reveal-els">
                    {els.map((e) => <span key={e.key} className="tw-reveal-el" style={{ color: e.color, borderColor: e.color }}>{e.emoji} {e.label}</span>)}
                </div>
            ) : null}
            {item.signature ? <div className="tw-reveal-sig">★ {item.signature.label} — {item.signature.desc}</div> : null}
            {sea ? <div className="tw-reveal-aff">⚓ {sea}</div> : null}
            {farm ? <div className="tw-reveal-aff">🌱 {farm}</div> : null}
            {item.chargeReward ? <div className="tw-reveal-sig" style={{ color: "#ffd75e" }}>🎁 Real-world reward: {item.chargeReward}</div> : null}
        </div>
    );
}

// Full-screen gear-gamble reveal: a suspenseful dice tumble, then a rarity-colored burst that pops the won
// item in with light, sparks (epic+) and its tier/rarity. This is the dopamine moment.
function GambleReveal({ reveal, diceUrl, onClose }) {
    const rolling = reveal.phase === "rolling";
    const item = reveal.item;
    const rar = RARITY_META[item?.rarity] || RARITY_META.common;
    const legendary = item?.rarity === "legendary";
    const epicPlus = legendary || item?.rarity === "epic";
    const nSparks = legendary ? 20 : 12;
    return (
        <div className="tw-reveal" role="dialog" aria-modal="true" onClick={rolling ? undefined : onClose}>
            {rolling ? (
                <div className="tw-reveal-roll">
                    {diceUrl ? (
                        // eslint-disable-next-line @next/next/no-img-element
                        <img className="tw-reveal-dice" src={diceUrl} alt="" draggable={false} />
                    ) : <span className="tw-reveal-dice tw-reveal-dice-emoji" aria-hidden="true">🎲</span>}
                    <div className="tw-reveal-rolltext">Rolling the bones<span className="tw-reveal-dots"><span>.</span><span>.</span><span>.</span></span></div>
                </div>
            ) : reveal.dupeAll ? (
                <div className="tw-reveal-card" onClick={(e) => e.stopPropagation()} role="presentation">
                    <div className="tw-reveal-rarity">Full collection!</div>
                    <div className="tw-reveal-itemwrap"><span className="tw-reveal-item tw-reveal-item-emoji" aria-hidden="true"><Coin size={40} /></span></div>
                    <div className="tw-reveal-name">You already own every piece</div>
                    <div className="tw-reveal-slot">The merchant hands back {reveal.refund.toLocaleString()} gold.</div>
                    <button type="button" className="tw-reveal-btn" onClick={onClose}>Fair enough</button>
                </div>
            ) : (
                <div className={`tw-reveal-card${legendary ? " is-legendary" : ""}`} style={{ "--rar": rar.color, "--rar-glow": rar.glow }} onClick={(e) => e.stopPropagation()} role="presentation">
                    <div className={`tw-reveal-burst${epicPlus ? " is-big" : ""}`} aria-hidden="true" />
                    {epicPlus ? (
                        <div className="tw-reveal-sparks" aria-hidden="true">
                            {Array.from({ length: nSparks }).map((_, i) => (
                                <span key={i} style={{ "--a": `${(360 / nSparks) * i}deg`, "--dly": `${(i % 5) * 0.05}s` }} />
                            ))}
                        </div>
                    ) : null}
                    <div className="tw-reveal-rarity">{rar.label} <span className="tw-reveal-stars" aria-hidden="true">{"★".repeat(rar.stars)}</span></div>
                    <div className="tw-reveal-itemwrap">
                        {item?.image ? (
                            // eslint-disable-next-line @next/next/no-img-element
                            <img className="tw-reveal-item" src={item.image} alt={item.name} draggable={false} />
                        ) : <span className="tw-reveal-item tw-reveal-item-emoji" aria-hidden="true">🛡️</span>}
                    </div>
                    <div className="tw-reveal-name">{item?.name}</div>
                    <div className="tw-reveal-slot">Tier {item?.tier} · {String(item?.slot || "").replace(/_/g, " ")}{item?.reqLevel ? ` · needs Lv ${item.reqLevel}` : ""}</div>
                    <RevealStats item={item} />
                    <button type="button" className="tw-reveal-btn" onClick={onClose}>Collect it →</button>
                </div>
            )}
        </div>
    );
}

function Avatar({ a, isYou, onTap, raiding }) {
    const dur = clamp((a.moveDist || 0) * 0.05, 0.4, 2.6);
    // The pet drifts around near you on its own little schedule, so it feels alive instead of glued to your side.
    const [petWander, setPetWander] = useState({ x: 0, y: 0 });
    useEffect(() => {
        if (!a.pet) return undefined;
        const tick = () => setPetWander({ x: (Math.random() - 0.5) * 26, y: (Math.random() - 0.5) * 10 });
        const t = setInterval(tick, 1600 + Math.random() * 1400);
        return () => clearInterval(t);
    }, [a.pet]);
    return (
        <div
            className={`tw-av${isYou ? " is-you" : ""}${a.friend ? " is-friend" : ""}${!isYou && a.inTown === false ? " is-around" : ""}`}
            // During a raid, avatars are click-through so the foes behind them are always tappable (your hero
            // stands in front and used to swallow the taps).
            style={{ left: `${a.x}%`, top: `${a.y}%`, zIndex: 300 + Math.round(a.y) + (isYou ? 100 : 0), transition: `left ${dur}s linear, top ${dur}s linear`, pointerEvents: raiding ? "none" : undefined }}
            onClick={onTap && !raiding ? (e) => { e.stopPropagation(); onTap(); } : undefined}
        >
            {a.chat ? (
                isEmoteMsg(a.chat) ? (
                    <div className="tw-emote-pop">{a.chat}</div>
                ) : (
                    <div className="tw-bubble tw-chat">{a.chat}</div>
                )
            ) : a.typing ? (
                <div className="tw-bubble tw-typing-bubble" aria-label="typing"><span /><span /><span /></div>
            ) : (
                <div className="tw-bubble">{a.status || (isYou ? "🐺 you" : "🐺 around town")}</div>
            )}
            <div className={`tw-sprite${a.moving ? " is-walking" : ""}`} style={{ animationDelay: `${((Math.round(a.x || 0) % 24) / 8).toFixed(2)}s` }}>
                {a.pet ? (
                    <span className="tw-pet-wrap" style={{ [a.facing === -1 ? "right" : "left"]: -52, [a.facing === -1 ? "left" : "right"]: "auto", transform: `translate(${petWander.x}px, ${petWander.y}px)` }}>
                        <span className={`tw-pet-bob${a.moving ? " is-walking" : ""}`}>
                            {/* eslint-disable-next-line @next/next/no-img-element */}
                            <img className="tw-pet" src={a.pet} alt="" draggable={false} style={{ transform: spriteTransform(a.petFlip, a.facing) }} />
                        </span>
                    </span>
                ) : null}
                {a.sprite ? (
                    // eslint-disable-next-line @next/next/no-img-element
                    <img src={a.sprite} alt={a.name} draggable={false} style={{ transform: spriteTransform(a.flip, a.facing) }} />
                ) : null}
                {a.wave ? <span className="tw-wave">👋</span> : null}
            </div>
            <div className="tw-name">{isYou ? "You" : a.name}</div>
        </div>
    );
}

// Raid combat HUD: a shared HP bar (top) + a timed-strike meter and abilities (bottom). The marker sweeps; tap
// Strike when it's in the gold zone for a PERFECT slash, or fire the Power Slash on cooldown.
// Corner HUD for a live raid: time left, kills, and your damage. No timing meter — you just tap the foes.
function RaidHUD({ ev, kills, onExpire }) {
    const [left, setLeft] = useState("");
    const firedRef = useRef(false);
    useEffect(() => {
        firedRef.current = false;
        if (!ev?.endsAt) { setLeft(""); return undefined; }
        const tick = () => {
            const ms = new Date(ev.endsAt).getTime() - Date.now();
            if (ms <= 0) { setLeft("wrapping up…"); if (!firedRef.current) { firedRef.current = true; onExpire && onExpire(); } return; }
            const s = Math.floor(ms / 1000);
            setLeft(`${Math.floor(s / 60)}:${String(s % 60).padStart(2, "0")}`);
        };
        tick(); const t = setInterval(tick, 1000); return () => clearInterval(t);
    }, [ev?.endsAt, onExpire]);
    return (
        <div className="tw-raid-hud">
            <div className="tw-raid-hud-title">{ev.emoji} {ev.name}{ev.boss ? "" : ev.wave > 1 ? ` · wave ${ev.wave}` : ""}</div>
            <div className="tw-raid-hud-stats">
                {left ? <span title="Time left">⏱️ {left}</span> : null}
                {ev.boss ? <span title="Boss HP">💥 {ev.hpPct ?? 100}%</span> : <span title="Foes you've bested">☠️ {kills}</span>}
            </div>
        </div>
    );
}

// A duel: animate the back-and-forth exchange (two HP bars, damage ticks), then the win/lose + reward.
// The skirmish timing swing: a marker ping-pongs the banded bar, you tap, and how close to centre you land
// decides the blow. Identical bands to the golem's strike and the Forge anvil, so the skill transfers.
function SwingBar({ foe, onSwing, onCancel }) {
    const [marker, setMarker] = useState(0.5);
    const markerRef = useRef(0.5);
    const firedRef = useRef(false);
    const SWEEP_MS = 950; // a touch faster than the golem — skirmish foes are meant to feel scrappy

    useEffect(() => {
        let raf = 0;
        const t0 = performance.now();
        const loop = (t) => {
            const phase = ((t - t0) % (SWEEP_MS * 2)) / SWEEP_MS;
            const pos = phase <= 1 ? phase : 2 - phase;
            markerRef.current = pos; setMarker(pos);
            raf = requestAnimationFrame(loop);
        };
        raf = requestAnimationFrame(loop);
        return () => cancelAnimationFrame(raf);
    }, []);

    const fire = () => {
        if (firedRef.current) return;
        firedRef.current = true;
        onSwing(Math.abs(markerRef.current - 0.5));
    };

    return (
        <div className="tw-duel" role="presentation" onClick={onCancel}>
            <div className="tw-swing" onClick={(e) => e.stopPropagation()}>
                <div className="tw-swing-title" style={foe?.tint ? { color: foe.tint } : undefined}>
                    ⚔️ {foe?.label || "Time your strike"}
                </div>
                {foe?.hint ? <div className="tw-swing-hint">{foe.hint}</div> : null}
                <div className="tw-strike-bar" aria-hidden="true">
                    <span className="tw-strike-band is-good" />
                    <span className="tw-strike-band is-great" />
                    <span className="tw-strike-band is-perfect" />
                    <span className="tw-strike-marker" style={{ left: `${marker * 100}%` }} />
                </div>
                <button type="button" className="tw-strike-btn" onClick={fire}>Strike!</button>
                <button type="button" className="tw-swing-skip" onClick={onCancel}>Back off</button>
            </div>
        </div>
    );
}

function DuelModal({ duel, youSprite, youFlip, onClose }) {
    const events = duel.events || [];
    const [step, setStep] = useState(0);      // how many events have played
    const [pop, setPop] = useState(null);     // { side, dmg, crit, k }
    const done = step >= events.length;
    // HP after the last-played event (start both at 100).
    const last = step > 0 ? events[step - 1] : null;
    const meHp = last ? last.me : 100;
    const foeHp = last ? last.foe : 100;
    useEffect(() => {
        if (done) return undefined;
        const ev = events[step];
        const t = setTimeout(() => {
            setPop({ side: ev.side, dmg: ev.dmg, crit: ev.crit, k: step });
            setStep((s) => s + 1);
        }, step === 0 ? 350 : 620);
        return () => clearTimeout(t);
    }, [step, done, events]);
    const r = duel.reward || { xp: 0, coin: 0, loot: [] };
    return (
        <div className="tw-duel" role="dialog" aria-label="Duel">
            <div className="tw-duel-card" onClick={(e) => e.stopPropagation()}>
                <div className="tw-duel-title">⚔️ {duel.name}</div>
                {/* Acknowledge the swing — a timing game with no feedback on the timing is just a button. */}
                {duel.gradeLabel ? <div className={`tw-strike-grade is-${duel.grade}`}>{duel.gradeLabel}</div> : null}
                {/* Spoils exhausted for this raid: say so, rather than silently paying zero. */}
                {duel.capped ? <div className="tw-duel-capped">Spoils spent for this raid — kills still count for badges &amp; quests.</div> : null}
                <div className="tw-duel-arena">
                    <div className={`tw-duel-side${pop?.side === "foe" && !done ? " is-hit" : ""}`}>
                        {youSprite ? /* eslint-disable-next-line @next/next/no-img-element */ <img src={youSprite} alt="You" style={{ transform: youFlip ? "scaleX(-1)" : "none" }} /> : <span className="tw-duel-emoji">🐺</span>}
                        <div className="tw-duel-name">You</div>
                        <div className="tw-duel-hp"><span style={{ width: `${meHp}%` }} /></div>
                        {pop?.side === "foe" ? <span key={pop.k} className={`tw-duel-dmg${pop.crit ? " is-crit" : ""}`}>-{pop.dmg}</span> : null}
                    </div>
                    <div className="tw-duel-vs">VS</div>
                    <div className={`tw-duel-side foe${pop?.side === "me" && !done ? " is-hit" : ""}`}>
                        {duel.foeArt ? /* eslint-disable-next-line @next/next/no-img-element */ <img src={duel.foeArt} alt="Foe" /> : <span className="tw-duel-emoji">{duel.foeEmoji}</span>}
                        <div className="tw-duel-name">{duel.foeEmoji} Foe</div>
                        <div className="tw-duel-hp foe"><span style={{ width: `${foeHp}%` }} /></div>
                        {pop?.side === "me" ? <span key={pop.k} className={`tw-duel-dmg${pop.crit ? " is-crit" : ""}`}>-{pop.dmg}</span> : null}
                    </div>
                </div>
                {done ? (
                    <div className="tw-duel-result">
                        <div className={`tw-duel-verdict ${duel.win ? "win" : "lose"}`}>{duel.win ? "🏆 Victory!" : "💥 Driven back!"}</div>
                        <div className="tw-duel-rewards">
                            {r.xp ? <span className="tw-duel-chip xp">+{r.xp} XP</span> : null}
                            {r.coin ? <span className="tw-duel-chip gold">+{r.coin} <Coin /></span> : null}
                            {(r.loot || []).map((l, i) => (
                                <span key={i} className={`tw-duel-chip loot${l.kind === "gear" ? " scrap" : ""}`}>
                                    {l.emoji} {l.label}{l.kind === "gear" ? <em> · scrap</em> : null}
                                </span>
                            ))}
                            {!r.xp && !r.coin && !(r.loot || []).length ? <span className="muted">No spoils this time.</span> : null}
                        </div>
                        <button type="button" className="tw-levelup-btn" onClick={onClose}>{duel.win ? "Huzzah! 🐺" : "Again! ⚔️"}</button>
                    </div>
                ) : (
                    <div className="tw-duel-fighting">⚔️ Locked in battle…</div>
                )}
            </div>
        </div>
    );
}

// BOSS RAID battle — the whole pack rallies on ONE shared boss (like the weekly boss fight). Your hero AUTO-
// attacks while you're here (engaging = being at the fight); everyone who's actively fighting shows as their real
// hero sprite lunging at the boss. Shared HP bar drains for the pack; killing it ends the raid.
// Cooldown is now EARNED, not fixed. These mirror STRIKE_COOLDOWN_MS in town-events.js — the server sends the
// real value back on every strike, so this table is only the optimistic guess used before the reply lands.
// Timing already decided how hard you hit; letting it decide how OFTEN you hit is what makes the bar a rhythm
// you can get better at instead of a damage roll you wait out.
const STRIKE_CD_BY_GRADE = { pixel: 1000, perfect: 1250, great: 1550, good: 1900, miss: 2400 };
const STRIKE_CD_MS = 2400; // worst case, and the pre-first-swing default
// Pure double-tap guard for the raid boss. MUST stay <= the fastest grade cooldown above (and <= the server's
// BOSS_STRIKE_THROTTLE_MS in town-events.js) — anything larger silently eats swings the bar says are ready.
const BOSS_STRIKE_MIN_GAP_MS = 750;

// A FULL ping-pong of the marker. The forge sweeps in 850–1700ms; this used to take 2600, which is why the
// same bands that feel tight at the anvil felt generous here — the bar was simply crawling. It also speeds up
// as the golem weakens, so the fight gets louder as it goes rather than becoming a formality.
const SWEEP_FULL_MS = 1150;   // at full health
const SWEEP_MIN_MS = 700;     // at death's door

function BossRaidModal({ ev, bossArt, you, onStrike, onClose }) {
    const [floats, setFloats] = useState([]); // { id, dmg, crit }
    const [localPct, setLocalPct] = useState(ev.hpPct ?? 100);
    const fidRef = useRef(0);
    const cdRef = useRef(false);
    // Keep the bar in sync with the server (others' hits) but let a local strike drop it instantly.
    useEffect(() => { setLocalPct((p) => Math.min(p, ev.hpPct ?? 100)); }, [ev.hpPct]);
    // ── TIMING STRIKE ────────────────────────────────────────────────────────────────────────────────────────
    // Same feel as the Forge's anvil: a marker sweeps the bar, you tap, and how close to the centre you land
    // decides the multiplier. This replaced a 1.3s auto-attack, which meant a raid was really "leave the tab
    // open and it swings for you" — no skill, and four players alone spiked Vercel to 17x invocations. Standing
    // in the square still does passive damage server-side, so a tap is a burst on top rather than an obligation.
    const [grade, setGrade] = useState(null); // { key, label, dmg } — last swing's result
    const [notice, setNotice] = useState(null); // why a swing didn't land, so a dead tap is never silent
    const [cooling, setCooling] = useState(false); // drives the button's look; the marker never re-renders
    const [combo, setCombo] = useState(0);        // consecutive good-or-better swings
    const [procFx, setProcFx] = useState(null);   // the loud one-off callout when a strike procs
    const markerRef = useRef(0.5);
    const cdUntilRef = useRef(0);
    const swingRef = useRef(false);
    // A full ping-pong is EXACTLY the strike cooldown. They used to be 2300ms and 2600ms — so every swing left
    // 300ms of dead air where the marker kept sweeping and the button did nothing, and the two drifted out of
    // phase, meaning the bar sat somewhere different every time it came back. That mismatch is what read as
    // "the timing is off". Now the button re-arms at the exact moment the marker returns to the left edge.
    const markerElRef = useRef(null);
    const cdElRef = useRef(null);
    // Read inside the animation loop so the tempo tracks the HP bar continuously — no re-render, no restart of
    // the sweep, and therefore no jump in the marker's position when the golem crosses a threshold.
    const hpPctRef = useRef(ev.hpPct ?? 100);
    const cdMsRef = useRef(STRIKE_CD_MS);
    // Mirrored into a ref via an effect rather than assigned during render, so the animation loop can read the
    // current HP every frame without the sweep restarting each time the bar moves.
    useEffect(() => { hpPctRef.current = localPct; }, [localPct]);

    useEffect(() => {
        let raf = 0;
        let last = performance.now();
        let phase = 0; // 0..2, own accumulator so a changing period never teleports the marker
        const loop = (t) => {
            const dt = t - last;
            last = t;
            // Faster as it weakens: full health sweeps in SWEEP_FULL_MS, a sliver in SWEEP_MIN_MS.
            const k = Math.max(0, Math.min(1, hpPctRef.current / 100));
            const full = SWEEP_MIN_MS + (SWEEP_FULL_MS - SWEEP_MIN_MS) * k;
            phase = (phase + (dt / (full / 2))) % 2;
            // Ping-pong 0→1→0 so both edges are reachable and the centre is hit twice a sweep.
            const pos = phase <= 1 ? phase : 2 - phase;
            markerRef.current = pos;
            // Written straight to the DOM rather than through setState. A state update per animation frame
            // re-rendered this whole modal 60x a second, so the marker you SAW lagged behind the markerRef the
            // server is scored against — you were aiming at a stale position and the hit felt like it missed.
            if (markerElRef.current) markerElRef.current.style.left = `${pos * 100}%`;
            // Cooldown sweep on the button, same frame, so "when can I swing again" is visible rather than felt.
            if (cdElRef.current) {
                const left = Math.max(0, cdUntilRef.current - Date.now());
                cdElRef.current.style.transform = `scaleX(${left / (cdMsRef.current || STRIKE_CD_MS)})`;
            }
            raf = requestAnimationFrame(loop);
        };
        raf = requestAnimationFrame(loop);
        return () => cancelAnimationFrame(raf);
    }, []);

    const strike = useCallback(async () => {
        if (cdRef.current || swingRef.current) return;
        swingRef.current = true;
        cdRef.current = true;
        // The marker position is sampled and the swing is JUDGED LOCALLY before anything is awaited, so what you
        // feel is what the bar showed when your finger landed. It used to wait on the round trip before any
        // haptic or grade appeared, which read as input lag on a game that is entirely about timing.
        const dist = Math.abs(markerRef.current - 0.5);
        const localKey = gradeKeyForDist(dist);
        const guessCd = STRIKE_CD_BY_GRADE[localKey] ?? STRIKE_CD_MS;
        cdMsRef.current = guessCd;
        cdUntilRef.current = Date.now() + guessCd;
        let cdTimer = setTimeout(() => { cdRef.current = false; setCooling(false); }, guessCd);
        setCooling(true);
        // Haptics fire NOW, off the local grade, strongest at the top. PIXEL PERFECT previously fell through
        // every branch of this chain and landed on the single weakest buzz — the best hit in the game felt like
        // the worst one.
        try {
            const pattern = localKey === "pixel" ? [30, 30, 30, 30, 60, 40, 110]
                : localKey === "perfect" ? [22, 34, 26, 34, 70]
                    : localKey === "great" ? [16, 30, 40]
                        : localKey === "good" ? [12, 26] : [8];
            navigator.vibrate?.(pattern);
        } catch { /* no haptics here */ }
        const r = await onStrike(dist);
        // The server is the authority on both grade and cooldown; reconcile once its answer lands.
        if (typeof r?.cooldownMs === "number" && r.cooldownMs !== guessCd) {
            clearTimeout(cdTimer);
            const remain = Math.max(0, r.cooldownMs - (guessCd - Math.max(0, cdUntilRef.current - Date.now())));
            cdMsRef.current = r.cooldownMs;
            cdUntilRef.current = Date.now() + remain;
            cdTimer = setTimeout(() => { cdRef.current = false; setCooling(false); }, remain);
        }
        swingRef.current = false;
        if (r?.ok) {
            const id = (fidRef.current += 1);
            setFloats((f) => [...f.slice(-6), { id, dmg: r.damage, crit: r.crit, grade: r.grade }]);
            setTimeout(() => setFloats((f) => f.filter((x) => x.id !== id)), 850);
            setGrade({ key: r.grade, label: r.gradeLabel, dmg: r.damage });
            setTimeout(() => setGrade(null), 1100);
            setCombo(Number(r.combo) || 0);
            if (r.strikeProc) {
                setProcFx({ ...r.strikeProc, k: Date.now() });
                setTimeout(() => setProcFx((p) => (p && p.k === r.strikeProc.k ? null : p)), 1600);
            }
            // The grade buzz already fired locally the instant you tapped. Only a PROC gets a second one — it is
            // the one thing the client cannot know in advance, and it deserves its own flourish.
            if (r.strikeProc) {
                try { navigator.vibrate?.([30, 40, 30, 40, 30, 40, 90]); } catch { /* no haptics here */ }
            }
            if (typeof r.hpPct === "number") setLocalPct(r.hpPct);
        } else {
            // The swing never landed (throttled, boss already dead, request failed). Previously this branch
            // didn't exist: the tap buzzed, started a cooldown, and then nothing appeared and nothing was said.
            // Don't charge a cooldown for a strike that never happened, and always give it a reason.
            clearTimeout(cdTimer);
            cdRef.current = false;
            cdUntilRef.current = 0;
            setCooling(false);
            setNotice(
                r?.error === "too_fast" ? "Easy — wait for the bar to refill"
                    : r?.error === "no_boss" ? "This foe is already down"
                        : "That swing didn't land — try again",
            );
            setTimeout(() => setNotice(null), 1500);
        }
    }, [onStrike]);
    // The fighters ACTUALLY engaged right now (server: struck in the last 90s) + always you.
    const server = ev.bossFighters || [];
    const roster = [{ id: "you", name: "You", sprite: you?.sprite, flip: you?.flip, isYou: true }, ...server.filter((f) => !you || String(f.id) !== String(you.id)).slice(0, 13)];
    return (
        <div className="tw-boss-modal" role="dialog" aria-label="Boss raid">
            <div className="tw-boss-panel" onClick={(e) => e.stopPropagation()}>
                <div className="tw-boss-top">
                    <div className="tw-boss-title">{ev.emoji} {ev.name}</div>
                    <button type="button" className="tw-boss-leave" onClick={onClose} aria-label="Leave the fight">✕ Leave</button>
                </div>
                <div className="tw-boss-stage">
                    {bossArt ? (
                        // eslint-disable-next-line @next/next/no-img-element
                        <img className="tw-boss-big" src={bossArt} alt={ev.name} draggable={false} />
                    ) : <span className="tw-boss-bigemoji">{ev.emoji}</span>}
                    {floats.map((f) => <span key={f.id} className={`tw-boss-dmg${f.crit ? " is-crit" : ""}`} style={{ left: `${28 + (f.id * 23) % 44}%` }}>{f.crit ? "✦" : ""}{f.dmg}</span>)}
                </div>
                {/* The pack — every engaged fighter's hero sprite, lunging at the boss (staggered so it's a swarm). */}
                <div className="tw-boss-fighters">
                    {roster.map((r, i) => (
                        <span key={r.id} className={`tw-boss-hero${r.isYou ? " is-you" : ""}`} title={r.name} style={{ animationDelay: `${(i * 0.17) % 1.3}s` }}>
                            {r.sprite ? /* eslint-disable-next-line @next/next/no-img-element */ <img src={r.sprite} alt="" style={{ transform: r.flip ? "scaleX(-1)" : "none" }} /> : <span className="tw-boss-herofallback">🐺</span>}
                            {r.isYou ? <span className="tw-boss-heroyou">you</span> : null}
                        </span>
                    ))}
                </div>
                <div className="tw-boss-hpwrap">
                    <div className="tw-boss-hpline">Boss HP <b>{Math.max(0, Math.round(localPct))}%</b> · ⚔️ {roster.length} fighting · you dealt {Number(ev.myDamage || 0).toLocaleString()}</div>
                    <div className="tw-boss-hpouter"><span style={{ width: `${Math.max(0, localPct)}%` }} /></div>
                </div>

                {/* The timing strike. Bands mirror the Forge so the skill transfers; the server grades the
                    swing from the distance we report, so this is presentation only. */}
                <div className="tw-strike">
                    <div className={`tw-strike-bar${grade ? " is-hit" : ""}`} aria-hidden="true">
                        <span className="tw-strike-band is-good" />
                        <span className="tw-strike-band is-great" />
                        <span className="tw-strike-band is-perfect" />
                        <span className="tw-strike-zone" style={{ left: "37%" }}>GOOD</span>
                        <span className="tw-strike-zone" style={{ left: "50%" }}>PERFECT</span>
                        <span className="tw-strike-zone" style={{ left: "63%" }}>GOOD</span>
                        <span className="tw-strike-marker" ref={markerElRef} style={{ left: "50%" }} />
                    </div>
                    {/* The button stays PRESSABLE the whole time. It used to just go dead for 2.6 seconds with
                        no indication of when it would come back, which reads as broken rather than as a
                        cooldown. Now a bar drains across it and the marker returns to the edge as it empties,
                        so the rhythm is visible: swing, watch it sweep back, swing again. */}
                    <button
                        type="button"
                        className={`tw-strike-btn${cooling ? " is-cooling" : ""}`}
                        // pointerdown, not click: a click waits for the finger to LIFT, which on a timing game
                        // means the bar has already moved past what you were aiming at.
                        onPointerDown={(e) => { e.preventDefault(); strike(); }}
                    >
                        <span className="tw-strike-cd" ref={cdElRef} aria-hidden="true" />
                        <span className="tw-strike-btn-label">⚔️ Strike</span>
                    </button>
                    {grade ? (
                        <div className={`tw-strike-grade is-${grade.key}`}>{grade.label} · {Number(grade.dmg).toLocaleString()}</div>
                    ) : null}
                    {!grade && notice ? <div className="tw-strike-notice">{notice}</div> : null}
                    {/* THE CHAIN. A run of clean swings is worth more than the same swings scattered — this is
                        the only place that's visible, so it has to read at a glance and climb loudly. */}
                    {combo >= 2 ? (
                        <div className={`tw-combo${combo >= 8 ? " is-hot" : combo >= 5 ? " is-warm" : ""}`} key={combo}>
                            <b>{combo}×</b> CHAIN
                        </div>
                    ) : null}
                </div>

                {procFx ? (
                    <div className="tw-bossproc" key={procFx.k}>
                        <b>{procFx.label}</b>
                        <span>{procFx.tell} ×{procFx.mult}</span>
                    </div>
                ) : null}

                <div className="tw-boss-hint">
                    ⚔️ Time your strike as the marker crosses the middle — the closer to centre, the bigger the hit.
                    {ev.siege ? <> Just standing in the square chips away too{ev.myPassive ? <> (<b>{Number(ev.myPassive).toLocaleString()}</b> so far)</> : null}.</> : null}
                </div>
            </div>
        </div>
    );
}

// ── ⚠️ A BOUNTY WEARS THE SPRITE OF THE PLACE IT SENDS YOU ───────────────────────────────────────────────
// Luke, looking at the board: "Use sprites. We have a rule against this. Fix all of them having these."
//
// They were react-icons glyphs — a flat monochrome ladder, anvil, sailboat and wheat sheaf, in a list whose
// OTHER half (the hunts, directly above) already drew the real painted creature. Two kinds of picture in one
// list is the tell. The rule is [[no-icons-or-glyphs-in-the-game]], and the defence in the old comment here
// ("Game-Icons, not emoji") answered the emoji half of it and not the glyph half.
//
// ⚠️ NO NEW ART WAS DRAWN FOR THIS, AND THAT IS THE POINT RATHER THAN A SAVING. Every bounty is an errand to
// a room that already has a sprite — "Harvest 5 crops on your farm" is the Farm, "Pour 2 smelts" is the Mine
// — so pointing at that room's own drawing is the sanctioned reuse in the rule, and it is more honest than a
// seventeenth bespoke icon would have been. Three of them (the mine's tunnel, seams and furnace) share the
// Mine's sprite because they genuinely share the Mine; these are errands, not destinations, so the
// one-sprite-per-destination rule is not in play.
//
// The two that are not nav destinations take the street's OWN art, which is per-town and already loaded: the
// Tavern the bounty means is the tavern standing in THIS town, and the Well is the centrepiece on this
// street. A seventeen-entry map with a hole in it is the failure mode here, so check-quest-sprites asserts
// every activity in QUEST_POOL resolves.
const QUEST_SPRITE = {
    harvest: "/images/nav/farm.png",
    angler: "/images/nav/fishing.png",
    voyage: "/images/nav/sailing.png",
    slayer: "/images/nav/boss.png",
    smith: "/images/nav/forge.png",
    beastfriend: "/images/nav/pets.png",
    // The mine's three verbs — steps, seams and smelts — are all the Mine.
    delver: "/images/nav/mining.png",
    collier: "/images/nav/mining.png",
    founder: "/images/nav/mining.png",
    delver_deep: "/images/nav/delves.png",
    merchant: "/images/nav/store.png",
    cook: "/images/cooking/dish.png",
    hoarder: "/images/ui/chest.png",
    // Both of these happen in the plaza itself rather than in a room you travel to.
    rally: "/images/nav/boss.png",
    civic: "/images/nav/town.png",
};
// Activity → the key its sprite lives under in the town's own art, for the two that are street furniture
// rather than doors. `centerpiece` is the fountain/well; see the themed() call that draws it.
const QUEST_TOWN_ART = { patron: "tavern", well: "centerpiece" };

// ⚠️ .tw-hunt-art, NOT a class of its own. It is already "the size the bounty icons sit at so the two lists
// stay aligned" — its own comment — and a second 34px rule beside it is the pair that drifts.
const QuestIcon = ({ activity, art }) => {
    const src = QUEST_SPRITE[activity] || art?.[QUEST_TOWN_ART[activity]]?.url || "/images/nav/bounties.png";
    // eslint-disable-next-line @next/next/no-img-element
    return <img className="tw-hunt-art" src={src} alt="" aria-hidden="true" draggable={false} />;
};

// `frozen` is the lab's doing: the plaza polls itself every couple of seconds, so a fixture handed in as
// `initial` is overwritten before anyone can look at it. With it set, the poll never runs and the state stays
// exactly as it was passed. Production never sets it — see /marketplace/town/lab.
const NOOP_POLL = async () => {};

// ── WHERE THE DRESSING STANDS ────────────────────────────────────────────────────────────────────────────────
// Luke: "Let's not have a linear spacing between the decorations. Let's create clusters of them... it literally
// looks like you just took one and put it between each building, which is not what I'm looking for."
//
// He is describing exactly what the first version did. One prop every 3.4% with a jitter table is still a
// PATTERN — jitter only wobbles a grid, it does not remove it, and the eye finds the rhythm immediately.
//
// Real decorating is not spaced at all. It gathers where there is a reason to gather: either side of a door,
// around the thing somebody put out first — and it leaves whole stretches bare, which is what makes the busy
// parts read as busy. So this places GROUPS with themes, and the empty road between them is deliberate.
//
//   PORCH   every building gets its door flanked, because that is where anybody decorates first.
//   YARD    themed scenes pitched in the gaps -- a little graveyard, a harvest corner, a witch's fire, a
//           pumpkin patch, a pile of bones. Each has one big ANCHOR and smaller pieces gathered at its feet.
//
// ⚠️ SEEDED, NOT RANDOM. This module is evaluated on the server for SSR and again in the browser, so a
// Math.random() here would deal a different street on each side and React would throw a hydration mismatch on
// the whole plaza. mulberry32 off a fixed seed gives an irregular layout that is identical in both places.
const hwRng = (seed) => () => {
    seed |= 0; seed = (seed + 0x6D2B79F5) | 0;
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
};

// Ground-standing pieces. `h` is a share of the scene height; `top` is against the buildings' GROUND line, and
// varies a little per piece so a group does not line up along one invisible rule.
const HW_PIECE = {
    pumpkin: { key: "hw_pumpkin", kind: "pumpkin", h: [7, 11], top: [74, 78] },
    stack: { key: "hw_pumpkin_stack", kind: "pumpkin", h: [13, 16], top: [74, 76] },
    lantern: { key: "hw_lantern", kind: "lantern", h: [8, 11], top: [74, 77] },
    candles: { key: "hw_candles", kind: "candles", h: [5, 8], top: [74, 77] },
    cauldron: { key: "hw_cauldron", kind: "cauldron", h: [9, 12], top: [75, 77] },
    grave: { key: "hw_gravestone", kind: "grave", h: [9, 13], top: [74, 77] },
    skeleton: { key: "hw_skeleton", kind: "skeleton", h: [8, 11], top: [75, 78] },
    scarecrow: { key: "hw_scarecrow", kind: "scarecrow", h: [17, 21], top: [74, 76] },
    haybale: { key: "hw_haybale", kind: "haybale", h: [8, 11], top: [75, 78] },
    crow: { key: "hw_crow", kind: "crow", h: [4, 6], top: [63, 70] },
    lamppost: { key: "hw_lamppost", kind: "lamppost", h: [21, 24], top: [74, 76] },
};

// ── THE LEAVES COMING DOWN ───────────────────────────────────────────────────────────────────────────────
// ⚠️ WRITTEN OUT, NOT ROLLED. These are rendered on the server too, so a Math.random() here is a hydration
// mismatch -- the server picks one set of positions, the browser picks another, React throws the whole scene
// away and rebuilds it. Fourteen hand-set leaves cost nothing and are the same on both sides.
//
// x is where it starts, drift is how far it slides while it falls (a leaf does not drop straight), dur is
// how long it takes, and delay is spread across the whole cycle so the air is already full on arrival
// rather than dumping fourteen leaves at once four seconds in. Sizes vary and the small ones are dimmer,
// which is the whole depth cue: a leaf near the camera is big, sharp and fast.
const HW_LEAVES = [
    { x: 4, size: 13, dur: 11, delay: -2, drift: 7, spin: 420, dim: 1 },
    { x: 11, size: 8, dur: 15, delay: -9, drift: -5, spin: -300, dim: 0.62 },
    { x: 19, size: 11, dur: 13, delay: -5, drift: 6, spin: 380, dim: 0.85 },
    { x: 26, size: 7, dur: 17, delay: -13, drift: -4, spin: 260, dim: 0.55 },
    { x: 33, size: 14, dur: 10, delay: -7, drift: 8, spin: -460, dim: 1 },
    { x: 41, size: 9, dur: 16, delay: -1, drift: -6, spin: 320, dim: 0.7 },
    { x: 48, size: 12, dur: 12, delay: -10, drift: 5, spin: -360, dim: 0.9 },
    { x: 55, size: 7, dur: 18, delay: -4, drift: -7, spin: 280, dim: 0.55 },
    { x: 62, size: 13, dur: 11, delay: -14, drift: 6, spin: 440, dim: 1 },
    { x: 69, size: 8, dur: 15, delay: -6, drift: -5, spin: -310, dim: 0.62 },
    { x: 76, size: 11, dur: 13, delay: -11, drift: 7, spin: 400, dim: 0.85 },
    { x: 83, size: 9, dur: 16, delay: -3, drift: -4, spin: -290, dim: 0.7 },
    { x: 90, size: 14, dur: 10, delay: -8, drift: 5, spin: 480, dim: 1 },
    { x: 96, size: 8, dur: 17, delay: -12, drift: -6, spin: 300, dim: 0.62 },
];

// ⚠️ WHICH OF THEM ARE ACTUALLY ALIGHT. A pool of light under a gravestone is a gravestone with a candle in
// it, which is the same mistake as making it flicker -- see the note on the unlit pieces in the stylesheet.
const HW_LIT = new Set(["pumpkin", "lantern", "candles", "cauldron", "lamppost"]);

// Each scene names its anchor first, then what gathers around it. Weights let the common things repeat.
const HW_SCENES = [
    { name: "graveyard", spread: 5.5, parts: ["grave", "grave", "grave", "crow", "candles"] },
    { name: "harvest", spread: 6, parts: ["scarecrow", "haybale", "pumpkin", "pumpkin", "haybale"] },
    { name: "witchfire", spread: 4.5, parts: ["cauldron", "candles", "pumpkin", "candles"] },
    { name: "patch", spread: 5, parts: ["stack", "pumpkin", "pumpkin", "pumpkin", "pumpkin"] },
    { name: "bones", spread: 4.5, parts: ["skeleton", "grave", "candles", "crow"] },
    { name: "lanterns", spread: 4, parts: ["lantern", "lantern", "pumpkin", "candles"] },
];

/**
 * Lay the town out for All Hallows'.
 *
 * Takes the REAL buildings so porches land on real doors — the street's building list is server state and can
 * grow, and a hardcoded copy of their x positions would drift the first time one moved.
 *
 * ⚠️ THE BARE STRETCHES ARE THE FEATURE. The first attempt at this decorated every door AND dropped a scene
 * in every gap, and measuring it found 90 pieces in 4 clusters with a biggest gap of 5.2% — a continuous
 * ribbon of decoration from one end of the street to the other. Dense everywhere is just a different pattern:
 * without empty road there is nothing for a cluster to be denser THAN. So roughly half the doors get dressed,
 * yard scenes are only pitched where nothing else is within 7%, and the walk between them strides 9-20%.
 */
// ⚠️ THE STREET IS NOT EMPTY BETWEEN THE DOORS. The dressing was handed the BUILDINGS and nothing else, so
// as far as it knew the whole space between two shopfronts was free — and it is not: the wolf fountain stands
// in it, and five NPCs stand in it at 9, 31, 42, 53 and 64. A thirty-percent-tall canopy dropped on the
// fountain buries the landmark, the wishing badge over it and the merchant beside it all at once. Luke:
// "a bunch of stuff is overlapping."
//
// Trees need a wide berth because a canopy is far wider than its trunk; a lamp post is a stick and only needs
// enough room not to grow out of somebody's head.
// ⚠️ WRITTEN ONCE. These were five numbers typed into five style attributes and a sixth copy in the dressing,
// and the copy was already wrong: it had 9/31/42/53/64 and the street also has the voting booth, which stands
// at 76 and moves to 89 when somebody is in the stockade. Measured in the browser, that cost a tree at 71.2
// (4.8 from a post) and a lamp at 75.8 (0.2 from one) — the drift the comment below was written to prevent,
// arriving about ten minutes after it was written. BOTH booth positions are reserved: a canopy that is only
// in the way half the time is still in the way.
// ⚠️ 18.6, AND IT WAS 20 UNTIL IT WAS MEASURED. The first placement checked him against his NEIGHBOURS IN
// THIS OBJECT — crier 9, smith 31 — pronounced it the widest gap on the street, and never looked at the
// BUILDINGS. The Auction House stands at 21.6. That is the exact mistake the note above describes from the
// other side: the dressing knew the buildings and not the posts, and this knew the posts and not the
// buildings.
//
// It matters here and not for the others because he is 142px wide against an ordinary NPC's 60. A normal NPC
// standing 1.6% from a shopfront is a shopkeeper standing by his door — the crier is 0.9% from the Boss
// Arena and looks right. At two and a half times the width he stops being beside the building and starts
// sitting ON its sign: the Auction House's name read "...tion House" with him in front of it.
//
// The clearance is sized to the LABEL, not to the building art. 244px of shopfront needs 4% to clear and the
// street has no such gap anywhere except the fountain's; a building NAME is ~80px, so 2.31% is where his body
// stops covering it. 18.6 is the roomiest spot in this stretch at 2.9% from the nearest name and 9.6% from
// the nearest post.
// The Quartermaster's own line, and ONLY his: it was appearing under all seven giver names, which made
// seven characters sound like one person wearing different coats.
const GENERIC_GREETING = "Do the town a service, wolf, and there’s gold in it for you.";
// ── ⚠️ NOBODY STANDS AT A HAND-PICKED PERCENTAGE ANY MORE ────────────────────────────────────────────────
// This WAS the table: { crier: 9, gourdfather: 18.6, smith: 31, auction: 42, merchant: 53, quest: 64,
// booth: 76, boothHeld: 89 } — eight numbers chosen against the old fifteen-building street, while the
// buildings beside them re-spaced themselves for whatever the town actually had. Six collisions across the
// seven towns, including the act board sitting 0.4% from the Mine, which is the one Luke photographed.
//
// The street is laid out in ONE pass on the server now (layOutStreet in town.js) and an NPC takes a slot in
// it exactly like a building does, so there is no number here to get wrong. These are fallbacks only, for a
// payload that predates the change — a stale poll mid-deploy, not a code path anybody lives in.
const NPC_FALLBACK = { crier: 9, gourdfather: 18.6, smith: 31, auctioneer: 42, merchant: 53, questgiver: 64, stockade: 76 };
// Measured rather than guessed, against the real street: WORLD_W is about 4,841px, so one percent is ~48px.
// A canopy at 30-36% of the scene is ~160px across, call it 3.3%; an NPC sprite is 86px, ~1.8%; the fountain
// is the widest thing out there at roughly 4%. Half of each pair summed is 2.6% for an NPC and 3.7% for the
// fountain, so four-something is the point where nothing actually touches. 5.5 was a guess and it was over-
// tight: it cost three of seven bands their tree on a street that had room for them.
// ── WHERE YOU KNOCK ──────────────────────────────────────────────────────────────────────────────────────
// Eighteen doors: every building on the street, plus the four NPCs who are standing out in it. A building's x
// comes from the state (the street spaces itself out for however many you can see), and an NPC's from NPC_X —
// so the pail always lands beside the thing it belongs to, whatever the street did that day.
//
// ⚠️ THE OFFSET IS SMALL, AND IT IS A FIRST CHOICE RATHER THAN A RULE. A building sprite is up to 244px wide
// on a ~2900px street, so ±4.2% is still inside it; 1.5% puts the pail on the near corner of the porch,
// touching the building and clear of its door and its label. Pushed any further out it stops reading as THIS
// house's pail — filmed at 1.9 it had drifted into the gap and read as "a pail by the lamp post".
//
// ⚠️ BUT A FIXED OFFSET PUT SIX OF THE EIGHTEEN UNDER SOMEBODY. Measured on the real street: the Forge's pail
// was 68% behind the Gourdfather, the Mine's 97% behind the Quest Giver, the Dungeons' entirely behind the
// stockade, the Market's 68% behind the voting booth — and the Town Crier's own pail was covering the Town
// Crier. The NPCs stand at hand-picked spots and the buildings space themselves out for however many you can
// see, so the two sets slide past each other every time the street changes and no single number survives it.
// Hence DOOR_OFFSETS: nearest-first, and the first one that clears everything wins. Same shape as the lamp
// placement below, for the same reason and after the same bug.
// How far a pail may sit from its own door, nearest first. The last pair was ±4.4 and that was the ceiling
// on how far anything could get from the Gourdfather — a door whose porch happens to be beside him was
// already at maximum swing and still inside his skirt. Two wider pairs give the crowded end of the street
// somewhere to go; the scoring stops at the nearest offset that fully clears, so nothing else moves.
const DOOR_OFFSETS = [1.5, -1.5, 2.5, -2.5, 3.4, -3.4, 4.4, -4.4, 5.8, -5.8, 7.2, -7.2];
// How far a pail's centre must sit from an NPC's. A pail is 54px wide and an ordinary NPC sprite is 86px, so
// 3.2% of the street keeps them apart.
//
// ⚠️ THE GOURDFATHER NEEDS HIS OWN NUMBER AND IT IS NEARLY DOUBLE. He is drawn at 150px against everybody
// else's 86 — he is the biggest thing on the street on purpose — so the clearance that works for the Town
// Crier left the Forge's pail 58% behind his pumpkin. Measured, not guessed: the first pass used one figure
// for everyone and that was the one door it could not place.
const DOOR_CLEAR = 3.2;
// ⚠️ THE GOURDFATHER NEEDS MORE ROOM THAN ANYBODY, AND IT IS NOT ABOUT HIS WIDTH. He is a pumpkin the size
// of a cart, so a treat pail — which is a small jack-o-lantern — parked anywhere near his base does not read
// as a pail on a doorstep. It reads as a second, tiny pumpkin growing out of him. Luke: "Get rid of the
// pumpkin beneath the pumpkin npc."
//
// 5.4 left the door at x14.2 sitting 4.4 away from him, inside his own skirt. The placement is SCORED rather
// than first-fit, so widening this can only ever move a pail somewhere roomier — never dump it back on the
// default — which is the property that makes raising it safe. See the note in doorPosts.
const DOOR_CLEAR_GOURD = 9.5;
// The four NPC doors, and only these four: the Gourdfather is the one running the night and does not hand out
// sweets to himself, the auctioneer is a Link into the auction house, and the vote booth and the stockade are
// not doors anybody lives behind.
const NPC_DOORS = ["crier", "smith", "merchant", "quest"];

// ── THE CANDY EXPLOSION ──────────────────────────────────────────────────────────────────────────────────
// Luke: "the bowl tap should be a dopamine inducing event. Id expect a noise vibration and vfx, maybe a candy
// explosion."
//
// Sweets come out of the pail on real arcs: each one gets a launch angle, a speed and a spin, and gravity
// does the rest in a CSS keyframe. The numbers are rolled ONCE per knock and handed to the DOM as custom
// properties, which is the whole trick — the animation itself is one keyframe shared by every piece, so a
// burst of eighteen costs the compositor eighteen transforms and nothing else. Rolling them in the keyframe
// is impossible and animating them in JS would be eighteen rAF callbacks competing with the camera.
//
// ⚠️ THE COUNT IS THE PAYOUT, AND THAT IS THE POINT. A door that pays 7 throws more than a door that pays 4,
// so the size of the burst IS the number before you have read it. A fixed burst would be a nice animation
// that tells you nothing; this one is the receipt.
const BURST_MIN = 7;
const BURST_PER_CANDY = 1.6;
const BURST_MAX = 22;
// Three drawings rather than one printed eighteen times -- a twist wrap, a candy corn, a lollipop. At 20px
// the difference between them is barely a shape, and it is exactly enough that a handful reads as a HANDFUL.
const BURST_ART = ["hw_candy", "hw_candy_b", "hw_candy_c"];

// `max` overrides the ceiling for the one payout that is not a doorstep handful: the Snatcher tips a whole
// SACK out, and a sack that throws the same twenty-two pieces as a four-candy porch is the picture telling
// you it was an ordinary night. Nothing else passes it, so the cap still holds everywhere it should.
function rollBurst(candy, chest, max = BURST_MAX) {
    const n = Math.min(max, Math.max(BURST_MIN, Math.round((candy || 1) * BURST_PER_CANDY) + (chest ? 8 : 0)));
    return Array.from({ length: n }, (_, i) => {
        // Fired upward and outward in a fan, never straight down: the pail is on the ground, so the whole
        // spray belongs above it. -150deg..-30deg is that fan, with the edges of it weaker so the shape is a
        // bloom rather than a wall.
        const a = (-150 + Math.random() * 120) * (Math.PI / 180);
        const v = 46 + Math.random() * 62;
        return {
            i,
            art: BURST_ART[i % BURST_ART.length],
            dx: Math.cos(a) * v,
            // The rise is the launch; the fall below it is gravity and is always further, which is what makes
            // an arc look like weight rather than like a firework.
            up: Math.abs(Math.sin(a) * v),
            drop: 70 + Math.random() * 50,
            spin: (Math.random() < 0.5 ? -1 : 1) * (180 + Math.random() * 420),
            size: 13 + Math.random() * 11,
            delay: Math.random() * 0.07,
            dur: 0.72 + Math.random() * 0.4,
        };
    });
}

// ── THE SNATCHER'S LAP ───────────────────────────────────────────────────────────────────────────────────
// What he does once he is out of the pail: a panicked dash up the street, a skid, a longer bolt back the
// other way, then a short one before he gives up and drops the sack. Each leg is a target x RELATIVE to the
// pail he came out of and how long he takes to get there, so he always runs around the porch you tapped
// rather than teleporting to the middle of a street he was never standing in.
//
// ⚠️ THE LEGS ARE NOT EVEN LENGTHS AND THAT IS THE ANIMATION. Three equal dashes read as a loop running;
// long-short-longer with a turn between them reads as something panicking. The turns are where the sprite
// flips, so the uneven timing is also what stops the flip landing on a metronome.
// ⚠️ dx IS A SHARE OF THE STREET AND HAS TO BE READ AS A SHARE OF THE SCREEN. WORLD_W is ~4,841px, so ONE
// PERCENT IS ~48px — and the camera follows your hero, not him. A phone shows 390px of that street, which is
// 8% of the world: the first draft ran him 14%, i.e. nearly TWO SCREENS, so he would have sprinted out of
// frame and the whole thing would have been four seconds of empty cobbles.
//
// ⚠️ THEN THE SECOND DRAFT UNDERSHOT, WHICH IS WORSE, AND ONLY THE FILM SHOWED IT. At 2.6% he covered 125px
// in three quarters of a second — so the sprite bobbed, the legs cycled, and he read as HOVERING rather than
// running, because the distance a thing covers IS the speed the eye measures. These are ~42%, ~62% and ~30%
// of a phone viewport at roughly 240px a second, which is a sprite crossing its own body-length three times
// a second: unmistakably a sprint, and still inside the frame at both ends.
// ⚠️ SO THE LEGS ARE MEASURED IN FRAMES, NOT IN STREET. `dx` here is a share of what the player can SEE —
// 0.42 is "most of the way across their screen" on any device — and runSnatcher converts it to street
// percent against the viewport at the moment he comes out. A fixed street percentage is a share of the
// frame in disguise, and it is only correct at the one width it was tuned on: 3.4% of the street is 42% of
// a 390px phone and 15% of a 1000px desktop, so the same animation that sprints on a phone is a shuffle on
// a laptop, and the dash that carries him off the side of the screen ends with him fading out in the middle
// of the road. Same mistake the Grove made with world units when the camera zoomed.
const SNATCH_JOLT_MS = 190;     // the pail jumps — something in there has realised it is caught
const SNATCH_POP_MS = 430;      // and out he comes, up and forward, landing in front of the porch
const SNATCH_RUN = [
    { dx: 0.42, ms: 620 },
    { dx: -0.62, ms: 880 },
    { dx: 0.30, ms: 460 },
];
const SNATCH_DUMP_MS = 360;     // the sack goes over
// Comfortably more than half a frame, so he is off the edge of the screen before he fades, at every width.
const SNATCH_FLEE = { dx: 0.85, ms: 560 };
// A sweet falls out of the sack this often while he runs. ⚠️ THIS IS THE LINE THAT EXPLAINS THE PAYOUT. A
// skeleton running about is a skeleton running about; a skeleton running about SHEDDING SWEETS is where the
// thousand candy comes from, said without a word of text — and it leaves a trail on the cobbles pointing
// back at the pail, so the whole event is still legible a second after it ends.
const SNATCH_TRAIL_MS = 105;

const TREE_CLEAR = 4.2;
const LAMP_CLEAR = 2.2;
// ── ⚠️ AND A THIRD CLEARANCE, FOR THE THING NOTHING WAS CHECKING: THE SIGNS ───────────────────────────────
// `occupied` is the NPC posts and the fountain. The buildings were never in it, because the dressing is built
// FROM the buildings and deliberately decorates their doors — so "avoid the buildings" would have switched
// the porches off. The consequence nobody had measured: a lamp post lands every 8% of the street whatever is
// already there, and a building NAME sits under every door. Measured in the browser, that had the Tavern's
// name under a lamp post AND a fall tree, the General Store's under a lamp post, and the Kitchen's under a
// tree — four shopfronts you cannot read the name of.
//
// Doors stay decorated; only the two things tall enough to cross a SIGN now keep away from one. A label is
// about 80px (0.83% of the street at ~48px per percent) and a lamp is a stick, so 1.6% is clear with room to
// spare, and a canopy gets the tree's own wider berth.
const SIGN_CLEAR = 1.6;
// A yard scene spreads its pieces over about 2% of road, so half of it is 1%; an NPC is 0.63% wide and the
// Gourdfather is 1.48%. 2.6% keeps the widest of them out of the biggest of us.
const SCENE_CLEAR = 2.6;
// A ghost drifts between the trees, so it keeps off a shopfront where it can — but this is a PREFERENCE, not
// the fix. Measured: the doors are 5.9% apart, so a gap's midpoint is 2.95% from each of them and no spacing
// wide enough to clear a 244px facade exists anywhere on this street except the fountain's. Trying to solve it
// sideways is how the trees went from seven to one. 2.6 nudges a ghost toward a gap and never strands it.
const GHOST_CLEAR = 2.6;
const clearOf = (x, occupied, by) => occupied.every((o) => Math.abs(x - o) > by);

// ⚠️ PAST THE LAST BUILDING, CLAMPED ONTO THE ROAD. A town with few buildings would otherwise put the gate
// in the middle of the street, and a town with many would push it off the end of the world.
export function portalXFor(buildings) {
    const xs = (buildings || []).map((b) => Number(b.x) || 0);
    const last = xs.length ? Math.max(...xs) : 50;
    return Math.round(Math.min(97, Math.max(last + 7, 60)) * 100) / 100;
}

function buildHalloweenDressing(buildings, occupied = []) {
    const rand = hwRng(0x4A5F17);
    // Where the names are. Separate from `occupied` on purpose — the porches are SUPPOSED to land on doors,
    // so this list is only consulted by the two things tall enough to cover a sign. See SIGN_CLEAR.
    const signs = buildings.map((b) => Number(b.x) || 0);
    const pick = (lo, hi) => lo + rand() * (hi - lo);
    const out = [];
    const put = (name, x, hScale) => {
        const piece = HW_PIECE[name];
        if (!piece) return;
        out.push({
            key: piece.key, kind: piece.kind,
            x: Math.round(Math.max(0.5, Math.min(99.5, x)) * 100) / 100,
            top: Math.round(pick(piece.top[0], piece.top[1]) * 10) / 10,
            // ⚠️ THE POOLS MUST NOT ALL BEGIN AT THE SAME HEIGHT. Every lit prop stands on the same ground
            // line, so every pool's TOP landed within ten pixels of its neighbours -- measured, 726 to 736
            // across all fifty-four of them. Fifty-four soft gradients starting on one line still add up to
            // one hard line, and that is the straight edge across the floor, not the undergrowth above it.
            poolDy: Math.round(pick(-1.6, 1.6) * 10) / 10,
            h: Math.round(pick(piece.h[0], piece.h[1]) * (hScale || 1) * 10) / 10,
            flip: rand() < 0.45,
            delay: Math.round(rand() * 400) / 100,
        });
    };

    // ── WHERE A GROUP GOES ───────────────────────────────────────────────────────────────────────────────
    // Doors first, because that is what anybody decorates — but only about half of them, so the street has
    // houses that bothered and houses that did not.
    // ⚠️ THE DENSITY IS SET BY WHAT FITS ON A SCREEN. The camera shows ~16% of the street, so the question is
    // not "how many decorations" but "how many PILES are in shot" -- and the answer has to be about two, or a
    // given view lands in a gap and the town reads as bare even while the numbers look healthy. Nine clusters
    // put roughly one on screen and a shot of the Auction House came back with nothing outside its door.
    // ⚠️ THE PORCH RATE IS SET BY THE BUILDING SPACING, NOT BY TASTE. At 0.55 this dressed about eight of the
    // fifteen doors, and since the buildings sit on an 11% grid every yard slot then fell within the 7%
    // exclusion of a porch — so NO yard scene was ever placed and the whole town came out as pumpkins and
    // lanterns, with not one gravestone, skeleton or cauldron in it. Fewer doors leaves room for the scenes
    // that carry the variety.
    const anchors = [];
    for (const b of buildings) {
        if (rand() < 0.62) anchors.push({ x: Number(b.x) || 0, porch: true });
    }
    // Then yards, pitched only into road that is actually empty. The stride is long and uneven on purpose.
    // ⚠️ AND NOT ON TOP OF A PERSON. A yard scene is five pieces spread over ~2% of road, and it was pitched
    // against the other ANCHORS only — so it never knew the vote booth, the stockade or the Gourdfather were
    // standing there. Measured in the browser: candles and two pumpkins inside the vote booth, a pumpkin and
    // candles inside the stockade, a pumpkin inside the Gourdfather.
    //
    // ⚠️ THE PORCHES ABOVE ARE DELIBERATELY NOT GIVEN THIS RULE. An NPC stands at the door he belongs to —
    // the crier is 0.9% from the Boss Arena — so "keep scenes off the posts" applied to porches would switch
    // off the decoration at exactly the doors anybody is looking at. Only the free-road yards keep clear.
    let walk = 4 + rand() * 5;
    while (walk < 97) {
        if (!anchors.some((a) => Math.abs(a.x - walk) < 4.5) && clearOf(walk, occupied, SCENE_CLEAR)) {
            anchors.push({ x: walk, porch: false });
        }
        walk += 5.5 + rand() * 5;
    }
    anchors.sort((a, b) => a.x - b.x);

    // ── WHAT IS IN IT ────────────────────────────────────────────────────────────────────────────────────
    // Fixed compositions rather than a random slice of a list: a scene needs its anchor and its supporting
    // pieces, and dealing them at random produced six pumpkins and one skeleton across the whole town.
    const YARDS = [
        ["grave", "grave", "grave", "crow", "candles", "pumpkin"],
        ["scarecrow", "haybale", "pumpkin", "pumpkin", "haybale", "candles"],
        ["cauldron", "candles", "pumpkin", "candles", "grave"],
        ["stack", "pumpkin", "pumpkin", "candles", "pumpkin", "lantern"],
        ["skeleton", "grave", "candles", "crow", "pumpkin"],
        ["haybale", "pumpkin", "stack", "crow", "haybale", "candles"],
        ["grave", "skeleton", "crow", "grave", "candles"],
        ["scarecrow", "pumpkin", "candles", "haybale", "pumpkin", "lantern"],
    ];
    const PORCHES = [
        ["lantern", "stack", "pumpkin", "candles", "pumpkin"],
        ["pumpkin", "pumpkin", "lantern", "stack", "candles"],
        ["lantern", "candles", "pumpkin", "pumpkin"],
        ["stack", "lantern", "candles", "pumpkin", "lantern"],
        ["pumpkin", "lantern", "stack", "candles"],
    ];

    anchors.forEach((a, i) => {
        const set = a.porch ? PORCHES[(i + Math.floor(rand() * 2)) % PORCHES.length]
            : YARDS[(i + Math.floor(rand() * 3)) % YARDS.length];
        // The anchor piece sits nearly on the mark and the rest gather tight around it — a dense middle with
        // thin edges, which is what a pile of things somebody set down actually looks like.
        // ⚠️ TIGHTNESS IS MEASURED AGAINST THE SCREEN, NOT THE STREET. The camera shows about 16% of the town
        // at once, so a group spread over 5% of the street covers a THIRD of the view and reads as scattered
        // singles -- which is what it looked like, and is the very thing this was meant to stop. A pile has
        // to sit inside roughly 2% of the street to look like one pile on screen.
        set.forEach((part, k) => {
            const lean = k === 0 ? (rand() - 0.5) * 0.5 : (rand() - 0.5) * (a.porch ? 2.1 : 1.9);
            // Porch pieces skew to one side of the door rather than straddling it evenly.
            // ⚠️ FAR ENOUGH OUT TO CLEAR THE BUILDING. Props sit at z-index 50 and buildings at 100+, so a porch
            // piece tucked within a percent or so of the door is simply BEHIND the shopfront — and the only
            // ones left visible are the strays at the edge of the pile, which is exactly the "decorations
            // hanging out by themselves" Luke saw. Pushed clear of the footprint, the whole group reads.
            const side = a.porch && k > 0 ? (rand() < 0.68 ? 1 : -1) * pick(1.9, 2.7) : 0;
            put(part, a.x + lean + side, k === 0 ? 1 : pick(0.8, 1));
        });
    });

    // ── THE SHRUB LINE ───────────────────────────────────────────────────────────────────────────────────
    // ⚠️ THE ONE JOB IS BREAKING A STRAIGHT EDGE, AND TWO TONAL ATTEMPTS FAILED AT IT FIRST. A gradient
    // across the seam softened the contrast and left the edge; a mask fading .tw-fg out moved the sharpest
    // step from y=685 to y=730 and left its magnitude alone at about -9.5. Measured both times. An edge is a
    // SHAPE, and only a shape destroys it. Luke: "We need creepy shrubs or something."
    //
    // ⚠️ AND THEIR OWN FEET MUST NOT BECOME THE NEXT LINE. Standing eighteen shrubs at one height would
    // replace a ruled edge with a ruled row of bases, which is the same bug wearing twigs. The ground line
    // wanders three percent, the spacing carries more jitter than its own step, and every other one is
    // flipped.
    // ⚠️ COUNTED AGAINST THE WINDOW AGAIN. Eighteen shrubs sounded like a hedge and put THREE on screen: the
    // street is ~4,841px, the camera shows 796, and each shrub is about 50px wide -- under a fifth of the
    // line covered, which is why the first attempt looked identical to no attempt. Every 2.6% with bigger
    // bushes is roughly seven in view, overlapping, which is what a continuous edge needs to disappear.
    for (let x = 1; x < 100; x += 2.6) {
        out.push({
            key: "hw_shrub", kind: "shrub",
            x: Math.round(Math.max(0.5, Math.min(99.5, x + (rand() - 0.5) * 1.9)) * 100) / 100,
            // ⚠️ THEIR FEET GO BELOW THE JOIN, NOT ONTO IT. Standing them at 61.5-65 put every base at
            // viewport 679-698 with the edge at ~700 — so the bushes lined up ALONG the line and their own
            // bottoms became a second straight edge, which is the failure this whole block exists to avoid.
            // Rooted lower, the leaf drift at each foot sits on the cobbles and the join passes behind them.
            top: Math.round(pick(65, 71) * 10) / 10,
            h: Math.round(pick(12, 18) * 10) / 10,
            flip: rand() < 0.5,
            delay: Math.round(rand() * 600) / 100,
        });
    }

    // ── THE LAMP POSTS ───────────────────────────────────────────────────────────────────────────────────
    // ⚠️ AND THESE ARE THE ONE THING IN THE DRESSING THAT IS DELIBERATELY EVENLY SPACED. Everything else in
    // here fights to avoid a pattern, because a pumpkin every nine percent reads as wallpaper. Street lighting
    // is the opposite: it is regular BECAUSE somebody planned it, and a lamp post at a random interval reads
    // as a mistake rather than as character. Luke: "lanterns should be in places that nake sense. Add lamp
    // posts." Every 8% of the street, with only a hand's width of jitter so it never looks stamped.
    const placedLamps = [];
    for (let x = 4; x < 100; x += 8) {
        let at = x + (rand() - 0.5) * 0.9;
        // Nudged aside rather than dropped: a missing lamp in an evenly lit street is a hole somebody
        // notices, where one standing a stride off its mark is just a street.
        // ⚠️ THREE QUESTIONS, AND THE THIRD IS THE ONE I LEFT OUT. Stay off a person, stay off a sign — and
        // stay off ANOTHER LAMP. Luke: "I see 2 lamp posts on top of each other." The nudge below walks a
        // lamp sideways until it clears the first two, and with the sign rule added it walks further and more
        // often — so two neighbouring posts could be shifted toward each other and land on the same stretch
        // of pavement. A rule that moves things without knowing where it already moved things is a rule that
        // stacks them.
        const lampOk = (c) => clearOf(c, occupied, LAMP_CLEAR)
            && clearOf(c, signs, SIGN_CLEAR)
            && clearOf(c, placedLamps, LAMP_CLEAR * 1.6);
        if (!lampOk(at)) {
            // Widened the search: with signs in play the old single stride of LAMP_CLEAR * 1.4 was often not
            // enough to get out from under a name, and the lamp was dropped instead of moved — which is the
            // hole in an evenly lit street this nudge exists to avoid.
            // ⚠️ THE NUDGE MUST STAY INSIDE THE STRIDE. Lamps march every 8%, so a shift of 3.0 * LAMP_CLEAR
            // is 6.6% — most of the way to the NEXT lamp's slot, where it then fails the new lamp-vs-lamp
            // rule and gets dropped instead of moved. Three of twelve were being lost that way. Capped at
            // 2.2 (4.84%), which is comfortably over a sign and comfortably short of the neighbour, with
            // half-steps added so there is more than one way to succeed.
            const shifted = [-1, 1].flatMap((d) => [1.0, 1.4, 1.8, 2.2].map((k) => at + d * LAMP_CLEAR * k)).find(lampOk);
            if (!shifted) continue;
            at = shifted;
        }
        placedLamps.push(at);
        put("lamppost", at, 1);
    }

    // ── THE AUTUMN TREES ─────────────────────────────────────────────────────────────────────────────────
    // Landmarks rather than decorations: big, few, and deliberately NOT part of a cluster — a tree somebody
    // hung lanterns in is a place, and three of them give the street something to be laid out around. Kept
    // clear of every door so a canopy never covers the way into a building.
    // ⚠️ PLACED IN THE REAL GAPS, NOT AT CHOSEN NUMBERS. Three hand-picked positions and a "must be 4% clear
    // of any door" rule put exactly ONE tree in the whole town — because the buildings are about 6% apart, so
    // the midpoint between two of them is only 3% from each and almost every spot failed. Measuring the gaps
    // and standing a tree in the widest ones is both correct and self-adjusting as the street grows.
    const doors = buildings.map((b) => Number(b.x) || 0).sort((a, b) => a - b);
    const gaps = [];
    for (let i = 1; i < doors.length; i += 1) gaps.push({ mid: (doors[i - 1] + doors[i]) / 2, w: doors[i] - doors[i - 1] });
    if (doors.length) {
        gaps.push({ mid: doors[0] / 2, w: doors[0] });                       // before the first building
        gaps.push({ mid: (doors[doors.length - 1] + 100) / 2, w: 100 - doors[doors.length - 1] });
    }
    // ⚠️ THE WIDEST FOUR GAPS ARE NOT FOUR PLACES — THEY WERE ALL IN THE SAME STRETCH OF ROAD. Taking the
    // four biggest put every canopy at x 32, 47, 57 and 94 of a street whose opening view is the first 16%:
    // measured in the browser, all four stood between 1533px and 4414px while the camera showed 322 to 1118.
    // Four trees in the town and not one of them in the shot anybody sees first.
    //
    // So the road is quartered and each quarter stands the widest gap IT has. Still placed in real gaps and
    // still self-adjusting as the street grows -- it just cannot pile the whole avenue into one furlong.
    // ⚠️ SEVEN BANDS, NOT FOUR. Four spread the canopies down the whole street, which was the fix that put a
    // tree in the opening shot at all -- but four trees over a street the camera sees a sixth of at a time is
    // still roughly one tree every screen and a half. Luke, standing at the fountain: "Only one tree in town."
    // Seven is a tree a little more often than once per view, which is a street with trees ON it rather than
    // a street with a tree somewhere.
    const BANDS = 7;
    const chosen = [];
    for (let band = 0; band < BANDS; band += 1) {
        const lo = (band * 100) / BANDS;
        const hi = ((band + 1) * 100) / BANDS;
        // ⚠️ THE WHOLE GAP IS SEARCHED, NOT JUST ITS MIDDLE. Testing only the midpoint threw away any gap
        // whose CENTRE happened to sit near a post even when one end of it was wide open — with eight posts
        // on this street that took seven bands down to three trees, which walks straight back into the
        // complaint that started this ("Only one tree in town"). Walking the span keeps both: nothing stands
        // on anybody, and a band only goes without when it genuinely has nowhere to put a canopy.
        const here = gaps.filter((g) => g.mid >= lo && g.mid < hi && g.w >= 5).sort((a, b) => b.w - a.w);
        for (const g of here) {
            const room = Math.min(2.4, (g.w - 4) / 2);
            // Bands are searched independently, so two of them reaching toward their shared edge put a pair
            // of canopies 2% apart -- measured, 57.7 and 59.7 -- which reads as one lumpy tree rather than
            // two. Previously chosen trunks count as occupied for the next band.
            const taken = chosen.map((c) => c.x);
            // ⚠️ AND CLEAR OF THE SIGNS — AT 2.5, NOT AT TREE_CLEAR. The Tavern's name was under a canopy
            // AND a lamp post, because the gap BEFORE the first building has its midpoint at half the
            // Tavern's x, which on this street is 2% away. So trees need a sign rule.
            //
            // ⚠️ BUT IT MUST BE NARROWER THAN THE GAPS, AND MY FIRST NUMBER WAS NOT. TREE_CLEAR * 0.75 is
            // 3.15%, the doors sit about 5.9% apart, and a gap's midpoint is therefore only ~2.95% from each
            // of them — so almost every band failed and the town went from seven trees to ONE. That is the
            // exact failure the note above this block describes ("Only one tree in town"), reproduced by the
            // fix for a different bug. 2.5 is a canopy's half-width plus a label's, which clears a name and
            // still fits in the gap it is standing in.
            const spot = [0, -0.34, 0.34, -0.62, 0.62].map((f) => g.mid + f * g.w)
                .find((x) => x > 1 && x < 99 && clearOf(x, occupied, TREE_CLEAR)
                    && clearOf(x, taken, TREE_CLEAR) && clearOf(x, signs, 2.5));
            if (spot === undefined) continue;
            chosen.push({ x: spot, room });
            break;
        }
    }
    for (const c of chosen) {
        // Jitter, then keep it only if it is still clear — a nudge that puts the canopy back on a shopkeeper
        // is not worth the variety it buys.
        const jittered = c.x + (rand() - 0.5) * c.room;
        const x = clearOf(jittered, occupied, TREE_CLEAR) ? jittered : c.x;
        out.push({ key: "hw_tree_fall", kind: "falltree", x,
            top: Math.round(pick(73, 75) * 10) / 10, h: Math.round(pick(30, 36) * 10) / 10,
            flip: rand() < 0.5, delay: Math.round(rand() * 600) / 100 });
    }

    // ── THE NEAR ROW ─────────────────────────────────────────────────────────────────────────────────────
    // ⚠️ THE BOTTOM QUARTER OF THE FRAME WAS EMPTY ROAD. Everything stood on one ground line at 74-78%, so
    // the whole town sat at exactly one distance and the picture went flat and dark below it.
    //
    // The first attempt was a blurred canopy over each bottom corner. It does not work at any size: big
    // enough to read as foreground and it buries the scarecrow and a building label; small enough to keep
    // clear of them and it is an invisible smudge. Blur is not depth, it is just blur.
    //
    // This is depth: the same props, on a ground line much nearer the camera, drawn half again as large.
    // They are BELOW the street rather than in it, so they cannot cover a door or a name, and walking past
    // them shifts them against the town behind -- which is the parallax the scene already has and was not
    // using at the bottom of the frame.
    //
    // The stacks in here DO carry a flame, because a pumpkin stack near the camera is the best thing in the
    // frame and cutting it to keep a tidy rule would have been the wrong trade. They are knocked down by
    // .is-near like the rest, so the light they throw reads as near and low rather than competing with the
    // street -- which is the only thing the exclusion was ever protecting.
    // ⚠️ COUNTED AGAINST THE WINDOW, NOT AGAINST THE STREET. Eight of these looked like plenty written down
    // and put ONE in shot: the street measures about 4,900px and the camera shows 796 of it, so a row of
    // eight is one prop every 612px and most screens got none. Sixteen is roughly two and a half in view at
    // any time, which is what a foreground needs to be a foreground rather than an occasional boulder.
    const NEAR = ["haybale", "grave", "stack", "haybale", "skeleton", "stack", "grave", "haybale",
        "grave", "stack", "haybale", "skeleton", "stack", "grave", "haybale", "grave"];
    for (let i = 0; i < NEAR.length; i += 1) {
        const piece = HW_PIECE[NEAR[i]];
        if (!piece) continue;
        out.push({
            key: piece.key, kind: piece.kind, near: true,
            x: Math.round((((i + 0.5) * 100) / NEAR.length + (rand() - 0.5) * 7) * 100) / 100,
            top: Math.round(pick(86, 96) * 10) / 10,
            h: Math.round(pick(piece.h[0], piece.h[1]) * pick(1.5, 1.9) * 10) / 10,
            flip: rand() < 0.5, delay: Math.round(rand() * 600) / 100,
        });
    }

    // ── GHOSTS ───────────────────────────────────────────────────────────────────────────────────────────
    // Off the ground and off the grid entirely, so the one thing that floats is not also in a row.
    //
    // ⚠️ AND OUT FROM BEHIND THE ROOFS. A ghost hangs at 42-56% of the frame, which is exactly where the
    // upper storeys are, and it draws at z 50 against a building's 100-200 — so one that drifts to a
    // shopfront is not dimly behind it, it is GONE. Measured: four of the six were 100% hidden, which is two
    // thirds of the ghosts in the town doing nothing at all.
    //
    // Nudged into the nearest gap rather than dropped: six fixed posts is what keeps them off the grid in
    // the first place, and a missing ghost cannot be seen to be missing. They stay BEHIND the buildings in
    // z — a spectre in front of the Tavern would be a sticker on the glass, and the whole point is that it
    // is out in the trees.
    for (const g0 of [11, 29, 46, 63, 81, 94]) {
        // ⚠️ THE JITTER IS PART OF THE CANDIDATE, NOT APPLIED AFTER IT. The first version checked the post
        // for clearance and THEN added +/-3% of drift, which walked two of the six straight back behind the
        // roof the check had just moved them out from. A nudge that happens after the test is a nudge the
        // test never saw.
        const drift = (rand() - 0.5) * 6;
        let gx = g0 + drift;
        if (!clearOf(gx, signs, GHOST_CLEAR)) {
            gx = [-1, 1].flatMap((d) => [1, 1.6, 2.2].map((k) => g0 + drift + d * GHOST_CLEAR * k))
                .find((c) => c > 2 && c < 98 && clearOf(c, signs, GHOST_CLEAR)) ?? gx;
        }
        out.push({ key: "hw_ghost", kind: "ghost", x: gx,
            // ⚠️ ABOVE THE ROOFLINE, WHICH IS THE ACTUAL FIX. Every building art tops out at 35.4% of the
            // scene (measured — they are a uniform height), and these anchored at 42-56%, which is their
            // BOTTOM edge: so every ghost hung squarely in the band the houses occupy and the four that
            // drifted over one were simply gone. Anchored at 26-34% they sit on or above the ridge, against
            // the treeline and the sky, which is both visible everywhere and where a thing that floats
            // belongs. The x-clearance above is now only a preference for the gaps.
            top: Math.round(pick(26, 34) * 10) / 10, h: Math.round(pick(8, 12) * 10) / 10,
            flip: rand() < 0.5, delay: Math.round(rand() * 700) / 100 });
    }
    return out;
}

// ── THE TOWN'S OWN TUNE ──────────────────────────────────────────────────────────────────────────────────
// town id → the vibe in SceneMusic that belongs to it. ⚠️ ROOTWOOD IS MISSING ON PURPOSE: town 1 is the
// forest waystation the default `town` loop was written for, so it falls through to it rather than carrying
// a second name for the same tune. The ungated street (no `town` at all) lands in the same place.
const TOWN_VIBE = {
    deepdelve: "town_deepdelve",
    fenhollow: "town_fenhollow",
    saltwrack: "town_saltwrack",
    drownedquay: "town_drownedquay",
    gilded: "town_gilded",
    ashfall: "town_ashfall",
};

// ── ⚠️ WHICH TOWN, WHEN THERE IS NO URL TO READ IT FROM ──────────────────────────────────────────────────
// `previewTown` is the town number this street was mounted for. The page at /marketplace/town puts it in the
// query string and `load` below has always read it back off window.location — but the Grove mounts this
// component inside its own view, at /marketplace/grove, where there is no query string to read. The poll
// therefore refetched with no town and overwrote the right street with the default one a few seconds after
// arriving, which is the long way round to landing in town 1. The prop wins; the URL is the fallback.
export default function TownClient({ initial, frozen = false, halloween = false, gourd = null, previewTown = null, onGrovePortal = null}) {
    const [state, setState] = useState(initial || null);
    // ⚠️ THROUGH A REF, so `load` keeps its empty dep list. Fifteen effects name `load` in their deps and
    // several of them fetch on mount; giving it a changing identity would fire all of them again on the
    // busiest screen in the game to carry a number that does not change while the street is up.
    const previewRef = useRef(previewTown);
    previewRef.current = previewTown;
    // The street's width, and everything that measures against it. Declared HERE because the camera below
    // reads it — a hook that depends on a value declared under it is the temporal-dead-zone trap check:hook-deps
    // exists to catch. The well rides in the same layout as the buildings, hence the +1.
    const buildings = state?.buildings || [];
    // Null for every account that predates gating, and TownClient then behaves exactly as it always has:
    // the cobbles, the whole street, no travel bar. See the branch in town.js.
    const town = state?.town || null;
    // Where each NPC stands on THIS street, from the single layout pass in town.js. See NPC_FALLBACK.
    const npcAt = useCallback((id) => state?.npcX?.[id] ?? NPC_FALLBACK[id] ?? 50, [state?.npcX]);
    const portalX = portalXFor(buildings);
    // The stockade belongs to the Den, not to each street: the default town (no gating) or town 1.
    // ── ⚠️ AN NPC STANDS WHERE HIS TRADE DOES ─────────────────────────────────────────────────────
    // Luke, looking at all seven streets side by side: "I don't like the fact that that same vendor is in
    // every town ... no town should share the same things."
    //
    // He was right and the cause was an inconsistency rather than a taste call. townStreet() filters
    // BUILDINGS by the town's features, so the buildings already differ per town — but the NPCs were drawn
    // unconditionally at fixed positions in NPC_X, so every street got the same four people standing in the
    // same four places regardless of what that town was for. The biome changed and the cast did not.
    //
    // They now read the same feature list the buildings do. The Blacksmith stands in Deepdelve because that
    // is where smithing opens; the Auctioneer in Gilded Exchange; the Merchant where the store is.
    //
    // ⚠️ AN UNGATED ACCOUNT KEEPS EVERY ONE OF THEM. `town` is null for the single original street and for
    // every member who predates gating, and this returns true for all of them — the plaza they have used for
    // months must not quietly lose its people the day the towns ship.
    // ⚠️ useCallback, NOT A BARE ARROW. A fresh closure every render makes the React Compiler give up on
    // memoising every block that reads it — twelve "existing memoization could not be preserved" bails on
    // the busiest screen in the game, which is a real cost for a one-line helper.
    const npcHere = useCallback((feature) => !town || (town.features || []).includes(feature), [town]);

    const townHasStocks = !town || town.n === 1;

    // ── ⚠️ A REAL TOWN TAKES THE WHOLE SCREEN, LIKE A GROVE ZONE ────────────────────────────────
    // Luke: "I want it to be, like, full screen, just like in the Grove, where I can go full screen,
    // turn the sound on and off, and leave. It's, like, still kind of its separate feature, and I can
    // totally tell."
    //
    // The header and the chat are already gone for a town; what remained was the SITE around it — the
    // page scrolling behind the street and the floating social buttons sitting in the bottom corner,
    // which in a full-bleed scene is inside the play area. The Grove solved both with a body class and
    // this is the same class of fix, in TOWN_CSS because grove-css only ships with the Grove.
    //
    // ⚠️ REMOVED ON UNMOUNT, or leaving the town leaves the whole site unable to scroll. The Grove's
    // own note learned that one.
    useEffect(() => {
        if (typeof document === "undefined" || !town) return undefined;
        document.body.classList.add("tw-full-lock");
        return () => document.body.classList.remove("tw-full-lock");
    }, [town]);


    // ── THE ACT BOARD ───────────────────────────────────────────────────────────────────────────────
    // Luke: "in each town, there'd be a building you can click to see what your quests are for that act
    // ... how you open the quests is going to be something thematically that fits in the town."
    //
    // A notice board on the street, beside the NPCs. Read only when it is OPENED — getTownState is the
    // highest-volume request in the app and this would otherwise bill two queries per town load for
    // every member whether or not they ever tap it.
    const [actOpen, setActOpen] = useState(false);
    const [actBoard, setActBoard] = useState(null);
    const [actBusy, setActBusy] = useState("");
    // ── ⚠️ WHAT THE QUEST GIVER IS WORTH WALKING OVER FOR ───────────────────────────────────────
    // Three states worth signalling, and they are not the same signal:
    //   offered  he has a NEW job. The strongest draw — this is the one a player should cross a
    //            street for, and the thing that used to be invisible until you tapped him.
    //   ready    you have finished one and he does not know yet. Turning it in is the dopamine beat
    //            Luke named, and it is worth nothing if you have to remember to go back unprompted.
    //   active   nothing to say; he is just a man standing there.
    // ⚠️ NO GLYPH FOR IT. The classic answer is an exclamation mark over his head, which is exactly
    // the borrowed clipart the house rule forbids — so it is a lit ring on the NPC plus the line he
    // would say, which is better anyway: it tells you WHAT rather than THAT.
    const actFocus = (actBoard?.rungs || []).find((r) => r.key === actBoard?.focusKey) || null;
    const questMark = actFocus?.state === "ready" ? "ready" : actFocus?.state === "offered" ? "offered" : null;
    // ── ⚠️ READ ONCE WHEN THE STREET OPENS, NEVER ON THE POLL ───────────────────────────────────
    // Luke wants quest AWARENESS: you should know the Quest Giver has something without walking over
    // and tapping him, and you should be able to see what you are on while you are doing it. Both need
    // the ladder's state out here in the scene rather than inside the sheet.
    //
    // ⚠️ BUT NOT IN getTownState. That is the highest-volume request in the app — every viewer runs it
    // on a timer — and act-board.js costs three reads. Folding it in would bill the ladder on every
    // four-second tick for every member in every town, which is the family-A mistake CLAUDE.md opens
    // with, to light up a marker that changes a few times a week. Once per visit is the right rate for
    // a thing that only moves when the player does something.
    useEffect(() => {
        if (!town?.id) return undefined;
        let gone = false;
        fetch(`/api/marketplace/acts?town=${encodeURIComponent(town.id)}`, { cache: "no-store" })
            .then((r) => r.json())
            .then((d) => { if (!gone && d?.board) setActBoard(d.board); })
            .catch(() => {});
        return () => { gone = true; };
    }, [town?.id]);

    const openActBoard = async () => {
        setActOpen(true);
        const r = await fetch(`/api/marketplace/acts?town=${encodeURIComponent(town?.id || "")}`, { cache: "no-store" })
            .then((x) => x.json()).catch(() => null);
        setActBoard(r?.board || null);
    };
    // Taking a rung. ⚠️ IT RETURNS A BOOLEAN, because QuestDialogue only raises the QUEST RECEIVED
    // plate when the server actually took it — a plate over a failed write is a lie the player acts on.
    const acceptAct = async (key) => {
        setActBusy(key);
        const r = await fetch("/api/marketplace/acts", {
            method: "POST", headers: { "content-type": "application/json" },
            body: JSON.stringify({ action: "accept", quest: key, town: town?.id || "" }),
        }).then((x) => x.json()).catch(() => null);
        setActBusy("");
        if (r?.board) setActBoard(r.board);
        return Boolean(r?.ok);
    };
    const claimAct = async (key) => {
        setActBusy(key);
        const r = await fetch("/api/marketplace/acts", {
            method: "POST", headers: { "content-type": "application/json" },
            body: JSON.stringify({ quest: key, town: town?.id || "" }),
        }).then((x) => x.json()).catch(() => null);
        setActBusy("");
        if (r?.board) setActBoard(r.board);
        // Same contract as acceptAct: the QUEST COMPLETE plate only goes up if the server paid it.
        return Boolean(r?.ok);
    };
    // ⚠️ BUMP THIS WHEN A TOWN LAYER IS REDRAWN. Static assets under /public are served with a day of
    // max-age, so a redrawn sky keeps rendering as the old one — which cost a full round of "the art did not
    // change" before anyone looked at the file on disk and found that it had. Same scar the sprites carry.
    const TOWN_ART_V = 6;
    const townArt = (suffix) => `/images/town/ground/${town.id}${suffix}.webp?v=${TOWN_ART_V}`;
    // ⚠️ PER LAYER, NOT PER TOWN. `town.layers` says which of the three are actually drawn; anything
    // missing falls back to the default street's version of that layer rather than to nothing. A town
    // half-way through being drawn looks like the old town, never like a void.
    const L = town?.layers || {};
    // Every door in the plaza, with the spot it stands on. Buildings sit on the ground line (their art is
    // anchored at GROUND - 4 and is 176px tall, so the pail goes at their foot); the NPCs stand a little
    // nearer the camera at GROUND + 6 and their pails go in front of them, hence the higher z.
    // ── ⚠️ THE SERVER'S WIDTH, NOT OUR OWN GUESS AT IT ───────────────────────────────────────────────
    // Every building x in `state` is a PERCENTAGE of the world spaceOut sized, so this number has to be
    // that same world or the whole street renders compressed. It used to be worldWidthFor(buildings.length
    // + 1) — the local copy below — and it was wrong twice: the old 4..92% spread rule, against a count
    // that saw the buildings and the well but not the NPCs, the Quest Giver, the Crier or the Stockade.
    // 15 slots where the server had 21, 4,518px where the server had 6,532, so the designed 284px gap drew
    // at 196px and the 244px sprites overlapped. That is what Eric and ValkyrieSylve were looking at.
    //
    // worldWidthFor stays below as the FALLBACK ONLY, for a payload that predates this field — a stale poll
    // mid-deploy, exactly like NPC_FALLBACK above and not a path anybody lives in.
    const WORLD_W = Number(state?.worldW) || worldWidthFor(buildings.length + 1);
    // Parallax rows are mirror-tiled to span the world; the counts below were sized for a 2900px street, so
    // they scale with it or a longer street simply runs out of scenery at the far end.
    const tiles = useCallback((base) => TILES(Math.ceil(base * (WORLD_W / WORLD_MIN))), [WORLD_W]);
    // The seasonal layout is built FROM the buildings, so porches land on real doors even as the street grows.
    // The fountain moves with the town's own state; the NPC posts come from NPC_X, which the markup below now
    // reads too, so the two cannot drift apart again.
    // Everyone standing out there, so a pail is never placed on top of one. Reads the live layout rather
    // than the old fixed table — the whole point of the change above.
    const hwOccupied = useMemo(() => [...Object.values(state?.npcX || NPC_FALLBACK), Number(state?.wellX) || 50], [state?.npcX, state?.wellX]);
    const hwProps = useMemo(() => buildHalloweenDressing(buildings, hwOccupied), [buildings, hwOccupied]);
    const [me, setMe] = useState(() => ({ x: initial?.you?.x ?? 50, y: initial?.you?.y ?? 80, facing: initial?.you?.facing ?? 1, moving: false, moveDist: 0, wave: false }));
    const [others, setOthers] = useState({});
    const [viewportW, setViewportW] = useState(360);
    const [roster, setRoster] = useState(false);
    // ⚠️ ONE FLAG, AND IT COMES FROM THE SERVER. There used to be a per-member toggle on top of the gate —
    // so the plaza could be decorated while the Gourdfather standing in it did not exist, which is exactly
    // what Luke hit. `halloween` is halloweenOn(buyerId): HALLOWEEN_PUBLIC, or an invited preview. See
    // owner.js. There is nothing to toggle any more, so there is nothing that can disagree.
    // ⚠️ THE SEVEN TOWNS DO NOT DRESS FOR HALLOWEEN. Luke: "I don't think we need to do the Halloween theme
    // for any of the towns, since this is likely to launch after Halloween event is finished."
    //
    // And it is not only a calendar argument: the dressing paints its own verge, cobbles and props over the
    // street, which is exactly the layer that makes a town a swamp rather than a cave. A Fenhollow buried in
    // pumpkins is not Fenhollow. The old single street keeps the dressing — it is the one everybody knows.
    const spooky = halloween && !town;
    const [panExtra, setPanExtra] = useState(0); // manual drag-to-pan offset on top of the follow-camera
    // Remember where you were standing + looking, so hitting Back from a building drops you right where you left
    // off (not reset to spawn). Restored post-mount from sessionStorage; re-saved on every hero/camera change.
    useEffect(() => {
        try {
            const v = JSON.parse(sessionStorage.getItem("wolfden-town-view") || "null");
            if (v && Date.now() - (v.t || 0) < 1_800_000) { // within 30 min
                setMe((m) => ({ ...m, x: v.x ?? m.x, y: v.y ?? m.y, facing: v.facing ?? m.facing }));
                setPanExtra(v.pan || 0);
            }
        } catch { /* ok */ }
    }, []);
    useEffect(() => {
        try { sessionStorage.setItem("wolfden-town-view", JSON.stringify({ x: me.x, y: me.y, facing: me.facing, pan: panExtra, t: Date.now() })); } catch { /* ok */ }
    }, [me.x, me.y, me.facing, panExtra]);
    const [dragging, setDragging] = useState(false); // true mid-drag → camera follows the finger instantly (no ease)
    const [chatText, setChatText] = useState("");    // town chat composer
    const [myChat, setMyChat] = useState(null);      // my own speech bubble (optimistic, clears after a few s)
    // ── ⚠️ AND THE LOG HAS TO SHOW IT TOO ───────────────────────────────────────────────────────────────
    // GrayKitsune, 2026-11-01: "If you send a message in chat from the town screen instead of opening the
    // chat button, you cannot see that your own message sent."
    //
    // sendChat posted fire-and-forget and set myChat — which is a speech bubble over your AVATAR, up in the
    // plaza scene and very often scrolled out of view on a phone. The chat log sitting directly above the
    // box you just typed into was not touched at all, so the message vanished until the next poll came
    // round. You cannot tell that from "it failed", which is why people send it twice.
    const [pendingChat, setPendingChat] = useState([]);
    const [menuFor, setMenuFor] = useState(null);    // tapped another player → action sheet
    const [boardOpen, setBoardOpen] = useState(false); // Town Hall (events + plaza fund) panel
    const [contribBusy, setContribBusy] = useState(false);
    const [levelUp, setLevelUp] = useState(null); // town-project level-up celebration { name, level, perk }
    const levelUpClear = useRef(null);
    const [wellFx, setWellFx] = useState(null); // Wishing Well "wish granted" popup { gold, xp }
    const [wishBusy, setWishBusy] = useState(false);
    const wellClear = useRef(null);
    const [inTavern, setInTavern] = useState(false);  // stepped inside the Tavern interior
    const [merchantOpen, setMerchantOpen] = useState(false);
    const [gourdOpen, setGourdOpen] = useState(false);
    // ── TRICK OR TREAT, IN THE STREET ────────────────────────────────────────────────────────────────
    // Luke: "Trick or treating is an immersive thing, nothing in a modal. You go door to door at each
    // buikding." Which doors are done comes down with the FIRST RENDER (gourd.knocked) rather than from a
    // fetch after mount: a plaza that paints eighteen full pails and then quietly empties six of them a
    // moment later tells you that you have knocked by taking something away, which reads as a bug.
    const [knocked, setKnocked] = useState(() => new Set(gourd?.knocked || []));
    // The answer at the door, shown where the door is. One at a time — you are standing at one porch.
    const [bark, setBark] = useState(null);
    const [knocking, setKnocking] = useState(null);
    // The sweets in the air. Keyed by knock so React replaces the whole spray rather than reusing nodes and
    // restarting half of them mid-flight.
    const [burst, setBurst] = useState(null);
    // ── THE CANDY SNATCHER ───────────────────────────────────────────────────────────────────────────
    // Which of tonight's pails has a skeleton wedged in it, head-first, legs kicking. Comes down with the
    // first paint for the same reason `knocked` does — a bucket that only starts kicking once a poll has
    // landed has been walked past by everybody who was already standing there. Nearly always empty; see
    // snatcherDoors in trick-or-treat.js, which is a hash of (you, door, tonight) rather than a spawn.
    const legs = useMemo(() => new Set(gourd?.legs || []), [gourd]);
    // Him, while he is out: { x, flip, ms, out }. Null the rest of the time, which is almost always.
    const [snatch, setSnatch] = useState(null);
    const [snatchCard, setSnatchCard] = useState(null); // the payout, once he has gone: { candy, label }
    // The sweets shaken out of the sack as he runs, left lying on the cobbles behind him.
    const [crumbs, setCrumbs] = useState([]);
    // ⚠️ EVERY TIMER IN THE CHAIN IS HELD, because the chain outlives a tap by four seconds and a member who
    // walks into the Tavern mid-run unmounts the street underneath it. Left loose, each setTimeout would
    // fire setState on a dead component — and the last one in the chain hands out the prize card.
    const snatchTimers = useRef([]);
    useEffect(() => () => snatchTimers.current.forEach(clearTimeout), []);

    //
    // ⚠️ WHICH DOORS EXIST COMES FROM THE SERVER (gourd.doors), NOT FROM THIS LIST. trick-or-treat.js owns
    // DOORS and refuses a knock on anything that is not in it, so a client that invented its own list would
    // draw pails that answer `no_such_door` — and a building the member cannot see (the gated ones) has no
    // door at all. The street supplies the position, the server supplies the guest list, and a door needs
    // both to appear.
    const doorBook = useMemo(() => new Map((gourd?.doors || []).map((d) => [d.id, d.label])), [gourd]);
    const doorPosts = useMemo(() => {
        if (!gourd) return [];
        // Everything already standing in the street that a pail must not land on top of: every NPC post, and
        // every pail placed before this one. The stockade and the vote booth share the booth's x, so one entry
        // covers both.
        const live = state?.npcX || NPC_FALLBACK;
        const taken = Object.entries(live)
            .filter(([, x]) => Number.isFinite(x))
            .map(([id, x]) => ({ x, clear: id === "gourdfather" ? DOOR_CLEAR_GOURD : DOOR_CLEAR }));
        const posts = [
            ...buildings.map((b) => ({ id: b.id, x: b.x, top: GROUND + 2.2, z: 220 })),
            ...NPC_DOORS.map((id) => ({ id, x: live[id], top: GROUND + 7.4, z: 260 })),
        ].filter((d) => Number.isFinite(d.x) && doorBook.has(d.id));
        return posts.map((d) => {
            // The NPC doors are the exception: the pail belongs to the person standing there, so their own
            // post is not an obstacle to clear — only everybody else's.
            const mine = NPC_DOORS.includes(d.id) ? live[d.id] : null;
            const blockers = taken.filter((t) => t.x !== mine);
            // ⚠️ SCORED, NOT FIRST-THAT-FITS. The first version took the first offset that cleared EVERY
            // blocker and fell back to the nearest one when none did — and on a street this crowded "none
            // did" is the common case, so raising the clearance made things WORSE: more doors failed the
            // test, more of them fell back to the same spot, and three ended up fully behind somebody.
            // Scoring the candidates by their worst clearance means a tighter standard can only ever move a
            // pail somewhere better, never dump it back on the default.
            const score = (dx) => Math.min(...blockers.map((t) => Math.abs(d.x + dx - t.x) / t.clear), 9);
            let at = DOOR_OFFSETS[0];
            let best = -1;
            for (const dx of DOOR_OFFSETS) {
                // A full clearance is a pass — stop at the nearest one that gets there, so a pail that can
                // hug its own porch does. Past that, the roomiest spot wins.
                const sc = Math.min(score(dx), 1);
                if (sc > best + 0.001) { best = sc; at = dx; }
                if (best >= 1) break;
            }
            // Its own pail now blocks the next one, so two neighbouring doors cannot stack.
            taken.push({ x: d.x + at, clear: DOOR_CLEAR });
            return { ...d, x: d.x + at, label: doorBook.get(d.id) };
        });
    }, [gourd, buildings, doorBook, state?.npcX]);
    const doorsLeft = doorPosts.filter((d) => !knocked.has(d.id)).length;
    const barkAt = bark ? (doorPosts.find((d) => d.id === bark.door)?.x ?? null) : null;
    // The spray starts at the pail's mouth, which is its top -- hence the small lift off the post's own top.
    // A burst that carries its own x drops THERE — the snatcher gives up somewhere out in the street, which
    // is not a porch. Everything else is a pail and falls back to the door it came out of.
    const burstAt = burst
        ? (burst.x != null
            ? { x: burst.x, top: burst.top }
            : (() => { const d = doorPosts.find((x) => x.id === burst.door); return d ? { x: d.x, top: d.top - 2.4 } : null; })())
        : null;
    // His street bark rotates on its own clock. An index, not a string — see the note in the stall.
    const [gourdBark, setGourdBark] = useState(0);
    const [merchantBusy, setMerchantBusy] = useState(false);
    const [merchantFlash, setMerchantFlash] = useState(null);
    const [gambleReveal, setGambleReveal] = useState(null); // big gear-gamble reveal: { phase:"rolling"|"reveal", item, dupeAll, refund }
    const [crierMsg, setCrierMsg] = useState(0);      // which rotating announcement the crier is shouting
    const [questOpen, setQuestOpen] = useState(false);

    // ── THE HUNT BOARD ───────────────────────────────────────────────────────────────────────────────
    // Luke: "every town has its own kind of thematic quest giver who wants you to go out and slay monsters
    // that are in the different zones."
    //
    // It rides the SAME character as the Quartermaster's dailies rather than adding an eighth person to the
    // street: one figure to walk up to, two kinds of work on their sheet. The data stays strictly separate
    // (see the header of town-hunts.js) — this is one conversation, not one quest family.
    //
    // ⚠️ READ WHEN THE SHEET OPENS, NEVER WITH THE TOWN. getTownState renders the whole plaza on every load
    // for every member; three more reads on it to serve a board most people never tap is exactly the family-A
    // waste CLAUDE.md opens with.
    const [hunts, setHunts] = useState([]);
    const [huntBusy, setHuntBusy] = useState("");
    // ⚠️ THE TOWN NUMBER, HOISTED. Depending on `town?.n` while the compiler infers `town` makes it give up
    // on memoising this whole component — a real cost on the busiest screen in the game for a one-line
    // closure. Reading the number once and depending on the number is both what it wants and what this means.
    const townN = town?.n || 0;
    const loadHunts = useCallback(async () => {
        const url = townN ? `/api/marketplace/hunts?town=${townN}` : "/api/marketplace/hunts";
        const r = await fetch(url, { cache: "no-store" }).then((x) => (x.ok ? x.json() : null)).catch(() => null);
        if (r?.hunts) setHunts(r.hunts);
    }, [townN]);
    const claimHunt = useCallback(async (key) => {
        setHuntBusy(key);
        const r = await fetch("/api/marketplace/hunts", {
            method: "POST", headers: { "content-type": "application/json" },
            body: JSON.stringify({ key, town: townN }),
        }).then((x) => x.json()).catch(() => null);
        setHuntBusy("");
        if (r?.hunts) setHunts(r.hunts);
    }, [townN]);
    const [questBusy, setQuestBusy] = useState(false);
    const [questFlash, setQuestFlash] = useState(null);
    const [smithOpen, setSmithOpen] = useState(false);
    // THE STOCKADE — a plaza fixture holding whoever was last caught cheating. `stockade` is null when empty,
    // in which case nothing renders at all: an empty stockade standing in the square is just set dressing that
    // raises a question nobody can answer.
    const [stockOpen, setStockOpen] = useState(false);
    const [stockade, setStockade] = useState(null);
    const [stockBusy, setStockBusy] = useState(false);
    const [voteOpen, setVoteOpen] = useState(false);
    // WHO you are accusing is a MEMBER, not a string. It used to be a bare "Their @handle" box, which asked
    // you to already know how somebody spells their handle and answered a typo with "No member by that handle"
    // — the one question the server could have answered for you. Now it searches as you type and you pick a
    // hero card, so the target is chosen rather than recalled and cannot be wrong.
    const [nomPick, setNomPick] = useState(null);   // the chosen member row
    const [nomQuery, setNomQuery] = useState("");
    const [nomHits, setNomHits] = useState([]);
    const [nomSeeking, setNomSeeking] = useState(false);
    const [nomCrime, setNomCrime] = useState("");
    useEffect(() => {
        const q = nomQuery.trim();
        if (nomPick || q.length < 2) { setNomHits([]); return undefined; }
        let dead = false;
        setNomSeeking(true);
        // Debounced — a keystroke-per-request would hammer the directory for no benefit.
        const t = setTimeout(() => {
            fetch(`/api/marketplace/members?q=${encodeURIComponent(q)}`, { cache: "no-store" })
                .then((r) => r.json())
                .then((d) => { if (!dead) setNomHits((d?.members || []).slice(0, 6)); })
                .catch(() => { if (!dead) setNomHits([]); })
                .finally(() => { if (!dead) setNomSeeking(false); });
        }, 220);
        return () => { dead = true; clearTimeout(t); };
    }, [nomQuery, nomPick]);
    // Nominating and voting both come back with the refreshed election, so one handler covers the pair.
    const stockPost = async (body) => {
        setStockBusy(true);
        try {
            const r = await fetch("/api/marketplace/stockade", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
            const d = await r.json().catch(() => ({}));
            if (d?.phase) { setStockade((prev) => ({ ...(prev || {}), election: d })); setNomPick(null); setNomQuery(""); setNomCrime(""); }
            else if (d?.error) setStockFlash(d.error === "insufficient_gold" ? "Not enough gold — a nomination costs 250."
                : d.error === "already_nominated" ? "You have already put a name up this session."
                : d.error === "already_up" ? "They are already on the board."
                // The server hands back its own sentence for a rejected charge — it knows WHY it said no.
                : d.error === "bad_crime" ? (d.message || "Keep the charge clean.")
                : d.error === "no_such_member" ? "No member by that handle." : "That did not take.");
        } finally { setStockBusy(false); }
    };
    const [stockFlash, setStockFlash] = useState(null);
    useEffect(() => {
        let dead = false;
        // The whole payload, not just the occupied case. It used to drop everything when nobody was in the
        // stockade — which is exactly when the ELECTION is running and the plaza has the most to show.
        fetch("/api/marketplace/stockade").then((r) => r.json()).then((d) => { if (!dead) setStockade(d || null); }).catch(() => {});
        return () => { dead = true; };
    }, []);
    // Projectiles + the splats they leave. Fired OPTIMISTICALLY on tap, before the request resolves: a lobbed
    // tomato is the feedback, and waiting ~300ms for the server to agree makes the button feel broken. If the
    // request then fails we've shown a tomato for nothing, which costs nothing.
    const [flying, setFlying] = useState([]);
    const [splats, setSplats] = useState([]);
    const [hitFx, setHitFx] = useState(null); // "fruit" | "shame" — drives the recoil on the portrait
    const fxId = useRef(0);
    const lob = (kind) => {
        const id = ++fxId.current;
        if (kind === "fruit") {
            const n = 1 + Math.floor(Math.random() * 2); // one or two, so repeat taps don't look identical
            // PIXELS, not percentages. `translate()` resolves a % against the ELEMENT's own box, so a 30px
            // tomato offset by "-34%" travels about ten pixels and the lob looks like a twitch.
            const shots = Array.from({ length: n }, (_, i) => ({
                id: id * 10 + i,
                from: -120 + Math.random() * 240, // thrown from somewhere along the bottom edge
                to: -34 + Math.random() * 68,     // lands somewhere on him
                spin: Math.random() < 0.5 ? -520 : 520,
                delay: i * 90,
            }));
            setFlying((f) => [...f, ...shots]);
            shots.forEach((sh) => {
                setTimeout(() => {
                    setFlying((f) => f.filter((x) => x.id !== sh.id));
                    setSplats((sp) => [...sp, { id: sh.id, x: sh.to, y: -30 + Math.random() * 70 }]);
                    setHitFx("fruit");
                    setTimeout(() => setHitFx(null), 380);
                    setTimeout(() => setSplats((sp) => sp.filter((x) => x.id !== sh.id)), 2600);
                }, 520 + sh.delay);
            });
        } else {
            setHitFx("shame");
            setTimeout(() => setHitFx(null), 620);
        }
    };
    const stockAct = async (kind) => {
        if (stockBusy) return;
        // The key is a pardon, not a projectile — no throwing animation, and no daily-cap check, because it
        // is rationed by the week on the server rather than by a count this screen carries.
        if (kind !== "unlock" && (kind === "fruit" ? stockade?.fruit : stockade?.shame)?.used < (kind === "fruit" ? stockade?.fruit : stockade?.shame)?.max) lob(kind);
        setStockBusy(true);
        try {
            const r = await fetch("/api/marketplace/stockade", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ kind }) });
            const d = await r.json();
            if (d?.ok) {
                setStockade(d.occupant ? d : null);
                setStockFlash(kind === "unlock" ? `${d.freed} walks free.` : kind === "fruit" ? `SPLAT! +${d.xp} XP · +${d.gold} gold` : `+${d.xp} XP`);
                setTimeout(() => setStockFlash(null), kind === "unlock" ? 2600 : 1400);
            } else if (d?.error === "out_of_turns") {
                setStockFlash("That's your lot for today.");
                setTimeout(() => setStockFlash(null), 1600);
            }
        } catch { /* a failed tap just does nothing */ }
        setStockBusy(false);
    };
    const [raidEnemies, setRaidEnemies] = useState([]); // per-enemy {id,x,y,hp,hpMax,floats:[],dying}
    const [raidKills, setRaidKills] = useState(0);
    const [raidDamage, setRaidDamage] = useState(0);    // your total damage this raid (optimistic)
    const [raidProc, setRaidProc] = useState(null);     // weapon-skill callout {name,emoji,color,key}
    const [raidRecap, setRaidRecap] = useState(null);   // end-of-raid recap {gold,xp,kills,damage}
    const [duel, setDuel] = useState(null);             // active duel exchange { enemyId, foeArt, foeEmoji, name, win, events, reward }
    // The arena state for a raid bout being fought RIGHT HERE, over the street. Null the rest of the time, and
    // the mounted renderer draws nothing while it is.
    const [fight, setFight] = useState(null);
    const [bossOpen, setBossOpen] = useState(false);    // boss-raid battle modal open
    const [bossReward, setBossReward] = useState(null); // boss KILL completion reward { gold, xp, chest }
    const bossCdRef = useRef(false);
    const [shinyReward, setShinyReward] = useState(null); // claimed the hidden glint → { deco } | "gone"
    const shinyBusyRef = useRef(false);
    const [buffCele, setBuffCele] = useState(null); // hangout buff just earned → celebration { pct }
    const buffSeenRef = useRef(false);
    const [raidHaul, setRaidHaul] = useState({ xp: 0, gold: 0, drops: 0 }); // your running haul this skirmish raid (chests + scrap gear)
    const wasRaidingRef = useRef(false);
    const bossKillRef = useRef(false); // set when YOU land the killing blow, so the end-recap defers to bossReward
    const [raidCd, setRaidCd] = useState(false);        // duel cooldown
    const evIdRef = useRef(null);
    const raidWaveRef = useRef(1);
    const raidCdRef = useRef(false);
    const floatId = useRef(0);
    const sceneRef = useRef(null);
    const moveTimer = useRef(null);
    const chatClear = useRef(null);
    const lastTyping = useRef(0);
    const drag = useRef({ down: false, moved: false, startX: 0, startY: 0, lastX: 0, lastT: 0, vx: 0 });
    const momentumRef = useRef(0);

    // Measure the viewport so the camera can keep the player centered.
    useEffect(() => {
        const el = sceneRef.current; if (!el) return undefined;
        const set = () => setViewportW(el.clientWidth || 360);
        set();
        const ro = new ResizeObserver(set); ro.observe(el);
        return () => ro.disconnect();
    }, []);

    // Lock the page scroll while any Town overlay is open, so the background can't scroll underneath it.
    // `fight` counts as a modal: it is a full-screen layer, so the street beneath it must not scroll and the
    // scene's pointer handlers must not fire — else a tap aimed at Attack also walks your hero.
    // He changes his mind every eleven seconds. Eleven rather than a round ten so he never falls into step
    // with the crier beside him, which reads as the two of them being the same clock rather than two people.
    useEffect(() => {
        if (!gourd) return undefined;
        const t = setInterval(() => setGourdBark((n) => n + 1), 11000);
        return () => clearInterval(t);
    }, [gourd]);

    // ⚠️ THE DOOR IS MARKED KNOCKED BEFORE THE ANSWER COMES BACK, and then only ever marked, never unmarked.
    // The server's own insert is the lock (one row per door per day, ON CONFLICT DO NOTHING), so the worst a
    // double-tap can do is get `already_knocked` — and a marker that waits for the round trip is a marker you
    // can tap three times on a slow phone, which looks exactly like a reward that did not pay.
    // ── HE COMES OUT OF THE PAIL ─────────────────────────────────────────────────────────────────────
    // The payout is already banked by the time this runs — the server paid it the moment the pail was
    // tapped — so this is theatre and nothing else, and the card at the end is a RECEIPT rather than a
    // promise. That ordering matters: a member who closes the tab mid-run keeps the candy, and a run that
    // had to finish before anything was paid would be a reward you can lose by walking away.
    const runSnatcher = useCallback((door, candy, label) => {
        const post = doorPosts.find((p) => p.id === door);
        const x0 = post?.x ?? 50;
        // ⚠️ HE RUNS IN THE FOREGROUND, NOT ON THE PORCH LINE, and that is legibility rather than polish.
        // Filmed on the porch line he spent the middle second of his run inside the knot of the hero's
        // avatar, their name tag and the nearest NPC. He was drawn on top of them, so not hidden exactly --
        // but a white skeleton laid over a wolf and a farmer is a shape nobody can read. Down here he is the
        // only thing in that band of the street and he crosses clean in front of everybody.
        const top = Math.min((post?.top ?? GROUND + 2.2) + 11, GROUND + 14);
        snatchTimers.current.forEach(clearTimeout);
        snatchTimers.current = [];
        const hold = (fn, at) => snatchTimers.current.push(setTimeout(fn, at));
        setCrumbs([]);
        // One frame, as a percentage of the street. Everything he does is measured in these (see SNATCH_RUN),
        // so the run is the same run on a phone and on a laptop instead of being the same number of pixels of
        // a 4,800px street. Floored at a phone's share so a freak narrow window cannot shrink it to nothing.
        const frame = Math.max(7, (viewportW / Math.max(1, WORLD_W)) * 100);
        // ⚠️ HE IS MOUNTED BEFORE HE IS VISIBLE, with the pail still drawn over the top of him. The pail must
        // not become the tipped one until the frame he actually bursts out -- the first cut marked the door
        // knocked on tap, so the kicking pail turned into an empty tipped pail and THEN, 150ms later, a
        // skeleton faded in beside it. On film that middle frame is a hole exactly where the surprise is:
        // the thing you pressed vanished, and something unrelated arrived afterwards.
        setSnatch({ door, x: x0, top, flip: 1, ms: 0, out: false });
        snatcherSound();
        snatcherHaptic();
        hold(() => setSnatch((s) => (s ? { ...s, out: true } : s)), SNATCH_JOLT_MS);

        let x = x0;
        let at = SNATCH_JOLT_MS + SNATCH_POP_MS;
        let seed = 0;
        for (const leg of SNATCH_RUN) {
            const nx = clamp(x + leg.dx * frame, 3, 97);
            const flip = nx >= x ? 1 : -1;
            const from = x;
            const t0 = at;
            hold(() => setSnatch((s) => (s ? { ...s, x: nx, flip, ms: leg.ms } : s)), at);
            // The sweets coming out of the sack, dropped along the leg he is on. Positions are INTERPOLATED
            // from the schedule rather than read off the element: the element's x is a CSS transition, so the
            // DOM knows where he is and React does not -- and asking the DOM every 105ms during an animation
            // is a layout read per sweet, mid-animation, which is the one place it costs.
            for (let t = SNATCH_TRAIL_MS; t < leg.ms; t += SNATCH_TRAIL_MS) {
                const px = from + (nx - from) * (t / leg.ms);
                const id = (seed += 1);
                hold(() => setCrumbs((c) => [...c.slice(-13), {
                    id,
                    x: px - flip * 0.18,                       // out of the sack, which is behind him
                    top: top - 1.6,
                    art: BURST_ART[id % BURST_ART.length],
                    size: 11 + ((id * 7) % 6),
                    drift: (id % 2 ? 1 : -1) * (6 + ((id * 3) % 10)),
                }]), t0 + t);
            }
            at += leg.ms;
            x = nx;
        }

        // ⚠️ THE SACK GOES OVER. Twice the biggest doorstep burst, its own sound and its own shake. This one
        // payout is worth two hundred and fifty doors, so it is the one that must not look like a door.
        hold(() => {
            setBurst({ door, x, top: top - 3.4, at: Date.now(), bits: rollBurst(30, true, 44) });
            snatcherDropSound();
            knockHaptic({ candy: 20, chest: true });
        }, at);
        // And then he is gone -- off the side of the frame at a sprint, which is the PICTURE of "it got away"
        // that the card used to have to say in words.
        hold(() => setSnatch((s) => (s ? { ...s, x: clamp(x + SNATCH_FLEE.dx * frame, 3, 110), flip: 1, ms: SNATCH_FLEE.ms, fled: true } : s)), at + SNATCH_DUMP_MS);
        hold(() => {
            setSnatch(null);
            setCrumbs([]);
            setSnatchCard({ candy, label });
            if (typeof window !== "undefined") window.dispatchEvent(new Event("wolfden-hud-refresh"));
        }, at + SNATCH_DUMP_MS + SNATCH_FLEE.ms);
    }, [doorPosts, viewportW, WORLD_W]);

    const knock = useCallback(async (door) => {
        if (knocking || knocked.has(door)) return;
        setKnocking(door);
        setKnocked((k) => new Set(k).add(door));
        // ⚠️ THE SOUND AND THE SHAKE GO BEFORE THE REQUEST, NOT AFTER IT. A tap has to answer in the same
        // frame or it does not feel like a tap — waiting ~200ms for the server to confirm before making any
        // noise is the difference between a door and a form submission. The server cannot refuse a knock the
        // client already knows is unknocked (the marker is gone the moment you press it), so there is nothing
        // being promised here that can fail to arrive. The BURST waits, because its size is the payout.
        knockSound({ candy: 5 });
        knockHaptic({ candy: 5 });
        const d = await fetch("/api/marketplace/town", {
            method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ action: "knock", door }),
        }).then((r) => r.json()).catch(() => null);
        setKnocking(null);
        // ⚠️ THE SKELETON IS AN ANSWER TO A KNOCK, NOT A SECOND REQUEST. Nobody came to the door — the thing
        // in the bucket ran off with the sweets — so this branch replaces the bark and the handful entirely,
        // and the run plays instead. Driven off the SERVER's answer rather than off what the pail was
        // drawing, so a stale tab that still shows kicking legs cannot stage a 1,000-candy celebration for a
        // payout that did not happen.
        if (d?.ok && d.snatcher) {
            runSnatcher(door, Number(d.snatcher.candy) || 0, d.label || "");
            return;
        }
        if (d?.ok) {
            setBark({ door, line: d.line, candy: d.candy || 0, sweet: d.sweet || null, chest: Boolean(d.chest), trick: Boolean(d.trick) });
            setBurst({ door, at: Date.now(), bits: rollBurst(d.candy, Boolean(d.chest)) });
            // The second half of the sound, now that we know what actually came out of the bowl — the joke,
            // the right-sized handful, and the flourish for a sweet or a box.
            knockSound({ candy: d.candy || 0, trick: Boolean(d.trick), sweet: Boolean(d.sweet), chest: Boolean(d.chest) });
            if (d.chest) knockHaptic({ candy: d.candy || 0, chest: true });
            if (typeof window !== "undefined") window.dispatchEvent(new Event("wolfden-hud-refresh"));
        }
    }, [knocking, knocked, runSnatcher]);

    // Sweets are swept up once they have landed. Tied to the burst's own id so a second knock during the
    // first one's flight cannot clear the new spray with the old timer.
    useEffect(() => {
        if (!burst) return undefined;
        const t = setTimeout(() => setBurst((b) => (b && b.at === burst.at ? null : b)), 1500);
        return () => clearTimeout(t);
    }, [burst]);

    // One bus for the plaza, dropped when you leave it.
    useEffect(() => () => stopTownAudio(), []);

    // The answer hangs over the porch and then goes. Long enough to read two sentences out loud.
    useEffect(() => {
        if (!bark) return undefined;
        const t = setTimeout(() => setBark(null), 7000);
        return () => clearTimeout(t);
    }, [bark]);

    // ── ⚠️ EVERY OVERLAY IN THIS FILE, AND THE LIST IS CHECKED ─────────────────────────────────────
    // Luke: "When I tap to continue dialogue, my character moves in the background. This is the kind of
    // thing that you should be catching... I'm talking about a flaw in the process you use to create
    // features."
    //
    // This was ten names long and the file has thirteen overlays. actOpen, bossOpen and voteOpen were
    // missing, so tapping any of those three walked the hero and dragged the street behind the panel —
    // which is the exact bug the note below describes being fixed ONCE already, for whichever overlays
    // existed that day. A hand-written list cannot tell you it has stopped covering things.
    //
    // ⚠️ SO IT IS A RECORD, NOT AN EXPRESSION, and `npm run check:overlays` fails if any `*Open` /
    // `*Reveal` state in this file is absent from it. The list still has to be joined; what changed is
    // that forgetting is now a red gate instead of a bug Luke finds on his phone.
    const TOWN_OVERLAYS = {
        roster, menuFor, boardOpen, merchantOpen, gourdOpen, questOpen, smithOpen,
        stockOpen, gambleReveal, fight, actOpen, bossOpen, voteOpen,
    };
    const anyTownModal = Object.values(TOWN_OVERLAYS).some(Boolean);
    // …and stop the scene's own pointer handlers from firing while an overlay is up (else tapping a modal
    // button was walking the hero + scrolling the street behind the panel). Read via a ref so the [] -deps
    // pointer callbacks always see the live value.
    const modalOpenRef = useRef(false);
    modalOpenRef.current = anyTownModal;
    useEffect(() => {
        if (typeof document === "undefined" || !anyTownModal) return undefined;
        const prev = document.body.style.overflow;
        document.body.style.overflow = "hidden";
        return () => { document.body.style.overflow = prev; };
    }, [anyTownModal]);

    const load = useCallback(async () => {
        // Carry the town through the refresh — see the note in the route. Owner-only, checked server-side.
        // The prop first (the Grove mounts this with no query string of its own), then the URL for the page.
        const pv = previewRef.current
            || (typeof window !== "undefined" ? new URLSearchParams(window.location.search).get("town") : null);
        const r = await fetch(`/api/marketplace/town${pv ? `?town=${encodeURIComponent(pv)}` : ""}`, { cache: "no-store" }).catch(() => null);
        const d = r?.ok ? await r.json().catch(() => null) : null;
        if (!d) return;
        setState(d);
        setOthers((prev) => {
            const next = {};
            for (const p of d.players || []) {
                const cur = prev[p.id];
                const home = { x: p.x, y: p.y };
                if (p.walking) next[p.id] = { ...p, home, x: p.x, y: p.y, facing: p.facing, moving: cur ? dist(cur, p) > 1 : false, moveDist: cur ? dist(cur, p) : 0 };
                else if (cur) next[p.id] = { ...cur, ...p, home, x: cur.x, y: cur.y, facing: cur.facing };
                else next[p.id] = { ...p, home, moving: false, moveDist: 0 };
            }
            return next;
        });
    }, []);

    // Main town poll — the steady baseline cost, since every viewer runs it. Two things keep it honest:
    //   1. It only ticks while the tab is VISIBLE. It used to run forever, so a phone with the Town open and the
    //      screen off asked for the whole plaza every 4s all night. That was the bulk of ~944k invocations per
    //      billing period. Coming back to the tab refreshes instantly, so nothing feels stale.
    //   2. 4s while something is actually happening (a raid or boss is live), 8s when the plaza is idle.
    //      Avatars interpolate and wander client-side between updates, so idle at 8s looks identical.
    // 6s while something is happening, 15s when the plaza is idle. Avatars interpolate and wander client-side
    // between updates, so a slower tick looks the same — and this is the single highest-volume request in the
    // app, so the interval is the biggest lever on compute there is.
    // Nothing is polled while you are in a fight. The street underneath cannot be seen or touched, and a
    // reload landing mid-bout re-renders the whole scene behind the overlay for a picture nobody is looking
    // at. The way out of the fight reloads once, which is the only refresh that matters.
    const townPollMs = fight ? null : (state?.event ? 6000 : 15000);
    useVisiblePoll(frozen ? NOOP_POLL : load, townPollMs);

    // Ambient wander for idle players.
    useEffect(() => {
        const t = setInterval(() => {
            setOthers((prev) => {
                const next = { ...prev };
                for (const [id, p] of Object.entries(prev)) {
                    if (p.walking) continue;
                    if (Math.random() < 0.5) {
                        const nx = clamp((p.home?.x ?? p.x) + (Math.random() - 0.5) * 12, 3, 97);
                        const ny = clamp((p.home?.y ?? p.y) + (Math.random() - 0.5) * 6, 72, 86);
                        next[id] = { ...p, x: nx, y: ny, facing: nx < p.x ? -1 : 1, moving: true, moveDist: dist(p, { x: nx, y: ny }) };
                    } else if (p.moving) next[id] = { ...p, moving: false };
                }
                return next;
            });
        }, 2800);
        return () => clearInterval(t);
    }, []);

    // The foes come from the SERVER now (ev.swarm), so every client draws the same goblins in the same places and
    // can see who's locked onto each one. This used to be generated locally with Math.random() positions — which
    // is exactly why a raid felt like everyone fighting their own private copy of the swarm.
    useEffect(() => {
        const ev = state?.event;
        if (!ev || ev.defeated || ev.boss) {
            evIdRef.current = ev?.id ?? null;
            if (!ev || ev.boss) setRaidEnemies([]);
            return;
        }
        if (evIdRef.current !== ev.id) { evIdRef.current = ev.id; setRaidDamage(ev.myDamage || 0); }
        // ── THE KILL COUNT IS THE SERVER'S, NOT OURS ─────────────────────────────────────────────────
        // It used to be a local counter incremented by resolveSwing, which was the right place when a tap
        // WAS the kill. Tapping a raider opens a real bout now and the kill is booked by the arena engine,
        // so this counter was never touched again — the HUD read 0 all raid and the end-of-raid recap
        // announced "0 foes bested" to people who had cleared twenty. `myHits` is that same number kept
        // where it cannot drift: one row per member per event, written by duelRaidEnemy itself.
        setRaidKills(Number(ev.myHits) || 0);
        raidWaveRef.current = ev.swarm?.wave ?? 1;
        setRaidEnemies((prev) => (ev.swarm?.enemies || []).map((e) => {
            // Keep any in-flight death animation / damage floats for a foe we already know about.
            const was = prev.find((x) => String(x.id) === String(e.id));
            return { ...e, floats: was?.floats || [], dying: was?.dying || false };
        }));
    }, [state?.event]); // eslint-disable-line react-hooks/exhaustive-deps

    const walkToWorld = useCallback((worldXPct, worldYPct) => {
        setPanExtra(0); // walking re-centres the camera on you
        setMe((m) => {
            const x = clamp(worldXPct, 1, 99);
            const y = clamp(worldYPct ?? m.y, 74, 90);
            const facing = x < m.x ? -1 : 1;
            const d = dist(m, { x, y });
            clearTimeout(moveTimer.current);
            moveTimer.current = setTimeout(() => {
                fetch("/api/marketplace/town", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ x, y, facing }) }).catch(() => {});
            }, 250);
            return { ...m, x, y, facing, moving: true, moveDist: d };
        });
    }, []);

    // Camera = follow you, plus any manual drag-to-pan, clamped to the world.
    const maxScroll = Math.max(0, WORLD_W - viewportW);
    const followCam = clamp((me.x / 100) * WORLD_W - viewportW / 2, 0, maxScroll);
    const cameraPx = clamp(followCam + panExtra, 0, maxScroll);

    // Pointer: a DRAG pans the street (free look, with flick momentum); a TAP walks you there.
    const onPointerDown = useCallback((e) => {
        if (modalOpenRef.current) return; // an overlay is up — don't let the street react behind it
        cancelAnimationFrame(momentumRef.current); // stop any glide
        drag.current = { down: true, moved: false, startX: e.clientX, startY: e.clientY, lastX: e.clientX, lastT: e.timeStamp || 0, vx: 0, captured: false, id: e.pointerId };
        // NOTE: capture is deliberately NOT taken here — see onPointerMove. Capturing on pointerdown retargets
        // the pointerup to the scene, and a MOUSE click is dispatched to the common ancestor of down and up, so
        // every button in Town stopped receiving click on desktop. Touch pointers are implicitly captured to
        // their own target already, which is why phones were unaffected and this hid for so long.
    }, []);
    const onPointerMove = useCallback((e) => {
        const d = drag.current; if (!d.down) return;
        const dx = e.clientX - d.lastX;
        // Treat as a horizontal pan as soon as it's mostly-horizontal (low threshold = less friction to start).
        if (!d.moved && Math.abs(e.clientX - d.startX) > 4 && Math.abs(e.clientX - d.startX) > Math.abs(e.clientY - d.startY) * 0.8) {
            d.moved = true; setDragging(true);
            // Only NOW take the pointer — once this is a pan there is no click to preserve, and capture is what
            // keeps the drag tracking when the cursor leaves the scene mid-flick.
            try { e.currentTarget.setPointerCapture(e.pointerId); d.captured = true; } catch { /* ok */ }
        }
        if (d.moved) {
            const t = e.timeStamp || 0;
            const dt = Math.max(1, t - d.lastT);
            d.vx = dx / dt; // px per ms — for the release flick
            d.lastX = e.clientX; d.lastT = t;
            setPanExtra((p) => clamp(followCam + p - dx, 0, maxScroll) - followCam);
        }
    }, [followCam, maxScroll]);
    const onPointerUp = useCallback((e) => {
        const d = drag.current; d.down = false;
        if (d.captured) { try { e.currentTarget.releasePointerCapture(d.id); } catch { /* ok */ } d.captured = false; }
        if (d.moved) {
            // Flick momentum: keep gliding (with the camera transition OFF the whole time, so it tracks the
            // finger 1:1 like a native scroll instead of easing every frame) until it decays out.
            let v = d.vx * 16; // ≈ px per frame
            const glide = () => {
                v *= 0.94;
                if (Math.abs(v) < 0.4) { setDragging(false); return; }
                setPanExtra((p) => clamp(followCam + p - v, 0, maxScroll) - followCam);
                momentumRef.current = requestAnimationFrame(glide);
            };
            if (Math.abs(v) > 0.8) { momentumRef.current = requestAnimationFrame(glide); } // keep dragging=true → no transition
            else setDragging(false);
            return; // was a pan, not a tap
        }
        setDragging(false);
        // Doors, avatars, NPCs, enemies and any button/link handle themselves — don't ALSO walk the hero there.
        if (e.target.closest("button, a, .tw-av")) return;
        const rect = sceneRef.current?.getBoundingClientRect(); if (!rect) return;
        const worldX = ((e.clientX - rect.left + cameraPx) / WORLD_W) * 100;
        const worldY = ((e.clientY - rect.top) / rect.height) * 100;
        walkToWorld(worldX, worldY);
    }, [cameraPx, followCam, maxScroll, walkToWorld]);


    // Fire-and-forget town action (chat / typing).
    const postAction = useCallback((payload) => {
        fetch("/api/marketplace/town", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(payload) }).catch(() => {});
    }, []);
    // Pop my own speech bubble immediately (optimistic), auto-clearing so it matches the ~8s server window.
    const showMyChat = useCallback((text) => {
        setMyChat(text);
        clearTimeout(chatClear.current);
        chatClear.current = setTimeout(() => setMyChat(null), 7000);
    }, []);
    // ── AND THE PLAZA SEES IT ────────────────────────────────────────────────────────────────────────────
    // SoullessShiitake: "ive always found it kind of odd that pressing the wave button, doesnt wave to
    // another player, you have to press their name."
    //
    // It waved at nobody. This set a flag on your own avatar for 1.6 seconds and stopped there — no post, no
    // message, nothing that left the browser — so you waved, watched yourself wave, and everybody else in the
    // room saw a person standing still. The seven emoji buttons sitting immediately beside it in the same row
    // all go through quickEmote and DO reach the plaza; the wave was the odd one out, which is exactly why it
    // reads as broken rather than as decoration.
    //
    // It sends the same 👋 the emoji row would, so the room gets a bubble, and it still plays the animation
    // on your own hero because that part was never wrong. Waving at a PERSON by tapping their name is a
    // different, more pointed thing and is untouched.
    const wave = useCallback(() => {
        setMe((m) => ({ ...m, wave: true }));
        setTimeout(() => setMe((m) => ({ ...m, wave: false })), 1600);
        showMyChat("👋");
        postAction({ action: "chat", body: "👋" });
    }, [showMyChat, postAction]);
    const sendChat = useCallback((e) => {
        if (e) e.preventDefault();
        const body = chatText.trim();
        if (!body) return;
        setChatText("");
        showMyChat(body.slice(0, 200));
        setPendingChat((p) => [...p, { id: `pending-${Date.now()}`, body, at: Date.now(), mine: true, pending: true }]);
        postAction({ action: "chat", body });
    }, [chatText, showMyChat, postAction]);
    const quickEmote = useCallback((emoji) => { showMyChat(emoji); postAction({ action: "chat", body: emoji }); }, [showMyChat, postAction]);
    const onChatChange = useCallback((e) => {
        setChatText(e.target.value);
        const now = Date.now();
        if (now - lastTyping.current > 2500) { lastTyping.current = now; postAction({ action: "typing" }); } // throttle typing pings
    }, [postAction]);
    // Contribute gold to a Town Development project, then refresh the coin HUD + town state.
    const contribute = useCallback(async (projectId, amount) => {
        const proj = (state?.projects || []).find((p) => p.id === projectId); // capture name + the perk it's leveling INTO
        setContribBusy(projectId);
        const r = await fetch("/api/marketplace/town", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ action: "project_contribute", projectId, amount }) }).then((x) => x.json()).catch(() => null);
        setContribBusy(false);
        if (r?.ok) {
            try { window.dispatchEvent(new Event("wolfden-hud-refresh")); } catch { /* ok */ }
            if (r.leveledTo) { // it crossed a level — celebrate the shared upgrade so it doesn't happen silently
                setLevelUp({ name: proj?.name || "The town", level: r.leveledTo, perk: proj?.perkNext || null });
                clearTimeout(levelUpClear.current);
                levelUpClear.current = setTimeout(() => setLevelUp(null), 6000);
            }
            load();
        }
    }, [load, state?.projects]);
    // Wishing Well: toss a coin (once/day) at the plaza fountain to claim the town's daily blessing of gold.
    const claimWell = useCallback(async () => {
        if (wishBusy) return;
        setWishBusy(true);
        const r = await fetch("/api/marketplace/town", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ action: "well_claim" }) }).then((x) => x.json()).catch(() => null);
        setWishBusy(false);
        if (r?.ok) {
            try { window.dispatchEvent(new Event("wolfden-hud-refresh")); } catch { /* ok */ }
            setWellFx({ gold: r.gold, xp: r.xp });
            clearTimeout(wellClear.current);
            wellClear.current = setTimeout(() => setWellFx(null), 4500);
            load();
        }
    }, [wishBusy, load]);
    // Tap a raid enemy: 1s cooldown, server computes your real (stat-based) damage + crit + weapon-skill proc.
    // Apply it to THAT enemy's HP bar with a floating number; kill it when its bar empties; recap on the win.
    // Click a foe → a back-and-forth DUEL (like the ship battles). The server resolves the exchange; we open the
    // duel modal to animate it, then reward. On a win the foe falls + the field resyncs (fresh foes keep coming).
    // Tapping a foe opens the TIMING swing; the duel only resolves once they've taken their shot, so a kill is
    // skill rather than a stat roll. Same bands as the Forge anvil and the golem, so the feel carries across.
    const [swing, setSwing] = useState(null); // { enemyId, foeArt } while the bar is up
    const [raidNote, setRaidNote] = useState(null);   // why a tap did nothing — said out loud, never swallowed
    const startDuel = useCallback(async (enemyId, foeArt) => {
        const ev = state?.event; if (!ev || raidCdRef.current || duel || swing) return;
        // Carry the archetype through so the swing screen can say what you've picked a fight with.
        const foe = (ev.swarm?.enemies || []).find((e) => String(e.id) === String(enemyId)) || null;
        // ── THE TIMING BAR IS GONE ───────────────────────────────────────────────────────────────────────
        // Tapping a raider used to open a one-swing accuracy game, graded on how close to the centre you
        // tapped — your class, your tree and your skills had nothing to do with it. It claims the foe and
        // opens a REAL bout now, on the same engine and the same screen the Arena uses, because a second
        // combat system is how two parts of a game end up disagreeing about what Might does.
        //
        // ONE BOUT UI, MOUNTED HERE. That was always the right half of the idea; the other half — sending the
        // player to /marketplace/arena to get it — was the mistake. A raid is a thing you do IN the plaza, and
        // walking them out of it lost them the wave, lost them the way back, and had at least one member
        // conclude a raid was a single fight because the Arena is where it left them.
        //
        // ArenaClient is mounted below in `boutOnly` mode: it is the same renderer, drawing the same bout off
        // the same row, as a fixed full-screen layer over the street. Nothing is copied and nothing navigates.
        setSwing({ enemyId, foeArt: foeArt || null, label: foe?.label || null, hint: foe?.hint || null, tint: foe?.tint || null, opening: true });
        const r = await fetch("/api/marketplace/town", {
            method: "POST", headers: { "content-type": "application/json" },
            body: JSON.stringify({ action: "engage", eventId: ev.id, enemyId }),
        }).then((x) => x.json()).catch(() => null);
        // `engage` hands back the whole arena state, which is what the fight renderer needs to draw YOUR
        // fighter and not just the foe.
        if (r?.ok) {
            setSwing(null);
            // The foe you tapped was already claimed and the server handed you a free one instead. Said out
            // loud, because otherwise you tap a bandit on the left and find yourself fighting one on the right.
            // setRaidNote, not setNotice — that one belongs to BossRaidModal, a different component.
            // Cleared on the same 2.6s timer every other raid message uses.
            if (r.redirected) {
                setRaidNote("That one was taken — you're on another.");
                setTimeout(() => setRaidNote(null), 2600);
            }
            setFight(r);
            return;
        }
        setSwing(null);
        // ── WALKING BACK INTO A FIGHT YOU STEPPED OUT OF ─────────────────────────────────────────────────
        // The fight screen has an exit door, and out here it hands the street back with the bout still open
        // on your row. Tapping a raider then answers `bout_in_progress`, which used to be a dead end: the
        // message told you to finish a fight you had no way to reach. Fetch the live arena state and re-mount
        // it instead — it is the same bout, so this resumes rather than starting anything.
        if (r?.error === "bout_in_progress") {
            const st = await fetch("/api/marketplace/arena", { cache: "no-store" }).then((x) => x.json()).catch(() => null);
            if (st?.bout && !st.bout.over) { setFight(st); return; }
        }
        // ── SAY WHAT ACTUALLY HAPPENED ───────────────────────────────────────────────────────────────────
        // Every error that was not `bout_in_progress` fell through to "That one is already taken", so while
        // the ring was shut for the combat rebuild EVERY tap on EVERY foe reported that somebody else had
        // claimed it. Four members spent an evening believing the raid was fully taken by each other —
        // JT: "Can't attack any of these little guys", GrayKitsune: "Everything just says already taken",
        // Sunflower Jinxx: "every mob is taken". Nobody had taken anything; the ring was closed.
        const RAID_ERRORS = {
            bout_in_progress: "Finish the fight you are already in first.",
            combat_closed: "The ring is shut while combat is rebuilt — the raid keeps until it opens.",
            already_dead: "That one is already down.",
            no_event: "This raid has finished.",
            not_signed_in: "Sign in to join the raid.",
        };
        setRaidNote(RAID_ERRORS[r?.error]
            || (r?.who ? `${r.who} is already on that one.` : "That one is already taken."));
        setTimeout(() => setRaidNote(null), 2600);
    }, [state?.event, duel, swing]);

    // Resolve the duel with the swing's distance-from-centre; the server grades and clamps it.
    const resolveSwing = useCallback(async (enemyId, foeArt, dist) => {
        const ev = state?.event; if (!ev) return;
        setSwing(null);
        raidCdRef.current = true; setRaidCd(true);
        setTimeout(() => { raidCdRef.current = false; setRaidCd(false); }, 700);
        const r = await fetch("/api/marketplace/town", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ action: "duel", eventId: ev.id, enemyId, dist }) }).then((x) => x.json()).catch(() => null);
        if (!r?.ok) return; // too_fast / no_event
        if (r.win && typeof r.wins === "number") setRaidKills(r.wins);
        if (r.win && r.reward) setRaidHaul((h) => ({ xp: h.xp + (r.reward.xp || 0), gold: h.gold + (r.reward.coin || 0), drops: h.drops + ((r.reward.loot || []).length || 0) }));
        // ── THE BODY THAT FALLS IS THE ONE THE SERVER HIT ────────────────────────────────────────────────
        // `r.struck` is the foe the blow actually landed on. It is normally the one tapped, but engageEnemy
        // redirects when yours is dead or held, and closeDuel marks `d.enemyId` dying — so on a redirect the
        // plaza used to animate the wrong body and leave the real corpse standing until the next poll.
        setDuel({ enemyId: r.struck ?? enemyId, foeArt: foeArt || null, foeEmoji: r.foeEmoji || ev.emoji, name: ev.name, win: r.win, events: r.events || [], reward: r.reward || { xp: 0, coin: 0, loot: [] }, grade: r.grade || null, gradeLabel: r.gradeLabel || null, capped: Boolean(r.capped), cleared: r.cleared || null });
        // And say it out loud, the same way the engage path does — otherwise you swing at a bandit on the left
        // and a different one falls over with no explanation.
        if (r.redirected) { setRaidNote("That one was already down — you hit another."); setTimeout(() => setRaidNote(null), 2600); }
    }, [state?.event]);
    const closeDuel = useCallback(() => {
        const d = duel; setDuel(null);
        if (d?.win) {
            setRaidEnemies((prev) => prev.map((en) => (en.id === d.enemyId ? { ...en, dying: true } : en)));
            try { window.dispatchEvent(new Event("wolfden-hud-refresh")); } catch { /* ok */ }
        }
        setTimeout(() => load(), 350);
    }, [duel, load]);
    // BOSS RAID: strike the shared boss. Returns the server result so the modal can float damage + drain the bar.
    // `dist` is how far the timing marker was from centre when they swung; the server grades it.
    const bossStrike = useCallback(async (dist = null) => {
        const ev = state?.event;
        if (!ev) return { ok: false, error: "no_boss" };
        // Anti-spam ONLY — matched to the server's BOSS_STRIKE_THROTTLE_MS (750ms), never above it. This used to
        // be a flat 2500ms, which was stricter than EVERY grade cooldown the swing bar re-arms on (pixel 1000 …
        // miss 2400). So the bar would say "ready", the tap would buzz and start a fresh cooldown, and this
        // would silently drop the strike on the floor — worst on the best-timed hits, which had a 1.5s dead
        // window. Rejections are also now REPORTED rather than returned as a bare null.
        if (bossCdRef.current) return { ok: false, error: "too_fast" };
        bossCdRef.current = true; setTimeout(() => { bossCdRef.current = false; }, BOSS_STRIKE_MIN_GAP_MS);
        const r = await fetch("/api/marketplace/town", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ action: "boss_strike", eventId: ev.id, dist }) }).then((x) => x.json()).catch(() => null);
        if (r?.ok) {
            try { window.dispatchEvent(new Event("wolfden-hud-refresh")); } catch { /* ok */ }
            if (r.killed) { bossKillRef.current = true; setBossOpen(false); setBossReward(r.reward || { gold: 0, xp: 0 }); setTimeout(() => load(), 500); }
        }
        return r;
    }, [state?.event, load]);
    // While the boss modal is open, poll faster so the shared HP bar reflects everyone's hits. 2s per viewer
    // was a big slice of the invocation spike; 4s still feels live because the bar animates between updates.
    useVisiblePoll(load, bossOpen ? 4000 : null, { leading: false });
    // If the boss dies (event clears) while the modal's open, close it.
    useEffect(() => { if (bossOpen && (!state?.event || state.event.defeated || !state.event.boss)) setBossOpen(false); }, [bossOpen, state?.event]);
    // RAID CONCLUSION — the dopamine moment. When a raid ENDS (event goes away), pop a recap so it never just
    // hangs at 0:00. A boss YOU felled shows its own reward modal, so skip the recap then.
    const wasBossRef = useRef(false);
    useEffect(() => {
        const active = Boolean(state?.event && !state.event.defeated);
        if (!wasRaidingRef.current && active) { setRaidHaul({ xp: 0, gold: 0, drops: 0 }); setRaidKills(0); } // new raid → reset
        if (active) wasBossRef.current = Boolean(state.event.boss);
        if (wasRaidingRef.current && !active) {
            if (!bossKillRef.current) setRaidRecap({ kills: raidKills, xp: raidHaul.xp, gold: raidHaul.gold, drops: raidHaul.drops, boss: wasBossRef.current });
            bossKillRef.current = false;
        }
        wasRaidingRef.current = active;
    }, [state?.event]); // eslint-disable-line react-hooks/exhaustive-deps

    // The SERVER-side itemised recap. The old client-accumulated one was skipped entirely on a boss kill, so
    // anyone who didn't land the final blow saw nothing — no damage, no rewards. This arrives in town state for
    // everyone who took part, so it also survives a refresh.
    const [bossRecap, setBossRecap] = useState(null);
    const seenRecapRef = useRef(null);
    // Closing the recap has to be recorded SERVER-side. seenRecapRef alone lives and dies with this component,
    // so a refresh (or walking back into the Town) inside the 10-minute recap window re-opened it every time
    // with no way to dismiss it for good.
    const dismissRecap = useCallback(() => {
        const id = bossRecap?.eventId;
        setBossRecap(null);
        if (id) {
            seenRecapRef.current = id;
            fetch("/api/marketplace/town", {
                method: "POST", headers: { "content-type": "application/json" },
                body: JSON.stringify({ action: "recap_seen", eventId: id }),
            }).catch(() => { /* the local ref still covers this session */ });
        }
    }, [bossRecap?.eventId]);
    useEffect(() => {
        const rc = state?.raidRecap;
        if (!rc) return;
        // A "you just missed it" notice is not a recap — no board, no payout, nothing to mark seen. It is
        // rendered as a plain line in the plaza (see below) and must not go anywhere near the podium, which
        // would otherwise sit waiting for a `settled` flag that will never arrive.
        if (rc.missed) return;
        // Belt and braces on the payout race (the server now withholds the recap until rewards are settled):
        // if a recap somehow arrives with nothing itemised, don't burn the "seen" marker on it — let a later
        // poll replace it. Freezing on the first payload is what made an empty recap permanent.
        const settled = Boolean(rc.me?.rewarded || rc.me?.gold || rc.me?.xp || rc.me?.chest);
        if (seenRecapRef.current === rc.eventId && settled) return;
        if (settled) seenRecapRef.current = rc.eventId;
        setBossRecap(rc);
        setRaidRecap(null); // the server recap supersedes the thin client one
        // Felling a raid boss is the biggest thing that happens in the Town — make it land in the hand too,
        // longer for the podium. Best-effort; plenty of browsers have no vibrate.
        if (settled && rc.killed) {
            try {
                const podium = rc.me?.rank && rc.me.rank <= 3;
                navigator.vibrate?.(podium ? [40, 60, 40, 60, 90] : [30, 70, 55]);
            } catch { /* no haptics here */ }
        }
    }, [state?.raidRecap]);
    // Owner test control: spawn an event from inside the Town (real trigger is the admin app).
    const spawnEvent = useCallback(async (kind) => {
        await fetch("/api/marketplace/town", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ action: "spawn_event", kind }) }).catch(() => {});
        load();
    }, [load]);
    // Owner test control: force-end the active raid (so you can spawn a fresh one without waiting the timer out).
    const endEvent = useCallback(async () => {
        setBossOpen(false);
        await fetch("/api/marketplace/town", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ action: "end_event" }) }).catch(() => {});
        load();
    }, [load]);

    // Tap the hidden shiny glint → race everyone to claim it. First tap wins a source-exclusive decoration.
    const claimShiny = useCallback(async () => {
        if (shinyBusyRef.current || !state?.shiny) return;
        shinyBusyRef.current = true;
        const r = await fetch("/api/marketplace/town", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ action: "claim_shiny", shinyId: state.shiny.id }) }).then((x) => x.json()).catch(() => null);
        shinyBusyRef.current = false;
        // The WHOLE result — this kept only `deco`, so the gold/XP/chest chips on the card never rendered.
        if (r?.ok) { setShinyReward({ deco: r.deco, haul: r.haul, gold: r.gold, xp: r.xp, chest: r.chest }); try { window.dispatchEvent(new Event("wolfden-hud-refresh")); } catch { /* ok */ } }
        else setShinyReward("gone");
        load();
    }, [state?.shiny, load]);

    // Hangout buff earned → celebrate ONCE (justGranted fires for a single poll; guard against re-showing).
    useEffect(() => {
        if (state?.hangout?.justGranted && !buffSeenRef.current) {
            buffSeenRef.current = true;
            setBuffCele({ pct: state.hangout.pct || 5 });
            setTimeout(() => setBuffCele(null), 6000);
        }
        if (!state?.hangout?.active) buffSeenRef.current = false; // reset so the NEXT earn can celebrate again
    }, [state?.hangout?.justGranted, state?.hangout?.active, state?.hangout?.pct]);

    const you = state?.you;

    // ── THE LOG THE COMPOSER IS SITTING UNDER ───────────────────────────────────────────────────────────
    // Server rows, plus anything of mine still in flight. A pending row retires the moment the real one
    // comes back with the same text, and expires on its own after fifteen seconds so a dropped post cannot
    // leave a message on screen that the plaza never received — saying it sent when it did not is the same
    // lie as saying nothing, pointed the other way.
    const chatRows = useMemo(() => {
        const rows = state?.chatLog || [];
        if (!pendingChat.length) return rows;
        const seen = new Set(rows.filter((m) => m.mine).map((m) => String(m.body)));
        const live = pendingChat.filter((p) => !seen.has(p.body) && Date.now() - p.at < 15000);
        return live.length ? [...rows, ...live.map((p) => ({ ...p, name: "You", sprite: you?.sprite || null, flip: you?.flip }))] : rows;
    }, [state?.chatLog, pendingChat, you?.sprite, you?.flip]);

    // Sweep retired pendings out of state so the list does not grow for a long session.
    useEffect(() => {
        if (!pendingChat.length) return undefined;
        const seen = new Set((state?.chatLog || []).filter((m) => m.mine).map((m) => String(m.body)));
        const keep = pendingChat.filter((p) => !seen.has(p.body) && Date.now() - p.at < 15000);
        if (keep.length !== pendingChat.length) setPendingChat(keep);
        const t = setTimeout(() => setPendingChat((cur) => cur.filter((p) => Date.now() - p.at < 15000)), 4000);
        return () => clearTimeout(t);
    }, [state?.chatLog, pendingChat]);
    const art = state?.art || {};

    // ── ⚠️ ART CAN BE THEMED PER TOWN, AND FALLS BACK WHEN IT IS NOT ──────────────────────────────
    // Luke: "we need to redo them all to have them all thematically match where they're at so they don't
    // clash so much with the environment."
    //
    // A gold wolf fountain is right for Rootwood and absurd on a lava flat. So every themeable piece asks
    // for `<townId>_<key>` first and falls back to the shared one — which means the seven towns can be
    // redressed ONE PIECE AT A TIME without a broken window in between, exactly the way the per-layer
    // ground fallback already works. The same pattern the Hallowe'en dressing uses (hw_bld_*), pointed at
    // place instead of season.
    const themed = useCallback(
        (key) => (town ? art[`${town.id}_${key}`]?.url : null) || art[key]?.url || null,
        [town, art],
    );


    // ⚠️ BELOW `art`, AND THAT IS NOT A STYLE CHOICE. Sitting above it this read `art` in its own
    // dependency array during render, which is a temporal-dead-zone access: every visit to the plaza
    // threw "Cannot access 'art' before initialization" and rendered nothing at all. The build and all
    // five gates passed on it — only opening the page found it.
    // ⚠️ THE SWEETS ARE FETCHED BEFORE THE FIRST KNOCK, NOT DURING IT. A burst lasts about a second; a cold
    // sprite fetch takes longer than that on a phone, so without this the first door of the night pays in
    // invisible candy and every one after it looks fine — the worst possible order for a reward.
    useEffect(() => {
        if (!gourd || typeof window === "undefined") return;
        for (const k of BURST_ART) {
            const u = art[k]?.url;
            if (u) { const im = new Image(); im.src = u; }
        }
    }, [gourd, art]);
    // Which parallax bands are wearing art that was PAINTED for night. Those must not also be filtered down to
    // night — that is the double-darkening that turned the dressed buildings blue, and it is exactly the
    // mismatch Luke spotted between the moon and the rooftops.
    const litForNight = spooky
        ? ["mid", "fg", "depth1", "depth3"].filter((k) => art[`hw_${k}`]?.url)
        : [];
    const layered = Boolean(art.sky?.url && art.cobble?.url); // parallax sky + tiling cobble (reliable) vs legacy wide bg
    const projects = state?.projects || [];
    const townBonuses = state?.bonuses || {};
    const well = state?.well || null; // Wishing Well daily-claim state { gold, xp, claimedToday } | null until funded
    // The well is laid out WITH the buildings (server-side) so it can't be drawn on top of one — it used to be
    // pinned at a hardcoded 20%, which is exactly where an evenly-spaced row of ~11 buildings puts the third.
    const wellX = Number(state?.wellX) || 20;
    // Per-building counts of what's waiting, computed server-side so the pill in the nav and the pins on the
    // buildings can never disagree about how much there is to do.
    const todo = state?.todo || { total: 0, byBuilding: {} };
    const canWish = Boolean(well && !well.claimedToday);
    const raidActive = Boolean(state?.event && !state.event.defeated); // during a raid: hide NPCs + lock the buildings
    const marketDay = Boolean(state?.store?.open) && !raidActive; // physical shop open → the plaza celebrates "Market Day"
    const effDepth = 6; // every parallax skyline band is on by default now (no funding gate)
    const otherList = useMemo(() => Object.values(others), [others]);
    // The Town Crier's rotating live announcements (assembled from the current town state).
    const crierLines = useMemo(() => {
        const lines = [];
        if (state?.event) lines.push(`${state.event.name} in the plaza — to arms!`);
        if (state?.store?.open) lines.push(`The Den is OPEN til ${state.store.closesLabel} — come on down!`);
        else if (state?.store?.nextOpenLabel) lines.push(`Shop's closed — opens ${state.store.nextOpenLabel}!`);
        lines.push(`${state?.onlineCount ?? 1} wolves about the Den tonight!`);
        const nextProj = (state?.projects || []).find((p) => !p.maxed);
        if (nextProj) lines.push(`Chip in to grow the ${nextProj.name}!`);
        lines.push("The tavern's warm — pull up a stool!");
        lines.push("Hear ye! Fresh happenings on the board!");
        return lines;
    }, [state?.event, state?.onlineCount, state?.projects]);
    useEffect(() => { const t = setInterval(() => setCrierMsg((m) => m + 1), 4500); return () => clearInterval(t); }, []);
    // Buy a chest from the Traveling Merchant.
    const buyChest = useCallback(async (tier) => {
        setMerchantBusy(true);
        const r = await fetch("/api/marketplace/town", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ action: "merchant_buy", tier }) }).then((x) => x.json()).catch(() => null);
        setMerchantBusy(false);
        if (r?.ok) { setMerchantFlash(`🎁 Bought a ${r.label}! Open it over in your Gear.`); try { window.dispatchEvent(new Event("wolfden-hud-refresh")); } catch { /* ok */ } load(); }
        else setMerchantFlash(r?.error === "insufficient_gold" ? "Not enough gold, friend." : r?.error === "daily_limit" ? "You've bought your fill of that chest today — come back tomorrow." : "Couldn't buy that.");
    }, [load]);
    // High-roller table: gamble 1,000 gold on a random piece of gear (rarely up to Tier 4). Drives a full-screen
    // suspense→reveal so the surprise actually LANDS: dice tumble ≥1.6s, then a rarity-colored burst reveal.
    const gambleGear = useCallback(async () => {
        if (merchantBusy) return;
        setMerchantBusy(true);
        setMerchantFlash(null);
        setGambleReveal({ phase: "rolling" });
        const started = (typeof performance !== "undefined" ? performance.now() : 0);
        const r = await fetch("/api/marketplace/town", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ action: "merchant_gamble" }) }).then((x) => x.json()).catch(() => null);
        const wait = Math.max(0, 1650 - ((typeof performance !== "undefined" ? performance.now() : 0) - started)); // let the dice tumble a beat
        setTimeout(() => {
            setMerchantBusy(false);
            if (r?.ok) {
                setGambleReveal({ phase: "reveal", item: r.item || null, dupeAll: Boolean(r.dupeAll), refund: r.refund || 0 });
                try { window.dispatchEvent(new Event("wolfden-hud-refresh")); } catch { /* ok */ } load();
            } else {
                setGambleReveal(null);
                setMerchantFlash(r?.error === "insufficient_gold" ? "That table's 1,000 gold, friend." : "The dice wouldn't roll.");
            }
        }, wait);
    }, [load, merchantBusy]);
    // Claim a completed town bounty from the quest-giver.
    const claimQuest = useCallback(async (key) => {
        setQuestBusy(true);
        const r = await fetch("/api/marketplace/town", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ action: "quest_claim", key }) }).then((x) => x.json()).catch(() => null);
        setQuestBusy(false);
        if (r?.ok) { setQuestFlash(`+${r.reward} gold — ${r.label} done!`); try { window.dispatchEvent(new Event("wolfden-hud-refresh")); } catch { /* ok */ } load(); }
        else setQuestFlash("That bounty isn't ready yet.");
    }, [load]);
    const questsClaimable = useMemo(() => (state?.quests || []).filter((q) => q.done && !q.claimed).length, [state?.quests]);
    // Owner: toggle the auto opening-events cron.
    const toggleEventsLive = useCallback(async () => {
        await fetch("/api/marketplace/town", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ action: "set_events_live", on: !state?.eventsLive }) }).catch(() => {});
        load();
    }, [state?.eventsLive, load]);
    // Owner: whether game announcements also ring the ledger app. Off by default — the owner's member account
    // already gets these in the browser, so leaving it on delivered every raid twice, into the app that carries
    // orders and customer messages.
    const toggleOwnerGamePush = useCallback(async () => {
        await fetch("/api/marketplace/town", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ action: "set_owner_game_push", on: !state?.ownerGamePush }) }).catch(() => {});
        load();
    }, [state?.ownerGamePush, load]);
    const camDur = clamp((me.moveDist || 0) * 0.05, 0.4, 2.6);

    if (state && state.signedIn === false) {
        return <section className="card"><p className="muted" style={{ margin: 0 }}>🏘️ Sign in to enter the Wolf Den Town.</p></section>;
    }

    // Stepped inside the Tavern — swap the plaza for the cozy interior.
    if (inTavern) {
        return (
            <div className="stack reveal">
                {/* ── THE TAVERN, DRESSED ──────────────────────────────────────────────────────────────
                    The same room with the lights changed, not a different room: bar, fireplace, beams and
                    tables all stay where they were, so a member walks into the tavern they know and finds it
                    decorated. Falls back to the ordinary room whenever the haunted art has not been drawn,
                    which reads as "no costume" rather than as a broken image.

                    ⚠️ THE NEAR FLOOR HAD TO STAY EMPTY. Characters stand at FLOOR_Y = 95% — the very bottom
                    edge — so a stool painted in the foreground puts the barkeep inside the furniture. The
                    generator measures the bottom band against the shipping room's own score rather than
                    trusting the prompt to keep it clear (scripts/gen-tavern-haunted.mjs). */}
                <TavernInterior bgUrl={(spooky && art.tavern_interior_haunted?.url) || art.tavern_interior?.url} diceUrl={art.dice?.url} npcArt={{ barkeep: art.barkeep?.url, gambler: art.gambler?.url, cardsharp: art.cardsharp?.url }} iconArt={{ pint: art.tavern_pint?.url, round: art.tavern_round?.url }} me={you ? { sprite: you.sprite, flip: you.flip } : null} onLeave={() => setInTavern(false)} />
            </div>
        );
    }

    return (
        <div className="stack reveal">
            {/* ── ⚠️ A TOWN IS A PLACE, NOT A PAGE WITH A STREET ON IT ────────────────────────────
                Luke: "when I get in town, I don't want to see the, like, stuff on top. It tells me
                about other players, and I don't want to see the chat underneath. I want it to be,
                like, full screen, just like in the Grove... It's, like, still kind of its separate
                feature, and I can totally tell."

                He is right that you can tell: the roster chips, the Town Hall button and the chat
                log are website furniture wrapped around a painted street, and the Grove next door
                has none of it. A biome town is the same kind of room as a Grove zone and gets the
                same treatment — the scene, and nothing else.

                ⚠️ ONLY FOR A REAL TOWN. The single ungated street is still the social plaza for
                every member who has not reached the Grove: the roster, the Town Hall and the chat
                are the whole point of it there, and taking them away would be removing a feature
                from almost everybody to tidy a screen almost nobody can see yet. */}
            {town ? null : (
            <section className="tw-hdr">
                <div className="tw-hdr-top">
                    {/* ⚠️ THE TOWN SAYS WHICH TOWN IT IS. This was hardcoded, which was correct while there
                        was exactly one — and silently wrong the moment seven biome towns existed: you walk
                        into Ashfall Bastion, the street is lava, and the heading insists it is Wolf Den Town.
                        Nothing errors, and it is invisible until somebody is actually standing there, which
                        nobody could be while gating was off. Falls back to the original name for every
                        ungated account, which is still almost all of them. */}
                    <h1 className="tw-hdr-title">🏘️ {town?.name || "Wolf Den Town"}</h1>
                    {state?.store ? (
                        <span className={`tw-openchip${state.store.open ? " is-open" : ""}`} title="The physical shop's hours">
                            {state.store.open ? `Open til ${state.store.closesLabel}` : `Closed · opens ${state.store.nextOpenLabel}`}
                        </span>
                    ) : null}
                    {state?.hangout?.active ? (
                        <span className="tw-buffpill" title="Earned by hanging out in the plaza">✨ +{state.hangout.pct}% XP & gold · {fmtLeft(state.hangout.secsLeft)}</span>
                    ) : null}
                </div>
                <div className="tw-hdr-row">
                    <button type="button" className="tw-pop is-here" onClick={() => setRoster(true)} title="Members on this page right now">
                        <span className="tw-pop-dot" /> <b>{state?.inTownCount ?? 1}</b> in town
                    </button>
                    <button type="button" className="tw-pop is-around" onClick={() => setRoster(true)} title="Members online elsewhere on the site">
                        <span className="tw-pop-dot" /> <b>{state?.aroundCount ?? 0}</b> around
                    </button>
                    <button type="button" className="tw-hdr-btn" onClick={() => setRoster(true)}>👥 Who&apos;s here</button>
                    <button type="button" className="tw-hdr-btn" onClick={() => setBoardOpen(true)}>🏛️ Town Hall</button>
                </div>
                <p className="tw-hdr-sub">Tap the street to walk · tap a building to enter. <b>In town</b> = here now; <b>around</b> = online elsewhere.</p>
            </section>
            )}

            <div ref={sceneRef} className={`tw-scene${spooky ? " is-spooky" : ""}${litForNight.map((k) => ` night-${k}`).join("")}`} style={anyTownModal ? { pointerEvents: "none" } : undefined} onPointerDown={onPointerDown} onPointerMove={onPointerMove} onPointerUp={onPointerUp} onPointerCancel={() => { drag.current.down = false; setDragging(false); }} role="presentation">
                {/* ⚠️ THE TUNE FOLLOWS THE COSTUME, NOT THE EVENT FLAG. Music is atmosphere, and `spooky`
                    is the member's own choice about how their plaza looks — somebody who turned the dressing
                    off because they do not want the dark town does not want the haunted loop either. The
                    Gourdfather, the candy and the chests go the other way (they are CONTENT and follow
                    HALLOWEEN_PUBLIC); this is the same line the fish module draws, from the other side.
                    A raid still wins: the plaza is on fire and that outranks the season. */}
                {/* ⚠️ AND THE BIOME PICKS THE TUNE. Every street asked for `town`, so the cave camp, the
                    swamp and the fortress all played the bright folk loop written for the first forest
                    waystation. TOWN_VIBE answers with the town's own; an unlisted town (Rootwood, and the
                    default ungated street, which has no `town` at all) falls through to that same loop,
                    which is the one it was written for. See the note over the vibes in SceneMusic. */}
                {/* ── ⚠️ WHAT YOU ARE ON, WITHOUT ASKING ANYBODY ──────────────────────────────────
                    Luke: "first class citizen like level features around quest management and
                    awareness and dopamine from getting progress on them".

                    The ladder used to be invisible the moment the sheet closed — you had to walk back
                    to the NPC to find out whether the thing you just did counted. A quest you cannot
                    see is a quest you forget you are on, and forgetting is the opposite of the loop.

                    It is a BAR as well as a number on purpose: 3/5 is information and a bar that moves
                    is a feeling, and the feeling is the part that was missing. */}
                {actFocus && (actFocus.state === "active" || actFocus.state === "ready") ? (
                    <button type="button" className={`tw-track${actFocus.state === "ready" ? " is-ready" : ""}`}
                        onClick={(e) => { e.stopPropagation(); openActBoard(); setActOpen(true); }}>
                        <span className="tw-track-top">
                            <b>{actFocus.title}</b>
                            <i>{actFocus.have}/{actFocus.need}</i>
                        </span>
                        <span className="tw-track-bar"><span style={{ width: `${Math.round((actFocus.have / actFocus.need) * 100)}%` }} /></span>
                        <span className="tw-track-foot">
                            {actFocus.state === "ready" ? `Done — take it back to ${actBoard?.giver || "the giver"}` : actFocus.desc}
                        </span>
                    </button>
                ) : null}
                <SceneMusic vibe={raidActive ? "raid" : spooky ? "town_hw" : (TOWN_VIBE[town?.id] || "town")} />
                {/* ONE status bubble, top-left: who's here AND whether the shop is open. These were two separate
                    absolutely-positioned pills and they overlapped each other the moment the Den was open —
                    the "1 in town" count sat underneath "Open until 9 PM". They're the same kind of
                    information (what's true right now), so they're one control. Tap = who's here. */}
                {!raidActive ? (
                    <button type="button" className="tw-online-badge" onClick={() => setRoster(true)} title="Members here right now">
                        <span className="tw-online-dot" />{state?.inTownCount ?? 1} in town
                        {marketDay ? (
                            <>
                                <span className="tw-online-sep">·</span>
                                <span className="tw-online-open">Open til {state.store.closesLabel}</span>
                                <span className="tw-online-xp">+10% XP</span>
                            </>
                        ) : null}
                    </button>
                ) : null}
                {/* The hidden shiny glint — barely visible, tucked up in the sky/rooftops. Tap to claim it. */}
                {/* Far parallax SKY layer (scrolls slower). Generic + mirror-tiled → seamless. */}
                {layered ? (
                    <div className="tw-far" aria-hidden="true" style={{ transform: `translateX(${-cameraPx * 0.3}px)`, transition: dragging ? "none" : `transform ${camDur}s linear` }}>
                        {tiles(11).map((k) => (
                            // eslint-disable-next-line @next/next/no-img-element
                            <img key={k} src={(L.sky ? townArt("-sky") : art.sky.url)} alt="" draggable={false} />
                        ))}
                    </div>
                ) : (!art.background ? <><div className="tw-sky" aria-hidden="true" /><div className="tw-ground" aria-hidden="true" /></> : null)}
                {/* ── ALL HALLOWS': THE SKY ────────────────────────────────────────────────────────────────
                    Sits here in the DOM on purpose — after the far sky, BEFORE the depth and mid rooftop
                    bands. Everything in this block is z-index 0 like its neighbours, so paint order is DOM
                    order and the moon ends up behind the skyline rather than pasted over it. Which is where
                    a moon goes.
                    The witches and bats are NOT parallaxed: they are flying, so they cross the sky under
                    their own power and ignore where the camera happens to be. */}
                {spooky ? (
                    <div className="hw-sky" aria-hidden="true">
                        <div className="hw-stars" />
                        {art.hw_moon?.url ? (
                            // Barely parallaxed (0.08). The moon is supposed to be the one thing that does not
                            // really move when you walk — but pinning it dead still reads as a sticker on the
                            // glass, so it gets just enough drift to sit in the world.
                            // eslint-disable-next-line @next/next/no-img-element
                            <img className="hw-moon" src={art.hw_moon.url} alt=""
                                style={{ transform: `translateX(${-cameraPx * 0.08}px)` }} draggable={false} />
                        ) : null}
                        {/* ── CLOUD ACROSS THE MOON ────────────────────────────────────────────────────
                            After the moon in the markup, so it passes IN FRONT of it. The colour is the
                            trick: a mid slate that is very close to the night sky it crosses, so for most
                            of its journey it is invisible -- it only becomes a cloud in the seconds it is
                            over the one bright thing in the frame, which is exactly when a cloud is worth
                            having. Three of them, at different heights and rates, so the sky is never
                            metronomic. */}
                        <div className="hw-cloud hw-cloud-1" />
                        <div className="hw-cloud hw-cloud-2" />
                        <div className="hw-cloud hw-cloud-3" />
                        {/* ── ⚠️ THE SKY BELONGS TO THE TOWN, NOT TO THE SCREEN ────────────────────────
                            These already fly: hwCross walks each of them across and off, on its own clock.
                            What they did NOT do is move when YOU move -- no camera term, so walking the
                            length of the street left the witches nailed to the glass while the whole town
                            slid underneath them. It is the same fault the moon has a note about one block
                            up, and it is worse out here, because a thing that is visibly flying is the last
                            thing that should be welded to the viewport.
                            So they take the camera like every other distance does, at their own rate: the
                            high small witch drifts least, the low big one more, the bats -- nearest of the
                            three -- most, and all of them far under the street's 1.0. hwCross owns `left`
                            and hwBob owns margin-top, so `transform` is free and none of them collide. */}
                        {art.hw_witch_a?.url ? (
                            // eslint-disable-next-line @next/next/no-img-element
                            <img className="hw-witch hw-witch-1" src={art.hw_witch_a.url} alt="" draggable={false}
                                style={{ transform: `translateX(${-cameraPx * 0.2}px)`, transition: dragging ? "none" : `transform ${camDur}s linear` }} />
                        ) : null}
                        {art.hw_witch_b?.url ? (
                            // eslint-disable-next-line @next/next/no-img-element
                            <img className="hw-witch hw-witch-2" src={art.hw_witch_b.url} alt="" draggable={false}
                                style={{ transform: `translateX(${-cameraPx * 0.14}px)`, transition: dragging ? "none" : `transform ${camDur}s linear` }} />
                        ) : null}
                        {/* One bat sprite, flown three times at different heights, speeds and sizes. The prompt
                            asked for a flock and the model drew a single bat, which turned out better: a real
                            flock is things moving independently, and one drawn clump can only ever move as one. */}
                        {art.hw_bats?.url ? [1, 2, 3].map((n) => (
                            // eslint-disable-next-line @next/next/no-img-element
                            <img key={n} className={`hw-bat hw-bat-${n}`} src={art.hw_bats.url} alt="" draggable={false}
                                style={{ transform: `translateX(${-cameraPx * 0.28}px)`, transition: dragging ? "none" : `transform ${camDur}s linear` }} />
                        )) : null}
                    </div>
                ) : null}
                {/* Dead trees on the horizon, parallaxed slower than the street so they sit back behind it. */}
                {spooky && art.hw_tree?.url ? (
                    <div className="hw-trees" aria-hidden="true"
                        style={{ transform: `translateX(${-cameraPx * 0.5}px)`, transition: dragging ? "none" : `transform ${camDur}s linear` }}>
                        {[6, 22, 41, 58, 77, 93].map((x, i) => (
                            // eslint-disable-next-line @next/next/no-img-element
                            <img key={x} src={art.hw_tree.url} alt="" draggable={false}
                                style={{ left: `${x}%`, height: `${i % 2 ? 74 : 92}%`, transform: `scaleX(${i % 3 ? 1 : -1})` }} />
                        ))}
                    </div>
                ) : null}
                {/* "Grow the Plaza" DEPTH layers — each funded level stacks one more band FURTHER back (spires →
                    hills → distant castles). Farther layers scroll slower + sit hazier, so the town grows deeper
                    as it's invested in. Painted high-N-first so the nearest funded layer sits on top. */}
                {/* depth2 (the pale hills/mountains band) is intentionally skipped — it read as a washed-out white layer. */}
                {/* ⚠️ THE DEPTH BANDS ARE A CITY SKYLINE, AND A CAVE HAS NO CITY. Six parallax silhouette
                    layers of towers and rooftops, on by default, drawn between the sky and the street. In
                    the default town they are the distance. In Deepdelve they put a lit city on the far side
                    of a cavern wall, which is the "those two things conflict" Luke is pointing at. The
                    biome's SKY carries its own depth, so these are simply off. */}
                {layered && (!town || !L.sky) ? [6, 5, 4, 3, 1].filter((n) => effDepth >= n && art[`depth${n}`]?.url).map((n) => {
                    const factor = Math.max(0.3, 0.47 - (n - 1) * 0.03); // farther back → slower parallax
                    return (
                        <div key={n} className="tw-depth" aria-hidden="true" style={{ opacity: Math.max(0.5, 0.92 - (n - 1) * 0.08), transform: `translateX(${-cameraPx * factor}px)`, transition: dragging ? "none" : `transform ${camDur}s linear` }}>
                            {tiles(11).map((k) => (
                                // eslint-disable-next-line @next/next/no-img-element
                                <img key={k} src={((spooky && art[`hw_depth${n}`]?.url) || art[`depth${n}`].url)} alt="" draggable={false} />
                            ))}
                        </div>
                    );
                }) : null}
                {/* MIDGROUND skyline band (parallax between the far sky and the street) — a nearer row of town
                    rooftops that sits on the horizon. Transparent-topped PNG, buildings along its bottom edge.
                    This is what "Grow the Plaza" deepens over time (future depth tiers swap richer art in). */}
                {/* ── ⚠️ A BIOME TOWN HAS NO MIDGROUND BAND, AND THAT IS THE FIX RATHER THAN A SHORTCUT ──────
                    Three generated attempts at a per-biome skyline all failed the same way: the model paints
                    a floor into it (so the street gets a second ground with a hard edge), paints a figure
                    into it despite being told not to, and drifts the subject — the mine wall came back as a
                    cathedral. Prompting did not fix any of those, and transparency only fixed the first.

                    But the band was never load-bearing. The default town needs it because its sky is open
                    daylight and something has to sit between the sky and the street. A biome town's SKY *is*
                    its architecture — the cavern vault, the swamp canopy, the volcanic ridge — and the
                    feature buildings are the structures standing on the floor. A second painted row of
                    buildings behind the real ones is exactly what was competing with them.

                    So: two generated layers per town instead of three, no conflicting bands, and the art
                    budget drops by a third. */}
                {layered && (!town || !L.sky) && art.mid?.url ? (
                    <div className="tw-mid" aria-hidden="true" style={{ transform: `translateX(${-cameraPx * 0.55}px)`, transition: dragging ? "none" : `transform ${camDur}s linear` }}>
                        {tiles(13).map((k) => (
                            // eslint-disable-next-line @next/next/no-img-element
                            <img key={k} src={(town?.id ? townArt("-back") : ((spooky && art.hw_mid?.url) || art.mid.url))} alt="" draggable={false} />
                        ))}
                    </div>
                ) : null}
                {/* The wide world that scrolls under a fixed camera */}
                <div className={`tw-world${town ? " is-town" : ""}`} style={{ width: `${WORLD_W}px`, transform: `translateX(${-cameraPx}px)`, transition: dragging ? "none" : `transform ${camDur}s linear` }}>
                    {/* THE HIDDEN GLIMMER — lives INSIDE the world, so its x/y pin it to a real spot in the town
                        that you have to walk to and spot. It used to sit outside this container, which meant it
                        was positioned against the viewport and slid along with the screen: it could never be
                        "somewhere in the plaza", because it was always wherever you happened to be looking. */}
                    {!raidActive && state?.shiny ? (
                        <button type="button" className="tw-shiny" style={{ left: `${state.shiny.x}%`, top: `${state.shiny.y}%` }} onClick={claimShiny} aria-label="A faint glimmer…" title="…is something glinting up there?">
                            <span className="tw-shiny-core" />
                        </button>
                    ) : null}
                    {/* ── ALL HALLOWS': THE STREET ─────────────────────────────────────────────────────────
                        These live INSIDE tw-world, so they are pinned to real places in the town and you walk
                        past them, rather than riding the screen. Positions are percentages of the street, hand
                        spaced so a lantern or a pumpkin lands near each building without covering its door.
                        Every one of them is a light source, so they also motivate the warm pools the fog picks
                        up — decoration that the lighting agrees with rather than stickers on a dark picture. */}
                    {/* ── THE LIGHT ON THE GROUND ──────────────────────────────────────────────────────
                        A drop-shadow glow haloes the SPRITE and stops there, which is why the street read
                        flat and dark under sixteen lit flames: every pumpkin was a lamp that lit nothing.
                        This is the light itself, an ellipse thrown on the cobbles at the prop's own foot,
                        screen-blended so it ADDS instead of tinting (see the rule at FarmClient.js:1041 --
                        a sheet over everything flattens every pixel to one colour; light has to be local).
                        Sized off the prop's height and held to a fixed ratio by aspect-ratio, so a pool
                        cannot stretch with the window the way a percentage width would. */}
                    {spooky ? hwProps.filter((p) => HW_LIT.has(p.kind)).map((p, i) => (
                        <span key={`hwp-${i}`} className={`hw-pool is-${p.kind}`} aria-hidden="true"
                            style={{ left: `${p.x}%`, top: `${p.top + (p.poolDy || 0)}%`,
                                height: `${Math.round(p.h * 58) / 100}%`, animationDelay: `${p.delay}s` }} />
                    )) : null}
                    {spooky ? hwProps.map((p, i) => (art[p.key]?.url ? (
                        // ⚠️ THE FLIP HAS TO BE PART OF THE SAME TRANSFORM. These are anchored the way the
                        // buildings are — translate(-50%, -100%) against the shared GROUND line — so writing
                        // scaleX(-1) on its own would REPLACE that anchor, not add to it, and drop the prop
                        // half a street to the right and a whole prop-height down the screen.
                        // eslint-disable-next-line @next/next/no-img-element
                        <img key={`hw-${i}`} className={`hw-prop hw-${p.kind}${p.near ? " is-near" : ""}`} src={art[p.key].url} alt="" draggable={false}
                            style={{ left: `${p.x}%`, top: `${p.top}%`, height: `${p.h}%`,
                                animationDelay: `${p.delay}s`,
                                transform: `translate(-50%, -100%)${p.flip ? " scaleX(-1)" : ""}` }} />
                    ) : null)) : null}
                    {/* ── WHERE THE ROAD STARTS ────────────────────────────────────────────────────────
                        .tw-cobble is a band with a top edge, so the street began on a dead straight
                        horizontal line: warm brown below it, cold blue undergrowth above, and nothing at
                        all in between. Luke: "We need a layer to abstract the sharp line of thr walking
                        path." A real path has no edge either — it just stops being path, across a couple
                        of feet of scuffed dirt and blown leaf. This carries the road's own colour up over
                        the seam and lets it die out, blurred so there is no second line where this one
                        ends. Its own sibling rather than a second child of the ternary below, which takes
                        one expression and cannot hold two.
                        z-2: over the cobbles, under everything that stands ON them. */}
                    {spooky ? <div className="hw-pathblend" aria-hidden="true" /> : null}
                    {/* ⚠️ AND THE THING THAT ACTUALLY HIDES THE LINE. The gradient above only softens the
                        CONTRAST across the seam; the edge survives it, because an edge is a shape and not a
                        tone. This is the shape: a strip of verge standing on the join with a deliberately
                        ragged top, so the straight line is broken by grass and thistle at a dozen different
                        heights and there is no longer a continuous edge to see.
                        ⚠️ NOT MIRRORED, unlike every other band here. The others alternate scaleX(-1) to
                        disguise a repeat; this one is drawn to tile directly, so flipping every second copy
                        would put a seam exactly where the art already has none. */}
                    {spooky && art.hw_verge?.url ? (
                        <div className="hw-verge" aria-hidden="true">
                            {tiles(13).map((k) => (
                                // eslint-disable-next-line @next/next/no-img-element
                                <img key={k} src={art.hw_verge.url} alt="" draggable={false} />
                            ))}
                        </div>
                    ) : null}
                    {/* Ground: tiling cobblestone band (layered), else the legacy wide background image */}
                    {layered ? (
                        <div className="tw-cobble" aria-hidden="true">
                            {/* The street wears fallen leaves when the flag is up. Painted at the same dusk as
                                the everyday cobbles on purpose, so the one night filter treats both alike. */}
                            {tiles(19).map((k) => (
                                // eslint-disable-next-line @next/next/no-img-element
                                <img key={k} src={(L.ground ? townArt("") : ((spooky && art.hw_cobble?.url) || art.cobble.url))} alt="" draggable={false} />
                            ))}
                        </div>
                    ) : art.background ? (
                        <div className="tw-bg" aria-hidden="true">
                            {[0, 1, 2, 3].map((k) => (
                                // eslint-disable-next-line @next/next/no-img-element
                                <img key={k} src={(town?.id ? townArt("-back") : art.background.url)} alt="" draggable={false} />
                            ))}
                        </div>
                    ) : null}
                    {/* Foreground border wall — sits at the mid/street seam so the horizon line reads as a defined
                        plaza edge (buildings & avatars draw in front of it). Ground-locked (moves with the street). */}
                    {layered && art.fg?.url ? (
                        <div className="tw-fg" aria-hidden="true">
                            {tiles(24).map((k) => (
                                // eslint-disable-next-line @next/next/no-img-element
                                <img key={k} src={(L.fg ? townArt("-fg") : ((spooky && art.hw_fg?.url) || art.fg.url))} alt="" draggable={false} />
                            ))}
                        </div>
                    ) : null}
                    {/* Plaza centerpiece — the wolf fountain, which doubles as the Wishing Well once the town funds
                        it. Tap to claim the daily blessing; a coin badge + shimmer invites the wish when it's ready. */}
                    {themed("centerpiece") ? (
                        well ? (
                            <button
                                type="button"
                                className={`tw-centerpiece tw-well${canWish ? " can-wish" : " is-spent"}`}
                                style={{ left: `${wellX}%`, top: `${GROUND}%` }}
                                onClick={(e) => { e.stopPropagation(); if (canWish) claimWell(); }}
                                disabled={!canWish || wishBusy}
                                aria-label={canWish ? `Make a wish — claim ${well.gold} gold` : "Wishing Well — already wished today"}
                            >
                                {/* eslint-disable-next-line @next/next/no-img-element */}
                                <img src={themed("centerpiece")} alt="" draggable={false} />
                                {canWish ? <span className="tw-well-badge"><Coin /> Make a wish!</span> : <span className="tw-well-badge is-spent">✓ Wished today</span>}
                            </button>
                        ) : (
                            // eslint-disable-next-line @next/next/no-img-element
                            <img className="tw-centerpiece" src={themed("centerpiece")} alt="" draggable={false} style={{ left: `${wellX}%`, top: `${GROUND}%` }} />
                        )
                    ) : null}
                    {/* Buildings — locked (no entry) while a raid is on: defend the plaza first! */}
                    {buildings.map((b) => {
                        // ── ⚠️ A SHUTTERED BUILDING IS NOT A DOOR ───────────────────────────────────
                        // Luke: "when features are locked, they are visible in the menu, but clearly
                        // locked." Same on the street: the next town's buildings stand here dark, named,
                        // saying which town opens them — so the street has a horizon instead of ending in
                        // nothing. Rendered as a <div>, because a link that refuses to navigate teaches a
                        // member that the game is broken rather than that the door is shut.
                        if (b.locked) {
                            // ⚠️ IT DRAWS THE REAL BUILDING, DIMMED — not a label where a building should be.
                            // The first cut rendered an emoji and two lines of text, which on a street of
                            // painted houses reads as a missing asset rather than a shut door. Same sprite as
                            // the lit version, desaturated: you can see exactly what you are working toward.
                            // ⚠️ THE PREVIEW SHOWS THE BUILDING AS IT WILL LOOK WHERE IT LIVES, not as it
                            // would look here. A shuttered Forge standing in Rootwood is a picture of
                            // Deepdelve's forge — that is the whole point of a preview, and theming it to
                            // the town it is being previewed FROM would be drawing somewhere that does not
                            // exist. So it asks for the piece by the OWNING town, falling back to the shared
                            // art for anything not yet drawn.
                            const shutArt = { url: themed(b.id) };
                            return (
                                <div key={b.id} className={`tw-building is-shuttered${shutArt.url ? " has-art" : ""}`}
                                    style={{ left: `${b.x}%`, top: `${GROUND - 4}%`, zIndex: 100 + Math.round(b.x) }}
                                    title={`${b.label} — opens at ${b.opensAt}`}>
                                    {/* ⚠️ tw-building-art, NOT tw-b-art. `.tw-b-art` had no rule anywhere in
                                        this file, so a shuttered building fell back to its image's NATURAL
                                        size: the mine rendered 901x901 inside a 355x622 scene — two and a
                                        half times the width of the whole town — and the forge 451x455, while
                                        every open building sat correctly at 176px. Two black slabs covering
                                        the street is what "the town is all messed up" looked like.

                                        The class that sizes a building is the one the open branch below
                                        already uses. A name that is nearly right styles nothing and says
                                        nothing. [[grep-the-class-name-before-taking-it]] */}
                                    {shutArt.url ? (
                                        // eslint-disable-next-line @next/next/no-img-element
                                        <img className="tw-building-art" src={shutArt.url} alt="" draggable={false} />
                                    ) : <span className="tw-b-emoji" aria-hidden="true">{b.emoji}</span>}
                                    <span className="tw-b-label">{b.label}</span>
                                    <span className="tw-b-soon">Opens at {b.opensAt}</span>
                                </div>
                            );
                        }
                        // The dressed twin when the flag is up, falling back to the everyday building if that
                        // one was never drawn — so a half-generated set degrades to a plain street, not a gap.
                        // ⚠️ SEASON BEATS PLACE. A Hallowe'en twin is a deliberate, time-boxed costume over
                        // the whole game and it has to win; the town's own version is the everyday look
                        // underneath it. Getting this order wrong would mean the one week a year the shop
                        // dresses up, six of seven towns quietly refused to.
                        const dressed = Boolean(spooky && art[`hw_bld_${b.id}`]);
                        const bart = (dressed && art[`hw_bld_${b.id}`]?.url) || themed(b.id);
                        const shopOpen = marketDay && b.id === "shop"; // the real store's building lights up when the shop is open
                        return (
                            <Link key={b.id} href={raidActive ? "#" : b.href} className={`tw-building${bart ? " has-art" : ""}${dressed ? " is-dressed" : ""}${raidActive ? " is-locked" : ""}${shopOpen ? " is-openshop" : ""}`} style={{ left: `${b.x}%`, top: `${GROUND - 4}%`, zIndex: 100 + Math.round(b.x) }} onClick={raidActive ? (e) => { e.preventDefault(); e.stopPropagation(); } : b.id === "tavern" ? (e) => { e.preventDefault(); e.stopPropagation(); setInTavern(true); } : (e) => e.stopPropagation()} aria-disabled={raidActive || undefined}>
                                {shopOpen ? <span className="tw-openflag">OPEN</span> : null}
                                {/* The same number the Town pill shows in the nav, now pointing at the door it
                                    belongs to. Getting a badge and then hunting the plaza for what caused it is
                                    the failure this avoids: the count says "something is here", the pin says
                                    "it's behind THIS one". */}
                                {!raidActive && (todo.byBuilding?.[b.id] || 0) > 0 ? (
                                    <span className="tw-bld-todo" aria-hidden="true">{todo.byBuilding[b.id]}</span>
                                ) : null}
                                {/* ── SOMETHING IS FOR SALE ────────────────────────────────────────────
                                    A package used to live on one screen nobody visits unless they were already
                                    buying credit — which is backwards, since the package is the reason to go.
                                    The Vault is already the door to it on the street, so it flies a sign. It
                                    names the thing, because a banner with no noun is one people stop seeing. */}
                                {!raidActive && b.id === "vault" && state?.vaultOffer ? (
                                    <span className="tw-bld-sale">
                                        <b>{state.vaultOffer.name}</b>
                                        <i>${(state.vaultOffer.priceCents / 100).toFixed(0)}</i>
                                    </span>
                                ) : null}
                                {/* ⚠️ bart IS A URL NOW, NOT THE ART ROW. themed() returns the string, so
                                    `flip` has to be read from the row it came from — and ONLY the shared row
                                    carries one. A town's own piece is drawn facing the way it should and
                                    never needs mirroring. (This comment sits ABOVE the ternary: a comment
                                    and an element are two children, and a ternary branch holds one.) */}
                                {bart ? (
                                    // eslint-disable-next-line @next/next/no-img-element
                                    <img className="tw-building-art" src={bart} alt={b.label} draggable={false} style={(!dressed && !art[`${town?.id}_${b.id}`] && art[b.id]?.flip) ? { transform: "translateX(-50%) scaleX(-1)" } : undefined} />
                                ) : (
                                    <span className="tw-building-card"><span className="tw-building-emoji"><Glyph value={b.emoji} size={28} /></span></span>
                                )}
                                <span className="tw-building-label">{raidActive ? "🔒" : <Glyph value={b.emoji} />} {b.label}</span>
                            </Link>
                        );
                    })}
                    {/* ── TRICK OR TREAT: THE DOORS ────────────────────────────────────────────────────
                        A pail on every porch, and you walk the street and tap them. This is the whole feature
                        — there is no list of it anywhere, on purpose. Luke: "Trick or treating is an immersive
                        thing, nothing in a modal. You go door to door at each buikding."

                        ⚠️ A SIBLING OF THE BUILDING, NOT A CHILD OF IT. Each building is a <Link>, and a
                        button inside an anchor is invalid markup that behaves differently in every browser —
                        and tapping the pail would also walk you into the Forge. These sit beside them in the
                        world, at z 220: above the buildings (100-200) so a pail is never behind the porch it
                        is standing on, and below the NPCs (250) so nobody is hidden by one.

                        Hidden during a raid along with everything else friendly — there is nobody home to
                        answer the door while the plaza is being defended. */}
                    {gourd && !raidActive ? (
                        <>
                            {doorPosts.map((d) => {
                                const done = knocked.has(d.id);
                                // ⚠️ THE KICKING PAIL SURVIVES THE TAP, AND ONLY UNTIL HE IS OUT. `knocked`
                                // is marked optimistically the instant you press, so the obvious spelling —
                                // "legs if not knocked" — swapped it for the empty tipped pail 190ms BEFORE
                                // the skeleton existed. The surprise had a hole in the middle of it: the
                                // thing you pressed disappeared, and a skeleton turned up afterwards. So the
                                // legs stay for as long as he is still in there (`stuck`), jolting, and the
                                // pail tips over on the exact frame he bursts out of it.
                                const stuck = snatch?.door === d.id && !snatch.out;
                                const kicking = (legs.has(d.id) && !done) || stuck;
                                const pail = kicking
                                    ? art.hw_treat_legs?.url
                                    : done ? art.hw_treat_spent?.url : art.hw_treat_full?.url;
                                return (
                                    <button
                                        key={`door-${d.id}`}
                                        type="button"
                                        className={`tw-door${kicking ? ` is-kicking${stuck ? " is-jolt" : ""}` : done ? " is-done" : ""}`}
                                        style={{ left: `${d.x}%`, top: `${d.top}%`, zIndex: kicking ? d.z + 20 : d.z }}
                                        disabled={done || knocking === d.id}
                                        onClick={(e) => { e.stopPropagation(); knock(d.id); }}
                                        // ⚠️ IT DOES NOT SAY WHAT IT IS. "A 1,000-candy skeleton" on the
                                        // hover would hand the whole surprise to a mouse pointer. The label
                                        // says what you can SEE — a bucket moving on its own — which is also
                                        // what a screen reader needs to know it is worth pressing.
                                        aria-label={kicking ? `Something is kicking inside the pail at ${d.label}` : done ? `${d.label} — already knocked tonight` : `Knock on ${d.label}`}
                                        title={kicking ? "…that bucket is moving." : done ? "Already knocked tonight" : `Knock on ${d.label}`}
                                    >
                                        {pail ? (
                                            // eslint-disable-next-line @next/next/no-img-element
                                            <img src={pail} alt="" draggable={false} />
                                        ) : <span className="tw-door-dot" aria-hidden="true" />}
                                    </button>
                                );
                            })}
                            {/* ── AND OUT HE COMES ─────────────────────────────────────────────────
                                Inside tw-world like everything else that belongs to a place, so he runs
                                along the STREET and the camera can be dragged away from him mid-dash. He is
                                one sprite: the lean, the bob and the flip are the animation (see twBob on
                                the avatars — two AI-drawn frames of "the same skeleton" come back as two
                                different skeletons). pointer-events none throughout; he is a cutscene, and a
                                4-second cutscene you can accidentally tap is a 4-second blocked street. */}
                            {/* The sweets shaken out of the sack as he goes. They land on the cobbles and
                                stay there for the rest of the run, so the street is left with a trail
                                pointing back at the pail he came out of. */}
                            {crumbs.map((c) => (
                                art[c.art]?.url ? (
                                    // eslint-disable-next-line @next/next/no-img-element
                                    <img
                                        key={c.id}
                                        className="tw-crumb"
                                        src={art[c.art].url}
                                        alt=""
                                        draggable={false}
                                        style={{ left: `${c.x}%`, top: `${c.top}%`, width: `${c.size}px`, height: `${c.size}px`,
                                            "--drift": `${c.drift}px` }}
                                    />
                                ) : null
                            ))}
                            {snatch ? (
                                <span
                                    className={`tw-snatch${snatch.out ? " is-out" : ""}${snatch.fled ? " is-fled" : ""}`}
                                    style={{ left: `${snatch.x}%`, top: `${snatch.top}%`, transition: `left ${snatch.ms || 0}ms linear` }}
                                    aria-hidden="true"
                                >
                                    {/* ⚠️ THE FLIP IS ON THE IMG AND NOTHING ELSE ANIMATES THE IMG'S
                                        TRANSFORM. A keyframe touching `transform` beats an inline style
                                        outright, so a bob hung on this element would silently cancel the
                                        mirror and he would moonwalk the leg home. The pop and the bob live
                                        on the span inside. */}
                                    {art.hw_snatcher?.url ? (
                                        <span className="tw-snatch-pop">
                                            {/* eslint-disable-next-line @next/next/no-img-element */}
                                            <img src={art.hw_snatcher.url} alt="" draggable={false}
                                                style={{ transform: `scaleX(${snatch.flip})` }} />
                                        </span>
                                    ) : null}
                                </span>
                            ) : null}
                            {/* ── THE SWEETS IN THE AIR ────────────────────────────────────────────
                                Drawn at the pail's own spot inside tw-world, so the spray rides the street
                                with the door it came out of rather than hanging in the middle of the screen.
                                pointer-events: none throughout — eighteen pieces of candy between your thumb
                                and the next porch would make the street untappable for a second. */}
                            {burst && burstAt != null ? (
                                <span className="tw-burst" style={{ left: `${burstAt.x}%`, top: `${burstAt.top}%` }} aria-hidden="true">
                                    {burst.bits.map((p) => (
                                        art[p.art]?.url ? (
                                            // eslint-disable-next-line @next/next/no-img-element
                                            <img
                                                key={p.i}
                                                src={art[p.art].url}
                                                alt=""
                                                draggable={false}
                                                style={{
                                                    "--dx": `${p.dx}px`, "--up": `${p.up}px`, "--drop": `${p.drop}px`,
                                                    // ⚠️ WIDTH AND HEIGHT, NOT WIDTH ALONE. An <img> that has
                                                    // not loaded yet with only a width set lays out 0px tall,
                                                    // so the very first burst of the night — the one that
                                                    // matters — flew as nothing at all while the browser
                                                    // fetched the sprite. These are square, so this is also
                                                    // just true.
                                                    "--spin": `${p.spin}deg`, width: `${p.size}px`, height: `${p.size}px`,
                                                    animationDelay: `${p.delay}s`, animationDuration: `${p.dur}s`,
                                                }}
                                            />
                                        ) : null
                                    ))}
                                </span>
                            ) : null}
                            {/* The answer, over the door you just knocked on. It is the payload — the candy is
                                incidental and the joke is the reward — so it gets room to be read rather than
                                a toast in the corner of the screen. */}
                            {bark && barkAt != null ? (
                                <div className={`tw-door-say${bark.trick ? " is-trick" : ""}`} style={{ left: `${barkAt}%` }} role="status">
                                    <p>{bark.line}</p>
                                    <span className="tw-door-got">
                                        {bark.candy ? (
                                            <>
                                                {art.hw_candy?.url ? (
                                                    // eslint-disable-next-line @next/next/no-img-element
                                                    <img className="tw-candy-mark" src={art.hw_candy.url} alt="" draggable={false} />
                                                ) : null}
                                                +{bark.candy}
                                            </>
                                        ) : bark.capped ? "that's your 250 for today" : "no candy left here"}
                                        {bark.sweet ? ` · ${bark.sweet.name}` : ""}
                                        {bark.chest ? " · and a sealed box!" : ""}
                                    </span>
                                </div>
                            ) : null}
                        </>
                    ) : null}
                    {/* Plaza NPCs — they duck for cover during a raid (hidden while foes are about). */}
                    {!raidActive ? (
                      <>
                    {/* Blacksmith NPC by the Forge — tap for a tip + a shortcut in */}
                    {npcHere("blacksmith") ? (
                    <button type="button" className="tw-npc-btn" style={{ left: `${npcAt("smith")}%`, top: `${GROUND + 6}%` }} onClick={(e) => { e.stopPropagation(); setSmithOpen(true); }} aria-label="Blacksmith">
                        {art.smith?.url ? (
                            // eslint-disable-next-line @next/next/no-img-element
                            <img src={art.smith.url} alt="Blacksmith" draggable={false} />
                        ) : null}
                    </button>
                    ) : null}
                    {/* Town Crier — shouts rotating live news; tap to open the Town Hall */}
                    {/* The Stockade — only stands while someone is actually in it */}
                    {/* THE VOTING BOOTH. Jinxx's idea; the town decides who goes in the pillory.
                        IT STANDS WHETHER OR NOT A POLL IS OPEN. It used to appear only while one was — which is
                        exactly the three days nobody could see it, because a sentence runs for three — and the
                        first thing that happened was a player hunting the plaza for a booth that had silently
                        gone. A shut booth with a sign is a schedule; an absent booth is a bug. */}
                    {/* ── ⚠️ THE STOCKADE AND ITS BALLOT LIVE IN TOWN 1 ONLY ─────────────────────────────
                        Luke: "the stockade and voting booth should only be in the first town. It shouldn't
                        be in any of the other towns."

                        There is one stockade and one election in the Den — it is a single shared thing, not
                        a fixture every street gets a copy of. Drawing it in all seven made it read as scenery
                        rather than as the one place the pack puts somebody. Town 1 is where everybody passes
                        through, so that is where it stands; the default street keeps it for the members who
                        never see towns at all. */}
                    {townHasStocks && stockade?.election?.phase === "voting" ? (
                        <button type="button" className="tw-npc-btn tw-votebooth"
                            style={{ left: stockade?.occupant ? `${npcAt("stockade") + 2}%` : `${npcAt("stockade")}%`, top: `${GROUND + 6}%` }}
                            onClick={(e) => { e.stopPropagation(); setVoteOpen(true); }} aria-label="The voting booth">
                            <span className="tw-npc-bubble">Who goes in the stockade?</span>
                            {/* eslint-disable-next-line @next/next/no-img-element */}
                            <img className="tw-booth-art" src="/images/town/vote-booth.png" alt="" draggable="false" />
                        </button>
                    ) : null}
                    {townHasStocks && stockade?.occupant ? (
                        <button type="button" className="tw-npc-btn tw-stockade" style={{ left: "76%", top: `${GROUND + 6}%` }} onClick={(e) => { e.stopPropagation(); setStockOpen(true); }} aria-label={`The Stockade — ${stockade.occupant.name}`}>
                            {/* THE CHARGE, not just the name. The plaque said who was in it and left the funniest
                                half of the feature — what they are accused of — hidden behind a tap. The crime is
                                the whole joke, so it goes on the sign. */}
                            <span className="tw-npc-bubble tw-stock-plate">
                                <b>{stockade.occupant.name}</b>
                                {stockade.occupant.reason ? <em>&ldquo;{stockade.occupant.reason}&rdquo;</em> : null}
                            </span>
                            {stockade.occupant.artUrl || stockade.occupant.spriteUrl ? (
                                // ⚠️ FALL BACK TO THE MEMBER'S OWN SPRITE, NOT TO EMPTY BOARDS. The combined
                                // picture is drawn once per occupant and cached, so for the minutes before it
                                // lands — and forever if it failed — this showed the EMPTY stockade prop with
                                // a name plate floating beside it. ValkyrieSylve: "There is no character
                                // avatar for the person in the stockade. Looks empty on the screen but still
                                // shows a name."
                                //
                                // The panel at the other end of this file already fell back to spriteUrl. Two
                                // renders of one thing with two different fallbacks is how one of them ends up
                                // being the broken-looking one.
                                // eslint-disable-next-line @next/next/no-img-element
                                <img src={stockade.occupant.artUrl || stockade.occupant.spriteUrl} alt={`${stockade.occupant.name} in the stockade`} draggable={false} />
                            ) : art.stockade?.url ? (
                                // Only when we have neither: the empty prop rather than nothing at all.
                                // eslint-disable-next-line @next/next/no-img-element
                                <img src={art.stockade.url} alt="The Stockade" draggable={false} />
                            ) : null}
                        </button>
                    ) : null}
                    {/* ── ⚠️ THE WAY INTO THE GROVE IS A PLACE, NOT A MENU ITEM ───────────────────
                        Luke: "every town needs a portal to be able to go to the first area."

                        A town is where you stand between runs, and until now the only way back out to the
                        zones was the map panel — which is a menu, and a menu is not somewhere you can walk
                        to. [[game-content-must-exist-in-the-world]] is the rule; the doors at either end of
                        a zone are the same idea already working.

                        ⚠️ ITS X IS DERIVED FROM THE STREET, NOT PICKED. The buildings are laid out by
                        layOutStreet() and their spacing changes with how many a town has, so a hardcoded
                        "96%" would sit on top of a shopfront in some towns and in empty road in others.
                        It stands past the last building — the edge of town, which is where a gate goes.

                        ⚠️ AND IT ONLY EXISTS WHEN SOMETHING CAN ANSWER IT. Rendered only when a handler is
                        passed, so the standalone /marketplace/town page does not grow a door to a feature
                        the visitor may not have. [[a-screen-with-no-door-is-not-shipped]] cuts both ways:
                        a door that leads nowhere is the same bug wearing the other hat. */}
                    {onGrovePortal ? (
                        <button type="button" className="tw-portal"
                            style={{ left: `${portalX}%`, top: `${GROUND + 2}%` }}
                            onClick={(e) => { e.stopPropagation(); onGrovePortal(); }}
                            aria-label="The Grove — walk out to the first area">
                            {/* eslint-disable-next-line @next/next/no-img-element */}
                            <img src="/images/grove/portal-open.webp" alt="" draggable={false} />
                            <span className="tw-portal-sign">The Grove</span>
                        </button>
                    ) : null}
                    {/* ⚠️ THE CRIER IS THE CAPITAL'S, NOT EVERY TOWN'S. He shouts the Den's live news and
                        opens the Town Hall — one civic voice for the whole game, so seven of him reads as
                        seven copies of one man rather than seven places. Same call Luke already made for the
                        stockade and the voting booth: those belong to the first town only. */}
                    {townHasStocks ? (
                    <button type="button" className="tw-npc-btn" style={{ left: `${npcAt("crier")}%`, top: `${GROUND + 6}%` }} onClick={(e) => { e.stopPropagation(); setBoardOpen(true); }} aria-label="Town Crier">
                        {crierLines.length ? <span className="tw-npc-bubble">{crierLines[crierMsg % crierLines.length]}</span> : null}
                        {art.crier?.url ? (
                            // eslint-disable-next-line @next/next/no-img-element
                            <img src={art.crier.url} alt="Town Crier" draggable={false} />
                        ) : null}
                    </button>
                    ) : null}
                    {/* ── THE GOURDFATHER ──────────────────────────────────────────────────────────────
                        Only while the event is up — `gourd` is null otherwise and the plaza has never heard
                        of him. He is DELIBERATELY BIGGER than the other NPCs: he is a pumpkin the size of a
                        cart and the whole joke falls flat if he renders at the same 86px as the smith.

                        ⚠️ NOT GATED ON THE COSTUME TOGGLE. `dressed` is a preference about how your plaza
                        LOOKS; he is content, and a member who prefers the undecorated street must not lose
                        the event's shop and its currency over a cosmetic choice. Same distinction the
                        chests and the Hallowe'en fish already make. */}
                    {/* ⚠️ AND NOT IN THE SEVEN TOWNS. `spooky` is `halloween && !town` because, as the note
                        further up puts it, "the seven towns do not dress for Hallowe'en" — but he was gated
                        on `gourd` alone, so a pumpkin the size of a cart stood in the cave camp, the swamp
                        and the volcanic bastion, in all seven, with a sweets bubble over his head. Caught on
                        a contact sheet of the seven streets; one town at a time it reads as the event being
                        on, and only side by side does it read as the same man seven times. */}
                    {gourd && !town ? (
                        <button type="button" className="tw-npc-btn gf-npc" style={{ left: `${npcAt("gourdfather")}%`, top: `${GROUND + 6}%` }}
                            onClick={(e) => { e.stopPropagation(); setGourdOpen(true); }} aria-label="The Gourdfather">
                            {/* He is the host of the night, so the count lives in his mouth rather than in a
                                pill bolted to the corner of the scene. One less thing floating over the town,
                                and it is the sentence a member actually wants: is there anything left out
                                there. */}
                            <span className="tw-npc-bubble gf-bubble">
                                {doorsLeft > 0
                                    ? `${doorsLeft} door${doorsLeft === 1 ? "" : "s"} still ${doorsLeft === 1 ? "has" : "have"} sweets tonight!`
                                    : gourd.idle[gourdBark % gourd.idle.length]}
                            </span>
                            {art.gourdfather?.url ? (
                                // eslint-disable-next-line @next/next/no-img-element
                                <img src={art.gourdfather.url} alt="The Gourdfather" draggable={false} />
                            ) : null}
                        </button>
                    ) : null}
                    {/* ── THE QUEST GIVER ─────────────────────────────────────────────────────────────
                        In a town he opens the CONVERSATION — the act chain, one rung at a time, with
                        dialogue. On the single ungated street (no acts exist for it) he still opens the
                        old daily list, because that is the only thing he has there and an NPC who does
                        nothing when tapped is worse than a list. */}
                    <button type="button" className={`tw-npc-btn${questMark ? ` tw-has-quest is-${questMark}` : ""}`} style={{ left: `${npcAt("questgiver")}%`, top: `${GROUND + 6}%` }} onClick={(e) => { e.stopPropagation(); if (town) { openActBoard(); } else { setQuestFlash(null); setQuestOpen(true); load(); loadHunts(); } }} aria-label={actBoard?.giver || "Quest Giver"}>
                        {/* What he would say, over his head, so the draw is a sentence rather than a mark. */}
                        {questMark ? <span className="tw-npc-bubble">{questMark === "ready" ? "Back already? Let's see it." : actBoard?.hail}</span> : null}
                        {/* ⚠️ ONE MARKER, AND THE CHAIN OWNS IT IN A TOWN. This was driven by
                            `questsClaimable` — the daily gold bounties — so in a town it lit up for the
                            list the player was told to stop caring about and stayed dark for the quest
                            somebody was actually waiting on. The marker has to point at the thing the
                            NPC will talk about when you tap him, or it is training people to ignore it. */}
                        {town
                            ? (questMark ? <span className={`tw-quest-marker${questMark === "ready" ? " is-ready" : ""}`} aria-hidden="true">{questMark === "ready" ? "?" : "!"}</span> : null)
                            : (
                                <>
                                    <span className={`tw-quest-marker${questsClaimable > 0 ? " is-ready" : ""}`} aria-hidden="true">{questsClaimable > 0 ? "?" : "!"}</span>
                                    {questsClaimable > 0 ? <span className="tw-npc-alert">{questsClaimable}</span> : null}
                                </>
                            )}
                        {/* ⚠️ THE TOWN'S OWN. Luke: "every town has its own kind of thematic quest giver".
                            One shared figure standing in seven different biomes was the same complaint as the
                            merchant — themed() asks for this town's character and falls back to the original
                            for the single ungated street. */}
                        {themed("questgiver") ? (
                            // eslint-disable-next-line @next/next/no-img-element
                            <img src={themed("questgiver")} alt="Quest Giver" draggable={false} />
                        ) : null}
                    </button>
                    {/* ── ⚠️ THE ACT BOARD IS GONE, AND A PERSON HAS ITS JOB ──────────────────────
                        Luke: "why did you elect to use a bounty board? I thought we were going to use
                        NPCs for all of this."

                        A notice board was the lazy answer to "where do quests live". It is furniture: it
                        cannot greet you, cannot react to what you just finished, and cannot be the one
                        who asks. It was also a hardcoded `left: "22%"` that landed 0.4% from the Mine.

                        The act's quests are the Quest Giver's now — he is a few lines up, he is laid out
                        with everybody else, and he opens with dialogue rather than a list. */}
                    {/* Traveling Merchant — he SELLS, so he stands where the store does. He was in all
                        seven towns with the same bubble, which is the single thing Luke picked out of the
                        contact sheet: "that same vendor is in every town". */}
                    {npcHere("store") ? (
                    <button type="button" className="tw-npc-btn" style={{ left: `${npcAt("merchant")}%`, top: `${GROUND + 6}%` }} onClick={(e) => { e.stopPropagation(); setMerchantFlash(null); setMerchantOpen(true); }} aria-label="Traveling Merchant">
                        <span className="tw-npc-bubble">🧳 Wares for sale!</span>
                        {art.merchant?.url ? (
                            // eslint-disable-next-line @next/next/no-img-element
                            <img src={art.merchant.url} alt="Traveling Merchant" draggable={false} />
                        ) : null}
                    </button>
                    ) : null}
                    {/* Auctioneer — links out to the Auction House, and only stands where it exists. */}
                    {npcHere("auction") ? (
                    <Link href="/marketplace/auction" className="tw-npc-btn" style={{ left: `${npcAt("auctioneer")}%`, top: `${GROUND + 6}%` }} onClick={(e) => e.stopPropagation()} aria-label="Auction House">
                        <span className="tw-npc-bubble">🔨 Auction House!</span>
                        {art.auctioneer?.url ? (
                            // eslint-disable-next-line @next/next/no-img-element
                            <img src={art.auctioneer.url} alt="Auctioneer" draggable={false} />
                        ) : null}
                    </Link>
                    ) : null}
                      </>
                    ) : null}
                    {/* BOSS RAID: one huge shared boss — tap to join the pack battle (shared HP bar). */}
                    {state?.event && !state.event.defeated && state.event.boss ? (() => {
                        const ev = state.event;
                        const url = art[EVENT_ART[ev.kind]]?.url;
                        return (
                            <button type="button" className="tw-boss" style={{ left: "50%", top: `${GROUND + 9}%`, zIndex: 260 }} onClick={(e) => { e.stopPropagation(); setBossOpen(true); }} aria-label={`Join the boss fight — ${ev.name}`}>
                                <span className="tw-boss-hpbar"><span style={{ width: `${ev.hpPct ?? 100}%` }} /></span>
                                {url ? (
                                    // eslint-disable-next-line @next/next/no-img-element
                                    <img className="tw-boss-art" src={url} alt={ev.name} draggable={false} />
                                ) : <span className="tw-boss-emoji">{ev.emoji}</span>}
                                <span className="tw-boss-join">⚔️ Join the fight!</span>
                            </button>
                        );
                    })() : null}
                    {/* Skirmish raid: tap each foe directly → a 1v1 duel. */}
                    {state?.event && !state.event.defeated && !state.event.boss ? (() => {
                        const ev = state.event;
                        // Per-ARCHETYPE art, falling back to the faction's generic sprite. The archetypes have
                        // always fought differently — a shield-bearer shrugs off sloppy timing, an archer bites
                        // back — but they all shared one sprite with a CSS tint and a badge emoji, so none of
                        // that variety was visible. Each now has its own drawing.
                        const foeUrl = (en) => art[`foe_${en.art || EVENT_ART[ev.kind]}_${en.kind}`]?.url
                            || art[EVENT_ART[ev.kind]]?.url;
                        return raidEnemies.map((en, i) => (
                            <button
                                key={en.id} type="button"
                                className={`tw-enemy${en.dying ? " is-dying" : ""}${raidCd ? " is-cd" : ""}${en.takeable === false ? " is-taken" : ""}${en.mine ? " is-mine" : ""}`}
                                // Each foe roams on its OWN clock (per-enemy delay/duration/sway) so they move independently,
                                // sit low in the foreground, and draw above the buildings (z well over the ~192 building band).
                                style={{ left: `${en.x}%`, top: `${en.y}%`, zIndex: 240 + Math.round(en.y), animationDelay: `${((i * 0.83) % 2.6).toFixed(2)}s`, animationDuration: `${(3 + (i % 4) * 0.7).toFixed(2)}s`, "--sway": `${9 + (i % 3) * 6}px` }}
                                // ── A TAP ON A TAKEN FOE IS STILL A TAP ─────────────────────────────────
                                // This refused to fire at all when somebody else had the foe, so tapping a
                                // bandit in a plaza full of bandits did NOTHING — no fight, no message, no
                                // reason. Luke: "I think the fights that reserve enemies in town are annoying."
                                //
                                // The claim itself is worth keeping: a raid foe is a whole arena bout now, and
                                // two people on one bandit would each be fighting half a fight. What is not
                                // worth keeping is the dead tap. engageEnemy hands over a FREE foe on the same
                                // wave instead (see the redirect there), so the tap always starts something —
                                // nobody cares which bandit it was.
                                onClick={(e) => { e.stopPropagation(); if (!en.dying) startDuel(en.id, foeUrl(en)); }}
                                aria-label={en.takeable === false
                                    ? `${en.engagedName} is fighting this one — tap to take another`
                                    : `Fight the ${en.label || ev.name}`}
                            >
                                {/* Who's locked onto this foe — the thing that makes the fight feel shared instead
                                    of everyone swinging at their own copy. Yours reads "you". */}
                                {/* ── A SHARED BOSS WEARS ITS PARTY, NOT AN OWNER ─────────────────────────
                                    An ordinary foe shows who has claimed it, because that is the thing you
                                    need to know. The chieftain has no owner by design — everyone fights it —
                                    so it shows the pack instead: how many are on it and their sprites, which
                                    is what makes a shared boss read as shared rather than as a bar going down
                                    for no visible reason. */}
                                {en.shared ? (
                                    <span className="tw-enemy-party">
                                        {(state?.event?.party || []).slice(0, 5).map((m) => (
                                            <span key={m.id} className={`tw-enemy-partyhero${m.isYou ? " is-you" : ""}`} title={m.name}>
                                                {m.sprite ? /* eslint-disable-next-line @next/next/no-img-element */
                                                    <img src={m.sprite} alt="" /> : <span>🐺</span>}
                                            </span>
                                        ))}
                                        <b>{(state?.event?.party || []).length || 1} on it</b>
                                    </span>
                                ) : en.engagedBy ? (
                                    <span className={`tw-enemy-lock${en.mine ? " is-mine" : ""}`}>
                                        {en.mine ? "⚔️ you" : `⚔️ ${en.engagedName}`}
                                    </span>
                                ) : <span className="tw-enemy-crossed" aria-hidden="true">⚔️</span>}
                                {/* Per-foe HP, straight from the server, so everyone sees the same damage. */}
                                <span className="tw-enemy-hp"><span style={{ width: `${en.hpPct ?? 100}%` }} /></span>
                                {/* Archetype identity. A foe that FIGHTS differently has to LOOK different or the
                                    variety is invisible — so each carries its own tint, size and badge, and the
                                    non-plain ones name themselves. */}
                                {en.badge ? (
                                    <span className="tw-enemy-badge" style={{ background: en.tint || "#6b7686" }}>{en.badge}</span>
                                ) : null}
                                {en.kind !== "scrapper" ? (
                                    <span className="tw-enemy-tag" style={{ background: en.tint || "#6b7686", color: en.chieftain ? "#fff" : "#16121b" }}>{en.label}</span>
                                ) : null}
                                {foeUrl(en) ? (
                                    // eslint-disable-next-line @next/next/no-img-element
                                    <img
                                        src={foeUrl(en)} alt="" draggable={false}
                                        style={{
                                            transform: `scaleX(${en.flip ? -1 : 1}) scale(${en.scale ?? 1})`,
                                            // Tint the sprite toward its archetype colour so a wave reads as mixed
                                            // at a glance rather than a row of identical goblins.
                                            filter: en.tint
                                                ? `drop-shadow(0 0 7px ${en.tint}) drop-shadow(0 5px 7px rgba(0,0,0,0.55))`
                                                : undefined,
                                        }}
                                    />
                                ) : <span className="tw-enemy-emoji" style={{ transform: `scale(${en.scale ?? 1})`, display: "inline-block" }}>{en.emoji || ev.emoji}</span>}
                            </button>
                        ));
                    })() : null}
                    {/* Other players — only people ACTUALLY in town get a body in the world. Members who are
                        merely online elsewhere used to render as faded ghosts standing in the plaza, which reads
                        as a rendering bug rather than as "they're not here". They're still counted in the
                        "around" chip and listed in Who's here. */}
                    {otherList.filter((p) => p.inTown !== false).map((p) => <Avatar key={p.id} a={p} isYou={false} onTap={() => setMenuFor(p)} raiding={raidActive} />)}
                    {/* You */}
                    {you ? <Avatar a={{ ...me, name: "You", sprite: you.sprite, flip: you.flip, status: "🐺 you", chat: myChat, pet: you.pet, petFlip: you.petFlip }} isYou raiding={raidActive} /> : null}
                </div>

                {/* (The standalone Market Day ribbon lived here. It's folded into the status bubble above —
                    two pills pinned to the same corner of the same scene was always going to collide.) */}

                {/* Raid HUD (corner) + weapon-skill callout */}
                {state?.event && !state.event.defeated ? <RaidHUD ev={state.event} kills={raidKills} onExpire={load} /> : null}
                {/* ── ⚠️ "I WENT TO TOWN THE SECOND IT POPPED UP AND NOTHING" ──────────────────────────────
                    Sunflower Jinxx, who had fought the previous eight raids in a row, read an empty plaza as
                    a broken notification. It wasn't: the Candle Wake was summoned at 01:00 and the pack felled
                    it at 01:08, and she arrived at 01:12. But an empty plaza is what a late arrival and a
                    failed push both look like, and only this line tells them apart. No board and no payout —
                    she wasn't in the fight — just where the fight went. */}
                {!state?.event && state?.raidRecap?.missed ? (
                    <div className="tw-missed">
                        <span className="tw-missed-em">{state.raidRecap.emoji}</span>
                        <span>
                            <b>{state.raidRecap.name}</b>{" "}
                            {state.raidRecap.killed ? "was felled" : "moved on"}{" "}
                            {state.raidRecap.agoSecs < 90
                                ? "moments ago"
                                : `${Math.round(state.raidRecap.agoSecs / 60)} minutes ago`}
                            {" — you just missed this one."}
                        </span>
                    </div>
                ) : null}
                {raidProc ? (
                    <div className="tw-proc" style={{ "--pc": raidProc.color || "#ffb347" }} key={raidProc.key}>
                        <span className="tw-proc-emoji">{raidProc.emoji}</span> {raidProc.name}!
                    </div>
                ) : null}
                {state?.event && !state.event.defeated ? <div className="tw-raid-tip">Tap the foes to strike — your gear sets your damage.</div> : null}
                {/* ── ALL HALLOWS': THE AIR ────────────────────────────────────────────────────────────────
                    Last in the scene and OUTSIDE tw-world, so these two cover the whole plaza and do not
                    scroll with the street — weather sits in front of the camera, not in the town.
                    The tint lands at z-91 and the fog at z-95, which is under every piece of UI (the lowest
                    is the online badge at 200), so nothing here can eat a tap or bury a button. Both are
                    pointer-events: none besides. */}
                {spooky ? (
                    <>
                        {/* Three bands at different depths, speeds and directions. One band reads as a moving
                            texture; three at different rates read as air with depth in it. */}
                        {/* Softens the one hard edge in the picture: the forest band ends on a ruled
                            horizontal line where it meets the ground, which reads as two images stacked
                            rather than as a wood standing behind a town. */}
                        <div className="hw-topfade" aria-hidden="true" />
                        <div className="hw-treemist" aria-hidden="true" />
                        {HW_LEAVES.map((l, i) => (
                            <span key={`leaf-${i}`} className="hw-leaf" aria-hidden="true"
                                style={{ left: `${l.x}%`,
                                    animationDuration: `${l.dur}s`, animationDelay: `${l.delay}s`,
                                    "--w": `${l.size}px`, "--h": `${Math.round(l.size * 0.78)}px`, "--dim": l.dim,
                                    "--drift": `${l.drift}vw`, "--spin": `${l.spin}deg` }} />
                        ))}
                        <div className="hw-nearhaze" aria-hidden="true" />
                        <div className="hw-fog hw-fog-1" aria-hidden="true" />
                        <div className="hw-fog hw-fog-2" aria-hidden="true" />
                        <div className="hw-fog hw-fog-3" aria-hidden="true" />
                    </>
                ) : null}
            {/* ── THE ACT LADDER ───────────────────────────────────────────────────────────────────────
                One rung open at a time, the rest visible but shut — the order IS the teaching, so a player
                can read where this act is going without being able to skip to the end of it. */}
            {/* ── ⚠️ A CONVERSATION, NOT A LIST ───────────────────────────────────────────────────
                This was an ordered list with Claim buttons down the right. Every structural thing
                about the ladder was already right — one rung open at a time, one-time, paying passive
                perks rather than gold — and none of it READ as a quest, because a list cannot want
                anything. The Mine Captain has a problem with his props; the list had a row.

                See QuestDialogue for the beats. The ladder is still in there, underneath the
                conversation, because acts.js is explicit that later rungs stay visible. */}

            </div>

            {/* ── ⚠️ MOUNTED OUTSIDE .tw-scene, LIKE EVERY OTHER MODAL ──────────────────────────────
                Luke: "when you tap the conversation, you're just locked in the modal with the NPC. You
                can't tap to see the next line. You can't even close the modal."

                This was rendered INSIDE the scene, and the scene carries

                    style={anyTownModal ? { pointerEvents: "none" } : undefined}

                which exists so a tap on a dialogue cannot also walk the hero underneath it. Opening this
                dialogue set that flag — and because the dialogue was a CHILD of the scene, it switched
                off the dialogue too. Every tap fell straight through to whatever sat behind it: measured,
                the centre of the panel hit .tw-levelup-btn and the close button hit .tw-buffcele-sub.
                Nothing errors, and the modal looks completely normal while being entirely inert.

                ⚠️ AND IT WAS NEVER FULL-SCREEN EITHER. .tw-scene has a transform, which makes it the
                containing block for position:fixed descendants — so .qd-wrap's `fixed` resolved against
                the scene, not the viewport: 355x622 inside a 412x915 phone. [[filter-creates-containing-block]]
                is the same scar from the other side.

                Both faults are the same mistake — a modal living inside the thing it covers — and both
                go away by mounting it where boardOpen and smithOpen already are. */}
            {actOpen ? (
                <QuestDialogue
                    board={actBoard}
                    portrait={themed("questgiver")}
                    busy={Boolean(actBusy)}
                    onAccept={acceptAct}
                    onClaim={claimAct}
                    onClose={() => setActOpen(false)}
                />
            ) : null}

            {/* The plaza's chat belongs to the plaza — see the note on the header above. */}
            {town ? null : (
            <section className="card tw-chatbar">
                {chatRows.length ? (
                    <div className="tw-chatlog" aria-label="Plaza chat log">
                        {chatRows.slice().reverse().map((m) => (
                            <div key={m.id} className={`tw-clog-row${m.mine ? " mine" : ""}${m.pending ? " is-pending" : ""}`}>
                                <span className="tw-clog-hero" aria-hidden="true">
                                    {m.sprite ? (
                                        // eslint-disable-next-line @next/next/no-img-element
                                        <img src={m.sprite} alt="" style={{ transform: m.flip ? "scaleX(-1)" : "none" }} />
                                    ) : <span className="tw-clog-fallback">{(m.name || "?").slice(0, 1).toUpperCase()}</span>}
                                </span>
                                <span className="tw-clog-main">
                                    <span className="tw-clog-top"><span className="tw-clog-name">{m.name}</span><span className="tw-clog-time">{relTime(m.at)}</span></span>
                                    {m.notice ? <NoticeBody body={m.body} className="tw-clog-body" /> : <span className="tw-clog-body">{m.body}</span>}
                                </span>
                            </div>
                        ))}
                    </div>
                ) : null}
                <form onSubmit={sendChat} className="tw-chat-form">
                    <input value={chatText} onChange={onChatChange} placeholder="Say something to the plaza…" maxLength={200} aria-label="Town chat message" />
                    <button type="submit" className="tw-chat-send" disabled={!chatText.trim()} aria-label="Send">➤</button>
                </form>
                <div className="tw-emote-row">
                    <button type="button" onClick={wave} title="Wave">👋</button>
                    {["❤️", "😂", "🔥", "👍", "😮", "✨", "🐺"].map((em) => (
                        <button type="button" key={em} onClick={() => quickEmote(em)} aria-label={`Send ${em}`}>{em}</button>
                    ))}
                </div>
                {state?.raidAdmin && !state?.event ? (
                    <div className="tw-owner-spawn">
                        <span className="muted">🔒 Surprise drop — pushes the whole pack:</span>
                        {/* Driven by the server's raid catalog, not a typed-out list. Three factions shipped
                            with art, archetypes and push copy and had no button here, so the only way one could
                            ever appear was a random cron roll. */}
                        {(state?.raidKinds || []).map((k) => (
                            <button type="button" key={k.key} onClick={() => spawnEvent(k.key)}>
                                {k.emoji} {k.name}{k.boss ? " (boss)" : ""}
                            </button>
                        ))}
                    </div>
                ) : null}
                {state?.raidAdmin && state?.event ? (
                    <div className="tw-owner-spawn">
                        <span className="muted">🔒 Raid admin:</span>
                        <button type="button" onClick={endEvent} style={{ borderColor: "rgba(255,215,110,0.5)", background: "rgba(255,215,110,0.14)", color: "#ffe0a0" }}>⏹️ End raid now</button>
                    </div>
                ) : null}
            </section>
            )}

            {/* Roster overlay — see who's doing what without walking */}
            {roster ? (
                <div className="tw-roster" onClick={() => setRoster(false)} role="presentation">
                    <div className="tw-roster-panel" onClick={(e) => e.stopPropagation()}>
                        <div className="tw-roster-head"><strong>👥 Around town — {otherList.length + 1}</strong><button type="button" onClick={() => setRoster(false)} aria-label="Close">✕</button></div>
                        <div className="tw-roster-list">
                            <div className="tw-roster-row is-you"><span className="tw-roster-name">You</span><span className="tw-roster-status">🐺 walking around</span></div>
                            {otherList.length === 0 ? <div className="muted" style={{ padding: "10px 4px", fontSize: "0.85rem" }}>Nobody else is around right now.</div> : null}
                            {otherList.map((p) => (
                                <div key={p.id} className="tw-roster-row">
                                    <span className="tw-roster-name">{p.name}</span>
                                    <span className="tw-roster-status">{p.status}</span>
                                    <button type="button" className="tw-roster-go" onClick={() => { walkToWorld(p.x + (p.x > me.x ? -3 : 3), p.y); setRoster(false); }}>Walk over →</button>
                                </div>
                            ))}
                        </div>
                    </div>
                </div>
            ) : null}

            {/* The Stockade — shame / pelt the occupant, three of each a day */}
            {/* THE BALLOT. Everyone gets one vote and may change it; putting a NAME up costs gold, which is the
                only thing keeping the board short and funny rather than everyone nominating everyone. */}
            {voteOpen && stockade?.election?.phase === "voting" ? (
                <div className="tw-roster" onClick={() => setVoteOpen(false)} role="presentation">
                    <div className="tw-roster-panel" onClick={(e) => e.stopPropagation()}>
                        <div className="tw-roster-head"><strong>🗳️ The Stockade Ballot</strong><button type="button" onClick={() => setVoteOpen(false)} aria-label="Close">✕</button></div>
                        <p className="tw-stock-reason">
                            The town votes. Whoever leads when the poll closes spends {stockade.election.sentenceLabel || "a day"}
                            in the pillory — and the next poll opens the moment they go in.
                        </p>
                        {stockFlash ? <div className="tw-merchant-flash">{stockFlash}</div> : null}
                        <div className="tw-ballot">
                            {stockade.election.nominees?.length ? stockade.election.nominees.map((n) => (
                                <button key={n.id} type="button"
                                    className={`tw-ballot-row${stockade.election.myVote === n.id ? " is-mine" : ""}`}
                                    disabled={stockBusy} onClick={() => stockPost({ kind: "vote", target: n.id })}>
                                    {n.art ? (
                                        // eslint-disable-next-line @next/next/no-img-element
                                        <img src={n.art} alt="" draggable="false" />
                                    ) : <span className="tw-ballot-blank" aria-hidden="true" />}
                                    <span className="tw-ballot-body">
                                        <b>{n.name}</b>
                                        <em>&ldquo;{n.crime}&rdquo;</em>
                                    </span>
                                    <span className="tw-ballot-votes">{n.votes}</span>
                                </button>
                            )) : <p className="muted" style={{ margin: 0 }}>Nobody has been accused yet. Someone has to start it.</p>}
                        </div>
                        {/* Put a name up. The crime is optional — leave it blank and the charge sheet picks one. */}
                        {!stockade.election.myNomination ? (
                            <div className="tw-nominate">
                                {nomPick ? (
                                    <div className="tw-nom-picked">
                                        {/* eslint-disable-next-line @next/next/no-img-element */}
                                        <img src={nomPick.avatarUrl} alt="" draggable="false" />
                                        <span className="tw-nom-picked-body"><b>{nomPick.displayLabel}</b><em>@{nomPick.alias} · Lv {nomPick.level}</em></span>
                                        <button type="button" className="tw-nom-clear" aria-label="Pick someone else"
                                            onClick={() => { setNomPick(null); setNomQuery(""); }}>✕</button>
                                    </div>
                                ) : (
                                    <div className="tw-nom-search">
                                        <input value={nomQuery} onChange={(e) => setNomQuery(e.target.value)}
                                            placeholder="Search the Den for who did it…" aria-label="Who to nominate" autoComplete="off" />
                                        {nomQuery.trim().length >= 2 ? (
                                            <div className="tw-nom-hits">
                                                {nomHits.length ? nomHits.map((m) => (
                                                    <button key={m.id} type="button" className="tw-nom-hit" onClick={() => { setNomPick(m); setNomHits([]); }}>
                                                        {/* eslint-disable-next-line @next/next/no-img-element */}
                                                        <img src={m.avatarUrl} alt="" draggable="false" />
                                                        <span className="tw-nom-hit-body"><b>{m.displayLabel}</b><em>@{m.alias} · Lv {m.level}</em></span>
                                                    </button>
                                                )) : <span className="tw-nom-empty">{nomSeeking ? "Searching…" : "Nobody by that name."}</span>}
                                            </div>
                                        ) : null}
                                    </div>
                                )}
                                <input value={nomCrime} onChange={(e) => setNomCrime(e.target.value)} placeholder="Their crime (optional)" aria-label="The crime" />
                                <button type="button" className="button primary" disabled={stockBusy || !nomPick}
                                    onClick={() => stockPost({ kind: "nominate", target: nomPick.id, crime: nomCrime.trim() || null })}>
                                    Accuse — <Coin /> {stockade.election.nominateCost}
                                </button>
                            </div>
                        ) : <p className="muted" style={{ margin: "8px 0 0", fontSize: "0.8rem" }}>You have made your accusation this round.</p>}
                    </div>
                </div>
            ) : null}

            {stockOpen && stockade?.occupant ? (
                <div className="tw-roster" onClick={() => setStockOpen(false)} role="presentation">
                    <div className="tw-roster-panel" onClick={(e) => e.stopPropagation()}>
                        <div className="tw-roster-head"><strong>⛓️ The Stockade</strong><button type="button" onClick={() => setStockOpen(false)} aria-label="Close">✕</button></div>
                        <p className="tw-stock-reason">&ldquo;{stockade.occupant.reason}&rdquo;</p>
                        {stockFlash ? <div className="tw-merchant-flash">{stockFlash}</div> : null}

                        {stockade.isOccupant ? (
                            <p className="tw-stock-self">
                                You&rsquo;re the one in the stockade. It costs you nothing — just stand there and take it.
                            </p>
                        ) : (
                            <div className="tw-stock-actions">
                                <button type="button" className="tw-stock-btn is-shame" disabled={stockBusy || stockade.shame.used >= stockade.shame.max} onClick={() => stockAct("shame")}>
                                    <span className="tw-stock-ico" aria-hidden="true">👉</span>
                                    <span className="tw-stock-lbl">Shame them</span>
                                    <span className="tw-stock-meta">+{stockade.shame.xp} XP</span>
                                    <span className="tw-stock-left">{Math.max(0, stockade.shame.max - stockade.shame.used)}/{stockade.shame.max}</span>
                                </button>
                                <button type="button" className="tw-stock-btn is-fruit" disabled={stockBusy || stockade.fruit.used >= stockade.fruit.max} onClick={() => stockAct("fruit")}>
                                    <span className="tw-stock-ico" aria-hidden="true">🍅</span>
                                    <span className="tw-stock-lbl">Throw rotten fruit</span>
                                    <span className="tw-stock-meta">+{stockade.fruit.xp} XP · +{stockade.fruit.coin} <Coin /></span>
                                    <span className="tw-stock-left">{Math.max(0, stockade.fruit.max - stockade.fruit.used)}/{stockade.fruit.max}</span>
                                </button>
                                {/* THE WARDEN'S KEY. Drawn only for the member wearing the piece that grants
                                    it — the flag is false for everybody else, so nobody is shown a mercy they
                                    cannot extend. One a week, claimed server-side. */}
                                {stockade.wardensKey ? (
                                    <button type="button" className="tw-stock-btn is-key" disabled={stockBusy} onClick={() => stockAct("unlock")}>
                                        <span className="tw-stock-ico" aria-hidden="true">🗝️</span>
                                        <span className="tw-stock-lbl">Turn the warden&apos;s key</span>
                                        <span className="tw-stock-meta">Let them out</span>
                                        <span className="tw-stock-left">1/week</span>
                                    </button>
                                ) : null}
                            </div>
                        )}

                        <div className="tw-stock-stage">
                            <div className={`tw-stock-figure${hitFx ? ` is-${hitFx}` : ""}`}>
                                {stockade.occupant.artUrl || stockade.occupant.spriteUrl ? (
                                    // eslint-disable-next-line @next/next/no-img-element
                                    <img src={stockade.occupant.artUrl || stockade.occupant.spriteUrl} alt={`${stockade.occupant.name} in the stockade`} draggable={false} />
                                ) : <span style={{ fontSize: 64 }}>😔</span>}
                                {splats.map((sp) => (
                                    <span key={sp.id} className="tw-splat" style={{ left: `calc(50% + ${sp.x}px)`, top: `calc(50% + ${sp.y}px)` }} aria-hidden="true">🍅</span>
                                ))}
                                {flying.map((f) => (
                                    <span key={f.id} className="tw-fruit-fly" style={{ "--from": `${f.from}px`, "--to": `${f.to}px`, "--spin": `${f.spin}deg`, animationDelay: `${f.delay}ms` }} aria-hidden="true">🍅</span>
                                ))}
                                {/* THE CHARGE SHEET, nailed up beside them — and it reads the ACTUAL charge now.
                                    It was hardcoded to "EXPLOITATION & ABUSE / attempted to ruin the game for
                                    the wolf pack", which was right when the stockade only ever held a caught
                                    cheater. The town elects people into it now on joke charges, so a board
                                    that always says the same grave thing is both wrong and unfunny — the crime
                                    is the whole joke and the sign is where you read it. */}
                                <div className="tw-stock-sign">
                                    <div className="tw-stock-sign-title">BY ORDER<br />OF THE DEN</div>
                                    <div className="tw-stock-sign-body">{stockade.occupant.reason || "conduct unbecoming"}</div>
                                </div>
                            </div>
                            <div className="tw-stock-name">{stockade.occupant.name}</div>
                            <div className="tw-stock-tally">Shamed {stockade.occupant.shameCount}× · Pelted {stockade.occupant.fruitCount}×</div>
                        </div>
                    </div>
                </div>
            ) : null}

            {/* Quest-Giver — daily town bounties */}
            {questOpen ? (
                <div className="tw-roster" onClick={() => setQuestOpen(false)} role="presentation">
                    <div className="tw-roster-panel" onClick={(e) => e.stopPropagation()}>
                        <div className="tw-roster-head"><strong>📜 {hunts[0]?.giver || "Town Bounties"}</strong><button type="button" onClick={() => setQuestOpen(false)} aria-label="Close">✕</button></div>
                        <p className="muted" style={{ margin: "-2px 2px 8px", fontSize: "0.85rem", fontStyle: "italic" }}>&ldquo;{hunts[0]?.greeting || GENERIC_GREETING}&rdquo;</p>
                        {questFlash ? <div className="tw-merchant-flash">{questFlash}</div> : null}

                        {/* ── THE HUNT ────────────────────────────────────────────────────────────────
                            This town's own work: kills in the map it opens onto. Above the dailies because
                            it is the thing this character is FOR — the plaza bounties are the Quartermaster's
                            list and they are the same list in every town. */}
                        {hunts.length ? (
                            <>
                                <h4 className="tw-hunt-h">The Hunt &mdash; {hunts[0].mapName}</h4>
                                <div className="tw-quests">
                                    {hunts.map((h) => {
                                        const pct = Math.max(0, Math.min(100, Math.round((h.progress / h.target) * 100)));
                                        return (
                                            <div key={h.key} className={`tw-quest${h.claimed ? " is-claimed" : ""}`}>
                                                {h.art ? (
                                                    // eslint-disable-next-line @next/next/no-img-element
                                                    <img className="tw-hunt-art" src={h.art} alt="" draggable={false} />
                                                ) : <span className="tw-hunt-pip" aria-hidden="true" />}
                                                <div className="tw-quest-body">
                                                    <div className="tw-quest-top">
                                                        <strong>{h.target}&times; {h.name}</strong>
                                                        <span className="tw-quest-reward">
                                                            <img src="/images/ui/coin.png" alt="" className="tw-quest-coin" draggable="false" />{h.gold}
                                                        </span>
                                                    </div>
                                                    <div className="muted" style={{ fontSize: "0.76rem" }}>{h.line}</div>
                                                    <div className="tw-quest-bar"><span style={{ width: `${pct}%` }} /></div>
                                                    <div className="tw-quest-prog muted">{h.progress}/{h.target}</div>
                                                </div>
                                                {h.claimed ? <span className="tw-quest-tag is-done" aria-label="Claimed"><Gi.GiCheckMark /></span>
                                                    : h.claimable ? <button type="button" className="tw-quest-claim" disabled={huntBusy === h.key} onClick={() => claimHunt(h.key)}>Claim</button>
                                                        : null}
                                            </div>
                                        );
                                    })}
                                </div>
                                <h4 className="tw-hunt-h">Around the plaza</h4>
                            </>
                        ) : null}

                        <div className="tw-quests">
                            {(state?.quests || []).map((q) => {
                                const pct = Math.max(0, Math.min(100, Math.round((q.progress / q.target) * 100)));
                                return (
                                    <div key={q.key} className={`tw-quest${q.claimed ? " is-claimed" : ""}`}>
                                        <QuestIcon activity={q.key} art={art} />
                                        <div className="tw-quest-body">
                                            <div className="tw-quest-top"><strong>{q.label}</strong><span className="tw-quest-reward"><img src="/images/ui/coin.png" alt="" className="tw-quest-coin" draggable="false" />{q.gold}</span></div>
                                            <div className="muted" style={{ fontSize: "0.76rem" }}>{q.desc}</div>
                                            <div className="tw-quest-bar"><span style={{ width: `${pct}%` }} /></div>
                                            <div className="tw-quest-prog muted">{q.progress}/{q.target}</div>
                                        </div>
                                        {q.claimed ? <span className="tw-quest-tag is-done" aria-label="Claimed"><Gi.GiCheckMark /></span>
                                            : q.done ? <button type="button" className="tw-quest-claim" disabled={questBusy} onClick={() => claimQuest(q.key)}>Claim</button>
                                                : null}
                                    </div>
                                );
                            })}
                        </div>
                        {/* ⚠️ THE FOOTNOTE WAS A LEAK OF ITS OWN. It named the Grove to every member in town, including
                            the ones the Hunt block above is now correctly hidden from — so the one line left on screen
                            was the one explaining a feature they cannot see. It says what is actually there. */}
                        <p className="muted" style={{ fontSize: "0.76rem", margin: "10px 2px 0" }}>
                            {hunts.length
                                ? "Both refresh daily. Hunts tick as you fight in the Grove; bounties as you play in the plaza."
                                : "Bounties refresh daily, and tick as you play in the plaza."}
                        </p>
                    </div>
                </div>
            ) : null}

            {/* Traveling Merchant wares */}
            {gourdOpen && gourd ? (
                <GourdfatherStall art={art.gourdfather?.url || null} candyArt={art.hw_candy?.url || null} lines={gourd} onClose={() => setGourdOpen(false)} />
            ) : null}

            {merchantOpen ? (
                <div className="tw-roster" onClick={() => setMerchantOpen(false)} role="presentation">
                    <div className="tw-roster-panel" onClick={(e) => e.stopPropagation()}>
                        <div className="tw-roster-head" style={{ display: "flex", alignItems: "center", gap: 8 }}>
                            {art.merchant?.url ? (
                                // eslint-disable-next-line @next/next/no-img-element
                                <img src={art.merchant.url} alt="" draggable={false} style={{ width: 34, height: 34, objectFit: "contain", filter: "drop-shadow(0 2px 3px rgba(0,0,0,0.5))" }} />
                            ) : <span aria-hidden="true">🧳</span>}
                            <strong style={{ flex: 1 }}>Traveling Merchant</strong>
                            <button type="button" onClick={() => setMerchantOpen(false)} aria-label="Close">✕</button>
                        </div>
                        <p className="muted" style={{ margin: "-2px 2px 8px", fontSize: "0.85rem", fontStyle: "italic" }}>&ldquo;Rare goods, fair prices! Fancy a chest, friend?&rdquo;</p>
                        {merchantFlash ? <div className="tw-merchant-flash">{merchantFlash}</div> : null}
        <div className="tw-wares">
                            {(state?.merchant || []).map((w) => {
                                const soldOut = w.remaining <= 0;
                                const afford = (you?.gold || 0) >= w.price;
                                return (
                                    <button key={w.tier} type="button" className={`tw-ware${soldOut ? " is-soldout" : ""}`} disabled={!afford || soldOut || merchantBusy} onClick={() => buyChest(w.tier)}>
                                        {w.discountPct ? <span className="tw-ware-deal">-{w.discountPct}%</span> : null}
                                        {w.image ? (
                                            // eslint-disable-next-line @next/next/no-img-element
                                            <img className="tw-ware-img" src={w.image} alt="" draggable={false} />
                                        ) : <span className="tw-ware-emoji" aria-hidden="true">{w.emoji}</span>}
                                        <span className="tw-ware-label">{w.label}</span>
                                        <span className="tw-ware-price">
                                            {w.orig && w.orig !== w.price ? <span className="tw-ware-orig"><Coin /> {w.orig.toLocaleString()}</span> : null}
                                            <span className="tw-ware-now"><Coin /> {w.price.toLocaleString()}</span>
                                        </span>
                                        <span className={`tw-ware-left${soldOut ? " is-out" : ""}`}>{soldOut ? "back tomorrow" : `${w.remaining}/${w.capPerDay} today`}</span>
                                    </button>
                                );
                            })}
                        </div>
                        {/* High-roller gear gamble */}
                        <button type="button" className="tw-gamble" disabled={(you?.gold || 0) < 1000 || merchantBusy} onClick={gambleGear}>
                            {art.dice?.url ? (
                                // eslint-disable-next-line @next/next/no-img-element
                                <img className="tw-gamble-ico" src={art.dice.url} alt="" draggable={false} style={{ width: 38, height: 38, objectFit: "contain" }} />
                            ) : <span className="tw-gamble-ico" aria-hidden="true">🎲</span>}
                            <span className="tw-gamble-body">
                                <span className="tw-gamble-title">Gamble for gear</span>
                                <span className="tw-gamble-sub">A random piece — rarely up to Tier 4!</span>
                            </span>
                            <span className="tw-gamble-price"><Coin /> 1,000</span>
                        </button>
                        <p className="muted" style={{ fontSize: "0.8rem", margin: "10px 2px 0" }}><Coin /> You have {(you?.gold || 0).toLocaleString()} gold · chests & gear live in your Gear.</p>
                    </div>
                </div>
            ) : null}

            {/* Tap-a-player action sheet */}
            {menuFor ? (
                <div className="tw-roster" onClick={() => setMenuFor(null)} role="presentation">
                    <div className="tw-roster-panel tw-menu-panel" onClick={(e) => e.stopPropagation()}>
                        <div className="tw-roster-head"><strong>{menuFor.friend ? "⭐ " : ""}{menuFor.name}</strong><button type="button" onClick={() => setMenuFor(null)} aria-label="Close">✕</button></div>
                        <div className="muted" style={{ fontSize: "0.82rem", margin: "-2px 2px 8px" }}>{menuFor.status}</div>
                        <div className="tw-menu-actions">
                            <button type="button" className="tw-menu-btn" onClick={() => { walkToWorld(menuFor.x + (menuFor.x > me.x ? -3 : 3), menuFor.y); setMenuFor(null); }}>🚶 Walk over</button>
                            <button type="button" className="tw-menu-btn" onClick={() => { quickEmote("👋"); setMenuFor(null); }}>👋 Wave</button>
                            {menuFor.alias ? <Link href={`/marketplace/u/${menuFor.alias}`} className="tw-menu-btn">👤 View profile</Link> : null}
                            {menuFor.alias ? <Link href={`/marketplace/farm?u=${encodeURIComponent(menuFor.alias)}`} className="tw-menu-btn">🏡 Visit farm</Link> : null}
                            {menuFor.alias ? <Link href={`/marketplace/trade/new?to=${encodeURIComponent(menuFor.alias)}`} className="tw-menu-btn">🤝 Trade</Link> : null}
                        </div>
                    </div>
                </div>
            ) : null}

            {/* Town Hall — what's happening + collective plaza fund */}
            {boardOpen ? (
                <div className="tw-roster" onClick={() => setBoardOpen(false)} role="presentation">
                    <div className="tw-roster-panel" onClick={(e) => e.stopPropagation()}>
                        <div className="tw-roster-head"><strong>🏛️ Town Hall</strong><button type="button" onClick={() => setBoardOpen(false)} aria-label="Close">✕</button></div>

                        <div className="tw-board-section">
                            <div className="tw-board-title">🟢 Who&apos;s online — {otherList.length + 1}</div>
                            <div className="tw-heroes">
                                {you ? (
                                    <div className="tw-hero is-you">
                                        <div className="tw-hero-card">
                                            {you.sprite ? (
                                                // eslint-disable-next-line @next/next/no-img-element
                                                <img src={you.sprite} alt="You" draggable={false} style={you.flip ? { transform: "scaleX(-1)" } : undefined} />
                                            ) : <span className="tw-hero-fallback" aria-hidden="true">🐺</span>}
                                        </div>
                                        <div className="tw-hero-name">You</div>
                                        <div className="tw-hero-status">🐺 in the plaza</div>
                                    </div>
                                ) : null}
                                {otherList.map((p) => (
                                    <button key={p.id} type="button" className={`tw-hero${p.friend ? " is-friend" : ""}`} onClick={() => { setBoardOpen(false); setMenuFor(p); }}>
                                        <div className="tw-hero-card">
                                            {p.sprite ? (
                                                // eslint-disable-next-line @next/next/no-img-element
                                                <img src={p.sprite} alt={p.name} draggable={false} style={p.flip ? { transform: "scaleX(-1)" } : undefined} />
                                            ) : <span className="tw-hero-fallback" aria-hidden="true">🐺</span>}
                                        </div>
                                        <div className="tw-hero-name">{p.friend ? "⭐ " : ""}{p.name}</div>
                                        <div className="tw-hero-status">{p.status}</div>
                                    </button>
                                ))}
                            </div>
                            {otherList.length === 0 ? <p className="muted" style={{ fontSize: "0.8rem", margin: "8px 2px 0" }}>Just you around the Den right now — the plaza fills up as members come online.</p> : null}
                        </div>

                        {/* Goods for the town, this week. Mounted only while the Hall is open, so it reads once per visit. */}
                        <TownCommissions />

                        {projects.length ? (
                            <div className="tw-board-section">
                                <div className="tw-board-title">🏗️ Town Development<span className="tw-board-gold"><Coin /> {(you?.gold || 0).toLocaleString()}</span></div>
                                <p className="muted" style={{ fontSize: "0.8rem", margin: "0 2px 8px" }}>
                                    Everyone pools gold into the town we all share. Every level is a perk the WHOLE Den keeps — forever.
                                </p>
                                {(townBonuses.xpPct || townBonuses.goldPct) ? (
                                    <div className="tw-town-perks">
                                        {townBonuses.xpPct ? <span>✨ +{townBonuses.xpPct}% XP</span> : null}
                                        {townBonuses.goldPct ? <span><Coin /> +{townBonuses.goldPct}% gold</span> : null}
                                        <span className="muted">town-wide, right now</span>
                                    </div>
                                ) : null}
                                {["civic", "building", "service", "unlock"].map((cat) => {
                                    const inCat = projects.filter((p) => p.category === cat);
                                    if (!inCat.length) return null;
                                    return (
                                        <div key={cat} className="tw-proj-group">
                                            <div className="tw-proj-cat">{CAT_LABEL[cat]}</div>
                                            {inCat.map((p) => (
                                                <div key={p.id} className={`tw-proj${p.maxed ? " is-maxed" : ""}`}>
                                                    <div className="tw-proj-head">
                                                        {PROJECT_ART[p.id] && art[PROJECT_ART[p.id]]?.url ? (
                                                            // eslint-disable-next-line @next/next/no-img-element
                                                            <img className="tw-proj-sprite" src={art[PROJECT_ART[p.id]].url} alt="" draggable={false} />
                                                        ) : <span className="tw-proj-emoji" aria-hidden="true"><Glyph value={p.emoji} size={20} /></span>}
                                                        <span className="tw-proj-name">{p.name}</span>
                                                        <span className="tw-proj-lvl">{p.maxed ? "MAX" : `Lv ${p.level}`}</span>
                                                    </div>
                                                    <p className="tw-proj-desc">{p.desc}</p>
                                                    {p.perkNow ? <p className="tw-proj-perk">Now: {p.perkNow}</p> : null}
                                                    {p.maxed ? null : (() => {
                                                        const myGold = you?.gold || 0;
                                                        const amounts = [100, 500, 2500];
                                                        const cheapest = amounts[0];
                                                        const canFundAny = myGold >= cheapest;
                                                        return (
                                                            <>
                                                                <div className="tw-fund-bar"><span style={{ width: `${p.progressPct}%` }} /></div>
                                                                <p className="tw-proj-cost"><Coin /> {p.goldIn.toLocaleString()} / {p.cost.toLocaleString()} → Lv {p.level + 1}{p.perkNext ? ` · ${p.perkNext}` : ""}</p>
                                                                <div className="tw-fund-btns">
                                                                    {amounts.map((amt) => (
                                                                        <button key={amt} type="button" disabled={contribBusy === p.id || myGold < amt} onClick={() => contribute(p.id, amt)}>+{amt.toLocaleString()}</button>
                                                                    ))}
                                                                </div>
                                                                {!canFundAny ? <CoinCta price={cheapest} have={myGold} label="Buy gold" className="tw-fund-cta" /> : null}
                                                            </>
                                                        );
                                                    })()}
                                                </div>
                                            ))}
                                        </div>
                                    );
                                })}
                            </div>
                        ) : null}

                        {state?.raidAdmin ? (
                            <div className="tw-board-section">
                                <div className="tw-board-title">🔧 Owner tools</div>
                                <button type="button" className={`tw-live-toggle${state?.eventsLive ? " is-on" : ""}`} onClick={toggleEventsLive}>
                                    {state?.eventsLive ? "🟢 Auto opening-events: LIVE" : "⚪ Auto opening-events: off"}
                                    <span className="muted">tap to {state?.eventsLive ? "turn off" : "turn on"} — pushes members when the shop opens</span>
                                </button>
                                <button type="button" className={`tw-live-toggle${state?.ownerGamePush ? " is-on" : ""}`} onClick={toggleOwnerGamePush}>
                                    {state?.ownerGamePush ? "🟢 Game push to the ledger app: ON" : "⚪ Game push to the ledger app: off"}
                                    <span className="muted">tap to {state?.ownerGamePush ? "turn off" : "turn on"} — you already get these in the browser; this is the second copy</span>
                                </button>
                            </div>
                        ) : null}
                    </div>
                </div>
            ) : null}

            {/* Blacksmith dialogue */}
            {smithOpen ? (
                <div className="tw-roster" onClick={() => setSmithOpen(false)} role="presentation">
                    <div className="tw-roster-panel tw-menu-panel" onClick={(e) => e.stopPropagation()}>
                        <div className="tw-roster-head"><strong>⚒️ The Blacksmith</strong><button type="button" onClick={() => setSmithOpen(false)} aria-label="Close">✕</button></div>
                        <p className="muted" style={{ margin: "-2px 2px 10px", fontSize: "0.85rem", fontStyle: "italic" }}>&ldquo;Bring me your old gear, wolf — I&apos;ll salvage it into parts, or we&apos;ll enhance what you&apos;ve got at the anvil.&rdquo;</p>
                        <div className="tw-menu-actions">
                            <Link href="/marketplace/blacksmith" className="tw-menu-btn">🔨 Visit the Forge →</Link>
                            <Link href="/marketplace/inventory" className="tw-menu-btn">🛡️ Your gear</Link>
                        </div>
                    </div>
                </div>
            ) : null}

            {/* High-roller gear reveal — suspense roll → rarity burst */}
            {gambleReveal ? <GambleReveal reveal={gambleReveal} diceUrl={art.dice?.url} onClose={() => setGambleReveal(null)} /> : null}

            {/* Raid victory recap */}
            {/* The swing bar is only ever the "opening…" beat now — the fight itself happens on the arena
                screen. Kept as a component rather than deleted because a queued tap from an old tab can still
                resolve the old way (see the `duel` branch in the route). */}
            {swing?.opening ? (
                <div className="tw-raid-opening" role="status">
                    <b>{swing.label || "A raider"}</b>
                    <span>squaring up…</span>
                </div>
            ) : swing ? <SwingBar foe={swing} onSwing={(d) => resolveSwing(swing.enemyId, swing.foeArt, d)} onCancel={() => setSwing(null)} /> : null}
            {raidNote ? <div className="tw-raid-note" role="status">{raidNote}</div> : null}
            {duel ? <DuelModal duel={duel} youSprite={you?.sprite} youFlip={you?.flip} onClose={closeDuel} /> : null}

            {bossOpen && state?.event?.boss ? <BossRaidModal ev={state.event} bossArt={art[EVENT_ART[state.event.kind]]?.url} you={you} onStrike={bossStrike} onClose={() => setBossOpen(false)} /> : null}

            {/* Itemised raid wrap-up: what YOU dealt and earned, plus the full damage board. */}
            {bossRecap ? (
                <div className="tw-duel" role="presentation" onClick={dismissRecap}>
                    <div className="tw-recap" onClick={(e) => e.stopPropagation()}>
                        <div className="tw-recap-head">
                            <div className="tw-recap-emoji" aria-hidden="true">{bossRecap.killed ? "🏆" : "💨"}</div>
                            <h3 className="tw-recap-title">{bossRecap.killed ? `${bossRecap.name} FELLED!` : `${bossRecap.name} escaped`}</h3>
                            <p className="tw-recap-sub">
                                {bossRecap.fighters} {bossRecap.fighters === 1 ? "wolf" : "wolves"} fought · {Number(bossRecap.totalDamage).toLocaleString()} total damage
                            </p>
                        </div>

                        {/* YOUR PERFORMANCE — a medal for the podium, your share drawn as a bar, and the
                            damage split into what you swung for and what you earned by holding the square. */}
                        <div className="tw-recap-you">
                            <div className="tw-recap-perf">
                                <span className="tw-recap-medal" aria-hidden="true">
                                    {bossRecap.me.rank === 1 ? "🥇" : bossRecap.me.rank === 2 ? "🥈" : bossRecap.me.rank === 3 ? "🥉" : "⚔️"}
                                </span>
                                <span className="tw-recap-perfbody">
                                    <b>
                                        {bossRecap.me.rank ? `#${bossRecap.me.rank} of ${bossRecap.fighters}` : "You fought"}
                                        {/* Name the band you earned — the payout is tiered by contribution now, so
                                            "why did I get this much" has to be answerable from the recap itself. */}
                                        {bossRecap.me.tierLabel ? <span className={`tw-recap-tier is-${bossRecap.me.tier}`}>{bossRecap.me.tierLabel}</span> : null}
                                    </b>
                                    <em>{Number(bossRecap.me.damage).toLocaleString()} damage · {bossRecap.me.share}% of the pack&apos;s total</em>
                                </span>
                            </div>
                            <div className="tw-recap-sharebar" aria-hidden="true">
                                <span style={{ width: `${Math.max(2, Math.min(100, bossRecap.me.share))}%` }} />
                            </div>
                            <div className="tw-recap-yousub">
                                {bossRecap.me.hits ? `${bossRecap.me.hits} strike${bossRecap.me.hits === 1 ? "" : "s"}` : "no strikes"}
                                {bossRecap.me.passive ? ` · ${Number(bossRecap.me.passive).toLocaleString()} just for holding the square` : ""}
                            </div>
                        </div>

                        {/* THE HAUL — big cards, not chips. This is the payoff for the whole raid. */}
                        <div className="tw-recap-hauline">Your haul</div>
                        <div className="tw-recap-haul">
                            {bossRecap.me.gold ? (
                                <div className="tw-recap-prize is-gold" style={{ animationDelay: "0.05s" }}>
                                    <span className="tw-recap-prize-ico" aria-hidden="true"><Coin size={16} /></span>
                                    <b>+{Number(bossRecap.me.gold).toLocaleString()}</b><em>gold</em>
                                </div>
                            ) : null}
                            {bossRecap.me.xp ? (
                                <div className="tw-recap-prize is-xp" style={{ animationDelay: "0.16s" }}>
                                    <span className="tw-recap-prize-ico" aria-hidden="true">⭐</span>
                                    <b>+{Number(bossRecap.me.xp).toLocaleString()}</b><em>XP</em>
                                </div>
                            ) : null}
                            {bossRecap.me.chest ? (
                                <div className="tw-recap-prize is-chest" style={{ animationDelay: "0.27s" }}>
                                    <span className="tw-recap-prize-ico" aria-hidden="true">🧰</span>
                                    <b>{bossRecap.me.chest[0].toUpperCase() + bossRecap.me.chest.slice(1)}</b><em>chest</em>
                                </div>
                            ) : null}
                            {!bossRecap.me.gold && !bossRecap.me.xp && !bossRecap.me.chest ? (
                                <span className="muted" style={{ fontSize: "0.82rem" }}>Still counting the spoils — one moment.</span>
                            ) : null}
                        </div>
                        {bossRecap.me.chest ? <p className="tw-recap-chesthint">Open it from your Chests — that&apos;s where the gear is.</p> : null}

                        <div className="tw-recap-boardhead">Damage board</div>
                        <div className="tw-recap-board">
                            {bossRecap.board.map((r) => (
                                <div key={r.rank} className={`tw-recap-row${r.isYou ? " is-you" : ""}`}>
                                    <span className="tw-recap-rank">{r.rank}</span>
                                    <span className="tw-recap-hero" aria-hidden="true">
                                        {r.sprite ? /* eslint-disable-next-line @next/next/no-img-element */ <img src={r.sprite} alt="" style={{ transform: r.flip ? "scaleX(-1)" : "none" }} /> : "🐺"}
                                    </span>
                                    <span className="tw-recap-name">{r.isYou ? "You" : r.name}</span>
                                    <span className="tw-recap-dmg">{Number(r.damage).toLocaleString()}</span>
                                </div>
                            ))}
                        </div>

                        <button type="button" className="tw-levelup-btn" onClick={dismissRecap}>
                            {bossRecap.killed ? "Nice work! 🐺" : "Next time"}
                        </button>
                    </div>
                </div>
            ) : null}
            {/* ── THE RAID FIGHT, FOUGHT HERE ──────────────────────────────────────────────────────────────
                The Arena's own renderer, mounted over the street. Not a copy of it — the same component, the
                same bout on the same row — so there is still exactly one fight UI to fix, which was the whole
                point of the arrangement this replaces. What changes is only that the plaza keeps the player.

                It draws nothing until `fight` is set, and it is `position: fixed; inset: 0` when it does, so
                it needs nothing from the layout here. On the way out we reload the town: the wave has moved
                while you were swinging at it, and possibly finished. */}
            {fight ? (
                // Keyed on the foe so a second raider mounts a FRESH fight. ArenaClient seeds its state from
                // `initial` once, on mount — handing the same instance a new bout would leave the previous
                // one on screen.
                // `spooky` rides along: a raid you started from a dressed plaza should not drop you into a
                // sunlit colosseum. Same flag, same screen, one step further in.
                <ArenaClient key={fight.bout?.foe?.id || "raid"} initial={fight} boutOnly halloween={spooky}
                    onLeave={(done) => {
                        // ── WHAT THAT FIGHT PAID ─────────────────────────────────────────────────────
                        // The raid's running haul used to be summed from the per-duel reward that came
                        // back from the tap. The tap is a bout now, so the only place that reward exists
                        // is on the bout's own recap — and nothing was reading it, which is why the raid
                        // recap showed a Laurels screen with no gold, no XP and no drops on it.
                        const r = done?.recap?.raid?.reward || null;
                        if (r) setRaidHaul((h) => ({
                            xp: h.xp + (Number(r.xp) || 0),
                            gold: h.gold + (Number(r.coin) || 0),
                            drops: h.drops + ((r.loot || []).length || 0),
                        }));
                        const w = Number(done?.recap?.raid?.wins);
                        if (Number.isFinite(w)) setRaidKills(w);
                        setFight(null); load();
                    }} />
            ) : null}
            {bossReward ? (
                <div className="tw-duel" role="presentation" onClick={() => setBossReward(null)}>
                    <div className="tw-duel-card" onClick={(e) => e.stopPropagation()} style={{ textAlign: "center" }}>
                        <div className="tw-duel-verdict win" style={{ fontSize: "1.5rem" }}>🏆 BOSS FELLED!</div>
                        <div className="muted" style={{ margin: "4px 0 10px" }}>The pack brought it down together.</div>
                        <div className="tw-duel-rewards" style={{ justifyContent: "center" }}>
                            {bossReward.xp ? <span className="tw-duel-chip xp">+{bossReward.xp} XP</span> : null}
                            {bossReward.gold ? <span className="tw-duel-chip gold">+{bossReward.gold} <Coin /></span> : null}
                            {bossReward.chest ? <span className="tw-duel-chip loot">🧰 {bossReward.chest[0].toUpperCase() + bossReward.chest.slice(1)} Chest</span> : null}
                        </div>
                        <button type="button" className="tw-levelup-btn" style={{ marginTop: 12 }} onClick={() => setBossReward(null)}>Huzzah! 🐺</button>
                    </div>
                </div>
            ) : null}

            {/* Claimed the hidden glint → the source-exclusive decoration reveal (or "someone beat you to it"). */}
            {shinyReward ? (
                <div className="tw-duel" role="presentation" onClick={() => setShinyReward(null)}>
                    <div className="tw-duel-card" onClick={(e) => e.stopPropagation()} style={{ textAlign: "center", position: "relative", overflow: "hidden" }}>
                        {shinyReward === "gone" ? (
                            <>
                                <div style={{ fontSize: "2.4rem" }}>💨</div>
                                <div className="tw-duel-verdict" style={{ fontSize: "1.15rem" }}>Just missed it!</div>
                                <div className="muted" style={{ margin: "4px 0 10px" }}>Someone spotted that glimmer first. Keep your eyes peeled…</div>
                            </>
                        ) : (
                            <>
                                <div className="tw-shiny-burst" aria-hidden="true">{Array.from({ length: 14 }).map((_, i) => <span key={i} style={{ "--i": i }} />)}</div>
                                {/* ⚠️ THE SPRITE, NOT THE EMOJI. This drew deco.emoji, so the Aurora Orb's
                                    🔮 came up as a purple-pink crystal ball while the actual decoration is
                                    a blue-and-green aurora — Kaishiern reported being given two different
                                    objects. The emoji survives only as the fallback for a decoration whose
                                    art has not been generated yet. See no-emoji-in-ui. */}
                                <div style={{ fontSize: "2.8rem", position: "relative", zIndex: 2 }}>
                                    {(shinyReward.deco?.sprite || shinyReward.haul?.sprite)
                                        // eslint-disable-next-line @next/next/no-img-element
                                        ? <img src={shinyReward.deco?.sprite || shinyReward.haul.sprite} alt="" draggable={false}
                                            style={{ width: 96, height: 96, objectFit: "contain", display: "block", margin: "0 auto",
                                                filter: "drop-shadow(0 3px 6px rgba(0,0,0,0.6))" }} />
                                        : (shinyReward.deco?.emoji || "✨")}
                                </div>
                                <div className="tw-duel-verdict win" style={{ fontSize: "1.25rem", position: "relative", zIndex: 2 }}>✨ You caught the glimmer!</div>
                                {shinyReward.haul ? (
                                    <>
                                        <div style={{ fontWeight: 900, fontSize: "1.05rem", margin: "2px 0", position: "relative", zIndex: 2 }}>{shinyReward.haul.count} {shinyReward.haul.label}s</div>
                                        <div className="muted" style={{ margin: "2px 0 8px", fontSize: "0.82rem", position: "relative", zIndex: 2 }}>No decoration this time, but a good haul. They&apos;re waiting in your chests.</div>
                                    </>
                                ) : (
                                    <>
                                        <div style={{ fontWeight: 900, fontSize: "1.05rem", margin: "2px 0", position: "relative", zIndex: 2 }}>{shinyReward.deco?.name || "A rare decoration"}</div>
                                        <div className="muted" style={{ margin: "2px 0 8px", fontSize: "0.82rem", position: "relative", zIndex: 2 }}>A new {shinyReward.deco?.rarity || "rare"} decoration only ever found this way — it&apos;s in your Farm decorations.</div>
                                    </>
                                )}
                                {/* The glimmer pays real spoils too — show them, or the prize reads as thin for
                                    anyone who doesn't care about farm decorations. */}
                                <div style={{ display: "flex", gap: 6, justifyContent: "center", flexWrap: "wrap", margin: "0 0 10px", position: "relative", zIndex: 2 }}>
                                    {shinyReward.gold ? <span className="tw-recap-chip"><Coin /> +{Number(shinyReward.gold).toLocaleString()}</span> : null}
                                    {shinyReward.xp ? <span className="tw-recap-chip">⭐ +{Number(shinyReward.xp).toLocaleString()} XP</span> : null}
                                    {shinyReward.chest ? <span className="tw-recap-chip">🎁 {shinyReward.chest} chest</span> : null}
                                </div>
                            </>
                        )}
                        <button type="button" className="tw-levelup-btn" onClick={() => setShinyReward(null)}>{shinyReward === "gone" ? "Aw, next time" : "Sweet! ✨"}</button>
                    </div>
                </div>
            ) : null}

            {/* ── THE SACK ─────────────────────────────────────────────────────────────────────────────
                He has already run, already dropped it, and the candy is already in the balance — this is the
                receipt, and it is the only screen that ever says the number out loud. Deliberately the LAST
                thing that happens rather than the first: tapping a bucket and getting a modal would have
                skipped the entire reason the feature exists. */}
            {snatchCard ? (
                <div className="tw-duel" role="presentation" onClick={() => setSnatchCard(null)}>
                    <div className="tw-duel-card" onClick={(e) => e.stopPropagation()} style={{ textAlign: "center", position: "relative", overflow: "hidden" }}>
                        <div className="tw-shiny-burst" aria-hidden="true">{Array.from({ length: 14 }).map((_, i) => <span key={i} style={{ "--i": i }} />)}</div>
                        {art.hw_snatcher?.url ? (
                            // eslint-disable-next-line @next/next/no-img-element
                            <img src={art.hw_snatcher.url} alt="" draggable={false}
                                style={{ width: 120, height: 120, objectFit: "contain", display: "block", margin: "0 auto",
                                    position: "relative", zIndex: 2, filter: "drop-shadow(0 3px 6px rgba(0,0,0,0.6))" }} />
                        ) : null}
                        {/* ⚠️ THE NUMBER IS THE CARD. The first cut led with a headline, then two lines of
                            prose explaining what had just been animated at you for three and a half seconds
                            — and that prose was the tell that the animation was not doing its job. It is
                            doing it now: he spills sweets the whole way and then legs it off the side of the
                            frame, so "it got away, the sweets did not" is a thing you watched rather than a
                            thing you read. What is left is where it happened, and how much. */}
                        <div className="tw-snatch-take" style={{ position: "relative", zIndex: 2 }}>
                            {art.hw_candy?.url ? (
                                // eslint-disable-next-line @next/next/no-img-element
                                <img className="tw-candy-mark" src={art.hw_candy.url} alt="" draggable={false} style={{ width: 34, height: 34 }} />
                            ) : null}
                            +{Number(snatchCard.candy || 0).toLocaleString()}
                        </div>
                        <div className="tw-duel-verdict win" style={{ fontSize: "1.05rem", position: "relative", zIndex: 2 }}>He dropped the sack!</div>
                        {/* The cap line stays, in small type, for one reason: every other candy payout in the
                            event IS trimmed at 250 and the screens say so, so a member who capped out hours
                            ago would otherwise assume this number is a lie. Six words, not a sentence. */}
                        <div className="muted" style={{ margin: "2px 0 10px", fontSize: "0.78rem", position: "relative", zIndex: 2 }}>
                            from the pail at {snatchCard.label || "a doorstep"} · no daily cap
                        </div>
                        <button type="button" className="tw-levelup-btn" onClick={() => setSnatchCard(null)}>Mine now</button>
                    </div>
                </div>
            ) : null}

            {/* Hangout buff earned — the one-shot celebration (not advertised anywhere until this moment). */}
            {buffCele ? (
                <div className="tw-buffcele" role="status" onClick={() => setBuffCele(null)}>
                    <div className="tw-buffcele-card" onClick={(e) => e.stopPropagation()}>
                        <div className="tw-buffcele-spark" aria-hidden="true">✨</div>
                        <div className="tw-buffcele-title">Hangout Bonus!</div>
                        <div className="tw-buffcele-big">+{buffCele.pct}% XP &amp; Gold</div>
                        <div className="tw-buffcele-sub">for the next 2 hours — thanks for hanging around the Den. 🐺</div>
                        <button type="button" className="tw-levelup-btn" style={{ marginTop: 12 }} onClick={() => setBuffCele(null)}>Nice!</button>
                    </div>
                </div>
            ) : null}

            {raidRecap ? (
                <div className="tw-levelup" onClick={() => setRaidRecap(null)} role="presentation">
                    <div className="tw-levelup-confetti" aria-hidden="true">
                        {Array.from({ length: 24 }).map((_, i) => (
                            <span key={i} style={{ left: `${(i * 4.3) % 100}%`, "--h": `${(i * 47) % 360}`, animationDelay: `${(i % 6) * 0.12}s`, animationDuration: `${1.6 + (i % 5) * 0.18}s` }} />
                        ))}
                    </div>
                    <div className="tw-levelup-card" onClick={(e) => e.stopPropagation()} role="presentation">
                        <div className="tw-levelup-badge">{raidRecap.boss ? "🏆 BOSS FELLED!" : "🏆 RAID REPELLED!"}</div>
                        {raidRecap.boss ? (
                            <>
                                <div className="tw-reveal-rarity" style={{ color: "#ffd75e", marginTop: 4 }}>The pack brought it down!</div>
                                <div className="muted" style={{ fontSize: "0.86rem", marginTop: 8 }}>Your completion reward has been added to your account. 🎉</div>
                            </>
                        ) : (
                            <>
                                <div className="tw-reveal-rarity" style={{ color: "#ffd75e", marginTop: 4 }}>Your spoils</div>
                                <div style={{ display: "flex", gap: 8, justifyContent: "center", flexWrap: "wrap", margin: "8px 0" }}>
                                    {raidRecap.gold ? <span style={{ padding: "6px 12px", borderRadius: 999, fontWeight: 900, fontSize: 15, color: "#2a1a06", background: "linear-gradient(180deg,#ffe488,#f3b23a)" }}>+{raidRecap.gold.toLocaleString()} <Coin /></span> : null}
                                    {raidRecap.xp ? <span style={{ padding: "6px 12px", borderRadius: 999, fontWeight: 900, fontSize: 15, color: "#0a2e1c", background: "linear-gradient(180deg,#8fe39a,#3ec06a)" }}>+{raidRecap.xp.toLocaleString()} ✨ XP</span> : null}
                                    {raidRecap.drops ? <span style={{ padding: "6px 12px", borderRadius: 999, fontWeight: 900, fontSize: 15, color: "#e0c8ff", background: "rgba(150,90,255,0.2)" }}>🎁 {raidRecap.drops} drop{raidRecap.drops === 1 ? "" : "s"}</span> : null}
                                </div>
                                <div className="muted" style={{ fontSize: "0.86rem" }}>☠️ {raidRecap.kills} {raidRecap.kills === 1 ? "foe" : "foes"} bested</div>
                            </>
                        )}
                        <button type="button" className="tw-levelup-btn" onClick={() => setRaidRecap(null)}>Huzzah! 🐺</button>
                    </div>
                </div>
            ) : null}

            {/* Wishing Well — "wish granted" popup after tossing a coin */}
            {wellFx ? (
                <div className="tw-wellfx" onClick={() => setWellFx(null)} role="presentation">
                    <div className="tw-wellfx-card" onClick={(e) => e.stopPropagation()} role="presentation">
                        <div className="tw-wellfx-coin" aria-hidden="true"><Coin /></div>
                        <div className="tw-wellfx-title">Your wish is granted!</div>
                        <div className="tw-wellfx-rewards">
                            <span style={{ padding: "6px 14px", borderRadius: 999, fontWeight: 900, fontSize: 16, color: "#2a1a06", background: "linear-gradient(180deg,#ffe488,#f3b23a)" }}>+{Number(wellFx.gold || 0).toLocaleString()} <Coin /></span>
                            {wellFx.xp ? <span style={{ padding: "6px 14px", borderRadius: 999, fontWeight: 900, fontSize: 16, color: "#0a2e1c", background: "linear-gradient(180deg,#8fe39a,#3ec06a)" }}>+{Number(wellFx.xp).toLocaleString()} ✨ XP</span> : null}
                        </div>
                        <div className="muted" style={{ fontSize: "0.8rem" }}>Come back tomorrow for another wish.</div>
                        <button type="button" className="tw-levelup-btn" onClick={() => setWellFx(null)}>Huzzah! 🐺</button>
                    </div>
                </div>
            ) : null}

            {/* Town Development level-up celebration — the "something changed!" moment */}
            {levelUp ? (
                <div className="tw-levelup" onClick={() => setLevelUp(null)} role="presentation">
                    <div className="tw-levelup-confetti" aria-hidden="true">
                        {Array.from({ length: 24 }).map((_, i) => (
                            <span key={i} style={{ left: `${(i * 4.3) % 100}%`, "--h": `${(i * 47) % 360}`, animationDelay: `${(i % 6) * 0.12}s`, animationDuration: `${1.6 + (i % 5) * 0.18}s` }} />
                        ))}
                    </div>
                    <div className="tw-levelup-card" onClick={(e) => e.stopPropagation()} role="presentation">
                        <div className="tw-levelup-badge">🏗️ TOWN UPGRADED!</div>
                        <div className="tw-levelup-name">{levelUp.name} <span>Lv {levelUp.level}</span></div>
                        {levelUp.perk ? <div className="tw-levelup-perk">✨ {levelUp.perk}<span className="muted"> — now active for the whole Den, forever</span></div> : null}
                        <button type="button" className="tw-levelup-btn" onClick={() => setLevelUp(null)}>Huzzah! 🐺</button>
                    </div>
                </div>
            ) : null}

            <style>{TOWN_CSS}</style>
        </div>
    );
}

// Exported ONLY so the powers lab can inject it — the stockade row lives in here, and a fixture without
// these rules renders an unstyled stack that tells you nothing.
export const TOWN_CSS = `
.tw-scene { position: relative; width: 100%; height: min(66vh, 540px); border-radius: 18px; overflow: hidden; cursor: grab; touch-action: pan-y;
    box-shadow: inset 0 -30px 60px rgba(0,0,0,0.28), 0 10px 30px rgba(0,0,0,0.35); user-select: none; -webkit-user-select: none; background: #1a1330; }
.tw-scene:active { cursor: grabbing; }
/* The gate at the edge of town. Sized against the buildings rather than the viewport so it reads as a
   structure on the street, and lifted a little so its base sits on the cobbles like a door does. */
.tw-portal { position: absolute; transform: translate(-50%, -100%); height: 30%; width: auto; z-index: 240;
    background: none; border: 0; padding: 0; cursor: pointer; display: flex; flex-direction: column;
    align-items: center; filter: drop-shadow(0 10px 16px rgba(0,0,0,0.5)); }
.tw-portal img { height: 100%; width: auto; display: block; }
.tw-portal-sign { margin-top: 4px; font-weight: 800; font-size: 12px; letter-spacing: .04em;
    color: #F2EBDA; background: rgba(12, 10, 24, 0.82); border: 1px solid rgba(120, 220, 170, 0.55);
    border-radius: 999px; padding: 3px 10px; white-space: nowrap; }
.tw-portal:active { transform: translate(-50%, -100%) scale(0.97); }
.tw-world { position: absolute; top: 0; left: 0; height: 100%; will-change: transform; }
.tw-bg { position: absolute; inset: 0; display: flex; height: 100%; }
.tw-bg img { height: 100%; width: auto; display: block; flex: 0 0 auto; margin-right: -1px; }
.tw-bg img:nth-child(even) { transform: scaleX(-1); }
/* Layered parallax: far sky (slow) behind the world + a tiling cobble ground band inside it. */
/* Sky: atmospheric dusk backdrop at a normal scale (its distant silhouette is small + faint = FAR), sitting
   behind the nearer layers. Not scaled up — that made its "far" buildings read bigger than the near ones. */
.tw-far { position: absolute; top: 0; left: 0; height: 66%; display: flex; z-index: 0; }
.tw-far img { height: 100%; width: auto; display: block; flex: 0 0 auto; margin-right: -1px; }
.tw-far img:nth-child(even) { transform: scaleX(-1); }
/* Depth layers ("Grow the Plaza") — far spires sitting BEHIND the mid rooftops, kept SMALLER than mid so they
   read as farther (only the tips peek above the nearer roofline). */
/* Base lowered (56%→47%) + height grown to keep the spire TIPS at the same height while the band extends DOWN
   behind the mid rooftops — closes the blue sky sliver that showed between the skyline and the roofline. */
.tw-depth { position: absolute; left: 0; bottom: 47%; height: 33%; display: flex; align-items: flex-end; z-index: 0; pointer-events: none; }
.tw-depth img { height: 100%; width: auto; display: block; flex: 0 0 auto; margin-right: -1px; }
.tw-depth img:nth-child(even) { transform: scaleX(-1); }
/* Midground skyline band — the NEAREST backdrop, so it's the LARGEST (biggest buildings), sitting just above
   the plaza wall. Faster parallax than the far layers. This is the warm rooftop layer. */
.tw-mid { position: absolute; left: 0; bottom: 44%; height: 40%; display: flex; align-items: flex-end; z-index: 0; pointer-events: none; }
.tw-mid img { height: 100%; width: auto; display: block; flex: 0 0 auto; margin-right: -1px; }
.tw-mid img:nth-child(even) { transform: scaleX(-1); }
/* Plaza centerpiece — the wolf fountain landmark standing in the square. */
.tw-centerpiece { position: absolute; transform: translate(-50%, -100%); height: 24%; width: auto; z-index: 200; pointer-events: none; filter: drop-shadow(0 8px 12px rgba(0,0,0,0.45)); }
/* Wishing Well — the fountain becomes tappable once the town funds it. */
button.tw-centerpiece.tw-well { pointer-events: auto; border: 0; background: none; padding: 0; cursor: pointer; display: flex; flex-direction: column; align-items: center; }
button.tw-centerpiece.tw-well img { height: 100%; width: auto; }
button.tw-centerpiece.tw-well.is-spent { cursor: default; }
button.tw-centerpiece.tw-well.can-wish { animation: twWellPulse 2.2s ease-in-out infinite; }
button.tw-centerpiece.tw-well.can-wish img { filter: drop-shadow(0 0 10px rgba(255,215,110,0.8)) drop-shadow(0 8px 12px rgba(0,0,0,0.45)); }
.tw-well-badge { position: absolute; top: -18px; left: 50%; transform: translateX(-50%); white-space: nowrap; font-size: 0.66rem; font-weight: 900; letter-spacing: 0.02em; padding: 3px 9px; border-radius: 999px; color: #2a1a06; background: linear-gradient(180deg,#ffe488,#f3b23a); box-shadow: 0 3px 8px rgba(0,0,0,0.4); animation: twWellBob 1.6s ease-in-out infinite; }
.tw-well-badge.is-spent { color: #cbb9e0; background: rgba(20,14,34,0.9); box-shadow: none; animation: none; }
@keyframes twWellPulse { 0%,100% { transform: translate(-50%, -100%) scale(1); } 50% { transform: translate(-50%, -100%) scale(1.035); } }
@keyframes twWellBob { 0%,100% { transform: translateX(-50%) translateY(0); } 50% { transform: translateX(-50%) translateY(-3px); } }
/* Wishing Well "wish granted" popup */
.tw-wellfx { position: fixed; inset: 0; z-index: 620; display: grid; place-items: center; padding: 20px; cursor: pointer; background: radial-gradient(120% 120% at 50% 40%, rgba(44,34,10,0.5), rgba(4,2,10,0.8)); animation: twRevealIn .2s ease both; }
.tw-wellfx-card { display: flex; flex-direction: column; align-items: center; gap: 8px; width: min(320px, 88vw); padding: 22px; border-radius: 20px; cursor: default; text-align: center; background: linear-gradient(180deg, rgba(38,28,52,0.98), rgba(22,16,34,0.98)); border: 1px solid rgba(255,215,110,0.35); box-shadow: 0 24px 60px rgba(0,0,0,0.6); }
.tw-wellfx-coin { font-size: 52px; animation: twWellCoin 1s ease both; }
.tw-wellfx-title { font-size: 1.15rem; font-weight: 900; color: #ffe0a0; }
.tw-wellfx-rewards { display: flex; gap: 8px; flex-wrap: wrap; justify-content: center; margin: 2px 0 4px; }
@keyframes twWellCoin { 0% { transform: translateY(-30px) rotate(-180deg); opacity: 0; } 60% { transform: translateY(4px) rotate(10deg); opacity: 1; } 100% { transform: translateY(0) rotate(0); } }
/* ── Town header (modern) ── */
.tw-hdr { padding: 12px 14px; border-radius: 18px; background: linear-gradient(160deg, rgba(38,28,54,0.96), rgba(20,15,30,0.96)); border: 1px solid rgba(255,255,255,0.1); box-shadow: 0 8px 24px rgba(0,0,0,0.35); display: flex; flex-direction: column; gap: 9px; }
.tw-hdr-top { display: flex; align-items: center; gap: 8px; flex-wrap: wrap; }
.tw-hdr-title { margin: 0; font-size: 1.22rem; font-weight: 900; letter-spacing: -0.01em; }
.tw-buffpill { margin-left: auto; font-size: 0.72rem; font-weight: 900; color: #2a1a06; background: linear-gradient(180deg,#ffe488,#f3b23a); border-radius: 999px; padding: 4px 11px; box-shadow: 0 0 14px rgba(243,178,58,0.55); animation: twBuffGlow 2.2s ease-in-out infinite; white-space: nowrap; }
@keyframes twBuffGlow { 0%,100% { box-shadow: 0 0 10px rgba(243,178,58,0.4); } 50% { box-shadow: 0 0 18px rgba(243,178,58,0.75); } }
.tw-hdr-row { display: flex; align-items: center; gap: 8px; flex-wrap: wrap; }
.tw-pop { display: inline-flex; align-items: center; gap: 6px; font-size: 0.8rem; font-weight: 700; border-radius: 999px; padding: 6px 12px; cursor: pointer; border: 1px solid; }
.tw-pop b { font-weight: 900; }
.tw-pop-dot { width: 8px; height: 8px; border-radius: 50%; }
.tw-pop.is-here { color: #d8ffe0; background: rgba(30,64,40,0.6); border-color: rgba(74,222,128,0.55); }
.tw-pop.is-here .tw-pop-dot { background: #4ade80; box-shadow: 0 0 8px #4ade80; animation: twOnlinePulse 2s ease-in-out infinite; }
.tw-pop.is-around { color: #b7c0cf; background: rgba(255,255,255,0.05); border-color: rgba(255,255,255,0.14); }
.tw-pop.is-around .tw-pop-dot { background: #7c8698; }
.tw-hdr-btn { display: inline-flex; align-items: center; gap: 5px; font-size: 0.8rem; font-weight: 800; color: #e8e2f0; background: rgba(255,255,255,0.06); border: 1px solid rgba(255,255,255,0.14); border-radius: 999px; padding: 6px 12px; cursor: pointer; }
.tw-hdr-btn:active { transform: translateY(1px); }
.tw-hdr-sub { margin: 0; font-size: 0.76rem; color: #a99fc0; }
.tw-hdr-sub b { color: #d7cdec; font-weight: 800; }
/* "Around" (online elsewhere) avatars read as faint, desaturated ghosts vs the full-colour in-town crowd. */
.tw-av.is-around { opacity: 0.42; filter: grayscale(0.55); }
.tw-av.is-around .tw-bubble { display: none; }
/* The hidden shiny glint — tiny + faint; a soft twinkle you'll only catch if you're looking. */
/* ── TRICK OR TREAT: THE PAIL ON THE PORCH ────────────────────────────────────────────────────────────
   54px against a 176px building is about right for a pail on a doorstep, and it is also the smallest this can
   be and still win an argument with the scenery: the street is already strewn with decorative jack-o'-lanterns
   at a similar size, and at 44px -- filmed, next to the Festival Stage -- the one thing you can PRESS read as
   one more pumpkin in a row of them. The handle is the silhouette that separates them, so it has to be big
   enough to see, and the light below does the rest.

   ⚠️ NO CSS FILTER ON THE SPENT ONE. A dim-and-desaturate over the full pail was the first version and it read
   as the same pail in worse light rather than as a door that is finished; hw_treat_spent is a SECOND DRAWING,
   tipped over and empty, so a spent porch says so by its silhouette from across the street. (The seasonal
   rule, applied at the size of one prop: repaint it, do not tint it.) All the spent state does here is take
   away the hover, the bob and the glow -- it stops behaving like something you can press. */
.tw-door { position: absolute; transform: translate(-50%, -100%); background: none; border: none; padding: 0;
    cursor: pointer; line-height: 0; transition: transform .14s ease; }
.tw-door img { height: 54px; width: auto; display: block;
    filter: drop-shadow(0 4px 6px rgba(0,0,0,0.6)) drop-shadow(0 0 9px rgba(255,160,50,0.45));
    animation: twDoorBob 2.6s ease-in-out infinite; transform-origin: 50% 100%; }
.tw-door:hover { transform: translate(-50%, -100%) translateY(-3px); }
.tw-door:hover img { filter: drop-shadow(0 4px 6px rgba(0,0,0,0.6)) drop-shadow(0 0 14px rgba(255,190,80,0.95)); }
.tw-door:focus-visible { outline: 2px solid #ffcf6a; outline-offset: 3px; border-radius: 8px; }
/* The light the pail is throwing on the cobbles. Screen-blended so it ADDS rather than tinting -- the same
   rule the other lit props follow (a sheet over everything flattens every pixel to one colour). It is also
   the affordance: a decoration does not breathe, and this one does. */
.tw-door:not(.is-done)::after { content: ""; position: absolute; left: 50%; bottom: -5px; width: 60px;
    aspect-ratio: 3 / 1; transform: translateX(-50%); border-radius: 50%; pointer-events: none;
    background: radial-gradient(ellipse, rgba(255,170,60,0.55), rgba(255,120,20,0.16) 55%, transparent 72%);
    mix-blend-mode: screen; animation: twDoorPool 2.6s ease-in-out infinite; }
@keyframes twDoorPool { 0%, 100% { opacity: 0.72; } 50% { opacity: 1; } }
.tw-door.is-done { cursor: default; }
.tw-door.is-done img { height: 44px; opacity: 0.72; animation: none;
    filter: drop-shadow(0 3px 5px rgba(0,0,0,0.55)); }
.tw-door.is-done:hover { transform: translate(-50%, -100%); }
/* The fallback when the sprite has not been drawn yet -- a lit spot on the step, so the door is still
   findable and still tappable rather than silently absent. */
.tw-door-dot { display: block; width: 18px; height: 18px; border-radius: 999px;
    background: radial-gradient(circle, #ffcf6a, #e8700f 70%); box-shadow: 0 0 12px rgba(255,160,50,0.9); }
@keyframes twDoorBob { 0%, 100% { transform: translateY(0); } 50% { transform: translateY(-3px); } }

/* ── THE PAIL WITH SOMETHING IN IT ────────────────────────────────────────────────────────────────────
   A skeleton has gone in head-first after the good sweets. The legs are drawn INTO the sprite, so all this
   has to do is sell that the bucket is moving on its own: a wider, faster, uneven rock than the idle bob the
   other seventeen pails are doing, and a colder light on the cobbles under it than the warm amber everything
   else on the street throws.

   ⚠️ THE ROCK IS NOT twDoorBob WITH A SHORTER DURATION. A faster version of the same up-and-down reads as a
   pail that is keen, not as a pail with something struggling inside it -- the tell is the ROTATION, which
   nothing else in the plaza does, and the stagger in the keyframe so it never settles into a rhythm.

   ⚠️ AND IT IS DELIBERATELY NOT LOUD. Luke's whole idea is that you have to notice it. A glow and a wobble
   at 54px, in a street already full of lit pumpkins, is exactly as findable as it should be -- see the
   shiny glint for the opposite failure, where "barely visible" meant nobody ever found one. */
.tw-door.is-kicking img { height: 58px; animation: snatchKick 1.15s ease-in-out infinite;
    filter: drop-shadow(0 4px 6px rgba(0,0,0,0.6)) drop-shadow(0 0 11px rgba(190,230,255,0.5)); }
/* The 190ms between your thumb and the skeleton: the pail stops rocking and starts FIGHTING. Without a
   wind-up the burst has nothing to be the release of, and the whole beat reads as a thing appearing rather
   than as a thing escaping. */
.tw-door.is-jolt img { animation: snatchJolt .19s cubic-bezier(.3,1.4,.5,1) 1 both; }
@keyframes snatchJolt {
    0%   { transform: translateY(0) rotate(0deg) scale(1); }
    40%  { transform: translateY(-11px) rotate(-14deg) scale(1.08, 0.94); }
    75%  { transform: translateY(-4px) rotate(11deg) scale(0.96, 1.06); }
    100% { transform: translateY(0) rotate(0deg) scale(1); }
}
@keyframes snatchKick {
    0%, 100% { transform: translateY(0) rotate(0deg); }
    18%      { transform: translateY(-4px) rotate(-7deg); }
    34%      { transform: translateY(-1px) rotate(4deg); }
    52%      { transform: translateY(-5px) rotate(6deg); }
    70%      { transform: translateY(0) rotate(-3deg); }
    84%      { transform: translateY(-2px) rotate(1deg); }
}
.tw-door.is-kicking::after { background: radial-gradient(ellipse, rgba(175,220,255,0.5), rgba(120,170,255,0.14) 55%, transparent 72%); }

/* ── AND OUT HE COMES ─────────────────────────────────────────────────────────────────────────────────
   One sprite, drawn mid-stride and facing right. The flip is an inline transform on the img (see the note
   at the markup); everything that MOVES lives on the span between them, so the two can never fight.

   The pop overshoots on purpose -- up past where he lands, then down into the run. A pop that eases into
   its final size reads as a thing fading in; a pop that goes too far and comes back reads as a thing that
   was being compressed and is now free, which is the actual story of a skeleton stuck in a bucket. */
.tw-snatch { position: absolute; transform: translate(-50%, -100%); z-index: 300; pointer-events: none;
    line-height: 0; }
.tw-snatch img { height: 72px; width: auto; display: block;
    filter: drop-shadow(0 5px 7px rgba(0,0,0,0.6)) drop-shadow(0 0 12px rgba(190,230,255,0.45)); }
.tw-snatch-pop { display: block; opacity: 0; }
.tw-snatch.is-out .tw-snatch-pop { opacity: 1;
    animation: snatchOut .43s cubic-bezier(.2,.8,.3,1.2) both, snatchRun .3s ease-in-out .43s infinite; }
/* ⚠️ THE ARC STARTS AT THE PAIL'S MOUTH, NOT AT HIS FEET. He is anchored eleven percent of the street
   NEARER the camera than the pail he comes out of -- about 56px down on a phone -- so an arc that began at
   his own position would be a skeleton appearing in the road in front of a bucket. Starting at -56px and
   landing at 0 is the same thing the eye would draw: out of the mouth of the pail, up, and down into the
   foreground. The overshoot past full size is the release of the jolt above. */
@keyframes snatchOut {
    0%   { transform: translate(-6px, -56px) scale(0.22); opacity: 0; }
    22%  { opacity: 1; }
    55%  { transform: translate(2px, -34px) scale(1.16); opacity: 1; }
    100% { transform: translate(0, 0) scale(1); opacity: 1; }
}
/* He is away. Not a fade -- a fade is a thing being switched off; this is a thing leaving, so the lean goes
   with it and the shadow goes first, as the ground drops away behind him. */
.tw-snatch.is-fled .tw-snatch-pop { animation: snatchRun .24s ease-in-out infinite, snatchGone .56s ease-in both; }
.tw-snatch.is-fled::after { animation: none; opacity: 0; transition: opacity .3s ease; }
@keyframes snatchGone {
    0%   { opacity: 1; }
    70%  { opacity: 1; }
    100% { opacity: 0; }
}
/* The run itself: a bob with a lean in it. The lean is what the two-frame cycle would have bought, for the
   price of nothing and with no risk of the second drawing being a different skeleton. */
@keyframes snatchRun {
    0%, 100% { transform: translateY(0) rotate(-2.5deg); }
    50%      { transform: translateY(-6px) rotate(2.5deg); }
}
/* ── WHAT FALLS OUT OF THE SACK ───────────────────────────────────────────────────────────────────────
   One sweet every 105ms while he runs, dropped behind him and left lying there. This is the only part of
   the whole sequence that EXPLAINS anything: a skeleton running about is a skeleton running about, and a
   skeleton running about shedding sweets is where a thousand candy came from -- said in pictures, and still
   readable a second later as a trail on the cobbles pointing back at the pail.

   Each one falls out at sack height, tumbles, bounces once and stays. z 290 is deliberately BELOW him, so
   he runs in front of what he is dropping rather than behind it. */
/* The take, on the card. Big enough to be the first thing read and the thing remembered -- four digits is
   the entire point of the feature, and it was previously set in the same 1.35rem as a four-candy doorstep. */
.tw-snatch-take { display: flex; align-items: center; justify-content: center; gap: 8px;
    font-size: 2.5rem; font-weight: 900; line-height: 1.05; letter-spacing: -0.5px;
    color: #ffd98a; text-shadow: 0 2px 0 rgba(0,0,0,0.45), 0 0 22px rgba(255,170,60,0.55);
    margin: 6px 0 2px; }

.tw-crumb { position: absolute; z-index: 290; pointer-events: none; object-fit: contain;
    filter: drop-shadow(0 2px 3px rgba(0,0,0,0.6)) drop-shadow(0 0 6px rgba(255,180,70,0.45));
    animation: snatchCrumb .52s cubic-bezier(.32,.66,.4,1) both; }
@keyframes snatchCrumb {
    0%   { transform: translate(-50%, -210%) scale(0.55) rotate(0deg); opacity: 0; }
    18%  { opacity: 1; }
    64%  { transform: translate(calc(-50% + var(--drift) * 0.72), -100%) scale(1) rotate(130deg); opacity: 1; }
    80%  { transform: translate(calc(-50% + var(--drift) * 0.88), -126%) scale(1) rotate(168deg); opacity: 1; }
    100% { transform: translate(calc(-50% + var(--drift)), -100%) scale(1) rotate(190deg); opacity: 1; }
}

/* He is drawn mid-air with both feet off the ground, which is right for a run and wrong for a street: with
   nothing under him he reads as pasted onto the picture. This is the contact -- it stays on the ground line
   while he bobs above it, which is the whole trick. */
.tw-snatch.is-out::after { content: ""; position: absolute; left: 50%; bottom: -2px; width: 46px;
    aspect-ratio: 4 / 1; transform: translateX(-50%); border-radius: 50%; pointer-events: none;
    background: radial-gradient(ellipse, rgba(0,0,0,0.5), transparent 70%);
    animation: snatchShade .34s ease-in-out .52s infinite; }
@keyframes snatchShade {
    0%, 100% { opacity: 0.55; transform: translateX(-50%) scale(1); }
    50%      { opacity: 0.32; transform: translateX(-50%) scale(0.82); }
}

/* ── THE CANDY EXPLOSION ──────────────────────────────────────────────────────────────────────────────
   One keyframe, shared by every piece; everything that makes a piece ITS OWN piece arrives as a custom
   property set on the element. That is why a burst of twenty-two is free: the compositor animates twenty-two
   transforms off a single rule rather than running twenty-two animations it has to parse.

   The arc is deliberately NOT symmetrical. Up fast, over at the top, then down further than it came -- the
   0-40-100 split is a ball thrown rather than a firework, and a firework is what every even-weighted version
   of this looked like. The spin keeps turning the whole way through, including the fall, because a wrapped
   sweet has no reason to stop.

   ⚠️ NO prefers-reduced-motion EXEMPTION, deliberately -- the house rule in this game is that animations
   always play (see the note on the wheel). This one is also the reward itself, so turning it off would be
   removing the payout, not the decoration. */
.tw-burst { position: absolute; transform: translate(-50%, -100%); z-index: 300; pointer-events: none;
    width: 0; height: 0; }
.tw-burst img { position: absolute; left: 0; top: 0; pointer-events: none; will-change: transform, opacity;
    filter: drop-shadow(0 2px 3px rgba(0,0,0,0.55)) drop-shadow(0 0 7px rgba(255,180,70,0.6));
    animation-name: twCandyFly; animation-timing-function: cubic-bezier(.22,.6,.3,1); animation-fill-mode: both; }
@keyframes twCandyFly {
    0%   { transform: translate(-50%, -50%) scale(0.5) rotate(0deg); opacity: 0; }
    12%  { opacity: 1; }
    40%  { transform: translate(calc(-50% + var(--dx) * 0.55), calc(-50% - var(--up))) scale(1) rotate(calc(var(--spin) * 0.42)); opacity: 1; }
    78%  { opacity: 1; }
    100% { transform: translate(calc(-50% + var(--dx)), calc(-50% - var(--up) + var(--drop))) scale(0.86) rotate(var(--spin)); opacity: 0; }
}
/* The flash at the mouth of the pail. It is one frame of light that the sweets come out of, and without it
   the first piece simply appears -- the eye reads a pop as "that came from THERE" and a fade as "that was
   always there". */
.tw-burst::before { content: ""; position: absolute; left: 0; top: 0; width: 86px; aspect-ratio: 1;
    transform: translate(-50%, -50%); border-radius: 50%; mix-blend-mode: screen; pointer-events: none;
    background: radial-gradient(circle, rgba(255,226,150,0.95), rgba(255,150,40,0.45) 38%, transparent 68%);
    animation: twCandyPop .42s cubic-bezier(.16,.9,.3,1) both; }
@keyframes twCandyPop {
    0%   { opacity: 0; transform: translate(-50%, -50%) scale(0.2); }
    22%  { opacity: 1; transform: translate(-50%, -50%) scale(1.05); }
    100% { opacity: 0; transform: translate(-50%, -50%) scale(1.5); }
}

/* ── AND WHAT THEY SAY BACK ───────────────────────────────────────────────────────────────────────────
   Over the porch you just knocked on, because that is the point: the line is the reward and the candy is the
   receipt. Anchored at the door's own x inside tw-world, so it rides the street -- a toast pinned to the
   viewport would be the modal this feature was taken out of, in a smaller shape. */
.tw-door-say { position: absolute; top: 34%; transform: translateX(-50%); z-index: 320; width: 230px;
    padding: 10px 12px 9px; border-radius: 13px; pointer-events: none;
    background: linear-gradient(180deg, rgba(42,20,6,0.97), rgba(26,12,4,0.97));
    border: 1px solid rgba(255,170,60,0.55); box-shadow: 0 10px 26px rgba(0,0,0,0.65);
    animation: twDoorSay .22s cubic-bezier(.2,1,.3,1) both; }
.tw-door-say::after { content: ""; position: absolute; left: 50%; bottom: -7px; width: 12px; height: 12px;
    transform: translateX(-50%) rotate(45deg); background: rgba(26,12,4,0.97);
    border-right: 1px solid rgba(255,170,60,0.55); border-bottom: 1px solid rgba(255,170,60,0.55); }
.tw-door-say p { margin: 0 0 6px; font-size: 11.5px; line-height: 1.42; color: #ffe8c8; }
.tw-door-say.is-trick { border-color: rgba(186,120,255,0.6); }
.tw-door-say.is-trick::after { border-right-color: rgba(186,120,255,0.6); border-bottom-color: rgba(186,120,255,0.6); }
.tw-door-got { display: flex; align-items: center; gap: 4px; font-size: 11.5px; font-weight: 900;
    letter-spacing: .05em; text-transform: uppercase; color: #ffcf6a; }
/* The currency mark. Drawn at 16px because that is what it was DRAWN FOR -- see hw_candy in town-art.js. */
.tw-candy-mark { width: 16px; height: 16px; object-fit: contain; flex: 0 0 auto;
    filter: drop-shadow(0 1px 2px rgba(0,0,0,0.6)); }
@keyframes twDoorSay { from { opacity: 0; transform: translateX(-50%) translateY(6px) scale(.96); }
    to { opacity: 1; transform: translateX(-50%) translateY(0) scale(1); } }

.tw-shiny { position: absolute; z-index: 200; width: 22px; height: 22px; transform: translate(-50%, -50%); background: none; border: none; padding: 0; cursor: pointer; }
.tw-shiny-core { position: absolute; inset: 0; margin: auto; width: 7px; height: 7px; border-radius: 50%; background: radial-gradient(circle, #ffffff 0%, #fff6c8 40%, rgba(255,246,200,0) 72%); box-shadow: 0 0 6px 2px rgba(255,255,255,0.5); opacity: 0.5; animation: twShinyTwinkle 3.4s ease-in-out infinite; }
@keyframes twShinyTwinkle { 0%,100% { opacity: 0.16; transform: scale(0.7) rotate(0deg); } 45% { opacity: 0.85; transform: scale(1.15) rotate(45deg); } 60% { opacity: 0.5; } }
.tw-shiny-burst { position: absolute; inset: 0; pointer-events: none; }
.tw-shiny-burst span { position: absolute; top: 50%; left: 50%; width: 7px; height: 7px; border-radius: 50%; background: #ffe488; box-shadow: 0 0 8px #ffe488; animation: twShinyBurst 0.9s ease-out forwards; animation-delay: calc(var(--i) * 0.02s); }
@keyframes twShinyBurst { 0% { transform: translate(-50%,-50%) rotate(calc(var(--i) * 25deg)) translateX(0) scale(1); opacity: 1; } 100% { transform: translate(-50%,-50%) rotate(calc(var(--i) * 25deg)) translateX(120px) scale(0); opacity: 0; } }
/* Hangout buff earned — the one-shot celebration overlay. */
.tw-buffcele { position: fixed; inset: 0; z-index: 1250; display: flex; align-items: center; justify-content: center; background: rgba(0,0,0,0.55); padding: 20px; }
.tw-buffcele-card { width: min(340px, 88vw); text-align: center; padding: 24px 20px; border-radius: 22px; background: linear-gradient(180deg, rgba(48,34,14,0.98), rgba(28,20,8,0.98)); border: 1px solid rgba(255,215,110,0.55); box-shadow: 0 24px 60px rgba(0,0,0,0.6), 0 0 40px rgba(243,178,58,0.3); animation: twUp 0.4s ease both; }
.tw-buffcele-spark { font-size: 44px; animation: twBuffGlow 1.6s ease-in-out infinite; }
.tw-buffcele-title { font-size: 0.9rem; font-weight: 800; color: #ffcf7a; text-transform: uppercase; letter-spacing: 0.08em; margin-top: 4px; }
.tw-buffcele-big { font-size: 1.7rem; font-weight: 900; color: #ffe488; text-shadow: 0 2px 10px rgba(243,178,58,0.5); margin: 2px 0; }
.tw-buffcele-sub { font-size: 0.84rem; color: #e8d6b0; }
/* Foreground plaza border wall — ground-locked, sits over the sky/street seam. */
.tw-fg { position: absolute; left: 0; bottom: 37.5%; height: 34%; display: flex; z-index: 90; pointer-events: none; }
.tw-fg img { height: 100%; width: auto; display: block; flex: 0 0 auto; margin-right: -1px; }
/* ⚠️ MIRROR EVERY OTHER COPY. A band repeated nineteen times reads as wallpaper — you can count the
   bays. The wide backdrop already does this (.tw-bg img:nth-child(even)); the foreground and the far
   sky never did, so their repeat was the most obvious thing on the street. Flipping alternate copies
   doubles the apparent period and breaks the rhythm for free. */
.tw-fg img:nth-child(even) { transform: scaleX(-1); }
.tw-far img:nth-child(even) { transform: scaleX(-1); }
.tw-fg img:nth-child(even) { transform: scaleX(-1); }
.tw-cobble { position: absolute; left: 0; bottom: 0; height: 44%; display: flex; overflow: hidden; z-index: 1; box-shadow: inset 0 12px 26px rgba(0,0,0,0.35); }
/* ⚠️ NO INSET SHADOW ON A FEATHERED GROUND. That shadow exists to tuck an OPAQUE cobble band under the
   street; a town ground now fades out over its top tenth, so the shadow painted a dark horizontal bar
   straight across the fade — the one artefact visible in all seven towns at once. The feather is the
   tuck now, and it does the job without drawing a line. */
.tw-world.is-town .tw-cobble { box-shadow: none; }
/* ⚠️ AND THE FOREGROUND HAS TO SPAN THE GAP THE MIDGROUND USED TO FILL. The default street stacks sky →
   midground treeline → ground, and the treeline is what covers the middle third. A biome town drops the
   midground on purpose, which left a flat strip of bare sky between the foreground's painted top and the
   ground — the one artefact that measured identically in all seven towns (a 44-89 luma step at the same
   row every time). Taller, and seated where the sky stops, so the three layers actually meet. */
.tw-world.is-town .tw-fg { bottom: 33%; height: 42%; }
.tw-cobble img { height: 100%; width: auto; display: block; flex: 0 0 auto; margin-right: -1px; }
/* ── A SHUTTERED BUILDING ─────────────────────────────────────────────────────────────────────────
   The next town's doors, standing on this street with the lights off. Dimmed and desaturated rather
   than hidden: a member who cannot see what is coming has no reason to walk toward it. */
/* ── ⚠️ A SHUTTERED BUILDING HAS TO READ AS SHUT, NOT AS SCENERY ──────────────────────────────────
   Two wrong answers before this one. At opacity .4 it vanished into a dark town and read as a missing
   asset. At .62 greyscale it came back as pale ghostly architecture — I mistook the shuttered Farm's
   own pumpkins and scarecrow for leftover Halloween props in a screenshot, which is the clearest
   possible evidence that it no longer read as a building.

   So: DARKENED rather than faded. It keeps its colour relationships and its edges, sits in shadow like
   a place with the lights off, and stands a little smaller and further back. The eye reads "closed",
   not "half-deleted". */
/* ⚠️ THE FILTER IS ON THE ART, NOT ON THE BUILDING. It used to sit on .is-shuttered itself, with
   "filter: none" on the label underneath to keep the text bright — and that cannot work: a CSS filter on
   an ancestor applies to every descendant, and a child cannot cancel it. filter:none on the label only
   clears the label OWN filter. So the gold "Opens at Ashfall Bastion" was being rendered at 42% brightness
   along with the building, which is the exact text the locked building exists to show.
   Measured live against a gated account: computed colour rgb(255,215,94), painted grey.

   Dimming the ART and leaving the text alone is what the old comment always meant. */
/* ⚠️ THE TRANSLATE HAS TO BE REPEATED HERE, AND LEAVING IT OUT MOVED EVERY SHUTTERED BUILDING.
   transform is ONE property, not a list that cascades. The plain .tw-building rule sets
   translate(-50%, -100%) -- which is what puts a building's BASE on the ground line and centres it on
   its own x% -- and this rule, at two classes to that rule's one, won on specificity and replaced it
   outright with a bare scale(). Both halves of the positioning went with it.

   So a shuttered building sat half its own width to the RIGHT of where it belonged, and a full
   building-height BELOW the ground line -- which drops the name and the gold "Opens at Fenhollow"
   underneath the scene's own overflow clip. On a phone that is two unexplained dark houses jammed into
   the bottom edge, which is exactly what it was reported as.

   The dimming was never the problem; the text that EXPLAINS the dimming was being clipped off the
   bottom of the scene. Same label, second cause -- see the 42%-brightness note above. A locked
   building whose "Opens at" line cannot be read is not an advertisement, it is a blemish. */
.tw-building.is-shuttered { cursor: default; pointer-events: none; text-align: center;
    transform: translate(-50%, -100%) scale(0.88); transform-origin: 50% 100%; }
.tw-building.is-shuttered .tw-building-art,
.tw-building.is-shuttered .tw-b-emoji {
    opacity: 0.9; filter: grayscale(0.55) brightness(0.42) contrast(1.05); }
/* The label and the line under it are the advertisement — a dark building with a legible
   "Opens at Fenhollow" beneath it is the whole point of showing it at all. */
.tw-building.is-shuttered .tw-b-label { filter: none; opacity: 1; }
.tw-building.is-shuttered .tw-b-soon { display: block; font-size: 10px; letter-spacing: 0.04em;
    color: #ffd75e; opacity: 1; margin-top: 2px; text-shadow: 0 1px 3px rgba(0,0,0,0.9); }

/* ── THE ACT BOARD AND ITS LADDER ─────────────────────────────────────────────────────────────────
   A notice board on the street, and the sheet behind it. One rung is open at a time; the rest stay
   VISIBLE and shut, because a posted board you can read ahead on is the whole difference between a
   ramp and a daily quest. */
.tw-actsheet { max-width: 520px; }
.tw-act-title { margin: 0 0 2px; font-size: 1.02rem; color: #f3ecda; }
.tw-act-blurb { margin: 0 0 12px; font-size: 0.84rem; color: #a99f88; font-style: italic; }
.tw-act-empty { color: #a99f88; font-size: 0.88rem; }
.tw-act-list { list-style: none; margin: 0; padding: 0; display: flex; flex-direction: column; gap: 7px; }
.tw-act-rung { display: flex; align-items: center; gap: 12px; padding: 10px 12px; border-radius: 10px;
    border: 1px solid rgba(255,255,255,0.08); background: rgba(255,255,255,0.03); }
.tw-act-rung.is-ready { border-color: #ffd75e; background: rgba(255,215,94,0.08); }
.tw-act-rung.is-done { opacity: 0.55; }
.tw-act-rung.is-shut { opacity: 0.38; }
.tw-act-main { display: flex; flex-direction: column; gap: 1px; flex: 1 1 auto; min-width: 0; }
.tw-act-main b { font-size: 0.9rem; color: #f0e9d8; }
.tw-act-main span { font-size: 0.8rem; color: #a99f88; }
.tw-act-main i { font-style: normal; font-size: 0.74rem; color: #8fc08d; margin-top: 2px; }
.tw-act-side { flex: 0 0 auto; }
.tw-act-count { font-size: 0.8rem; color: #a99f88; font-variant-numeric: tabular-nums; }
.tw-act-tick { font-size: 0.76rem; color: #8fc08d; }
.tw-act-lock { font-size: 0.76rem; color: #7b7466; }
.tw-act-claim { padding: 6px 14px; border-radius: 999px; border: 0; cursor: pointer;
    background: linear-gradient(180deg, #ffd978, #f0a81f); color: #1a1206; font-weight: 800; font-size: 0.8rem; }

.tw-cobble img:nth-child(even) { transform: scaleX(-1); }
/* Softer, taller shadow where the street meets the buildings behind it — dissolves the seam. */
.tw-cobble::before { content: ""; position: absolute; inset: 0 0 auto 0; height: 68px; background: linear-gradient(180deg, rgba(26,17,40,0.9), rgba(26,17,40,0.28) 55%, transparent); pointer-events: none; }
/* CSS fallback backdrop (before art is generated) */
.tw-sky { position: absolute; inset: 0 0 34% 0; background: linear-gradient(180deg, #2a2140 0%, #3b2d55 42%, #6b4d7a 80%, #a56b6b 100%); }
.tw-ground { position: absolute; inset: 66% 0 0 0; background: radial-gradient(120% 80% at 50% -10%, rgba(255,190,120,0.12), transparent 60%), repeating-linear-gradient(90deg, #55402c 0 38px, #5c4630 38px 76px), linear-gradient(180deg, #6a5138, #4a381f); box-shadow: inset 0 8px 24px rgba(0,0,0,0.35); }

.tw-online { font-size: 0.72rem; font-weight: 800; color: #8fe39a; background: rgba(143,227,154,0.12); border: 1px solid rgba(143,227,154,0.35); border-radius: 999px; padding: 2px 9px; }
/* Live online count — green bubble, top-left of the scene */
.tw-online-badge { position: absolute; top: 8px; left: 8px; z-index: 470; display: inline-flex; align-items: center; gap: 6px; font-size: 0.72rem; font-weight: 900; color: #d8ffe0; background: rgba(16,32,20,0.82); border: 1px solid rgba(143,227,154,0.5); border-radius: 999px; padding: 4px 10px; cursor: pointer; box-shadow: 0 3px 10px rgba(0,0,0,0.4); }
.tw-online-badge .tw-online-dot { width: 8px; height: 8px; border-radius: 50%; background: #4ade80; box-shadow: 0 0 8px #4ade80; animation: twOnlinePulse 2s ease-in-out infinite; }
@keyframes twOnlinePulse { 0%,100% { opacity: 1; } 50% { opacity: 0.5; } }
/* Enemy "fight me" crossed-swords hint */
/* The pack drawn on a shared boss — sprites plus a count, above the foe where the owner badge sits on an
   ordinary one. Small and crowded on purpose: it should read as "a lot of us are on this". */
/* ⚠️ CLEARS THE HP BAR AND THE BADGE. Filmed at 375x667 the first version sat at -20px, which is the same
   strip as .tw-enemy-hp (-10px) and the kind badge — the sprites, a health bar and the count all landed on top
   of each other and the label read "...n it". It sits above both now, and it is CENTRED as a block rather than
   stretched, so the count cannot be clipped by the foe's own width. */
.tw-enemy-party { position: absolute; bottom: 100%; margin-bottom: 14px; left: 50%; transform: translateX(-50%);
    display: flex; align-items: center; gap: 3px; padding: 3px 8px 3px 4px; border-radius: 999px;
    background: rgba(10,12,18,0.86);
    box-shadow: 0 2px 10px rgba(0,0,0,0.6), inset 0 0 0 1px rgba(255,215,94,0.4); pointer-events: none;
    white-space: nowrap; z-index: 3; }
.tw-enemy-party b { font-size: 10px; font-weight: 800; color: #ffd75e; letter-spacing: .02em; }
.tw-enemy-partyhero { width: 15px; height: 15px; border-radius: 50%; overflow: hidden; background: rgba(255,255,255,0.08);
    display: inline-flex; align-items: center; justify-content: center; font-size: 9px; }
.tw-enemy-partyhero.is-you { box-shadow: 0 0 0 1.5px #ffd75e; }
.tw-enemy-partyhero img { width: 100%; height: 100%; object-fit: cover; }
.tw-enemy-crossed { position: absolute; top: -14px; left: 50%; transform: translateX(-50%); font-size: 15px; filter: drop-shadow(0 1px 2px rgba(0,0,0,0.7)); pointer-events: none; opacity: 0.9; }
/* ── BOSS RAID — a huge shared boss in the plaza ── */
.tw-boss { position: absolute; transform: translate(-50%, -100%); background: none; border: none; padding: 0; cursor: pointer; display: flex; flex-direction: column; align-items: center; animation: twBossLoom 3s ease-in-out infinite; }
.tw-boss-art { height: 300px; width: auto; max-width: 92vw; filter: drop-shadow(0 12px 18px rgba(0,0,0,0.6)); }
.tw-boss-bigemoji { font-size: 180px; }
.tw-boss-hpbar { width: 220px; max-width: 60vw; height: 12px; border-radius: 999px; background: rgba(0,0,0,0.6); border: 1px solid rgba(0,0,0,0.5); overflow: hidden; margin-bottom: 6px; }
.tw-boss-hpbar span { display: block; height: 100%; background: linear-gradient(90deg,#e0433f,#ff7a3c); transition: width .4s ease; }
.tw-boss-join { margin-top: 6px; font-size: 0.78rem; font-weight: 900; color: #2a1a06; background: linear-gradient(180deg,#ffe488,#f3b23a); padding: 4px 14px; border-radius: 999px; box-shadow: 0 3px 10px rgba(0,0,0,0.45); animation: twWellBob 1.4s ease-in-out infinite; }
@keyframes twBossLoom { 0%,100% { transform: translate(-50%, -100%) scale(1); } 50% { transform: translate(-50%, -100%) scale(1.03); } }
/* Boss battle modal */
.tw-boss-modal { position: fixed; inset: 0; z-index: 640; display: grid; place-items: center; padding: 14px; background: radial-gradient(120% 120% at 50% 25%, rgba(60,16,10,0.82), rgba(4,2,1,0.94)); animation: twRevealIn .2s ease both; }
.tw-boss-panel { width: min(440px, 96vw); border-radius: 20px; padding: 14px; background: linear-gradient(180deg, rgba(28,16,12,0.99), rgba(14,8,6,0.99)); border: 1px solid rgba(224,120,74,0.55); box-shadow: 0 22px 60px rgba(0,0,0,0.72); display: flex; flex-direction: column; align-items: center; gap: 10px; }
.tw-boss-top { display: flex; align-items: center; justify-content: space-between; width: 100%; }
.tw-boss-title { font-size: 1.05rem; font-weight: 900; color: #ffcaba; }
/* Was a fixed 30px circle holding the text "✕ Leave", so the label overflowed the button and ran off the
   right edge of the screen. It's a pill that sizes to its own content now. */
.tw-boss-leave { display: inline-flex; align-items: center; gap: 5px; flex: 0 0 auto; background: rgba(255,255,255,0.1); border: 1px solid rgba(255,255,255,0.16); color: #e8d6c0; width: auto; height: 30px; padding: 0 11px; border-radius: 999px; font-size: 13px; font-weight: 700; line-height: 1; white-space: nowrap; cursor: pointer; }
.tw-boss-leave:hover { background: rgba(255,255,255,0.16); }

/* ── Timing strike: bands mirror the Forge's anvil so the skill carries over ─────────────────────────────── */
/* width:100% is load-bearing — the parent centres its children, so without it this whole block shrink-wrapped
   to the width of the Strike button and the timing bar rendered as a ~200px sliver on a phone. */
.tw-strike { width: 100%; margin: 12px 0 2px; }
.tw-strike-bar { position: relative; width: 100%; height: 54px; border-radius: 14px; overflow: hidden;
    background: linear-gradient(180deg, rgba(0,0,0,0.62), rgba(0,0,0,0.44)); border: 2px solid rgba(255,255,255,0.18);
    box-shadow: inset 0 2px 10px rgba(0,0,0,0.6), 0 2px 14px rgba(0,0,0,0.4); display: flex; }
.tw-strike-band { position: absolute; top: 0; bottom: 0; }
/* Widths are COMPUTED from the server's grade bands (lib/marketplace/timing.js), not typed in — the zone you
   can see is the zone you are graded against, and it stays that way if the bands are ever retuned. */
.tw-strike-band.is-good { left: ${bandLeftPct("good")}%; width: ${bandPct("good")}%; background: linear-gradient(180deg, rgba(215,196,138,0.30), rgba(215,196,138,0.16)); }
.tw-strike-band.is-great { left: ${bandLeftPct("great")}%; width: ${bandPct("great")}%; background: linear-gradient(180deg, rgba(143,227,154,0.42), rgba(143,227,154,0.20)); }
.tw-strike-band.is-perfect { left: ${bandLeftPct("perfect")}%; width: ${bandPct("perfect")}%; background: linear-gradient(180deg, rgba(143,227,255,0.72), rgba(143,227,255,0.34));
    box-shadow: 0 0 18px rgba(143,227,255,0.5); animation: twPerfectPulse 1.1s ease-in-out infinite; }
@keyframes twPerfectPulse { 0%,100% { filter: brightness(1); } 50% { filter: brightness(1.45); } }
/* Names the zones — an unlabelled gradient told you nothing about where the payoff was. */
.tw-strike-zone { position: absolute; top: 4px; font-size: 0.5rem; font-weight: 900; letter-spacing: 0.09em; color: rgba(255,255,255,0.5); pointer-events: none; transform: translateX(-50%); }
.tw-strike-marker { position: absolute; top: -3px; bottom: -3px; width: 6px; margin-left: -3px; border-radius: 3px;
    background: linear-gradient(180deg, #fff, #ffe488); box-shadow: 0 0 16px rgba(255,255,255,0.95), 0 0 34px rgba(255,215,94,0.6); }
/* A soft trail behind the marker so the sweep reads as motion instead of a jumping tick. */
.tw-strike-marker::after { content: ""; position: absolute; top: 0; bottom: 0; right: 6px; width: 46px;
    background: linear-gradient(90deg, rgba(255,228,136,0) 0%, rgba(255,228,136,0.28) 100%); pointer-events: none; }
.tw-strike-bar.is-hit { animation: twStrikeFlash 0.3s ease-out; }
@keyframes twStrikeFlash { 0% { filter: brightness(2.4); transform: scale(1.03); } 100% { filter: brightness(1); transform: scale(1); } }
.tw-bld-sale { position: absolute; top: -30px; left: 50%; transform: translateX(-50%); z-index: 4;
    display: flex; align-items: center; gap: 5px; padding: 3px 9px; border-radius: 999px; white-space: nowrap;
    background: linear-gradient(180deg, #ffe488, #f3b23a); border: 1px solid rgba(120,80,10,0.5);
    box-shadow: 0 3px 10px rgba(0,0,0,0.45); animation: twSaleBob 2.6s ease-in-out infinite; }
.tw-bld-sale b { font-size: 0.66rem; font-weight: 900; color: #3a2c08; }
.tw-bld-sale i { font-size: 0.66rem; font-weight: 900; font-style: normal; color: #6b4a00;
    background: rgba(255,255,255,0.55); border-radius: 999px; padding: 0 5px; }
@keyframes twSaleBob { 0%,100% { transform: translateX(-50%) translateY(0); } 50% { transform: translateX(-50%) translateY(-3px); } }
.tw-bld-todo { position: absolute; top: -6px; right: -6px; z-index: 3; min-width: 21px; height: 21px; padding: 0 5px;
    display: grid; place-items: center; border-radius: 999px; font-size: 0.72rem; font-weight: 900; color: #2a1c05;
    background: linear-gradient(180deg,#ffe488,#f3b23a); border: 2px solid #17121f;
    box-shadow: 0 2px 8px rgba(0,0,0,0.5); animation: twTodoPulse 2.1s ease-in-out infinite; }
@keyframes twTodoPulse { 0%,100% { transform: scale(1); } 50% { transform: scale(1.13); } }
.tw-strike-btn { position: relative; overflow: hidden; width: 100%; margin-top: 10px; padding: 17px; border: none; border-radius: 14px; font-weight: 900; font-size: 1.15rem; letter-spacing: 0.02em; color: #3a2c08; background: linear-gradient(180deg,#ffe488,#f3b23a); box-shadow: 0 4px 0 #b57f22, 0 6px 18px rgba(0,0,0,0.4); cursor: pointer; -webkit-tap-highlight-color: transparent; }
.tw-strike-btn-label { position: relative; z-index: 2; }
/* ── COMBO CHAIN ── the only place a run of clean swings is visible, so it climbs loudly. */
.tw-combo { text-align: center; margin-top: 6px; font-size: 0.9rem; font-weight: 900; letter-spacing: 0.08em;
    color: #8fe3ff; animation: twComboPop 0.34s cubic-bezier(.2,1.7,.4,1) both; }
.tw-combo b { font-size: 1.2rem; }
.tw-combo.is-warm { color: #ffd75e; text-shadow: 0 0 12px rgba(255,215,94,0.6); }
.tw-combo.is-hot { color: #ff9e6e; text-shadow: 0 0 16px rgba(255,120,60,0.85); }
@keyframes twComboPop { 0% { transform: scale(0.6); opacity: 0; } 60% { transform: scale(1.25); } 100% { transform: scale(1); opacity: 1; } }
/* ── STRIKE PROC ── the loud payoff for executing well. Deliberately covers the fight for a beat. */
.tw-bossproc { position: absolute; left: 50%; top: 34%; transform: translate(-50%, -50%); z-index: 620; pointer-events: none;
    display: flex; flex-direction: column; align-items: center; gap: 2px; text-align: center; width: max-content; max-width: 92%;
    animation: twBossProc 1.6s cubic-bezier(.2,1.4,.3,1) both; }
.tw-bossproc b { font-size: 1.35rem; font-weight: 900; letter-spacing: 0.02em; color: #fff3c4;
    text-shadow: 0 0 18px rgba(255,200,80,0.95), 0 3px 10px rgba(0,0,0,0.8); }
.tw-bossproc span { font-size: 0.78rem; font-weight: 800; color: #ffe488; text-shadow: 0 2px 8px rgba(0,0,0,0.9); }
@keyframes twBossProc {
    0% { transform: translate(-50%,-50%) scale(0.4); opacity: 0; }
    18% { transform: translate(-50%,-50%) scale(1.18); opacity: 1; }
    30% { transform: translate(-50%,-50%) scale(1); }
    78% { opacity: 1; }
    100% { transform: translate(-50%,-90%) scale(1); opacity: 0; }
}
/* The cooldown drains left-to-right across the button. A dead button that comes back at an unannounced moment
   reads as broken; a visible drain reads as a rhythm you can play to. */
.tw-strike-cd { position: absolute; inset: 0; z-index: 1; transform-origin: right center; transform: scaleX(0);
    background: rgba(0,0,0,0.32); pointer-events: none; }
.tw-strike-btn:active { transform: translateY(3px); box-shadow: 0 1px 0 #b57f22; }
.tw-strike-btn.is-cooling { opacity: 0.55; box-shadow: none; }
.tw-strike-grade { text-align: center; margin-top: 6px; font-weight: 900; font-size: 0.95rem; animation: twStrikePop 0.35s ease-out; }
.tw-strike-grade.is-pixel { color: #ffd75e; }
.tw-strike-grade.is-perfect { color: #8fe3ff; }
.tw-strike-grade.is-great { color: #8fe39a; }
.tw-strike-grade.is-good { color: #d7c48a; }
.tw-strike-grade.is-miss { color: #ff8f9a; }
/* The plaza telling a late arrival they were late rather than showing them nothing. Quiet on purpose — it
   is orientation, not an event. */
.tw-missed { display: flex; align-items: center; gap: 9px; margin: 8px 0 2px; padding: 9px 12px;
    border: 1px solid rgba(255,215,110,0.3); border-radius: 12px; background: rgba(255,215,110,0.08);
    color: #e8d9b4; font-size: 0.86rem; line-height: 1.35; }
.tw-missed-em { font-size: 1.2rem; line-height: 1; }
/* Why a swing didn't land. Sits where the grade would, deliberately quieter than a real hit. */
.tw-strike-notice { text-align: center; margin-top: 6px; font-weight: 700; font-size: 0.82rem; color: #b9a98f; animation: twStrikePop 0.35s ease-out; }
@keyframes twStrikePop { from { transform: scale(0.7); opacity: 0; } to { transform: scale(1); opacity: 1; } }

/* ── Itemised raid recap ─────────────────────────────────────────────────────────────────────────────────── */
.tw-recap { width: min(94vw, 420px); max-height: 86vh; overflow-y: auto; background: #14141b; border: 1px solid #2a2f37; border-radius: 16px; padding: 18px 16px; text-align: center; }
.tw-recap-head { margin-bottom: 12px; }
.tw-recap-emoji { font-size: 42px; line-height: 1; }
.tw-recap-title { margin: 6px 0 2px; font-size: 1.15rem; }
.tw-recap-sub { margin: 0; font-size: 0.82rem; color: #8b93a0; }
.tw-recap-you { background: rgba(255,215,94,0.1); border: 1px solid rgba(255,215,94,0.3); border-radius: 12px; padding: 10px 12px; margin-bottom: 10px; }
.tw-recap-yourow { display: flex; justify-content: space-between; align-items: baseline; font-size: 0.92rem; }
.tw-recap-yourow b { font-size: 1.35rem; color: #ffd75e; }
.tw-recap-yousub { margin-top: 3px; font-size: 0.75rem; color: #b7c0cf; text-align: left; line-height: 1.35; }
.tw-recap-rewards { display: flex; flex-wrap: wrap; gap: 6px; justify-content: center; margin-bottom: 12px; }
.tw-recap-chip { font-size: 0.82rem; font-weight: 800; color: #e7dcc4; background: rgba(255,255,255,0.07); border: 1px solid rgba(255,255,255,0.15); border-radius: 999px; padding: 5px 10px; }
/* ── Victory recap: your performance, then the haul ─────────────────────────────────────────────────────── */
.tw-recap-emoji { animation: twTrophyPop 0.7s cubic-bezier(.2,1.6,.4,1) both; }
@keyframes twTrophyPop { 0% { transform: scale(0.2) rotate(-22deg); opacity: 0; } 60% { transform: scale(1.25) rotate(6deg); } 100% { transform: scale(1) rotate(0); opacity: 1; } }
.tw-recap-perf { display: flex; align-items: center; gap: 11px; }
.tw-recap-medal { font-size: 30px; line-height: 1; flex: 0 0 auto; }
.tw-recap-perfbody { display: flex; flex-direction: column; gap: 1px; min-width: 0; text-align: left; }
.tw-recap-perfbody b { font-size: 1.02rem; color: #ffe488; }
/* The reward band earned, sat beside the rank. Coloured like the chest it pays. */
.tw-recap-tier { margin-left: 7px; padding: 1px 7px; border-radius: 999px; font-size: 0.66rem; font-weight: 900; letter-spacing: 0.04em; text-transform: uppercase; vertical-align: middle; border: 1px solid currentColor; }
.tw-recap-tier.is-champion { color: #ffd75e; background: rgba(255,215,94,0.14); }
.tw-recap-tier.is-veteran { color: #ffc06b; background: rgba(255,192,107,0.12); }
.tw-recap-tier.is-fighter { color: #b9c6d4; background: rgba(185,198,212,0.12); }
.tw-recap-tier.is-recruit { color: #b08a52; background: rgba(176,138,82,0.14); }
.tw-recap-perfbody em { font-style: normal; font-size: 0.78rem; color: #b7c0cf; }
.tw-recap-sharebar { height: 8px; border-radius: 999px; background: rgba(0,0,0,0.45); overflow: hidden; margin: 9px 0 5px; }
.tw-recap-sharebar span { display: block; height: 100%; border-radius: 999px; background: linear-gradient(90deg,#f3b23a,#ffe488); animation: twShareGrow 0.9s cubic-bezier(.2,1,.3,1) both; }
@keyframes twShareGrow { from { width: 0 !important; } }
.tw-recap-hauline { font-size: 0.64rem; font-weight: 900; letter-spacing: 0.1em; text-transform: uppercase; color: #ffd75e; margin: 14px 0 7px; }
.tw-recap-haul { display: flex; gap: 8px; justify-content: center; flex-wrap: wrap; margin-bottom: 4px; }
/* Each prize lands separately — the stagger is the point, so three rewards read as three events. */
.tw-recap-prize { flex: 1 1 92px; max-width: 140px; display: flex; flex-direction: column; align-items: center; gap: 1px; padding: 12px 8px; border-radius: 14px;
    background: linear-gradient(180deg, rgba(255,255,255,0.09), rgba(255,255,255,0.03)); border: 1px solid rgba(255,255,255,0.16);
    animation: twPrizeIn 0.5s cubic-bezier(.2,1.5,.4,1) both; }
@keyframes twPrizeIn { 0% { transform: translateY(14px) scale(0.8); opacity: 0; } 100% { transform: translateY(0) scale(1); opacity: 1; } }
.tw-recap-prize.is-gold { border-color: rgba(255,215,94,0.5); box-shadow: 0 0 22px rgba(255,215,94,0.22); }
.tw-recap-prize.is-xp { border-color: rgba(143,227,255,0.45); box-shadow: 0 0 22px rgba(143,227,255,0.18); }
.tw-recap-prize.is-chest { border-color: rgba(201,162,255,0.5); box-shadow: 0 0 22px rgba(201,162,255,0.22); }
.tw-recap-prize-ico { font-size: 30px; line-height: 1; }
.tw-recap-prize b { font-size: 1.15rem; font-variant-numeric: tabular-nums; }
.tw-recap-prize em { font-style: normal; font-size: 0.66rem; font-weight: 800; letter-spacing: 0.07em; text-transform: uppercase; color: #8b93a0; }
.tw-recap-chesthint { margin: 2px 0 10px; font-size: 0.73rem; color: #8b93a0; }
.tw-recap-boardhead { text-align: left; font-size: 0.66rem; font-weight: 900; text-transform: uppercase; letter-spacing: 0.05em; color: #8b93a0; margin-bottom: 5px; }
.tw-recap-board { display: flex; flex-direction: column; gap: 3px; margin-bottom: 14px; }
.tw-recap-row { display: flex; align-items: center; gap: 8px; padding: 5px 8px; border-radius: 9px; background: rgba(255,255,255,0.03); }
.tw-recap-row.is-you { background: rgba(255,215,94,0.14); border: 1px solid rgba(255,215,94,0.3); }
.tw-recap-rank { width: 18px; font-size: 0.76rem; font-weight: 800; color: #8b93a0; }
.tw-recap-hero { width: 26px; height: 26px; display: flex; align-items: flex-end; justify-content: center; flex: 0 0 auto; }
.tw-recap-hero img { width: 100%; height: 100%; object-fit: contain; }
.tw-recap-name { flex: 1 1 auto; text-align: left; font-size: 0.85rem; font-weight: 700; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
.tw-recap-dmg { font-size: 0.85rem; font-weight: 800; color: #ffd75e; }
.tw-boss-stage { position: relative; width: 100%; display: grid; place-items: center; padding: 6px 0 2px; cursor: pointer; }
.tw-boss-big { height: 230px; width: auto; max-width: 100%; filter: drop-shadow(0 10px 16px rgba(0,0,0,0.6)); transition: transform .1s; }
.tw-boss-big.is-cd { filter: drop-shadow(0 10px 16px rgba(0,0,0,0.6)) brightness(1.25) saturate(1.2); }
.tw-boss-big:active { transform: scale(0.97); }
.tw-boss-bigemoji { font-size: 150px; }
.tw-boss-dmg { position: absolute; top: 20%; font-weight: 900; font-size: 22px; color: #fff; text-shadow: 0 2px 4px rgba(0,0,0,0.85); pointer-events: none; animation: twDmg .8s ease-out forwards; }
.tw-boss-dmg.is-crit { font-size: 30px; color: #ffe27a; }
.tw-boss-hpwrap { width: 100%; }
.tw-boss-hpline { font-size: 0.74rem; font-weight: 800; color: #ffd0c8; margin-bottom: 3px; }
.tw-boss-hpline b { color: #fff; }
.tw-boss-hpouter { width: 100%; height: 16px; border-radius: 999px; background: rgba(0,0,0,0.55); border: 1px solid rgba(0,0,0,0.5); overflow: hidden; }
.tw-boss-hpouter span { display: block; height: 100%; background: linear-gradient(90deg,#e0433f,#ff7a3c); transition: width .35s ease; }
/* The pack — engaged fighters' hero sprites lunging at the boss (each on its own stagger so it reads as a swarm). */
.tw-boss-fighters { display: flex; flex-wrap: wrap; gap: 2px; align-items: flex-end; justify-content: center; width: 100%; min-height: 56px; }
.tw-boss-hero { position: relative; width: 46px; height: 52px; display: grid; place-items: end center; animation: twBossHeroAttack 1.3s ease-in-out infinite; }
.tw-boss-hero img { width: 46px; height: 46px; object-fit: contain; filter: drop-shadow(0 3px 4px rgba(0,0,0,0.5)); }
.tw-boss-herofallback { font-size: 30px; }
.tw-boss-hero.is-you img { filter: drop-shadow(0 0 6px rgba(255,215,94,0.9)) drop-shadow(0 3px 4px rgba(0,0,0,0.5)); }
.tw-boss-heroyou { position: absolute; top: -4px; left: 50%; transform: translateX(-50%); font-size: 0.5rem; font-weight: 900; color: #2a1a06; background: #ffd75e; border-radius: 999px; padding: 0 4px; }
@keyframes twBossHeroAttack { 0%,100% { transform: translateY(0) rotate(0); } 45% { transform: translateY(-9px) rotate(-6deg); } 60% { transform: translateY(-2px) rotate(3deg); } }
.tw-boss-hint { font-size: 0.68rem; color: #cbb9a0; text-align: center; }
/* ── DUEL modal ── */
.tw-duel { position: fixed; inset: 0; z-index: 640; display: grid; place-items: center; padding: 18px; background: radial-gradient(120% 120% at 50% 30%, rgba(40,12,8,0.72), rgba(4,2,1,0.9)); animation: twRevealIn .2s ease both; }
.tw-duel-card { width: min(400px, 94vw); border-radius: 20px; padding: 18px; background: linear-gradient(180deg, rgba(30,18,14,0.99), rgba(16,10,8,0.99)); border: 1px solid rgba(224,120,74,0.5); box-shadow: 0 20px 55px rgba(0,0,0,0.7); }
.tw-duel-title { text-align: center; font-size: 1.05rem; font-weight: 900; color: #ffcaba; margin-bottom: 12px; }
.tw-duel-arena { display: grid; grid-template-columns: 1fr auto 1fr; align-items: center; gap: 8px; }
.tw-duel-side { position: relative; display: flex; flex-direction: column; align-items: center; gap: 5px; }
.tw-duel-side img { width: 84px; height: 84px; object-fit: contain; filter: drop-shadow(0 5px 8px rgba(0,0,0,0.5)); }
.tw-duel-emoji { font-size: 56px; }
.tw-duel-side.is-hit { animation: twDuelShake .3s ease; }
@keyframes twDuelShake { 0%,100% { transform: translateX(0); } 25% { transform: translateX(-6px); } 75% { transform: translateX(6px); } }
.tw-duel-name { font-size: 0.72rem; font-weight: 800; color: #e8d6c0; }
.tw-duel-hp { width: 92%; height: 8px; border-radius: 999px; background: rgba(0,0,0,0.5); overflow: hidden; }
.tw-duel-hp span { display: block; height: 100%; background: linear-gradient(90deg,#4ade80,#22c55e); transition: width .35s ease; }
.tw-duel-hp.foe span { background: linear-gradient(90deg,#e0433f,#ff7a3c); }
.tw-duel-vs { font-size: 0.9rem; font-weight: 900; color: #ffb08a; }
.tw-duel-dmg { position: absolute; top: 6px; left: 50%; transform: translateX(-50%); font-weight: 900; font-size: 18px; color: #fff; text-shadow: 0 2px 3px rgba(0,0,0,0.8); pointer-events: none; animation: twDmg .6s ease-out forwards; }
.tw-duel-dmg.is-crit { font-size: 24px; color: #ffe27a; }
.tw-duel-result { text-align: center; margin-top: 14px; display: flex; flex-direction: column; align-items: center; gap: 8px; }
.tw-duel-verdict { font-size: 1.3rem; font-weight: 900; }
.tw-duel-verdict.win { color: #8fe39a; text-shadow: 0 0 14px rgba(62,192,106,0.6); }
.tw-duel-verdict.lose { color: #ff9a8f; }
.tw-duel-rewards { display: flex; flex-wrap: wrap; gap: 7px; justify-content: center; }
.tw-duel-chip { font-size: 0.86rem; font-weight: 900; padding: 5px 12px; border-radius: 999px; }
.tw-duel-chip.xp { color: #0a2e1c; background: linear-gradient(180deg,#8fe39a,#3ec06a); }
.tw-duel-chip.gold { color: #2a1a06; background: linear-gradient(180deg,#ffe488,#f3b23a); }
.tw-duel-chip.loot { color: #e0c8ff; background: rgba(150,90,255,0.18); border: 1px solid rgba(184,120,255,0.45); }
/* Junk gear reads as SCRAP, not treasure — dull steel, so a common drop never masquerades as a real find. */
.tw-duel-chip.loot.scrap { color: #cfd8e3; background: rgba(150,170,195,0.16); border: 1px solid rgba(170,190,215,0.4); }
.tw-duel-chip.loot.scrap em { font-style: normal; opacity: 0.65; font-weight: 700; }
.tw-duel-note { font-size: 0.76rem; font-weight: 800; color: #ffd9a0; }
.tw-duel-fighting { margin: 12px auto 0; text-align: center; font-weight: 900; font-size: 0.82rem; color: #ffb08a; letter-spacing: 0.03em; animation: twOnlinePulse 1.1s ease-in-out infinite; }
.tw-openchip { font-size: 0.7rem; font-weight: 800; border-radius: 999px; padding: 2px 9px; color: #e69a9a; background: rgba(224,67,63,0.1); border: 1px solid rgba(224,67,63,0.32); }
.tw-openchip.is-open { color: #8fe39a; background: rgba(143,227,154,0.12); border-color: rgba(143,227,154,0.35); }
.tw-roster-btn { font-size: 0.74rem; font-weight: 800; color: #ffe0b0; background: rgba(255,215,110,0.12); border: 1px solid rgba(255,215,110,0.4); border-radius: 999px; padding: 3px 11px; cursor: pointer; }

.tw-building { position: absolute; transform: translateX(-50%); bottom: auto; display: flex; flex-direction: column; align-items: center; gap: 3px; text-decoration: none; color: #ffe9b0; transition: transform .12s ease; }
.tw-building { transform: translate(-50%, -100%); }
.tw-building.is-locked { cursor: not-allowed; }
.tw-building.is-locked .tw-building-art, .tw-building.is-locked .tw-building-card { filter: brightness(0.62) saturate(0.7); }
/* Market Day — the General Store glows warm + flies an OPEN flag while the physical shop is open. */
.tw-building.is-openshop .tw-building-art, .tw-building.is-openshop .tw-building-card { filter: drop-shadow(0 0 14px rgba(255,201,92,0.85)) drop-shadow(0 6px 10px rgba(0,0,0,0.5)); animation: twShopGlow 2.4s ease-in-out infinite; }
@keyframes twShopGlow { 0%,100% { filter: drop-shadow(0 0 10px rgba(255,201,92,0.6)) drop-shadow(0 6px 10px rgba(0,0,0,0.5)); } 50% { filter: drop-shadow(0 0 20px rgba(255,220,120,0.95)) drop-shadow(0 6px 10px rgba(0,0,0,0.5)); } }
.tw-openflag { position: absolute; top: -6px; left: 50%; transform: translateX(-50%); z-index: 2; font-size: 0.6rem; font-weight: 900; letter-spacing: 0.08em; color: #2a1a06; background: linear-gradient(180deg,#8fe39a,#3ec06a); padding: 2px 8px; border-radius: 6px; box-shadow: 0 2px 6px rgba(0,0,0,0.5); animation: twWellBob 1.5s ease-in-out infinite; }
/* "Open until 9 PM · +10% XP" — a statement about a real shop, so it's styled like a status, not a sale.
   Dark glass with a live green dot, matching the "Open til 9 PM" chip on the header rather than shouting over
   the artwork in gold. */
/* The single status bubble: who's here, and — when the shop is physically open — that it's open, with the XP
   bonus. One pill instead of two fighting for the same corner. */
.tw-online-sep { color: rgba(216,255,224,0.35); margin: 0 1px; }
.tw-online-open { color: #d8ffe0; font-weight: 700; }
.tw-online-xp { color: #ffe488; font-weight: 900; }
.tw-building:hover { transform: translate(-50%, -100%) translateY(-4px); }
/* contact shadow so the building reads as sitting ON the cobblestones */
.tw-building::after { content: ""; position: absolute; bottom: -7px; left: 50%; transform: translateX(-50%); width: 72%; height: 18px; border-radius: 50%; background: radial-gradient(ellipse, rgba(0,0,0,0.5), transparent 72%); z-index: -1; pointer-events: none; }
.tw-building-art { display: block; height: 176px; width: auto; max-width: 244px; object-fit: contain; filter: drop-shadow(0 10px 14px rgba(0,0,0,0.5)); }
.tw-building-art[style*="scaleX"] { transform-origin: bottom center; }
.tw-building-card { display: grid; place-items: center; width: 96px; height: 120px; border-radius: 12px; background: linear-gradient(180deg, rgba(40,28,58,0.94), rgba(26,18,40,0.96)); border: 1px solid rgba(255,215,110,0.4); box-shadow: 0 10px 22px rgba(0,0,0,0.5); }
.tw-building-emoji { font-size: 46px; filter: drop-shadow(0 3px 4px rgba(0,0,0,0.5)); }
.tw-building-label { position: absolute; bottom: -22px; font-size: 10.5px; font-weight: 800; white-space: nowrap; background: rgba(20,14,30,0.75); border-radius: 6px; padding: 1px 7px; }

.tw-av { position: absolute; transform: translate(-50%, -100%); display: flex; flex-direction: column; align-items: center; cursor: pointer; }
.tw-sprite { position: relative; width: 60px; height: 60px; display: grid; place-items: center; transform-origin: 50% 100%; }
/* Idle "alive" breathing squash — a subtle neck squish so characters feel alive without wandering. */
.tw-sprite:not(.is-walking) { animation: twBreathe 2.8s ease-in-out infinite; }
@keyframes twBreathe { 0%,100% { transform: scaleY(1) scaleX(1); } 48% { transform: scaleY(0.955) scaleX(1.035); } }
.tw-sprite img { width: 60px; height: 60px; object-fit: contain; filter: drop-shadow(0 4px 6px rgba(0,0,0,0.55)); }
.tw-npc-btn img { animation: twBreathe 3.1s ease-in-out infinite; transform-origin: 50% 100%; }
.tw-pet-wrap { position: absolute; bottom: -2px; z-index: -1; transition: transform 1.6s ease-in-out; }
.tw-pet-bob { display: block; }
.tw-pet-bob.is-walking { animation: twPetTrot .42s ease-in-out infinite; }
@keyframes twPetTrot { 0%,100% { transform: translateY(0); } 50% { transform: translateY(-3px); } }
.tw-pet { display: block; width: 30px; height: 30px; object-fit: contain; filter: drop-shadow(0 3px 4px rgba(0,0,0,0.5)); }
.tw-sprite.is-walking { animation: twBob .5s ease-in-out infinite; transform-origin: bottom center; }
@keyframes twBob { 0%,100% { transform: translateY(0); } 50% { transform: translateY(-3px); } }
.tw-av.is-you .tw-sprite::after { content: ""; position: absolute; bottom: -3px; left: 50%; transform: translateX(-50%); width: 42px; height: 9px; border-radius: 50%; background: radial-gradient(ellipse, rgba(255,215,110,0.55), transparent 70%); }
.tw-name { font-size: 10px; font-weight: 800; color: #f2ead9; background: rgba(20,14,30,0.72); border-radius: 6px; padding: 0 6px; white-space: nowrap; box-shadow: 0 1px 3px rgba(0,0,0,0.4); }
.tw-av.is-you .tw-name { color: #2a1a06; background: linear-gradient(180deg,#ffe488,#f3b23a); }
.tw-bubble { font-size: 10px; font-weight: 700; color: #eadfff; background: rgba(30,20,48,0.85); border: 1px solid rgba(255,255,255,0.12); border-radius: 999px; padding: 2px 8px; margin-bottom: 3px; white-space: nowrap; box-shadow: 0 2px 6px rgba(0,0,0,0.4); }
.tw-wave { position: absolute; top: -6px; right: -8px; font-size: 20px; animation: twWave .5s ease-in-out infinite; }
@keyframes twWave { 0%,100% { transform: rotate(-16deg); } 50% { transform: rotate(16deg); } }

/* Chat speech bubbles + typing dots above avatars, and the composer bar below the scene. */
.tw-chat { background: #fff; color: #1a1206; font-size: 11px; font-weight: 700; white-space: normal; max-width: 180px; text-align: center; border: 1px solid rgba(0,0,0,0.12); box-shadow: 0 3px 10px rgba(0,0,0,0.45); }
.tw-av.is-you .tw-chat { background: linear-gradient(180deg,#ffe488,#f3b23a); color: #2a1a06; }
.tw-typing-bubble { display: inline-flex; gap: 3px; align-items: center; padding: 5px 9px; }
.tw-typing-bubble span { width: 5px; height: 5px; border-radius: 50%; background: #cbb9e0; animation: twType 1.2s infinite; }
.tw-typing-bubble span:nth-child(2) { animation-delay: .2s; }
.tw-typing-bubble span:nth-child(3) { animation-delay: .4s; }
@keyframes twType { 0%,60%,100% { opacity: .3; transform: translateY(0); } 30% { opacity: 1; transform: translateY(-3px); } }
/* ── A TOWN IS FULL SCREEN ────────────────────────────────────────────────────────────────────
   Mirrors .gv-full-lock from grove-css, which cannot be reused because that stylesheet only ships
   inside the Grove. Stops the page scrolling behind the street, and gets the site's floating
   buttons out of the scene — they are fixed to the bottom-right corner, which in a full-bleed town
   is inside the play area, so a thumb reaching for a building opens a chat panel instead. */
.tw-full-lock { overflow: hidden; }
.tw-full-lock .social-bubble,
.tw-full-lock .social-fab,
.tw-full-lock .dm-bubble-wrap { display: none; }
/* The street itself fills what is left under the nav rather than sitting in a card-sized box. */
.tw-full-lock .tw-scene { min-height: 68vh; }
.tw-chatbar { display: flex; flex-direction: column; gap: 8px; padding: 10px 12px; }
/* Persistent plaza chat LOG under the scene — column-reverse so the newest sits at the bottom and it stays
   pinned there as messages arrive (fed newest-first). Each row shows the sender's HERO sprite + name + time. */
/* A message that has left the browser but has not come back from the server yet. Dimmed, not hidden:
   the whole complaint was that it looked like nothing happened. It either firms up when the real row
   arrives or disappears after fifteen seconds, and both of those are honest. */
.tw-clog-row.is-pending { opacity: 0.55; }
.tw-chatlog { display: flex; flex-direction: column-reverse; gap: 9px; max-height: 190px; overflow-y: auto; padding: 4px 2px 8px; border-bottom: 1px solid rgba(255,255,255,0.08); margin-bottom: 2px; }
.tw-clog-row { display: flex; gap: 8px; align-items: flex-start; }
.tw-clog-row.mine { flex-direction: row-reverse; }
.tw-clog-hero { flex: 0 0 auto; width: 34px; height: 34px; border-radius: 9px; overflow: hidden; background: rgba(255,255,255,0.06); border: 1px solid rgba(255,255,255,0.1); display: flex; align-items: flex-end; justify-content: center; }
.tw-clog-hero img { width: 100%; height: 100%; object-fit: contain; }
.tw-clog-fallback { align-self: center; font-weight: 800; font-size: 13px; opacity: 0.7; }
.tw-clog-main { display: flex; flex-direction: column; gap: 2px; min-width: 0; max-width: 80%; }
.tw-clog-top { display: flex; gap: 6px; align-items: baseline; }
.tw-clog-row.mine .tw-clog-top { flex-direction: row-reverse; }
.tw-clog-name { font-weight: 800; font-size: 12px; color: #ffe0a0; }
.tw-clog-time { font-size: 10px; opacity: 0.45; white-space: nowrap; }
.tw-clog-body { font-size: 13.5px; line-height: 1.34; background: rgba(255,255,255,0.06); padding: 6px 10px; border-radius: 11px; color: #f2ead9; word-break: break-word; }
.tw-clog-row.mine .tw-clog-body { background: linear-gradient(180deg,#ffd75e,#f3b23a); color: #2a1a06; }
.tw-chat-form { display: flex; gap: 8px; }
.tw-chat-form input { flex: 1 1 auto; min-width: 0; padding: 10px 14px; border-radius: 999px; border: 1px solid rgba(255,215,110,0.35); background: rgba(255,255,255,0.05); color: #f2ead9; font-size: 14px; }
.tw-chat-form input::placeholder { color: #9a8fb0; }
.tw-chat-send { flex: 0 0 auto; width: 44px; border-radius: 999px; border: none; background: linear-gradient(180deg,#ffd75e,#f3b23a); color: #1c130a; font-weight: 900; font-size: 15px; cursor: pointer; }
.tw-chat-send:disabled { opacity: .5; cursor: default; }
.tw-emote-row { display: flex; gap: 6px; flex-wrap: wrap; }
.tw-emote-row button { flex: 0 0 auto; width: 38px; height: 38px; border-radius: 10px; border: 1px solid rgba(255,255,255,0.12); background: rgba(255,255,255,0.05); font-size: 19px; line-height: 1; cursor: pointer; }
.tw-emote-row button:active { transform: translateY(1px); }


.tw-emote { padding: 8px 14px; border-radius: 10px; border: 1px solid rgba(255,215,110,0.5); background: linear-gradient(180deg, rgba(44,34,64,0.96), rgba(28,22,42,0.96)); color: #ffe9b0; font-weight: 800; font-size: 13px; cursor: pointer; }
.tw-emote:active { transform: translateY(1px); }

.tw-roster { position: fixed; inset: 0; z-index: 400; display: flex; align-items: flex-end; justify-content: center; background: rgba(6,4,12,0.6); backdrop-filter: blur(3px); }
.tw-roster-panel { width: 100%; max-width: 480px; max-height: 70dvh; overflow-y: auto; background: linear-gradient(180deg, #1c1436, #120c22); border: 1px solid rgba(255,215,110,0.3); border-radius: 18px 18px 0 0; padding: 14px 14px 20px; box-shadow: 0 -16px 44px rgba(0,0,0,0.6); animation: twUp .26s cubic-bezier(.2,1,.3,1) both; }
@keyframes twUp { from { transform: translateY(30px); opacity: .5; } to { transform: none; opacity: 1; } }
.tw-roster-head { display: flex; align-items: center; margin-bottom: 8px; color: #ffe0b0; }
.tw-roster-head button { margin-left: auto; background: rgba(255,255,255,0.08); border: none; color: #e8e2d6; width: 28px; height: 28px; border-radius: 999px; font-size: 15px; cursor: pointer; }
.tw-roster-row { display: flex; align-items: center; gap: 8px; padding: 9px 4px; border-top: 1px solid rgba(255,255,255,0.06); }
.tw-roster-row.is-you .tw-roster-name { color: #ffe488; }
.tw-roster-name { font-weight: 800; font-size: 0.9rem; color: #f0ede6; min-width: 90px; }
.tw-roster-status { font-size: 0.82rem; color: #cbb9e0; flex: 1; }
.tw-roster-go { font-size: 0.76rem; font-weight: 800; color: #2a1a06; background: linear-gradient(180deg,#ffe488,#f3b23a); border: none; border-radius: 8px; padding: 5px 10px; cursor: pointer; white-space: nowrap; }

/* Emote pop (emoji-only chat) + friend highlight ring under the sprite */
.tw-emote-pop { font-size: 30px; line-height: 1; margin-bottom: 2px; filter: drop-shadow(0 3px 5px rgba(0,0,0,0.5)); animation: twEmote 2.4s ease-out infinite; transform-origin: bottom center; }
@keyframes twEmote { 0% { transform: translateY(6px) scale(.4); opacity: 0; } 18% { transform: translateY(0) scale(1.15); opacity: 1; } 30% { transform: scale(1); } 85% { opacity: 1; } 100% { transform: translateY(-6px); opacity: .85; } }
.tw-av.is-friend .tw-sprite::before { content: ""; position: absolute; left: 0; right: 0; bottom: -4px; margin: 0 auto; width: 46px; height: 10px; border-radius: 50%; box-shadow: 0 0 0 2px rgba(120,200,255,0.8), 0 0 10px rgba(120,200,255,0.7); }

/* Collective-upgrade decorations */
.tw-npc { position: absolute; transform: translate(-50%, -100%); height: 92px; width: auto; z-index: 97; pointer-events: none; filter: drop-shadow(0 6px 8px rgba(0,0,0,0.55)); }
/* Interactive plaza NPCs (crier / merchant) — a tappable button with a sprite + a speech bubble. */
.tw-npc-btn { position: absolute; transform: translate(-50%, -100%); background: none; border: none; padding: 0; cursor: pointer; z-index: 250; display: flex; flex-direction: column; align-items: center; }
/* THE STOCKADE — the occupant is DRAWN INTO the boards as one image (see renderOccupantArt), so there is no
   sprite to position here; it just stands a little taller than the NPCs. */
/* Panel: the ACTIONS sit above the occupant so they're the first thing your thumb reaches and can never end up
   under the floating chat button, and the portrait below them is the payoff rather than a thumbnail. */
.tw-stock-reason { margin: 2px 2px 10px; font-size: 0.88rem; font-style: italic; color: #c9b6b6; line-height: 1.35; }
.tw-stock-self { margin: 6px 2px 12px; font-size: 0.88rem; color: #e2b4b4; }
.tw-stock-actions { display: grid; gap: 9px; margin-bottom: 14px; }
.tw-stock-btn { display: grid; grid-template-columns: auto 1fr auto; align-items: center; gap: 10px; width: 100%; padding: 12px 14px; border-radius: 14px; cursor: pointer; text-align: left; font: inherit; border: 1px solid rgba(255,255,255,0.16); background: linear-gradient(180deg, rgba(58,40,40,0.96), rgba(38,26,26,0.96)); color: #f2e6e6; box-shadow: 0 3px 12px rgba(0,0,0,0.45); transition: transform .06s ease, filter .12s ease; }
.tw-stock-btn:hover:not(:disabled) { filter: brightness(1.14); }
.tw-stock-btn:active:not(:disabled) { transform: translateY(1px) scale(0.995); }
.tw-stock-btn:disabled { opacity: 0.42; cursor: default; }
.tw-stock-btn.is-shame { border-color: rgba(255,205,120,0.42); background: linear-gradient(180deg, rgba(74,58,30,0.96), rgba(44,34,18,0.96)); }
.tw-stock-btn.is-fruit { border-color: rgba(255,120,110,0.45); background: linear-gradient(180deg, rgba(84,34,30,0.96), rgba(50,20,18,0.96)); }
/* The key is the one button in this row that HELPS the occupant, so it is the one that is not red or amber —
   without a colour of its own it fell back to the base grey and read as disabled next to its two neighbours. */
.tw-stock-btn.is-key { border-color: rgba(140,200,255,0.42); background: linear-gradient(180deg, rgba(28,48,66,0.96), rgba(16,28,40,0.96)); }
.tw-stock-ico { font-size: 22px; line-height: 1; grid-row: span 2; }
.tw-stock-lbl { font-weight: 800; font-size: 0.98rem; letter-spacing: 0.1px; }
.tw-stock-meta { grid-column: 2; font-size: 0.76rem; color: #c3b2a6; margin-top: 1px; }
.tw-stock-left { grid-row: span 2; font-weight: 800; font-size: 0.8rem; color: #ffd75e; background: rgba(0,0,0,0.32); border-radius: 999px; padding: 4px 9px; }
.tw-stock-stage { display: grid; justify-items: center; gap: 4px; padding: 12px 0 6px; border-top: 1px solid rgba(255,255,255,0.09); }
.tw-stock-figure { position: relative; display: grid; place-items: center; width: 100%; padding: 4px 0 2px; }
.tw-stock-figure img { width: 172px; height: 172px; object-fit: contain; filter: drop-shadow(0 6px 12px rgba(0,0,0,0.55)); }
/* Recoil. The fruit hit is a sharp jolt; the shame is a slower, more embarrassed wobble. */
.tw-stock-figure.is-fruit img { animation: stockJolt .38s cubic-bezier(.36,.07,.19,.97) both; }
.tw-stock-figure.is-shame img { animation: stockWobble .62s ease-in-out both; }
@keyframes stockJolt {
    0% { transform: translate(0,0) rotate(0); }
    18% { transform: translate(-7px,3px) rotate(-4deg); }
    38% { transform: translate(5px,1px) rotate(3deg); }
    62% { transform: translate(-3px,2px) rotate(-2deg); }
    100% { transform: translate(0,0) rotate(0); }
}
@keyframes stockWobble {
    0%,100% { transform: rotate(0); }
    25% { transform: rotate(-3.5deg); }
    60% { transform: rotate(3deg); }
    85% { transform: rotate(-1.5deg); }
}
/* The lob: rises, arcs over, drops onto him, spinning the whole way. Two animations on one element — the
   wrapper's translate carries it across and the emoji's own transform does the arc — so the path curves
   instead of travelling in a straight line. */
.tw-fruit-fly { position: absolute; left: 50%; bottom: 2%; margin-left: -15px; font-size: 30px; pointer-events: none; z-index: 4;
    animation: fruitFly .58s cubic-bezier(.3,.05,.6,1) forwards; will-change: transform, opacity; }
@keyframes fruitFly {
    0%   { transform: translate(var(--from), 34px) scale(.65) rotate(0deg); opacity: 0; }
    12%  { opacity: 1; }
    50%  { transform: translate(calc((var(--from) + var(--to)) / 2), -96px) scale(1.15) rotate(calc(var(--spin) / 2)); opacity: 1; }
    100% { transform: translate(var(--to), -10px) scale(.9) rotate(var(--spin)); opacity: 1; }
}
/* What it leaves behind: squashed, stuck to him, then fading. */
.tw-splat { position: absolute; font-size: 26px; pointer-events: none; z-index: 3; transform: translate(-50%,-50%) scaleY(.52) scaleX(1.28) rotate(8deg);
    filter: saturate(1.25) brightness(.82) drop-shadow(0 1px 1px rgba(0,0,0,.5)); animation: splatIn 2.6s ease-out forwards; }
@keyframes splatIn {
    0%   { opacity: 0; transform: translate(-50%,-50%) scaleY(.9) scaleX(.9) rotate(8deg); }
    10%  { opacity: 1; transform: translate(-50%,-50%) scaleY(.44) scaleX(1.42) rotate(8deg); }
    72%  { opacity: 1; }
    100% { opacity: 0; transform: translate(-50%,-40%) scaleY(.5) scaleX(1.3) rotate(8deg); }
}
/* The charge sheet, nailed up beside him on its own little post. */
.tw-stock-sign { position: absolute; right: 2%; bottom: 4%; width: 118px; padding: 9px 8px 10px; text-align: center;
    background: linear-gradient(176deg, #b9834a, #8d5f31 62%, #7a5029);
    border: 2px solid #4a2f18; border-radius: 4px; transform: rotate(-4deg);
    box-shadow: 0 4px 10px rgba(0,0,0,.55), inset 0 1px 0 rgba(255,224,180,.35); z-index: 5; }
.tw-stock-sign::after { content: ""; position: absolute; left: 50%; top: 100%; width: 9px; height: 26px; margin-left: -4px;
    background: linear-gradient(90deg, #6f4826, #8d5f31 40%, #5c3a1d); border: 2px solid #4a2f18; border-top: none; border-radius: 0 0 2px 2px; }
.tw-stock-sign-title { font-weight: 900; font-size: 0.72rem; line-height: 1.08; letter-spacing: .4px; color: #3a1f0e; text-shadow: 0 1px 0 rgba(255,220,170,.35); }
.tw-stock-sign-body { margin-top: 5px; font-size: 0.6rem; line-height: 1.2; font-style: italic; color: #4a2c15; }
.tw-stock-name { font-weight: 800; font-size: 1.06rem; }
.tw-stock-tally { font-size: 0.78rem; color: #9aa0a6; }
.tw-stockade img:first-of-type { height: 92px; }
.tw-stockade .tw-npc-bubble { background: rgba(120,32,32,0.92); border-color: rgba(255,140,140,0.5); }
.tw-npc-btn img { height: 86px; width: auto; filter: drop-shadow(0 6px 8px rgba(0,0,0,0.55)); }

/* ── THE GOURDFATHER ────────────────────────────────────────────────────────────────────────────────────
   Twice the width of an ordinary NPC. He is a pumpkin the size of a cart and the whole joke is the scale —
   rendered at the same 86px as the blacksmith he reads as a decorative gourd somebody left in the street. */
/* ⚠️ SIZED BY HEIGHT, NOT WIDTH, AND THAT WAS A BUG. The base NPC rule fixes the height at 86 and lets the
   width follow, so overriding only the WIDTH left the height where it was — and there is no object-fit on
   this element, so the Gourdfather rendered as a 170 by 86 oval, squashed to half his height. Overriding the
   height and letting the width follow is the only way round that keeps him round. */
.gf-npc img { height: 150px !important; width: auto !important; max-width: none !important; }
/* His bubble is wider and sits higher, because his lines are longer than anyone else's and his head is in
   the way of where a normal bubble would go. */
.gf-bubble { max-width: 230px; margin-bottom: 9px;
    background: linear-gradient(180deg, #fff6e2, #ffd9a0); color: #2a1403; font-weight: 800; }
.tw-npc-btn:hover img { filter: drop-shadow(0 0 8px rgba(255,215,110,0.8)); }
.tw-npc-bubble { max-width: 155px; font-size: 10px; font-weight: 800; line-height: 1.2; text-align: center; color: #241206; background: linear-gradient(180deg,#fff,#ffe9b0); border-radius: 9px; padding: 4px 9px; margin-bottom: 5px; box-shadow: 0 2px 6px rgba(0,0,0,0.45); }
.tw-merchant-flash { text-align: center; font-weight: 800; color: #ffe0b0; background: rgba(255,215,110,0.12); border: 1px solid rgba(255,215,110,0.35); border-radius: 10px; padding: 8px 12px; margin-bottom: 10px; }
.tw-wares { display: grid; grid-template-columns: repeat(3, 1fr); gap: 9px; }
.tw-ware { display: flex; flex-direction: column; align-items: center; gap: 3px; padding: 12px 6px; border-radius: 14px; border: 1px solid rgba(255,215,110,0.3); background: rgba(255,255,255,0.05); color: #f2ead9; cursor: pointer; }
.tw-ware:hover:not(:disabled) { border-color: rgba(255,215,110,0.6); }
.tw-ware:disabled { opacity: .45; cursor: default; }
.tw-ware-emoji { font-size: 30px; line-height: 1; }
.tw-ware-label { font-size: 0.74rem; font-weight: 800; text-align: center; }
.tw-ware-price { font-size: 0.72rem; color: #ffd75e; font-weight: 800; }
.tw-ware-img { width: 46px; height: 46px; object-fit: contain; filter: drop-shadow(0 2px 3px rgba(0,0,0,0.5)); }
.tw-gamble { display: flex; align-items: center; gap: 11px; width: 100%; margin-top: 10px; padding: 12px 14px; border-radius: 14px; border: 1px solid rgba(190,120,255,0.5); background: linear-gradient(180deg, rgba(120,70,190,0.22), rgba(70,40,120,0.22)); color: #f2ead9; cursor: pointer; text-align: left; }
.tw-gamble:disabled { opacity: .5; cursor: default; }
.tw-gamble-ico { font-size: 26px; flex: 0 0 auto; }
.tw-gamble-body { flex: 1 1 auto; min-width: 0; display: flex; flex-direction: column; }
.tw-gamble-title { font-weight: 900; font-size: 0.92rem; color: #e9d5ff; }
.tw-gamble-sub { font-size: 0.72rem; color: #c3aee0; }
.tw-gamble-price { flex: 0 0 auto; font-size: 0.82rem; color: #ffd75e; font-weight: 900; white-space: nowrap; }
.tw-live-toggle { display: flex; flex-direction: column; gap: 2px; align-items: flex-start; width: 100%; text-align: left; padding: 10px 12px; border-radius: 12px; border: 1px solid rgba(255,255,255,0.12); background: rgba(255,255,255,0.04); color: #f2ead9; font-weight: 800; font-size: 0.85rem; cursor: pointer; }
.tw-live-toggle.is-on { border-color: rgba(143,227,154,0.5); background: rgba(143,227,154,0.1); }
.tw-live-toggle .muted { font-size: 0.72rem; font-weight: 600; }
.tw-depth-preview { display: flex; align-items: center; justify-content: space-between; gap: 8px; padding: 8px 12px; margin-bottom: 8px; border-radius: 12px; border: 1px solid rgba(255,255,255,0.12); background: rgba(255,255,255,0.04); font-size: 0.8rem; font-weight: 700; color: #f2ead9; }
.tw-depth-preview b { color: #ffd75e; }
.tw-depth-steps { display: flex; gap: 6px; flex: 0 0 auto; }
.tw-depth-steps button { min-width: 32px; padding: 5px 8px; border-radius: 9px; border: 1px solid rgba(255,255,255,0.15); background: rgba(255,255,255,0.06); color: #f2ead9; font-weight: 800; cursor: pointer; }
.tw-unlockables { margin-top: 10px; padding-top: 10px; border-top: 1px dashed rgba(255,255,255,0.12); }
.tw-unlockables-title { font-size: 0.74rem; font-weight: 800; letter-spacing: 0.03em; color: #cbb9e0; margin-bottom: 8px; }
.tw-unlockable { display: flex; align-items: center; gap: 10px; padding: 8px 10px; border-radius: 12px; background: rgba(255,255,255,0.04); border: 1px solid rgba(255,255,255,0.08); margin-bottom: 6px; }
.tw-unlockable-art { width: 42px; height: 42px; object-fit: contain; flex: 0 0 auto; filter: drop-shadow(0 2px 3px rgba(0,0,0,0.5)); }
.tw-unlockable-emoji { font-size: 30px; flex: 0 0 auto; width: 42px; text-align: center; }
.tw-unlockable-body { flex: 1 1 auto; min-width: 0; }
.tw-unlockable-name { font-weight: 800; font-size: 0.86rem; color: #f2ead9; display: flex; align-items: center; gap: 6px; flex-wrap: wrap; }
.tw-unlockable-tag { font-size: 0.6rem; font-weight: 900; letter-spacing: 0.04em; padding: 1px 6px; border-radius: 999px; background: rgba(255,255,255,0.12); color: #cbb9e0; }
.tw-unlockable-tag.is-on { background: rgba(143,227,154,0.18); color: #8fe39a; }
.tw-unlockable-tag.is-warn { background: rgba(224,112,74,0.18); color: #ffb59a; }
.tw-unlockable-btn { flex: 0 0 auto; padding: 7px 12px; border-radius: 10px; border: 1px solid rgba(255,215,110,0.4); background: rgba(255,215,110,0.12); color: #ffe0b0; font-weight: 800; font-size: 0.76rem; cursor: pointer; }
.tw-unlockable-btn.is-on { color: #2a1a06; background: linear-gradient(180deg,#ffe488,#f3b23a); border-color: transparent; }
.tw-unlockable-live { flex: 0 0 auto; font-size: 0.7rem; font-weight: 800; color: #8fe39a; }
.tw-npc-alert { position: absolute; top: 0; right: 6px; z-index: 2; min-width: 18px; height: 18px; padding: 0 5px; border-radius: 999px; background: #e0433f; color: #fff; font-size: 11px; font-weight: 900; display: grid; place-items: center; box-shadow: 0 1px 4px rgba(0,0,0,0.5); }
/* Quest marker floating over the Quest-Giver's head — gold "!" = bounties available, green "?" = reward ready. */
.tw-quest-marker { position: absolute; top: -22px; left: 50%; z-index: 3; width: 22px; height: 22px; border-radius: 50%; display: grid; place-items: center; font-weight: 900; font-size: 16px; line-height: 1; color: #3a2a06; background: linear-gradient(180deg,#ffe27a,#f3b23a); border: 1.5px solid #fff3c4; box-shadow: 0 2px 6px rgba(0,0,0,0.5); pointer-events: none; animation: twQuestBob 1.5s ease-in-out infinite; }
.tw-quest-marker.is-ready { color: #06311f; background: linear-gradient(180deg,#8fe39a,#3ec06a); border-color: #d6ffe0; }
@keyframes twQuestBob { 0%,100% { transform: translate(-50%, 0); } 50% { transform: translate(-50%, -6px); } }
.tw-quests { display: flex; flex-direction: column; gap: 10px; }
.tw-quest { display: flex; gap: 10px; align-items: center; padding: 10px; border-radius: 12px; background: rgba(255,255,255,0.04); border: 1px solid rgba(255,255,255,0.08); }
.tw-quest.is-claimed { opacity: 0.6; }
/* ── THE QUEST GIVER HAS SOMETHING ────────────────────────────────────────────────────────────
   A lit ring on the NPC rather than an exclamation mark over him: the classic mark is a glyph, and
   the house rule has no exception for "but everyone does it". The ready state is the louder of the two,
   because turning in is the beat worth crossing a street for. */
.tw-npc-btn.tw-has-quest img { filter: drop-shadow(0 0 10px rgba(255,215,94,0.9)) drop-shadow(0 4px 6px rgba(0,0,0,0.5)); }
.tw-npc-btn.tw-has-quest.is-ready img { filter: drop-shadow(0 0 12px rgba(143,227,154,0.95)) drop-shadow(0 4px 6px rgba(0,0,0,0.5)); animation: twQuestPulse 1.8s ease-in-out infinite; }
@keyframes twQuestPulse { 50% { transform: translateY(-3px); } }

/* ── THE TRACKER ──────────────────────────────────────────────────────────────────────────────
   Top-left under the status pill, fixed to the SCENE rather than the world, so it does not scroll
   away down a street that is 2,900px wide. Tapping it reopens the conversation. */
.tw-track { position: absolute; left: 10px; top: 52px; z-index: 300; width: min(260px, 62%);
    display: flex; flex-direction: column; gap: 4px; text-align: left; cursor: pointer;
    padding: 8px 10px; border-radius: 12px; border: 1px solid rgba(255,215,110,0.3);
    background: rgba(10,8,14,0.82); backdrop-filter: blur(2px); box-shadow: 0 6px 18px rgba(0,0,0,0.5); }
.tw-track.is-ready { border-color: rgba(143,227,154,0.6); }
.tw-track-top { display: flex; align-items: baseline; gap: 8px; }
.tw-track-top b { font-size: 0.8rem; color: #f3ecda; }
.tw-track-top i { margin-left: auto; font-style: normal; font-size: 0.72rem; font-weight: 800; color: #ffd75e; }
.tw-track.is-ready .tw-track-top i { color: #8fe39a; }
.tw-track-bar { display: block; height: 6px; border-radius: 999px; background: rgba(255,255,255,0.12); overflow: hidden; }
.tw-track-bar span { display: block; height: 100%; border-radius: 999px; transition: width .6s cubic-bezier(.2,.9,.3,1);
    background: linear-gradient(90deg,#ffd75e,#f3b23a); }
.tw-track.is-ready .tw-track-bar span { background: linear-gradient(90deg,#8fe39a,#5fbf74); }
.tw-track-foot { font-size: 0.7rem; color: #a99f88; line-height: 1.3; }
.tw-quest-coin { width: 15px; height: 15px; object-fit: contain; vertical-align: -2px; margin-right: 4px; }
.tw-quest-tag.is-done { display: grid; place-items: center; font-size: 22px; color: #8fe39a; }
.tw-quest-body { flex: 1 1 auto; min-width: 0; }
.tw-quest-top { display: flex; align-items: center; gap: 8px; }
.tw-quest-top strong { font-size: 0.9rem; color: #f2ead9; }
.tw-quest-reward { margin-left: auto; font-size: 0.78rem; font-weight: 800; color: #ffd75e; }
.tw-quest-bar { height: 7px; border-radius: 999px; background: rgba(255,255,255,0.1); overflow: hidden; margin: 5px 0 2px; }
.tw-quest-bar span { display: block; height: 100%; background: linear-gradient(90deg,#ffd75e,#f3b23a); border-radius: 999px; transition: width .3s ease; }
.tw-quest-prog { font-size: 0.72rem; }
.tw-quest-claim { flex: 0 0 auto; padding: 8px 14px; border-radius: 10px; border: none; cursor: pointer; font-weight: 800; font-size: 0.82rem; color: #2a1a06; background: linear-gradient(180deg,#ffe488,#f3b23a); }
.tw-quest-claim:disabled { opacity: .5; cursor: default; }
.tw-quest-tag.is-done { font-size: 20px; flex: 0 0 auto; }

/* Tap-a-player menu + Town Hall panel */
.tw-menu-panel { max-width: 360px; }
.tw-menu-actions { display: flex; flex-direction: column; gap: 8px; }
.tw-menu-btn { display: block; text-align: left; text-decoration: none; padding: 11px 14px; border-radius: 12px; border: 1px solid rgba(255,255,255,0.1); background: rgba(255,255,255,0.05); color: #f2ead9; font-weight: 700; font-size: 0.9rem; cursor: pointer; }
.tw-menu-btn:hover { border-color: rgba(255,215,110,0.5); }
.tw-board-section { margin-top: 12px; border-top: 1px solid rgba(255,255,255,0.08); padding-top: 12px; }
.tw-board-section:first-of-type { border-top: none; padding-top: 0; }
.tw-board-title { font-size: 0.8rem; font-weight: 800; letter-spacing: 0.04em; text-transform: uppercase; color: #9fb0c0; margin-bottom: 8px; }
.tw-board-grid { display: grid; grid-template-columns: repeat(3, 1fr); gap: 8px; }
.tw-board-tile { display: flex; flex-direction: column; align-items: center; gap: 3px; padding: 12px 4px; border-radius: 12px; text-decoration: none; background: rgba(255,255,255,0.05); border: 1px solid rgba(255,255,255,0.09); color: #eef2f7; font-size: 0.75rem; font-weight: 700; }
.tw-board-tile span { font-size: 22px; }
.tw-board-tile:hover { border-color: rgba(255,215,110,0.5); }
.tw-fund-bar { height: 12px; border-radius: 999px; background: rgba(255,255,255,0.08); overflow: hidden; }
.tw-fund-bar span { display: block; height: 100%; background: linear-gradient(90deg,#ffd75e,#f3b23a); border-radius: 999px; transition: width .4s ease; }
.tw-fund-btns { display: flex; gap: 8px; margin: 8px 0; }
.tw-fund-btns button { flex: 1 1 auto; padding: 9px 4px; border-radius: 10px; border: none; background: linear-gradient(180deg,#ffd75e,#f3b23a); color: #1c130a; font-weight: 800; font-size: 0.85rem; cursor: pointer; }
.tw-fund-btns button:disabled { opacity: .5; cursor: default; }
.tw-fund-cta { margin-top: 2px; }
.tw-board-gold { float: right; color: #ffd75e; font-weight: 900; letter-spacing: 0; text-transform: none; }
.tw-town-perks { display: flex; flex-wrap: wrap; align-items: center; gap: 8px; margin: 0 0 12px; font-size: 0.8rem; font-weight: 800; color: #ffe488; }
.tw-town-perks .muted { font-weight: 600; font-size: 0.72rem; }
.tw-proj-group { margin-bottom: 14px; }
.tw-proj-cat { font-size: 0.72rem; font-weight: 800; letter-spacing: 0.04em; text-transform: uppercase; color: #8b7fb0; margin: 0 2px 6px; }
.tw-proj { padding: 10px 12px; border-radius: 12px; background: rgba(255,255,255,0.04); border: 1px solid rgba(255,255,255,0.08); margin-bottom: 8px; }
.tw-proj.is-maxed { border-color: rgba(143,227,154,0.35); background: rgba(143,227,154,0.07); }
.tw-proj-head { display: flex; align-items: center; gap: 8px; }
.tw-proj-emoji { font-size: 20px; flex: 0 0 auto; }
.tw-proj-name { font-weight: 800; font-size: 0.9rem; color: #f2ead9; flex: 1 1 auto; min-width: 0; }
.tw-proj-lvl { flex: 0 0 auto; font-size: 0.72rem; font-weight: 900; color: #ffd75e; letter-spacing: 0.03em; }
.tw-proj.is-maxed .tw-proj-lvl { color: #8fe39a; }
.tw-proj-desc { font-size: 0.78rem; color: #c7bcd8; margin: 5px 2px 6px; line-height: 1.35; }
.tw-proj-perk { font-size: 0.74rem; font-weight: 700; color: #8fe39a; margin: 0 2px 6px; }
.tw-proj-cost { font-size: 0.72rem; color: #cbb9e0; margin: 6px 2px 0; }

/* Raid: tap each foe directly — it has its own HP bar, pops damage numbers, and dies when emptied */
.tw-enemy { position: absolute; transform: translate(-50%, -100%); background: none; border: none; padding: 0; cursor: pointer; animation: twEnemyRoam 3.4s ease-in-out infinite; }
.tw-enemy img { height: 76px; width: auto; filter: drop-shadow(0 5px 7px rgba(0,0,0,0.55)); transition: filter .08s; }
.tw-enemy-emoji { font-size: 48px; filter: drop-shadow(0 4px 6px rgba(0,0,0,0.5)); }
/* ── THE NAME SITS UNDER THE FOE, NOT THROUGH IT ─────────────────────────────────────────────────────────
   .tw-enemy-tag had NO rule at all — only an inline background — so it laid out in normal flow inside the
   button and the sprite drew straight over it. Photographed at 375x667 the chieftain read "GOBLI[skull]EFTAIN".
   Worst on the big ones, because scale() grows the art without moving anything around it: the chieftain is
   1.55 and an Elite 1.25, which are exactly the foes whose names are worth reading.
   Pinned below the sprite's feet, centred, and above it in z so nothing can cover it again. */
.tw-enemy-tag { position: absolute; top: 100%; left: 50%; transform: translateX(-50%); margin-top: 3px;
    padding: 1px 7px 2px; border-radius: 999px; font-size: 9px; font-weight: 900; letter-spacing: .06em;
    text-transform: uppercase; white-space: nowrap; pointer-events: none; z-index: 4;
    box-shadow: 0 2px 6px rgba(0,0,0,0.55); }
.tw-enemy:active img, .tw-enemy:active .tw-enemy-emoji { filter: drop-shadow(0 0 10px rgba(255,120,80,0.95)) brightness(1.4); }
.tw-enemy.is-cd { cursor: default; }
.tw-enemy.is-cd img { filter: drop-shadow(0 5px 7px rgba(0,0,0,0.55)) grayscale(0.35) brightness(0.8); }
.tw-enemy.is-dying { animation: twEnemyDie .45s ease-out forwards; pointer-events: none; }
@keyframes twEnemyDie { 0% { transform: translate(-50%,-100%) scale(1) rotate(0); opacity: 1; } 100% { transform: translate(-50%,-70%) scale(.3) rotate(28deg); opacity: 0; } }
/* Roam: a flat side-to-side drift only — NO vertical bob, NO squish/scale. Each foe's own delay/duration/--sway
   (set inline per enemy) makes them wander independently rather than in lockstep. */
@keyframes twEnemyRoam { 0%,100% { transform: translate(calc(-50% - var(--sway, 10px)), -100%); } 50% { transform: translate(calc(-50% + var(--sway, 10px)), -100%); } }
.tw-enemy-hp { position: absolute; top: -10px; left: 50%; transform: translateX(-50%); width: 52px; height: 6px; border-radius: 999px; background: rgba(0,0,0,0.55); border: 1px solid rgba(0,0,0,0.4); overflow: hidden; }
.tw-enemy-hp span { display: block; height: 100%; background: linear-gradient(90deg,#e0433f,#ff7a3c); transition: width .12s ease; }
.tw-dmg { position: absolute; top: -6px; left: 50%; font-weight: 900; font-size: 16px; color: #fff; text-shadow: 0 2px 3px rgba(0,0,0,0.8); pointer-events: none; animation: twDmg .75s ease-out forwards; white-space: nowrap; }
.tw-dmg.is-crit { font-size: 22px; color: #ffe27a; }
.tw-dmg.is-proc { color: #ff9a5a; }
@keyframes twDmg { 0% { transform: translate(-50%, 0) scale(.6); opacity: 0; } 20% { transform: translate(-50%, -10px) scale(1.15); opacity: 1; } 100% { transform: translate(-50%, -40px) scale(.9); opacity: 0; } }
/* Corner HUD */
.tw-raid-hud { position: absolute; top: 8px; left: 8px; z-index: 500; pointer-events: none; background: rgba(20,10,14,0.86); border: 1px solid rgba(224,67,63,0.55); border-radius: 12px; padding: 6px 11px; box-shadow: 0 4px 16px rgba(0,0,0,0.5); }
.tw-raid-hud-title { font-size: 0.78rem; font-weight: 900; color: #ffd0c8; }
.tw-raid-hud-stats { display: flex; gap: 10px; margin-top: 3px; font-size: 0.74rem; font-weight: 800; color: #ffe0b0; }
.tw-raid-tip { position: absolute; bottom: 10px; left: 50%; transform: translateX(-50%); z-index: 500; pointer-events: none; font-size: 0.72rem; font-weight: 700; color: #ffe0b0; background: rgba(20,14,30,0.78); padding: 4px 12px; border-radius: 999px; white-space: nowrap; }
/* Weapon-skill proc callout */
.tw-proc { position: absolute; top: 34%; left: 50%; transform: translateX(-50%); z-index: 510; pointer-events: none; font-weight: 900; font-size: 1.35rem; color: var(--pc,#ffb347); text-shadow: 0 2px 6px rgba(0,0,0,0.9), 0 0 18px var(--pc,#ffb347); animation: twProc 1.5s ease-out forwards; white-space: nowrap; }
.tw-proc-emoji { font-size: 1.5rem; }
@keyframes twProc { 0% { transform: translateX(-50%) scale(.5) rotate(-8deg); opacity: 0; } 18% { transform: translateX(-50%) scale(1.2) rotate(3deg); opacity: 1; } 70% { transform: translateX(-50%) scale(1) rotate(0); opacity: 1; } 100% { transform: translate(-50%, -30px) scale(1); opacity: 0; } }
.tw-owner-spawn { display: flex; gap: 6px; align-items: center; flex-wrap: wrap; margin-top: 4px; padding-top: 8px; border-top: 1px dashed rgba(255,255,255,0.12); }
.tw-owner-spawn .muted { font-size: 0.72rem; }
.tw-owner-spawn button { flex: 0 0 auto; padding: 5px 10px; border-radius: 8px; border: 1px solid rgba(224,67,63,0.4); background: rgba(224,67,63,0.12); color: #ffcabf; font-size: 0.76rem; font-weight: 700; cursor: pointer; }

/* Merchant wares — discount badge, struck list price, per-day stock */
.tw-ware { position: relative; }
.tw-ware-deal { position: absolute; top: 6px; right: 6px; font-size: 0.58rem; font-weight: 900; color: #10240f; background: linear-gradient(180deg,#8fe39a,#4ec06a); border-radius: 6px; padding: 1px 5px; box-shadow: 0 1px 3px rgba(0,0,0,0.4); }
.tw-ware-price { display: flex; flex-direction: column; align-items: center; line-height: 1.15; }
.tw-ware-orig { font-size: 0.62rem; color: #9a8fb0; text-decoration: line-through; font-weight: 700; }
.tw-ware-left { font-size: 0.62rem; color: #8fe39a; font-weight: 800; margin-top: 1px; }
.tw-ware-left.is-out { color: #e69a9a; }
.tw-ware.is-soldout { opacity: 0.5; }

/* Town Hall — online hero cards (real hero sprites) */
.tw-heroes { display: grid; grid-template-columns: repeat(auto-fill, minmax(86px, 1fr)); gap: 10px; }
.tw-hero { display: flex; flex-direction: column; align-items: center; gap: 3px; padding: 8px 4px; border-radius: 14px; border: 1px solid rgba(255,255,255,0.09); background: rgba(255,255,255,0.04); cursor: pointer; font: inherit; }
.tw-hero:not(.is-you):hover { border-color: rgba(255,215,110,0.5); }
.tw-hero.is-friend { border-color: rgba(120,200,255,0.5); background: rgba(120,200,255,0.08); }
.tw-hero.is-you { border-color: rgba(255,215,110,0.5); background: rgba(255,215,110,0.08); cursor: default; }
.tw-hero-card { width: 66px; height: 66px; display: grid; place-items: center; border-radius: 12px; overflow: hidden; background: radial-gradient(120% 120% at 50% 18%, rgba(96,74,150,0.5), rgba(20,14,34,0.65)); }
.tw-hero-card img { width: 60px; height: 60px; object-fit: contain; filter: drop-shadow(0 3px 5px rgba(0,0,0,0.55)); }
.tw-hero-fallback { font-size: 34px; }
.tw-hero-name { font-size: 0.72rem; font-weight: 800; color: #f2ead9; max-width: 86px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.tw-hero.is-you .tw-hero-name { color: #ffe488; }
.tw-hero-status { font-size: 0.62rem; color: #c3aee0; line-height: 1.2; max-width: 86px; }
.tw-proj-sprite { width: 30px; height: 30px; object-fit: contain; flex: 0 0 auto; filter: drop-shadow(0 2px 3px rgba(0,0,0,0.5)); }

/* ── High-roller gear reveal (suspense → rarity burst) ── */
.tw-reveal { position: fixed; inset: 0; z-index: 600; display: grid; place-items: center; padding: 20px; cursor: pointer;
    background: radial-gradient(120% 120% at 50% 40%, rgba(24,12,44,0.72), rgba(4,2,10,0.93)); backdrop-filter: blur(4px); animation: twRevealIn .2s ease both; }
@keyframes twRevealIn { from { opacity: 0; } to { opacity: 1; } }
.tw-reveal-roll { display: flex; flex-direction: column; align-items: center; gap: 14px; }
.tw-reveal-dice { width: 128px; height: 128px; object-fit: contain; filter: drop-shadow(0 10px 22px rgba(0,0,0,0.6)); animation: twDiceTumble .72s cubic-bezier(.5,.1,.5,.9) infinite; }
.tw-reveal-dice-emoji { font-size: 108px; line-height: 1; }
@keyframes twDiceTumble { 0% { transform: rotate(-18deg) translateY(0) scale(1); } 25% { transform: rotate(45deg) translateY(-24px) scale(1.07); } 50% { transform: rotate(180deg) translateY(0) scale(1); } 75% { transform: rotate(305deg) translateY(-15px) scale(1.04); } 100% { transform: rotate(342deg) translateY(0) scale(1); } }
.tw-reveal-rolltext { font-weight: 900; font-size: 1.06rem; color: #ffe0b0; letter-spacing: .02em; }
.tw-reveal-dots span { animation: twType 1.2s infinite; }
.tw-reveal-dots span:nth-child(2) { animation-delay: .2s; }
.tw-reveal-dots span:nth-child(3) { animation-delay: .4s; }
.tw-reveal-card { position: relative; display: flex; flex-direction: column; align-items: center; gap: 5px; width: min(340px, 88vw); padding: 26px 22px 20px; border-radius: 22px; cursor: default; text-align: center;
    background: linear-gradient(180deg, rgba(30,22,50,0.97), rgba(16,11,28,0.98)); border: 1.5px solid var(--rar, #c2c9d4);
    box-shadow: 0 0 0 1px rgba(0,0,0,0.4), 0 20px 60px rgba(0,0,0,0.6), 0 0 60px -10px var(--rar-glow, transparent); animation: twCardPop .5s cubic-bezier(.2,1.3,.4,1) both; }
@keyframes twCardPop { 0% { transform: scale(.72); opacity: 0; } 60% { transform: scale(1.04); } 100% { transform: scale(1); opacity: 1; } }
.tw-reveal-card.is-legendary { animation: twCardPop .5s cubic-bezier(.2,1.3,.4,1) both, twLegendGlow 1.7s ease-in-out .5s infinite; }
@keyframes twLegendGlow { 0%,100% { box-shadow: 0 0 0 1px rgba(0,0,0,0.4), 0 20px 60px rgba(0,0,0,0.6), 0 0 50px -12px var(--rar-glow); } 50% { box-shadow: 0 0 0 1px rgba(0,0,0,0.4), 0 20px 60px rgba(0,0,0,0.6), 0 0 95px -4px var(--rar-glow); } }
.tw-reveal-burst { position: absolute; top: 44%; left: 50%; width: 260px; height: 260px; margin: -130px 0 0 -130px; border-radius: 50%; pointer-events: none; z-index: 0;
    background: radial-gradient(circle, var(--rar-glow) 0%, transparent 62%); opacity: 0; animation: twBurst .85s ease-out .05s both; }
.tw-reveal-burst.is-big { width: 340px; height: 340px; margin: -170px 0 0 -170px; }
@keyframes twBurst { 0% { transform: scale(.2); opacity: 0; } 30% { opacity: .95; } 100% { transform: scale(1.28); opacity: 0; } }
.tw-reveal-sparks { position: absolute; top: 42%; left: 50%; width: 0; height: 0; z-index: 1; pointer-events: none; }
.tw-reveal-sparks span { position: absolute; width: 7px; height: 7px; margin: -3.5px; border-radius: 50%; background: var(--rar, #fff); box-shadow: 0 0 8px var(--rar-glow); transform: rotate(var(--a)) translateY(0); animation: twSpark .85s ease-out var(--dly, 0s) both; }
@keyframes twSpark { 0% { transform: rotate(var(--a)) translateY(0) scale(1); opacity: 0; } 15% { opacity: 1; } 100% { transform: rotate(var(--a)) translateY(-125px) scale(.2); opacity: 0; } }
.tw-reveal-rarity { position: relative; z-index: 2; font-weight: 900; font-size: .82rem; letter-spacing: .1em; text-transform: uppercase; color: var(--rar, #c2c9d4); }
.tw-reveal-stars { letter-spacing: 1px; }
.tw-reveal-itemwrap { position: relative; z-index: 2; display: grid; place-items: center; width: 150px; height: 150px; margin: 4px 0; }
.tw-reveal-item { max-width: 150px; max-height: 150px; object-fit: contain; filter: drop-shadow(0 6px 14px rgba(0,0,0,0.6)) drop-shadow(0 0 16px var(--rar-glow)); animation: twItemPop .6s cubic-bezier(.2,1.4,.4,1) .12s both, twItemFloat 3s ease-in-out .82s infinite; }
.tw-reveal-item-emoji { font-size: 96px; line-height: 1; }
@keyframes twItemPop { 0% { transform: scale(0) rotate(-28deg); opacity: 0; } 100% { transform: scale(1) rotate(0); opacity: 1; } }
@keyframes twItemFloat { 0%,100% { transform: translateY(0); } 50% { transform: translateY(-7px); } }
.tw-reveal-name { position: relative; z-index: 2; font-weight: 900; font-size: 1.12rem; color: #fff; text-wrap: balance; }
.tw-reveal-slot { position: relative; z-index: 2; font-size: .8rem; color: #c7bcd8; text-transform: capitalize; }
.tw-reveal-stats { position: relative; z-index: 2; display: flex; flex-direction: column; gap: 6px; align-items: center; margin-top: 10px; width: 100%; max-width: 320px; }
.tw-reveal-chips { display: flex; flex-wrap: wrap; gap: 5px; justify-content: center; }
.tw-reveal-chip { font-size: .72rem; font-weight: 800; color: #f2ead9; background: rgba(255,255,255,0.08); border: 1px solid rgba(255,255,255,0.16); border-radius: 999px; padding: 3px 9px; }
.tw-reveal-chip.is-own { color: #ffd08a; background: rgba(255,176,71,0.14); border-color: rgba(255,176,71,0.42); }
.tw-reveal-els { display: flex; flex-wrap: wrap; gap: 5px; justify-content: center; }
.tw-reveal-el { font-size: .68rem; font-weight: 900; border: 1px solid; border-radius: 999px; padding: 2px 8px; background: rgba(0,0,0,0.25); }
.tw-reveal-sig { font-size: .72rem; font-weight: 800; color: #e0c8ff; text-align: center; line-height: 1.3; text-wrap: balance; }
.tw-reveal-aff { font-size: .7rem; font-weight: 700; color: #bfe6c9; text-align: center; }
.tw-reveal-btn { position: relative; z-index: 2; margin-top: 12px; padding: 11px 26px; border-radius: 999px; border: none; cursor: pointer; font-weight: 900; font-size: .95rem; color: #1c130a; background: linear-gradient(180deg,#ffe488,#f3b23a); box-shadow: 0 5px 0 #b57f22; }
.tw-reveal-btn:active { transform: translateY(2px); box-shadow: 0 3px 0 #b57f22; }

/* ── Town Development level-up celebration ── */
.tw-levelup { position: fixed; inset: 0; z-index: 620; display: grid; place-items: center; padding: 20px; cursor: pointer; overflow: hidden; background: radial-gradient(120% 120% at 50% 40%, rgba(24,16,44,0.55), rgba(4,2,10,0.8)); animation: twRevealIn .2s ease both; }
.tw-levelup-confetti { position: absolute; inset: 0; pointer-events: none; }
.tw-levelup-confetti span { position: absolute; top: -14px; width: 9px; height: 14px; border-radius: 2px; background: hsl(var(--h,45), 90%, 58%); opacity: 0; animation: twConfetti linear infinite; }
@keyframes twConfetti { 0% { transform: translateY(-10px) rotate(0deg); opacity: 0; } 12% { opacity: 1; } 100% { transform: translateY(88vh) rotate(540deg); opacity: .9; } }
.tw-levelup-card { position: relative; z-index: 2; display: flex; flex-direction: column; align-items: center; gap: 8px; width: min(340px, 88vw); padding: 24px 22px 20px; border-radius: 20px; cursor: default; text-align: center;
    background: linear-gradient(180deg, rgba(38,28,60,0.98), rgba(18,12,30,0.99)); border: 1.5px solid rgba(255,215,110,0.7); box-shadow: 0 0 0 1px rgba(0,0,0,0.4), 0 20px 60px rgba(0,0,0,0.6), 0 0 60px -10px rgba(255,215,110,0.7);
    animation: twCardPop .5s cubic-bezier(.2,1.3,.4,1) both; }
.tw-levelup-badge { font-weight: 900; font-size: .82rem; letter-spacing: .1em; color: #2a1a06; background: linear-gradient(180deg,#ffe488,#f3b23a); border-radius: 999px; padding: 5px 14px; box-shadow: 0 2px 8px rgba(0,0,0,0.4); }
.tw-levelup-name { font-weight: 900; font-size: 1.28rem; color: #fff; text-wrap: balance; }
.tw-levelup-name span { color: #ffd75e; }
.tw-levelup-perk { font-size: .9rem; font-weight: 800; color: #8fe39a; line-height: 1.35; }
.tw-levelup-perk .muted { display: block; font-weight: 600; font-size: .76rem; color: #b7ad9a; margin-top: 2px; }
.tw-levelup-btn { margin-top: 10px; padding: 11px 28px; border-radius: 999px; border: none; cursor: pointer; font-weight: 900; font-size: .95rem; color: #1c130a; background: linear-gradient(180deg,#ffe488,#f3b23a); box-shadow: 0 5px 0 #b57f22; }
.tw-levelup-btn:active { transform: translateY(2px); box-shadow: 0 3px 0 #b57f22; }

/* ══ ALL HALLOWS' IN THE PLAZA ══════════════════════════════════════════════════════════════════════════════
   A seasonal dressing that only the member holding the flag can see. Everything is drawn INSIDE .tw-scene,
   which already clips (overflow: hidden), so nothing here can escape into the page.

   The z-order it slots into, which is the whole trick:
       0    far sky, the halloween sky, depth bands, mid rooftops   -- the moon lives here, behind the roofs
       1    cobbles                                                 -- props sit at 50, on top of them
       90   foreground wall
       91   the night tint       -- over the town, so the buildings and the people in the street go dark too
       95   the fog              -- over the tint, so it catches the light rather than sitting under it
       200+ every piece of UI    -- untouched, and both layers are pointer-events: none regardless
   ═══════════════════════════════════════════════════════════════════════════════════════════════════════ */

/* The flag itself, in the header row. Lit when it is flying. */
.tw-hwflag.is-on { color: #ffcf8a; border-color: rgba(255,140,40,0.75);
    background: linear-gradient(180deg, rgba(88,32,8,0.95), rgba(48,16,6,0.95)); box-shadow: 0 0 14px rgba(255,130,30,0.35); }
.tw-hwflag-moon { display: inline-block; width: 11px; height: 11px; border-radius: 50%; margin-right: 6px;
    vertical-align: -1px; background: #cfd6e6; box-shadow: inset -3px -1px 0 rgba(0,0,0,0.28); }
.tw-hwflag.is-on .tw-hwflag-moon { background: #ffe9b0; box-shadow: inset -3px -1px 0 rgba(120,60,0,0.3), 0 0 8px rgba(255,200,90,0.9); }

/* ── the sky ──────────────────────────────────────────────────────────────────────────────────────────── */
.hw-sky { position: absolute; inset: 0; z-index: 0; overflow: hidden; pointer-events: none;
    background: linear-gradient(180deg, #05040f 0%, #0d0a22 34%, #1b1038 60%, #2c1540 78%, rgba(58,26,58,0) 100%); }
/* Stars, as three offset dot grids at different sizes so they do not read as a lattice. */
.hw-stars { position: absolute; inset: 0; opacity: 0.85;
    background-image:
        radial-gradient(1.4px 1.4px at 12% 18%, #fff 50%, transparent 52%),
        radial-gradient(1.2px 1.2px at 63% 9%, #e8e4ff 50%, transparent 52%),
        radial-gradient(1.6px 1.6px at 81% 26%, #fff 50%, transparent 52%),
        radial-gradient(1px 1px at 33% 31%, #cfd6ff 50%, transparent 52%),
        radial-gradient(1.3px 1.3px at 47% 14%, #fff 50%, transparent 52%),
        radial-gradient(1px 1px at 91% 12%, #d8d2ff 50%, transparent 52%),
        radial-gradient(1.1px 1.1px at 24% 7%, #fff 50%, transparent 52%),
        radial-gradient(1.5px 1.5px at 72% 35%, #fff 50%, transparent 52%);
    animation: hwTwinkle 4.5s ease-in-out infinite; }
@keyframes hwTwinkle { 0%, 100% { opacity: 0.85; } 50% { opacity: 0.55; } }

.hw-moon { position: absolute; right: 7%; top: 5%; height: 34%; width: auto; will-change: transform;
    filter: drop-shadow(0 0 26px rgba(206,224,255,0.55)) drop-shadow(0 0 70px rgba(150,180,255,0.3)); }

/* Witches and bats FLY: their motion is their own, not the camera's, so they are not parallaxed.
   The left offset is animated rather than transform because the distance has to be a share of the SCENE, and a
   percentage inside translateX() would resolve against the sprite's own width instead. Five elements moving
   is nothing, and getting the travel right matters more than saving a layout pass on each of them. */
.hw-witch, .hw-bat { position: absolute; width: auto; pointer-events: none;
    filter: brightness(0.14) saturate(0.35) drop-shadow(0 0 7px rgba(90,60,140,0.55)); }
.hw-witch-1 { height: 11%; top: 19%; animation: hwCross 34s linear infinite, hwBob 3.4s ease-in-out infinite; }
.hw-witch-2 { height: 8%; top: 9%; animation: hwCross 52s linear infinite 12s, hwBob 4.6s ease-in-out infinite; }
.hw-bat-1 { height: 4.5%; top: 27%; animation: hwCross 19s linear infinite 3s, hwBob 1.1s ease-in-out infinite; }
.hw-bat-2 { height: 3.2%; top: 15%; animation: hwCross 26s linear infinite 9s, hwBob 0.9s ease-in-out infinite; }
.hw-bat-3 { height: 5.5%; top: 34%; animation: hwCross 15s linear infinite 16s, hwBob 1.3s ease-in-out infinite; }
/* Starts and ends fully off the clipped scene, so nothing ever pops into being mid-air. */
@keyframes hwCross { from { left: 106%; } to { left: -18%; } }
@keyframes hwBob { 0%, 100% { margin-top: 0; } 50% { margin-top: -1.6%; } }

/* Dead trees on the horizon, parallaxed slower than the street so they read as standing back from it. */
.hw-trees { position: absolute; left: 0; bottom: 40%; width: 100%; height: 26%; z-index: 0; pointer-events: none; }
.hw-trees img { position: absolute; bottom: 0; width: auto;
    filter: brightness(0.1) saturate(0.3); opacity: 0.92; }

/* ── the street ───────────────────────────────────────────────────────────────────────────────────────── */
/* Props ride INSIDE tw-world, so they are pinned to the town and you walk past them. */
.hw-prop { position: absolute; width: auto; z-index: 50; pointer-events: none; }

/* ── THE POOL OF LIGHT EACH FLAME THROWS ────────────────────────────────────────────────────────────────
   Sits at 45: over the cobbles (1) and under the props (50), so a pumpkin stands IN its own light rather
   than behind it. mix-blend-mode: screen makes it add to the stone instead of painting over it, which is
   the difference between a lamp and a sticker of a lamp -- and it is per-light, never a sheet.
   The ratio is held by aspect-ratio against a height in percent, because a width in percent is measured
   against the STREET and would stretch every pool into a smear on a wide screen. */
/* ⚠️ NO BLEND MODE, AND THAT IS A PERFORMANCE DECISION, NOT A LOOK ONE. These were screen-blended, which is
   the physically right way to add light -- but a blended layer has to READ THE BACKDROP to composite, and
   the backdrop is the thing that moves when you walk. Fifty-odd pools, plus one under every dressed door,
   meant about seventy backdrop reads per frame while the street was sliding, which is where the scroll went
   choppy. On a ground this dark, a warm gradient composited normally is within a hair of the same picture --
   screen only pulls away from normal blending over a BRIGHT backdrop, and there is not one down here. The
   alphas are lifted a little to make up the small difference. */
/* ⚠️ SMALL AND SEPARATE, NOT BIG AND SOFT. Enlarging these (0.62 to 0.95 height, 3.4 to 2.5 ratio) to make
   each one's falloff gentler did the opposite of the intent: fifty-four pools over a 796px window already
   total more than its width, so bigger ones MERGED into one continuous warm wash whose top edge was a
   cleaner line than before -- measured, the step went from -9.7 to -11.0. Discrete puddles with dark stone
   showing between them cannot form a band at all. */
.hw-pool { position: absolute; width: auto; aspect-ratio: 3.4 / 1; z-index: 45; pointer-events: none;
    transform: translate(-50%, -52%); border-radius: 50%;
    animation: hwPool 2.7s ease-in-out infinite; }
.hw-pool.is-pumpkin { background: radial-gradient(closest-side, rgba(255,158,46,0.66), rgba(255,116,22,0.24) 48%, rgba(255,90,10,0) 78%); }
.hw-pool.is-lantern { background: radial-gradient(closest-side, rgba(255,188,74,0.62), rgba(255,146,34,0.22) 48%, rgba(255,120,20,0) 78%); animation-duration: 3.3s; }
.hw-pool.is-candles { background: radial-gradient(closest-side, rgba(255,206,106,0.55), rgba(255,166,56,0.19) 46%, rgba(255,140,30,0) 76%); animation-duration: 1.9s; }
/* The witch's pot burns green, so its light on the stone is green too. */
/* A lamp post is the tallest light in the street, so it throws the widest pool and the steadiest one --
   an oil lantern in a glass case does not gutter the way an open candle does. */
.hw-pool.is-lamppost { background: radial-gradient(closest-side, rgba(255,194,96,0.58), rgba(255,156,50,0.21) 46%, rgba(255,128,26,0) 78%); animation-duration: 5.2s; }
.hw-pool.is-cauldron { background: radial-gradient(closest-side, rgba(136,255,158,0.53), rgba(76,226,116,0.19) 48%, rgba(50,200,90,0) 78%); animation-duration: 2.3s; }
/* Breathes with the flame above it. Scale as well as opacity -- a light that only dims reads as a fading
   image, and one that only swells reads as a pulse; a flame does both, slightly, and never all the way. */
@keyframes hwPool {
    0%, 100% { opacity: 0.88; transform: translate(-50%, -52%) scale(1); }
    50% { opacity: 1; transform: translate(-50%, -52%) scale(1.06); }
}
/* Each light gets a warm pool under it and a flicker. The delays are set per-prop in the markup so sixteen
   flames do not breathe in unison, which is the thing that makes candlelight look like a CSS animation. */
.hw-pumpkin { filter: drop-shadow(0 0 16px rgba(255,132,30,0.75)) drop-shadow(0 6px 10px rgba(0,0,0,0.6));
    animation: hwFlicker 2.7s ease-in-out infinite; }
.hw-lantern { filter: drop-shadow(0 0 18px rgba(255,170,60,0.7)) drop-shadow(0 6px 10px rgba(0,0,0,0.55));
    animation: hwFlicker 3.3s ease-in-out infinite; }
.hw-candles { filter: drop-shadow(0 0 13px rgba(255,190,90,0.7)) drop-shadow(0 4px 8px rgba(0,0,0,0.55));
    animation: hwFlicker 1.9s ease-in-out infinite; }
/* Glassed in and up on a post, so it glows harder and breathes slower than anything at ground level.
   ⚠️ AND IT SITS ABOVE THE FOREGROUND WALL. Props are z-50 and .tw-fg is z-90, which is fine for everything
   else in the dressing because a pumpkin is 7-11% tall and never reaches it. A lamp post is 21-24%: anchored
   with its base at 75% from the top it reaches up to about 47% from the bottom, and .tw-fg spans 37.5% to
   71.5% — so the top of every post, lantern head included, was drawn BEHIND the wall. Luke: "Lantern is cut
   off." The autumn trees already carry 95 for exactly this reason. 92 keeps the posts clear of the wall and
   still under the canopies, which is the right order: a lamp stands in front of the hedge and under a tree. */
.hw-lamppost { z-index: 92;
    filter: drop-shadow(0 0 22px rgba(255,178,70,0.75)) drop-shadow(0 6px 11px rgba(0,0,0,0.6));
    animation: hwFlicker 5.2s ease-in-out infinite; }
.hw-ghost { opacity: 0.72; filter: drop-shadow(0 0 20px rgba(150,220,255,0.6));
    animation: hwDrift 7.5s ease-in-out infinite; }
/* The witch's pot burns green rather than amber, so it reads as the odd light in the street. */
.hw-cauldron { filter: drop-shadow(0 0 17px rgba(120,255,140,0.6)) drop-shadow(0 6px 10px rgba(0,0,0,0.6));
    animation: hwFlicker 2.3s ease-in-out infinite; }
/* ⚠️ THE UNLIT PIECES DO NOT FLICKER AND DO NOT GLOW. A gravestone that pulses is a gravestone with a candle
   inside it. These only catch what the street throws at them, so they get a brightness knock-down and a
   contact shadow and nothing else — which is also what makes the lit pieces read AS lit. */
.hw-grave, .hw-skeleton, .hw-scarecrow, .hw-haybale, .hw-crow {
    filter: brightness(0.62) saturate(0.72) drop-shadow(0 5px 9px rgba(0,0,0,0.6)); }
/* ⚠️ THE TREE SWAYS WITH THE ROTATE PROPERTY, NOT WITH TRANSFORM. Its anchor -- translate(-50%, -100%) -- is written
   inline per prop, and a transform in the stylesheet would REPLACE that anchor rather than add to it, dropping
   the tree half a street sideways. The rotate property is composited separately and leaves the anchor alone.
   Origin is the FOOT of the sprite, because that is where a tree is attached to the ground. */
/* ⚠️ THE TREE SITS BETWEEN THE UNDERGROWTH AND THE BUILDINGS. At the props' default z-index of 50 it was
   behind the foreground band (90) as well, so the trunk was swallowed and only a canopy floated above the
   scenery — the z-order fault Luke spotted. Buildings run 100 + their x, so 95 puts the whole tree in front of
   the undergrowth it is standing in and still behind every door it must never cover. */
.hw-falltree { z-index: 95; transform-origin: 50% 100%; animation: hwTreeSway 9s ease-in-out infinite;
    filter: brightness(0.82) saturate(0.95) drop-shadow(0 8px 14px rgba(0,0,0,0.55)); }
@keyframes hwTreeSway { 0%, 100% { rotate: -0.5deg; } 50% { rotate: 0.5deg; } }
/* The crow sits up off the ground on a post or a roofline, so it gets no contact shadow under it. */
.hw-crow { filter: brightness(0.5) saturate(0.6) drop-shadow(0 0 6px rgba(60,40,90,0.5)); }
@keyframes hwFlicker {
    0%, 100% { opacity: 1; }
    42% { opacity: 0.9; }
    55% { opacity: 1; }
    70% { opacity: 0.84; }
}
@keyframes hwDrift {
    0%, 100% { translate: 0 0; opacity: 0.72; }
    50% { translate: 7% -12%; opacity: 0.45; }
}

/* ── nightfall, WITHOUT a tint sheet over the plaza ───────────────────────────────────────────────────────
   ⚠️ NO SCENE OVERLAY. The house rule is stated at FarmClient.js:1041 and it is about exactly this:
   "Sprite brightness only -- NO scene tint/overlay (overlays wash the whole scene out; time-of-day mood must
   be baked into the artwork itself)." The first pass here did the forbidden thing -- one full-scene panel of
   indigo on mix-blend-mode: multiply -- and it has the failure the rule predicts: multiply drags every pixel
   toward one colour, so a lit tavern window and the mud in front of it compress to the same murk and the
   painting stops having contrast.

   So the darkness is applied to the ARTWORK, layer by layer, with filters. A filter scales what is already
   there instead of covering it: the warm windows stay warm RELATIVE to the stone, the ink contours survive,
   and each band can be darkened by how far away it is supposed to be. Farther is darker and cooler; the
   buildings hold the most light because they are the things with lamps in them.

   The daylight sky is not darkened at all -- it is REPLACED. .hw-sky is the sky when the flag is up, which is
   the "baked into the artwork" half of the rule rather than a sheet laid over noon. */
.tw-scene.is-spooky .tw-far { display: none; }
.tw-scene.is-spooky .tw-depth img { filter: brightness(0.38) saturate(0.5) hue-rotate(-14deg); }
.tw-scene.is-spooky .tw-mid img { filter: brightness(0.44) saturate(0.55) hue-rotate(-12deg); }
.tw-scene.is-spooky .tw-cobble img { filter: brightness(0.5) saturate(0.62) hue-rotate(-8deg); }
.tw-scene.is-spooky .tw-fg img { filter: brightness(0.52) saturate(0.62) hue-rotate(-8deg); }
/* ⚠️ THE WELL IS FOREGROUND, SO IT IS LIT LIKE FOREGROUND. Luke: "The wishing well looks very dark." It sat
   at 0.6 — dimmer than the buildings at 0.66 and far dimmer than the people at 0.86 — because it had been
   grouped with the parallax rows behind it. It is not back there: it stands at z 200, in front of every
   building, a few feet from the camera. The depth rule above this block is the whole reason the street reads
   as having depth, and the well was on the wrong rung of it.
   ⚠️ AND filter REPLACES, IT DOES NOT ADD. The bare brightness here wiped the drop-shadow .tw-centerpiece
   sets, so the landmark lost its contact shadow the moment the lights went out, and the gold "Make a wish!"
   glow on .can-wish was being multiplied down by 0.6 as well — the one thing on it that is supposed to catch
   your eye. The shadow is restated here and the knock-down is gentle enough to leave the glow alone. */
.tw-scene.is-spooky .tw-centerpiece { filter: brightness(0.86) saturate(0.92) drop-shadow(0 8px 12px rgba(0,0,0,0.5)); }

/* ⚠️ A BAND WEARING NIGHT-PAINTED ART IS NOT FILTERED, AND THIS MUST COME AFTER THE RULES IT UNDOES.
   Those are already lit by the moon in the artwork; filtering them too is the double-darkening that made the
   rooftops read as a blue version of a sunny afternoon while the moon beside them looked right.
   Both this and the rule above it land on the SAME specificity — (0,3,1) either way — so the only thing
   separating them is source order, and written above it this lost every time while looking correct. */
.tw-scene.night-depth1 .tw-depth img,
.tw-scene.night-depth3 .tw-depth img,
.tw-scene.night-mid .tw-mid img,
.tw-scene.night-fg .tw-fg img { filter: none; }
/* :where() so this carries NO specificity and anything with its own lit state still wins -- the General Store
   keeps its Market Day glow while the shop is open, which is the one building that should be brightest at
   night. Written the other way round it would have quietly switched that off. */
/* ⚠️ ONLY THE EVERYDAY BUILDINGS GET DARKENED. The dressed twins were PAINTED for night -- warm windows
   against cool shadow, already in the artwork -- so putting the night filter on them as well darkened them
   twice and turned the Forge and the Auction House into blue monochrome. Which is the same mistake as the
   tint sheet, just aimed at one layer: if the art already carries the light, leave it alone.
   Both halves are wrapped in :where() so the pair stays at (0,1,0) and the Market Day glow on .is-openshop
   still outranks it. */
:where(.tw-scene.is-spooky) :where(.tw-building:not(.is-dressed)) .tw-building-art,
:where(.tw-scene.is-spooky) :where(.tw-building:not(.is-dressed)) .tw-building-card { filter: brightness(0.66) saturate(0.82); }
/* People get the gentlest nudge of all. The Farm rule calls for a TINY one on sprites, and a member standing
   in their own town has to stay recognisable -- this is atmosphere, not a reason to lose your avatar. */
.tw-scene.is-spooky .tw-sprite { filter: brightness(0.86) saturate(0.94); }

/* ── the air ──────────────────────────────────────────────────────────────────────────────────────────── */

/* Fog. Each band is TWICE the scene wide and holds the same pattern twice, so sliding it exactly -50% lands
   the second copy where the first began -- a seamless loop with no visible seam and no image to fetch.
   Blur does the rest: the gradients themselves are crude blobs and never read as such once softened.

   ⚠️ THREE BANDS MULTIPLY. The first pass ran them at 0.4 / 0.28 / 0.5 over heights of 26-34%, which each
   looked like thin haze alone and stacked into a flat pale wall across the bottom third of the plaza -- the
   cobbles, the people and every prop standing on them vanished behind it. Fog reads as fog at a fraction of
   the opacity that reads as fog in ONE layer, so these are a third of what they were and sit lower. */
.hw-fog { position: absolute; left: 0; width: 200%; z-index: 95; pointer-events: none;
    will-change: transform; filter: blur(22px); }
/* ⚠️ THE BANK SITS BEHIND THE NEAR ROW, NOT ON IT. These were pinned to the very bottom of the frame, which
   put the thickest air in the scene directly over the props standing CLOSEST to the camera -- the near
   pumpkins came out milky, like stage pieces behind frosted glass, while a street lantern twenty feet
   further back was crisp. That is the wrong way round in every sense: atmosphere accumulates with DISTANCE,
   so the nearest thing in the picture should be the clearest thing in it. Lifted so the bank lies across the
   street and the middle ground and only its lower tail reaches the front row. */
.hw-fog-1 { bottom: 10%; height: 26%; opacity: 0.30; animation: hwFogL 47s linear infinite;
    background:
        radial-gradient(40% 70% at 6% 68%, rgba(206,216,240,0.85), transparent 70%),
        radial-gradient(34% 62% at 21% 82%, rgba(188,200,232,0.7), transparent 70%),
        radial-gradient(44% 74% at 38% 62%, rgba(214,222,244,0.75), transparent 70%),
        radial-gradient(40% 70% at 56% 68%, rgba(206,216,240,0.85), transparent 70%),
        radial-gradient(34% 62% at 71% 82%, rgba(188,200,232,0.7), transparent 70%),
        radial-gradient(44% 74% at 88% 62%, rgba(214,222,244,0.75), transparent 70%); }
.hw-fog-2 { bottom: 16%; height: 19%; opacity: 0.22; animation: hwFogR 71s linear infinite;
    background:
        radial-gradient(46% 80% at 13% 60%, rgba(196,206,236,0.8), transparent 72%),
        radial-gradient(38% 66% at 32% 78%, rgba(176,190,226,0.6), transparent 72%),
        radial-gradient(46% 80% at 63% 60%, rgba(196,206,236,0.8), transparent 72%),
        radial-gradient(38% 66% at 82% 78%, rgba(176,190,226,0.6), transparent 72%); }
/* The nearest band: thicker, faster, and low enough that it rolls across people's feet. */
.hw-fog-3 { bottom: 5%; height: 21%; opacity: 0.30; filter: blur(30px); animation: hwFogL 29s linear infinite;
    background:
        radial-gradient(50% 86% at 9% 74%, rgba(222,228,248,0.9), transparent 68%),
        radial-gradient(42% 70% at 29% 86%, rgba(204,214,240,0.8), transparent 68%),
        radial-gradient(50% 86% at 59% 74%, rgba(222,228,248,0.9), transparent 68%),
        radial-gradient(42% 70% at 79% 86%, rgba(204,214,240,0.8), transparent 68%); }
/* ── THE NEAR GROUND IS NOT A HOLE ──────────────────────────────────────────────────────────────────────
   Below the cobble band the scene ran to flat black, so a street with sixteen lamps on it ended in a void
   about a fifth of the frame deep. This is the haze those lamps actually put into the air in front of you:
   warm, screen-blended so it lifts the stone rather than tinting it, and confined to the bottom edge -- it
   is the near air catching light, NOT a sheet over the picture (FarmClient.js:1041). No animation: it is
   distance, and distance does not breathe. */
/* ── THE TOP EDGE IS NOT A GUILLOTINE ───────────────────────────────────────────────────────────────────
   Luke: "I hate how sharp it cuts off on top." The scene is a clipped box, so the night sky -- and whatever
   of the moon happens to be up there -- ended on a dead straight horizontal line against the page. A card
   edge is fine around a photograph; it is not fine around a sky, because a sky has no edge and drawing one
   tells you immediately that you are looking at a panel. Fading the last few percent into the page's own
   dark lets it run off the top instead of stopping. Under everything except the UI, and it never eats a tap.
   Sized in percent so it scales with the scene rather than sitting as a fixed band on a phone. */
.tw-scene.is-spooky .hw-topfade { position: absolute; left: 0; right: 0; top: 0; height: 13%;
    z-index: 93; pointer-events: none;
    background: linear-gradient(180deg, rgba(10,9,16,0.92) 0%, rgba(10,9,16,0.55) 38%, rgba(10,9,16,0.18) 72%, rgba(10,9,16,0) 100%); }

/* ── THE CLOUD THAT ONLY EXISTS OVER THE MOON ───────────────────────────────────────────────────────────
   Puffs built from overlapping radial gradients and then blurred hard, which is cheaper and softer than any
   sprite this size could be. Slow: the fastest crosses in a minute and a half, because a cloud you can
   watch move is a cloud that reads as an animation. */
.hw-cloud { position: absolute; width: 46%; height: 17%; pointer-events: none; filter: blur(19px);
    will-change: transform;
    background:
        radial-gradient(38% 58% at 22% 62%, rgba(44,48,80,0.62), transparent 72%),
        radial-gradient(44% 72% at 46% 46%, rgba(50,54,88,0.68), transparent 72%),
        radial-gradient(34% 54% at 70% 64%, rgba(40,44,74,0.58), transparent 72%),
        radial-gradient(26% 42% at 86% 70%, rgba(36,40,68,0.5), transparent 74%);
    animation-name: hwCloud; animation-timing-function: linear; animation-iteration-count: infinite; }
.hw-cloud-1 { top: 6%; left: 0; animation-duration: 94s; animation-delay: -18s; }
.hw-cloud-2 { top: 17%; left: 0; width: 34%; height: 13%; opacity: 0.8; animation-duration: 131s; animation-delay: -74s; }
.hw-cloud-3 { top: 1%; left: 0; width: 54%; height: 15%; opacity: 0.66; animation-duration: 167s; animation-delay: -41s; }
/* ⚠️ translate, NOT left. Animating the left property is a layout pass every frame, and these are the
   most expensive elements on the page to lay out: half a screen wide and carrying a 19px blur, so each
   pass re-blurs the whole area. Three at once is most of why the street went choppy. A transform is
   composited — the blur is rasterised once and the layer is just moved. */
@keyframes hwCloud { from { translate: 104vw 0; } to { translate: -58vw 0; } }

/* ── FALLING LEAVES ─────────────────────────────────────────────────────────────────────────────────────
   Drawn rather than drafted in: a leaf at this size is a rounded lozenge with a point at each end, which
   border-radius gives for free, and an imported sprite would cost a request and a generation for something
   twelve pixels across. They sit at 94 -- under the fog, so the far air passes in front of them, and under
   every piece of UI.
   ⚠️ TRANSLATE AND ROTATE AS SEPARATE PROPERTIES, not one transform. The fall, the sideways drift and the
   spin have different rates, and writing them into a single transform makes the last one win. */
/* ⚠️ THE ELEMENT IS A FULL-HEIGHT RAIL AND THE LEAF IS ITS ::before. Two bugs are dodged by that one move.
   A percentage inside translate resolves against the ELEMENT, so a twelve-pixel leaf told to fall 118%
   travelled fourteen pixels; using 118vh instead then fell the height of the WINDOW while the scene it is
   clipped to is a little over half that, and roughly a third of the leaves were ever in shot. Animating
   top fixed the distance -- a percentage there resolves against the containing block -- but put a layout
   pass on every frame for fourteen elements.
   A rail the height of the scene resolves BOTH: translate 108% of a full-height element is 108% of the
   scene, and it stays a transform, which is composited and never touches layout. The visible leaf rides at
   the top of the rail, sized off vars because a pseudo-element cannot be given inline dimensions. */
.hw-leaf { position: absolute; top: 0; height: 100%; width: var(--w); z-index: 94; pointer-events: none;
    animation-name: hwLeaf; animation-timing-function: linear; animation-iteration-count: infinite;
    will-change: transform; }
.hw-leaf::before { content: ""; display: block; width: var(--w); height: var(--h); border-radius: 0 62% 0 62%;
    background: linear-gradient(140deg, #e8913a 0%, #c85f22 48%, #8f3d17 100%);
    filter: drop-shadow(0 1px 2px rgba(0,0,0,0.5)); }
/* ⚠️ THE FADE CARRIES --dim, IT DOES NOT OVERWRITE IT. This said opacity: 1 through the middle of the
   fall, which beats the inline opacity the small leaves were dimmed with -- so every leaf flew at full
   strength and the whole near/far cue the table encodes did nothing at all. */
@keyframes hwLeaf {
    0% { translate: 0 -8%; rotate: 0deg; opacity: 0; }
    8% { opacity: var(--dim); }
    88% { opacity: var(--dim); }
    100% { translate: var(--drift) 108%; rotate: var(--spin); opacity: 0; }
}

/* ⚠️ LIT, OR IT HIDES NOTHING. Drawn under FOREST_NIGHT it comes back near-black, and a black silhouette
   against the near-black undergrowth above it has no edge to read — the ragged top, which is the entire
   reason this strip exists, simply vanished and the straight line came back. It is standing at the edge of
   a lit road, so it is lifted and warmed until the individual blades separate from the dark behind them. */
/* ⚠️ 91, ABOVE .tw-fg. It went in at z-2 -- over the cobbles, under everything standing on them -- which
   sounded right and hid it completely: .tw-fg is the existing undergrowth band at z-90 and it spans 501 to
   685 on a scene running 347 to 887, so it covered the whole strip. Measured, not guessed; the verge was
   rendering perfectly and being painted over.
   And .tw-fg's own bottom edge is half of what makes the line. A strip meant to break that edge has to be
   in FRONT of it. Nothing is lost underneath: the props stand at 747 and below, well clear of both.
   ⚠️ AND WARMED, NOT JUST BRIGHTENED. Lifting a near-black blue strip with brightness and saturation alone
   turns it TEAL, which then sits as a cold band across a warm lit road and draws more attention than the
   line it was hiding. sepia pulls it back through brown before the saturation goes on, so it lands as dry
   autumn grass lit from the street rather than as a hedge under a different moon. */
/* ⚠️ 34%, NOT 38% — IT WAS MISSING BY THREE PIXELS. Measured: the sharpest step in the street is .tw-fg's
   bottom at viewport 685, and at 38% this strip ran 542 to 682. It finished just above the one edge it was
   drawn to cover, which is why two rounds of tuning its colour changed nothing. Its dense leaf-litter bottom
   now sits below the join instead of on top of it. */
/* ⚠️ THICKER, BECAUSE A 3px MISS AND A THIN STRIP ARE THE SAME BUG. The shrubs above cover about 68% of
   the width -- good for character, useless as a seal, and the bare third is exactly where the line still
   shows. This is the only layer that runs edge to edge, so it has to be the one that covers the join: at 26%
   its opaque leaf litter was a ~20px band that had to land within a few pixels of y=685 to do anything. At
   40% the litter is a band deep enough that the join is inside it everywhere, whatever the scene height. */
/* ⚠️ THE MASK IS THE FIX, AND IT IS IN CSS BECAUSE THE PROMPT DOES NOT HOLD. hw_verge is drawn asking for a
   bottom edge that thins to scattered leaves and then to nothing; measured on the returned file, the mean
   alpha of its bottom fifth is 254 out of 255. It is a solid rectangle. So the strip added to hide a ruled
   line across the street WAS the ruled line -- its own hard bottom -- and thickening it from 26% to 40% only
   pushed that edge further out into open floor, which is why the measured step got worse each time.
   A mask cannot be ignored by a model. The bottom third fades out, so wherever the art stops there is no
   edge left to see. */
.hw-verge { position: absolute; left: 0; bottom: 36%; height: 30%;
    -webkit-mask-image: linear-gradient(to bottom, #000 58%, rgba(0,0,0,0.45) 82%, transparent 100%);
    mask-image: linear-gradient(to bottom, #000 58%, rgba(0,0,0,0.45) 82%, transparent 100%); display: flex; align-items: flex-end;
    z-index: 91; pointer-events: none;
    filter: brightness(1.5) sepia(0.42) saturate(1.45) hue-rotate(-14deg); }
.hw-verge img { height: 100%; width: auto; display: block; flex: 0 0 auto; margin-right: -1px; }
.tw-scene.is-spooky .hw-pathblend { position: absolute; left: 0; right: 0; bottom: 40%; height: 10%;
    z-index: 2; pointer-events: none; filter: blur(11px);
    background: linear-gradient(180deg,
        rgba(62,42,28,0) 0%,
        rgba(62,42,28,0.16) 34%,
        rgba(66,45,30,0.38) 62%,
        rgba(70,48,32,0.52) 100%); }

/* ── THE TREELINE IS NOT A RULED LINE ───────────────────────────────────────────────────────────────────
   The forest band ends on a hard horizontal edge where it meets the ground, which reads as two pictures
   stacked instead of a wood standing behind a town. A shallow bank of mist along that seam is what a cold
   night puts there anyway, and it is the cheapest possible way to buy the distance back. */
.tw-scene.is-spooky .hw-treemist { position: absolute; left: 0; right: 0; top: 46%; height: 16%;
    z-index: 3; pointer-events: none; filter: blur(16px);
    background: linear-gradient(180deg, rgba(150,168,205,0) 0%, rgba(158,175,210,0.24) 44%, rgba(140,158,196,0.15) 72%, rgba(120,140,180,0) 100%); }

/* ── AND THE DOORS THROW LIGHT TOO ──────────────────────────────────────────────────────────────────────
   Every dressed building is lit from inside -- a forge fire, windows, a lantern over the door -- and until
   now not one of them touched the road: the brightest things in the street sat on stone that did not know
   they were there. Same trick as the props, one size up, behind the building's own art (z-index: -1 inside
   its stacking context) so it lies ON the cobbles rather than over the woodwork. */
.tw-scene.is-spooky .tw-building.is-dressed::before {
    content: ""; position: absolute; left: 50%; bottom: 0; width: 158%; aspect-ratio: 3.6 / 1;
    transform: translate(-50%, 46%); border-radius: 50%; z-index: -1; pointer-events: none;
    background: radial-gradient(closest-side, rgba(255,174,66,0.38), rgba(255,134,32,0.13) 46%, rgba(255,110,20,0) 76%); }
/* ⚠️ DARK AND SATURATED, NOT DIM AND GREY. saturate(0.6) plus a brightness knock-down made a pumpkin the
   colour of wet cardboard, and anything the fog then added on top turned it to mush. What sells a near
   object at night is that it is UNDERLIT and rich, not that it is faded: it keeps its colour and loses its
   light. Held below the street's brightness so it still reads as being in front of the lamps. */
/* ── THE FRONT ROW LIVES IN THE WORLD AGAIN ────────────────────────────────────────────────────────────
   It spent a while in a layer of its own outside tw-world, because tw-world carries will-change: transform
   and therefore traps its children under the scene-level fog at 95, which was washing the nearest props
   milky. Two things then made that layer pointless. The fog bank moved up off the front row, which was the
   real fix for the washing; and the row stopped parallaxing, so it now moves at exactly the street's rate
   and there is nothing left for a second camera to do.
   ⚠️ IT WAS ALSO NOT FREE. It was a second full-width transformed layer with its own transition, and about
   two dozen more elements to reconcile on every pointermove of a drag — added in the same pass Luke then
   said "Scrolling is choppy now". Work I introduced and could not measure away is work to delete, not work
   to optimise.
   ⚠️ A KNOCK-DOWN, NOT A BLACKOUT. 0.38 was picked to keep the row from competing with the street and it
   overshot -- Luke: "For elements dont need to be so dark." A jack-o'-lantern a few feet from you is one of
   the brightest things in a Halloween street, not a silhouette of one. Held just under the street so it
   still reads as being in front of the lamps rather than lit by them. */
/* Standing ON the join between the undergrowth band and the street, so they must draw in FRONT of .tw-fg
   (90) -- behind it they would be hidden by the very edge they exist to break. Under the lamp posts at 92
   and the canopies at 95, which is the right order: a shrub is behind a lamp and under a tree.
   Knocked down because they sit at the back of the street, not in the light of it. */
.hw-shrub { z-index: 91; filter: brightness(0.66) saturate(0.78) drop-shadow(0 4px 7px rgba(0,0,0,0.5)); }
/* ⚠️ ABOVE THE BUILDINGS, BECAUSE THESE ARE THE FOREGROUND. The near props are placed at top 86-96% --
   the very bottom of the frame, nearest the camera -- and they sat at 60, under buildings that run 100-200.
   So a pumpkin stack standing in front of the General Store was drawn BEHIND it and behind its name plate.
   Luke: "The pumpkins can u make their z index higher".

   210 and not higher: it clears every building (100 + x, x maxing at 100) and still passes UNDER the
   enemies at 240+, the boss at 260 and the walking avatars at 300+. Raising it past those would have your
   own character disappear behind a haybale while you walked down the street.

   The ordinary scene props stay at 50 on purpose. Those are dressed AROUND the buildings rather than in
   front of them, and lifting those too would put a gravestone over a shopfront. */
.hw-prop.is-near { z-index: 210;
    filter: brightness(0.82) saturate(1.02) drop-shadow(0 7px 14px rgba(0,0,0,0.62)); }
.tw-scene.is-spooky .hw-nearhaze { position: absolute; left: 0; right: 0; bottom: 0; height: 22%;
    z-index: 44; pointer-events: none; mix-blend-mode: screen;
    background:
        linear-gradient(180deg, rgba(255,138,44,0) 0%, rgba(255,132,40,0.07) 46%, rgba(255,118,32,0.13) 100%),
        radial-gradient(70% 100% at 50% 118%, rgba(255,150,50,0.16), rgba(255,120,30,0) 72%); }
@keyframes hwFogL { from { transform: translateX(0); } to { transform: translateX(-50%); } }
@keyframes hwFogR { from { transform: translateX(-50%); } to { transform: translateX(0); } }
`;
