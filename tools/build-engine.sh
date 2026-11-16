#!/usr/bin/env bash
#
# build-engine.sh - reproduce the vendored libav.js "remux" engine build.
#
# Builds a custom libav.js variant (github.com/Yahweasel/libav.js, tag
# v6.11.9.0.2, ISC/BSD-0-Clause wrapper) named "remux" via the project's own
# configuration-fragment mechanism (configs/mkconfig.js + make), and copies the
# two engine artifacts into vendor/:
#
#   vendor/libav-<version>-remux.wasm.mjs   ES module (emcc "core" build)
#   vendor/libav-<version>-remux.wasm.wasm  WebAssembly binary (double .wasm)
#
# The build runs in an isolated container (emscripten/emsdk) so no emscripten
# toolchain is installed on the host PATH. If this script runs in a shell that
# already has emcc (e.g. WSL with emsdk activated, or inside the container),
# it builds directly instead of spawning Docker.
#
# Usage:
#   bash tools/build-engine.sh                 # Docker (or direct if emcc exists)
#   FORCE_DOCKER=1 bash tools/build-engine.sh  # force the Docker path
#   EMSDK_IMAGE=emscripten/emsdk:latest bash tools/build-engine.sh
#
# Smoke test (after building): node tools/engine-build/smoke.mjs
#
# License summary of the produced artifacts:
#   - libav.js wrapper: 0-clause BSD
#   - FFmpeg (libavformat/libavcodec/libavutil/libavfilter/libswresample): LGPL 2.1+
#   - LAME (libmp3lame): LGPL 2.0+  (encoder-libmp3lame fragment)
#   - libopus / libvorbis / libogg (decoder-libopus / decoder-libvorbis): BSD-3 / BSD-3 / BSD-3
# Distribution of the compiled engine requires offering the corresponding
# sources (upstream `make release` assembles a sources/ bundle).

set -euo pipefail

# ---------------------------------------------------------------------------
# Build parameters (the exact reproducible inputs)
# ---------------------------------------------------------------------------
LIBAVJS_TAG="${LIBAVJS_TAG:-v6.11.9.0.2}"
VARIANT="${VARIANT:-remux}"
EMSDK_IMAGE="${EMSDK_IMAGE:-emscripten/emsdk:6.0.5}"

# Configuration fragments passed to configs/mkconfig.js (JSON array).
# Structural fragments (needed so the listed features are reachable through the
# libav.js API and so the `cli` fragment links):
#   avformat   demux/mux API (+file/data protocols)
#   avcodec    decode/encode API
#   avfilter   required companion of `cli` (upstream mkconfigs.js pairs them)
#   avbsf      bitstream-filter API (for the bsf-* entries below)
#   swresample audio conversion for the CLI transcode path (mp3 extraction)
#   audio-filters  aformat etc. auto-inserted by the ffmpeg CLI
FRAGMENTS='[
  "avformat",
  "avcodec",
  "avfilter",
  "avbsf",
  "swresample",
  "audio-filters",
  "demuxer-mpegts",
  "demuxer-hls",
  "demuxer-mp4",
  "demuxer-matroska",
  "demuxer-webm",
  "demuxer-mp3",
  "demuxer-aac",
  "demuxer-webvtt",
  "muxer-mp4",
  "muxer-matroska",
  "muxer-mp3",
  "muxer-webvtt",
  "parser-h264",
  "parser-hevc",
  "parser-aac",
  "parser-mpegaudio",
  "decoder-aac",
  "decoder-mp3",
  "decoder-webvtt",
  "decoder-libopus",
  "decoder-libvorbis",
  "encoder-libmp3lame",
  "encoder-movtext",
  "bsf-h264_mp4toannexb",
  "bsf-hevc_mp4toannexb",
  "bsf-aac_adtstoasc",
  "cli"
]'

# Fragment-name notes (docs/CONFIG.md):
#   demuxer-mp4/muxer-mp4 are real fragments covering mov+mp4 ("mov/mp4").
#   demuxer-webm is a real fragment (= matroska demuxer; "matroska + webm").
#   decoder-libopus/decoder-libvorbis are the repo's real fragments for
#   opus/vorbis decoding (upstream mkconfigs.js maps "opus"/"vorbis" here).
#   encoder-libmp3lame is a real fragment (builds LAME from source).
#   encoder-movtext: FFmpeg configure derives component names from
#   allcodecs.c symbols (ff_movtext_encoder -> "movtext"); the runtime codec
#   name is "mov_text" (-c:s mov_text). --enable-encoder=mov_text silently
#   matches nothing in configure.
#   Plain names (demuxer-hls, muxer-matroska, parser-*, decoder-aac, ...)
#   translate 1:1 into --enable-<kind>=<name> ffmpeg configure flags.

