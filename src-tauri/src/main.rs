#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

use std::collections::{BTreeMap, HashMap, HashSet};
use std::io::{Read, Write};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};

use parking_lot::Mutex;
use portable_pty::{CommandBuilder, MasterPty, NativePtySystem, PtySize, PtySystem};
use tauri::{Emitter, Manager, State};

struct PtyHandle {
    master: Box<dyn MasterPty + Send>,
    child_killer: Box<dyn portable_pty::ChildKiller + Send + Sync>,
    writer: Box<dyn Write + Send>,
}

struct AppState {
    ptys: Mutex<HashMap<u32, PtyHandle>>,
}

const DEFAULT_CONFIG: &str = include_str!("../../config.default.json");
static CONFIG_FILE_SEQUENCE: AtomicU64 = AtomicU64::new(0);

#[tauri::command]
fn get_profile() -> String {
    let args: Vec<String> = std::env::args().collect();
    for arg in &args {
        if let Some(p) = arg.strip_prefix("--profile=") {
            return p.to_string();
        }
    }
    if let Ok(exe) = std::env::current_exe() {
        if let Some(stem) = exe.file_stem().and_then(|s| s.to_str()) {
            let lower = stem.to_lowercase();
            if lower.contains("claude") {
                return "claude".to_string();
            }
            if lower.contains("codex") {
                return "codex".to_string();
            }
            if lower.contains("grok") {
                return "grok".to_string();
            }
            if lower.contains("opencode") {
                return "opencode".to_string();
            }
        }
    }
    "default".to_string()
}

fn user_config_path(app: &tauri::AppHandle) -> Result<std::path::PathBuf, String> {
    let user_dir = app.path().app_config_dir().map_err(|e| e.to_string())?;
    std::fs::create_dir_all(&user_dir).map_err(|e| e.to_string())?;
    Ok(user_dir.join("config.json"))
}

fn embedded_default_config() -> Result<serde_json::Value, String> {
    let config: serde_json::Value = serde_json::from_str(DEFAULT_CONFIG)
        .map_err(|e| format!("embedded default config is invalid: {e}"))?;
    if !config.is_object() {
        return Err("embedded default config root must be a JSON object".to_string());
    }
    Ok(config)
}

fn config_lock_path(config_path: &Path) -> Result<PathBuf, String> {
    let file_name = config_path
        .file_name()
        .and_then(|name| name.to_str())
        .ok_or_else(|| format!("invalid config path: {}", config_path.display()))?;
    Ok(config_path.with_file_name(format!("{file_name}.lock")))
}

// All branded launchers share one config.json. Hold a kernel-backed exclusive
// lock across the complete read/merge/replace transaction so two processes can
// never overwrite one another's patches.
fn with_config_lock<T>(
    config_path: &Path,
    operation: impl FnOnce() -> Result<T, String>,
) -> Result<T, String> {
    let lock_path = config_lock_path(config_path)?;
    let lock_file = std::fs::OpenOptions::new()
        .create(true)
        .read(true)
        .write(true)
        .truncate(false)
        .open(&lock_path)
        .map_err(|e| format!("could not open config lock {}: {e}", lock_path.display()))?;
    fs2::FileExt::lock_exclusive(&lock_file)
        .map_err(|e| format!("could not lock config {}: {e}", config_path.display()))?;
    let result = operation();
    drop(lock_file); // Releasing the handle releases the cross-process lock.
    result
}

fn unique_sibling_path(path: &Path, kind: &str, extension: &str) -> Result<PathBuf, String> {
    let parent = path
        .parent()
        .ok_or_else(|| format!("config path has no parent: {}", path.display()))?;
    let file_name = path
        .file_name()
        .and_then(|name| name.to_str())
        .ok_or_else(|| format!("invalid config path: {}", path.display()))?;
    for _ in 0..100 {
        let sequence = CONFIG_FILE_SEQUENCE.fetch_add(1, Ordering::Relaxed);
        let candidate = parent.join(format!(
            ".{file_name}.{kind}-{}-{sequence}.{extension}",
            std::process::id()
        ));
        if !candidate.exists() {
            return Ok(candidate);
        }
    }
    Err(format!(
        "could not allocate a temporary file beside {}",
        path.display()
    ))
}

fn create_synced_file(path: &Path, content: &[u8]) -> Result<(), String> {
    let mut file = std::fs::OpenOptions::new()
        .write(true)
        .create_new(true)
        .open(path)
        .map_err(|e| format!("could not create {}: {e}", path.display()))?;
    if let Err(e) = file.write_all(content).and_then(|()| file.sync_all()) {
        drop(file);
        let _ = std::fs::remove_file(path);
        return Err(format!("could not write {}: {e}", path.display()));
    }
    Ok(())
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
    // The temporary file is always in the destination directory, making this a
    // same-volume atomic rename. WRITE_THROUGH asks Windows not to acknowledge
    // the replacement before the move is flushed to disk.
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

fn atomic_write(path: &Path, content: &[u8]) -> Result<(), String> {
    let temporary = unique_sibling_path(path, "tmp", "json")?;
    create_synced_file(&temporary, content)?;
    if let Err(e) = atomic_replace(&temporary, path) {
        let _ = std::fs::remove_file(&temporary);
        return Err(e);
    }
    Ok(())
}

fn atomic_write_json(path: &Path, value: &serde_json::Value) -> Result<(), String> {
    let pretty = serde_json::to_vec_pretty(value).map_err(|e| e.to_string())?;
    atomic_write(path, &pretty)
}

fn back_up_malformed_config(path: &Path, content: &[u8]) -> Result<PathBuf, String> {
    let backup = unique_sibling_path(path, "invalid", "bak")?;
    create_synced_file(&backup, content)?;
    Ok(backup)
}

// Must be called while holding the config lock. Invalid JSON — including a
// syntactically valid value with a non-object root — is copied byte for byte to
// a durable sibling backup before the live file is recovered. The frontend's
// config contract requires an object and otherwise fails before showing a UI.
fn read_or_recover_config(path: &Path) -> Result<serde_json::Value, String> {
    if !path.exists() {
        let defaults = embedded_default_config()?;
        atomic_write_json(path, &defaults)?;
        return Ok(defaults);
    }

    let content = std::fs::read(path)
        .map_err(|e| format!("could not read config {}: {e}", path.display()))?;
    let invalid_reason = match serde_json::from_slice::<serde_json::Value>(&content) {
        Ok(config) if config.is_object() => return Ok(config),
        Ok(_) => "root must be a JSON object".to_string(),
        Err(parse_error) => parse_error.to_string(),
    };

    let backup = back_up_malformed_config(path, &content)?;
    let defaults = embedded_default_config()?;
    atomic_write_json(path, &defaults).map_err(|recovery_error| {
        format!(
            "config JSON is invalid ({invalid_reason}); backup kept at {}, but recovery failed: {recovery_error}",
            backup.display()
        )
    })?;
    Ok(defaults)
}

fn fill_missing_defaults(current: &mut serde_json::Value, defaults: &serde_json::Value) -> bool {
    let (Some(current), Some(defaults)) = (current.as_object_mut(), defaults.as_object()) else {
        return false;
    };
    let mut changed = false;
    for (key, default_value) in defaults {
        match current.get_mut(key) {
            Some(value) if value.is_object() && default_value.is_object() => {
                if fill_missing_defaults(value, default_value) {
                    changed = true;
                }
            }
            Some(_) => {}
            None => {
                current.insert(key.clone(), default_value.clone());
                changed = true;
            }
        }
    }
    changed
}

// Add any top-level keys / profiles that exist in the shipped defaults but are
// missing from the user's config (e.g. a config written before the grok profile
// existed). User-customized values are never overwritten. Cline is retired and
// explicitly removed so old persisted configs cannot re-expose it in the UI.
fn merge_defaults(cfg: &mut serde_json::Value) -> bool {
    let defaults: serde_json::Value = match embedded_default_config() {
        Ok(v) => v,
        Err(_) => return false,
    };
    let (Some(cfg_obj), Some(def_obj)) = (cfg.as_object_mut(), defaults.as_object()) else {
        return false;
    };
    let mut changed = false;
    for (k, v) in def_obj {
        if k == "profiles" {
            continue;
        }
        if !cfg_obj.contains_key(k) {
            cfg_obj.insert(k.clone(), v.clone());
            changed = true;
        }
    }
    if let Some(worker_defaults) = def_obj.get("workerMeeting") {
        let worker_config = cfg_obj
            .entry("workerMeeting".to_string())
            .or_insert_with(|| serde_json::Value::Object(serde_json::Map::new()));
        if fill_missing_defaults(worker_config, worker_defaults) {
            changed = true;
        }
    }
    if let Some(def_profiles) = def_obj.get("profiles").and_then(|p| p.as_object()) {
        let profiles = cfg_obj
            .entry("profiles".to_string())
            .or_insert_with(|| serde_json::Value::Object(serde_json::Map::new()));
        if let Some(p_obj) = profiles.as_object_mut() {
            if p_obj.remove("cline").is_some() {
                changed = true;
            }
            for (k, v) in def_profiles {
                if k == "cline" {
                    continue;
                }
                if !p_obj.contains_key(k) {
                    p_obj.insert(k.clone(), v.clone());
                    changed = true;
                }
            }
        }
    }
    changed
}

fn load_config_at_path(config_path: &Path) -> Result<serde_json::Value, String> {
    with_config_lock(config_path, || {
        let mut cfg = read_or_recover_config(config_path)?;
        if merge_defaults(&mut cfg) {
            atomic_write_json(config_path, &cfg)?;
        }
        Ok(cfg)
    })
}

#[tauri::command]
fn load_config(app: tauri::AppHandle) -> Result<serde_json::Value, String> {
    let user_config = user_config_path(&app)?;
    load_config_at_path(&user_config)
}

// Recursively fold `patch` into `dst`: objects merge key-by-key, everything
// else (scalars, arrays) is replaced. `null` removes the key (used to delete
// custom profiles from the UI without rewriting the whole profiles map).
// Used by save_config_patch so the frontend can persist a small setting
// (recentFolders, fontSize, workspaces, …) without clobbering unrelated keys
// the user hand-edited.
fn deep_merge(dst: &mut serde_json::Value, patch: &serde_json::Value) {
    let (Some(d), Some(p)) = (dst.as_object_mut(), patch.as_object()) else {
        return;
    };
    for (k, v) in p {
        if v.is_null() {
            d.remove(k);
            continue;
        }
        if v.is_object() {
            if let Some(existing) = d.get_mut(k) {
                if existing.is_object() {
                    deep_merge(existing, v);
                    continue;
                }
            }
        }
        d.insert(k.clone(), v.clone());
    }
}

const WORKSPACES_CAP: usize = 12;
const WORKERS_HIDDEN_CAP: usize = 200;
const RECENT_FOLDERS_CAP: usize = 10;

fn workspace_id(workspace: &serde_json::Value) -> Option<&str> {
    workspace
        .get("id")
        .and_then(serde_json::Value::as_str)
        .map(str::trim)
        .filter(|id| !id.is_empty())
}

fn workspaces_by_id(items: &[serde_json::Value]) -> BTreeMap<String, serde_json::Value> {
    let mut by_id = BTreeMap::new();
    for item in items {
        if let Some(id) = workspace_id(item) {
            by_id.entry(id.to_string()).or_insert_with(|| item.clone());
        }
    }
    by_id
}

fn workspace_last_used(workspace: &serde_json::Value) -> f64 {
    workspace
        .get("lastUsed")
        .and_then(serde_json::Value::as_f64)
        .filter(|value| value.is_finite())
        .unwrap_or(0.0)
}

// Three-way merge keyed by workspace id. Only the desired delta from `base`
// is applied to current disk state: stale unchanged items cannot overwrite a
// concurrent update, and deleting a known id cannot erase an unseen addition.
fn merge_workspaces(
    current: &[serde_json::Value],
    base: &[serde_json::Value],
    desired: &[serde_json::Value],
) -> Vec<serde_json::Value> {
    let base_by_id = workspaces_by_id(base);
    let desired_by_id = workspaces_by_id(desired);
    let mut merged = workspaces_by_id(current);

    for id in base_by_id.keys() {
        if !desired_by_id.contains_key(id) {
            merged.remove(id);
        }
    }
    for (id, desired_item) in &desired_by_id {
        if base_by_id.get(id) != Some(desired_item) {
            merged.insert(id.clone(), desired_item.clone());
        }
    }

    let mut result: Vec<_> = merged.into_values().collect();
    result.sort_by(|left, right| {
        workspace_last_used(right)
            .total_cmp(&workspace_last_used(left))
            .then_with(|| workspace_id(left).cmp(&workspace_id(right)))
    });
    result.truncate(WORKSPACES_CAP);
    result
}

fn unique_strings(items: &[serde_json::Value]) -> Vec<String> {
    let mut seen = HashSet::new();
    let mut result = Vec::new();
    for value in items.iter().filter_map(serde_json::Value::as_str) {
        if !value.is_empty() && seen.insert(value) {
            result.push(value.to_string());
        }
    }
    result
}

fn merge_workers_hidden(
    current: &[serde_json::Value],
    base: &[serde_json::Value],
    desired: &[serde_json::Value],
) -> Vec<serde_json::Value> {
    let base_values = unique_strings(base);
    let desired_values = unique_strings(desired);
    let base_set: HashSet<&str> = base_values.iter().map(String::as_str).collect();
    let desired_set: HashSet<&str> = desired_values.iter().map(String::as_str).collect();
    let removed: HashSet<&str> = base_set.difference(&desired_set).copied().collect();

    let mut merged: Vec<String> = unique_strings(current)
        .into_iter()
        .filter(|value| !removed.contains(value.as_str()))
        .collect();
    let mut merged_set: HashSet<String> = merged.iter().cloned().collect();
    for value in desired_values {
        if !base_set.contains(value.as_str()) && merged_set.insert(value.clone()) {
            merged.push(value);
        }
    }
    if merged.len() > WORKERS_HIDDEN_CAP {
        merged.drain(..merged.len() - WORKERS_HIDDEN_CAP);
    }
    merged.into_iter().map(serde_json::Value::String).collect()
}

fn folded_folder_key(value: &str) -> String {
    value.to_lowercase()
}

fn unique_folders(items: &[serde_json::Value]) -> Vec<(String, String)> {
    let mut seen = HashSet::new();
    let mut result = Vec::new();
    for value in items.iter().filter_map(serde_json::Value::as_str) {
        if value.is_empty() {
            continue;
        }
        let key = folded_folder_key(value);
        if seen.insert(key.clone()) {
            result.push((key, value.to_string()));
        }
    }
    result
}

fn push_recent_folder(
    result: &mut Vec<serde_json::Value>,
    seen: &mut HashSet<String>,
    key: String,
    value: String,
) {
    if result.len() < RECENT_FOLDERS_CAP && seen.insert(key) {
        result.push(serde_json::Value::String(value));
    }
}

fn merge_recent_folders(
    current: &[serde_json::Value],
    base: &[serde_json::Value],
    desired: &[serde_json::Value],
) -> Vec<serde_json::Value> {
    let base_values = unique_folders(base);
    let desired_values = unique_folders(desired);
    let base_keys: HashSet<&str> = base_values.iter().map(|(key, _)| key.as_str()).collect();
    let desired_keys: HashSet<&str> = desired_values.iter().map(|(key, _)| key.as_str()).collect();
    let removed: HashSet<&str> = base_keys.difference(&desired_keys).copied().collect();

    let mut result = Vec::new();
    let mut seen = HashSet::new();

    // addRecentFolder always moves the locally used folder to index zero. Keep
    // that head authoritative, then retain the current disk order (including
    // unseen concurrent additions/reorders).
    if let Some((key, value)) = desired_values.first() {
        push_recent_folder(&mut result, &mut seen, key.clone(), value.clone());
    }
    for (key, value) in unique_folders(current) {
        if !removed.contains(key.as_str()) {
            push_recent_folder(&mut result, &mut seen, key, value);
        }
    }
    // Preserve any additional locally-added folders that were absent in base.
    for (key, value) in desired_values {
        if !base_keys.contains(key.as_str()) {
            push_recent_folder(&mut result, &mut seen, key, value);
        }
    }
    result
}

fn object_array<'a>(
    object: &'a serde_json::Map<String, serde_json::Value>,
    key: &str,
) -> &'a [serde_json::Value] {
    object
        .get(key)
        .and_then(serde_json::Value::as_array)
        .map(Vec::as_slice)
        .unwrap_or(&[])
}

