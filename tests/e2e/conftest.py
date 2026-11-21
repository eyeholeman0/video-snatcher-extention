"""Shared e2e fixtures: Chromium with the unpacked extension + fixture server.

Playwright 1.65 gotchas baked in here:
- Extensions load headless ONLY via launch_persistent_context(channel="chromium")
- --load-extension and --disable-extensions-except need identical path strings
- accept_downloads=True is mandatory for download routing
- chrome.downloads API saves are NOT Playwright Download events — assert via
  chrome.downloads.search() evaluated in the service worker
"""

from __future__ import annotations

import json
import shutil
import subprocess
import sys
import time
from pathlib import Path

import pytest
from playwright.sync_api import BrowserContext, Page, sync_playwright

sys.path.insert(0, str(Path(__file__).resolve().parent))
from server import start_server  # noqa: E402

REPO = Path(__file__).resolve().parent.parent.parent
DIST = REPO / "dist"
VENV_PY = REPO / ".venv" / "Scripts" / "python.exe"

# The remux engine (vendor/) changes download outputs from passthrough raw
# bytes to proper containers; these tests run in engine mode and are skipped
# when the engine has not been built (see tools/build-engine.sh).
ENGINE_BUILT = any((REPO / "vendor").glob("libav-*-remux.wasm.mjs"))
FFPROBE = shutil.which("ffprobe")

requires_engine = pytest.mark.skipif(
    not ENGINE_BUILT or not FFPROBE,
    reason="remux engine or ffprobe missing (tools/build-engine.sh / ffmpeg)",
)


@pytest.fixture(scope="session", autouse=True)
def built_extension() -> Path:
    """Build the extension once per test session."""
    subprocess.run(
        ["node", "tools/build.mjs"],
        cwd=REPO,
        check=True,
        capture_output=True,
        text=True,
    )
    manifest = DIST / "manifest.json"
    assert manifest.exists(), f"build did not produce {manifest}"
    return DIST


@pytest.fixture(scope="session")
def fixture_server():
    server, base_url = start_server()
    yield base_url
    server.shutdown()


@pytest.fixture(scope="session")
def context(built_extension: Path, tmp_path_factory: pytest.TempPathFactory):
    """Chromium with the extension loaded (headless, isolated profile)."""
    user_data_dir = tmp_path_factory.mktemp("chromium-profile")
    downloads_dir = tmp_path_factory.mktemp("downloads")
    ext = built_extension.as_posix()

    with sync_playwright() as p:
        ctx = p.chromium.launch_persistent_context(
            user_data_dir=str(user_data_dir),
            channel="chromium",  # full build: headless extensions require it
            headless=True,
            # accept_downloads is deliberately False: with it True, Playwright
            # installs its own "allowAndName" download behavior (GUID-named
            # files) and renames chrome.downloads API saves. We don't need
            # Playwright Download events — assertions go through
            # chrome.downloads.search — so we set behavior ourselves below.
            accept_downloads=False,
            # downloads_path deliberately omitted (Playwright pairs it with
            # allowAndName renaming); CDP sets the download dir below.
            args=[
                f"--disable-extensions-except={ext}",
                f"--load-extension={ext}",
            ],
        )
        ctx._downloads_dir = downloads_dir  # type: ignore[attr-defined]
        # Headless Chrome cancels downloads unless a download behavior is set
        # (USER_CANCELED). The required CDP downloadPath mode rewrites the
        # target filenames to GUID-based names (extension-requested names are
        # only kept in real Chrome), so tests assert file content instead.
        cdp = ctx.new_cdp_session(ctx.new_page())
        cdp.send(
            "Browser.setDownloadBehavior",
            {"behavior": "allow", "downloadPath": str(downloads_dir), "eventsEnabled": True},
        )
        # Registration can lag; wait before tests fire requests.
        if not ctx.service_workers:
            ctx.wait_for_event("serviceworker", timeout=30_000)
        yield ctx
        ctx.close()


def live_sw(context: BrowserContext, timeout_s: float = 30.0):
    """The extension's service worker, alive right now.

    Re-resolved per call: a killed worker's Worker object never recovers,
    and an idle-suspended one fails evaluate() until it restarts.
    """
    deadline = time.time() + timeout_s
    while time.time() < deadline:
        for sw in context.service_workers:
            try:
                sw.evaluate("1")
                return sw
            except Exception:
                pass  # dead or restarting
        time.sleep(0.25)
    raise AssertionError("no live extension service worker")


@pytest.fixture()
def service_worker(context: BrowserContext):
    return live_sw(context)


@pytest.fixture(scope="session")
def ext_id(built_extension: Path, context: BrowserContext) -> str:
    return live_sw(context).url.split("/")[2]


@pytest.fixture(autouse=True)
def clean_downloads(service_worker):
    """chrome.downloads history persists per browser context; erase it so
    wait_for_downloads can't match a previous test's completed download."""
    service_worker.evaluate("chrome.downloads.erase({})")
    yield


