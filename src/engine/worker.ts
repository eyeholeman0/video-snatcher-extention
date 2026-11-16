/**
 * Engine worker entry point: message loop over postMessage.
 * Hosted by the offscreen document (MV3 service workers cannot spawn
 * workers). Messages use the shared Envelope shape from shared/messages.ts.
 */

import type { EngineProgress, OffscreenToSw, SwToOffscreen } from "../shared/messages.ts";
import * as opfs from "../shared/opfs.ts";
import { isAbort } from "./fetcher.ts";
import { runDownload } from "./run.ts";

const controllers = new Map<string, AbortController>();
/** jobId → blob URLs we created (only we can revoke them). */
const blobUrls = new Map<string, string[]>();

self.addEventListener("message", (event: MessageEvent<SwToOffscreen>) => {
  const message = event.data;
  switch (message.type) {
    case "engine:run": {
      const { job, source } = message.payload;
      const controller = new AbortController();
      controllers.set(job.id, controller);
      void run(job.id, source, controller.signal);
      break;
    }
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
    case "engine:ping":
      post({ type: "engine:pong", payload: {} });
      break;
  }
});

async function run(
  jobId: string,
  source: Parameters<typeof runDownload>[1],
  signal: AbortSignal,
): Promise<void> {
  let lastReport = 0;
  try {
    const output = await runDownload(jobId, source, signal, {
      onProgress: (fraction, bytesDone, bytesTotal) => {
        const now = Date.now();
        // Throttle UI updates; always send the terminal 100%.
        if (fraction < 1 && now - lastReport < 400) return;
        lastReport = now;
        const progress: EngineProgress = {
          status: fraction >= 1 ? "finalizing" : "downloading",
          fraction,
          bytesDone,
          bytesTotal,
        };
        post({ type: "engine:progress", payload: { jobId, progress } });
      },
    });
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
  }
}

function post(message: OffscreenToSw): void {
  self.postMessage(message);
}
