"""E2E: media detection appears in the popup for progressive / HLS / DASH."""

from __future__ import annotations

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


def test_detects_hls(page, fixture_server, service_worker, ext_id):
    page.goto(f"{fixture_server}/pages/hls.html")
    tab_id = tab_id_for(page, service_worker)

    wait_for_media(page, ext_id, tab_id)
    card = page.locator(".media-card").first
    expect(card.locator(".badge").first).to_have_text("hls")


def test_detects_dash(page, fixture_server, service_worker, ext_id):
    page.goto(f"{fixture_server}/pages/dash.html")
    tab_id = tab_id_for(page, service_worker)

    wait_for_media(page, ext_id, tab_id)
    card = page.locator(".media-card").first
    expect(card.locator(".badge").first).to_have_text("dash")


def test_empty_state_shows_without_media(page, ext_id):
    page.goto(f"chrome-extension://{ext_id}/popup/popup.html?tabId=999999")
    expect(page.locator("#empty-state")).to_be_visible()
    assert page.locator(".media-card").count() == 0
