use std::ffi::OsStr;
use std::hash::{Hash, Hasher};
use std::io;
use std::os::windows::ffi::OsStrExt;
use std::path::Path;
use std::ptr::{null, null_mut};
use std::sync::Arc;
use std::time::{Duration, Instant};

use serde_json::Value;
use uuid::Uuid;
use windows_sys::Win32::Foundation::{
    CloseHandle, GetLastError, LocalFree, ERROR_ALREADY_EXISTS, ERROR_PIPE_BUSY,
    ERROR_PIPE_CONNECTED, GENERIC_READ, GENERIC_WRITE, HANDLE, INVALID_HANDLE_VALUE,
};
use windows_sys::Win32::Security::Authorization::{
    ConvertSidToStringSidW, ConvertStringSecurityDescriptorToSecurityDescriptorW,
};
use windows_sys::Win32::Security::{
    GetLengthSid, GetTokenInformation, TokenUser, PSECURITY_DESCRIPTOR, SECURITY_ATTRIBUTES,
    TOKEN_QUERY, TOKEN_USER,
};
use windows_sys::Win32::Storage::FileSystem::{
    CreateFileW, FlushFileBuffers, ReadFile, WriteFile, FILE_ATTRIBUTE_NORMAL, OPEN_EXISTING,
    PIPE_ACCESS_DUPLEX,
};
use windows_sys::Win32::System::Pipes::{
    ConnectNamedPipe, CreateNamedPipeW, DisconnectNamedPipe, SetNamedPipeHandleState,
    WaitNamedPipeW, PIPE_READMODE_BYTE, PIPE_REJECT_REMOTE_CLIENTS, PIPE_TYPE_BYTE,
    PIPE_UNLIMITED_INSTANCES, PIPE_WAIT,
};
use windows_sys::Win32::System::Threading::{
    CreateMutexW, GetCurrentProcess, OpenProcessToken, ReleaseMutex,
};

use super::model::{BrokerRequest, BrokerResponse, CONTROL_PROTOCOL_VERSION};
use super::scheduler::BrokerRuntime;

const CREATE_NO_WINDOW: u32 = 0x08000000;
const DETACHED_PROCESS: u32 = 0x00000008;
const MAX_FRAME_BYTES: usize = 16 * 1024 * 1024;
/// How long a client waits for a free pipe instance before giving up.
const CLIENT_CONNECT_TIMEOUT: Duration = Duration::from_secs(5);

struct OwnedHandle(HANDLE);

impl Drop for OwnedHandle {
    fn drop(&mut self) {
        if !self.0.is_null() && self.0 != INVALID_HANDLE_VALUE {
            unsafe {
                CloseHandle(self.0);
            }
        }
    }
}

unsafe impl Send for OwnedHandle {}

struct OwnedSecurityDescriptor(PSECURITY_DESCRIPTOR);

impl Drop for OwnedSecurityDescriptor {
    fn drop(&mut self) {
        if !self.0.is_null() {
            unsafe {
                LocalFree(self.0);
            }
        }
    }
}

fn wide(value: impl AsRef<OsStr>) -> Vec<u16> {
    value.as_ref().encode_wide().chain(Some(0)).collect()
}

fn current_user_sid_bytes() -> Option<Vec<u8>> {
    let mut token: HANDLE = null_mut();
    if unsafe { OpenProcessToken(GetCurrentProcess(), TOKEN_QUERY, &mut token) } == 0 {
        return None;
    }
    let token = OwnedHandle(token);
    let mut byte_len = 0u32;
    unsafe {
        GetTokenInformation(token.0, TokenUser, null_mut(), 0, &mut byte_len);
    }
    if byte_len == 0 {
        return None;
    }
    let word_len =
        (byte_len as usize + std::mem::size_of::<usize>() - 1) / std::mem::size_of::<usize>();
    let mut buffer = vec![0usize; word_len];
    if unsafe {
        GetTokenInformation(
            token.0,
            TokenUser,
            buffer.as_mut_ptr().cast(),
            byte_len,
            &mut byte_len,
        )
    } == 0
    {
        return None;
    }
    let token_user = unsafe { &*(buffer.as_ptr().cast::<TOKEN_USER>()) };
    let sid_len = unsafe { GetLengthSid(token_user.User.Sid) } as usize;
    if sid_len == 0 {
        return None;
    }
    let sid = unsafe { std::slice::from_raw_parts(token_user.User.Sid.cast::<u8>(), sid_len) };
    Some(sid.to_vec())
}

fn current_user_sid_scope() -> Option<String> {
    let sid = current_user_sid_bytes()?;
    let mut hasher = std::collections::hash_map::DefaultHasher::new();
    sid.hash(&mut hasher);
    Some(format!("{:016x}", hasher.finish()))
}

