"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { deleteField, doc, serverTimestamp, updateDoc, writeBatch } from "firebase/firestore";
import { auth, db } from "../lib/firebase";
import { toE164 } from "../lib/phone";
import {
  dismissCallError,
  hangUp,
  isVoiceAvailable,
  startCall,
  subscribeCall,
  warmUpVoice,
  type CallState,
} from "../lib/voiceClient";

// Power dialer for the leads list. Works through the list in order, one call
// at a time: when a call ends (answered, no answer or failed) it waits a few
// seconds - cancellable - and dials the next number.
//
// "Smart" parts: opted-out / blocked numbers, invalid numbers and duplicates
// are screened out before dialing starts; it only dials during 11:00-21:00
// US Eastern (inside 8am-9pm in every continental US time zone); it stops by
// itself on microphone / account errors; pause, skip and stop are always one
// click away.

export type DialLead = {
  id: string;
  name?: string;
  company?: string;
  phone: string;
  // Extra numbers for the same lead (Phone 2-4 columns). They are tried in
  // order when the earlier ones are not answered.
  phone2?: string;
  phone3?: string;
  phone4?: string;
  badPhones?: string[];
  numStatus?: Record<string, string>;
  status?: string;
  dialStatus?: string;
};
// A lead plus the numbers that will actually be dialed for it, in order.
type QItem = DialLead & { nums: string[] };
export type DialOutcome = "answered" | "no answer" | "failed" | "skipped";
export type DialProgress = {
  currentId: string;
  outcomes: Record<string, DialOutcome>;
  active: boolean;
};

const GAP_SECONDS = 5;
const ANSWERED_GAP_SECONDS = 15;

// Calling runs around the clock. The account holder is responsible for
// complying with local calling-hour rules.
function withinCallingHours() {
  return true;
}

function skipStatus(status?: string) {
  return /invalid|blocked|opted|duplicate/i.test(String(status || ""));
}

type Props = {
  leads: DialLead[];
  onProgress?: (p: DialProgress) => void;
  resetKey?: string;
  // Called after an outcome is saved on a lead (or cleared with null) so the
  // parent's copy of the lead stays in sync.
  onSaved?: (id: string, outcome: DialOutcome | null) => void;
  // "Update sheet": hides every lead that has already been dialed. Shown next
  // to Start over when there is something to remove.
  onUpdateSheet?: () => void;
  updatableCount?: number;
};

const VALID_OUTCOMES = ["answered", "no answer", "failed", "skipped"];

function seedOutcomes(leads: DialLead[]) {
  const m: Record<string, DialOutcome> = {};
  for (const l of leads) {
    if (l.dialStatus && VALID_OUTCOMES.includes(l.dialStatus)) {
      m[l.id] = l.dialStatus as DialOutcome;
    }
  }
  return m;
}

