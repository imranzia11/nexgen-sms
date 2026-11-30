"use client";

import { useEffect, useMemo, useState, type CSSProperties } from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { onAuthStateChanged } from "firebase/auth";
import { collection, onSnapshot, query, where, type Unsubscribe } from "firebase/firestore";
import { auth, db } from "../../../lib/firebase";
import { formatFirestoreDateNY } from "../../../lib/date";
import { openForTexting } from "../../../lib/callDisposition";

// Call Leads / Follow-Up for the Dialer workspace.
//
// It lists, for this account:
//  - leads you marked ★ Interested,
//  - leads you actually spoke to on a call (answered),
//  - leads that went to voicemail,
//  - and every Dialer conversation (call leads waiting for a first text,
//    customers who replied, chats waiting for a customer).
//
// Leads are read by account, not by file, so numbers called in older files
// (including files still sitting under Messaging) show up here too. A lead that
// already has a conversation appears once, as that conversation. Opening a
// lead with no conversation creates a Dialer conversation first, so the text
// you send belongs to the Dialer; a number that already has a Messaging
// conversation just opens that conversation unchanged.

type Row = {
  key: string;
  source: "conversation" | "lead";
  phone: string;
  name: string;
  company: string;
  body: string;
  label: string;
  seconds: number;
  hasReply: boolean;
  lastDirection: string;
  callLead: boolean;
  interested: boolean;
  answered: boolean;
  voicemail: boolean;
  blocked: boolean;
};

type Tab = "interested" | "followup" | "voicemail" | "replied" | "awaiting" | "all";

const TABS: { key: Tab; label: string }[] = [
  { key: "interested", label: "★ Call Leads" },
  { key: "followup", label: "Called - Follow Up" },
  { key: "voicemail", label: "Voicemail" },
  { key: "replied", label: "Customer Replied" },
  { key: "awaiting", label: "Waiting for Customer" },
  { key: "all", label: "All" },
];

function secondsOf(v: any) {
  if (v && typeof v.toMillis === "function") return Math.floor(v.toMillis() / 1000);
  if (v && typeof v.seconds === "number") return v.seconds;
  return 0;
}

type LeadDoc = Record<string, any> & { id: string };

