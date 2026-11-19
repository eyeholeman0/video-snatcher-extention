"""Real-browser verification of download filenames (and full pipeline).

The headless pytest harness cannot check the names chrome.downloads saves
under (its CDP download mode rewrites targets to GUID names). This script
runs the pipeline in a real download environment where the extension's
requested names are kept:

  default       headful Playwright Chromium (works out of the box)
  --real        your installed Chrome with the tst-profile clone
                (Chrome 137+ ignores --load-extension on Stable, so the
                extension must be loaded ONCE manually in tst-profile via
                chrome://extensions → Developer mode → Load unpacked →
                the repo's dist/ folder; it then persists in the profile)

Usage:  .venv/Scripts/python tests/e2e/verify_real_chrome.py [--real]
Notes:
- For --real: close Chrome first (profile lock). The tst-profile is cloned
  into a temp user-data-dir (Chrome refuses --remote-debugging-port on the
  default one).
- Downloaded test files are deleted after verification.
"""

from __future__ import annotations

import json
import os
import shutil
import subprocess
import sys
import time
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))
from playwright.sync_api import sync_playwright
from server import start_server

REPO = Path(__file__).resolve().parent.parent.parent
DIST = REPO / "dist"
CHROME = Path(os.environ.get("PROGRAMFILES", r"C:\Program Files")) / r"Google\Chrome\Application\chrome.exe"
USER_DATA = Path(os.environ["LOCALAPPDATA"]) / r"Google\Chrome\User Data"
PROFILE_NAME = "tst-profile"
DEBUG_PORT = 9333
FIXTURES = REPO / "tests" / "fixtures"


def find_profile_dir() -> str:
    state = json.loads((USER_DATA / "Local State").read_text("utf-8"))
    for dir_name, info in (state.get("profile", {}).get("info_cache") or {}).items():
        if info.get("name") == PROFILE_NAME:
            return dir_name
    raise SystemExit(f"profile {PROFILE_NAME!r} not found in {USER_DATA}")


def chrome_running() -> bool:
    out = subprocess.run(
        ["tasklist", "/FI", "IMAGENAME eq chrome.exe"],
        capture_output=True, text=True, shell=True,
    ).stdout
    return "chrome.exe" in out.lower()


def registered_extension_ids(profile_path: Path) -> list[str]:
    """Unpacked extension ids from the profile's Preferences file."""
    try:
        prefs = json.loads((profile_path / "Preferences").read_text("utf-8", errors="ignore"))
        return list((prefs.get("extensions", {}).get("settings", {}) or {}).keys())
    except Exception:
        return []


def find_snatcher_ext_id(ctx, candidate_ids: list[str] | None = None) -> str | None:
    """Locate the extension by opening candidate popup pages.

    A pre-registered MV3 extension's service worker does NOT auto-start at
    browser launch (no onInstalled), so CDP service-worker targets are an
    unreliable signal here — but opening the popup identifies the extension
    AND wakes its service worker. Candidates come from the profile's
    Preferences and/or live CDP targets.
    """
    probe = ctx.pages[0] if ctx.pages else ctx.new_page()
    cdp = ctx.new_cdp_session(probe)
    tried: set[str] = set(candidate_ids or [])
    deadline = time.time() + 30
    while time.time() < deadline:
        ids = list(tried)
        for t in cdp.send("Target.getTargets").get("targetInfos", []):
            url = t.get("url", "")
            if url.startswith("chrome-extension://") and url.split("/")[2] not in tried:
                ids.append(url.split("/")[2])
        for ext_id in ids:
            tried.add(ext_id)
            try:
                probe.goto(f"chrome-extension://{ext_id}/popup/popup.html?tabId=1", timeout=5000)
                if "Video Snatcher" in (probe.title() or ""):
                    return ext_id
            except Exception:
                continue  # not our extension (no popup page)
        time.sleep(1)
    return None


def wait_complete(api, count: int = 1, timeout_s: float = 60.0) -> list[dict]:
    deadline = time.time() + timeout_s
    while time.time() < deadline:
        done = api("chrome.downloads.search({ state: 'complete' })")
        if len(done) >= count:
            return done
        failed = api("chrome.downloads.search({ state: 'interrupted' })")
        if failed:
            raise SystemExit(f"download interrupted: {failed[0]}")
        time.sleep(0.5)
    raise SystemExit("download did not complete in time")