fn current_user_sid_string() -> Result<String, String> {
    let sid =
        current_user_sid_bytes().ok_or_else(|| "current user SID is unavailable".to_string())?;
    let mut text = null_mut();
    if unsafe { ConvertSidToStringSidW(sid.as_ptr().cast_mut().cast(), &mut text) } == 0 {
        return Err(format!(
            "could not format current user SID: {}",
            io::Error::last_os_error()
        ));
    }
    let mut length = 0usize;
    while unsafe { *text.add(length) } != 0 {
        length += 1;
    }
    let value = String::from_utf16(unsafe { std::slice::from_raw_parts(text, length) })
        .map_err(|e| e.to_string());
    unsafe {
        LocalFree(text.cast());
    }
    value
}

fn broker_security_descriptor() -> Result<OwnedSecurityDescriptor, String> {
    let sid = current_user_sid_string()?;
    let sddl = wide(format!("D:P(A;;GA;;;SY)(A;;GA;;;{sid})"));
    let mut descriptor = null_mut();
    if unsafe {
        ConvertStringSecurityDescriptorToSecurityDescriptorW(
            sddl.as_ptr(),
            1,
            &mut descriptor,
            null_mut(),
        )
    } == 0
    {
        return Err(format!(
            "could not create broker security descriptor: {}",
            io::Error::last_os_error()
        ));
    }
    Ok(OwnedSecurityDescriptor(descriptor))
}

fn user_scope() -> String {
    // Verification passes an explicit scope so its broker, pipe, and singleton
    // mutex can never collide with — or silently hijack — the real broker and
    // its ledger. Without this the "isolated" verifier would talk to the user's
    // live broker on the SID-derived pipe.
    if let Some(scope) = std::env::var_os("TERMINALAPP_WORKER_TEST_SCOPE") {
        let mut hasher = std::collections::hash_map::DefaultHasher::new();
        scope.hash(&mut hasher);
        return format!("test-{:016x}", hasher.finish());
    }
    current_user_sid_scope().unwrap_or_else(|| {
        let mut hasher = std::collections::hash_map::DefaultHasher::new();
        std::env::var_os("USERDOMAIN").hash(&mut hasher);
        std::env::var_os("USERNAME").hash(&mut hasher);
        std::env::var_os("LOCALAPPDATA").hash(&mut hasher);
        format!("{:016x}", hasher.finish())
    })
}

pub fn pipe_name() -> String {
    format!(r"\\.\pipe\terminalapp-worker-{}", user_scope())
}

fn mutex_name() -> String {
    format!(r"Local\terminalapp-worker-broker-{}", user_scope())
}

/// Connect to the broker pipe, following the documented Win32 client pattern.
///
/// The server runs a single accept loop, so between a client connecting and the
/// loop creating the next instance there is briefly no free instance and
/// `CreateFileW` fails with `ERROR_PIPE_BUSY`. That is expected, not fatal:
/// `WaitNamedPipeW` blocks until an instance frees up and we retry. Without this
/// the busy window surfaces as a spurious failure, and `ensure_broker` misreads
/// it as "no broker running" and starts a redundant one.
fn create_client() -> Result<OwnedHandle, String> {
    let name = wide(pipe_name());
    let deadline = Instant::now() + CLIENT_CONNECT_TIMEOUT;
    loop {
        let handle = unsafe {
            CreateFileW(
                name.as_ptr(),
                GENERIC_READ | GENERIC_WRITE,
                0,
                null(),
                OPEN_EXISTING,
                FILE_ATTRIBUTE_NORMAL,
                null_mut(),
            )
        };
        if handle != INVALID_HANDLE_VALUE {
            let handle = OwnedHandle(handle);
            let mut mode = PIPE_READMODE_BYTE;
            let changed =
                unsafe { SetNamedPipeHandleState(handle.0, &mut mode, null_mut(), null_mut()) };
            if changed == 0 {
                return Err(io::Error::last_os_error().to_string());
            }
            return Ok(handle);
        }
        let code = unsafe { GetLastError() };
        if code != ERROR_PIPE_BUSY {
            // No broker listening (ERROR_FILE_NOT_FOUND) or a real failure:
            // report immediately so ensure_broker can start one.
            return Err(io::Error::from_raw_os_error(code as i32).to_string());
        }
        let remaining = deadline.saturating_duration_since(Instant::now());
        if remaining.is_zero() {
            return Err("worker broker pipe stayed busy".into());
        }
        unsafe {
            WaitNamedPipeW(name.as_ptr(), remaining.as_millis().min(250) as u32);
        }
    }
}

