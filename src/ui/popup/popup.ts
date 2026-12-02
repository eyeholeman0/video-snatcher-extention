/**
 * Popup UI: lists detected media for the active tab, runs downloads,
 * shows job progress, and edits settings.
 */

import type { SwToUi, UiToSw } from "../../shared/messages.ts";
import type {
  DownloadJob,
  DownloadOptions,
  HistoryEntry,
  MediaRecord,
  Settings,
  UiState,
} from "../../shared/types.ts";
import { pickPreferredVariant } from "../../shared/quality.ts";
import { formatBytes, formatDuration, jobStats } from "../../shared/util.ts";
import { byId, clear, el } from "../shared/dom.ts";

let state: UiState | null = null;
let historyEntries: HistoryEntry[] = [];
/** mediaId → hover-preview clip blob URL (from the engine). */
const previews = new Map<string, string>();
/** mediaIds we already asked a preview for. */
const previewRequested = new Set<string>();

const HISTORY_PREVIEW_LIMIT = 15;

async function main(): Promise<void> {
  wireSettings();
  chrome.runtime.onMessage.addListener((message: SwToUi) => {
    if (message.type === "sw:state") {
      state = message.payload;
      render();
    } else if (message.type === "sw:preview") {
      if (message.payload.url) {
        previews.set(message.payload.mediaId, message.payload.url);
      } else {
        // Clip failed or was released upstream — drop the (possibly
        // revoked) URL and allow a fresh request on the next hover.
        previews.delete(message.payload.mediaId);
        previewRequested.delete(message.payload.mediaId);
      }
      render();
    }
  });
  window.addEventListener("beforeunload", () => {
    for (const mediaId of previewRequested) {
      void send({ type: "ui:releasePreview", payload: { mediaId } });
    }
  });
  await refresh();
}

async function refresh(): Promise<void> {
  const tabId = targetTabId();
  const [stateRes, historyRes] = await Promise.all([
    send({
      type: "ui:getState",
      payload: { tabId: tabId ?? undefined },
    }),
    send({ type: "ui:getHistory", payload: {} }),
  ]);
  if (stateRes?.type === "sw:state") state = stateRes.payload;
  if (historyRes?.type === "sw:history") historyEntries = historyRes.payload.entries;
  render();
}

/**
 * Tab this popup shows: an explicit ?tabId=N (popup opened as a page/tab —
 * also what the e2e tests use), otherwise the browser's active tab.
 */
function targetTabId(): number | null {
  const param = new URLSearchParams(location.search).get("tabId");
  return param ? Number(param) : null;
}

/** State media covers all tabs; show only this popup's tab. */
function visibleMedia(): MediaRecord[] {
  const tabId = targetTabId() ?? state?.activeTabId ?? null;
  if (tabId === null) return [];
  return (state?.media ?? []).filter((m) => m.tabId === tabId);
}

/**
 * Message send that never rejects: MV3 sendMessage throws
 * "Receiving end does not exist" while the service worker cold-starts (or
 * restarts), and an unhandled rejection here is what chrome://extensions
 * reports as an extension error. One retry covers the cold-start race.
 */
async function send(message: UiToSw): Promise<SwToUi | void> {
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      return await chrome.runtime.sendMessage(message);
    } catch (err) {
      if (attempt === 1) {
        console.warn("[video-snatcher] message failed", message.type, err);
        return undefined;
      }
      await new Promise((resolve) => setTimeout(resolve, 250));
    }
  }
  return undefined;
}

/** Log-and-continue for floating UI actions (never surface as errors). */
function reportUiError(err: unknown): void {
  console.warn("[video-snatcher] ui action failed", err);
}

// ── rendering ────────────────────────────────────────────────────────────

/** Last-rendered data, so a progress tick does not rebuild the whole DOM. */
let mediaSig = "";
let settingsSig = "";
let historySig = "";

