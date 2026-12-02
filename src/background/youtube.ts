/**
 * YouTube extractor (yt-dlp approach, browser's view).
 *
 * On a YouTube video page, actively ask InnerTube for the full format list
 * instead of sniffing whatever the player happens to stream. The request
 * runs through the tab's own content script (page:fetchText), so it is
 * indistinguishable from the page's own traffic — cookies, referer and
 * visitor data ride along, and hostile bot-checks see a browser.
 *
 * The record this produces supersedes the generic detector's googlevideo
 * fragments (see detectMedia): one entry, all qualities, merged A/V.
 */

import type { FetchTextReply, SwToCs } from "../shared/messages.ts";
import type { MediaRecord } from "../shared/types.ts";
import { delay, withTimeout } from "../shared/util.ts";
import {
  buildPlayerRequest,
  isGooglevideoMedia,
  parsePlayerResponse,
  playerEndpoint,
  videoIdFromUrl,
} from "../shared/youtube.ts";
import { logDetection } from "./log.ts";
import { registry } from "./registry.ts";
import { broadcastState } from "./router.ts";

/** Extraction fetch budget (the CS replies with the full player response). */
const EXTRACT_TIMEOUT_MS = 15_000;
/** Gap before the one retry — the content script may still be attaching. */
const RETRY_DELAY_MS = 750;
/** Re-extraction guard: seeks fire history updates with the same video. */
const RECENT_TTL_MS = 30_000;

const recent = new Map<string, number>();
/** tabId → why the last extraction failed (shown by the popup's empty state). */
const errors = new Map<number, string>();

/** Per-tab extraction failures, for the UI state. */
export function youtubeErrors(): Record<number, string> {
  return Object.fromEntries(errors);
}

function setError(tabId: number, error: string | undefined): void {
  if (errors.get(tabId) === error) return;
  if (error === undefined) errors.delete(tabId);
  else errors.set(tabId, error);
  void broadcastState();
}
/** frame key → videoId of the newest extraction request (last one wins). */
const requested = new Map<string, string>();

/**
 * Forget a tab's recent-extraction marks and error when its detection
 * session starts over: a reload wipes the record, so the same video must
 * extract again.
 */
export function clearYoutubeRecentForTab(tabId: number): void {
  errors.delete(tabId);
  for (const key of recent.keys()) {
    if (key.startsWith(`${tabId}|`)) recent.delete(key);
  }
}

/**
 * Register the YouTube extraction triggers. Must run synchronously at the
 * top level (MV3 dispatches buffered events as soon as the script finishes).
 * Both real navigations and YouTube's SPA (pushState) video switches land
 * here; the same video re-triggering within the TTL is ignored.
 */
export function startYoutubeExtractor(): void {
  const trigger = (details: { tabId: number; frameId: number; url: string }): void => {
    if (details.tabId < 0) return;
    // webNavigation.onCompleted fires before content_scripts at document_idle,
    // so give the page time to inject the content script before extraction fires.
    void (async () => {
      await delay(100); // minimal delay for most cases
      try {
        await maybeExtract(details.tabId, details.frameId, details.url);
      } catch (err) {
        const error = err instanceof Error ? err.message : String(err);
        logDetection("yt:extract-failed", { url: details.url, error }, "warn");
        if (details.frameId === 0) setError(details.tabId, error);
      }
    })();
  };
  chrome.webNavigation.onCompleted.addListener(trigger);
  chrome.webNavigation.onHistoryStateUpdated.addListener(trigger);
}

async function maybeExtract(tabId: number, frameId: number, frameUrl: string): Promise<void> {
  const videoId = videoIdFromUrl(frameUrl);
  if (!videoId) {
    logDetection("yt:no-videoid", { url: frameUrl });
    return;
  }

  const recentKey = `${tabId}|${videoId}`;
  const last = recent.get(recentKey);
  if (last && Date.now() - last < RECENT_TTL_MS) {
    logDetection("yt:deduped", { videoId, recentMs: Date.now() - last });
    return;
  }
  recent.set(recentKey, Date.now());
  // A new video in the top frame: the previous video's error is stale.
  if (frameId === 0) setError(tabId, undefined);

  try {
    const registered = await extractVideo(tabId, frameId, frameUrl, videoId);
    if (!registered) {
      recent.delete(recentKey); // dropped (superseded) — allow a later trigger
      logDetection("yt:extract-dropped", { videoId, reason: "superseded or navigated" });
    }
  } catch (err) {
    // Any failure (content script gone, HTTP error, unplayable) clears the
    // mark so the next trigger retries; the generic detector's googlevideo
    // fragments remain as the fallback meanwhile.
    recent.delete(recentKey);
    throw err;
  }
}

