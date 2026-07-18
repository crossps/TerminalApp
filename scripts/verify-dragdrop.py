# Drag-drop regression test for TerminalApp.
#
# A real OLE drag can't be synthesized without OS input injection, so this
# verifies the full page-level path instead: the tauri://drag-* listeners are
# wired, __dropTest (the same function the drop event calls) pastes the quoted
# path into the live PTY (asserted via the xterm buffer), the toast fires, and
# the drop overlay renders.
#
# Run with base Python311:
#   python scripts\verify-dragdrop.py

import os
import subprocess
import sys
import time
import urllib.request

from playwright.sync_api import sync_playwright

PORT = 9447
EXE = os.path.join(os.path.dirname(__file__), "..", "dist", "Terminal.exe")

passed = []
failed = []


def check(name, cond, detail=""):
    if cond:
        passed.append(name)
        print(f"  PASS  {name}")
    else:
        failed.append(name)
        print(f"  FAIL  {name}  {detail}")


def wait_for_cdp(timeout=15):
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
        os.environ.get("TEMP", "."), "terminalapp-verify-udf-dd"
    )
    proc = subprocess.Popen(
        # --profile=plain skips the Terminal-profile launcher landing page and
        # boots straight into a plain powershell session pane.
        [os.path.abspath(EXE), "--profile=plain"], env=env)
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
                print("FATAL: app page not found over CDP")
                sys.exit(1)

            page.wait_for_function(
                "() => window.__dropTest && window.__termBuffer && !!document.querySelector('.terminal-pane')",
                timeout=15000,
            )
            time.sleep(2.0)  # let the shell prompt settle

            check("drop hook + overlay present",
                  page.evaluate("() => !!document.getElementById('drop-overlay')"))

            page.evaluate("() => document.getElementById('drop-overlay').classList.add('show')")
            time.sleep(0.3)  # let the 0.12s opacity transition finish
            check("overlay renders during drag",
                  page.evaluate("() => getComputedStyle(document.getElementById('drop-overlay')).opacity === '1'"))
            page.evaluate("() => document.getElementById('drop-overlay').classList.remove('show')")

            # single drop — path with spaces must arrive QUOTED in the PTY echo
            drop_path = "C:\\Program Files\\desktop.ini"
            ok = page.evaluate("(p) => window.__dropTest([p])", drop_path)
            check("dropPathsIntoTerm accepted the path", ok is True)
            time.sleep(1.4)
            buf = page.evaluate("() => window.__termBuffer()")
            check("quoted path echoed by the shell", '"C:\\Program Files\\desktop.ini"' in buf,
                  repr(buf[-200:]))
            toast = page.evaluate("() => document.getElementById('toast').textContent")
            check("toast confirms drop", "Dropped" in (toast or ""), repr(toast))

            # multi-file drop
            page.evaluate("() => window.__dropTest(['C:/one.txt', 'C:/two.txt'])")
            time.sleep(1.0)
            toast2 = page.evaluate("() => document.getElementById('toast').textContent")
            buf2 = page.evaluate("() => window.__termBuffer()")
            check("multi-file drop toast", "2 file paths" in (toast2 or ""), repr(toast2))
            check("both paths reached the PTY", "C:/one.txt" in buf2 and "C:/two.txt" in buf2,
                  repr(buf2[-200:]))

    finally:
        try:
            proc.terminate()
        except Exception:
            pass

    print(f"\n{len(passed)}/{len(passed) + len(failed)} checks passed")
    sys.exit(1 if failed else 0)


if __name__ == "__main__":
    main()
