/**
 * Remux engine backed by a custom libav.js (ffmpeg-wasm) variant.
 *
 * The variant is built from github.com/Yahweasel/libav.js (see
 * tools/build-engine.sh) and vendored as (versioned names, normalized to
 * stable ones by tools/build.mjs):
 *   vendor/libav-remux.wasm.mjs   (ES module loader)
 *   vendor/libav-remux.wasm.wasm  (the wasm binary)
 *
 * Runs with `noworker: true` inside the engine worker:
 *   - input:  OPFS FileSystemSyncAccessHandle via mkblockreaderdev/onblockread
 *   - output: OPFS FileSystemSyncAccessHandle via mkwriterdev/onwrite
 *            (positional writes handle the mp4 moov seek-back)
 * so memory stays O(chunk) even for multi-GB files.
 *
 * If the vendor files are absent (engine not built yet), remuxAvailable()
 * returns false and callers fall back to passthrough.
 */

import type { EngineSource } from "../shared/messages.ts";
import * as opfs from "../shared/opfs.ts";
import type { OutputFile } from "./finalize.ts";

/** Minimal surface of a libav.js instance (the real API is much larger). */
interface Libav {
  mkblockreaderdev(name: string, size: number): Promise<void>;
  mkwriterdev(name: string): Promise<void>;
  ff_block_reader_dev_send(name: string, pos: number, data: Uint8Array): Promise<void>;
  onblockread: ((name: string, pos: number, len: number) => Promise<void>) | null;
  onwrite: ((name: string, pos: number, data: Uint8Array) => void) | null;
  ffmpeg(...args: string[]): Promise<number>;
}

type LibavFactory = (opts?: Record<string, unknown>) => Promise<Libav>;

const LOADER_URL = new URL("../vendor/libav-remux.wasm.mjs", import.meta.url).href;
const WASM_URL = new URL("../vendor/libav-remux.wasm.wasm", import.meta.url).href;

let factoryPromise: Promise<LibavFactory | null> | null = null;

/** Whether the remux engine is installed (vendor files present). */
export async function remuxAvailable(): Promise<boolean> {
  return (await loadFactory()) !== null;
}

async function loadFactory(): Promise<LibavFactory | null> {
  if (!factoryPromise) {
    factoryPromise = (async () => {
      try {
        const mod: Record<string, unknown> = await import(LOADER_URL);
        return resolveFactory(mod);
      } catch {
        return null; // engine not built — passthrough fallback
      }
    })();
  }
  return factoryPromise;
}

/**
 * The .wasm.mjs build exports the emscripten factory as its default export;
 * frontend-style builds expose it as LibAV.LibAV. Accept either shape.
 */
function resolveFactory(mod: Record<string, unknown>): LibavFactory {
  const candidates = [
    mod.default,
    mod.LibAV,
    (mod.LibAV as { LibAV?: unknown } | undefined)?.LibAV,
  ];
  for (const candidate of candidates) {
    if (typeof candidate === "function") return candidate as LibavFactory;
  }
  throw new Error("unrecognized libav.js module shape");
}

/**
 * Run one ffmpeg invocation with files from an OPFS job directory wired as
 * block devices. Returns false when the engine is not installed.
 */
