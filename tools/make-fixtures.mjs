/**
 * Generates local test fixtures with ffmpeg into tests/fixtures/:
 *   fixture.mp4        3s test pattern + sine tone (H.264/AAC)
 *   hls/vod.m3u8       VOD HLS playlist + TS segments
 *   dash/muxed.mpd     DASH manifest (single-file, muxed representation)
 *   pages/*.html       pages that request the media (sniffer sees the traffic)
 *
 * Run: npm run fixtures   (requires ffmpeg on PATH)
 */
import { execFileSync } from "node:child_process";
import { cpSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const root = dirname(dirname(fileURLToPath(import.meta.url)));
const fixtures = join(root, "tests", "fixtures");

rmSync(fixtures, { recursive: true, force: true });
mkdirSync(join(fixtures, "hls"), { recursive: true });
mkdirSync(join(fixtures, "dash"), { recursive: true });
mkdirSync(join(fixtures, "pages"), { recursive: true });

function ffmpeg(args) {
  execFileSync("ffmpeg", ["-y", "-hide_banner", "-loglevel", "error", ...args], {
    stdio: "pipe",
  });
}

// Base clip (forced 1s keyframes so HLS splits into 3 segments; film-like
// noise so the file is realistically large — it must clear the extension's
// 512KB noise gate like a real-world video would).
ffmpeg([
  "-f", "lavfi", "-i", "testsrc=duration=3:size=640x360:rate=15",
  "-f", "lavfi", "-i", "sine=frequency=440:duration=3",
  "-vf", "noise=alls=25:allf=t",
  "-c:v", "libx264", "-b:v", "2M", "-pix_fmt", "yuv420p", "-c:a", "aac",
  "-force_key_frames", "expr:gte(t,n_forced*1)",
  "-shortest", join(fixtures, "fixture.mp4"),
]);

// HLS VOD (copy codec: TS segments)
ffmpeg([
  "-i", join(fixtures, "fixture.mp4"),
  "-c", "copy",
  "-f", "hls",
  "-hls_time", "1",
  "-hls_playlist_type", "vod",
  "-hls_segment_filename", join(fixtures, "hls", "seg%d.ts"),
  join(fixtures, "hls", "vod.m3u8"),
]);

// HLS master with a subtitle rendition (multi-output: media + sidecar).
writeFileSync(
  join(fixtures, "hls", "master.m3u8"),
  `#EXTM3U
#EXT-X-MEDIA:TYPE=SUBTITLES,GROUP-ID="subs",NAME="English",LANGUAGE="en",DEFAULT=YES,URI="en.vtt"
#EXT-X-STREAM-INF:BANDWIDTH=300000,RESOLUTION=320x240,SUBTITLES="subs"
vod.m3u8
`,
  "utf8",
);

// Hotlink-protected DOWNLOAD: the media playlist and every segment carry
// ?token=secret, so the engine's own fetches must replay the page Referer
// (via declarativeNetRequest) — not just the detector's manifest fetch.
writeFileSync(
  join(fixtures, "hls", "master-gated.m3u8"),
  `#EXTM3U
#EXT-X-STREAM-INF:BANDWIDTH=300000,RESOLUTION=320x240
vod-gated.m3u8?token=secret
`,
  "utf8",
);
writeFileSync(
  join(fixtures, "hls", "vod-gated.m3u8"),
  `#EXTM3U
#EXT-X-VERSION:3
#EXT-X-TARGETDURATION:1
#EXT-X-MEDIA-SEQUENCE:0
#EXT-X-PLAYLIST-TYPE:VOD
#EXTINF:1.000000,
seg0.ts?token=secret
#EXTINF:1.000000,
seg1.ts?token=secret
#EXTINF:1.000000,
seg2.ts?token=secret
#EXT-X-ENDLIST
`,
  "utf8",
);

// HLS with a SEPARATE audio rendition: video and audio live in their own
// playlists and must be merged at download time (or picked alone for the
// Audio button). Hand-rolled playlists over single-file TS renditions.
mkdirSync(join(fixtures, "hls-split"), { recursive: true });
ffmpeg([
  "-i", join(fixtures, "fixture.mp4"),
  "-map", "0:v:0", "-c:v", "copy",
  "-f", "mpegts", join(fixtures, "hls-split", "video.ts"),
]);
ffmpeg([
  "-i", join(fixtures, "fixture.mp4"),
  "-map", "0:a:0", "-c:a", "copy",
  "-f", "mpegts", join(fixtures, "hls-split", "audio.ts"),
]);
writeFileSync(
  join(fixtures, "hls-split", "master.m3u8"),
  `#EXTM3U
#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="aud",NAME="English",LANGUAGE="en",DEFAULT=YES,URI="audio.m3u8"
#EXT-X-STREAM-INF:BANDWIDTH=2000000,RESOLUTION=640x360,CODECS="avc1.42c00d",AUDIO="aud"
video.m3u8
`,
  "utf8",
);
writeFileSync(
  join(fixtures, "hls-split", "video.m3u8"),
  `#EXTM3U
#EXT-X-VERSION:3
#EXT-X-TARGETDURATION:3
#EXT-X-MEDIA-SEQUENCE:0
#EXT-X-PLAYLIST-TYPE:VOD
#EXTINF:3.000000,
video.ts
#EXT-X-ENDLIST
`,
  "utf8",
);
writeFileSync(
  join(fixtures, "hls-split", "audio.m3u8"),
  `#EXTM3U
#EXT-X-VERSION:3
#EXT-X-TARGETDURATION:3
#EXT-X-MEDIA-SEQUENCE:0
#EXT-X-PLAYLIST-TYPE:VOD
#EXTINF:3.000000,
audio.ts
#EXT-X-ENDLIST
`,
  "utf8",
);
writeFileSync(
  join(fixtures, "hls", "en.vtt"),
  `WEBVTT

00:00:00.000 --> 00:00:02.000
Hello from the subtitle track.

00:00:02.000 --> 00:00:03.000
Goodbye.
`,
  "utf8",
);

// DASH: single-file muxed representation (hand-written manifest so the
// representation stays muxed; ffmpeg's DASH muxer always splits A/V).
cpSync(join(fixtures, "fixture.mp4"), join(fixtures, "dash", "fixture.mp4"));
writeFileSync(
  join(fixtures, "dash", "muxed.mpd"),
  `<?xml version="1.0" encoding="UTF-8"?>
<MPD xmlns="urn:mpeg:dash:schema:mpd:2011" type="static" mediaPresentationDuration="PT3S">
  <Period>
    <AdaptationSet mimeType="video/mp4" codecs="avc1.42c00d,mp4a.40.2" lang="en">
      <Representation id="muxed" bandwidth="2000000" width="640" height="360">
        <BaseURL>fixture.mp4</BaseURL>
        <SegmentBase>
          <Initialization range="0-720" />
        </SegmentBase>
      </Representation>
    </AdaptationSet>
  </Period>
</MPD>
`,
  "utf8",
);

// Pages that make the browser request the media (sniffer-visible).
writeFileSync(
  join(fixtures, "pages", "progressive.html"),
  `<!doctype html>
<html><head><meta charset="utf-8"><title>Progressive fixture</title></head>
<body>
  <h1>Progressive fixture</h1>
  <video id="player" src="../fixture.mp4" controls autoplay muted></video>
</body></html>
`,
  "utf8",
);

writeFileSync(
  join(fixtures, "pages", "hls.html"),
  `<!doctype html>
<html><head><meta charset="utf-8"><title>HLS fixture</title></head>
<body>
  <h1>HLS fixture</h1>
  <script>
    // Real players fetch the manifest via XHR; that request is what the
    // extension sniffs. (Chrome desktop cannot play HLS natively.)
    fetch("../hls/vod.m3u8").then((r) => r.text()).then((t) => {
      document.title = "HLS fixture loaded: " + t.split("\\n")[2];
    });
  </script>
</body></html>
`,
  "utf8",
);

writeFileSync(
  join(fixtures, "pages", "hls-subs.html"),
  `<!doctype html>
<html><head><meta charset="utf-8"><title>HLS subs fixture</title></head>
<body>
  <h1>HLS with subtitles fixture</h1>
  <script>
    fetch("../hls/master.m3u8").then((r) => r.text()).then(() => {
      document.title = "HLS subs fixture loaded";
    });
  </script>
</body></html>
`,
  "utf8",
);

writeFileSync(
  join(fixtures, "pages", "dash.html"),
  `<!doctype html>
<html><head><meta charset="utf-8"><title>DASH fixture</title></head>
<body>
  <h1>DASH fixture</h1>
  <script>
    fetch("../dash/muxed.mpd").then((r) => r.text()).then((t) => {
      document.title = "DASH fixture loaded";
    });
  </script>
</body></html>
`,
  "utf8",
);

// Real-world player-API style: the manifest URL has NO file extension and a
// generic content type — only URL sniffing (?format=m3u8 / ?format=mpd) can
// classify the response. (Video Download Helper catches exactly these.)
writeFileSync(
  join(fixtures, "pages", "hls-hidden.html"),
  `<!doctype html>
<html><head><meta charset="utf-8"><title>HLS hidden fixture</title></head>
<body>
  <h1>HLS hidden fixture</h1>
  <script>
    fetch("/api/hls?id=42&format=m3u8").then((r) => r.text()).then(() => {
      document.title = "HLS hidden fixture loaded";
    });
  </script>
</body></html>
`,
  "utf8",
);

writeFileSync(
  join(fixtures, "pages", "dash-hidden.html"),
  `<!doctype html>
<html><head><meta charset="utf-8"><title>DASH hidden fixture</title></head>
<body>
  <h1>DASH hidden fixture</h1>
  <script>
    fetch("/api/dash?id=7&format=mpd").then((r) => r.text()).then(() => {
      document.title = "DASH hidden fixture loaded";
    });
  </script>
</body></html>
`,
  "utf8",
);

// Hotlink-protected stream: the manifest 403s unless the request carries the
// page's Referer (extension fetches must replay captured headers via DNR).
writeFileSync(
  join(fixtures, "pages", "hls-gated.html"),
  `<!doctype html>
<html><head><meta charset="utf-8"><title>HLS gated fixture</title></head>
<body>
  <h1>HLS gated fixture</h1>
  <script>
    fetch("/hls/vod.m3u8?token=secret").then((r) => r.text()).then(() => {
      document.title = "HLS gated fixture loaded";
    });
  </script>
</body></html>
`,
  "utf8",
);

// Same gate, but for a stream that must be DOWNLOADED: every URL the engine
// fetches (media playlist + segments) carries ?token=secret too.
writeFileSync(
  join(fixtures, "pages", "hls-gated-dl.html"),
  `<!doctype html>
<html><head><meta charset="utf-8"><title>HLS gated download fixture</title></head>
<body>
  <h1>HLS gated download fixture</h1>
  <script>
    fetch("/hls/master-gated.m3u8?token=secret").then((r) => r.text()).then(() => {
      document.title = "HLS gated download fixture loaded";
    });
  </script>
</body></html>
`,
  "utf8",
);

// Separate video/audio renditions in one master playlist.
writeFileSync(
  join(fixtures, "pages", "hls-split.html"),
  `<!doctype html>
<html><head><meta charset="utf-8"><title>HLS split fixture</title></head>
<body>
  <h1>HLS with a separate audio rendition</h1>
  <script>
    fetch("../hls-split/master.m3u8").then((r) => r.text()).then(() => {
      document.title = "HLS split fixture loaded";
    });
  </script>
</body></html>
`,
  "utf8",
);

// Master + its child media playlist requested by the same page, with page
// metadata (og:image). The child must NOT survive as a second media card:
// parent/child dedup covers both registration orders (skip / evict), and
// metadata enrichment must never resurrect it.
writeFileSync(
  join(fixtures, "pages", "hls-dup.html"),
  `<!doctype html>
<html><head><meta charset="utf-8"><title>HLS dup fixture</title>
<meta property="og:image" content="og.png"></head>
<body>
  <h1>HLS master + child fixture</h1>
  <script>
    Promise.all([
      fetch("/hls/master.m3u8").then((r) => r.text()),
      fetch("/hls/vod.m3u8").then((r) => r.text()),
    ]).then(() => {
      document.title = "HLS dup fixture loaded";
    });
  </script>
</body></html>
`,
  "utf8",
);

console.log(`fixtures written to ${fixtures}`);
