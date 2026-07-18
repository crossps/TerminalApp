use std::io::{BufRead, Read, Write};
use std::path::{Path, PathBuf};
use std::time::Duration;

use serde_json::{json, Value};
use terminal_app::worker_broker::control::{broker_request, serve_broker};
use terminal_app::worker_broker::process::run_worker_host;
use terminal_app::worker_broker::BrokerRuntime;

fn main() {
    if let Err(error) = run() {
        eprintln!("terminalapp-worker: {error}");
        std::process::exit(1);
    }
}

fn run() -> Result<(), String> {
    let mut args: Vec<String> = std::env::args().skip(1).collect();
    let command = if args.is_empty() {
        "help".to_string()
    } else {
        args.remove(0)
    };
    match command.as_str() {
        "__worker-host" => return run_worker_host(),
        "__fake-worker" => {
            let job_id = take_option(&mut args, "--job-id")?
                .ok_or_else(|| "--job-id is required".to_string())?;
            let task = take_option(&mut args, "--task")?
                .ok_or_else(|| "--task is required".to_string())?;
            return run_fake_worker(&job_id, &task);
        }
        "__fake-child" => return run_fake_child(args.iter().any(|arg| arg == "--grandchild")),
        "help" | "--help" | "-h" => return print_help(),
        "--version" | "-V" => {
            println!("terminalapp-worker {}", env!("CARGO_PKG_VERSION"));
            return Ok(());
        }
        _ => {}
    }

    let helper = std::env::current_exe().map_err(|e| e.to_string())?;
    match command.as_str() {
        "broker" => {
            if !args.iter().any(|arg| arg == "--serve") {
                return Err("broker requires --serve".into());
            }
            let runtime = BrokerRuntime::open(helper)?;
            serve_broker(runtime)
        }
        "mcp" => run_mcp(&helper),
        "targets" | "doctor" => {
            let value = broker_call(&helper, "targets", json!({}))?;
            print_value(&value, args.iter().any(|arg| arg == "--json"))
        }
        "request" => {
            let operation = take_positional(&mut args, "operation")?;
            print_json(broker_call(&helper, &operation, input_value(&mut args)?)?)
        }
        "spawn" => print_json(broker_call(
            &helper,
            "spawn_worker",
            input_value(&mut args)?,
        )?),
        "delegate" | "spawn-many" => print_json(broker_call(
            &helper,
            "delegate_worker",
            input_value(&mut args)?,
        )?),
        "status" => print_json(broker_call(
            &helper,
            "worker_status",
            json!({"id":take_positional(&mut args, "job id")?}),
        )?),
        "result" => print_json(broker_call(
            &helper,
            "worker_result",
            json!({"id":take_positional(&mut args, "job id")?}),
        )?),
        "wait" => {
            let timeout = take_option(&mut args, "--timeout")?
                .and_then(|value| value.parse().ok())
                .unwrap_or(300u64);
            let any = remove_flag(&mut args, "--any");
            if args.is_empty() {
                return Err("wait requires at least one job id".into());
            }
            print_json(broker_call(
                &helper,
                "wait_workers",
                json!({"ids":args,"timeoutSec":timeout,"waitForAny":any}),
            )?)
        }
        "cancel" => {
            let reason = take_option(&mut args, "--reason")?;
            let id = take_positional(&mut args, "job id")?;
            print_json(broker_call(
                &helper,
                "cancel_worker",
                json!({"id":id,"reason":reason}),
            )?)
        }
        "resume" => {
            let task = take_option(&mut args, "--task")?;
            let id = take_positional(&mut args, "job id")?;
            print_json(broker_call(
                &helper,
                "resume_worker",
                json!({"id":id,"task":task}),
            )?)
        }
        "meetings" => run_meetings(&helper, &mut args),
        "crew" => run_crew(&helper, &mut args),
        "setup" => {
            let provider = take_option(&mut args, "--print")?
                .ok_or_else(|| "setup requires --print <provider>".to_string())?;
            print_setup(&helper, &provider)
        }
        _ => Err(format!(
            "unknown command: {command}; run terminalapp-worker --help"
        )),
    }
}

