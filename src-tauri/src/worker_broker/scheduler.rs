use std::collections::{HashMap, HashSet, VecDeque};
use std::path::{Path, PathBuf};
use std::sync::{Arc, Weak};
use std::time::{Duration, Instant};

use chrono::Utc;
use parking_lot::{Condvar, Mutex};
use serde_json::{json, Value};
use uuid::Uuid;

use super::adapters::{adapter, targets};
use super::ledger::{
    artifact_paths, atomic_write, atomic_write_json, legacy_jobs, load_settings, new_id,
    read_legacy_report, validate_id, BatchJournal, BrokerPaths, Ledger,
};
use super::model::*;
use super::process::{read_host_events, spawn_managed_host, JobObject};

struct RunningJob {
    attempt_id: String,
    job_object: Arc<JobObject>,
    meeting_id: Option<String>,
    cwd: String,
    mutating: bool,
}

#[derive(Default)]
struct RuntimeState {
    pending: VecDeque<String>,
    running: HashMap<String, RunningJob>,
    mutating_cwds: HashSet<String>,
    delegation_tokens: HashMap<String, String>,
    last_scheduled_scope: Option<String>,
    stopping: bool,
}

pub struct BrokerRuntime {
    pub ledger: Arc<Ledger>,
    settings: Mutex<WorkerMeetingSettings>,
    submissions: Mutex<()>,
    state: Mutex<RuntimeState>,
    wake: Condvar,
    helper_exe: PathBuf,
}

impl BrokerRuntime {
    pub fn open(helper_exe: PathBuf) -> Result<Arc<Self>, String> {
        let paths = BrokerPaths::discover()?;
        let ledger = Arc::new(Ledger::open(paths)?);
        ledger.recover_batches()?;
        let recovered_pending = ledger.recover_jobs()?;
        let runtime = Arc::new(Self {
            ledger,
            settings: Mutex::new(load_settings()),
            submissions: Mutex::new(()),
            state: Mutex::new(RuntimeState {
                pending: recovered_pending.into(),
                ..RuntimeState::default()
            }),
            wake: Condvar::new(),
            helper_exe,
        });
        runtime.start_scheduler();
        Ok(runtime)
    }

    fn start_scheduler(self: &Arc<Self>) {
        let runtime = Arc::downgrade(self);
        std::thread::spawn(move || scheduler_loop(runtime));
    }

    pub fn reload_settings(&self) -> WorkerMeetingSettings {
        let loaded = load_settings();
        *self.settings.lock() = loaded.clone();
        self.wake.notify_all();
        loaded
    }

    pub fn settings(&self) -> WorkerMeetingSettings {
        self.settings.lock().clone()
    }

    /// An unavailable provider is deliberately still settable: the crew is a
    /// preference, not an execution, and availability is probed per spawn where
    /// the fallback ladder already records what happened. The response carries
    /// the live target so a caller can warn instead of failing the pick.
    fn set_session_crew(&self, request: SetSessionCrewRequest) -> Result<Value, String> {
        validate_id(&request.session_id)?;
        let target = request.target.as_deref().map(str::trim).filter(|value| !value.is_empty());
        if let Some(value) = target {
            if adapter(value).is_none() {
                return Err(format!("unknown worker provider: {value}"));
            }
        }
        let model = request
            .model
            .as_deref()
            .map(str::trim)
            .filter(|value| !value.is_empty());
        // A model id belongs to exactly one provider, so a floating model with
        // no target has no provider to belong to — and resolve_model would have
        // to either drop it silently or risk handing it across providers.
        if model.is_some() && target.is_none() {
            return Err("a crew model requires a target provider: pass target with model".into());
        }
        let crew = SessionCrew {
            target: target.map(str::to_string),
            model: model.map(str::to_string),
        };
        // An empty crew is a clear, not a stored record of "no opinion" — that
        // way "reset to default" and "never set" are the same state on disk.
        if crew.is_empty() {
            self.ledger.clear_session_crew(&request.session_id)?;
            return Ok(self.describe_session_crew(&request.session_id, crew));
        }
        let record = SessionCrewRecord {
            schema_version: SCHEMA_VERSION,
            session_id: request.session_id.clone(),
            crew: crew.clone(),
            updated_at: Utc::now(),
        };
        self.ledger.write_session_crew(&record)?;
        Ok(self.describe_session_crew(&request.session_id, crew))
    }

    fn describe_session_crew(&self, session_id: &str, crew: SessionCrew) -> Value {
        let settings = self.settings();
        let target = crew
            .target
            .as_deref()
            .and_then(adapter)
            .map(|value| value.target(&settings));
        json!({
            "sessionId": session_id,
            "crew": crew,
            "target": target,
        })
    }

    /// The crew standing behind a delegation, or an empty crew when the caller
    /// is not a TerminalApp tile (a bare CLI, a cron run) or never picked one.
    /// A missing or unreadable crew is never an error — it just means "use the
    /// configured defaults", which is exactly the pre-crew behavior.
    fn session_crew(&self, session_id: Option<&str>) -> SessionCrew {
        session_id
            .and_then(|id| self.ledger.read_session_crew(id).ok().flatten())
            .map(|record| record.crew)
            .unwrap_or_default()
    }

    fn delegation_parent(&self, payload: &Value) -> Result<Option<JobRecord>, String> {
        let Some(token) = payload.get("delegationToken").and_then(Value::as_str) else {
            return Ok(None);
        };
        let job_id = self
            .state
            .lock()
            .delegation_tokens
            .get(token)
            .cloned()
            .ok_or_else(|| "delegation token is invalid or expired".to_string())?;
        let job = self.ledger.read_job(&job_id)?;
        if !matches!(
            job.status,
            JobStatus::Starting | JobStatus::Running | JobStatus::CancelRequested
        ) {
            return Err("delegation token no longer belongs to an active worker".into());
        }
        Ok(Some(job))
    }

    fn apply_delegation_context(&self, request: &mut SpawnWorkerRequest, parent: &JobRecord) {
        request.parent_job_id = Some(parent.id.clone());
        request.orchestrator.job_id = Some(parent.id.clone());
        if request.meeting_id.is_none() {
            request.meeting_id = parent.meeting_id.clone();
        }
        // A worker's own delegation is still on the tab that hired the chain:
        // workers carry no TERMINALAPP_SESSION_ID env, so without inheriting the
        // parent's origin every depth-2 spawn would be refused as crewless even
        // though the user hired a crew for the tab (matters only when maxDepth
        // is raised above the default 1).
        if request.session_id.is_none() {
            request.session_id = parent.origin_session_id.clone();
        }
    }

