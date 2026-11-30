"use client";

import { auth } from "./firebase";

// Browser-side calling. One shared Twilio Voice Device per tab, so every
// call icon on a page drives the same call bar. The Voice SDK is loaded on
// first use (it needs `window`/WebRTC and shouldn't weigh down pages that
// never place a call).

export type CallStatus = "idle" | "connecting" | "ringing" | "in-call" | "ended" | "error";

export type CallState = {
  status: CallStatus;
  to: string;
  // Who is being called, shown in the call panel (optional).
  name: string;
  company: string;
  muted: boolean;
  seconds: number;
  error: string;
};

const initialState: CallState = {
  status: "idle",
  to: "",
  name: "",
  company: "",
  muted: false,
  seconds: 0,
  error: "",
};

let state: CallState = initialState;
const listeners = new Set<(s: CallState) => void>();

let device: any = null;
let activeCall: any = null;
let timer: ReturnType<typeof setInterval> | null = null;
let availability: Promise<boolean> | null = null;
let cachedToken: { token: string; at: number } | null = null;

function setState(patch: Partial<CallState>) {
  state = { ...state, ...patch };
  listeners.forEach((l) => l(state));
}

export function subscribeCall(listener: (s: CallState) => void) {
  listeners.add(listener);
  listener(state);
  return () => {
    listeners.delete(listener);
  };
}

async function fetchToken(): Promise<{ enabled: boolean; token?: string }> {
  const user = auth.currentUser;
  if (!user) return { enabled: false };
  const idToken = await user.getIdToken();
  const res = await fetch("/api/voice/token", {
    headers: { Authorization: `Bearer ${idToken}` },
  });
  const json = await res.json().catch(() => ({}));
  if (!res.ok || json?.ok === false) {
    throw new Error(json?.error || "Could not start calling.");
  }
  if (json.enabled !== true) return { enabled: false };
  cachedToken = { token: json.token, at: Date.now() };
  return { enabled: true, token: json.token };
}

// Whether calling is switched on for the signed-in account. Cached per tab.
export function isVoiceAvailable(): Promise<boolean> {
  if (!availability) {
    availability = fetchToken()
      .then((r) => r.enabled)
      .catch(() => false);
  }
  return availability;
}

async function ensureDevice() {
  if (device) return device;

  const tokenResult =
    cachedToken && Date.now() - cachedToken.at < 50 * 60 * 1000
      ? { enabled: true, token: cachedToken.token }
      : await fetchToken();
  if (!tokenResult.enabled || !tokenResult.token) {
    throw new Error("Calling is not enabled for this account.");
  }

  const { Device } = await import("@twilio/voice-sdk");
  device = new Device(tokenResult.token, {
    codecPreferences: ["opus", "pcmu"] as any,
    closeProtection: true,
    tokenRefreshMs: 5 * 60 * 1000,
  } as any);

  // Keep the token fresh for long sessions (a sleeping/background tab can
  // miss the SDK's own timer, so also refresh on a fixed interval).
  const refreshToken = async () => {
    try {
      const fresh = await fetchToken();
      if (fresh.token && device) device.updateToken(fresh.token);
      return true;
    } catch {
      return false;
    }
  };
  device.on("tokenWillExpire", () => {
    void refreshToken();
  });
  setInterval(() => void refreshToken(), 20 * 60 * 1000);
  if (typeof document !== "undefined") {
    document.addEventListener("visibilitychange", () => {
      if (document.visibilityState === "visible") void refreshToken();
    });
  }
  device.on("error", async (err: any) => {
    // 20104 = expired token: swap in a fresh one instead of failing the dialer.
    if (err?.code === 20104) {
      await refreshToken();
      setState({ status: "idle", error: "" } as any);
      return;
    }
    setState({ status: "error", error: err?.message || "Calling error." });
  });

  return device;
}

// Loads the Voice SDK and registers the device ahead of the first call so
// the first dial isn't delayed by setup. Errors surface on the real call.
export async function warmUpVoice() {
  try {
    await ensureDevice();
  } catch {
    /* ignored */
  }
}

function stopTimer() {
  if (timer) clearInterval(timer);
  timer = null;
}

function finishCall() {
  stopTimer();
  activeCall = null;
  setState({ status: "ended", muted: false });
  setTimeout(() => {
    if (state.status === "ended") setState({ ...initialState });
  }, 2500);
}

export async function startCall(to: string, meta?: { name?: string; company?: string }) {
  if (activeCall || state.status === "connecting") return;

  try {
    setState({
      ...initialState,
      status: "connecting",
      to,
      name: String(meta?.name || "").trim(),
      company: String(meta?.company || "").trim(),
    });
    const dev = await ensureDevice();

    // Asks the browser for microphone access the first time.
    const call = await dev.connect({ params: { To: to } });
    activeCall = call;

    call.on("ringing", () => setState({ status: "ringing" }));
    call.on("accept", () => {
      setState({ status: "in-call", seconds: 0 });
      stopTimer();
      timer = setInterval(() => setState({ seconds: state.seconds + 1 }), 1000);
    });
    call.on("disconnect", finishCall);
    call.on("cancel", finishCall);
    call.on("reject", finishCall);
    call.on("error", (err: any) => {
      stopTimer();
      activeCall = null;
      setState({ status: "error", error: err?.message || "The call failed." });
    });
  } catch (error: any) {
    activeCall = null;
    const denied = /permission|denied|NotAllowed/i.test(String(error?.message || error));
    setState({
      status: "error",
      error: denied
        ? "Microphone access is blocked. Allow the microphone and try again."
        : error?.message || "Could not start the call.",
    });
  }
}

export function hangUp() {
  if (activeCall) {
    activeCall.disconnect();
  } else {
    setState({ ...initialState });
  }
}

export function toggleMute() {
  if (!activeCall) return;
  const next = !state.muted;
  activeCall.mute(next);
  setState({ muted: next });
}

// Presses a keypad button on the live call (for phone menus: "press 1", etc.).
export function sendDigit(digit: string) {
  if (!activeCall || !/^[0-9*#]$/.test(digit)) return false;
  activeCall.sendDigits(digit);
  return true;
}

export function dismissCallError() {
  setState({ ...initialState });
}
