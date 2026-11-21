"""E2E: media detection appears in the popup for progressive / HLS / DASH."""

from __future__ import annotations

import re

from playwright.sync_api import expect

from conftest import tab_id_for, wait_for_media


def test_detects_progressive(page, fixture_server, service_worker, ext_id):
    page.goto(f"{fixture_server}/pages/progressive.html")
    page.wait_for_selector("#player")  # media request fires on load
    tab_id = tab_id_for(page, service_worker)
    assert tab_id >= 0

    wait_for_media(page, ext_id, tab_id)
    card = page.locator(".media-card").first
    expect(card.locator(".badge").first).to_have_text("progressive")
    expect(card.locator(".media-title")).to_contain_text("Progressive fixture")
    # Rich metadata: duration (page element), size (Content-Length).
    meta = card.locator(".media-meta")
    expect(meta).to_contain_text("0:03")
    assert re.search(r"\d+(\.\d+)? (KB|MB)", meta.text_content() or ""), meta.text_content()


def test_detects_hls(page, fixture_server, service_worker, ext_id):
    page.goto(f"{fixture_server}/pages/hls.html")
    tab_id = tab_id_for(page, service_worker)

    wait_for_media(page, ext_id, tab_id)
    card = page.locator(".media-card").first
    expect(card.locator(".badge").first).to_have_text("hls")
    # Duration computed from the playlist's EXTINF values.
    expect(card.locator(".media-meta")).to_contain_text("0:03")


def test_detects_dash(page, fixture_server, service_worker, ext_id):
    page.goto(f"{fixture_server}/pages/dash.html")
    tab_id = tab_id_for(page, service_worker)

    wait_for_media(page, ext_id, tab_id)
    card = page.locator(".media-card").first
    expect(card.locator(".badge").first).to_have_text("dash")
    expect(card.locator(".media-meta")).to_contain_text("0:03")


def test_child_playlist_is_not_a_duplicate(page, fixture_server, service_worker, ext_id):
    """A player fetching a master AND its child media playlist (plus page
    metadata) must yield exactly one media card. The child used to come
    back as a duplicate via metadata enrichment after dedup skipped it."""
    page.goto(f"{fixture_server}/pages/hls-dup.html")
    tab_id = tab_id_for(page, service_worker)

    wait_for_media(page, ext_id, tab_id)
    # Enrichment lands asynchronously after registration — give the
    # (formerly) duplicate re-add time to happen before counting.
    page.wait_for_timeout(2500)
    page.reload()  # re-render from the current broadcast state
    page.wait_for_timeout(500)
    assert page.locator(".media-card").count() == 1, "child playlist duplicated the master"


def test_detects_hls_from_player_api_url(page, fixture_server, service_worker, ext_id):
    """Real players hide manifests behind extension-less API URLs
    (?format=m3u8, generic content type) — only URL sniffing catches them."""
    page.goto(f"{fixture_server}/pages/hls-hidden.html")
    tab_id = tab_id_for(page, service_worker)

    wait_for_media(page, ext_id, tab_id)
    expect(page.locator(".media-card .badge").first).to_have_text("hls")


def test_detects_dash_from_player_api_url(page, fixture_server, service_worker, ext_id):
    """Same for DASH: ?format=mpd behind a generic content type."""
    page.goto(f"{fixture_server}/pages/dash-hidden.html")
    tab_id = tab_id_for(page, service_worker)

    wait_for_media(page, ext_id, tab_id)
    expect(page.locator(".media-card .badge").first).to_have_text("dash")


def test_detects_hls_behind_referer_gate(page, fixture_server, service_worker, ext_id):
    """Hotlink-protected manifest (403 without the page Referer): the
    extension's own manifest fetch must replay captured request headers."""
    page.goto(f"{fixture_server}/pages/hls-gated.html")
    tab_id = tab_id_for(page, service_worker)

    wait_for_media(page, ext_id, tab_id)
    expect(page.locator(".media-card .badge").first).to_have_text("hls")


def test_navigation_clears_the_list(page, fixture_server, service_worker, ext_id):
    """A new page load starts a new detection session — old entries clear."""
    page.goto(f"{fixture_server}/pages/progressive.html")
    page.wait_for_selector("#player")
    tab_id = tab_id_for(page, service_worker)
    wait_for_media(page, ext_id, tab_id)

    page.goto("about:blank")  # navigate the SAME tab (no new detections)
    page.goto(f"chrome-extension://{ext_id}/popup/popup.html?tabId={tab_id}")
    page.wait_for_selector("#empty-state", timeout=10_000)
    assert page.locator(".media-card").count() == 0


def test_empty_state_shows_without_media(page, ext_id):
    page.goto(f"chrome-extension://{ext_id}/popup/popup.html?tabId=999999")
    expect(page.locator("#empty-state")).to_be_visible()
    assert page.locator(".media-card").count() == 0
