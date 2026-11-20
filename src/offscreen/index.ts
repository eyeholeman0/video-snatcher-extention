/**
 * Offscreen document: exists solely to host the engine Worker (MV3
 * service workers cannot spawn workers). Relays messages between the
 * service worker (chrome.runtime) and the worker (postMessage).
 */

import type { OffscreenToSw, SwToOffscreen } from "../shared/messages.ts";

/** Shown to the user when the engine is beyond recovering. */
const DEAD_ENGINE = "engine worker unavailable (it kept crashing) — reload the extension";

/** Consecutive crash/restart cycles with no worker message in between. */
let crashes = 0;
/** Null once the engine has been given up on; see the error handler. */
let worker: Worker | null = spawnWorker();

/** Start the engine worker and wire its message/error handlers. */
function spawnWorker(): Worker {
  const w = new Worker(chrome.runtime.getURL("engine/worker.js"), { type: "module" });

  // worker → SW. Note: offscreen documents only have chrome.runtime — no
  // chrome.storage — so debug breadcrumbs ride along to the SW as messages.
  w.addEventListener("message", (event: MessageEvent<OffscreenToSw>) => {
    crashes = 0;
    void chrome.runtime.sendMessage(event.data).catch(() => undefined);
  });

  w.addEventListener("error", (event) => {
    // An empty job id means "the worker died": the SW fails the jobs it was
    // running (DownloadManager.handleEngineMessage). A fresh worker keeps
    // later jobs working instead of leaving the queue stalled for good.
    void chrome.runtime
      .sendMessage({
        type: "engine:error",
        payload: { jobId: "", message: `worker crashed: ${event.message}` },
      } satisfies OffscreenToSw)
      .catch(() => undefined);
    w.terminate();
    // A worker that dies before it can report anything (bad build, missing
    // wasm) must not be respawned in a tight loop. After a few tries give up
    // and fail jobs fast (see replyToDeadEngine) instead of accepting work
    // for a worker that will never answer.
    if (crashes++ < 3) worker = spawnWorker();
    else worker = null;
  });

  return w;
}

/**
 * The engine is gone: report the failure against the job that was just
 * handed to us, so it errors immediately instead of waiting forever for a
 * worker that no longer exists.
 */
function replyToDeadEngine(message: SwToOffscreen): void {
  if (message.type === "engine:run") {
    void chrome.runtime
      .sendMessage({
        type: "engine:error",
        payload: { jobId: message.payload.job.id, message: DEAD_ENGINE },
      } satisfies OffscreenToSw)
      .catch(() => undefined);
  } else if (message.type === "engine:preview") {
    void chrome.runtime
      .sendMessage({
        type: "engine:previewError",
        payload: {
          previewId: message.payload.request.previewId,
          mediaId: message.payload.request.mediaId,
          message: DEAD_ENGINE,
        },
      } satisfies OffscreenToSw)
      .catch(() => undefined);
  }
  // abort/cleanup/releasePreview need no reply: the SW cleans up locally.
}

// SW → worker. A ping is answered synchronously so the service worker can
// confirm this listener is attached before sending real work (the classic
// offscreen-document startup race).
chrome.runtime.onMessage.addListener(
  (message: SwToOffscreen, _sender, sendResponse: (r: unknown) => void) => {
    if (message.type === "engine:ping") {
      sendResponse({ type: "engine:pong", payload: {} } satisfies OffscreenToSw);
      return;
    }
    if (!worker) {
      replyToDeadEngine(message);
      return;
    }
    if (
      message.type === "engine:run" ||
      message.type === "engine:abort" ||
      message.type === "engine:cleanup" ||
      message.type === "engine:preview" ||
      message.type === "engine:releasePreview"
    ) {
      worker.postMessage(message);
    }
  },
);
