/**
 * Network sniffer: observes page media requests via webRequest and feeds
 * candidates to the detector. Pure event wiring + classification here;
 * manifest parsing lives in detector.ts.
 */

import type { MediaKind } from "../shared/types.ts";
import { headerCapture } from "./headers.ts";
import { detectMedia, type DetectionCandidate } from "./detector.ts";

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

export function startSniffer(): void {
  chrome.webRequest.onSendHeaders.addListener(
    (details) => {
      if (!isCandidateRequest(details)) return;
      headerCapture.record(details.requestId, details.requestHeaders ?? []);
    },
    { urls: ["<all_urls>"], types: OBSERVED_TYPES },
    ["requestHeaders"],
  );

  chrome.webRequest.onResponseStarted.addListener(
    (details) => {
      if (!isCandidateRequest(details)) return;

      const headers = headerCapture.take(details.requestId);
      const contentType = getHeader(details.responseHeaders, "content-type");
      const contentLength = Number(getHeader(details.responseHeaders, "content-length") ?? 0);
      const kind = classify(details.url, contentType, details.type, contentLength);
      if (!kind) return;

      void detectMedia({
        kind,
        url: details.url,
        tabId: details.tabId,
        requestHeaders: headers,
      } satisfies DetectionCandidate);
    },
    { urls: ["<all_urls>"], types: OBSERVED_TYPES },
    ["responseHeaders"],
  );
}

/** Filter out extension-internal traffic and non-page requests. */
function isCandidateRequest(details: { tabId: number; initiator?: string }): boolean {
  if (details.tabId < 0) return false;
  const initiator = details.initiator ?? "";
  if (initiator.startsWith("chrome-extension:") || initiator.startsWith("moz-extension:")) {
    return false;
  }
  return true;
}

export function classify(
  url: string,
  contentType: string | undefined,
  resourceType: string,
  contentLength: number,
): MediaKind | null {
  const path = safePath(url);
  const type = (contentType ?? "").split(";")[0]?.trim().toLowerCase() ?? "";

  if (type.includes("mpegurl") || /\.m3u8$/i.test(path)) return "hls";
  if (type === "application/dash+xml" || /\.mpd$/i.test(path)) return "dash";

  // Segmented sub-resources of a stream we already track via the manifest.
  if (SEGMENT_EXT.test(path) && resourceType !== "media") return null;

  const looksProgressive =
    type.startsWith("video/") ||
    type.startsWith("audio/") ||
    PROGRESSIVE_EXT.test(path) ||
    resourceType === "media";

  if (!looksProgressive) return null;

  // Size gate: tiny clips (tracking pixels, previews) are noise, unless the
  // browser itself is playing the URL as media (resourceType === "media").
  if (resourceType !== "media" && contentLength > 0 && contentLength < MIN_PROGRESSIVE_BYTES) {
    return null;
  }
  return "progressive";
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
