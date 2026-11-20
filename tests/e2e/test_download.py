"""E2E: full download pipeline (detect → popup Download → file saved).

Runs in ENGINE mode: the libav remux engine turns every source into a
proper container (mp4/mkv, stream copy), so outputs are verified with
ffprobe rather than byte-comparison. Subtitles are delivered as sidecar
.vtt files and ARE byte-compared.

NOTE: file NAMES cannot be asserted here — the CDP download behavior that
headless Chrome requires rewrites targets to GUID-based names (in real
Chrome the extension-requested names are kept; naming logic is covered by
unit tests and tests/e2e/verify_real_chrome.py).
"""

from __future__ import annotations

import time
from pathlib import Path

import pytest
from playwright.sync_api import expect

from conftest import (
    assert_av_media,
    load_slow_media,
    probe_media,
    requires_engine,
    tab_id_for,
    trigger_download,
    wait_for_downloads,
    wait_for_media,
)

FIXTURES = Path(__file__).resolve().parent.parent / "fixtures"

pytestmark = requires_engine


def wait_for_setting(service_worker, key: str, value, timeout_s: float = 5.0) -> None:
    """Wait until a settings patch from the popup reached chrome.storage.local."""
    deadline = time.time() + timeout_s
    while time.time() < deadline:
        try:
            stored = service_worker.evaluate("chrome.storage.local.get('settings')")
            if (stored.get("settings") or {}).get(key) == value:
                return
        except Exception:
            pass  # MV3 worker restarts mid-call; poll again
        time.sleep(0.1)
    raise AssertionError(f"setting {key} never became {value!r}")


def test_download_progressive(page, fixture_server, service_worker, ext_id):
    page.goto(f"{fixture_server}/pages/progressive.html")
    tab_id = tab_id_for(page, service_worker)
    wait_for_media(page, ext_id, tab_id)

    trigger_download(page)
    item = wait_for_downloads(service_worker)[0]

    saved = Path(item["filename"])
    assert saved.exists(), f"missing {saved}"
    assert_av_media(saved)

    # The completed download shows up in the popup history.
    page.goto(f"chrome-extension://{ext_id}/popup/popup.html?tabId={tab_id}")
    page.locator(".history-row").first.wait_for(state="attached", timeout=10_000)
    assert page.locator(".history-name").first.text_content() == saved.name


def test_download_via_page_context(page, context, fixture_server, service_worker, ext_id):
    """Download while the media page stays open: the body streams through the
    hosting frame's content script with the page's own identity (the point of
    the page transport). The popup runs in a SECOND tab so this tab is never
    navigated away (popup-as-tab navigation kills the media page and its
    content script — see wait_for_media). The short download wait enforces
    the fast path: a broken relay would burn 60s in the engine's stall
    watchdog before the fallback even starts."""
    page.goto(f"{fixture_server}/pages/progressive.html")
    tab_id = tab_id_for(page, service_worker)

    # Wait for detection WITHOUT opening the popup on this tab.
    deadline = time.time() + 10
    while time.time() < deadline:
        reg = service_worker.evaluate("chrome.storage.session.get('media_registry')")
        if any(t == tab_id and ms for t, ms in reg.get("media_registry") or []):
            break
        time.sleep(0.1)
    else:
        raise AssertionError("media was never detected")

    with context.expect_page() as popup_info:
        service_worker.evaluate(
            "([ext, tab]) => chrome.tabs.create({url: `chrome-extension://${ext}/popup/popup.html?tabId=${tab}`})",
            [ext_id, tab_id],
        )
    popup = popup_info.value
    popup.locator(".media-card").first.wait_for(state="attached", timeout=10_000)
    popup.locator(".media-card button.primary").first.click()

    item = wait_for_downloads(service_worker, timeout_ms=15_000)[0]
    saved = Path(item["filename"])
    assert saved.exists(), f"missing {saved}"
    assert_av_media(saved)
    popup.close()


def test_download_hls(page, fixture_server, service_worker, ext_id):
    page.goto(f"{fixture_server}/pages/hls.html")
    tab_id = tab_id_for(page, service_worker)
    wait_for_media(page, ext_id, tab_id)

    trigger_download(page)
    item = wait_for_downloads(service_worker)[0]

    saved = Path(item["filename"])
    assert saved.exists(), f"missing {saved}"
    assert_av_media(saved)  # remuxed from TS segments to mp4


def test_download_dash(page, fixture_server, service_worker, ext_id):
    page.goto(f"{fixture_server}/pages/dash.html")
    tab_id = tab_id_for(page, service_worker)
    wait_for_media(page, ext_id, tab_id)

    trigger_download(page)
    item = wait_for_downloads(service_worker)[0]

    saved = Path(item["filename"])
    assert saved.exists(), f"missing {saved}"
    assert_av_media(saved)


def test_download_hls_with_subtitle_sidecar(page, fixture_server, service_worker, ext_id):
    """Multi-output job: remuxed media plus a byte-exact subtitle sidecar."""
    page.goto(f"{fixture_server}/pages/hls-subs.html")
    tab_id = tab_id_for(page, service_worker)
    wait_for_media(page, ext_id, tab_id)

    trigger_download(page)
    items = wait_for_downloads(service_worker, count=2)
    contents = sorted((Path(i["filename"]).read_bytes() for i in items), key=len)

    expected_vtt = (FIXTURES / "hls" / "en.vtt").read_bytes()
    assert contents[0] == expected_vtt
    # The larger output is the remuxed media.
    media = max(items, key=lambda i: Path(i["filename"]).stat().st_size)
    assert_av_media(Path(media["filename"]))


