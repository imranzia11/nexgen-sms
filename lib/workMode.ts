import type { WorkMode } from "./mode";

// Which workspace (Messaging / Dialer) this device last used, per account.
// Stored locally on purpose: it is a convenience for this device, not data.

const modeKey = (uid: string) => `workMode:${uid}`;
const skipKey = (uid: string) => `workModeSkip:${uid}`;

export function getStoredMode(uid: string): WorkMode | null {
  try {
    const v = window.localStorage.getItem(modeKey(uid));
    return v === "dialer" || v === "sms" ? v : null;
  } catch {
    return null;
  }
}

export function setStoredMode(uid: string, mode: WorkMode) {
  try {
    window.localStorage.setItem(modeKey(uid), mode);
  } catch {
    /* ignore */
  }
}

export function getSkipChooser(uid: string): boolean {
  try {
    return window.localStorage.getItem(skipKey(uid)) === "1";
  } catch {
    return false;
  }
}

export function setSkipChooser(uid: string, skip: boolean) {
  try {
    if (skip) window.localStorage.setItem(skipKey(uid), "1");
    else window.localStorage.removeItem(skipKey(uid));
  } catch {
    /* ignore */
  }
}

export function routeForMode(mode: WorkMode) {
  return mode === "dialer" ? "/dialer" : "/dashboard";
}
