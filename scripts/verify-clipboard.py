# End-to-end clipboard regression test for TerminalApp.
#
# Launches dist/Terminal.exe with WebView2 remote debugging, attaches Playwright
# over CDP, and exercises the real copy/paste paths (Rust arboard commands +
# xterm key handling + right-click) page-level — no OS input injection.
#
# Run with the base Python311 (the one that has playwright):
#   python scripts\verify-clipboard.py
#
# The user's clipboard text is saved and restored around the test.

import json
import os
import subprocess
import sys
import time
import urllib.request

from playwright.sync_api import sync_playwright

PORT = 9444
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
    # Isolate this run's WebView2 in its own user-data folder. Otherwise, if any
    # instance of the app (e.g. a ClaudeCode.exe you're working in) is already
    # running, the test's exe reuses that shared browser process — which has no
    # remote-debugging port — and CDP never comes up.
    env["WEBVIEW2_USER_DATA_FOLDER"] = os.path.join(
        os.environ.get("TEMP", "."), "terminalapp-verify-udf"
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

            time.sleep(3)  # let powershell start and print its banner/prompt

            check("tauri bridge present", page.evaluate("!!window.__TAURI__"))
            check("one tab spawned", page.evaluate("tabs.length") == 1)
            check("xterm rendered", page.evaluate("!!document.querySelector('.terminal-pane.active .xterm')"))
            # Tab title now follows the PROJECT (cwd folder name), not the profile.
            check("title from project (cwd)", page.evaluate("document.title") == "Claude Code Projects",
                  page.evaluate("document.title"))

            saved_clip = page.evaluate("window.__TAURI__.core.invoke('clipboard_get_text')")

            # 1. Rust clipboard roundtrip
            page.evaluate("window.__TAURI__.core.invoke('clipboard_set_text', { text: 'cc-roundtrip-1' })")
            got = page.evaluate("window.__TAURI__.core.invoke('clipboard_get_text')")
            check("rust clipboard roundtrip", got == "cc-roundtrip-1", repr(got))

            # 2. Type a marker into the shell so the buffer has known text
            # wait for the powershell prompt before typing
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
            # type + run the marker through the real input path (synthetic Enter
            # keydowns have keyCode 0, which xterm's key evaluator ignores)
            page.evaluate("window.__TAURI__.core.invoke('pty_write', { tabId: tabs[0].sessions[0].ptyId, data: 'echo cc-copy-source\\r' })")
            row = -1
            for _ in range(20):
                row = page.evaluate("""(() => {
                    const buf = tabs[0].term.buffer.active;
                    for (let y = buf.length - 1; y >= 0; y--) {
                        const s = buf.getLine(y).translateToString();
                        if (s.trim() === 'cc-copy-source') return y;   // echoed output line, not the command line
                    }
                    return -1;
                })()""")
                if row >= 0:
                    break
                time.sleep(0.5)
            check("pty echo visible in buffer", row >= 0, f"row={row}")

            if row >= 0:
                # 3. Ctrl+C with a selection copies it (and clears the selection)
                sel = page.evaluate(f"""(() => {{
                    tabs[0].term.select(0, {row}, 14);
                    return tabs[0].term.getSelection();
                }})()""")
                check("programmatic selection", sel == "cc-copy-source", repr(sel))
                page.evaluate("""(() => {
                    const ta = document.querySelector('.terminal-pane.active .xterm-helper-textarea');
                    ta.dispatchEvent(new KeyboardEvent('keydown', { key: 'c', code: 'KeyC', ctrlKey: true, bubbles: true, cancelable: true }));
                })()""")
                time.sleep(0.7)
                got = page.evaluate("window.__TAURI__.core.invoke('clipboard_get_text')")
                check("Ctrl+C copies selection", got == "cc-copy-source", repr(got))
                check("selection cleared after Ctrl+C", page.evaluate("tabs[0].term.hasSelection()") is False)

                # 4. Ctrl+Shift+C copies without clearing
                page.evaluate(f"tabs[0].term.select(0, {row}, 7)")
                page.evaluate("""(() => {
                    const ta = document.querySelector('.terminal-pane.active .xterm-helper-textarea');
                    ta.dispatchEvent(new KeyboardEvent('keydown', { key: 'C', code: 'KeyC', ctrlKey: true, shiftKey: true, bubbles: true, cancelable: true }));
                })()""")
                time.sleep(0.7)
                got = page.evaluate("window.__TAURI__.core.invoke('clipboard_get_text')")
                check("Ctrl+Shift+C copies", got == "cc-copy", repr(got))
                check("selection kept after Ctrl+Shift+C", page.evaluate("tabs[0].term.hasSelection()") is True)
                page.evaluate("tabs[0].term.clearSelection()")

            # 5. Ctrl+C without selection does NOT touch the clipboard (falls through as interrupt)
            page.evaluate("window.__TAURI__.core.invoke('clipboard_set_text', { text: 'cc-untouched' })")
            page.evaluate("""(() => {
                const ta = document.querySelector('.terminal-pane.active .xterm-helper-textarea');
                ta.dispatchEvent(new KeyboardEvent('keydown', { key: 'c', code: 'KeyC', ctrlKey: true, bubbles: true, cancelable: true }));
            })()""")
            time.sleep(0.7)
            got = page.evaluate("window.__TAURI__.core.invoke('clipboard_get_text')")
            check("bare Ctrl+C leaves clipboard alone", got == "cc-untouched", repr(got))

            # 6. Right-click with no selection pastes
            page.evaluate("window.__TAURI__.core.invoke('clipboard_set_text', { text: 'cc-rightclick-paste' })")
            page.evaluate("""(() => {
                document.querySelector('.terminal-pane.active')
                    .dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true }));
            })()""")
            time.sleep(1.2)
            found = page.evaluate("""(() => {
                const buf = tabs[0].term.buffer.active;
                for (let y = 0; y < buf.length; y++) {
                    if (buf.getLine(y).translateToString().includes('cc-rightclick-paste')) return true;
                }
                return false;
            })()""")
            check("right-click pastes into terminal", found)

            # 7. Ctrl+V with no selection pastes
            page.evaluate("window.__TAURI__.core.invoke('clipboard_set_text', { text: 'cc-ctrlv-paste' })")
            page.evaluate("""(() => {
                const ta = document.querySelector('.terminal-pane.active .xterm-helper-textarea');
                ta.dispatchEvent(new KeyboardEvent('keydown', { key: 'v', code: 'KeyV', ctrlKey: true, bubbles: true, cancelable: true }));
            })()""")
            time.sleep(1.2)
            found = page.evaluate("""(() => {
                const buf = tabs[0].term.buffer.active;
                for (let y = 0; y < buf.length; y++) {
                    if (buf.getLine(y).translateToString().includes('cc-ctrlv-paste')) return true;
                }
                return false;
            })()""")
            check("Ctrl+V pastes into terminal", found)

            # 8. New image/file commands exist and degrade gracefully when the
            #    clipboard holds plain text (no HDROP file list, no bitmap).
            page.evaluate("window.__TAURI__.core.invoke('clipboard_set_text', { text: 'just-text' })")
            files = page.evaluate("window.__TAURI__.core.invoke('clipboard_get_files')")
            check("clipboard_get_files returns a list", isinstance(files, list), repr(files))
            check("no files reported for text clipboard", files == [], repr(files))
            img = page.evaluate("window.__TAURI__.core.invoke('clipboard_get_image_file')")
            check("clipboard_get_image_file empty for text clipboard", img == "", repr(img))

            # 9. copy-on-select: making a selection auto-copies it (config copyOnSelect)
            if row >= 0:
                page.evaluate("window.__TAURI__.core.invoke('clipboard_set_text', { text: 'before-select' })")
                page.evaluate(f"tabs[0].term.clearSelection(); tabs[0].term.select(0, {row}, 14)")
                time.sleep(0.7)
                got = page.evaluate("window.__TAURI__.core.invoke('clipboard_get_text')")
                check("copy-on-select copies selection", got == "cc-copy-source", repr(got))
                page.evaluate("tabs[0].term.clearSelection()")

            # taskbar fix: window fills the screen but must NOT be real fullscreen
            # (real fullscreen is what suppresses the auto-hide taskbar)
            is_fs = page.evaluate("appWindow.isFullscreen()")
            check("not real fullscreen on boot", is_fs is False, repr(is_fs))

            # restore the user's clipboard
            page.evaluate("window.__TAURI__.core.invoke('clipboard_set_text', { text: " + json.dumps(saved_clip or "") + " })")

            try:
                page.evaluate("appWindow.close()")
            except Exception:
                pass  # page goes away mid-call — expected
            time.sleep(1)

    finally:
        if proc.poll() is None:
            proc.terminate()

    print()
    print(f"{len(passed)} passed, {len(failed)} failed")
    sys.exit(1 if failed else 0)


main()