    pub fn handle(self: &Arc<Self>, operation: &str, payload: Value) -> Result<Value, String> {
        match operation {
            "ping" => Ok(
                json!({"version": env!("CARGO_PKG_VERSION"), "protocolVersion": CONTROL_PROTOCOL_VERSION, "pid": std::process::id()}),
            ),
            "doctor" | "targets" | "list_worker_targets" => {
                let settings = self.reload_settings();
                Ok(serde_json::to_value(targets(&settings)).map_err(|e| e.to_string())?)
            }
            "settings" => {
                Ok(serde_json::to_value(self.reload_settings()).map_err(|e| e.to_string())?)
            }
            "set_session_crew" => {
                let request: SetSessionCrewRequest =
                    serde_json::from_value(payload).map_err(|e| e.to_string())?;
                self.set_session_crew(request)
            }
            "get_session_crew" | "get_worker_crew" => {
                // No sessionId means the caller is not running inside a
                // TerminalApp tile (the helper stamps it from the tile's env, so
                // a lead cannot forget its own). That is a normal state for a
                // globally-registered MCP server — answer "no crew" with the
                // same instruction the spawn path gives, not an error the lead
                // cannot act on.
                let Some(session_id) = payload.get("sessionId").and_then(Value::as_str) else {
                    return Ok(json!({
                        "sessionId": Value::Null,
                        "crew": SessionCrew::default(),
                        "target": Value::Null,
                        "hint": NO_CREW_HINT,
                    }));
                };
                validate_id(session_id)?;
                Ok(self.describe_session_crew(session_id, self.session_crew(Some(session_id))))
            }
            "clear_session_crew" => {
                let session_id = payload
                    .get("sessionId")
                    .and_then(Value::as_str)
                    .ok_or_else(|| "sessionId is required".to_string())?;
                validate_id(session_id)?;
                let removed = self.ledger.clear_session_crew(session_id)?;
                Ok(json!({"sessionId": session_id, "removed": removed}))
            }
            "create_meeting" => {
                let _submission = self.submissions.lock();
                let parent = self.delegation_parent(&payload)?;
                let mut request: CreateMeetingRequest =
                    serde_json::from_value(payload).map_err(|e| e.to_string())?;
                if let Some(parent) = parent {
                    request.created_by_job_id = Some(parent.id.clone());
                    request.parent_meeting_id = parent.meeting_id.clone();
                    request.orchestrator.job_id = Some(parent.id);
                }
                Ok(serde_json::to_value(self.create_meeting(request)?)
                    .map_err(|e| e.to_string())?)
            }
            "list_meetings" | "list_worker_meetings" => Ok(serde_json::to_value(
                self.ledger.list_meetings()?,
            )
            .map_err(|e| e.to_string())?),
            "get_meeting" | "get_worker_meeting" => {
                let id = payload
                    .get("id")
                    .and_then(Value::as_str)
                    .ok_or_else(|| "meeting id is required".to_string())?;
                Ok(serde_json::to_value(self.ledger.read_meeting(id)?)
                    .map_err(|e| e.to_string())?)
            }
            "verify_meeting" | "verify_worker_meeting" => {
                let id = payload
                    .get("id")
                    .and_then(Value::as_str)
                    .ok_or_else(|| "meeting id is required".to_string())?;
                let verifier = payload
                    .get("verifier")
                    .and_then(Value::as_str)
                    .unwrap_or("lead");
                let notes = payload
                    .get("notes")
                    .and_then(Value::as_str)
                    .map(str::to_string);
                Ok(
                    serde_json::to_value(self.verify_meeting(id, verifier, notes)?)
                        .map_err(|e| e.to_string())?,
                )
            }
            "spawn" | "spawn_worker" => {
                let _submission = self.submissions.lock();
                let parent = self.delegation_parent(&payload)?;
                let mut request: SpawnWorkerRequest =
                    serde_json::from_value(payload).map_err(|e| e.to_string())?;
                if let Some(parent) = parent.as_ref() {
                    self.apply_delegation_context(&mut request, parent);
                }
                Ok(serde_json::to_value(self.submit(request)?).map_err(|e| e.to_string())?)
            }
            "delegate" | "delegate_worker" => {
                let _submission = self.submissions.lock();
                let parent = self.delegation_parent(&payload)?;
                let mut request: SpawnWorkersRequest =
                    serde_json::from_value(payload).map_err(|e| e.to_string())?;
                if let Some(parent) = parent.as_ref() {
                    let creates_child_meeting = request.meeting.is_some();
                    if let Some(meeting) = request.meeting.as_mut() {
                        meeting.created_by_job_id = Some(parent.id.clone());
                        meeting.parent_meeting_id = parent.meeting_id.clone();
                        meeting.orchestrator.job_id = Some(parent.id.clone());
                    } else if request.meeting_id.is_none() {
                        request.meeting_id = parent.meeting_id.clone();
                    }
                    // Same inheritance as apply_delegation_context: the fan-out
                    // stays on the payroll of the tab that hired the chain.
                    if request.session_id.is_none() {
                        request.session_id = parent.origin_session_id.clone();
                    }
                    for worker in &mut request.workers {
                        worker.parent_job_id = Some(parent.id.clone());
                        worker.orchestrator.job_id = Some(parent.id.clone());
                        if !creates_child_meeting && worker.meeting_id.is_none() {
                            worker.meeting_id = parent.meeting_id.clone();
                        }
                    }
                }
                Ok(serde_json::to_value(self.submit_batch(request)?).map_err(|e| e.to_string())?)
            }
            "spawn_many" | "spawn_workers" => {
                let _submission = self.submissions.lock();
                let parent = self.delegation_parent(&payload)?;
                let mut request: SpawnWorkersRequest =
                    serde_json::from_value(payload).map_err(|e| e.to_string())?;
                if let Some(parent) = parent.as_ref() {
                    if request.meeting_id.is_none() {
                        request.meeting_id = parent.meeting_id.clone();
                    }
                    if request.session_id.is_none() {
                        request.session_id = parent.origin_session_id.clone();
                    }
                    for worker in &mut request.workers {
                        self.apply_delegation_context(worker, parent);
                    }
                }
                Ok(serde_json::to_value(self.submit_batch(request)?).map_err(|e| e.to_string())?)
            }
            "list_jobs" | "list_worker_jobs" => {
                let limit = payload.get("limit").and_then(Value::as_u64).unwrap_or(100) as usize;
                let include_legacy = payload
                    .get("includeLegacy")
                    .and_then(Value::as_bool)
                    .unwrap_or(true);
                let mut jobs = self.ledger.list_jobs()?;
                if include_legacy {
                    jobs.extend(legacy_jobs(limit));
                }
                jobs.sort_by(|a, b| b.created_at.cmp(&a.created_at));
                jobs.truncate(limit);
                Ok(serde_json::to_value(jobs).map_err(|e| e.to_string())?)
            }
            "status" | "worker_status" => {
                let id = required_id(&payload)?;
                Ok(serde_json::to_value(self.read_any_job(id)?).map_err(|e| e.to_string())?)
            }
            "result" | "worker_result" => {
                let id = required_id(&payload)?;
                let job = self.read_any_job(id)?;
                let report = if id.starts_with("legacy-grok:") {
                    read_legacy_report(id)?
                } else {
                    std::fs::read_to_string(&job.artifacts.report).unwrap_or_default()
                };
                Ok(json!({"job": job, "report": report}))
            }
            "wait" | "wait_workers" => {
                let request: WaitWorkersRequest =
                    serde_json::from_value(payload).map_err(|e| e.to_string())?;
                self.wait(request)
            }
            "cancel" | "cancel_worker" => {
                let id = required_id(&payload)?.to_string();
                let reason = payload
                    .get("reason")
                    .and_then(Value::as_str)
                    .unwrap_or("cancelled by lead")
                    .to_string();
                self.cancel(&id, &reason)?;
                Ok(json!({"id": id, "cancelRequested": true}))
            }
            "retry" => {
                let _submission = self.submissions.lock();
                let id = required_id(&payload)?.to_string();
                let source = self.read_any_job(&id)?;
                let request = self.request_from_job(&source, None, Some(id), None, None)?;
                Ok(serde_json::to_value(self.submit(request)?).map_err(|e| e.to_string())?)
            }
            "reassign" => {
                let _submission = self.submissions.lock();
                let id = required_id(&payload)?.to_string();
                let provider = payload
                    .get("provider")
                    .and_then(Value::as_str)
                    .ok_or_else(|| "provider is required".to_string())?
                    .to_string();
                let source = self.read_any_job(&id)?;
                let mut request =
                    self.request_from_job(&source, Some(provider), None, Some(id), None)?;
                if let Some(task) = payload.get("task").and_then(Value::as_str) {
                    if !task.trim().is_empty() {
                        request.task = task.trim().to_string();
                    }
                }
                Ok(serde_json::to_value(self.submit(request)?).map_err(|e| e.to_string())?)
            }
            "resume" | "resume_worker" => {
                let _submission = self.submissions.lock();
                let id = required_id(&payload)?.to_string();
                let source = self.read_any_job(&id)?;
                if !source.session.resumable {
                    return Err("worker session is not resumable".into());
                }
                let task = payload
                    .get("task")
                    .and_then(Value::as_str)
                    .map(str::to_string);
                let mut request = self.request_from_job(&source, None, None, None, Some(id))?;
                if let Some(task) = task {
                    request.task = task;
                }
                Ok(serde_json::to_value(self.submit(request)?).map_err(|e| e.to_string())?)
            }
            "open_spec" => {
                let id = required_id(&payload)?;
                let job = self.read_any_job(id)?;
                let adapter = adapter(&job.adapter_id)
                    .ok_or_else(|| "worker adapter is unavailable".to_string())?;
                Ok(serde_json::to_value(adapter.interactive_open(&job)?)
                    .map_err(|e| e.to_string())?)
            }
            _ => Err(format!("unknown broker operation: {operation}")),
        }
    }

    fn meeting_depth(&self, meeting: &MeetingRecord) -> Result<u32, String> {
        let mut depth = 0u32;
        let mut cursor = meeting.parent_meeting_id.clone();
        let mut seen = HashSet::new();
        while let Some(id) = cursor {
            if !seen.insert(id.clone()) {
                return Err("meeting parent cycle detected".into());
            }
            depth = depth.saturating_add(1);
            if depth > 64 {
                return Err("meeting nesting is invalid".into());
            }
            cursor = self.ledger.read_meeting(&id)?.parent_meeting_id;
        }
        Ok(depth)
    }

    fn create_meeting(&self, request: CreateMeetingRequest) -> Result<MeetingRecord, String> {
        self.create_meeting_with_id(request, None)
    }

