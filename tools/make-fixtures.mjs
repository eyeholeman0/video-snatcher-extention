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

// Base clip (forced 1s keyframes so HLS splits into 3 segments)
ffmpeg([
  "-f", "lavfi", "-i", "testsrc=duration=3:size=320x240:rate=15",
  "-f", "lavfi", "-i", "sine=frequency=440:duration=3",
  "-c:v", "libx264", "-pix_fmt", "yuv420p", "-c:a", "aac",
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
      <Representation id="muxed" bandwidth="500000" width="320" height="240">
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

console.log(`fixtures written to ${fixtures}`);
