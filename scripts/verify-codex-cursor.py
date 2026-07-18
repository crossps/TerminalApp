# Verify the codex protocol-driven STATIC overlay cursor (v4 — see CLAUDE.md
# "CODEX cursor"): native cursor layer disabled, overlay parked at the composer,
# never blinking, tracking typing, and staying visible through a real Working
# phase (submits one tiny codex turn — costs a few tokens).
#
# Run with base Python311:
#   python scripts\verify-codex-cursor.py
import os
import subprocess
import sys
import time
import urllib.request

sys.stdout.reconfigure(encoding="utf-8", errors="replace")
from playwright.sync_api import sync_playwright

PORT = 9448
EXE = os.path.abspath(os.path.join(os.path.dirname(__file__), "..", "dist", "Codex.exe"))
SHOT_DIR = os.environ.get("TEMP", os.path.dirname(os.path.abspath(__file__)))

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


OVERLAY = """
() => {
  const s = tabs[0].sessions[0];
  const ov = s.cell.querySelector('.codex-cursor-overlay');
  const layer = s.cell.querySelector('.xterm-cursor-layer');
  const b = s.term.buffer.active;
  return {
    hasClass: s.cell.classList.contains('codex-cur'),
    layerVis: layer ? getComputedStyle(layer).visibility : 'missing',
    exists: !!ov,
    display: ov ? ov.style.display : 'missing',
    left: ov ? parseFloat(ov.style.left) : -1,
    top: ov ? parseFloat(ov.style.top) : -1,
    w: ov ? parseFloat(ov.style.width) : -1,
    cursorX: b.cursorX, cursorY: b.cursorY,
  };
}
"""

EXPECTED = """
() => {
  const s = tabs[0].sessions[0];
  const cd = s.term._core._renderService.dimensions.css.cell;
  const b = s.term.buffer.active;
  const srect = s.cell.querySelector('.xterm-screen').getBoundingClientRect();
  const crect = s.cell.getBoundingClientRect();
  const row = b.cursorY + b.baseY - b.viewportY;
  return { left: srect.left - crect.left + b.cursorX * cd.width,
           top: srect.top - crect.top + row * cd.height, cellW: cd.width };
}
"""


