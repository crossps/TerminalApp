use std::collections::BTreeMap;
use std::path::Path;

use super::{
    command_version, extract_session, final_json_text, read_output, resolve_command_on_path,
    shell_wrapped_command, InteractiveOpenSpec, SpawnSpec, WorkerAdapter,
};
use crate::worker_broker::model::{
    JobRecord, PermissionPolicy, WorkerCapabilities, WorkerMeetingSettings, WorkerTarget,
};

pub struct GrokAdapter;

/// Rebuild the worker's answer from Grok's `--output-format streaming-json`.
///
/// Grok streams TOKEN DELTAS rather than emitting a final message object:
/// `{"type":"thought","data":"…"}` per reasoning token, `{"type":"text","data":"…"}`
/// per answer token, then one `{"type":"end","stopReason":…,"sessionId":…}`.
/// The report is the concatenation of the `text` deltas only — `thought` deltas
/// are the model's private reasoning and must never reach the report.
///
/// The shared `final_json_text` pointer scan cannot see this shape (there is no
/// `/result` or `/message/content/0/text`, and `data` is a string, not an object),
/// so it matched nothing and fell through to its "Session <id> completed without a
/// textual report." fallback — the worker's real answer was silently discarded.
/// Verified against grok 0.2.101 on 2026-07-15.
fn grok_stream_report(raw: &str) -> Option<String> {
    let mut text = String::new();
    let mut saw_stream_event = false;
    for line in raw.lines() {
        let Ok(value) = serde_json::from_str::<serde_json::Value>(line) else {
            continue;
        };
        let Some(kind) = value.get("type").and_then(|value| value.as_str()) else {
            continue;
        };
        match kind {
            "text" => {
                saw_stream_event = true;
                if let Some(chunk) = value.get("data").and_then(|value| value.as_str()) {
                    text.push_str(chunk);
                }
            }
            "thought" | "end" => saw_stream_event = true,
            _ => {}
        }
    }
    if !saw_stream_event {
        return None;
    }
    let trimmed = text.trim();
    if trimmed.is_empty() {
        None
    } else {
        Some(trimmed.to_string())
    }
}

impl WorkerAdapter for GrokAdapter {
    fn id(&self) -> &'static str {
        "grok"
    }

    fn target(&self, settings: &WorkerMeetingSettings) -> WorkerTarget {
        let path = resolve_command_on_path("grok");
        let version = path
            .as_deref()
            .and_then(|path| command_version(path, &["--version"]));
        WorkerTarget {
            id: "grok".into(),
            display_name: "Grok".into(),
            profile_key: "grok".into(),
            available: path.is_some(),
            executable: path
                .as_ref()
                .map(|path| path.to_string_lossy().into_owned()),
            version,
            detail: if path.is_some() {
                "Headless prompt-file worker with resumable sessions".into()
            } else {
                "Grok CLI was not found on PATH".into()
            },
            default_model: settings
                .adapters
                .get("grok")
                .and_then(|value| value.default_model.clone()),
            capabilities: WorkerCapabilities {
                headless: true,
                cancel: true,
                resume: true,
                fork: true,
                followup: true,
                model_selection: true,
                structured_output: true,
                prompt_file: true,
                worktree: true,
                graceful_cancel: false,
            },
        }
    }

    fn build_spawn(
        &self,
        job: &JobRecord,
        _settings: &WorkerMeetingSettings,
        _helper_exe: &Path,
    ) -> Result<SpawnSpec, String> {
        let path = resolve_command_on_path("grok")
            .ok_or_else(|| "Grok CLI was not found on PATH".to_string())?;
        let mut args = vec!["--prompt-file".into(), job.artifacts.prompt.clone()];
        if let Some(previous) = job
            .resumes_job_id
            .as_ref()
            .and_then(|_| job.session.id.as_ref())
        {
            args.extend(["--resume".into(), previous.clone()]);
        } else if let Some(session) = &job.session.id {
            args.extend(["--session-id".into(), session.clone()]);
        }
        if let Some(model) = &job.resolved_model {
            args.extend(["-m".into(), model.clone()]);
        }
        match job.permission_policy {
            PermissionPolicy::ReadOnly => args.extend(["--permission-mode".into(), "plan".into()]),
            PermissionPolicy::WorkspaceWrite => {
                args.extend(["--permission-mode".into(), "acceptEdits".into()])
            }
            PermissionPolicy::Unrestricted => {
                return Err(
                    "Grok unrestricted worker mode requires an explicit future opt-in".into(),
                )
            }
        }
        args.push("--no-subagents".into());
        args.extend(["--output-format".into(), "streaming-json".into()]);
        let (command, args) = shell_wrapped_command(&path, &args);
        Ok(SpawnSpec {
            command,
            args,
            cwd: job.actual_cwd.clone(),
            env: BTreeMap::new(),
            stdin_path: job.artifacts.stdin.clone(),
        })
    }

    fn interactive_open(&self, job: &JobRecord) -> Result<InteractiveOpenSpec, String> {
        let path = resolve_command_on_path("grok")
            .ok_or_else(|| "Grok CLI was not found on PATH".to_string())?;
        let mut args = Vec::new();
        if let Some(session) = &job.session.id {
            args.extend(["--resume".into(), session.clone()]);
        }
        let (command, args) = shell_wrapped_command(&path, &args);
        Ok(InteractiveOpenSpec {
            profile_key: "grok".into(),
            command,
            args,
            cwd: job.cwd.clone(),
            env: None,
        })
    }

    fn extract_session_and_report(&self, job: &JobRecord) -> (Option<String>, String) {
        let raw = read_output(&job.artifacts.stdout);
        (
            extract_session(&raw).or_else(|| job.session.id.clone()),
            // Prefer the delta reconstruction; fall back to the shared pointer
            // scan if Grok ever emits a non-streaming shape.
            grok_stream_report(&raw).unwrap_or_else(|| final_json_text(&raw)),
        )
    }
}

#[cfg(test)]
mod tests {
    use super::grok_stream_report;

    // Verbatim shape captured from grok 0.2.101 --output-format streaming-json.
    const STREAM: &str = concat!(
        r#"{"type":"thought","data":"Let me"}"#,
        "\n",
        r#"{"type":"thought","data":" read it."}"#,
        "\n",
        r#"{"type":"text","data":"FL"}"#,
        "\n",
        r#"{"type":"text","data":"INT"}"#,
        "\n",
        r#"{"type":"text","data":"LOCK"}"#,
        "\n",
        r#"{"type":"end","stopReason":"EndTurn","sessionId":"efb30f4c","num_turns":2}"#,
    );

    #[test]
    fn joins_text_deltas_and_drops_reasoning() {
        assert_eq!(grok_stream_report(STREAM).as_deref(), Some("FLINTLOCK"));
    }

    #[test]
    fn ignores_unrecognized_output_so_the_shared_scan_can_run() {
        assert_eq!(grok_stream_report(r#"{"result":"done"}"#), None);
        assert_eq!(grok_stream_report(""), None);
    }

    #[test]
    fn thoughts_alone_are_not_a_report() {
        let only_thoughts = r#"{"type":"thought","data":"hm"}"#;
        assert_eq!(grok_stream_report(only_thoughts), None);
    }
}
