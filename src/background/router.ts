/**
 * Runtime message router: single chrome.runtime.onMessage listener that
 * dispatches typed UI↔SW and offscreen→SW messages, and broadcasts state
 * snapshots to any open popup.
 */

import type { SwToUi, UiToSw, OffscreenToSw } from "../shared/messages.ts";
import type { DownloadJob, MediaRecord, UiState } from "../shared/types.ts";
import { downloader } from "./downloader.ts";
import { history } from "./history.ts";
import { registry } from "./registry.ts";
import { settings } from "./settings.ts";

type UiMessage = UiToSw | OffscreenToSw;

export function startRouter(): void {
  chrome.runtime.onMessage.addListener((message: UiMessage, _sender, sendResponse) => {
    void dispatch(message)
      .then(sendResponse)
      .catch((err) => {
        console.error("[video-snatcher] message failed", message?.type, err);
        sendResponse({ type: "sw:error", payload: { message: String(err) } } satisfies SwToUi);
      });
    return true; // async response
  });
}

async function dispatch(message: UiMessage): Promise<SwToUi | void> {
  switch (message.type) {
    // ── UI → SW ──────────────────────────────────────────────────────
    case "ui:getState":
      return { type: "sw:state", payload: await buildUiState(message.payload.tabId) };
    case "ui:download": {
      const { mediaId, variantId, options } = message.payload;
      const media = await registry.findAnywhere(mediaId);
      if (!media) throw new Error("media not found");
      await downloader.startJob(
        mediaId,
        variantId,
        options,
        media.tabId,
        media.pageUrl,
      );
      return;
    }
    case "ui:cancelJob":
      await downloader.cancelJob(message.payload.jobId);
      return;
    case "ui:dismissMedia": {
      const media = await registry.findAnywhere(message.payload.mediaId);
      if (media) await registry.remove(media.tabId, media.id);
      return;
    }
    case "ui:updateSettings":
      await settings.update(message.payload);
      await broadcastState();
      return;
    case "ui:setDefaultAction": {
      const s = await settings.get();
      await settings.update({
        defaultActionPerHost: {
          ...s.defaultActionPerHost,
          [message.payload.host]: message.payload.action,
        },
      });
      return;
    }
    case "ui:getHistory":
      return { type: "sw:history", payload: { entries: await history.all() } };
    case "ui:clearHistory":
      await history.clear();
      return { type: "sw:history", payload: { entries: await history.all() } };
    case "ui:deleteFile": {
      await history.remove(message.payload.entryId);
      return { type: "sw:history", payload: { entries: await history.all() } };
    }

    // ── offscreen engine → SW ────────────────────────────────────────
    case "engine:progress":
    case "engine:result":
    case "engine:error":
    case "engine:pong":
      await downloader.handleEngineMessage(message);
      await broadcastState();
      return;

    default:
      return;
  }
}

export async function buildUiState(tabId?: number): Promise<UiState> {
  let activeTabId = tabId ?? null;
  if (activeTabId === null) {
    const [tab] = await chrome.tabs.query({ active: true, lastFocusedWindow: true });
    activeTabId = tab?.id ?? null;
  }
  const media: MediaRecord[] = activeTabId !== null ? await registry.forTab(activeTabId) : [];
  const jobs: DownloadJob[] = downloader.jobs();
  return { activeTabId, media, jobs, settings: await settings.get() };
}

/** Push current state to any open popup; silently ignore when none. */
export async function broadcastState(): Promise<void> {
  try {
    const payload = await buildUiState();
    await chrome.runtime.sendMessage({ type: "sw:state", payload } satisfies SwToUi);
  } catch {
    /* no listeners (popup closed) */
  }
}
