use std::collections::BTreeMap;

use chrono::{DateTime, Utc};
use serde::{Deserialize, Serialize};
use serde_json::Value;

pub const SCHEMA_VERSION: u32 = 1;
pub const CONTROL_PROTOCOL_VERSION: u32 = 1;

#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum JobStatus {
    Queued,
    Starting,
    Running,
    CancelRequested,
    Succeeded,
    Failed,
    Cancelled,
    TimedOut,
    Orphaned,
}

impl JobStatus {
    pub fn is_terminal(self) -> bool {
        matches!(
            self,
            Self::Succeeded | Self::Failed | Self::Cancelled | Self::TimedOut | Self::Orphaned
        )
    }

    pub fn can_transition_to(self, next: Self) -> bool {
        use JobStatus::*;
        matches!(
            (self, next),
            (Queued, Starting)
                | (Queued, Cancelled)
                | (Starting, Running)
                | (Starting, Failed)
                | (Starting, TimedOut)
                | (Starting, Orphaned)
                | (Starting, CancelRequested)
                | (Running, Succeeded)
                | (Running, Failed)
                | (Running, TimedOut)
                | (Running, Orphaned)
                | (Running, CancelRequested)
                | (CancelRequested, Cancelled)
                | (CancelRequested, Failed)
                | (CancelRequested, TimedOut)
        )
    }
}

#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum MeetingStatus {
    Draft,
    Active,
    AwaitingVerification,
    Verified,
    Cancelled,
}

#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq, Default)]
#[serde(rename_all = "camelCase")]
pub enum TaskKind {
    Research,
    Review,
    Testing,
    #[default]
    Implementation,
}

impl TaskKind {
    pub fn is_read_only(self) -> bool {
        matches!(self, Self::Research | Self::Review)
    }
}

