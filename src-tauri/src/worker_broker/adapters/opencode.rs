use std::path::Path;

use super::{
    command_version, extract_session, final_json_text, read_output, resolve_command_on_path,
    shell_wrapped_command, InteractiveOpenSpec, SpawnSpec, WorkerAdapter,
};
use crate::worker_broker::model::{
    JobRecord, WorkerCapabilities, WorkerMeetingSettings, WorkerTarget,
};

pub struct OpenCodeAdapter;

impl WorkerAdapter for OpenCodeAdapter {
    fn id(&self) -> &'static str {
        "opencode"
    }

    fn target(&self, settings: &WorkerMeetingSettings) -> WorkerTarget {
        let path = resolve_command_on_path("opencode");
        let version = path
            .as_deref()
            .and_then(|path| command_version(path, &["--version"]));
        let available = false;
        WorkerTarget {
            id: "opencode".into(),
            display_name: "OpenCode".into(),
            profile_key: "opencode".into(),
            available,
            executable: path
                .as_ref()
                .map(|path| path.to_string_lossy().into_owned()),
            version,
            detail: if path.is_some() {
                "OpenCode workers are disabled until the installed CLI proves private prompt transport and enforceable read-only permissions".into()
            } else {
                "OpenCode CLI was not found on PATH".into()
            },
            default_model: settings
                .adapters
                .get("opencode")
                .and_then(|value| value.default_model.clone()),
            capabilities: WorkerCapabilities {
                headless: false,
                cancel: false,
                resume: false,
                fork: false,
                followup: false,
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
        _job: &JobRecord,
        _settings: &WorkerMeetingSettings,
        _helper_exe: &Path,
    ) -> Result<SpawnSpec, String> {
        Err("OpenCode worker execution is capability-disabled: the installed CLI has not proved private prompt transport and enforceable read-only permissions".into())
    }

    fn interactive_open(&self, job: &JobRecord) -> Result<InteractiveOpenSpec, String> {
        let path = resolve_command_on_path("opencode")
            .ok_or_else(|| "OpenCode CLI was not found on PATH".to_string())?;
        let mut args = Vec::new();
        if let Some(session) = &job.session.id {
            args.extend(["--session".into(), session.clone()]);
        }
        let (command, args) = shell_wrapped_command(&path, &args);
        Ok(InteractiveOpenSpec {
            profile_key: "opencode".into(),
            command,
            args,
            cwd: job.cwd.clone(),
            env: None,
        })
    }

    fn extract_session_and_report(&self, job: &JobRecord) -> (Option<String>, String) {
        let raw = read_output(&job.artifacts.stdout);
        (extract_session(&raw), final_json_text(&raw))
    }
}