    fn create_meeting_with_id(
        &self,
        request: CreateMeetingRequest,
        forced_id: Option<String>,
    ) -> Result<MeetingRecord, String> {
        if request.title.trim().is_empty() {
            return Err("meeting title is required".into());
        }
        let cwd = canonical_cwd(&request.cwd)?;
        let settings = self.settings();
        let id = forced_id.unwrap_or_else(|| new_id("meeting"));
        let (root_meeting_id, parent_meeting_id) =
            if let Some(parent_id) = request.parent_meeting_id.as_deref() {
                let parent = self.ledger.read_meeting(parent_id)?;
                let child_depth = self.meeting_depth(&parent)?.saturating_add(1);
                if child_depth.saturating_add(1) > settings.max_depth {
                    return Err(format!(
                        "child meeting workers would exceed configured maxDepth {}",
                        settings.max_depth
                    ));
                }
                (parent.root_meeting_id, Some(parent.id))
            } else {
                (id.clone(), None)
            };
        let now = Utc::now();
        let meeting = MeetingRecord {
            schema_version: SCHEMA_VERSION,
            id: id.clone(),
            root_meeting_id,
            parent_meeting_id: parent_meeting_id.clone(),
            created_by_job_id: request.created_by_job_id,
            title: request.title.trim().to_string(),
            brief: request.brief,
            cwd,
            orchestrator: request.orchestrator,
            status: MeetingStatus::Active,
            max_parallel: request
                .max_parallel
                .unwrap_or(settings.defaults.max_parallel)
                .clamp(1, settings.max_concurrency.max(1)),
            timeout_sec: request
                .timeout_sec
                .unwrap_or(settings.defaults.timeout_sec)
                .clamp(1, 86_400),
            isolation: request.isolation.unwrap_or(settings.defaults.isolation),
            job_ids: Vec::new(),
            child_meeting_ids: Vec::new(),
            created_at: now,
            updated_at: now,
            verification: None,
        };
        self.ledger.write_meeting(
            &meeting,
            Some(json!({"at": now, "event":"meeting_created"})),
        )?;
        if let Some(parent_id) = parent_meeting_id {
            let child_id = meeting.id.clone();
            self.ledger.update_meeting(
                &parent_id,
                Some(json!({"at": Utc::now(), "event":"child_meeting_added", "childId":child_id.clone()})),
                |parent| {
                    if !parent.child_meeting_ids.contains(&child_id) {
                        parent.child_meeting_ids.push(child_id.clone());
                    }
                    parent.updated_at = Utc::now();
                    Ok(())
                },
            )?;
        }
        Ok(meeting)
    }

    fn verify_meeting(
        &self,
        id: &str,
        verifier: &str,
        notes: Option<String>,
    ) -> Result<MeetingRecord, String> {
        let verifier = verifier.to_string();
        self.ledger.update_meeting(
            id,
            Some(
                json!({"at": Utc::now(), "event":"meeting_verified", "verifier":verifier.clone()}),
            ),
            |meeting| {
                if meeting.status != MeetingStatus::AwaitingVerification {
                    return Err("meeting is not awaiting verification".into());
                }
                let jobs: Vec<JobRecord> = meeting
                    .job_ids
                    .iter()
                    .map(|job_id| self.ledger.read_job(job_id))
                    .collect::<Result<_, _>>()?;
                if jobs.is_empty() || jobs.iter().any(|job| !job.status.is_terminal()) {
                    return Err("meeting still has unfinished workers".into());
                }
                meeting.status = MeetingStatus::Verified;
                meeting.updated_at = Utc::now();
                meeting.verification = Some(MeetingVerification {
                    verifier: verifier.clone(),
                    verified_at: Utc::now(),
                    notes: notes.clone(),
                });
                Ok(())
            },
        )
    }

    fn preflight_worker(
        &self,
        request: &SpawnWorkerRequest,
        batch_meeting: Option<&CreateMeetingRequest>,
        batch_meeting_id: Option<&str>,
    ) -> Result<(), String> {
        if request.label.trim().is_empty() {
            return Err("worker label is required".into());
        }
        if request.task.trim().is_empty() {
            return Err("worker task is required".into());
        }
        let settings = self.settings();
        let meeting = if let Some(id) = request.meeting_id.as_deref().or(batch_meeting_id) {
            Some(self.ledger.read_meeting(id)?)
        } else {
            None
        };
        let parent = request
            .parent_job_id
            .as_deref()
            .map(|id| self.read_any_job(id))
            .transpose()?;
        if let (Some(parent), Some(meeting)) = (&parent, &meeting) {
            if parent.meeting_id.as_deref() != Some(meeting.id.as_str()) {
                return Err("parent job does not belong to the requested meeting".into());
            }
        }
        let meeting_depth = if let Some(meeting) = &meeting {
            self.meeting_depth(meeting)?
        } else if let Some(create) = batch_meeting {
            if let Some(parent_id) = create.parent_meeting_id.as_deref() {
                let parent = self.ledger.read_meeting(parent_id)?;
                self.meeting_depth(&parent)?.saturating_add(1)
            } else {
                0
            }
        } else {
            0
        };
        let depth = parent
            .as_ref()
            .map(|job| job.depth + 1)
            .unwrap_or(meeting_depth + 1);
        if depth > settings.max_depth {
            return Err(format!(
                "worker depth {depth} exceeds configured maxDepth {}",
                settings.max_depth
            ));
        }
        let cwd = request
            .cwd
            .as_deref()
            .or_else(|| meeting.as_ref().map(|value| value.cwd.as_str()))
            .or_else(|| batch_meeting.map(|value| value.cwd.as_str()))
            .ok_or_else(|| "worker cwd is required".to_string())?;
        canonical_cwd(cwd)?;
        let permission = request
            .permission_policy
            .unwrap_or_else(|| default_permission(request.task_kind, &settings));
        let isolation = request
            .isolation
            .as_deref()
            .or_else(|| meeting.as_ref().map(|value| value.isolation.as_str()))
            .or_else(|| batch_meeting.and_then(|value| value.isolation.as_deref()))
            .unwrap_or(&settings.defaults.isolation);
        let crew = self.session_crew(request.session_id.as_deref());
        resolve_worker_target(request, &settings, &crew, permission, isolation)?;
        Ok(())
    }

    fn submit_batch(&self, mut request: SpawnWorkersRequest) -> Result<Vec<JobRecord>, String> {
        if request.workers.is_empty() {
            return Err("at least one worker is required".into());
        }
        // One stamp on the delegate call crews the whole fan-out: the batch's
        // origin tab flows to every worker that does not carry its own.
        if let Some(session_id) = request.session_id.clone() {
            for worker in &mut request.workers {
                if worker.session_id.is_none() {
                    worker.session_id = Some(session_id.clone());
                }
            }
        }
        if request.meeting.is_some() && request.meeting_id.is_some() {
            return Err("provide either meeting or meetingId, not both".into());
        }
        if request.meeting.is_some()
            && request
                .workers
                .iter()
                .any(|worker| worker.meeting_id.is_some())
        {
            return Err("workers cannot provide meetingId when the batch creates a meeting".into());
        }
        if let Some(batch_meeting_id) = request.meeting_id.as_deref() {
            if request.workers.iter().any(|worker| {
                worker
                    .meeting_id
                    .as_deref()
                    .is_some_and(|id| id != batch_meeting_id)
            }) {
                return Err("worker meetingId must match the batch meetingId".into());
            }
        }
        if let Some(meeting) = request.meeting.as_ref() {
            if meeting.title.trim().is_empty() {
                return Err("meeting title is required".into());
            }
            canonical_cwd(&meeting.cwd)?;
            if let Some(parent_id) = meeting.parent_meeting_id.as_deref() {
                let parent = self.ledger.read_meeting(parent_id)?;
                let settings = self.settings();
                let child_depth = self.meeting_depth(&parent)?.saturating_add(1);
                if child_depth.saturating_add(1) > settings.max_depth {
                    return Err(format!(
                        "child meeting workers would exceed configured maxDepth {}",
                        settings.max_depth
                    ));
                }
            }
        }
        for worker in &request.workers {
            self.preflight_worker(
                worker,
                request.meeting.as_ref(),
                request.meeting_id.as_deref(),
            )?;
        }
        let batch_id = new_id("batch");
        let job_ids: Vec<String> = request
            .workers
            .iter()
            .map(|_| new_id("job"))
            .collect();
        let created_meeting_id = request.meeting.as_ref().map(|_| new_id("meeting"));
        let parent_meeting_id = request
            .meeting
            .as_ref()
            .and_then(|meeting| meeting.parent_meeting_id.clone());
        let mut touched_meeting_ids: HashSet<String> = HashSet::new();
        if let Some(meeting_id) = request.meeting_id.as_ref() {
            touched_meeting_ids.insert(meeting_id.clone());
        }
        for worker in &request.workers {
            if let Some(meeting_id) = worker.meeting_id.as_ref() {
                touched_meeting_ids.insert(meeting_id.clone());
            }
        }
        let mut touched_meeting_ids: Vec<String> = touched_meeting_ids.into_iter().collect();
        touched_meeting_ids.sort();
        let mut journal = BatchJournal {
            id: batch_id,
            committed: false,
            job_ids: job_ids.clone(),
            created_meeting_id: created_meeting_id.clone(),
            parent_meeting_id,
            touched_meeting_ids,
        };
        self.ledger.write_batch_journal(&journal)?;
        let committed = (|| -> Result<Vec<JobRecord>, String> {
            let created_meeting = request
                .meeting
                .take()
                .map(|meeting| {
                    self.create_meeting_with_id(meeting, created_meeting_id.clone())
                })
                .transpose()?;
            let meeting_id = created_meeting
                .as_ref()
                .map(|meeting| meeting.id.clone())
                .or(request.meeting_id);
            let mut records = Vec::with_capacity(request.workers.len());
            for (mut worker, job_id) in request.workers.into_iter().zip(job_ids) {
                if meeting_id.is_some() {
                    worker.meeting_id = meeting_id.clone();
                }
                records.push(self.submit_inner(worker, false, Some(job_id))?);
            }
            journal.committed = true;
            self.ledger.write_batch_journal(&journal)?;
            Ok(records)
        })();
        let records = match committed {
            Ok(records) => records,
            Err(error) => {
                return match self.ledger.rollback_batch(&journal) {
                    Ok(()) => Err(error),
                    Err(rollback) => Err(format!("{error}; batch rollback failed: {rollback}")),
                };
            }
        };
        {
            let mut state = self.state.lock();
            state
                .pending
                .extend(records.iter().map(|record| record.id.clone()));
        }
        self.wake.notify_all();
        let _ = self.ledger.remove_batch_journal(&journal.id);
        Ok(records)
    }