fn broker_call(helper: &Path, operation: &str, mut payload: Value) -> Result<Value, String> {
    let spawning = matches!(
        operation,
        "create_meeting"
            | "spawn"
            | "spawn_worker"
            | "spawn_many"
            | "spawn_workers"
            | "delegate"
            | "delegate_worker"
    );
    if spawning {
        if let Some(token) = std::env::var_os("TERMINALAPP_DELEGATION_TOKEN") {
            let object = payload
                .as_object_mut()
                .ok_or_else(|| "worker request payload must be a JSON object".to_string())?;
            object.insert(
                "delegationToken".into(),
                Value::String(token.to_string_lossy().into_owned()),
            );
        }
    }
    // Which TerminalApp tab is asking. Read from our own environment rather than
    // taken as a parameter, exactly like delegationToken: an MCP server is a
    // child of the CLI, which is a child of that tab's PTY, so the id arrives by
    // inheritance and is absent from the tool schemas — the lead cannot pick,
    // forge, or forget its own crew.
    if spawning || matches!(operation, "get_worker_crew" | "get_session_crew") {
        if let Some(session_id) = std::env::var_os("TERMINALAPP_SESSION_ID") {
            let object = payload
                .as_object_mut()
                .ok_or_else(|| "worker request payload must be a JSON object".to_string())?;
            object
                .entry("sessionId")
                .or_insert_with(|| Value::String(session_id.to_string_lossy().into_owned()));
        }
    }
    broker_request(helper, operation, payload)
}

fn print_help() -> Result<(), String> {
    println!("terminalapp-worker {}\n\nUSAGE:\n  terminalapp-worker broker --serve\n  terminalapp-worker mcp\n  terminalapp-worker targets [--json]\n  terminalapp-worker doctor [--json]\n  terminalapp-worker delegate [--file request.json | --payload JSON]\n  terminalapp-worker spawn [--file request.json | --payload JSON]\n  terminalapp-worker status <job-id>\n  terminalapp-worker wait [--timeout SEC] [--any] <job-id>...\n  terminalapp-worker result <job-id>\n  terminalapp-worker cancel <job-id> [--reason TEXT]\n  terminalapp-worker resume <job-id> [--task TEXT]\n  terminalapp-worker meetings list|get|create|verify ...\n  terminalapp-worker crew get|set|clear [--session-id ID] [--target NAME] [--model ID]\n  terminalapp-worker setup --print <provider>", env!("CARGO_PKG_VERSION"));
    Ok(())
}

/// Inspect or set which provider/model a tab's workers run on. `--session-id`
/// is optional for get/clear: without it the id is read from
/// TERMINALAPP_SESSION_ID, so running this inside a tile answers for that tile.
fn run_crew(helper: &Path, args: &mut Vec<String>) -> Result<(), String> {
    let command = take_positional(args, "crew command")?;
    let session_of = |args: &mut Vec<String>| -> Result<String, String> {
        if let Some(value) = take_option(args, "--session-id")? {
            return Ok(value);
        }
        std::env::var("TERMINALAPP_SESSION_ID")
            .map_err(|_| "--session-id is required outside a TerminalApp tile".to_string())
    };
    match command.as_str() {
        "get" => print_json(broker_call(
            helper,
            "get_session_crew",
            json!({ "sessionId": session_of(args)? }),
        )?),
        "set" => {
            let target = take_option(args, "--target")?;
            let model = take_option(args, "--model")?;
            let session_id = session_of(args)?;
            print_json(broker_call(
                helper,
                "set_session_crew",
                json!({"sessionId": session_id, "target": target, "model": model}),
            )?)
        }
        "clear" => print_json(broker_call(
            helper,
            "clear_session_crew",
            json!({ "sessionId": session_of(args)? }),
        )?),
        _ => Err(format!(
            "unknown crew command: {command}; expected get|set|clear"
        )),
    }
}

fn run_meetings(helper: &Path, args: &mut Vec<String>) -> Result<(), String> {
    let command = take_positional(args, "meeting command")?;
    match command.as_str() {
        "list" => print_json(broker_call(helper, "list_worker_meetings", json!({}))?),
        "get" => print_json(broker_call(
            helper,
            "get_worker_meeting",
            json!({"id":take_positional(args, "meeting id")?}),
        )?),
        "create" => print_json(broker_call(helper, "create_meeting", input_value(args)?)?),
        "verify" => {
            let verifier = take_option(args, "--verifier")?.unwrap_or_else(|| "lead".into());
            let notes = take_option(args, "--notes")?;
            let id = take_positional(args, "meeting id")?;
            print_json(broker_call(
                helper,
                "verify_worker_meeting",
                json!({"id":id,"verifier":verifier,"notes":notes}),
            )?)
        }
        _ => Err("meeting command must be list, get, create, or verify".into()),
    }
}

