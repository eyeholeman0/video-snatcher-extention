import { test } from "node:test";
import assert from "node:assert/strict";
import { classify } from "../../src/background/sniffer.ts";

test("classifies HLS by content-type and by URL", () => {
  assert.equal(classify("https://x/a.bin", "application/vnd.apple.mpegurl", "xmlhttprequest", 0), "hls");
  assert.equal(classify("https://x/master.m3u8", undefined, "xmlhttprequest", 0), "hls");
  assert.equal(classify("https://x/play.m3u8?token=1", "text/plain", "xmlhttprequest", 0), "hls");
});

test("classifies DASH by content-type and by URL", () => {
  assert.equal(classify("https://x/a.bin", "application/dash+xml", "xmlhttprequest", 0), "dash");
  assert.equal(classify("https://x/manifest.mpd", undefined, "xmlhttprequest", 0), "dash");
});

test("classifies progressive media", () => {
  assert.equal(classify("https://x/v.mp4", "video/mp4", "xmlhttprequest", 5_000_000), "progressive");
  assert.equal(classify("https://x/v.webm", "video/webm", "media", 0), "progressive");
  assert.equal(classify("https://x/song.mp3", "audio/mpeg", "xmlhttprequest", 9_000_000), "progressive");
});

test("rejects tiny files unless played as media", () => {
  assert.equal(classify("https://x/thumb.mp4", "video/mp4", "xmlhttprequest", 20_000), null);
  assert.equal(classify("https://x/clip.mp4", "video/mp4", "media", 20_000), "progressive");
});

test("rejects segment sub-resources and non-media", () => {
  assert.equal(classify("https://x/seg1.ts", "video/mp2t", "xmlhttprequest", 300_000), null);
  assert.equal(classify("https://x/seg1.m4s", undefined, "xmlhttprequest", 300_000), null);
  assert.equal(classify("https://x/img.png", "image/png", "other", 5_000_000), null);
});

test("direct media element URLs pass even without content-length", () => {
  assert.equal(classify("https://x/stream", "video/mp4", "media", 0), "progressive");
});
