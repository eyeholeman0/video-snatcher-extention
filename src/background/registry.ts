/**
 * MediaRegistry: detected media per tab.
 *
 * Source of truth lives in chrome.storage.session so the MV3 service
 * worker can be killed and restarted without losing detections. The
 * in-memory Map is just a warm cache; every mutation persists.
 */

import type { MediaRecord } from "../shared/types.ts";

const STORAGE_KEY = "media_registry";
const MAX_PER_TAB = 50;

export class MediaRegistry {
  #tabs = new Map<number, Map<string, MediaRecord>>();
  #loaded = false;
  /** Listeners notified after every mutation (for badge + UI updates). */
  #listeners = new Set<(tabId: number) => void>();

  async load(): Promise<void> {
    if (this.#loaded) return;
    const data = await chrome.storage.session.get(STORAGE_KEY);
    const raw = data[STORAGE_KEY] as [number, MediaRecord[]][] | undefined;
    this.#tabs = new Map(
      (raw ?? []).map(([tabId, records]) => [tabId, new Map(records.map((r) => [r.id, r]))]),
    );
    this.#loaded = true;
  }

  onChange(listener: (tabId: number) => void): () => void {
    this.#listeners.add(listener);
    return () => this.#listeners.delete(listener);
  }

  /** Insert or refresh a record. Returns true when newly added. */
  async add(record: MediaRecord): Promise<boolean> {
    await this.load();
    let tab = this.#tabs.get(record.tabId);
    if (!tab) {
      tab = new Map();
      this.#tabs.set(record.tabId, tab);
    }
    const isNew = !tab.has(record.id);
    const existing = tab.get(record.id);
    tab.set(record.id, {
      ...record,
      // Keep the earliest detection + first non-empty title.
      detectedAt: existing?.detectedAt ?? record.detectedAt,
      title: existing?.title || record.title,
    });
    if (tab.size > MAX_PER_TAB) {
      const oldest = [...tab.values()].sort((a, b) => a.detectedAt - b.detectedAt)[0];
      if (oldest) tab.delete(oldest.id);
    }
    await this.#persist();
    this.#emit(record.tabId);
    return isNew;
  }

  async get(tabId: number, mediaId: string): Promise<MediaRecord | undefined> {
    await this.load();
    return this.#tabs.get(tabId)?.get(mediaId);
  }

  /** Find a record across all tabs (downloads may outlive tab switches). */
  async findAnywhere(mediaId: string): Promise<MediaRecord | undefined> {
    await this.load();
    for (const tab of this.#tabs.values()) {
      const rec = tab.get(mediaId);
      if (rec) return rec;
    }
    return undefined;
  }

  async forTab(tabId: number): Promise<MediaRecord[]> {
    await this.load();
    const tab = this.#tabs.get(tabId);
    if (!tab) return [];
    return [...tab.values()].sort((a, b) => b.detectedAt - a.detectedAt);
  }

  async remove(tabId: number, mediaId: string): Promise<void> {
    await this.load();
    const tab = this.#tabs.get(tabId);
    if (tab?.delete(mediaId)) {
      await this.#persist();
      this.#emit(tabId);
    }
  }

  async clearTab(tabId: number): Promise<void> {
    await this.load();
    if (this.#tabs.delete(tabId)) {
      await this.#persist();
      this.#emit(tabId);
    }
  }

  /** Remove records whose tab no longer exists (call on startup & tab close). */
  async pruneClosedTabs(liveTabIds: Set<number>): Promise<void> {
    await this.load();
    let changed = false;
    for (const tabId of [...this.#tabs.keys()]) {
      if (!liveTabIds.has(tabId)) {
        this.#tabs.delete(tabId);
        changed = true;
      }
    }
    if (changed) {
      await this.#persist();
      for (const tabId of liveTabIds) this.#emit(tabId);
    }
  }

  async #persist(): Promise<void> {
    const raw: [number, MediaRecord[]][] = [...this.#tabs.entries()].map(([tabId, tab]) => [
      tabId,
      [...tab.values()],
    ]);
    await chrome.storage.session.set({ [STORAGE_KEY]: raw });
  }

  #emit(tabId: number): void {
    for (const listener of this.#listeners) listener(tabId);
  }
}

export const registry = new MediaRegistry();