fn deep_merge_with_base(
    dst: &mut serde_json::Value,
    patch: &serde_json::Value,
    base: Option<&serde_json::Value>,
) {
    let Some(base_object) = base.and_then(serde_json::Value::as_object) else {
        deep_merge(dst, patch);
        return;
    };
    let Some(patch_object) = patch.as_object() else {
        deep_merge(dst, patch);
        return;
    };
    let Some(dst_object) = dst.as_object_mut() else {
        deep_merge(dst, patch);
        return;
    };

    let mut regular_patch = patch.clone();
    let regular_object = regular_patch
        .as_object_mut()
        .expect("patch was checked as an object");
    for field in ["workspaces", "workersHidden", "recentFolders"] {
        let Some(desired) = patch_object
            .get(field)
            .and_then(serde_json::Value::as_array)
        else {
            continue;
        };
        let current = object_array(dst_object, field);
        let base = object_array(base_object, field);
        let merged = match field {
            "workspaces" => merge_workspaces(current, base, desired),
            "workersHidden" => merge_workers_hidden(current, base, desired),
            "recentFolders" => merge_recent_folders(current, base, desired),
            _ => unreachable!("special merge fields are exhaustive"),
        };
        dst_object.insert(field.to_string(), serde_json::Value::Array(merged));
        regular_object.remove(field);
    }
    deep_merge(dst, &regular_patch);
}

fn save_config_patch_at_path(
    config_path: &Path,
    patch: &serde_json::Value,
    base: Option<&serde_json::Value>,
) -> Result<serde_json::Value, String> {
    with_config_lock(config_path, || {
        let mut cfg = read_or_recover_config(config_path)?;
        merge_defaults(&mut cfg);
        deep_merge_with_base(&mut cfg, patch, base);
        // A stale frontend or hand-authored patch cannot restore a retired
        // built-in profile.
        merge_defaults(&mut cfg);
        atomic_write_json(config_path, &cfg)?;
        Ok(cfg)
    })
}

#[tauri::command]
fn save_config_patch(
    app: tauri::AppHandle,
    patch: serde_json::Value,
    base: Option<serde_json::Value>,
) -> Result<serde_json::Value, String> {
    let user_config = user_config_path(&app)?;
    save_config_patch_at_path(&user_config, &patch, base.as_ref())
}

// Native "choose a folder" dialog for the launcher page. rfd's sync dialog
// blocks its thread, so keep it off the async runtime's core workers. Returns
// None when the user cancels.
#[tauri::command]
async fn pick_folder(initial: Option<String>) -> Result<Option<String>, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let mut dlg = rfd::FileDialog::new();
        if let Some(dir) = initial.filter(|d| !d.is_empty() && std::path::Path::new(d).is_dir()) {
            dlg = dlg.set_directory(dir);
        }
        dlg.pick_folder().map(|p| p.to_string_lossy().into_owned())
    })
    .await
    .map_err(|e| e.to_string())
}

// Launcher-side validation: a typed working directory that doesn't exist would
// otherwise only fail later, inside pty_spawn.
#[tauri::command]
fn dir_exists(path: String) -> bool {
    std::path::Path::new(&path).is_dir()
}

#[derive(serde::Serialize)]
struct ProfileAvailability {
    available: bool,
    detail: String,
}

fn is_windows_apps_alias(path: &Path) -> bool {
    path.components().any(|component| {
        component
            .as_os_str()
            .to_string_lossy()
            .eq_ignore_ascii_case("WindowsApps")
    })
}

fn is_accessible_command(path: &Path, reject_windows_apps: bool) -> bool {
    if reject_windows_apps && is_windows_apps_alias(path) {
        return false;
    }
    path.is_file() && std::fs::File::open(path).is_ok()
}

fn executable_extensions() -> Vec<String> {
    let raw = std::env::var("PATHEXT").unwrap_or_else(|_| ".COM;.EXE;.BAT;.CMD".to_string());
    raw.split(';')
        .filter_map(|extension| {
            let extension = extension.trim();
            if extension.is_empty() {
                None
            } else if extension.starts_with('.') {
                Some(extension.to_string())
            } else {
                Some(format!(".{extension}"))
            }
        })
        .collect()
}

// Filesystem PATH probing avoids the console flash that `where.exe` would
// otherwise cause from a GUI-subsystem process.
fn resolve_command_on_path(command: &str, reject_windows_apps: bool) -> Option<PathBuf> {
    let command_path = Path::new(command);
    if command_path.is_absolute() || command_path.components().count() > 1 {
        return is_accessible_command(command_path, reject_windows_apps)
            .then(|| command_path.to_path_buf());
    }

    let path_value = std::env::var_os("PATH")?;
    let has_extension = command_path.extension().is_some();
    let extensions = executable_extensions();
    for directory in std::env::split_paths(&path_value) {
        if has_extension {
            let candidate = directory.join(command);
            if is_accessible_command(&candidate, reject_windows_apps) {
                return Some(candidate);
            }
        } else {
            // PATHEXT controls Windows command resolution. In particular, do
            // not mistake npm's extensionless Unix shim for its usable .cmd
            // sibling on Windows.
            for extension in &extensions {
                let candidate = directory.join(format!("{command}{extension}"));
                if is_accessible_command(&candidate, reject_windows_apps) {
                    return Some(candidate);
                }
            }
        }
    }
    None
}

fn codex_cli_from_env() -> Option<PathBuf> {
    let raw = std::env::var_os("CODEX_CLI_PATH")?;
    let text = raw.to_string_lossy();
    let path = PathBuf::from(text.trim().trim_matches('"'));
    is_accessible_command(&path, true).then_some(path)
}

fn bundled_codex_cli() -> Option<PathBuf> {
    let root = PathBuf::from(std::env::var_os("LOCALAPPDATA")?)
        .join("OpenAI")
        .join("Codex")
        .join("bin");
    let mut candidates: Vec<PathBuf> = std::fs::read_dir(root)
        .ok()?
        .flatten()
        .map(|entry| entry.path().join("codex.exe"))
        .filter(|path| is_accessible_command(path, true))
        .collect();
    candidates.sort_by_key(|path| {
        std::fs::metadata(path)
            .and_then(|metadata| metadata.modified())
            .unwrap_or(std::time::SystemTime::UNIX_EPOCH)
    });
    candidates.pop()
}

// PATH before the app bundle: an older app-managed codex.exe must not shadow
// the CLI the user actually updates (same order as the worker adapter).
fn discover_codex_cli() -> Option<PathBuf> {
    codex_cli_from_env()
        .or_else(|| resolve_command_on_path("codex", true))
        .or_else(bundled_codex_cli)
}

fn discover_windows_powershell() -> Option<PathBuf> {
    let system_copy = std::env::var_os("SystemRoot").map(|root| {
        PathBuf::from(root)
            .join("System32")
            .join("WindowsPowerShell")
            .join("v1.0")
            .join("powershell.exe")
    });
    system_copy
        .filter(|path| is_accessible_command(path, false))
        .or_else(|| resolve_command_on_path("powershell.exe", false))
}

fn availability(path: Option<PathBuf>, missing_detail: &str) -> ProfileAvailability {
    match path {
        Some(path) => ProfileAvailability {
            available: true,
            detail: path.to_string_lossy().into_owned(),
        },
        None => ProfileAvailability {
            available: false,
            detail: missing_detail.to_string(),
        },
    }
}

