/**
 * Engine pipeline: resolves an EngineSource into one or more output files.
 *
 * Phase 1 (fetch): stream all source bytes into OPFS raw file(s) + fetch
 *                  subtitle sidecars.
 * Phase 2 (finalize): remux via the libav engine when installed
 *                  (TS→mp4/mkv, A/V merge, mp3 extraction, subtitle mux);
 *                  otherwise passthrough (the raw bytes are the output).
 *
 * No chrome.* APIs — this module runs in a dedicated Worker.
 */

import { parseM3u8, type HlsKey, type HlsMasterPlaylist, type HlsMediaPlaylist, type HlsSegment } from "../shared/m3u8.ts";
import { expandSegments, parseMpd, type DashRepresentation, type DashSegmentRef } from "../shared/mpd.ts";
import type { EngineSource } from "../shared/messages.ts";
import * as opfs from "../shared/opfs.ts";
import { pickPreferredVariant } from "../shared/quality.ts";
import type { MediaVariant } from "../shared/types.ts";
import {
  abortError,
  appendPageStream,
  ChunkPipe,
  fetchAppend,
  fetchBytes,
  fetchText,
  isAbort,
  PageFetchUnavailable,
} from "./fetcher.ts";
import { finalizePassthrough, rawExtension, type OutputFile } from "./finalize.ts";
import { finalizeRemux } from "./remux.ts";

export interface RunHooks {
  /** fraction 0..1, plus byte counters for UI display. */
  onProgress: (fraction: number, bytesDone?: number, bytesTotal?: number) => void;
}

/** Entry point: run one download to completion and return the output files. */
export async function runDownload(
  jobId: string,
  source: EngineSource,
  signal: AbortSignal,
  hooks: RunHooks,
  pagePipe?: ChunkPipe,
  audioPagePipe?: ChunkPipe,
): Promise<OutputFile[]> {
  const rawName = `raw.${rawExtension(source)}`;
  // Separate-audio sources stream into a second raw file for later muxing.
  const hasSplitAudio = Boolean(source.audioUrl) && !source.audioOnly;
  const audioRawName = hasSplitAudio ? `raw_audio.${rawExtension(source)}` : undefined;

  const writer = await opfs.createWriter(jobId, rawName);
  const audioWriter = audioRawName ? await opfs.createWriter(jobId, audioRawName) : undefined;

  try {
    switch (source.mediaKind) {
      case "progressive":
        await fetchProgressive(source, writer, audioWriter, signal, hooks, pagePipe, audioPagePipe);
        break;
      case "hls":
        await fetchHls(source, writer, audioWriter, signal, hooks);
        break;
      case "dash":
        await fetchDash(source, writer, audioWriter, signal, hooks);
        break;
    }
    await writer.close();
    await audioWriter?.close();

    const subtitleFiles = await fetchSubtitles(jobId, source, signal);
    hooks.onProgress(1);

    const remuxed = await finalizeRemux({
      jobId,
      source,
      rawName,
      audioRawName,
      subtitleFiles,
    });
    if (remuxed) return remuxed;

    if (audioRawName) {
      throw new Error(
        "this stream has separate audio and video renditions; build the conversion engine to merge them (see README)",
      );
    }
    return await finalizePassthrough(jobId, source, rawName, subtitleFiles);
  } catch (err) {
    await writer.abort().catch(() => undefined);
    await audioWriter?.abort().catch(() => undefined);
    if (isAbort(err)) throw abortError();
    throw err;
  }
}

/**
 * Fetch requested subtitle tracks into the job dir under their final
 * names (sidecar outputs in passthrough mode; mux inputs for remux).
 */
async function fetchSubtitles(
  jobId: string,
  source: EngineSource,
  signal: AbortSignal,
): Promise<OutputFile[]> {
  const files: OutputFile[] = [];
  for (const sub of source.subtitleUrls) {
    if (signal.aborted) throw abortError();
    const tag =
      (sub.language ?? sub.label ?? "sub")
        .toLowerCase()
        .replace(/[^a-z0-9-]+/g, "-")
        .replace(/^-+|-+$/g, "") || "sub";
    const filename = `${source.basename}.${tag}.vtt`;
    try {
      const text = await fetchText(sub.url, source.headers, signal);
      const writer = await opfs.createWriter(jobId, filename);
      await writer.write(new TextEncoder().encode(text));
      await writer.close();
      files.push({ opfsPath: `${jobId}/${filename}`, filename });
    } catch (err) {
      // Sidecar failure should not fail the main download.
      console.warn(`[engine] subtitle fetch failed (${tag}):`, err);
    }
  }
  return files;
}

// ── progressive ──────────────────────────────────────────────────────────

