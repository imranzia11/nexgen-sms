"use client";

import { useEffect, useMemo, useState, type CSSProperties } from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { onAuthStateChanged } from "firebase/auth";
import { collection, onSnapshot, query, where } from "firebase/firestore";
import { auth, db } from "../../../lib/firebase";
import { formatFirestoreDateNY } from "../../../lib/date";

// Replies for the Dialer workspace: only conversations that belong to dialed
// leads (mode "dialer"). Starred call leads wait under "Call Leads" until the
// first text is sent; after that they follow the normal reply states here.
// Messaging keeps its own /replies page and never shows these.

type Row = {
  id: string;
  phone: string;
  name: string;
  body: string;
  label: string;
  seconds: number;
  callLead: boolean;
  hasReply: boolean;
  lastDirection: string;
  blocked: boolean;
};

type Tab = "call_leads" | "replied" | "awaiting" | "no_reply" | "all";

const TABS: { key: Tab; label: string }[] = [
  { key: "call_leads", label: "★ Call Leads" },
  { key: "replied", label: "Customer Replied" },
  { key: "awaiting", label: "Waiting for Customer" },
  { key: "no_reply", label: "No Reply Yet" },
  { key: "all", label: "All" },
];

function secondsOf(v: any) {
  if (v && typeof v.toMillis === "function") return Math.floor(v.toMillis() / 1000);
  if (v && typeof v.seconds === "number") return v.seconds;
  return 0;
}

