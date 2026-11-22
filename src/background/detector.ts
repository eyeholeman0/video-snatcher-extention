/**
 * Detector: turns sniffed URL candidates into MediaRecords.
 * Fetches + parses HLS/DASH manifests, builds variant lists, registers
 * results in the MediaRegistry (with child/parent dedup).
 *
 * Hostile-host rules: manifest fetches try the hosting frame's content
 * script first (page identity — cookies/referer/Sec-Fetch-* come naturally
 * and anti-leech CDNs cannot tell it from playback), fall back to a raw
 * extension fetch with replayed headers, and as a last resort register a
 * bare record pointing at the master URL — a listed-but-unparsed stream is
 * still downloadable (the engine follows one master level itself) and is
 * strictly better than an invisible one.
 */

import { parseM3u8, type HlsMasterPlaylist, type HlsMediaPlaylist } from "../shared/m3u8.ts";
import { parseMpd, type DashMpd, type DashRepresentation } from "../shared/mpd.ts";
import type { FetchTextReply, SwToCs } from "../shared/messages.ts";
import type {
  AudioRendition,
  MediaKind,
  MediaRecord,
  MediaVariant,
  SubtitleTrack,
} from "../shared/types.ts";
import { hashString, withTimeout } from "../shared/util.ts";
import { isGooglevideoMedia } from "../shared/youtube.ts";
import { installReplayRules, splitHeaders } from "./headers.ts";
import { logDetection } from "./log.ts";
import { grabPageMetadata } from "./metadata.ts";
import { registry } from "./registry.ts";

export interface DetectionCandidate {
  kind: MediaKind;
  url: string;
  tabId: number;
  /** Frame that initiated the request (page-transport routing). */
  frameId?: number;
  requestHeaders: Record<string, string>;
  /** Content-Length of the response (progressive only). */
  size?: number;
  /** Tab detection session (registry.generation) captured at sniff time. */
  generation: number;
}

/** Avoid re-fetching the same manifest repeatedly (SPA loops, retries). */
const recent = new Map<string, number>();
const RECENT_TTL_MS = 60_000;
/** Page-identity manifest fetch budget before falling back to raw fetch. */
const PAGE_FETCH_TIMEOUT_MS = 8_000;

/**
 * Forget a tab's recent-detection marks (called when its detection session
 * starts over): media already playing on the surviving page must be able to
 * re-register immediately instead of waiting out the dedup TTL.
 */
export function clearRecentForTab(tabId: number): void {
  const prefix = `${tabId}|`;
  for (const key of recent.keys()) {
    if (key.startsWith(prefix)) recent.delete(key);
  }
}

export async function detectMedia(candidate: DetectionCandidate): Promise<void> {
  // YouTube streams: when the extractor owns this frame's video, the
  // sniffed googlevideo pieces are that same video's raw streams — listing
  // them beside the extracted record is noise. Without an extractor record
  // the sniffed fragments stay as the fallback (extraction failed). The
  // check is per-frame so a page hosting several YouTube embeds keeps each
  // frame's fallback until that frame extracts.
  if (isGooglevideoMedia(candidate.url)) {
    const owned = (await registry.forTab(candidate.tabId)).some(
      (r) => r.extractor === "youtube" && r.frameId === candidate.frameId,
    );
    if (owned) {
      logDetection("detect:skipped-youtube-stream", { url: candidate.url });
      return;
    }
  }

  const canonical = canonicalUrl(candidate.url);
  const id = `media_${hashString(canonical)}`;

  // Dedup SPA loops/retries per tab: the same URL in another tab is a new
  // detection (registry entries are per-tab).
  const recentKey = `${candidate.tabId}|${canonical}`;
  const last = recent.get(recentKey);
  if (last && Date.now() - last < RECENT_TTL_MS) return;
  recent.set(recentKey, Date.now());
  if (recent.size > 500) {
    // Trim the oldest half (Map keeps insertion order) instead of wiping
    // every tab's marks — a busy multi-tab session must not reset its dedup.
    let drop = 250;
    for (const key of recent.keys()) {
      if (drop-- <= 0) break;
      recent.delete(key);
    }
  }

  try {
    const record =
      candidate.kind === "progressive"
        ? await buildProgressiveRecord(candidate, id)
        : await buildManifestRecord(candidate, id);

    const outcome = await registerWithDedup(record, candidate.generation);
    if (outcome === "stale") {
      // Stale run (the tab moved on): release the mark so a sniff on the
      // page the tab is on now can retry instead of eating the TTL window.
      recent.delete(recentKey);
      return;
    }
    if (outcome === "skipped") return; // child playlist of a known master
    logDetection("detect:registered", {
      id,
      url: candidate.url,
      kind: record.kind,
      variants: record.variants.length,
    });
    // Metadata is best-effort enrichment AFTER the record is safe in the
    // registry — it must never delay or break the detection itself.
    void enrichAfterRegister(record, candidate);
  } catch (err) {
    recent.delete(recentKey);
    logDetection(
      "detect:failed",
      { url: candidate.url, error: err instanceof Error ? err.message : String(err) },
      "warn",
    );
  }
}