export async function fetchProgressive(
  source: EngineSource,
  writer: opfs.OpfsWriter,
  audioWriter: opfs.OpfsWriter | undefined,
  signal: AbortSignal,
  hooks: RunHooks,
  pagePipe?: ChunkPipe,
  audioPagePipe?: ChunkPipe,
): Promise<void> {
  // Split A/V (YouTube adaptive): the video pass gets ~80% of the bar and
  // the (much smaller) audio pass the rest — same shared-bar scheme as the
  // segment fetchers below, without pretending we know the byte ratio.
  const hasAudio = Boolean(source.audioUrl) && audioWriter !== undefined;
  const bytesAfterVideo = await appendProgressiveStream(source.variantUrl, writer, source, signal, spanHooks(hooks, 0, hasAudio ? 0.8 : 1), 0, pagePipe);
  if (hasAudio && source.audioUrl && audioWriter) {
    await appendProgressiveStream(source.audioUrl, audioWriter, source, signal, spanHooks(hooks, 0.8, 1), bytesAfterVideo, audioPagePipe);
  }
}

/**
 * Append one progressive stream (video or separate audio) to `writer`.
 * `bytesBefore` is the job's running byte count and is returned updated.
 * Falls back from the page transport to a plain fetch while nothing was
 * written (frame gone, CORS, HTTP error).
 */
async function appendProgressiveStream(
  url: string,
  writer: opfs.OpfsWriter,
  source: EngineSource,
  signal: AbortSignal,
  hooks: RunHooks,
  bytesBefore: number,
  pagePipe?: ChunkPipe,
): Promise<number> {
  const opts = {
    headers: source.headers,
    signal,
    bytesBefore,
    // Per-pass fraction (remapped by spanHooks into the job's slice); the
    // byte counters stay cumulative across passes, like the HLS path.
    onProgress: ({ bytesDone, bytesTotal }: { bytesDone: number; bytesTotal?: number }) =>
      hooks.onProgress(
        fraction(bytesDone - bytesBefore, bytesTotal === undefined ? undefined : bytesTotal - bytesBefore),
        bytesDone,
        bytesTotal,
      ),
  };
  if (pagePipe) {
    try {
      return await appendPageStream(writer, opts, pagePipe);
    } catch (err) {
      if (isAbort(err)) throw err;
      // shortcut: fallback only while nothing was written — a mid-stream
      // transport switch needs Range-resume. Upgrade if that shows up.
      if (!(err instanceof PageFetchUnavailable)) throw err;
      console.warn("[engine] page fetch unavailable, using own fetch:", err.message);
    }
  }
  return await fetchAppend(url, writer, opts);
}

// ── HLS ──────────────────────────────────────────────────────────────────

async function fetchHls(
  source: EngineSource,
  writer: opfs.OpfsWriter,
  audioWriter: opfs.OpfsWriter | undefined,
  signal: AbortSignal,
  hooks: RunHooks,
): Promise<void> {
  const playlist = await loadMediaPlaylist(source.variantUrl, source.headers, signal);
  let audioPlaylist: HlsMediaPlaylist | undefined;
  if (audioWriter && source.audioUrl) {
    audioPlaylist = await loadMediaPlaylist(source.audioUrl, source.headers, signal);
  }

  // Video and audio passes share one progress bar and one byte counter:
  // the audio pass continues where the video pass ended instead of
  // resetting both (which made progress/ETA nonsense for split renditions).
  const videoCount = hlsPlan(playlist).length;
  const audioCount = audioPlaylist ? hlsPlan(audioPlaylist).length : 0;
  const total = videoCount + audioCount || 1;

  // Key material is fetched once per distinct key URI and reused across
  // segments and renditions (playlists may rotate keys mid-stream).
  const keyCache = new Map<string, Uint8Array>();

  const bytesAfterVideo = await appendHlsSegments(
    playlist,
    writer,
    source,
    keyCache,
    signal,
    spanHooks(hooks, 0, videoCount / total),
    0,
  );
  if (audioPlaylist && audioWriter && audioCount > 0) {
    await appendHlsSegments(
      audioPlaylist,
      audioWriter,
      source,
      keyCache,
      signal,
      spanHooks(hooks, videoCount / total, 1),
      bytesAfterVideo,
    );
  }
}

function hlsPlan(playlist: HlsMediaPlaylist): HlsSegment[] {
  return [...(playlist.initSegment ? [playlist.initSegment] : []), ...playlist.segments];
}

/**
 * Append one rendition's segments to `writer`. `bytesBefore` is the job's
 * running byte count (previous renditions included) and is returned updated.
 */
