"use client";

import { useCallback, useEffect, useMemo, useState } from "react";

import Coin from "@/components/Coin";

// ── PET EXPEDITIONS ──────────────────────────────────────────────────────────────────────────────────────────
// One bottom sheet: the trips that are out, and a picker to send another (pet-expeditions.js). Opened from the
// pets page and from the farm. Read once when it opens; the countdowns tick locally and never call the server.

const RARITY_COLOR = { common: "#b9c2b0", rare: "#7fb8ff", epic: "#c58cff", legendary: "#ffb347", mythic: "#37f5c0", ascendant: "#ff7a3c", eternal: "#ff5cc8", celestial: "#a7f0ff", primordial: "#fffdf0" };
const ZONE_NAME = { fields: "The Far Fields", coast: "Driftwood Coast", mine: "The Old Workings" };
// Borrowed from the site menu: the farm, fishing and the mine are exactly what each place yields.
const ZONE_SPRITE = { fields: "/images/nav/farm.png", coast: "/images/nav/fishing.png", mine: "/images/nav/mining.png" };
const FIND_WORD = { fields: "crops", coast: "fish", mine: "parts" };
const CHEST_NAME = { wooden: "Wooden Chest", iron: "Iron Chest", gold: "Gold Chest" };
const ERRORS = {
    no_slot: "Every slot is in use. Collect or wait for a trip to come back.",
    one_borrow: "You already have a borrowed pet out. One at a time.",
    already_out: "That pet is already out.",
    not_lendable: "That pet isn't available to borrow any more.",
    nothing_ready: "Nothing is back yet.",
};

// What this pet brings back from the chosen place and trip length. Green when it is at home there.
function Haul({ h, zone }) {
    if (!h) return null;
    return (
        <div style={{ marginTop: 4, fontSize: 11, fontWeight: 700, color: "#f4ead2", display: "flex", flexDirection: "column", alignItems: "center", gap: 1 }}>
            <span>{h.finds} {FIND_WORD[zone]}</span>
            <span style={{ display: "inline-flex", alignItems: "center", gap: 3, color: "#ffd75e" }}><Coin /> {h.gold.toLocaleString()}</span>
        </div>
    );
}

function fmtLeft(ms) {
    const s = Math.max(0, Math.ceil(ms / 1000));
    const h = Math.floor(s / 3600);
    const m = Math.floor((s % 3600) / 60);
    if (h) return `${h}h ${m}m`;
    if (m) return `${m}m ${s % 60}s`;
    return `${s}s`;
}

function PetPic({ sprite, name, size = 44 }) {
    return sprite
        // eslint-disable-next-line @next/next/no-img-element
        ? <img src={sprite} alt={name || ""} width={size} height={size} style={{ objectFit: "contain", flex: "0 0 auto" }} />
        : <span aria-hidden="true" style={{ width: size, height: size, flex: "0 0 auto", borderRadius: 10, background: "rgba(255,255,255,0.08)", display: "inline-block" }} />;
}

const chip = (on) => ({
    flex: 1, padding: "8px 8px", borderRadius: 10, fontWeight: 800, fontSize: 12.5, cursor: "pointer",
    border: on ? "1px solid #d9b25a" : "1px solid rgba(255,255,255,0.15)",
    background: on ? "rgba(217,178,90,0.18)" : "transparent", color: on ? "#ffe6a6" : "inherit",
});