    fn submit(&self, request: SpawnWorkerRequest) -> Result<JobRecord, String> {
        self.submit_inner(request, true, None)
    }

    fn submit_inner(
        &self,
        request: SpawnWorkerRequest,
        enqueue: bool,
        forced_id: Option<String>,
    ) -> Result<JobRecord, String> {
        if request.label.trim().is_empty() {
            return Err("worker label is required".into());
        }
        if request.task.trim().is_empty() {
            return Err("worker task is required".into());
        }
        let settings = self.settings();
        let request_snapshot = serde_json::to_value(&request).map_err(|e| e.to_string())?;
        let meeting = request
            .meeting_id
            .as_deref()
            .map(|id| self.ledger.read_meeting(id))
            .transpose()?;
        let parent = request
            .parent_job_id
            .as_deref()
            .map(|id| self.read_any_job(id))
            .transpose()?;
        let meeting_depth = meeting
            .as_ref()
            .map(|value| self.meeting_depth(value))
            .transpose()?
            .unwrap_or(0);
        let depth = parent
            .as_ref()
            .map(|job| job.depth + 1)
            .unwrap_or(meeting_depth + 1);
        if depth > settings.max_depth {
            return Err(format!(
                "worker depth {depth} exceeds configured maxDepth {}",
                settings.max_depth
            ));
        }
        let cwd_text = request
            .cwd
            .clone()
            .or_else(|| meeting.as_ref().map(|value| value.cwd.clone()))
            .ok_or_else(|| "worker cwd is required".to_string())?;
        let cwd = canonical_cwd(&cwd_text)?;
        let permission_policy = request
            .permission_policy
            .unwrap_or_else(|| default_permission(request.task_kind, &settings));
        let isolation = request
            .isolation
            .clone()
            .or_else(|| meeting.as_ref().map(|value| value.isolation.clone()))
            .unwrap_or_else(|| settings.defaults.isolation.clone());
        // Read fresh from the ledger on every submit, never from the cached
        // settings — the whole point of the crew living outside config is that a
        // tab can be re-crewed live while the broker keeps running.
        let crew = self.session_crew(request.session_id.as_deref());
        let (provider, target, resolved_model, model_source, fallback_attempts) =
            resolve_worker_target(&request, &settings, &crew, permission_policy, &isolation)?;
        let requested_model = request.model.clone();
        let id = forced_id.unwrap_or_else(|| new_id("job"));
        let artifacts = artifact_paths(&self.ledger.paths, &id)?;
        let now = Utc::now();
        let session_id = if request.resumes_job_id.is_some() {
            request
                .resumes_job_id
                .as_deref()
                .and_then(|id| self.read_any_job(id).ok())
                .and_then(|job| job.session.id)
        } else if matches!(provider.as_str(), "grok" | "claude" | "fake") {
            Some(Uuid::new_v4().to_string())
        } else {
            None
        };
        let report_contract = "\n\nReturn a final integration report with: summary, files changed or inspected, verification performed, unresolved issues, and integration notes for the lead.";
        let prompt = format!("{}{}", request.task.trim(), report_contract);
        let job = JobRecord {
            schema_version: SCHEMA_VERSION,
            id: id.clone(),
            source: "native".into(),
            meeting_id: meeting.as_ref().map(|value| value.id.clone()),
            root_meeting_id: meeting.as_ref().map(|value| value.root_meeting_id.clone()),
            parent_job_id: request.parent_job_id.clone(),
            created_by_job_id: request.parent_job_id.clone(),
            depth,
            retry_of_job_id: request.retry_of_job_id.clone(),
            reassigned_from_job_id: request.reassigned_from_job_id.clone(),
            resumes_job_id: request.resumes_job_id.clone(),
            label: request.label.trim().to_string(),
            role: if request.role.trim().is_empty() {
                default_role(request.task_kind).into()
            } else {
                request.role
            },
            task: request.task,
            task_kind: request.task_kind,
            cwd: cwd.clone(),
            orchestrator: request.orchestrator,
            origin_session_id: request.session_id.clone(),
            provider: provider.clone(),
            adapter_id: provider.clone(),
            profile_key: target.profile_key,
            executable: target.executable,
            executable_version: target.version,
            requested_model,
            resolved_model,
            model_source,
            capabilities: target.capabilities,
            permission_policy,
            isolation,
            timeout_sec: request
                .timeout_sec
                .unwrap_or_else(|| {
                    meeting
                        .as_ref()
                        .map(|value| value.timeout_sec)
                        .unwrap_or(settings.defaults.timeout_sec)
                })
                .clamp(1, 86_400),
            actual_cwd: cwd.clone(),
            fallback_attempts,
            session: SessionMetadata {
                id: session_id,
                resumable: true,
                resumed: request.resumes_job_id.is_some(),
            },
            artifacts: artifacts.clone(),
            status: JobStatus::Queued,
            pid: None,
            created_at: now,
            started_at: None,
            ended_at: None,
            duration_sec: None,
            exit_code: None,
            report_present: false,
            error: None,
            cancel_reason: None,
        };
        let job_dir = self.ledger.paths.job_dir(&id)?;
        let persist = (|| -> Result<(), String> {
            std::fs::create_dir_all(&job_dir).map_err(|e| e.to_string())?;
            atomic_write_json(Path::new(&artifacts.request), &request_snapshot)?;
            atomic_write(Path::new(&artifacts.prompt), prompt.as_bytes())?;
            atomic_write(Path::new(&artifacts.stdin), b"")?;
            atomic_write(Path::new(&artifacts.stdout), b"")?;
            atomic_write(Path::new(&artifacts.stderr), b"")?;
            self.ledger
                .write_job(&job, Some(json!({"at": now, "event":"job_queued"})))?;
            if let Some(meeting) = meeting.as_ref() {
                self.ledger.update_meeting(
                    &meeting.id,
                    Some(json!({"at": Utc::now(), "event":"job_added", "jobId":id.clone()})),
                    |meeting| {
                        if !meeting.job_ids.contains(&id) {
                            meeting.job_ids.push(id.clone());
                        }
                        meeting.updated_at = Utc::now();
                        meeting.status = MeetingStatus::Active;
                        Ok(())
                    },
                )?;
            }
            Ok(())
        })();
        if let Err(error) = persist {
            let _ = std::fs::remove_dir_all(&job_dir);
            return Err(error);
        }
        if enqueue {
            self.state.lock().pending.push_back(id);
            self.wake.notify_all();
        }
        Ok(job)
    }

    fn request_from_job(
        &self,
        source: &JobRecord,
        provider: Option<String>,
        retry: Option<String>,
        reassign: Option<String>,
        resume: Option<String>,
    ) -> Result<SpawnWorkerRequest, String> {
        Ok(SpawnWorkerRequest {
            meeting_id: source.meeting_id.clone(),
            parent_job_id: source.parent_job_id.clone(),
            // A retry/reassign/resume stays on the tab that ordered the original.
            session_id: source.origin_session_id.clone(),
            label: source.label.clone(),
            role: source.role.clone(),
            task: source.task.clone(),
            task_kind: source.task_kind,
            cwd: Some(source.cwd.clone()),
            provider: provider.or_else(|| Some(source.provider.clone())),
            model: source.requested_model.clone(),
            timeout_sec: None,
            permission_policy: Some(source.permission_policy),
            isolation: Some(source.isolation.clone()),
            orchestrator: source.orchestrator.clone(),
            retry_of_job_id: retry,
            reassigned_from_job_id: reassign,
            resumes_job_id: resume,
        })
    }

    fn read_any_job(&self, id: &str) -> Result<JobRecord, String> {
        if id.starts_with("legacy-grok:") {
            legacy_jobs(500)
                .into_iter()
                .find(|job| job.id == id)
                .ok_or_else(|| "legacy job was not found".into())
        } else {
            self.ledger.read_job(id)
        }
    }

    fn wait(&self, request: WaitWorkersRequest) -> Result<Value, String> {
        if request.ids.is_empty() {
            return Err("at least one job id is required".into());
        }
        let deadline =
            Instant::now() + Duration::from_secs(request.timeout_sec.unwrap_or(300).min(86_400));
        loop {
            let jobs: Vec<JobRecord> = request
                .ids
                .iter()
                .map(|id| self.read_any_job(id))
                .collect::<Result<_, _>>()?;
            let done = if request.wait_for_any {
                jobs.iter().any(|job| job.status.is_terminal())
            } else {
                jobs.iter().all(|job| job.status.is_terminal())
            };
            if done {
                return Ok(json!({"pending":false,"jobs":jobs}));
            }
            if Instant::now() >= deadline {
                return Ok(json!({"pending":true,"jobs":jobs}));
            }
            std::thread::sleep(Duration::from_millis(150));
        }
    }

