"""E2E: core flows must not produce extension errors.

Chrome's chrome://extensions "Errors" button reports uncaught exceptions and
unhandled promise rejections from extension contexts — the exact surface the
user sees as "the extension has errors". This test hooks those in the service
worker and the popup page while driving detection → preview → download →
navigation, and asserts everything stays clean.
"""

from __future__ import annotations

from conftest import tab_id_for, wait_for_downloads

HOOK = """() => {
  // Persisted to chrome.storage.session: the MV3 worker can suspend and
  // restart mid-flow, losing in-memory state.
  const push = (s) => {
    try {
      chrome.storage.session.get('__vsErrors').then((d) => {
        const all = (d.__vsErrors || []).concat([s]);
        return chrome.storage.session.set({__vsErrors: all});
      }).catch(() => {});
    } catch {}
  };
  self.addEventListener('error', (e) => {
    push('uncaught: ' + ((e.error && e.error.stack) || e.message));
  });
  self.addEventListener('unhandledrejection', (e) => {
    const r = e.reason;
    push('unhandledrejection: ' + ((r && r.stack) || String(r)));
  });
  const orig = console.error.bind(console);
  console.error = (...a) => {
    push('console.error: ' + a.map((x) => (x && x.stack) || String(x)).join(' '));
    orig(...a);
  };
}"""


def test_core_flows_are_error_free(page, context, fixture_server, service_worker, ext_id):
    service_worker.evaluate("chrome.storage.session.remove('__vsErrors')")
    service_worker.evaluate("chrome.downloads.erase({})")
    service_worker.evaluate(HOOK)

    for fixture in ("progressive.html", "hls.html", "dash.html", "hls-hidden.html", "hls-gated.html"):
        page.goto(f"{fixture_server}/pages/{fixture}")
        page.wait_for_timeout(700)
    tab_id = tab_id_for(page, service_worker)

    popup = context.new_page()
    popup_errors: list[str] = []
    popup.on(
        "console",
        lambda m: popup_errors.append(f"console.{m.type}: {m.text[:300]}")
        if m.type in ("error", "warning")
        else None,
    )
    popup.on("pageerror", lambda e: popup_errors.append(f"pageerror: {str(e)[:400]}"))
    popup.goto(f"chrome-extension://{ext_id}/popup/popup.html?tabId={tab_id}")
    popup.locator(".media-card").first.wait_for(state="attached", timeout=15_000)

    # Preview path (hover) …
    popup.locator(".thumb").first.hover()
    popup.wait_for_timeout(2_500)
    # … download path (engine + chrome.downloads) …
    popup.locator(".media-card button.primary").first.click()
    popup.wait_for_selector(".job", timeout=10_000)
    try:
        wait_for_downloads(service_worker, timeout_ms=60_000)
    except Exception:
        import json

        jobs = service_worker.evaluate("chrome.storage.session.get('download_jobs')")
        dls = service_worker.evaluate("chrome.downloads.search({})")
        raise AssertionError(f"download failed; jobs={json.dumps(jobs)[:1500]} dls={json.dumps(dls)[:1500]}")
    # … clear-list + history paths …
    popup.locator("#clear-media").click()
    popup.wait_for_timeout(500)
    # … and popup close (releasePreview path).
    popup.close()
    page.goto("about:blank")
    page.wait_for_timeout(1_000)

    sw_errors = service_worker.evaluate(
        "chrome.storage.session.get('__vsErrors').then((d) => d.__vsErrors || [])"
    )
    assert sw_errors == [], f"service worker errors: {sw_errors}"
    assert popup_errors == [], f"popup errors: {popup_errors}"
