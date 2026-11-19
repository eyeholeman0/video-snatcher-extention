/**
 * Offscreen document: exists solely to host the engine Worker (MV3
 * service workers cannot spawn workers). Relays messages between the
 * service worker (chrome.runtime) and the worker (postMessage).
 */

import type { OffscreenToSw, SwToOffscreen } from "../shared/messages.ts";

const worker = new Worker(chrome.runtime.getURL("engine/worker.js"), { type: "module" });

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

// worker → SW. Note: offscreen documents only have chrome.runtime — no
// chrome.storage — so debug breadcrumbs ride along to the SW as messages.
worker.addEventListener("message", (event: MessageEvent<OffscreenToSw>) => {
  void chrome.runtime.sendMessage(event.data).catch(() => undefined);
});

worker.addEventListener("error", (event) => {
  void chrome.runtime.sendMessage({
    type: "engine:error",
    payload: { jobId: "", message: `worker crashed: ${event.message}` },
  } satisfies OffscreenToSw);
});
