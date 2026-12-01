/// <reference types="node" />
/**
 * Unit tests for the YouTube extractor's pure parts (src/shared/youtube.ts):
 * URL→video-id mapping, the InnerTube request body, and player-response
 * parsing (variant building, ciphered-format skipping, caption→vtt).
 * Runs natively on Node 26 via type stripping: npm test.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import {
  buildPlayerRequest,
  isGooglevideoMedia,
  parsePlayerResponse,
  playerEndpoint,
  videoIdFromUrl,
} from "../../src/shared/youtube.ts";

test("videoIdFromUrl recognizes the URL shapes a YouTube tab takes", () => {
  assert.equal(videoIdFromUrl("https://www.youtube.com/watch?v=dQw4w9WgXcQ"), "dQw4w9WgXcQ");
  assert.equal(videoIdFromUrl("https://m.youtube.com/watch?v=dQw4w9WgXcQ&t=42"), "dQw4w9WgXcQ");
  assert.equal(videoIdFromUrl("https://music.youtube.com/watch?v=dQw4w9WgXcQ"), "dQw4w9WgXcQ");
  assert.equal(videoIdFromUrl("https://www.youtube.com/shorts/dQw4w9WgXcQ"), "dQw4w9WgXcQ");
  assert.equal(videoIdFromUrl("https://www.youtube.com/live/dQw4w9WgXcQ"), "dQw4w9WgXcQ");
  assert.equal(videoIdFromUrl("https://www.youtube.com/embed/dQw4w9WgXcQ"), "dQw4w9WgXcQ");
  assert.equal(videoIdFromUrl("https://www.youtube-nocookie.com/embed/dQw4w9WgXcQ"), "dQw4w9WgXcQ");
  assert.equal(videoIdFromUrl("https://youtu.be/dQw4w9WgXcQ"), "dQw4w9WgXcQ");
  assert.equal(videoIdFromUrl("https://youtu.be/dQw4w9WgXcQ/"), "dQw4w9WgXcQ");
});

test("videoIdFromUrl rejects non-video and non-YouTube URLs", () => {
  assert.equal(videoIdFromUrl("https://www.youtube.com/"), null);
  assert.equal(videoIdFromUrl("https://www.youtube.com/results?search_query=cats"), null);
  assert.equal(videoIdFromUrl("https://www.youtube.com/watch"), null);
  assert.equal(videoIdFromUrl("https://www.youtube.com/watch?v=short"), null);
  assert.equal(videoIdFromUrl("https://evil.com/watch?v=dQw4w9WgXcQ"), null);
  assert.equal(videoIdFromUrl("https://notyoutube.com/watch?v=dQw4w9WgXcQ"), null);
  assert.equal(videoIdFromUrl("not a url"), null);
});

test("player requests target the page's own InnerTube endpoint", () => {
  assert.equal(
    playerEndpoint("https://www.youtube.com/watch?v=dQw4w9WgXcQ"),
    "https://www.youtube.com/youtubei/v1/player?prettyPrint=false",
  );
  assert.equal(
    playerEndpoint("https://www.youtube-nocookie.com/embed/dQw4w9WgXcQ"),
    "https://www.youtube-nocookie.com/youtubei/v1/player?prettyPrint=false",
  );
  // youtu.be serves no InnerTube API — the request belongs on the main site.
  assert.equal(
    playerEndpoint("https://youtu.be/dQw4w9WgXcQ"),
    "https://www.youtube.com/youtubei/v1/player?prettyPrint=false",
  );

  const request = buildPlayerRequest("dQw4w9WgXcQ");
  assert.equal(request.headers["content-type"], "application/json");
  const body = JSON.parse(request.body) as {
    videoId: string;
    context: { client: { clientName: string } };
    contentCheckOk: boolean;
  };
  assert.equal(body.videoId, "dQw4w9WgXcQ");
  assert.equal(body.context.client.clientName, "ANDROID");
  assert.equal(body.contentCheckOk, true);
});

test("isGooglevideoMedia matches YouTube's stream CDN only", () => {
  assert.equal(isGooglevideoMedia("https://rr3---sn-x.googlevideo.com/videoplayback?x=1"), true);
  assert.equal(isGooglevideoMedia("https://manifest.googlevideo.com/api/manifest/dash/x"), true);
  assert.equal(isGooglevideoMedia("https://www.youtube.com/videoplayback"), false);
});

// Trimmed from a real ANDROID-client InnerTube response (2026-11): plain
// urls (no signatureCipher), split video/audio formats, caption tracks.
function playerResponse(overrides: Record<string, unknown> = {}): unknown {
  return {
    playabilityStatus: { status: "OK" },
    videoDetails: {
      title: "Me at the zoo",
      lengthSeconds: "19",
      isLiveContent: false,
      thumbnail: { thumbnails: [{ url: "https://i.ytimg.com/small.jpg" }, { url: "https://i.ytimg.com/big.jpg" }] },
    },
    streamingData: {
      formats: [
        {
          itag: 18,
          mimeType: 'video/mp4; codecs="avc1.42001E, mp4a.40.2"',
          bitrate: 300000,
          width: 640,
          height: 360,
          qualityLabel: "360p",
          url: "https://rr.googlevideo.com/videoplayback?itag=18",
        },
      ],
      adaptiveFormats: [
        {
          itag: 137,
          mimeType: 'video/mp4; codecs="avc1.640028"',
          bitrate: 2500000,
          width: 1920,
          height: 1080,
          qualityLabel: "1080p",
          url: "https://rr.googlevideo.com/videoplayback?itag=137",
        },
        {
          itag: 248,
          mimeType: 'video/webm; codecs="vp9"',
          bitrate: 2000000,
          width: 1920,
          height: 1080,
          qualityLabel: "1080p",
          url: "https://rr.googlevideo.com/videoplayback?itag=248",
        },
        {
          itag: 140,
          mimeType: 'audio/mp4; codecs="mp4a.40.2"',
          bitrate: 130000,
          url: "https://rr.googlevideo.com/videoplayback?itag=140",
        },
        {
          itag: 140,
          mimeType: 'audio/mp4; codecs="mp4a.40.2"',
          bitrate: 129000,
          url: "https://rr.googlevideo.com/videoplayback?itag=140-again",
        },
        {
          itag: 251,
          mimeType: 'audio/webm; codecs="opus"',
          bitrate: 160000,
          url: "https://rr.googlevideo.com/videoplayback?itag=251",
        },
        // Low-tier twins of the same content (the real response ships these).
        {
          itag: 139,
          mimeType: 'audio/mp4; codecs="mp4a.40.2"',
          bitrate: 50000,
          url: "https://rr.googlevideo.com/videoplayback?itag=139",
        },
        {
          itag: 249,
          mimeType: 'audio/webm; codecs="opus"',
          bitrate: 49000,
          url: "https://rr.googlevideo.com/videoplayback?itag=249",
        },
        {
          itag: 599,
          mimeType: 'audio/mp4; codecs="mp4a.40.2"',
          bitrate: 32000,
          url: "https://rr.googlevideo.com/videoplayback?itag=599",
        },
        {
          itag: 600,
          mimeType: 'audio/webm; codecs="opus"',
          bitrate: 34000,
          url: "https://rr.googlevideo.com/videoplayback?itag=600",
        },
        {
          itag: 999,
          mimeType: "video/mp4",
          qualityLabel: "1440p",
          signatureCipher: "s=ABC&sp=sig&url=https%3A%2F%2Frr.googlevideo.com%2Fciphered",
        },
      ],
    },
    captions: {
      playerCaptionsTracklistRenderer: {
        captionTracks: [
          {
            baseUrl: "https://www.youtube.com/api/timedtext?v=dQw4w9WgXcQ&lang=en&name=x",
            languageCode: "en",
            name: { simpleText: "English" },
          },
          {
            // Auto-generated duplicate of the same language (kind: "asr").
            baseUrl: "https://www.youtube.com/api/timedtext?v=dQw4w9WgXcQ&lang=en&kind=asr",
            languageCode: "en",
            kind: "asr",
            name: { simpleText: "English (auto-generated)" },
          },
          {
            // ASR-only language: kept, labeled as auto. ANDROID responses
            // carry no name.simpleText for these.
            baseUrl: "https://www.youtube.com/api/timedtext?v=dQw4w9WgXcQ&lang=de-DE&kind=asr",
            languageCode: "de-DE",
            kind: "asr",
          },
        ],
      },
    },
    ...overrides,
  };
}

test("player response parses into variants, subtitles and metadata", () => {
  const extract = parsePlayerResponse(playerResponse(), "dQw4w9WgXcQ");
  assert.equal(extract.title, "Me at the zoo");
  assert.equal(extract.duration, 19);
  assert.equal(extract.thumbnailUrl, "https://i.ytimg.com/big.jpg");

  // Ciphered format skipped; duplicate itag kept once; 1080p collapses to
  // the mp4 flavor; muxed row is labeled apart from the video-only one; the
  // four audio itags collapse to one row per codec family (best m4a + best
  // webm — the low-tier twins are the same content at lower bitrate).
  assert.deepEqual(
    extract.variants.map((v) => [v.kind, v.label, v.container]),
    [
      ["video", "1080p", "mp4"],
      ["muxed", "360p (single file)", "mp4"],
      ["audio", "160 kbps", "webm"],
      ["audio", "130 kbps", "m4a"],
    ],
  );
  assert.equal(extract.variants[0]?.url, "https://rr.googlevideo.com/videoplayback?itag=137");
  assert.equal(extract.variants[0]?.codecs, "avc1.640028");

  // One row per language: the asr duplicate of "en" is dropped, the asr-only
  // "de-DE" track survives with an "(auto)" label.
  assert.deepEqual(
    extract.subtitles.map((s) => [s.label, s.language]),
    [
      ["English", "en"],
      ["de-DE (auto)", "de-DE"],
    ],
  );
  const subtitle = extract.subtitles[0];
  assert.equal(subtitle?.format, "vtt");
  assert.ok(subtitle?.url.includes("fmt=vtt"), `missing fmt=vtt: ${subtitle?.url}`);
});

test("unplayable and live responses are refused with the reason", () => {
  assert.throws(
    () => parsePlayerResponse(playerResponse({ playabilityStatus: { status: "LOGIN_REQUIRED", reason: "Sign in" } }), "x"),
    /LOGIN_REQUIRED: Sign in/,
  );
  assert.throws(
    () =>
      parsePlayerResponse(
        playerResponse({ videoDetails: { title: "t", lengthSeconds: "1", isLive: true } }),
        "x",
      ),
    /live streams/,
  );
  assert.throws(
    () =>
      parsePlayerResponse(
        playerResponse({ streamingData: { hlsManifestUrl: "https://manifest.googlevideo.com/manifest/hls/x" } }),
        "x",
      ),
    /live streams/,
  );
  assert.throws(
    () => parsePlayerResponse(playerResponse({ streamingData: { formats: [], adaptiveFormats: [] } }), "x"),
    /no directly downloadable formats/,
  );
});

test("archived live replays extract like ordinary videos", () => {
  // A completed live broadcast keeps isLiveContent but is not currently
  // live — it is a plain VOD and must not be refused as a live stream.
  const extract = parsePlayerResponse(
    playerResponse({ videoDetails: { title: "replay", lengthSeconds: "3600", isLiveContent: true } }),
    "x",
  );
  assert.equal(extract.title, "replay");
  assert.equal(extract.duration, 3600);
});
