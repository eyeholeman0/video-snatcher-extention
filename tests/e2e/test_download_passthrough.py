"""E2E: downloads WITHOUT the remux engine (passthrough mode).

In passthrough mode the fetched raw bytes ARE the delivered file, so the
saved file must match the source bytes exactly. These tests are skipped when
the engine is built — run them by hiding vendor/ and rebuilding:

    mv vendor vendor.bak && npm run build && python -m pytest tests/e2e -q
    mv vendor.bak vendor && npm run build

(A run with the engine present skips this module and runs the remux suite in
test_download.py instead; one browser context can only be in one mode.)
"""

from __future__ import annotations

from pathlib import Path

import pytest

from conftest import ENGINE_BUILT, tab_id_for, wait_for_downloads, wait_for_media

pytestmark = pytest.mark.skipif(
    ENGINE_BUILT, reason="passthrough mode only (the remux engine is built)"
)

FIXTURES = Path(__file__).resolve().parent.parent / "fixtures"


def test_progressive_is_saved_as_is(page, fixture_server, service_worker, ext_id):
    page.goto(f"{fixture_server}/pages/progressive.html")
    tab_id = tab_id_for(page, service_worker)
    wait_for_media(page, ext_id, tab_id)

    page.locator(".media-card button.primary").first.click()
    page.wait_for_selector(".job", timeout=10_000)
    item = wait_for_downloads(service_worker)[0]

    saved = Path(item["filename"])
    assert saved.read_bytes() == (FIXTURES / "fixture.mp4").read_bytes()


def test_hls_segments_are_concatenated_unmodified(page, fixture_server, service_worker, ext_id):
    """Passthrough HLS = the segments concatenated in order, nothing else:
    no re-containerising and no duplicated bytes from a rename copy."""
    page.goto(f"{fixture_server}/pages/hls.html")
    tab_id = tab_id_for(page, service_worker)
    wait_for_media(page, ext_id, tab_id)

    page.locator(".media-card button.primary").first.click()
    page.wait_for_selector(".job", timeout=10_000)
    item = wait_for_downloads(service_worker)[0]

    expected = b"".join(
        (FIXTURES / "hls" / f"seg{i}.ts").read_bytes() for i in range(3)
    )
    saved = Path(item["filename"])
    assert saved.read_bytes() == expected
