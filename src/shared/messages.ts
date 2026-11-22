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
  | { type: "ui:getHistory"; payload: Record<string, never> }
  | { type: "ui:clearHistory"; payload: Record<string, never> }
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
  | { type: "engine:ping"; payload: Record<string, never> }
  /** Page-transport start failed (frame gone): fail its pipe → engine falls back. */
  | { type: "engine:chunkError"; payload: { jobId: string; message: string } };

/**
 * Page-transport chunk relay (offscreen → engine worker). The content
 * script fetched these bytes with the hosting page's identity; the offscreen
 * document base64-decodes them and forwards the raw bytes for OPFS writing.
 */
export type EngineChunkMessage =
  | { type: "engine:chunkMeta"; payload: { jobId: string; total?: number } }
  | { type: "engine:chunk"; payload: { jobId: string; bytes: Uint8Array } }
  | { type: "engine:chunkEnd"; payload: { jobId: string } }
  | { type: "engine:chunkError"; payload: { jobId: string; message: string } };

/** Everything the engine worker can receive over postMessage. */
export type OffscreenToWorker = SwToOffscreen | EngineChunkMessage;

/** Service worker → content script (page-identity fetch control). */
export type SwToCs =
  | {
      type: "page:fetch";
      payload: { jobId: string; url: string; headers: Record<string, string> };
    }
  | { type: "page:abort"; payload: { jobId: string } }
  | {
      /**
       * Small page-identity fetch whose body comes back as text (manifests,
       * InnerTube API calls). POST sends `body` — used by the YouTube
       * extractor so the call carries the page's cookies and referer.
       */
      type: "page:fetchText";
      payload: {
        url: string;
        headers: Record<string, string>;
        method?: "GET" | "POST";
        body?: string;
      };
    };

/** Reply to SwToCs page:fetchText. Explicit ok: a swallowed message is not a reply. */
export type FetchTextReply =
  | { ok: true; text: string }
  | { ok: false; error: string };

/**
 * Content script → extension. Chunks are base64 because Chrome extension
 * messaging is JSON-only (no ArrayBuffer/Blob payloads). Each chunk message
 * is acked before the next is sent (stop-and-wait: ordered, back-pressured).
 */
export type CsToExtension =
  | { type: "page:meta"; payload: { jobId: string; total?: number } }
  | { type: "page:chunk"; payload: { jobId: string; b64: string } }
  | { type: "page:end"; payload: { jobId: string } }
  | { type: "page:error"; payload: { jobId: string; message: string } };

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
  /**
   * Progressive only: the body arrives as page-transport chunks (fetched by
   * the hosting frame's content script) instead of the engine's own fetch.
   * The engine falls back to a normal fetch when no chunks arrive.
   */
  viaPage?: boolean;
}

/** Any message on any hop. */
export type AnyMessage =
  | UiToSw
  | SwToUi
  | SwToOffscreen
  | OffscreenToSw
  | SwToCs
  | CsToExtension
  | EngineChunkMessage;