function render(): void {
  if (!state) return;
  // Job progress arrives several times a second while a download runs.
  // Rebuilding the media cards and settings on every tick closes an open
  // quality dropdown, re-fetches every thumbnail <video>, and reverts
  // settings the user is still typing (change fires on blur). So rebuild a
  // section only when the data behind it changed.
  const nextMediaSig = JSON.stringify([
    visibleMedia(),
    state.settings.preferredQuality,
    [...previews],
  ]);
  if (nextMediaSig !== mediaSig) {
    mediaSig = nextMediaSig;
    renderMedia();
  }
  renderJobs();
  const nextHistorySig = `${historyEntries.length}|${historyEntries[0]?.id ?? ""}`;
  if (nextHistorySig !== historySig) {
    historySig = nextHistorySig;
    renderHistory();
  }
  const nextSettingsSig = JSON.stringify(state.settings);
  if (nextSettingsSig !== settingsSig) {
    settingsSig = nextSettingsSig;
    renderSettings(state.settings);
  }
}

function renderMedia(): void {
  const list = byId("media-list");
  clear(list);
  const media = visibleMedia();
  byId("empty-state").hidden = media.length > 0;
  byId("clear-media").hidden = media.length === 0;
  const tabId = targetTabId() ?? state?.activeTabId ?? null;
  const ytError = tabId === null ? undefined : state?.youtubeErrors?.[tabId];
  const ytErrorEl = byId("yt-error");
  ytErrorEl.hidden = !ytError;
  ytErrorEl.textContent = ytError ? `YouTube refused this video: ${ytError}` : "";

  for (const item of media) {
    list.append(mediaCard(item));
  }
}

/** e.g. "0:42 · 12.3 MB · 1280x720" (missing parts omitted). */
function metaLine(item: MediaRecord): string {
  const parts = [
    item.duration ? formatDuration(item.duration) : "",
    item.size ? formatBytes(item.size) : "",
    item.width && item.height ? `${item.width}x${item.height}` : "",
  ].filter(Boolean);
  return parts.join(" · ");
}

function mediaCard(item: MediaRecord): HTMLElement {
  const host = hostname(item.pageUrl);
  const select = el(
    "select",
    { "aria-label": "Quality" },
    ...item.variants.map((v) =>
      el("option", { value: v.id, selected: v.id === preferredVariant(item)?.id }, v.label),
    ),
  );

  const drmNote = item.hasDrm
    ? el("span", { class: "badge drm", title: "Protected streams cannot be downloaded" }, "DRM")
    : null;

  return el(
    "div",
    { class: "media-card", "data-media-id": item.id },
    thumbBlock(item),
    el(
      "div",
      { class: "media-info" },
      el(
        "div",
        {},
        el("span", { class: "badge" }, item.kind),
        drmNote,
      ),
      el("div", { class: "media-title", title: item.title }, item.title),
      el("div", { class: "media-host" }, host),
      metaLine(item) ? el("div", { class: "media-meta" }, metaLine(item)) : null,
    ),
    select,
    el(
      "div",
      { class: "actions" },
      el(
        "button",
        {
          class: "primary",
          disabled: item.hasDrm,
          onclick: () =>
            void startDownload(item, select.value, {
              subtitleIds: item.subtitles.map((s) => s.id),
            }).catch(reportUiError),
        },
        "Download",
      ),
      el(
        "button",
        {
          class: "secondary",
          disabled: item.hasDrm,
          onclick: () => void startDownload(item, select.value, { audioOnly: true }).catch(reportUiError),
        },
        "Audio",
      ),
      el(
        "button",
        {
          class: "secondary",
          onclick: () => void send({ type: "ui:dismissMedia", payload: { mediaId: item.id } }).then(refresh).catch(reportUiError),
        },
        "Dismiss",
      ),
    ),
  );
}

/**
 * Thumbnail + hover preview:
 * - progressive files stream directly into a <video> (first frame shown as
 *   the thumbnail; hover plays);
 * - HLS/DASH need a short engine-cut clip, requested on first hover.
 */
