/// <reference types="node" />
/**
 * Unit tests for the manifest probe that widens header-replay rules to
 * segment/key hosts (src/background/downloader.ts extraReplayUrls).
 * Runs natively on Node 26 via type stripping: npm test.
 */
import { test } from "node:test";
import assert from "node:assert/strict";

// The DownloadManager constructor registers a downloads listener at import.
(globalThis as Record<string, unknown>).chrome = {
  downloads: { onChanged: { addListener: () => undefined } },
  storage: {
    local: { get: async () => ({}), set: async () => undefined },
    session: { get: async () => ({}), set: async () => undefined },
  },
};

const { extraReplayUrls, buildEngineSource } = await import("../../src/background/downloader.ts");
type EngineSource = import("../../src/shared/messages.ts").EngineSource;
type MediaRecord = import("../../src/shared/types.ts").MediaRecord;

const BASE: Omit<EngineSource, "mediaKind" | "variantUrl"> = {
  masterUrl: "https://api.x/master.m3u8",
  subtitleUrls: [],
  headers: {},
  basename: "video",
  container: "auto",
  audioOnly: false,
};

function stubFetch(routes: Record<string, string | number>): void {
  (globalThis as Record<string, unknown>).fetch = async (url: unknown) => {
    const hit = routes[String(url)];
    if (typeof hit === "number" || hit === undefined) {
      return { ok: false, status: typeof hit === "number" ? hit : 404, text: async () => "" };
    }
    return { ok: true, status: 200, text: async () => hit };
  };
}

test("HLS probe collects cross-host segment and key URLs", async () => {
  stubFetch({
    "https://api.x/master.m3u8":
      "#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=2000000,RESOLUTION=1920x1080\nhttps://cdn.x/hi.m3u8\n",
    "https://cdn.x/hi.m3u8":
      '#EXTM3U\n#EXT-X-KEY:METHOD=AES-128,URI="https://keys.x/k"\n#EXTINF:4,\nseg0.ts\n#EXT-X-ENDLIST\n',
  });
  const urls = await extraReplayUrls(
    { ...BASE, mediaKind: "hls", variantUrl: "https://api.x/master.m3u8" },
    {},
  );
  // Manifest host + variant host + segment host + key host all covered.
  assert.ok(urls.includes("https://api.x/master.m3u8"));
  assert.ok(urls.includes("https://cdn.x/hi.m3u8"));
  assert.ok(urls.some((u) => u.includes("cdn.x/seg0.ts")));
  assert.ok(urls.some((u) => u.includes("keys.x/k")));
});

test("one unfetchable rendition does not drop the other's segment hosts", async () => {
  stubFetch({
    "https://api.x/video.m3u8": "#EXTM3U\n#EXTINF:4,\nseg0.ts\n#EXT-X-ENDLIST\n",
    "https://api.x/audio.m3u8": 404,
  });
  const urls = await extraReplayUrls(
    {
      ...BASE,
      mediaKind: "hls",
      variantUrl: "https://api.x/video.m3u8",
      audioUrl: "https://api.x/audio.m3u8",
    },
    {},
  );
  assert.ok(urls.some((u) => u.includes("seg0.ts")), `segment host lost: ${urls}`);
});

test("an unfetchable manifest leaves the rules at manifest scope", async () => {
  stubFetch({});
  const urls = await extraReplayUrls(
    { ...BASE, mediaKind: "hls", variantUrl: "https://api.x/gone.m3u8" },
    {},
  );
  assert.deepEqual(urls, []);
});

function ytRecord(): MediaRecord {
  return {
    id: "media_yt_x",
    kind: "progressive",
    masterUrl: "https://www.youtube.com/watch?v=x",
    tabId: 1,
    pageUrl: "https://www.youtube.com/watch?v=x",
    title: "Me at the zoo",
    variants: [
      { id: "v0", label: "1080p", kind: "video", url: "https://rr/videoplayback?itag=137", height: 1080, container: "mp4" },
      { id: "v1", label: "360p (single file)", kind: "muxed", url: "https://rr/videoplayback?itag=18", height: 360, container: "mp4" },
      { id: "v2", label: "130 kbps", kind: "audio", url: "https://rr/videoplayback?itag=140", bandwidth: 130000, container: "m4a" },
    ],
    subtitles: [],
    hasDrm: false,
    detectedAt: 0,
  };
}

test("a video-only variant pairs with the best separate audio", async () => {
  const source = await buildEngineSource(ytRecord(), "v0", {});
  assert.equal(source.audioUrl, "https://rr/videoplayback?itag=140");
  assert.equal(source.variantUrl, "https://rr/videoplayback?itag=137");
});

test("audio pairing prefers the video's container family over the fattest encode", async () => {
  // YouTube ships opus (webm, fattest) and aac (m4a) audio; pairing an mp4
  // video with opus would force a needless mkv remux.
  const rec = ytRecord();
  rec.variants.push({
    id: "v3",
    label: "160 kbps",
    kind: "audio",
    url: "https://rr/videoplayback?itag=251",
    bandwidth: 160000,
    container: "webm",
  });
  const source = await buildEngineSource(rec, "v0", {});
  assert.equal(source.audioUrl, "https://rr/videoplayback?itag=140");
  assert.equal(source.container, "auto");
});

test("a muxed variant downloads alone — no phantom audio merge", async () => {
  const source = await buildEngineSource(ytRecord(), "v1", {});
  assert.equal(source.audioUrl, undefined);
});

test("auto container stays auto for mp4 sources and goes mkv for webm", async () => {
  const mp4 = await buildEngineSource(ytRecord(), "v0", {});
  assert.equal(mp4.container, "auto");
  const webm = structuredClone(ytRecord());
  webm.variants[0]!.container = "webm";
  const mkv = await buildEngineSource(webm, "v0", {});
  assert.equal(mkv.container, "mkv");
});