export default function CallLeadsPage() {
  const router = useRouter();
  const [uid, setUid] = useState("");
  const [convs, setConvs] = useState<Record<string, any>[]>([]);
  const [leadMaps, setLeadMaps] = useState<{
    interested: Record<string, LeadDoc>;
    answered: Record<string, LeadDoc>;
    voicemail: Record<string, LeadDoc>;
  }>({ interested: {}, answered: {}, voicemail: {} });
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState(false);
  const [tab, setTab] = useState<Tab>("interested");
  const [tabChosen, setTabChosen] = useState(false);
  const [search, setSearch] = useState("");
  const [opening, setOpening] = useState("");
  const [openError, setOpenError] = useState("");

  useEffect(() => {
    const unsubs: Unsubscribe[] = [];
    const unsubAuth = onAuthStateChanged(auth, (user) => {
      if (!user) {
        router.replace("/login");
        return;
      }
      setUid(user.uid);
      const fail = (e: unknown) => {
        console.error("Call leads listener failed", e);
        setLoading(false);
        setError(true);
      };
      const watchLeads = (kind: "interested" | "answered" | "voicemail", field: string, value: any) =>
        onSnapshot(
          query(collection(db, "leads"), where("ownerUid", "==", user.uid), where(field, "==", value)),
          (snap) => {
            const m: Record<string, LeadDoc> = {};
            snap.docs.forEach((d) => (m[d.id] = { id: d.id, ...(d.data() as Record<string, any>) }));
            setLeadMaps((prev) => ({ ...prev, [kind]: m }));
          },
          fail
        );

      unsubs.push(
        onSnapshot(
          query(
            collection(db, "conversations"),
            where("ownerUid", "==", user.uid),
            where("mode", "==", "dialer")
          ),
          (snap) => {
            setConvs(snap.docs.map((d) => ({ id: d.id, ...(d.data() as Record<string, any>) })));
            setLoading(false);
            setError(false);
          },
          fail
        ),
        watchLeads("interested", "interested", true),
        watchLeads("answered", "dialStatus", "answered"),
        watchLeads("voicemail", "voicemail", true)
      );
    });
    return () => {
      unsubAuth();
      unsubs.forEach((u) => u());
    };
  }, [router]);

  const rows = useMemo(() => {
    // One lead per phone, flags merged from the three lead queries.
    const leads = new Map<
      string,
      { name: string; company: string; interested: boolean; answered: boolean; voicemail: boolean; seconds: number }
    >();
    const add = (m: Record<string, LeadDoc>, flag: "interested" | "answered" | "voicemail") => {
      Object.values(m).forEach((l) => {
        const phone = String(l.phone || "").trim();
        if (!phone || l.blockedByCall === true || l.badNumber === true) return;
        const cur = leads.get(phone) || {
          name: "",
          company: "",
          interested: false,
          answered: false,
          voicemail: false,
          seconds: 0,
        };
        cur.name = cur.name || String(l.name || "");
        cur.company = cur.company || String(l.company || "");
        cur[flag] = true;
        cur.seconds = Math.max(
          cur.seconds,
          secondsOf(l.interestedAt),
          secondsOf(l.voicemailAt),
          secondsOf(l.dialedAt)
        );
        leads.set(phone, cur);
      });
    };
    add(leadMaps.interested, "interested");
    add(leadMaps.answered, "answered");
    add(leadMaps.voicemail, "voicemail");

    const out: Row[] = [];
    const convPhones = new Set<string>();

    convs.forEach((x) => {
      const phone = String(x.phone || "").trim();
      if (!phone || x.blocked === true) return;
      convPhones.add(phone);
      const lead = leads.get(phone);
      const when = x.lastMessageAt || x.updatedAt || x.createdAt || null;
      out.push({
        key: `c:${x.id}`,
        source: "conversation",
        phone,
        name: String(x.name || lead?.name || ""),
        company: lead?.company || "",
        body: String(x.lastMessage || ""),
        label: formatFirestoreDateNY(when),
        seconds: secondsOf(when),
        hasReply: x.hasReply === true,
        lastDirection: String(x.lastDirection || "").toLowerCase(),
        callLead: x.callLead === true,
        interested: x.callLead === true || !!lead?.interested,
        answered: !!lead?.answered,
        voicemail: !!lead?.voicemail,
        blocked: false,
      });
    });

    leads.forEach((l, phone) => {
      if (convPhones.has(phone)) return;
      out.push({
        key: `l:${phone}`,
        source: "lead",
        phone,
        name: l.name,
        company: l.company,
        body: l.interested
          ? "Interested - no text sent yet"
          : l.voicemail && !l.answered
          ? "Voicemail - no text sent yet"
          : "Spoke on a call - no text sent yet",
        label: l.seconds ? formatFirestoreDateNY({ seconds: l.seconds } as any) : "",
        seconds: l.seconds,
        hasReply: false,
        lastDirection: "",
        callLead: false,
        interested: l.interested,
        answered: l.answered,
        voicemail: l.voicemail,
        blocked: false,
      });
    });
    return out;
  }, [convs, leadMaps]);

  const inTab = (r: Row, t: Tab) => {
    const replied = r.hasReply && r.lastDirection === "inbound";
    const awaiting = r.hasReply && r.lastDirection === "outbound";
    if (t === "all") return true;
    if (t === "interested") return r.interested && !r.hasReply;
    if (t === "followup") return r.answered && !r.interested && !r.hasReply && !r.voicemail;
    if (t === "voicemail") return r.voicemail && !r.hasReply;
    if (t === "replied") return replied;
    return awaiting;
  };

  const counts = useMemo(() => {
    const c: Record<Tab, number> = {
      interested: 0,
      followup: 0,
      voicemail: 0,
      replied: 0,
      awaiting: 0,
      all: 0,
    };
    rows.forEach((r) => TABS.forEach((t) => inTab(r, t.key) && (c[t.key] += 1)));
    return c;
  }, [rows]);

  useEffect(() => {
    if (loading || tabChosen) return;
    if (counts.interested === 0) {
      const first = (["replied", "followup", "voicemail", "awaiting"] as Tab[]).find(
        (t) => counts[t] > 0
      );
      if (first) setTab(first);
    }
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
          r.company.toLowerCase().includes(term) ||
          r.body.toLowerCase().includes(term)
      )
      .sort((a, b) => b.seconds - a.seconds);
  }, [rows, tab, search]);

  async function open(r: Row) {
    if (opening) return;
    setOpenError("");
    try {
      setOpening(r.key);
      let phone = r.phone;
      if (r.source === "lead") {
        phone = await openForTexting(r.phone, r.name);
      }
      router.push(`/replies/${encodeURIComponent(phone)}`);
    } catch (e) {
      console.error("Open lead failed", e);
      setOpenError("Could not open this lead. Try again.");
    } finally {
      setOpening("");
    }
  }

  const badge = (r: Row) =>
    r.hasReply && r.lastDirection === "inbound"
      ? { text: "Customer Replied", bg: "#dbeafe", fg: "#1d4ed8" }
      : r.hasReply
      ? { text: "Waiting for Customer", bg: "#fef3c7", fg: "#b45309" }
      : r.interested
      ? { text: "★ Interested - send first text", bg: "#dcfce7", fg: "#15803d" }
      : r.voicemail
      ? { text: "Voicemail", bg: "#ede9fe", fg: "#6d28d9" }
      : r.answered
      ? { text: "Called - follow up", bg: "#e0f2fe", fg: "#0369a1" }
      : { text: "No reply yet", bg: "#f1f5f9", fg: "#475569" };

  void uid;

  return (
    <main style={pageStyle}>
      <div style={shellStyle}>
        <div style={{ display: "grid", gap: 12 }}>
          <Link href="/dialer" style={backStyle}>
            ← Back to Dialer
          </Link>
          <div>
            <h1 style={{ margin: 0, fontSize: 28, fontWeight: 900 }}>Call Leads / Follow-Up</h1>
            <div style={{ color: "#64748b", marginTop: 4 }}>
              Everyone you marked interested, spoke to, or left a voicemail for. Open one to send a text.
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
              style={{ ...tabStyle, ...(tab === t.key ? activeTabStyle : {}) }}
            >
              {t.label} <span style={{ opacity: 0.75 }}>({counts[t.key]})</span>
            </button>
          ))}
        </div>

        <input
          value={search}
          onChange={(e) => setSearch(e.target.value)}
          placeholder="Search by name, company, phone or message"
          style={searchStyle}
        />

        {openError ? <div style={{ color: "#b91c1c", fontWeight: 700 }}>{openError}</div> : null}

        {loading ? (
          <div style={emptyStyle}>Loading...</div>
        ) : error ? (
          <div style={{ ...emptyStyle, color: "#b91c1c" }}>
            Could not load your leads. Refresh the page.
          </div>
        ) : shown.length === 0 ? (
          <div style={emptyStyle}>
            {tab === "interested"
              ? "No call leads yet. Press ★ on a lead (or Interested during a call) and it appears here."
              : "Nothing here yet."}
          </div>
        ) : (
          <div style={{ display: "grid", gap: 12 }}>
            {shown.map((r) => {
              const b = badge(r);
              return (
                <button
                  key={r.key}
                  type="button"
                  onClick={() => void open(r)}
                  disabled={opening === r.key}
                  style={cardStyle}
                >
                  <div style={{ display: "flex", justifyContent: "space-between", gap: 12, flexWrap: "wrap" }}>
                    <div style={{ textAlign: "left" }}>
                      <div style={{ fontSize: 18, fontWeight: 900 }}>{r.company || r.name || r.phone}</div>
                      {r.company && r.name ? (
                        <div style={{ color: "#475569", fontWeight: 700 }}>{r.name}</div>
                      ) : null}
                      {r.company || r.name ? <div style={{ color: "#64748b" }}>{r.phone}</div> : null}
                    </div>
                    <div style={{ textAlign: "right" }}>
                      {r.label ? <div style={{ color: "#64748b", fontSize: 13 }}>{r.label}</div> : null}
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
                  <div style={{ marginTop: 10, color: "#334155", textAlign: "left" }}>
                    {opening === r.key
                      ? "Opening..."
                      : r.body.length > 140
                      ? `${r.body.slice(0, 140)}...`
                      : r.body || "-"}
                  </div>
                </button>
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
  width: "100%",
  background: "#fff",
  border: "1px solid #e2e8f0",
  borderRadius: 20,
  padding: 18,
  color: "#0f172a",
  cursor: "pointer",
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