/** Extract and register one video; false when nothing was registered. */
async function extractVideo(
  tabId: number,
  frameId: number,
  frameUrl: string,
  videoId: string,
): Promise<boolean> {
  // Last request wins: if the frame moved to another video while this
  // extraction was in flight, the answer must not overwrite the newer record.
  const frameKey = `${tabId}|${frameId}`;
  requested.set(frameKey, videoId);

  // Captured before the await: a tab that navigated mid-extraction must not
  // have its new page polluted with the old video's record.
  const generation = registry.generation(tabId);

  const request = buildPlayerRequest(videoId);
  const reply = await requestPlayer(tabId, frameId, playerEndpoint(frameUrl), request);
  if (reply.ok !== true) throw new Error(reply.error);
  if (requested.get(frameKey) !== videoId) return false; // superseded mid-fetch

  const extract = parsePlayerResponse(JSON.parse(reply.text), videoId);
  const id = `media_yt_${videoId}`;
  const record: MediaRecord = {
    id,
    kind: "progressive",
    masterUrl: frameUrl,
    tabId,
    frameId,
    pageUrl: frameUrl,
    title: extract.title,
    variants: extract.variants.map((v, i) => ({ ...v, id: `${id}_v${i}` })),
    subtitles: extract.subtitles,
    duration: extract.duration,
    thumbnailUrl: extract.thumbnailUrl,
    hasDrm: false,
    detectedAt: Date.now(),
    requestHeaders: {},
    extractor: "youtube",
  };

  await registry.add(record, generation);
  if (generation !== registry.generation(tabId)) return false; // navigated away mid-fetch

  // One video per frame: the previous video in this frame and any sniffed
  // googlevideo fragments of it are noise next to the extracted record.
  // Frame-scoped because one page can host several YouTube embeds — each
  // frame's extraction owns only its own records. Runs AFTER the add so a
  // fragment landing in between is still swept up. registry.remove keeps
  // records an active download still needs.
  for (const sibling of await registry.forTab(tabId)) {
    if (sibling.id === id || sibling.frameId !== frameId) continue;
    if (sibling.extractor === "youtube" || isGooglevideoMedia(sibling.masterUrl)) {
      await registry.remove(tabId, sibling.id);
    }
  }
  logDetection("yt:extracted", {
    id,
    videoId,
    title: record.title,
    variants: record.variants.length,
  });
  return true;
}

/** POST the InnerTube request through the frame's content script. */
async function requestPlayer(
  tabId: number,
  frameId: number,
  url: string,
  request: { body: string; headers: Record<string, string> },
): Promise<FetchTextReply> {
  const message = {
    type: "page:fetchText",
    payload: { url, headers: request.headers, method: "POST", body: request.body },
  } satisfies SwToCs;
  let error = "no content-script ack";
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      // The reply is the handler's explicit ack — a silent listener resolves
      // undefined and must not count as an answer.
      logDetection("yt:sending-fetchText", {
        tabId,
        frameId,
        url,
        attempt,
        endpoint: url.slice(0, 80),
      });
      const reply = (await withTimeout(
        chrome.tabs.sendMessage(tabId, message, { frameId }),
        EXTRACT_TIMEOUT_MS,
      )) as FetchTextReply | undefined;
      if (reply?.ok !== undefined) {
        logDetection("yt:fetchText-reply", {
          ok: reply.ok,
          errorIfAny: !reply.ok && "error" in reply ? reply.error : undefined,
        });
        return reply;
      }
      logDetection("yt:fetchText-no-reply", { attempt, reply: reply ? "undefined-ok" : "undefined" });
    } catch (err) {
      error = err instanceof Error ? err.message : String(err);
      logDetection("yt:fetchText-error", { attempt, error }, "warn");
      // Tabs opened before the extension was installed/reloaded have no
      // content script (YouTube's SPA never reloads them) — inject it once.
      if (attempt === 0 && /Receiving end does not exist/i.test(error)) {
        await chrome.scripting
          .executeScript({ target: { tabId, frameIds: [frameId] }, files: ["content/page-fetch.js"] })
          .catch(() => undefined);
      }
    }
    if (attempt === 0) await delay(RETRY_DELAY_MS);
  }
  logDetection("yt:fetchText-exhausted", { error }, "warn");
  return { ok: false, error };
}
