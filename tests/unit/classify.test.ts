import { test } from "node:test";
import assert from "node:assert/strict";
import { classify, classifyWithReason } from "../../src/background/sniffer.ts";
import { contentRangeTotal } from "../../src/shared/util.ts";

test("classifyWithReason explains its verdicts (detection log)", () => {
  const tiny = classifyWithReason("https://x/thumb.mp4", "video/mp4", "xmlhttprequest", 20_000);
  assert.equal(tiny.kind, null);
  assert.match(tiny.reason, /size gate/);

  // A URL the browser itself plays is accepted even with no URL/mime hints.
  const played = classifyWithReason(
    "https://x/token?x=1",
    "application/octet-stream",
    "media",
    0,
  );
  assert.equal(played.kind, "progressive");
  assert.match(played.reason, /progressive/);

  const seg = classifyWithReason("https://x/hls/seg001.ts", "video/mp2t", "xmlhttprequest", 300_000);
  assert.equal(seg.kind, null);
  assert.match(seg.reason, /segment/);
});

test("classifies HLS by content-type and by URL", () => {
  assert.equal(classify("https://x/a.bin", "application/vnd.apple.mpegurl", "xmlhttprequest", 0), "hls");
  assert.equal(classify("https://x/master.m3u8", undefined, "xmlhttprequest", 0), "hls");
  assert.equal(classify("https://x/play.m3u8?token=1", "text/plain", "xmlhttprequest", 0), "hls");
});

test("classifies HLS behind player-API URLs (no extension, generic type)", () => {
  // Real players hide manifests: only the URL hints identify them.
  assert.equal(classify("https://x/api/hls?id=42&format=m3u8", "application/octet-stream", "xmlhttprequest", 0), "hls");
  assert.equal(classify("https://x/api/playlist/master/?fmt=m3u8", "text/plain", "xmlhttprequest", 0), "hls");
  assert.equal(classify("https://x/hls/stream?tok=1", "application/octet-stream", "other", 0), "hls");
});

test("classifies DASH by content-type and by URL", () => {
  assert.equal(classify("https://x/a.bin", "application/dash+xml", "xmlhttprequest", 0), "dash");
  assert.equal(classify("https://x/manifest.mpd", undefined, "xmlhttprequest", 0), "dash");
  assert.equal(classify("https://x/api/dash?id=7&format=mpd", "application/octet-stream", "xmlhttprequest", 0), "dash");
});

test("content-type beats URL hints, and media files never trip them", () => {
  // A .m3u8 URL actually serving DASH stays DASH…
  assert.equal(classify("https://x/hls/manifest.m3u8", "application/dash+xml", "xmlhttprequest", 0), "dash");
  // …and /hls/-path CDN segments/progressive files are not playlists.
  assert.equal(classify("https://x/hls/seg001.ts", "video/mp2t", "xmlhttprequest", 300_000), null);
  assert.equal(classify("https://x/hls-video.mp4", "video/mp4", "xmlhttprequest", 5_000_000), "progressive");
});

test("classifies progressive media", () => {
  assert.equal(classify("https://x/v.mp4", "video/mp4", "xmlhttprequest", 5_000_000), "progressive");
  assert.equal(classify("https://x/v.webm", "video/webm", "media", 0), "progressive");
  assert.equal(classify("https://x/song.mp3", "audio/mpeg", "xmlhttprequest", 9_000_000), "progressive");
});

test("rejects tiny files (ad pixels, GIF-like previews)", () => {
  assert.equal(classify("https://x/thumb.mp4", "video/mp4", "xmlhttprequest", 20_000), null);
  assert.equal(classify("https://x/clip.mp4", "video/mp4", "media", 20_000), null);
  assert.equal(classify("https://x/pixel.mp4", "video/mp4", "media", 512), null);
});

test("rejects GIFs and image assets", () => {
  assert.equal(classify("https://x/ad.gif", "image/gif", "image", 5_000_000), null);
  assert.equal(classify("https://x/banner.gif", "video/gif", "media", 5_000_000), null);
  assert.equal(classify("https://x/sticker.gifv", "video/mp4", "media", 5_000_000), null);
  assert.equal(classify("https://x/pic.jpg", "image/jpeg", "image", 5_000_000), null);
});

test("rejects segment sub-resources and non-media", () => {
  assert.equal(classify("https://x/seg1.ts", "video/mp2t", "xmlhttprequest", 300_000), null);
  assert.equal(classify("https://x/seg1.m4s", undefined, "xmlhttprequest", 300_000), null);
  assert.equal(classify("https://x/img.png", "image/png", "other", 5_000_000), null);
});

test("unknown-length streams only pass when the browser plays them", () => {
  assert.equal(classify("https://x/stream", "video/mp4", "media", 0), "progressive");
  assert.equal(classify("https://x/stream", "video/mp4", "xmlhttprequest", 0), null);
});

test("classifies progressive behind file-host player URLs (no extension, generic type)", () => {
  // The only media hint lives in the query — exactly how embed hosts hide files.
  assert.equal(classify("https://x/get_video?mime=video/mp4&token=1", "application/octet-stream", "xmlhttprequest", 5_000_000), "progressive");
  assert.equal(classify("https://x/api/stream?id=42&format=mp4", "text/plain", "xmlhttprequest", 5_000_000), "progressive");
  assert.equal(classify("https://x/player?src=https%3A%2F%2Fc.d%2Fe.webm&x=1", "application/octet-stream", "other", 5_000_000), "progressive");
  // …but the size gate still eats previews and API JSON stays out.
  assert.equal(classify("https://x/get_video?mime=video/mp4", "application/octet-stream", "xmlhttprequest", 20_000), null);
  assert.equal(classify("https://x/api/video?id=1", "application/json", "xmlhttprequest", 5_000_000), null);
});

test("contentRangeTotal reads the file size from 206 range responses", () => {
  assert.equal(contentRangeTotal("bytes 0-1023/52428800"), 52428800);
  assert.equal(contentRangeTotal("bytes 52428800-52428899/52428900"), 52428900);
  assert.equal(contentRangeTotal("bytes 0-1023/*"), undefined);
  assert.equal(contentRangeTotal(undefined), undefined);
  assert.equal(contentRangeTotal("bytes */52428800"), 52428800);
});

test("windowed (ranged) large bodies are media even with opaque URLs", () => {
  // MSE feeders: extension-less URL, generic type, no hint — only the
  // Content-Range windowing gives them away.
  assert.equal(classify("https://x/api/blobstream?id=9", "application/octet-stream", "xmlhttprequest", 5_000_000, true), "progressive");
  // …but the size gate and non-ranged responses still hold the line.
  assert.equal(classify("https://x/api/blobstream?id=9", "application/octet-stream", "xmlhttprequest", 200_000, true), null);
  assert.equal(classify("https://x/api/blobstream?id=9", "application/octet-stream", "xmlhttprequest", 5_000_000), null);
  // Segment sub-resources stay invisible (tracked via the manifest).
  assert.equal(classify("https://x/hls/seg001.ts", "video/mp2t", "xmlhttprequest", 5_000_000, true), null);
});
