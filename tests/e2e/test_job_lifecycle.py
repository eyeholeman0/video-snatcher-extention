"""E2E: job-lifecycle behaviour that must hold with and without the engine.

The cases run against a slow download: the crash/restart paths have to be
observed while a job is actually running, and the UI guard while progress
is actually arriving. None depend on the remux engine, so this module runs
in both modes.
"""

from __future__ import annotations

import time

from playwright.sync_api import Page

from conftest import live_sw, load_slow_media, trigger_download


def jobs_of(sw) -> list[dict]:
    return sw.evaluate("chrome.storage.session.get('download_jobs')").get("download_jobs") or []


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


def test_sw_restart_keeps_running_and_queued_jobs(
    page: Page, context, service_worker, ext_id, fixture_server
):
    """Killing the MV3 service worker mid-download must not lose work.

    The offscreen engine keeps running while the worker is dead, so the
    restarted worker must pick the running job back up (it used to mark it
    "interrupted" and drop the finished result — no file ever landed) and
    still start the queued job (the queue used to dead-end with no pump on
    startup).
    """
    load_slow_media(page, service_worker, ext_id, fixture_server)
    # The job queue is global to the shared context — cancel whatever earlier
    # tests left running (their slow downloads hold queue slots) so the queue
    # state below is ours alone. Terminal jobs are a no-op for cancelJob.
    page.evaluate(
        """async () => {
            const { download_jobs: jobs } = await chrome.storage.session.get("download_jobs");
            for (const j of jobs || []) {
                await chrome.runtime.sendMessage({
                    type: "ui:cancelJob", payload: { jobId: j.id },
                });
            }
        }"""
    )
    deadline = time.time() + 10
    while time.time() < deadline:
        active = [
            j
            for j in jobs_of(service_worker)
            if j["status"] in ("queued", "downloading", "finalizing")
        ]
        if not active:
            break
        time.sleep(0.1)
    else:
        raise AssertionError(f"queue never drained: {active}")

    # One queue slot, so the second job stays queued across the restart.
    # Go through the UI message: SettingsStore caches in the worker.
    page.evaluate(
        """() => chrome.runtime.sendMessage({
            type: "ui:updateSettings", payload: { maxConcurrentDownloads: 1 },
        })"""
    )
    deadline = time.time() + 5
    while time.time() < deadline:
        stored = service_worker.evaluate("chrome.storage.local.get('settings')")
        if (stored.get("settings") or {}).get("maxConcurrentDownloads") == 1:
            break
        time.sleep(0.1)
    else:
        raise AssertionError("concurrency setting never became 1")

    before = {j["id"] for j in jobs_of(service_worker)}
    # Stray completes must not satisfy the wait below: a crashed job's engine
    # result still lands a download later (the engine runs on regardless of
    # the SW's error mark) — count only downloads that appear after this.
    baseline = {
        i["id"]
        for i in service_worker.evaluate("chrome.downloads.search({ state: 'complete' })")
    }
    trigger_download(page)  # runs slowly (drip-fed body)
    trigger_download(page)  # waits in the queue
    deadline = time.time() + 10
    while time.time() < deadline:
        new = [j for j in jobs_of(service_worker) if j["id"] not in before]
        if len(new) >= 2 and {j["status"] for j in new} >= {"downloading", "queued"}:
            break
        time.sleep(0.1)
    else:
        raise AssertionError(f"expected one downloading and one queued job, got {new}")
    new_ids = {j["id"] for j in new}

    # Kill exactly the service-worker target via CDP — the offscreen engine
    # document (and its running download) is NOT touched.
    cdp = context.new_cdp_session(page)
    infos = cdp.send("Target.getTargets")["targetInfos"]
    sw_targets = [
        t for t in infos if t.get("type") == "service_worker" and ext_id in t.get("url", "")
    ]
    assert sw_targets, "service worker target not found"
    cdp.send("Target.closeTarget", {"targetId": sw_targets[0]["targetId"]})

    # The engine's progress messages revive the worker; both downloads must
    # land and both jobs must end "done" (not "interrupted").
    deadline = time.time() + 90
    while time.time() < deadline:
        sw = live_sw(context)  # the worker object dies with every restart
        jobs_now = {j["id"]: j for j in jobs_of(sw)}
        if any(jobs_now[j]["status"] in ("error", "canceled") for j in new_ids):
            break
        fresh = {
            i["id"]
            for i in sw.evaluate("chrome.downloads.search({ state: 'complete' })")
        } - baseline
        if len(fresh) >= 2 and all(jobs_now[j]["status"] == "done" for j in new_ids):
            break
        time.sleep(0.5)
    sw = live_sw(context)
    jobs = {j["id"]: j for j in jobs_of(sw)}
    for jid in new_ids:
        if jobs[jid]["status"] != "done":
            items = sw.evaluate("chrome.downloads.search({})")
            raise AssertionError(
                f"job {jid} ended as {jobs[jid]['status']}: {jobs[jid]}\n"
                f"downloads: {[(i['id'], i['state'], i.get('error')) for i in items]}"
            )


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
