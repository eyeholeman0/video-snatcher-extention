/**
 * Download history: chrome.storage.local, pruned by age and by
 * settings.historyDays (0 disables recording entirely).
 */

import type { HistoryEntry } from "../shared/types.ts";
import { settings } from "./settings.ts";

const STORAGE_KEY = "history";
const MAX_ENTRIES = 2000;

export class HistoryStore {
  /**
   * Serializes the read-modify-write cycles: two downloads finishing at the
   * same instant would otherwise both read the same list and one write would
   * silently drop the other's entry.
   */
  #queue: Promise<void> = Promise.resolve();

  async all(): Promise<HistoryEntry[]> {
    const data = await chrome.storage.local.get(STORAGE_KEY);
    const entries = (data[STORAGE_KEY] ?? []) as HistoryEntry[];
    return entries.sort((a, b) => b.downloadedAt - a.downloadedAt);
  }

  async add(entry: HistoryEntry): Promise<void> {
    return this.#enqueue(async () => {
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
    });
  }

  async clear(): Promise<void> {
    return this.#enqueue(() => chrome.storage.local.set({ [STORAGE_KEY]: [] }));
  }

  async remove(entryId: string): Promise<void> {
    return this.#enqueue(async () => {
      const entries = await this.all();
      await chrome.storage.local.set({
        [STORAGE_KEY]: entries.filter((e) => e.id !== entryId),
      });
    });
  }

  #enqueue(work: () => Promise<void>): Promise<void> {
    const run = this.#queue.then(work);
    this.#queue = run.catch(() => undefined);
    return run;
  }
}

export const history = new HistoryStore();
