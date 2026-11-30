// One-time, ADDITIVE migration: tags existing uploads, leads and conversations
// with a `mode` field ("sms" or "dialer").
//
// Safety:
//  - Only adds the single field `mode`. Nothing is deleted, renamed or
//    overwritten, and only documents that have no `mode` yet are touched.
//  - Dry run by default: prints counts and what would be tagged, writes nothing.
//  - --apply first saves a backup file listing every document it will tag,
//    then writes with a precondition on each document's last-update time. A
//    document that changed (or was deleted) after it was read is skipped, not
//    overwritten; run again and it is picked up.
//  - Safe to re-run: documents already tagged are ignored.
//  - --rollback=<backup file> removes `mode` again from exactly those documents
//    (only where it still has the value this script wrote).
//  - The app treats a missing `mode` as "sms", so it behaves the same before,
//    during and after the migration.
//
// How things are tagged (per account):
//  - DIALER: leads created from calls (no file, or source "Calls"); an upload
//    where the dialer has been used and none of its numbers have been texted;
//    its leads; and conversations that are Call Leads or belong to those numbers.
//  - SMS: everything else. An upload that was both dialed and texted is
//    ambiguous, so it stays SMS and is listed in the report ("MIXED").
//
// Usage (run from the project folder on your Mac):
//   npx tsx tools/migrate-mode.ts --email=someone@example.com        (one account, dry run)
//   npx tsx tools/migrate-mode.ts                                    (all accounts, dry run)
//   npx tsx tools/migrate-mode.ts --apply                            (all accounts)
//   npx tsx tools/migrate-mode.ts --apply --email=someone@example.com
//   npx tsx tools/migrate-mode.ts --rollback=tools/backups/mode-migration-XXXX.json

import * as dotenv from "dotenv";
dotenv.config({ path: ".env.local" });
import * as fs from "fs";
import * as path from "path";

function getArg(name: string): string {
  const prefix = `--${name}=`;
  const arg = process.argv.find((a) => a.startsWith(prefix));
  return arg ? arg.slice(prefix.length) : "";
}

type Col = "uploads" | "leads" | "conversations";
type Mode = "sms" | "dialer";
type Plan = { col: Col; id: string; mode: Mode; updateTime: FirebaseFirestore.Timestamp };

async function withRetry<T>(fn: () => Promise<T>, tries = 5): Promise<T> {
  let last: unknown;
  for (let i = 0; i < tries; i++) {
    try {
      return await fn();
    } catch (e) {
      last = e;
      await new Promise((r) => setTimeout(r, 1000 * (i + 1)));
    }
  }
  throw last;
}

