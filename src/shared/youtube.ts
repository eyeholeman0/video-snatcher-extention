/**
 * YouTube extraction (yt-dlp approach), pure parsing only.
 *
 * Mirrors yt-dlp's ANDROID-client trick: POST the InnerTube /player
 * endpoint with an ANDROID client context and that client still answers
 * with plain `url` formats — no signatureCipher and no `n` throttle param,
 * so no player-JS deobfuscation is needed at all. The request itself runs
 * through the page-identity fetch transport (the hosting tab's content
 * script), so the browser's cookies/referer ride along and logged-in or
 * age-restricted videos come back playable.
 *
 * shortcut: the ANDROID client sometimes starts requiring ciphered URLs or
 * a PO token again — then the record falls back to whatever the generic
 * sniffer sees. Upgrade: run the player's sig/nsig functions in the page's
 * MAIN world (YouTube's CSP allows 'unsafe-eval') like yt-dlp's decipher.
 */

import type { MediaVariant, SubtitleTrack } from "./types.ts";

/** Media CDN that serves every YouTube stream (also used as `*.googlevideo.com`). */
export function isGooglevideoMedia(url: string): boolean {
  try {
    return new URL(url).hostname.endsWith(".googlevideo.com");
  } catch {
    return false;
  }
}

/** YouTube video id from a watch/shorts/live/embed URL, else null. */
export function videoIdFromUrl(url: string): string | null {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return null;
  }
  const host = parsed.hostname.replace(/^(www|m|music)\./, "");
  if (host === "youtu.be") return asVideoId(parsed.pathname.slice(1));
  if (host !== "youtube.com" && host !== "youtube-nocookie.com") return null;
  if (parsed.pathname === "/watch") return asVideoId(parsed.searchParams.get("v") ?? "");
  const match = /^\/(shorts|live|embed)\/([A-Za-z0-9_-]+)/.exec(parsed.pathname);
  return match ? asVideoId(match[2] ?? "") : null;
}

function asVideoId(value: string): string | null {
  return /^[A-Za-z0-9_-]{11}$/.test(value) ? value : null;
}

/**
 * InnerTube /player endpoint on the page's own origin — the request must
 * come from the page (browser's view) and same-origin keeps it simple.
 */
export function playerEndpoint(pageUrl: string): string {
  try {
    return new URL("/youtubei/v1/player?prettyPrint=false", pageUrl).href;
  } catch {
    return "https://www.youtube.com/youtubei/v1/player?prettyPrint=false";
  }
}

/**
 * InnerTube /player request body: the ANDROID client context is what makes
 * the response carry plain (non-ciphered) format URLs. Client version is
 * hardcoded — bump it if YouTube stops answering this context.
 */
export function buildPlayerRequest(videoId: string): { body: string; headers: Record<string, string> } {
  return {
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      context: { client: { clientName: "ANDROID", clientVersion: "20.10.38", androidSdkVersion: 30 } },
      videoId,
      contentCheckOk: true,
      racyCheckOk: true,
    }),
  };
}

/** A downloadable rendition minus the id (assigned per-record by the caller). */
export type YtVariant = Omit<MediaVariant, "id">;

export interface YtExtract {
  title: string;
  duration?: number;
  thumbnailUrl?: string;
  variants: YtVariant[];
  subtitles: SubtitleTrack[];
}

interface YtRawFormat {
  itag?: number;
  url?: string;
  mimeType?: string;
  qualityLabel?: string;
  audioQuality?: string;
  bitrate?: number;
  averageBitrate?: number;
  width?: number;
  height?: number;
}

interface YtRawPlayer {
  playabilityStatus?: { status?: string; reason?: string };
  videoDetails?: {
    title?: string;
    lengthSeconds?: string;
    isLiveContent?: boolean;
    thumbnail?: { thumbnails?: { url?: string }[] };
  };
  streamingData?: { formats?: YtRawFormat[]; adaptiveFormats?: YtRawFormat[] };
  captions?: {
    playerCaptionsTracklistRenderer?: {
      captionTracks?: { baseUrl?: string; languageCode?: string; name?: { simpleText?: string } }[];
    };
  };
}

/**
 * Parse an InnerTube /player response into a media extract. Throws with a
 * human-readable reason when the video is unplayable (login wall, live, …)
 * or nothing downloadable came back.
 */
