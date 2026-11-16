/**
 * Settings store: chrome.storage.local, one key, defaults merged on read.
 */

import { DEFAULT_SETTINGS, type Settings } from "../shared/types.ts";

const STORAGE_KEY = "settings";

export class SettingsStore {
  #cache: Settings | null = null;
  #listeners = new Set<(settings: Settings) => void>();

  onChange(listener: (settings: Settings) => void): () => void {
    this.#listeners.add(listener);
    return () => this.#listeners.delete(listener);
  }

  async get(): Promise<Settings> {
    if (this.#cache) return this.#cache;
    const data = await chrome.storage.local.get(STORAGE_KEY);
    const stored = (data[STORAGE_KEY] ?? {}) as Partial<Settings>;
    this.#cache = { ...DEFAULT_SETTINGS, ...stored };
    return this.#cache;
  }

  async update(patch: Partial<Settings>): Promise<Settings> {
    const current = await this.get();
    const next: Settings = { ...current, ...patch };
    this.#cache = next;
    await chrome.storage.local.set({ [STORAGE_KEY]: next });
    for (const listener of this.#listeners) listener(next);
    return next;
  }
}

export const settings = new SettingsStore();
