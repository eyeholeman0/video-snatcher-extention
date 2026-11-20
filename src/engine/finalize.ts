/**
 * Finalizers: turn the fetched raw file into the delivered output file(s).
 *
 * v1 ships passthrough only (raw bytes ARE the output). The remux
 * finalizer (libav.wasm: TS→mp4/mkv, A/V merge, mp3 extraction) implements
 * the same contract in remux.ts and replaces passthrough when the
 * container demands it.
 */

import type { EngineSource } from "../shared/messages.ts";

export interface OutputFile {
  /** Path within OPFS jobs dir: "<jobId>/<filename>". */
  opfsPath: string;
  filename: string;
}

/** File extension of the raw fetch output (pre-remux). */
export function rawExtension(source: EngineSource): string {
  if (source.mediaKind === "hls") return "ts";
  if (source.mediaKind === "dash") return "mp4";
  // progressive: from the URL when recognizable, else "mp4"
  try {
    const match = /\.([a-z0-9]{2,5})$/i.exec(new URL(source.variantUrl).pathname);
    if (match?.[1]) return match[1].toLowerCase();
  } catch {
    /* fall through */
  }
  return "mp4";
}

/**
 * Passthrough finalizer: the raw file IS the output. The delivered filename
 * is what chrome.downloads names the saved file — the OPFS name is internal,
 * so no copy is needed (a multi-GB file must never be duplicated to rename
 * it). Subtitle sidecars fetched during the fetch phase are returned as
 * additional outputs under their final names.
 */
export async function finalizePassthrough(
  jobId: string,
  source: EngineSource,
  rawName: string,
  subtitleFiles: OutputFile[],
): Promise<OutputFile[]> {
  const filename = `${source.basename}.${rawExtension(source)}`;
  return [{ opfsPath: `${jobId}/${rawName}`, filename }, ...subtitleFiles];
}
