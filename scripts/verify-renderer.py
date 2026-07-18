# Verify the default (canvas) renderer: it must be an ATLAS renderer so block-element
# glyphs tile, AND it must still render font-fallback glyphs (⚒) + box-drawing intact.
#
# Background / why the gate is "atlas renderer active": the AI TUIs draw their startup
# mark as a raster of block-element glyphs (U+2580-259F: full █, half ▌▐, quadrants
# ▘▝▛▜). The canvas & WebGL renderers custom-draw those as exact cell-filling vector
# shapes (xterm CustomGlyphs) so they tile seamlessly; the DOM renderer draws them as
# plain font text and Cascadia Mono's HALF/QUADRANT glyphs don't fill their cells, so
# the logo seams into a garbled "crab" (bug 2026-06-30, fixed by defaulting to canvas).
# (NB: plain FULL blocks █ happen to tile even under DOM, so a full-block pixel probe
# can't catch this — the renderer-type gate is the meaningful check.) The block-logo
# art + ⚒ are rendered and screenshotted so the tiling can also be eyeballed.
#
# Run with base Python311:
#   python scripts\verify-renderer.py

import os
import subprocess
import sys
import time
import urllib.request

from playwright.sync_api import sync_playwright

try:
    sys.stdout.reconfigure(encoding="utf-8", errors="replace")
except Exception:
    pass

PORT = 9447
EXE = os.path.join(os.path.dirname(__file__), "..", "dist", "Terminal.exe")
OUT = os.environ.get("RVOUT", os.path.dirname(__file__))

passed, failed = [], []
def check(name, cond, detail=""):
    (passed if cond else failed).append(name)
    print(f"  {'PASS' if cond else 'FAIL'}  {name}  {('— ' + detail) if (detail and not cond) else ''}")


def wait_for_cdp(timeout=20):
    deadline = time.time() + timeout
    while time.time() < deadline:
        try:
            urllib.request.urlopen(f"http://127.0.0.1:{PORT}/json/version", timeout=2)
            return True
        except Exception:
            time.sleep(0.5)
    return False


# The real Claude logo art (quadrants/halves/full) for the screenshot, then the ⚒
# fallback header + box-drawing, then 200 lines so scroll can be eyeballed.
TEST_JS = r"""(() => {
  const t = tabs[0].term;
  t.write('\x1b[3J\x1b[2J\x1b[H');
  const O='\x1b[38;2;215;119;87m', R='\x1b[0m';
  t.write(O+' ▐▛███▜▌'+R+'   Claude-style block logo (must be SOLID, no seams)\r\n');
  t.write(O+'▝▜█████▛▘'+R+'\r\n');
  t.write(O+'  ▘▘ ▝▝'+R+'\r\n');
  t.write('\x1b[1;36m⚒ Coding Tasks\x1b[0m  box: ┌──┐ │ └──┘  shade ░▒▓\r\n');
  for (let i = 1; i <= 200; i++) t.write('line_' + i + '  the quick brown fox ⚒ jumps over ' + i + '\r\n');
  return true;
})()"""

RENDERER_JS = r"""(() => {
  const screen = document.querySelector('.xterm-screen');
  const canvases = screen ? screen.querySelectorAll('canvas').length : -1;
  return { canvasesInScreen: canvases, hasDomRows: !!document.querySelector('.xterm-rows') };
})()"""

HEADER_JS = r"""(() => {
  const buf = tabs[0].term.buffer.active;
  for (let y = 0; y < 8; y++) {
    const l = buf.getLine(y);
    const s = l ? l.translateToString(true) : '';
    if (s.indexOf('Coding Tasks') >= 0) return s;
  }
  return null;
})()"""


def shot(page, name, clip=None):
    p = os.path.join(OUT, name)
    page.screenshot(path=p, clip=clip)
    return p


def main():
    env = dict(os.environ)
    env["WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS"] = f"--remote-debugging-port={PORT}"
    env["WEBVIEW2_USER_DATA_FOLDER"] = os.path.join(
        os.environ.get("TEMP", "."), "terminalapp-rvf-udf"
    )
    proc = subprocess.Popen(
        # --profile=plain skips the Terminal-profile launcher landing page and
        # boots straight into a plain powershell session pane.
        [os.path.abspath(EXE), "--profile=plain"], env=env)
    try:
        if not wait_for_cdp():
            print("FATAL: CDP endpoint never came up")
            sys.exit(1)
        with sync_playwright() as pw:
            browser = pw.chromium.connect_over_cdp(f"http://127.0.0.1:{PORT}")
            page = None
            for ctx in browser.contexts:
                for pg in ctx.pages:
                    if "tauri.localhost" in pg.url or "index.html" in pg.url:
                        page = pg
            if page is None:
                page = browser.contexts[0].pages[0]
            print(f"attached: {page.url}")

            for _ in range(40):
                if page.evaluate("(() => { try { return !!(tabs && tabs[0] && tabs[0].term); } catch(e){ return false; } })()"):
                    break
                time.sleep(0.25)
            else:
                print("FATAL: tabs[0].term never appeared")
                sys.exit(1)
            time.sleep(1.5)  # let powershell settle

            rend = page.evaluate(RENDERER_JS)
            print(f"\n  renderer probe: {rend}")
            check("atlas renderer active (block glyphs custom-drawn → logo tiles)",
                  bool(rend["canvasesInScreen"]) and rend["canvasesInScreen"] > 0,
                  f"canvasesInScreen={rend['canvasesInScreen']} (0 = DOM → block logo seams into a 'crab')")

            page.evaluate(TEST_JS)
            time.sleep(0.8)
            page.evaluate("tabs[0].term.scrollToTop()")
            time.sleep(0.4)

            header = page.evaluate(HEADER_JS)
            want = "⚒ Coding Tasks  box: ┌──┐ │ └──┘  shade ░▒▓"
            check("⚒ fallback + box-drawing buffer line intact",
                  header is not None and header.strip() == want,
                  f"got {header!r}")

            shot(page, "rv-top.png", clip={"x": 0, "y": 0, "width": 640, "height": 110})

            page.evaluate("tabs[0].term.scrollToBottom()")
            time.sleep(0.2)
            page.evaluate("(() => { const t = tabs[0].term; for (let i=0;i<40;i++) t.scrollLines(-3); })()")
            time.sleep(0.5)
            shot(page, "rv-midscroll.png")

            print(f"\n  screenshots in {OUT}: rv-top.png (eyeball the logo is SOLID) / rv-midscroll.png (no ghosting)")

            try:
                page.evaluate("appWindow.close()")
            except Exception:
                pass
            time.sleep(1)
    finally:
        if proc.poll() is None:
            proc.terminate()

    print(f"\n{len(passed)} passed, {len(failed)} failed")
    print("RESULT:", "PASS" if not failed else "FAIL")
    sys.exit(1 if failed else 0)


main()
