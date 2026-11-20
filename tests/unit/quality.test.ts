import { test } from "node:test";
import assert from "node:assert/strict";
import { pickPreferredVariant } from "../../src/shared/quality.ts";
import type { MediaRecord, MediaVariant } from "../../src/shared/types.ts";

function variant(id: string, height?: number, bandwidth?: number): MediaVariant {
  return { id, label: id, kind: "muxed", url: `https://x/${id}.ts`, height, bandwidth };
}

function media(variants: MediaVariant[]): MediaRecord {
  return {
    id: "m",
    kind: "hls",
    masterUrl: "https://x/master.m3u8",
    tabId: 1,
    pageUrl: "https://x/",
    title: "t",
    variants,
    subtitles: [],
    hasDrm: false,
    detectedAt: 0,
  };
}

test("highest picks the tallest variant", () => {
  const m = media([variant("a", 480), variant("b", 1080), variant("c", 720)]);
  assert.equal(pickPreferredVariant(m, "highest")?.id, "b");
});

test("bounded qualities pick the best fit at or below the target", () => {
  const m = media([variant("a", 480), variant("b", 1080), variant("c", 720)]);
  assert.equal(pickPreferredVariant(m, "720p")?.id, "c");
  assert.equal(pickPreferredVariant(m, "480p")?.id, "a");
});

test("falls back to the smallest variant when all exceed the target", () => {
  const m = media([variant("a", 1080), variant("b", 2160)]);
  assert.equal(pickPreferredVariant(m, "480p")?.id, "a");
});

test("breaks height ties by bandwidth", () => {
  const m = media([variant("low", 720, 1000), variant("high", 720, 5000)]);
  assert.equal(pickPreferredVariant(m, "highest")?.id, "high");
});

test("returns undefined for empty variant lists", () => {
  assert.equal(pickPreferredVariant(media([]), "highest"), undefined);
});

test("audio renditions are only picked when nothing else exists", () => {
  const audio = (id: string, bandwidth?: number): MediaVariant => ({
    id,
    label: id,
    kind: "audio",
    url: `https://x/${id}.aac`,
    bandwidth,
  });
  // DASH with a separate audio track: a bounded quality must fall back to
  // the smallest VIDEO variant, never to a height-less audio rendition.
  const split = media([variant("v1080", 1080), audio("a-hi", 256), audio("a-lo", 64)]);
  assert.equal(pickPreferredVariant(split, "720p")?.id, "v1080");
  assert.equal(pickPreferredVariant(split, "highest")?.id, "v1080");

  // Audio-only media still resolves.
  const audioOnly = media([audio("a-hi", 256), audio("a-lo", 64)]);
  assert.equal(pickPreferredVariant(audioOnly, "highest")?.id, "a-hi");
});