fn take_option(args: &mut Vec<String>, name: &str) -> Result<Option<String>, String> {
    let Some(index) = args.iter().position(|arg| arg == name) else {
        return Ok(None);
    };
    args.remove(index);
    if index >= args.len() {
        return Err(format!("{name} requires a value"));
    }
    Ok(Some(args.remove(index)))
}

fn remove_flag(args: &mut Vec<String>, name: &str) -> bool {
    if let Some(index) = args.iter().position(|arg| arg == name) {
        args.remove(index);
        true
    } else {
        false
    }
}

fn take_positional(args: &mut Vec<String>, label: &str) -> Result<String, String> {
    let index = args
        .iter()
        .position(|arg| !arg.starts_with('-'))
        .ok_or_else(|| format!("{label} is required"))?;
    Ok(args.remove(index))
}

fn input_value(args: &mut Vec<String>) -> Result<Value, String> {
    let file = take_option(args, "--file")?.map(PathBuf::from);
    let payload = take_option(args, "--payload")?;
    let text = if let Some(path) = file {
        std::fs::read_to_string(&path)
            .map_err(|e| format!("could not read {}: {e}", path.display()))?
    } else if let Some(payload) = payload {
        payload
    } else {
        let mut text = String::new();
        std::io::stdin()
            .read_to_string(&mut text)
            .map_err(|e| e.to_string())?;
        text
    };
    if text.trim().is_empty() {
        return Ok(json!({}));
    }
    serde_json::from_str(&text).map_err(|e| format!("invalid JSON input: {e}"))
}

fn print_json(value: Value) -> Result<(), String> {
    println!(
        "{}",
        serde_json::to_string_pretty(&value).map_err(|e| e.to_string())?
    );
    Ok(())
}

fn print_value(value: &Value, as_json: bool) -> Result<(), String> {
    if as_json {
        return print_json(value.clone());
    }
    let targets = value
        .as_array()
        .ok_or_else(|| "invalid targets response".to_string())?;
    for target in targets {
        let ready = if target
            .get("available")
            .and_then(Value::as_bool)
            .unwrap_or(false)
        {
            "ready"
        } else {
            "unavailable"
        };
        println!(
            "{:<10} {:<12} {}",
            target
                .get("displayName")
                .and_then(Value::as_str)
                .unwrap_or("unknown"),
            ready,
            target.get("detail").and_then(Value::as_str).unwrap_or("")
        );
    }
    Ok(())
}

fn print_setup(helper: &Path, provider: &str) -> Result<(), String> {
    let command = helper.to_string_lossy();
    match provider.to_ascii_lowercase().as_str() {
        "claude" => println!("Add this stdio MCP server to Claude Code:\n  claude mcp add --transport stdio terminalapp-workers -- \"{command}\" mcp"),
        "codex" => println!("Register an stdio MCP server named terminalapp-workers with command:\n  \"{command}\" mcp\nUse Codex's MCP configuration command for your installed version."),
        "grok" => println!("Register terminalapp-workers as an stdio MCP server using:\n  \"{command}\" mcp\nGrok CLI support varies by version; the helper CLI remains available."),
        "opencode" => println!("Register an stdio MCP server named terminalapp-workers with command:\n  \"{command}\" mcp\nUse OpenCode's MCP configuration for your installed version."),
        _ => return Err("provider must be claude, codex, grok, or opencode".into()),
    }
    Ok(())
}

