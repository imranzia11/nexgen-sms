"use client";

import { useRouter } from "next/navigation";
import { auth } from "../lib/firebase";
import type { WorkMode } from "../lib/mode";
import { routeForMode, setStoredMode } from "../lib/workMode";

// Messaging | Dialer switch for the sidebar.
export default function ModeSwitch({ current }: { current: WorkMode }) {
  const router = useRouter();

  function go(mode: WorkMode) {
    if (mode === current) return;
    const uid = auth.currentUser?.uid;
    if (uid) setStoredMode(uid, mode);
    router.push(routeForMode(mode));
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