export default function DialerRepliesPage() {
  const router = useRouter();
  const [rows, setRows] = useState<Row[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState(false);
  const [tab, setTab] = useState<Tab>("call_leads");
  const [search, setSearch] = useState("");
  const [tabChosen, setTabChosen] = useState(false);

  useEffect(() => {
    let unsub: (() => void) | null = null;
    const unsubAuth = onAuthStateChanged(auth, (user) => {
      if (!user) {
        router.replace("/login");
        return;
      }
      unsub = onSnapshot(
        query(
          collection(db, "conversations"),
          where("ownerUid", "==", user.uid),
          where("mode", "==", "dialer")
        ),
        (snap) => {
          const next: Row[] = snap.docs.map((d) => {
            const x = d.data() as Record<string, any>;
            const when = x.lastMessageAt || x.updatedAt || x.createdAt || null;
            return {
              id: d.id,
              phone: String(x.phone || "").trim(),
              name: String(x.name || ""),
              body: String(x.lastMessage || ""),
              label: formatFirestoreDateNY(when),
              seconds: secondsOf(when),
              callLead: x.callLead === true,
              hasReply: x.hasReply === true,
              lastDirection: String(x.lastDirection || "").toLowerCase(),
              blocked: x.blocked === true,
            };
          });
          setRows(next.filter((r) => r.phone && !r.blocked));
          setLoading(false);
          setError(false);
        },
        (e) => {
          console.error("Dialer replies listener failed", e);
          setLoading(false);
          setError(true);
        }
      );
    });
    return () => {
      unsubAuth();
      if (unsub) unsub();
    };
  }, [router]);

  const inTab = (r: Row, t: Tab) =>
    t === "all"
      ? true
      : t === "call_leads"
      ? r.callLead
      : t === "replied"
      ? !r.callLead && r.hasReply && r.lastDirection === "inbound"
      : t === "awaiting"
      ? !r.callLead && r.hasReply && r.lastDirection === "outbound"
      : !r.callLead && !r.hasReply;

  const counts = useMemo(() => {
    const c: Record<Tab, number> = { call_leads: 0, replied: 0, awaiting: 0, no_reply: 0, all: 0 };
    rows.forEach((r) => TABS.forEach((t) => inTab(r, t.key) && (c[t.key] += 1)));
    return c;
  }, [rows]);

  // Land on the most useful tab the first time data arrives.
  useEffect(() => {
    if (loading || tabChosen) return;
    if (counts.call_leads === 0 && counts.replied > 0) setTab("replied");
  }, [loading, tabChosen, counts]);

  const shown = useMemo(() => {
    const term = search.trim().toLowerCase();
    return rows
      .filter((r) => inTab(r, tab))
      .filter(
        (r) =>
          !term ||
          r.phone.toLowerCase().includes(term) ||
          r.name.toLowerCase().includes(term) ||
          r.body.toLowerCase().includes(term)
      )
      .sort((a, b) => b.seconds - a.seconds);
  }, [rows, tab, search]);

  const badge = (r: Row) =>
    r.callLead
      ? { text: "★ Call Lead - send first text", bg: "#dcfce7", fg: "#15803d" }
      : r.hasReply && r.lastDirection === "inbound"
      ? { text: "Customer Replied", bg: "#dbeafe", fg: "#1d4ed8" }
      : r.hasReply
      ? { text: "Waiting for Customer", bg: "#fef3c7", fg: "#b45309" }
      : { text: "No reply yet", bg: "#f1f5f9", fg: "#475569" };

  return (
    <main style={pageStyle}>
      <div style={shellStyle}>
        <div style={topStyle}>
          <Link href="/dialer" style={backStyle}>
            ← Back to Dialer
          </Link>
          <div>
            <h1 style={{ margin: 0, fontSize: 28, fontWeight: 900 }}>Dialer Replies</h1>
            <div style={{ color: "#64748b", marginTop: 4 }}>
              Customers from your dialed leads. Open one to send a text.
            </div>
          </div>
        </div>

        <div style={{ display: "flex", gap: 8, flexWrap: "wrap" }}>
          {TABS.map((t) => (
            <button
              key={t.key}
              type="button"
              onClick={() => {
                setTab(t.key);
                setTabChosen(true);
              }}
              style={{
                ...tabStyle,
                ...(tab === t.key ? activeTabStyle : {}),
              }}
            >
              {t.label} <span style={{ opacity: 0.75 }}>({counts[t.key]})</span>
            </button>
          ))}
        </div>

        <input
          value={search}
          onChange={(e) => setSearch(e.target.value)}
          placeholder="Search by phone, name or message"
          style={searchStyle}
        />

        {loading ? (
          <div style={emptyStyle}>Loading...</div>
        ) : error ? (
          <div style={{ ...emptyStyle, color: "#b91c1c" }}>
            Could not load conversations. Refresh the page.
          </div>
        ) : shown.length === 0 ? (
          <div style={emptyStyle}>
            {tab === "call_leads"
              ? "No call leads yet. Press ★ on a lead (or Interested during a call) and it appears here."
              : "Nothing here yet."}
          </div>
        ) : (
          <div style={{ display: "grid", gap: 12 }}>
            {shown.map((r) => {
              const b = badge(r);
              return (
                <Link
                  key={r.id}
                  href={`/replies/${encodeURIComponent(r.phone)}`}
                  style={cardStyle}
                >
                  <div style={{ display: "flex", justifyContent: "space-between", gap: 12, flexWrap: "wrap" }}>
                    <div>
                      <div style={{ fontSize: 18, fontWeight: 900 }}>{r.phone}</div>
                      {r.name ? <div style={{ color: "#475569", fontWeight: 700 }}>{r.name}</div> : null}
                    </div>
                    <div style={{ textAlign: "right" }}>
                      <div style={{ color: "#64748b", fontSize: 13 }}>{r.label}</div>
                      <span
                        style={{
                          display: "inline-block",
                          marginTop: 4,
                          borderRadius: 999,
                          padding: "4px 12px",
                          fontSize: 13,
                          fontWeight: 800,
                          background: b.bg,
                          color: b.fg,
                        }}
                      >
                        {b.text}
                      </span>
                    </div>
                  </div>
                  <div style={{ marginTop: 10, color: "#334155" }}>
                    {r.body.length > 140 ? `${r.body.slice(0, 140)}...` : r.body || "-"}
                  </div>
                </Link>
              );
            })}
          </div>
        )}
      </div>
    </main>
  );
}

const pageStyle: CSSProperties = {
  minHeight: "calc(100vh / var(--ui-zoom, 1))",
  background: "linear-gradient(180deg,#e6f4f1,#f8fafc)",
  padding: 20,
};
const shellStyle: CSSProperties = { maxWidth: 980, margin: "0 auto", display: "grid", gap: 16 };
const topStyle: CSSProperties = { display: "grid", gap: 12 };
const backStyle: CSSProperties = { color: "#0f766e", fontWeight: 800, textDecoration: "none" };
const tabStyle: CSSProperties = {
  border: "1px solid #cbd5e1",
  background: "#fff",
  borderRadius: 999,
  padding: "9px 16px",
  fontWeight: 800,
  cursor: "pointer",
  color: "#0f172a",
};
const activeTabStyle: CSSProperties = { background: "#0f766e", color: "#fff", border: "1px solid #0f766e" };
const searchStyle: CSSProperties = {
  border: "2px solid #e2e8f0",
  borderRadius: 14,
  padding: "12px 14px",
  fontSize: 15,
  background: "#fff",
  color: "#0f172a",
};
const cardStyle: CSSProperties = {
  display: "block",
  background: "#fff",
  border: "1px solid #e2e8f0",
  borderRadius: 20,
  padding: 18,
  textDecoration: "none",
  color: "#0f172a",
  boxShadow: "0 10px 24px rgba(15,23,42,0.05)",
};
const emptyStyle: CSSProperties = {
  background: "#fff",
  border: "1px dashed #cbd5e1",
  borderRadius: 20,
  padding: 28,
  textAlign: "center",
  color: "#64748b",
  fontWeight: 600,
};
