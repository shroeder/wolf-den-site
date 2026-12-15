"use client";

import { dispatchStoneFound } from "@/components/PetStoneFound";

import Link from "next/link";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";

import AvatarStack from "@/components/AvatarStack";
import { useVisiblePoll } from "@/lib/use-visible-poll.js";
import BadgeArt from "@/components/BadgeArt";
import BossBattleScene, { AURA_COL, BORDER_COL } from "@/components/BossBattleScene";
import BossFinalBlow from "@/components/BossFinalBlow";
import { BossRelics, BossWeakPoints } from "@/components/BossDepth";
import ItemArt from "@/components/ItemArt";
import useScrollLock from "@/lib/useScrollLock";
import { backgroundClass } from "@/lib/marketplace/backgrounds.js";
import Coin from "@/components/Coin";

// The REAL weekly boss: shared, persistent HP. One big daily manual "ability" swing + passive auto-attacks
// from the whole pack (server-driven). Polls so you watch the community drain it live.
const RARITY_TXT = { common: "#9aa7b5", rare: "#4aa3ff", epic: "#b76bff", legendary: "#ffb52e", mythic: "#37f5c0", ascendant: "#ff7a3c", eternal: "#ff5cc8" };

export default function BossFightClient({ halloween = false }) {
    const [data, setData] = useState(null);
    const [loaded, setLoaded] = useState(false);
    const [hit, setHit] = useState(false);
    const [busy, setBusy] = useState(false);
    const [floaters, setFloaters] = useState([]);
    const [burst, setBurst] = useState(null);
    const [victory, setVictory] = useState(null);
    // ── THE HALL IS COLLAPSED BY DEFAULT ────────────────────────────────────────────────────────────
    // Luke: "Have this show top 3 with option to expand collapse, collapse default." The board had grown
    // past forty chips and pushed the boss — the thing you opened the page to hit — off the bottom of a
    // phone screen.
    const [boardOpen, setBoardOpen] = useState(false);
    const [whack, setWhack] = useState(null); // your own "big hit" cinematic on each daily strike (reuses BossFinalBlow)
    const [xpFlash, setXpFlash] = useState(false);
    // Where your strikes land (boss-parts.js). Null until you pick: then it is your best part by the numbers.
    const [aim, setAim] = useState(null);
    const aimAt = (d) => {
        if (aim) return aim;
        const t = d?.you?.targets || [];
        return t.length ? t.reduce((b, x) => (x.pct > b.pct ? x : b), t[0]).key : "legs";
    };
    const [liveHp, setLiveHp] = useState(null);
    const [cheerToast, setCheerToast] = useState(null);
    const [rewardIdx, setRewardIdx] = useState(0); // which reward item is showing in the rotating drop card
    const floatId = useRef(0);
    useScrollLock(Boolean(victory)); // lock bg scroll behind the victory overlay

    // When a boss has more than one reward item, cycle through them every 3s so each gets seen.
    const rewardCount = data?.boss?.rewardItems?.length || 0;
    useEffect(() => {
        if (rewardCount <= 1) { setRewardIdx(0); return undefined; }
        const t = setInterval(() => setRewardIdx((i) => (i + 1) % rewardCount), 3000);
        return () => clearInterval(t);
    }, [rewardCount]);

    const load = useCallback(async () => {
        const r = await fetch("/api/marketplace/boss", { cache: "no-store" }).catch(() => null);
        const d = r && r.ok ? await r.json().catch(() => null) : null;
        if (d) setData(d);
        setLoaded(true);
    }, []);

    // Only while you're looking — a backgrounded boss-fight tab used to refetch every 10s indefinitely.
    useVisiblePoll(load, 10000);

    // Reconcile the interpolated HP to the server's value on each poll / optimistic attack update.
    useEffect(() => {
        if (data?.boss) setLiveHp(data.boss.hp);
    }, [data?.boss?.hp]);

    // Creep the bar down continuously between polls using the pack's passive auto-DPS, so it never freezes.
    useEffect(() => {
        const dps = data?.boss?.autoDps || 0;
        if (dps <= 0) return undefined;
        const t = setInterval(() => setLiveHp((h) => (h == null ? h : Math.max(0, h - dps))), 1000);
        return () => clearInterval(t);
    }, [data?.boss?.autoDps]);

    function popDamage(amount, crit, cheer = false) {
        const id = floatId.current++;
        setFloaters((f) => [...f, { id, amount, crit, cheer, top: 14 + Math.random() * 38, left: 60 + Math.random() * 24 }]);
        setTimeout(() => setFloaters((f) => f.filter((x) => x.id !== id)), 850);
        setHit(true);
        setTimeout(() => setHit(false), 260);
    }

    // A bright crowd cheer: an ascending triad over a short applause-like noise swell (no asset files).
    function cheerSound() {
        if (typeof window === "undefined") return;
        try {
            const AC = window.AudioContext || window.webkitAudioContext;
            if (!AC) return;
            const ctx = new AC();
            const now = ctx.currentTime;
            [523, 659, 784, 1047].forEach((freq, i) => {
                const o = ctx.createOscillator(), g = ctx.createGain();
                o.type = "triangle"; o.frequency.value = freq;
                const t = now + i * 0.07;
                g.gain.setValueAtTime(0.0001, t); g.gain.linearRampToValueAtTime(0.16, t + 0.02); g.gain.exponentialRampToValueAtTime(0.0001, t + 0.3);
                o.connect(g); g.connect(ctx.destination); o.start(t); o.stop(t + 0.34);
            });
            const dur = 0.5;
            const buf = ctx.createBuffer(1, Math.floor(ctx.sampleRate * dur), ctx.sampleRate);
            const ch = buf.getChannelData(0);
            for (let i = 0; i < ch.length; i++) ch[i] = (Math.random() * 2 - 1) * Math.pow(1 - i / ch.length, 1.4);
            const src = ctx.createBufferSource(); src.buffer = buf;
            const bp = ctx.createBiquadFilter(); bp.type = "bandpass"; bp.frequency.value = 1800; bp.Q.value = 0.7;
            const ng = ctx.createGain();
            ng.gain.setValueAtTime(0.0001, now); ng.gain.linearRampToValueAtTime(0.09, now + 0.08); ng.gain.exponentialRampToValueAtTime(0.0001, now + dur);
            src.connect(bp); bp.connect(ng); ng.connect(ctx.destination); src.start(now); src.stop(now + dur);
            setTimeout(() => ctx.close().catch(() => {}), 900);
        } catch { /* audio blocked — no-op */ }
    }

    async function cheer(target) {
        if (!target || !data?.you || (data.you.cheersLeft ?? 0) <= 0) return;
        cheerSound();
        setData((d) => ({ ...d, you: { ...d.you, cheersLeft: Math.max(0, (d.you.cheersLeft || 0) - 1) } })); // optimistic
        const r = await fetch("/api/marketplace/boss/cheer", {
            method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ targetId: target.id }),
        }).catch(() => null);
        const res = r ? await r.json().catch(() => null) : null;
        if (!res || res.error) { await load(); return; }
        popDamage(res.damage, false, true);
        setData((d) => ({ ...d, boss: { ...d.boss, hp: res.hp, maxHp: res.maxHp }, you: { ...d.you, cheersLeft: res.left } }));
        if (typeof window !== "undefined") window.dispatchEvent(new Event("wolfden-xp-updated"));
        setCheerToast({
            key: floatId.current++, targetName: res.targetName, xp: res.xp, gold: res.gold,
            petXp: res.petXp, fragment: res.fragment, selfDamage: res.selfDamage, badges: res.newBadges || [],
        });
        setTimeout(() => setCheerToast(null), 2800);
        if (res.defeated) {
            const deadBossId = data?.boss?.id;
            setVictory({ name: res.name });
            if (deadBossId) fetch("/api/marketplace/boss-celebrate", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ bossId: deadBossId }) }).catch(() => {});
        }
        load();
    }

    async function attack() {
        if (busy || !data?.you || data.you.attacksLeft <= 0) return;
        setBusy(true);
        try {
            // ALL of them. One tap spends every strike you have ready — the server genuinely swings that many
            // times (fresh crit rolls, per-index signatures, first-hit pet bursts) rather than multiplying one.
            const r = await fetch("/api/marketplace/boss/attack", {
                method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ all: true, target: aimAt(data) }),
            }).catch(() => null);
            const res = r ? await r.json().catch(() => null) : null;
            if (!res || res.error) {
                if (res?.error === "no_attacks_left") setData((d) => ({ ...d, you: { ...d.you, attacksLeft: 0 } }));
                await load();
                return;
            }
            // A stone off the felling blow — the rarest of the four sources to reach, since the boss falls a
            // few times a week and only one member lands the last hit.
            if (res.stone) dispatchStoneFound(res.stone);
            // THE FLURRY. A single "2,700,669" says nothing about having spent three strikes, so each swing
            // throws its OWN number in sequence and the burst names how many landed. The individual hits are
            // real per-swing damage from the server, not the total split three ways.
            const swings = res.hits?.length ? res.hits : [{ damage: res.damage, crit: res.crit }];
            swings.forEach((h, i) => setTimeout(() => popDamage(h.damage, h.crit), i * 260));
            setBurst({
                ability: res.ability, damage: res.damage, crit: res.crit, proc: res.proc,
                // How far OVER the ceiling the stack ran, or 0. A member whose gear already reaches it gets
                // nothing at all from a damage potion, and until now the only evidence of that was a number
                // that failed to move. See the note at `capped` in boss.js.
                capped: res.capped || 0,
                broke: res.broke || null, phased: res.phased || null,
                strikes: swings.length, crits: res.crits || swings.filter((h) => h.crit).length,
                key: floatId.current++,
            });
            setTimeout(() => setBurst(null), 1500 + swings.length * 260);
            setXpFlash(true);
            setTimeout(() => setXpFlash(false), 1400);
            // Let the site-wide watchers react live: refresh the reward nudge + fire a level-up celebration
            // the instant this hit tips you over, instead of only on the next page load.
            if (typeof window !== "undefined") window.dispatchEvent(new Event("wolfden-xp-updated"));
            const divisor = data.boss.ticketDivisor || 100;
            setData((d) => {
                const dmg = (d.you?.dmg || 0) + res.damage;
                // Headline tickets are damage tickets, which since Fortune left the draw is the whole count.
                const tickets = Math.floor(dmg / divisor);
                // Reflect the new total in the Hall of Heroes immediately: bump your chip, re-sort by damage,
                // and recompute the medal ranks so your position jumps right away (load() then reconciles).
                const roster = (d.roster || [])
                    .map((f) => (f.you ? { ...f, dmg, tickets } : f))
                    .sort((a, b) => (b.dmg || 0) - (a.dmg || 0))
                    .map((f, i) => ({ ...f, dmgRank: i < 3 ? i + 1 : null }));
                return { ...d, boss: { ...d.boss, hp: res.hp, maxHp: res.maxHp }, roster, you: { ...d.you, attacksLeft: res.attacksLeft, dmg, tickets } };
            });
            if (res.defeated) {
                const deadBossId = data?.boss?.id;
                setVictory({ name: res.name });
                // The finisher already sees this overlay — ack so the site-wide watcher doesn't repeat it for them.
                if (deadBossId) fetch("/api/marketplace/boss-celebrate", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ bossId: deadBossId }) }).catch(() => {});
                load(); // refresh in the background so the freshly-rotated boss is ready when they close
            } else {
                // Not a kill → play YOUR "big hit" cinematic so landing a strike feels like a real moment.
                const mineRoster = (data.roster || []).find((r) => r.you);
                setWhack({ key: floatId.current++, name: "You", dmg: res.damage, spriteUrl: mineRoster?.spriteUrl || data.defaultSpriteUrl || null, spriteFlip: Boolean(mineRoster?.spriteFlip), avatarUrl: mineRoster?.avatarUrl || null, you: true });
                load();
            }
        } finally {
            setBusy(false);
        }
    }

    if (!loaded) return <p className="muted">Summoning the boss…</p>;
    if (!data?.boss) return <p className="muted">No active boss right now — check back soon.</p>;

    const { boss, roster = [], fighters = [], you } = data;

    // ⚠️ THE TOP THREE **AND YOU**, ALWAYS. A board collapsed to a flat top 3 answers "who is winning" and
    // loses "where am I", which is the only question most people on it actually have — forty-first out of
    // forty-two still wants to see their own number. So the viewer's chip rides along when they are not
    // already up there, which is at most four chips and still fits a phone without scrolling. Same rule as
    // the casino leaderboard, which pins `me` for the same reason.
    //
    // ⚠️ NOT useMemo. `roster` is destructured after this component's loading guard returns early, so a hook
    // here would be called conditionally — rules-of-hooks, and lint:undef catches it. It is a slice of at
    // most four items off an already-sorted array; there is nothing worth memoising.
    const shownRoster = (() => {
        if (boardOpen) return roster;
        const top = roster.slice(0, 3);
        const mine = roster.find((f) => f.you);
        return mine && !top.includes(mine) ? [...top, mine] : top;
    })();
    const displayHp = liveHp != null ? liveHp : boss.hp;
    const pct = Math.max(0, Math.min(100, (displayHp / boss.maxHp) * 100));
    // The final-blow MVP = the pack's top damage dealer. Built from whichever source carries the richest data
    // (fighters have battle sprites; roster has avatars) so the cinematic shows a real name + real damage.
    const mvpSrc = [...(fighters || []), ...(roster || [])].reduce((best, f) => (!best || (f?.dmg || 0) > (best.dmg || 0) ? f : best), null);
    const topMvp = mvpSrc ? {
        name: mvpSrc.name,
        dmg: mvpSrc.dmg || 0,
        spriteUrl: mvpSrc.spriteUrl || null,
        spriteFlip: mvpSrc.spriteFlip || false,
        avatarUrl: mvpSrc.avatarUrl || null,
        you: Boolean(mvpSrc.you),
    } : null;
    const killMvp = boss.defeated ? topMvp : null;

    return (
        <div className="boss2">
            <div className="boss2-title">⚔️ This week&apos;s boss — the whole pack vs. {boss.name}{boss.phaseName ? ` · ${boss.phaseName}` : ""}</div>

            {boss.weakness ? (
                <div
                    className="boss-weakness"
                    style={{
                        display: "flex", flexWrap: "wrap", alignItems: "center", justifyContent: "center", gap: 8,
                        margin: "0 auto 10px", padding: "8px 14px", borderRadius: 12, maxWidth: 520,
                        background: `${boss.weakness.color}1f`, border: `1px solid ${boss.weakness.color}66`,
                    }}
                    title={boss.weakness.desc || ""}
                >
                    <span style={{ fontWeight: 800, color: boss.weakness.color, fontSize: "0.98rem" }}>
                        {boss.weakness.emoji} Weak to {boss.weakness.label}
                    </span>
                    {you?.element && you.element.matches > 0 ? (
                        <span style={{ fontWeight: 800, color: "#37e0a1", fontSize: "0.82rem" }}>
                            ✓ Your gear matches · +{you.element.bonusPct}% damage
                        </span>
                    ) : (
                        <span className="muted" style={{ fontSize: "0.82rem" }}>
                            Gear with a {boss.weakness.label} affinity hits harder{you?.element ? " — equip some!" : ""}
                        </span>
                    )}
                </div>
            ) : null}

            <div className="boss-stage-wrap">
                <BossBattleScene boss={{ ...boss, hp: Math.round(displayHp) }} fighters={fighters} defaultSprite={data.defaultSpriteUrl} hit={hit} floaters={floaters} pct={pct} youElement={you?.element} canCheer={Boolean(you) && !boss.defeated} cheersLeft={you?.cheersLeft ?? 0} onCheer={cheer} halloween={halloween} />
                {cheerToast ? (
                    <div className="cheer-toast" key={cheerToast.key}>
                        <div className="cheer-toast-main">📣 You cheered {cheerToast.targetName}!</div>
                        <div className="cheer-toast-rewards">
                            +{cheerToast.xp} XP · +{cheerToast.gold} <Coin />
                            {cheerToast.petXp ? ` · 🐾 +${cheerToast.petXp}` : ""}
                            {cheerToast.selfDamage ? ` · ⚔️ ${cheerToast.selfDamage}` : ""}
                            {cheerToast.fragment ? " · 🪙 doubloons!" : ""}
                        </div>
                        {cheerToast.badges?.length ? cheerToast.badges.map((b) => (
                            <div key={b.slug} className="cheer-toast-badge"><BadgeArt slug={b.slug} icon={b.icon} /> {b.label} unlocked!</div>
                        )) : null}
                    </div>
                ) : null}
                {burst ? (
                    <div className={`boss-burst${burst.crit ? " is-crit" : ""}`} key={burst.key}>
                        {burst.proc ? <div className="boss-burst-proc">⚡ {burst.proc}!</div> : null}
                        {/* Say how many landed. A single total gives no sign that three strikes were spent. */}
                        {burst.strikes > 1 ? (
                            <div className="boss-burst-flurry">
                                {Array.from({ length: Math.min(burst.strikes, 12) }).map((_, i) => (
                                    <i key={i} style={{ animationDelay: `${i * 0.09}s` }} />
                                ))}
                                <span>{burst.strikes}× STRIKE{burst.crits > 0 ? ` · ${burst.crits} crit` : ""}</span>
                            </div>
                        ) : null}
                        <div className="boss-burst-name">{burst.crit ? "💥 " : ""}{burst.ability}{burst.crit ? " 💥" : ""}</div>
                        <div className="boss-burst-dmg">-{burst.damage.toLocaleString()}</div>
                        {/* The ceiling, said out loud. Six systems multiply into a boss strike and the product
                            is capped; past that point a damage potion buys nothing, and a potion that changes
                            no number reads as a broken potion rather than as a rule. */}
                        {burst.broke ? (
                            <div className="boss-burst-cap" style={{ color: "#8fe39a" }}>YOU BROKE ITS {String(burst.broke.name).toUpperCase()} · {burst.broke.effect}</div>
                        ) : null}
                        {burst.phased ? (
                            <div className="boss-burst-cap" style={{ color: "#ffb347" }}>IT CHANGED FORM · NOW WEAK TO {String(burst.phased.weakness).toUpperCase()}</div>
                        ) : null}
                        {burst.capped ? (
                            <div className="boss-burst-cap">AT THE CEILING · ×{burst.capped} of it went nowhere</div>
                        ) : null}
                    </div>
                ) : null}
            </div>

            {boss.defeated ? (
                <div className="boss-defeated">
                    <div className="boss-defeated-title">☠️ {boss.name} has been slain!</div>
                    {boss.winner ? (
                        <div className={`boss-winner${boss.winner.you ? " is-you" : ""}`}>
                            {boss.winner.avatarUrl ? (
                                // eslint-disable-next-line @next/next/no-img-element
                                <img className="boss-winner-av" src={boss.winner.avatarUrl} alt="" />
                            ) : null}
                            <div className="boss-winner-body">
                                <span className="boss-winner-label">🏆 Raffle winner</span>
                                <span className="boss-winner-name">{boss.winner.you ? "🎉 You won!" : boss.winner.name}</span>
                                <span className="muted">
                                    {boss.prize ? `wins ${boss.prize.name} · ` : ""}{boss.winner.tickets} 🎟️ ticket{boss.winner.tickets === 1 ? "" : "s"}
                                </span>
                                {boss.winner.you ? <span className="boss-winner-claim">You won! Check your email — we&apos;ll mail your prize or hold it at the shop.</span> : null}
                            </div>
                        </div>
                    ) : (
                        <p className="muted">The pack brought it down. A new boss will rise soon.</p>
                    )}
                    {you ? <div className="boss2-you"><span className="muted">Your final damage: <strong>{(you.dmg || 0).toLocaleString()}</strong></span><span className="boss2-tix">🎟️ {you.tickets || 0} tickets</span></div> : null}
                    {killMvp ? (
                        <div style={{ display: "flex", justifyContent: "center", marginTop: 10 }}>
                            <BossFinalBlow mvp={killMvp} boss={{ name: boss.name, imageUrl: boss.imageUrl }} />
                        </div>
                    ) : null}
                </div>
            ) : (
                <div className="boss2-actions">
                    {!you ? (
                        <div style={{ display: "flex", flexDirection: "column", alignItems: "center", gap: 8, width: "100%" }}>
                            <div className="muted" style={{ textAlign: "center", maxWidth: 340 }}>Land the finishing blow, earn XP &amp; real store rewards at The Wolf Den — free to play.</div>
                            <Link href="/marketplace/login?returnTo=/marketplace/boss&signup=1" className="btn-gold boss2-attack">⚔️ Create a free account to strike</Link>
                            <Link href="/marketplace/login?returnTo=/marketplace/boss" style={{ fontSize: "0.85rem", textDecoration: "underline", opacity: 0.85 }}>Already have an account? Sign in</Link>
                        </div>
                    ) : you.attacksLeft > 0 ? (
                        <>
                        <BossWeakPoints parts={boss.parts} targets={you.targets} value={aimAt(data)} onChange={setAim} disabled={busy} />
                        <button type="button" className="btn-gold boss2-attack" onClick={attack} disabled={busy}>
                            {busy ? "Unleashing…" : you.attacksLeft > 1 ? `⚔️ Unleash all ${you.attacksLeft} strikes` : "⚔️ Unleash your daily strike"}
                        </button>
                        </>
                    ) : (
                        <>
                        <BossWeakPoints parts={boss.parts} targets={you.targets} value={aimAt(data)} onChange={setAim} disabled />
                        <div className="boss2-spent">🕒 Strike used — your avatar keeps auto-attacking. Come back tomorrow for another.</div>
                        </>
                    )}
                    {you ? (
                        <>
                            {/* WHERE YOUR STRIKES COME FROM. Most strike-granting gear does it through a
                                signature or a set capstone, neither of which appears on the item's stat line —
                                so "my boots say they give a strike and I only get one" was unanswerable from
                                anywhere in the UI. Now the cap shows its own arithmetic. */}
                            {you.strikeSources?.length > 1 ? (
                                <div className="boss2-strikesrc">
                                    <strong>{you.strikeCap}</strong> strike{you.strikeCap === 1 ? "" : "s"} a day
                                    <span className="muted"> = {you.strikeSources.map((s) => `${s.label} +${s.n}`).join(" · ")}</span>
                                </div>
                            ) : null}
                            <div className="boss2-you">
                                <span className="muted">Your damage: <strong>{(you.dmg || 0).toLocaleString()}</strong></span>
                                <span className="boss2-tix">🎟️ {you.tickets || 0} tickets</span>
                                {xpFlash ? <span className="boss2-xp"> +10 XP!</span> : null}
                            </div>
                            {/* ── WHY YOUR TICKETS MIGHT NOT BE IN THE HAT ────────────────────────────────────
                                Said out loud, on the same line as the ticket count, because the only evidence
                                of either rule is a name that never gets drawn — and from the outside that is
                                indistinguishable from the draw being rigged. Both leave every in-game reward
                                untouched, which is the part worth stating in the same breath. */}
                            {you.raffleHouse ? (
                                <div className="boss2-raffle-out">
                                    🏠 The house does not enter — staff and the owner are out of the real-world
                                    draw. Everything else the kill pays is still yours.
                                </div>
                            ) : you.raffleCooldown > 0 ? (
                                <div className="boss2-raffle-out">
                                    🎟️ You won a prize recently — sitting out the real-world draw for{" "}
                                    <strong>{you.raffleCooldown}</strong> more boss{you.raffleCooldown === 1 ? "" : "es"}.
                                    Your tickets still count for everything else.
                                </div>
                            ) : null}
                            {you.autoPerHour ? (
                                <div className="boss2-auto" title="Your passive auto-damage — dealt to the boss 24/7 from your gear + pet (+ element match). Upgrade gear/pets to raise it.">
                                    ⚔️ Your DPS: <strong>{you.autoPerHour.toLocaleString()}/hr</strong> · <strong>{(you.autoPerHour * 24).toLocaleString()}/day</strong> <span className="muted">passive, gear + pet</span>
                                </div>
                            ) : null}
                        </>
                    ) : null}
                    {you && (you.cheersLeft ?? 0) > 0 ? (
                        <div className="boss2-cheerhint">📣 Tap <b>Cheer</b> on the hero on stage — bonus damage for them, XP + coin for you. <b>{you.cheersLeft}</b> left today.</div>
                    ) : null}
                </div>
            )}

            <div className="card" style={{ padding: 14 }}>
                <h3 style={{ margin: "0 0 12px" }}>🏆 What you&apos;re fighting for</h3>
                <div style={{ display: "grid", gap: 10 }}>
                    {/* Raffle prize — real-world, ticket lottery */}
                    {boss.prize ? (
                        <div style={{ display: "flex", gap: 12, alignItems: "center", padding: 12, borderRadius: 14, border: "1px solid rgba(255,215,94,0.45)", background: "radial-gradient(140% 140% at 0% 0%, rgba(255,215,94,0.18), transparent 62%)" }}>
                            <span style={{ fontSize: "1.9rem", flexShrink: 0 }} aria-hidden="true">🎟️</span>
                            <div style={{ flex: 1, minWidth: 0 }}>
                                <div style={{ fontSize: "0.7rem", fontWeight: 800, color: "#ffd75e", letterSpacing: "0.05em" }}>RAFFLE PRIZE · TICKET LOTTERY</div>
                                <div style={{ fontWeight: 800, fontSize: "0.95rem", lineHeight: 1.25 }}>{boss.prize.name}</div>
                                <div className="muted" style={{ fontSize: "0.76rem" }}>Every point of damage earns a ticket — more tickets, better odds to win.</div>
                            </div>
                            {boss.prize.imageUrl ? (
                                // eslint-disable-next-line @next/next/no-img-element
                                <img src={boss.prize.imageUrl} alt={boss.prize.name} style={{ width: 54, height: 54, objectFit: "contain", borderRadius: 10, background: "rgba(255,255,255,0.07)", flexShrink: 0 }} />
                            ) : <span style={{ fontSize: "2.4rem", flexShrink: 0 }} aria-hidden="true">🎁</span>}
                        </div>
                    ) : null}
                    {/* In-game reward gear — drops to random fighters (top dealers slightly favored). With more
                        than one item we rotate through them (name + art) every 3s so each gets its moment. */}
                    {boss.rewardItems?.length ? (() => {
                        const items = boss.rewardItems;
                        const cur = items[rewardIdx % items.length];
                        return (
                            <div style={{ display: "flex", gap: 12, alignItems: "center", padding: 12, borderRadius: 14, border: "1px solid rgba(255,255,255,0.14)", background: "rgba(255,255,255,0.03)" }}>
                                <span style={{ fontSize: "1.6rem", flexShrink: 0 }} aria-hidden="true">🎁</span>
                                <div style={{ flex: 1, minWidth: 0 }}>
                                    <div style={{ fontSize: "0.7rem", fontWeight: 800, color: "#cdbfa6", letterSpacing: "0.05em" }}>{items.length > 1 ? `${items.length} GEAR DROPS` : "GEAR DROP"}</div>
                                    <div key={cur.id} className="boss-reward-rotate" style={{ fontWeight: 800, fontSize: "0.95rem", lineHeight: 1.35 }}>
                                        <span style={{ color: RARITY_TXT[cur.rarity] || "#fff" }}>{cur.name}</span>
                                    </div>
                                    <div className="muted" style={{ fontSize: "0.76rem" }}>Drops to random fighters — top dealers have better odds, but anyone who fights can win.</div>
                                    {items.length > 1 ? (
                                        <div className="boss-reward-dots" aria-hidden="true">
                                            {items.map((it, i) => <span key={it.id} className={i === rewardIdx % items.length ? "is-on" : ""} />)}
                                        </div>
                                    ) : null}
                                </div>
                                <ItemArt key={cur.id} id={cur.id} icon={cur.icon} className="boss-chase-art boss-reward-rotate" />
                            </div>
                        );
                    })() : null}
                    {/* Everyone — chest chance + XP */}
                    <div style={{ display: "flex", gap: 12, alignItems: "center", padding: 12, borderRadius: 14, border: "1px solid rgba(255,255,255,0.1)", background: "rgba(255,255,255,0.02)" }}>
                        <span style={{ fontSize: "1.5rem", flexShrink: 0 }} aria-hidden="true">🎁</span>
                        <div style={{ flex: 1 }}>
                            <div style={{ fontSize: "0.7rem", fontWeight: 800, color: "#cdbfa6", letterSpacing: "0.05em" }}>EVERYONE WHO FIGHTS</div>
                            <div style={{ fontWeight: 800, fontSize: "0.95rem" }}>A shot at a loot chest + XP</div>
                            <div className="muted" style={{ fontSize: "0.76rem" }}>Fight harder for a better chance — and a better chest.</div>
                        </div>
                        <span style={{ fontSize: "2rem", flexShrink: 0 }} aria-hidden="true">⭐</span>
                    </div>
                </div>
            </div>
            {boss.rewards ? <div className="boss2-rewards">🎁 {boss.rewards}</div> : null}

            {you ? (
                <BossRelics relics={you.relics} relicPct={you.relicPct} weakness={boss.weakness}
                    onForged={(r) => setData((d) => ({ ...d, you: { ...d.you, relics: r } }))} />
            ) : null}

            {roster.length ? (
                <div className="boss2-board">
                    <h3>🏆 Hall of Heroes</h3>
                    <div className="hero-strip">
                        {shownRoster.map((f) => {
                            // Each member's signature color tints their chip; the avatar carries their equipped
                            // border ring + aura + cosmetic effects (via AvatarStack), and their profile
                            // background dresses the card — so the mini cards read as uniquely theirs.
                            const glow = AURA_COL[f.aura] || BORDER_COL[f.border] || null;
                            const inner = (
                                <>
                                    <div className="herochip-av">
                                        <AvatarStack avatarUrl={f.avatarUrl} border={f.border || "none"} cosmetics={f.avatarCosmetics} size={48} initial={(f.name || "?").slice(0, 1).toUpperCase()} />
                                        {f.badge ? <span className="herochip-badge" title={f.badge.label}><BadgeArt slug={f.badge.slug} icon={f.badge.icon} /></span> : null}
                                        {f.dmgRank ? <span className={`herochip-rank rank-${f.dmgRank}`} title={`#${f.dmgRank} damage dealer`} aria-label={`Number ${f.dmgRank} damage`}>{["🥇", "🥈", "🥉"][f.dmgRank - 1]}</span> : null}
                                    </div>
                                    <span className="herochip-name">{f.name}{f.you ? " (you)" : ""}</span>
                                    <span className="herochip-dps" title="Total damage dealt">⚔️ {(f.dmg || 0).toLocaleString()} <span className="herochip-dps-unit">dmg</span></span>
                                    <span className="herochip-meta">Lv {f.level} · 🎟️ {f.tickets}</span>
                                </>
                            );
                            const cls = `herochip${f.you ? " is-you" : ""}${f.alias ? " is-link" : ""}${f.background ? ` has-bg ${backgroundClass(f.background)}` : ""}${glow ? " has-glow" : ""}`;
                            const style = glow ? { "--glow": glow } : undefined;
                            return f.alias ? (
                                <Link key={f.id} href={`/marketplace/u/${f.alias}`} className={cls} style={style} title={`Inspect ${f.name}`}>{inner}</Link>
                            ) : (
                                <div key={f.id} className={cls} style={style} title={`${f.name} · ${f.dmg.toLocaleString()} dmg`}>{inner}</div>
                            );
                        })}
                    </div>
                    {/* ── TOP THREE, THEN THE REST ON REQUEST ────────────────────────────────────────
                        Luke: "Have this show top 3 with option to expand collapse, collapse default."
                        The board grew past forty chips and pushed the fight itself off the screen on a
                        phone — the thing you came to the page to do was below a leaderboard. */}
                    {roster.length > shownRoster.length || boardOpen ? (
                        <button type="button" className="boss2-board-more"
                            aria-expanded={boardOpen}
                            onClick={() => setBoardOpen((v) => !v)}>
                            {boardOpen ? "Show less" : `Show all ${roster.length}`}
                        </button>
                    ) : null}
                    <p className="muted boss2-note">Damage converts to raffle tickets — {boss.ticketDivisor} dmg per 🎟️.</p>
                </div>
            ) : (
                <p className="muted boss2-note">Be the first to strike — the pack is warming up.</p>
            )}

            {victory ? (
                <div className="boss2-victory-overlay" onClick={() => setVictory(null)}>
                    <div className="boss2-vic-confetti" aria-hidden="true">
                        {Array.from({ length: 72 }).map((_, i) => (
                            <span key={i} style={{ left: `${(i * 89) % 100}%`, animationDelay: `${(i % 12) * 0.08}s`, background: ["#ffd75e", "#ff7ad0", "#5ce0c0", "#8fd8ff", "#ff9f1c"][i % 5] }} />
                        ))}
                    </div>
                    <div className="boss2-victory" onClick={(e) => e.stopPropagation()}>
                        <div className="boss2-victory-x">🏆</div>
                        <h3>☠️ {victory.name} slain!</h3>
                        <p className="muted">The whole pack brought it down!</p>
                        {(fighters || []).some((f) => f.spriteUrl) ? (
                            <div className="boss2-vic-heroes">
                                {(fighters || []).filter((f) => f.spriteUrl).slice(0, 10).map((f, i) => (
                                    <span key={f.id || i} className="boss2-vic-hero" style={{ animationDelay: `${(i % 5) * 0.12}s` }}>
                                        {/* eslint-disable-next-line @next/next/no-img-element */}
                                        <img src={f.spriteUrl} alt="" style={f.spriteFlip ? { transform: "scaleX(-1)" } : undefined} />
                                    </span>
                                ))}
                            </div>
                        ) : null}
                        <p className="boss2-vic-reward">🎁 You earned a 🎟️ spin token + a shot at loot — check your stash!</p>
                        <div style={{ display: "flex", gap: 8, justifyContent: "center", flexWrap: "wrap" }}>
                            {topMvp ? <BossFinalBlow mvp={topMvp} boss={{ name: victory.name || boss.name, imageUrl: boss.imageUrl }} /> : null}
                            <Link href="/marketplace/inventory" className="btn-gold">🎒 See your loot</Link>
                            <button type="button" className="pill" onClick={() => setVictory(null)}>A new boss rises →</button>
                        </div>
                    </div>
                </div>
            ) : null}

            {/* Your own "big hit" cinematic — auto-plays the instant you unleash a (non-killing) strike. */}
            {whack ? <BossFinalBlow key={whack.key} variant="strike" auto mvp={whack} boss={{ name: boss.name, imageUrl: boss.imageUrl }} onClose={() => setWhack(null)} /> : null}
        </div>
    );
}
