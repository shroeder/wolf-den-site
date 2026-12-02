"use client";

import { useCallback, useEffect, useState } from "react";

import Coin from "@/components/Coin";

// ── TOWN ORDERS + SEED ALMANAC ───────────────────────────────────────────────────────────────────────────────
// One bottom sheet, two tabs. Orders: three crop requests a day, filled from the pantry (farm-orders.js).
// Almanac: every crossbred crop, its two parents always shown, its own name and art once you have bred it
// (getAlmanac in farm-crops.js). Read once when the sheet opens — never polled.

const RARITY_COLOR = { common: "#b9c2b0", rare: "#7fb8ff", epic: "#c58cff", legendary: "#ffb347", mythic: "#ff6fb5" };
const CHEST_NAME = { wooden: "Wooden Chest", iron: "Iron Chest", gold: "Gold Chest" };
const ERRORS = { missing_crops: "You don't have all of those crops yet.", already_delivered: "That order is already filled.", no_order: "That order has expired. Reopen the board." };

function fmtLeft(secs) {
    const s = Math.max(0, Number(secs) || 0);
    const h = Math.floor(s / 3600);
    const m = Math.floor((s % 3600) / 60);
    return h ? `${h}h ${m}m` : `${m}m`;
}

function CropChip({ sprite, name, size = 30 }) {
    return sprite
        // eslint-disable-next-line @next/next/no-img-element
        ? <img src={sprite} alt={name || ""} width={size} height={size} style={{ objectFit: "contain", flex: "0 0 auto" }} />
        : <span aria-hidden="true" style={{ width: size, height: size, flex: "0 0 auto", borderRadius: 8, background: "rgba(255,255,255,0.08)", display: "inline-block" }} />;
}

