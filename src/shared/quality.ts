/**
 * Variant selection helpers (shared by the popup and keyboard/context-menu
 * actions).
 */

import type { MediaRecord, MediaVariant, Settings } from "./types.ts";

/** Pick the best variant for a quality preference ("highest" | "1080p" | …). */
export function pickPreferredVariant(
  media: MediaRecord,
  quality: Settings["preferredQuality"],
): MediaVariant | undefined {
  const sorted = [...media.variants].sort(
    (a, b) => (b.height ?? 0) - (a.height ?? 0) || (b.bandwidth ?? 0) - (a.bandwidth ?? 0),
  );
  if (quality === "highest") return sorted[0];
  const target = Number.parseInt(quality, 10);
  return sorted.find((v) => (v.height ?? 0) <= target) ?? sorted[sorted.length - 1];
}
