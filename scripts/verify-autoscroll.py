# End-to-end verification for middle-click autoscroll in TerminalApp.
#
# Launches dist/Terminal.exe with WebView2 remote debugging, attaches Playwright
# over CDP, fills the buffer with scrollback, then drives the autoscroll feature
# with synthetic middle-click + mousemove events (no OS input injection) and
# asserts the viewport actually scrolls, direction follows the pointer, the dead
# zone halts it, and any click exits cleanly.
#
# Run with the base Python311 (the one that has playwright):
#   python scripts\verify-autoscroll.py

import os
import subprocess
import sys
import time
import urllib.request

from playwright.sync_api import sync_playwright

PORT = 9445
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


def dispatch_mousedown(page, button, x, y):
    page.evaluate(
        """([button, x, y]) => {
            const pane = document.querySelector('.terminal-pane.active');
            pane.dispatchEvent(new MouseEvent('mousedown', {
                button, buttons: button === 1 ? 4 : 1,
                clientX: x, clientY: y, bubbles: true, cancelable: true
            }));
        }""",
        [button, x, y],
    )


def suppress_real_mouse(page):
    # The automated window may have the physical OS cursor parked over it, which
    # fires real mousemove events that fight our synthetic ones (it sat below
    # center here, biasing scroll-down). Install a capture-phase filter that drops
    # any mousemove we didn't tag, so only the test drives the pointer. Registered
    # before autoscroll's onMove (which start() adds), so it runs first.
    page.evaluate(
        """() => {
            if (window.__asSuppress) return;
            window.__asSuppress = (e) => { if (!e.__synthetic) e.stopImmediatePropagation(); };
            window.addEventListener('mousemove', window.__asSuppress, true);
        }"""
    )


def move_and_read(page, x, y):
    # Dispatch the synthetic move and read the resulting state in ONE synchronous
    # evaluate, so a stray real-cursor mousemove can't interleave between the
    # dispatch and the read. (onMove/setDir run synchronously inside dispatch.)
    return page.evaluate(
        """([x, y]) => {
            const ev = new MouseEvent('mousemove', { clientX: x, clientY: y, bubbles: true });
            ev.__synthetic = true;
            window.dispatchEvent(ev);
            const m = document.getElementById('autoscroll-marker');
            return {
                active: autoScrollActive,
                up: document.body.classList.contains('as-up'),
                down: document.body.classList.contains('as-down'),
                idle: document.body.classList.contains('as-idle'),
                upArrow: !!(m && m.querySelector('.up').classList.contains('on')),
                downArrow: !!(m && m.querySelector('.down').classList.contains('on')),
                viewportY: tabs[0].term.buffer.active.viewportY,
            };
        }""",
        [x, y],
    )


def scroll_for(page, x, y, seconds):
    # Hold the pointer at (x, y) for `seconds`, reasserting it every 100ms so the
    # physical cursor (which also fires real mousemove at the window) can't hijack
    # the direction mid-measure. rAF does the actual scrolling in between.
    deadline = time.time() + seconds
    while time.time() < deadline:
        page.evaluate(
            "([x, y]) => { const ev = new MouseEvent('mousemove', "
            "{ clientX: x, clientY: y, bubbles: true }); ev.__synthetic = true; "
            "window.dispatchEvent(ev); }",
            [x, y],
        )
        time.sleep(0.05)
    return viewport_y(page)


def viewport_y(page):
    return page.evaluate("tabs[0].term.buffer.active.viewportY")


