/**
 * Segment/file fetcher: streams HTTP bodies into an OPFS writer with
 * progress reporting, byte-range support, retries, and abort handling.
 * Runs inside the engine worker (no chrome.* here).
 */

import type { OpfsWriter } from "../shared/opfs.ts";

export interface FetchProgress {
  bytesDone: number;
  bytesTotal?: number;
}

export interface FetchToWriterOptions {
  headers: Record<string, string>;
  signal: AbortSignal;
  /** Bytes already written to this writer (progress base). */
  bytesBefore: number;
  /** Running total for the whole job, when estimable. */
  bytesTotal?: number;
  onProgress?: (progress: FetchProgress) => void;
  /** HTTP Range for this fetch: inclusive byte offsets. */
  byteRange?: { length: number; offset: number };
  retries?: number;
}

const RETRY_DELAYS_MS = [500, 1500, 3500];

/**
 * Fetch `url` and append the body to `writer`. Returns bytes written.
 * Throws on abort (DOMException "AbortError") or final failure.
 */
export async function fetchAppend(
  url: string,
  writer: OpfsWriter,
  opts: FetchToWriterOptions,
): Promise<number> {
  const retries = opts.retries ?? 2;
  let attempt = 0;
  /** Bytes the current attempt has appended, tracked for the retry guard. */
  let written = 0;
  for (;;) {
    try {
      return await fetchOnce(url, writer, opts, (n) => (written = n));
    } catch (err) {
      // shortcut: no mid-file resume — a retry would re-append the body after
      // the partial write and corrupt the output, so only clean failures
      // (nothing written yet) are retried. Upgrade to Range-resume on 206.
      if (isAbort(err) || written > 0 || attempt >= retries) throw err;
      const delay = RETRY_DELAYS_MS[attempt] ?? 3500;
      attempt++;
      await sleep(delay, opts.signal);
    }
  }
}

async function fetchOnce(
  url: string,
  writer: OpfsWriter,
  opts: FetchToWriterOptions,
  onWritten?: (written: number) => void,
): Promise<number> {
  const headers: Record<string, string> = { ...opts.headers };
  if (opts.byteRange) {
    const { length, offset } = opts.byteRange;
    headers["Range"] = `bytes=${offset}-${offset + length - 1}`;
  }

  const response = await fetch(url, {
    headers,
    credentials: "include",
    signal: opts.signal,
  });
  if (!response.ok && response.status !== 206) {
    throw new Error(`HTTP ${response.status} for ${safeUrl(url)}`);
  }
  if (!response.body) {
    throw new Error(`empty body for ${safeUrl(url)}`);
  }

  const lengthHeader = response.headers.get("content-length");
  const declaredTotal =
    opts.bytesTotal ??
    (lengthHeader ? opts.bytesBefore + Number(lengthHeader) : undefined);

  let written = 0;
  const reader = response.body.getReader();
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    if (value) {
      await writer.write(value);
      written += value.byteLength;
      onWritten?.(written);
      opts.onProgress?.({
        bytesDone: opts.bytesBefore + written,
        bytesTotal: declaredTotal,
      });
    }
    if (opts.signal.aborted) {
      await reader.cancel().catch(() => undefined);
      throw abortError();
    }
  }
  return written;
}

/** Fetch a text resource (manifests, playlists, AES keys use fetchBytes). */
export async function fetchText(
  url: string,
  headers: Record<string, string>,
  signal: AbortSignal,
): Promise<string> {
  const response = await fetch(url, { headers, credentials: "include", signal });
  if (!response.ok) throw new Error(`HTTP ${response.status} for ${safeUrl(url)}`);
  return response.text();
}

export async function fetchBytes(
  url: string,
  headers: Record<string, string>,
  signal: AbortSignal,
): Promise<Uint8Array> {
  const response = await fetch(url, { headers, credentials: "include", signal });
  if (!response.ok) throw new Error(`HTTP ${response.status} for ${safeUrl(url)}`);
  return new Uint8Array(await response.arrayBuffer());
}

export function isAbort(err: unknown): boolean {
  return err instanceof DOMException && err.name === "AbortError";
}

export function abortError(): DOMException {
  return new DOMException("job aborted", "AbortError");
}

function sleep(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      signal.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      reject(abortError());
    };
    signal.addEventListener("abort", onAbort, { once: true });
  });
}

function safeUrl(url: string): string {
  try {
    const u = new URL(url);
    return `${u.origin}${u.pathname.slice(0, 80)}`;
  } catch {
    return url.slice(0, 80);
  }
}