export async function withLibavIo(
  dir: FileSystemDirectoryHandle,
  inputNames: string[],
  outputName: string,
  run: (libav: Libav) => Promise<number>,
): Promise<boolean> {
  const factory = await loadFactory();
  if (!factory) return false;

  const libav = await factory({ noworker: true, wasmurl: WASM_URL });
  const openHandles: FileSystemSyncAccessHandle[] = [];

  try {
    const readers = new Map<string, FileSystemSyncAccessHandle>();
    libav.onblockread = async (devName, pos, len) => {
      const dev = readers.get(devName);
      if (!dev) throw new Error(`no block reader for ${devName}`);
      const buf = new Uint8Array(len);
      const bytesRead = dev.read(buf, { at: pos });
      await libav.ff_block_reader_dev_send(devName, pos, buf.subarray(0, bytesRead));
    };
    for (const name of inputNames) {
      const sync = await openSync(dir, name);
      openHandles.push(sync);
      readers.set(name, sync);
      await libav.mkblockreaderdev(name, sync.getSize());
    }

    const outSync = await openSync(dir, outputName, true);
    openHandles.push(outSync);
    await libav.mkwriterdev(outputName);
    libav.onwrite = (_name, pos, data) => {
      outSync.write(data, { at: pos });
    };

    const code = await run(libav);
    if (code !== 0) throw new Error(`ffmpeg exited with code ${code}`);
    return true;
  } finally {
    libav.onwrite = null;
    libav.onblockread = null;
    for (const handle of openHandles) {
      try {
        handle.close();
      } catch {
        /* already closed */
      }
    }
  }
}

export interface RemuxRequest {
  jobId: string;
  source: EngineSource;
  /** Main raw file in the job dir (ts / fmp4 / progressive). */
  rawName: string;
  /** Separate-audio raw file, when the source split A/V renditions. */
  audioRawName?: string;
  /** Subtitle sidecars fetched into the job dir (kept as outputs). */
  subtitleFiles: OutputFile[];
}

/**
 * Remux/extract into the final output. Returns null when the engine is
 * not installed, so the caller can fall back to passthrough. Subtitles are
 * delivered as sidecar files (same as the passthrough path).
 */
export async function finalizeRemux(req: RemuxRequest): Promise<OutputFile[] | null> {
  const factory = await loadFactory();
  if (!factory) return null;

  const { jobId, source } = req;
  const filename = source.audioOnly
    ? `${source.basename}.mp3`
    : `${source.basename}.${outputContainer(source)}`;

  const dir = await opfs.jobDir(jobId);
  const inputs = [req.rawName, req.audioRawName].filter((n): n is string => !!n);
  await withLibavIo(dir, inputs, filename, (libav) =>
    libav.ffmpeg(...buildFfmpegArgs(req, filename)),
  );

  // Drop raw inputs; subtitle sidecars are delivered alongside the media.
  for (const name of inputs) {
    await dir.removeEntry(name).catch(() => undefined);
  }
  return [{ opfsPath: `${jobId}/${filename}`, filename }, ...req.subtitleFiles];
}

async function openSync(
  dir: FileSystemDirectoryHandle,
  name: string,
  create = false,
): Promise<FileSystemSyncAccessHandle> {
  const handle = await dir.getFileHandle(name, { create });
  return (handle as unknown as {
    createSyncAccessHandle(): Promise<FileSystemSyncAccessHandle>;
  }).createSyncAccessHandle();
}

function outputContainer(source: EngineSource): string {
  if (source.container === "mp4" || source.container === "mkv") return source.container;
  // auto: mp4 unless the source is clearly webm/mkv.
  try {
    const ext = /\.([a-z0-9]{2,5})$/i.exec(new URL(source.variantUrl).pathname)?.[1]?.toLowerCase();
    if (ext === "webm" || ext === "mkv") return "mkv";
  } catch {
    /* fall through */
  }
  return "mp4";
}

function buildFfmpegArgs(req: RemuxRequest, outName: string): string[] {
  const { source } = req;

  if (source.audioOnly) {
    // Extract + transcode audio to MP3 (subtitles stay as sidecars).
    return ["-i", req.rawName, "-vn", "-c:a", "libmp3lame", "-q:a", "2", "-y", outName];
  }

  const args: string[] = ["-i", req.rawName];
  if (req.audioRawName) {
    // Separate renditions: video from input 0, audio from input 1.
    args.push("-i", req.audioRawName, "-map", "0:v:0", "-map", "1:a:0");
  }
  // Stream copy: no re-encoding, regardless of container.
  args.push("-c", "copy", "-y", outName);
  return args;
}