export function parsePlayerResponse(raw: unknown, videoId: string): YtExtract {
  const player = raw as YtRawPlayer;
  const status = player.playabilityStatus?.status ?? "UNKNOWN";
  if (status !== "OK") {
    const reason = player.playabilityStatus?.reason;
    throw new Error(`not playable (${status}${reason ? `: ${reason}` : ""})`);
  }
  if (player.videoDetails?.isLiveContent) throw new Error("live streams are not supported");
  const streaming = player.streamingData;
  if (!streaming) throw new Error("no streaming data in player response");

  // Formats without a plain url carry a signatureCipher we cannot deobfuscate
  // (the ANDROID client normally returns none) — skip them, keep the rest.
  const collected: YtExtract["variants"] = [];
  const seenItags = new Set<number>();
  const push = (format: YtRawFormat, kind: MediaVariant["kind"]): void => {
    if (typeof format.url !== "string" || !format.url) return;
    if (format.itag !== undefined) {
      if (seenItags.has(format.itag)) return;
      seenItags.add(format.itag);
    }
    collected.push(toVariant(format, kind));
  };
  for (const format of streaming.formats ?? []) push(format, "muxed");
  for (const format of streaming.adaptiveFormats ?? []) {
    push(format, (format.mimeType ?? "").startsWith("audio/") ? "audio" : "video");
  }
  if (collected.length === 0) throw new Error("no directly downloadable formats (all ciphered?)");

  // One row per (kind, label): the same quality ships in several codecs and
  // the picker wants one entry per quality. Keep the most compatible
  // container (mp4 family), then the fattest encode.
  const best = new Map<string, YtExtract["variants"][number]>();
  for (const variant of collected) {
    const key = `${variant.kind}|${variant.label}`;
    const prev = best.get(key);
    if (!prev || betterVariant(variant, prev)) best.set(key, variant);
  }
  const variants = [...best.values()];

  // Videos first (tallest first), then muxed, then audio (fattest first).
  const rank = { video: 0, muxed: 1, audio: 2 } as const;
  variants.sort(
    (a, b) =>
      rank[a.kind] - rank[b.kind] ||
      (b.height ?? 0) - (a.height ?? 0) ||
      (b.bandwidth ?? 0) - (a.bandwidth ?? 0),
  );

  return {
    title: player.videoDetails?.title ?? "",
    duration: player.videoDetails?.lengthSeconds
      ? Number(player.videoDetails.lengthSeconds)
      : undefined,
    thumbnailUrl: player.videoDetails?.thumbnail?.thumbnails?.at(-1)?.url,
    variants,
    subtitles: subtitlesFromCaptions(player),
  };
}

function toVariant(format: YtRawFormat, kind: MediaVariant["kind"]): YtVariant {
  const mime = format.mimeType ?? "";
  const bandwidth = format.bitrate ?? format.averageBitrate;
  const label =
    kind === "audio"
      ? bandwidth
        ? `${Math.round(bandwidth / 1000)} kbps`
        : (format.audioQuality?.replace("AUDIO_QUALITY_", "").toLowerCase() ?? "audio")
      : (format.qualityLabel ?? (format.height ? `${format.height}p` : `itag ${format.itag}`));
  return {
    // Muxed rows share their height with video-only rows — say so, since
    // only this one downloads as a complete file without the merge engine.
    label: kind === "muxed" ? `${label} (single file)` : label,
    kind,
    url: format.url as string,
    width: format.width,
    height: format.height,
    bandwidth,
    codecs: /codecs="([^"]+)"/.exec(mime)?.[1],
    container: containerFromMime(mime),
  };
}

/** Within one (kind, label): mp4-family containers win, then more bits. */
function betterVariant(a: YtVariant, b: YtVariant): boolean {
  const family = (v: YtVariant): number =>
    v.container === "mp4" || v.container === "m4a" || v.container === "mp3" ? 0 : 1;
  if (family(a) !== family(b)) return family(a) < family(b);
  return (a.bandwidth ?? 0) > (b.bandwidth ?? 0);
}

function containerFromMime(mime: string): string | undefined {
  const map: Record<string, string> = {
    "video/mp4": "mp4",
    "video/webm": "webm",
    "audio/mp4": "m4a",
    "audio/webm": "webm",
    "audio/mpeg": "mp3",
  };
  return map[mime.split(";")[0]?.trim().toLowerCase() ?? ""];
}

function subtitlesFromCaptions(player: YtRawPlayer): SubtitleTrack[] {
  const tracks = player.captions?.playerCaptionsTracklistRenderer?.captionTracks ?? [];
  return tracks.flatMap((track, i) => {
    if (!track.baseUrl) return [];
    // timedtext serves WebVTT when asked for it. A malformed caption URL
    // must not take the whole extraction down — skip the track instead.
    let url: URL;
    try {
      url = new URL(track.baseUrl);
    } catch {
      return [];
    }
    url.searchParams.set("fmt", "vtt");
    return [
      {
        id: `sub_${track.languageCode ?? i}_${i}`,
        label: track.name?.simpleText ?? track.languageCode ?? `track ${i + 1}`,
        language: track.languageCode,
        url: url.toString(),
        format: "vtt" as const,
      },
    ];
  });
}
