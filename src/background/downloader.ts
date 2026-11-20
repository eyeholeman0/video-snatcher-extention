/**
 * DownloadManager: turns UI requests into engine jobs, runs them through
 * the offscreen engine with a bounded queue, and finalizes results via
 * chrome.downloads. Job state lives in chrome.storage.session so MV3
 * service-worker restarts never lose track of running work.
 */

import type {
  DownloadJob,
  DownloadOptions,
  JobStatus,
  MediaRecord,
  MediaVariant,
} from "../shared/types.ts";
import type {
  EngineOutput,
  EngineProgress,
  EngineSource,
  OffscreenToSw,
  SwToCs,
  SwToOffscreen,
} from "../shared/messages.ts";
import { deriveBasename, sanitizeFilename } from "../shared/filename.ts";
import { hashString } from "../shared/util.ts";
import * as opfs from "../shared/opfs.ts";
import { clearAllReplayRules, installReplayRules, splitHeaders } from "./headers.ts";
import { history } from "./history.ts";
import { sendToOffscreen } from "./offscreen.ts";
import { registry } from "./registry.ts";
import { settings } from "./settings.ts";

const STORAGE_KEY = "download_jobs";

export class DownloadManager {
  #jobs = new Map<string, DownloadJob>();
  #loaded = false;
  /**
   * Jobs currently occupying a concurrency slot. A Set, not a counter:
   * every terminal path (done, error, cancel) deletes its id, and deletes
   * are idempotent — racing terminal events can't corrupt the count.
   */
  #activeJobs = new Set<string>();
  /** browserDownloadId → job id, for chrome.downloads completion events. */
  #byBrowserId = new Map<number, string>();
  /** jobId → downloads still pending (main file + subtitle sidecars). */
  #pendingOutputs = new Map<string, number>();
  /** Per-job DNR replay-rule cleanup, released when the job ends. */
  #ruleCleanups = new Map<string, () => Promise<void>>();
  /** Jobs whose body is being fetched by the hosting page's content script. */
  #pageFetches = new Map<string, { tabId: number; frameId: number }>();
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
    chrome.downloads.onChanged.addListener((delta) => {
      this.#onDownloadChanged(delta).catch((err) =>
        console.warn("[video-snatcher] download tracking failed", err),
      );
    });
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
    // Protect from queue time on: a queued job still needs its record to
    // resolve the source when its turn comes.
    registry.protect(mediaId);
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
      registry.unprotect(job.mediaId);
      await this.#persist();
      this.#emit();
      return;
    }
    if (job.status === "done" || job.status === "error" || job.status === "canceled") return;
    // The engine reports nothing back for an abort (it exits silently), so
    // the job is finalized right here. If a result/error message was already
    // in flight, its terminal handling is idempotent with this one.
    await this.#stopPageFetch(jobId);
    await sendToOffscreen({ type: "engine:abort", payload: { jobId } }).catch(() => undefined);
    if (job.status === "finalizing") {
      // Outputs are already with chrome.downloads — stop them and forget
      // them, or a "cancel" would still land the files and write history.
      for (const [browserId, jid] of [...this.#byBrowserId]) {
        if (jid !== jobId) continue;
        this.#byBrowserId.delete(browserId);
        void chrome.downloads.cancel(browserId).catch(() => undefined);
      }
      this.#pendingOutputs.delete(jobId);
    }
    job.status = "canceled";
    job.finishedAt = Date.now();
    await this.#releaseRules(jobId);
    await this.#cleanupEngine(jobId);
    this.#activeJobs.delete(jobId);
    await this.#persist();
    this.#emit();
    void this.#pump();
  }

  /**
   * Drop jobs in one state from the list (e.g. clear canceled clutter).
   * Only terminal jobs are ever removed — active work keeps its queue slot.
   */
  async clearJobs(status: JobStatus): Promise<void> {
    let changed = false;
    for (const [id, job] of [...this.#jobs]) {
      if (job.status !== status || this.#activeJobs.has(id)) continue;
      this.#jobs.delete(id);
      this.#pendingOutputs.delete(id);
      for (const [browserId, jobId] of [...this.#byBrowserId]) {
        if (jobId === id) this.#byBrowserId.delete(browserId);
      }
      registry.unprotect(job.mediaId);
      // Belt and braces: cleanup is idempotent (revoked blob URLs, gone dirs).
      void this.#cleanupEngine(id).catch(() => undefined);
      changed = true;
    }
    if (!changed) return;
    await this.#persist();
    this.#emit();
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
        // A late progress tick must not resurrect a canceled/failed job.
        if (job.status === "canceled" || job.status === "error" || job.status === "done") return;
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
        await this.#stopPageFetch(message.payload.jobId);
        if (!job) {
          // An empty job id means the engine worker itself died (see
          // offscreen/index.ts): nothing will report back for the jobs it was
          // running, so fail them all instead of stalling the queue.
          if (!message.payload.jobId) {
            await this.#failEngineOrphans(message.payload.message);
            break;
          }
          console.warn("[video-snatcher] engine error for unknown job", message.payload);
          return;
        }
        if (job.status !== "canceled") {
          job.status = "error";
          job.error = message.payload.message;
          job.finishedAt = Date.now();
        }
        this.#activeJobs.delete(job.id);
        await this.#releaseRules(job.id);
        await this.#cleanupEngine(job.id);
        await this.#persist();
        this.#emit();
        void this.#pump();
        break;
      }
      case "engine:result": {
        const job = this.#jobs.get(message.payload.jobId);
        if (!job) return;
        // The body stream is finished (or never ran) — drop the routing entry.
        this.#pageFetches.delete(job.id);
        if (job.status === "canceled") {
          await this.#releaseRules(job.id);
          await this.#cleanupEngine(job.id);
          this.#activeJobs.delete(job.id);
          void this.#pump();
          return;
        }
        try {
          await this.#finalize(job, message.payload.outputs);
        } catch (err) {
          // chrome.downloads refused the output — fail the job and free its
          // queue slot instead of stalling the whole queue.
          this.#pendingOutputs.delete(job.id);
          job.status = "error";
          job.error = err instanceof Error ? err.message : String(err);
          job.finishedAt = Date.now();
          this.#activeJobs.delete(job.id);
          await this.#releaseRules(job.id).catch(() => undefined);
          await this.#cleanupEngine(job.id);
          await this.#persist();
          this.#emit();
          void this.#pump();
        }
        break;
      }
      case "engine:pong":
        break;
    }
  }

  /**
   * Start queued jobs up to the concurrency limit. Never rejects — call
   * sites are `void`-ed from event handlers and a floating rejection would
   * surface as an extension error.
   */
  async #pump(): Promise<void> {
    try {
      const max = (await settings.get()).maxConcurrentDownloads;
      while (this.#activeJobs.size < max) {
        const next = [...this.#jobs.values()].find((j) => j.status === "queued");
        if (!next) return;
        this.#activeJobs.add(next.id);
        next.status = "downloading";
        await this.#persist();
        this.#emit();
        void this.#run(next).catch(async (err) => {
          // Failure before the engine even started (bad media, dead
          // offscreen): free the slot and any rules/protection taken.
          next.status = "error";
          next.error = err instanceof Error ? err.message : String(err);
          next.finishedAt = Date.now();
          this.#activeJobs.delete(next.id);
          registry.unprotect(next.mediaId);
          await this.#releaseRules(next.id).catch(() => undefined);
          await this.#persist().catch(() => undefined);
          this.#emit();
          void this.#pump();
        });
      }
    } catch (err) {
      console.warn("[video-snatcher] pump failed", err);
    }
  }

  async #run(job: DownloadJob): Promise<void> {
    const media = await registry.findAnywhere(job.mediaId);
    if (!media) throw new Error("media no longer available");
    registry.protect(media.id); // never evicted while the job runs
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

    // Page-identity transport for progressive media: the frame that played
    // the video fetches it (anti-leech hosts block extension-flavored
    // requests). The engine falls back to its own fetch when no bytes land.
    const viaPage =
      source.mediaKind === "progressive" && media.frameId !== undefined;
    await sendToOffscreen({
      type: "engine:run",
      payload: { job, source: viaPage ? { ...source, viaPage: true } : source },
    });
    if (viaPage && media.frameId !== undefined) {
      await this.#startPageFetch(job, media.tabId, media.frameId, source);
    }
  }

  /**
   * Kick off the hosting frame's fetch. Must run AFTER engine:run (messages
   * to the worker are FIFO — the chunk pipe exists before the first chunk).
   * A failure to start fails the pipe so the engine falls back immediately.
   */
  async #startPageFetch(
    job: DownloadJob,
    tabId: number,
    frameId: number,
    source: EngineSource,
  ): Promise<void> {
    this.#pageFetches.set(job.id, { tabId, frameId });
    try {
      // The reply is the handler's explicit ack — a silent listener (e.g. an
      // extension page that swallowed the message) must count as "no handler"
      // or the chunk pipe starves until its stall watchdog.
      const reply = (await chrome.tabs.sendMessage(
        tabId,
        {
          type: "page:fetch",
          payload: { jobId: job.id, url: source.variantUrl, headers: source.headers },
        } satisfies SwToCs,
        { frameId },
      )) as { ok?: boolean } | undefined;
      if (reply?.ok !== true) throw new Error("no page-fetch handler in the frame");
    } catch (err) {
      this.#pageFetches.delete(job.id);
      await sendToOffscreen({
        type: "engine:chunkError",
        payload: { jobId: job.id, message: `page fetch could not start: ${String(err)}` },
      }).catch(() => undefined);
    }
  }

  /** Stop a job's in-flight page fetch (frame pumps until told otherwise). */
  async #stopPageFetch(jobId: string): Promise<void> {
    const target = this.#pageFetches.get(jobId);
    if (!target) return;
    this.#pageFetches.delete(jobId);
    await chrome.tabs
      .sendMessage(
        target.tabId,
        { type: "page:abort", payload: { jobId } } satisfies SwToCs,
        { frameId: target.frameId },
      )
      .catch(() => undefined); // frame already gone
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
   * Throws when chrome.download rejects the outputs (caller fails the job).
   */
  async #finalize(job: DownloadJob, outputs: EngineOutput[]): Promise<void> {
    if (outputs.length === 0) throw new Error("engine returned no outputs");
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
  }

  /**
   * Revoke the worker's blob URLs and drop the job's OPFS directory.
   * Only the worker can revoke what it created, but the files live in this
   * origin's OPFS — so they are deleted here as well. The message alone is
   * not enough: a dead worker accepts it and does nothing, which is exactly
   * when there is the most to clean up.
   */
  async #cleanupEngine(jobId: string): Promise<void> {
    const job = this.#jobs.get(jobId);
    if (job) registry.unprotect(job.mediaId);
    await opfs.removeJob(jobId).catch(() => undefined);
    await sendToOffscreen({ type: "engine:cleanup", payload: { jobId } }).catch(() => undefined);
  }

  /**
   * The engine worker died: every job it was still fetching is orphaned and
   * will never report back. Fail those so their queue slots are released.
   * Jobs already handed to chrome.downloads ("finalizing") are left alone.
   *
   * shortcut: only a worker crash reports in — an engine message lost when
   * the offscreen document restarts still leaves its job hanging, upgrade to
   * a per-job watchdog if that shows up in practice.
   */
  async #failEngineOrphans(message: string): Promise<void> {
    for (const id of [...this.#activeJobs]) {
      const job = this.#jobs.get(id);
      if (!job) {
        this.#activeJobs.delete(id);
        continue;
      }
      if (job.status === "finalizing") continue;
      job.status = "error";
      job.error = message;
      job.finishedAt = Date.now();
      this.#activeJobs.delete(id);
      await this.#stopPageFetch(id);
      await this.#releaseRules(id).catch(() => undefined);
      await this.#cleanupEngine(id).catch(() => undefined);
    }
    await this.#persist();
    this.#emit();
    void this.#pump();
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
    this.#activeJobs.delete(jobId);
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
  const audioOnly = options.audioOnly === true;
  const audio = pickAudio(media, variant);
  // Audio-only on a split-rendition stream: the audio rendition IS the thing
  // to download — extracting MP3 from the video-only variant finds no audio.
  const primary = audioOnly && audio ? audio : variant;
  const separate = audioOnly ? undefined : audio;
  const basename =
    options.basename?.trim() || deriveBasename(s.filenameTemplate, media) || "video";
  const container = options.container ?? s.preferredContainer;

  return {
    mediaKind: media.kind,
    masterUrl: media.masterUrl,
    variantUrl: primary.url,
    representationId: primary.representationId,
    audioUrl: separate?.url,
    audioRepresentationId: separate?.representationId,
    subtitleUrls: media.subtitles
      .filter((sub) => (options.subtitleIds ?? []).includes(sub.id))
      .map((sub) => ({ id: sub.id, url: sub.url, language: sub.language, label: sub.label })),
    headers: splitHeaders(media.requestHeaders ?? {}).fetchHeaders,
    basename,
    duration: media.duration,
    container,
    audioOnly,
  };
}

/** Pair a video rendition with its audio. */
function pickAudio(media: MediaRecord, variant: MediaVariant): MediaVariant | undefined {
  // The variant is already the audio stream — pairing it with itself would
  // download the same rendition twice and then fail the merge.
  if (variant.kind === "audio") return undefined;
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

/**
 * Join the user's download subdirectory onto the filename. Each path segment
 * is sanitized — nesting ("video/site") is kept, but `..` and characters the
 * filesystem rejects cannot slip through and fail the save.
 */
function joinSubdir(subdir: string, filename: string): string {
  const clean = subdir
    .split(/[/\\]+/)
    .map((part) => sanitizeFilename(part, ""))
    .filter(Boolean)
    .join("/");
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

export const downloader = new DownloadManager();
