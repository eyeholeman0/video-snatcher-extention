# Video Snatcher

A personal-use browser extension (Manifest V3, Chromium) that detects streaming
video on web pages and downloads it — HLS (m3u8), MPEG-DASH (mpd), and
progressive files — with optional remuxing to MP4/MKV and audio extraction to
MP3. No accounts, no rate limits, no telemetry: everything runs locally in the
browser.

## Features

- **Automatic detection** — a network sniffer classifies media responses
  (playlists, manifests, files) as you browse; the toolbar badge shows how many
  items were found on the current tab.
- **Popup UI** — media list with quality/variant picker, inline Download /
  Audio / Dismiss actions, live download progress, and settings.
- **Downloads that respect the page** — the extension replays the page's
  request headers (Cookie, Referer, Origin, …) onto media fetches via
  declarativeNetRequest, so authenticated/protected streams work.
- **HLS support** — master + media playlists, byte-range segments, AES-128
  encrypted segments, separate audio renditions.
- **DASH support** — SegmentTemplate (+ SegmentTimeline), SegmentList,
  single-file representations, separate A/V rendition merging.
- **YouTube** — active extraction in the spirit of yt-dlp: the tab's own
  page asks InnerTube for the full format list (browser identity, so
  cookies and bot-checks behave like playback), one record per video with
  every quality, merged video+audio output, and subtitles.
- **Conversion engine (optional)** — remux TS/fMP4 to MP4 or MKV without
  re-encoding, extract audio to MP3, mux WebVTT subtitles into the container.
  Powered by a custom [libav.js](https://github.com/Yahweasel/libav.js)
  (ffmpeg-wasm) variant with streaming OPFS I/O, so multi-GB files never
  buffer in memory. Without the engine, downloads are saved as-is (`.ts` /
  `.mp4` passthrough) and subtitles arrive as sidecar `.vtt` files.
- **Subtitles** — downloaded as sidecar `.vtt` files alongside the media, per-track selection.
- **Download history** — local, opt-out, pruned by age; shown in the popup.
- **Smart filenames** — template-based naming (`%title`, `%hostname`, `%date`)
  with sanitization.
- **Queue** — bounded concurrency (default 3), cancelable jobs, retry-safe
  state that survives service-worker restarts.
- **Context menu & keyboard shortcut** — right-click → "Download video/audio"
  (Alt+Down downloads the first detected item).

## Explicitly out of scope

- **DRM (Widevine) streams** — detected and refused, never bypassed.
- Live/rolling streams (VOD playlists are the target; live capture is not
  implemented).
- Telemetry, licensing, remote config: none, by design.

## Install (load unpacked)

```bash
npm install
npm run build          # produces dist/
```

Then in Chrome: `chrome://extensions` → enable **Developer mode** →
**Load unpacked** → select the `dist/` folder.

## Development

| Command | What it does |
| --- | --- |
| `npm run build` | Bundle everything into `dist/` (esbuild) |
| `npm run watch` | Rebuild on change |
| `npm run typecheck` | `tsc --noEmit` (strict) |
| `npm test` | Unit tests (`node --test`, native TS) |
| `npm run fixtures` | Generate test media with ffmpeg into `tests/fixtures/` |
| `npm run icons` | Regenerate placeholder icons with ffmpeg |

### E2E tests (Python Playwright)

A Python venv with Playwright + Chromium lives in `.venv/`:

```bash
npm run build
.venv/Scripts/python -m pytest tests/e2e -q
```

The suite launches headless Chromium with the unpacked extension, serves
ffmpeg-generated fixtures from a local HTTP server, and asserts detection,
downloads (ffprobe-verified containers), and history behavior. Fixtures are
regenerated automatically if missing (requires ffmpeg on PATH).

`tests/e2e/verify_real_chrome.py` runs the pipeline in a real browser
(headful Chromium by default; `--real` uses your installed Chrome with the
`tst-profile`) to verify the on-disk download filenames — the one thing the
headless harness cannot see. For `--real`, load `dist/` once via
`chrome://extensions` → Developer mode → Load unpacked (Chrome 137+ ignores
`--load-extension` on Stable), with Chrome closed.

### Project layout

```
manifest.json           MV3 manifest (loaded from dist/)
src/
  shared/               Pure, unit-tested modules: M3U8/MPD parsers,
                        filename templating, OPFS helpers, types, messages
  background/           Service worker: webRequest sniffer, media registry,
                        download manager, DNR header replay, message router
  offscreen/            Offscreen document — hosts the engine Worker
  engine/               Chrome-free worker: fetchers (HLS/DASH/progressive,
                        AES-128), finalize (passthrough / libav remux)
  ui/popup/             Popup UI (vanilla TS + custom DOM helpers)
tools/                  build.mjs, fixture/icon generators, engine build
tests/
  unit/                 node:test suites
  e2e/                  Playwright (pytest) suites
vendor/                 (generated) libav.js wasm engine — see below
```

### Architecture notes

- The MV3 service worker can't spawn Workers or create blob URLs, so an
  **offscreen document** hosts the engine worker, and the worker creates the
  blob URLs that `chrome.downloads` consumes.
- All media bytes stream through **OPFS** (never whole files in JS memory),
  including the libav engine's input/output devices (positional
  `FileSystemSyncAccessHandle` reads/writes).
- Registry and job state live in `chrome.storage.session` so the service
  worker can be killed mid-job without losing anything.

## Conversion engine (optional but recommended)

The remux/MP3/subtitle-mux engine is a custom **libav.js** variant (FFmpeg
compiled to WebAssembly, LGPL-2.1+; wrapper BSD-0). No official prebuilt packs
TS demuxing + AAC + MP3 together, so it is built once from
[github.com/Yahweasel/libav.js](https://github.com/Yahweasel/libav.js) using
the script in `tools/build-engine.sh` (Docker or WSL + emsdk; takes ~10–60 min).
The output lands in `vendor/`:

```
vendor/libav-remux.wasm.mjs    # ES module loader
vendor/libav-remux.wasm.wasm   # the wasm binary
```

`npm run build` copies `vendor/` into `dist/` automatically. If the engine is
absent, everything still works in passthrough mode.

> LGPL note: the wasm binary embeds FFmpeg and libmp3lame (both LGPL). If you
> distribute the extension, offer the corresponding sources (link to the
> libav.js repo/tag you built from) and keep the license notices.

## Acknowledgments

- [libav.js](https://github.com/Yahweasel/libav.js) / FFmpeg — the conversion
  engine.
- Architecture modeled on the mechanics of the Video Download Helper
  extension (studied as a reference implementation; this is a clean-room
  reimplementation with no paywall and no phone-home).
