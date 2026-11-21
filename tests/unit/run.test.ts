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
  followToMediaPlaylist,
  loadMediaPlaylist,
  segmentIv,
} from "../../src/engine/run.ts";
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
