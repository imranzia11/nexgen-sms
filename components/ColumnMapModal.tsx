"use client";

import { useMemo, useState, type CSSProperties } from "react";
import { createPortal } from "react-dom";

// Import step: the rep picks which column of THEIR file goes into each of OUR
// fields. Only mapped columns are imported; the rows are handed back keyed by
// our own header names, so the rest of the import never sees the file's headers.

export type MapField = { key: string; label: string; required?: boolean };

export const MAP_FIELDS: MapField[] = [
  { key: "ownerName", label: "Owner Name" },
  { key: "business", label: "Business Name" },
  { key: "phone1", label: "Phone 1", required: true },
  { key: "phone2", label: "Phone 2" },
  { key: "phone3", label: "Phone 3" },
  { key: "phone4", label: "Phone 4" },
  { key: "email", label: "Email" },
  { key: "address", label: "Address" },
  { key: "poBox", label: "PO Box" },
  { key: "city", label: "City" },
  { key: "state", label: "State" },
  { key: "zip", label: "Zip" },
  { key: "revenue", label: "Monthly Revenue" },
  { key: "amount", label: "Amount Requested" },
];

const GUESS: Record<string, RegExp> = {
  ownerName: /owner.*name|^owner$|contact\s*name|^name$|full\s*name|merchant\s*name|^first\s*name/i,
  business: /business\s*name|company|dba|legal\s*name|^business$/i,
  phone1: /^(phone|mobile|cell|telephone|tel)[\s_#-]*(number|no\.?)?[\s_#-]*1?$/i,
  phone2: /^(phone|mobile|cell|telephone|tel)[\s_#-]*(number|no\.?)?[\s_#-]*2$/i,
  phone3: /^(phone|mobile|cell|telephone|tel)[\s_#-]*(number|no\.?)?[\s_#-]*3$/i,
  phone4: /^(phone|mobile|cell|telephone|tel)[\s_#-]*(number|no\.?)?[\s_#-]*4$/i,
  email: /^e-?mail[\s_#-]*1?$/i,
  address: /address|street/i,
  poBox: /p\.?\s*o\.?\s*box/i,
  city: /city/i,
  state: /^(business\s*)?(state|st)$/i,
  zip: /zip|postal/i,
  revenue: /revenue/i,
  amount: /amount|requested/i,
};

// Some sheets pack several fields into ONE cell, one per line (header cell
// "Owner Name / Owner DOB / Business Address ..." over cells holding the
// matching lines). Splits such columns into one column per line.
export function expandMultiline(rows: Record<string, string>[], headers: string[]) {
  const split = (v: string) =>
    String(v ?? "")
      .split(/\r?\n/)
      .map((x) => x.trim())
      .filter((x) => x !== "");
  const multi = headers.filter((h) => split(h).length > 1);
  if (multi.length === 0) return { rows, headers };

  const outHeaders: string[] = [];
  for (const h of headers) {
    if (multi.includes(h)) outHeaders.push(...split(h));
    else outHeaders.push(h);
  }
  const outRows = rows.map((r) => {
    const o: Record<string, string> = {};
    for (const h of headers) {
      if (!multi.includes(h)) {
        o[h] = r[h];
        continue;
      }
      const names = split(h);
      const parts = split(r[h]);
      names.forEach((n, i) => {
        // The last column takes any extra lines.
        o[n] = i === names.length - 1 ? parts.slice(i).join(" ") : parts[i] || "";
      });
    }
    return o;
  });
  return { rows: outRows, headers: outHeaders };
}

export type ColumnMap = Record<string, string>;

export function guessMapping(headers: string[]): ColumnMap {
  const used = new Set<string>();
  const out: ColumnMap = {};
  for (const f of MAP_FIELDS) {
    const rx = GUESS[f.key];
    const h = headers.find(
      (x) =>
        !used.has(x) &&
        rx.test(x.trim()) &&
        !(/e-?mail/i.test(x) && f.key !== "email") &&
        !(f.key === "address" && /e-?mail|p\.?\s*o\.?\s*box/i.test(x))
    );
    if (h) {
      out[f.key] = h;
      used.add(h);
    }
  }
  return out;
}

export function applyMapping(rows: Record<string, string>[], map: ColumnMap) {
  const fields = MAP_FIELDS.filter((f) => map[f.key]);
  const headers = fields.map((f) => f.label);
  const data = rows.map((r) => {
    const o: Record<string, string> = {};
    for (const f of fields) o[f.label] = String(r[map[f.key]] ?? "").trim();
    return o;
  });
  return { data, headers };
}

const storeKey = (headers: string[]) => `import_map_v1:${headers.join("|")}`;

export function savedMapping(headers: string[]): ColumnMap | null {
  try {
    const raw = localStorage.getItem(storeKey(headers));
    if (!raw) return null;
    const m = JSON.parse(raw) as ColumnMap;
    return Object.values(m).every((h) => headers.includes(h)) ? m : null;
  } catch {
    return null;
  }
}

export default function ColumnMapModal({
  fileName,
  headers,
  rows,
  onConfirm,
  onCancel,
}: {
  fileName: string;
  headers: string[];
  rows: Record<string, string>[];
  onConfirm: (map: ColumnMap) => void;
  onCancel: () => void;
}) {
  const [map, setMap] = useState<ColumnMap>(() => savedMapping(headers) || guessMapping(headers));
  const sample = rows.slice(0, 1);
  const missing = MAP_FIELDS.filter((f) => f.required && !map[f.key]);
  const unused = useMemo(
    () => headers.filter((h) => !Object.values(map).includes(h)).length,
    [headers, map]
  );

  function confirm() {
    try {
      localStorage.setItem(storeKey(headers), JSON.stringify(map));
    } catch {
      /* storage unavailable - mapping is simply not remembered */
    }
    onConfirm(map);
  }

  return createPortal(
    <div
      style={{
        position: "fixed",
        inset: 0,
        zIndex: 9000,
        background: "rgba(15,23,42,0.55)",
        display: "flex",
        alignItems: "center",
        justifyContent: "center",
        padding: 16,
      }}
    >
      <div
        style={{
          width: "min(720px, 100%)",
          maxHeight: "92vh",
          overflowY: "auto",
          background: "#fff",
          color: "#0f172a",
          borderRadius: 22,
          padding: 24,
          boxShadow: "0 30px 80px rgba(0,0,0,0.35)",
          display: "grid",
          gap: 14,
        }}
      >
        <div>
          <div style={{ fontSize: 22, fontWeight: 900 }}>Match your columns</div>
          <div style={{ fontSize: 14, color: "#64748b", marginTop: 4 }}>
            {fileName} - {rows.length} rows. Choose which column of your file goes into each of our
            fields. Columns you do not pick are not imported.
          </div>
        </div>

        <div style={{ display: "grid", gap: 8 }}>
          {MAP_FIELDS.map((f) => {
            const col = map[f.key] || "";
            return (
              <div
                key={f.key}
                style={{
                  display: "grid",
                  gridTemplateColumns: "150px minmax(0,1fr) minmax(0,1fr)",
                  gap: 10,
                  alignItems: "center",
                }}
              >
                <div style={{ fontWeight: 800, fontSize: 14 }}>
                  {f.label}
                  {f.required ? <span style={{ color: "#dc2626" }}> *</span> : null}
                </div>
                <select
                  value={col}
                  onChange={(e) => setMap((m) => ({ ...m, [f.key]: e.target.value }))}
                  style={selectStyle}
                >
                  <option value="">- not imported -</option>
                  {headers.map((h) => (
                    <option key={h} value={h}>
                      {h}
                    </option>
                  ))}
                </select>
                <div
                  style={{
                    fontSize: 13,
                    color: "#475569",
                    overflow: "hidden",
                    textOverflow: "ellipsis",
                    whiteSpace: "nowrap",
                  }}
                >
                  {col ? sample.map((r) => r[col]).filter(Boolean).join("  |  ") : ""}
                </div>
              </div>
            );
          })}
        </div>

        <div style={{ fontSize: 13, color: "#64748b" }}>
          {unused} column{unused === 1 ? "" : "s"} of your file will be ignored. Your choices are
          remembered for files with the same headers.
        </div>
        {missing.length > 0 ? (
          <div style={{ color: "#b91c1c", fontWeight: 700, fontSize: 14 }}>
            Choose a column for: {missing.map((m) => m.label).join(", ")}
          </div>
        ) : null}

        <div style={{ display: "flex", gap: 10, justifyContent: "flex-end" }}>
          <button type="button" onClick={onCancel} style={{ ...btn, background: "#e2e8f0", color: "#0f172a" }}>
            Cancel
          </button>
          <button
            type="button"
            onClick={confirm}
            disabled={missing.length > 0}
            style={{
              ...btn,
              background: "#0f766e",
              color: "#fff",
              opacity: missing.length > 0 ? 0.5 : 1,
            }}
          >
            Import
          </button>
        </div>
      </div>
    </div>,
    document.body
  );
}

const selectStyle: CSSProperties = {
  border: "2px solid #e2e8f0",
  borderRadius: 12,
  padding: "9px 10px",
  fontSize: 14,
  fontWeight: 600,
  color: "#0f172a",
  background: "#fff",
  width: "100%",
};

const btn: CSSProperties = {
  border: "none",
  borderRadius: 12,
  padding: "11px 20px",
  fontWeight: 800,
  cursor: "pointer",
};
