"use client";

import {
  addDoc,
  arrayUnion,
  collection,
  doc,
  getDoc,
  getDocs,
  limit,
  query,
  serverTimestamp,
  setDoc,
  updateDoc,
  where,
} from "firebase/firestore";
import { auth, db } from "./firebase";
import { phoneDocId, reversePhone, toE164 } from "./phone";

// What a rep can do with a number during or right after a call:
//  - markInterested: flags the lead as an interested customer and opens a
//    conversation for it that shows in Replies under "★ Call Leads" until the
//    first text is sent (the send-reply API then clears the callLead flag)
//  - blockNumber: adds the number to the account's blocked list (same record
//    the Replies page "Block" action writes), so it is never texted or dialed

export type DispositionEvent = {
  phone: string;
  interested?: boolean;
  blocked?: boolean;
  badNumber?: boolean;
  // One number of a multi-number lead is bad; the lead itself is still callable.
  badPhone?: string;
  voicemail?: boolean;
};

function announce(detail: DispositionEvent) {
  window.dispatchEvent(new CustomEvent("lead-disposition", { detail }));
}

async function currentProfile() {
  const user = auth.currentUser;
  if (!user) throw new Error("You are not signed in.");
  const snap = await getDoc(doc(db, "users", user.uid));
  const data = snap.exists() ? snap.data() || {} : {};
  return { uid: user.uid, data };
}

// Existence check by query. A direct getDoc() on a conversation that doesn't
// exist is rejected by the security rules (they read resource.data.ownerUid,
// which is null for a missing document), so we look it up with a query that
// is scoped to the owner instead.
async function findConversation(uid: string, phone: string) {
  const snap = await getDocs(
    query(
      collection(db, "conversations"),
      where("ownerUid", "==", uid),
      where("phone", "==", phone),
      limit(1)
    )
  );
  return snap.docs[0] || null;
}

// Leads whose main number or any of its extra numbers (phone2-phone4) is this
// one. Equality-only queries, so no composite index is needed.
async function leadsForPhone(uid: string, phone: string) {
  for (const field of ["phone", "phone2", "phone3", "phone4"]) {
    const snap = await getDocs(
      query(collection(db, "leads"), where("ownerUid", "==", uid), where(field, "==", phone))
    );
    if (snap.docs.length > 0) return snap.docs;
  }
  return [];
}

export async function markInterested(rawPhone: string) {
  const phone = toE164(rawPhone);
  const { uid, data } = await currentProfile();

  // The lead goes to the "Call Leads" list. It only reaches Replies once the
  // first text is sent (see components/CallLeadsPanel.tsx), so no conversation
  // is created here.
  const leadDocs = await leadsForPhone(uid, phone);
  if (leadDocs.length > 0) {
    await Promise.all(
      leadDocs.map((d) =>
        updateDoc(d.ref, {
          interested: true,
          interestedPhone: phone,
          interestedAt: serverTimestamp(),
          contacted: false,
        })
      )
    );
  } else {
    // A number dialed by hand that isn't in any imported file.
    await addDoc(collection(db, "leads"), {
      uploadId: "",
      uploadedBy: uid,
      ownerUid: uid,
      name: "",
      phone,
      rawPhone: phone,
      status: "verified",
      validationNote: "Added from a call",
      sourceFileName: "Calls",
      mode: "dialer",
      interested: true,
      interestedAt: serverTimestamp(),
      contacted: false,
      createdAt: serverTimestamp(),
    });
  }

  // Open the conversation so the lead shows in Replies under "Call Leads".
  // A conversation that already has messages is left alone - it is already
  // in Replies.
  const convoRef = doc(db, "conversations", `${uid}_${phoneDocId(phone)}`);
  const existingConvo = await findConversation(uid, phone);
  if (!existingConvo) {
    const number = toE164(String(data.twilioNumber || data.assignedTwilioNumber || ""));
    const leadName = String(leadDocs.find((d) => d.get("name"))?.get("name") || "");
    await setDoc(convoRef, {
      ownerUid: uid,
      ownerEmail: String(data.email || ""),
      ownerName: String(data.name || ""),
      ownerRole: String(data.role || "user"),
      phone,
      phoneReversed: reversePhone(phone),
      name: leadName,
      twilioNumber: number,
      assignedTwilioNumber: number,
      lastMessage: "Interested customer (from call)",
      lastDirection: "outbound",
      lastMessageAt: serverTimestamp(),
      createdAt: serverTimestamp(),
      updatedAt: serverTimestamp(),
      status: "call_lead",
      hasReply: false,
      unreadCount: 0,
      replyCount: 0,
      outboundCount: 0,
      messageCount: 0,
      blocked: false,
      callLead: true,
      mode: "dialer",
    });
  }

  announce({ phone, interested: true });
}

