# Workers-panel regression: launches dist/Terminal.exe (--profile=default) with a
# CDP port, opens the sidebar Workers panel against the REAL job ledger
# (%USERPROFILE%\.grok-workers\jobs), and asserts rendering + report expansion.
# Checks are shape-based (ledger contents vary between runs, and every finished
# job may legitimately be hidden in config.workersHidden). Port 9448.
# Run with base Python311 (see CLAUDE.md — plain `python` may not have Playwright).
import os, sys, time, subprocess, pathlib

ROOT = pathlib.Path(__file__).resolve().parents[1]
EXE = ROOT / "dist" / "Terminal.exe"
PORT = 9448
SHOTS = ROOT / "scripts" / "_shots"
SHOTS.mkdir(exist_ok=True)

checks = []
def check(name, ok, extra=""):
    checks.append((name, bool(ok)))
    print(("PASS  " if ok else "FAIL  ") + name + (f"  [{extra}]" if extra else ""))

def main():
    from playwright.sync_api import sync_playwright

    env = dict(os.environ)
    env["WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS"] = f"--remote-debugging-port={PORT}"
    env["WEBVIEW2_USER_DATA_FOLDER"] = os.path.join(
        os.environ["TEMP"], "ta-verify-workers-wv2")
    # The default profile stays on the launcher, so startup does not create a
    # session workspace and write it back to the user's real config.
    proc = subprocess.Popen([str(EXE), "--profile=default"], env=env)
    try:
        with sync_playwright() as p:
            browser = None
            for _ in range(60):
                try:
                    browser = p.chromium.connect_over_cdp(f"http://127.0.0.1:{PORT}")
                    break
                except Exception:
                    time.sleep(0.5)
            check("CDP endpoint up", browser is not None)
            if browser is None:
                return
            page = None
            for _ in range(40):
                pages = [pg for ctx in browser.contexts for pg in ctx.pages]
                if pages:
                    page = pages[0]
                    break
                time.sleep(0.5)
            check("app page found", page is not None)
            if page is None:
                return

            errors = []
            page.on("console", lambda m: errors.append(m.text) if m.type == "error" else None)
            page.on("pageerror", lambda e: errors.append(str(e)))

            # Physical-pointer shield (same idea as verify-usage.py): the OS
            # cursor parked over the window otherwise hover-fights the panel.
            page.evaluate("""() => {
              const stop = (e) => { if (!e.__synthetic) e.stopPropagation(); };
              for (const t of ['mousemove','mouseenter','mouseleave','mouseover','mouseout'])
                window.addEventListener(t, stop, true);
            }""")
            page.wait_for_timeout(1500)

            # Rail icon + panel section exist in the shell.
            check("rail has #sb-workers", page.evaluate("!!document.getElementById('sb-workers')"))
            check("panel-workers section exists", page.evaluate("!!document.getElementById('panel-workers')"))

            # Open the sidebar + panel through the app's own globals (main.js is
            # a classic script; its top-level functions are window globals).
            page.evaluate("""() => {
              document.getElementById('sidebar').classList.remove('hidden');
              openSbPanel('panel-workers');
            }""")
            page.wait_for_timeout(1200)  # list_worker_jobs round-trip

            check("panel is open", page.evaluate(
                "document.getElementById('panel-workers').classList.contains('open')"))
            check("panel titled Worker Meeting", page.evaluate(
                "document.querySelector('#panel-workers .sb-title')?.textContent?.includes('Worker Meeting') || false"))

            # Read the same backend window and config that the panel uses. Both
            # calls are read-only: this verifier never dismisses jobs, clears
            # rows, or changes either the real config or the ledger.
            backend = page.evaluate("""async () => {
              const [jobs, cfg] = await Promise.all([
                window.__TAURI__.core.invoke('list_worker_jobs', { limit: 30 }),
                window.__TAURI__.core.invoke('load_config'),
              ]);
              return { jobs, cfg };
            }""")
            jobs = backend.get("jobs")
            cfg = backend.get("cfg") or {}
            check("list_worker_jobs returns an array", isinstance(jobs, list),
                  type(jobs).__name__)
            jobs = jobs if isinstance(jobs, list) else []
            check("worker backend rows have the documented shape", all(
                isinstance(job, dict)
                and isinstance(job.get("id"), str) and bool(job.get("id"))
                and isinstance(job.get("status"), str) and bool(job.get("status"))
                and "reportPresent" in job
                for job in jobs), f"jobs={len(jobs)}")

            hidden_cfg = cfg.get("workersHidden", [])
            hidden = set(hidden_cfg) if isinstance(hidden_cfg, list) else set()
            active = [job for job in jobs if job.get("status") == "running"]
            finished = [job for job in jobs
                        if job.get("status") != "running"
                        and job.get("id") not in hidden]
            expected_rows = active + finished[:10]
            if jobs:
                check("sections On the clock / Clocked out", page.evaluate("""() => {
                  const s = [...document.querySelectorAll('#panel-workers .wk-sec-name')].map(x => x.textContent);
                  return s.length === 2 && s[0] === 'On the clock' && s[1] === 'Clocked out';
                }"""))
            else:
                check("empty ledger renders its dedicated state", page.evaluate(
                    "document.getElementById('panel-workers').textContent.includes('No workers hired yet')"))

            # The panel shows active jobs plus up to ten non-hidden finished jobs.
            rows = page.evaluate(
                "document.querySelectorAll('#panel-workers .wk-job').length")
            check("visible row count matches ledger + workersHidden",
                  rows == len(expected_rows),
                  f"rows={rows}, expected={len(expected_rows)}, jobs={len(jobs)}, hidden={len(hidden)}")

            # Every visible row: status badge + staff name + real-label metadata.
            ok_rows = page.evaluate("""() => {
              const rows = [...document.querySelectorAll('#panel-workers .wk-job')];
              return rows.every(r =>
                r.querySelector('.wk-badge')
                && (r.querySelector('.wk-label')?.textContent || '').length > 0
                && (r.querySelector('.wk-meta')?.textContent || '').length > 0);
            }""")
            check("rows have badge + name + meta", ok_rows)
            if finished:
                check("dismiss controls present (not clicked - real config)", page.evaluate(
                    "document.querySelectorAll('#panel-workers .wk-x').length >= 1 && !!document.querySelector('#panel-workers .wk-clear')"))
            else:
                check("no dismiss controls when no finished row is visible", page.evaluate(
                    "document.querySelectorAll('#panel-workers .wk-x').length === 0 && !document.querySelector('#panel-workers .wk-clear')"))

            if rows == 0:
                legitimate_empty = not active and (not jobs or all(
                    job.get("id") in hidden for job in jobs
                    if job.get("status") != "running"))
                check("zero visible rows is a legitimate empty state",
                      legitimate_empty,
                      f"active={len(active)}, jobs={len(jobs)}, hidden={len(hidden)}")
                if jobs:
                    check("all-hidden ledger renders both empty section notes",
                          page.evaluate("""() => {
                            const t = document.getElementById('panel-workers').textContent;
                            return t.includes('Nobody on the clock')
                              && t.includes('Nobody has clocked out yet');
                          }"""))

            # Rows arrive async AFTER openSbPanel clamps position — the panel
            # must re-clamp itself so a full ledger never runs off-screen.
            fits = page.evaluate("""() => {
              const r = document.getElementById('panel-workers').getBoundingClientRect();
              return r.top >= 0 && r.bottom <= window.innerHeight + 1;
            }""")
            check("panel fits in viewport", fits)
            page.screenshot(path=str(SHOTS / "workers-panel.png"))

            # Expand only when a row exists; never click a null target in the
            # legitimate all-hidden state.
            if rows:
                page.locator("#panel-workers .wk-job .sb-row-btn").first.click()
                page.wait_for_timeout(1200)  # get_worker_report round-trip
                report_len = page.evaluate(
                    "(document.querySelector('#panel-workers .wk-report')?.textContent || '').length")
                check("expanded row shows report", report_len > 0,
                      f"chars={report_len}")
                check("detail has Open in tile", page.evaluate("""
                  [...document.querySelectorAll('#panel-workers .wk-actions .sb-btn')]
                    .some(b => b.textContent === 'Open in tile')"""))
                page.screenshot(path=str(SHOTS / "workers-panel-expanded.png"))

            real_errors = [e for e in errors if "favicon" not in e.lower()]
            check("no console/page errors", not real_errors,
                  "; ".join(real_errors[:3]))
    finally:
        proc.kill()

    failed = [n for n, ok in checks if not ok]
    print(f"\n{len(checks) - len(failed)} passed, {len(failed)} failed")
    sys.exit(1 if failed else 0)

main()