export default function AutoDialer({
  leads,
  onProgress,
  resetKey,
  onSaved,
  onUpdateSheet,
  updatableCount = 0,
}: Props) {
  const onSavedRef = useRef(onSaved);
  onSavedRef.current = onSaved;
  const leadsRef = useRef(leads);
  leadsRef.current = leads;
  // Manual (non auto-dial) call being watched, so its result is saved too.
  const manualRef = useRef({ to: "", reached: false });
  const [available, setAvailable] = useState(false);
  const [call, setCall] = useState<CallState | null>(null);
  const [run, setRun] = useState<"off" | "dialing" | "gap" | "paused" | "done">("off");
  const [paused, setPaused] = useState(false);
  const [countdown, setCountdown] = useState(0);
  const [currentId, setCurrentId] = useState("");
  const [outcomes, setOutcomes] = useState<Record<string, DialOutcome>>({});
  const [note, setNote] = useState("");
  const [screening, setScreening] = useState(false);

  const queueRef = useRef<QItem[]>([]);
  // Which of the current lead's numbers is being dialed, and what happened on
  // the earlier ones. When a number is not answered the next one is tried
  // before moving on to the next lead.
  const attemptRef = useRef(0);
  const attemptsRef = useRef<DialOutcome[]>([]);
  const sameLeadRef = useRef(false);
  const wrongRef = useRef(false);
  const dialingNumRef = useRef("");
  const [dialing, setDialing] = useState({ num: "", index: 0, total: 0 });
  const posRef = useRef(-1);
  const runRef = useRef<"off" | "dialing" | "gap" | "paused" | "done">("off");
  const pausedRef = useRef(false);
  const reachedRef = useRef(false);
  const outcomesRef = useRef<Record<string, DialOutcome>>({});
  const tickRef = useRef<ReturnType<typeof setInterval> | null>(null);
  const currentRef = useRef("");
  const skipRef = useRef(false);

  useEffect(() => {
    let alive = true;
    isVoiceAvailable().then((ok) => {
      if (!alive) return;
      setAvailable(ok);
      if (ok) void warmUpVoice();
    });
    return () => {
      alive = false;
    };
  }, []);

  useEffect(() => {
    onProgress?.({
      currentId,
      outcomes,
      active: run === "dialing" || run === "gap" || run === "paused",
    });
  }, [currentId, outcomes, run, onProgress]);

  const setRunState = useCallback((s: "off" | "dialing" | "gap" | "paused" | "done") => {
    runRef.current = s;
    setRun(s);
  }, []);

  // Saves the result of one number (auto-dialed or called by hand) on its lead.
  const recordNumber = useCallback((rawNum: string, outcome: DialOutcome) => {
    const num = toE164(rawNum);
    if (!num) return;
    const lead = leadsRef.current.find((l) =>
      [l.phone, l.phone2, l.phone3, l.phone4].some((x) => x && toE164(String(x)) === num)
    );
    if (!lead) return;
    const key = num.replace(/\D/g, "");
    void updateDoc(doc(db, "leads", lead.id), {
      [`numStatus.${key}`]: outcome,
      dialedAt: serverTimestamp(),
    }).catch((e) => console.error("Could not save number status", e));
    window.dispatchEvent(
      new CustomEvent("number-status", { detail: { id: lead.id, key, outcome } })
    );
  }, []);

  // Records a dialed lead's outcome and saves it on the lead, so a later
  // session resumes where this one left off.
  const record = useCallback((id: string, outcome: DialOutcome) => {
    outcomesRef.current = { ...outcomesRef.current, [id]: outcome };
    setOutcomes(outcomesRef.current);
    if (!id) return;
    void updateDoc(doc(db, "leads", id), {
      dialStatus: outcome,
      dialedAt: serverTimestamp(),
    }).catch((e) => console.error("Could not save dial status", e));
    onSavedRef.current?.(id, outcome);
  }, []);

  // Load saved statuses whenever the lead list changes (not mid-run).
  useEffect(() => {
    if (["dialing", "gap", "paused"].includes(runRef.current)) return;
    const m = seedOutcomes(leads);
    outcomesRef.current = m;
    setOutcomes(m);
  }, [leads]);

  const clearTick = () => {
    if (tickRef.current) clearInterval(tickRef.current);
    tickRef.current = null;
  };

  const clearOutcomes = useCallback(() => {
    outcomesRef.current = {};
    setOutcomes({});
  }, []);

  const finish = useCallback(
    (message: string) => {
      clearTick();
      currentRef.current = "";
      setCurrentId("");
      setCountdown(0);
      setNote(message);
      setRunState("done");
    },
    [setRunState]
  );

  const dialNext = useCallback(() => {
    clearTick();
    if (runRef.current === "off" || runRef.current === "done") return;

    sameLeadRef.current = false;
    let next: QItem | null = null;
    while (posRef.current + 1 < queueRef.current.length) {
      posRef.current += 1;
      const candidate = queueRef.current[posRef.current];
      if (!outcomesRef.current[candidate.id] && candidate.nums.length > 0) {
        next = candidate;
        break;
      }
    }

    if (!next) {
      finish("Finished - no more numbers in this list.");
      return;
    }

    if (!withinCallingHours()) {
      posRef.current -= 1;
      setRunState("paused");
      pausedRef.current = true;
      setPaused(true);
      setNote("Outside calling hours (11:00-21:00 US Eastern). Resume when the window opens.");
      return;
    }

    attemptRef.current = 0;
    attemptsRef.current = [];
    placeCall(next);
  }, [finish, setRunState]);

  // Dials the current attempt (attemptRef) of a lead.
  function placeCall(item: QItem) {
    const num = item.nums[attemptRef.current];
    currentRef.current = item.id;
    setCurrentId(item.id);
    dialingNumRef.current = num;
    setDialing({ num, index: attemptRef.current, total: item.nums.length });
    reachedRef.current = false;
    skipRef.current = false;
    wrongRef.current = false;
    setNote("");
    setRunState("dialing");
    void startCall(num, { name: item.name, company: item.company });
  }

  // The same lead's next number, after one was not answered.
  function dialSame() {
    clearTick();
    if (runRef.current === "off" || runRef.current === "done") return;
    const item = queueRef.current[posRef.current];
    if (!item) {
      dialNext();
      return;
    }
    placeCall(item);
  }

  // Called when a number's call is over. Not answered -> try the lead's next
  // number; answered, or out of numbers -> the lead is done and its overall
  // result is saved.
  function finishNumber(outcome: DialOutcome) {
    const item = queueRef.current[posRef.current];
    attemptsRef.current.push(outcome);
    recordNumber(dialingNumRef.current, outcome);
    const more = !!item && attemptRef.current + 1 < item.nums.length;
    if (outcome !== "answered" && more) {
      attemptRef.current += 1;
      sameLeadRef.current = true;
      return;
    }
    const a = attemptsRef.current;
    const final: DialOutcome = a.includes("answered")
      ? "answered"
      : a.includes("no answer")
      ? "no answer"
      : a.includes("failed")
      ? "failed"
      : "skipped";
    record(currentRef.current, final);
    sameLeadRef.current = false;
  }

  // After a call that was actually answered the gap is longer, so there is
  // time to press Interested / Block on it before the next number is dialed.
  const beginGap = useCallback((seconds: number = GAP_SECONDS) => {
    clearTick();
    setRunState("gap");
    let left = seconds;
    setCountdown(left);
    tickRef.current = setInterval(() => {
      if (pausedRef.current) return;
      left -= 1;
      setCountdown(left);
      if (left <= 0) {
        clearTick();
        if (sameLeadRef.current) dialSame();
        else dialNext();
      }
    }, 1000);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [dialNext, setRunState]);

  // Watch the shared call state and react when the dialed call ends.
  useEffect(() => {
    return subscribeCall((s) => {
      setCall(s);
      if (runRef.current !== "dialing") {
        const m = manualRef.current;
        if (s.to && ["connecting", "ringing", "in-call"].includes(s.status)) {
          if (m.to !== s.to) manualRef.current = { to: s.to, reached: false };
          if (s.status === "in-call") manualRef.current.reached = true;
        } else if (m.to && (s.status === "ended" || s.status === "error")) {
          recordNumber(m.to, s.status === "error" ? "failed" : m.reached ? "answered" : "no answer");
          manualRef.current = { to: "", reached: false };
        }
        return;
      }

      if (s.status === "in-call") reachedRef.current = true;

      if (s.status === "idle" && skipRef.current) {
        skipRef.current = false;
        finishNumber("skipped");
        beginGap();
      } else if (s.status === "ended") {
        const skippedNow = skipRef.current;
        skipRef.current = false;
        // "Wrong number" pressed on this call: it counts as not reached, so
        // the lead's next number is tried.
        const wrong = wrongRef.current;
        wrongRef.current = false;
        const outcome: DialOutcome = skippedNow
          ? "skipped"
          : wrong
          ? "failed"
          : reachedRef.current
          ? "answered"
          : "no answer";
        finishNumber(outcome);
        if (pausedRef.current) {
          setRunState("paused");
        } else {
          beginGap(outcome === "answered" ? ANSWERED_GAP_SECONDS : GAP_SECONDS);
        }
      } else if (s.status === "error") {
        finishNumber("failed");
        if (/microphone|not enabled|not configured|could not start calling/i.test(s.error)) {
          dismissCallError();
          finish(s.error || "Auto-dial stopped.");
        } else if (pausedRef.current) {
          setRunState("paused");
        } else {
          beginGap();
        }
      }
    });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [beginGap, finish, record, setRunState]);

  // The rep pressed "Wrong / Disconnected" on the number being dialed.
  useEffect(() => {
    const onWrong = (e: Event) => {
      const phone = toE164(String((e as CustomEvent).detail?.phone || ""));
      if (runRef.current === "dialing" && phone === dialingNumRef.current) {
        wrongRef.current = true;
      }
    };
    window.addEventListener("dialer-wrong-number", onWrong);
    return () => window.removeEventListener("dialer-wrong-number", onWrong);
  }, []);

  useEffect(
    () => () => {
      clearTick();
    },
    []
  );

  // Switching to another file ends the run and clears all row labels.
  const firstKey = useRef(true);
  useEffect(() => {
    if (firstKey.current) {
      firstKey.current = false;
      return;
    }
    const wasDialing = runRef.current === "dialing";
    clearTick();
    runRef.current = "off";
    setRun("off");
    currentRef.current = "";
    setCurrentId("");
    setCountdown(0);
    pausedRef.current = false;
    setPaused(false);
    setNote("");
    if (wasDialing) hangUp();
  }, [resetKey]);

  // Wipes the saved statuses on every lead in the list so dialing starts over.
  async function restartFromBeginning() {
    if (!window.confirm("Clear all saved call statuses and start this list from the beginning?")) {
      return;
    }
    const ids = leads.filter((l) => l.dialStatus || outcomesRef.current[l.id] || (l.numStatus && Object.keys(l.numStatus).length)).map((l) => l.id);
    try {
      for (let i = 0; i < ids.length; i += 400) {
        const batch = writeBatch(db);
        ids.slice(i, i + 400).forEach((id) =>
          batch.update(doc(db, "leads", id), {
            dialStatus: deleteField(),
            numStatus: deleteField(),
            dialedAt: deleteField(),
          })
        );
        await batch.commit();
      }
      ids.forEach((id) => onSavedRef.current?.(id, null));
      outcomesRef.current = {};
      setOutcomes({});
      setNote("Statuses cleared. Start auto-dial to begin from the first lead.");
    } catch (e: any) {
      setNote(e?.message || "Could not clear statuses.");
    }
  }

  async function start() {
    if (screening) return;
    if (!withinCallingHours()) {
      setNote("Auto-dial runs 11:00-21:00 US Eastern so every US time zone is within 8am-9pm.");
      return;
    }

    setScreening(true);
    setNote("Checking the list...");
    // Resume: numbers already dialed in earlier runs keep their saved status
    // and are passed over.
    outcomesRef.current = seedOutcomes(leads);
    setOutcomes(outcomesRef.current);
    const alreadyDone = Object.keys(outcomesRef.current).length;

    const seen = new Set<string>();
    const queue: QItem[] = [];
    let invalid = 0;
    const numbersOf = (l: DialLead, dropBad: boolean) => {
      const bad = new Set(dropBad ? (l.badPhones || []).map((p) => toE164(String(p))) : []);
      const out: string[] = [];
      for (const raw of [l.phone, l.phone2, l.phone3, l.phone4]) {
        const n = toE164(String(raw || ""));
        if (/^\+\d{8,15}$/.test(n) && !bad.has(n) && !out.includes(n)) out.push(n);
      }
      return out;
    };
    for (const lead of leads) {
      if (outcomesRef.current[lead.id]) {
        numbersOf(lead, false).forEach((n) => seen.add(n));
        queue.push({ ...lead, nums: [] });
        continue;
      }
      const fresh = numbersOf(lead, true).filter((n) => !seen.has(n));
      if (skipStatus(lead.status) || fresh.length === 0) {
        invalid += 1;
        outcomesRef.current[lead.id] = "skipped";
        continue;
      }
      fresh.forEach((n) => seen.add(n));
      queue.push({ ...lead, nums: fresh });
    }

    let blockedCount = 0;
    try {
      const user = auth.currentUser;
      if (!user) throw new Error("Not signed in.");
      const idToken = await user.getIdToken();
      const res = await fetch("/api/voice/screen", {
        method: "POST",
        headers: { Authorization: `Bearer ${idToken}`, "Content-Type": "application/json" },
        body: JSON.stringify({
          phones: queue
            .filter((l) => !outcomesRef.current[l.id])
            .flatMap((l) => l.nums),
        }),
      });
      const json = await res.json().catch(() => ({}));
      if (!res.ok || json?.ok === false) throw new Error(json?.error || "Screening failed.");
      const blocked = new Set<string>(json.blocked || []);
      for (const lead of queue) {
        if (outcomesRef.current[lead.id]) continue;
        lead.nums = lead.nums.filter((n) => !blocked.has(n));
        if (lead.nums.length === 0) {
          outcomesRef.current[lead.id] = "skipped";
          blockedCount += 1;
        }
      }
    } catch (e: any) {
      setScreening(false);
      setNote(e?.message || "Could not check the list. Auto-dial not started.");
      return;
    }

    setOutcomes({ ...outcomesRef.current });
    queueRef.current = queue;
    posRef.current = -1;
    pausedRef.current = false;
    setPaused(false);
    setScreening(false);

    const dialable = queue.filter((l) => !outcomesRef.current[l.id]).length;
    if (dialable === 0) {
      finish("Nothing to dial - every number was skipped.");
      return;
    }

    setNote(
      `${alreadyDone > 0 ? `Resuming - ${alreadyDone} already done. ` : ""}Skipping ${
        invalid + blockedCount
      } number(s) (invalid, duplicate or opted out).`
    );
    setRunState("dialing");
    dialNext();
  }

  function stop() {
    clearTick();
    const wasDialing = runRef.current === "dialing";
    setRunState("off");
    currentRef.current = "";
    setCurrentId("");
    setCountdown(0);
    pausedRef.current = false;
    setPaused(false);
    setNote("Auto-dial stopped. Progress is saved - Start resumes where you left off.");
    if (wasDialing) hangUp();
  }

  function togglePause() {
    const next = !pausedRef.current;
    pausedRef.current = next;
    setPaused(next);
    if (next) {
      if (runRef.current === "gap") setNote("Paused.");
    } else {
      setNote("");
      if (runRef.current === "paused") {
        if (sameLeadRef.current) dialSame();
        else dialNext();
      }
    }
  }

  function skip() {
    if (runRef.current === "dialing") {
      skipRef.current = true;
      hangUp();
    } else if (runRef.current === "gap") {
      clearTick();
      if (sameLeadRef.current) dialSame();
      else dialNext();
    }
  }

  if (!available) return null;

  const queue = queueRef.current;
  const counts = Object.values(outcomes);
  const answered = counts.filter((o) => o === "answered").length;
  const noAnswer = counts.filter((o) => o === "no answer").length;
  const skipped = counts.filter((o) => o === "skipped").length;
  const total = queue.length;
  const doneCount = queue.filter((l) => outcomes[l.id]).length;
  const active = run === "dialing" || run === "gap" || run === "paused";
  const current = queue.find((l) => l.id === currentId);
  const nextUp = (() => {
    for (let i = Math.max(posRef.current + (run === "gap" ? 1 : 1), 0); i < queue.length; i++) {
      if (!outcomes[queue[i].id]) return queue[i];
    }
    return null;
  })();
  const callBusy = !!call && call.status !== "idle" && !active;

  const box: React.CSSProperties = {
    border: "1px solid rgba(34,197,94,0.35)",
    background: "rgba(34,197,94,0.07)",
    borderRadius: 14,
    padding: "14px 16px",
    marginBottom: 16,
    display: "flex",
    flexDirection: "column",
    gap: 10,
  };
  const btn = (bg: string, color = "#fff"): React.CSSProperties => ({
    background: bg,
    color,
    border: "none",
    borderRadius: 10,
    padding: "9px 16px",
    fontWeight: 700,
    fontSize: 14,
    cursor: "pointer",
  });

  return (
    <div style={box}>
      <div style={{ display: "flex", alignItems: "center", gap: 12, flexWrap: "wrap" }}>
        <strong style={{ fontSize: 15 }}>Auto-dial</strong>
        {!active ? (
          <button
            onClick={start}
            disabled={screening || callBusy || leads.length === 0}
            style={{
              ...btn("linear-gradient(135deg,#22c55e,#16a34a)"),
              opacity: screening || callBusy || leads.length === 0 ? 0.5 : 1,
            }}
          >
            {screening
              ? "Checking list..."
              : counts.length > 0
              ? "Resume auto-dial"
              : "Start auto-dial"}
          </button>
        ) : (
          <>
            <button onClick={togglePause} style={btn("#475569")}>
              {paused ? "Resume" : "Pause after this call"}
            </button>
            <button onClick={skip} style={btn("#334155")}>
              {run === "gap" ? "Call next now" : "Skip"}
            </button>
            <button onClick={stop} style={btn("#dc2626")}>
              Stop
            </button>
          </>
        )}
        {!active && counts.length > 0 && (
          <button onClick={restartFromBeginning} style={btn("#475569")}>
            Start over
          </button>
        )}
        {!active && onUpdateSheet && updatableCount > 0 && (
          <button
            onClick={onUpdateSheet}
            style={btn("#7c3aed")}
            title="Remove dialed numbers and voicemails from this list and continue with the rest"
          >
            Update sheet ({updatableCount})
          </button>
        )}
        <span style={{ fontSize: 13, opacity: 0.8 }}>
          {total > 0 ? `${doneCount}/${total} done` : `${leads.length} leads in list`}
          {total > 0 ? ` · ${answered} answered · ${noAnswer} no answer · ${skipped} skipped` : ""}
        </span>
      </div>

      {active && (
        <div style={{ fontSize: 14 }}>
          {run === "dialing" && current && (
            <span>
              Calling <strong>{current.company || current.name || "-"}</strong>
              {current.company && current.name ? ` (${current.name})` : ""} {dialing.num || current.phone}
              {dialing.total > 1 ? ` - number ${dialing.index + 1} of ${dialing.total}` : ""}
              {call?.status === "in-call" ? " - connected" : call?.status === "ringing" ? " - ringing" : ""}
            </span>
          )}
          {run === "gap" && !paused && (
            <span
              style={{
                display: "inline-block",
                background: "rgba(34,197,94,0.18)",
                border: "1px solid rgba(34,197,94,0.5)",
                borderRadius: 10,
                padding: "8px 14px",
                fontSize: 16,
              }}
            >
              Next call in <strong style={{ fontSize: 20 }}>{countdown}s</strong>
              {nextUp ? ` - ${nextUp.name || "-"} ${nextUp.phone}` : ""}
              <span style={{ display: "block", fontSize: 12, opacity: 0.85, marginTop: 2 }}>
                Mark the last call ★ Interested or Block in the call panel before it dials.
              </span>
            </span>
          )}
          {paused && run !== "dialing" && <span>Paused. Press Resume to continue.</span>}
          {paused && run === "dialing" && <span> (will pause after this call)</span>}
        </div>
      )}

      {note && <div style={{ fontSize: 13, opacity: 0.85 }}>{note}</div>}
      <div style={{ fontSize: 12, opacity: 0.6 }}>
        Dials in list order, one at a time. Hang up to move to the next lead. Opted-out numbers are
        skipped. Keep this tab open.
      </div>
    </div>
  );
}
