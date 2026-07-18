# Verify mouse-wheel scrolling works with the DOM renderer using REAL (trusted)
# wheel events. Launches dist/Terminal.exe, dumps 300 lines, then drives
# Playwright's page.mouse.wheel over the terminal center and asserts the buffer
# scrolls up into scrollback and back down to the bottom in single (not doubled)
# steps. (Synthetic dispatched WheelEvents don't trigger native scroll, so they
# can't test this — only trusted mouse.wheel can.)
#
# Run with base Python311:
#   python scripts\verify-wheel.py
import os, subprocess, sys, time, urllib.request
from playwright.sync_api import sync_playwright
try:
    sys.stdout.reconfigure(encoding="utf-8", errors="replace")
except Exception:
    pass

PORT = 9449
EXE = os.path.join(os.path.dirname(__file__), "..", "dist", "Terminal.exe")


def wait_cdp(t=20):
    d = time.time() + t
    while time.time() < d:
        try:
            urllib.request.urlopen(f"http://127.0.0.1:{PORT}/json/version", timeout=2)
            return True
        except Exception:
            time.sleep(0.5)
    return False


def vy(page):
    return page.evaluate("tabs[0].term.buffer.active.viewportY")


def main():
    env = dict(os.environ)
    env["WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS"] = f"--remote-debugging-port={PORT}"
    env["WEBVIEW2_USER_DATA_FOLDER"] = os.path.join(os.environ.get("TEMP", "."), "terminalapp-wheel-udf")
    proc = subprocess.Popen(
        # --profile=plain skips the Terminal-profile launcher landing page and
        # boots straight into a plain powershell session pane.
        [os.path.abspath(EXE), "--profile=plain"], env=env)
    rc = 0

    def chk(cond, msg):
        nonlocal rc
        print(("  OK: " if cond else "  !! FAIL: ") + msg)
        if not cond:
            rc = 1

    try:
        if not wait_cdp():
            print("FATAL: no CDP")
            sys.exit(1)
        with sync_playwright() as pw:
            b = pw.chromium.connect_over_cdp(f"http://127.0.0.1:{PORT}")
            page = None
            for ctx in b.contexts:
                for pg in ctx.pages:
                    if "tauri.localhost" in pg.url or "index.html" in pg.url:
                        page = pg
            page = page or b.contexts[0].pages[0]
            print("attached:", page.url)
            for _ in range(40):
                if page.evaluate("(()=>{try{return !!(tabs&&tabs[0]&&tabs[0].term)}catch(e){return false}})()"):
                    break
                time.sleep(0.25)
            time.sleep(1.5)
            page.evaluate(
                "window.__TAURI__.core.invoke('pty_write', { tabId: tabs[0].sessions[0].ptyId, "
                "data: '1..300 | ForEach-Object { \"WHEEL_$_\" }\\r' })"
            )
            time.sleep(3)

            geo = page.evaluate(
                "(()=>{const r=document.querySelector('.terminal-pane').getBoundingClientRect();"
                "let cell=16;try{cell=tabs[0].term._core._renderService.dimensions.css.cell.height}catch(e){}"
                "return {cx:Math.round(r.left+r.width/2),cy:Math.round(r.top+r.height/2),cell,"
                "baseY:tabs[0].term.buffer.active.baseY}})()"
            )
            cx, cy, cell, bY = geo["cx"], geo["cy"], geo["cell"], geo["baseY"]
            print(f"  center=({cx},{cy}) cellH={cell} baseY={bY}")
            page.mouse.move(cx, cy)

            page.evaluate("tabs[0].term.scrollToBottom()")
            time.sleep(0.3)
            start = vy(page)
            chk(start == bY, f"starts at bottom (viewportY={start}, baseY={bY})")

            # single wheel up ~ -160px → should move ~round(160/cell) lines, ONCE
            page.mouse.wheel(0, -160)
            time.sleep(0.45)
            after1 = vy(page)
            moved = start - after1
            exp = round(160 / cell)
            print(f"  one wheel up(-160): viewportY {start}->{after1}  moved={moved} (expect ~{exp})")
            chk(moved > 0, "wheel up scrolls UP into scrollback")
            chk(abs(moved - exp) <= 3, f"single step (~{exp} lines, not doubled); got {moved}")

            for _ in range(20):
                page.mouse.wheel(0, -240)
            time.sleep(0.6)
            top = vy(page)
            chk(top == 0, f"repeated wheel up reaches the TOP (viewportY={top})")

            for _ in range(30):
                page.mouse.wheel(0, 240)
            time.sleep(0.6)
            bot = vy(page)
            chk(bot == bY, f"repeated wheel down reaches the BOTTOM (viewportY={bot}, baseY={bY})")

            try:
                page.evaluate("appWindow.close()")
            except Exception:
                pass
            time.sleep(1)
    finally:
        if proc.poll() is None:
            proc.terminate()
    print("\nRESULT:", "PASS" if rc == 0 else "FAIL")
    sys.exit(rc)


main()