# ---------------------------------------------------------------------------
# Inner build: runs where emcc is available
# ---------------------------------------------------------------------------
do_build() {
    # $1 = scratch dir (clone/build), $2 = output dir (vendor)
    local BUILD_DIR="$1" OUT_DIR="$2"

    if command -v apt-get >/dev/null 2>&1; then
        apt-get update -qq
        apt-get install -y -qq make git curl ca-certificates xz-utils pkg-config patch python3
        command -v node >/dev/null 2>&1 || apt-get install -y -qq nodejs
    fi
    command -v emcc >/dev/null 2>&1 || { echo "emcc not found in this environment" >&2; exit 1; }
    command -v node >/dev/null 2>&1 || { echo "node not found in this environment" >&2; exit 1; }
    command -v make >/dev/null 2>&1 || { echo "make not found in this environment" >&2; exit 1; }

    git config --global --add safe.directory '*' >/dev/null 2>&1 || true

    mkdir -p "$BUILD_DIR" "$OUT_DIR"

    # 1. Fetch the pinned libav.js tag (always check out with LF endings;
    #    a Windows-side clone may have CRLF which breaks make/shell scripts)
    if [ -d "$BUILD_DIR/libav.js/.git" ]; then
        git -C "$BUILD_DIR/libav.js" config core.autocrlf false
        git -C "$BUILD_DIR/libav.js" fetch --tags --force origin
    else
        git clone https://github.com/Yahweasel/libav.js.git "$BUILD_DIR/libav.js"
    fi
    git -C "$BUILD_DIR/libav.js" checkout -f -B "libavjs-build" "$LIBAVJS_TAG"
    git -C "$BUILD_DIR/libav.js" reset --hard "$LIBAVJS_TAG"
    if grep -qU $'\r' "$BUILD_DIR/libav.js/Makefile" 2>/dev/null; then
        echo "CRLF working tree detected; re-cloning with LF"
        rm -rf "$BUILD_DIR/libav.js"
        git clone https://github.com/Yahweasel/libav.js.git "$BUILD_DIR/libav.js"
        git -C "$BUILD_DIR/libav.js" checkout -f -B "libavjs-build" "$LIBAVJS_TAG"
    fi

    cd "$BUILD_DIR/libav.js"

    # Windows-mounted checkouts may lack exec bits on helper scripts
    chmod +x tools/*.js tools/*.sh configs/*.js 2>/dev/null || true

    # 2. Generate the "remux" variant configuration from fragments
    ( cd configs && node ./mkconfig.js "$VARIANT" "$FRAGMENTS" )
    echo "== configs/configs/$VARIANT/ffmpeg-config.txt =="
    cat "configs/configs/$VARIANT/ffmpeg-config.txt"

    # 3. Build the wasm.mjs target (produces the .wasm.mjs + .wasm.wasm pair).
    #    `make build-<variant>` would additionally build asm.js/threaded/debug/
    #    frontend variants; the two deliverables are exactly this rule's output.
    VER="$(make -s print-version)"
    echo "== building dist/libav-$VER-$VARIANT.wasm.mjs =="
    make -j"$(nproc 2>/dev/null || echo 4)" "dist/libav-$VER-$VARIANT.wasm.mjs"

    # 4. Copy the artifacts to vendor/
    cp -f "dist/libav-$VER-$VARIANT.wasm.mjs" "$OUT_DIR/"
    cp -f "dist/libav-$VER-$VARIANT.wasm.wasm" "$OUT_DIR/"
    echo "== vendored =="
    ls -l "$OUT_DIR/libav-$VER-$VARIANT.wasm.mjs" "$OUT_DIR/libav-$VER-$VARIANT.wasm.wasm"
}

# ---------------------------------------------------------------------------
# Entry point
# ---------------------------------------------------------------------------
if [ "${1:-}" = "--inner" ]; then
    # Inside the emsdk container; /work and /vendor are bind mounts.
    do_build /work /vendor
    exit 0
fi

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
BUILD_DIR="$ROOT/tools/engine-build"
OUT_DIR="$ROOT/vendor"

if command -v emcc >/dev/null 2>&1 && [ "${FORCE_DOCKER:-}" != "1" ]; then
    # Already inside an emsdk-capable environment (e.g. WSL with emsdk active)
    do_build "$BUILD_DIR" "$OUT_DIR"
    exit 0
fi

# Otherwise: isolated container build. Falls back to plain emscripten/emsdk:latest
# if the pinned image is unavailable.
if ! command -v docker >/dev/null 2>&1; then
    echo "docker not found; install Docker Desktop or run inside WSL with emsdk" >&2
    exit 1
fi
docker info >/dev/null 2>&1 || {
    echo "docker daemon not running; start Docker Desktop (or use WSL fallback)" >&2
    exit 1
}

if ! docker manifest inspect "$EMSDK_IMAGE" >/dev/null 2>&1; then
    echo "image $EMSDK_IMAGE unavailable; falling back to emscripten/emsdk:latest" >&2
    EMSDK_IMAGE="emscripten/emsdk:latest"
fi

# On Git Bash / MSYS, keep docker arguments unmangled (/work, /vendor) and
# hand docker a Windows-style host path.
case "$(uname -s)" in
    MINGW*|MSYS*|CYGWIN*)
        export MSYS_NO_PATHCONV=1 MSYS2_ARG_CONV_EXCL='*'
        BUILD_DIR="$( (cd "$BUILD_DIR" && pwd -W) 2>/dev/null || echo "$BUILD_DIR" )"
        OUT_DIR="$( (cd "$OUT_DIR" && pwd -W) 2>/dev/null || echo "$OUT_DIR" )"
        ;;
esac

exec docker run --rm -i \
    -v "$BUILD_DIR:/work" \
    -v "$OUT_DIR:/vendor" \
    -e LIBAVJS_TAG="$LIBAVJS_TAG" \
    -e VARIANT="$VARIANT" \
    "$EMSDK_IMAGE" \
    bash -s -- --inner < "$0"