fn run_mcp(helper: &Path) -> Result<(), String> {
    let stdin = std::io::stdin();
    let mut stdout = std::io::stdout().lock();
    for line in stdin.lock().lines() {
        let line = line.map_err(|e| e.to_string())?;
        if line.trim().is_empty() {
            continue;
        }
        let request: Value = match serde_json::from_str(&line) {
            Ok(value) => value,
            Err(error) => {
                writeln!(stdout, "{}", json!({"jsonrpc":"2.0","id":null,"error":{"code":-32700,"message":error.to_string()}})).map_err(|e| e.to_string())?;
                stdout.flush().map_err(|e| e.to_string())?;
                continue;
            }
        };
        let Some(id) = request.get("id").cloned() else {
            continue;
        };
        let method = request.get("method").and_then(Value::as_str).unwrap_or("");
        let response = match method {
            "initialize" => {
                json!({"jsonrpc":"2.0","id":id,"result":{"protocolVersion":"2025-06-18","capabilities":{"tools":{"listChanged":false}},"serverInfo":{"name":"terminalapp-workers","version":env!("CARGO_PKG_VERSION")}}})
            }
            "ping" => json!({"jsonrpc":"2.0","id":id,"result":{}}),
            "tools/list" => json!({"jsonrpc":"2.0","id":id,"result":{"tools":mcp_tools()}}),
            "tools/call" => {
                let params = request.get("params").cloned().unwrap_or_else(|| json!({}));
                let name = params.get("name").and_then(Value::as_str).unwrap_or("");
                let arguments = params
                    .get("arguments")
                    .cloned()
                    .unwrap_or_else(|| json!({}));
                match mcp_operation(name) {
                    Some(operation) => match broker_call(helper, operation, arguments) {
                        Ok(result) => {
                            json!({"jsonrpc":"2.0","id":id,"result":{"content":[{"type":"text","text":serde_json::to_string_pretty(&result).unwrap_or_default()}],"structuredContent":result,"isError":false}})
                        }
                        Err(error) => {
                            json!({"jsonrpc":"2.0","id":id,"result":{"content":[{"type":"text","text":error}],"isError":true}})
                        }
                    },
                    None => {
                        json!({"jsonrpc":"2.0","id":id,"error":{"code":-32602,"message":"unknown worker tool"}})
                    }
                }
            }
            _ => {
                json!({"jsonrpc":"2.0","id":id,"error":{"code":-32601,"message":"method not found"}})
            }
        };
        writeln!(
            stdout,
            "{}",
            serde_json::to_string(&response).map_err(|e| e.to_string())?
        )
        .map_err(|e| e.to_string())?;
        stdout.flush().map_err(|e| e.to_string())?;
    }
    Ok(())
}

fn mcp_operation(name: &str) -> Option<&'static str> {
    Some(match name {
        "list_worker_targets" => "list_worker_targets",
        "get_worker_crew" => "get_worker_crew",
        "delegate_worker" => "delegate_worker",
        "spawn_worker" => "spawn_worker",
        "spawn_workers" => "spawn_workers",
        "wait_workers" => "wait_workers",
        "worker_status" => "worker_status",
        "worker_result" => "worker_result",
        "cancel_worker" => "cancel_worker",
        "resume_worker" => "resume_worker",
        "list_worker_meetings" => "list_worker_meetings",
        "get_worker_meeting" => "get_worker_meeting",
        "verify_worker_meeting" => "verify_worker_meeting",
        _ => return None,
    })
}

