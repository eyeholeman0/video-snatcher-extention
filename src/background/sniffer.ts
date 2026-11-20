/**
 * Network sniffer: observes page media requests via webRequest and feeds
 * candidates to the detector. Pure event wiring + classification here;
 * manifest parsing lives in detector.ts.
 */

import type { MediaKind } from "../shared/types.ts";
import { contentRangeTotal } from "../shared/util.ts";
import { headerCapture } from "./headers.ts";
import { detectMedia, type DetectionCandidate } from "./detector.ts";
import { logDetection } from "./log.ts";
import { registry } from "./registry.ts";

const OBSERVED_TYPES: chrome.webRequest.ResourceType[] = [
  "xmlhttprequest",
  "media",
  "main_frame",
  "sub_frame",
  "other",
];

/** Responses smaller than this are never treated as progressive media. */
const MIN_PROGRESSIVE_BYTES = 512 * 1024;

const SEGMENT_EXT = /\.(m4s|cmfv|cmfa|cmft|ts)$/i;
const PROGRESSIVE_EXT = /\.(mp4|m4v|webm|mkv|mov|flv|ogv|mp3|m4a|aac|ogg|opus|wav|flac)$/i;
// File-host players hide the file behind extension-less URLs whose only
// media hint lives in the query (…?mime=video/mp4, …?format=mp4). Same
// delimited-token trick as the manifest hints; the 512 KB size gate below
// keeps API noise (…/api/video?id=1 JSON) out.
const PROGRESSIVE_EXT_HINT = /(^|[/?&=.])(mp4|m4v|webm|mkv|mov|flv|ogv|mp3|m4a|aac|ogg|opus|wav|flac)([/?&=.#]|$)/i;
const PROGRESSIVE_MIME_HINT = /[?&=](video|audio)\/[a-z0-9.+-]+/i;

export function startSniffer(): void {
  // "extraHeaders" is required to see Cookie/Referer/Origin (and friends):
  // without it Chrome strips exactly the headers hotlink-protected CDNs
  // check, and the replay-on-download path has nothing to work with.
  chrome.webRequest.onSendHeaders.addListener(
    (details) => {
      if (!isCandidateRequest(details)) return;
      headerCapture.record(details.requestId, details.requestHeaders ?? []);
    },
    { urls: ["<all_urls>"], types: OBSERVED_TYPES },
    ["requestHeaders", "extraHeaders"],
  );

  chrome.webRequest.onResponseStarted.addListener(
    (details) => {
      if (!isCandidateRequest(details)) return;

      const headers = headerCapture.take(details.requestId);
      const contentType = getHeader(details.responseHeaders, "content-type");
      const contentLength = Number(getHeader(details.responseHeaders, "content-length") ?? 0);
      // 206 range responses carry only the window size in Content-Length —
      // file-host players stream video in windows, so gate on the file size
      // (Content-Range total) or every small window gets noise-gated away.
      const rangeHeader = getHeader(details.responseHeaders, "content-range");
      const totalSize = contentRangeTotal(rangeHeader) ?? contentLength;
      const verdict = classifyWithReason(
        details.url,
        contentType,
        details.type,
        totalSize,
        rangeHeader !== undefined,
      );
      if (!verdict.kind) {
        // A request the browser itself played is never noise: a rejection here
        // is exactly the "video plays but nothing is detected" failure mode.
        if (details.type === "media") {
          logDetection(
            "sniff:rejected-played-media",
            {
              url: details.url,
              contentType,
              totalSize,
              ranged: rangeHeader !== undefined,
              reason: verdict.reason,
            },
            "warn",
          );
        }
        return;
      }
      const kind = verdict.kind;
      logDetection("sniff:accepted", {
        url: details.url,
        kind,
        reason: verdict.reason,
        resourceType: details.type,
        totalSize,
      });
      // Captured synchronously at sniff time: detection below is async and
      // must not outlive the page it saw the request on.
      const sniffGeneration = registry.generation(details.tabId);

      void (async () => {
        const tabId = await resolveTabId(details.tabId, details.initiator);
        if (tabId === null) return;
        await detectMedia({
          kind,
          url: details.url,
          tabId,
          frameId: details.frameId,
          requestHeaders: headers,
          size: kind === "progressive" && totalSize > 0 ? totalSize : undefined,
          generation: tabId === details.tabId ? sniffGeneration : registry.generation(tabId),
        } satisfies DetectionCandidate);
      })().catch((err) => console.warn("[video-snatcher] sniff handling failed", err));
    },
    { urls: ["<all_urls>"], types: OBSERVED_TYPES },
    ["responseHeaders", "extraHeaders"],
  );
}

/** Filter out extension-internal traffic and non-page requests. */
function isCandidateRequest(details: { tabId: number; initiator?: string }): boolean {
  const initiator = details.initiator ?? "";
  if (initiator.startsWith("chrome-extension:") || initiator.startsWith("moz-extension:")) {
    return false;
  }
  // tabId < 0 means the request came from a page's service worker — kept when
  // an http initiator exists (resolveTabId attributes it to the right tab).
  if (details.tabId < 0 && !/^https?:/.test(initiator)) return false;
  return true;
}

/**
 * Requests from a page's service worker arrive with tabId -1; attribute them
 * to a live tab on the initiator's origin so the media lands in its list.
 */
async function resolveTabId(tabId: number, initiator?: string): Promise<number | null> {
  if (tabId >= 0) return tabId;
  try {
    const origin = new URL(initiator ?? "").host;
    const tabs = await chrome.tabs.query({});
    const match = tabs.find((t) => {
      try {
        return t.url !== undefined && new URL(t.url).host === origin;
      } catch {
        return false;
      }
    });
    return match?.id ?? null;
  } catch {
    return null;
  }
}

export interface ClassifyVerdict {
  kind: MediaKind | null;
  /** Why — surfaced in the detection log ("why is nothing detected?"). */
  reason: string;
}

export function classify(
  url: string,
  contentType: string | undefined,
  resourceType: string,
  contentLength: number,
  /** True when the response carried a Content-Range header (206 windowing). */
  ranged = false,
): MediaKind | null {
  return classifyWithReason(url, contentType, resourceType, contentLength, ranged).kind;
}

export function classifyWithReason(
  url: string,
  contentType: string | undefined,
  resourceType: string,
  contentLength: number,
  ranged = false,
): ClassifyVerdict {
  const path = safePath(url);
  const type = (contentType ?? "").split(";")[0]?.trim().toLowerCase() ?? "";

  // Animated images (GIF/GIFV/AVIF stickers) are noise on real pages.
  if (type.startsWith("image/") || type === "video/gif" || /\.(gif|gifv)$/i.test(path)) {
    return { kind: null, reason: "image noise" };
  }

  // Known media files: stream segments (handled below) or progressive files.
  // They must not trip the loose manifest URL hints below — CDN paths like
  // /hls/seg001.ts are not playlists.
  const isMediaFile = SEGMENT_EXT.test(path) || PROGRESSIVE_EXT.test(path);

  // Manifests: content-type is authoritative; otherwise a stream hint as a
  // whole path segment or query value. Real players hide playlists behind
  // extension-less API URLs (?format=m3u8, /api/hls, …) served with generic
  // content types — that is exactly how Video Download Helper catches them.
  // The token must be delimited, so …/dash-cam-footage.jpg is not a manifest.
  if (type.includes("mpegurl")) return { kind: "hls", reason: "manifest content-type" };
  if (type.includes("dash")) return { kind: "dash", reason: "manifest content-type" };
  if (!isMediaFile) {
    if (/(^|[/?&=.])(m3u8|mpegurl|hls)([/?&=.#]|$)/i.test(url)) {
      return { kind: "hls", reason: "manifest URL hint" };
    }
    if (/(^|[/?&=.])(mpd|dash)([/?&=.#]|$)/i.test(url)) {
      return { kind: "dash", reason: "manifest URL hint" };
    }
  }

  // Segmented sub-resources of a stream we already track via the manifest.
  if (SEGMENT_EXT.test(path) && resourceType !== "media") {
    return { kind: null, reason: "stream segment sub-resource" };
  }

  // A windowed (Content-Range) transfer of a large body is media by
  // overwhelming likelihood — file-host MSE feeders serve it from opaque
  // extension-less URLs with generic content types and no query hints.
  if (ranged && contentLength >= MIN_PROGRESSIVE_BYTES) {
    return { kind: "progressive", reason: "large ranged transfer" };
  }

  const looksProgressive =
    type.startsWith("video/") ||
    type.startsWith("audio/") ||
    PROGRESSIVE_EXT.test(path) ||
    PROGRESSIVE_EXT_HINT.test(url) ||
    PROGRESSIVE_MIME_HINT.test(url) ||
    resourceType === "media";

  if (!looksProgressive) return { kind: null, reason: "no media signals" };

  // Size gate: ad pixels, tracking clips, tiny GIF-like previews and
  // autocomplete thumbnails never make the list. Unknown length (chunked
  // streams) is only accepted when the browser itself plays the URL.
  if (contentLength > 0) {
    if (contentLength < MIN_PROGRESSIVE_BYTES) {
      return { kind: null, reason: `below ${MIN_PROGRESSIVE_BYTES}B size gate` };
    }
  } else if (resourceType !== "media") {
    return { kind: null, reason: "unknown length on a non-media request" };
  }
  return { kind: "progressive", reason: "progressive media signals" };
}

function getHeader(
  headers: chrome.webRequest.HttpHeader[] | undefined,
  name: string,
): string | undefined {
  const lower = name.toLowerCase();
  for (const h of headers ?? []) {
    if (h.name.toLowerCase() === lower) return h.value;
  }
  return undefined;
}

function safePath(url: string): string {
  try {
    return new URL(url).pathname;
  } catch {
    return "";
  }
}