function thumbBlock(item: MediaRecord): HTMLElement {
  const clipUrl = previews.get(item.id);
  const badge = el("div", { class: "preview-badge" }, item.kind === "progressive" ? "▶ preview" : "hover to preview");

  const videoSrc = item.kind === "progressive"
    ? (preferredVariant(item)?.url ?? item.masterUrl)
    : clipUrl;

  if (videoSrc) {
    const video = el("video", {
      src: videoSrc,
      muted: true,
      loop: true,
      playsinline: true,
      preload: "metadata",
      onloadedmetadata: () => {
        // Seek a hair in so the first frame renders as the thumbnail.
        (video as HTMLVideoElement).currentTime = 0.1;
      },
    }) as HTMLVideoElement;
    return el(
      "div",
      {
        class: "thumb",
        onmouseenter: () => {
          badge.textContent = "⏸ pause";
          void video.play().catch(() => undefined);
        },
        onmouseleave: () => {
          badge.textContent = "▶ preview";
          video.pause();
          if (video.readyState >= 1) video.currentTime = 0.1;
        },
      },
      video,
      badge,
    );
  }

  // No clip yet: static thumbnail or placeholder; ask for a clip on hover.
  const img = item.thumbnailUrl
    ? el("img", { src: item.thumbnailUrl, alt: "" })
    : el("div", { class: "placeholder" }, "▶");
  return el(
    "div",
    {
      class: "thumb",
      onmouseenter: () => {
        if (!previewRequested.has(item.id)) {
          previewRequested.add(item.id);
          badge.textContent = "loading…";
          void send({ type: "ui:requestPreview", payload: { mediaId: item.id } });
        }
      },
    },
    img,
    badge,
  );
}

function preferredVariant(item: MediaRecord): MediaRecord["variants"][number] | undefined {
  return pickPreferredVariant(item, state?.settings.preferredQuality ?? "highest");
}

function renderHistory(): void {
  const section = byId("history-section");
  const list = byId("history-list");
  clear(list);
  section.hidden = historyEntries.length === 0;

  for (const entry of historyEntries.slice(0, HISTORY_PREVIEW_LIMIT)) {
    list.append(
      el(
        "div",
        { class: "history-row" },
        el("div", { class: "history-name", title: entry.savedPath }, entry.filename),
        el(
          "div",
          { class: "history-time" },
          new Date(entry.downloadedAt).toLocaleDateString(),
        ),
        el("div", { class: "history-meta" }, hostname(entry.pageUrl)),
      ),
    );
  }
}

function renderJobs(): void {
  const section = byId("jobs-section");
  const list = byId("jobs-list");
  clear(list);
  // In-progress first: the section is pinned and its list scrolls internally,
  // so active rows must never sit below finished clutter. Sort is stable.
  const finished = (j: DownloadJob) =>
    j.status === "done" || j.status === "canceled" || j.status === "error";
  const jobs = [...(state?.jobs ?? [])].sort((a, b) => Number(finished(a)) - Number(finished(b)));
  section.hidden = jobs.length === 0;
  byId("clear-completed").hidden = !jobs.some((j) => j.status === "done");
  byId("clear-canceled").hidden = !jobs.some((j) => j.status === "canceled");

  for (const job of jobs) {
    list.append(jobRow(job));
  }
}

function jobRow(job: DownloadJob): HTMLElement {
  const name = job.options.basename ?? job.mediaId;
  const statusText =
    job.status === "error"
      ? (job.error ?? "failed")
      : job.status === "done"
        ? "complete"
        : job.status === "finalizing"
          ? "saving…"
          : job.status === "canceled"
            ? "canceled"
            : `${Math.round(job.progress * 100)}%`;
  const stats = job.status === "downloading" ? jobStats(job) : [];

  return el(
    "div",
    { class: "job" },
    el(
      "div",
      { class: "job-head" },
      el("div", { class: "job-name", title: name }, name),
      el("div", { class: `job-status ${job.status}` }, statusText),
    ),
    el("progress", { value: job.progress, max: 1 }),
    stats.length > 0 ? el("div", { class: "job-stats" }, stats.join(" · ")) : null,
    (job.status === "downloading" || job.status === "queued") &&
      el(
        "div",
        { class: "actions" },
        el(
          "button",
          {
            class: "secondary",
            onclick: () => void send({ type: "ui:cancelJob", payload: { jobId: job.id } }).then(refresh).catch(reportUiError),
          },
          "Cancel",
        ),
      ),
  );
}

