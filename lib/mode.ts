// Workspace mode. Every upload, lead and conversation belongs to exactly one:
//   "sms"    - Messaging (the original workspace)
//   "dialer" - Dialer (call leads and the conversations that grow out of them)
//
// Records created before modes existed have no `mode` field and count as
// "sms", so reading code must always go through modeOf() instead of comparing
// the raw field.

export type WorkMode = "sms" | "dialer";

export function modeOf(doc?: { mode?: unknown } | null): WorkMode {
  return doc?.mode === "dialer" ? "dialer" : "sms";
}
