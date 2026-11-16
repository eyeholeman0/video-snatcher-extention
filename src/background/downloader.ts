/**
 * DownloadManager: turns UI requests into engine jobs, runs them through
 * the offscreen engine with a bounded queue, and finalizes results via
 * chrome.downloads. Job state lives in chrome.storage.session so MV3
 * service-worker restarts never lose track of running work.
 */

import type {
  DownloadJob,
  DownloadOptions,
  MediaRecord,
  MediaVariant,
} from "../shared/types.ts";
import type {
  EngineOutput,
  EngineProgress,
  EngineSource,
  OffscreenToSw,
  SwToOffscreen,
} from "../shared/messages.ts";
import { deriveBasename } from "../shared/filename.ts";
import { delay, hashString } from "../shared/util.ts";
import * as opfs from "../shared/opfs.ts";
import { clearAllReplayRules, installReplayRules, splitHeaders } from "./headers.ts";
import { history } from "./history.ts";
import { registry } from "./registry.ts";
import { settings } from "./settings.ts";

const STORAGE_KEY = "download_jobs";

export class DownloadManager {
  #jobs = new Map<string, DownloadJob>();
  #loaded = false;
  #active = 0;
  /** browserDownloadId → job id, for chrome.downloads completion events. */
  #byBrowserId = new Map<number, string>();
  /** jobId → downloads still pending (main file + subtitle sidecars). */
  #pendingOutputs = new Map<string, number>();
  /** Per-job DNR replay-rule cleanup, released when the job ends. */
  #ruleCleanups = new Map<string, () => Promise<void>>();
  #listeners = new Set<() => void>();

  onChange(listener: () => void): () => void {
    this.#listeners.add(listener);
    return () => this.#listeners.delete(listener);
  }

