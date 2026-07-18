use std::collections::BTreeMap;
use std::path::Path;

use super::{
    command_version, extract_session, final_json_text, read_output, resolve_command_on_path,
    shell_wrapped_command, InteractiveOpenSpec, SpawnSpec, WorkerAdapter,
};
use crate::worker_broker::model::{
    JobRecord, PermissionPolicy, WorkerCapabilities, WorkerMeetingSettings, WorkerTarget,
};

pub struct ClaudeAdapter;

impl WorkerAdapter for ClaudeAdapter {
    fn id(&self) -> &'static str {
        "claude"
    }

    fn target(&self, settings: &WorkerMeetingSettings) -> WorkerTarget {
        let path = resolve_command_on_path("claude");
        let version = path
            .as_deref()
            .and_then(|path| command_version(path, &["--version"]));
        WorkerTarget {
            id: "claude".into(),
            display_name: "Claude Code".into(),
            profile_key: "claude".into(),
            available: path.is_some(),
            executable: path
                .as_ref()
                .map(|path| path.to_string_lossy().into_owned()),
            version,
            detail: if path.is_some() {
                "Headless structured-output worker".into()
            } else {
                "Claude CLI was not found on PATH".into()
            },
            default_model: settings
                .adapters
                .get("claude")
                .and_then(|value| value.default_model.clone()),
            capabilities: WorkerCapabilities {
                headless: true,
                cancel: true,
                resume: true,
                fork: true,
                followup: true,
                model_selection: true,
                structured_output: true,
                prompt_file: false,
                worktree: false,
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
        let path = resolve_command_on_path("claude")
            .ok_or_else(|| "Claude CLI was not found on PATH".to_string())?;
        let mut args = vec![
            "-p".into(),
            "--output-format".into(),
            "stream-json".into(),
            "--verbose".into(),
        ];
        if let Some(model) = &job.resolved_model {
            args.extend(["--model".into(), model.clone()]);
        }
        if let Some(session) = &job.session.id {
            if job.resumes_job_id.is_some() {
                args.extend(["--resume".into(), session.clone()]);
            } else {
                args.extend(["--session-id".into(), session.clone()]);
            }
        }
        match job.permission_policy {
            PermissionPolicy::ReadOnly => args.extend(["--permission-mode".into(), "plan".into()]),
            PermissionPolicy::WorkspaceWrite => {
                args.extend(["--permission-mode".into(), "acceptEdits".into()])
            }
            PermissionPolicy::Unrestricted => {
                return Err(
                    "Claude unrestricted worker mode requires an explicit future opt-in".into(),
                )
            }
        }
        let (command, args) = shell_wrapped_command(&path, &args);
        Ok(SpawnSpec {
            command,
            args,
            cwd: job.actual_cwd.clone(),
            env: BTreeMap::new(),
            stdin_path: job.artifacts.prompt.clone(),
        })
    }

    fn interactive_open(&self, job: &JobRecord) -> Result<InteractiveOpenSpec, String> {
        let path = resolve_command_on_path("claude")
            .ok_or_else(|| "Claude CLI was not found on PATH".to_string())?;
        let mut args = Vec::new();
        if let Some(session) = &job.session.id {
            args.extend(["--resume".into(), session.clone()]);
        }
        let (command, args) = shell_wrapped_command(&path, &args);
        Ok(InteractiveOpenSpec {
            profile_key: "claude".into(),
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
            final_json_text(&raw),
        )
    }
}
