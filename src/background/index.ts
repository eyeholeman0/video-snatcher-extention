/**
 * Service worker entry point: wires detection, routing, downloads, badge,
 * context menu, and keyboard commands together.
 */

import { pickPreferredVariant } from "../shared/quality.ts";
import { downloader } from "./downloader.ts";
import { broadcastState, startRouter } from "./router.ts";
import { registry } from "./registry.ts";
import { settings } from "./settings.ts";
import { startSniffer } from "./sniffer.ts";

async function main(): Promise<void> {
  await registry.load();
  await downloader.init();

  startSniffer();
  startRouter();

  // Badge: number of media detected on the active tab.
  registry.onChange(() => void updateBadge());
  downloader.onChange(() => void broadcastState());
  chrome.tabs.onActivated.addListener(() => void updateBadge());
  chrome.tabs.onRemoved.addListener((tabId) => {
    void registry.clearTab(tabId);
  });

  chrome.runtime.onInstalled.addListener(setupContextMenus);
  chrome.contextMenus.onClicked.addListener((info, tab) => {
    if (tab?.id === undefined) return;
    const audioOnly = info.menuItemId === "vs-download-audio";
    void downloadFirstMedia(tab.id, audioOnly);
  });
  chrome.commands.onCommand.addListener((command) => {
    if (command !== "download-first") return;
    void (async () => {
      const [tab] = await chrome.tabs.query({ active: true, lastFocusedWindow: true });
      if (tab?.id !== undefined) await downloadFirstMedia(tab.id, false);
    })();
  });

  await updateBadge();
}

function setupContextMenus(): void {
  chrome.contextMenus.removeAll(() => {
    chrome.contextMenus.create({
      id: "vs-download-video",
      title: "Download video (Video Snatcher)",
      contexts: ["page", "video", "link"],
    });
    chrome.contextMenus.create({
      id: "vs-download-audio",
      title: "Download audio (Video Snatcher)",
      contexts: ["page", "video", "link"],
    });
  });
}

/** Download the highest-priority media of a tab (menu/shortcut entry). */
async function downloadFirstMedia(tabId: number, audioOnly: boolean): Promise<void> {
  const media = (await registry.forTab(tabId))[0];
  if (!media) return;
  const s = await settings.get();
  const variant = pickPreferredVariant(media, s.preferredQuality);
  if (!variant) return;
  await downloader.startJob(
    media.id,
    variant.id,
    {
      audioOnly,
      subtitleIds: audioOnly ? [] : media.subtitles.map((sub) => sub.id),
    },
    media.tabId,
    media.pageUrl,
  );
}

async function updateBadge(): Promise<void> {
  try {
    const [tab] = await chrome.tabs.query({ active: true, lastFocusedWindow: true });
    const count = tab?.id !== undefined ? (await registry.forTab(tab.id)).length : 0;
    await chrome.action.setBadgeText({ text: count > 0 ? String(count) : "" });
    await chrome.action.setBadgeBackgroundColor({ color: "#2b6cb0" });
  } catch {
    /* action API unavailable during shutdown */
  }
}

void main();
