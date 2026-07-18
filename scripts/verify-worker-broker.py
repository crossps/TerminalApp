"""Isolated lifecycle verification for terminalapp-worker.exe and the fake adapter.

Build the helper first, then run with base Python 3.11. The verifier uses a
private broker pipe scope, config, and ledger root; it never reads or mutates
the user's real worker ledger or provider authentication.
"""

from __future__ import annotations

import json
import os
import pathlib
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
    raise RuntimeError(
        "terminalapp-worker.exe was not found; build the helper or set "
        "TERMINALAPP_WORKER_EXE"
    )


def run_json(
    helper: pathlib.Path,
    env: dict[str, str],
    args: list[str],
    payload: dict | None = None,
    expect_ok: bool = True,
    timeout: float = 20,
):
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
    if expect_ok and result.returncode != 0:
        raise RuntimeError(
            f"{' '.join(command)} failed ({result.returncode}): {result.stderr.strip()}"
        )
    if not expect_ok:
        return result
    text = result.stdout.strip()
    return json.loads(text) if text else None


def wait_status(
    helper: pathlib.Path,
    env: dict[str, str],
    job_id: str,
    wanted: set[str],
    timeout: float = 10,
):
    deadline = time.monotonic() + timeout
    latest = None
    while time.monotonic() < deadline:
        latest = run_json(helper, env, ["status", job_id])
        if latest.get("status") in wanted:
            return latest
        time.sleep(0.05)
    return latest


def worker(label: str, task: str, **extra) -> dict:
    value = {
        "label": label,
        "task": task,
        "taskKind": "research",
        "provider": "fake",
        "permissionPolicy": "readOnly",
        "isolation": "shared",
    }
    value.update(extra)
    return value


