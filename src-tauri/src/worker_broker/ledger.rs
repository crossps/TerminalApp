use std::collections::HashSet;
use std::fs::{File, OpenOptions};
use std::io::Write;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};

use chrono::{DateTime, Utc};
use fs2::FileExt;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use uuid::Uuid;

use super::model::{
    JobArtifacts, JobRecord, JobStatus, MeetingRecord, ModelSource, OrchestratorIdentity,
    PermissionPolicy, SessionCrewRecord, SessionMetadata, TaskKind, WorkerCapabilities,
    WorkerMeetingSettings, SCHEMA_VERSION,
};

static FILE_SEQUENCE: AtomicU64 = AtomicU64::new(0);

#[derive(Debug, Clone)]
pub struct BrokerPaths {
    pub root: PathBuf,
    pub meetings: PathBuf,
    pub jobs: PathBuf,
    pub sessions: PathBuf,
    pub transactions: PathBuf,
    pub locks: PathBuf,
}

impl BrokerPaths {
    pub fn discover() -> Result<Self, String> {
        let root = if let Some(value) = std::env::var_os("TERMINALAPP_WORKER_ROOT") {
            PathBuf::from(value)
        } else {
            let local = std::env::var_os("LOCALAPPDATA")
                .ok_or_else(|| "LOCALAPPDATA is unavailable".to_string())?;
            PathBuf::from(local)
                .join("com.user.terminal-app")
                .join("worker-broker")
        };
        Self::new(root)
    }

    pub fn new(root: PathBuf) -> Result<Self, String> {
        let paths = Self {
            meetings: root.join("meetings"),
            jobs: root.join("jobs"),
            sessions: root.join("sessions"),
            transactions: root.join("transactions"),
            locks: root.join("locks"),
            root,
        };
        std::fs::create_dir_all(&paths.meetings).map_err(|e| e.to_string())?;
        std::fs::create_dir_all(&paths.jobs).map_err(|e| e.to_string())?;
        std::fs::create_dir_all(&paths.sessions).map_err(|e| e.to_string())?;
        std::fs::create_dir_all(&paths.transactions).map_err(|e| e.to_string())?;
        std::fs::create_dir_all(&paths.locks).map_err(|e| e.to_string())?;
        Ok(paths)
    }

    pub fn job_dir(&self, id: &str) -> Result<PathBuf, String> {
        validate_id(id)?;
        Ok(self.jobs.join(id))
    }

    pub fn meeting_dir(&self, id: &str) -> Result<PathBuf, String> {
        validate_id(id)?;
        Ok(self.meetings.join(id))
    }

    pub fn batch_path(&self, id: &str) -> Result<PathBuf, String> {
        validate_id(id)?;
        Ok(self.transactions.join(format!("{id}.json")))
    }

    pub fn session_path(&self, id: &str) -> Result<PathBuf, String> {
        validate_id(id)?;
        Ok(self.sessions.join(format!("{id}.json")))
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct BatchJournal {
    pub id: String,
    pub committed: bool,
    pub job_ids: Vec<String>,
    pub created_meeting_id: Option<String>,
    pub parent_meeting_id: Option<String>,
    pub touched_meeting_ids: Vec<String>,
}

pub fn new_id(prefix: &str) -> String {
    format!("{prefix}_{}", Uuid::now_v7().simple())
}

pub fn validate_id(id: &str) -> Result<(), String> {
    if id.is_empty() || id.len() > 96 {
        return Err("id must contain 1-96 characters".into());
    }
    if !id
        .bytes()
        .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'_' | b'-'))
    {
        return Err("id contains unsupported characters".into());
    }
    Ok(())
}