#[tauri::command]
fn detect_profile_availability() -> BTreeMap<String, ProfileAvailability> {
    BTreeMap::from([
        (
            "claude".to_string(),
            availability(
                resolve_command_on_path("claude", false),
                "Claude CLI was not found on PATH",
            ),
        ),
        (
            "codex".to_string(),
            availability(
                discover_codex_cli(),
                "Codex CLI was not found; set CODEX_CLI_PATH or reinstall Codex",
            ),
        ),
        (
            "grok".to_string(),
            availability(
                resolve_command_on_path("grok", false),
                "Grok CLI was not found on PATH",
            ),
        ),
        (
            "opencode".to_string(),
            availability(
                resolve_command_on_path("opencode", false),
                "OpenCode CLI was not found on PATH",
            ),
        ),
        (
            "default".to_string(),
            availability(
                discover_windows_powershell(),
                "Windows PowerShell was not found",
            ),
        ),
    ])
}

fn is_stock_codex_launch(command: &str, args: &[String]) -> bool {
    let is_powershell = Path::new(command)
        .file_name()
        .and_then(|name| name.to_str())
        .is_some_and(|name| name.eq_ignore_ascii_case("powershell.exe"));
    is_powershell
        && args.len() == 3
        && args[0].eq_ignore_ascii_case("-NoExit")
        && args[1].eq_ignore_ascii_case("-Command")
        && args[2].trim().eq_ignore_ascii_case("codex")
}

fn powershell_invoke_path(path: &Path) -> String {
    let escaped = path.to_string_lossy().replace('\'', "''");
    format!("& '{escaped}'")
}

fn resolve_stock_codex_launch(
    profile_key: Option<&str>,
    command: &str,
    args: &mut [String],
) -> Result<(), String> {
    if profile_key != Some("codex") || !is_stock_codex_launch(command, args) {
        return Ok(());
    }
    let cli = discover_codex_cli().ok_or_else(|| {
        "Codex CLI is unavailable. Set CODEX_CLI_PATH or reinstall the Codex app.".to_string()
    })?;
    // Keep PowerShell and -NoExit exactly as configured; only replace the stock
    // command token. No model, effort, or other CLI flags are introduced.
    args[2] = powershell_invoke_path(&cli);
    Ok(())
}

// The Windows clipboard is a single global lock: opening it while another app
// (clipboard managers, RDP, browsers) momentarily holds it fails transiently, so
// a copy/paste would silently no-op. Retry a few times before giving up.
// ContentNotAvailable is a real "no such content" answer, not contention — return
// it immediately so callers can treat it as empty.
fn with_clipboard<T>(
    mut op: impl FnMut(&mut arboard::Clipboard) -> Result<T, arboard::Error>,
) -> Result<T, arboard::Error> {
    let mut last: Option<arboard::Error> = None;
    for attempt in 0..8 {
        match arboard::Clipboard::new().and_then(|mut cb| op(&mut cb)) {
            Ok(v) => return Ok(v),
            Err(arboard::Error::ContentNotAvailable) => {
                return Err(arboard::Error::ContentNotAvailable)
            }
            Err(e) => last = Some(e),
        }
        if attempt < 7 {
            std::thread::sleep(std::time::Duration::from_millis(20));
        }
    }
    Err(last.expect("retry loop records an error on every failed attempt"))
}

#[tauri::command]
async fn clipboard_set_text(text: String) -> Result<(), String> {
    with_clipboard(|cb| cb.set_text(text.clone())).map_err(|e| e.to_string())
}

#[tauri::command]
async fn clipboard_get_text() -> Result<String, String> {
    match with_clipboard(|cb| cb.get_text()) {
        Ok(t) => Ok(t),
        Err(arboard::Error::ContentNotAvailable) => Ok(String::new()),
        Err(e) => Err(e.to_string()),
    }
}

// Files copied in Explorer land on the clipboard as a CF_HDROP path list, which
// arboard can't read — go straight to the Win32 format via clipboard-win. Returns
// an empty list when no files are present (so the JS paste handler can fall
// through to text/image) rather than erroring.
#[tauri::command]
fn clipboard_get_files() -> Vec<String> {
    clipboard_win::get_clipboard(clipboard_win::formats::FileList).unwrap_or_default()
}

// Where temp PNGs written from clipboard bitmaps live. One folder so they're easy
// to find/clean.
fn clip_image_dir() -> std::path::PathBuf {
    std::env::temp_dir().join("terminalapp-clip")
}

// A raw image on the clipboard (screenshot, browser "copy image") has no text and
// no file path. arboard hands us RGBA8; we encode a PNG to a temp file and return
// its path so the paste handler can feed it to the CLI (Claude Code attaches an
// image when given its path). Empty string => no image on the clipboard.
#[tauri::command]
async fn clipboard_get_image_file() -> Result<String, String> {
    let image = match with_clipboard(|cb| cb.get_image()) {
        Ok(img) => img,
        Err(arboard::Error::ContentNotAvailable) => return Ok(String::new()),
        Err(e) => return Err(e.to_string()),
    };

    let dir = clip_image_dir();
    std::fs::create_dir_all(&dir).map_err(|e| e.to_string())?;
    // Unique name so a still-pending paste isn't clobbered by the next copy.
    let stamp = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_nanos())
        .unwrap_or(0);
    let path = dir.join(format!("clip-{stamp}.png"));

    let file = std::fs::File::create(&path).map_err(|e| e.to_string())?;
    let mut encoder = png::Encoder::new(
        std::io::BufWriter::new(file),
        image.width as u32,
        image.height as u32,
    );
    encoder.set_color(png::ColorType::Rgba);
    encoder.set_depth(png::BitDepth::Eight);
    let mut writer = encoder.write_header().map_err(|e| e.to_string())?;
    writer
        .write_image_data(image.bytes.as_ref())
        .map_err(|e| e.to_string())?;
    writer.finish().map_err(|e| e.to_string())?;

    Ok(path.to_string_lossy().into_owned())
}

// Best-effort sweep of clip PNGs older than a day, so the temp folder doesn't grow
// unbounded. A day-old paste is long since consumed by the CLI.
fn cleanup_old_clip_images() {
    let dir = clip_image_dir();
    let Ok(entries) = std::fs::read_dir(&dir) else {
        return;
    };
    let day = std::time::Duration::from_secs(60 * 60 * 24);
    for entry in entries.flatten() {
        let Ok(meta) = entry.metadata() else { continue };
        let Ok(modified) = meta.modified() else {
            continue;
        };
        if modified.elapsed().map(|age| age > day).unwrap_or(false) {
            let _ = std::fs::remove_file(entry.path());
        }
    }
}

// --- Usage bar (Claude + Codex + Grok) ---
// Read each CLI's on-disk OAuth credentials and hit the same usage endpoints
// the CLIs themselves use. Tokens only ever go to the provider that issued
// them. Refresh tokens are rotating — when we refresh we write the new pair
// back to the SAME file the CLI uses so both stay in sync, and we re-read
// the file immediately before each refresh to reduce races with a live CLI.
// Near-expiry proactive refresh + one 401 retry means meters keep moving
// even when no harness is open.

const USAGE_HTTP_TIMEOUT: std::time::Duration = std::time::Duration::from_secs(10);
// Refresh when the access token has under this much life left.
const TOKEN_REFRESH_SKEW_MS: i64 = 5 * 60 * 1000;
// Public OAuth client IDs each CLI uses (not secrets).
const CLAUDE_OAUTH_CLIENT_ID: &str = "9d1c250a-e61b-44d9-88ed-5944d1962f5e";
const CODEX_OAUTH_CLIENT_ID: &str = "app_EMoamEEZ73f0CkXaXp7hrann";

// Like http_get, but also surfaces a numeric Retry-After header (seconds) on
// error statuses — Anthropic's oauth/usage route 429s hard polling with one
// (observed 2026-07-16: Retry-After 1490). HTTP-date Retry-After values parse
// to None and the caller's default backoff applies.
fn http_get_ex(url: &str, headers: &[(&str, &str)]) -> (u16, String, Option<i64>) {
    let mut req = ureq::get(url).timeout(USAGE_HTTP_TIMEOUT);
    for (k, v) in headers {
        req = req.set(k, v);
    }
    match req.call() {
        Ok(resp) => (resp.status(), resp.into_string().unwrap_or_default(), None),
        Err(ureq::Error::Status(code, resp)) => {
            let retry_after = resp
                .header("retry-after")
                .and_then(|v| v.trim().parse::<i64>().ok());
            (code, resp.into_string().unwrap_or_default(), retry_after)
        }
        Err(e) => (0, e.to_string(), None),
    }
}

fn http_get(url: &str, headers: &[(&str, &str)]) -> (u16, String) {
    let (status, body, _) = http_get_ex(url, headers);
    (status, body)
}

fn http_post_form(url: &str, form: &str, headers: &[(&str, &str)]) -> (u16, String) {
    let mut req = ureq::post(url)
        .timeout(USAGE_HTTP_TIMEOUT)
        .set("Content-Type", "application/x-www-form-urlencoded")
        .set("Accept", "application/json");
    for (k, v) in headers {
        req = req.set(k, v);
    }
    match req.send_string(form) {
        Ok(resp) => (resp.status(), resp.into_string().unwrap_or_default()),
        Err(ureq::Error::Status(code, resp)) => (code, resp.into_string().unwrap_or_default()),
        Err(e) => (0, e.to_string()),
    }
}

fn now_ms() -> i64 {
    use std::time::{SystemTime, UNIX_EPOCH};
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as i64)
        .unwrap_or(0)
}

fn expires_soon_ms(expires_at_ms: i64) -> bool {
    expires_at_ms > 0 && expires_at_ms - now_ms() < TOKEN_REFRESH_SKEW_MS
}

fn parse_iso_ms(s: &str) -> Option<i64> {
    // Accept "2026-07-13T03:55:29.816Z" / "...Z" / with fractional seconds.
    // Prefer chrono-less parse via Date-ish: strip fractional and use a
    // simple RFC3339 path — Windows-friendly via time crate not required.
    // Use a minimal parser: YYYY-MM-DDTHH:MM:SS
    let clean = s.trim().trim_end_matches('Z');
    let clean = clean.split('.').next().unwrap_or(clean);
    let parts: Vec<&str> = clean.split('T').collect();
    if parts.len() != 2 {
        return None;
    }
    let ymd: Vec<i64> = parts[0].split('-').filter_map(|x| x.parse().ok()).collect();
    let hms: Vec<i64> = parts[1].split(':').filter_map(|x| x.parse().ok()).collect();
    if ymd.len() != 3 || hms.len() < 2 {
        return None;
    }
    let (y, mo, d) = (ymd[0], ymd[1], ymd[2]);
    let (h, mi, se) = (hms[0], hms[1], hms.get(2).copied().unwrap_or(0));
    // Days from civil date (Howard Hinnant algorithm) → unix ms.
    let y = if mo <= 2 { y - 1 } else { y };
    let era = if y >= 0 { y } else { y - 399 } / 400;
    let yoe = y - era * 400;
    let doy = (153 * (if mo > 2 { mo - 3 } else { mo + 9 }) + 2) / 5 + d - 1;
    let doe = yoe * 365 + yoe / 4 - yoe / 100 + doy;
    let days = era * 146097 + doe - 719468;
    Some((days * 86400 + h * 3600 + mi * 60 + se) * 1000)
}