  async init(): Promise<void> {
    await this.#load();
    // Recover from a crash: clear stale DNR rules and orphaned OPFS dirs.
    await clearAllReplayRules();
    const known = new Set([...this.#jobs.values()].map((j) => `${j.id}`));
    for (const jobId of await opfs.listJobs()) {
      if (!known.has(jobId)) await opfs.removeJob(jobId);
    }
    // Jobs that were "downloading" when the worker died cannot resume in v1.
    for (const job of this.#jobs.values()) {
      if (job.status === "downloading" || job.status === "finalizing") {
        job.status = "error";
        job.error = "interrupted by browser restart";
      }
    }
    await this.#persist();
    chrome.downloads.onChanged.addListener((delta) => this.#onDownloadChanged(delta));
  }

  jobs(): DownloadJob[] {
    return [...this.#jobs.values()].sort((a, b) => b.startedAt - a.startedAt);
  }

  async startJob(
    mediaId: string,
    variantId: string,
    options: DownloadOptions,
    tabId: number,
    pageUrl: string,
  ): Promise<DownloadJob> {
    const job: DownloadJob = {
      id: `job_${hashString(`${mediaId}|${variantId}|${Date.now()}`)}`,
      mediaId,
      variantId,
      tabId,
      pageUrl,
      options,
      status: "queued",
      progress: 0,
      startedAt: Date.now(),
    };
    this.#jobs.set(job.id, job);
    // Resolve the display/output basename now so the UI can show it.
    const media = await registry.findAnywhere(mediaId);
    if (media && !job.options.basename) {
      const s = await settings.get();
      job.options.basename = deriveBasename(s.filenameTemplate, media);
    }
    await this.#persist();
    this.#emit();
    void this.#pump();
    return job;
  }

  async cancelJob(jobId: string): Promise<void> {
    const job = this.#jobs.get(jobId);
    if (!job) return;
    if (job.status === "queued") {
      job.status = "canceled";
      await this.#persist();
      this.#emit();
      return;
    }
    // Ask the engine to abort; the error/result path will mark it canceled.
    await sendToOffscreen({ type: "engine:abort", payload: { jobId } });
    job.status = "canceled";
    await this.#persist();
    this.#emit();
    await this.#releaseRules(jobId);
    await this.#cleanupEngine(jobId);
  }

  /** Route engine messages (called from the runtime router). */
  async handleEngineMessage(message: OffscreenToSw): Promise<void> {
    switch (message.type) {
      case "engine:progress": {
        const job = this.#jobs.get(message.payload.jobId);
        if (!job) {
          console.warn("[video-snatcher] progress for unknown job", message.payload.jobId);
          return;
        }
        const { progress } = message.payload;
        job.status = progress.status === "finalizing" ? "finalizing" : "downloading";
        job.progress = progress.fraction;
        job.bytesDone = progress.bytesDone;
        job.bytesTotal = progress.bytesTotal;
        job.speedBps = progress.speedBps;
        await this.#persist();
        this.#emit();
        break;
      }
      case "engine:error": {
        const job = this.#jobs.get(message.payload.jobId);
        if (!job) {
          console.error("[video-snatcher] engine error for unknown job", message.payload);
          return;
        }
        if (job.status !== "canceled") {
          job.status = "error";
          job.error = message.payload.message;
          job.finishedAt = Date.now();
        }
        this.#active = Math.max(0, this.#active - 1);
        await this.#releaseRules(job.id);
        await this.#persist();
        this.#emit();
        void this.#pump();
        break;
      }
      case "engine:result": {
        const job = this.#jobs.get(message.payload.jobId);
        if (!job) return;
        if (job.status === "canceled") {
          await this.#releaseRules(job.id);
          await this.#cleanupEngine(job.id);
          this.#active = Math.max(0, this.#active - 1);
          void this.#pump();
          return;
        }
        await this.#finalize(job, message.payload.outputs);
        break;
      }
      case "engine:pong":
        break;
    }
  }

  async #pump(): Promise<void> {
    const max = (await settings.get()).maxConcurrentDownloads;
    while (this.#active < max) {
      const next = [...this.#jobs.values()].find((j) => j.status === "queued");
      if (!next) return;
      this.#active++;
      next.status = "downloading";
      await this.#persist();
      this.#emit();
      void this.#run(next).catch(async (err) => {
        next.status = "error";
        next.error = err instanceof Error ? err.message : String(err);
        this.#active = Math.max(0, this.#active - 1);
        await this.#persist();
        this.#emit();
        void this.#pump();
      });
    }
  }

  async #run(job: DownloadJob): Promise<void> {
    const media = await registry.findAnywhere(job.mediaId);
    if (!media) throw new Error("media no longer available");
    const source = await buildEngineSource(media, job.variantId, job.options);

    // Replay forbidden headers (Cookie/Referer/Origin/UA) onto the engine's
    // own fetches for the duration of the job.
    const dnrHeaders = splitHeaders(media.requestHeaders ?? {}).dnrHeaders;
    const replayUrls = [
      source.masterUrl,
      source.variantUrl,
      source.audioUrl,
      ...source.subtitleUrls.map((s) => s.url),
    ].filter((u): u is string => !!u);
    this.#ruleCleanups.set(job.id, await installReplayRules(replayUrls, dnrHeaders));

    await sendToOffscreen({ type: "engine:run", payload: { job, source } });
  }

  async #releaseRules(jobId: string): Promise<void> {
    const cleanup = this.#ruleCleanups.get(jobId);
    if (cleanup) {
      this.#ruleCleanups.delete(jobId);
      await cleanup();
    }
  }