def main() -> None:
    helper = helper_path()
    with tempfile.TemporaryDirectory(prefix="terminalapp-worker-verify-") as temp:
        temp_path = pathlib.Path(temp)
        ledger = temp_path / "ledger"
        cwd = temp_path / "workspace"
        cwd.mkdir()
        config = temp_path / "config.json"
        config.write_text(
            json.dumps(
                {
                    "workerMeeting": {
                        # `defaults.target` is RETIRED and deliberately left here:
                        # every real config.json written before 2026-07-15 still
                        # carries it (load_config merges keys in, never out), so
                        # this fixture proves a leftover cannot resurrect a global
                        # default worker -- the uncrewed check below must still be
                        # refused with this key present.
                        "defaults": {
                            "target": "fake",
                            "maxParallel": 2,
                            "timeoutSec": 10,
                            "isolation": "shared",
                        },
                        "adapters": {
                            "claude": {"defaultModel": None},
                            "codex": {"defaultModel": None},
                            "grok": {"defaultModel": "grok-4.5"},
                            "opencode": {"defaultModel": None},
                            "fake": {"defaultModel": None},
                        },
                        "maxConcurrency": 4,
                        "maxDepth": 1,
                        "fallbacks": [],
                        "preferExternalWorkers": True,
                        "requireReports": True,
                        "leadMustVerify": True,
                        "permissions": {
                            "research": "readOnly",
                            "review": "readOnly",
                            "testing": "workspaceWrite",
                            "implementation": "workspaceWrite",
                        },
                    }
                }
            ),
            encoding="utf-8",
        )
        env = dict(os.environ)
        env.update(
            {
                "TERMINALAPP_WORKER_ROOT": str(ledger),
                "TERMINALAPP_CONFIG_PATH": str(config),
                "TERMINALAPP_ENABLE_FAKE_WORKER": "1",
                "TERMINALAPP_WORKER_TEST_SCOPE": uuid.uuid4().hex,
            }
        )
        # This harness may itself be running inside a TerminalApp tile (a
        # Claude Code session launched from ClaudeCode.exe carries a real
        # TERMINALAPP_SESSION_ID), and the helper lifts that id into every
        # spawn/crew payload by design. Strip the inherited tile identity so
        # the uncrewed and outside-a-tile checks test what they claim to.
        for inherited in ("TERMINALAPP_SESSION_ID", "TERMINALAPP_DELEGATION_TOKEN"):
            env.pop(inherited, None)
        broker = subprocess.Popen(
            [str(helper), "broker", "--serve"],
            env=env,
            stdin=subprocess.DEVNULL,
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
            text=True,
            encoding="utf-8",
            creationflags=CREATE_NO_WINDOW,
        )
        try:
            deadline = time.monotonic() + 8
            targets = None
            while time.monotonic() < deadline:
                try:
                    targets = run_json(helper, env, ["targets", "--json"], timeout=2)
                    break
                except Exception:
                    time.sleep(0.05)
            check("isolated broker becomes reachable", isinstance(targets, list))
            fake = next((target for target in (targets or []) if target.get("id") == "fake"), None)
            check("fake adapter is available", bool(fake and fake.get("available")))

            duplicate = subprocess.run(
                [str(helper), "broker", "--serve"],
                env=env,
                text=True,
                encoding="utf-8",
                capture_output=True,
                timeout=5,
                creationflags=CREATE_NO_WINDOW,
            )
            check("second broker is rejected", duplicate.returncode != 0)

            success = run_json(
                helper,
                env,
                ["spawn"],
                worker("success", "complete [fake:sleep=40]", cwd=str(cwd)),
            )
            success_wait = run_json(
                helper,
                env,
                ["wait", "--timeout", "10", success["id"]],
            )
            success_job = success_wait["jobs"][0]
            check("fake worker succeeds", success_job.get("status") == "succeeded")
            result = run_json(helper, env, ["result", success["id"]])
            check("normalized report is captured", "Completed deterministic fake worker" in result.get("report", ""))
            check("fake session is resumable", bool(result["job"]["session"].get("resumable")))

            # --- Per-tab crew ----------------------------------------------
            # The landing page's CREW pick reaches a spawn through the tile's
            # environment, and must stay switchable while the broker keeps
            # running (settings are cached at broker start; the crew must not be).
            session_id = "sess_" + uuid.uuid4().hex
            crew_env = dict(env)
            crew_env["TERMINALAPP_SESSION_ID"] = session_id

            set_crew = run_json(
                helper,
                env,
                ["crew", "set", "--session-id", session_id, "--target", "fake", "--model", "crew-model-1"],
            )
            check(
                "crew set is stored and echoed back",
                set_crew.get("crew", {}).get("model") == "crew-model-1"
                and set_crew.get("crew", {}).get("target") == "fake",
            )
            check(
                "crew persists to the ledger, not to config",
                (ledger / "sessions" / f"{session_id}.json").is_file()
                and "crew-model-1" not in config.read_text(encoding="utf-8"),
            )

            # The tile passes no provider/model at all — the crew supplies both.
            crewed = run_json(
                helper,
                crew_env,
                ["spawn"],
                worker("crewed", "crew check [fake:sleep=10]", cwd=str(cwd), provider=None),
            )
            crewed_job = wait_status(helper, env, crewed["id"], {"succeeded", "failed"})
            check(
                "an env-stamped session applies its crew model",
                crewed_job.get("resolvedModel") == "crew-model-1"
                and crewed_job.get("modelSource") == "session_crew",
                f"model={crewed_job.get('resolvedModel')} source={crewed_job.get('modelSource')}",
            )
            check(
                "the job records which tab ordered it",
                crewed_job.get("originSessionId") == session_id,
            )

            # An explicit model is a deliberate per-assignment override.
            override = run_json(
                helper,
                crew_env,
                ["spawn"],
                worker("override", "override [fake:sleep=10]", cwd=str(cwd), provider=None, model="explicit-model"),
            )
            override_job = wait_status(helper, env, override["id"], {"succeeded", "failed"})
            check(
                "an explicit request model outranks the crew",
                override_job.get("resolvedModel") == "explicit-model"
                and override_job.get("modelSource") == "job",
            )

            # THE claim behind the live switch: no broker restart, no respawn.
            run_json(
                helper,
                env,
                ["crew", "set", "--session-id", session_id, "--target", "fake", "--model", "crew-model-2"],
            )
            switched = run_json(
                helper,
                crew_env,
                ["spawn"],
                worker("switched", "switched [fake:sleep=10]", cwd=str(cwd), provider=None),
            )
            switched_job = wait_status(helper, env, switched["id"], {"succeeded", "failed"})
            check(
                "re-crewing a live tab takes effect with no broker restart",
                switched_job.get("resolvedModel") == "crew-model-2",
                f"model={switched_job.get('resolvedModel')}",
            )

            # A tile that hired nobody has NO workers: the submission is refused
            # outright rather than quietly staffed from a global default, and the
            # refusal tells the lead to do the work with its own subagents --
            # exactly how the harness behaved before workers existed.
            uncrewed = run_json(
                helper,
                env,
                ["spawn"],
                worker("uncrewed", "uncrewed [fake:sleep=10]", cwd=str(cwd), provider=None),
                expect_ok=False,
            )
            check(
                "a session with no crew is refused, not silently staffed",
                uncrewed.returncode != 0,
            )
            check(
                "the refusal tells the lead to do the work itself",
                "do the work yourself" in (uncrewed.stdout + uncrewed.stderr).lower(),
                (uncrewed.stdout + uncrewed.stderr)[:200],
            )

            cleared = run_json(helper, env, ["crew", "clear", "--session-id", session_id])
            check("crew clear removes the record", cleared.get("removed") is True)
            after_clear = run_json(helper, env, ["crew", "get", "--session-id", session_id])
            check(
                "a cleared crew reads back empty",
                after_clear.get("crew", {}).get("model") is None
                and after_clear.get("crew", {}).get("target") is None,
            )

            unknown = run_json(
                helper,
                env,
                ["crew", "set", "--session-id", session_id, "--target", "nonesuch"],
                expect_ok=False,
            )
            check("an unknown crew provider is rejected", unknown.returncode != 0)

            # A model id belongs to exactly one provider; a floating model with
            # no target could only be dropped silently or smuggled across
            # providers, so storing one is refused outright.
            floating = run_json(
                helper,
                env,
                ["crew", "set", "--session-id", session_id, "--model", "orphan-model"],
                expect_ok=False,
            )
            check("a crew model without a target is rejected", floating.returncode != 0)

            batch = run_json(
                helper,
                env,
                ["delegate"],
                {
                    "meeting": {
                        "title": "Atomic batch",
                        "brief": "fake verification",
                        "cwd": str(cwd),
                        "maxParallel": 2,
                        "timeoutSec": 10,
                        "isolation": "shared",
                    },
                    "workers": [
                        worker("batch-a", "A [fake:sleep=120]"),
                        worker("batch-b", "B [fake:sleep=120]"),
                    ],
                },
            )
            batch_ids = [job["id"] for job in batch]
            batch_wait = run_json(
                helper,
                env,
                ["wait", "--timeout", "10", *batch_ids],
            )
            batch_jobs = batch_wait["jobs"]
            meeting_ids = {job.get("meetingId") for job in batch_jobs}
            check("batch workers share one meeting", len(meeting_ids) == 1 and None not in meeting_ids)
            check("batch workers both succeed", all(job.get("status") == "succeeded" for job in batch_jobs))
            meeting_id = next(iter(meeting_ids))
            meeting = run_json(helper, env, ["meetings", "get", meeting_id])
            check(
                "completed meeting awaits lead verification",
                meeting.get("status") == "awaiting_verification",
            )
            verified = run_json(
                helper,
                env,
                ["meetings", "verify", "--verifier", "broker-test", meeting_id],
            )
            check("lead verification completes meeting", verified.get("status") == "verified")

            before_jobs = set((ledger / "jobs").iterdir())
            invalid = run_json(
                helper,
                env,
                ["delegate"],
                {
                    "meeting": {"title": "Must rollback", "cwd": str(cwd)},
                    "workers": [
                        worker("valid", "valid"),
                        worker("invalid", ""),
                    ],
                },
                expect_ok=False,
            )
            after_jobs = set((ledger / "jobs").iterdir())
            check("invalid batch is rejected", invalid.returncode != 0)
            check("invalid batch persists no jobs", before_jobs == after_jobs)
            transaction_files = list((ledger / "transactions").glob("*.json"))
            check("batch journals are cleaned", not transaction_files)

            hanging = run_json(
                helper,
                env,
                ["spawn"],
                worker("cancel", "hang [fake:hang]", cwd=str(cwd)),
            )
            running = wait_status(helper, env, hanging["id"], {"running"})
            check("hanging worker reaches running", running and running.get("status") == "running")
            run_json(helper, env, ["cancel", hanging["id"], "--reason", "test cancel"])
            cancelled = wait_status(helper, env, hanging["id"], {"cancelled"})
            check("canonical job-ID cancellation completes", cancelled and cancelled.get("status") == "cancelled")

            timed = run_json(
                helper,
                env,
                ["spawn"],
                worker("timeout", "timeout [fake:hang]", cwd=str(cwd), timeoutSec=1),
            )
            timed_out = wait_status(helper, env, timed["id"], {"timed_out"}, timeout=5)
            check(
                "timeout reaches timed_out",
                timed_out and timed_out.get("status") == "timed_out",
            )

            parent = run_json(
                helper,
                env,
                ["spawn"],
                worker("parent", "parent [fake:hang]", cwd=str(cwd)),
            )
            wait_status(helper, env, parent["id"], {"running"})
            child = run_json(
                helper,
                env,
                ["request", "spawn_worker"],
                worker(
                    "too-deep",
                    "must reject",
                    cwd=str(cwd),
                    parentJobId=parent["id"],
                ),
                expect_ok=False,
            )
            check("maxDepth rejects a depth-two child", child.returncode != 0)
            run_json(helper, env, ["cancel", parent["id"]])
            wait_status(helper, env, parent["id"], {"cancelled"})

            traversal = run_json(
                helper,
                env,
                ["status", "../not-a-job"],
                expect_ok=False,
            )
            check("path traversal job ID is rejected", traversal.returncode != 0)

            mcp_input = "\n".join(
                [
                    json.dumps({"jsonrpc": "2.0", "id": 1, "method": "initialize", "params": {}}),
                    json.dumps({"jsonrpc": "2.0", "id": 2, "method": "tools/list", "params": {}}),
                    json.dumps({"jsonrpc": "2.0", "id": 3, "method": "tools/call", "params": {"name": "get_worker_crew", "arguments": {}}}),
                    "",
                ]
            )
            mcp = subprocess.run(
                [str(helper), "mcp"],
                env=env,  # deliberately NO TERMINALAPP_SESSION_ID — a lead outside a tile
                input=mcp_input,
                text=True,
                encoding="utf-8",
                capture_output=True,
                timeout=10,
                creationflags=CREATE_NO_WINDOW,
            )
            lines = [json.loads(line) for line in mcp.stdout.splitlines() if line.strip()]
            tool_names = {
                tool["name"]
                for response in lines
                for tool in response.get("result", {}).get("tools", [])
            }
            check("MCP initialize, tools/list, tools/call respond", len(lines) == 3 and mcp.returncode == 0)
            check("MCP exposes provider-neutral delegation", {"delegate_worker", "spawn_worker", "cancel_worker"} <= tool_names)
            check("MCP stdout remains JSON-RPC only", all(line.get("jsonrpc") == "2.0" for line in lines))
            # A globally-registered MCP server also runs in sessions that are not
            # TerminalApp tiles. get_worker_crew there is a normal no-crew state
            # answered with the same actionable hint the spawn path gives — not
            # a "sessionId is required" error the lead cannot act on.
            outside = next((line for line in lines if line.get("id") == 3), {})
            outside_result = outside.get("result", {})
            outside_crew = (outside_result.get("structuredContent") or {})
            check(
                "get_worker_crew outside a tile answers no-crew with the hint",
                outside_result.get("isError") is False
                and outside_crew.get("sessionId") is None
                and (outside_crew.get("crew") or {}).get("target") is None
                and "do the work yourself" in str(outside_crew.get("hint", "")),
                str(outside_result)[:200],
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