fn jwt_exp_ms(token: &str) -> Option<i64> {
    let payload = token.split('.').nth(1)?;
    // base64url → standard base64, pad, then alphabet-decode (no extra crate).
    let mut s = payload.replace('-', "+").replace('_', "/");
    while s.len() % 4 != 0 {
        s.push('=');
    }
    fn b64_decode(input: &str) -> Option<Vec<u8>> {
        const T: &[u8] =
            b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
        let mut out = Vec::new();
        let bytes: Vec<u8> = input
            .bytes()
            .filter(|&b| b != b'=')
            .map(|b| T.iter().position(|&c| c == b).map(|i| i as u8))
            .collect::<Option<Vec<_>>>()?;
        for chunk in bytes.chunks(4) {
            let a = chunk[0] as u32;
            let b = *chunk.get(1).unwrap_or(&0) as u32;
            let c = *chunk.get(2).unwrap_or(&0) as u32;
            let d = *chunk.get(3).unwrap_or(&0) as u32;
            let n = (a << 18) | (b << 12) | (c << 6) | d;
            out.push(((n >> 16) & 0xff) as u8);
            if chunk.len() > 2 {
                out.push(((n >> 8) & 0xff) as u8);
            }
            if chunk.len() > 3 {
                out.push((n & 0xff) as u8);
            }
        }
        Some(out)
    }
    let raw = b64_decode(&s)?;
    let v: serde_json::Value = serde_json::from_slice(&raw).ok()?;
    v.get("exp").and_then(|e| e.as_i64()).map(|s| s * 1000)
}

// --- Shared usage cache + rate-limit backoff (added 2026-07-16) ---
// Every window used to poll every provider independently, and Anthropic
// throttles the oauth/usage route across the whole machine (429 with
// Retry-After ~25min observed) — during which the panel had nothing to show.
// One on-disk cache (usage-cache.json beside config.json) fixes both: all
// windows share a single fetch budget, the last good readout survives
// restarts and is shown (flagged stale) through lockouts/outages, and a 429's
// Retry-After is honored machine-wide so our own polling never extends it.

const USAGE_CACHE_FRESH_MS: i64 = 90_000; // auto-cycle dedupe across windows
const USAGE_CACHE_FORCE_FRESH_MS: i64 = 10_000; // Refresh button coalesce
const USAGE_BACKOFF_DEFAULT_SECS: i64 = 300; // 429 without Retry-After
const USAGE_BACKOFF_MIN_SECS: i64 = 30;
const USAGE_BACKOFF_MAX_SECS: i64 = 7200;

// In-process guard for read-modify-write; cross-process races are benign
// (atomic replace, last writer wins, worst case one extra live fetch).
static USAGE_CACHE_LOCK: std::sync::Mutex<()> = std::sync::Mutex::new(());

fn usage_cache_path(app: &tauri::AppHandle) -> Option<std::path::PathBuf> {
    let dir = app.path().app_config_dir().ok()?;
    let _ = std::fs::create_dir_all(&dir);
    Some(dir.join("usage-cache.json"))
}

fn usage_cache_read(path: &Path) -> serde_json::Value {
    std::fs::read_to_string(path)
        .ok()
        .and_then(|s| serde_json::from_str::<serde_json::Value>(&s).ok())
        .filter(|v| v.is_object())
        .unwrap_or_else(|| serde_json::json!({}))
}

fn usage_cache_update(
    path: &Path,
    provider: &str,
    apply: impl FnOnce(&mut serde_json::Map<String, serde_json::Value>),
) {
    let _g = USAGE_CACHE_LOCK
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner());
    let mut root = usage_cache_read(path);
    let obj = root
        .as_object_mut()
        .expect("usage_cache_read only returns objects");
    let entry = obj
        .entry(provider.to_string())
        .or_insert_with(|| serde_json::json!({}));
    if !entry.is_object() {
        *entry = serde_json::json!({});
    }
    apply(entry.as_object_mut().expect("entry normalized to object"));
    let _ = atomic_write_json(path, &root);
}

// Stamp cache provenance into a response's meta so the frontend can keep the
// bars up while saying why they're stale. cached_at <= 0 = no cached body
// (bare 429 pass-through that still carries the retry countdown).
fn usage_annotate(
    mut resp: serde_json::Value,
    cached_at: i64,
    reason: &str,
    retry_in_secs: Option<i64>,
) -> serde_json::Value {
    if !resp.is_object() {
        return resp;
    }
    if !resp.get("meta").map(|m| m.is_object()).unwrap_or(false) {
        resp["meta"] = serde_json::json!({});
    }
    let meta = resp["meta"].as_object_mut().expect("meta ensured above");
    if cached_at > 0 {
        meta.insert("cachedAtMs".into(), cached_at.into());
    }
    meta.insert("staleReason".into(), reason.into());
    if let Some(s) = retry_in_secs {
        meta.insert("retryInSeconds".into(), s.into());
    }
    resp
}

fn cached_usage_fetch(
    cache_path: Option<std::path::PathBuf>,
    provider: &str,
    force: bool,
    fetch: impl FnOnce() -> Result<serde_json::Value, String>,
) -> Result<serde_json::Value, String> {
    let Some(path) = cache_path else {
        return fetch();
    };
    let now = now_ms();
    let (cached_resp, cached_at, backoff_until) = {
        let _g = USAGE_CACHE_LOCK
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        let root = usage_cache_read(&path);
        let entry = root.get(provider);
        (
            entry
                .and_then(|e| e.get("response"))
                .filter(|r| r.get("status").and_then(|s| s.as_i64()) == Some(200))
                .cloned(),
            entry
                .and_then(|e| e.get("fetchedAt"))
                .and_then(|v| v.as_i64())
                .unwrap_or(0),
            entry
                .and_then(|e| e.get("backoffUntil"))
                .and_then(|v| v.as_i64())
                .unwrap_or(0),
        )
    };

    // Fresh enough → serve the shared cache, no network. This is what turns
    // N windows x 3 providers into one fetch per cycle machine-wide.
    let fresh_ms = if force {
        USAGE_CACHE_FORCE_FRESH_MS
    } else {
        USAGE_CACHE_FRESH_MS
    };
    if let Some(resp) = &cached_resp {
        if cached_at > 0 && now - cached_at < fresh_ms && backoff_until <= now {
            return Ok(resp.clone());
        }
    }

    // Inside a 429 lockout: never hit the network (polling extends it).
    if backoff_until > now {
        let retry_in = (backoff_until - now + 999) / 1000;
        if let Some(resp) = cached_resp {
            return Ok(usage_annotate(resp, cached_at, "rate_limited", Some(retry_in)));
        }
        return Ok(serde_json::json!({
            "status": 429,
            "meta": { "staleReason": "rate_limited", "retryInSeconds": retry_in },
        }));
    }

    let live = fetch()?;
    let status = live.get("status").and_then(|s| s.as_i64()).unwrap_or(0);
    if status == 200 {
        usage_cache_update(&path, provider, |e| {
            e.insert("fetchedAt".into(), now.into());
            e.insert("response".into(), live.clone());
            e.remove("backoffUntil");
        });
        return Ok(live);
    }
    if status == 429 {
        let backoff = live
            .pointer("/meta/retryAfterSeconds")
            .and_then(|v| v.as_i64())
            .unwrap_or(USAGE_BACKOFF_DEFAULT_SECS)
            .clamp(USAGE_BACKOFF_MIN_SECS, USAGE_BACKOFF_MAX_SECS);
        usage_cache_update(&path, provider, |e| {
            e.insert("backoffUntil".into(), (now + backoff * 1000).into());
        });
        if let Some(resp) = cached_resp {
            return Ok(usage_annotate(resp, cached_at, "rate_limited", Some(backoff)));
        }
        return Ok(usage_annotate(live, 0, "rate_limited", Some(backoff)));
    }
    if status == 0 {
        // Offline/transport failure: a stale readout beats a blank one.
        if let Some(resp) = cached_resp {
            return Ok(usage_annotate(resp, cached_at, "offline", None));
        }
    }
    Ok(live)
}

// --- Claude ---

fn claude_credentials_path() -> Option<std::path::PathBuf> {
    if let Some(dir) = std::env::var_os("CLAUDE_CONFIG_DIR") {
        return Some(std::path::PathBuf::from(dir).join(".credentials.json"));
    }
    std::env::var_os("USERPROFILE").map(|h| {
        std::path::PathBuf::from(h)
            .join(".claude")
            .join(".credentials.json")
    })
}

/// Refresh Claude Code OAuth; write new tokens back to credentials.json.
/// Returns Ok(true) on success, Ok(false) if no refresh was needed/possible,
/// Err only for hard I/O failures (soft auth failures return Ok(false)).
fn claude_refresh_tokens() -> Result<bool, String> {
    let path = claude_credentials_path().ok_or("no home directory")?;
    let content = std::fs::read_to_string(&path)
        .map_err(|_| format!("not signed in (no {})", path.display()))?;
    let mut creds: serde_json::Value =
        serde_json::from_str(&content).map_err(|e| format!("credentials unreadable: {e}"))?;
    let refresh = creds
        .pointer("/claudeAiOauth/refreshToken")
        .and_then(|v| v.as_str())
        .unwrap_or("")
        .trim()
        .to_string();
    if refresh.is_empty() {
        return Ok(false);
    }
    let form = format!(
        "grant_type=refresh_token&refresh_token={}&client_id={}",
        urlencoding_minimal(&refresh),
        CLAUDE_OAUTH_CLIENT_ID
    );
    let (status, body_text) = http_post_form(
        "https://platform.claude.com/v1/oauth/token",
        &form,
        &[],
    );
    if status != 200 {
        return Ok(false);
    }
    let body: serde_json::Value = match serde_json::from_str(&body_text) {
        Ok(v) => v,
        Err(_) => return Ok(false),
    };
    let access = match body.get("access_token").and_then(|v| v.as_str()) {
        Some(t) if !t.is_empty() => t.to_string(),
        _ => return Ok(false),
    };
    let oauth = creds
        .get_mut("claudeAiOauth")
        .and_then(|v| v.as_object_mut())
        .ok_or("credentials file has no claudeAiOauth")?;
    oauth.insert("accessToken".into(), serde_json::Value::String(access));
    if let Some(rt) = body.get("refresh_token").and_then(|v| v.as_str()) {
        oauth.insert("refreshToken".into(), serde_json::Value::String(rt.into()));
    }
    if let Some(exp) = body.get("expires_in").and_then(|v| v.as_i64()) {
        oauth.insert(
            "expiresAt".into(),
            serde_json::Value::Number((now_ms() + exp * 1000).into()),
        );
    }
    if let Some(exp) = body
        .get("refresh_token_expires_in")
        .and_then(|v| v.as_i64())
    {
        oauth.insert(
            "refreshTokenExpiresAt".into(),
            serde_json::Value::Number((now_ms() + exp * 1000).into()),
        );
    }
    atomic_write_json(&path, &creds)?;
    Ok(true)
}

fn urlencoding_minimal(s: &str) -> String {
    let mut out = String::with_capacity(s.len());
    for b in s.bytes() {
        match b {
            b'A'..=b'Z' | b'a'..=b'z' | b'0'..=b'9' | b'-' | b'_' | b'.' | b'~' => {
                out.push(b as char)
            }
            _ => out.push_str(&format!("%{b:02X}")),
        }
    }
    out
}