  /**
   * Hand the finished files to chrome.downloads via the worker-created
   * blob URLs (service workers cannot create blob URLs themselves). The
   * job completes when its last download (main + subtitle sidecars) lands.
   */
  async #finalize(job: DownloadJob, outputs: EngineOutput[]): Promise<void> {
    if (outputs.length === 0) throw new Error("engine returned no outputs");
    try {
      const s = await settings.get();
      this.#pendingOutputs.set(job.id, outputs.length);
      let first = true;
      for (const out of outputs) {
        const relPath = joinSubdir(job.options.subdir ?? s.downloadSubdir, out.filename);
        const browserDownloadId = await chrome.downloads.download({
          url: out.blobUrl,
          filename: relPath,
          conflictAction: "uniquify",
          saveAs: false,
        });
        this.#byBrowserId.set(browserDownloadId, job.id);
        if (first) {
          job.browserDownloadId = browserDownloadId;
          first = false;
        }
      }
      job.status = "finalizing";
      await this.#persist();
      this.#emit();
      // Completion is handled in #onDownloadChanged; engine cleanup
      // (blob revoke + OPFS delete) happens when the last one lands.
    } catch (err) {
      this.#pendingOutputs.delete(job.id);
      await this.#cleanupEngine(job.id);
      throw err;
    }
  }

  /** Revoke the worker's blob URL and drop the job's OPFS directory. */
  async #cleanupEngine(jobId: string): Promise<void> {
    try {
      await sendToOffscreen({ type: "engine:cleanup", payload: { jobId } });
    } catch {
      await opfs.removeJob(jobId).catch(() => undefined);
    }
  }

  async #onDownloadChanged(delta: chrome.downloads.DownloadDelta): Promise<void> {
    const jobId = this.#byBrowserId.get(delta.id);
    if (!jobId) return;
    const job = this.#jobs.get(jobId);
    if (!job) return;

    const state = delta.state?.current;
    const failed = state === "interrupted" || Boolean(delta.error?.current);
    const finished = state === "complete";
    if (!finished && !failed) return;

    this.#byBrowserId.delete(delta.id);
    const isMain = delta.id === job.browserDownloadId;

    if (finished && isMain) {
      const [item] = await chrome.downloads.search({ id: delta.id });
      if (item?.filename) {
        job.savedPath = item.filename;
        await history.add({
          id: `hist_${job.id}`,
          mediaId: job.mediaId,
          filename: item.filename.split(/[\\/]/).pop() ?? item.filename,
          savedPath: item.filename,
          pageUrl: job.pageUrl,
          mediaUrl: item.url ?? "",
          downloadedAt: Date.now(),
          bytes: item.fileSize >= 0 ? item.fileSize : undefined,
        });
      }
      await notifyDownloadDone(job);
    } else if (failed) {
      if (isMain && job.status !== "canceled") {
        job.status = "error";
        job.error = delta.error?.current ?? "download interrupted";
      } else if (!isMain) {
        // A subtitle sidecar failing must not fail the main download.
        console.warn(`[video-snatcher] sidecar download failed for ${jobId}`);
      }
    }

    // The job finishes when its last output (main + sidecars) lands.
    const remaining = (this.#pendingOutputs.get(jobId) ?? 1) - 1;
    if (remaining > 0) {
      this.#pendingOutputs.set(jobId, remaining);
      return;
    }
    this.#pendingOutputs.delete(jobId);

    if (job.status !== "error" && job.status !== "canceled") {
      job.status = "done";
      job.progress = 1;
    }
    job.finishedAt = Date.now();
    await this.#releaseRules(jobId);
    this.#active = Math.max(0, this.#active - 1);
    await this.#persist();
    this.#emit();
    await this.#cleanupEngine(jobId);
    void this.#pump();
  }

  async #load(): Promise<void> {
    if (this.#loaded) return;
    const data = await chrome.storage.session.get(STORAGE_KEY);
    const raw = (data[STORAGE_KEY] ?? []) as DownloadJob[];
    this.#jobs = new Map(raw.map((j) => [j.id, j]));
    this.#loaded = true;
  }

  async #persist(): Promise<void> {
    await chrome.storage.session.set({ [STORAGE_KEY]: [...this.#jobs.values()] });
  }

  #emit(): void {
    for (const listener of this.#listeners) listener();
  }
}

// ── EngineSource assembly ────────────────────────────────────────────────

export async function buildEngineSource(
  media: MediaRecord,
  variantId: string,
  options: DownloadOptions,
): Promise<EngineSource> {
  const variant = media.variants.find((v) => v.id === variantId);
  if (!variant) throw new Error(`variant not found: ${variantId}`);

  const s = await settings.get();
  const audio = pickAudio(media, variant);
  const basename =
    options.basename?.trim() || deriveBasename(s.filenameTemplate, media) || "video";
  const container = options.container ?? s.preferredContainer;

  return {
    mediaKind: media.kind,
    masterUrl: media.masterUrl,
    variantUrl: variant.url,
    representationId: variant.representationId,
    audioUrl: audio?.url,
    audioRepresentationId: audio?.representationId,
    subtitleUrls: media.subtitles
      .filter((sub) => (options.subtitleIds ?? []).includes(sub.id))
      .map((sub) => ({ id: sub.id, url: sub.url, language: sub.language, label: sub.label })),
    headers: splitHeaders(media.requestHeaders ?? {}).fetchHeaders,
    basename,
    duration: media.duration,
    container,
    audioOnly: options.audioOnly === true,
  };
}

/** Pair a video rendition with its audio. */
function pickAudio(media: MediaRecord, variant: MediaVariant): MediaVariant | undefined {
  if (variant.kind === "audio") return variant;
  if (media.kind === "hls" && variant.audioGroupId && media.audioRenditions?.length) {
    // Audio for this variant comes from an EXT-X-MEDIA playlist; synthesize
    // a variant-like view of it for EngineSource.
    const group = media.audioRenditions.filter((r) => r.groupId === variant.audioGroupId);
    const chosen = group.find((r) => r.isDefault) ?? group[0];
    if (chosen) {
      return {
        id: chosen.id,
        label: chosen.label,
        kind: "audio",
        url: chosen.url,
        container: "aac",
      };
    }
    return undefined;
  }
  if (media.kind === "dash") {
    const audios = media.variants.filter((v) => v.kind === "audio");
    return audios.sort((a, b) => (b.bandwidth ?? 0) - (a.bandwidth ?? 0))[0];
  }
  return undefined;
}

function joinSubdir(subdir: string, filename: string): string {
  const clean = subdir.replace(/^[/\\]+|[/\\]+$/g, "");
  return clean ? `${clean}/${filename}` : filename;
}

async function notifyDownloadDone(job: DownloadJob): Promise<void> {
  const s = await settings.get();
  if (!s.showDesktopNotifications) return;
  try {
    await chrome.notifications.create(`notif_${job.id}`, {
      type: "basic",
      iconUrl: "icons/icon-128.png",
      title: "Video Snatcher",
      message: `Download complete: ${job.savedPath?.split(/[\\/]/).pop() ?? "file"}`,
    });
  } catch {
    /* notifications may be disabled */
  }
}

// ── offscreen messaging ──────────────────────────────────────────────────

const OFFSCREEN_URL = "offscreen/offscreen.html";
const OFFSCREEN_PING_ATTEMPTS = 20;
const OFFSCREEN_PING_DELAY_MS = 250;

async function sendToOffscreen(message: SwToOffscreen): Promise<void> {
  await ensureOffscreenReady();
  await chrome.runtime.sendMessage(message);
}

/**
 * Make sure the offscreen document exists AND its message listener is
 * attached: createDocument() resolves before the module script runs, so an
 * immediate sendMessage can be dropped. Ping/pong proves readiness.
 */
async function ensureOffscreenReady(): Promise<void> {
  for (let attempt = 0; attempt < OFFSCREEN_PING_ATTEMPTS; attempt++) {
    try {
      const reply = (await chrome.runtime.sendMessage({
        type: "engine:ping",
        payload: {},
      })) as { type?: string } | undefined;
      if (reply?.type === "engine:pong") return;
    } catch {
      /* no receiver yet */
    }
    await createOffscreen();
    await delay(OFFSCREEN_PING_DELAY_MS);
  }
  throw new Error("offscreen engine host did not become ready");
}

async function createOffscreen(): Promise<void> {
  const contexts = await chrome.runtime.getContexts({
    contextTypes: ["OFFSCREEN_DOCUMENT" as chrome.runtime.ContextType],
  });
  if (contexts.length > 0) return;
  try {
    await chrome.offscreen.createDocument({
      url: OFFSCREEN_URL,
      reasons: ["WORKERS" as chrome.offscreen.Reason],
      justification: "Runs the media download/remux worker",
    });
  } catch (err) {
    // Race with another creator is fine; anything else surfaces at ping.
    if (!String(err).includes("single offscreen")) {
      console.warn("[video-snatcher] offscreen create failed", err);
    }
  }
}

export const downloader = new DownloadManager();
