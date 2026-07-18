mod claude;
mod codex;
mod fake;
mod grok;
mod opencode;

use std::collections::BTreeMap;
use std::path::{Path, PathBuf};
use std::process::Command;

use serde::{Deserialize, Serialize};

use crate::worker_broker::model::{JobRecord, WorkerMeetingSettings, WorkerTarget};

pub use claude::ClaudeAdapter;
pub use codex::CodexAdapter;
pub use fake::FakeAdapter;
pub use grok::GrokAdapter;
pub use opencode::OpenCodeAdapter;

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SpawnSpec {
    pub command: String,
    pub args: Vec<String>,
    pub cwd: String,
    pub env: BTreeMap<String, String>,
    pub stdin_path: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct InteractiveOpenSpec {
    pub profile_key: String,
    pub command: String,
    pub args: Vec<String>,
    pub cwd: String,
    pub env: Option<BTreeMap<String, String>>,
}

pub trait WorkerAdapter: Send + Sync {
    fn id(&self) -> &'static str;
    fn target(&self, settings: &WorkerMeetingSettings) -> WorkerTarget;
    fn build_spawn(
        &self,
        job: &JobRecord,
        settings: &WorkerMeetingSettings,
        helper_exe: &Path,
    ) -> Result<SpawnSpec, String>;
    fn interactive_open(&self, job: &JobRecord) -> Result<InteractiveOpenSpec, String>;
    fn extract_session_and_report(&self, job: &JobRecord) -> (Option<String>, String);
    fn is_retryable_start_error(&self, text: &str) -> bool {
        let lower = text.to_ascii_lowercase();
        lower.contains("not found")
            || lower.contains("cannot find")
            || lower.contains("no such file")
            || lower.contains("authentication")
            || lower.contains("login")
            || lower.contains("connection")
    }
}

pub fn adapter(id: &str) -> Option<Box<dyn WorkerAdapter>> {
    match id {
        "fake" => Some(Box::new(FakeAdapter)),
        "grok" => Some(Box::new(GrokAdapter)),
        "claude" => Some(Box::new(ClaudeAdapter)),
        "codex" => Some(Box::new(CodexAdapter)),
        "opencode" => Some(Box::new(OpenCodeAdapter)),
        _ => None,
    }
}

pub fn targets(settings: &WorkerMeetingSettings) -> Vec<WorkerTarget> {
    let mut ids = vec!["claude", "codex", "grok", "opencode"];
    if std::env::var_os("TERMINALAPP_ENABLE_FAKE_WORKER").is_some() {
        ids.push("fake");
    }
    ids.into_iter()
        .filter_map(adapter)
        .map(|adapter| adapter.target(settings))
        .collect()
}

pub fn resolve_command_on_path(command: &str) -> Option<PathBuf> {
    let direct = PathBuf::from(command);
    if direct.components().count() > 1 && direct.is_file() {
        return Some(direct);
    }
    let path = std::env::var_os("PATH")?;
    let extensions: Vec<String> = std::env::var("PATHEXT")
        .unwrap_or_else(|_| ".COM;.EXE;.BAT;.CMD".into())
        .split(';')
        .filter(|value| !value.is_empty())
        .map(str::to_string)
        .collect();
    for directory in std::env::split_paths(&path) {
        if Path::new(command).extension().is_some() {
            let candidate = directory.join(command);
            if candidate.is_file() {
                return Some(candidate);
            }
        } else {
            for extension in &extensions {
                let candidate = directory.join(format!("{command}{extension}"));
                if candidate.is_file() {
                    return Some(candidate);
                }
            }
        }
    }
    None
}

pub fn command_version(path: &Path, args: &[&str]) -> Option<String> {
    use std::os::windows::process::CommandExt;
    const CREATE_NO_WINDOW: u32 = 0x08000000;
    let output = Command::new(path)
        .args(args)
        .creation_flags(CREATE_NO_WINDOW)
        .output()
        .ok()?;
    let text = if output.stdout.is_empty() {
        String::from_utf8_lossy(&output.stderr).into_owned()
    } else {
        String::from_utf8_lossy(&output.stdout).into_owned()
    };
    text.lines()
        .find(|line| !line.trim().is_empty())
        .map(|line| line.trim().to_string())
}

pub fn read_output(path: &str) -> String {
    std::fs::read_to_string(path).unwrap_or_default()
}

pub fn final_json_text(raw: &str) -> String {
    let mut last = String::new();
    for line in raw.lines() {
        let Ok(value) = serde_json::from_str::<serde_json::Value>(line) else {
            continue;
        };
        for pointer in [
            "/result",
            "/message/content/0/text",
            "/message/content",
            "/content",
            "/text",
            "/item/content/0/text",
            "/item/text",
            "/part/text",
            "/data/text",
        ] {
            if let Some(text) = value.pointer(pointer).and_then(|value| value.as_str()) {
                if !text.trim().is_empty() {
                    last = text.to_string();
                }
            }
        }
        if let Some(session) = value
            .get("session_id")
            .or_else(|| value.get("sessionId"))
            .and_then(|value| value.as_str())
        {
            if last.is_empty() {
                last = format!("Session {session} completed without a textual report.");
            }
        }
    }
    if last.is_empty() {
        let trimmed = raw.trim();
        if trimmed.chars().count() > 6000 {
            trimmed
                .chars()
                .skip(trimmed.chars().count() - 6000)
                .collect()
        } else {
            trimmed.to_string()
        }
    } else {
        last
    }
}

pub fn extract_session(raw: &str) -> Option<String> {
    for line in raw.lines() {
        let Ok(value) = serde_json::from_str::<serde_json::Value>(line) else {
            continue;
        };
        for key in ["session_id", "sessionId", "thread_id", "threadId"] {
            if let Some(value) = value.get(key).and_then(|value| value.as_str()) {
                return Some(value.to_string());
            }
        }
        if let Some(value) = value
            .get("session")
            .and_then(|session| session.get("id"))
            .and_then(|value| value.as_str())
        {
            return Some(value.to_string());
        }
    }
    None
}

pub fn shell_wrapped_command(path: &Path, args: &[String]) -> (String, Vec<String>) {
    let is_script = path
        .extension()
        .and_then(|value| value.to_str())
        .is_some_and(|ext| ext.eq_ignore_ascii_case("cmd") || ext.eq_ignore_ascii_case("bat"));
    if is_script {
        let mut wrapped = vec![
            "/d".into(),
            "/s".into(),
            "/c".into(),
            path.to_string_lossy().into_owned(),
        ];
        wrapped.extend_from_slice(args);
        ("cmd.exe".into(), wrapped)
    } else {
        (path.to_string_lossy().into_owned(), args.to_vec())
    }
}