def main():
    env = dict(os.environ)
    env["WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS"] = f"--remote-debugging-port={PORT}"
    env["WEBVIEW2_USER_DATA_FOLDER"] = os.path.join(
        os.environ.get("TEMP", "."), "terminalapp-verify-as-udf"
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
                page = browser.contexts[0].pages[0]
            print(f"attached: {page.url}")

            time.sleep(3)  # let powershell start
            try:
                page.bring_to_front()
            except Exception:
                pass

            check("tauri bridge present", page.evaluate("!!window.__TAURI__"))
            check("autoscroll wired", page.evaluate("typeof autoScrollActive !== 'undefined'"))

            # Wait for the PowerShell prompt before sending the command (a command
            # written before the shell is ready is dropped).
            for _ in range(30):
                if page.evaluate("""(() => {
                    const buf = tabs[0].term.buffer.active;
                    for (let y = 0; y < buf.length; y++) {
                        if (buf.getLine(y).translateToString().includes('PS ')) return true;
                    }
                    return false;
                })()"""):
                    break
                time.sleep(0.5)

            # Fill the buffer with plenty of scrollback to move through.
            page.evaluate(
                "window.__TAURI__.core.invoke('pty_write', "
                "{ tabId: tabs[0].sessions[0].ptyId, data: '1..400 | ForEach-Object { \"scrollline $_\" }\\r' })"
            )
            # wait until the buffer has real scrollback (baseY grows past a screen)
            base_y = 0
            for _ in range(40):
                base_y = page.evaluate("tabs[0].term.buffer.active.baseY")
                if base_y > 100:
                    break
                time.sleep(0.5)
            check("scrollback generated", base_y > 100, f"baseY={base_y}")

            # Park at the bottom; record the starting viewport line.
            page.evaluate("tabs[0].term.scrollToBottom()")
            time.sleep(0.3)
            bottom_y = viewport_y(page)
            check("starts at bottom", bottom_y >= 100, f"viewportY={bottom_y}")

            # Keep the physical OS cursor from fighting the synthetic pointer.
            suppress_real_mouse(page)

            # Origin near the vertical middle of the window.
            ox = page.evaluate("Math.floor(window.innerWidth / 2)")
            oy = page.evaluate("Math.floor(window.innerHeight / 2)")

            # Re-arm if a stray window blur (focus drift under CDP) stopped it.
            # This is a real exit trigger; in the test it's just environmental.
            def ensure_active():
                if page.evaluate("autoScrollActive") is not True:
                    dispatch_mousedown(page, 1, ox, oy)
                    time.sleep(0.1)

            # 1. Middle-click starts autoscroll and drops the marker. Retry past
            #    the focus-settle blur that can fire right after bring_to_front.
            activated = False
            for _ in range(6):
                if page.evaluate("autoScrollActive") is not True:
                    dispatch_mousedown(page, 1, ox, oy)
                time.sleep(0.25)
                if page.evaluate("autoScrollActive") is True:
                    activated = True
                    break
            check("middle-click activates autoscroll", activated)
            check("origin marker shown", page.evaluate("!!document.getElementById('autoscroll-marker')"))

            # 2. Move ABOVE the origin -> up-direction state + scroll up.
            ensure_active()
            r = move_and_read(page, ox, oy - 160)
            check("body shows up-cursor class", r["up"] is True, repr(r))
            check("up arrow highlighted", r["upArrow"] is True, repr(r))
            before_up = r["viewportY"]
            up_y = scroll_for(page, ox, oy - 160, 1.0)
            check("scrolls up when pointer above origin", up_y <= before_up - 10,
                  f"{before_up} -> {up_y}")

            # 3. Return to the dead zone -> idle state + scrolling halts.
            ensure_active()
            r = move_and_read(page, ox, oy)
            check("body shows idle-cursor class", r["idle"] is True, repr(r))
            idle_a = r["viewportY"]
            idle_b = scroll_for(page, ox, oy, 0.7)
            check("dead zone halts scrolling", abs(idle_b - idle_a) <= 3, f"{idle_a} -> {idle_b}")

            # 4. Move BELOW the origin -> down-direction state + scroll down.
            ensure_active()
            page.evaluate("tabs[0].term.scrollLines(-120)")  # make room below
            time.sleep(0.2)
            r = move_and_read(page, ox, oy + 160)
            check("body shows down-cursor class", r["down"] is True, repr(r))
            check("down arrow highlighted", r["downArrow"] is True, repr(r))
            before_down = r["viewportY"]
            down_y = scroll_for(page, ox, oy + 160, 1.0)
            check("scrolls down when pointer below origin", down_y >= before_down + 10,
                  f"{before_down} -> {down_y}")

            # 5. A click exits: marker gone, state cleared, cursor classes removed.
            dispatch_mousedown(page, 0, ox, oy)
            time.sleep(0.2)
            check("click exits autoscroll", page.evaluate("autoScrollActive") is False)
            check("marker removed on exit", page.evaluate("!document.getElementById('autoscroll-marker')"))
            check("cursor classes cleared on exit", page.evaluate(
                "!['as-up','as-down','as-idle'].some(c => document.body.classList.contains(c))"))

            try:
                page.evaluate("appWindow.close()")
            except Exception:
                pass
            time.sleep(1)

    finally:
        if proc.poll() is None:
            proc.terminate()

    print()
    print(f"{len(passed)} passed, {len(failed)} failed")
    sys.exit(1 if failed else 0)


main()
