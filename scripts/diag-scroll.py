# Scroll-geometry diagnostic for TerminalApp.
#
# Launches dist/Terminal.exe (plain PowerShell = deterministic content), attaches
# over CDP, dumps 300 numbered lines, then measures whether the xterm viewport can
# actually reach the very top (scrollTop 0 / viewportY 0) and the very bottom
# (scrollTop == max / viewportY == baseY) -- the user's "scroll gets stuck before
# either end" symptom -- and prints the full element geometry to spot any height
# desync between the pane / .xterm / viewport / screen.
#
# Run with base Python311:
#   python scripts\diag-scroll.py

import os
import subprocess
import sys
import time
import urllib.request

from playwright.sync_api import sync_playwright

PORT = 9446
EXE = os.path.join(os.path.dirname(__file__), "..", "dist", "Terminal.exe")


def wait_for_cdp(timeout=15):
    deadline = time.time() + timeout
    while time.time() < deadline:
        try:
            urllib.request.urlopen(f"http://127.0.0.1:{PORT}/json/version", timeout=2)
            return True
        except Exception:
            time.sleep(0.5)
    return False


GEOM_JS = r"""(() => {
  const t = tabs[0].sessions[0].term;
  const core = t._core;
  const pane = document.querySelector('.terminal-pane.active');
  const xterm = pane.querySelector('.xterm');
  const vp = pane.querySelector('.xterm-viewport');
  const screen = pane.querySelector('.xterm-screen');
  const scrollArea = pane.querySelector('.xterm-scroll-area');
  let cellH = null;
  try { cellH = core._renderService.dimensions.css.cell.height; } catch(e) {}
  const buf = t.buffer.active;
  return {
    rows: t.rows, cols: t.cols,
    cellH,
    bufLength: buf.length, baseY: buf.baseY, viewportY: buf.viewportY, cursorY: buf.cursorY,
    pane:   { ch: pane.clientHeight, oh: pane.offsetHeight },
    xterm:  { ch: xterm.clientHeight, oh: xterm.offsetHeight },
    vp:     { ch: vp.clientHeight, sh: vp.scrollHeight, st: Math.round(vp.scrollTop),
              maxSt: Math.round(vp.scrollHeight - vp.clientHeight) },
    screen: { ch: screen.clientHeight, oh: screen.offsetHeight },
    scrollArea: scrollArea ? { oh: scrollArea.offsetHeight } : null,
  };
})()"""


def main():
    env = dict(os.environ)
    env["WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS"] = f"--remote-debugging-port={PORT}"
    env["WEBVIEW2_USER_DATA_FOLDER"] = os.path.join(
        os.environ.get("TEMP", "."), "terminalapp-diag-udf"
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

            time.sleep(3)  # powershell banner/prompt

            # Dump 300 numbered lines so we have well past one screenful of scrollback.
            page.evaluate(
                "window.__TAURI__.core.invoke('pty_write', { tabId: tabs[0].sessions[0].ptyId, "
                "data: '1..300 | ForEach-Object { \"DIAGLINE_$_\" }\\r' })"
            )
            time.sleep(4)
            print("devicePixelRatio =", page.evaluate("window.devicePixelRatio"))

            geom0 = page.evaluate(GEOM_JS)
            print("\n--- geometry after dump (auto-scrolled to bottom) ---")
            for k, v in geom0.items():
                print(f"  {k:10} {v}")

            # cell-height sanity: rows*cellH vs viewport clientHeight vs screen height
            if geom0["cellH"]:
                expect = round(geom0["rows"] * geom0["cellH"])
                print(f"\n  rows*cellH = {expect}   vp.clientHeight = {geom0['vp']['ch']}   "
                      f"screen.offsetHeight = {geom0['screen']['oh']}   "
                      f"(gap vp-vs-screen = {geom0['vp']['ch'] - geom0['screen']['oh']})")

            # --- Can we reach the TOP? ---
            page.evaluate("tabs[0].sessions[0].term.scrollToTop()")
            time.sleep(0.4)
            top = page.evaluate(
                "({ st: Math.round(document.querySelector('.xterm-viewport').scrollTop), "
                "vY: tabs[0].sessions[0].term.buffer.active.viewportY })"
            )
            print(f"\n  scrollToTop()  -> scrollTop={top['st']} (want 0)   viewportY={top['vY']} (want 0)")

            # --- Wheel up from bottom: does the wheel itself reach the top? ---
            page.evaluate("tabs[0].sessions[0].term.scrollToBottom()")
            time.sleep(0.2)
            page.evaluate(r"""(() => {
              const vp = document.querySelector('.xterm-viewport');
              for (let i = 0; i < 60; i++) {
                vp.dispatchEvent(new WheelEvent('wheel', { deltaY: -120, bubbles: true, cancelable: true }));
              }
            })()""")
            time.sleep(0.5)
            wheelTop = page.evaluate(
                "({ st: Math.round(document.querySelector('.xterm-viewport').scrollTop), "
                "vY: tabs[0].sessions[0].term.buffer.active.viewportY })"
            )
            print(f"  wheel up x60   -> scrollTop={wheelTop['st']} (want 0)   viewportY={wheelTop['vY']} (want 0)")

            # --- Can we reach the BOTTOM? ---
            page.evaluate("tabs[0].sessions[0].term.scrollToBottom()")
            time.sleep(0.4)
            geomB = page.evaluate(GEOM_JS)
            print(f"\n  scrollToBottom() -> scrollTop={geomB['vp']['st']} (want maxSt={geomB['vp']['maxSt']})   "
                  f"viewportY={geomB['viewportY']} (want baseY={geomB['baseY']})")

            # --- Wheel down from top: does the wheel reach the bottom? ---
            page.evaluate("tabs[0].sessions[0].term.scrollToTop()")
            time.sleep(0.2)
            page.evaluate(r"""(() => {
              const vp = document.querySelector('.xterm-viewport');
              for (let i = 0; i < 60; i++) {
                vp.dispatchEvent(new WheelEvent('wheel', { deltaY: 120, bubbles: true, cancelable: true }));
              }
            })()""")
            time.sleep(0.5)
            wheelBot = page.evaluate(
                "({ st: Math.round(document.querySelector('.xterm-viewport').scrollTop), "
                "maxSt: Math.round(document.querySelector('.xterm-viewport').scrollHeight - "
                "document.querySelector('.xterm-viewport').clientHeight), "
                "vY: tabs[0].sessions[0].term.buffer.active.viewportY, baseY: tabs[0].sessions[0].term.buffer.active.baseY })"
            )
            print(f"  wheel down x60 -> scrollTop={wheelBot['st']} (want maxSt={wheelBot['maxSt']})   "
                  f"viewportY={wheelBot['vY']} (want baseY={wheelBot['baseY']})")

            # Is the LAST printed line actually visible at the bottom?
            lastVisible = page.evaluate(r"""(() => {
              const buf = tabs[0].sessions[0].term.buffer.active;
              // bottom visible row of the grid = viewportY + rows - 1
              const bottomRow = buf.viewportY + tabs[0].sessions[0].term.rows - 1;
              const out = [];
              for (let y = bottomRow; y > bottomRow - 4 && y >= 0; y--) {
                const line = buf.getLine(y);
                if (line) out.unshift(line.translateToString(true));
              }
              return out;
            })()""")
            print(f"\n  bottom 4 visible grid rows: {lastVisible}")

            try:
                page.evaluate("appWindow.close()")
            except Exception:
                pass
            time.sleep(1)
    finally:
        if proc.poll() is None:
            proc.terminate()


main()