#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub enum PermissionPolicy {
    ReadOnly,
    WorkspaceWrite,
    Unrestricted,
}

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct WorkerCapabilities {
    pub headless: bool,
    pub cancel: bool,
    pub resume: bool,
    pub fork: bool,
    pub followup: bool,
    pub model_selection: bool,
    pub structured_output: bool,
    pub prompt_file: bool,
    pub worktree: bool,
    pub graceful_cancel: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WorkerTarget {
    pub id: String,
    pub display_name: String,
    pub profile_key: String,
    pub available: bool,
    pub executable: Option<String>,
    pub version: Option<String>,
    pub detail: String,
    pub default_model: Option<String>,
    pub capabilities: WorkerCapabilities,
}

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct OrchestratorIdentity {
    pub provider: Option<String>,
    pub profile_key: Option<String>,
    pub display_name: Option<String>,
    pub session_id: Option<String>,
    pub job_id: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MeetingVerification {
    pub verifier: String,
    pub verified_at: DateTime<Utc>,
    pub notes: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MeetingRecord {
    pub schema_version: u32,
    pub id: String,
    pub root_meeting_id: String,
    pub parent_meeting_id: Option<String>,
    pub created_by_job_id: Option<String>,
    pub title: String,
    pub brief: String,
    pub cwd: String,
    pub orchestrator: OrchestratorIdentity,
    pub status: MeetingStatus,
    pub max_parallel: u32,
    pub timeout_sec: u64,
    pub isolation: String,
    pub job_ids: Vec<String>,
    pub child_meeting_ids: Vec<String>,
    pub created_at: DateTime<Utc>,
    pub updated_at: DateTime<Utc>,
    pub verification: Option<MeetingVerification>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct JobArtifacts {
    pub request: String,
    pub prompt: String,
    pub stdin: String,
    pub stdout: String,
    pub stderr: String,
    pub report: String,
    pub events: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SessionMetadata {
    pub id: Option<String>,
    pub resumable: bool,
    pub resumed: bool,
}

/// Where a job's `resolved_model` came from, in precedence order. `SessionCrew`
/// is the launching tab's own pick (the landing-page CREW block) and outranks
/// the global adapter default but never an explicit per-request model.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ModelSource {
    Job,
    SessionCrew,
    AdapterDefault,
    ProviderDefault,
}

/// A tab's standing answer to "who works for me". Held per originating session
/// (one id per launched tab) rather than in `workerMeeting` config, because
/// settings are cached at broker startup and `submit_batch` never refreshes
/// them — a config-backed crew could not be switched live.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SessionCrew {
    pub target: Option<String>,
    pub model: Option<String>,
}

impl SessionCrew {
    pub fn is_empty(&self) -> bool {
        self.target.is_none() && self.model.is_none()
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SessionCrewRecord {
    pub schema_version: u32,
    pub session_id: String,
    #[serde(default)]
    pub crew: SessionCrew,
    pub updated_at: DateTime<Utc>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SetSessionCrewRequest {
    pub session_id: String,
    pub target: Option<String>,
    pub model: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AttemptRecord {
    pub provider: String,
    pub started_at: DateTime<Utc>,
    pub ended_at: Option<DateTime<Utc>>,
    pub reason: Option<String>,
    pub meaningful_output: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct JobError {
    pub kind: String,
    pub message: String,
    pub retryable: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct JobRecord {
    pub schema_version: u32,
    pub id: String,
    pub source: String,
    pub meeting_id: Option<String>,
    pub root_meeting_id: Option<String>,
    pub parent_job_id: Option<String>,
    pub created_by_job_id: Option<String>,
    pub depth: u32,
    pub retry_of_job_id: Option<String>,
    pub reassigned_from_job_id: Option<String>,
    pub resumes_job_id: Option<String>,
    pub label: String,
    pub role: String,
    pub task: String,
    pub task_kind: TaskKind,
    pub cwd: String,
    pub orchestrator: OrchestratorIdentity,
    /// Which TerminalApp tab delegated this. Absent on jobs submitted outside a
    /// tile (bare CLI, older records) — Option, so existing ledger files still
    /// deserialize untouched.
    pub origin_session_id: Option<String>,
    pub provider: String,
    pub adapter_id: String,
    pub profile_key: String,
    pub executable: Option<String>,
    pub executable_version: Option<String>,
    pub requested_model: Option<String>,
    pub resolved_model: Option<String>,
    pub model_source: ModelSource,
    pub capabilities: WorkerCapabilities,
    pub permission_policy: PermissionPolicy,
    pub isolation: String,
    pub timeout_sec: u64,
    pub actual_cwd: String,
    pub fallback_attempts: Vec<AttemptRecord>,
    pub session: SessionMetadata,
    pub artifacts: JobArtifacts,
    pub status: JobStatus,
    pub pid: Option<u32>,
    pub created_at: DateTime<Utc>,
    pub started_at: Option<DateTime<Utc>>,
    pub ended_at: Option<DateTime<Utc>>,
    pub duration_sec: Option<f64>,
    pub exit_code: Option<i32>,
    pub report_present: bool,
    pub error: Option<JobError>,
    pub cancel_reason: Option<String>,
}

// Per-field defaults for the same reason as WorkerMeetingSettings: a partial
// `defaults` object must degrade key-by-key, not wholesale.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
/// No `target` here (removed 2026-07-15): which agent works for you is a
/// per-session choice made on the launcher, never a global default. A tab with
/// no crew has no workers — see `scheduler::NO_CREW_HINT`. A leftover
/// `defaults.target` in an existing config.json is simply ignored.
pub struct WorkerDefaults {
    #[serde(default = "default_max_parallel")]
    pub max_parallel: u32,
    #[serde(default = "default_timeout_sec")]
    pub timeout_sec: u64,
    #[serde(default = "default_isolation")]
    pub isolation: String,
}

fn default_max_parallel() -> u32 {
    4
}

fn default_timeout_sec() -> u64 {
    3600
}

fn default_isolation() -> String {
    "auto".into()
}

impl Default for WorkerDefaults {
    fn default() -> Self {
        Self {
            max_parallel: default_max_parallel(),
            timeout_sec: default_timeout_sec(),
            isolation: default_isolation(),
        }
    }
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AdapterSettings {
    pub default_model: Option<String>,
}

/// Every field carries its own default. Without them a *partial* `workerMeeting`
/// block in config.json fails `from_value` outright and `load_settings` silently
/// substitutes the entire hardcoded default — so hand-editing one key (say
/// `maxDepth`) would quietly revert every other key in the block.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WorkerMeetingSettings {
    #[serde(default)]
    pub defaults: WorkerDefaults,
    #[serde(default = "default_adapters")]
    pub adapters: BTreeMap<String, AdapterSettings>,
    #[serde(default = "default_max_concurrency")]
    pub max_concurrency: u32,
    #[serde(default = "default_max_depth")]
    pub max_depth: u32,
    #[serde(default = "default_fallbacks")]
    pub fallbacks: Vec<String>,
    #[serde(default = "default_true")]
    pub prefer_external_workers: bool,
    #[serde(default = "default_true")]
    pub require_reports: bool,
    #[serde(default = "default_true")]
    pub lead_must_verify: bool,
    #[serde(default = "default_permissions")]
    pub permissions: BTreeMap<String, PermissionPolicy>,
}

fn default_max_concurrency() -> u32 {
    8
}

fn default_max_depth() -> u32 {
    1
}

fn default_true() -> bool {
    true
}

/// EMPTY on purpose (user call 2026-07-15). The agent you hire on the launcher
/// is the only one that runs: if it cannot start, nothing is substituted for it
/// and the lead falls back to its own subagents instead. Hand-editing this in
/// config.json re-enables a substitution ladder for anyone who wants one.
fn default_fallbacks() -> Vec<String> {
    Vec::new()
}

fn default_permissions() -> BTreeMap<String, PermissionPolicy> {
    BTreeMap::from([
        ("research".into(), PermissionPolicy::ReadOnly),
        ("review".into(), PermissionPolicy::ReadOnly),
        ("testing".into(), PermissionPolicy::WorkspaceWrite),
        ("implementation".into(), PermissionPolicy::WorkspaceWrite),
    ])
}

fn default_adapters() -> BTreeMap<String, AdapterSettings> {
    BTreeMap::from([
        ("claude".into(), AdapterSettings::default()),
        ("codex".into(), AdapterSettings::default()),
        (
            "grok".into(),
            AdapterSettings {
                // Must match an id the installed grok CLI accepts (`grok models`).
                // It is "grok-4.5" with a DOT — "grok-4-5" is rejected outright
                // with `Invalid params: "unknown model id"`.
                default_model: Some("grok-4.5".into()),
            },
        ),
        ("opencode".into(), AdapterSettings::default()),
    ])
}

// Built from the same per-field functions serde uses, so a missing key and an
// absent config resolve identically.
impl Default for WorkerMeetingSettings {
    fn default() -> Self {
        Self {
            defaults: WorkerDefaults::default(),
            adapters: default_adapters(),
            max_concurrency: default_max_concurrency(),
            max_depth: default_max_depth(),
            fallbacks: default_fallbacks(),
            prefer_external_workers: default_true(),
            require_reports: default_true(),
            lead_must_verify: default_true(),
            permissions: default_permissions(),
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CreateMeetingRequest {
    pub title: String,
    #[serde(default)]
    pub brief: String,
    pub cwd: String,
    #[serde(default)]
    pub orchestrator: OrchestratorIdentity,
    pub parent_meeting_id: Option<String>,
    pub created_by_job_id: Option<String>,
    pub max_parallel: Option<u32>,
    pub timeout_sec: Option<u64>,
    pub isolation: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SpawnWorkerRequest {
    pub meeting_id: Option<String>,
    pub parent_job_id: Option<String>,
    /// The TerminalApp tab this delegation came from. Stamped by the helper from
    /// `TERMINALAPP_SESSION_ID`, never sent by the lead — it is not in the MCP
    /// schema, exactly like `delegationToken`.
    pub session_id: Option<String>,
    pub label: String,
    #[serde(default)]
    pub role: String,
    pub task: String,
    #[serde(default)]
    pub task_kind: TaskKind,
    pub cwd: Option<String>,
    pub provider: Option<String>,
    pub model: Option<String>,
    pub timeout_sec: Option<u64>,
    pub permission_policy: Option<PermissionPolicy>,
    pub isolation: Option<String>,
    #[serde(default)]
    pub orchestrator: OrchestratorIdentity,
    pub retry_of_job_id: Option<String>,
    pub reassigned_from_job_id: Option<String>,
    pub resumes_job_id: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SpawnWorkersRequest {
    pub meeting: Option<CreateMeetingRequest>,
    pub meeting_id: Option<String>,
    /// Batch-level origin tab; applied to any worker that carries none.
    pub session_id: Option<String>,
    pub workers: Vec<SpawnWorkerRequest>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WaitWorkersRequest {
    pub ids: Vec<String>,
    #[serde(default)]
    pub wait_for_any: bool,
    pub timeout_sec: Option<u64>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct BrokerRequest {
    pub protocol_version: u32,
    pub request_id: String,
    pub operation: String,
    #[serde(default)]
    pub payload: Value,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct BrokerError {
    pub kind: String,
    pub message: String,
    pub retryable: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct BrokerResponse {
    pub protocol_version: u32,
    pub request_id: String,
    pub ok: bool,
    pub result: Option<Value>,
    pub error: Option<BrokerError>,
}

impl BrokerResponse {
    pub fn ok(request_id: impl Into<String>, result: Value) -> Self {
        Self {
            protocol_version: CONTROL_PROTOCOL_VERSION,
            request_id: request_id.into(),
            ok: true,
            result: Some(result),
            error: None,
        }
    }

    pub fn error(
        request_id: impl Into<String>,
        kind: impl Into<String>,
        message: impl Into<String>,
        retryable: bool,
    ) -> Self {
        Self {
            protocol_version: CONTROL_PROTOCOL_VERSION,
            request_id: request_id.into(),
            ok: false,
            result: None,
            error: Some(BrokerError {
                kind: kind.into(),
                message: message.into(),
                retryable,
            }),
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct HostRequest {
    pub job_id: String,
    pub command: String,
    pub args: Vec<String>,
    pub cwd: String,
    pub env: BTreeMap<String, String>,
    pub stdin_path: String,
    pub stdout_path: String,
    pub stderr_path: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", tag = "event")]
pub enum HostEvent {
    Started { pid: u32 },
    Completed { exit_code: Option<i32> },
    Failed { message: String },
}

#[cfg(test)]
mod settings_tests {
    use super::*;

    // Before per-field defaults, ANY partial workerMeeting block failed
    // deserialization outright and load_settings silently substituted the whole
    // hardcoded default — so hand-editing one key reverted every other key.
    #[test]
    fn a_partial_block_keeps_every_untouched_default() {
        let settings: WorkerMeetingSettings =
            serde_json::from_str(r#"{"maxDepth":3}"#).expect("partial block must parse");
        assert_eq!(settings.max_depth, 3);
        assert_eq!(settings.defaults.timeout_sec, 3600);
        assert_eq!(settings.max_concurrency, 8);
        assert!(settings.fallbacks.is_empty());
        assert!(settings.lead_must_verify);
        assert_eq!(
            settings.adapters.get("grok").and_then(|a| a.default_model.as_deref()),
            Some("grok-4.5")
        );
    }

    #[test]
    fn a_partial_defaults_object_degrades_key_by_key() {
        let settings: WorkerMeetingSettings =
            serde_json::from_str(r#"{"defaults":{"maxParallel":2}}"#).expect("must parse");
        assert_eq!(settings.defaults.max_parallel, 2);
        assert_eq!(settings.defaults.timeout_sec, 3600);
        assert_eq!(settings.defaults.isolation, "auto");
    }

    // `defaults.target` was removed with the per-session crew. An existing user
    // config still carrying it must keep parsing (serde ignores the unknown key)
    // and must NOT resurrect it as a global default worker.
    #[test]
    fn a_leftover_default_target_is_ignored_not_honoured() {
        let settings: WorkerMeetingSettings =
            serde_json::from_str(r#"{"defaults":{"target":"grok","maxParallel":3}}"#)
                .expect("a config with the retired key must still parse");
        assert_eq!(settings.defaults.max_parallel, 3);
        assert!(settings.fallbacks.is_empty());
    }

    #[test]
    fn an_empty_block_equals_the_hardcoded_default() {
        let parsed: WorkerMeetingSettings = serde_json::from_str("{}").expect("must parse");
        let default = WorkerMeetingSettings::default();
        assert_eq!(parsed.defaults.max_parallel, default.defaults.max_parallel);
        assert_eq!(parsed.max_concurrency, default.max_concurrency);
        assert_eq!(parsed.max_depth, default.max_depth);
        assert_eq!(parsed.adapters.len(), default.adapters.len());
        assert_eq!(parsed.permissions.len(), default.permissions.len());
    }

    // The shipped config.default.json must round-trip through the same parser
    // the broker uses, or the app boots on defaults that silently differ.
    #[test]
    fn the_shipped_default_config_parses_to_the_same_values() {
        let raw = include_str!("../../../config.default.json");
        let root: serde_json::Value = serde_json::from_str(raw).expect("config.default.json");
        let block = root.get("workerMeeting").expect("workerMeeting key");
        let settings: WorkerMeetingSettings =
            serde_json::from_value(block.clone()).expect("workerMeeting must parse");
        let default = WorkerMeetingSettings::default();
        assert_eq!(settings.defaults.max_parallel, default.defaults.max_parallel);
        assert_eq!(settings.max_depth, default.max_depth);
        assert!(
            settings.fallbacks.is_empty(),
            "the shipped config must not substitute a provider the user never picked"
        );
        assert_eq!(
            settings.adapters.get("grok").and_then(|a| a.default_model.as_deref()),
            Some("grok-4.5"),
            "the grok model id must stay grok-4.5 with a DOT"
        );
    }
}