fn fetch_claude_usage_blocking() -> Result<serde_json::Value, String> {
    let path = claude_credentials_path().ok_or("no home directory")?;
    let read_token = || -> Result<(String, serde_json::Value), String> {
        let content = std::fs::read_to_string(&path)
            .map_err(|_| format!("not signed in (no {})", path.display()))?;
        let creds: serde_json::Value =
            serde_json::from_str(&content).map_err(|e| format!("credentials unreadable: {e}"))?;
        let oauth = creds
            .get("claudeAiOauth")
            .ok_or("credentials file has no claudeAiOauth")?
            .clone();
        let token = oauth
            .get("accessToken")
            .and_then(|v| v.as_str())
            .ok_or("credentials file has no accessToken")?
            .trim()
            .to_string();
        Ok((token, oauth))
    };

    let (mut token, mut oauth) = read_token()?;
    let exp = oauth.get("expiresAt").and_then(|v| v.as_i64()).unwrap_or(0);
    if expires_soon_ms(exp) {
        let _ = claude_refresh_tokens();
        if let Ok((t, o)) = read_token() {
            token = t;
            oauth = o;
        }
    }

    let call = |tok: &str| {
        let auth_header = format!("Bearer {tok}");
        http_get_ex(
            "https://api.anthropic.com/api/oauth/usage",
            &[
                ("Authorization", &auth_header),
                ("Accept", "application/json"),
                ("anthropic-beta", "oauth-2025-04-20"),
                ("User-Agent", "claude-code/2.1.69"),
            ],
        )
    };

    let (mut status, mut body_text, mut retry_after) = call(&token);
    if status == 401 || status == 403 {
        if claude_refresh_tokens().unwrap_or(false) {
            if let Ok((t, o)) = read_token() {
                token = t;
                oauth = o;
                let r = call(&token);
                status = r.0;
                body_text = r.1;
                retry_after = r.2;
            }
        }
    }
    if status == 0 {
        return Ok(serde_json::json!({ "status": 0, "error": body_text }));
    }
    let body: serde_json::Value =
        serde_json::from_str(&body_text).unwrap_or(serde_json::Value::String(body_text));
    let mut meta = serde_json::json!({
        "plan": oauth.get("subscriptionType").cloned().unwrap_or(serde_json::Value::Null),
        "rateLimitTier": oauth.get("rateLimitTier").cloned().unwrap_or(serde_json::Value::Null),
        "tokenExpiresAt": oauth.get("expiresAt").cloned().unwrap_or(serde_json::Value::Null),
    });
    if status == 429 {
        if let Some(ra) = retry_after {
            meta["retryAfterSeconds"] = ra.into();
        }
    }
    Ok(serde_json::json!({
        "status": status,
        "body": body,
        "meta": meta
    }))
}

#[tauri::command]
async fn fetch_usage(
    app: tauri::AppHandle,
    force: Option<bool>,
) -> Result<serde_json::Value, String> {
    let cache = usage_cache_path(&app);
    let force = force.unwrap_or(false);
    tauri::async_runtime::spawn_blocking(move || {
        cached_usage_fetch(cache, "claude", force, fetch_claude_usage_blocking)
    })
    .await
    .map_err(|e| e.to_string())?
}

// --- Codex ---
// ~/.codex/auth.json → tokens.access_token + tokens.account_id
// GET https://chatgpt.com/backend-api/wham/usage
// Refresh: POST https://auth.openai.com/oauth/token (client_id = Codex app)

fn codex_home() -> Option<std::path::PathBuf> {
    if let Some(dir) = std::env::var_os("CODEX_HOME") {
        return Some(std::path::PathBuf::from(dir));
    }
    std::env::var_os("USERPROFILE").map(|h| std::path::PathBuf::from(h).join(".codex"))
}

fn codex_auth_path() -> Option<std::path::PathBuf> {
    codex_home().map(|h| h.join("auth.json"))
}

fn codex_refresh_tokens() -> Result<bool, String> {
    let path = codex_auth_path().ok_or("no home directory")?;
    let content = std::fs::read_to_string(&path)
        .map_err(|_| format!("not signed in (no {})", path.display()))?;
    let mut auth: serde_json::Value =
        serde_json::from_str(&content).map_err(|e| format!("auth.json unreadable: {e}"))?;
    let refresh = auth
        .pointer("/tokens/refresh_token")
        .and_then(|v| v.as_str())
        .unwrap_or("")
        .trim()
        .to_string();
    if refresh.is_empty() {
        return Ok(false);
    }
    let form = format!(
        "grant_type=refresh_token&refresh_token={}&client_id={}",
        urlencoding_minimal(&refresh),
        CODEX_OAUTH_CLIENT_ID
    );
    let (status, body_text) =
        http_post_form("https://auth.openai.com/oauth/token", &form, &[]);
    if status != 200 {
        return Ok(false);
    }
    let body: serde_json::Value = match serde_json::from_str(&body_text) {
        Ok(v) => v,
        Err(_) => return Ok(false),
    };
    let access = match body.get("access_token").and_then(|v| v.as_str()) {
        Some(t) if !t.is_empty() => t.to_string(),
        _ => return Ok(false),
    };
    let tokens = auth
        .get_mut("tokens")
        .and_then(|v| v.as_object_mut())
        .ok_or("auth.json has no tokens")?;
    tokens.insert("access_token".into(), serde_json::Value::String(access));
    if let Some(rt) = body.get("refresh_token").and_then(|v| v.as_str()) {
        tokens.insert("refresh_token".into(), serde_json::Value::String(rt.into()));
    }
    if let Some(id) = body.get("id_token").and_then(|v| v.as_str()) {
        tokens.insert("id_token".into(), serde_json::Value::String(id.into()));
    }
    auth.as_object_mut()
        .map(|o| {
            o.insert(
                "last_refresh".into(),
                serde_json::Value::String(
                    // RFC3339-ish UTC without external crate
                    {
                        let ms = now_ms();
                        let secs = ms / 1000;
                        // Format via simple UTC breakdown
                        format_rfc3339_utc(secs)
                    },
                ),
            )
        });
    atomic_write_json(&path, &auth)?;
    Ok(true)
}

fn format_rfc3339_utc(secs: i64) -> String {
    // Civil from days (inverse of parse_iso_ms's algorithm).
    let z = secs.div_euclid(86400) + 719468;
    let tod = secs.rem_euclid(86400);
    let era = if z >= 0 { z } else { z - 146096 } / 146097;
    let doe = z - era * 146097;
    let yoe = (doe - doe / 1460 + doe / 36524 - doe / 146096) / 365;
    let y = yoe + era * 400;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let d = doy - (153 * mp + 2) / 5 + 1;
    let m = if mp < 10 { mp + 3 } else { mp - 9 };
    let y = if m <= 2 { y + 1 } else { y };
    let h = tod / 3600;
    let mi = (tod % 3600) / 60;
    let s = tod % 60;
    format!("{y:04}-{m:02}-{d:02}T{h:02}:{mi:02}:{s:02}Z")
}

fn fetch_codex_usage_blocking() -> Result<serde_json::Value, String> {
    let path = codex_auth_path().ok_or("no home directory")?;
    let read_auth = || -> Result<(String, String, serde_json::Value), String> {
        let content = std::fs::read_to_string(&path)
            .map_err(|_| format!("not signed in (no {})", path.display()))?;
        let auth: serde_json::Value =
            serde_json::from_str(&content).map_err(|e| format!("auth.json unreadable: {e}"))?;
        let tokens = auth.get("tokens").ok_or("auth.json has no tokens")?;
        let token = tokens
            .get("access_token")
            .and_then(|v| v.as_str())
            .ok_or("auth.json has no access_token")?
            .trim()
            .to_string();
        let account = tokens
            .get("account_id")
            .and_then(|v| v.as_str())
            .unwrap_or("")
            .trim()
            .to_string();
        if account.is_empty() {
            return Err("auth.json has no account_id".into());
        }
        Ok((token, account, auth))
    };

    let (mut token, mut account, mut auth) = read_auth()?;
    let exp = jwt_exp_ms(&token).unwrap_or(0);
    if expires_soon_ms(exp) {
        let _ = codex_refresh_tokens();
        if let Ok((t, a, au)) = read_auth() {
            token = t;
            account = a;
            auth = au;
        }
    }

    let call = |tok: &str, acct: &str, url: &str| {
        let auth_header = format!("Bearer {tok}");
        http_get(
            url,
            &[
                ("Authorization", &auth_header),
                ("ChatGPT-Account-Id", acct),
                ("Accept", "application/json"),
                ("User-Agent", "codex_cli_rs"),
                ("originator", "Codex Desktop"),
                ("OAI-Product-Sku", "CODEX"),
            ],
        )
    };

    let usage_url = "https://chatgpt.com/backend-api/wham/usage";
    let (mut status, mut body_text) = call(&token, &account, usage_url);
    if status == 401 || status == 403 {
        if codex_refresh_tokens().unwrap_or(false) {
            if let Ok((t, a, au)) = read_auth() {
                token = t;
                account = a;
                auth = au;
                let r = call(&token, &account, usage_url);
                status = r.0;
                body_text = r.1;
            }
        }
    }
    if status == 0 {
        return Ok(serde_json::json!({ "status": 0, "error": body_text }));
    }
    let body: serde_json::Value =
        serde_json::from_str(&body_text).unwrap_or(serde_json::Value::String(body_text));
    let plan = body
        .get("plan_type")
        .cloned()
        .unwrap_or(serde_json::Value::Null);
    let last_refresh = auth
        .get("last_refresh")
        .cloned()
        .unwrap_or(serde_json::Value::Null);

    // Banked rate-limit resets (usable later without waiting for the window).
    // Detailed list: GET …/wham/rate-limit-reset-credits. Usage body only has
    // available_count — still enough for a count if the detail call fails.
    let mut banked = serde_json::json!({
        "available": body
            .pointer("/rate_limit_reset_credits/available_count")
            .and_then(|v| v.as_i64())
            .unwrap_or(0),
        "totalEarned": 0,
        "nextExpiresAt": serde_json::Value::Null,
        "source": "usage",
    });
    if status == 200 {
        let (bc_status, bc_text) = call(
            &token,
            &account,
            "https://chatgpt.com/backend-api/wham/rate-limit-reset-credits",
        );
        if bc_status == 200 {
            if let Ok(bc) = serde_json::from_str::<serde_json::Value>(&bc_text) {
                let available = bc
                    .get("available_count")
                    .and_then(|v| v.as_i64())
                    .unwrap_or(0);
                let total_earned = bc
                    .get("total_earned_count")
                    .and_then(|v| v.as_i64())
                    .unwrap_or(0);
                // Soonest expiry among available banked resets.
                let mut next_exp: Option<i64> = None;
                if let Some(arr) = bc.get("credits").and_then(|c| c.as_array()) {
                    for c in arr {
                        let st = c
                            .get("status")
                            .and_then(|s| s.as_str())
                            .unwrap_or("")
                            .to_ascii_lowercase();
                        if st != "available" {
                            continue;
                        }
                        if let Some(exp_s) = c.get("expires_at").and_then(|e| e.as_str()) {
                            // Strip offset / fraction: parse_iso_ms handles
                            // "…Z" and "….123Z" via the pre-dot split.
                            let cleaned = exp_s
                                .split('+')
                                .next()
                                .unwrap_or(exp_s)
                                .trim_end_matches('Z');
                            if let Some(ms) = parse_iso_ms(cleaned) {
                                next_exp = Some(match next_exp {
                                    Some(cur) => cur.min(ms),
                                    None => ms,
                                });
                            }
                        }
                    }
                }
                banked = serde_json::json!({
                    "available": available,
                    "totalEarned": total_earned,
                    "nextExpiresAt": next_exp,
                    "source": "rate-limit-reset-credits",
                });
            }
        }
    }

    Ok(serde_json::json!({
        "status": status,
        "body": body,
        "meta": {
            "plan": plan,
            "lastRefresh": last_refresh,
            "tokenExpiresAt": jwt_exp_ms(&token),
            "source": "wham",
            "bankedResets": banked,
        }
    }))
}

#[tauri::command]
async fn fetch_codex_usage(
    app: tauri::AppHandle,
    force: Option<bool>,
) -> Result<serde_json::Value, String> {
    let cache = usage_cache_path(&app);
    let force = force.unwrap_or(false);
    tauri::async_runtime::spawn_blocking(move || {
        cached_usage_fetch(cache, "codex", force, fetch_codex_usage_blocking)
    })
    .await
    .map_err(|e| e.to_string())?
}

// --- Grok ---
// ~/.grok/auth.json shape: { "<issuer>::<uuid>": { "key", "refresh_token",
// "expires_at", "oidc_client_id", ... } }
// Live meter: GET cli-chat-proxy.grok.com/v1/billing?format=credits
// Refresh: POST https://auth.x.ai/oauth2/token

fn grok_home() -> Option<std::path::PathBuf> {
    if let Some(dir) = std::env::var_os("GROK_HOME") {
        return Some(std::path::PathBuf::from(dir));
    }
    std::env::var_os("USERPROFILE").map(|h| std::path::PathBuf::from(h).join(".grok"))
}

fn grok_auth_path() -> Option<std::path::PathBuf> {
    grok_home().map(|h| h.join("auth.json"))
}

