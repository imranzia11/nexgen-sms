"use client";

import { useEffect, useState, type CSSProperties } from "react";
import { createPortal } from "react-dom";
import { startCall, sendDigit, hangUp, subscribeCall, type CallState } from "../lib/voiceClient";
import { toE164 } from "../lib/phone";

// Number pad. Two uses in one:
//  - no call: type or tap a number and press Call
//  - during a call: every key press is sent to the other side (to answer
//    phone menus such as "press 1"), and shown in the small history line
// Opens from the "Dial pad" button, or from the Keypad button in the call panel
// (window event "open-dialpad").

const KEYS: { d: string; sub?: string }[] = [
  { d: "1" }, { d: "2", sub: "ABC" }, { d: "3", sub: "DEF" },
  { d: "4", sub: "GHI" }, { d: "5", sub: "JKL" }, { d: "6", sub: "MNO" },
  { d: "7", sub: "PQRS" }, { d: "8", sub: "TUV" }, { d: "9", sub: "WXYZ" },
  { d: "*" }, { d: "0", sub: "+" }, { d: "#" },
];

export function openDialPad() {
  window.dispatchEvent(new Event("open-dialpad"));
}

export function DialPadButton({ style }: { style?: CSSProperties }) {
  return (
    <button type="button" onClick={openDialPad} style={style}>
      Dial pad
    </button>
  );
}

export default function DialPad() {
  const [open, setOpen] = useState(false);
  const [call, setCall] = useState<CallState | null>(null);
  const [number, setNumber] = useState("");
  const [sent, setSent] = useState("");

  useEffect(() => subscribeCall(setCall), []);
  useEffect(() => {
    const handler = () => setOpen(true);
    window.addEventListener("open-dialpad", handler);
    return () => window.removeEventListener("open-dialpad", handler);
  }, []);

  const inCall = call?.status === "in-call";
  const busy = !!call && call.status !== "idle" && call.status !== "ended" && call.status !== "error";

  // Keyboard digits while the pad is open.
  useEffect(() => {
    if (!open) return;
    const onKey = (e: KeyboardEvent) => {
      const t = e.target as HTMLElement | null;
      if (t && t.tagName === "INPUT") return;
      if (/^[0-9*#]$/.test(e.key)) press(e.key);
      else if (e.key === "Backspace" && !inCall) setNumber((n) => n.slice(0, -1));
      else if (e.key === "Escape") setOpen(false);
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  });

  function press(d: string) {
    if (inCall) {
      if (sendDigit(d)) setSent((s) => (s + d).slice(-24));
    } else if (!busy) {
      setNumber((n) => (n + d).slice(0, 20));
    }
  }

  function dial() {
    const n = number.trim();
    if (!n) return;
    setSent("");
    void startCall(toE164(n));
  }

  if (!open) return null;

  return createPortal(
    <div
      onClick={() => setOpen(false)}
      style={{
        position: "fixed",
        inset: 0,
        zIndex: 9000,
        background: "rgba(15,23,42,0.45)",
        display: "flex",
        alignItems: "center",
        justifyContent: "center",
        padding: 16,
      }}
    >
      <div
        onClick={(e) => e.stopPropagation()}
        style={{
          width: 320,
          maxWidth: "100%",
          background: "#fff",
          color: "#0f172a",
          borderRadius: 24,
          padding: 20,
          boxShadow: "0 30px 80px rgba(0,0,0,0.35)",
          display: "grid",
          gridTemplateColumns: "minmax(0, 1fr)",
          gap: 14,
        }}
      >
        <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center" }}>
          <div style={{ fontSize: 18, fontWeight: 900 }}>
            {inCall ? "Keypad - on call" : "Dial pad"}
          </div>
          <button type="button" onClick={() => setOpen(false)} style={closeStyle} aria-label="Close">
            ×
          </button>
        </div>

        {inCall ? (
          <div style={displayStyle}>
            <div style={{ fontSize: 13, color: "#64748b" }}>{call?.to}</div>
            <div style={{ fontSize: 22, fontWeight: 900, minHeight: 28, letterSpacing: 2 }}>
              {sent || "Press keys to send"}
            </div>
          </div>
        ) : (
          <div style={{ display: "flex", gap: 8 }}>
            <input
              value={number}
              onChange={(e) => setNumber(e.target.value.replace(/[^0-9+*#()\- ]/g, ""))}
              onKeyDown={(e) => e.key === "Enter" && dial()}
              placeholder="Enter number"
              size={1}
              inputMode="tel"
              style={{
                flex: 1,
                minWidth: 0,
                width: "100%",
                border: "2px solid #e2e8f0",
                borderRadius: 14,
                padding: "12px 14px",
                fontSize: 20,
                fontWeight: 800,
                color: "#0f172a",
              }}
            />
            <button
              type="button"
              onClick={() => setNumber((n) => n.slice(0, -1))}
              style={{ ...closeStyle, width: 48, height: 48, borderRadius: 14 }}
              aria-label="Delete"
            >
              ⌫
            </button>
          </div>
        )}

        <div style={{ display: "grid", gridTemplateColumns: "repeat(3, minmax(0, 1fr))", gap: 10 }}>
          {KEYS.map((k) => (
            <button
              key={k.d}
              type="button"
              disabled={busy && !inCall}
              onClick={() => press(k.d)}
              style={{
                height: 62,
                borderRadius: 16,
                border: "none",
                background: "#f1f5f9",
                cursor: busy && !inCall ? "not-allowed" : "pointer",
                display: "grid",
                placeItems: "center",
                alignContent: "center",
                color: "#0f172a",
              }}
            >
              <span style={{ fontSize: 24, fontWeight: 900, lineHeight: 1 }}>{k.d}</span>
              <span style={{ fontSize: 9, fontWeight: 700, color: "#64748b", height: 11 }}>
                {k.sub || ""}
              </span>
            </button>
          ))}
        </div>

        {inCall || busy ? (
          <button type="button" onClick={hangUp} style={{ ...actionStyle, background: "#dc2626" }}>
            Hang up
          </button>
        ) : (
          <button
            type="button"
            onClick={dial}
            disabled={!number.trim()}
            style={{ ...actionStyle, background: "#16a34a", opacity: number.trim() ? 1 : 0.5 }}
          >
            Call
          </button>
        )}
      </div>
    </div>,
    document.body
  );
}

const closeStyle: CSSProperties = {
  border: "none",
  background: "#f1f5f9",
  borderRadius: "50%",
  width: 34,
  height: 34,
  fontSize: 18,
  fontWeight: 900,
  cursor: "pointer",
  color: "#0f172a",
};

const displayStyle: CSSProperties = {
  border: "2px solid #e2e8f0",
  borderRadius: 14,
  padding: "10px 14px",
  textAlign: "center",
};

const actionStyle: CSSProperties = {
  border: "none",
  borderRadius: 16,
  padding: "14px",
  fontSize: 17,
  fontWeight: 900,
  color: "#fff",
  cursor: "pointer",
};