fn unique_sibling_path(path: &Path, extension: &str) -> Result<PathBuf, String> {
    let parent = path
        .parent()
        .ok_or_else(|| format!("path has no parent: {}", path.display()))?;
    let file_name = path
        .file_name()
        .and_then(|value| value.to_str())
        .ok_or_else(|| format!("invalid path: {}", path.display()))?;
    for _ in 0..100 {
        let sequence = FILE_SEQUENCE.fetch_add(1, Ordering::Relaxed);
        let candidate = parent.join(format!(
            ".{file_name}.tmp-{}-{sequence}.{extension}",
            std::process::id()
        ));
        if !candidate.exists() {
            return Ok(candidate);
        }
    }
    Err(format!(
        "could not allocate temporary file for {}",
        path.display()
    ))
}

fn atomic_replace(source: &Path, destination: &Path) -> Result<(), String> {
    use std::os::windows::ffi::OsStrExt;
    use windows_sys::Win32::Storage::FileSystem::{
        MoveFileExW, MOVEFILE_REPLACE_EXISTING, MOVEFILE_WRITE_THROUGH,
    };
    let source_wide: Vec<u16> = source.as_os_str().encode_wide().chain(Some(0)).collect();
    let destination_wide: Vec<u16> = destination
        .as_os_str()
        .encode_wide()
        .chain(Some(0))
        .collect();
    let moved = unsafe {
        MoveFileExW(
            source_wide.as_ptr(),
            destination_wide.as_ptr(),
            MOVEFILE_REPLACE_EXISTING | MOVEFILE_WRITE_THROUGH,
        )
    };
    if moved == 0 {
        return Err(format!(
            "could not replace {}: {}",
            destination.display(),
            std::io::Error::last_os_error()
        ));
    }
    Ok(())
}

pub fn atomic_write(path: &Path, content: &[u8]) -> Result<(), String> {
    let parent = path
        .parent()
        .ok_or_else(|| format!("path has no parent: {}", path.display()))?;
    std::fs::create_dir_all(parent).map_err(|e| e.to_string())?;
    let temporary = unique_sibling_path(path, "tmp")?;
    let mut file = OpenOptions::new()
        .write(true)
        .create_new(true)
        .open(&temporary)
        .map_err(|e| format!("could not create {}: {e}", temporary.display()))?;
    if let Err(error) = file.write_all(content).and_then(|()| file.sync_all()) {
        drop(file);
        let _ = std::fs::remove_file(&temporary);
        return Err(format!("could not write {}: {error}", path.display()));
    }
    drop(file);
    if let Err(error) = atomic_replace(&temporary, path) {
        let _ = std::fs::remove_file(&temporary);
        return Err(error);
    }
    Ok(())
}

pub fn atomic_write_json<T: Serialize>(path: &Path, value: &T) -> Result<(), String> {
    let content = serde_json::to_vec_pretty(value).map_err(|e| e.to_string())?;
    atomic_write(path, &content)
}

pub struct Ledger {
    pub paths: BrokerPaths,
    lock: parking_lot::Mutex<File>,
}

impl Ledger {
    pub fn open(paths: BrokerPaths) -> Result<Self, String> {
        let lock_path = paths.locks.join("ledger.lock");
        let lock = OpenOptions::new()
            .create(true)
            .read(true)
            .write(true)
            .truncate(false)
            .open(&lock_path)
            .map_err(|e| format!("could not open {}: {e}", lock_path.display()))?;
        Ok(Self {
            paths,
            lock: parking_lot::Mutex::new(lock),
        })
    }

    fn locked<T>(&self, operation: impl FnOnce() -> Result<T, String>) -> Result<T, String> {
        let lock = self.lock.lock();
        lock.lock_exclusive().map_err(|e| e.to_string())?;
        let result = operation();
        let _ = FileExt::unlock(&*lock);
        result
    }

    pub fn write_job(&self, job: &JobRecord, event: Option<Value>) -> Result<(), String> {
        self.locked(|| {
            let dir = self.paths.job_dir(&job.id)?;
            std::fs::create_dir_all(&dir).map_err(|e| e.to_string())?;
            atomic_write_json(&dir.join("job.json"), job)?;
            if let Some(event) = event {
                let _ = append_event(&dir.join("events.jsonl"), event);
            }
            Ok(())
        })
    }

