"use client";

import { useCallback, useEffect, useState } from "react";

import Coin from "@/components/Coin";

// ── THIS WEEK'S TOWN COMMISSIONS (town-commissions.js) ───────────────────────────────────────────────────────
// Sits at the top of the Town Hall. Loaded once when the Hall opens and after each gift — never polled. Every
// number a member decides on is on the card: what it asks, what one pays you, how much of it you hold, how much
// more you may give, and what filling it does for the town.

const fmtLeft = (s) => {
    const d = Math.floor(s / 86400);
    const h = Math.floor((s % 86400) / 3600);
    return d > 0 ? `${d}d ${h}h` : `${Math.max(1, h)}h`;
};

const ERR = {
    none_held: "You don't have any of that.",
    your_share_done: "You've given your share of this one.",
    filled: "That one just filled.",
    try_again: "Someone got there first. Try again.",
};

export default function TownCommissions() {
    const [data, setData] = useState(null);
    const [busy, setBusy] = useState(null);
    const [note, setNote] = useState(null);

    const load = useCallback(async () => {
        const r = await fetch("/api/marketplace/town/commissions").then((x) => x.json()).catch(() => null);
        if (r?.commissions) setData(r);
    }, []);
    // eslint-disable-next-line react-hooks/set-state-in-effect
    useEffect(() => { load(); }, [load]);

    const give = async (slot, qty) => {
        setBusy(slot);
        setNote(null);
        const r = await fetch("/api/marketplace/town/commissions", {
            method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ slot, qty }),
        }).then((x) => x.json()).catch(() => null);
        setBusy(null);
        if (r?.ok) {
            if (r.commissions) setData(r);
            setNote({ slot, ok: true, text: r.fill ? `Filled! ${r.fill.project} got its building, and everyone who helped gets a chest.` : `+${r.gold.toLocaleString()} gold for ${r.given.toLocaleString()}.` });
            try { window.dispatchEvent(new Event("wolfden-hud-refresh")); } catch { /* ok */ }
        } else {
            setNote({ slot, ok: false, text: ERR[r?.error] || "That didn't go through." });
        }
    };

    if (!data?.commissions?.length) return null;
    const { chests } = data;
    return (
        <div className="tw-board-section">
            <div className="tw-board-title">This week&apos;s commissions<span className="tw-board-gold" style={{ fontWeight: 700 }}>{fmtLeft(data.endsInSecs)} left</span></div>
            <div style={{ display: "flex", alignItems: "center", gap: 6, flexWrap: "wrap", fontSize: "0.76rem", color: "#cdbfa6", margin: "0 2px 8px" }}>
                <span>Paid for every one you give. When one fills, helpers get</span>
                {chests?.helper?.art ? (
                    // eslint-disable-next-line @next/next/no-img-element
                    <img src={chests.helper.art} alt="" width={20} height={20} style={{ objectFit: "contain" }} />
                ) : null}
                <span>and the top giver gets</span>
                {chests?.top?.art ? (
                    // eslint-disable-next-line @next/next/no-img-element
                    <img src={chests.top.art} alt="" width={20} height={20} style={{ objectFit: "contain" }} />
                ) : null}
            </div>
            <div style={{ display: "grid", gap: 8 }}>
                {data.commissions.map((c) => {
                    const pct = Math.min(100, Math.round((c.have / Math.max(1, c.need)) * 100));
                    const you = c.you;
                    const canGive = you && !c.filled && you.room > 0 && you.held > 0;
                    const most = you ? Math.min(you.room, you.held) : 0;
                    const small = Math.min(10, most);
                    return (
                        <div key={c.slot} style={{ padding: 10, borderRadius: 12, background: "rgba(255,255,255,0.04)",
                            border: `1px solid ${c.filled ? "rgba(120,220,160,0.5)" : "rgba(255,255,255,0.1)"}` }}>
                            <div style={{ display: "flex", alignItems: "center", gap: 10 }}>
                                {c.sprite ? (
                                    // eslint-disable-next-line @next/next/no-img-element
                                    <img src={c.sprite} alt="" width={44} height={44} style={{ objectFit: "contain", flex: "0 0 auto" }} />
                                ) : null}
                                <div style={{ minWidth: 0, flex: 1 }}>
                                    <div style={{ display: "flex", justifyContent: "space-between", gap: 6, alignItems: "baseline" }}>
                                        <b style={{ fontSize: "0.92rem" }}>{c.name}</b>
                                        <span style={{ fontSize: "0.8rem", fontWeight: 800, color: c.filled ? "#8fe39a" : "#f4ead2" }}>
                                            {c.filled ? "Filled" : `${c.have.toLocaleString()} / ${c.need.toLocaleString()}`}
                                        </span>
                                    </div>
                                    <div style={{ height: 6, borderRadius: 3, background: "rgba(255,255,255,0.1)", overflow: "hidden", margin: "4px 0" }}>
                                        <span style={{ display: "block", width: `${pct}%`, height: "100%", background: c.filled ? "#5fc98a" : "#d9b25a" }} />
                                    </div>
                                    <div style={{ fontSize: "0.74rem", color: "#cdbfa6" }}>
                                        Builds {c.project.name}{c.worthPct ? ` · ${c.worthPct}% of its next level` : ""}
                                        {c.helpers ? ` · ${c.helpers} helping` : ""}
                                    </div>
                                </div>
                            </div>
                            {c.top.length ? (
                                <div style={{ fontSize: "0.72rem", color: "#cdbfa6", marginTop: 6 }}>
                                    Most: {c.top.map((t) => `${t.name} ${t.qty.toLocaleString()}`).join(" · ")}
                                </div>
                            ) : null}
                            {you && !c.filled ? (
                                <div style={{ display: "flex", alignItems: "center", gap: 6, flexWrap: "wrap", marginTop: 8 }}>
                                    <span style={{ fontSize: "0.76rem", color: "#cdbfa6", flex: "1 1 auto" }}>
                                        <Coin /> {c.perUnit} each · you have {you.held.toLocaleString()}
                                        {you.given ? ` · gave ${you.given.toLocaleString()}` : ""}
                                        {you.room <= 0 && you.given ? " (your share is done)" : ""}
                                    </span>
                                    {canGive && small > 0 && small < most ? (
                                        <button type="button" disabled={busy != null} onClick={() => give(c.slot, small)}
                                            style={{ padding: "6px 11px", borderRadius: 8, border: "1px solid rgba(255,255,255,0.2)", background: "rgba(255,255,255,0.06)", color: "#f4ead2", fontWeight: 800, fontSize: "0.8rem", cursor: "pointer" }}>
                                            Give {small}
                                        </button>
                                    ) : null}
                                    {canGive ? (
                                        <button type="button" disabled={busy != null} onClick={() => give(c.slot, most)}
                                            style={{ padding: "6px 11px", borderRadius: 8, border: "none", background: "#d9b25a", color: "#1b1408", fontWeight: 800, fontSize: "0.8rem", cursor: "pointer" }}>
                                            {busy === c.slot ? "Giving…" : `Give ${most.toLocaleString()}`}
                                        </button>
                                    ) : null}
                                </div>
                            ) : null}
                            {note?.slot === c.slot ? (
                                <div style={{ fontSize: "0.76rem", fontWeight: 700, marginTop: 6, color: note.ok ? "#8fe39a" : "#ff9a9a" }}>{note.text}</div>
                            ) : null}
                        </div>
                    );
                })}
            </div>
        </div>
    );
}
