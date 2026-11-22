/// <reference types="node" />
/**
 * Unit tests for the engine pipeline's HLS crypto path (src/engine/run.ts):
 * IV derivation from the media sequence number (RFC 8216 §5.2) and AES-CBC
 * decryption. This was the only untested correctness path in the engine —
 * an off-by-one here silently produces corrupted video.
 * Runs natively on Node 26 via type stripping: npm test.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import {
  aesCbcDecrypt,
  fetchProgressive,
  followToMediaPlaylist,
  loadMediaPlaylist,
  segmentIv,
} from "../../src/engine/run.ts";
import { ChunkPipe } from "../../src/engine/fetcher.ts";
import type { EngineSource } from "../../src/shared/messages.ts";
import type { OpfsWriter } from "../../src/shared/opfs.ts";
import type { HlsKey, HlsMediaPlaylist } from "../../src/shared/m3u8.ts";

function mediaPlaylist(overrides: Partial<HlsMediaPlaylist> = {}): HlsMediaPlaylist {
  return {
    kind: "media",
    mediaSequence: 0,
    endList: true,
    segments: [],
    ...overrides,
  };
}

const AES_KEY: HlsKey = { method: "AES-128", uri: "https://x/key" };

test("segmentIv defaults to the segment's media sequence number", () => {
  const iv = segmentIv(mediaPlaylist({ mediaSequence: 5 }), 2, AES_KEY);
  // plan index 2, no init segment → sequence 5 + 2 = 7, big-endian in the
  // low 4 bytes of the 16-byte IV.
  assert.deepEqual([...iv], [0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 7]);
});

test("segmentIv skips the init segment in the sequence count", () => {
  const playlist = mediaPlaylist({
    mediaSequence: 5,
    initSegment: { url: "https://x/init.mp4", duration: 0 },
    segments: [{ url: "https://x/seg0.ts", duration: 4 }],
  });
  // plan = [init, seg0]; seg0 sits at plan index 1 but is sequence 5.
  const iv = segmentIv(playlist, 1, AES_KEY);
  assert.deepEqual([...iv.slice(12)], [0, 0, 0, 5]);
});

test("segmentIv honors an explicit EXT-X-KEY IV", () => {
  const key: HlsKey = { ...AES_KEY, iv: "0x9f2c10ab" };
  const iv = segmentIv(mediaPlaylist(), 0, key);
  assert.deepEqual([...iv], [0x9f, 0x2c, 0x10, 0xab, ...Array(12).fill(0)]);
});

test("aesCbcDecrypt is the exact inverse of WebCrypto AES-CBC", async () => {
  // NIST SP 800-38A key/IV/plaintext blocks; encrypted via WebCrypto (which
  // adds PKCS#7 padding) and decrypted with our function — the two must
  // agree byte-for-byte or the key/IV/mode wiring is wrong.
  const key = Uint8Array.from(
    Buffer.from("2b7e151628aed2a6abf7158809cf4f3c", "hex"),
  );
  const iv = Uint8Array.from(
    Buffer.from("000102030405060708090a0b0c0d0e0f", "hex"),
  );
  const plain = Uint8Array.from(
    Buffer.from(
      "6bc1bee22e409f96e93d7e117393172aae2d8a571e03ac9c9eb76fac45af8e51",
      "hex",
    ),
  );
  const cryptoKey = await crypto.subtle.importKey("raw", key, "AES-CBC", false, ["encrypt"]);
  const cipher = new Uint8Array(
    await crypto.subtle.encrypt({ name: "AES-CBC", iv }, cryptoKey, plain),
  );
  const out = await aesCbcDecrypt(cipher, key, iv);
  assert.deepEqual([...out], [...plain]);
});

// ── master fallback variant pick ──────────────────────────────────────────

const MASTER = `#EXTM3U
#EXT-X-STREAM-INF:BANDWIDTH=500000,RESOLUTION=640x360
low.m3u8
#EXT-X-STREAM-INF:BANDWIDTH=2500000,RESOLUTION=1920x1080
high.m3u8
`;

function stubFetch(routes: Record<string, string>): void {
  (globalThis as Record<string, unknown>).fetch = async (url: unknown) => {
    const text = routes[String(url)];
    if (text === undefined) return { ok: false, status: 404, text: async () => "" };
    return { ok: true, status: 200, text: async () => text };
  };
}

test("a bare master resolves to the BEST variant, not the first", async () => {
  stubFetch({
    "https://x/master.m3u8": MASTER,
    "https://x/low.m3u8": "#EXTM3U\n#EXTINF:4,\nlow0.ts\n#EXT-X-ENDLIST\n",
    "https://x/high.m3u8": "#EXTM3U\n#EXTINF:4,\nhigh0.ts\n#EXT-X-ENDLIST\n",
  });
  const { playlist, followed } = await followToMediaPlaylist(
    "https://x/master.m3u8",
    {},
    new AbortController().signal,
  );
  assert.deepEqual(followed, ["https://x/master.m3u8", "https://x/high.m3u8"]);
  assert.equal(playlist.kind, "media");
  assert.match(playlist.segments[0]?.url ?? "", /high0\.ts$/);
});

test("a direct media playlist is returned as-is with its URL followed", async () => {
  stubFetch({
    "https://x/vod.m3u8": "#EXTM3U\n#EXTINF:4,\nseg0.ts\n#EXT-X-ENDLIST\n",
  });
  const { playlist, followed } = await followToMediaPlaylist(
    "https://x/vod.m3u8",
    {},
    new AbortController().signal,
  );
  assert.deepEqual(followed, ["https://x/vod.m3u8"]);
  assert.equal(playlist.segments.length, 1);
});

test("loadMediaPlaylist rejects nested masters", async () => {
  stubFetch({
    "https://x/master.m3u8": MASTER,
    "https://x/high.m3u8": MASTER,
    "https://x/low.m3u8": "#EXTM3U\n#EXTINF:4,\nlow0.ts\n#EXT-X-ENDLIST\n",
  });
  await assert.rejects(
    loadMediaPlaylist("https://x/master.m3u8", {}, new AbortController().signal),
    /nested HLS master/,
  );
});

// ── progressive split A/V (YouTube adaptive) ─────────────────────────────

interface FakeWriter extends OpfsWriter {
  chunks: Uint8Array[];
  text(): string;
}

function fakeWriter(): FakeWriter {
  const chunks: Uint8Array[] = [];
  return {
    path: "job/raw.bin",
    chunks,
    text: () => Buffer.concat(chunks.map((c) => Buffer.from(c))).toString("utf8"),
    async write(chunk: Uint8Array) {
      chunks.push(chunk);
    },
    async close() {},
    async abort() {},
  };
}

const SPLIT_SOURCE: EngineSource = {
  mediaKind: "progressive",
  masterUrl: "https://rr/videoplayback?itag=137",
  variantUrl: "https://rr/videoplayback?itag=137",
  audioUrl: "https://rr/videoplayback?itag=140",
  subtitleUrls: [],
  headers: {},
  basename: "video",
  container: "auto",
  audioOnly: false,
};

function filledPipe(total: number, bytes: Uint8Array): ChunkPipe {
  const pipe = new ChunkPipe();
  pipe.meta(total);
  pipe.push(bytes);
  pipe.end();
  return pipe;
}

test("split progressive lands video and audio in their own files via page pipes", async () => {
  const video = fakeWriter();
  const audio = fakeWriter();
  const seen: { fraction: number; bytesDone?: number; bytesTotal?: number }[] = [];
  await fetchProgressive(
    SPLIT_SOURCE,
    video,
    audio,
    new AbortController().signal,
    { onProgress: (fraction, bytesDone, bytesTotal) => void seen.push({ fraction, bytesDone, bytesTotal }) },
    filledPipe(4, new Uint8Array([1, 2, 3, 4])),
    filledPipe(2, new Uint8Array([5, 6])),
  );
  assert.equal(video.text(), "\x01\x02\x03\x04");
  assert.equal(audio.text(), "\x05\x06");
  // Video ticks live in the first 80% of the bar, audio in the rest.
  assert.ok(seen.length >= 2, "both passes reported progress");
  assert.ok(seen.slice(0, -1).every((s) => s.fraction <= 0.8), `video pass left its slice: ${JSON.stringify(seen)}`);
  assert.ok(seen.at(-1)!.fraction > 0.8, `audio pass never entered its slice: ${JSON.stringify(seen)}`);
  // Byte counters are cumulative across passes and totals are job-wide.
  const last = seen.at(-1)!;
  assert.equal(last.bytesDone, 6);
  assert.equal(last.bytesTotal, 6);
});

test("split progressive survives a dead audio page pipe by falling back to its own fetch", async () => {
  const video = fakeWriter();
  const audio = fakeWriter();
  const dead = new ChunkPipe();
  dead.fail("frame gone");
  const originalFetch = globalThis.fetch;
  globalThis.fetch = (async () =>
    new Response(new Uint8Array([5, 6]), { status: 200 })) as typeof fetch;
  try {
    await fetchProgressive(
      SPLIT_SOURCE,
      video,
      audio,
      new AbortController().signal,
      { onProgress: () => undefined },
      filledPipe(4, new Uint8Array([1, 2, 3, 4])),
      dead,
    );
  } finally {
    globalThis.fetch = originalFetch;
  }
  assert.equal(video.text(), "\x01\x02\x03\x04");
  assert.equal(audio.text(), "\x05\x06");
});

test("split progressive with no audio variant touches only the video file", async () => {
  const video = fakeWriter();
  const audio = fakeWriter();
  await fetchProgressive(
    { ...SPLIT_SOURCE, audioUrl: undefined },
    video,
    audio,
    new AbortController().signal,
    { onProgress: () => undefined },
    filledPipe(4, new Uint8Array([1, 2, 3, 4])),
  );
  assert.equal(video.text(), "\x01\x02\x03\x04");
  assert.equal(audio.chunks.length, 0);
});
