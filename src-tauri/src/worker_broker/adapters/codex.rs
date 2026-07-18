use std::collections::BTreeMap;
use std::path::{Path, PathBuf};

use super::{
    command_version, extract_session, final_json_text, read_output, resolve_command_on_path,
    InteractiveOpenSpec, SpawnSpec, WorkerAdapter,
};
use crate::worker_broker::model::{
    JobRecord, PermissionPolicy, WorkerCapabilities, WorkerMeetingSettings, WorkerTarget,
};

pub struct CodexAdapter;

// PATH outranks the Codex app's managed copy: `codex` must resolve to the same
// binary here as in a normal shell, and the app bundle updates on its own slower
// schedule, so bundle-first shadows the user's real install with an older CLI.
pub fn discover_codex_cli() -> Option<PathBuf> {
    if let Some(raw) = std::env::var_os("CODEX_CLI_PATH") {
        let path = PathBuf::from(raw.to_string_lossy().trim().trim_matches('"'));
        if path.is_file() {
            return Some(path);
        }
    }
    resolve_command_on_path("codex").or_else(bundled_codex_cli)
}

// Kept as its own function so a missing bundle dir is this fallback's None, not
// (via `?` in the caller) the whole discovery's.
fn bundled_codex_cli() -> Option<PathBuf> {
    let root = PathBuf::from(std::env::var_os("LOCALAPPDATA")?)
        .join("OpenAI")
        .join("Codex")
        .join("bin");
    let mut candidates: Vec<PathBuf> = std::fs::read_dir(root)
        .ok()?
        .flatten()
        .map(|entry| entry.path().join("codex.exe"))
        .filter(|path| path.is_file())
        .collect();
    candidates.sort_by_key(|path| {
        std::fs::metadata(path)
            .and_then(|value| value.modified())
            .ok()
    });
    candidates.pop()
}

impl WorkerAdapter for CodexAdapter {
    fn id(&self) -> &'static str {
        "codex"
    }

    fn target(&self, settings: &WorkerMeetingSettings) -> WorkerTarget {
        let path = discover_codex_cli();
        let version = path
            .as_deref()
            .and_then(|path| command_version(path, &["--version"]));
        WorkerTarget {
            id: "codex".into(),
            display_name: "Codex".into(),
            profile_key: "codex".into(),
            available: path.is_some(),
            executable: path
                .as_ref()
                .map(|path| path.to_string_lossy().into_owned()),
            version,
            detail: if path.is_some() {
                "Codex exec JSONL worker".into()
            } else {
                "Codex CLI was not found; set CODEX_CLI_PATH or reinstall Codex".into()
            },
            default_model: settings
                .adapters
                .get("codex")
                .and_then(|value| value.default_model.clone()),
            capabilities: WorkerCapabilities {
                headless: true,
                cancel: true,
                resume: true,
                fork: false,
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
        let path = discover_codex_cli().ok_or_else(|| "Codex CLI was not found".to_string())?;
        // --skip-git-repo-check is load-bearing: codex exec refuses to run in a
        // working directory that is not a git repo ("Not inside a trusted
        // directory and --skip-git-repo-check was not specified", exit 1), and
        // most workspace folders here are not repos. The sandbox flag still
        // bounds what the worker may touch. (Real-run failure, 2026-07-16 —
        // scripts/verify-worker-real.py caught it.)
        let mut args = if let Some(session) = job
            .resumes_job_id
            .as_ref()
            .and_then(|_| job.session.id.as_ref())
        {
            vec![
                "exec".into(),
                "resume".into(),
                session.clone(),
                "--skip-git-repo-check".into(),
                "--json".into(),
                "-".into(),
            ]
        } else {
            vec![
                "exec".into(),
                "--skip-git-repo-check".into(),
                "--json".into(),
                "-".into(),
            ]
        };
        if let Some(model) = &job.resolved_model {
            args.splice(1..1, ["--model".into(), model.clone()]);
        }
        match job.permission_policy {
            PermissionPolicy::ReadOnly => {
                args.splice(1..1, ["--sandbox".into(), "read-only".into()]);
            }
            PermissionPolicy::WorkspaceWrite => {
                args.splice(1..1, ["--sandbox".into(), "workspace-write".into()]);
            }
            PermissionPolicy::Unrestricted => {
                return Err(
                    "Codex unrestricted worker mode requires an explicit future opt-in".into(),
                );
            }
        }
        Ok(SpawnSpec {
            command: path.to_string_lossy().into_owned(),
            args,
            cwd: job.actual_cwd.clone(),
            env: BTreeMap::new(),
            stdin_path: job.artifacts.prompt.clone(),
        })
    }

    fn interactive_open(&self, job: &JobRecord) -> Result<InteractiveOpenSpec, String> {
        let path = discover_codex_cli().ok_or_else(|| "Codex CLI was not found".to_string())?;
        let mut args = Vec::new();
        if let Some(session) = &job.session.id {
            args.extend(["resume".into(), session.clone()]);
        }
        Ok(InteractiveOpenSpec {
            profile_key: "codex".into(),
            command: path.to_string_lossy().into_owned(),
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
