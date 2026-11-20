/// <reference types="node" />
/**
 * Unit tests for the HLS (M3U8) parser in src/shared/m3u8.ts.
 * Runs natively on Node 26 via type stripping: npm test.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  parseM3u8,
  type HlsMasterPlaylist,
  type HlsMediaPlaylist,
} from "../../src/shared/m3u8.ts";

const BASE = "https://example.com/hls/master.m3u8";

test("master playlist: variants with quoted CODECS and EXT-X-MEDIA renditions", () => {
  const text = [
    "#EXTM3U",
    '#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="aud",NAME="English",LANGUAGE="en",DEFAULT=YES,URI="audio/en.m3u8"',
    '#EXT-X-MEDIA:TYPE=SUBTITLES,GROUP-ID="sub",NAME="English",LANGUAGE="en",URI="subs/en.m3u8"',
    '#EXT-X-MEDIA:TYPE=CLOSED-CAPTIONS,GROUP-ID="cc",NAME="CC",INSTREAM-ID="CC1"',
    '#EXT-X-STREAM-INF:BANDWIDTH=1280000,AVERAGE-BANDWIDTH=1000000,RESOLUTION=1280x720,CODECS="avc1.4d401f,mp4a.40.2",FRAME-RATE=30.000,AUDIO="aud",SUBTITLES="sub"',
    "v0/720p.m3u8",
    '#EXT-X-STREAM-INF:BANDWIDTH=2560000,RESOLUTION=1920x1080,CODECS="avc1.640028,mp4a.40.2",AUDIO="aud"',
    "v0/1080p.m3u8",
  ].join("\n");

  const playlist = parseM3u8(text, BASE);
  assert.equal(playlist.kind, "master");
  const master = playlist as HlsMasterPlaylist;

  assert.equal(master.variants.length, 2);
  const [v0, v1] = master.variants;
  assert.ok(v0 && v1);
  assert.equal(v0.url, "https://example.com/hls/v0/720p.m3u8");
  assert.equal(v0.bandwidth, 1280000);
  assert.equal(v0.averageBandwidth, 1000000);
  assert.equal(v0.width, 1280);
  assert.equal(v0.height, 720);
  // Quoted CODECS values may contain commas — must not split into pieces.
  assert.equal(v0.codecs, "avc1.4d401f,mp4a.40.2");
  assert.equal(v0.frameRate, 30);
  assert.equal(v0.audioGroupId, "aud");
  assert.equal(v0.subtitleGroupId, "sub");
  assert.equal(v1?.url, "https://example.com/hls/v0/1080p.m3u8");
  assert.equal(v1?.height, 1080);

  // CLOSED-CAPTIONS rendition is not audio/subtitles and must be skipped.
  assert.equal(master.renditions.length, 2);
  const [audio, subs] = master.renditions;
  assert.ok(audio && subs);
  assert.equal(audio.type, "AUDIO");
  assert.equal(audio.groupId, "aud");
  assert.equal(audio.name, "English");
  assert.equal(audio.language, "en");
  assert.equal(audio.url, "https://example.com/hls/audio/en.m3u8");
  assert.equal(audio.isDefault, true);
  assert.equal(subs.type, "SUBTITLES");
  assert.equal(subs.url, "https://example.com/hls/subs/en.m3u8");
  assert.equal(subs.isDefault, false);
});

test("media playlist: floats, relative URIs and BYTERANGE continuation", () => {
  const text = [
    "#EXTM3U",
    "#EXT-X-TARGETDURATION:4",
    "#EXT-X-PLAYLIST-TYPE:VOD",
    "#EXTINF:2.002,first",
    "seg0.ts",
    "#EXTINF:2.5,",
    "#EXT-X-BYTERANGE:1000@0",
    "seg1.ts",
    "#EXTINF:3.000001,",
    "#EXT-X-BYTERANGE:500",
    "seg2.ts",
    "#EXT-X-ENDLIST",
  ].join("\n");

  const playlist = parseM3u8(text, BASE);
  assert.equal(playlist.kind, "media");
  const media = playlist as HlsMediaPlaylist;
  assert.equal(media.targetDuration, 4);
  assert.equal(media.endList, true);
  assert.equal(media.segments.length, 3);

  const [s0, s1, s2] = media.segments;
  assert.ok(s0 && s1 && s2);
  assert.equal(s0.url, "https://example.com/hls/seg0.ts");
  assert.equal(s0.duration, 2.002);
  assert.equal(s0.byteRange, undefined);
  assert.equal(s1.duration, 2.5);
  assert.deepEqual(s1.byteRange, { length: 1000, offset: 0 });
  assert.equal(s2.duration, 3.000001);
  // Offset omitted → continues at the byte after the previous ranged segment.
  assert.deepEqual(s2.byteRange, { length: 500, offset: 1000 });
});

test("EXT-X-KEY and EXT-X-MAP", () => {
  const text = [
    "#EXTM3U",
    '#EXT-X-MAP:URI="init.mp4",BYTERANGE="1000@0"',
    "#EXT-X-KEY:METHOD=AES-128,URI=\"key.bin\",IV=0x0123456789abcdef0123456789abcdef",
    "#EXTINF:2.0,",
    "a.ts",
    "#EXT-X-KEY:METHOD=NONE",
    "#EXTINF:2.0,",
    "b.ts",
  ].join("\n");

  const playlist = parseM3u8(text, BASE);
  const media = playlist as HlsMediaPlaylist;
  assert.equal(media.kind, "media");

  // Keys are per segment: a.ts is encrypted, b.ts is clear again because
  // METHOD=NONE removes any encryption applied so far (RFC 8216 §4.3.2.4).
  const [a, b] = media.segments;
  assert.ok(a && b);
  assert.equal(a.key?.method, "AES-128");
  assert.equal(a.key?.uri, "https://example.com/hls/key.bin");
  assert.equal(a.key?.iv, "0x0123456789abcdef0123456789abcdef");
  assert.equal(b.key, undefined);

  assert.ok(media.initSegment);
  assert.equal(media.initSegment.url, "https://example.com/hls/init.mp4");
  assert.equal(media.initSegment.duration, 0);
  assert.deepEqual(media.initSegment.byteRange, { length: 1000, offset: 0 });
  // The init segment precedes the first EXT-X-KEY, so it is not encrypted.
  assert.equal(media.initSegment.key, undefined);

  assert.equal(media.segments.length, 2);
});

test("BOM, CRLF, comments and unknown tags are tolerated", () => {
  const text =
    String.fromCharCode(0xfeff) +
    "#EXTM3U\r\n" +
    "# comment line, not a tag\r\n" +
    "#EXT-X-VERSION:7\r\n" +
    "#EXT-X-NOT-A-REAL-TAG:whatever\r\n" +
    "#EXTINF:2,\r\n" +
    "a.ts\r\n" +
    "\r\n" +
    "#EXTINF:4,\r\n" +
    "b.ts\r\n" +
    "#EXT-X-ENDLIST\r\n";

  const playlist = parseM3u8(text, BASE);
  const media = playlist as HlsMediaPlaylist;
  assert.equal(media.kind, "media");
  assert.equal(media.segments.length, 2);
  assert.equal(media.endList, true);
  assert.equal(media.segments[0]?.duration, 2);
});

test("SAMPLE-AES keys and unresolvable-byterange errors", () => {
  const keyed = parseM3u8(
    ["#EXTM3U", "#EXT-X-KEY:METHOD=SAMPLE-AES,URI=\"k\"", "#EXTINF:1,", "a.ts"].join("\n"),
    BASE,
  ) as HlsMediaPlaylist;
  assert.equal(keyed.segments[0]?.key?.method, "SAMPLE-AES");

  // An unknown METHOD maps to OTHER instead of throwing.
  const other = parseM3u8(
    ["#EXTM3U", "#EXT-X-KEY:METHOD=SAMPLE-AES-CTR,URI=\"k\"", "#EXTINF:1,", "a.ts"].join("\n"),
    BASE,
  ) as HlsMediaPlaylist;
  assert.equal(other.segments[0]?.key?.method, "OTHER");

  // BYTERANGE without offset and without a preceding byte range is an error.
  assert.throws(
    () =>
      parseM3u8(
        ["#EXTM3U", "#EXTINF:1,", "#EXT-X-BYTERANGE:100", "a.ts"].join("\n"),
        BASE,
      ),
    /EXT-X-BYTERANGE/,
  );
});

test("garbage input throws 'not an M3U8 playlist'", () => {
  for (const bad of ["", "hello world", '{"json": true}', "#EXTM3U", "# just a comment"]) {
    assert.throws(() => parseM3u8(bad, BASE), /not an M3U8 playlist/);
  }
  // A non-URI first line without the header is also rejected.
  assert.throws(() => parseM3u8("#EXTINF:2,\na.ts", BASE), /not an M3U8 playlist/);
});

test("EXT-X-MEDIA-SEQUENCE is the sequence number of the first segment", () => {
  const offset = parseM3u8(
    ["#EXTM3U", "#EXT-X-MEDIA-SEQUENCE:1000", "#EXTINF:2,", "a.ts"].join("\n"),
    BASE,
  ) as HlsMediaPlaylist;
  assert.equal(offset.mediaSequence, 1000);

  // Absent (or unparseable) means 0.
  for (const text of [
    ["#EXTM3U", "#EXTINF:2,", "a.ts"].join("\n"),
    ["#EXTM3U", "#EXT-X-MEDIA-SEQUENCE:nope", "#EXTINF:2,", "a.ts"].join("\n"),
  ]) {
    assert.equal((parseM3u8(text, BASE) as HlsMediaPlaylist).mediaSequence, 0);
  }
});

test("parses a real ffmpeg-generated playlist", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "m3u8-ffmpeg-"));
  try {
    const args = [
      "-f", "lavfi", "-i", "testsrc=size=320x240:rate=15:duration=6",
      "-f", "lavfi", "-i", "sine=frequency=440:duration=6",
      "-c:v", "libx264", "-c:a", "aac",
      "-f", "hls", "-hls_time", "2", "-hls_playlist_type", "vod",
      // Segment paths must stay inside the temp dir — a relative pattern
      // writes seg*.ts into the process CWD (the repo root under npm test).
      "-hls_segment_filename", join(dir, "seg%d.ts"),
      join(dir, "out.m3u8"),
    ];
    const result = spawnSync("ffmpeg", args, { shell: false, encoding: "utf8" });
    if (result.status !== 0) {
      t.skip(`ffmpeg unavailable or failed: ${result.stderr?.slice(0, 200) ?? result.error}`);
      return;
    }

    const text = readFileSync(join(dir, "out.m3u8"), "utf8");
    const playlist = parseM3u8(text, "https://example.com/live/out.m3u8");
    assert.equal(playlist.kind, "media");
    const media = playlist as HlsMediaPlaylist;
    assert.equal(media.endList, true);
    assert.ok(media.segments.length >= 1);

    // 6s of source: segment durations must sum to ~6s and URLs must resolve.
    const total = media.segments.reduce((sum, s) => sum + s.duration, 0);
    assert.ok(Math.abs(total - 6) < 0.5, `total duration ${total}`);
    for (const seg of media.segments) {
      assert.ok(seg.duration > 0);
      assert.ok(seg.url.startsWith("https://example.com/live/seg"));
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