    fn read_job_unlocked(&self, id: &str) -> Result<JobRecord, String> {
        let path = self.paths.job_dir(id)?.join("job.json");
        let content =
            std::fs::read(&path).map_err(|e| format!("could not read {}: {e}", path.display()))?;
        serde_json::from_slice(&content).map_err(|e| format!("invalid {}: {e}", path.display()))
    }

    pub fn read_job(&self, id: &str) -> Result<JobRecord, String> {
        self.read_job_unlocked(id)
    }

    pub fn update_job(
        &self,
        id: &str,
        event: Option<Value>,
        update: impl FnOnce(&mut JobRecord) -> Result<(), String>,
    ) -> Result<JobRecord, String> {
        self.locked(|| {
            let mut job = self.read_job_unlocked(id)?;
            update(&mut job)?;
            let dir = self.paths.job_dir(id)?;
            atomic_write_json(&dir.join("job.json"), &job)?;
            if let Some(event) = event {
                let _ = append_event(&dir.join("events.jsonl"), event);
            }
            Ok(job)
        })
    }

    pub fn list_jobs(&self) -> Result<Vec<JobRecord>, String> {
        let mut jobs = Vec::new();
        for entry in std::fs::read_dir(&self.paths.jobs)
            .map_err(|e| e.to_string())?
            .flatten()
        {
            if !entry.path().is_dir() {
                continue;
            }
            let Some(id) = entry.file_name().to_str().map(str::to_string) else {
                continue;
            };
            if let Ok(job) = self.read_job(&id) {
                jobs.push(job);
            }
        }
        jobs.sort_by(|a, b| b.created_at.cmp(&a.created_at));
        Ok(jobs)
    }

    pub fn write_meeting(
        &self,
        meeting: &MeetingRecord,
        event: Option<Value>,
    ) -> Result<(), String> {
        self.locked(|| {
            let dir = self.paths.meeting_dir(&meeting.id)?;
            std::fs::create_dir_all(&dir).map_err(|e| e.to_string())?;
            atomic_write_json(&dir.join("meeting.json"), meeting)?;
            if let Some(event) = event {
                let _ = append_event(&dir.join("events.jsonl"), event);
            }
            Ok(())
        })
    }

    fn read_meeting_unlocked(&self, id: &str) -> Result<MeetingRecord, String> {
        let path = self.paths.meeting_dir(id)?.join("meeting.json");
        let content =
            std::fs::read(&path).map_err(|e| format!("could not read {}: {e}", path.display()))?;
        serde_json::from_slice(&content).map_err(|e| format!("invalid {}: {e}", path.display()))
    }

    pub fn read_meeting(&self, id: &str) -> Result<MeetingRecord, String> {
        self.read_meeting_unlocked(id)
    }

    pub fn update_meeting(
        &self,
        id: &str,
        event: Option<Value>,
        update: impl FnOnce(&mut MeetingRecord) -> Result<(), String>,
    ) -> Result<MeetingRecord, String> {
        self.locked(|| {
            let mut meeting = self.read_meeting_unlocked(id)?;
            update(&mut meeting)?;
            let dir = self.paths.meeting_dir(id)?;
            atomic_write_json(&dir.join("meeting.json"), &meeting)?;
            if let Some(event) = event {
                let _ = append_event(&dir.join("events.jsonl"), event);
            }
            Ok(meeting)
        })
    }

    pub fn list_meetings(&self) -> Result<Vec<MeetingRecord>, String> {
        let mut meetings = Vec::new();
        for entry in std::fs::read_dir(&self.paths.meetings)
            .map_err(|e| e.to_string())?
            .flatten()
        {
            if !entry.path().is_dir() {
                continue;
            }
            let Some(id) = entry.file_name().to_str().map(str::to_string) else {
                continue;
            };
            if let Ok(meeting) = self.read_meeting(&id) {
                meetings.push(meeting);
            }
        }
        meetings.sort_by(|a, b| b.updated_at.cmp(&a.updated_at));
        Ok(meetings)
    }

