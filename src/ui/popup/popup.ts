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
import { formatBytes, formatDuration } from "../../shared/util.ts";
import { byId, clear, el } from "../shared/dom.ts";

let state: UiState | null = null;
let historyEntries: HistoryEntry[] = [];

const HISTORY_PREVIEW_LIMIT = 15;

async function main(): Promise<void> {
  wireSettings();
  chrome.runtime.onMessage.addListener((message: SwToUi) => {
    if (message.type === "sw:state") {
      state = message.payload;
      render();
    }
  });
  await refresh();
}

async function refresh(): Promise<void> {
  // ?tabId=N override: lets tests target a specific tab (in real use the
  // popup always shows the active tab).
  const tabIdParam = new URLSearchParams(location.search).get("tabId");
  const [stateRes, historyRes] = await Promise.all([
    send({
      type: "ui:getState",
      payload: { tabId: tabIdParam ? Number(tabIdParam) : undefined },
    }),
    send({ type: "ui:getHistory", payload: {} }),
  ]);
  if (stateRes?.type === "sw:state") state = stateRes.payload;
  if (historyRes?.type === "sw:history") historyEntries = historyRes.payload.entries;
  render();
}

function send(message: UiToSw): Promise<SwToUi | void> {
  return chrome.runtime.sendMessage(message);
}

// ── rendering ────────────────────────────────────────────────────────────

function render(): void {
  if (!state) return;
  renderMedia();
  renderJobs();
  renderHistory();
  renderSettings(state.settings);
}

function renderMedia(): void {
  const list = byId("media-list");
  clear(list);
  const media = state?.media ?? [];
  byId("empty-state").hidden = media.length > 0;

  for (const item of media) {
    list.append(mediaCard(item));
  }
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
    { class: "media-card" },
    el(
      "div",
      {},
      el("span", { class: "badge" }, item.kind),
      drmNote,
      el("div", { class: "media-title", title: item.title }, item.title),
      el("div", { class: "media-host" }, host, item.duration ? ` · ${formatDuration(item.duration)}` : ""),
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
            }),
        },
        "Download",
      ),
      el(
        "button",
        {
          class: "secondary",
          disabled: item.hasDrm,
          onclick: () => void startDownload(item, select.value, { audioOnly: true }),
        },
        "Audio",
      ),
      el(
        "button",
        {
          class: "secondary",
          onclick: () => void send({ type: "ui:dismissMedia", payload: { mediaId: item.id } }).then(refresh),
        },
        "Dismiss",
      ),
    ),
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
  const jobs = state?.jobs ?? [];
  section.hidden = jobs.length === 0;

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
            : `${Math.round(job.progress * 100)}%${job.bytesDone ? ` · ${formatBytes(job.bytesDone)}` : ""}`;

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
    (job.status === "downloading" || job.status === "queued") &&
      el(
        "div",
        { class: "actions" },
        el(
          "button",
          {
            class: "secondary",
            onclick: () => void send({ type: "ui:cancelJob", payload: { jobId: job.id } }).then(refresh),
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
  byId("settings-toggle").addEventListener("click", () => {
    const panel = byId("settings-panel");
    panel.hidden = !panel.hidden;
  });

  const patch = (partial: Partial<Settings>) => {
    void send({ type: "ui:updateSettings", payload: partial }).then(refresh);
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

  byId("history-clear").addEventListener("click", () => {
    void send({ type: "ui:clearHistory", payload: {} }).then(() => {
      historyEntries = [];
      render();
    });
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

void main();