fn read_exact(handle: HANDLE, mut target: &mut [u8]) -> Result<(), String> {
    while !target.is_empty() {
        let mut read = 0u32;
        let ok = unsafe {
            ReadFile(
                handle,
                target.as_mut_ptr().cast(),
                target.len().min(u32::MAX as usize) as u32,
                &mut read,
                null_mut(),
            )
        };
        if ok == 0 || read == 0 {
            return Err(io::Error::last_os_error().to_string());
        }
        target = &mut target[read as usize..];
    }
    Ok(())
}

fn write_all(handle: HANDLE, mut source: &[u8]) -> Result<(), String> {
    while !source.is_empty() {
        let mut written = 0u32;
        let ok = unsafe {
            WriteFile(
                handle,
                source.as_ptr().cast(),
                source.len().min(u32::MAX as usize) as u32,
                &mut written,
                null_mut(),
            )
        };
        if ok == 0 || written == 0 {
            return Err(io::Error::last_os_error().to_string());
        }
        source = &source[written as usize..];
    }
    Ok(())
}

fn read_frame(handle: HANDLE) -> Result<Vec<u8>, String> {
    let mut header = [0u8; 4];
    read_exact(handle, &mut header)?;
    let length = u32::from_le_bytes(header) as usize;
    if length == 0 || length > MAX_FRAME_BYTES {
        return Err(format!("invalid control frame length: {length}"));
    }
    let mut content = vec![0u8; length];
    read_exact(handle, &mut content)?;
    Ok(content)
}

fn write_frame(handle: HANDLE, content: &[u8]) -> Result<(), String> {
    if content.is_empty() || content.len() > MAX_FRAME_BYTES {
        return Err("control frame is empty or too large".into());
    }
    write_all(handle, &(content.len() as u32).to_le_bytes())?;
    write_all(handle, content)
}

pub fn broker_request(helper_exe: &Path, operation: &str, payload: Value) -> Result<Value, String> {
    ensure_broker(helper_exe)?;
    let handle = create_client()?;
    let request = BrokerRequest {
        protocol_version: CONTROL_PROTOCOL_VERSION,
        request_id: Uuid::new_v4().to_string(),
        operation: operation.to_string(),
        payload,
    };
    write_frame(
        handle.0,
        &serde_json::to_vec(&request).map_err(|e| e.to_string())?,
    )?;
    let response: BrokerResponse =
        serde_json::from_slice(&read_frame(handle.0)?).map_err(|e| e.to_string())?;
    if response.protocol_version != CONTROL_PROTOCOL_VERSION {
        return Err(format!(
            "worker broker protocol mismatch: {}",
            response.protocol_version
        ));
    }
    if response.ok {
        Ok(response.result.unwrap_or(Value::Null))
    } else {
        Err(response
            .error
            .map(|error| error.message)
            .unwrap_or_else(|| "worker broker request failed".into()))
    }
}

/// Start the detached broker via raw `CreateProcessW` with
/// `bInheritHandles = FALSE`.
///
/// `std::process::Command` always passes `bInheritHandles = TRUE` (it has to,
/// to wire stdio), which copies EVERY inheritable handle of this process into
/// the child — including whatever pipe handles our own caller marked
/// inheritable for us. A long-lived broker that inherits a harness's stdout
/// pipe keeps that pipe open for its whole lifetime, so the harness never sees
/// EOF on it: that is the documented "killed helper leaves subprocess.run's
/// communicate() blocked forever" failure, and it fires whenever the broker
/// auto-started by a piped helper invocation wins the singleton race. The
/// broker needs no handles from us at all, so inherit none. (Rust silently
/// no-ops std stream writes when the handles are absent, so the broker's
/// eprintln diagnostics stay safe.)
fn spawn_detached_broker(helper_exe: &Path) -> Result<(), String> {
    use windows_sys::Win32::System::Threading::{
        CreateProcessW, PROCESS_INFORMATION, STARTUPINFOW,
    };
    let application = wide(helper_exe);
    // CreateProcessW may write into the command-line buffer; keep it mutable.
    let mut command_line = wide(format!("\"{}\" broker --serve", helper_exe.display()));
    let mut startup: STARTUPINFOW = unsafe { std::mem::zeroed() };
    startup.cb = std::mem::size_of::<STARTUPINFOW>() as u32;
    let mut process_information: PROCESS_INFORMATION = unsafe { std::mem::zeroed() };
    let created = unsafe {
        CreateProcessW(
            application.as_ptr(),
            command_line.as_mut_ptr(),
            null(),
            null(),
            0, // bInheritHandles = FALSE — the whole point of this function
            CREATE_NO_WINDOW | DETACHED_PROCESS,
            null(),
            null(),
            &startup,
            &mut process_information,
        )
    };
    if created == 0 {
        return Err(format!(
            "could not start worker broker: {}",
            io::Error::last_os_error()
        ));
    }
    unsafe {
        CloseHandle(process_information.hThread);
        CloseHandle(process_information.hProcess);
    }
    Ok(())
}