    fn cancel(&self, id: &str, reason: &str) -> Result<(), String> {
        if id.starts_with("legacy-grok:") {
            return cancel_legacy(id);
        }
        let reason = reason.to_string();
        let current = self.ledger.read_job(id)?;
        if current.status == JobStatus::Queued {
            let job = self.ledger.update_job(
                id,
                Some(json!({"at":Utc::now(),"event":"job_cancelled","reason":reason.clone()})),
                |job| {
                    if job.status != JobStatus::Queued {
                        return Err("job is no longer queued".into());
                    }
                    job.status = JobStatus::Cancelled;
                    job.ended_at = Some(Utc::now());
                    job.cancel_reason = Some(reason.clone());
                    Ok(())
                },
            )?;
            self.state.lock().pending.retain(|pending| pending != id);
            self.update_meeting_after_job(&job)?;
            return Ok(());
        }
        if !matches!(current.status, JobStatus::Starting | JobStatus::Running) {
            return Err("job is not running".into());
        }
        self.ledger.update_job(
            id,
            Some(json!({"at":Utc::now(),"event":"cancel_requested","reason":reason.clone()})),
            |job| {
                if !matches!(job.status, JobStatus::Starting | JobStatus::Running) {
                    return Err("job is no longer running".into());
                }
                job.status = JobStatus::CancelRequested;
                job.cancel_reason = Some(reason.clone());
                Ok(())
            },
        )?;
        let state = self.state.lock();
        if let Some(running) = state.running.get(id) {
            running.job_object.terminate(130)
        } else {
            Ok(())
        }
    }

    fn persist_fallback_state(&self, job: &mut JobRecord, event: Value) -> Result<(), String> {
        let candidate = job.clone();
        let saved = self.ledger.update_job(&job.id, Some(event), |latest| {
            if latest.status == JobStatus::CancelRequested {
                return Err("job was cancelled while selecting a fallback".into());
            }
            latest.provider = candidate.provider.clone();
            latest.adapter_id = candidate.adapter_id.clone();
            latest.profile_key = candidate.profile_key.clone();
            latest.executable = candidate.executable.clone();
            latest.executable_version = candidate.executable_version.clone();
            latest.resolved_model = candidate.resolved_model.clone();
            latest.model_source = candidate.model_source.clone();
            latest.capabilities = candidate.capabilities.clone();
            latest.fallback_attempts = candidate.fallback_attempts.clone();
            latest.session = candidate.session.clone();
            Ok(())
        })?;
        *job = saved;
        Ok(())
    }

    fn select_start_fallback(&self, job: &mut JobRecord, reason: String) -> Result<bool, String> {
        let ended_at = Utc::now();
        job.fallback_attempts.push(AttemptRecord {
            provider: job.provider.clone(),
            started_at: job.started_at.unwrap_or(ended_at),
            ended_at: Some(ended_at),
            reason: Some(reason),
            meaningful_output: false,
        });
        if job.resumes_job_id.is_some() {
            self.persist_fallback_state(job, json!({"at":Utc::now(),"event":"fallback_exhausted","reason":"resume sessions are provider-specific"}))?;
            return Ok(false);
        }
        let settings = self.settings();
        let attempted: HashSet<String> = job
            .fallback_attempts
            .iter()
            .map(|attempt| attempt.provider.clone())
            .collect();
        for provider in &settings.fallbacks {
            if attempted.contains(provider) {
                continue;
            }
            let started_at = Utc::now();
            let Some(worker_adapter) = adapter(provider) else {
                job.fallback_attempts.push(AttemptRecord {
                    provider: provider.clone(),
                    started_at,
                    ended_at: Some(Utc::now()),
                    reason: Some("worker adapter is unknown".into()),
                    meaningful_output: false,
                });
                continue;
            };
            let target = worker_adapter.target(&settings);
            let rejection = if !target.available {
                Some(target.detail.clone())
            } else if job.isolation == "worktree" && !target.capabilities.worktree {
                Some("adapter does not support broker-managed worktree isolation".into())
            } else {
                None
            };
            if let Some(reason) = rejection {
                job.fallback_attempts.push(AttemptRecord {
                    provider: provider.clone(),
                    started_at,
                    ended_at: Some(Utc::now()),
                    reason: Some(reason),
                    meaningful_output: false,
                });
                continue;
            }
            job.provider = provider.clone();
            job.adapter_id = provider.clone();
            job.profile_key = target.profile_key;
            job.executable = target.executable;
            job.executable_version = target.version;
            job.capabilities = target.capabilities;
            // Deliberately no session-crew model here: this path only reaches a
            // provider that is NOT the crew's target (the crew's target was the
            // primary and is already in `attempted`), and a model id never
            // crosses providers.
            if let Some(model) = settings
                .adapters
                .get(provider)
                .and_then(|value| value.default_model.clone())
            {
                job.resolved_model = Some(model);
                job.model_source = ModelSource::AdapterDefault;
            } else {
                job.resolved_model = None;
                job.model_source = ModelSource::ProviderDefault;
            }
            job.session = SessionMetadata {
                id: if matches!(provider.as_str(), "grok" | "claude" | "fake") {
                    Some(Uuid::new_v4().to_string())
                } else {
                    None
                },
                resumable: job.capabilities.resume,
                resumed: false,
            };
            self.persist_fallback_state(
                job,
                json!({"at":Utc::now(),"event":"fallback_selected","provider":provider}),
            )?;
            return Ok(true);
        }
        self.persist_fallback_state(job, json!({"at":Utc::now(),"event":"fallback_exhausted"}))?;
        Ok(false)
    }

    fn start_job(self: &Arc<Self>, id: String) -> Result<(), String> {
        let current = self.ledger.read_job(&id)?;
        if current.status != JobStatus::Queued {
            return Ok(());
        }
        let mut job = self.ledger.update_job(
            &id,
            Some(json!({"at":Utc::now(),"event":"job_starting"})),
            |job| {
                if job.status != JobStatus::Queued {
                    return Err("job is no longer queued".into());
                }
                job.status = JobStatus::Starting;
                job.started_at = Some(Utc::now());
                Ok(())
            },
        )?;
        let managed = loop {
            let worker_adapter =
                adapter(&job.adapter_id).ok_or_else(|| "adapter unavailable".to_string())?;
            let mut spec =
                match worker_adapter.build_spawn(&job, &self.settings(), &self.helper_exe) {
                    Ok(spec) => spec,
                    Err(error) => {
                        if worker_adapter.is_retryable_start_error(&error)
                            && self.select_start_fallback(&mut job, error.clone())?
                        {
                            continue;
                        }
                        return Err(error);
                    }
                };
            if self.ledger.read_job(&id)?.status == JobStatus::CancelRequested {
                return Err("job was cancelled before the provider started".into());
            }
            let delegation_token = Uuid::new_v4().simple().to_string();
            spec.env.insert(
                "TERMINALAPP_DELEGATION_TOKEN".into(),
                delegation_token.clone(),
            );
            spec.env
                .insert("TERMINALAPP_PARENT_JOB_ID".into(), job.id.clone());
            if let Some(meeting_id) = &job.meeting_id {
                spec.env
                    .insert("TERMINALAPP_PARENT_MEETING_ID".into(), meeting_id.clone());
            }
            self.state
                .lock()
                .delegation_tokens
                .insert(delegation_token.clone(), job.id.clone());
            let host_request = HostRequest {
                job_id: id.clone(),
                command: spec.command,
                args: spec.args,
                cwd: spec.cwd,
                env: spec.env,
                stdin_path: spec.stdin_path,
                stdout_path: job.artifacts.stdout.clone(),
                stderr_path: job.artifacts.stderr.clone(),
            };
            match spawn_managed_host(&self.helper_exe.to_string_lossy(), &host_request) {
                Ok(managed) => break managed,
                Err(error) => {
                    self.state
                        .lock()
                        .delegation_tokens
                        .remove(&delegation_token);
                    if worker_adapter.is_retryable_start_error(&error)
                        && self.select_start_fallback(&mut job, error.clone())?
                    {
                        continue;
                    }
                    return Err(error);
                }
            }
        };
        let super::process::ManagedHost {
            job_object,
            mut child,
            stdout,
        } = managed;
        let job_object = Arc::new(job_object);
        let attempt_id = Uuid::new_v4().simple().to_string();
        let mutating = job.permission_policy != PermissionPolicy::ReadOnly;
        {
            let mut state = self.state.lock();
            if mutating {
                state
                    .mutating_cwds
                    .insert(job.actual_cwd.to_ascii_lowercase());
            }
            state.running.insert(
                id.clone(),
                RunningJob {
                    attempt_id: attempt_id.clone(),
                    job_object: job_object.clone(),
                    meeting_id: job.meeting_id.clone(),
                    cwd: job.actual_cwd.clone(),
                    mutating,
                },
            );
        }
        job = self.ledger.update_job(
            &id,
            Some(json!({"at":Utc::now(),"event":"job_running"})),
            |job| {
                if job.status == JobStatus::CancelRequested {
                    return Ok(());
                }
                if job.status != JobStatus::Starting {
                    return Err(format!("cannot mark {:?} job as running", job.status));
                }
                job.status = JobStatus::Running;
                Ok(())
            },
        )?;
        if job.status == JobStatus::CancelRequested {
            let _ = job_object.terminate(130);
        }

        let timeout = timeout_for(&job, &self.settings());
        let weak = Arc::downgrade(self);
        let timeout_id = id.clone();
        let timeout_attempt_id = attempt_id.clone();
        let timeout_job = job_object.clone();
        std::thread::spawn(move || {
            std::thread::sleep(Duration::from_secs(timeout));
            if let Some(runtime) = weak.upgrade() {
                let active = runtime
                    .state
                    .lock()
                    .running
                    .get(&timeout_id)
                    .is_some_and(|running| running.attempt_id == timeout_attempt_id);
                if active {
                    let timed_out = runtime
                        .ledger
                        .update_job(
                            &timeout_id,
                            Some(json!({"at":Utc::now(),"event":"job_timed_out"})),
                            |job| {
                                if !matches!(job.status, JobStatus::Starting | JobStatus::Running) {
                                    return Err("job is no longer timeout-eligible".into());
                                }
                                job.status = JobStatus::TimedOut;
                                job.ended_at = Some(Utc::now());
                                job.error = Some(JobError {
                                    kind: "timeout".into(),
                                    message: format!("Worker exceeded {timeout} seconds"),
                                    retryable: true,
                                });
                                Ok(())
                            },
                        )
                        .is_ok();
                    if timed_out {
                        let _ = timeout_job.terminate(124);
                    }
                }
            }
        });

        let runtime = Arc::downgrade(self);
        let host_attempt_id = attempt_id;
        std::thread::spawn(move || {
            let mut provider_pid = None;
            let mut host_failure = None;
            let mut exit_code = None;
            for event in read_host_events(stdout) {
                match event {
                    HostEvent::Started { pid } => {
                        provider_pid = Some(pid);
                        if let Some(runtime) = runtime.upgrade() {
                            let is_current = runtime
                                .state
                                .lock()
                                .running
                                .get(&id)
                                .is_some_and(|running| running.attempt_id == host_attempt_id);
                            if is_current {
                                let _ = runtime.ledger.update_job(
                                    &id,
                                    Some(json!({"at":Utc::now(),"event":"provider_started","pid":pid})),
                                    |job| {
                                        job.pid = Some(pid);
                                        Ok(())
                                    },
                                );
                            }
                        }
                    }
                    HostEvent::Completed { exit_code: code } => exit_code = code,
                    HostEvent::Failed { message } => host_failure = Some(message),
                }
            }
            let _ = child.wait();
            if let Some(runtime) = runtime.upgrade() {
                if provider_pid.is_none() {
                    if let Some(message) = host_failure.as_deref() {
                        if runtime
                            .retry_host_start_failure(&id, &host_attempt_id, message)
                            .unwrap_or(false)
                        {
                            return;
                        }
                    }
                }
                let _ = runtime.finish_job(
                    &id,
                    &host_attempt_id,
                    provider_pid,
                    exit_code,
                    host_failure,
                );
            }
        });
        Ok(())
    }

