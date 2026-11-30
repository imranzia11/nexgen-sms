"use client";

import { useState, type CSSProperties } from "react";
import { createPortal } from "react-dom";
import { deleteField, doc, updateDoc } from "firebase/firestore";
import { db } from "../lib/firebase";

// Edit one imported lead after upload. Saves straight to the lead record.
// Changing the phone number re-checks it, resets its dialing status and
// clears any wrong/disconnected mark, since it is a different number now.

export type EditableLead = {
  id: string;
  name?: string;
  company?: string;
  phone: string;
  phone2?: string;
  phone3?: string;
  phone4?: string;
  email?: string;
  city?: string;
  state?: string;
  zip?: string;
  monthlyRevenue?: string;
  amountRequested?: string;
};

type Validation = { valid: boolean; normalized: string; reason: string };

export default function LeadEditModal({
  lead,
  validatePhone,
  onClose,
  onSaved,
}: {
  lead: EditableLead;
  validatePhone: (raw: string) => Validation;
  onClose: () => void;
  onSaved: (id: string, patch: Record<string, unknown>) => void;
}) {
  const [f, setF] = useState({
    name: lead.name || "",
    company: lead.company || "",
    phone: lead.phone || "",
    phone2: lead.phone2 || "",
    phone3: lead.phone3 || "",
    phone4: lead.phone4 || "",
    email: lead.email || "",
    city: lead.city || "",
    state: lead.state || "",
    zip: lead.zip || "",
    monthlyRevenue: lead.monthlyRevenue || "",
    amountRequested: lead.amountRequested || "",
  });
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");

  const set = (k: keyof typeof f) => (e: React.ChangeEvent<HTMLInputElement>) =>
    setF((cur) => ({ ...cur, [k]: e.target.value }));

  async function save() {
    try {
      setBusy(true);
      setError("");
      const patch: Record<string, unknown> = {
        name: f.name.trim(),
        company: f.company.trim(),
        email: f.email.trim(),
        city: f.city.trim(),
        state: f.state.trim(),
        zip: f.zip.trim(),
        monthlyRevenue: f.monthlyRevenue.trim(),
        amountRequested: f.amountRequested.trim(),
      };
      const firestorePatch: Record<string, unknown> = { ...patch };
      const localPatch: Record<string, unknown> = { ...patch };

      // Extra numbers the dialer tries after the main one.
      for (const k of ["phone2", "phone3", "phone4"] as const) {
        const raw = f[k].trim();
        if (raw === (lead[k] || "").trim()) continue;
        if (!raw) {
          firestorePatch[k] = deleteField();
          localPatch[k] = "";
        } else {
          const v = validatePhone(raw);
          const value = v.valid ? v.normalized : raw;
          firestorePatch[k] = value;
          localPatch[k] = value;
        }
      }

      const phoneChanged = f.phone.trim() !== (lead.phone || "").trim();
      if (phoneChanged) {
        const v = validatePhone(f.phone);
        const phone = v.valid ? v.normalized : f.phone.trim();
        const status = v.valid ? "verified" : "unverified";
        const note = v.valid ? "Valid US number" : v.reason;
        Object.assign(firestorePatch, {
          phone,
          rawPhone: f.phone.trim(),
          status,
          validationNote: note,
          badNumber: false,
          interested: false,
          dialStatus: deleteField(),
        });
        Object.assign(localPatch, {
          phone,
          rawPhone: f.phone.trim(),
          status,
          validationNote: note,
          badNumber: false,
          interested: false,
          dialStatus: "",
        });
      }

      await updateDoc(doc(db, "leads", lead.id), firestorePatch);
      onSaved(lead.id, localPatch);
      onClose();
    } catch (e) {
      console.error("Lead edit failed", e);
      setError("Could not save the changes. Try again.");
    } finally {
      setBusy(false);
    }
  }

  const field = (label: string, k: keyof typeof f, wide = false) => (
    <label style={{ display: "grid", gap: 4, gridColumn: wide ? "1 / -1" : undefined }}>
      <span style={{ fontSize: 12, fontWeight: 800, color: "#64748b" }}>{label}</span>
      <input value={f[k]} onChange={set(k)} style={inputStyle} />
    </label>
  );

  return createPortal(
    <div
      onClick={() => !busy && onClose()}
      style={{
        position: "fixed",
        inset: 0,
        zIndex: 9000,
        background: "rgba(15,23,42,0.5)",
        display: "flex",
        alignItems: "center",
        justifyContent: "center",
        padding: 16,
      }}
    >
      <div
        onClick={(e) => e.stopPropagation()}
        style={{
          width: "min(560px, 100%)",
          maxHeight: "90vh",
          overflowY: "auto",
          background: "#fff",
          color: "#0f172a",
          borderRadius: 22,
          padding: 22,
          boxShadow: "0 30px 80px rgba(0,0,0,0.35)",
          display: "grid",
          gap: 14,
        }}
      >
        <div style={{ fontSize: 20, fontWeight: 900 }}>Edit lead</div>
        <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr", gap: 12 }}>
          {field("Name", "name")}
          {field("Company", "company")}
          {field("Phone", "phone", true)}
          {field("Phone 2", "phone2")}
          {field("Phone 3", "phone3")}
          {field("Phone 4", "phone4", true)}
          {field("Email", "email", true)}
          {field("City", "city")}
          {field("State", "state")}
          {field("ZIP", "zip")}
          {field("Monthly revenue", "monthlyRevenue")}
          {field("Amount requested", "amountRequested", true)}
        </div>
        {f.phone.trim() !== (lead.phone || "").trim() ? (
          <div style={{ fontSize: 13, color: "#b45309", fontWeight: 600 }}>
            Changing the phone number re-checks it and resets this lead&apos;s call status.
          </div>
        ) : null}
        {error ? <div style={{ color: "#b91c1c", fontWeight: 700 }}>{error}</div> : null}
        <div style={{ display: "flex", gap: 10, justifyContent: "flex-end" }}>
          <button type="button" onClick={onClose} disabled={busy} style={{ ...btn, background: "#e2e8f0", color: "#0f172a" }}>
            Cancel
          </button>
          <button type="button" onClick={() => void save()} disabled={busy} style={{ ...btn, background: "#0f766e", color: "#fff" }}>
            {busy ? "Saving..." : "Save changes"}
          </button>
        </div>
      </div>
    </div>,
    document.body
  );
}

const inputStyle: CSSProperties = {
  border: "2px solid #e2e8f0",
  borderRadius: 12,
  padding: "10px 12px",
  fontSize: 15,
  fontWeight: 600,
  color: "#0f172a",
  width: "100%",
  boxSizing: "border-box",
};

const btn: CSSProperties = {
  border: "none",
  borderRadius: 12,
  padding: "11px 18px",
  fontWeight: 800,
  cursor: "pointer",
};
