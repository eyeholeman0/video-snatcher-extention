/** Small pure utilities shared across contexts. */

import type { DownloadJob } from "./types.ts";

/** 64-bit-ish FNV-1a hash of a string, as lowercase hex. Not cryptographic. */
export function hashString(input: string): string {
  let h1 = 0x811c9dc5;
  let h2 = 0x01000193;
  for (let i = 0; i < input.length; i++) {
    const c = input.charCodeAt(i);
    h1 = Math.imul(h1 ^ c, 0x01000193);
    h2 = Math.imul(h2 ^ (c + i), 0x85ebca6b);
  }
  return (h1 >>> 0).toString(16).padStart(8, "0") + (h2 >>> 0).toString(16).padStart(8, "0");
}

/** Format bytes for UI: "1.4 GB". */
export function formatBytes(n: number | undefined): string {
  if (n === undefined || !Number.isFinite(n)) return "";
  const units = ["B", "KB", "MB", "GB", "TB"];
  let v = n;
  let u = 0;
  while (v >= 1024 && u < units.length - 1) {
    v /= 1024;
    u++;
  }
  return `${v >= 100 || u === 0 ? Math.round(v) : v.toFixed(1)} ${units[u]}`;
}

/** Format seconds as "m:ss" / "h:mm:ss". */
export function formatDuration(seconds: number | undefined): string {
  if (seconds === undefined || !Number.isFinite(seconds) || seconds < 0) return "";
  const s = Math.round(seconds);
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  const sec = s % 60;
  const mm = h > 0 ? String(m).padStart(2, "0") : String(m);
  const ss = String(sec).padStart(2, "0");
  return h > 0 ? `${h}:${mm}:${ss}` : `${mm}:${ss}`;
}

/** Format seconds as remaining time: "45s", "2m 30s", "1h 05m". */
export function formatEta(seconds: number | undefined): string {
  if (seconds === undefined || !Number.isFinite(seconds) || seconds < 0) return "";
  const s = Math.round(seconds);
  if (s < 60) return `${s}s`;
  const m = Math.floor(s / 60);
  if (m < 60) return `${m}m ${s % 60}s`;
  return `${Math.floor(m / 60)}h ${String(m % 60).padStart(2, "0")}m`;
}

/** Sleep helper for retry loops. */
export function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/** Reject with a timeout error when `promise` settles too late. */
export function withTimeout<T>(promise: Promise<T>, ms: number): Promise<T> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`timed out after ${ms}ms`)), ms);
    promise.then(
      (value) => {
        clearTimeout(timer);
        resolve(value);
      },
      (err) => {
        clearTimeout(timer);
        reject(err);
      },
    );
  });
}

/**
 * Live download stats: "12.3 MB / ~45.6 MB · 2.5 MB/s · ~2m 13s left".
 * Totals are estimated from the progress fraction when the source never
 * declared a size (HLS/DASH); known parts only, so early ticks may show
 * just a byte count.
 */
export function jobStats(job: DownloadJob): string[] {
  const { bytesDone, bytesTotal, speedBps, progress } = job;
  const estimated = bytesTotal === undefined && progress > 0.05 && bytesDone !== undefined;
  const total = bytesTotal ?? (estimated && bytesDone !== undefined ? bytesDone / progress : undefined);

  const parts: string[] = [];
  if (bytesDone) {
    if (total) {
      parts.push(`${formatBytes(bytesDone)} / ${estimated ? "~" : ""}${formatBytes(total)}`);
    } else {
      parts.push(formatBytes(bytesDone));
    }
  }
  if (speedBps && speedBps > 0) {
    parts.push(`${formatBytes(speedBps)}/s`);
    const remaining = total !== undefined && bytesDone !== undefined ? total - bytesDone : 0;
    if (remaining > 0) {
      const eta = formatEta(remaining / speedBps);
      if (eta) parts.push(`~${eta} left`);
    }
  }
  return parts;
}

/** File size from a Content-Range header ("bytes 0-999/12345"); undefined for "…/*". */
export function contentRangeTotal(header: string | null | undefined): number | undefined {
  const total = Number(header?.match(/\/(\d+)\s*$/)?.[1] ?? NaN);
  return Number.isFinite(total) && total > 0 ? total : undefined;
}

/**
 * Chunk-pipe key for a job's separate-audio page stream (split A/V). The
 * page transport streams one URL per key, so the audio pass rides the same
 * protocol under `jobId + "#audio"` — the worker registers a second pipe.
 */
export function audioStreamKey(jobId: string): string {
  return `${jobId}#audio`;
}
