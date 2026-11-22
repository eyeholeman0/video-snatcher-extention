/**
 * Engine worker entry point: message loop over postMessage.
 * Hosted by the offscreen document (MV3 service workers cannot spawn
 * workers). Messages use the shared Envelope shape from shared/messages.ts.
 */

import type {
  EngineProgress,
  OffscreenToSw,
  OffscreenToWorker,
  SwToOffscreen,
} from "../shared/messages.ts";
import * as opfs from "../shared/opfs.ts";
import { audioStreamKey } from "../shared/util.ts";
import { ChunkPipe, isAbort } from "./fetcher.ts";
import { previewJobId, runPreview } from "./preview.ts";
import { runDownload } from "./run.ts";

const controllers = new Map<string, AbortController>();
/** jobId → blob URLs we created (only we can revoke them). */
const blobUrls = new Map<string, string[]>();
/** previewId → clip blob URL (revoked on release or worker shutdown). */
const previewUrls = new Map<string, string>();
/** jobId → page-transport chunk pipe (fed by the offscreen relay). */
const pagePipes = new Map<string, ChunkPipe>();

self.addEventListener("message", (event: MessageEvent<OffscreenToWorker>) => {
  const message = event.data;
  switch (message.type) {
    case "engine:run": {
      const { job, source } = message.payload;
      const controller = new AbortController();
      controllers.set(job.id, controller);
      // The pipe must exist before the first chunk arrives; messages are
      // FIFO, and the SW sends page:fetch only after this run message.
      // Split A/V over the page transport rides a second pipe, keyed with
      // audioStreamKey — the content script echoes whatever key it was given.
      const pipe = source.viaPage ? new ChunkPipe() : undefined;
      const audioPipe = source.viaPage && source.audioUrl ? new ChunkPipe() : undefined;
      if (pipe) pagePipes.set(job.id, pipe);
      if (audioPipe) pagePipes.set(audioStreamKey(job.id), audioPipe);
      void run(job.id, source, controller.signal, pipe, audioPipe);
      break;
    }
    case "engine:chunkMeta":
      pagePipes.get(message.payload.jobId)?.meta(message.payload.total);
      break;
    case "engine:chunk":
      pagePipes.get(message.payload.jobId)?.push(message.payload.bytes);
      break;
    case "engine:chunkEnd":
      pagePipes.get(message.payload.jobId)?.end();
      break;
    case "engine:chunkError":
      pagePipes.get(message.payload.jobId)?.fail(message.payload.message);
      break;
    case "engine:abort": {
      controllers.get(message.payload.jobId)?.abort();
      break;
    }
    case "engine:cleanup": {
      const jobId = message.payload.jobId;
      for (const url of blobUrls.get(jobId) ?? []) URL.revokeObjectURL(url);
      blobUrls.delete(jobId);
      void opfs.removeJob(jobId);
      break;
    }
    case "engine:preview": {
      const { request } = message.payload;
      void runPreview(request, new AbortController().signal)
        .then(async (clipName) => {
          const file = await opfs.openFile(previewJobId(request.previewId), clipName);
          const blobUrl = URL.createObjectURL(file);
          previewUrls.set(request.previewId, blobUrl);
          post({
            type: "engine:previewResult",
            payload: { previewId: request.previewId, mediaId: request.mediaId, blobUrl },
          });
        })
        .catch((err) => {
          post({
            type: "engine:previewError",
            payload: {
              previewId: request.previewId,
              mediaId: request.mediaId,
              message: err instanceof Error ? err.message : String(err),
            },
          });
          void opfs.removeJob(previewJobId(request.previewId));
        });
      break;
    }
    case "engine:releasePreview": {
      const { previewId } = message.payload;
      const url = previewUrls.get(previewId);
      if (url) {
        URL.revokeObjectURL(url);
        previewUrls.delete(previewId);
      }
      void opfs.removeJob(previewJobId(previewId));
      break;
    }
    case "engine:ping":
      post({ type: "engine:pong", payload: {} });
      break;
  }
});

async function run(
  jobId: string,
  source: Parameters<typeof runDownload>[1],
  signal: AbortSignal,
  pagePipe?: ChunkPipe,
  audioPagePipe?: ChunkPipe,
): Promise<void> {
  let lastReport = 0;
  /** Bytes/time of the previous report tick, for speed computation. */
  let lastBytes: number | undefined;
  let lastBytesAt = 0;
  let speedBps: number | undefined;
  try {
    const output = await runDownload(jobId, source, signal, {
      onProgress: (fraction, bytesDone, bytesTotal) => {
        const now = Date.now();
        // Throttle UI updates; always send the terminal 100%.
        if (fraction < 1 && now - lastReport < 400) return;
        // Speed from byte deltas between report ticks, EMA-smoothed so one
        // stalled chunk doesn't make the readout jump.
        if (
          bytesDone !== undefined &&
          lastBytes !== undefined &&
          bytesDone >= lastBytes &&
          now > lastBytesAt
        ) {
          const instant = ((bytesDone - lastBytes) * 1000) / (now - lastBytesAt);
          speedBps = speedBps === undefined ? instant : speedBps * 0.6 + instant * 0.4;
        }
        if (bytesDone !== undefined) {
          lastBytes = bytesDone;
          lastBytesAt = now;
        }
        lastReport = now;
        const progress: EngineProgress = {
          status: fraction >= 1 ? "finalizing" : "downloading",
          fraction,
          bytesDone,
          bytesTotal,
          speedBps,
        };
        post({ type: "engine:progress", payload: { jobId, progress } });
      },
    }, pagePipe, audioPagePipe);
    // blob URLs can only be created outside service workers, so the worker
    // creates them and the SW hands them to chrome.downloads.
    const outputs = [];
    for (const out of output) {
      const [dir, name] = out.opfsPath.split("/");
      const file = await opfs.openFile(dir ?? "", name ?? out.filename);
      const blobUrl = URL.createObjectURL(file);
      outputs.push({ ...out, blobUrl });
    }
    blobUrls.set(jobId, outputs.map((o) => o.blobUrl));
    post({
      type: "engine:result",
      payload: { jobId, outputs },
    });
  } catch (err) {
    if (isAbort(err)) {
      // Cancelation is reported by the SW itself (job.status = canceled).
      return;
    }
    post({
      type: "engine:error",
      payload: {
        jobId,
        message: err instanceof Error ? `${err.message}\n${err.stack ?? ""}` : String(err),
      },
    });
  } finally {
    controllers.delete(jobId);
    pagePipes.delete(jobId);
    pagePipes.delete(audioStreamKey(jobId));
  }
}

function post(message: OffscreenToSw): void {
  self.postMessage(message);
}