async function appendHlsSegments(
  playlist: HlsMediaPlaylist,
  writer: opfs.OpfsWriter,
  source: EngineSource,
  keyCache: Map<string, Uint8Array>,
  signal: AbortSignal,
  hooks: RunHooks,
  bytesBefore: number,
): Promise<number> {
  const plan = hlsPlan(playlist);
  if (plan.length === 0) throw new Error("HLS playlist has no segments");

  for (const [index, segment] of plan.entries()) {
    if (signal.aborted) throw abortError();

    const key = segment.key;
    if (key) {
      // Encrypted segment: buffer → decrypt → append (segments are small).
      // Resolve the key first: an unsupported method must fail the job
      // before the segment body is downloaded.
      const aesKey = await keyFor(key, keyCache, source, signal);
      const iv = segmentIv(playlist, index, key);
      const encrypted = await fetchBytes(segment.url, source.headers, signal);
      const plain = await aesCbcDecrypt(encrypted, aesKey, iv);
      await writer.write(plain);
      bytesBefore += plain.byteLength;
    } else {
      bytesBefore += await fetchAppend(segment.url, writer, {
        headers: source.headers,
        signal,
        bytesBefore,
        byteRange: segment.byteRange,
        // A segment fetch declares only its own size — never a job total.
        onProgress: ({ bytesDone }) =>
          hooks.onProgress((index + 1) / plan.length, bytesDone),
      });
    }
    hooks.onProgress((index + 1) / plan.length, bytesBefore);
  }
  return bytesBefore;
}

/**
 * Fetch a media playlist, following one master level when the SW handed us a
 * master URL (bare records). The variant is picked with the shared quality
 * rule ("highest"): the "default" variant of a bare record stands for the
 * whole stream, and the first master entry is usually the WORST quality.
 * Returns the playlist plus every URL fetched on the way (the service worker
 * widens its DNR header-replay rules with them).
 */
export async function followToMediaPlaylist(
  playlistUrl: string,
  headers: Record<string, string>,
  signal: AbortSignal,
): Promise<{ playlist: HlsMediaPlaylist; followed: string[] }> {
  const text = await fetchText(playlistUrl, headers, signal);
  const playlist = parseM3u8(text, playlistUrl);
  if (playlist.kind === "media") return { playlist, followed: [playlistUrl] };
  const variant = pickHlsVariant(playlist);
  if (!variant) throw new Error("empty HLS master playlist");
  const subText = await fetchText(variant.url, headers, signal);
  const sub = parseM3u8(subText, variant.url);
  if (sub.kind !== "media") throw new Error("unexpected nested HLS master playlist");
  return { playlist: sub, followed: [playlistUrl, variant.url] };
}

export async function loadMediaPlaylist(
  playlistUrl: string,
  headers: Record<string, string>,
  signal: AbortSignal,
): Promise<HlsMediaPlaylist> {
  return (await followToMediaPlaylist(playlistUrl, headers, signal)).playlist;
}

/** The master variant to download — same rule as the UI's quality picker. */
function pickHlsVariant(master: HlsMasterPlaylist): MediaVariant | undefined {
  return pickPreferredVariant(
    {
      variants: master.variants.map((v, i): MediaVariant => ({
        id: `v${i}`,
        label: "",
        kind: v.audioGroupId ? ("video" as const) : ("muxed" as const),
        url: v.url,
        width: v.width,
        height: v.height,
        bandwidth: v.bandwidth,
      })),
    },
    "highest",
  );
}

/** AES-128 key bytes for one segment's EXT-X-KEY, fetched once per URI. */
async function keyFor(
  key: HlsKey,
  cache: Map<string, Uint8Array>,
  source: EngineSource,
  signal: AbortSignal,
): Promise<Uint8Array> {
  if (key.method !== "AES-128") {
    throw new Error(`unsupported HLS encryption: ${key.method}`);
  }
  if (!key.uri) throw new Error("HLS AES-128 key without URI");
  let bytes = cache.get(key.uri);
  if (!bytes) {
    bytes = await fetchBytes(key.uri, source.headers, signal);
    cache.set(key.uri, bytes);
  }
  return bytes;
}

/**
 * IV for one plan entry of an HLS playlist: the segment's media sequence
 * number (RFC 8216 §5.2) = the plan index offset by EXT-X-MEDIA-SEQUENCE,
 * minus the init segment which sits at plan index 0 but is not numbered.
 * An explicit EXT-X-KEY IV wins over the sequence default.
 */
export function segmentIv(playlist: HlsMediaPlaylist, planIndex: number, key: HlsKey): Uint8Array {
  const seq = playlist.mediaSequence + planIndex - (playlist.initSegment ? 1 : 0);
  return key.iv ? hexToIv(key.iv) : sequenceIv(seq);
}

