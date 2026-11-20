"""Threaded local HTTP server for e2e fixtures.

A real server matters: the extension's webRequest sniffer only sees genuine
network traffic. Supports HTTP Range requests (segment fetching).
"""

from __future__ import annotations

import functools
import threading
import time
import urllib.parse
from http.server import SimpleHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

FIXTURES = Path(__file__).resolve().parent.parent / "fixtures"

# Body pacing for the /slow/ route: small chunks with pauses keep a job in
# "downloading" for seconds even over loopback (deterministic cancel/stats
# windows — real transfer speeds finish these fixtures in milliseconds).
SLOW_CHUNK = 32 * 1024
SLOW_DELAY_S = 0.2


class RangeHandler(SimpleHTTPRequestHandler):
    """SimpleHTTPRequestHandler with byte-range support.

    Also emulates real-world manifest delivery quirks that plain static
    hosting does not cover:
    - ``/api/hls?...`` / ``/api/dash?...`` serve manifests from extension-less
      URLs with a generic content type (player-API style), the way real CDNs
      hide ``?format=m3u8`` playlists from URL sniffing;
    - ``*.m3u8?token=secret`` is gated on a page Referer (CDN hotlink
      protection) — tests the extension's request-header replay.
    """

    def send_head(self):  # noqa: ANN201
        parsed = urllib.parse.urlparse(self.path)
        query = urllib.parse.parse_qs(parsed.query)

        if "token" in query:
            referer = self.headers.get("Referer", "")
            if not referer.startswith(self._origin()):
                self.send_error(403, "Missing or wrong Referer")
                return None
            # Never let Chrome's HTTP cache mask a broken header replay:
            # the manifest must be re-fetched (and re-gated) every time.
            self._no_store = True

        if parsed.path.startswith("/api/"):
            return self._send_api(parsed.path.removeprefix("/api/").rstrip("/"))

        if parsed.path.startswith("/slow/"):
            return self._send_slow(Path(parsed.path.removeprefix("/slow/")))

        range_header = self.headers.get("Range")
        if not range_header:
            return super().send_head()

        path = self.translate_path(self.path)
        try:
            f = open(path, "rb")
        except OSError:
            self.send_error(404, "File not found")
            return None

        size = Path(path).stat().st_size
        start, end = parse_range(range_header, size)
        if start is None:
            f.close()
            self.send_error(416, "Invalid Range")
            return None

        f.seek(start)
        self.send_response(206)
        self.send_header("Content-Type", self.guess_type(path))
        self.send_header("Accept-Ranges", "bytes")
        self.send_header("Content-Range", f"bytes {start}-{end}/{size}")
        self.send_header("Content-Length", str(end - start + 1))
        self.end_headers()
        return _LimitedReader(f, end - start + 1)

    def _origin(self) -> str:
        host = self.headers.get("Host", "")
        return f"http://{host}"

    def _send_api(self, rel: str):  # noqa: ANN201
        """Player-API routes: manifests and their (relative) sub-resources.

        /api/hls        → hls/vod.m3u8          (extension-less manifest URL)
        /api/dash       → dash/muxed.mpd
        /api/seg0.ts    → hls/seg0.ts           (segments resolve against the
        /api/fixture.mp4→ dash/fixture.mp4       manifest URL's base path)
        """
        if rel in ("", "hls"):
            return self._send_fixture(Path("hls") / "vod.m3u8")
        if rel == "dash":
            return self._send_fixture(Path("dash") / "muxed.mpd")
        for prefix in ("hls", "dash"):
            if rel.startswith(prefix + "/"):
                return self._send_fixture(Path(prefix) / rel.removeprefix(prefix + "/"))
        for folder in ("hls", "dash"):
            if (FIXTURES / folder / rel).is_file():
                return self._send_fixture(Path(folder) / rel)
        self.send_error(404, "File not found")
        return None

    def end_headers(self) -> None:
        if getattr(self, "_no_store", False):
            self.send_header("Cache-Control", "no-store")
        super().end_headers()

    def _send_slow(self, relative: Path):  # noqa: ANN201
        """Serve a fixture file with a drip-fed body (slow-network emulation).

        Headers (Content-Length included) go out immediately so detection
        runs on response start; the body trickles in so downloads take
        seconds instead of milliseconds.
        """
        target = (FIXTURES / relative).resolve()
        if not str(target).startswith(str(FIXTURES.resolve())) or not target.is_file():
            self.send_error(404, "File not found")
            return None
        data = target.read_bytes()
        self.send_response(200)
        self.send_header("Content-Type", self.guess_type(str(target)))
        self.send_header("Accept-Ranges", "bytes")
        self.send_header("Content-Length", str(len(data)))
        self.end_headers()
        return _SlowReader(data)

    def _send_fixture(self, relative: Path):  # noqa: ANN201
        """Serve a file from the fixtures dir with a generic content type."""
        target = (FIXTURES / relative).resolve()
        if not str(target).startswith(str(FIXTURES.resolve())) or not target.is_file():
            self.send_error(404, "File not found")
            return None
        data = target.read_bytes()
        self.send_response(200)
        # Extension-less player-API responses: never a mpegurl/dash+xml type,
        # so only URL sniffing can classify them. Not cached: sniffed requests
        # must actually hit the network for webRequest to see them.
        self.send_header("Content-Type", "application/octet-stream")
        self.send_header("Cache-Control", "no-store")
        self.send_header("Content-Length", str(len(data)))
        self.end_headers()
        return _BytesReader(data)

    def log_message(self, *args):  # noqa: ANN002, ANN003
        pass  # keep test output clean