export default function FarmBoard({ onClose, onWallet }) {
    const [tab, setTab] = useState("orders");
    const [data, setData] = useState(null);
    const [busy, setBusy] = useState(null);
    const [note, setNote] = useState(null);

    useEffect(() => {
        let alive = true;
        fetch("/api/marketplace/farm?board=1", { cache: "no-store" })
            .then((r) => (r.ok ? r.json() : null))
            .then((d) => { if (alive) setData(d || { orders: [], almanac: null }); })
            .catch(() => { if (alive) setData({ orders: [], almanac: null }); });
        return () => { alive = false; };
    }, []);

    const deliver = useCallback(async (slot) => {
        setBusy(slot);
        setNote(null);
        const r = await fetch("/api/marketplace/farm", {
            method: "POST", headers: { "content-type": "application/json" },
            body: JSON.stringify({ action: "order_deliver", slot }),
        }).then((x) => x.json()).catch(() => null);
        setBusy(null);
        if (r?.ok) {
            setData((d) => ({ ...d, orders: r.orders || d?.orders, resetInSecs: r.resetInSecs ?? d?.resetInSecs }));
            if (r.goldAfter != null) onWallet?.(r.goldAfter);
            const rw = r.reward || {};
            setNote({ ok: true, text: `Delivered! +${Number(rw.gold || 0).toLocaleString()} gold, +${rw.xp || 0} XP${rw.chest ? ` and a ${CHEST_NAME[rw.chest] || "chest"}` : ""}.` });
        } else {
            setNote({ ok: false, text: ERRORS[r?.error] || "That didn't go through." });
        }
    }, [onWallet]);

    const orders = data?.orders || [];
    const alm = data?.almanac;
    return (
        <div onClick={onClose} role="presentation" style={{ position: "fixed", inset: 0, zIndex: 10001, background: "rgba(0,0,0,0.55)", display: "grid", placeItems: "end center" }}>
            <div onClick={(e) => e.stopPropagation()} role="dialog" aria-label="Town orders and seed almanac"
                style={{ width: "100%", maxWidth: 560, maxHeight: "82dvh", display: "flex", flexDirection: "column", borderRadius: "18px 18px 0 0", background: "var(--card-bg,#17181c)", border: "2px solid #d9b25a", borderBottom: "none", boxShadow: "0 -12px 40px rgba(0,0,0,0.5)" }}>
                <div style={{ padding: "14px 16px 8px", borderBottom: "1px solid rgba(255,255,255,0.1)" }}>
                    <div style={{ display: "flex", alignItems: "center", gap: 10 }}>
                        <strong style={{ fontSize: 17 }}>{tab === "orders" ? "Town Orders" : "Seed Almanac"}</strong>
                        {tab === "orders" && data?.resetInSecs != null
                            ? <span className="muted" style={{ marginLeft: "auto", fontSize: 12 }}>New orders in {fmtLeft(data.resetInSecs)}</span>
                            : tab === "almanac" && alm ? <span className="muted" style={{ marginLeft: "auto", fontSize: 12 }}>{alm.found} of {alm.total} bred</span> : <span style={{ marginLeft: "auto" }} />}
                        <button type="button" onClick={onClose} style={{ background: "none", border: "none", color: "inherit", fontSize: 13, fontWeight: 700, cursor: "pointer", opacity: 0.75 }}>Close</button>
                    </div>
                    <div style={{ display: "flex", gap: 6, marginTop: 10 }}>
                        {[["orders", "Orders"], ["almanac", "Almanac"]].map(([k, label]) => (
                            <button key={k} type="button" onClick={() => setTab(k)}
                                style={{ flex: 1, padding: "8px 10px", borderRadius: 10, fontWeight: 800, fontSize: 13, cursor: "pointer",
                                    border: tab === k ? "1px solid #d9b25a" : "1px solid rgba(255,255,255,0.15)",
                                    background: tab === k ? "rgba(217,178,90,0.18)" : "transparent", color: tab === k ? "#ffe6a6" : "inherit" }}>{label}</button>
                        ))}
                    </div>
                </div>

                <div style={{ overflowY: "auto", padding: "12px 16px 20px" }}>
                    {!data ? <div className="muted" style={{ textAlign: "center", padding: 20 }}>Loading…</div> : null}
                    {note ? (
                        <div style={{ marginBottom: 10, padding: "8px 10px", borderRadius: 10, fontWeight: 700, fontSize: 13,
                            background: note.ok ? "rgba(120,220,120,0.12)" : "rgba(255,120,120,0.12)",
                            border: `1px solid ${note.ok ? "rgba(120,220,120,0.45)" : "rgba(255,120,120,0.45)"}` }}>{note.text}</div>
                    ) : null}

                    {data && tab === "orders" ? (
                        <>
                            <p className="muted" style={{ margin: "0 0 10px", fontSize: 12.5 }}>
                                Three requests a day, filled from the crops in your pantry. Plant for the board.
                            </p>
                            {orders.map((o) => (
                                <div key={o.slot} style={{ marginBottom: 10, padding: 12, borderRadius: 12, opacity: o.delivered ? 0.55 : 1,
                                    background: "rgba(255,255,255,0.04)", border: `1px solid ${o.ready ? "rgba(120,220,120,0.6)" : "rgba(255,255,255,0.12)"}` }}>
                                    <div style={{ display: "flex", alignItems: "baseline", gap: 8 }}>
                                        <strong style={{ fontSize: 14 }}>{o.label}</strong>
                                        <span className="muted" style={{ fontSize: 12 }}>for {o.customer}</span>
                                    </div>
                                    <div style={{ display: "flex", flexDirection: "column", gap: 6, margin: "8px 0" }}>
                                        {o.items.map((i) => (
                                            <div key={i.crop} style={{ display: "flex", alignItems: "center", gap: 8 }}>
                                                <CropChip sprite={i.sprite} name={i.name} />
                                                <span style={{ fontWeight: 700, color: RARITY_COLOR[i.rarity] }}>{i.qty} {i.name}</span>
                                                <span style={{ marginLeft: "auto", fontSize: 12.5, fontWeight: 800, color: i.have >= i.qty ? "#8fe39a" : "#ff9a9a" }}>
                                                    {Math.min(i.have, i.qty)}/{i.qty}
                                                </span>
                                            </div>
                                        ))}
                                    </div>
                                    <div style={{ display: "flex", alignItems: "center", gap: 8, flexWrap: "wrap" }}>
                                        <span style={{ fontSize: 12.5, fontWeight: 800, color: "#ffd75e", display: "inline-flex", alignItems: "center", gap: 4 }}><Coin /> {Number(o.reward?.gold || 0).toLocaleString()}</span>
                                        <span className="muted" style={{ fontSize: 12.5 }}>+{o.reward?.xp || 0} XP</span>
                                        {o.reward?.chest ? <span className="muted" style={{ fontSize: 12.5 }}>{CHEST_NAME[o.reward.chest] || "Chest"}</span> : null}
                                        <button type="button" disabled={!o.ready || busy != null} onClick={() => deliver(o.slot)}
                                            style={{ marginLeft: "auto", padding: "7px 14px", borderRadius: 9, fontWeight: 800, fontSize: 13, border: "none",
                                                cursor: o.ready && busy == null ? "pointer" : "default",
                                                background: o.delivered ? "rgba(255,255,255,0.1)" : o.ready ? "#2fae72" : "rgba(255,255,255,0.1)",
                                                color: o.ready || o.delivered ? "#fff" : "rgba(255,255,255,0.5)" }}>
                                            {o.delivered ? "Filled" : busy === o.slot ? "Delivering…" : "Deliver"}
                                        </button>
                                    </div>
                                </div>
                            ))}
                        </>
                    ) : null}

                    {data && tab === "almanac" ? (
                        <>
                            <p className="muted" style={{ margin: "0 0 10px", fontSize: 12.5 }}>
                                Grow both parents at once, then harvest one while the other is still planted. More of the partner crop, better odds.
                            </p>
                            <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fill, minmax(150px, 1fr))", gap: 8 }}>
                                {(alm?.entries || []).map((e) => (
                                    <div key={e.id} style={{ padding: 10, borderRadius: 12, background: "rgba(255,255,255,0.04)",
                                        border: `1px solid ${e.found ? RARITY_COLOR[e.rarity] : "rgba(255,255,255,0.12)"}` }}>
                                        <div style={{ display: "flex", justifyContent: "center", minHeight: 56 }}>
                                            {e.found && e.sprite
                                                // eslint-disable-next-line @next/next/no-img-element
                                                ? <img src={e.sprite} alt={e.name} width={56} height={56} style={{ objectFit: "contain" }} />
                                                : <span style={{ display: "inline-flex", alignItems: "center", gap: 2, opacity: 0.85 }}>
                                                    <CropChip sprite={e.parents[0].sprite} name={e.parents[0].name} size={40} />
                                                    <CropChip sprite={e.parents[1].sprite} name={e.parents[1].name} size={40} />
                                                </span>}
                                        </div>
                                        <div style={{ textAlign: "center", fontWeight: 800, fontSize: 13, marginTop: 6, color: e.found ? RARITY_COLOR[e.rarity] : "rgba(255,255,255,0.55)" }}>
                                            {e.found ? e.name : `Unknown ${e.rarity}`}
                                        </div>
                                        <div className="muted" style={{ textAlign: "center", fontSize: 11.5, marginTop: 4 }}>
                                            {e.parents[0].name} + {e.parents[1].name}
                                        </div>
                                    </div>
                                ))}
                            </div>
                        </>
                    ) : null}
                </div>
            </div>
        </div>
    );
}