fn grok_billing_from_log() -> Option<(String, serde_json::Value, serde_json::Value)> {
    let path = grok_home()?.join("logs").join("unified.jsonl");
    let mut f = std::fs::File::open(&path).ok()?;
    use std::io::{Read, Seek, SeekFrom};
    let len = f.metadata().ok()?.len();
    f.seek(SeekFrom::Start(len.saturating_sub(512 * 1024)))
        .ok()?;
    let mut bytes = Vec::new();
    f.read_to_end(&mut bytes).ok()?;
    let text = String::from_utf8_lossy(&bytes);
    for line in text.lines().rev() {
        if !line.contains("billing: fetched credits config") {
            continue;
        }
        if let Ok(v) = serde_json::from_str::<serde_json::Value>(line) {
            if let Some(config) = v.get("ctx").and_then(|c| c.get("config")) {
                let ts = v
                    .get("ts")
                    .and_then(|t| t.as_str())
                    .unwrap_or_default()
                    .to_string();
                let tier = v
                    .get("ctx")
                    .and_then(|c| c.get("subscriptionTier"))
                    .cloned()
                    .unwrap_or(serde_json::Value::Null);
                return Some((ts, config.clone(), tier));
            }
        }
    }
    None
}

fn grok_read_auth() -> Result<(String, String, serde_json::Value, serde_json::Value), String> {
    // Returns (entry_key, access_token, entry, full_auth)
    let path = grok_auth_path().ok_or("no home directory")?;
    let content = std::fs::read_to_string(&path)
        .map_err(|_| format!("not signed in (no {})", path.display()))?;
    let auth: serde_json::Value =
        serde_json::from_str(&content).map_err(|e| format!("auth.json unreadable: {e}"))?;
    let (key, entry) = auth
        .as_object()
        .and_then(|o| o.iter().next().map(|(k, v)| (k.clone(), v.clone())))
        .ok_or_else(|| "auth.json has no credential entry".to_string())?;
    let token = entry
        .get("key")
        .and_then(|v| v.as_str())
        .ok_or("auth.json entry has no key")?
        .trim()
        .to_string();
    Ok((key, token, entry, auth))
}

fn grok_refresh_tokens() -> Result<bool, String> {
    let path = grok_auth_path().ok_or("no home directory")?;
    let (entry_key, _token, entry, mut auth) = grok_read_auth()?;
    let refresh = entry
        .get("refresh_token")
        .and_then(|v| v.as_str())
        .unwrap_or("")
        .trim()
        .to_string();
    let client_id = entry
        .get("oidc_client_id")
        .and_then(|v| v.as_str())
        .unwrap_or("")
        .trim()
        .to_string();
    if refresh.is_empty() || client_id.is_empty() {
        return Ok(false);
    }
    let form = format!(
        "grant_type=refresh_token&refresh_token={}&client_id={}",
        urlencoding_minimal(&refresh),
        urlencoding_minimal(&client_id)
    );
    let (status, body_text) = http_post_form("https://auth.x.ai/oauth2/token", &form, &[]);
    if status != 200 {
        return Ok(false);
    }
    let body: serde_json::Value = match serde_json::from_str(&body_text) {
        Ok(v) => v,
        Err(_) => return Ok(false),
    };
    let access = match body.get("access_token").and_then(|v| v.as_str()) {
        Some(t) if !t.is_empty() => t.to_string(),
        _ => return Ok(false),
    };
    let obj = auth
        .as_object_mut()
        .and_then(|o| o.get_mut(&entry_key))
        .and_then(|v| v.as_object_mut())
        .ok_or("auth entry vanished")?;
    obj.insert("key".into(), serde_json::Value::String(access));
    if let Some(rt) = body.get("refresh_token").and_then(|v| v.as_str()) {
        obj.insert("refresh_token".into(), serde_json::Value::String(rt.into()));
    }
    if let Some(exp) = body.get("expires_in").and_then(|v| v.as_i64()) {
        let ms = now_ms() + exp * 1000;
        obj.insert(
            "expires_at".into(),
            serde_json::Value::String(format_rfc3339_utc(ms / 1000)),
        );
    }
    atomic_write_json(&path, &auth)?;
    Ok(true)
}

fn grok_http_get(token: &str, url: &str) -> (u16, String) {
    let auth_header = format!("Bearer {token}");
    http_get(
        url,
        &[
            ("Authorization", &auth_header),
            ("X-XAI-Token-Auth", "xai-grok-cli"),
            ("Accept", "application/json"),
            ("User-Agent", "grok-cli/0.2.93"),
            ("x-grok-client-version", "0.2.93"),
        ],
    )
}

fn fetch_grok_usage_blocking() -> Result<serde_json::Value, String> {
    let log_plan = grok_billing_from_log()
        .map(|(_, _, tier)| tier)
        .unwrap_or(serde_json::Value::Null);

    // Ensure we have a fresh access token when possible.
    if let Ok((_k, token, entry, _auth)) = grok_read_auth() {
        let exp = entry
            .get("expires_at")
            .and_then(|v| v.as_str())
            .and_then(parse_iso_ms)
            .or_else(|| jwt_exp_ms(&token))
            .unwrap_or(0);
        if expires_soon_ms(exp) {
            let _ = grok_refresh_tokens();
        }
    }

    if let Ok((_k, mut token, mut entry, _auth)) = grok_read_auth() {
        let (mut status, mut body_text) = grok_http_get(
            &token,
            "https://cli-chat-proxy.grok.com/v1/billing?format=credits",
        );
        if status == 401 || status == 403 {
            if grok_refresh_tokens().unwrap_or(false) {
                if let Ok((_k2, t, e, _)) = grok_read_auth() {
                    token = t;
                    entry = e;
                    let r = grok_http_get(
                        &token,
                        "https://cli-chat-proxy.grok.com/v1/billing?format=credits",
                    );
                    status = r.0;
                    body_text = r.1;
                }
            }
        }
        if status == 200 {
            if let Ok(body) = serde_json::from_str::<serde_json::Value>(&body_text) {
                let mut plan = log_plan.clone();
                if plan.is_null() {
                    let (s_status, s_text) =
                        grok_http_get(&token, "https://cli-chat-proxy.grok.com/v1/settings");
                    if s_status == 200 {
                        if let Ok(settings) = serde_json::from_str::<serde_json::Value>(&s_text) {
                            plan = settings
                                .get("subscription_tier_display")
                                .cloned()
                                .unwrap_or(serde_json::Value::Null);
                        }
                    }
                }
                return Ok(serde_json::json!({
                    "status": 200,
                    "body": body,
                    "meta": {
                        "plan": plan,
                        "tokenExpiresAt": entry.get("expires_at").cloned().unwrap_or(serde_json::Value::Null),
                        "source": "rest-credits",
                    }
                }));
            }
        }
        if status == 401 || status == 403 {
            return Ok(serde_json::json!({
                "status": status,
                "body": serde_json::from_str::<serde_json::Value>(&body_text)
                    .unwrap_or(serde_json::Value::String(body_text)),
                "meta": {
                    "plan": log_plan,
                    "tokenExpiresAt": entry.get("expires_at").cloned().unwrap_or(serde_json::Value::Null),
                    "source": "rest-credits",
                }
            }));
        }
        if status == 0 {
            if let Some((ts, config, tier)) = grok_billing_from_log() {
                return Ok(serde_json::json!({
                    "status": 200,
                    "body": { "config": config },
                    "meta": { "plan": tier, "dataTs": ts, "source": "cli-log" }
                }));
            }
            return Ok(serde_json::json!({ "status": 0, "error": body_text }));
        }
    }

    if let Some((ts, config, tier)) = grok_billing_from_log() {
        return Ok(serde_json::json!({
            "status": 200,
            "body": { "config": config },
            "meta": { "plan": tier, "dataTs": ts, "source": "cli-log" }
        }));
    }

    let (_k, token, entry, _auth) = grok_read_auth()?;
    let (status, body_text) = grok_http_get(&token, "https://cli-chat-proxy.grok.com/v1/billing");
    if status == 0 {
        return Ok(serde_json::json!({ "status": 0, "error": body_text }));
    }
    let body: serde_json::Value =
        serde_json::from_str(&body_text).unwrap_or(serde_json::Value::String(body_text));
    let mut plan = log_plan;
    if plan.is_null() && status == 200 {
        let (s_status, s_text) =
            grok_http_get(&token, "https://cli-chat-proxy.grok.com/v1/settings");
        if s_status == 200 {
            if let Ok(settings) = serde_json::from_str::<serde_json::Value>(&s_text) {
                plan = settings
                    .get("subscription_tier_display")
                    .cloned()
                    .unwrap_or(serde_json::Value::Null);
            }
        }
    }
    Ok(serde_json::json!({
        "status": status,
        "body": body,
        "meta": {
            "plan": plan,
            "tokenExpiresAt": entry.get("expires_at").cloned().unwrap_or(serde_json::Value::Null),
            "source": "rest",
        }
    }))
}

#[tauri::command]
async fn fetch_grok_usage(
    app: tauri::AppHandle,
    force: Option<bool>,
) -> Result<serde_json::Value, String> {
    let cache = usage_cache_path(&app);
    let force = force.unwrap_or(false);
    tauri::async_runtime::spawn_blocking(move || {
        cached_usage_fetch(cache, "grok", force, fetch_grok_usage_blocking)
    })
    .await
    .map_err(|e| e.to_string())?
}

// --- Grok Workers job ledger ---
// Jobs land in %USERPROFILE%\.grok-workers\jobs\ as <id>.json plus sibling
// .out/.err/.report files. The sidebar panel lists them with orphan detection:
// ledger status "running" but pid dead (or alive but not grok.exe) → "orphaned"
// (the spawning wrapper died before stamping a final status). No auth reads —
// only the job ledger + tasklist/taskkill.

fn workers_jobs_dir() -> Option<std::path::PathBuf> {
    std::env::var_os("USERPROFILE").map(|h| {
        std::path::PathBuf::from(h)
            .join(".grok-workers")
            .join("jobs")
    })
}

// One tasklist per list/cancel call. CREATE_NO_WINDOW is mandatory in this GUI
// app — without it a console window flashes over the UI on every poll.
fn running_grok_pids() -> std::collections::HashSet<u32> {
    use std::os::windows::process::CommandExt;
    const CREATE_NO_WINDOW: u32 = 0x08000000;
    let mut set = std::collections::HashSet::new();
    let output = std::process::Command::new("tasklist")
        .args(["/FO", "CSV", "/NH", "/FI", "IMAGENAME eq grok.exe"])
        .creation_flags(CREATE_NO_WINDOW)
        .output();
    let Ok(out) = output else {
        return set;
    };
    let text = String::from_utf8_lossy(&out.stdout);
    for line in text.lines() {
        let line = line.trim();
        // When the filter matches nothing, tasklist prints an INFO line instead
        // of CSV — skip anything that isn't a quoted row.
        if !line.starts_with('"') {
            continue;
        }
        // "image","pid","session","session#","mem" → split on " yields
        // odd indices as field values (1=image, 3=pid).
        let parts: Vec<&str> = line.split('"').collect();
        if parts.len() >= 4 {
            if let Ok(pid) = parts[3].parse::<u32>() {
                set.insert(pid);
            }
        }
    }
    set
}

