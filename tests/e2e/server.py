"""Threaded local HTTP server for e2e fixtures.

A real server matters: the extension's webRequest sniffer only sees genuine
network traffic. Supports HTTP Range requests (segment fetching).
"""

from __future__ import annotations

import functools
import threading
from http.server import SimpleHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

FIXTURES = Path(__file__).resolve().parent.parent / "fixtures"


class RangeHandler(SimpleHTTPRequestHandler):
    """SimpleHTTPRequestHandler with byte-range support."""

    def send_head(self):  # noqa: ANN201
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

    def log_message(self, *args):  # noqa: ANN002, ANN003
        pass  # keep test output clean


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


def start_server(directory: Path = FIXTURES) -> tuple[ThreadingHTTPServer, str]:
    """Start the fixture server on an ephemeral port. Returns (server, base_url)."""
    handler = functools.partial(RangeHandler, directory=str(directory))
    server = ThreadingHTTPServer(("127.0.0.1", 0), handler)
    thread = threading.Thread(target=server.serve_forever, daemon=True)
    thread.start()
    base_url = f"http://127.0.0.1:{server.server_address[1]}"
    return server, base_url