async function main() {
  const apply = process.argv.includes("--apply");
  const email = getArg("email").trim().toLowerCase();
  const rollbackFile = getArg("rollback");

  const { adminDb } = await import("../lib/firebaseAdmin");
  const { FieldValue } = await import("firebase-admin/firestore");
  const { toE164 } = await import("../lib/phone");

  // ------------------------------------------------------------------ rollback
  if (rollbackFile) {
    const entries = JSON.parse(fs.readFileSync(rollbackFile, "utf8")) as {
      col: Col;
      id: string;
      mode: Mode;
    }[];
    console.log(`Rollback: ${entries.length} documents from ${rollbackFile}`);
    const writer = adminDb.bulkWriter();
    let removed = 0;
    let skipped = 0;
    for (let i = 0; i < entries.length; i += 200) {
      const chunk = entries.slice(i, i + 200);
      const refs = chunk.map((e) => adminDb.collection(e.col).doc(e.id));
      const snaps = await withRetry(() => adminDb.getAll(...refs));
      snaps.forEach((s, idx) => {
        if (s.exists && s.get("mode") === chunk[idx].mode) {
          writer.update(s.ref, { mode: FieldValue.delete() }).then(
            () => removed++,
            () => skipped++
          );
        } else {
          skipped++;
        }
      });
    }
    await writer.close();
    console.log(`Removed mode from ${removed} documents, skipped ${skipped}.`);
    return;
  }

  // ------------------------------------------------------------------- owners
  console.log(`Mode: ${apply ? "APPLY" : "DRY RUN"}`);
  let owners: string[] = [];
  if (email) {
    const { getAuth } = await import("firebase-admin/auth");
    try {
      owners = [(await getAuth().getUserByEmail(email)).uid];
    } catch {
      console.error(`No login exists in Firebase Authentication for ${email}.`);
      process.exit(1);
    }
  } else {
    const users = await withRetry(() => adminDb.collection("users").select().get());
    owners = users.docs.map((d) => d.id);
  }
  console.log(`Accounts to scan: ${owners.length}\n`);

  const plans: Plan[] = [];
  const totals = {
    uploads: { sms: 0, dialer: 0, already: 0 },
    leads: { sms: 0, dialer: 0, already: 0 },
    conversations: { sms: 0, dialer: 0, already: 0 },
  };
  const mixed: string[] = [];

  for (const uid of owners) {
    const [upSnap, leadSnap, convSnap] = await Promise.all([
      withRetry(() => adminDb.collection("uploads").where("ownerUid", "==", uid).get()),
      withRetry(() =>
        adminDb
          .collection("leads")
          .where("ownerUid", "==", uid)
          .select("uploadId", "phone", "dialStatus", "sourceFileName", "mode")
          .get()
      ),
      withRetry(() =>
        adminDb
          .collection("conversations")
          .where("ownerUid", "==", uid)
          .select("phone", "callLead", "outboundCount", "mode")
          .get()
      ),
    ]);
    if (upSnap.size + leadSnap.size + convSnap.size === 0) continue;

    // Numbers that came from calls rather than from a file.
    const callsPhones = new Set<string>();
    leadSnap.docs.forEach((d) => {
      if (!d.get("uploadId") || d.get("sourceFileName") === "Calls") {
        callsPhones.add(toE164(String(d.get("phone") || "")));
      }
    });

    // Numbers that have been texted through the normal SMS flow.
    const textedPhones = new Set<string>();
    convSnap.docs.forEach((d) => {
      const p = toE164(String(d.get("phone") || ""));
      if (d.get("callLead") !== true && !callsPhones.has(p) && Number(d.get("outboundCount") || 0) > 0) {
        textedPhones.add(p);
      }
    });

    // Group leads by upload.
    const byUpload = new Map<string, typeof leadSnap.docs>();
    leadSnap.docs.forEach((d) => {
      const id = String(d.get("uploadId") || "");
      if (!id) return;
      const arr = byUpload.get(id) || [];
      arr.push(d);
      byUpload.set(id, arr);
    });

    const uploadMode = new Map<string, Mode>();
    byUpload.forEach((leads, uploadId) => {
      const dialed = leads.some((l) => !!l.get("dialStatus"));
      const texted = leads.some((l) => textedPhones.has(toE164(String(l.get("phone") || ""))));
      if (dialed && !texted) uploadMode.set(uploadId, "dialer");
      else {
        uploadMode.set(uploadId, "sms");
        if (dialed && texted) mixed.push(`${uid}  upload ${uploadId}  (${leads.length} leads)`);
      }
    });

    const dialerPhones = new Set<string>(callsPhones);
    leadSnap.docs.forEach((d) => {
      if (uploadMode.get(String(d.get("uploadId") || "")) === "dialer") {
        dialerPhones.add(toE164(String(d.get("phone") || "")));
      }
    });

    const push = (col: Col, d: FirebaseFirestore.QueryDocumentSnapshot, mode: Mode) => {
      if (d.get("mode") === "sms" || d.get("mode") === "dialer") {
        totals[col].already += 1;
        return;
      }
      totals[col][mode] += 1;
      plans.push({ col, id: d.id, mode, updateTime: d.updateTime });
    };

    upSnap.docs.forEach((d) => push("uploads", d, uploadMode.get(d.id) || "sms"));
    leadSnap.docs.forEach((d) => {
      const uploadId = String(d.get("uploadId") || "");
      const mode: Mode =
        !uploadId || d.get("sourceFileName") === "Calls"
          ? "dialer"
          : uploadMode.get(uploadId) || "sms";
      push("leads", d, mode);
    });
    convSnap.docs.forEach((d) => {
      const p = toE164(String(d.get("phone") || ""));
      const mode: Mode = d.get("callLead") === true || dialerPhones.has(p) ? "dialer" : "sms";
      push("conversations", d, mode);
    });
  }

  console.log("Documents that would be tagged (and ones already tagged):");
  (Object.keys(totals) as Col[]).forEach((c) => {
    const t = totals[c];
    console.log(
      `  ${c.padEnd(14)} sms ${String(t.sms).padStart(7)}   dialer ${String(t.dialer).padStart(7)}   already tagged ${t.already}`
    );
  });
  console.log(`\nTotal to write: ${plans.length}`);
  console.log(`MIXED uploads (dialed AND texted - kept as SMS): ${mixed.length}`);
  mixed.slice(0, 40).forEach((m) => console.log("  " + m));

  if (!apply) {
    console.log("\nDry run only - nothing was written. Re-run with --apply to tag these documents.");
    return;
  }
  if (plans.length === 0) {
    console.log("\nNothing to do.");
    return;
  }

  // ------------------------------------------------------------------- backup
  const dir = path.join(process.cwd(), "tools", "backups");
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, `mode-migration-${new Date().toISOString().replace(/[:.]/g, "-")}.json`);
  fs.writeFileSync(
    file,
    JSON.stringify(plans.map((p) => ({ col: p.col, id: p.id, mode: p.mode })))
  );
  console.log(`\nBackup written: ${file}`);

  // -------------------------------------------------------------------- apply
  const writer = adminDb.bulkWriter();
  let ok = 0;
  let skipped = 0;
  writer.onWriteError((err) => {
    // 5 NOT_FOUND (deleted since read), 9 FAILED_PRECONDITION (changed since read).
    if (err.code === 5 || err.code === 9) {
      skipped += 1;
      return false;
    }
    return err.failedAttempts < 5;
  });
  for (const p of plans) {
    writer
      .update(adminDb.collection(p.col).doc(p.id), { mode: p.mode }, { lastUpdateTime: p.updateTime })
      .then(
        () => {
          ok += 1;
          if (ok % 2000 === 0) console.log(`  ...${ok} written`);
        },
        () => {}
      );
  }
  await writer.close();
  console.log(`\nDone. Tagged ${ok} documents. Skipped ${skipped} that changed while running.`);
  if (skipped > 0) console.log("Run the same command again to pick up the skipped ones.");
  console.log(`To undo: npx tsx tools/migrate-mode.ts --rollback=${path.relative(process.cwd(), file)}`);
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