    /// A tab's crew survives a broker restart on purpose — unlike delegation
    /// tokens, which are deliberately in-memory. The broker is started on demand
    /// and can be recycled underneath a tile that will outlive it by hours; a
    /// memory-only crew would silently degrade to the global default mid-session.
    pub fn write_session_crew(&self, record: &SessionCrewRecord) -> Result<(), String> {
        self.locked(|| {
            let path = self.paths.session_path(&record.session_id)?;
            atomic_write_json(&path, record)
        })
    }

    /// `Ok(None)` = this tab never set a crew (or is not a tile at all), which is
    /// a normal state meaning "fall through to the configured defaults" — not an
    /// error. A corrupt file reads the same way rather than failing the spawn.
    pub fn read_session_crew(&self, id: &str) -> Result<Option<SessionCrewRecord>, String> {
        let path = self.paths.session_path(id)?;
        let Ok(content) = std::fs::read(&path) else {
            return Ok(None);
        };
        Ok(serde_json::from_slice(&content).ok())
    }

    pub fn clear_session_crew(&self, id: &str) -> Result<bool, String> {
        self.locked(|| {
            let path = self.paths.session_path(id)?;
            if !path.exists() {
                return Ok(false);
            }
            std::fs::remove_file(&path)
                .map_err(|e| format!("could not remove {}: {e}", path.display()))?;
            Ok(true)
        })
    }

    pub fn write_batch_journal(&self, journal: &BatchJournal) -> Result<(), String> {
        self.locked(|| {
            let path = self.paths.batch_path(&journal.id)?;
            atomic_write_json(&path, journal)
        })
    }

    pub fn remove_batch_journal(&self, id: &str) -> Result<(), String> {
        self.locked(|| {
            let path = self.paths.batch_path(id)?;
            if path.exists() {
                std::fs::remove_file(&path)
                    .map_err(|e| format!("could not remove {}: {e}", path.display()))?;
            }
            Ok(())
        })
    }

    fn rollback_batch_unlocked(&self, journal: &BatchJournal) -> Result<(), String> {
        let job_ids: HashSet<&str> = journal.job_ids.iter().map(String::as_str).collect();
        for meeting_id in &journal.touched_meeting_ids {
            let path = self.paths.meeting_dir(meeting_id)?.join("meeting.json");
            if !path.exists() {
                continue;
            }
            let mut meeting = self.read_meeting_unlocked(meeting_id)?;
            meeting
                .job_ids
                .retain(|job_id| !job_ids.contains(job_id.as_str()));
            meeting.updated_at = Utc::now();
            atomic_write_json(&path, &meeting)?;
        }
        if let Some(meeting_id) = journal.created_meeting_id.as_deref() {
            if let Some(parent_id) = journal.parent_meeting_id.as_deref() {
                let path = self.paths.meeting_dir(parent_id)?.join("meeting.json");
                if path.exists() {
                    let mut parent = self.read_meeting_unlocked(parent_id)?;
                    parent
                        .child_meeting_ids
                        .retain(|child_id| child_id != meeting_id);
                    parent.updated_at = Utc::now();
                    atomic_write_json(&path, &parent)?;
                }
            }
            let path = self.paths.meeting_dir(meeting_id)?;
            if path.exists() {
                std::fs::remove_dir_all(&path)
                    .map_err(|e| format!("could not remove {}: {e}", path.display()))?;
            }
        }
        for job_id in &journal.job_ids {
            let path = self.paths.job_dir(job_id)?;
            if path.exists() {
                std::fs::remove_dir_all(&path)
                    .map_err(|e| format!("could not remove {}: {e}", path.display()))?;
            }
        }
        let path = self.paths.batch_path(&journal.id)?;
        if path.exists() {
            std::fs::remove_file(&path)
                .map_err(|e| format!("could not remove {}: {e}", path.display()))?;
        }
        Ok(())
    }

    pub fn rollback_batch(&self, journal: &BatchJournal) -> Result<(), String> {
        self.locked(|| self.rollback_batch_unlocked(journal))
    }