def test_download_audio_mp3(page, fixture_server, service_worker, ext_id):
    """The Audio button extracts + transcodes the audio track to MP3."""
    page.goto(f"{fixture_server}/pages/progressive.html")
    tab_id = tab_id_for(page, service_worker)
    wait_for_media(page, ext_id, tab_id)

    page.locator(".media-card button.secondary").first.click()  # "Audio"
    page.wait_for_selector(".job", timeout=10_000)
    item = wait_for_downloads(service_worker)[0]

    saved = Path(item["filename"])
    assert saved.exists(), f"missing {saved}"
    info = probe_media(saved)
    types = {s["codec_type"] for s in info["streams"]}
    assert types == {"audio"}, f"expected audio only, got {types}"
    assert all(s["codec_name"] == "mp3" for s in info["streams"]), info["streams"]


def test_download_hls_split_renditions(page, fixture_server, service_worker, ext_id):
    """Video and audio live in separate playlists; the job merges them."""
    page.goto(f"{fixture_server}/pages/hls-split.html")
    tab_id = tab_id_for(page, service_worker)
    wait_for_media(page, ext_id, tab_id)

    trigger_download(page)
    item = wait_for_downloads(service_worker)[0]

    info = probe_media(Path(item["filename"]))
    types = {s["codec_type"] for s in info["streams"]}
    assert types == {"video", "audio"}, f"expected merged A/V, got {types}"


def test_download_audio_from_separate_rendition(page, fixture_server, service_worker, ext_id):
    """The Audio button must extract from the AUDIO rendition. Taking the
    video rendition instead finds no audio stream and fails the job."""
    page.goto(f"{fixture_server}/pages/hls-split.html")
    tab_id = tab_id_for(page, service_worker)
    wait_for_media(page, ext_id, tab_id)

    page.locator(".media-card button.secondary").first.click()  # "Audio"
    page.wait_for_selector(".job", timeout=10_000)
    item = wait_for_downloads(service_worker)[0]

    saved = Path(item["filename"])
    info = probe_media(saved)
    types = {s["codec_type"] for s in info["streams"]}
    assert types == {"audio"}, f"expected audio only, got {types}"
    assert all(s["codec_name"] == "mp3" for s in info["streams"]), info["streams"]


def test_download_hls_behind_referer_gate(page, fixture_server, service_worker, ext_id):
    """Hotlink-protected download: the media playlist AND every segment 403
    unless the request carries the page Referer, so the engine's own fetches
    must replay it via declarativeNetRequest — the detector's manifest fetch
    alone is not enough to complete the job."""
    page.goto(f"{fixture_server}/pages/hls-gated-dl.html")
    tab_id = tab_id_for(page, service_worker)
    wait_for_media(page, ext_id, tab_id)

    trigger_download(page)
    item = wait_for_downloads(service_worker)[0]

    assert_av_media(Path(item["filename"]))


def test_clear_canceled_downloads(page, fixture_server, service_worker, ext_id):
    """Live download stats + the "Clear canceled" button, on a slow download.

    Also exercises the expandable settings section: it starts collapsed and
    values set inside it still take effect.
    """
    load_slow_media(page, service_worker, ext_id, fixture_server)

    # Settings live in a collapsed <details> — hidden until the summary opens.
    summary = page.locator("#settings > summary")
    assert summary.is_visible()
    assert not page.locator("#setting-concurrency").is_visible()
    summary.click()
    page.locator("#setting-concurrency").fill("2")
    page.locator("#setting-concurrency").press("Tab")  # blur commits the change
    wait_for_setting(service_worker, "maxConcurrentDownloads", 2)

    # No canceled jobs yet → the button is hidden.
    assert not page.locator("#clear-canceled").is_visible()
    # Jobs persist across tests in the shared context (the list is global),
    # so count against a baseline instead of an absolute number.
    jobs_before = page.locator(".job").count()

    trigger_download(page)
    stats = page.locator(".job-stats").first
    stats.wait_for(state="attached", timeout=10_000)
    # Size, speed, and remaining time while downloading.
    expect(stats).to_contain_text("/")
    expect(stats).to_contain_text("/s")
    expect(stats).to_contain_text("left")

    # The drip keeps the job in "downloading" — the cancel cannot race it.
    page.locator(".job:has(.job-status.downloading) button", has_text="Cancel").first.click()
    page.locator(".job-status.canceled").wait_for(state="attached", timeout=10_000)

    # Clearing removes the row and hides the button again.
    clear = page.locator("#clear-canceled")
    assert clear.is_visible()
    clear.click()
    page.locator(".job-status.canceled").wait_for(state="detached", timeout=10_000)
    assert page.locator(".job").count() == jobs_before
    assert not clear.is_visible()

    # Restore the default for the shared browser context.
    page.locator("#setting-concurrency").fill("3")
    page.locator("#setting-concurrency").press("Tab")
    wait_for_setting(service_worker, "maxConcurrentDownloads", 3)