function hexToIv(hex: string): Uint8Array {
  const clean = hex.replace(/^0x/i, "");
  const iv = new Uint8Array(16);
  for (let i = 0; i < 16; i++) {
    iv[i] = Number.parseInt(clean.slice(i * 2, i * 2 + 2) || "0", 16);
  }
  return iv;
}

/** Spec default: 128-bit big-endian media sequence number. */
function sequenceIv(sequence: number): Uint8Array {
  const iv = new Uint8Array(16);
  new DataView(iv.buffer).setUint32(12, sequence >>> 0);
  return iv;
}

export async function aesCbcDecrypt(
  data: Uint8Array,
  keyBytes: Uint8Array,
  iv: Uint8Array,
): Promise<Uint8Array> {
  const cryptoKey = await crypto.subtle.importKey("raw", keyBytes as BufferSource, "AES-CBC", false, [
    "decrypt",
  ]);
  const plain = await crypto.subtle.decrypt(
    { name: "AES-CBC", iv: iv as BufferSource },
    cryptoKey,
    data as BufferSource,
  );
  return new Uint8Array(plain);
}

// ── DASH ─────────────────────────────────────────────────────────────────

async function fetchDash(
  source: EngineSource,
  writer: opfs.OpfsWriter,
  audioWriter: opfs.OpfsWriter | undefined,
  signal: AbortSignal,
  hooks: RunHooks,
): Promise<void> {
  const xml = await fetchText(source.masterUrl, source.headers, signal);
  const mpd = parseMpd(xml, source.masterUrl);

  const rep = pickDashRepresentation(source, mpd.representations, false);
  if (!rep) throw new Error("DASH video representation not found");
  const audioRep =
    audioWriter && source.audioUrl
      ? pickDashRepresentation(source, mpd.representations, true)
      : undefined;

  // Same shared-progress scheme as HLS: one bar, one byte counter, no
  // reset when the second (audio) rendition starts.
  const videoPlan = dashPlan(rep);
  const audioPlan = audioRep ? dashPlan(audioRep) : [];
  const total = videoPlan.length + audioPlan.length || 1;

  const bytesAfterVideo = await appendDashSegments(
    videoPlan,
    writer,
    source,
    signal,
    spanHooks(hooks, 0, videoPlan.length / total),
    0,
  );
  if (audioRep && audioWriter && audioPlan.length > 0) {
    await appendDashSegments(
      audioPlan,
      audioWriter,
      source,
      signal,
      spanHooks(hooks, videoPlan.length / total, 1),
      bytesAfterVideo,
    );
  }
}

function dashPlan(rep: DashRepresentation): DashSegmentRef[] {
  const { init, segments } = expandSegments(rep.source, rep);
  return [...(init ? [init] : []), ...segments];
}

/**
 * Append one representation's segments to `writer`. `bytesBefore` is the
 * job's running byte count (previous renditions included) and is returned
 * updated.
 */
async function appendDashSegments(
  plan: DashSegmentRef[],
  writer: opfs.OpfsWriter,
  source: EngineSource,
  signal: AbortSignal,
  hooks: RunHooks,
  bytesBefore: number,
): Promise<number> {
  if (plan.length === 0) throw new Error("DASH representation has no segments");

  for (const [index, segment] of plan.entries()) {
    if (signal.aborted) throw abortError();
    bytesBefore += await fetchAppend(segment.url, writer, {
      headers: source.headers,
      signal,
      bytesBefore,
      byteRange: segment.byteRange,
      // A segment fetch declares only its own size — never a job total.
      onProgress: ({ bytesDone }) =>
        hooks.onProgress((index + 1) / plan.length, bytesDone),
    });
    hooks.onProgress((index + 1) / plan.length, bytesBefore);
  }
  return bytesBefore;
}

function pickDashRepresentation(
  source: EngineSource,
  representations: DashRepresentation[],
  audio: boolean,
): DashRepresentation | undefined {
  const wantedId = audio ? source.audioRepresentationId : source.representationId;
  return (
    representations.find((r) => r.id === wantedId) ??
    representations.find((r) => (audio ? r.kind === "audio" : r.kind !== "audio"))
  );
}

function fraction(done: number, total?: number): number {
  return total && total > 0 ? Math.min(done / total, 1) : 0;
}

/** Remap one rendition pass's 0..1 fraction into its slice of the job's bar. */
function spanHooks(hooks: RunHooks, start: number, end: number): RunHooks {
  return {
    onProgress: (fraction, bytesDone, bytesTotal) =>
      hooks.onProgress(start + (end - start) * fraction, bytesDone, bytesTotal),
  };
}