    fn retry_host_start_failure(
        &self,
        id: &str,
        attempt_id: &str,
        message: &str,
    ) -> Result<bool, String> {
        let is_current = self
            .state
            .lock()
            .running
            .get(id)
            .is_some_and(|running| running.attempt_id == attempt_id);
        if !is_current {
            return Ok(true);
        }
        let mut job = self.ledger.read_job(id)?;
        if job.status == JobStatus::CancelRequested {
            return Ok(false);
        }
        let Some(worker_adapter) = adapter(&job.adapter_id) else {
            return Ok(false);
        };
        if !worker_adapter.is_retryable_start_error(message) {
            return Ok(false);
        }
        {
            let mut state = self.state.lock();
            let is_current = state
                .running
                .get(id)
                .is_some_and(|running| running.attempt_id == attempt_id);
            if !is_current {
                return Ok(true);
            }
            if let Some(running) = state.running.remove(id) {
                if running.mutating {
                    state
                        .mutating_cwds
                        .remove(&running.cwd.to_ascii_lowercase());
                }
            }
            state.delegation_tokens.retain(|_, job_id| job_id != id);
        }
        if !self.select_start_fallback(&mut job, message.to_string())? {
            return Ok(false);
        }
        self.ledger.update_job(
            id,
            Some(json!({"at":Utc::now(),"event":"fallback_requeued","provider":job.provider.clone()})),
            |latest| {
                if latest.status == JobStatus::CancelRequested {
                    return Err("job was cancelled before fallback restart".into());
                }
                latest.status = JobStatus::Queued;
                latest.started_at = None;
                latest.pid = None;
                Ok(())
            },
        )?;
        self.state.lock().pending.push_back(id.to_string());
        self.wake.notify_all();
        Ok(true)
    }

    fn fail_start(&self, id: &str, message: String) {
        let updated = self.ledger.update_job(
            id,
            Some(json!({"at":Utc::now(),"event":"job_failed_to_start"})),
            |job| {
                if job.status == JobStatus::CancelRequested {
                    job.status = JobStatus::Cancelled;
                } else if !job.status.is_terminal() {
                    job.status = JobStatus::Failed;
                    job.error = Some(JobError {
                        kind: "start_failed".into(),
                        message: message.clone(),
                        retryable: true,
                    });
                }
                job.ended_at = Some(Utc::now());
                Ok(())
            },
        );
        if let Ok(job) = updated {
            let _ = self.update_meeting_after_job(&job);
        }
        let mut state = self.state.lock();
        if let Some(running) = state.running.remove(id) {
            if running.mutating {
                state
                    .mutating_cwds
                    .remove(&running.cwd.to_ascii_lowercase());
            }
        }
        state.delegation_tokens.retain(|_, job_id| job_id != id);
        self.wake.notify_all();
    }

    fn finish_job(
        &self,
        id: &str,
        attempt_id: &str,
        pid: Option<u32>,
        exit_code: Option<i32>,
        host_failure: Option<String>,
    ) -> Result<(), String> {
        let current_attempt = self
            .state
            .lock()
            .running
            .get(id)
            .map(|running| running.attempt_id.clone());
        if current_attempt
            .as_deref()
            .is_some_and(|current| current != attempt_id)
        {
            return Ok(());
        }
        let snapshot = self.ledger.read_job(id)?;
        let extracted = if host_failure.is_none() && exit_code.unwrap_or(1) == 0 {
            let adapter =
                adapter(&snapshot.adapter_id).ok_or_else(|| "adapter unavailable".to_string())?;
            Some(adapter.extract_session_and_report(&snapshot))
        } else {
            None
        };
        let stderr = if host_failure.is_none() && exit_code.unwrap_or(1) != 0 {
            std::fs::read_to_string(&snapshot.artifacts.stderr).unwrap_or_default()
        } else {
            String::new()
        };
        let require_reports = self.settings().require_reports;
        let event_status = snapshot.status;
        let job = self.ledger.update_job(
            id,
            Some(json!({"at":Utc::now(),"event":"job_finished","previousStatus":event_status})),
            |job| {
                job.pid = pid.or(job.pid);
                job.exit_code = exit_code;
                job.ended_at = Some(Utc::now());
                if let Some(started) = job.started_at {
                    job.duration_sec =
                        Some((Utc::now() - started).num_milliseconds() as f64 / 1000.0);
                }
                if job.status == JobStatus::CancelRequested {
                    job.status = JobStatus::Cancelled;
                } else if job.status == JobStatus::TimedOut || job.status.is_terminal() {
                    return Ok(());
                } else if let Some(message) = host_failure.clone() {
                    job.status = JobStatus::Failed;
                    job.error = Some(JobError {
                        kind: "host_failed".into(),
                        message,
                        retryable: true,
                    });
                } else if exit_code.unwrap_or(1) == 0 {
                    let (session, report) = extracted.clone().unwrap_or_default();
                    if session.is_some() {
                        job.session.id = session;
                        job.session.resumable = job.capabilities.resume;
                    }
                    if !report.trim().is_empty() {
                        atomic_write(Path::new(&job.artifacts.report), report.as_bytes())?;
                        job.report_present = true;
                        job.status = JobStatus::Succeeded;
                    } else if require_reports {
                        job.status = JobStatus::Failed;
                        job.error = Some(JobError {
                            kind: "report_missing".into(),
                            message: "Worker completed without an extractable report".into(),
                            retryable: false,
                        });
                    } else {
                        job.status = JobStatus::Succeeded;
                    }
                } else {
                    job.status = JobStatus::Failed;
                    job.error = Some(JobError {
                        kind: "provider_exit".into(),
                        message: if stderr.trim().is_empty() {
                            format!("Provider exited with code {:?}", exit_code)
                        } else {
                            stderr.chars().take(4000).collect()
                        },
                        retryable: false,
                    });
                }
                Ok(())
            },
        )?;
        {
            let mut state = self.state.lock();
            if let Some(running) = state.running.remove(id) {
                if running.mutating {
                    state
                        .mutating_cwds
                        .remove(&running.cwd.to_ascii_lowercase());
                }
            }
            state.delegation_tokens.retain(|_, job_id| job_id != id);
        }
        self.update_meeting_after_job(&job)?;
        self.wake.notify_all();
        Ok(())
    }