    pub fn recover_batches(&self) -> Result<(), String> {
        self.locked(|| {
            let mut paths = Vec::new();
            for entry in std::fs::read_dir(&self.paths.transactions)
                .map_err(|e| e.to_string())?
                .flatten()
            {
                if entry.path().extension().and_then(|value| value.to_str()) == Some("json") {
                    paths.push(entry.path());
                }
            }
            paths.sort();
            for path in paths {
                let content = std::fs::read(&path)
                    .map_err(|e| format!("could not read {}: {e}", path.display()))?;
                let journal: BatchJournal = serde_json::from_slice(&content)
                    .map_err(|e| format!("invalid {}: {e}", path.display()))?;
                if journal.committed {
                    std::fs::remove_file(&path)
                        .map_err(|e| format!("could not remove {}: {e}", path.display()))?;
                } else {
                    self.rollback_batch_unlocked(&journal)?;
                }
            }
            Ok(())
        })
    }

    pub fn recover_jobs(&self) -> Result<Vec<String>, String> {
        let mut queued = Vec::new();
        for mut job in self.list_jobs()? {
            if job.status == JobStatus::Queued {
                queued.push(job.id.clone());
                continue;
            }
            if matches!(
                job.status,
                JobStatus::Starting | JobStatus::Running | JobStatus::CancelRequested
            ) {
                job.status = JobStatus::Orphaned;
                job.ended_at = Some(Utc::now());
                job.error = Some(super::model::JobError {
                    kind: "broker_restarted".into(),
                    message: "The worker broker restarted before this job completed.".into(),
                    retryable: true,
                });
                self.write_job(
                    &job,
                    Some(json!({"at": Utc::now(), "event": "orphaned_on_recovery"})),
                )?;
            }
        }
        queued.sort();
        Ok(queued)
    }
}

fn append_event(path: &Path, event: Value) -> Result<(), String> {
    let mut file = OpenOptions::new()
        .create(true)
        .append(true)
        .open(path)
        .map_err(|e| format!("could not open {}: {e}", path.display()))?;
    serde_json::to_writer(&mut file, &event).map_err(|e| e.to_string())?;
    file.write_all(b"\n").map_err(|e| e.to_string())?;
    file.flush().map_err(|e| e.to_string())?;
    Ok(())
}

pub fn artifact_paths(paths: &BrokerPaths, id: &str) -> Result<JobArtifacts, String> {
    let dir = paths.job_dir(id)?;
    let display = |name: &str| dir.join(name).to_string_lossy().into_owned();
    Ok(JobArtifacts {
        request: display("request.json"),
        prompt: display("prompt.txt"),
        stdin: display("stdin.empty"),
        stdout: display("stdout.jsonl"),
        stderr: display("stderr.log"),
        report: display("report.md"),
        events: display("events.jsonl"),
    })
}

pub fn load_settings() -> WorkerMeetingSettings {
    let config_path = std::env::var_os("TERMINALAPP_CONFIG_PATH")
        .map(PathBuf::from)
        .or_else(|| {
            std::env::var_os("APPDATA").map(|root| {
                PathBuf::from(root)
                    .join("com.user.terminal-app")
                    .join("config.json")
            })
        });
    let mut settings = config_path
        .and_then(|path| std::fs::read(path).ok())
        .and_then(|content| serde_json::from_slice::<Value>(&content).ok())
        .and_then(|value| value.get("workerMeeting").cloned())
        .and_then(|branch| serde_json::from_value::<WorkerMeetingSettings>(branch).ok())
        .unwrap_or_default();
    settings.max_concurrency = settings.max_concurrency.clamp(1, 64);
    settings.defaults.max_parallel = settings
        .defaults
        .max_parallel
        .clamp(1, settings.max_concurrency);
    settings.defaults.timeout_sec = settings.defaults.timeout_sec.clamp(1, 86_400);
    settings.max_depth = settings.max_depth.min(16);
    settings
}

