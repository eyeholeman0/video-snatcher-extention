/**
 * Offscreen document: exists solely to host the engine Worker (MV3
 * service workers cannot spawn workers). Relays messages between the
 * service worker (chrome.runtime) and the worker (postMessage).
 */

import type { OffscreenToSw, SwToOffscreen } from "../shared/messages.ts";

/** Consecutive crash/restart cycles; reset whenever the worker reports in. */
let crashes = 0;
let worker = spawnWorker();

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
    // A worker that dies on startup (bad build, missing wasm) must not be
    // respawned in a tight loop.
    if (crashes++ < 3) worker = spawnWorker();
  });

  return w;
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