def run_scenarios(ctx, base_url: str, strict_names: bool, candidate_ids: list[str] | None = None) -> bool:
    ext_id = find_snatcher_ext_id(ctx, candidate_ids)
    if ext_id is None:
        print("FAIL  Video Snatcher not found "
              "(for --real: load dist/ manually via chrome://extensions first)")
        return False
    print(f"extension loaded, id={ext_id}")

    results: list[tuple[str, bool, str]] = []

    # The popup page doubles as our control channel (full chrome.* API).
    control = ctx.new_page()
    control.goto(f"chrome-extension://{ext_id}/popup/popup.html?tabId=1")

    def api(expr: str):
        return control.evaluate(expr)

    # ── Scenario 1: progressive download keeps its requested name ──
    page = ctx.new_page()
    page.goto(f"{base_url}/pages/progressive.html")
    page.wait_for_selector("#player")
    tab_id = control.evaluate(
        """async () => {
            const tabs = await chrome.tabs.query({});
            const tab = tabs.find(t => (t.url || '').includes('/pages/'));
            return tab ? tab.id : -1;
        }"""
    )
    popup = control  # reuse: reload with the right tabId
    popup.goto(f"chrome-extension://{ext_id}/popup/popup.html?tabId={tab_id}")
    popup.locator(".media-card").first.wait_for(state="attached", timeout=15_000)
    shot = Path(os.environ["TEMP"]) / "video-snatcher-popup.png"
    popup.screenshot(path=str(shot), full_page=True)
    print(f"popup screenshot: {shot}")

    popup.locator(".media-card button.primary").first.click()
    popup.wait_for_selector(".job", timeout=10_000)
    item = wait_complete(api)[0]
    saved = Path(item["filename"])
    if strict_names:
        results.append(("progressive name", saved.name == "Progressive fixture.mp4", repr(saved.name)))
    else:
        # Playwright's download modes rewrite targets to GUID names; the
        # requested name is only observable in a plain browser (use --real).
        print(f"INFO  progressive saved as {saved.name!r} (name check needs --real)")
    results.append(("progressive exists", saved.exists(), str(saved)))

    # ── Scenario 2: multi-output names (media + subtitle sidecar) ──
    api("chrome.downloads.erase({})")
    page.goto(f"{base_url}/pages/hls-subs.html")
    tab_id = control.evaluate(
        """async () => {
            const tabs = await chrome.tabs.query({});
            const tab = tabs.find(t => (t.url || '').includes('/pages/'));
            return tab ? tab.id : -1;
        }"""
    )
    popup.goto(f"chrome-extension://{ext_id}/popup/popup.html?tabId={tab_id}")
    popup.locator(".media-card").first.wait_for(state="attached", timeout=15_000)
    popup.locator(".media-card button.primary").first.click()
    items = wait_complete(api, count=2)
    names = sorted(Path(i["filename"]).name for i in items)
    if strict_names:
        results.append((
            "multi-output names",
            names == ["HLS subs fixture loaded.en.vtt", "HLS subs fixture loaded.mp4"],
            f"{names}",
        ))
    else:
        print(f"INFO  multi-output saved as {names} (name check needs --real)")
    results.append(("multi-output count", len(items) == 2, f"{len(items)} files"))

    for i in items:
        Path(i["filename"]).unlink(missing_ok=True)

    print("\n=== RESULTS ===")
    all_ok = True
    for label, ok, detail in results:
        print(f"{'PASS' if ok else 'FAIL'}  {label}: {detail}")
        all_ok = all_ok and ok
    if all_ok:
        print("all real-browser checks passed")
    return all_ok


def main() -> None:
    assert (DIST / "manifest.json").exists(), "run `npm run build` first"
    server, base_url = start_server()
    real = "--real" in sys.argv

    try:
        with sync_playwright() as p:
            if real:
                assert CHROME.exists(), f"Chrome not found at {CHROME}"
                if chrome_running():
                    raise SystemExit("Chrome is running — close it first.")
                profile_dir = find_profile_dir()
                print(f"using profile {PROFILE_NAME!r} = {profile_dir}")
                # Chrome silently IGNORES --remote-debugging-port when the
                # user-data-dir is the default one (explicit flag or not), so
                # clone the test profile to a temp user-data-dir. Unpacked
                # extension registration survives the copy (we probe the
                # popup pages directly instead of waiting for the SW).
                tmp_ud = Path(os.environ["TEMP"]) / f"vs-realchrome-{os.getpid()}"
                if tmp_ud.exists():
                    shutil.rmtree(tmp_ud)
                shutil.copytree(USER_DATA / profile_dir, tmp_ud / profile_dir)
                shutil.copy(USER_DATA / "Local State", tmp_ud / "Local State")
                candidates = registered_extension_ids(tmp_ud / profile_dir)
                print(f"registered extensions in clone: {candidates}")
                chrome = subprocess.Popen(
                    [
                        str(CHROME),
                        f"--user-data-dir={tmp_ud}",
                        f"--profile-directory={profile_dir}",
                        f"--remote-debugging-port={DEBUG_PORT}",
                        "--no-first-run",
                        "--no-default-browser-check",
                        "--new-window",
                        "about:blank",
                    ]
                )
                try:
                    # Chrome (with the profile's extension) takes a few
                    # seconds to open the debug port — retry until it does.
                    browser = None
                    deadline = time.time() + 45
                    while time.time() < deadline and browser is None:
                        if chrome.poll() is not None:
                            raise SystemExit(
                                f"Chrome exited early (code {chrome.returncode}) — "
                                "is the cloned profile intact?"
                            )
                        try:
                            browser = p.chromium.connect_over_cdp(f"http://127.0.0.1:{DEBUG_PORT}")
                        except Exception:
                            time.sleep(1)
                    if browser is None:
                        raise SystemExit(f"could not connect to Chrome on :{DEBUG_PORT}")
                    ok = run_scenarios(
                        browser.contexts[0], base_url, strict_names=True, candidate_ids=candidates
                    )
                finally:
                    chrome.terminate()
                    shutil.rmtree(tmp_ud, ignore_errors=True)
            else:
                # Headful Chromium: real download behavior, no name rewriting.
                user_data_dir = Path(os.environ["TEMP"]) / f"vs-headful-{os.getpid()}"
                ctx = p.chromium.launch_persistent_context(
                    user_data_dir=str(user_data_dir),
                    channel="chromium",
                    headless=False,
                    # False CANCELS downloads headful (save-prompt policy);
                    # True completes them (GUID-renamed by Playwright's mode).
                    accept_downloads=True,
                    args=[
                        f"--disable-extensions-except={DIST.as_posix()}",
                        f"--load-extension={DIST.as_posix()}",
                    ],
                )
                try:
                    ok = run_scenarios(ctx, base_url, strict_names=False)
                finally:
                    ctx.close()
                    shutil.rmtree(user_data_dir, ignore_errors=True)

        if not ok:
            raise SystemExit(1)
    finally:
        server.shutdown()


if __name__ == "__main__":
    main()
