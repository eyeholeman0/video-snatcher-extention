/**
 * Variant selection helpers (shared by the popup and keyboard/context-menu
 * actions).
 */

import type { MediaRecord, MediaVariant, Settings } from "./types.ts";

/** Pick the best variant for a quality preference ("highest" | "1080p" | …). */
export function pickPreferredVariant(
  media: Pick<MediaRecord, "variants">,
  quality: Settings["preferredQuality"],
): MediaVariant | undefined {
  // Audio renditions carry no height, so they sort as 0 and would win a
  // "≤ 720p" pick or the smallest-variant fallback. Only fall back to them
  // when the media has no video variant at all (audio-only streams).
  const videos = media.variants.filter((v) => v.kind !== "audio");
  const pool = videos.length > 0 ? videos : media.variants;
  const sorted = [...pool].sort(
    (a, b) => (b.height ?? 0) - (a.height ?? 0) || (b.bandwidth ?? 0) - (a.bandwidth ?? 0),
  );
  if (quality === "highest") return sorted[0];
  const target = Number.parseInt(quality, 10);
  return sorted.find((v) => (v.height ?? 0) <= target) ?? sorted[sorted.length - 1];
}
