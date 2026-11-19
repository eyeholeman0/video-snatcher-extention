/**
 * Hover-preview cutter: fetches just the head of a stream (a few segments)
 * and remuxes it into a tiny mp4 clip. Mirrors Video Download Helper's
 * short-clip preview, at a fraction of the download cost.
 */

import { parseM3u8, type HlsMediaPlaylist, type HlsSegment } from "../shared/m3u8.ts";
import { expandSegments, parseMpd, type DashSegmentRef } from "../shared/mpd.ts";
import type { PreviewRequest } from "../shared/messages.ts";
import * as opfs from "../shared/opfs.ts";
import { fetchAppend, fetchText, abortError, isAbort } from "./fetcher.ts";
import { withLibavIo } from "./remux.ts";

/** How many segments to fetch — a few seconds of media. */
const PREVIEW_SEGMENTS = 3;

export function previewJobId(previewId: string): string {
  return `preview_${previewId}`;
}

/**
 * Cut a preview clip; returns the output filename inside the preview job
 * dir (caller creates the blob URL). Throws on failure.
 */
export async function runPreview(req: PreviewRequest, signal: AbortSignal): Promise<string> {
  const jobId = previewJobId(req.previewId);
  const rawName = req.mediaKind === "hls" ? "raw.ts" : "raw.mp4";
  const clipName = "clip.mp4";

  const writer = await opfs.createWriter(jobId, rawName);
  try {
    if (req.mediaKind === "hls") {
      await fetchHlsHead(req, writer, signal);
    } else {
      await fetchDashHead(req, writer, signal);
    }
    await writer.close();
  } catch (err) {
    await writer.abort().catch(() => undefined);
    if (isAbort(err)) throw abortError();
    throw err;
  }

  const dir = await opfs.jobDir(jobId);
  try {
    const remuxed = await withLibavIo(dir, [rawName], clipName, (libav) =>
      libav.ffmpeg("-i", rawName, "-c", "copy", "-y", clipName),
    );
    if (remuxed) {
      await dir.removeEntry(rawName).catch(() => undefined);
      return clipName;
    }
    // Engine not installed: a DASH head is fragmented mp4 and plays as-is;
    // an HLS head is MPEG-TS, which <video> cannot play.
    if (req.mediaKind === "dash") return rawName;
    throw new Error("preview needs the remux engine (see README)");
  } catch (err) {
    // A DASH head is fragmented mp4 — playable as-is, so keep the raw file
    // when remuxing fails. An HLS TS head is not.
    if (req.mediaKind === "dash") return rawName;
    throw err;
  }
}

async function fetchHlsHead(
  req: PreviewRequest,
  writer: opfs.OpfsWriter,
  signal: AbortSignal,
): Promise<void> {
  const playlist = await loadMediaPlaylist(req, signal);
  const plan: HlsSegment[] = [
    ...(playlist.initSegment ? [playlist.initSegment] : []),
    ...playlist.segments.slice(0, PREVIEW_SEGMENTS),
  ];
  if (plan.length === 0) throw new Error("empty HLS playlist");

  let bytesBefore = 0;
  for (const segment of plan) {
    if (signal.aborted) throw abortError();
    bytesBefore += await fetchAppend(segment.url, writer, {
      headers: req.headers,
      signal,
      bytesBefore,
      byteRange: segment.byteRange,
    });
  }
}

async function loadMediaPlaylist(
  req: PreviewRequest,
  signal: AbortSignal,
): Promise<HlsMediaPlaylist> {
  const text = await fetchText(req.variantUrl, req.headers, signal);
  const playlist = parseM3u8(text, req.variantUrl);
  if (playlist.kind === "media") return playlist;
  const variant = playlist.variants[0];
  if (!variant) throw new Error("empty HLS master playlist");
  const subText = await fetchText(variant.url, req.headers, signal);
  const sub = parseM3u8(subText, variant.url);
  if (sub.kind !== "media") throw new Error("unexpected nested HLS master playlist");
  return sub;
}

async function fetchDashHead(
  req: PreviewRequest,
  writer: opfs.OpfsWriter,
  signal: AbortSignal,
): Promise<void> {
  const xml = await fetchText(req.masterUrl, req.headers, signal);
  const mpd = parseMpd(xml, req.masterUrl);
  const rep =
    mpd.representations.find((r) => r.id === req.representationId) ??
    mpd.representations.find((r) => r.kind !== "audio") ??
    mpd.representations[0];
  if (!rep) throw new Error("DASH representation not found");

  const { init, segments } = expandSegments(rep.source, rep);
  const plan: DashSegmentRef[] = [...(init ? [init] : []), ...segments.slice(0, PREVIEW_SEGMENTS)];
  if (plan.length === 0) throw new Error("DASH representation has no segments");

  let bytesBefore = 0;
  for (const segment of plan) {
    if (signal.aborted) throw abortError();
    bytesBefore += await fetchAppend(segment.url, writer, {
      headers: req.headers,
      signal,
      bytesBefore,
      byteRange: segment.byteRange,
    });
  }
}
