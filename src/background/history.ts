/**
 * Download history: chrome.storage.local, pruned by age and by
 * settings.historyDays (0 disables recording entirely).
 */

import type { HistoryEntry } from "../shared/types.ts";
import { settings } from "./settings.ts";

const STORAGE_KEY = "history";
const MAX_ENTRIES = 2000;

export class HistoryStore {
  async all(): Promise<HistoryEntry[]> {
    const data = await chrome.storage.local.get(STORAGE_KEY);
    const entries = (data[STORAGE_KEY] ?? []) as HistoryEntry[];
    return entries.sort((a, b) => b.downloadedAt - a.downloadedAt);
  }

  async add(entry: HistoryEntry): Promise<void> {
    const s = await settings.get();
    if (!s.historyEnabled || s.historyDays <= 0) return;

    const entries = await this.all();
    entries.push(entry);
    const cutoff = Date.now() - s.historyDays * 24 * 60 * 60 * 1000;
    const kept = entries
      .filter((e) => e.downloadedAt >= cutoff)
      .sort((a, b) => b.downloadedAt - a.downloadedAt)
      .slice(0, MAX_ENTRIES);
    await chrome.storage.local.set({ [STORAGE_KEY]: kept });
  }

  async clear(): Promise<void> {
    await chrome.storage.local.set({ [STORAGE_KEY]: [] });
  }

  async remove(entryId: string): Promise<void> {
    const entries = await this.all();
    await chrome.storage.local.set({
      [STORAGE_KEY]: entries.filter((e) => e.id !== entryId),
    });
  }
}

export const history = new HistoryStore();