// Wrong or disconnected number. Separate from blocking: nothing is added to
// the blocked list. The lead is flagged badNumber and its status becomes
// "invalid", so the dialer and bulk texting both skip it from now on, and it
// is listed under the "Wrong / Disconnected" filter.
export async function markBadNumber(rawPhone: string) {
  const phone = toE164(rawPhone);
  const { uid } = await currentProfile();
  const note = "Wrong or disconnected number (from call)";

  const leadDocs = await leadsForPhone(uid, phone);
  if (leadDocs.length > 0) {
    // A lead with other numbers left only loses this one number; it is marked
    // bad as a whole only when none of its numbers are usable any more.
    let wholeLeadBad = false;
    await Promise.all(
      leadDocs.map((d) => {
        const nums = [d.get("phone"), d.get("phone2"), d.get("phone3"), d.get("phone4")]
          .map((x) => toE164(String(x || "")))
          .filter((n) => /^\+\d{8,15}$/.test(n));
        const bad = new Set<string>([...((d.get("badPhones") as string[]) || []).map(String), phone]);
        const remaining = nums.filter((n) => !bad.has(n));
        if (remaining.length > 0) {
          return updateDoc(d.ref, { badPhones: arrayUnion(phone) });
        }
        wholeLeadBad = true;
        return updateDoc(d.ref, {
          badPhones: arrayUnion(phone),
          badNumber: true,
          badNumberAt: serverTimestamp(),
          interested: false,
          status: "invalid",
          validationNote: note,
        });
      })
    );
    announce(
      wholeLeadBad
        ? { phone, badNumber: true, interested: false, badPhone: phone }
        : { phone, badPhone: phone }
    );
    return;
  } else {
    await addDoc(collection(db, "leads"), {
      uploadId: "",
      uploadedBy: uid,
      ownerUid: uid,
      name: "",
      phone,
      rawPhone: phone,
      status: "invalid",
      validationNote: note,
      sourceFileName: "Calls",
      mode: "dialer",
      badNumber: true,
      badNumberAt: serverTimestamp(),
      interested: false,
      createdAt: serverTimestamp(),
    });
  }

  announce({ phone, badNumber: true, interested: false });
}

// The call went to voicemail / an answering machine. The lead is flagged so
// it can be listed separately ("Voicemail" filter); nothing else changes.
export async function markVoicemail(rawPhone: string) {
  const phone = toE164(rawPhone);
  const { uid } = await currentProfile();
  const leadDocs = await leadsForPhone(uid, phone);
  await Promise.all(
    leadDocs.map((d) => updateDoc(d.ref, { voicemail: true, voicemailAt: serverTimestamp() }))
  );
  announce({ phone, voicemail: true });
}

// Opens a number for texting from the Dialer's follow-up list. If ANY
// conversation already exists for it (Messaging or Dialer) it is left exactly
// as it is; otherwise a Dialer conversation is created, so the first text
// belongs to the Dialer. Returns the number in the form the thread page uses.
export async function openForTexting(rawPhone: string, name = ""): Promise<string> {
  const phone = toE164(rawPhone);
  const { uid, data } = await currentProfile();
  const existing = await findConversation(uid, phone);
  if (!existing) {
    const number = toE164(String(data.twilioNumber || data.assignedTwilioNumber || ""));
    await setDoc(doc(db, "conversations", `${uid}_${phoneDocId(phone)}`), {
      ownerUid: uid,
      ownerEmail: String(data.email || ""),
      ownerName: String(data.name || ""),
      ownerRole: String(data.role || "user"),
      phone,
      phoneReversed: reversePhone(phone),
      name,
      twilioNumber: number,
      assignedTwilioNumber: number,
      lastMessage: "Call lead - no text sent yet",
      lastDirection: "outbound",
      lastMessageAt: serverTimestamp(),
      createdAt: serverTimestamp(),
      updatedAt: serverTimestamp(),
      status: "call_lead",
      hasReply: false,
      unreadCount: 0,
      replyCount: 0,
      outboundCount: 0,
      messageCount: 0,
      blocked: false,
      callLead: true,
      mode: "dialer",
    });
  }
  return phone;
}

export async function blockNumber(rawPhone: string) {
  const phone = toE164(rawPhone);
  const { uid, data } = await currentProfile();
  const number = String(data.twilioNumber || data.assignedTwilioNumber || "").trim();

  await setDoc(
    doc(db, "blacklisted_numbers", `${uid}_${phoneDocId(phone)}`),
    {
      ownerUid: uid,
      ownerEmail: String(data.email || ""),
      ownerName: String(data.name || ""),
      phone,
      twilioNumber: number,
      assignedTwilioNumber: String(data.assignedTwilioNumber || ""),
      status: "blocked",
      source: "manual_block_from_call",
      reason: "manual_block",
      lastKeyword: "STOP",
      lastBody: "",
      blockedAt: serverTimestamp(),
      updatedAt: serverTimestamp(),
      unblockedAt: null,
    },
    { merge: true }
  );

  // Only touch a conversation that already exists.
  const existingConvo = await findConversation(uid, phone);
  if (existingConvo) {
    await updateDoc(existingConvo.ref, {
      status: "blocked",
      blocked: true,
      updatedAt: serverTimestamp(),
    });
  }

  const leadDocs = await leadsForPhone(uid, phone);
  await Promise.all(
    leadDocs.map((d) => updateDoc(d.ref, { interested: false, blockedByCall: true }))
  );

  announce({ phone, blocked: true, interested: false });
}