fn mcp_tools() -> Value {
    let empty = json!({"type":"object","properties":{},"additionalProperties":false});
    let job_id = json!({
        "type":"object",
        "properties":{"id":{"type":"string","minLength":1,"maxLength":96}},
        "required":["id"],
        "additionalProperties":false
    });
    let worker = json!({
        "type":"object",
        "properties":{
            "meetingId":{"type":["string","null"]},
            "parentJobId":{"type":["string","null"]},
            "label":{"type":"string","minLength":1},
            "role":{"type":"string"},
            "task":{"type":"string","minLength":1},
            "taskKind":{"type":"string","enum":["research","review","testing","implementation"]},
            "cwd":{"type":["string","null"]},
            "provider":{"type":["string","null"],"enum":["claude","codex","grok","opencode","fake",null]},
            "model":{"type":["string","null"]},
            "timeoutSec":{"type":["integer","null"],"minimum":1,"maximum":86400},
            "permissionPolicy":{"type":["string","null"],"enum":["readOnly","workspaceWrite",null]},
            "isolation":{"type":["string","null"],"enum":["auto","shared","worktree",null]},
            "orchestrator":{"type":"object","additionalProperties":true}
        },
        "required":["label","task"],
        "additionalProperties":false
    });
    let meeting = json!({
        "type":"object",
        "properties":{
            "title":{"type":"string","minLength":1},
            "brief":{"type":"string"},
            "cwd":{"type":"string","minLength":1},
            "orchestrator":{"type":"object","additionalProperties":true},
            "parentMeetingId":{"type":["string","null"]},
            "createdByJobId":{"type":["string","null"]},
            "maxParallel":{"type":["integer","null"],"minimum":1},
            "timeoutSec":{"type":["integer","null"],"minimum":1,"maximum":86400},
            "isolation":{"type":["string","null"],"enum":["auto","shared","worktree",null]}
        },
        "required":["title","cwd"],
        "additionalProperties":false
    });
    let batch = json!({
        "type":"object",
        "properties":{
            "meeting":meeting,
            "meetingId":{"type":["string","null"]},
            "workers":{"type":"array","minItems":1,"items":worker.clone()}
        },
        "required":["workers"],
        "additionalProperties":false
    });
    json!([
        {"name":"list_worker_targets","description":"List available worker providers, defaults, versions, and capability gates.","inputSchema":empty.clone()},
        {"name":"get_worker_crew","description":"Report the crew this session was launched with: which provider and model its workers run on. Omit provider and model when delegating and this crew is applied automatically; pass them only to deliberately override the user's pick for one assignment.","inputSchema":empty.clone()},
        {"name":"delegate_worker","description":"Create an optional meeting and atomically delegate one or more bounded worker assignments. Prefer including a meeting: meeting-less jobs are fire-and-forget and never reach the lead-verification gate. Omit provider and model to use this session's crew.","inputSchema":batch.clone()},
        {"name":"spawn_worker","description":"Spawn one worker job. This session's crew applies when provider or model is omitted, falling back to the configured worker defaults.","inputSchema":worker},
        {"name":"spawn_workers","description":"Atomically spawn multiple worker jobs in one existing meeting.","inputSchema":batch},
        {"name":"wait_workers","description":"Wait a bounded time for any or all supplied canonical job IDs.","inputSchema":{"type":"object","properties":{"ids":{"type":"array","minItems":1,"items":{"type":"string"}},"waitForAny":{"type":"boolean"},"timeoutSec":{"type":["integer","null"],"minimum":0,"maximum":86400}},"required":["ids"],"additionalProperties":false}},
        {"name":"worker_status","description":"Get a canonical worker job record by ID.","inputSchema":job_id.clone()},
        {"name":"worker_result","description":"Get a worker record and normalized final report by canonical job ID.","inputSchema":job_id.clone()},
        {"name":"cancel_worker","description":"Cancel a worker by canonical job ID; raw PIDs are never accepted.","inputSchema":{"type":"object","properties":{"id":{"type":"string"},"reason":{"type":["string","null"]}},"required":["id"],"additionalProperties":false}},
        {"name":"resume_worker","description":"Create a linked continuation job for a resumable worker session.","inputSchema":{"type":"object","properties":{"id":{"type":"string"},"task":{"type":["string","null"]}},"required":["id"],"additionalProperties":false}},
        {"name":"list_worker_meetings","description":"List canonical worker meetings.","inputSchema":empty},
        {"name":"get_worker_meeting","description":"Get a canonical worker meeting by ID.","inputSchema":job_id.clone()},
        {"name":"verify_worker_meeting","description":"Record the lead's explicit verification after every meeting worker is terminal.","inputSchema":{"type":"object","properties":{"id":{"type":"string"},"verifier":{"type":"string"},"notes":{"type":["string","null"]}},"required":["id"],"additionalProperties":false}}
    ])
}

fn run_fake_worker(job_id: &str, task: &str) -> Result<(), String> {
    if task.contains("[fake:fail]") {
        eprintln!("deterministic fake failure for {job_id}");
        return Err("deterministic fake failure".into());
    }
    if task.contains("[fake:child]") {
        let exe = std::env::current_exe().map_err(|e| e.to_string())?;
        std::process::Command::new(exe)
            .args(["__fake-child", "--grandchild"])
            .spawn()
            .map_err(|e| e.to_string())?;
    }
    if task.contains("[fake:hang]") {
        loop {
            std::thread::sleep(Duration::from_secs(60));
        }
    }
    if let Some(ms) = fake_sleep_ms(task) {
        std::thread::sleep(Duration::from_millis(ms));
    }
    println!(
        "{}",
        json!({"event":"result","sessionId":format!("fake-{job_id}"),"report":format!("## Summary\nCompleted deterministic fake worker `{job_id}`.\n\n## Files changed or inspected\nNone.\n\n## Verification\nFake worker lifecycle completed.\n\n## Unresolved issues\nNone.\n\n## Integration notes\nTask: {task}")})
    );
    Ok(())
}

fn fake_sleep_ms(task: &str) -> Option<u64> {
    let marker = "[fake:sleep=";
    let start = task.find(marker)? + marker.len();
    let end = task[start..].find(']')? + start;
    task[start..end].parse().ok()
}

fn run_fake_child(grandchild: bool) -> Result<(), String> {
    if grandchild {
        let exe = std::env::current_exe().map_err(|e| e.to_string())?;
        let _ = std::process::Command::new(exe)
            .args(["__fake-child"])
            .spawn();
    }
    loop {
        std::thread::sleep(Duration::from_secs(60));
    }
}
