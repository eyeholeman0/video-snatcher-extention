/**
 * Page-identity fetch transport.
 *
 * Anti-leech hosts block extension-flavored requests (cross-site fetches,
 * missing referer chains). This content script lives in the very frame that
 * plays the video, so a fetch() from here carries the page's own identity —
 * cookies, referer, origin, Sec-Fetch-* — indistinguishable from playback.
 *
 * Chrome extension messaging is JSON-only (no ArrayBuffer/Blob payloads),
 * so the body streams out as base64 chunks: one in flight at a time, each
 * acked by the offscreen relay before the next is sent (ordered + back-
 * pressured). The offscreen document decodes and hands the bytes to the
 * engine worker, which writes the OPFS output as usual.
 */

import type { CsToExtension, FetchTextReply, SwToCs } from "../shared/messages.ts";
import { contentRangeTotal } from "../shared/util.ts";

/** Binary bytes per chunk message (≈11 MiB of base64 — under the 64 MiB cap). */
const CHUNK_BYTES = 8 * 1024 * 1024;
/**
 * Flush at least this often even below CHUNK_BYTES: the engine side treats
 * ~60s of silence as a dead stream, so slow links must not hoard bytes.
 */
const FLUSH_EVERY_MS = 4000;

/** jobId → in-flight fetch (one per job; a new request aborts the old). */
const fetches = new Map<string, AbortController>();

chrome.runtime.onMessage.addListener((message: SwToCs, _sender, sendResponse) => {
  switch (message?.type) {
    case "page:fetch": {
      // Explicit ack: without it the SW cannot tell a real handler from a
      // silent listener (e.g. an extension page that swallowed the message).
      sendResponse({ ok: true });
      const { jobId, url, headers } = message.payload;
      fetches.get(jobId)?.abort();
      const controller = new AbortController();
      fetches.set(jobId, controller);
      void pump(jobId, url, headers, controller.signal).finally(() => {
        if (fetches.get(jobId) === controller) fetches.delete(jobId);
      });
      return;
    }
    case "page:abort":
      sendResponse({ ok: true });
      fetches.get(message.payload.jobId)?.abort();
      return;
    case "page:fetchText": {
      const { url, headers, method, body } = message.payload;
      // Async reply: the body comes back on this same channel, fetched with
      // the page's own identity (anti-leech hosts block extension fetches).
      void (async () => {
        try {
          const response = await fetch(url, {
            method: method ?? "GET",
            body,
            headers,
            credentials: "include",
          });
          if (!response.ok && response.status !== 206) {
            sendResponse({ ok: false, error: `HTTP ${response.status}` } satisfies FetchTextReply);
            return;
          }
          sendResponse({ ok: true, text: await response.text() } satisfies FetchTextReply);
        } catch (err) {
          sendResponse({
            ok: false,
            error: err instanceof Error ? err.message : String(err),
          } satisfies FetchTextReply);
        }
      })();
      return true; // keep the reply channel open for the async fetch
    }
  }
});

async function pump(
  jobId: string,
  url: string,
  headers: Record<string, string>,
  signal: AbortSignal,
): Promise<void> {
  try {
    const response = await fetch(url, { headers, credentials: "include", signal });
    if (!response.ok && response.status !== 206) {
      throw new Error(`HTTP ${response.status} for ${url.slice(0, 120)}`);
    }
    if (!response.body) throw new Error("empty body");

    const declared =
      contentRangeTotal(response.headers.get("content-range")) ??
      Number(response.headers.get("content-length") ?? 0);
    await send({ type: "page:meta", payload: { jobId, total: declared > 0 ? declared : undefined } });

    const reader = response.body.getReader();
    let parts: Uint8Array[] = [];
    let pendingBytes = 0;
    let lastFlush = Date.now();
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value) continue;
      parts.push(value);
      pendingBytes += value.byteLength;
      if (pendingBytes >= CHUNK_BYTES || Date.now() - lastFlush >= FLUSH_EVERY_MS) {
        await sendChunk(jobId, concat(parts, pendingBytes));
        parts = [];
        pendingBytes = 0;
        lastFlush = Date.now();
      }
    }
    if (pendingBytes > 0) await sendChunk(jobId, concat(parts, pendingBytes));
    await send({ type: "page:end", payload: { jobId } });
  } catch (err) {
    // A canceled fetch is the SW's own doing (job canceled) — it knows.
    if (signal.aborted) return;
    await send({
      type: "page:error",
      payload: { jobId, message: err instanceof Error ? err.message : String(err) },
    }).catch(() => undefined); // relay gone: nothing left to report to
  }
}

async function sendChunk(jobId: string, bytes: Uint8Array): Promise<void> {
  await send({ type: "page:chunk", payload: { jobId, b64: await toBase64(bytes) } });
}

/** Fire one message and require the offscreen relay's ack (stop-and-wait). */
async function send(message: CsToExtension): Promise<void> {
  const reply = (await chrome.runtime.sendMessage(message)) as { ok?: boolean } | undefined;
  if (reply?.ok !== true) throw new Error("extension relay unavailable");
}

function concat(parts: Uint8Array[], total: number): Uint8Array {
  const out = new Uint8Array(total);
  let offset = 0;
  for (const part of parts) {
    out.set(part, offset);
    offset += part.byteLength;
  }
  return out;
}

/** Native-speed base64 (FileReader), not the String.fromCharCode dance. */
function toBase64(bytes: Uint8Array): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => {
      const result = String(reader.result);
      resolve(result.slice(result.indexOf(",") + 1));
    };
    reader.onerror = () => reject(reader.error ?? new Error("base64 encode failed"));
    reader.readAsDataURL(new Blob([bytes as unknown as BlobPart]));
  });
}
