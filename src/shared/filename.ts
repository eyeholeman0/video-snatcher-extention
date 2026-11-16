/**
 * Filename derivation: sanitization + template expansion (smart naming).
 * Pure and unit-tested; used by the service worker when building jobs.
 */

import type { MediaRecord } from "./types.ts";

const ILLEGAL = /[<>:"/\\|?*\u0000-\u001f]/g;
const MAX_BASENAME = 180;

/**
 * Make a string safe as a filename component (no directories, no reserved
 * characters, no trailing dots/spaces, bounded length).
 */
export function sanitizeFilename(raw: string, fallback = "video"): string {
  let name = raw.normalize("NFC").replace(ILLEGAL, "_").trim();
  // Windows: avoid reserved device names and trailing dot/space.
  name = name.replace(/[. ]+$/g, "");
  if (/^(con|prn|aux|nul|com[1-9]|lpt[1-9])$/i.test(name)) name = `${name}_`;
  if (name.length > MAX_BASENAME) {
    name = name.slice(0, MAX_BASENAME).replace(/[. ]+$/g, "");
  }
  return name.length > 0 ? name : fallback;
}

/**
 * Expand a template like "%title" / "%hostname-%title" / "%title [%hostname]".
 *
 * Placeholders:
 *   %title     — media title
 *   %hostname  — second-level label of the media page's host (e.g. "vimeo")
 *   %date      — YYYY-MM-DD of detection
 *
 * A placeholder that expands to nothing is removed together with the
 * separator runs around it, so no dangling "-" / "_" / "()" / "[]" remain.
 */
export function expandTemplate(template: string, media: MediaRecord): string {
  const host = safeHostnameLabel(media.pageUrl);
  const date = new Date(media.detectedAt).toISOString().slice(0, 10);
  const values: Record<string, string> = {
    title: media.title.trim(),
    hostname: host,
    date,
  };

  // Tokenize into literal/placeholder alternating pieces.
  const pieces: { literal: boolean; text: string }[] = [];
  const re = /%(title|hostname|date)\b/g;
  let last = 0;
  for (const match of template.matchAll(re)) {
    if (match.index > last) pieces.push({ literal: true, text: template.slice(last, match.index) });
    pieces.push({ literal: false, text: values[match[1] ?? ""] ?? "" });
    last = match.index + match[0].length;
  }
  if (last < template.length) pieces.push({ literal: true, text: template.slice(last) });

  // Drop empty placeholders along with adjacent separator runs.
  for (let i = 0; i < pieces.length; i++) {
    const piece = pieces[i];
    if (!piece || piece.literal || piece.text !== "") continue;
    if (i > 0) {
      const prev = pieces[i - 1];
      if (prev?.literal) prev.text = prev.text.replace(SEP_RUN_END, "");
    }
    if (i + 1 < pieces.length) {
      const next = pieces[i + 1];
      if (next?.literal) next.text = next.text.replace(SEP_RUN_START, "");
    }
  }

  return pieces
    .map((p) => p.text)
    .join("")
    .trim();
}

const SEP_RUN_START = /^[ \-_.()[\]{}]+/;
const SEP_RUN_END = /[ \-_.()[\]{}]+$/;

/** Derive the final basename (no extension) for a media record. */
export function deriveBasename(template: string, media: MediaRecord): string {
  return sanitizeFilename(expandTemplate(template, media));
}

function safeHostnameLabel(pageUrl: string): string {
  try {
    const host = new URL(pageUrl).hostname;
    const parts = host.split(".").filter((p) => p && p !== "www");
    const label = (parts.length >= 2 ? parts[parts.length - 2] : parts[0]) ?? "";
    return label.trim();
  } catch {
    return "";
  }
}

/** Pick a file extension for the output of a job. */
export function outputExtension(
  container: "mp4" | "mkv" | "auto",
  sourceContainer: string | undefined,
  audioOnly: boolean,
): string {
  if (audioOnly) return "mp3";
  if (container === "mp4" || container === "mkv") return container;
  // auto: prefer mp4 unless the source is clearly webm/mkv.
  const s = (sourceContainer ?? "").toLowerCase();
  if (s === "webm" || s === "mkv") return "mkv";
  return "mp4";
}
