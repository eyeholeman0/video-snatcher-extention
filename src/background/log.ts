/**
 * Detection diagnostics: a small ring buffer persisted to
 * chrome.storage.session, so a failed run can be inspected AFTER the fact.
 *
 * Read it from the service-worker console (or any extension page console):
 *   chrome.storage.session.get("detection_log").then(console.log)
 */

export interface LogEntry {
  t: number;
  level: "info" | "warn";
  event: string;
  detail?: Record<string, unknown>;
}

const STORAGE_KEY = "detection_log";
const MAX_ENTRIES = 300;
const buffer: LogEntry[] = [];

/**
 * Record one detection-pipeline event. Info goes to console.debug, warnings
 * to console.warn (the e2e "no console errors" hook only flags console.error).
 * Logging is fire-and-forget: it must never break detection itself.
 */
export function logDetection(
  event: string,
  detail?: Record<string, unknown>,
  level: "info" | "warn" = "info",
): void {
  buffer.push({ t: Date.now(), level, event, detail });
  if (buffer.length > MAX_ENTRIES) buffer.shift();
  const line = `[video-snatcher] ${event}`;
  if (level === "warn") console.warn(line, detail ?? "");
  else console.debug(line, detail ?? "");
  // chrome.storage.session is memory-backed; the volume is low enough to
  // persist immediately (a debounce timer would keep Node's test loop alive).
  void chrome.storage.session.set({ [STORAGE_KEY]: buffer }).catch(() => undefined);
}
