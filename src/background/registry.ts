/**
 * MediaRegistry: detected media per tab.
 *
 * Source of truth lives in chrome.storage.session so the MV3 service
 * worker can be killed and restarted without losing detections. The
 * in-memory Map is just a warm cache; every mutation persists.
 */

import type { MediaRecord } from "../shared/types.ts";
import { logDetection } from "./log.ts";

const STORAGE_KEY = "media_registry";
/** Real pages accumulate ad/GIF noise — keep the list short and current. */
const MAX_PER_TAB = 12;
/** Entries not re-seen within this are dropped (unless part of an active job). */
const ENTRY_TTL_MS = 30 * 60 * 1000;

export class MediaRegistry {
  #tabs = new Map<number, Map<string, MediaRecord>>();
  /** Shared load promise: concurrent callers must not clobber each other. */
  #loadPromise: Promise<void> | null = null;
  /** Media referenced by active download jobs — never evicted. */
  // shortcut: one job per media id — a second job for the same media is not
  // refcounted, so the first to finish re-enables eviction. Upgrade to a
  // counter if same-media parallel jobs become common.
  #protected = new Set<string>();
  /**
   * Per-tab detection session counter, bumped on every top-level navigation.
   * Detection is async (manifest fetch + metadata grab can take seconds), so
   * a sniff started on page A may complete after the tab moved to page B —
   * callers capture the generation at sniff time and add() refuses stale ones.
   */
  #generation = new Map<number, number>();
  /** Listeners notified after every mutation (for badge + UI updates). */
  #listeners = new Set<(tabId: number) => void>();

  /** Current detection-session generation for a tab (capture at sniff time). */
  generation(tabId: number): number {
    return this.#generation.get(tabId) ?? 0;
  }

  /** Start a new detection session for a tab (top-level navigation). */
  beginSession(tabId: number): void {
    this.#generation.set(tabId, this.generation(tabId) + 1);
  }

  load(): Promise<void> {
    if (!this.#loadPromise) {
      const load = (async () => {
        const data = await chrome.storage.session.get(STORAGE_KEY);
        const raw = data[STORAGE_KEY] as [number, MediaRecord[]][] | undefined;
        this.#tabs = new Map(
          (raw ?? []).map(([tabId, records]) => [tabId, new Map(records.map((r) => [r.id, r]))]),
        );
      })();
      // A rejected load must not poison every later call — retry next time.
      this.#loadPromise = load.catch((err) => {
        this.#loadPromise = null;
        throw err;
      });
    }
    return this.#loadPromise;
  }

  onChange(listener: (tabId: number) => void): () => void {
    this.#listeners.add(listener);
    return () => this.#listeners.delete(listener);
  }

  /** Mark media as part of an active job (never evicted). */
  protect(mediaId: string): void {
    this.#protected.add(mediaId);
  }

  unprotect(mediaId: string): void {
    this.#protected.delete(mediaId);
  }

  /**
   * Insert or refresh a record. Returns true when newly added.
   * `generation` is the tab's detection-session counter captured at sniff
   * time; the record is dropped when the tab navigated in the meantime.
   */
  async add(record: MediaRecord, generation?: number): Promise<boolean> {
    await this.load();
    if (generation !== undefined && generation !== this.generation(record.tabId)) return false;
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
      // Freshness: a playing video is re-seen by the sniffer, one-shot ad
      // clips are not — eviction must prefer the stale noise.
      lastSeenAt: Date.now(),
    });
    this.#prune(tab);
    await this.#persist();
    this.#emit(record.tabId);
    return isNew;
  }

  /** Drop a tab's entries except the given ids (e.g. active downloads). */
  async keepOnly(tabId: number, keepIds: Set<string>): Promise<void> {
    await this.load();
    const tab = this.#tabs.get(tabId);
    if (!tab) return;
    let changed = false;
    for (const id of [...tab.keys()]) {
      if (!keepIds.has(id)) {
        tab.delete(id);
        changed = true;
      }
    }
    if (changed) {
      await this.#persist();
      this.#emit(tabId);
    }
  }

  /** TTL + cap eviction, skipping media referenced by active jobs. */
  #prune(tab: Map<string, MediaRecord>): void {
    const now = Date.now();
    // Freshness = last-seen (records persisted before v1.1.1 have only detectedAt).
    const seen = (r: MediaRecord) => r.lastSeenAt ?? r.detectedAt;
    for (const [id, rec] of tab) {
      if (this.#protected.has(id)) continue;
      if (now - seen(rec) > ENTRY_TTL_MS) {
        tab.delete(id);
        logDetection("registry:expired", { id, title: rec.title });
      }
    }
    while (tab.size > MAX_PER_TAB) {
      const victim = [...tab.values()]
        .filter((r) => !this.#protected.has(r.id))
        .sort((a, b) => seen(a) - seen(b))[0];
      if (!victim) break;
      tab.delete(victim.id);
      logDetection("registry:evicted", {
        id: victim.id,
        title: victim.title,
        maxPerTab: MAX_PER_TAB,
      });
    }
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

  /**
   * Every record across all tabs, newest first. UI state broadcasts carry
   * the full set (each record has its tabId) so every popup can pick its
   * own tab's rows — broadcasts must not guess which tab a popup shows.
   */
  async all(): Promise<MediaRecord[]> {
    await this.load();
    return [...this.#tabs.values()]
      .flatMap((tab) => [...tab.values()])
      .sort((a, b) => b.detectedAt - a.detectedAt);
  }

  async remove(tabId: number, mediaId: string): Promise<void> {
    await this.load();
    // A running/queued job still needs its record to resolve the source.
    if (this.#protected.has(mediaId)) return;
    const tab = this.#tabs.get(tabId);
    if (tab?.delete(mediaId)) {
      await this.#persist();
      this.#emit(tabId);
    }
  }

  async clearTab(tabId: number): Promise<void> {
    await this.load();
    this.#generation.delete(tabId);
    const tab = this.#tabs.get(tabId);
    if (!tab) return;
    // A job outlives its tab: a queued download still needs its record to
    // resolve the source when its turn comes, so only unprotected rows go.
    for (const id of [...tab.keys()]) {
      if (!this.#protected.has(id)) tab.delete(id);
    }
    if (tab.size === 0) this.#tabs.delete(tabId);
    await this.#persist();
    this.#emit(tabId);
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
