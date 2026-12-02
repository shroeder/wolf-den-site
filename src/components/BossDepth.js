"use client";

import { useState } from "react";

// ── BOSS DEPTH ON THE FIGHT SCREEN (boss-parts.js) ───────────────────────────────────────────────────────────
// The weak-point picker that sits above the strike button, and the relic shelf below the fight. Numbers rather
// than rules: each part card shows what aiming there does to YOUR strikes, worked out from your own crit chance
// and element match, so the right pick is visible instead of explained.

const PART_ART = { head: "/images/boss/part-head.png", hide: "/images/boss/part-hide.png", legs: "/images/boss/part-legs.png" };
const SHARD_ART = "/images/boss/relic-shard.png";

const fmtPct = (n) => `${n > 0 ? "+" : ""}${n}%`;

/** Three cards: pick where your strikes land. `parts` from the boss, `targets` from you. */
export function BossWeakPoints({ parts = [], targets = [], value, onChange, disabled = false }) {
    if (!parts.length) return null;
    const pctFor = (k) => targets.find((t) => t.key === k)?.pct ?? null;
    return (
        <div style={{ width: "100%", maxWidth: 520, margin: "0 auto 10px" }}>
            <div style={{ fontSize: "0.72rem", fontWeight: 800, letterSpacing: "0.05em", color: "#cdbfa6", textAlign: "center", marginBottom: 6 }}>AIM AT</div>
            <div style={{ display: "grid", gridTemplateColumns: "repeat(3, 1fr)", gap: 6 }}>
                {parts.map((p) => {
                    const on = value === p.key;
                    const pct = pctFor(p.key);
                    const fill = Math.min(100, Math.round((p.dealt / Math.max(1, p.need)) * 100));
                    return (
                        <button key={p.key} type="button" disabled={disabled} onClick={() => onChange?.(p.key)} aria-pressed={on}
                            style={{
                                display: "flex", flexDirection: "column", alignItems: "center", gap: 3, padding: "8px 4px 7px",
                                borderRadius: 12, cursor: disabled ? "default" : "pointer", color: "#f4ead2", font: "inherit",
                                background: on ? "rgba(255,215,94,0.14)" : "rgba(255,255,255,0.04)",
                                border: `1.5px solid ${on ? "#ffd75e" : p.broken ? "rgba(120,220,160,0.55)" : "rgba(255,255,255,0.14)"}`,
                            }}>
                            {/* eslint-disable-next-line @next/next/no-img-element */}
                            <img src={PART_ART[p.key]} alt="" width={36} height={36} style={{ objectFit: "contain" }} />
                            <span style={{ fontWeight: 800, fontSize: "0.86rem" }}>{p.name}</span>
                            {pct != null ? (
                                <span style={{ fontWeight: 800, fontSize: "0.8rem", color: pct > 0 ? "#8fe39a" : pct < 0 ? "#ff9a9a" : "#cdbfa6" }}>{fmtPct(pct)}</span>
                            ) : null}
                            {p.broken ? (
                                <span style={{ fontSize: "0.68rem", fontWeight: 700, color: "#8fe39a", lineHeight: 1.25, textAlign: "center" }}>{p.effectName}: {p.effect}</span>
                            ) : (
                                <span style={{ width: "86%", height: 5, borderRadius: 3, background: "rgba(255,255,255,0.12)", overflow: "hidden" }} title={`${fill}% to breaking`}>
                                    <span style={{ display: "block", width: `${fill}%`, height: "100%", background: "#e0443a" }} />
                                </span>
                            )}
                        </button>
                    );
                })}
            </div>
            {/* What a break does, said once and short, under the bars that lead to it. */}
            {parts.some((p) => !p.broken) ? (
                <div className="muted" style={{ fontSize: "0.72rem", textAlign: "center", marginTop: 5 }}>
                    Break one and everyone gets {parts.filter((p) => !p.broken).map((p) => p.effect.replace(/ for everyone$/, "")).join(", or ")}.
                </div>
            ) : null}
        </div>
    );
}