    fn update_meeting_after_job(&self, job: &JobRecord) -> Result<(), String> {
        let Some(meeting_id) = job.meeting_id.as_deref() else {
            return Ok(());
        };
        let lead_must_verify = self.settings().lead_must_verify;
        self.ledger.update_meeting(
            meeting_id,
            Some(json!({"at":Utc::now(),"event":"meeting_status_updated","jobId":job.id.clone()})),
            |meeting| {
                let jobs: Vec<JobRecord> = meeting
                    .job_ids
                    .iter()
                    .map(|id| self.ledger.read_job(id))
                    .collect::<Result<_, _>>()?;
                if !jobs.is_empty() && jobs.iter().all(|job| job.status.is_terminal()) {
                    meeting.status = if lead_must_verify {
                        MeetingStatus::AwaitingVerification
                    } else {
                        MeetingStatus::Verified
                    };
                }
                meeting.updated_at = Utc::now();
                Ok(())
            },
        )?;
        Ok(())
    }
}

fn scheduler_loop(runtime: Weak<BrokerRuntime>) {
    loop {
        let Some(runtime) = runtime.upgrade() else {
            return;
        };
        let next = {
            let mut state = runtime.state.lock();
            let settings = loop {
                if state.stopping {
                    return;
                }
                let settings = runtime.settings();
                if !state.pending.is_empty()
                    && state.running.len() < settings.max_concurrency as usize
                {
                    break settings;
                }
                runtime
                    .wake
                    .wait_for(&mut state, Duration::from_millis(500));
            };
            let scans = state.pending.len();
            let last_scope = state.last_scheduled_scope.clone();
            let mut deferred = VecDeque::new();
            let mut same_scope_fallback = None;
            let mut selected = None;
            for _ in 0..scans {
                let Some(id) = state.pending.pop_front() else {
                    break;
                };
                let job = match runtime.ledger.read_job(&id) {
                    Ok(job) => job,
                    Err(_) => {
                        deferred.push_back(id);
                        continue;
                    }
                };
                let (meeting_running, meeting_limit) =
                    if let Some(meeting_id) = job.meeting_id.as_deref() {
                        let running = state
                            .running
                            .values()
                            .filter(|running| running.meeting_id.as_deref() == Some(meeting_id))
                            .count() as u32;
                        let limit = runtime
                            .ledger
                            .read_meeting(meeting_id)
                            .map(|meeting| meeting.max_parallel)
                            .unwrap_or(settings.defaults.max_parallel);
                        (running, limit)
                    } else {
                        (0, u32::MAX)
                    };
                let cwd_blocked = job.permission_policy != PermissionPolicy::ReadOnly
                    && state
                        .mutating_cwds
                        .contains(&job.actual_cwd.to_ascii_lowercase());
                if meeting_running >= meeting_limit || cwd_blocked {
                    deferred.push_back(id);
                    continue;
                }
                let scope = job
                    .meeting_id
                    .clone()
                    .unwrap_or_else(|| format!("job:{}", job.id));
                if last_scope.as_deref() != Some(scope.as_str()) {
                    selected = Some((id, scope));
                    break;
                }
                if same_scope_fallback.is_none() {
                    same_scope_fallback = Some((id, scope));
                } else {
                    deferred.push_back(id);
                }
            }
            if let Some((id, _)) = same_scope_fallback.as_ref() {
                if selected.is_some() {
                    deferred.push_back(id.clone());
                }
            }
            state.pending.extend(deferred);
            let selected = selected.or(same_scope_fallback);
            if let Some((_, scope)) = selected.as_ref() {
                state.last_scheduled_scope = Some(scope.clone());
            }
            selected.map(|(id, _)| id)
        };
        if let Some(id) = next {
            if let Err(error) = runtime.start_job(id.clone()) {
                runtime.fail_start(&id, error);
            }
        } else {
            std::thread::sleep(Duration::from_millis(100));
        }
    }
}

fn required_id(payload: &Value) -> Result<&str, String> {
    payload
        .get("id")
        .and_then(Value::as_str)
        .ok_or_else(|| "job id is required".into())
}

fn canonical_cwd(cwd: &str) -> Result<String, String> {
    let path = PathBuf::from(cwd);
    let canonical = std::fs::canonicalize(&path)
        .map_err(|e| format!("working directory {} is unavailable: {e}", path.display()))?;
    if !canonical.is_dir() {
        return Err("working directory is not a directory".into());
    }
    Ok(canonical.to_string_lossy().into_owned())
}

/// What a lead is told when its tab hired nobody, or when the one agent it did
/// hire cannot start. Both collapse to the same instruction on purpose (user
/// call 2026-07-15): TerminalApp never runs a provider the user did not pick, so
/// the lead simply does the work itself with its own subagents — exactly how the
/// harness behaved before workers existed (Claude Code on Claude models, Codex
/// on Codex models). This string is read by a model, so it says what to do next
/// rather than only what went wrong.
/// ASCII only: this is printed by the console helper as well as returned over
/// MCP, and a Windows cp1252 console mangles non-ASCII punctuation into "?".
pub const NO_CREW_HINT: &str = "no worker crew is selected for this session: \
do the work yourself with your own subagents, which is this harness's normal \
behavior. Do not ask the user to pick a crew and do not retry this call.";

/// Provider precedence: an explicit per-request provider, else the launching
/// tab's crew. There is deliberately NO global default (removed 2026-07-15): a
/// tab with no crew has no workers at all, rather than quietly falling through
/// to whatever `defaults.target` happened to say.
fn primary_provider(request: &SpawnWorkerRequest, crew: &SessionCrew) -> Option<String> {
    request.provider.clone().or_else(|| crew.target.clone())
}

/// Only ever the hired provider. `settings.fallbacks` still exists as a
/// hand-editable escape hatch and defaults to EMPTY, so nothing is substituted
/// for the agent the user picked unless they deliberately opt back in.
fn provider_candidates(
    request: &SpawnWorkerRequest,
    settings: &WorkerMeetingSettings,
    crew: &SessionCrew,
    primary: &str,
) -> Vec<String> {
    let mut candidates = vec![primary.to_string()];
    let _ = (request, crew);
    for provider in &settings.fallbacks {
        if !candidates.iter().any(|value| value == provider) {
            candidates.push(provider.clone());
        }
    }
    candidates
}

/// Model precedence for one candidate provider: explicit request model, then the
/// launching tab's crew, then the provider's configured default, then nothing at
/// all (the CLI picks for itself — no model flag is passed).
///
/// A model id never crosses providers. Both the request's model and the crew's
/// are scoped to `primary`, so once resolution falls back to another provider
/// only that provider's own default applies — handing "grok-4.5" to codex would
/// simply be rejected.
fn resolve_model(
    request: &SpawnWorkerRequest,
    settings: &WorkerMeetingSettings,
    crew: &SessionCrew,
    provider: &str,
    primary: &str,
) -> (Option<String>, ModelSource) {
    let for_primary = provider == primary;
    if for_primary {
        if let Some(model) = request.model.clone() {
            return (Some(model), ModelSource::Job);
        }
    }
    // The crew's model belongs to the crew's target. A request naming a different
    // provider outranks the crew's target but must not inherit its model, so the
    // provider has to match before the crew's model applies. A crew with a model
    // but no target owns nothing (set_session_crew rejects storing one, but a
    // hand-written ledger file must not smuggle a model across providers either).
    let crew_owns_provider = crew
        .target
        .as_deref()
        .map_or(false, |target| target == provider);
    if for_primary && crew_owns_provider {
        if let Some(model) = crew.model.clone() {
            return (Some(model), ModelSource::SessionCrew);
        }
    }
    match settings
        .adapters
        .get(provider)
        .and_then(|value| value.default_model.clone())
    {
        Some(model) => (Some(model), ModelSource::AdapterDefault),
        None => (None, ModelSource::ProviderDefault),
    }
}

fn resolve_worker_target(
    request: &SpawnWorkerRequest,
    settings: &WorkerMeetingSettings,
    crew: &SessionCrew,
    permission_policy: PermissionPolicy,
    isolation: &str,
) -> Result<
    (
        String,
        WorkerTarget,
        Option<String>,
        ModelSource,
        Vec<AttemptRecord>,
    ),
    String,
