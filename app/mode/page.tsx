"use client";

import { useEffect, useState } from "react";
import { useRouter } from "next/navigation";
import { onAuthStateChanged } from "firebase/auth";
import { doc, getDoc } from "firebase/firestore";
import { auth, db } from "../../lib/firebase";
import type { WorkMode } from "../../lib/mode";
import {
  getSkipChooser,
  getStoredMode,
  routeForMode,
  setSkipChooser,
  setStoredMode,
} from "../../lib/workMode";

// Shown after login: use the portal as a messaging tool or as a dialer.
export default function ModePage() {
  const router = useRouter();
  const [uid, setUid] = useState("");
  const [name, setName] = useState("");
  const [last, setLast] = useState<WorkMode | null>(null);
  const [skip, setSkip] = useState(false);
  const [ready, setReady] = useState(false);

  useEffect(() => {
    const unsub = onAuthStateChanged(auth, async (user) => {
      if (!user) {
        router.replace("/login");
        return;
      }
      try {
        const snap = await getDoc(doc(db, "users", user.uid));
        const data = snap.exists() ? snap.data() || {} : {};
        if (String(data.role || "").toLowerCase() === "superadmin") {
          router.replace("/admin");
          return;
        }
        setName(String(data.name || ""));
      } catch {
        /* fall through to the chooser */
      }

      const stored = getStoredMode(user.uid);
      if (stored && getSkipChooser(user.uid)) {
        router.replace(routeForMode(stored));
        return;
      }
      setUid(user.uid);
      setLast(stored);
      setSkip(getSkipChooser(user.uid));
      setReady(true);
    });
    return unsub;
  }, [router]);

  function choose(mode: WorkMode) {
    setStoredMode(uid, mode);
    setSkipChooser(uid, skip);
    router.push(routeForMode(mode));
  }

  if (!ready) {
    return (
      <main style={pageStyle}>
        <div style={{ color: "#fff", fontWeight: 700 }}>Loading...</div>
      </main>
    );
  }

  const card = (mode: WorkMode, icon: string, title: string, text: string) => (
    <button
      type="button"
      onClick={() => choose(mode)}
      style={{
        ...cardStyle,
        outline: last === mode ? "3px solid #5eead4" : "none",
      }}
    >
      <div style={{ fontSize: 44 }}>{icon}</div>
      <div style={{ fontSize: 24, fontWeight: 900 }}>{title}</div>
      <div style={{ fontSize: 15, color: "#475569", lineHeight: 1.5 }}>{text}</div>
      {last === mode ? (
        <div style={{ fontSize: 12, fontWeight: 800, color: "#0f766e" }}>Last used</div>
      ) : null}
    </button>
  );

  return (
    <main style={pageStyle}>
      <div style={{ width: "min(820px, 100%)", display: "grid", gap: 22 }}>
        <div style={{ textAlign: "center", color: "#fff" }}>
          <div style={{ fontSize: 30, fontWeight: 900 }}>
            {name ? `Welcome, ${name}` : "Welcome"}
          </div>
          <div style={{ marginTop: 6, opacity: 0.85, fontSize: 16 }}>
            How do you want to use the portal today?
          </div>
        </div>

        <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fit, minmax(260px, 1fr))", gap: 18 }}>
          {card("sms", "💬", "Messaging", "Upload leads, send SMS campaigns, follow up and manage replies.")}
          {card("dialer", "📞", "Dialer", "Upload leads, call them one after another, mark interested customers and text them.")}
        </div>

        <label style={{ display: "flex", justifyContent: "center", gap: 8, color: "#fff", fontWeight: 600, fontSize: 14 }}>
          <input type="checkbox" checked={skip} onChange={(e) => setSkip(e.target.checked)} />
          Don&apos;t ask again on this device (switch anytime from the sidebar)
        </label>
      </div>
    </main>
  );
}

const pageStyle: React.CSSProperties = {
  // The app zooms up on large screens (see globals.css); cancel it out so the
  // page is exactly one screen tall and the content stays centred.
  minHeight: "calc(100vh / var(--ui-zoom, 1))",
  display: "flex",
  alignItems: "center",
  justifyContent: "center",
  padding: 20,
  background: "linear-gradient(135deg,#0f3d3a,#115e59 55%,#14b8a6)",
};

const cardStyle: React.CSSProperties = {
  display: "grid",
  gap: 10,
  justifyItems: "center",
  textAlign: "center",
  padding: "30px 22px",
  borderRadius: 26,
  border: "none",
  background: "#ffffff",
  color: "#0f172a",
  cursor: "pointer",
  boxShadow: "0 24px 60px rgba(0,0,0,0.25)",
};