fn list_worker_jobs_blocking(limit: u32) -> serde_json::Value {
    let Some(dir) = workers_jobs_dir() else {
        return serde_json::json!([]);
    };
    if !dir.is_dir() {
        return serde_json::json!([]);
    }
    let grok_pids = running_grok_pids();
    // Timestamp-prefixed ids (yyyyMMdd-HHmmss-xxxx): descending filename sort
    // is newest-first; apply limit after sorting.
    let mut ids: Vec<String> = match std::fs::read_dir(&dir) {
        Ok(rd) => rd
            .flatten()
            .filter_map(|ent| {
                let path = ent.path();
                if path.extension().and_then(|e| e.to_str()) != Some("json") {
                    return None;
                }
                path.file_stem()
                    .and_then(|s| s.to_str())
                    .map(|s| s.to_string())
            })
            .collect(),
        Err(_) => return serde_json::json!([]),
    };
    ids.sort();
    ids.reverse();

    let mut jobs = Vec::new();
    for id in ids {
        if jobs.len() >= limit as usize {
            break;
        }
        let path = dir.join(format!("{id}.json"));
        let Ok(text) = std::fs::read_to_string(&path) else {
            continue;
        };
        let Ok(v) = serde_json::from_str::<serde_json::Value>(&text) else {
            continue;
        };

        let pid_val = v.get("pid").cloned().unwrap_or(serde_json::Value::Null);
        let pid_num = pid_val.as_u64().map(|p| p as u32);

        let mut status = v
            .get("status")
            .and_then(|s| s.as_str())
            .unwrap_or("")
            .to_string();
        // Orphan: stamped running but the process is gone / not grok.
        if status == "running" {
            let alive_grok = pid_num.map(|p| grok_pids.contains(&p)).unwrap_or(false);
            if !alive_grok {
                status = "orphaned".to_string();
            }
        }

        // Older ledger entries lack reportPresent — fall back to a disk check.
        let report_present = match v.get("reportPresent").and_then(|x| x.as_bool()) {
            Some(b) => b,
            None => dir.join(format!("{id}.report.txt")).is_file(),
        };

        let job_id = v
            .get("id")
            .and_then(|x| x.as_str())
            .unwrap_or(&id)
            .to_string();

        jobs.push(serde_json::json!({
            "id": job_id,
            "label": v.get("label").and_then(|x| x.as_str()).unwrap_or(""),
            "status": status,
            "exitCode": v.get("exitCode").cloned().unwrap_or(serde_json::Value::Null),
            "durationSec": v.get("durationSec").cloned().unwrap_or(serde_json::Value::Null),
            "startedAt": v.get("startedAt").and_then(|x| x.as_str()).unwrap_or(""),
            "endedAt": v.get("endedAt").cloned().unwrap_or(serde_json::Value::Null),
            "sessionId": v.get("sessionId").and_then(|x| x.as_str()).unwrap_or(""),
            "cwd": v.get("cwd").and_then(|x| x.as_str()).unwrap_or(""),
            "pid": pid_val,
            "reportPresent": report_present,
            "model": v.get("model").and_then(|x| x.as_str()).unwrap_or(""),
        }));
    }
    serde_json::Value::Array(jobs)
}

#[tauri::command]
async fn list_worker_jobs(limit: u32) -> Result<serde_json::Value, String> {
    tauri::async_runtime::spawn_blocking(move || list_worker_jobs_blocking(limit))
        .await
        .map_err(|e| e.to_string())
}

fn get_worker_report_blocking(id: String) -> String {
    // Path-traversal guard: id is a ledger stem, never a path fragment.
    if id.is_empty() || id.contains(['/', '\\', '.']) || id.contains("..") {
        return String::new();
    }
    let Some(dir) = workers_jobs_dir() else {
        return String::new();
    };
    let report = dir.join(format!("{id}.report.txt"));
    if report.is_file() {
        return std::fs::read_to_string(&report).unwrap_or_default();
    }
    let out = dir.join(format!("{id}.out.txt"));
    if out.is_file() {
        let text = std::fs::read_to_string(&out).unwrap_or_default();
        // Last 2500 chars of the log when no formal report exists.
        let n = text.chars().count();
        if n > 2500 {
            return text.chars().skip(n - 2500).collect();
        }
        return text;
    }
    String::new()
}

#[tauri::command]
async fn get_worker_report(id: String) -> Result<String, String> {
    tauri::async_runtime::spawn_blocking(move || get_worker_report_blocking(id))
        .await
        .map_err(|e| e.to_string())
}

fn cancel_worker_job_blocking(pid: u32) -> bool {
    // Name-check first: only kill if tasklist says this pid is grok.exe.
    // Missing or mismatched process → false, never an Err.
    if !running_grok_pids().contains(&pid) {
        return false;
    }
    use std::os::windows::process::CommandExt;
    const CREATE_NO_WINDOW: u32 = 0x08000000;
    let status = std::process::Command::new("taskkill")
        .args(["/PID", &pid.to_string(), "/T", "/F"])
        .creation_flags(CREATE_NO_WINDOW)
        .status();
    matches!(status, Ok(s) if s.success())
}

#[tauri::command]
async fn cancel_worker_job(pid: u32) -> Result<bool, String> {
    tauri::async_runtime::spawn_blocking(move || cancel_worker_job_blocking(pid))
        .await
        .map_err(|e| e.to_string())
}

fn worker_helper_path() -> Result<PathBuf, String> {
    let current = std::env::current_exe().map_err(|e| e.to_string())?;
    let directory = current
        .parent()
        .ok_or_else(|| "TerminalApp executable has no parent directory".to_string())?;
    let helper = directory.join("terminalapp-worker.exe");
    if helper.is_file() {
        Ok(helper)
    } else {
        Err(format!("Worker helper is not installed beside TerminalApp: {}", helper.display()))
    }
}

#[tauri::command(rename_all = "camelCase")]
async fn worker_broker_call(
    operation: String,
    payload: Option<serde_json::Value>,
) -> Result<serde_json::Value, String> {
    let helper = worker_helper_path()?;
    tauri::async_runtime::spawn_blocking(move || {
        terminal_app::worker_broker::control::broker_request(
            &helper,
            &operation,
            payload.unwrap_or_else(|| serde_json::json!({})),
        )
    })
    .await
    .map_err(|e| e.to_string())?
}

// (The live model-catalog fetchers that lived here — fetch_models + helpers,
// feeding the sidebar Models & effort panel — were removed with that panel
// 2026-07-09. The app never injects model/effort flags into a spawn; each
// CLI's own /model choice is the only authority.)

#[tauri::command]
fn open_config(app: tauri::AppHandle) -> Result<(), String> {
    let user_config = user_config_path(&app)?;
    open::that(&user_config).map_err(|e| e.to_string())
}

#[tauri::command(rename_all = "camelCase")]
#[allow(clippy::too_many_arguments)] // Tauri maps these top-level IPC fields by name.
fn pty_spawn(
    app: tauri::AppHandle,
    state: State<'_, AppState>,
    tab_id: u32,
    command: String,
    mut args: Vec<String>,
    profile_key: Option<String>,
    cwd: Option<String>,
    env: Option<HashMap<String, String>>,
    cols: u16,
    rows: u16,
) -> Result<(), String> {
    resolve_stock_codex_launch(profile_key.as_deref(), &command, &mut args)?;

    let pty_system = NativePtySystem::default();
    let pair = pty_system
        .openpty(PtySize {
            rows,
            cols,
            pixel_width: 0,
            pixel_height: 0,
        })
        .map_err(|e| e.to_string())?;

    let mut cmd = CommandBuilder::new(&command);
    for a in &args {
        cmd.arg(a);
    }
    if let Some(cwd) = cwd {
        cmd.cwd(cwd);
    }
    if let Some(env_map) = env {
        for (k, v) in env_map {
            cmd.env(k, v);
        }
    }

    let mut child = pair.slave.spawn_command(cmd).map_err(|e| e.to_string())?;
    drop(pair.slave);

    let writer = pair.master.take_writer().map_err(|e| e.to_string())?;
    let mut reader = pair.master.try_clone_reader().map_err(|e| e.to_string())?;
    let child_killer = child.clone_killer();

    // Reader thread -> emit data events
    let app_handle = app.clone();
    let data_event = format!("pty-data-{}", tab_id);
    std::thread::spawn(move || {
        let mut buf = [0u8; 8192];
        // A multi-byte UTF-8 sequence can be split across read() calls; decoding
        // each chunk independently would emit U+FFFD garbage for glyphs like
        // box-drawing chars and the TUI spinners. Carry the incomplete tail over.
        let mut pending: Vec<u8> = Vec::new();
        loop {
            match reader.read(&mut buf) {
                Ok(0) => break,
                Ok(n) => {
                    pending.extend_from_slice(&buf[..n]);
                    let text = match std::str::from_utf8(&pending) {
                        Ok(s) => {
                            let s = s.to_string();
                            pending.clear();
                            s
                        }
                        Err(e) if e.error_len().is_none() => {
                            // Valid so far but truncated mid-sequence: emit the
                            // complete prefix, keep the partial bytes for next read.
                            let valid = e.valid_up_to();
                            let s = String::from_utf8_lossy(&pending[..valid]).into_owned();
                            pending.drain(..valid);
                            s
                        }
                        Err(_) => {
                            let s = String::from_utf8_lossy(&pending).into_owned();
                            pending.clear();
                            s
                        }
                    };
                    if !text.is_empty() && app_handle.emit(&data_event, text).is_err() {
                        break;
                    }
                }
                Err(_) => break,
            }
        }
        if !pending.is_empty() {
            let _ = app_handle.emit(&data_event, String::from_utf8_lossy(&pending).into_owned());
        }
    });

    // Wait thread -> emit exit event
    let app_handle2 = app.clone();
    let exit_event = format!("pty-exit-{}", tab_id);
    std::thread::spawn(move || {
        let _ = child.wait();
        let _ = app_handle2.emit(&exit_event, ());
    });

    state.ptys.lock().insert(
        tab_id,
        PtyHandle {
            master: pair.master,
            child_killer,
            writer,
        },
    );

    Ok(())
}

#[tauri::command(rename_all = "camelCase")]
fn pty_write(state: State<'_, AppState>, tab_id: u32, data: String) -> Result<(), String> {
    let mut ptys = state.ptys.lock();
    if let Some(handle) = ptys.get_mut(&tab_id) {
        handle
            .writer
            .write_all(data.as_bytes())
            .map_err(|e| e.to_string())?;
        let _ = handle.writer.flush();
    }
    Ok(())
}

#[tauri::command(rename_all = "camelCase")]
fn pty_resize(state: State<'_, AppState>, tab_id: u32, cols: u16, rows: u16) -> Result<(), String> {
    let ptys = state.ptys.lock();
    if let Some(handle) = ptys.get(&tab_id) {
        handle
            .master
            .resize(PtySize {
                rows,
                cols,
                pixel_width: 0,
                pixel_height: 0,
            })
            .map_err(|e| e.to_string())?;
    }
    Ok(())
}

#[tauri::command(rename_all = "camelCase")]
fn pty_kill(state: State<'_, AppState>, tab_id: u32) -> Result<(), String> {
    let mut ptys = state.ptys.lock();
    if let Some(mut handle) = ptys.remove(&tab_id) {
        let _ = handle.child_killer.kill();
    }
    Ok(())
}

// Embed per-profile icons so the running window/taskbar entry uses the right one.
const ICON_CLAUDE: &[u8] = include_bytes!("../icons/claude.ico");
const ICON_CODEX: &[u8] = include_bytes!("../icons/codex.ico");
const ICON_GROK: &[u8] = include_bytes!("../icons/grok.ico");
const ICON_OPENCODE: &[u8] = include_bytes!("../icons/opencode.ico");
const ICON_DEFAULT: &[u8] = include_bytes!("../icons/icon.ico");

