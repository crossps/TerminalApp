use std::collections::BTreeMap;
use std::path::Path;

use super::{InteractiveOpenSpec, SpawnSpec, WorkerAdapter};
use crate::worker_broker::model::{
    JobRecord, WorkerCapabilities, WorkerMeetingSettings, WorkerTarget,
};

pub struct FakeAdapter;

impl WorkerAdapter for FakeAdapter {
    fn id(&self) -> &'static str {
        "fake"
    }

    fn target(&self, _settings: &WorkerMeetingSettings) -> WorkerTarget {
        WorkerTarget {
            id: "fake".into(),
            display_name: "Fake worker".into(),
            profile_key: "default".into(),
            available: std::env::var_os("TERMINALAPP_ENABLE_FAKE_WORKER").is_some(),
            executable: None,
            version: Some(env!("CARGO_PKG_VERSION").into()),
            detail: "Deterministic test-only worker".into(),
            default_model: None,
            capabilities: WorkerCapabilities {
                headless: true,
                cancel: true,
                resume: true,
                fork: false,
                followup: true,
                model_selection: false,
                structured_output: true,
                prompt_file: true,
                worktree: false,
                graceful_cancel: false,
            },
        }
    }

    fn build_spawn(
        &self,
        job: &JobRecord,
        _settings: &WorkerMeetingSettings,
        helper_exe: &Path,
    ) -> Result<SpawnSpec, String> {
        if std::env::var_os("TERMINALAPP_ENABLE_FAKE_WORKER").is_none() {
            return Err("fake worker is disabled".into());
        }
        Ok(SpawnSpec {
            command: helper_exe.to_string_lossy().into_owned(),
            args: vec![
                "__fake-worker".into(),
                "--job-id".into(),
                job.id.clone(),
                "--task".into(),
                job.task.clone(),
            ],
            cwd: job.actual_cwd.clone(),
            env: BTreeMap::new(),
            stdin_path: job.artifacts.stdin.clone(),
        })
    }

    fn interactive_open(&self, _job: &JobRecord) -> Result<InteractiveOpenSpec, String> {
        Err("fake workers do not have interactive sessions".into())
    }

    fn extract_session_and_report(&self, job: &JobRecord) -> (Option<String>, String) {
        let raw = std::fs::read_to_string(&job.artifacts.stdout).unwrap_or_default();
        let report = raw
            .lines()
            .filter_map(|line| serde_json::from_str::<serde_json::Value>(line).ok())
            .filter_map(|value| {
                value
                    .get("report")
                    .and_then(|value| value.as_str())
                    .map(str::to_string)
            })
            .last()
            .unwrap_or(raw);
        (Some(format!("fake-{}", job.id)), report)
    }
}