/** Post-registration metadata (page DOM + HLS duration probe). */
async function enrichAfterRegister(
  record: MediaRecord,
  candidate: DetectionCandidate,
): Promise<void> {
  try {
    const meta = await grabPageMetadata(record.tabId, record.masterUrl);
    const probed =
      record.kind === "hls" && !record.duration && !meta?.duration
        ? await probeHlsDuration(record, candidate)
        : undefined;
    const enriched: MediaRecord = {
      ...record,
      duration: record.duration ?? meta?.duration ?? probed,
      width: record.width ?? meta?.width,
      height: record.height ?? meta?.height,
      thumbnailUrl: record.thumbnailUrl ?? meta?.poster ?? meta?.ogImage,
    };
    if (
      enriched.duration === record.duration &&
      enriched.width === record.width &&
      enriched.height === record.height &&
      enriched.thumbnailUrl === record.thumbnailUrl
    ) {
      return;
    }
    // Same generation gate as the original registration: enrichment must not
    // outlive the page that produced it. And it must not CREATE a record —
    // a master registered in the meantime may have evicted this one as its
    // child playlist (or the TTL may have pruned it), and re-adding would
    // resurrect it as a duplicate.
    if (!(await registry.findAnywhere(record.id))) return;
    await registry.add(enriched, candidate.generation);
    logDetection("detect:enriched", {
      id: record.id,
      duration: enriched.duration,
      width: enriched.width,
      height: enriched.height,
    });
  } catch (err) {
    logDetection(
      "detect:enrich-failed",
      { id: record.id, error: err instanceof Error ? err.message : String(err) },
    );
  }
}

async function buildProgressiveRecord(
  candidate: DetectionCandidate,
  id: string,
): Promise<MediaRecord> {
  const container = containerFromUrl(candidate.url);
  return {
    id,
    kind: "progressive",
    masterUrl: candidate.url,
    tabId: candidate.tabId,
    frameId: candidate.frameId,
    pageUrl: await pageUrlForTab(candidate.tabId),
    title: await titleForTab(candidate.tabId, candidate.url),
    variants: [
      {
        id: `${id}_v0`,
        label: labelFromContainer(container),
        kind: "muxed",
        url: candidate.url,
        container,
      },
    ],
    subtitles: [],
    size: candidate.size,
    hasDrm: false,
    detectedAt: Date.now(),
    requestHeaders: candidate.requestHeaders,
  };
}

async function buildManifestRecord(
  candidate: DetectionCandidate,
  id: string,
): Promise<MediaRecord> {
  const pageUrl = await pageUrlForTab(candidate.tabId);
  const title = await titleForTab(candidate.tabId, candidate.url);

  const text = await fetchTextHybrid(candidate.url, candidate);
  if (!text) {
    logDetection("detect:manifest-unfetchable", { url: candidate.url }, "warn");
    return bareManifestRecord(candidate, id, pageUrl, title);
  }

  try {
    if (candidate.kind === "hls") {
      return buildHlsRecord(candidate, id, text, pageUrl, title);
    }
    return buildDashRecord(candidate, id, text, pageUrl, title);
  } catch (err) {
    logDetection(
      "detect:manifest-parse-failed",
      { url: candidate.url, error: err instanceof Error ? err.message : String(err) },
      "warn",
    );
    return bareManifestRecord(candidate, id, pageUrl, title);
  }
}