class _BytesReader:
    """File-like wrapper over in-memory bytes (API-style responses)."""

    def __init__(self, data: bytes):
        self._buf = data
        self._pos = 0

    def read(self, n: int = -1) -> bytes:
        if n is None or n < 0:
            n = len(self._buf) - self._pos
        chunk = self._buf[self._pos : self._pos + n]
        self._pos += len(chunk)
        return chunk

    def close(self) -> None:
        pass


class _SlowReader:
    """File-like wrapper that drip-feeds in-memory bytes (slow-network emulation)."""

    def __init__(self, data: bytes):
        self._buf = data
        self._pos = 0

    def read(self, n: int = -1) -> bytes:
        if self._pos >= len(self._buf):
            return b""
        if n is None or n < 0 or n > SLOW_CHUNK:
            n = SLOW_CHUNK
        time.sleep(SLOW_DELAY_S)
        chunk = self._buf[self._pos : self._pos + n]
        self._pos += len(chunk)
        return chunk

    def close(self) -> None:
        pass


class _LimitedReader:
    """File wrapper that serves at most `remaining` bytes (for Range)."""

    def __init__(self, f, remaining: int):
        self._f = f
        self._remaining = remaining

    def read(self, n: int = -1) -> bytes:
        if self._remaining <= 0:
            return b""
        if n < 0 or n > self._remaining:
            n = self._remaining
        data = self._f.read(n)
        self._remaining -= len(data)
        return data

    def close(self) -> None:
        self._f.close()


def parse_range(header: str, size: int) -> tuple[int | None, int]:
    """Parse 'bytes=start-end' (inclusive). Returns (None, 0) on garbage."""
    try:
        spec = header.split("=")[1].strip()
        start_s, _, end_s = spec.partition("-")
        start = int(start_s) if start_s else None
        end = int(end_s) if end_s else size - 1
        if start is None:
            # suffix range: last N bytes
            start = max(0, size - end)
            end = size - 1
        end = min(end, size - 1)
        if start > end or start < 0:
            return None, 0
        return start, end
    except (ValueError, IndexError):
        return None, 0


class _QuietServer(ThreadingHTTPServer):
    def handle_error(self, request, client_address):  # noqa: ANN001, ANN002
        pass  # clients canceling slow downloads close the socket mid-write


def start_server(directory: Path = FIXTURES) -> tuple[ThreadingHTTPServer, str]:
    """Start the fixture server on an ephemeral port. Returns (server, base_url)."""
    handler = functools.partial(RangeHandler, directory=str(directory))
    server = _QuietServer(("127.0.0.1", 0), handler)
    thread = threading.Thread(target=server.serve_forever, daemon=True)
    thread.start()
    base_url = f"http://127.0.0.1:{server.server_address[1]}"
    return server, base_url
