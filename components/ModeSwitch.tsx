"use client";

import { useEffect, useRef } from "react";
import { usePathname, useRouter } from "next/navigation";
import { auth } from "../lib/firebase";
import type { WorkMode } from "../lib/mode";
import { routeForMode, setStoredMode } from "../lib/workMode";
import { subscribeCall } from "../lib/voiceClient";

// Messaging | Dialer switch for the sidebar.
export default function ModeSwitch({ current }: { current: WorkMode }) {
  const router = useRouter();
  const pathname = usePathname();
  const callActive = useRef(false);
  useEffect(
    () =>
      subscribeCall((s) => {
        callActive.current = s.status === "connecting" || s.status === "ringing" || s.status === "in-call";
      }),
    []
  );

  function go(mode: WorkMode) {
    if (mode === current) return;
    if (callActive.current && !window.confirm("A call is in progress. Switch anyway?")) return;
    const uid = auth.currentUser?.uid;
    if (uid) setStoredMode(uid, mode);

    // On the workspace page itself, change the address without reloading the
    // page: the sidebar stays put and only the content swaps, so switching is
    // instant. From any other page, navigate normally.
    if (pathname === "/dashboard" || pathname === "/dialer") {
      window.history.pushState(null, "", routeForMode(mode));
    } else {
      router.push(routeForMode(mode));
    }
  }

  const tab = (mode: WorkMode, label: string) => {
    const active = mode === current;
    return (
      <button
        type="button"
        onClick={() => go(mode)}
        style={{
          flex: 1,
          border: "none",
          borderRadius: 12,
          padding: "10px 8px",
          fontWeight: 900,
          fontSize: 14,
          cursor: active ? "default" : "pointer",
          background: active ? "#ffffff" : "transparent",
          color: active ? "#0f172a" : "rgba(255,255,255,0.85)",
          boxShadow: active ? "0 6px 16px rgba(0,0,0,0.18)" : "none",
        }}
      >
        {label}
      </button>
    );
  };

  return (
    <div
      style={{
        display: "flex",
        gap: 4,
        padding: 5,
        borderRadius: 16,
        background: "rgba(255,255,255,0.12)",
        border: "1px solid rgba(255,255,255,0.18)",
      }}
    >
      {tab("sms", "Messaging")}
      {tab("dialer", "Dialer")}
    </div>
  );
}