/**
 * The manifest itself could not be fetched (or parsed): keep a minimal record
 * with one variant pointing at the master URL. Downloads still work — the
 * engine follows one master level itself — and a later successful parse of
 * the same URL replaces this record (same id) with the full variant list.
 */
function bareManifestRecord(
  candidate: DetectionCandidate,
  id: string,
  pageUrl: string,
  title: string,
): MediaRecord {
  return {
    id,
    kind: candidate.kind === "dash" ? "dash" : "hls",
    masterUrl: candidate.url,
    tabId: candidate.tabId,
    frameId: candidate.frameId,
    pageUrl,
    title,
    variants: [{ id: `${id}_v0`, label: "default", kind: "muxed", url: candidate.url }],
    subtitles: [],
    hasDrm: false,
    detectedAt: Date.now(),
    requestHeaders: candidate.requestHeaders,
  };
}

/**
 * Manifest text with the page's own identity first — anti-leech hosts block
 * extension-flavored requests, and the page fetch carries cookies, referer
 * and Sec-Fetch-* naturally. Falls back to the raw extension fetch (with
 * DNR-replayed forbidden headers); returns null when both are refused.
 */
async function fetchTextHybrid(url: string, candidate: DetectionCandidate): Promise<string | null> {
  const { fetchHeaders, dnrHeaders } = splitHeaders(candidate.requestHeaders);

  if (candidate.frameId !== undefined && candidate.frameId >= 0) {
    try {
      const reply = (await withTimeout(
        chrome.tabs.sendMessage(
          candidate.tabId,
          {
            type: "page:fetchText",
            payload: { url, headers: fetchHeaders },
          } satisfies SwToCs,
          { frameId: candidate.frameId },
        ),
        PAGE_FETCH_TIMEOUT_MS,
      )) as FetchTextReply | undefined;
      if (reply?.ok === true) {
        logDetection("detect:manifest-fetched", { url, via: "page" });
        return reply.text;
      }
      logDetection("detect:manifest-page-fetch-failed", {
        url,
        error: reply && reply.ok === false ? reply.error : "no content-script ack",
      });
    } catch (err) {
      logDetection("detect:manifest-page-fetch-failed", {
        url,
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }

  const cleanup = (await installReplayRules([url], dnrHeaders)).cleanup;
  try {
    const response = await fetch(url, { headers: fetchHeaders, credentials: "include" });
    if (!response.ok) {
      logDetection(
        "detect:manifest-raw-fetch-failed",
        { url, status: response.status },
        "warn",
      );
      return null;
    }
    logDetection("detect:manifest-fetched", { url, via: "raw" });
    return await response.text();
  } catch (err) {
    logDetection(
      "detect:manifest-raw-fetch-failed",
      { url, error: err instanceof Error ? err.message : String(err) },
      "warn",
    );
    return null;
  } finally {
    await cleanup();
  }
}

async function buildHlsRecord(
  candidate: DetectionCandidate,
  id: string,
  text: string,
  pageUrl: string,
  title: string,
): Promise<MediaRecord> {
  const playlist = parseM3u8(text, candidate.url);
  const base: Omit<MediaRecord, "variants" | "subtitles" | "kind"> = {
    id,
    masterUrl: candidate.url,
    tabId: candidate.tabId,
    frameId: candidate.frameId,
    pageUrl,
    title,
    hasDrm: false,
    detectedAt: Date.now(),
    requestHeaders: candidate.requestHeaders,
  };

  if (playlist.kind === "master") {
    return {
      ...base,
      kind: "hls",
      variants: variantsFromMaster(playlist, id),
      subtitles: subtitlesFromHls(playlist),
      audioRenditions: audioFromHls(playlist),
    };
  }
  return {
    ...base,
    kind: "hls",
    variants: [variantFromMediaPlaylist(playlist, candidate.url, id)],
    subtitles: [],
    duration: totalDuration(playlist),
  };
}

function variantsFromMaster(master: HlsMasterPlaylist, id: string): MediaVariant[] {
  return master.variants.map((v, i) => ({
    id: `${id}_v${i}`,
    label: variantLabel(v.width, v.height, v.bandwidth),
    kind: v.audioGroupId ? ("video" as const) : ("muxed" as const),
    url: v.url,
    width: v.width,
    height: v.height,
    bandwidth: v.bandwidth,
    codecs: v.codecs,
    container: "ts",
    audioGroupId: v.audioGroupId,
  }));
}

function subtitlesFromHls(master: HlsMasterPlaylist): SubtitleTrack[] {
  return master.renditions
    .filter((r) => r.type === "SUBTITLES" && r.url)
    .map((r, i) => ({
      id: `sub_${i}_${r.groupId}_${r.name}`,
      label: r.name,
      language: r.language,
      url: r.url as string,
      format: "vtt" as const,
    }));
}

function audioFromHls(master: HlsMasterPlaylist): AudioRendition[] {
  return master.renditions
    .filter((r) => r.type === "AUDIO" && r.url)
    .map((r) => ({
      id: `aud_${r.groupId}_${r.name}`,
      groupId: r.groupId,
      label: r.name,
      language: r.language,
      url: r.url as string,
      isDefault: r.isDefault,
    }));
}

function variantFromMediaPlaylist(
  playlist: HlsMediaPlaylist,
  url: string,
  id: string,
): MediaVariant {
  return {
    id: `${id}_v0`,
    label: "default",
    kind: "muxed",
    url,
    container: "ts",
  };
}

async function buildDashRecord(
  candidate: DetectionCandidate,
  id: string,
  text: string,
  pageUrl: string,
  title: string,
): Promise<MediaRecord> {
  const mpd = parseMpd(text, candidate.url);
  return {
    id,
    kind: "dash",
    masterUrl: candidate.url,
    tabId: candidate.tabId,
    pageUrl,
    title,
    variants: variantsFromMpd(mpd, id),
    subtitles: mpd.subtitles.map((s) => ({
      id: s.id,
      label: s.label,
      language: s.language,
      url: s.url,
      format: s.format,
    })),
    hasDrm: mpd.hasDrm === true,
    detectedAt: Date.now(),
    requestHeaders: candidate.requestHeaders,
    duration: mpd.duration,
  };
}

function variantsFromMpd(mpd: DashMpd, id: string): MediaVariant[] {
  return mpd.representations.map((rep: DashRepresentation, i) => ({
    id: `${id}_v${i}`,
    label: variantLabel(rep.width, rep.height, rep.bandwidth),
    kind: rep.kind,
    url: repUrl(rep),
    width: rep.width,
    height: rep.height,
    bandwidth: rep.bandwidth,
    codecs: rep.codecs,
    container: containerFromMime(rep.mimeType),
    representationId: rep.id,
  }));
}

/**
 * The variant URL for DASH is informational (the engine re-parses the MPD
 * by representationId); use the first segment/single URL when available so
 * "Copy URL" is still useful.
 */
function repUrl(rep: DashRepresentation): string {
  if (rep.source.kind === "single") return rep.source.url;
  if (rep.source.kind === "list") {
    return rep.source.segments[0]?.url ?? rep.source.init?.url ?? "";
  }
  return rep.source.mediaTemplate;
}

/** What registerWithDedup did with the record — enrichment runs only on "added". */
type RegisterOutcome = "added" | "skipped" | "stale";

/**
 * Parent/child dedup:
 *  - a media playlist that is a variant of an already-known master is skipped;
 *  - registering a master evicts child records that match its variants;
 *  - records whose tab navigated away mid-detection are dropped.
 * "stale" lets the caller release its dedup mark and retry on a later sniff;
 * "skipped" must NOT be enriched — re-adding the record would duplicate the
 * master's entry in the media list.
 */
async function registerWithDedup(record: MediaRecord, generation: number): Promise<RegisterOutcome> {
  // Stale check FIRST: this run may have started before the tab navigated,
  // and it must not delete fresh records from the page the tab is on now.
  if (generation !== registry.generation(record.tabId)) {
    logDetection("detect:dropped-stale", { id: record.id, url: record.masterUrl });
    return "stale";
  }
  const siblings = await registry.forTab(record.tabId);
  const variantUrls = new Set(record.variants.map((v) => v.url));

  if (record.kind === "hls" && siblings.some((s) => s.variants.some((v) => v.url === record.masterUrl))) {
    logDetection("detect:skipped-child-playlist", { url: record.masterUrl });
    return "skipped"; // child playlist of a known master
  }
  for (const sibling of siblings) {
    if (sibling.id !== record.id && variantUrls.has(sibling.masterUrl)) {
      await registry.remove(record.tabId, sibling.id);
      logDetection("detect:evicted-child-record", { id: sibling.id, url: sibling.masterUrl });
    }
  }
  await registry.add(record, generation);
  return "added";
}

// ── helpers ──────────────────────────────────────────────────────────────

function totalDuration(playlist: HlsMediaPlaylist): number | undefined {
  if (playlist.segments.length === 0) return undefined;
  return playlist.segments.reduce((sum, s) => sum + s.duration, 0);
}

/**
 * Best-effort duration for master playlists: fetch one variant's media
 * playlist and sum its EXTINF values. One extra request at detection time;
 * failures leave duration undefined.
 */
async function probeHlsDuration(
  record: MediaRecord,
  candidate: DetectionCandidate,
): Promise<number | undefined> {
  const variant = record.variants[record.variants.length - 1] ?? record.variants[0];
  if (!variant) return undefined;
  try {
    const text = await fetchTextHybrid(variant.url, candidate);
    if (!text) return undefined;
    return totalDuration(parseM3u8(text, variant.url) as HlsMediaPlaylist);
  } catch {
    return undefined;
  }
}

function variantLabel(width?: number, height?: number, bandwidth?: number): string {
  if (height) return `${height}p`;
  if (width && height) return `${width}x${height}`;
  if (bandwidth) return `${Math.round(bandwidth / 1000)} kbps`;
  return "default";
}

function labelFromContainer(container: string | undefined): string {
  return container ? container.toUpperCase() : "default";
}

function containerFromUrl(url: string): string | undefined {
  try {
    const match = /\.([a-z0-9]{2,5})$/i.exec(new URL(url).pathname);
    return match?.[1]?.toLowerCase();
  } catch {
    return undefined;
  }
}

function containerFromMime(mime: string | undefined): string | undefined {
  if (!mime) return undefined;
  const map: Record<string, string> = {
    "video/mp4": "mp4",
    "video/webm": "webm",
    "video/mp2t": "ts",
    "audio/mp4": "m4a",
    "audio/webm": "webm",
    "audio/mpeg": "mp3",
    "audio/aac": "aac",
  };
  return map[mime.split(";")[0]?.trim().toLowerCase() ?? ""];
}

function canonicalUrl(url: string): string {
  try {
    const u = new URL(url);
    u.hash = "";
    return u.toString();
  } catch {
    return url;
  }
}


async function pageUrlForTab(tabId: number): Promise<string> {
  try {
    const tab = await chrome.tabs.get(tabId);
    return tab.url ?? "";
  } catch {
    return "";
  }
}

async function titleForTab(tabId: number, mediaUrl: string): Promise<string> {
  try {
    const tab = await chrome.tabs.get(tabId);
    if (tab.title) return tab.title;
  } catch {
    /* tab may be gone */
  }
  try {
    const base = new URL(mediaUrl).pathname.split("/").filter(Boolean).pop() ?? "video";
    return decodeURIComponent(base.replace(/\.[a-z0-9]{2,5}$/i, ""));
  } catch {
    return "video";
  }
}
