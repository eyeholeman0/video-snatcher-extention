/**
 * Detector: turns sniffed URL candidates into MediaRecords.
 * Fetches + parses HLS/DASH manifests, builds variant lists, registers
 * results in the MediaRegistry (with child/parent dedup).
 */

import { parseM3u8, type HlsMasterPlaylist, type HlsMediaPlaylist } from "../shared/m3u8.ts";
import { parseMpd, type DashMpd, type DashRepresentation } from "../shared/mpd.ts";
import type {
  AudioRendition,
  MediaKind,
  MediaRecord,
  MediaVariant,
  SubtitleTrack,
} from "../shared/types.ts";
import { hashString } from "../shared/util.ts";
import { installReplayRules, splitHeaders } from "./headers.ts";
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

export async function detectMedia(candidate: DetectionCandidate): Promise<void> {
  const canonical = canonicalUrl(candidate.url);
  const id = `media_${hashString(canonical)}`;

  // Dedup SPA loops/retries per tab: the same URL in another tab is a new
  // detection (registry entries are per-tab).
  const recentKey = `${candidate.tabId}|${canonical}`;
  const last = recent.get(recentKey);
  if (last && Date.now() - last < RECENT_TTL_MS) return;
  recent.set(recentKey, Date.now());
  if (recent.size > 500) recent.clear();

  try {
    const record =
      candidate.kind === "progressive"
        ? await buildProgressiveRecord(candidate, id)
        : await buildManifestRecord(candidate, id);
    if (!record) return;

    await registerWithDedup(record, candidate.generation);
  } catch (err) {
    // Detection is best-effort: a failed manifest fetch must never break
    // the sniffer. Log and move on.
    console.debug(`[video-snatcher] detection failed for ${candidate.url}`, err);
  }
}

async function buildProgressiveRecord(
  candidate: DetectionCandidate,
  id: string,
): Promise<MediaRecord | null> {
  const container = containerFromUrl(candidate.url);
  const meta = await grabPageMetadata(candidate.tabId, candidate.url);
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
    duration: meta?.duration,
    size: candidate.size,
    width: meta?.width,
    height: meta?.height,
    thumbnailUrl: meta?.poster ?? meta?.ogImage,
    hasDrm: false,
    detectedAt: Date.now(),
    requestHeaders: candidate.requestHeaders,
  };
}

async function buildManifestRecord(
  candidate: DetectionCandidate,
  id: string,
): Promise<MediaRecord | null> {
  const { fetchHeaders, dnrHeaders } = splitHeaders(candidate.requestHeaders);
  const cleanup = await installReplayRules([candidate.url], dnrHeaders);
  let text: string;
  try {
    const response = await fetch(candidate.url, {
      headers: fetchHeaders,
      credentials: "include",
    });
    if (!response.ok) return null;
    text = await response.text();
  } finally {
    await cleanup();
  }

  const pageUrl = await pageUrlForTab(candidate.tabId);
  const title = await titleForTab(candidate.tabId, candidate.url);

  if (candidate.kind === "hls") {
    return buildHlsRecord(candidate, id, text, pageUrl, title);
  }
  return buildDashRecord(candidate, id, text, pageUrl, title);
}

async function buildHlsRecord(
  candidate: DetectionCandidate,
  id: string,
  text: string,
  pageUrl: string,
  title: string,
): Promise<MediaRecord | null> {
  const playlist = parseM3u8(text, candidate.url);
  const meta = await grabPageMetadata(candidate.tabId, candidate.url);
  const base: Omit<MediaRecord, "variants" | "subtitles" | "kind"> = {
    id,
    masterUrl: candidate.url,
    tabId: candidate.tabId,
    frameId: candidate.frameId,
    pageUrl,
    title,
    thumbnailUrl: meta?.poster ?? meta?.ogImage,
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
      duration: await probeHlsDuration(candidate, playlist),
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
): Promise<MediaRecord | null> {
  const mpd = parseMpd(text, candidate.url);
  const meta = await grabPageMetadata(candidate.tabId, candidate.url);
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
    thumbnailUrl: meta?.poster ?? meta?.ogImage,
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

/**
 * Parent/child dedup:
 *  - a media playlist that is a variant of an already-known master is skipped;
 *  - registering a master evicts child records that match its variants;
 *  - records whose tab navigated away mid-detection are dropped.
 */
async function registerWithDedup(record: MediaRecord, generation: number): Promise<void> {
  // Stale check FIRST: this run may have started before the tab navigated,
  // and it must not delete fresh records from the page the tab is on now.
  if (generation !== registry.generation(record.tabId)) return;
  const siblings = await registry.forTab(record.tabId);
  const variantUrls = new Set(record.variants.map((v) => v.url));

  if (record.kind === "hls" && siblings.some((s) => s.variants.some((v) => v.url === record.masterUrl))) {
    return; // child playlist of a known master
  }
  for (const sibling of siblings) {
    if (sibling.id !== record.id && variantUrls.has(sibling.masterUrl)) {
      await registry.remove(record.tabId, sibling.id);
    }
  }
  await registry.add(record, generation);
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
  candidate: DetectionCandidate,
  master: HlsMasterPlaylist,
): Promise<number | undefined> {
  const variant = master.variants[master.variants.length - 1] ?? master.variants[0];
  if (!variant) return undefined;
  try {
    const { fetchHeaders } = splitHeaders(candidate.requestHeaders);
    const response = await fetch(variant.url, { headers: fetchHeaders, credentials: "include" });
    if (!response.ok) return undefined;
    return totalDuration(parseM3u8(await response.text(), variant.url) as HlsMediaPlaylist);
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
