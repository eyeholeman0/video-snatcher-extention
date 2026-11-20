/**
 * Typed message protocol. One envelope shape for every hop:
 *
 *   popup ⇄ service worker          (chrome.runtime.sendMessage)
 *   service worker ⇄ offscreen doc  (chrome.runtime.sendMessage, sender-filtered)
 *   offscreen doc ⇄ engine worker   (postMessage)
 *
 * Envelope: { type: "<domain>:<verb>", payload: <T> }
 */

import type {
  DefaultAction,
  DownloadJob,
  DownloadOptions,
  HistoryEntry,
  JobStatus,
  Settings,
  UiState,
} from "./types.ts";

/** Messages sent from the UI (popup) to the service worker. */
export type UiToSw =
  | { type: "ui:getState"; payload: { tabId?: number } }
  | {
      type: "ui:download";
      payload: { mediaId: string; variantId: string; options: DownloadOptions };
    }
  | { type: "ui:cancelJob"; payload: { jobId: string } }
  /** Drop jobs in one state from the jobs list (e.g. clear canceled clutter). */
  | { type: "ui:clearJobs"; payload: { status: JobStatus } }
  | { type: "ui:dismissMedia"; payload: { mediaId: string } }
  | { type: "ui:updateSettings"; payload: Partial<Settings> }
  | {
      type: "ui:setDefaultAction";
      payload: { host: string; action: DefaultAction };
    }
  | { type: "ui:getHistory"; payload: Record<string, never> }
  | { type: "ui:clearHistory"; payload: Record<string, never> }
  | {
      type: "ui:deleteFile";
      payload: { entryId: string };
    }
  | { type: "ui:requestPreview"; payload: { mediaId: string } }
  | { type: "ui:releasePreview"; payload: { mediaId: string } }
  /** Clear the detected-media list; `tabId` targets the popup's tab. */
  | { type: "ui:clearMedia"; payload: { tabId?: number } };

/** Messages the service worker broadcasts (or replies) to the UI. */
export type SwToUi =
  | { type: "sw:state"; payload: UiState }
  | { type: "sw:history"; payload: { entries: HistoryEntry[] } }
  | {
      /** Short hover-preview clip, or null when unavailable. */
      type: "sw:preview";
      payload: { mediaId: string; url: string | null };
    }
  | { type: "sw:error"; payload: { message: string } };

/** Service worker → offscreen document. */
export type SwToOffscreen =
  | {
      type: "engine:run";
      payload: {
        job: DownloadJob;
        /** Everything the engine needs about the source, resolved by the SW. */
        source: EngineSource;
      };
    }
  | { type: "engine:abort"; payload: { jobId: string } }
  | { type: "engine:cleanup"; payload: { jobId: string } }
  | { type: "engine:preview"; payload: { request: PreviewRequest } }
  | { type: "engine:releasePreview"; payload: { previewId: string } }
  | { type: "engine:ping"; payload: Record<string, never> };

/** One finished output file of a job (main media or subtitle sidecar). */
export interface EngineOutput {
  opfsPath: string;
  filename: string;
  /**
   * blob: URL of the finished file, created in the engine worker —
   * service workers cannot call URL.createObjectURL, and
   * chrome.downloads needs a URL, not a File.
   */
  blobUrl: string;
}

/** A short hover-preview clip request (HLS/DASH only). */
export interface PreviewRequest {
  previewId: string;
  mediaId: string;
  mediaKind: "hls" | "dash";
  masterUrl: string;
  variantUrl: string;
  representationId?: string;
  headers: Record<string, string>;
}

/** Offscreen document → service worker. */
export type OffscreenToSw =
  | { type: "engine:progress"; payload: { jobId: string; progress: EngineProgress } }
  | {
      type: "engine:result";
      payload: { jobId: string; outputs: EngineOutput[] };
    }
  | { type: "engine:error"; payload: { jobId: string; message: string } }
  | {
      type: "engine:previewResult";
      payload: { previewId: string; mediaId: string; blobUrl: string };
    }
  | {
      type: "engine:previewError";
      payload: { previewId: string; mediaId: string; message: string };
    }
  | { type: "engine:pong"; payload: Record<string, never> };

export interface EngineProgress {
  status: "downloading" | "finalizing";
  /** 0..1 */
  fraction: number;
  bytesDone?: number;
  bytesTotal?: number;
  speedBps?: number;
}

/**
 * Fully-resolved download source handed to the engine: variant + master
 * context + headers. Built by the service worker so the engine stays
 * chrome-API-free and unit-testable.
 */
export interface EngineSource {
  mediaKind: "progressive" | "hls" | "dash";
  masterUrl: string;
  variantUrl: string;
  representationId?: string;
  audioUrl?: string;
  audioRepresentationId?: string;
  subtitleUrls: { id: string; url: string; language?: string; label: string }[];
  /** fetch()-safe request headers only; forbidden ones are replayed via DNR. */
  headers: Record<string, string>;
  /** Output basename (no extension, already sanitized). */
  basename: string;
  duration?: number;
  container: "mp4" | "mkv" | "auto";
  audioOnly: boolean;
}

/** Any message on any hop. */
export type AnyMessage =
  | UiToSw
  | SwToUi
  | SwToOffscreen
  | OffscreenToSw;
