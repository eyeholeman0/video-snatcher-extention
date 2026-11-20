"""E2E: job-lifecycle behaviour that must hold with and without the engine.

Both cases run against a slow download: the crash path has to be observed
while a job is actually running, and the UI guard while progress is
actually arriving. Neither depends on the remux engine, so this module runs
in both modes.
"""

from __future__ import annotations

import time

from playwright.sync_api import Page

from conftest import load_slow_media, trigger_download


def test_engine_crash_fails_the_job_and_frees_the_queue(
    page: Page, service_worker, ext_id, fixture_server
):
    """A worker crash reports in with an empty job id (see offscreen/index.ts).

    The jobs it was running must fail immediately instead of holding their
    queue slots forever — the whole queue used to stall silently.
    """
    load_slow_media(page, service_worker, ext_id, fixture_server)
    trigger_download(page)
    page.locator(".job-status.downloading").wait_for(state="attached", timeout=10_000)

    # Exactly what the offscreen document sends when the worker dies.
    page.evaluate(
        """() => chrome.runtime.sendMessage({
            type: "engine:error",
            payload: { jobId: "", message: "worker crashed" },
        })"""
    )

    # The orphaned job fails instead of sitting at a percentage forever.
    page.locator(".job-status.error").wait_for(state="attached", timeout=10_000)

    # Its queue slot was freed: a new job can still start and run.
    trigger_download(page)
    page.locator(".job-status.downloading").wait_for(state="attached", timeout=10_000)


def test_settings_survive_live_progress(page: Page, service_worker, ext_id, fixture_server):
    """Typing in a settings field while a download runs must not be undone by
    the progress broadcasts — each one used to rebuild the whole form and
    snap the field back to its stored value."""
    load_slow_media(page, service_worker, ext_id, fixture_server)
    trigger_download(page)
    page.locator(".job-stats").first.wait_for(state="attached", timeout=10_000)

    page.locator("#settings > summary").click()
    field = page.locator("#setting-template")
    field.click()
    page.keyboard.press("Control+a")
    page.keyboard.type("draft-title", delay=20)

    # Long enough for several progress broadcasts to reach the popup.
    time.sleep(2)
    assert field.input_value() == "draft-title"
