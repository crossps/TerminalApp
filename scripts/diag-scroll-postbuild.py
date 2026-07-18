# Post-build end-to-end check: launch the REBUILT ClaudeCode.exe (fix compiled in,
# NO in-page patching), let Claude boot, and assert the phantom over-scroll region
# is gone -- i.e. the wheel can't drag the viewport into empty space below Claude's
# one-screen UI. A broken binary boots with maxSt ~368; a fixed one ~0.
#
# Run with base Python311.

import os
import subprocess
import sys
import time
import urllib.request

from playwright.sync_api import sync_playwright

PORT = 9452
EXE = os.path.join(os.path.dirname(__file__), "..", "dist", "ClaudeCode.exe")

passed, failed = [], []
def check(name, cond, detail=""):
    (passed if cond else failed).append(name)
    print(f"  {'PASS' if cond else 'FAIL'}  {name}  {detail if not cond else ''}")


def wait_for_cdp(timeout=20):
    deadline = time.time() + timeout
    while time.time() < deadline:
        try:
            urllib.request.urlopen(f"http://127.0.0.1:{PORT}/json/version", timeout=2)
            return True
        except Exception:
            time.sleep(0.5)
    return False


def main():
    env = dict(os.environ)
    env["WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS"] = f"--remote-debugging-port={PORT}"
    env["WEBVIEW2_USER_DATA_FOLDER"] = os.path.join(
        os.environ.get("TEMP", "."), "terminalapp-postbuild-udf")
    proc = subprocess.Popen([os.path.abspath(EXE)], env=env)
    try:
        if not wait_for_cdp():
            print("FATAL: CDP endpoint never came up")
            sys.exit(1)
        with sync_playwright() as p:
            browser = p.chromium.connect_over_cdp(f"http://127.0.0.1:{PORT}")
            page = None
            for ctx in browser.contexts:
                for pg in ctx.pages:
                    if "tauri.localhost" in pg.url or "index.html" in pg.url:
                        page = pg
            if page is None:
                page = browser.contexts[0].pages[0]
            print(f"attached: {page.url}")
            print("waiting 12s for Claude to boot (fix should fire on startup writes)...")
            time.sleep(12)

            st_area = page.evaluate("document.querySelector('.xterm-scroll-area').offsetHeight")
            maxSt = page.evaluate("(() => { const vp = document.querySelector('.xterm-viewport');"
                                  " return Math.round(vp.scrollHeight - vp.clientHeight); })()")
            baseY = page.evaluate("tabs[0].sessions[0].term.buffer.active.baseY")
            length = page.evaluate("tabs[0].sessions[0].term.buffer.active.length")
            rows = page.evaluate("tabs[0].sessions[0].term.rows")
            print(f"\nscrollAreaH={st_area}  maxSt={maxSt}  baseY={baseY}  bufLength={length}  rows={rows}")
            check("no phantom over-scroll at boot (maxSt small)", maxSt <= 16, f"maxSt={maxSt}")

            # Wheel-down hard: with one-screen buffer the viewport must not move into void.
            page.evaluate(r"""(() => {
              const vp = document.querySelector('.xterm-viewport');
              for (let i = 0; i < 50; i++)
                vp.dispatchEvent(new WheelEvent('wheel', { deltaY: 120, bubbles: true, cancelable: true }));
            })()""")
            time.sleep(0.4)
            st = page.evaluate("Math.round(document.querySelector('.xterm-viewport').scrollTop)")
            vY = page.evaluate("tabs[0].sessions[0].term.buffer.active.viewportY")
            bY = page.evaluate("tabs[0].sessions[0].term.buffer.active.baseY")
            print(f"after wheel-down x50: scrollTop={st} viewportY={vY} baseY={bY}")
            check("wheel can't over-scroll past content", st <= 16, f"scrollTop={st}")
            check("viewportY == baseY", vY == bY, f"viewportY={vY} baseY={bY}")

            try:
                page.evaluate("appWindow.close()")
            except Exception:
                pass
            time.sleep(1)
    finally:
        if proc.poll() is None:
            proc.terminate()

    print(f"\n{len(passed)} passed, {len(failed)} failed")
    sys.exit(1 if failed else 0)


main()