export default function PetExpeditions({ onClose, onWallet }) {
    const [data, setData] = useState(null);
    const [busy, setBusy] = useState(null);
    const [note, setNote] = useState(null);
    const [haul, setHaul] = useState(null);
    const [zone, setZone] = useState("fields");
    const [hours, setHours] = useState(8);
    const [source, setSource] = useState("mine");
    const [now, setNow] = useState(() => Date.now());

    useEffect(() => {
        let alive = true;
        fetch("/api/marketplace/pets/expeditions", { cache: "no-store" })
            .then((r) => (r.ok ? r.json() : null))
            .then((d) => { if (alive) setData(d || { trips: [], pets: [], borrowable: [], slots: 3, used: 0 }); })
            .catch(() => { if (alive) setData({ trips: [], pets: [], borrowable: [], slots: 3, used: 0 }); });
        return () => { alive = false; };
    }, []);

    // Local clock for the countdowns only. Stops while the tab is hidden.
    useEffect(() => {
        const tick = () => { if (!document.hidden) setNow(Date.now()); };
        const t = setInterval(tick, 1000);
        return () => clearInterval(t);
    }, []);

    const act = useCallback(async (body, key) => {
        setBusy(key);
        setNote(null);
        const r = await fetch("/api/marketplace/pets/expeditions", {
            method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body),
        }).then((x) => x.json()).catch(() => null);
        setBusy(null);
        if (r?.ok) {
            setData((d) => ({ ...d, ...r }));
            if (r.goldAfter != null) onWallet?.(r.goldAfter);
            if (r.results?.length) setHaul(r.results);
            return r;
        }
        setNote(ERRORS[r?.error] || "That didn't go through.");
        return null;
    }, [onWallet]);

    const trips = useMemo(() => (data?.trips || []).map((t) => ({ ...t, left: new Date(t.endsAt).getTime() - now })), [data?.trips, now]);
    const readyCount = trips.filter((t) => t.left <= 0).length;
    const free = Math.max(0, (data?.slots || 0) - trips.length);
    const pets = useMemo(() => (data?.pets || []).filter((p) => !p.away)
        .sort((a, b) => (b.home === zone) - (a.home === zone)), [data?.pets, zone]);
    const lend = useMemo(() => (data?.borrowable || []).slice()
        .sort((a, b) => (b.home === zone) - (a.home === zone)), [data?.borrowable, zone]);

    return (
        <div onClick={onClose} role="presentation" style={{ position: "fixed", inset: 0, zIndex: 10001, background: "rgba(0,0,0,0.55)", display: "grid", placeItems: "end center" }}>
            <div onClick={(e) => e.stopPropagation()} role="dialog" aria-label="Pet expeditions"
                style={{ width: "100%", maxWidth: 560, maxHeight: "86dvh", display: "flex", flexDirection: "column", borderRadius: "18px 18px 0 0", background: "var(--card-bg,#17181c)", border: "2px solid #d9b25a", borderBottom: "none", boxShadow: "0 -12px 40px rgba(0,0,0,0.5)" }}>
                <div style={{ padding: "14px 16px 10px", borderBottom: "1px solid rgba(255,255,255,0.1)", display: "flex", alignItems: "center", gap: 10 }}>
                    <strong style={{ fontSize: 17 }}>Expeditions</strong>
                    {data ? <span className="muted" style={{ fontSize: 12 }}>{trips.length} of {data.slots} out</span> : null}
                    <button type="button" onClick={onClose} style={{ marginLeft: "auto", background: "none", border: "none", color: "inherit", fontSize: 13, fontWeight: 700, cursor: "pointer", opacity: 0.75 }}>Close</button>
                </div>

                <div style={{ overflowY: "auto", padding: "12px 16px 20px" }}>
                    {!data ? <div className="muted" style={{ textAlign: "center", padding: 20 }}>Loading…</div> : null}
                    {note ? (
                        <div style={{ marginBottom: 10, padding: "8px 10px", borderRadius: 10, fontWeight: 700, fontSize: 13, background: "rgba(255,120,120,0.12)", border: "1px solid rgba(255,120,120,0.45)" }}>{note}</div>
                    ) : null}

                    {haul ? (
                        <div style={{ marginBottom: 12, padding: 12, borderRadius: 12, background: "rgba(120,220,120,0.10)", border: "1px solid rgba(120,220,120,0.45)" }}>
                            <div style={{ display: "flex", alignItems: "center", gap: 8, marginBottom: 6 }}>
                                <strong style={{ fontSize: 14 }}>They&rsquo;re back</strong>
                                <button type="button" onClick={() => setHaul(null)} style={{ marginLeft: "auto", background: "none", border: "none", color: "inherit", opacity: 0.7, cursor: "pointer", fontWeight: 700 }}>OK</button>
                            </div>
                            {haul.map((h) => (
                                <div key={h.id} style={{ fontSize: 12.5, marginTop: 6 }}>
                                    <b>{h.name}</b> <span className="muted">from {ZONE_NAME[h.zone]}{h.suited ? " (at home there)" : ""}</span>
                                    <div style={{ marginTop: 2 }}>
                                        {[
                                            ...(h.items || []).map((i) => `${i.qty} ${i.name}`),
                                            h.seed ? `a ${h.seed.name} seed` : null,
                                            h.chest ? `a ${CHEST_NAME[h.chest] || "chest"}` : null,
                                            h.gold ? `${Number(h.gold).toLocaleString()} gold` : null,
                                            `+${h.petXp} pet XP${h.leveled ? `, now level ${h.level}` : ""}`,
                                        ].filter(Boolean).join(" · ")}
                                    </div>
                                </div>
                            ))}
                        </div>
                    ) : null}

                    {data ? (
                        <>
                            {trips.length ? (
                                <div style={{ display: "flex", alignItems: "center", margin: "0 0 8px" }}>
                                    <strong style={{ fontSize: 14 }}>Out now</strong>
                                    {readyCount ? (
                                        <button type="button" disabled={busy != null} onClick={() => act({ action: "claim" }, "claim")}
                                            style={{ marginLeft: "auto", padding: "7px 14px", borderRadius: 9, fontWeight: 800, fontSize: 13, border: "none", cursor: "pointer", background: "#2fae72", color: "#fff" }}>
                                            {busy === "claim" ? "Collecting…" : `Collect ${readyCount}`}
                                        </button>
                                    ) : null}
                                </div>
                            ) : null}
                            {trips.map((t) => (
                                <div key={t.id} style={{ display: "flex", alignItems: "center", gap: 10, marginBottom: 8, padding: 10, borderRadius: 12, background: "rgba(255,255,255,0.04)", border: `1px solid ${t.left <= 0 ? "rgba(120,220,120,0.6)" : "rgba(255,255,255,0.12)"}` }}>
                                    <PetPic sprite={t.sprite} name={t.name} />
                                    <div style={{ minWidth: 0 }}>
                                        <div style={{ fontWeight: 800, fontSize: 13.5, color: RARITY_COLOR[t.rarity] }}>{t.name} <span className="muted" style={{ fontWeight: 600, fontSize: 12 }}>Lv{t.level}</span></div>
                                        <div className="muted" style={{ fontSize: 12 }}>{ZONE_NAME[t.zone]} · {t.hours}h{t.borrowedFrom ? ` · borrowed from ${t.borrowedFrom}` : ""}</div>
                                    </div>
                                    <div style={{ marginLeft: "auto", textAlign: "right" }}>
                                        {t.left <= 0
                                            ? <span style={{ fontWeight: 800, fontSize: 13, color: "#8fe39a" }}>Back</span>
                                            : (
                                                <>
                                                    <div style={{ fontWeight: 800, fontSize: 13 }}>{fmtLeft(t.left)}</div>
                                                    <button type="button" disabled={busy != null} onClick={() => act({ action: "recall", id: t.id }, `r${t.id}`)}
                                                        style={{ background: "none", border: "none", color: "inherit", opacity: 0.6, fontSize: 11.5, cursor: "pointer", padding: 0 }}>Call back</button>
                                                </>
                                            )}
                                    </div>
                                </div>
                            ))}

                            <div style={{ marginTop: trips.length ? 14 : 0 }}>
                                <strong style={{ fontSize: 14 }}>Send a pet</strong>
                                {free <= 0 ? (
                                    <div className="muted" style={{ fontSize: 12.5, padding: "6px 0 10px" }}>
                                        All {data.slots} slots are in use. Placing a Petting Stand on your farm adds a slot.
                                    </div>
                                ) : (
                                    <>
                                        <div style={{ display: "flex", gap: 6, marginBottom: 6 }}>
                                            {(data.zones || []).map((z) => (
                                                <button key={z.id} type="button" onClick={() => setZone(z.id)} style={{ ...chip(zone === z.id), display: "inline-flex", alignItems: "center", gap: 5 }}>
                                                    {/* eslint-disable-next-line @next/next/no-img-element */}
                                                    <img src={ZONE_SPRITE[z.id]} alt="" width={20} height={20} style={{ objectFit: "contain" }} />{z.name}
                                                </button>
                                            ))}
                                        </div>
                                        <div className="muted" style={{ fontSize: 12, margin: "0 0 8px" }}>{(data.zones || []).find((z) => z.id === zone)?.blurb}</div>
                                        <div style={{ display: "flex", gap: 6, marginBottom: 10 }}>
                                            {(data.durations || []).map((d) => <button key={d.hours} type="button" onClick={() => setHours(d.hours)} style={chip(hours === d.hours)}>{d.label}{d.chest ? ` · ${d.chest}% chest` : ""}</button>)}
                                        </div>
                                        <div style={{ display: "flex", gap: 6, marginBottom: 10 }}>
                                            <button type="button" onClick={() => setSource("mine")} style={chip(source === "mine")}>Your pets</button>
                                            <button type="button" onClick={() => setSource("borrow")} style={chip(source === "borrow")}>Borrow a friend&rsquo;s</button>
                                        </div>
                                        {source === "mine" ? (
                                            pets.length ? (
                                                <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fill, minmax(96px, 1fr))", gap: 8 }}>
                                                    {pets.map((p) => (
                                                        <button key={p.id} type="button" disabled={busy != null}
                                                            onClick={() => act({ action: "send", petId: p.id, zone, hours }, `s${p.id}`)}
                                                            style={{ padding: 8, borderRadius: 12, cursor: "pointer", color: "inherit", textAlign: "center",
                                                                background: "rgba(255,255,255,0.04)", border: `1px solid ${p.home === zone ? "rgba(120,220,120,0.6)" : "rgba(255,255,255,0.12)"}` }}>
                                                            <div style={{ display: "flex", justifyContent: "center" }}><PetPic sprite={p.sprite} name={p.name} size={48} /></div>
                                                            <div style={{ fontWeight: 800, fontSize: 12, marginTop: 4, color: RARITY_COLOR[p.rarity] }}>{busy === `s${p.id}` ? "Sending…" : p.name}</div>
                                                            <div className="muted" style={{ fontSize: 11 }}>Lv{p.level}{p.home === zone ? " · at home" : ""}</div>
                                                            <Haul h={p.haul?.[zone]?.[hours]} zone={zone} />
                                                        </button>
                                                    ))}
                                                </div>
                                            ) : <div className="muted" style={{ fontSize: 12.5 }}>Every pet you own is already out.</div>
                                        ) : data.borrowOut ? (
                                            <div className="muted" style={{ fontSize: 12.5 }}>You already have a borrowed pet out. One at a time.</div>
                                        ) : lend.length ? (
                                            <>
                                                <p className="muted" style={{ margin: "0 0 8px", fontSize: 12 }}>
                                                    You keep the haul. Their pet gets half the XP and they get a cut of the gold.
                                                </p>
                                                <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fill, minmax(96px, 1fr))", gap: 8 }}>
                                                    {lend.map((p) => (
                                                        <button key={`${p.ownerId}:${p.petId}`} type="button" disabled={busy != null}
                                                            onClick={() => act({ action: "send", petId: p.petId, ownerId: p.ownerId, zone, hours }, `b${p.ownerId}`)}
                                                            style={{ padding: 8, borderRadius: 12, cursor: "pointer", color: "inherit", textAlign: "center",
                                                                background: "rgba(255,255,255,0.04)", border: `1px solid ${p.home === zone ? "rgba(120,220,120,0.6)" : "rgba(255,255,255,0.12)"}` }}>
                                                            <div style={{ display: "flex", justifyContent: "center" }}><PetPic sprite={p.sprite} name={p.name} size={48} /></div>
                                                            <div style={{ fontWeight: 800, fontSize: 12, marginTop: 4, color: RARITY_COLOR[p.rarity] }}>{busy === `b${p.ownerId}` ? "Sending…" : p.name}</div>
                                                            <div className="muted" style={{ fontSize: 11, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>{p.ownerName}</div>
                                                            <div className="muted" style={{ fontSize: 11 }}>Lv{p.level}{p.home === zone ? " · at home" : ""}</div>
                                                            <Haul h={p.haul?.[zone]?.[hours]} zone={zone} />
                                                        </button>
                                                    ))}
                                                </div>
                                            </>
                                        ) : <div className="muted" style={{ fontSize: 12.5 }}>Nobody has a pet out to lend right now.</div>}
                                    </>
                                )}
                            </div>
                        </>
                    ) : null}
                </div>
            </div>
        </div>
    );
}
