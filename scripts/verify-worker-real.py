"""REAL-provider round-trip check for the worker broker (opt-in, uses real auth).

Unlike verify-worker-broker.py (fake adapter, hermetic), this spawns one tiny
READ-ONLY job per requested provider through the real broker + real CLI, in an
isolated scope/ledger/config and a scratch working folder. It proves the whole
seam the fake adapter cannot: adapter arg shapes accepted by the installed CLI,
provider auth arriving through the worker-host env allowlist, and report
extraction against the CLI's actual output format.

    python scripts/verify-worker-real.py claude codex grok

Costs real tokens (one trivial prompt per provider). Never touches the user's
real worker ledger; provider CLIs use their own logins.
"""

from __future__ import annotations

import json
import os
import pathlib
import random
import subprocess
import sys
import tempfile
import time
import uuid

ROOT = pathlib.Path(__file__).resolve().parents[1]
DEFAULT_HELPERS = [
    ROOT / "src-tauri" / "target" / "debug" / "terminalapp-worker.exe",
    ROOT / "src-tauri" / "target" / "release" / "terminalapp-worker.exe",
    ROOT / "dist" / "terminalapp-worker.exe",
]
CREATE_NO_WINDOW = 0x08000000

checks: list[tuple[str, bool]] = []


def check(name: str, ok: bool, detail: str = "") -> None:
    checks.append((name, bool(ok)))
    suffix = f"  [{detail}]" if detail else ""
    print(("PASS  " if ok else "FAIL  ") + name + suffix)


def helper_path() -> pathlib.Path:
    override = os.environ.get("TERMINALAPP_WORKER_EXE")
    candidates = [pathlib.Path(override)] if override else DEFAULT_HELPERS
    for candidate in candidates:
        if candidate.is_file():
            return candidate.resolve()
    raise RuntimeError("terminalapp-worker.exe was not found; build the helper first")


def run_json(helper, env, args, payload=None, timeout=30):
    command = [str(helper), *args]
    if payload is not None:
        command.extend(["--payload", json.dumps(payload)])
    result = subprocess.run(
        command,
        env=env,
        text=True,
        encoding="utf-8",
        capture_output=True,
        timeout=timeout,
        creationflags=CREATE_NO_WINDOW,
    )
    if result.returncode != 0:
        raise RuntimeError(f"{args[0]} failed: {result.stderr.strip() or result.stdout.strip()}")
    return json.loads(result.stdout.strip()) if result.stdout.strip() else None


def main() -> None:
    providers = [arg for arg in sys.argv[1:] if not arg.startswith("-")] or ["claude", "codex", "grok"]
    helper = helper_path()
    print(f"helper: {helper}\nproviders: {', '.join(providers)}\n")
    with tempfile.TemporaryDirectory(prefix="terminalapp-worker-real-") as temp:
        temp_path = pathlib.Path(temp)
        ledger = temp_path / "ledger"
        cwd = temp_path / "workspace"
        cwd.mkdir()
        config = temp_path / "config.json"
        config.write_text(json.dumps({"workerMeeting": {"defaults": {"timeoutSec": 240}}}), encoding="utf-8")
        env = dict(os.environ)
        env.update(
            {
                "TERMINALAPP_WORKER_ROOT": str(ledger),
                "TERMINALAPP_CONFIG_PATH": str(config),
                "TERMINALAPP_WORKER_TEST_SCOPE": uuid.uuid4().hex,
            }
        )
        # The harness itself may be running inside a TerminalApp tile; strip the
        # inherited tab identity so these jobs carry no foreign session id.
        for inherited in ("TERMINALAPP_SESSION_ID", "TERMINALAPP_DELEGATION_TOKEN"):
            env.pop(inherited, None)

        broker = subprocess.Popen(
            [str(helper), "broker", "--serve"],
            env=env,
            stdin=subprocess.DEVNULL,
            stdout=subprocess.DEVNULL,
            stderr=subprocess.DEVNULL,
            creationflags=CREATE_NO_WINDOW,
        )
        try:
            deadline = time.monotonic() + 8
            targets = None
            while time.monotonic() < deadline:
                try:
                    targets = run_json(helper, env, ["targets", "--json"], timeout=5)
                    break
                except Exception:
                    time.sleep(0.1)
            check("isolated broker becomes reachable", isinstance(targets, list))
            available = {t["id"]: t for t in (targets or [])}

            for provider in providers:
                target = available.get(provider)
                if not target or not target.get("available"):
                    check(f"{provider}: CLI available", False, (target or {}).get("detail", "unknown provider"))
                    continue
                token = f"{provider.upper()}-REAL-{random.randrange(1000, 9999)}"
                (cwd / f"answer-{provider}.txt").write_text(f"The token is {token}\n", encoding="utf-8")
                started = time.monotonic()
                job = run_json(
                    helper,
                    env,
                    ["spawn"],
                    {
                        "label": f"real-{provider}",
                        "task": (
                            f"Read the file answer-{provider}.txt in your working directory "
                            "and state the exact token it contains."
                        ),
                        "taskKind": "research",
                        "provider": provider,
                        "cwd": str(cwd),
                        "timeoutSec": 240,
                    },
                )
                waited = run_json(helper, env, ["wait", "--timeout", "240", job["id"]], timeout=260)
                final = waited["jobs"][0]
                seconds = time.monotonic() - started
                result = run_json(helper, env, ["result", job["id"]])
                report = result.get("report", "") or ""
                check(
                    f"{provider}: real worker succeeds",
                    final.get("status") == "succeeded",
                    f"status={final.get('status')} exit={final.get('exitCode')} "
                    f"err={(final.get('error') or {}).get('message', '')[:120]} {seconds:.0f}s",
                )
                check(
                    f"{provider}: extracted report contains the token",
                    token in report,
                    f"reportPresent={final.get('reportPresent')} head={report[:120]!r}",
                )
                check(
                    f"{provider}: session captured for resume",
                    bool((final.get("session") or {}).get("id")),
                    str((final.get("session") or {}).get("id", ""))[:40],
                )
        finally:
            broker.terminate()
            try:
                broker.wait(timeout=5)
            except subprocess.TimeoutExpired:
                broker.kill()
                broker.wait(timeout=5)

    failed = [name for name, ok in checks if not ok]
    print(f"\n{len(checks) - len(failed)} passed, {len(failed)} failed")
    if failed:
        print("Failed: " + ", ".join(failed))
    raise SystemExit(1 if failed else 0)


if __name__ == "__main__":
    main()