> {
    if permission_policy == PermissionPolicy::Unrestricted {
        return Err("unrestricted worker permissions require an explicit future opt-in".into());
    }
    if !matches!(isolation, "auto" | "shared" | "worktree") {
        return Err(format!("unsupported worker isolation policy: {isolation}"));
    }
    let Some(primary) = primary_provider(request, crew) else {
        return Err(NO_CREW_HINT.into());
    };
    let mut attempts = Vec::new();
    for provider in provider_candidates(request, settings, crew, &primary) {
        let started_at = Utc::now();
        let Some(worker_adapter) = adapter(&provider) else {
            attempts.push(AttemptRecord {
                provider,
                started_at,
                ended_at: Some(Utc::now()),
                reason: Some("worker adapter is unknown".into()),
                meaningful_output: false,
            });
            continue;
        };
        let target = worker_adapter.target(settings);
        let rejection = if !target.available {
            Some(target.detail.clone())
        } else if isolation == "worktree" && !target.capabilities.worktree {
            Some("adapter does not support broker-managed worktree isolation".into())
        } else {
            None
        };
        if let Some(reason) = rejection {
            attempts.push(AttemptRecord {
                provider,
                started_at,
                ended_at: Some(Utc::now()),
                reason: Some(reason),
                meaningful_output: false,
            });
            continue;
        }
        let (resolved_model, model_source) =
            resolve_model(request, settings, crew, &provider, &primary);
        return Ok((provider, target, resolved_model, model_source, attempts));
    }
    let detail = attempts
        .iter()
        .filter_map(|attempt| {
            attempt
                .reason
                .as_deref()
                .map(|reason| format!("{}: {reason}", attempt.provider))
        })
        .collect::<Vec<_>>()
        .join("; ");
    // The hired agent could not start and nothing is substituted for it, so the
    // lead's next move is the same as having no crew at all: do it itself.
    Err(if detail.is_empty() {
        format!("the selected worker ({primary}) is not available: do the work yourself with your own subagents.")
    } else {
        format!("{detail}: no substitute provider is used; do the work yourself with your own subagents.")
    })
}

fn default_permission(kind: TaskKind, settings: &WorkerMeetingSettings) -> PermissionPolicy {
    let key = match kind {
        TaskKind::Research => "research",
        TaskKind::Review => "review",
        TaskKind::Testing => "testing",
        TaskKind::Implementation => "implementation",
    };
    settings
        .permissions
        .get(key)
        .copied()
        .unwrap_or(if kind.is_read_only() {
            PermissionPolicy::ReadOnly
        } else {
            PermissionPolicy::WorkspaceWrite
        })
}

fn default_role(kind: TaskKind) -> &'static str {
    match kind {
        TaskKind::Research => "Field Researcher",
        TaskKind::Review => "Code Reviewer",
        TaskKind::Testing => "QA Engineer",
        TaskKind::Implementation => "Software Engineer",
    }
}

fn timeout_for(job: &JobRecord, _settings: &WorkerMeetingSettings) -> u64 {
    job.timeout_sec.clamp(1, 86_400)
}

fn cancel_legacy(id: &str) -> Result<(), String> {
    use std::os::windows::process::CommandExt;
    let job = legacy_jobs(500)
        .into_iter()
        .find(|job| job.id == id)
        .ok_or_else(|| "legacy job was not found".to_string())?;
    let pid = job.pid.ok_or_else(|| "legacy job has no pid".to_string())?;
    const CREATE_NO_WINDOW: u32 = 0x08000000;
    let output = std::process::Command::new("tasklist")
        .args(["/FO", "CSV", "/NH", "/FI", &format!("PID eq {pid}")])
        .creation_flags(CREATE_NO_WINDOW)
        .output()
        .map_err(|e| e.to_string())?;
    let text = String::from_utf8_lossy(&output.stdout).to_ascii_lowercase();
    if !text.contains("grok.exe") {
        return Err("legacy pid is no longer grok.exe".into());
    }
    let status = std::process::Command::new("taskkill")
        .args(["/PID", &pid.to_string(), "/T", "/F"])
        .creation_flags(CREATE_NO_WINDOW)
        .status()
        .map_err(|e| e.to_string())?;
    if status.success() {
        Ok(())
    } else {
        Err("taskkill failed".into())
    }
}

#[cfg(test)]
mod crew_tests {
    use super::*;

    fn request(provider: Option<&str>, model: Option<&str>) -> SpawnWorkerRequest {
        SpawnWorkerRequest {
            meeting_id: None,
            parent_job_id: None,
            session_id: None,
            label: "l".into(),
            role: String::new(),
            task: "t".into(),
            task_kind: TaskKind::Implementation,
            cwd: None,
            provider: provider.map(str::to_string),
            model: model.map(str::to_string),
            timeout_sec: None,
            permission_policy: None,
            isolation: None,
            orchestrator: OrchestratorIdentity::default(),
            retry_of_job_id: None,
            reassigned_from_job_id: None,
            resumes_job_id: None,
        }
    }

    fn crew(target: Option<&str>, model: Option<&str>) -> SessionCrew {
        SessionCrew {
            target: target.map(str::to_string),
            model: model.map(str::to_string),
        }
    }

    #[test]
    fn provider_precedence_is_request_then_crew_and_nothing_else() {
        // Request wins outright.
        assert_eq!(
            primary_provider(&request(Some("codex"), None), &crew(Some("claude"), None)).as_deref(),
            Some("codex")
        );
        // The tab's crew decides when the request names nobody.
        assert_eq!(
            primary_provider(&request(None, None), &crew(Some("claude"), None)).as_deref(),
            Some("claude")
        );
        // No crew = no worker. There is no global default to fall through to:
        // the lead does the work itself, as it did before workers existed.
        assert_eq!(
            primary_provider(&request(None, None), &SessionCrew::default()),
            None
        );
    }

    // A tab that hired nobody must be refused with an instruction the lead can
    // act on, NOT quietly staffed with some configured default provider.
    #[test]
    fn no_crew_is_refused_and_tells_the_lead_to_do_it_itself() {
        let settings = WorkerMeetingSettings::default();
        let error = resolve_worker_target(
            &request(None, None),
            &settings,
            &SessionCrew::default(),
            PermissionPolicy::ReadOnly,
            "auto",
        )
        .expect_err("a session with no crew must not resolve a worker");
        assert_eq!(error, NO_CREW_HINT);
        assert!(error.contains("do the work yourself"));
    }

    // Nothing is substituted for the agent the user actually picked.
    #[test]
    fn fallback_ladder_is_empty_by_default() {
        let settings = WorkerMeetingSettings::default();
        assert!(settings.fallbacks.is_empty());
        assert_eq!(
            provider_candidates(&request(None, None), &settings, &crew(Some("grok"), None), "grok"),
            vec!["grok".to_string()]
        );
    }

    #[test]
    fn crew_model_applies_to_its_own_target() {
        let settings = WorkerMeetingSettings::default();
        let picked = crew(Some("claude"), Some("opus-4-8"));
        let (model, source) = resolve_model(&request(None, None), &settings, &picked, "claude", "claude");
        assert_eq!(model.as_deref(), Some("opus-4-8"));
        assert_eq!(source, ModelSource::SessionCrew);
    }

    #[test]
    fn explicit_request_model_outranks_the_crew() {
        let settings = WorkerMeetingSettings::default();
        let picked = crew(Some("grok"), Some("grok-4.5"));
        let (model, source) = resolve_model(&request(None, Some("grok-3")), &settings, &picked, "grok", "grok");
        assert_eq!(model.as_deref(), Some("grok-3"));
        assert_eq!(source, ModelSource::Job);
    }

    // The bug this guard exists for: a grok crew must never hand "grok-4.5" to
    // codex, which rejects unknown model ids outright.
    #[test]
    fn crew_model_never_reaches_another_provider() {
        let settings = WorkerMeetingSettings::default();
        let picked = crew(Some("grok"), Some("grok-4.5"));

        // Request deliberately names a different provider.
        let (model, source) = resolve_model(&request(Some("codex"), None), &settings, &picked, "codex", "codex");
        assert_eq!(model, None);
        assert_eq!(source, ModelSource::ProviderDefault);

        // Resolution fell back past the crew's target to a second candidate.
        let (model, source) = resolve_model(&request(None, None), &settings, &picked, "claude", "grok");
        assert_eq!(model, None);
        assert_eq!(source, ModelSource::ProviderDefault);
    }

    // A hand-written sessions/<id>.json carrying a model with no target must not
    // smuggle that model onto whatever provider the request happens to name —
    // set_session_crew refuses to store the shape, and resolve_model refuses to
    // honour it if it reaches disk anyway.
    #[test]
    fn a_crew_model_without_a_target_never_applies() {
        let settings = WorkerMeetingSettings::default();
        let floating = crew(None, Some("grok-4.5"));
        let (model, source) =
            resolve_model(&request(Some("codex"), None), &settings, &floating, "codex", "codex");
        assert_eq!(model, None);
        assert_eq!(source, ModelSource::ProviderDefault);
    }

    #[test]
    fn adapter_default_still_applies_without_a_crew() {
        let settings = WorkerMeetingSettings::default();
        let (model, source) = resolve_model(&request(None, None), &settings, &SessionCrew::default(), "grok", "grok");
        assert_eq!(model.as_deref(), Some("grok-4.5"));
        assert_eq!(source, ModelSource::AdapterDefault);

        // No default anywhere: no model flag at all, the CLI chooses.
        let (model, source) = resolve_model(&request(None, None), &settings, &SessionCrew::default(), "codex", "codex");
        assert_eq!(model, None);
        assert_eq!(source, ModelSource::ProviderDefault);
    }

    #[test]
    fn a_crew_target_without_a_model_uses_that_providers_default() {
        let settings = WorkerMeetingSettings::default();
        let picked = crew(Some("grok"), None);
        assert_eq!(primary_provider(&request(None, None), &picked).as_deref(), Some("grok"));
        let (model, source) = resolve_model(&request(None, None), &settings, &picked, "grok", "grok");
        assert_eq!(model.as_deref(), Some("grok-4.5"));
        assert_eq!(source, ModelSource::AdapterDefault);
    }
}