function renderSettings(settings: Settings): void {
  (byId<HTMLSelectElement>("setting-quality")).value = settings.preferredQuality;
  (byId<HTMLSelectElement>("setting-container")).value = settings.preferredContainer;
  (byId<HTMLInputElement>("setting-concurrency")).value = String(settings.maxConcurrentDownloads);
  (byId<HTMLInputElement>("setting-subdir")).value = settings.downloadSubdir;
  (byId<HTMLInputElement>("setting-template")).value = settings.filenameTemplate;
  (byId<HTMLInputElement>("setting-history")).checked = settings.historyEnabled;
  (byId<HTMLInputElement>("setting-notifications")).checked = settings.showDesktopNotifications;
}

function wireSettings(): void {
  const patch = (partial: Partial<Settings>) => {
    void send({ type: "ui:updateSettings", payload: partial }).then(refresh).catch(reportUiError);
  };

  byId<HTMLSelectElement>("setting-quality").addEventListener("change", (ev) =>
    patch({ preferredQuality: (ev.target as HTMLSelectElement).value as Settings["preferredQuality"] }),
  );
  byId<HTMLSelectElement>("setting-container").addEventListener("change", (ev) =>
    patch({ preferredContainer: (ev.target as HTMLSelectElement).value as Settings["preferredContainer"] }),
  );
  byId<HTMLInputElement>("setting-concurrency").addEventListener("change", (ev) => {
    const n = Math.max(1, Math.min(16, Number((ev.target as HTMLInputElement).value) || 3));
    patch({ maxConcurrentDownloads: n });
  });
  byId<HTMLInputElement>("setting-subdir").addEventListener("change", (ev) =>
    patch({ downloadSubdir: (ev.target as HTMLInputElement).value.trim() }),
  );
  byId<HTMLInputElement>("setting-template").addEventListener("change", (ev) =>
    patch({ filenameTemplate: (ev.target as HTMLInputElement).value.trim() || "%title" }),
  );
  byId<HTMLInputElement>("setting-history").addEventListener("change", (ev) =>
    patch({ historyEnabled: (ev.target as HTMLInputElement).checked }),
  );
  byId<HTMLInputElement>("setting-notifications").addEventListener("change", (ev) =>
    patch({ showDesktopNotifications: (ev.target as HTMLInputElement).checked }),
  );

  const clearJobs = (status: DownloadJob["status"]) => {
    void send({ type: "ui:clearJobs", payload: { status } }).then(refresh).catch(reportUiError);
  };
  byId("clear-canceled").addEventListener("click", () => clearJobs("canceled"));
  byId("clear-completed").addEventListener("click", () => clearJobs("done"));

  byId("history-clear").addEventListener("click", () => {
    void send({ type: "ui:clearHistory", payload: {} }).then(() => {
      historyEntries = [];
      render();
    }).catch(reportUiError);
  });

  byId("clear-media").addEventListener("click", () => {
    void send({ type: "ui:clearMedia", payload: { tabId: targetTabId() ?? undefined } })
      .then(refresh)
      .catch(reportUiError);
  });
}

async function startDownload(
  item: MediaRecord,
  variantId: string,
  options: DownloadOptions,
): Promise<void> {
  await send({ type: "ui:download", payload: { mediaId: item.id, variantId, options } });
  await refresh();
}

function hostname(url: string): string {
  try {
    return new URL(url).hostname;
  } catch {
    return "";
  }
}

void main().catch(reportUiError);