/** The relic shelf: what you have forged, and the bosses you hold shards of. */
export function BossRelics({ relics, relicPct = 0, weakness = null, onForged }) {
    const [busy, setBusy] = useState(null);
    const [note, setNote] = useState(null);
    if (!relics) return null;
    const { cost, shards = [], relics: kept = [] } = relics;
    if (!kept.length && !shards.length) return null;
    const forge = async (bossId) => {
        setBusy(bossId);
        setNote(null);
        const r = await fetch("/api/marketplace/boss/relic", {
            method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ bossId }),
        }).then((x) => x.json()).catch(() => null);
        setBusy(null);
        if (r?.ok) { onForged?.(r.relics); return; }
        setNote({ shards: "Not enough shards yet.", parts: `You need ${cost.parts} ${cost.partName}.`, already: "You already have that one." }[r?.error] || "That didn't go through.");
    };
    return (
        <div className="card" style={{ padding: 14 }}>
            <div style={{ display: "flex", alignItems: "baseline", gap: 8, flexWrap: "wrap", marginBottom: 8 }}>
                <h3 style={{ margin: 0 }}>Relics</h3>
                {weakness && relicPct > 0 ? (
                    <span style={{ fontWeight: 800, fontSize: "0.8rem", color: "#8fe39a" }}>+{relicPct}% strike damage vs this {weakness.label} boss</span>
                ) : null}
            </div>
            {note ? <div style={{ marginBottom: 8, fontSize: "0.8rem", fontWeight: 700, color: "#ff9a9a" }}>{note}</div> : null}
            {kept.length ? (
                <div style={{ display: "flex", flexWrap: "wrap", gap: 8, marginBottom: shards.length ? 12 : 0 }}>
                    {kept.map((r) => (
                        <div key={r.bossId} title={r.name} style={{ width: 70, textAlign: "center" }}>
                            <div style={{ width: 58, height: 58, margin: "0 auto", borderRadius: 12, display: "grid", placeItems: "center",
                                background: "rgba(255,255,255,0.05)", border: `1.5px solid ${r.element?.color || "rgba(255,255,255,0.2)"}` }}>
                                {/* eslint-disable-next-line @next/next/no-img-element */}
                                {r.imageUrl ? <img src={r.imageUrl} alt={r.name} width={50} height={50} style={{ objectFit: "contain" }} /> : null}
                            </div>
                            <div style={{ fontSize: "0.68rem", fontWeight: 700, marginTop: 3, color: r.element?.color || "#f4ead2", lineHeight: 1.2 }}>{r.element?.label || ""}</div>
                        </div>
                    ))}
                </div>
            ) : null}
            {shards.map((s) => (
                <div key={s.bossId} style={{ display: "flex", alignItems: "center", gap: 10, padding: "8px 0", borderTop: "1px solid rgba(255,255,255,0.07)" }}>
                    {/* eslint-disable-next-line @next/next/no-img-element */}
                    <img src={s.imageUrl || SHARD_ART} alt="" width={40} height={40} style={{ objectFit: "contain", flex: "0 0 auto" }} />
                    <div style={{ minWidth: 0, flex: 1 }}>
                        <div style={{ fontWeight: 800, fontSize: "0.88rem", color: "#f4ead2" }}>{s.name}</div>
                        <div style={{ display: "flex", alignItems: "center", gap: 4, fontSize: "0.78rem", color: "#cdbfa6" }}>
                            {/* eslint-disable-next-line @next/next/no-img-element */}
                            <img src={SHARD_ART} alt="" width={16} height={16} style={{ objectFit: "contain" }} />
                            {Math.min(s.n, cost.shards)}/{cost.shards}
                            <span style={{ opacity: 0.8 }}> · {cost.parts} {cost.partName}</span>
                        </div>
                    </div>
                    <button type="button" disabled={!s.canForge || busy != null} onClick={() => forge(s.bossId)}
                        style={{ padding: "7px 13px", borderRadius: 9, fontWeight: 800, fontSize: "0.82rem", border: "none",
                            cursor: s.canForge && busy == null ? "pointer" : "default",
                            background: s.canForge ? "#d9b25a" : "rgba(255,255,255,0.1)", color: s.canForge ? "#1b1408" : "rgba(255,255,255,0.5)" }}>
                        {busy === s.bossId ? "Forging…" : "Forge"}
                    </button>
                </div>
            ))}
            <div className="muted" style={{ fontSize: "0.72rem", marginTop: 6 }}>
                Each relic: +{relics.pctEach}% strike damage against a boss weak to its element, up to +{relics.pctCap}%.
            </div>
        </div>
    );
}
