/**
 * Core domain types shared by the service worker, engine, and UI.
 * Erasable syntax only (Node type stripping + esbuild).
 */

/** How the media was addressed by the origin server. */
export type MediaKind = "progressive" | "hls" | "dash";

/** One downloadable rendition of a media. */
export interface MediaVariant {
  id: string;
  /** Human label, e.g. "1080p" or "1280x720 @ 2.5 Mbps". */
  label: string;
  kind: "muxed" | "video" | "audio";
  /** Absolute URL of the media file, media playlist, or representation base. */
  url: string;
  width?: number;
  height?: number;
  bandwidth?: number;
  codecs?: string;
  /** Container hint: "mp4", "webm", "ts", "aac", unknown → engine decides. */
  container?: string;
  /** DASH-only: representation id, used to resolve segment templates. */
  representationId?: string;
  /** HLS-only: EXT-X-MEDIA audio rendition that pairs with this variant. */
  audioGroupId?: string;
}

export interface SubtitleTrack {
  id: string;
  label: string;
  language?: string;
  url: string;
  format: "vtt" | "srt" | "ttml" | "unknown";
}

/** HLS EXT-X-MEDIA TYPE=AUDIO rendition (separate audio playlist). */
export interface AudioRendition {
  id: string;
  groupId: string;
  label: string;
  language?: string;
  url: string;
  isDefault: boolean;
}

/** A detected media item, keyed by `id`. */
export interface MediaRecord {
  id: string;
  kind: MediaKind;
  /** Absolute URL of the master playlist / MPD / file. */
  masterUrl: string;
  /** Tab where the media was detected. */
  tabId: number;
  /**
   * Frame that played the media (webRequest frameId). Page-identity
   * downloads route their fetch through this frame's content script.
   */
  frameId?: number;
  pageUrl: string;
  title: string;
  variants: MediaVariant[];
  subtitles: SubtitleTrack[];
  /** HLS-only: separate audio playlists; variants reference them by audioGroupId. */
  audioRenditions?: AudioRendition[];
  /** Duration in seconds (manifest math or page metadata). */
  duration?: number;
  /** Total file size in bytes (progressive only — from Content-Length). */
  size?: number;
  /** Source video dimensions (page metadata). */
  width?: number;
  height?: number;
  thumbnailUrl?: string;
  /** DRM detected → refuse to download. */
  hasDrm: boolean;
  detectedAt: number;
  /** Last time the sniffer saw this URL — eviction/TTL freshness (a playing
   *  video keeps getting re-seen; one-shot ad clips do not). */
  lastSeenAt?: number;
  /**
   * Request headers captured from the network sniff, replayed onto engine
   * fetches via declarativeNetRequest (Cookie/Referer/Origin/UA) and fetch()
   * init headers for the rest.
   */
  requestHeaders?: Record<string, string>;
  /** Set when a site-specific extractor produced this record. */
  extractor?: string;
}

/** Options chosen by the user for one download. */
export interface DownloadOptions {
  /** Override the derived filename (without extension). */
  basename?: string;
  /** Preferred output container: mp4 | mkv | auto. */
  container?: "mp4" | "mkv" | "auto";
  /** Extract audio only (engine picks codec; mp3 when re-encoding). */
  audioOnly?: boolean;
  /** Subtitle track ids to mux/download alongside. */
  subtitleIds?: string[];
  /** Subdirectory under the browser download dir. */
  subdir?: string;
}

export type JobStatus =
  | "queued"
  | "downloading"
  | "finalizing"
  | "done"
  | "error"
  | "canceled";

/** A download job as tracked by the background DownloadManager. */
export interface DownloadJob {
  id: string;
  mediaId: string;
  variantId: string;
  tabId: number;
  pageUrl: string;
  options: DownloadOptions;
  status: JobStatus;
  /** 0..1 */
  progress: number;
  bytesTotal?: number;
  bytesDone?: number;
  speedBps?: number;
  /** Set when status is "done". */
  browserDownloadId?: number;
  savedPath?: string;
  /** Set when status is "error". */
  error?: string;
  startedAt: number;
  finishedAt?: number;
  /**
   * DNR header-replay rule ids installed for this job. Persisted so a
   * restarted service worker can re-bind their cleanup (the original
   * closures died with the old worker).
   */
  replayRuleIds?: number[];
}

/** User settings persisted in chrome.storage.local. */
export interface Settings {
  maxConcurrentDownloads: number;
  preferredQuality: "highest" | "1080p" | "720p" | "480p";
  preferredContainer: "mp4" | "mkv" | "auto";
  downloadSubdir: string;
  historyEnabled: boolean;
  historyDays: number;
  showDesktopNotifications: boolean;
  /** Smart-naming template, e.g. "%title" or "%hostname-%title". */
  filenameTemplate: string;
}

export const DEFAULT_SETTINGS: Settings = {
  maxConcurrentDownloads: 3,
  preferredQuality: "highest",
  preferredContainer: "auto",
  downloadSubdir: "",
  historyEnabled: true,
  historyDays: 30,
  showDesktopNotifications: true,
  filenameTemplate: "%title",
};

/** One history row. */
export interface HistoryEntry {
  id: string;
  mediaId: string;
  filename: string;
  savedPath: string;
  pageUrl: string;
  mediaUrl: string;
  downloadedAt: number;
  bytes?: number;
}

/** Snapshot sent to the UI on connect and on every change. */
export interface UiState {
  /** Default tab for the UI: the requested tab or the browser's active tab. */
  activeTabId: number | null;
  /**
   * Detected media across ALL tabs, newest first — broadcasts are received
   * by every open popup and each shows its own tab, so the payload is
   * self-describing: filter by `MediaRecord.tabId`.
   */
  media: MediaRecord[];
  jobs: DownloadJob[];
  settings: Settings;
  /** tabId → why YouTube extraction failed there (all tabs, like `media`). */
  youtubeErrors: Record<number, string>;
}
