import { test } from "node:test";
import assert from "node:assert/strict";
import {
  deriveBasename,
  expandTemplate,
  outputExtension,
  sanitizeFilename,
} from "../../src/shared/filename.ts";
import type { MediaRecord } from "../../src/shared/types.ts";

function media(overrides: Partial<MediaRecord> = {}): MediaRecord {
  return {
    id: "media_x",
    kind: "progressive",
    masterUrl: "https://cdn.example.com/v.mp4",
    tabId: 1,
    pageUrl: "https://www.example.com/watch/123",
    title: "My Cool Video",
    variants: [],
    subtitles: [],
    hasDrm: false,
    detectedAt: Date.UTC(2026, 2, 15),
    ...overrides,
  };
}

test("sanitizeFilename strips illegal characters", () => {
  assert.equal(sanitizeFilename('a<b>:c"/d\\e|f?g*h'), "a_b__c__d_e_f_g_h");
});

test("sanitizeFilename handles empty, reserved names, trailing dots", () => {
  assert.equal(sanitizeFilename("   "), "video");
  assert.equal(sanitizeFilename("CON"), "CON_");
  assert.equal(sanitizeFilename("name."), "name");
});

test("sanitizeFilename caps length", () => {
  const long = "x".repeat(500);
  assert.equal(sanitizeFilename(long).length, 180);
});

test("expandTemplate substitutes placeholders", () => {
  assert.equal(expandTemplate("%title", media()), "My Cool Video");
  assert.equal(expandTemplate("%hostname-%title", media()), "example-My Cool Video");
  assert.equal(expandTemplate("%title [%date]", media()), "My Cool Video [2026-03-15]");
});

test("expandTemplate strips separators left by empty placeholders", () => {
  const noTitle = media({ title: "" });
  assert.equal(expandTemplate("%title-%hostname", noTitle), "example");
  const noHost = media({ pageUrl: "not a url" });
  assert.equal(expandTemplate("%hostname-%title", noHost), "My Cool Video");
});

test("deriveBasename sanitizes the expansion", () => {
  assert.equal(deriveBasename("%title", media({ title: "a/b:c" })), "a_b_c");
});

test("outputExtension", () => {
  assert.equal(outputExtension("auto", "mp4", false), "mp4");
  assert.equal(outputExtension("auto", "webm", false), "mkv");
  assert.equal(outputExtension("mkv", "mp4", false), "mkv");
  assert.equal(outputExtension("auto", "mp4", true), "mp3");
});
