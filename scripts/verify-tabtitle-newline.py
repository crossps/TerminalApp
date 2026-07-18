# End-to-end test for the two 2026-06-23 features:
#   1. Tab title reads as the PROJECT (working-dir folder name), not the tool.
#   2. Shift+Enter inserts a newline (writes \n to the PTY) instead of submitting.
#
# Launches dist/Terminal.exe with WebView2 remote debugging, attaches Playwright
# over CDP, and checks the real DOM/xterm paths page-level — no OS input injection.
#
# Run with the base Python311 (the one that has playwright):
#   python scripts\verify-tabtitle-newline.py

import os
import subprocess
import sys
import time
import urllib.request

from playwright.sync_api import sync_playwright

PORT = 9446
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
        os.environ.get("TEMP", "."), "terminalapp-verify-tt-udf"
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

            check("tauri bridge present", page.evaluate("!!window.__TAURI__"))
            check("one tab spawned", page.evaluate("tabs.length") == 1)

            # ---- Feature 1: tab title = project (cwd folder name) ----
            check("tabTitle config defaults to 'cwd'", page.evaluate("config.tabTitle") == "cwd",
                  repr(page.evaluate("config.tabTitle")))
            title = page.evaluate("document.title")
            check("document.title is the project folder", title == "Claude Code Projects", repr(title))
            tab_label = page.evaluate("document.querySelector('.tab.active .label').textContent")
            check("active tab label is the project folder", tab_label == "Claude Code Projects", repr(tab_label))
            check("tab label != tool/profile name", tab_label != "PowerShell" and tab_label != "Claude Code")

            # helper functions exist and behave
            for fn in ("baseName", "cleanTitle", "isGenericTitle", "setTabLabel"):
                check(f"{fn} is a function", page.evaluate(f"typeof {fn}") == "function")

            check("baseName windows path", page.evaluate(r"baseName('D:\\\\Claude Code Projects')") == "Claude Code Projects",
                  repr(page.evaluate(r"baseName('D:\\\\Claude Code Projects')")))
            check("baseName trailing slash", page.evaluate(r"baseName('D:\\\\a\\\\b\\\\')") == "b")
            check("baseName posix path", page.evaluate("baseName('/x/y/z')") == "z")
            check("baseName empty -> ''", page.evaluate("baseName('')") == "")

            check("isGenericTitle('Windows PowerShell')", page.evaluate("isGenericTitle('Windows PowerShell')") is True)
            check("isGenericTitle('powershell.exe')", page.evaluate("isGenericTitle('powershell.exe')") is True)
            check("isGenericTitle('Aphotic') is false", page.evaluate("isGenericTitle('Aphotic')") is False)

            # cleanTitle strips control chars (bell 0x07), trims, keeps printable
            cleaned = page.evaluate("cleanTitle('  Foo' + String.fromCharCode(7) + 'Bar  ')")
            check("cleanTitle strips controls + trims", cleaned == "FooBar", repr(cleaned))

            # setTabLabel updates the tab live, then restore
            page.evaluate("setTabLabel(tabs[0], 'ProjX')")
            check("setTabLabel updates label DOM",
                  page.evaluate("document.querySelector('.tab.active .label').textContent") == "ProjX")
            check("setTabLabel updates document.title", page.evaluate("document.title") == "ProjX")
            page.evaluate("setTabLabel(tabs[0], 'Claude Code Projects')")  # restore

            # ---- Feature 1b: double-click the tab to rename it ----
            page.evaluate("""(() => {
                const sp = document.querySelector('.tab.active .label');
                sp.dispatchEvent(new MouseEvent('dblclick', { bubbles: true, cancelable: true }));
            })()""")
            check("dblclick starts inline edit (editing class)",
                  page.evaluate("document.querySelector('.tab.active .label').classList.contains('editing')") is True)
            check("dblclick makes label contentEditable",
                  page.evaluate("document.querySelector('.tab.active .label').isContentEditable") is True)

            page.evaluate("""(() => {
                const sp = document.querySelector('.tab.active .label');
                sp.textContent = 'MyProject';
                sp.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }));
            })()""")
            check("Enter commits the rename",
                  page.evaluate("document.querySelector('.tab.active .label').textContent") == "MyProject")
            check("rename updates document.title", page.evaluate("document.title") == "MyProject")
            check("rename sets userNamed flag", page.evaluate("tabs[0].userNamed") is True)
            check("edit mode ends after commit",
                  page.evaluate("document.querySelector('.tab.active .label').isContentEditable") is False)

            # Escape cancels and keeps the previous name
            page.evaluate("""(() => {
                const sp = document.querySelector('.tab.active .label');
                sp.dispatchEvent(new MouseEvent('dblclick', { bubbles: true, cancelable: true }));
                sp.textContent = 'SHOULD_NOT_STICK';
                sp.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
            })()""")
            check("Escape cancels rename (keeps previous)",
                  page.evaluate("document.querySelector('.tab.active .label').textContent") == "MyProject")

            page.evaluate("tabs[0].userNamed = false; setTabLabel(tabs[0], 'Claude Code Projects')")  # restore

            # ---- Feature 2: Shift+Enter inserts a newline ----
            check("newlineSequence config unset (defaults to \\n)",
                  page.evaluate("config.newlineSequence") in (None, ""),
                  repr(page.evaluate("config.newlineSequence")))

            # Shift+Enter must be intercepted by our custom key handler (preventDefault),
            # so it does NOT submit. Plain Enter must NOT be intercepted (passes through).
            se_prevented = page.evaluate("""(() => {
                const ta = document.querySelector('.terminal-pane.active .xterm-helper-textarea');
                const ev = new KeyboardEvent('keydown', { key: 'Enter', code: 'Enter', shiftKey: true, bubbles: true, cancelable: true });
                ta.dispatchEvent(ev);
                return ev.defaultPrevented;
            })()""")
            check("Shift+Enter is intercepted (defaultPrevented)", se_prevented is True, repr(se_prevented))

            np_prevented = page.evaluate("""(() => {
                const ta = document.querySelector('.terminal-pane.active .xterm-helper-textarea');
                const ev = new KeyboardEvent('keydown', { key: 'Enter', code: 'NumpadEnter', shiftKey: true, bubbles: true, cancelable: true });
                ta.dispatchEvent(ev);
                return ev.defaultPrevented;
            })()""")
            check("Shift+NumpadEnter is intercepted", np_prevented is True, repr(np_prevented))

            plain_prevented = page.evaluate("""(() => {
                const ta = document.querySelector('.terminal-pane.active .xterm-helper-textarea');
                const ev = new KeyboardEvent('keydown', { key: 'Enter', code: 'Enter', bubbles: true, cancelable: true });
                ta.dispatchEvent(ev);
                return ev.defaultPrevented;
            })()""")
            check("plain Enter is NOT intercepted (still submits)", plain_prevented is False, repr(plain_prevented))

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
