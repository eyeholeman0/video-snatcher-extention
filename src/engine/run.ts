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

import { parseM3u8, type HlsMediaPlaylist, type HlsSegment } from "../shared/m3u8.ts";
import { expandSegments, parseMpd, type DashMpd, type DashRepresentation, type DashSegmentRef } from "../shared/mpd.ts";
import type { EngineSource } from "../shared/messages.ts";
import * as opfs from "../shared/opfs.ts";
import { abortError, fetchAppend, fetchBytes, fetchText, isAbort } from "./fetcher.ts";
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
        await fetchProgressive(source, writer, signal, hooks);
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

async function fetchProgressive(
  source: EngineSource,
  writer: opfs.OpfsWriter,
  signal: AbortSignal,
  hooks: RunHooks,
): Promise<void> {
  await fetchAppend(source.variantUrl, writer, {
    headers: source.headers,
    signal,
    bytesBefore: 0,
    onProgress: ({ bytesDone, bytesTotal }) =>
      hooks.onProgress(fraction(bytesDone, bytesTotal), bytesDone, bytesTotal),
  });
}

// ── HLS ──────────────────────────────────────────────────────────────────

async function fetchHls(
  source: EngineSource,
  writer: opfs.OpfsWriter,
  audioWriter: opfs.OpfsWriter | undefined,
  signal: AbortSignal,
  hooks: RunHooks,
): Promise<void> {
  const playlist = await loadMediaPlaylist(source, source.variantUrl, signal);
  const key = await resolveHlsKey(playlist, source, signal);
  await appendHlsSegments(playlist, writer, source, key, signal, hooks);

  if (audioWriter && source.audioUrl) {
    const audioPlaylist = await loadMediaPlaylist(source, source.audioUrl, signal);
    const audioKey = await resolveHlsKey(audioPlaylist, source, signal);
    await appendHlsSegments(audioPlaylist, audioWriter, source, audioKey, signal, hooks);
  }
}

async function appendHlsSegments(
  playlist: HlsMediaPlaylist,
  writer: opfs.OpfsWriter,
  source: EngineSource,
  key: { bytes: Uint8Array; iv?: string } | undefined,
  signal: AbortSignal,
  hooks: RunHooks,
): Promise<void> {
  const plan: HlsSegment[] = [
    ...(playlist.initSegment ? [playlist.initSegment] : []),
    ...playlist.segments,
  ];
  if (plan.length === 0) throw new Error("HLS playlist has no segments");

  let bytesBefore = 0;
  for (const [index, segment] of plan.entries()) {
    if (signal.aborted) throw abortError();

    if (key) {
      // Encrypted segment: buffer → decrypt → append (segments are small).
      const iv = key.iv ? hexToIv(key.iv) : sequenceIv(index);
      const encrypted = await fetchBytes(segment.url, source.headers, signal);
      const plain = await aesCbcDecrypt(encrypted, key.bytes, iv);
      await writer.write(plain);
      bytesBefore += plain.byteLength;
    } else {
      bytesBefore += await fetchAppend(segment.url, writer, {
        headers: source.headers,
        signal,
        bytesBefore,
        byteRange: segment.byteRange,
        onProgress: ({ bytesDone, bytesTotal }) =>
          hooks.onProgress((index + 1) / plan.length, bytesDone, bytesTotal),
      });
    }
    hooks.onProgress((index + 1) / plan.length, bytesBefore);
  }
}

/** Fetch a media playlist; follow one master level if needed. */
async function loadMediaPlaylist(
  source: EngineSource,
  playlistUrl: string,
  signal: AbortSignal,
): Promise<HlsMediaPlaylist> {
  const text = await fetchText(playlistUrl, source.headers, signal);
  const playlist = parseM3u8(text, playlistUrl);
  if (playlist.kind === "media") return playlist;

  // The SW handed us a master URL (e.g. single-variant master).
  const variant = playlist.variants[0];
  if (!variant) throw new Error("empty HLS master playlist");
  const subText = await fetchText(variant.url, source.headers, signal);
  const sub = parseM3u8(subText, variant.url);
  if (sub.kind !== "media") throw new Error("unexpected nested HLS master playlist");
  return sub;
}

interface HlsKeyMaterial {
  bytes: Uint8Array;
  iv?: string;
}

async function resolveHlsKey(
  playlist: HlsMediaPlaylist,
  source: EngineSource,
  signal: AbortSignal,
): Promise<HlsKeyMaterial | undefined> {
  const key = playlist.key;
  if (!key || key.method === "NONE") return undefined;
  if (key.method !== "AES-128") {
    throw new Error(`unsupported HLS encryption: ${key.method}`);
  }
  if (!key.uri) throw new Error("HLS AES-128 key without URI");
  return { bytes: await fetchBytes(key.uri, source.headers, signal), iv: key.iv };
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

async function aesCbcDecrypt(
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
  await appendDashSegments(mpd, rep, writer, source, signal, hooks);

  if (audioWriter && source.audioUrl) {
    const audioRep = pickDashRepresentation(source, mpd.representations, true);
    if (audioRep) {
      await appendDashSegments(mpd, audioRep, audioWriter, source, signal, hooks);
    }
  }
}

async function appendDashSegments(
  mpd: DashMpd,
  rep: DashRepresentation,
  writer: opfs.OpfsWriter,
  source: EngineSource,
  signal: AbortSignal,
  hooks: RunHooks,
): Promise<void> {
  const { init, segments } = expandSegments(rep.source, rep);
  const plan: DashSegmentRef[] = [...(init ? [init] : []), ...segments];
  if (plan.length === 0) throw new Error("DASH representation has no segments");

  let bytesBefore = 0;
  for (const [index, segment] of plan.entries()) {
    if (signal.aborted) throw abortError();
    bytesBefore += await fetchAppend(segment.url, writer, {
      headers: source.headers,
      signal,
      bytesBefore,
      byteRange: segment.byteRange,
      onProgress: ({ bytesDone, bytesTotal }) =>
        hooks.onProgress((index + 1) / plan.length, bytesDone, bytesTotal),
    });
    hooks.onProgress((index + 1) / plan.length, bytesBefore);
  }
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
