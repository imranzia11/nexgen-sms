// Reads lead rows out of a text-based PDF (one exported from Excel, a CRM or a
// website - text you can select). Scanned PDFs have no text and are rejected.
//
// Two layouts are understood:
//  - table: a header row containing a phone column (Phone, Phone 1 ...), with
//    data cells matched to the header columns by their horizontal position;
//  - list: no header, so every line holding a phone number becomes a row (the
//    rest of the line is used as the name, any e-mail address is kept).

export type PdfRows = {
  rows: Record<string, string>[];
  headers: string[];
  mode: "table" | "list";
  pages: number;
};

type Cell = { x: number; w: number; t: string };
type Line = { y: number; cells: Cell[] };

const Y_TOLERANCE = 3;
const MERGE_GAP = 2.5;
const COL_TOLERANCE = 6;
const MAX_PAGES = 400;

const PHONE_RX = /(?:\+?1[\s.-]?)?\(?\d{3}\)?[\s.-]?\d{3}[\s.-]?\d{4}/g;
const EMAIL_RX = /[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}/i;

// Groups text items into lines (by baseline) and merges items that touch.
export function buildLines(
  items: { str: string; x: number; y: number; w: number }[]
): Line[] {
  const sorted = items
    .filter((i) => i.str.trim() !== "")
    .sort((a, b) => b.y - a.y || a.x - b.x);

  const lines: Line[] = [];
  for (const it of sorted) {
    const last = lines[lines.length - 1];
    if (last && Math.abs(last.y - it.y) <= Y_TOLERANCE) {
      last.cells.push({ x: it.x, w: it.w, t: it.str });
    } else {
      lines.push({ y: it.y, cells: [{ x: it.x, w: it.w, t: it.str }] });
    }
  }

  for (const line of lines) {
    line.cells.sort((a, b) => a.x - b.x);
    const merged: Cell[] = [];
    for (const c of line.cells) {
      const prev = merged[merged.length - 1];
      if (prev && c.x - (prev.x + prev.w) <= MERGE_GAP) {
        const space = c.x - (prev.x + prev.w) > 0.8 ? " " : "";
        prev.t = `${prev.t}${space}${c.t}`;
        prev.w = c.x + c.w - prev.x;
      } else {
        merged.push({ ...c });
      }
    }
    line.cells = merged.map((c) => ({ ...c, t: c.t.trim() }));
  }
  return lines;
}

function uniqueHeaders(texts: string[]) {
  const seen = new Map<string, number>();
  return texts.map((t) => {
    const base = t.trim() || "Column";
    const n = (seen.get(base) || 0) + 1;
    seen.set(base, n);
    return n === 1 ? base : `${base} ${n}`;
  });
}

export function rowsFromLines(lines: Line[], pages: number): PdfRows {
  // ---- table layout: first line that looks like a header with a phone column
  const headerIdx = lines.findIndex(
    (l) =>
      l.cells.length >= 2 &&
      l.cells.some((c) => /phone|mobile|cell/i.test(c.t)) &&
      l.cells.filter((c) => /\d{5,}/.test(c.t)).length === 0
  );

  if (headerIdx !== -1) {
    const header = lines[headerIdx];
    const headers = uniqueHeaders(header.cells.map((c) => c.t));
    const headerKey = header.cells.map((c) => c.t.toLowerCase()).join("|");
    const rows: Record<string, string>[] = [];

    for (let i = headerIdx + 1; i < lines.length; i++) {
      const l = lines[i];
      // The header is usually repeated at the top of every page.
      if (l.cells.map((c) => c.t.toLowerCase()).join("|") === headerKey) continue;
      if (l.cells.length < 2) continue;

      const row: Record<string, string> = {};
      headers.forEach((h) => (row[h] = ""));
      for (const c of l.cells) {
        let col = 0;
        for (let k = 0; k < header.cells.length; k++) {
          if (c.x >= header.cells[k].x - COL_TOLERANCE) col = k;
        }
        const h = headers[col];
        row[h] = row[h] ? `${row[h]} ${c.t}` : c.t;
      }
      if (Object.values(row).some((v) => v.trim() !== "")) rows.push(row);
    }
    if (rows.length > 0) return { rows, headers, mode: "table", pages };
  }

  // ---- list layout: one lead per line that contains a phone number
  const rows: Record<string, string>[] = [];
  let maxPhones = 1;
  for (const l of lines) {
    const text = l.cells.map((c) => c.t).join(" ");
    const phones = Array.from(text.matchAll(PHONE_RX)).map((m) => m[0].trim());
    if (phones.length === 0) continue;
    const email = text.match(EMAIL_RX)?.[0] || "";
    let rest = text;
    phones.forEach((p) => (rest = rest.replace(p, " ")));
    if (email) rest = rest.replace(email, " ");
    rest = rest.replace(/\s+/g, " ").trim();

    const row: Record<string, string> = { Name: rest, Phone: phones[0] };
    phones.slice(1, 4).forEach((p, i) => (row[`Phone ${i + 2}`] = p));
    if (email) row.Email = email;
    maxPhones = Math.max(maxPhones, Math.min(phones.length, 4));
    rows.push(row);
  }
  const headers = ["Name", "Phone"];
  for (let i = 2; i <= maxPhones; i++) headers.push(`Phone ${i}`);
  headers.push("Email");
  return { rows, headers, mode: "list", pages };
}

export async function readPdfRows(file: File): Promise<PdfRows> {
  const pdfjs = await import("pdfjs-dist/legacy/build/pdf.mjs");
  if (typeof window !== "undefined") {
    pdfjs.GlobalWorkerOptions.workerSrc = new URL(
      "pdfjs-dist/legacy/build/pdf.worker.min.mjs",
      import.meta.url
    ).toString();
  }

  const data = new Uint8Array(await file.arrayBuffer());
  const pdf = await pdfjs.getDocument({ data }).promise;
  const pages = Math.min(pdf.numPages, MAX_PAGES);

  const allLines: Line[] = [];
  let textItems = 0;
  for (let p = 1; p <= pages; p++) {
    const page = await pdf.getPage(p);
    const content = await page.getTextContent();
    const items = (content.items as any[])
      .filter((i) => typeof i.str === "string")
      .map((i) => ({
        str: i.str as string,
        x: Number(i.transform?.[4] || 0),
        y: Number(i.transform?.[5] || 0),
        w: Number(i.width || 0),
      }));
    textItems += items.filter((i) => i.str.trim() !== "").length;
    allLines.push(...buildLines(items));
  }

  if (textItems === 0) {
    throw new Error(
      "This PDF has no readable text (it looks scanned). Export the list as CSV or Excel, or use a text-based PDF."
    );
  }
  const result = rowsFromLines(allLines, pages);
  // Excel-made PDFs often run neighbouring columns together ("Owner NameOwner
  // DOBBusiness Address"); their cells cannot be told apart reliably.
  const runTogether = result.headers.some((h) => (h.match(/[a-z][A-Z]/g) || []).length >= 2);
  if (result.mode === "table" && runTogether) {
    throw new Error(
      "This PDF's columns run together, so the fields can't be separated reliably. Export the sheet as CSV or Excel (.xlsx) and upload that instead."
    );
  }
  return result;
}