fn main() {
    tauri::Builder::default()
        .manage(AppState {
            ptys: Mutex::new(HashMap::new()),
        })
        .invoke_handler(tauri::generate_handler![
            get_profile,
            load_config,
            save_config_patch,
            detect_profile_availability,
            open_config,
            pick_folder,
            dir_exists,
            fetch_usage,
            fetch_codex_usage,
            fetch_grok_usage,
            list_worker_jobs,
            get_worker_report,
            cancel_worker_job,
            worker_broker_call,
            clipboard_set_text,
            clipboard_get_text,
            clipboard_get_files,
            clipboard_get_image_file,
            pty_spawn,
            pty_write,
            pty_resize,
            pty_kill,
        ])
        .on_window_event(|window, event| {
            if let tauri::WindowEvent::CloseRequested { .. } = event {
                // Kill shells before the process exits: std::process::exit skips
                // Drop, so the ConPTY never closes and children (grok/claude/
                // codex CLIs) would survive as orphans.
                let state: State<AppState> = window.state();
                let mut ptys = state.ptys.lock();
                for (_, mut handle) in ptys.drain() {
                    let _ = handle.child_killer.kill();
                }
            }
        })
        .setup(|app| {
            cleanup_old_clip_images();
            let profile = get_profile();
            let icon_bytes: &[u8] = match profile.as_str() {
                "claude" => ICON_CLAUDE,
                "codex" => ICON_CODEX,
                "grok" => ICON_GROK,
                "opencode" => ICON_OPENCODE,
                _ => ICON_DEFAULT,
            };
            if let Some(window) = app.get_webview_window("main") {
                if let Ok(image) = tauri::image::Image::from_bytes(icon_bytes) {
                    let _ = window.set_icon(image);
                }
            }
            Ok(())
        })
        .run(tauri::generate_context!())
        .expect("error while running tauri application");
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::{Arc, Barrier};

    struct TestDirectory(PathBuf);

    impl TestDirectory {
        fn new(label: &str) -> Self {
            let sequence = CONFIG_FILE_SEQUENCE.fetch_add(1, Ordering::Relaxed);
            let path = std::env::temp_dir().join(format!(
                "terminal-app-{label}-{}-{sequence}",
                std::process::id()
            ));
            std::fs::create_dir_all(&path).expect("create test directory");
            Self(path)
        }

        fn config_path(&self) -> PathBuf {
            self.0.join("config.json")
        }
    }

    impl Drop for TestDirectory {
        fn drop(&mut self) {
            let _ = std::fs::remove_dir_all(&self.0);
        }
    }

    #[test]
    fn malformed_config_is_backed_up_before_recovery() {
        let directory = TestDirectory::new("malformed-config");
        let config_path = directory.config_path();
        let malformed = br#"{"fontSize": 17"#;
        std::fs::write(&config_path, malformed).expect("seed malformed config");

        let recovered = load_config_at_path(&config_path).expect("recover config");
        assert!(recovered.is_object());
        assert!(recovered["profiles"].get("cline").is_none());
        serde_json::from_slice::<serde_json::Value>(
            &std::fs::read(&config_path).expect("read recovered config"),
        )
        .expect("recovered config is valid JSON");

        let backups: Vec<PathBuf> = std::fs::read_dir(&directory.0)
            .expect("read test directory")
            .flatten()
            .map(|entry| entry.path())
            .filter(|path| path.extension().is_some_and(|extension| extension == "bak"))
            .collect();
        assert_eq!(backups.len(), 1);
        assert_eq!(std::fs::read(&backups[0]).expect("read backup"), malformed);
    }

    #[test]
    fn non_object_config_roots_are_backed_up_before_recovery() {
        let cases: [(&str, &[u8]); 2] = [
            ("null-config", b"null"),
            ("array-config", br#"[{"fontSize":17}]"#),
        ];

        for (label, original) in cases {
            let directory = TestDirectory::new(label);
            let config_path = directory.config_path();
            std::fs::write(&config_path, original).expect("seed non-object config");

            let recovered = load_config_at_path(&config_path).expect("recover config");
            assert!(recovered.is_object(), "case {label}");
            let persisted: serde_json::Value = serde_json::from_slice(
                &std::fs::read(&config_path).expect("read recovered config"),
            )
            .expect("recovered config is valid JSON");
            assert!(persisted.is_object(), "case {label}");

            let backups: Vec<PathBuf> = std::fs::read_dir(&directory.0)
                .expect("read test directory")
                .flatten()
                .map(|entry| entry.path())
                .filter(|path| path.extension().is_some_and(|extension| extension == "bak"))
                .collect();
            assert_eq!(backups.len(), 1, "case {label}");
            assert_eq!(
                std::fs::read(&backups[0]).expect("read backup"),
                original,
                "case {label}"
            );
        }
    }

    #[test]
    fn concurrent_config_patches_do_not_overwrite_each_other() {
        const WRITERS: usize = 12;
        let directory = TestDirectory::new("concurrent-config");
        let config_path = directory.config_path();
        load_config_at_path(&config_path).expect("seed config");
        let barrier = Arc::new(Barrier::new(WRITERS));

        let handles: Vec<_> = (0..WRITERS)
            .map(|index| {
                let config_path = config_path.clone();
                let barrier = Arc::clone(&barrier);
                std::thread::spawn(move || {
                    let key = format!("writer{index}");
                    let mut values = serde_json::Map::new();
                    values.insert(key, serde_json::json!(index));
                    let patch = serde_json::json!({
                        "concurrentTest": serde_json::Value::Object(values)
                    });
                    barrier.wait();
                    save_config_patch_at_path(&config_path, &patch, None).expect("save patch");
                })
            })
            .collect();
        for handle in handles {
            handle.join().expect("writer thread");
        }

        let final_config = load_config_at_path(&config_path).expect("load merged config");
        for index in 0..WRITERS {
            assert_eq!(
                final_config["concurrentTest"][format!("writer{index}")],
                serde_json::json!(index)
            );
        }
        let has_temporary_file = std::fs::read_dir(&directory.0)
            .expect("read test directory")
            .flatten()
            .any(|entry| entry.file_name().to_string_lossy().contains(".tmp-"));
        assert!(!has_temporary_file);
    }

    #[test]
    fn concurrent_stale_base_array_additions_all_survive() {
        const WRITERS: usize = 6;
        let directory = TestDirectory::new("concurrent-array-config");
        let config_path = directory.config_path();
        let base = save_config_patch_at_path(
            &config_path,
            &serde_json::json!({
                "workspaces": [],
                "recentFolders": [],
                "workersHidden": []
            }),
            None,
        )
        .expect("seed array config");
        let base = Arc::new(base);
        let barrier = Arc::new(Barrier::new(WRITERS));

        let handles: Vec<_> = (0..WRITERS)
            .map(|index| {
                let config_path = config_path.clone();
                let base = Arc::clone(&base);
                let barrier = Arc::clone(&barrier);
                std::thread::spawn(move || {
                    let patch = serde_json::json!({
                        "workspaces": [{
                            "id": format!("ws-{index}"),
                            "lastUsed": index + 1
                        }],
                        "recentFolders": [format!(r"D:\Project-{index}")],
                        "workersHidden": [format!("job-{index}")]
                    });
                    barrier.wait();
                    save_config_patch_at_path(&config_path, &patch, Some(base.as_ref()))
                        .expect("save stale-base array patch");
                })
            })
            .collect();
        for handle in handles {
            handle.join().expect("array writer thread");
        }

        let final_config = load_config_at_path(&config_path).expect("load merged arrays");
        let workspace_ids: std::collections::HashSet<&str> = final_config["workspaces"]
            .as_array()
            .expect("workspaces array")
            .iter()
            .filter_map(workspace_id)
            .collect();
        let recent_folders: std::collections::HashSet<String> = final_config["recentFolders"]
            .as_array()
            .expect("recent folders array")
            .iter()
            .filter_map(serde_json::Value::as_str)
            .map(str::to_lowercase)
            .collect();
        let hidden_ids: std::collections::HashSet<&str> = final_config["workersHidden"]
            .as_array()
            .expect("workers hidden array")
            .iter()
            .filter_map(serde_json::Value::as_str)
            .collect();
        for index in 0..WRITERS {
            assert!(workspace_ids.contains(format!("ws-{index}").as_str()));
            assert!(recent_folders.contains(&format!(r"d:\project-{index}")));
            assert!(hidden_ids.contains(format!("job-{index}").as_str()));
        }
    }

    #[test]
    fn stale_array_deletes_preserve_unseen_concurrent_additions() {
        let directory = TestDirectory::new("stale-array-delete");
        let config_path = directory.config_path();
        let workspace_a = serde_json::json!({ "id": "ws-a", "lastUsed": 10 });
        let workspace_b = serde_json::json!({ "id": "ws-b", "lastUsed": 20 });
        let workspace_b_concurrent =
            serde_json::json!({ "id": "ws-b", "lastUsed": 25, "name": "concurrent update" });
        let workspace_unseen = serde_json::json!({ "id": "ws-unseen", "lastUsed": 30 });
        let base = save_config_patch_at_path(
            &config_path,
            &serde_json::json!({
                "workspaces": [workspace_b.clone(), workspace_a.clone()],
                "recentFolders": [r"D:\Folder-A", r"D:\Folder-B"],
                "workersHidden": ["job-a", "job-b"]
            }),
            None,
        )
        .expect("seed deletion base");

        save_config_patch_at_path(
            &config_path,
            &serde_json::json!({
                "workspaces": [
                    workspace_unseen.clone(),
                    workspace_b_concurrent,
                    workspace_a.clone()
                ],
                "recentFolders": [r"D:\Unseen", r"D:\Folder-A", r"D:\Folder-B"],
                "workersHidden": ["job-a", "job-b", "job-unseen"]
            }),
            Some(&base),
        )
        .expect("write concurrent additions");

        let final_config = save_config_patch_at_path(
            &config_path,
            &serde_json::json!({
                "workspaces": [workspace_b],
                "recentFolders": [r"D:\Folder-B"],
                "workersHidden": ["job-b"]
            }),
            Some(&base),
        )
        .expect("apply stale deletions");

        let workspace_ids: std::collections::HashSet<&str> = final_config["workspaces"]
            .as_array()
            .expect("workspaces array")
            .iter()
            .filter_map(workspace_id)
            .collect();
        assert_eq!(
            workspace_ids,
            std::collections::HashSet::from(["ws-b", "ws-unseen"])
        );
        let workspace_b_after = final_config["workspaces"]
            .as_array()
            .expect("workspaces array")
            .iter()
            .find(|workspace| workspace_id(workspace) == Some("ws-b"))
            .expect("workspace b retained");
        assert_eq!(workspace_b_after["name"], "concurrent update");
        assert_eq!(workspace_b_after["lastUsed"], 25);

        let recent: Vec<String> = final_config["recentFolders"]
            .as_array()
            .expect("recent folders array")
            .iter()
            .filter_map(serde_json::Value::as_str)
            .map(str::to_lowercase)
            .collect();
        assert_eq!(recent, [r"d:\folder-b", r"d:\unseen"]);

        let hidden: std::collections::HashSet<&str> = final_config["workersHidden"]
            .as_array()
            .expect("workers hidden array")
            .iter()
            .filter_map(serde_json::Value::as_str)
            .collect();
        assert_eq!(
            hidden,
            std::collections::HashSet::from(["job-b", "job-unseen"])
        );
    }

    #[test]
    fn retired_cline_profile_is_removed_without_touching_custom_profiles() {
        let mut config = serde_json::json!({
            "profiles": {
                "cline": { "command": "custom-cline" },
                "myTool": { "command": "my-tool" }
            }
        });
        assert!(merge_defaults(&mut config));
        assert!(config["profiles"].get("cline").is_none());
        assert_eq!(config["profiles"]["myTool"]["command"], "my-tool");
    }

    #[test]
    fn codex_rewrite_only_matches_the_stock_launch_shape() {
        let stock = vec![
            "-NoExit".to_string(),
            "-Command".to_string(),
            "codex".to_string(),
        ];
        assert!(is_stock_codex_launch("powershell.exe", &stock));

        let mut customized = stock.clone();
        customized.push("--resume".to_string());
        assert!(!is_stock_codex_launch("powershell.exe", &customized));
        assert!(!is_stock_codex_launch("pwsh.exe", &stock));
        assert_eq!(
            powershell_invoke_path(Path::new(r"C:\Tools\O'Brien\codex.exe")),
            r"& 'C:\Tools\O''Brien\codex.exe'"
        );
    }

    #[test]
    fn availability_contract_has_only_supported_profiles() {
        let detected = detect_profile_availability();
        let keys: Vec<&str> = detected.keys().map(String::as_str).collect();
        assert_eq!(keys, ["claude", "codex", "default", "grok", "opencode"]);
    }
}