pub fn ensure_broker(helper_exe: &Path) -> Result<(), String> {
    if create_client().is_ok() {
        return Ok(());
    }
    if !helper_exe.is_file() {
        return Err(format!(
            "worker helper was not found: {}",
            helper_exe.display()
        ));
    }
    spawn_detached_broker(helper_exe)?;
    let deadline = Instant::now() + Duration::from_secs(8);
    while Instant::now() < deadline {
        if create_client().is_ok() {
            return Ok(());
        }
        std::thread::sleep(Duration::from_millis(60));
    }
    Err("worker broker did not become ready".into())
}

pub fn serve_broker(runtime: Arc<BrokerRuntime>) -> Result<(), String> {
    let security_descriptor = broker_security_descriptor()?;
    let security_attributes = SECURITY_ATTRIBUTES {
        nLength: std::mem::size_of::<SECURITY_ATTRIBUTES>() as u32,
        lpSecurityDescriptor: security_descriptor.0,
        bInheritHandle: 0,
    };
    let mutex_name = wide(mutex_name());
    let mutex = unsafe { CreateMutexW(&security_attributes, 1, mutex_name.as_ptr()) };
    if mutex.is_null() {
        return Err(format!(
            "could not create broker mutex: {}",
            io::Error::last_os_error()
        ));
    }
    // Held for the process lifetime: dropping this releases singleton election
    // and would let a second broker claim the pipe. Underscore-prefixed because
    // its only use sits in the unreachable shutdown block below.
    let _mutex = OwnedHandle(mutex);
    if unsafe { GetLastError() } == ERROR_ALREADY_EXISTS {
        return Err("worker broker is already running".into());
    }
    let name = wide(pipe_name());
    loop {
        let handle = unsafe {
            CreateNamedPipeW(
                name.as_ptr(),
                PIPE_ACCESS_DUPLEX,
                PIPE_TYPE_BYTE | PIPE_READMODE_BYTE | PIPE_WAIT | PIPE_REJECT_REMOTE_CLIENTS,
                PIPE_UNLIMITED_INSTANCES,
                MAX_FRAME_BYTES as u32,
                MAX_FRAME_BYTES as u32,
                0,
                &security_attributes,
            )
        };
        if handle == INVALID_HANDLE_VALUE {
            return Err(format!(
                "could not create worker pipe: {}",
                io::Error::last_os_error()
            ));
        }
        // Take ownership before any early exit: Drop closes the handle on the
        // retry path, and OwnedHandle (unlike a bare HANDLE) is Send, so it can
        // cross into the connection thread.
        let pipe = OwnedHandle(handle);
        let connected = unsafe { ConnectNamedPipe(pipe.0, null_mut()) };
        if connected == 0 && unsafe { GetLastError() } != ERROR_PIPE_CONNECTED {
            continue;
        }
        let runtime = runtime.clone();
        std::thread::spawn(move || serve_connection(pipe, runtime));
    }
    #[allow(unreachable_code)]
    {
        unsafe {
            ReleaseMutex(_mutex.0);
        }
        Ok(())
    }
}

fn serve_connection(handle: OwnedHandle, runtime: Arc<BrokerRuntime>) {
    let response = match read_frame(handle.0).and_then(|frame| {
        serde_json::from_slice::<BrokerRequest>(&frame).map_err(|e| e.to_string())
    }) {
        Ok(request) if request.protocol_version == CONTROL_PROTOCOL_VERSION => {
            match runtime.handle(&request.operation, request.payload) {
                Ok(result) => BrokerResponse::ok(request.request_id, result),
                Err(error) => {
                    BrokerResponse::error(request.request_id, "operation_failed", error, false)
                }
            }
        }
        Ok(request) => BrokerResponse::error(
            request.request_id,
            "protocol_mismatch",
            format!("expected protocol version {CONTROL_PROTOCOL_VERSION}"),
            false,
        ),
        Err(error) => BrokerResponse::error("unknown", "invalid_request", error, false),
    };
    if let Ok(content) = serde_json::to_vec(&response) {
        let _ = write_frame(handle.0, &content);
    }
    unsafe {
        // DisconnectNamedPipe discards whatever the client has not read yet, so
        // flushing first is mandatory, not hygiene: without it a response that
        // still sits in the pipe buffer is thrown away and the client fails with
        // ERROR_PIPE_NOT_CONNECTED (233). Small responses lose this race every
        // time; large ones lose it intermittently. FlushFileBuffers blocks until
        // the client has drained the frame.
        FlushFileBuffers(handle.0);
        DisconnectNamedPipe(handle.0);
    }
}