@pytest.fixture()
def page(context: BrowserContext):
    """A fresh tab per test: closing it clears its registry entries
    (the SW listens to tabs.onRemoved)."""
    page = context.new_page()
    yield page
    page.close()


def tab_id_for(page: Page, service_worker, retries: int = 5) -> int:
    """Playwright doesn't expose Chrome tab ids; ask the service worker.

    Retried because MV3 service workers suspend after ~30s idle and a call
    in flight at suspension fails ("Service worker restarted").
    """
    url = page.url
    for _ in range(retries):
        try:
            found = service_worker.evaluate(
                """async (url) => {
                    const tabs = await chrome.tabs.query({});
                    const tab = tabs.find(t => (t.url || '').startsWith(url.split('#')[0]));
                    return tab ? tab.id : -1;
                }""",
                url,
            )
            if found >= 0:
                return found
        except Exception:
            pass
        page.wait_for_timeout(500)
    return -1


def wait_for_media(page: Page, ext_id: str, tab_id: int, count: int = 1, timeout_ms: int = 15_000) -> None:
    """Open the popup and wait until `count` media cards are rendered.

    Uses locator waits, NOT page.wait_for_function: extension pages ship a
    strict CSP without 'unsafe-eval', which blocks Playwright's string
    expression evaluation. Reloads once if nothing shows (state races).
    """
    page.goto(f"chrome-extension://{ext_id}/popup/popup.html?tabId={tab_id}")
    try:
        page.locator(".media-card").nth(count - 1).wait_for(
            state="attached", timeout=timeout_ms // 2
        )
    except Exception:
        page.reload()
        page.locator(".media-card").nth(count - 1).wait_for(
            state="attached", timeout=timeout_ms // 2
        )


def wait_for_downloads(service_worker, count: int = 1, timeout_ms: int = 60_000) -> list[dict]:
    """Poll chrome.downloads until `count` downloads complete."""
    return service_worker.evaluate(
        """async ([count, timeoutMs]) => {
            const deadline = Date.now() + timeoutMs;
            while (Date.now() < deadline) {
                const done = await chrome.downloads.search({ state: 'complete' });
                if (done.length >= count) return done;
                const failed = await chrome.downloads.search({ state: 'interrupted' });
                if (failed.length > 0) throw new Error('download interrupted: ' + failed[0].error);
                await new Promise(r => setTimeout(r, 500));
            }
            throw new Error('downloads did not complete in time');
        }""",
        [count, timeout_ms],
    )


def trigger_download(page: Page) -> None:
    """Click Download on the first media card and wait for its job row."""
    page.locator(".media-card button.primary").first.click()
    page.wait_for_selector(".job", timeout=10_000)


def load_slow_media(page: Page, service_worker, ext_id: str, fixture_server: str) -> int:
    """Load a page whose media is served slowly, and wait until it is detected.

    The /slow/ route drip-feeds the body: detection sees the response
    immediately, but the job stays "downloading" for seconds — long enough
    to observe live behaviour and to act on it deterministically.

    Returns the tab id. On return the popup is open on that tab.
    """
    page.goto(f"{fixture_server}/")
    tab_id = tab_id_for(page, service_worker)
    page.evaluate(
        """(base) => {
            const v = document.createElement('video');
            v.src = base + '/slow/fixture.mp4';
            v.autoplay = true;
            v.muted = true;
            document.body.append(v);
        }""",
        fixture_server,
    )
    # Detection is header-based; wait for the record before the popup
    # navigation (it cancels the page's own media fetch mid-flight).
    deadline = time.time() + 5
    while time.time() < deadline:
        reg = service_worker.evaluate("chrome.storage.session.get('media_registry')")
        if any(t == tab_id and ms for t, ms in reg.get("media_registry") or []):
            break
        time.sleep(0.1)
    else:
        raise AssertionError("slow media was never detected")
    wait_for_media(page, ext_id, tab_id)
    return tab_id


def probe_media(path: Path) -> dict:
    """ffprobe a file: streams + format info as JSON."""
    out = subprocess.run(
        [
            FFPROBE, "-v", "error", "-print_format", "json",
            "-show_format", "-show_streams", str(path),
        ],
        capture_output=True, text=True, check=True,
    )
    return json.loads(out.stdout)


def assert_av_media(path: Path, container: str = "mp4") -> None:
    """The remux engine output: a playable A/V container of ~3s."""
    info = probe_media(path)
    types = {s["codec_type"] for s in info["streams"]}
    assert {"video", "audio"} <= types, f"missing streams in {path}: {types}"
    assert container in info["format"]["format_name"], (
        f"expected {container}, got {info['format']['format_name']}"
    )
    duration = float(info["format"]["duration"])
    assert 2.5 <= duration <= 3.5, f"unexpected duration {duration}"