def main():
    env = dict(os.environ)
    env["WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS"] = f"--remote-debugging-port={PORT}"
    env["WEBVIEW2_USER_DATA_FOLDER"] = os.path.join(os.environ.get("TEMP", "."), "terminalapp-verify-codexcur-udf")
    proc = subprocess.Popen([EXE], env=env)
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
            console_errors = []
            page.on("console", lambda m: console_errors.append(m.text) if m.type == "error" else None)

            # Cold-start regression: sample the real overlay while Codex is
            # still repainting the MCP boot row. The overlay may begin hidden,
            # but once visible it must never be painted over that transient
            # status line (the old bootstrap path could anchor there and then
            # race horizontally through "Booting MCP server").
            startup_samples = []
            startup_bad = []
            startup_shot = os.path.join(SHOT_DIR, "codex-cursor-startup.png")
            t_end = time.time() + 20
            saw_booting = False
            while time.time() < t_end:
                try:
                    sample = page.evaluate("""() => {
                        const s = tabs[0] && tabs[0].sessions && tabs[0].sessions[0];
                        if (!s) return null;
                        const ov = s.cell.querySelector('.codex-cursor-overlay');
                        const screen = s.cell.querySelector('.xterm-screen');
                        const cd = s.term._core._renderService.dimensions.css.cell;
                        const b = s.term.buffer.active;
                        let text = '', bootRow = -1;
                        for (let row = 0; row < s.term.rows; row++) {
                          const line = b.getLine(b.viewportY + row);
                          const value = line ? line.translateToString(true) : '';
                          if (value.includes('Booting MCP')) bootRow = row;
                          text += value + '\\n';
                        }
                        if (!ov || !screen || !cd || !cd.height) {
                          return { display: 'missing', row: -1, bootRow, text };
                        }
                        const srect = screen.getBoundingClientRect();
                        const crect = s.cell.getBoundingClientRect();
                        const row = Math.round((parseFloat(ov.style.top || '-9999')
                          - (srect.top - crect.top)) / cd.height);
                        return { display: ov.style.display, row, bootRow, text };
                    }""")
                    if sample:
                        startup_samples.append((sample["display"], sample["row"], sample["bootRow"]))
                        if sample["bootRow"] >= 0:
                            saw_booting = True
                            if sample["display"] == "block" and sample["row"] == sample["bootRow"]:
                                startup_bad.append(sample)
                                if len(startup_bad) == 1:
                                    page.screenshot(path=startup_shot)
                        elif saw_booting:
                            break
                except Exception:
                    pass
                time.sleep(0.02)
            check("startup MCP phase observed", saw_booting)
            check("startup: overlay never enters transient MCP status row",
                  not startup_bad,
                  f"bad={len(startup_bad)} samples={startup_samples[:30]} shot={startup_shot}")

            deadline = time.time() + 40
            booted = False
            while time.time() < deadline:
                try:
                    txt = page.evaluate("""() => {
                        const s = tabs[0] && tabs[0].sessions && tabs[0].sessions[0];
                        if (!s) return '';
                        const b = s.term.buffer.active; let out = '';
                        for (let i = 0; i < Math.min(b.length, 60); i++) out += b.getLine(i).translateToString(true) + '\\n';
                        return out;
                    }""")
                    if "Codex" in txt and ("model:" in txt or "directory:" in txt):
                        booted = True
                        break
                except Exception:
                    pass
                time.sleep(1)
            check("codex TUI booted", booted)
            page.evaluate("() => tabs[0].sessions[0].term.focus()")
            # wait out the MCP boot phase — codex alternates its parked cursor
            # between the booting status line and the composer until it's done
            deadline = time.time() + 30
            while time.time() < deadline:
                txt = page.evaluate("""() => {
                    const b = tabs[0].sessions[0].term.buffer.active; let out = '';
                    for (let i = 0; i < Math.min(b.length, 60); i++) out += b.getLine(i).translateToString(true) + '\\n';
                    return out;
                }""")
                if "Booting MCP" not in txt:
                    break
                time.sleep(1)
            time.sleep(2.0)

            check("session profile is codex",
                  page.evaluate("() => tabs[0].sessions[0].profile") == "codex")

            ov = page.evaluate(OVERLAY)
            check("codex-cur class on pane", ov["hasClass"], str(ov))
            check("native cursor layer disabled", ov["layerVis"] == "hidden", ov["layerVis"])
            check("overlay exists and is visible", ov["exists"] and ov["display"] == "block", str(ov))
            # The buffer cursor transiently visits repaint cells; the damped
            # overlay ignores those. Compare only at an agreeing (settled)
            # instant — poll until overlay and live cursor coincide.
            exp, parked = None, False
            for _ in range(20):
                ov = page.evaluate(OVERLAY)
                exp = page.evaluate(EXPECTED)
                if abs(ov["left"] - exp["left"]) < 1.5 and abs(ov["top"] - exp["top"]) < 1.5:
                    parked = True
                    break
                time.sleep(0.1)
            check("overlay parked at the settled cursor cell", parked,
                  f"overlay=({ov['left']},{ov['top']}) lastExpected=({exp['left']:.1f},{exp['top']:.1f})")

            # static: no blink, no wander over 2s of idle
            states = []
            for _ in range(12):
                o = page.evaluate(OVERLAY)
                states.append((o["display"], o["left"]))
                time.sleep(0.17)
            check("static — visible in every idle sample (no blink)",
                  all(s[0] == "block" for s in states), str(states))
            check("static — position does not wander idle",
                  len({s[1] for s in states}) == 1, str({s[1] for s in states}))

            # typing: overlay must track the insert point and never vanish
            base_left = states[-1][1]
            page.evaluate("() => window.__TAURI__.core.invoke('pty_write', { tabId: tabs[0].sessions[0].ptyId, data: 'x' })")
            vanish, moved = False, False
            t_end = time.time() + 0.8
            while time.time() < t_end:
                o = page.evaluate(OVERLAY)
                if o["display"] != "block":
                    vanish = True
                if abs(o["left"] - (base_left + exp["cellW"])) < 1.5:
                    moved = True
                time.sleep(0.03)
            check("typing: overlay never vanishes", not vanish)
            check("typing: overlay advances one cell", moved)
            page.evaluate("() => window.__TAURI__.core.invoke('pty_write', { tabId: tabs[0].sessions[0].ptyId, data: '\\u007f' })")
            time.sleep(0.6)
            check("deleting: overlay returns",
                  abs(page.evaluate(OVERLAY)["left"] - base_left) < 1.5)

            # Continuous typing must not leave the overlay frozen at the first
            # cell until the user pauses. The cursor implementation used to
            # debounce every move for 90ms, so ordinary 30-60ms key cadence
            # restarted the timer indefinitely and made the cursor jump to the
            # end only after typing stopped.
            live_matches = 0
            live_samples = []
            for ch in "cursorlag":
                before_x = page.evaluate(OVERLAY)["cursorX"]
                page.evaluate(
                    "(ch) => window.__TAURI__.core.invoke('pty_write', "
                    "{ tabId: tabs[0].sessions[0].ptyId, data: ch })",
                    ch,
                )
                deadline = time.time() + 0.5
                while time.time() < deadline:
                    o = page.evaluate(OVERLAY)
                    if o["cursorX"] != before_x:
                        expected_now = page.evaluate(EXPECTED)
                        err = abs(o["left"] - expected_now["left"])
                        live_samples.append(round(err, 2))
                        if err < 1.5:
                            live_matches += 1
                        break
                    time.sleep(0.005)
                time.sleep(0.035)
            check("rapid typing: overlay tracks the live insert point",
                  live_matches >= 7,
                  f"matches={live_matches}/{len(live_samples)} errors={live_samples}")
            page.evaluate(
                "() => window.__TAURI__.core.invoke('pty_write', "
                "{ tabId: tabs[0].sessions[0].ptyId, data: '\\u007f'.repeat(9) })"
            )
            time.sleep(0.6)

            # real Working phase: cursor must stay visible while codex streams
            page.evaluate("() => window.__TAURI__.core.invoke('pty_write', { tabId: tabs[0].sessions[0].ptyId, data: 'reply with only the word ok' })")
            time.sleep(0.4)
            page.evaluate("() => window.__TAURI__.core.invoke('pty_write', { tabId: tabs[0].sessions[0].ptyId, data: '\\r' })")
            samples = []
            t_end = time.time() + 6
            while time.time() < t_end:
                samples.append(page.evaluate(OVERLAY)["display"])
                time.sleep(0.1)
            ratio = samples.count("block") / max(1, len(samples))
            check("working: overlay visible >=90% of samples", ratio >= 0.9,
                  f"ratio={ratio:.2f} n={len(samples)}")
            time.sleep(4)

            page.screenshot(path=os.path.join(SHOT_DIR, "codex-cursor-full.png"))
            geo = page.evaluate("""() => {
                const s = tabs[0].sessions[0];
                const ov = s.cell.querySelector('.codex-cursor-overlay');
                const r = ov.getBoundingClientRect();
                return { x: r.left, y: r.top };
            }""")
            clip = {"x": max(0, geo["x"] - 120), "y": max(0, geo["y"] - 40), "width": 360, "height": 110}
            page.screenshot(path=os.path.join(SHOT_DIR, "codex-cursor-crop.png"), clip=clip)

            check("no console errors", not console_errors, "; ".join(console_errors[:3]))

            try:
                page.evaluate("() => window.__TAURI__.window.getCurrentWindow().close()")
            except Exception:
                pass
        for _ in range(10):
            if proc.poll() is not None:
                break
            time.sleep(0.5)
    finally:
        if proc.poll() is None:
            proc.terminate()
    print(f"\n{len(passed)} passed, {len(failed)} failed")
    sys.exit(1 if failed else 0)


main()