pub fn legacy_jobs(limit: usize) -> Vec<JobRecord> {
    let Some(home) = std::env::var_os("USERPROFILE") else {
        return Vec::new();
    };
    let dir = PathBuf::from(home).join(".grok-workers").join("jobs");
    let Ok(entries) = std::fs::read_dir(&dir) else {
        return Vec::new();
    };
    let mut paths: Vec<PathBuf> = entries
        .flatten()
        .map(|entry| entry.path())
        .filter(|path| path.extension().and_then(|value| value.to_str()) == Some("json"))
        .collect();
    paths.sort();
    paths.reverse();
    paths
        .into_iter()
        .take(limit)
        .filter_map(|path| project_legacy_job(&dir, &path).ok())
        .collect()
}

fn parse_time(value: Option<&Value>) -> Option<DateTime<Utc>> {
    value
        .and_then(Value::as_str)
        .and_then(|text| DateTime::parse_from_rfc3339(text).ok())
        .map(|value| value.with_timezone(&Utc))
}

fn project_legacy_job(dir: &Path, path: &Path) -> Result<JobRecord, String> {
    let value: Value = serde_json::from_slice(&std::fs::read(path).map_err(|e| e.to_string())?)
        .map_err(|e| e.to_string())?;
    let stem = path
        .file_stem()
        .and_then(|value| value.to_str())
        .ok_or_else(|| "invalid legacy job file".to_string())?;
    let raw_status = value.get("status").and_then(Value::as_str).unwrap_or("");
    let status = match raw_status {
        "running" => JobStatus::Running,
        "done" => JobStatus::Succeeded,
        "failed" => JobStatus::Failed,
        "timeout" => JobStatus::TimedOut,
        "cancelled" => JobStatus::Cancelled,
        _ => JobStatus::Orphaned,
    };
    let started_at = parse_time(value.get("startedAt")).unwrap_or_else(Utc::now);
    let ended_at = parse_time(value.get("endedAt"));
    let report_path = dir.join(format!("{stem}.report.txt"));
    let out_path = dir.join(format!("{stem}.out.txt"));
    let err_path = dir.join(format!("{stem}.err.txt"));
    let model = value
        .get("model")
        .and_then(Value::as_str)
        .filter(|model| !model.is_empty() && *model != "default")
        .map(str::to_string);
    Ok(JobRecord {
        schema_version: SCHEMA_VERSION,
        id: format!("legacy-grok:{stem}"),
        source: "legacy-grok".into(),
        meeting_id: None,
        root_meeting_id: None,
        parent_job_id: None,
        created_by_job_id: None,
        depth: 1,
        retry_of_job_id: None,
        reassigned_from_job_id: None,
        resumes_job_id: None,
        label: value
            .get("label")
            .and_then(Value::as_str)
            .unwrap_or("")
            .to_string(),
        role: String::new(),
        task: String::new(),
        task_kind: TaskKind::Implementation,
        cwd: value
            .get("cwd")
            .and_then(Value::as_str)
            .unwrap_or("")
            .to_string(),
        orchestrator: OrchestratorIdentity::default(),
        origin_session_id: None, // legacy .grok-workers rows predate tab crews
        provider: "grok".into(),
        adapter_id: "grok".into(),
        profile_key: "grok".into(),
        executable: Some("grok.exe".into()),
        executable_version: None,
        requested_model: model.clone(),
        resolved_model: model,
        model_source: ModelSource::ProviderDefault,
        capabilities: WorkerCapabilities {
            headless: true,
            cancel: true,
            resume: true,
            followup: true,
            model_selection: true,
            structured_output: false,
            prompt_file: true,
            ..WorkerCapabilities::default()
        },
        permission_policy: PermissionPolicy::WorkspaceWrite,
        isolation: "legacy".into(),
        timeout_sec: 0,
        actual_cwd: value
            .get("cwd")
            .and_then(Value::as_str)
            .unwrap_or("")
            .to_string(),
        fallback_attempts: Vec::new(),
        session: SessionMetadata {
            id: value
                .get("sessionId")
                .and_then(Value::as_str)
                .map(str::to_string),
            resumable: value.get("sessionId").and_then(Value::as_str).is_some(),
            resumed: value
                .get("resumed")
                .and_then(Value::as_bool)
                .unwrap_or(false),
        },
        artifacts: JobArtifacts {
            request: path.to_string_lossy().into_owned(),
            prompt: value
                .get("promptFile")
                .and_then(Value::as_str)
                .unwrap_or("")
                .to_string(),
            stdin: String::new(),
            stdout: out_path.to_string_lossy().into_owned(),
            stderr: err_path.to_string_lossy().into_owned(),
            report: report_path.to_string_lossy().into_owned(),
            events: String::new(),
        },
        status,
        pid: value
            .get("pid")
            .and_then(Value::as_u64)
            .map(|pid| pid as u32),
        created_at: started_at,
        started_at: Some(started_at),
        ended_at,
        duration_sec: value.get("durationSec").and_then(Value::as_f64),
        exit_code: value
            .get("exitCode")
            .and_then(Value::as_i64)
            .map(|code| code as i32),
        report_present: report_path.is_file(),
        error: None,
        cancel_reason: None,
    })
}

