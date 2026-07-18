# End-to-end test for the sidebar Claude usage tracker (moved from the
# titlebar to the Zen-style sidebar in the 2026-07 overhaul).
#
# Launches dist/Terminal.exe with WebView2 remote debugging, attaches Playwright
# over CDP, and exercises the real path: Rust fetch_usage (reads the user's own
# ~/.claude/.credentials.json and calls api.anthropic.com/api/oauth/usage live)
# -> JS mapUsage -> sidebar rail at-a-glance stack + usage flyout panel DOM.
#
# Terminal.exe (default profile) boots into the launcher landing page — the
# test asserts that too, then force-opens the usage panel via window.__usage.
#
# Run with the base Python311 (the one that has playwright):
#   python scripts\verify-usage.py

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
        os.environ.get("TEMP", "."), "terminalapp-verify-usage-udf"
    )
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
            console_errors = []
            page.on("console", lambda m: console_errors.append(m.text) if m.type == "error" else None)
            # Physical-pointer shield (same idea as verify-autoscroll's
            # __asSuppress): this window opens on the live desktop, and if the
            # OS cursor happens to be parked where the sidebar island appears,
            # Chromium's hover recompute fires mouseenter on an icon and
            # hover-swaps/closes the force-opened panel mid-assert. Everything
            # this test does goes through evaluate/force, so blanket-stop all
            # untagged pointer events in the capture phase.
            page.evaluate(
                """['mouseenter','mouseover','mousemove','mouseleave'].forEach(t =>
                       window.addEventListener(t,
                           ev => { if (!ev.__synthetic) ev.stopPropagation(); }, true))"""
            )
            time.sleep(2)

            check("tauri bridge present", page.evaluate("!!window.__TAURI__"))
            check("usage hook installed", page.evaluate("!!window.__usage"))

            # 0. Terminal profile boots into the launcher landing page
            info = page.evaluate("window.__tabsInfo ? window.__tabsInfo() : []")
            check(
                "default profile boots launcher",
                isinstance(info, list) and len(info) == 1 and info[0].get("kind") == "launcher",
                repr(info)[:200],
            )
            check(
                "launcher page rendered",
                page.evaluate("document.querySelector('.launcher .lc-launch') !== null"),
            )
            # The OS cursor may be parked at the left edge when the app boots
            # (this runs on the live desktop) — that legitimately opens the
            # island before the pointer shield installs. Normalize with an
            # Escape-hide first, then assert hidden.
            page.evaluate(
                "document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))"
            )
            time.sleep(0.4)
            check(
                "sidebar hidden until hover",
                page.evaluate("document.getElementById('sidebar').classList.contains('hidden')"),
            )

            # 1. Rust command live against api.anthropic.com with the user's
            # creds. Anthropic throttles this route hard (429 + Retry-After,
            # ~25min lockouts observed 2026-07-16), so a rate-limited response
            # is a legitimate state — it validates the shared-cache/backoff
            # path instead of the live one.
            res = page.evaluate("window.__TAURI__.core.invoke('fetch_usage')")
            check("fetch_usage returns", isinstance(res, dict), repr(res)[:200])
            status = res.get("status") if isinstance(res, dict) else None
            meta = (res.get("meta") or {}) if isinstance(res, dict) else {}
            claude_limited = status == 429 or meta.get("staleReason") == "rate_limited"
            check(
                "usage endpoint 200 or rate-limited backoff",
                status in (200, 429),
                f"status={status}",
            )
            if claude_limited:
                print(
                    f"  NOTE  Claude endpoint rate-limited (retry ~{meta.get('retryInSeconds')}s)"
                    " — exercising the cached/backoff path"
                )
            if status == 200:
                body = res.get("body") if isinstance(res, dict) else None
                has_limits = isinstance(body, dict) and isinstance(body.get("limits"), list) and len(body["limits"]) >= 1
                check("body has limits[]", has_limits, repr(body)[:200])
                plan = meta.get("plan")
                check("meta.plan present", isinstance(plan, str) and plan != "", repr(plan))
            else:
                retry_in = meta.get("retryInSeconds")
                check(
                    "429 carries retry countdown",
                    isinstance(retry_in, (int, float)) and retry_in > 0,
                    repr(meta)[:200],
                )

            # 2. Force-open the sidebar usage panel + render
            page.evaluate("window.__usage.force()")
            time.sleep(1.5)  # fetch + bar width animation (rAF) settle
            check(
                "sidebar visible after force",
                not page.evaluate("document.getElementById('sidebar').classList.contains('hidden')"),
            )
            check(
                "usage panel open",
                page.evaluate("document.getElementById('panel-usage').classList.contains('open')"),
            )
            state = page.evaluate("window.__usage.state()")
            if claude_limited:
                # Lockout: the section must say so inline. Rows are present
                # only when the shared disk cache already holds a last-good
                # readout (first run during a lockout legitimately has none).
                check(
                    "state reports rate-limit inline",
                    isinstance(state, dict) and "rate limited" in (state.get("error") or ""),
                    repr(state)[:200],
                )
                err_el = page.evaluate(
                    "(document.querySelector('#panel-usage .u-pop-err') || {}).textContent || ''"
                )
                check("panel shows rate-limit note", "rate limited" in err_el, repr(err_el))
            else:
                check("state has rows", isinstance(state, dict) and len(state.get("rows") or []) >= 2,
                      repr(state)[:200])
                check("state error is null", isinstance(state, dict) and state.get("error") is None,
                      repr(state.get("error") if isinstance(state, dict) else None))

            # 3. Panel content: every limit row + percents + fills + resets + footer
            rows = page.evaluate("document.querySelectorAll('#panel-usage .u-row').length")
            check("panel rows rendered", rows >= 2, f"rows={rows}")
            pcts_ok = page.evaluate(
                """Array.from(document.querySelectorAll('#panel-usage .u-pct'))
                     .every(e => /^\\d+%$/.test(e.textContent))"""
            )
            check("percents formatted", pcts_ok)
            fills_ok = page.evaluate(
                """Array.from(document.querySelectorAll('#panel-usage .u-fill')).every(e => {
                       const w = parseFloat(e.style.width);
                       return isFinite(w) && w >= 0 && w <= 100;
                   })"""
            )
            check("fill widths within 0-100%", fills_ok)
            check(
                "panel has reset countdown",
                page.evaluate("document.querySelector('#panel-usage .u-reset') !== null"),
            )
            foot = page.evaluate(
                "(document.querySelector('#panel-usage .u-foot') || {}).textContent || ''"
            )
            check("footer shows updated time", "updated" in foot, repr(foot))
            check(
                "plan chip rendered",
                page.evaluate("document.querySelector('#panel-usage .u-plan') !== null"),
            )

            # 4. All three provider sections render: Claude → Codex → Grok
            # (rail at-a-glance stack removed 2026-07-11 — must not exist).
            heads = page.evaluate(
                """Array.from(document.querySelectorAll('#panel-usage .u-sec'))
                     .map(h => h.textContent)"""
            )
            check("three provider sections", isinstance(heads, list) and len(heads) == 3, repr(heads))
            check("Claude section first", bool(heads) and heads[0].startswith("Claude"), repr(heads))
            check("Codex section second", len(heads) > 1 and heads[1].startswith("Codex"), repr(heads))
            check("Grok section third", len(heads) > 2 and heads[2].startswith("Grok"), repr(heads))
            codex_res = page.evaluate("window.__TAURI__.core.invoke('fetch_codex_usage')")
            check(
                "fetch_codex_usage returns",
                isinstance(codex_res, dict),
                repr(codex_res)[:200],
            )
            codex_status = codex_res.get("status") if isinstance(codex_res, dict) else None
            # 200 = live; 401/403 = signed out / stale (still a valid response shape)
            check(
                "codex usage HTTP ok or auth status",
                codex_status in (200, 401, 403),
                f"status={codex_status}",
            )
            codex_state = page.evaluate("window.__usage.codex()")
            check(
                "codex state fetched (rows or explicit error)",
                isinstance(codex_state, dict)
                and (len(codex_state.get("rows") or []) >= 1 or codex_state.get("error")),
                repr(codex_state)[:200],
            )
            grok_state = page.evaluate("window.__usage.grok()")
            check(
                "grok state fetched (rows or explicit error)",
                isinstance(grok_state, dict) and (len(grok_state.get("rows") or []) >= 1 or grok_state.get("error")),
                repr(grok_state)[:200],
            )
            check(
                "usage glance removed from the rail",
                page.evaluate("document.getElementById('usage-glance') === null"),
            )

            # 5. Severity coloring matches thresholds
            sev_ok = page.evaluate(
                """Array.from(document.querySelectorAll('#panel-usage .u-row')).every(r => {
                       const w = parseFloat(r.querySelector('.u-fill').style.width);
                       const cls = r.querySelector('.u-fill').className;
                       if (w >= 90) return cls.includes('crit');
                       if (w >= 70) return cls.includes('warn') || cls.includes('crit');
                       return true;
                   })"""
            )
            check("severity classes match thresholds", sev_ok)

            # 6. Refresh button = force refetch (3s anti-hammer guard must clear).
            # refreshUsage awaits BOTH providers (grok = billing + settings,
            # two round trips) before it stores fetchedAt — poll instead of a
            # fixed sleep.
            before = page.evaluate("window.__usage.state().fetchedAt")
            time.sleep(3.2)
            page.evaluate(
                """Array.from(document.querySelectorAll('#panel-usage .sb-btn'))
                     .find(b => b.textContent === 'Refresh').click()"""
            )
            after = before
            deadline = time.time() + 10
            while time.time() < deadline:
                after = page.evaluate("window.__usage.state().fetchedAt")
                if after > before:
                    break
                time.sleep(0.5)
            check("refresh button refetches", after > before, f"{before} -> {after}")

            # 7. Console must stay clean while the panel fetched + rendered
            check("no console errors", not console_errors, "; ".join(console_errors)[:300])

    finally:
        try:
            proc.terminate()
        except Exception:
            pass

    print(f"\n{len(passed)} passed, {len(failed)} failed")
    sys.exit(1 if failed else 0)


if __name__ == "__main__":
    main()