pub fn read_legacy_report(id: &str) -> Result<String, String> {
    let stem = id
        .strip_prefix("legacy-grok:")
        .ok_or_else(|| "not a legacy Grok id".to_string())?;
    if stem.is_empty()
        || !stem
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'_' | b'-'))
    {
        return Err("invalid legacy id".into());
    }
    let home =
        std::env::var_os("USERPROFILE").ok_or_else(|| "USERPROFILE unavailable".to_string())?;
    let dir = PathBuf::from(home).join(".grok-workers").join("jobs");
    let report = dir.join(format!("{stem}.report.txt"));
    if report.is_file() {
        return std::fs::read_to_string(report).map_err(|e| e.to_string());
    }
    let output = dir.join(format!("{stem}.out.txt"));
    let text = std::fs::read_to_string(output).unwrap_or_default();
    let count = text.chars().count();
    Ok(if count > 5000 {
        text.chars().skip(count - 5000).collect()
    } else {
        text
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn ids_reject_traversal() {
        assert!(validate_id("job_abc-123").is_ok());
        assert!(validate_id("../job").is_err());
        assert!(validate_id("legacy:grok").is_err());
    }

    #[test]
    fn atomic_job_round_trip() {
        let root = std::env::temp_dir().join(new_id("ledger_test"));
        let paths = BrokerPaths::new(root.clone()).unwrap();
        let ledger = Ledger::open(paths.clone()).unwrap();
        let id = new_id("job");
        let artifacts = artifact_paths(&paths, &id).unwrap();
        let now = Utc::now();
        let job = JobRecord {
            schema_version: SCHEMA_VERSION,
            id: id.clone(),
            source: "native".into(),
            meeting_id: None,
            root_meeting_id: None,
            parent_job_id: None,
            created_by_job_id: None,
            depth: 1,
            retry_of_job_id: None,
            reassigned_from_job_id: None,
            resumes_job_id: None,
            label: "test".into(),
            role: "QA".into(),
            task: "test".into(),
            task_kind: TaskKind::Testing,
            cwd: root.to_string_lossy().into_owned(),
            orchestrator: OrchestratorIdentity::default(),
            origin_session_id: None,
            provider: "fake".into(),
            adapter_id: "fake".into(),
            profile_key: "fake".into(),
            executable: None,
            executable_version: None,
            requested_model: None,
            resolved_model: None,
            model_source: ModelSource::ProviderDefault,
            capabilities: WorkerCapabilities::default(),
            permission_policy: PermissionPolicy::WorkspaceWrite,
            isolation: "shared".into(),
            timeout_sec: 60,
            actual_cwd: root.to_string_lossy().into_owned(),
            fallback_attempts: Vec::new(),
            session: SessionMetadata {
                id: None,
                resumable: false,
                resumed: false,
            },
            artifacts,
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
        ledger
            .write_job(&job, Some(json!({"event":"created"})))
            .unwrap();
        assert_eq!(ledger.read_job(&id).unwrap().label, "test");
        let _ = std::fs::remove_dir_all(root);
    }
}
