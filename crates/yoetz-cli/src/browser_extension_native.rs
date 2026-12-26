use anyhow::{anyhow, bail, Context, Result};
use base64::Engine as _;
use fs2::FileExt;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::env;
use std::fs::{self, File, OpenOptions};
use std::io::{self, Read, Write};
use std::path::{Path, PathBuf};
#[cfg(unix)]
use std::process;
#[cfg(unix)]
use std::sync::{Arc, Mutex};
use std::thread;
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};
use thiserror::Error;

use crate::chatgpt_recipe::{
    AnyhowResultExt, ChatgptModelSelectionStatus, ChatgptModelStrategy, ChatgptRecipeDiagnostics,
    ChatgptRecipeSpec, ChatgptTransportPhase,
};
use crate::claude_recipe::ClaudeRecipeSpec;
use crate::gemini_recipe::GeminiRecipeSpec;
use crate::web_recipe::BuiltinWebRecipe;
use yoetz_core::output::{write_jsonl, OutputFormat};
use yoetz_core::paths::home_dir;

mod frame;
#[cfg(test)]
use frame::{read_frame, write_frame, MAX_FRAME_BYTES};
pub use frame::{read_json_frame, write_json_frame, ProtocolEnvelope};
use frame::{write_frame_with_limit, FrameTooLargeError};

pub const TRANSPORT_NAME: &str = "chrome-extension-native";
pub const PROTOCOL_VERSION: u32 = 1;
pub const NATIVE_JOB_COMMANDS_CAPABILITY: &str = "native_job_commands_v1";
/// yz-w4s: the extension uploads a job's attachment manifest file by file. An
/// extension without it would upload the concatenated stream as one file.
pub const MULTI_ATTACH_CAPABILITY: &str = "multi_attach_v1";
pub const YOETZ_CLI_VERSION: &str = env!("CARGO_PKG_VERSION");
const EXPECTED_CHATGPT_EXTENSION_FINGERPRINT: &str =
    env!("YOETZ_CHATGPT_NATIVE_EXTENSION_FINGERPRINT");
pub const EXTENSION_ID: &str = "njdakhppfigmloihiikbjmheejfndbfa";
pub const EXTENSION_KEY: &str = "MIIBIjANBgkqhkiG9w0BAQEFAAOCAQ8AMIIBCgKCAQEAujviQNA7EjHnfqpn3TM5IfgmHzOnvtu5pXg3Y1rS5koNJBT2PSG7FTGi9wD4oqNLVFehKm5h46vq1u1ACsMjAUrqMMUVvf7RUeqieUmfbtKRmx24N2blfz4b8KYpMlNUhf8IZ5TAFbvzy9NEO2KHAHCV6pP84E4lLBW2OQIDhqJd0FfS3Ecn91pbsH3tcsU6Gu+WiPEHLXZjPj85KcgQ+8qL0Xz83V5hEXIocMlCQ0RnMOfQIp5qUEIKgZ7qKqEjW2czNz48s5Fdgzbv95Lf09vat1NWiDHXZtDPWIa6TRjlKAAXIwsz5A/DJibzWiCgKiuOWmCgQPJgDidoyj/7RQIDAQAB";
pub const NATIVE_HOST_NAME: &str = "com.yoetz.chatgpt_native";
pub const SOCKET_FILENAME: &str = "chatgpt-native.sock";
pub const TOKEN_FILENAME: &str = "chatgpt-native.token";
pub const STATUS_FILENAME: &str = "chatgpt-native-status.json";
pub const WRAPPER_FILENAME: &str = "yoetz-chrome-native-host";
pub const INSTANCES_DIRNAME: &str = "instances";
const INSTANCE_SOCKET_BINDING_VERSION: u32 = 2;
const EXTENSION_LIFECYCLE_LOCK_FILENAME: &str = "extension-lifecycle.lock";
pub const CHROME_EXTENSIONS_URL: &str = "chrome://extensions/";
pub const CHATGPT_EXTENSION_DIR_ENV: &str = "YOETZ_CHATGPT_NATIVE_EXTENSION_DIR";
pub const MAX_CHROME_NATIVE_HOST_MESSAGE_BYTES: usize = 1024 * 1024;
// yz-w4s: upload caps. The chunk stream is not the bound (it carries 1 MiB
// native-host frames). The bound is the service worker -> tab hop: each file
// goes to the content script in ONE runtime message as base64, and Chrome caps
// an extension message at 64 MiB of serialized JSON (kMaxMessageLength in
// extensions/renderer messaging_util.cc). base64 costs 4/3, so a file of F bytes
// needs ceil(F/3)*4 bytes plus the serialized job (prompt included) and framing:
// 40 MiB -> 53.4 MiB, which leaves ~10 MiB for the job. The total is a margin
// judgment, not a derived number: the service worker holds the assembled stream
// (briefly twice, chunks plus the joined buffer) and one file's base64 string.
pub const MAX_FILE_BYTES: u64 = 40 * 1024 * 1024;
pub const MAX_TOTAL_BYTES: u64 = 128 * 1024 * 1024;
const CHUNK_BYTES: usize = 192 * 1024;
const CONTROL_READ_TIMEOUT: Duration = Duration::from_secs(10);
// dump-picker --select-model runs the recipe's model selection (hydration
// wait, picker open/close/reopen, slider moves) before it answers.
const SELECT_MODEL_CONTROL_READ_TIMEOUT: Duration = Duration::from_secs(120);
const RECIPE_READ_GRACE: Duration = Duration::from_secs(60);
// yz-y0p: longest silent stretch a recipe stream may sit in while the wait
// budget is still running. Progress posts and upload ACKs arrive far more
// often than this, so a longer silence means the extension stopped answering.
const RECIPE_INACTIVITY_TIMEOUT: Duration = Duration::from_secs(180);

// yz-y0p (review): the inactivity cap must never preempt a phase whose own
// documented budget is longer — a slow-but-healthy attach stays silent up to
// upload_timeout_ms (default 120s + 5s/MiB, capped at 3600s; operators are
// told to raise it for slow sites), and the send wait up to send_timeout_ms.
fn recipe_inactivity_cap(upload_timeout_ms: u64, send_timeout_ms: u64) -> Duration {
    let longest_phase = Duration::from_millis(upload_timeout_ms.max(send_timeout_ms))
        .saturating_add(RECIPE_READ_GRACE);
    RECIPE_INACTIVITY_TIMEOUT.max(longest_phase)
}
const TAB_PACING_MAX_WAITS: u32 = 5;
#[cfg(not(test))]
const TAB_PACING_WAIT_MARGIN: Duration = Duration::from_millis(500);
#[cfg(test)]
const TAB_PACING_WAIT_MARGIN: Duration = Duration::from_millis(5);
const RECIPE_RECONNECT_WINDOW: Duration = Duration::from_secs(60);
// yz-einval: EINVAL (os error 22) from read/setsockopt on a Unix stream whose
// peer fully closed after unread data — macOS reports the taken reset as
// EINVAL. io::ErrorKind::InvalidArgument is not stable, so match the raw code.
const EINVAL_OS_ERROR: i32 = 22;
const RECIPE_RECONNECT_INTERVAL: Duration = Duration::from_millis(250);
const EXTENSION_RELOAD_VERIFY_TIMEOUT: Duration = Duration::from_secs(20);
const EXTENSION_RELOAD_VERIFY_INTERVAL: Duration = Duration::from_millis(250);
#[cfg(unix)]
const MAX_UNIX_SOCKET_PATH_BYTES: usize = 100;

fn default_extension_recipes() -> Vec<String> {
    vec!["chatgpt".to_string()]
}

#[derive(Debug, Error)]
#[error("{message}")]
struct ConversationJobError {
    message: String,
}

pub(crate) fn is_conversation_job_error(err: &anyhow::Error) -> bool {
    err.chain()
        .any(|cause| cause.downcast_ref::<ConversationJobError>().is_some())
}

pub(crate) fn with_thread_conversation_recovery_hint(
    err: anyhow::Error,
    thread_label: Option<&str>,
) -> anyhow::Error {
    match (thread_label, is_conversation_job_error(&err)) {
        (Some(label), true) => err.context(format!(
            "thread `{label}` could not resume its saved conversation; start a new conversation with `--thread {label} --fresh`"
        )),
        _ => err,
    }
}

#[derive(Clone, Debug, Eq, PartialEq, Serialize)]
pub struct InstallHostResult {
    pub status: &'static str,
    pub native_host_name: &'static str,
    pub extension_id: &'static str,
    pub manifest_path: PathBuf,
    pub wrapper_path: PathBuf,
    pub socket_path: PathBuf,
    pub token_path: PathBuf,
}

#[derive(Clone, Debug, Eq, PartialEq, Serialize, Deserialize)]
pub struct ExtensionStatus {
    pub status: &'static str,
    pub native_host_name: &'static str,
    pub extension_id: &'static str,
    pub hello_seen: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub extension_version: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub extension_instance_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub extension_profile_email: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub extension_profile_id: Option<String>,
    pub manifest_path: PathBuf,
    pub manifest_installed: bool,
    pub wrapper_path: PathBuf,
    pub wrapper_installed: bool,
    pub socket_path: PathBuf,
    pub socket_reachable: bool,
    pub token_path: PathBuf,
    pub token_present: bool,
    pub status_path: PathBuf,
    pub status_file_present: bool,
    #[serde(skip_serializing_if = "Vec::is_empty")]
    pub connected_instances: Vec<ExtensionInstanceStatus>,
    /// yz-eld: Active (non-terminal) jobs on the newest hello instance. Empty
    /// when the extension is unreachable or the listing request fails; the
    /// listing is best-effort and must never make `status` itself fail.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub active_jobs: Vec<ActiveExtensionJob>,
    /// yz-9pf: service-worker error/restart telemetry from the newest hello
    /// instance. None when the instance is unreachable or the query fails —
    /// best-effort, never fails `status`.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub sw_telemetry: Option<SwTelemetry>,
    pub recipes: Vec<String>,
    pub claude_ready: bool,
    pub gemini_ready: bool,
    pub protocol_version: u32,
    pub detail: String,
}

#[derive(Clone, Debug, Eq, PartialEq, Serialize, Deserialize)]
pub struct ExtensionInstanceStatus {
    pub native_instance_id: String,
    pub socket_path: PathBuf,
    pub pid: u32,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub extension_instance_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub extension_version: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub profile_email: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub profile_id: Option<String>,
    #[serde(default = "default_extension_recipes")]
    pub recipes: Vec<String>,
    #[serde(default)]
    pub capabilities: Vec<String>,
    pub protocol_version: u32,
    pub last_seen_ms: u128,
    /// yz-er5: Per-recipe cooldown_until_ms map from hello/heartbeat. Null when
    /// not armed. Keyed by recipe ("chatgpt", "claude").
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub cooldown_until_ms: Option<Value>,
}

/// yz-eld: One active (non-terminal) job as reported by the extension's
/// `list_jobs` reply. Read-only operator discovery: the exact `inspect`
/// command is included so a lost run id can be recovered by copy-paste.
#[derive(Clone, Debug, Eq, PartialEq, Serialize, Deserialize)]
pub struct ActiveExtensionJob {
    pub job_id: String,
    pub run_id: String,
    pub recipe: String,
    pub status: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub phase: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub started_at: Option<u64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub started_at_iso: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub tab_id: Option<i64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub conversation_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub inspect_command: Option<String>,
}

/// yz-9pf: service-worker error/restart telemetry. Makes an unexplained
/// mid-run worker restart (yz-4hr) diagnosable from `status` after the fact:
/// the last-5 error ring, the last start record (reason: startup | installed
/// | restart) and the monotonic start count.
#[derive(Clone, Debug, Eq, PartialEq, Serialize, Deserialize)]
pub struct SwTelemetry {
    #[serde(default)]
    pub sw_last_errors: Vec<SwErrorRecord>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub sw_last_start: Option<SwStartRecord>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub sw_start_count: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub sw_uptime_ms: Option<u64>,
}

#[derive(Clone, Debug, Eq, PartialEq, Serialize, Deserialize)]
pub struct SwErrorRecord {
    #[serde(default)]
    pub at_ms: Option<u64>,
    #[serde(default)]
    pub kind: Option<String>,
    #[serde(default)]
    pub message: Option<String>,
    #[serde(default)]
    pub stack_head: Option<String>,
    #[serde(default)]
    pub job_ids_active: Option<Vec<String>>,
}

#[derive(Clone, Debug, Eq, PartialEq, Serialize, Deserialize)]
pub struct SwStartRecord {
    #[serde(default)]
    pub started_at_ms: Option<u64>,
    #[serde(default)]
    pub reason: Option<String>,
}

fn fetch_sw_telemetry_for_instance(instance: &ExtensionInstanceStatus) -> Option<SwTelemetry> {
    let selector = ExtensionInstanceSelector {
        profile_email: instance.profile_email.as_deref(),
        extension_instance_id: instance.extension_instance_id.as_deref(),
        extension_profile_id: instance.profile_id.as_deref(),
    };
    let response = send_control_job_with_recipe("sw_telemetry", json!({}), selector, None).ok()?;
    let payload = &response.payload;
    Some(SwTelemetry {
        sw_last_errors: payload
            .get("sw_last_errors")
            .and_then(Value::as_array)
            .map(|records| {
                records
                    .iter()
                    .map(|record| SwErrorRecord {
                        at_ms: record.get("at_ms").and_then(Value::as_u64),
                        kind: record
                            .get("kind")
                            .and_then(Value::as_str)
                            .map(str::to_string),
                        message: record
                            .get("message")
                            .and_then(Value::as_str)
                            .map(str::to_string),
                        stack_head: record
                            .get("stack_head")
                            .and_then(Value::as_str)
                            .map(str::to_string),
                        job_ids_active: record.get("job_ids_active").and_then(Value::as_array).map(
                            |ids| {
                                ids.iter()
                                    .filter_map(Value::as_str)
                                    .map(str::to_string)
                                    .collect()
                            },
                        ),
                    })
                    .collect()
            })
            .unwrap_or_default(),
        sw_last_start: payload.get("sw_last_start").map(|start| SwStartRecord {
            started_at_ms: start.get("started_at_ms").and_then(Value::as_u64),
            reason: start
                .get("reason")
                .and_then(Value::as_str)
                .map(str::to_string),
        }),
        sw_start_count: payload.get("sw_start_count").and_then(Value::as_u64),
        sw_uptime_ms: payload.get("sw_uptime_ms").and_then(Value::as_u64),
    })
}

fn parse_active_jobs(payload: &Value) -> Vec<ActiveExtensionJob> {
    payload
        .get("jobs")
        .and_then(Value::as_array)
        .map(|jobs| {
            jobs.iter()
                .filter_map(|job| {
                    let job_id = job
                        .get("job_id")
                        .and_then(Value::as_str)
                        .filter(|value| !value.trim().is_empty())?
                        .to_string();
                    let run_id = job
                        .get("run_id")
                        .and_then(Value::as_str)
                        .filter(|value| !value.trim().is_empty())?
                        .to_string();
                    let recipe = job
                        .get("recipe")
                        .and_then(Value::as_str)
                        .unwrap_or("chatgpt")
                        .to_string();
                    Some(ActiveExtensionJob {
                        job_id,
                        run_id,
                        recipe,
                        status: job
                            .get("status")
                            .and_then(Value::as_str)
                            .map(str::to_string),
                        phase: job.get("phase").and_then(Value::as_str).map(str::to_string),
                        started_at: job.get("started_at").and_then(Value::as_u64).or_else(|| {
                            job.get("started_at")
                                .and_then(Value::as_f64)
                                .filter(|value| value.is_finite() && *value >= 0.0)
                                .map(|value| value as u64)
                        }),
                        started_at_iso: job
                            .get("started_at_iso")
                            .and_then(Value::as_str)
                            .map(str::to_string),
                        tab_id: job.get("tab_id").and_then(Value::as_i64).or_else(|| {
                            job.get("tab_id").and_then(Value::as_f64).and_then(|value| {
                                if value.is_finite() && value.fract() == 0.0 {
                                    Some(value as i64)
                                } else {
                                    None
                                }
                            })
                        }),
                        conversation_id: job
                            .get("conversation_id")
                            .and_then(Value::as_str)
                            .filter(|value| !value.trim().is_empty())
                            .map(str::to_string),
                        inspect_command: job
                            .get("inspect_command")
                            .and_then(Value::as_str)
                            .filter(|value| !value.trim().is_empty())
                            .map(str::to_string),
                    })
                })
                .collect()
        })
        .unwrap_or_default()
}

#[derive(Clone, Debug)]
struct PersistedExtensionInstanceRecord {
    instance: ExtensionInstanceStatus,
    socket_binding_version: u32,
    socket_base_path: PathBuf,
}

fn parse_persisted_instance_record(text: &str) -> Result<PersistedExtensionInstanceRecord> {
    let value: Value = serde_json::from_str(text)?;
    let socket_binding_version = value
        .get("socket_binding_version")
        .and_then(Value::as_u64)
        .and_then(|value| u32::try_from(value).ok())
        .context("socket_binding_version must be a u32")?;
    let socket_base_path = value
        .get("socket_base_path")
        .and_then(Value::as_str)
        .map(PathBuf::from)
        .context("socket_base_path must be a string")?;
    let instance = serde_json::from_value(value)?;
    Ok(PersistedExtensionInstanceRecord {
        instance,
        socket_binding_version,
        socket_base_path,
    })
}

#[derive(Clone, Debug, Eq, PartialEq, Serialize)]
pub struct DoctorReport {
    pub ok: bool,
    pub checks: Vec<DoctorCheck>,
}

#[derive(Clone, Debug, Eq, PartialEq, Serialize)]
pub struct DoctorCheck {
    pub name: &'static str,
    pub ok: bool,
    pub detail: String,
}

#[derive(Clone, Debug, Eq, PartialEq)]
pub struct ExtensionRecipeResult {
    pub response: String,
    pub model_used: Option<String>,
    pub model_selection_status: ChatgptModelSelectionStatus,
    pub final_model_selection: Option<Value>,
    pub warnings: Vec<String>,
    pub warning_details: Vec<Value>,
    pub conversation_id: Option<String>,
    pub conversation_url: Option<String>,
    pub diagnostics: ChatgptRecipeDiagnostics,
}

impl ExtensionRecipeResult {
    fn warning_values(&self) -> Vec<Value> {
        self.warnings
            .iter()
            .cloned()
            .map(Value::String)
            .chain(self.warning_details.iter().cloned())
            .collect()
    }
}

#[derive(Clone, Debug, Eq, PartialEq, Serialize)]
pub struct ManagedExtensionUpdateResult {
    pub status: &'static str,
    pub source_dir: PathBuf,
    pub source_version: String,
    pub source_provenance: &'static str,
    pub extension_dir: PathBuf,
    pub loaded_extension_dirs: Vec<PathBuf>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub previous_manifest_version: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub manifest_version: Option<String>,
    pub copied_files: usize,
}

#[derive(Debug)]
struct ExtensionLifecycleLock {
    _file: File,
}

impl Drop for ExtensionLifecycleLock {
    fn drop(&mut self) {
        let _ = FileExt::unlock(&self._file);
    }
}

pub(crate) struct ExtensionRecipeLease {
    _lifecycle_lock: ExtensionLifecycleLock,
    paths: ExtensionPaths,
    instance: ExtensionInstanceStatus,
    recipe: BuiltinWebRecipe,
}

impl ProtocolEnvelope {
    #[cfg(test)]
    fn new(
        kind: impl Into<String>,
        job_id: Option<String>,
        run_id: Option<String>,
        payload: Value,
    ) -> Self {
        Self::new_with_workspace(kind, job_id, run_id, workspace_id().ok(), payload)
    }

    fn new_with_workspace(
        kind: impl Into<String>,
        job_id: Option<String>,
        run_id: Option<String>,
        workspace_id: Option<String>,
        payload: Value,
    ) -> Self {
        Self {
            protocol_version: PROTOCOL_VERSION,
            transport: TRANSPORT_NAME.to_string(),
            request_id: new_id("req"),
            job_id,
            run_id,
            workspace_id,
            capability_token: None,
            kind: kind.into(),
            payload,
        }
    }

    fn with_token(mut self, token: String) -> Self {
        self.capability_token = Some(token);
        self
    }
}

fn extension_lifecycle_lock_path() -> Result<PathBuf> {
    Ok(extension_paths()?
        .state_dir
        .join(EXTENSION_LIFECYCLE_LOCK_FILENAME))
}

fn open_extension_lifecycle_lock() -> Result<(File, PathBuf)> {
    let path = extension_lifecycle_lock_path()?;
    let parent = path
        .parent()
        .context("extension lifecycle lock must have a parent directory")?;
    #[cfg(unix)]
    ensure_private_dir(parent)?;
    #[cfg(not(unix))]
    fs::create_dir_all(parent).with_context(|| {
        format!(
            "create extension lifecycle lock directory {}",
            parent.display()
        )
    })?;
    let file = OpenOptions::new()
        .create(true)
        .read(true)
        .write(true)
        .truncate(false)
        .open(&path)
        .with_context(|| format!("open extension lifecycle lock {}", path.display()))?;
    Ok((file, path))
}

fn acquire_extension_lifecycle_shared(action: &str) -> Result<ExtensionLifecycleLock> {
    let (file, path) = open_extension_lifecycle_lock()?;
    match FileExt::try_lock_shared(&file) {
        Ok(()) => Ok(ExtensionLifecycleLock { _file: file }),
        Err(err) if err.kind() == io::ErrorKind::WouldBlock => bail!(
            "extension_lifecycle_busy: cannot start {action} while extension setup, update, reload, or auto-heal is in progress ({})",
            path.display()
        ),
        Err(err) => Err(err)
            .with_context(|| format!("lock extension lifecycle shared {}", path.display())),
    }
}

fn acquire_extension_lifecycle_exclusive(action: &str) -> Result<ExtensionLifecycleLock> {
    let (file, path) = open_extension_lifecycle_lock()?;
    match FileExt::try_lock_exclusive(&file) {
        Ok(()) => Ok(ExtensionLifecycleLock { _file: file }),
        Err(err) if err.kind() == io::ErrorKind::WouldBlock => bail!(
            "extension_lifecycle_busy: cannot {action} while native extension recipes or another lifecycle mutation are active ({})",
            path.display()
        ),
        Err(err) => Err(err)
            .with_context(|| format!("lock extension lifecycle exclusive {}", path.display())),
    }
}

pub fn install_host() -> Result<InstallHostResult> {
    let _lifecycle_lock = acquire_extension_lifecycle_exclusive("install native host")?;
    install_host_unlocked()
}

fn install_host_unlocked() -> Result<InstallHostResult> {
    #[cfg(unix)]
    {
        let paths = extension_paths()?;
        ensure_private_dir(&paths.state_dir)?;
        fs::create_dir_all(
            paths
                .manifest_path
                .parent()
                .context("native host manifest path must have a parent")?,
        )?;

        ensure_capability_token(&paths.token_path)?;
        write_wrapper(&paths.wrapper_path)?;
        let manifest = native_host_manifest(&paths.wrapper_path)?;
        fs::write(
            &paths.manifest_path,
            serde_json::to_string_pretty(&manifest)? + "\n",
        )
        .with_context(|| {
            format!(
                "write native host manifest {}",
                paths.manifest_path.display()
            )
        })?;

        Ok(InstallHostResult {
            status: "installed",
            native_host_name: NATIVE_HOST_NAME,
            extension_id: EXTENSION_ID,
            manifest_path: paths.manifest_path,
            wrapper_path: paths.wrapper_path,
            socket_path: paths.socket_path,
            token_path: paths.token_path,
        })
    }
    #[cfg(not(unix))]
    {
        bail!("chrome-extension-native install-host is currently supported on macOS/Linux only")
    }
}

pub fn setup_extension() -> Result<(InstallHostResult, ManagedExtensionUpdateResult)> {
    let _lifecycle_lock = acquire_extension_lifecycle_exclusive("set up native extension")?;
    Ok((
        install_host_unlocked()?,
        prepare_managed_chatgpt_extension_unlocked()?,
    ))
}

pub fn chatgpt_extension_source_dir() -> Option<PathBuf> {
    chatgpt_extension_source_dir_candidates()
        .into_iter()
        .find_map(|candidate| {
            if !is_chatgpt_extension_source_dir(&candidate) {
                return None;
            }
            Some(candidate.canonicalize().unwrap_or(candidate))
        })
}

pub fn chatgpt_extension_source_dir_candidates() -> Vec<PathBuf> {
    let mut candidates = Vec::new();
    if let Ok(path) = env::var(CHATGPT_EXTENSION_DIR_ENV) {
        let path = path.trim();
        if !path.is_empty() {
            candidates.push(PathBuf::from(path));
        }
    }
    let crate_dir = PathBuf::from(env!("CARGO_MANIFEST_DIR"));
    candidates.push(
        crate_dir
            .join("..")
            .join("..")
            .join("extensions")
            .join("chatgpt-native"),
    );

    if let Ok(exe) = env::current_exe() {
        if let Some(prefix) = exe.parent().and_then(Path::parent) {
            candidates.push(
                prefix
                    .join("share")
                    .join("yoetz")
                    .join("extensions")
                    .join("chatgpt-native"),
            );
            candidates.push(prefix.join("share").join("yoetz").join("chatgpt-native"));
        }
    }

    candidates
}

fn packaged_chatgpt_extension_source_dir() -> Option<PathBuf> {
    let executable = env::current_exe().ok()?;
    packaged_chatgpt_extension_source_dir_from_executable(&executable)
}

fn packaged_chatgpt_extension_source_dir_from_executable(executable: &Path) -> Option<PathBuf> {
    let prefix = executable.parent()?.parent()?;
    [
        prefix
            .join("share")
            .join("yoetz")
            .join("extensions")
            .join("chatgpt-native"),
        prefix.join("share").join("yoetz").join("chatgpt-native"),
    ]
    .into_iter()
    .find_map(|candidate| {
        if !is_chatgpt_extension_source_dir(&candidate) {
            return None;
        }
        Some(candidate.canonicalize().unwrap_or(candidate))
    })
}

fn is_chatgpt_extension_source_dir(path: &Path) -> bool {
    path.join("manifest.json").is_file()
        && path.join("src").join("service-worker.js").is_file()
        && path.join("src").join("content-script.js").is_file()
}

pub fn managed_chatgpt_extension_dir() -> Result<PathBuf> {
    Ok(yoetz_state_dir()?.join("chatgpt-native-extension"))
}

fn legacy_loaded_chatgpt_extension_dir() -> Result<PathBuf> {
    Ok(yoetz_state_dir()?
        .join("chrome-extension-native")
        .join("unpacked"))
}

fn prepare_managed_chatgpt_extension_unlocked() -> Result<ManagedExtensionUpdateResult> {
    let source_dir = chatgpt_extension_source_dir().with_context(|| {
        format!("could not find ChatGPT native extension source; set {CHATGPT_EXTENSION_DIR_ENV}")
    })?;
    prepare_managed_chatgpt_extension_from(&source_dir)
}

fn prepare_managed_chatgpt_extension_from(
    source_dir: &Path,
) -> Result<ManagedExtensionUpdateResult> {
    let source_fingerprint = ensure_extension_source_authentic(source_dir)?;
    let extension_dir = managed_chatgpt_extension_dir()?;
    let mut result = sync_managed_chatgpt_extension_from_authenticated(
        source_dir,
        &extension_dir,
        Some(&source_fingerprint),
    )?;
    let legacy_dir = legacy_loaded_chatgpt_extension_dir()?;
    if legacy_dir.exists() && !paths_refer_to_same_location(&legacy_dir, &extension_dir) {
        sync_extension_dir_exact(&extension_dir, &legacy_dir).with_context(|| {
            format!(
                "sync legacy loaded ChatGPT native extension directory {}",
                legacy_dir.display()
            )
        })?;
        result.loaded_extension_dirs.push(legacy_dir);
    }
    Ok(result)
}

#[cfg(test)]
fn sync_managed_chatgpt_extension_from_unchecked(
    source_dir: &Path,
    extension_dir: &Path,
) -> Result<ManagedExtensionUpdateResult> {
    sync_managed_chatgpt_extension_from_authenticated(source_dir, extension_dir, None)
}

fn sync_managed_chatgpt_extension_from_authenticated(
    source_dir: &Path,
    extension_dir: &Path,
    expected_source_fingerprint: Option<&str>,
) -> Result<ManagedExtensionUpdateResult> {
    if !is_chatgpt_extension_source_dir(source_dir) {
        bail!(
            "ChatGPT native extension source is incomplete: {}",
            source_dir.display()
        );
    }
    let source_version = required_extension_manifest_version(source_dir)?;
    let source_provenance = extension_source_provenance(source_dir);
    ensure_extension_source_matches_cli(source_dir, &source_version, source_provenance)?;
    let previous_manifest_version = extension_manifest_version(extension_dir);
    if paths_refer_to_same_location(source_dir, extension_dir) {
        return Ok(ManagedExtensionUpdateResult {
            status: "current",
            source_dir: source_dir.to_path_buf(),
            source_version,
            source_provenance,
            extension_dir: extension_dir.to_path_buf(),
            loaded_extension_dirs: vec![extension_dir.to_path_buf()],
            previous_manifest_version: previous_manifest_version.clone(),
            manifest_version: previous_manifest_version,
            copied_files: count_regular_files(extension_dir)?,
        });
    }

    if !managed_chatgpt_extension_needs_sync(source_dir, extension_dir)? {
        return Ok(ManagedExtensionUpdateResult {
            status: "current",
            source_dir: source_dir.to_path_buf(),
            source_version,
            source_provenance,
            extension_dir: extension_dir.to_path_buf(),
            loaded_extension_dirs: vec![extension_dir.to_path_buf()],
            previous_manifest_version: previous_manifest_version.clone(),
            manifest_version: previous_manifest_version,
            copied_files: 0,
        });
    }

    let stamped_version =
        next_managed_extension_version(&source_version, previous_manifest_version.as_deref())?;
    let status = if is_chatgpt_extension_source_dir(extension_dir)
        && previous_manifest_version.as_deref() == Some(source_version.as_str())
    {
        "restamped"
    } else {
        "updated"
    };
    let copied_files = copy_extension_dir_atomically_with_expected_fingerprint(
        source_dir,
        extension_dir,
        Some(stamped_version.as_str()),
        expected_source_fingerprint,
    )?;

    Ok(ManagedExtensionUpdateResult {
        status,
        source_dir: source_dir.to_path_buf(),
        source_version,
        source_provenance,
        extension_dir: extension_dir.to_path_buf(),
        loaded_extension_dirs: vec![extension_dir.to_path_buf()],
        previous_manifest_version,
        manifest_version: Some(stamped_version),
        copied_files,
    })
}

fn sync_extension_dir_exact(source_dir: &Path, extension_dir: &Path) -> Result<usize> {
    if !is_chatgpt_extension_source_dir(source_dir) {
        bail!(
            "ChatGPT native extension source is incomplete: {}",
            source_dir.display()
        );
    }
    if paths_refer_to_same_location(source_dir, extension_dir) {
        return Ok(0);
    }
    if is_chatgpt_extension_source_dir(extension_dir) {
        // Identical package contents → already in sync. A fingerprint error
        // (e.g. a legacy unpacked dir missing release-package files) falls
        // through to a full re-copy, matching the pre-allow-list behavior.
        if let (Ok(source_fp), Ok(target_fp)) = (
            extension_package_fingerprint(source_dir),
            extension_package_fingerprint(extension_dir),
        ) {
            if source_fp == target_fp {
                return Ok(0);
            }
        }
    }
    copy_extension_dir_atomically(source_dir, extension_dir, None)
}

fn copy_extension_dir_atomically(
    source_dir: &Path,
    extension_dir: &Path,
    stamped_version: Option<&str>,
) -> Result<usize> {
    copy_extension_dir_atomically_with_expected_fingerprint(
        source_dir,
        extension_dir,
        stamped_version,
        None,
    )
}

fn copy_extension_dir_atomically_with_expected_fingerprint(
    source_dir: &Path,
    extension_dir: &Path,
    stamped_version: Option<&str>,
    expected_source_fingerprint: Option<&str>,
) -> Result<usize> {
    let parent = extension_dir
        .parent()
        .context("managed extension directory must have a parent")?;
    fs::create_dir_all(parent).with_context(|| format!("create {}", parent.display()))?;
    ensure_replaceable_extension_dir(extension_dir)?;
    let name = extension_dir
        .file_name()
        .and_then(|value| value.to_str())
        .unwrap_or("chatgpt-native-extension");
    let temp_dir = parent.join(format!(".{name}.tmp-{}", new_id("sync")));
    let backup_dir = parent.join(format!(".{name}.old-{}", new_id("sync")));
    if temp_dir.exists() {
        fs::remove_dir_all(&temp_dir)
            .with_context(|| format!("remove stale temp {}", temp_dir.display()))?;
    }
    if backup_dir.exists() {
        fs::remove_dir_all(&backup_dir)
            .with_context(|| format!("remove stale backup {}", backup_dir.display()))?;
    }

    let copied_files = copy_extension_dir_contents(source_dir, &temp_dir)
        .with_context(|| format!("copy extension source from {}", source_dir.display()))?;
    if let Some(expected) = expected_source_fingerprint {
        let verification = extension_package_fingerprint(&temp_dir).and_then(|observed| {
            if observed == expected {
                return Ok(());
            }
            bail!(
                "staged extension fingerprint {observed} does not match authenticated source fingerprint {expected}"
            )
        });
        if let Err(error) = verification {
            let _ = fs::remove_dir_all(&temp_dir);
            return Err(error).with_context(|| {
                format!(
                    "verify staged ChatGPT native extension before activating {}",
                    extension_dir.display()
                )
            });
        }
    }
    if let Some(version) = stamped_version {
        write_extension_manifest_version(&temp_dir, version)?;
    }
    if !is_chatgpt_extension_source_dir(&temp_dir) {
        let _ = fs::remove_dir_all(&temp_dir);
        bail!(
            "copied ChatGPT native extension is incomplete: {}",
            temp_dir.display()
        );
    }

    let had_existing = extension_dir.exists();
    if had_existing {
        fs::rename(extension_dir, &backup_dir).with_context(|| {
            format!(
                "move existing managed extension {} aside",
                extension_dir.display()
            )
        })?;
    }
    if let Err(err) = fs::rename(&temp_dir, extension_dir) {
        if had_existing {
            let _ = fs::rename(&backup_dir, extension_dir);
        }
        return Err(err).with_context(|| {
            format!(
                "activate managed extension copy at {}",
                extension_dir.display()
            )
        });
    }
    if had_existing {
        fs::remove_dir_all(&backup_dir)
            .with_context(|| format!("remove old managed extension {}", backup_dir.display()))?;
    }
    Ok(copied_files)
}

fn managed_chatgpt_extension_needs_sync(source_dir: &Path, extension_dir: &Path) -> Result<bool> {
    if !is_chatgpt_extension_source_dir(extension_dir) {
        return Ok(true);
    }
    let source_version = required_extension_manifest_version(source_dir)?;
    if managed_extension_counter(
        &source_version,
        extension_manifest_version(extension_dir).as_deref(),
    )
    .is_none()
    {
        return Ok(true);
    }
    Ok(
        extension_package_fingerprint_with_version(source_dir, Some(&source_version))?
            != extension_package_fingerprint_with_version(extension_dir, Some(&source_version))?,
    )
}

fn paths_refer_to_same_location(left: &Path, right: &Path) -> bool {
    let Ok(left) = left.canonicalize() else {
        return false;
    };
    let Ok(right) = right.canonicalize() else {
        return false;
    };
    left == right
}

fn ensure_replaceable_extension_dir(path: &Path) -> Result<()> {
    let Ok(metadata) = fs::symlink_metadata(path) else {
        return Ok(());
    };
    if metadata.file_type().is_symlink() {
        bail!(
            "managed extension directory must not be a symlink: {}",
            path.display()
        );
    }
    if !metadata.is_dir() {
        bail!(
            "managed extension path exists but is not a directory: {}",
            path.display()
        );
    }
    Ok(())
}

// The managed copy holds exactly the release package (manifest, host template,
// popup, icons/, src/) — the same allow-list the release fingerprint
// authenticates. Copying the whole source tree would drag in dev-only content
// (tests/, package.json, node_modules/ with its .bin symlinks) that must never
// be loaded into Chrome.
fn copy_extension_dir_contents(source_dir: &Path, target_dir: &Path) -> Result<usize> {
    fs::create_dir_all(target_dir).with_context(|| format!("create {}", target_dir.display()))?;
    let mut copied = 0;
    for relative in extension_package_file_paths(source_dir)? {
        let source_path = source_dir.join(&relative);
        let target_path = target_dir.join(&relative);
        if let Some(parent) = target_path.parent() {
            fs::create_dir_all(parent).with_context(|| format!("create {}", parent.display()))?;
        }
        fs::copy(&source_path, &target_path).with_context(|| {
            format!(
                "copy {} -> {}",
                source_path.display(),
                target_path.display()
            )
        })?;
        copied += 1;
    }
    Ok(copied)
}

fn count_regular_files(root: &Path) -> Result<usize> {
    Ok(extension_package_file_paths(root)?.len())
}

fn ensure_extension_source_authentic(source_dir: &Path) -> Result<String> {
    let observed = extension_package_fingerprint(source_dir)?;
    if observed == EXPECTED_CHATGPT_EXTENSION_FINGERPRINT {
        return Ok(observed);
    }
    bail!(
        "refusing to sync ChatGPT native extension source {}: content fingerprint {} does not match the release-bound CLI fingerprint {}",
        source_dir.display(),
        observed,
        EXPECTED_CHATGPT_EXTENSION_FINGERPRINT
    )
}

fn extension_package_fingerprint(root: &Path) -> Result<String> {
    extension_package_fingerprint_with_version(root, None)
}

// Allow-list fingerprint over exactly the release package files. The manifest
// version override exists because the managed copy stamps its manifest with a
// .N suffix (update) while the source carries the release version; comparing
// the two for sync decisions must hash both with the SAME normalized version
// or every comparison would report a change that is only the stamp.
fn extension_package_fingerprint_with_version(
    root: &Path,
    manifest_version_override: Option<&str>,
) -> Result<String> {
    let mut hash = Sha256::new();
    for relative in extension_package_file_paths(root)? {
        let path = root.join(&relative);
        let mut bytes = fs::read(&path)
            .with_context(|| format!("read extension package file {}", path.display()))?;
        if relative == Path::new("manifest.json") {
            if let Some(version) = manifest_version_override {
                let mut manifest = serde_json::from_slice::<Value>(&bytes)
                    .with_context(|| format!("parse extension manifest {}", path.display()))?;
                manifest["version"] = Value::String(version.to_string());
                bytes = serde_json::to_vec(&manifest)
                    .with_context(|| format!("normalize extension manifest {}", path.display()))?;
            }
        }
        hash.update(normalized_extension_relative_path(&relative).as_bytes());
        hash.update([0]);
        hash.update((bytes.len() as u64).to_le_bytes());
        hash.update(bytes);
        hash.update([0]);
    }
    Ok(hex::encode(hash.finalize()))
}

fn extension_package_file_paths(root: &Path) -> Result<Vec<PathBuf>> {
    let mut files = vec![
        PathBuf::from("manifest.json"),
        PathBuf::from("native-host-manifest.template.json"),
        PathBuf::from("popup.html"),
        PathBuf::from("popup.js"),
    ];
    for directory in ["icons", "src"] {
        collect_extension_package_files(root, Path::new(directory), &mut files)?;
    }
    files.sort();
    Ok(files)
}

fn collect_extension_package_files(
    root: &Path,
    relative_dir: &Path,
    files: &mut Vec<PathBuf>,
) -> Result<()> {
    let directory = root.join(relative_dir);
    for entry in
        fs::read_dir(&directory).with_context(|| format!("read {}", directory.display()))?
    {
        let entry = entry?;
        let relative = relative_dir.join(entry.file_name());
        let path = root.join(&relative);
        let metadata =
            fs::symlink_metadata(&path).with_context(|| format!("inspect {}", path.display()))?;
        if metadata.file_type().is_symlink() {
            bail!(
                "extension package must not contain symlinks: {}",
                path.display()
            );
        }
        if metadata.is_dir() {
            collect_extension_package_files(root, &relative, files)?;
        } else if metadata.is_file() {
            files.push(relative);
        } else {
            bail!(
                "extension package contains unsupported file type: {}",
                path.display()
            );
        }
    }
    Ok(())
}

fn normalized_extension_relative_path(path: &Path) -> String {
    path.to_string_lossy().replace('\\', "/")
}

fn extension_manifest_version(extension_dir: &Path) -> Option<String> {
    let text = fs::read_to_string(extension_dir.join("manifest.json")).ok()?;
    let value = serde_json::from_str::<Value>(&text).ok()?;
    value
        .get("version")
        .and_then(Value::as_str)
        .filter(|value| !value.is_empty())
        .map(str::to_string)
}

fn required_extension_manifest_version(extension_dir: &Path) -> Result<String> {
    extension_manifest_version(extension_dir).with_context(|| {
        format!(
            "extension manifest has no version: {}",
            extension_dir.join("manifest.json").display()
        )
    })
}

fn extension_source_provenance(source_dir: &Path) -> &'static str {
    if env::var(CHATGPT_EXTENSION_DIR_ENV)
        .ok()
        .filter(|value| !value.trim().is_empty())
        .is_some_and(|value| paths_refer_to_same_location(source_dir, Path::new(value.trim())))
    {
        return "environment_override";
    }
    let crate_source = PathBuf::from(env!("CARGO_MANIFEST_DIR"))
        .join("..")
        .join("..")
        .join("extensions")
        .join("chatgpt-native");
    if paths_refer_to_same_location(source_dir, &crate_source) {
        return "source_checkout";
    }
    if let Ok(exe) = env::current_exe() {
        if let Some(prefix) = exe.parent().and_then(Path::parent) {
            for candidate in [
                prefix
                    .join("share")
                    .join("yoetz")
                    .join("extensions")
                    .join("chatgpt-native"),
                prefix.join("share").join("yoetz").join("chatgpt-native"),
            ] {
                if paths_refer_to_same_location(source_dir, &candidate) {
                    return "installed_share";
                }
            }
        }
    }
    "explicit_path"
}

fn ensure_extension_source_matches_cli(
    source_dir: &Path,
    source_version: &str,
    source_provenance: &str,
) -> Result<()> {
    let source_parts = chrome_extension_version_parts(source_version).with_context(|| {
        format!("extension source version `{source_version}` is not a valid Chrome version")
    })?;
    let cli_parts = chrome_extension_version_parts(YOETZ_CLI_VERSION).with_context(|| {
        format!("yoetz CLI version `{YOETZ_CLI_VERSION}` is not a valid Chrome version")
    })?;
    if source_parts.len() != 3 {
        bail!(
            "refusing to sync extension source version `{source_version}` from {} ({source_provenance}); source versions must have exactly three components for yoetz CLI {YOETZ_CLI_VERSION}",
            source_dir.display()
        );
    }
    if cli_parts.len() < 3 {
        bail!("yoetz CLI version `{YOETZ_CLI_VERSION}` must have at least three components");
    }
    if source_parts[..3] == cli_parts[..3] {
        return Ok(());
    }
    let relationship = if source_parts[..3] < cli_parts[..3] {
        "older than"
    } else {
        "newer than"
    };
    bail!(
        "refusing to sync extension source version {source_version} from {} ({source_provenance}); it is {relationship} yoetz CLI {YOETZ_CLI_VERSION}",
        source_dir.display()
    )
}

fn chrome_extension_version_parts(version: &str) -> Option<Vec<u16>> {
    let parts = version
        .trim()
        .split('.')
        .map(str::parse::<u16>)
        .collect::<std::result::Result<Vec<_>, _>>()
        .ok()?;
    (1..=4).contains(&parts.len()).then_some(parts)
}

fn cli_version_prefix() -> Option<[u16; 3]> {
    let parts = chrome_extension_version_parts(YOETZ_CLI_VERSION)?;
    (parts.len() >= 3).then(|| [parts[0], parts[1], parts[2]])
}

fn extension_version_is_cli_compatible(version: &str) -> bool {
    let Some(expected) = cli_version_prefix() else {
        return version.trim() == YOETZ_CLI_VERSION;
    };
    let Some(parts) = chrome_extension_version_parts(version) else {
        return false;
    };
    parts.len() >= 3 && parts[..3] == expected
}

fn managed_extension_counter(source_version: &str, managed_version: Option<&str>) -> Option<u16> {
    let source_parts = chrome_extension_version_parts(source_version)?;
    if source_parts.len() != 3 {
        return None;
    }
    let managed_parts = chrome_extension_version_parts(managed_version?)?;
    (managed_parts.len() == 4 && managed_parts[..3] == source_parts[..3]).then(|| managed_parts[3])
}

fn next_managed_extension_version(
    source_version: &str,
    current_managed_version: Option<&str>,
) -> Result<String> {
    let source_parts = chrome_extension_version_parts(source_version).with_context(|| {
        format!("extension version `{source_version}` is not a valid Chrome extension version")
    })?;
    if source_parts.len() != 3 {
        bail!(
            "managed extension source version must have exactly three components, got `{source_version}`"
        );
    }
    let counter = managed_extension_counter(source_version, current_managed_version)
        .unwrap_or(0)
        .checked_add(1)
        .context("managed extension version counter exhausted at 65535")?;
    Ok(format!("{source_version}.{counter}"))
}

fn write_extension_manifest_version(extension_dir: &Path, version: &str) -> Result<()> {
    let manifest_path = extension_dir.join("manifest.json");
    let text = fs::read_to_string(&manifest_path)
        .with_context(|| format!("read extension manifest {}", manifest_path.display()))?;
    let mut manifest = serde_json::from_str::<Value>(&text)
        .with_context(|| format!("parse extension manifest {}", manifest_path.display()))?;
    manifest["version"] = Value::String(version.to_string());
    let mut rendered = serde_json::to_string_pretty(&manifest)
        .with_context(|| format!("render extension manifest {}", manifest_path.display()))?;
    rendered.push('\n');
    fs::write(&manifest_path, rendered)
        .with_context(|| format!("write extension manifest {}", manifest_path.display()))
}

fn extension_version_skew_message(
    extension_version: Option<&str>,
    site_flag: Option<&str>,
) -> Option<String> {
    let update_hint = match site_flag {
        Some(site_flag) => format!("yoetz browser extension update {site_flag}"),
        None => {
            "yoetz browser extension update --chatgpt or yoetz browser extension update --claude"
                .to_string()
        }
    };
    let extension_version = match extension_version.map(str::trim) {
        Some(version) if !version.is_empty() => version,
        _ => {
            return Some(format!(
                "loaded chrome-extension-native extension did not advertise a non-empty version; run {update_hint}"
            ))
        }
    };
    if extension_version_is_cli_compatible(extension_version) {
        return None;
    }
    Some(format!(
        "loaded chrome-extension-native extension version {extension_version} does not match yoetz CLI {YOETZ_CLI_VERSION}; run {update_hint}"
    ))
}

fn managed_extension_identity_message(
    observed_version: Option<&str>,
    expected_version: Option<&str>,
    managed_dir: &Path,
) -> Option<String> {
    let observed = match observed_version.map(str::trim) {
        Some(version) if !version.is_empty() => version,
        _ => {
            return Some(format!(
                "loaded Yoetz extension did not advertise a non-empty version; managed copy is {}",
                managed_dir.display()
            ))
        }
    };
    let expected = match expected_version.map(str::trim) {
        Some(version) if !version.is_empty() => version,
        _ => {
            return Some(format!(
                "managed extension copy at {} has no stamped sync identity; run yoetz browser extension update --chatgpt or yoetz browser extension update --claude to initialize it",
                managed_dir.display()
            ))
        }
    };
    let observed_parts = chrome_extension_version_parts(observed);
    let expected_parts = chrome_extension_version_parts(expected);
    if expected_parts.as_ref().is_none_or(|parts| parts.len() != 4) {
        return Some(format!(
            "managed extension copy at {} has no stamped sync identity; run `yoetz browser extension update --chatgpt` or `yoetz browser extension update --claude` to initialize it",
            managed_dir.display()
        ));
    }
    if observed == expected {
        return None;
    }
    if observed_parts
        .as_ref()
        .is_some_and(|parts| parts.len() == 3)
        && expected_parts
            .as_ref()
            .is_some_and(|parts| parts.len() == 4)
    {
        return Some(format!(
            "Chrome is running a non-managed copy of the Yoetz extension; one-time migration: remove the Yoetz card in chrome://extensions, then Load unpacked {}",
            managed_dir.display()
        ));
    }
    if extension_version_is_cli_compatible(observed)
        && extension_version_is_cli_compatible(expected)
    {
        return Some(format!(
            "Chrome is running a stale managed copy of the Yoetz extension (loaded {observed}, expected {expected}); run `yoetz browser extension update --chatgpt` or `yoetz browser extension update --claude`, or reload {} in chrome://extensions",
            managed_dir.display()
        ));
    }
    Some(format!(
        "loaded Yoetz extension version {observed} does not match managed copy {expected} at {}; run `yoetz browser extension update --chatgpt` or `yoetz browser extension update --claude`",
        managed_dir.display()
    ))
}

/// The connection status plus what only the service worker knows: its jobs and
/// its telemetry. Each of the two waits up to `CONTROL_READ_TIMEOUT`.
pub fn status() -> Result<ExtensionStatus> {
    let mut status = connection_status()?;
    if let Some(instance) = latest_instance_with_hello(&status.connected_instances).cloned() {
        status.active_jobs = fetch_active_jobs_for_instance(&instance, None);
        status.sw_telemetry = fetch_sw_telemetry_for_instance(&instance);
    }
    Ok(status)
}

fn latest_instance_with_hello(
    instances: &[ExtensionInstanceStatus],
) -> Option<&ExtensionInstanceStatus> {
    instances
        .iter()
        .filter(|instance| instance_has_extension_hello(instance))
        .max_by_key(|instance| instance.last_seen_ms)
}

/// `status()` from the local records and sockets alone, without a message to
/// the service worker. `active_jobs` and `sw_telemetry` stay empty.
pub fn connection_status() -> Result<ExtensionStatus> {
    let paths = extension_paths()?;
    let token_present = paths.token_path.exists();
    let manifest_installed = paths.manifest_path.exists();
    let wrapper_installed = paths.wrapper_path.exists();
    let status_file_present = paths.status_path.exists();
    let connected_instances = connected_extension_instances(&paths).instances;
    let socket_reachable = socket_reachable(&paths.socket_path) || !connected_instances.is_empty();
    let status_value = read_status_file(&paths.status_path);
    let latest_instance_with_hello = latest_instance_with_hello(&connected_instances);
    let extension_value = status_value
        .as_ref()
        .and_then(|value| value.get("extension"))
        .and_then(Value::as_object);
    let legacy_hello_seen = connected_instances.is_empty()
        && socket_reachable
        && status_file_has_extension_hello(extension_value);
    let hello_seen = latest_instance_with_hello.is_some() || legacy_hello_seen;
    let extension_version = latest_instance_with_hello
        .and_then(|instance| instance.extension_version.clone())
        .or_else(|| {
            legacy_extension_status_string(legacy_hello_seen, extension_value, "extension_version")
        });
    let extension_instance_id = latest_instance_with_hello
        .and_then(|instance| instance.extension_instance_id.clone())
        .or_else(|| {
            legacy_extension_status_string(
                legacy_hello_seen,
                extension_value,
                "extension_instance_id",
            )
        });
    let extension_profile_email = latest_instance_with_hello
        .and_then(|instance| instance.profile_email.clone())
        .or_else(|| {
            legacy_extension_status_string(legacy_hello_seen, extension_value, "profile_email")
        });
    let extension_profile_id = latest_instance_with_hello
        .and_then(|instance| instance.profile_id.clone())
        .or_else(|| {
            legacy_extension_status_string(legacy_hello_seen, extension_value, "profile_id")
        });
    let recipes = latest_instance_with_hello
        .map(|instance| instance.recipes.clone())
        .unwrap_or_else(|| legacy_extension_recipes(extension_value));
    let claude_ready =
        socket_reachable && hello_seen && recipes.iter().any(|recipe| recipe == "claude");
    let gemini_ready =
        socket_reachable && hello_seen && recipes.iter().any(|recipe| recipe == "gemini");
    let protocol_version_mismatch = status_value
        .as_ref()
        .and_then(|value| value.get("version_mismatch"))
        .and_then(Value::as_str)
        .map(str::to_string);
    let extension_version_mismatch = hello_seen
        .then(|| extension_version_skew_message(extension_version.as_deref(), None))
        .flatten();
    let version_mismatch = protocol_version_mismatch
        .clone()
        .or_else(|| extension_version_mismatch.clone());
    let managed_extension_dir = managed_chatgpt_extension_dir()?;
    let managed_extension_version = extension_manifest_version(&managed_extension_dir);
    let managed_copy_mismatch = hello_seen
        .then(|| {
            managed_extension_identity_message(
                extension_version.as_deref(),
                managed_extension_version.as_deref(),
                &managed_extension_dir,
            )
        })
        .flatten();
    let manual_handoff = status_value
        .as_ref()
        .and_then(|value| value.get("last_manual_handoff"))
        .and_then(Value::as_object)
        .is_some();
    let status = if version_mismatch.is_some() {
        "version_mismatch"
    } else if managed_copy_mismatch.is_some() {
        "managed_copy_mismatch"
    } else if socket_reachable && hello_seen {
        "connected"
    } else if manual_handoff {
        "manual_handoff"
    } else if socket_reachable {
        "missing_extension"
    } else if manifest_installed && wrapper_installed && token_present {
        "disconnected"
    } else {
        "not_installed"
    };
    let detail = match status {
        "connected" => {
            if let Some(email) = &extension_profile_email {
                format!(
                    "native host socket is reachable and extension hello was observed for Chrome profile email {email}"
                )
            } else {
                "native host socket is reachable and extension hello was observed".to_string()
            }
        }
        "missing_extension" => {
            "native host socket is reachable, but no extension hello was observed".to_string()
        }
        "version_mismatch" => status_value
            .as_ref()
            .and_then(|value| value.get("version_mismatch"))
            .and_then(Value::as_str)
            .map(str::to_string)
            .or_else(|| version_mismatch.clone())
            .unwrap_or_else(|| "extension/native protocol version mismatch".to_string()),
        "managed_copy_mismatch" => managed_copy_mismatch
            .clone()
            .unwrap_or_else(|| "loaded extension does not match the managed copy".to_string()),
        "manual_handoff" => status_value
            .as_ref()
            .and_then(|value| value.get("last_manual_handoff"))
            .and_then(|value| value.get("message"))
            .and_then(Value::as_str)
            .unwrap_or("last ChatGPT job requires manual handoff")
            .to_string(),
        "disconnected" => "native host is installed but no extension connection is reachable".to_string(),
        _ => "run `yoetz browser extension install-host --chatgpt` and install/load the Chrome extension".to_string(),
    };
    Ok(ExtensionStatus {
        status,
        native_host_name: NATIVE_HOST_NAME,
        extension_id: EXTENSION_ID,
        hello_seen,
        extension_version,
        extension_instance_id,
        extension_profile_email,
        extension_profile_id,
        manifest_path: paths.manifest_path,
        manifest_installed,
        wrapper_path: paths.wrapper_path,
        wrapper_installed,
        socket_path: paths.socket_path,
        socket_reachable,
        token_path: paths.token_path,
        token_present,
        status_path: paths.status_path,
        status_file_present,
        active_jobs: Vec::new(),
        sw_telemetry: None,
        connected_instances,
        recipes,
        claude_ready,
        gemini_ready,
        protocol_version: PROTOCOL_VERSION,
        detail,
    })
}

/// yz-7xv: extension update reloads the service worker; for a short window
/// (measured ~5s) afterwards the site status is not yet "connected", so an
/// immediately following `yoetz browser recipe` declines to auto-select
/// chrome-extension-native and rejects the instance-id selector. `update`
/// therefore waits here until the reloaded instance is reachable again (same
/// status gate the recipe funnel uses) before reporting success.
/// Bounded by EXTENSION_RELOAD_VERIFY_TIMEOUT; a timeout returns Ok with the
/// observed non-connected status so the update result is not lost — the
/// subsequent recipe failure carries the discriminated selector error.
/// yz-7xv: Wait until the RELOADED extension instance is connected at the
/// expected version. Baseline identity is mandatory: a "connected" status
/// alone cannot distinguish the OLD worker still holding its port from the
/// NEW one, so the loop requires the instance id to differ from
/// pre_instance_id AND extension_version == expected_version (which is the
/// version verification itself). Bounded by EXTENSION_RELOAD_VERIFY_TIMEOUT;
/// on timeout returns Err with the last observed status and never exits 0
/// without a verified new-version hello.
pub fn wait_for_reloaded_instance(
    recipe: BuiltinWebRecipe,
    pre_native_instance_id: &str,
    target_extension_instance_id: &str,
    expected_version: &str,
) -> Result<ExtensionStatus> {
    let deadline = Instant::now() + EXTENSION_RELOAD_VERIFY_TIMEOUT;
    // Deferred init: every path through the match assigns it before the
    // timeout bail reads it, and if the bail were ever reached before an
    // assignment the error reading "last status: <empty>" would be
    // unrepresentable.
    let mut last_state;
    loop {
        match status() {
            Ok(status) => {
                // yz-7xv recut 2: extension_instance_id is STABLE across a
                // reload (it is the profile selector; today's experiment
                // measured native_18d5753f... -> native_18d57805... at +5s
                // while ext_937d... stayed fixed). So the identity that
                // changes is native_instance_id. Select the profile's entry
                // by extension_instance_id, and release only when THAT
                // entry's native id differs from the pre-reload capture AND
                // the version matches.
                let entry = if !target_extension_instance_id.is_empty() {
                    status.connected_instances.iter().find(|entry| {
                        entry.extension_instance_id.as_deref() == Some(target_extension_instance_id)
                    })
                } else {
                    None
                };
                let version_matches = entry
                    .map(|entry| entry.extension_version.as_deref() == Some(expected_version))
                    .unwrap_or(false);
                let native_id = entry.map(|entry| entry.native_instance_id.as_str());
                let recipe_ready = match recipe {
                    BuiltinWebRecipe::Claude => {
                        status.claude_ready
                            || entry
                                .is_some_and(|entry| entry.recipes.iter().any(|r| r == "claude"))
                    }
                    BuiltinWebRecipe::Gemini => {
                        status.gemini_ready
                            || entry
                                .is_some_and(|entry| entry.recipes.iter().any(|r| r == "gemini"))
                    }
                    BuiltinWebRecipe::Chatgpt => true,
                };
                if status.status == "connected"
                    && recipe_ready
                    && version_matches
                    && native_id.is_some_and(|id| !id.is_empty() && id != pre_native_instance_id)
                {
                    return Ok(status);
                }
                last_state = format!(
                    "status: {}, selected-entry native id: {}, version: {}",
                    status.status,
                    native_id.unwrap_or("<entry not found>"),
                    entry
                        .and_then(|entry| entry.extension_version.as_deref())
                        .unwrap_or("<none>")
                );
            }
            Err(error) => {
                last_state = format!("status probe failed: {error}");
            }
        }
        if Instant::now() >= deadline {
            bail!(
                "reloaded extension did not reconnect within {}s (last status: {last_state}); check chrome://extensions and re-run `yoetz browser extension update`",
                EXTENSION_RELOAD_VERIFY_TIMEOUT.as_secs()
            );
        }
        thread::sleep(EXTENSION_RELOAD_VERIFY_INTERVAL);
    }
}

/// yz-7xv: Ask the newest hello instance for its active (non-terminal) jobs.
/// Read-only discovery for operators who lost the run id: the reply carries
/// run_id, phase/status, started_at, tab_id and the exact `inspect` command.
/// Best-effort: any transport or parse failure returns an empty listing with
/// the error swallowed so status/inspect listing paths can degrade gracefully.
fn fetch_active_jobs_for_instance(
    instance: &ExtensionInstanceStatus,
    recipe: Option<BuiltinWebRecipe>,
) -> Vec<ActiveExtensionJob> {
    let payload = match recipe {
        Some(recipe) => json!({ "recipe": recipe.as_str() }),
        None => json!({}),
    };
    let selector = ExtensionInstanceSelector {
        profile_email: instance.profile_email.as_deref(),
        extension_instance_id: instance.extension_instance_id.as_deref(),
        extension_profile_id: instance.profile_id.as_deref(),
    };
    match send_control_job_with_recipe(
        "list_jobs",
        payload,
        selector,
        recipe.map(|recipe| recipe.as_str()),
    ) {
        Ok(response) => parse_active_jobs(&response.payload),
        Err(_) => Vec::new(),
    }
}

pub fn list_active_jobs(
    selector: ExtensionInstanceSelector<'_>,
    recipe: Option<BuiltinWebRecipe>,
) -> Result<Vec<ActiveExtensionJob>> {
    let response = send_control_job_with_recipe(
        "list_jobs",
        recipe
            .map(|recipe| json!({ "recipe": recipe.as_str() }))
            .unwrap_or_else(|| json!({})),
        selector,
        recipe.map(|recipe| recipe.as_str()),
    )?;
    Ok(parse_active_jobs(&response.payload))
}

pub fn prune_stale_instance_records() -> Result<usize> {
    let paths = extension_paths()?;
    Ok(prune_stale_instance_records_at(&paths))
}

pub fn doctor() -> Result<DoctorReport> {
    let paths = extension_paths()?;
    let status_value = read_status_file(&paths.status_path);
    let connected_instances = connected_extension_instances(&paths).instances;
    let latest_instance_with_hello = latest_instance_with_hello(&connected_instances);
    let extension_value = status_value
        .as_ref()
        .and_then(|value| value.get("extension"))
        .and_then(Value::as_object);
    let socket_is_reachable =
        socket_reachable(&paths.socket_path) || !connected_instances.is_empty();
    let legacy_hello_seen = connected_instances.is_empty()
        && socket_is_reachable
        && status_file_has_extension_hello(extension_value);
    let extension_status = latest_instance_with_hello
        .map(|instance| {
            let version = instance
                .extension_version
                .as_deref()
                .unwrap_or("unknown-extension-version");
            let extension_instance_id = instance
                .extension_instance_id
                .as_deref()
                .unwrap_or("unknown-extension-instance");
            match instance.profile_email.as_deref() {
                Some(email) if !email.is_empty() => {
                    format!("extension_version={version}, extension_instance_id={extension_instance_id}, chrome_profile_email={email}")
                }
                _ => format!("extension_version={version}, extension_instance_id={extension_instance_id}"),
            }
        })
        .or_else(|| {
            if !legacy_hello_seen {
                return None;
            }
            let value = extension_value?;
            let version = value.get("extension_version").and_then(Value::as_str)?;
            let extension_instance_id = value
                .get("extension_instance_id")
                .and_then(Value::as_str)
                .unwrap_or("unknown-extension-instance");
            let profile_email = value.get("profile_email").and_then(Value::as_str);
            Some(match profile_email {
                Some(email) if !email.is_empty() => {
                    format!("extension_version={version}, extension_instance_id={extension_instance_id}, chrome_profile_email={email}")
                }
                _ => format!("extension_version={version}, extension_instance_id={extension_instance_id}"),
            })
        })
        .unwrap_or_else(|| "no extension hello observed".to_string());
    let extension_protocol = latest_instance_with_hello
        .map(|instance| instance.protocol_version as u64)
        .or_else(|| {
            if !legacy_hello_seen {
                return None;
            }
            extension_value
                .and_then(|value| value.get("protocol_version"))
                .and_then(Value::as_u64)
        });
    let observed_extension_version = latest_instance_with_hello
        .and_then(|instance| instance.extension_version.clone())
        .or_else(|| {
            legacy_extension_status_string(legacy_hello_seen, extension_value, "extension_version")
        });
    let extension_version_mismatch =
        extension_version_skew_message(observed_extension_version.as_deref(), None);
    let extension_instance_id = latest_instance_with_hello
        .and_then(|instance| instance.extension_instance_id.clone())
        .or_else(|| {
            legacy_extension_status_string(
                legacy_hello_seen,
                extension_value,
                "extension_instance_id",
            )
        });
    let managed_extension_dir = managed_chatgpt_extension_dir()?;
    let managed_extension_version = extension_manifest_version(&managed_extension_dir);
    let managed_copy_mismatch = managed_extension_identity_message(
        observed_extension_version.as_deref(),
        managed_extension_version.as_deref(),
        &managed_extension_dir,
    );
    let managed_copy_check = match (
        observed_extension_version.as_deref(),
        managed_extension_version.as_deref(),
        managed_copy_mismatch.as_deref(),
    ) {
        (_, _, Some(message)) => DoctorCheck {
            name: "managed_extension_copy",
            ok: false,
            detail: message.to_string(),
        },
        (Some(observed), Some(expected), None) if observed == expected => DoctorCheck {
            name: "managed_extension_copy",
            ok: true,
            detail: format!(
                "loaded managed extension version {expected} from {}",
                managed_extension_dir.display()
            ),
        },
        (None, _, None) => DoctorCheck {
            name: "managed_extension_copy",
            ok: false,
            detail: "no extension version observed".to_string(),
        },
        (_, None, None) => DoctorCheck {
            name: "managed_extension_copy",
            ok: true,
            detail: format!(
                "managed extension copy has not been prepared at {}",
                managed_extension_dir.display()
            ),
        },
        _ => DoctorCheck {
            name: "managed_extension_copy",
            ok: false,
            detail: "loaded extension identity could not be verified".to_string(),
        },
    };
    let version_detail = status_value
        .as_ref()
        .and_then(|value| value.get("version_mismatch"))
        .and_then(Value::as_str)
        .map(str::to_string)
        .or_else(|| extension_version_mismatch.clone())
        .unwrap_or_else(|| {
            observed_extension_version
                .as_deref()
                .map(|version| {
                    format!(
                        "protocol_version={PROTOCOL_VERSION}, cli_version={YOETZ_CLI_VERSION}, extension_version={version}"
                    )
                })
                .unwrap_or_else(|| format!("protocol_version={PROTOCOL_VERSION}"))
        });
    let checks = vec![
        DoctorCheck {
            name: "manifest",
            ok: paths.manifest_path.exists(),
            detail: paths.manifest_path.display().to_string(),
        },
        DoctorCheck {
            name: "wrapper",
            ok: paths.wrapper_path.exists(),
            detail: paths.wrapper_path.display().to_string(),
        },
        wrapper_target_doctor_check(&paths.wrapper_path),
        token_doctor_check(&paths.token_path),
        DoctorCheck {
            name: "socket",
            ok: socket_is_reachable,
            detail: if connected_instances.is_empty() {
                paths.socket_path.display().to_string()
            } else {
                observed_extension_profiles(&connected_instances)
            },
        },
        bridge_heartbeat_doctor_check(status_value.as_ref()),
        DoctorCheck {
            name: "extension_hello",
            ok: extension_protocol.is_some(),
            detail: extension_status,
        },
        DoctorCheck {
            name: "version_compatible",
            ok: extension_protocol == Some(PROTOCOL_VERSION as u64)
                && extension_version_mismatch.is_none(),
            detail: version_detail,
        },
        managed_copy_check,
        DoctorCheck {
            name: "extension_instance_id",
            ok: extension_instance_id.is_some(),
            detail: extension_instance_id.unwrap_or_else(|| {
                "no extension instance id observed; run `yoetz browser extension update --chatgpt` or reload the managed unpacked extension in chrome://extensions".to_string()
            }),
        },
        identity_permission_doctor_check(latest_instance_with_hello, legacy_hello_seen, extension_value),
        cli_path_doctor_check(),
        DoctorCheck {
            name: "stable_extension_id",
            ok: EXTENSION_ID == extension_id_from_public_key(EXTENSION_KEY)?,
            detail: EXTENSION_ID.to_string(),
        },
    ];
    let ok = checks.iter().all(|check| check.ok);
    Ok(DoctorReport { ok, checks })
}

pub fn doctor_with_auth_probe(
    selector: ExtensionInstanceSelector<'_>,
    recipe: BuiltinWebRecipe,
) -> Result<DoctorReport> {
    let mut report = doctor()?;
    report.checks.push(site_auth_doctor_check(selector, recipe));
    report.ok = report.checks.iter().all(|check| check.ok);
    Ok(report)
}

// yz-y0p: a stale `yoetz` earlier on PATH keeps driving the new extension with
// an old CLI (observed live: 0.5.67 shadowing 0.5.78). Fail doctor when PATH
// resolves `yoetz` to a different binary than the one running. Advisory-only
// when the current exe is not itself a `yoetz` binary (cargo test / target).
fn cli_path_doctor_check() -> DoctorCheck {
    let skipped = |detail: &str| DoctorCheck {
        name: "cli_path",
        ok: true,
        detail: detail.to_string(),
    };
    let Ok(current) = env::current_exe() else {
        return skipped("current exe unknown; PATH check skipped");
    };
    let is_yoetz_binary = current
        .file_stem()
        .and_then(|stem| stem.to_str())
        .map(|stem| stem == "yoetz")
        .unwrap_or(false);
    if !is_yoetz_binary {
        return skipped("running binary is not a `yoetz` executable; PATH check skipped");
    }
    let exe_name = format!("yoetz{}", env::consts::EXE_SUFFIX);
    let on_path = env::var_os("PATH").and_then(|path| {
        env::split_paths(&path)
            .map(|dir| dir.join(&exe_name))
            .find(|candidate| candidate.is_file())
    });
    let Some(on_path) = on_path else {
        return skipped("no `yoetz` found on PATH");
    };
    let same = match (fs::canonicalize(&on_path), fs::canonicalize(&current)) {
        (Ok(resolved), Ok(running)) => resolved == running,
        _ => true, // cannot compare; do not fail doctor on a filesystem hiccup
    };
    DoctorCheck {
        name: "cli_path",
        ok: same,
        detail: if same {
            format!(
                "PATH resolves `yoetz` to the running binary {}",
                on_path.display()
            )
        } else {
            format!(
                "PATH resolves `yoetz` to {} which is not the running binary; remove the stale shadow or fix PATH order",
                on_path.display()
            )
        },
    }
}

fn site_auth_doctor_check(
    selector: ExtensionInstanceSelector<'_>,
    recipe: BuiltinWebRecipe,
) -> DoctorCheck {
    match site_auth_probe(selector, recipe) {
        Ok(payload) => auth_doctor_check_from_payload(&payload, recipe),
        Err(error) => DoctorCheck {
            name: match recipe {
                BuiltinWebRecipe::Chatgpt => "chatgpt_auth",
                BuiltinWebRecipe::Claude => "claude_auth",
                BuiltinWebRecipe::Gemini => "gemini_auth",
            },
            ok: recipe == BuiltinWebRecipe::Chatgpt,
            detail: format!("status=probe_unavailable, auth probe unavailable: {error}"),
        },
    }
}

#[cfg(test)]
fn chatgpt_auth_doctor_check_from_payload(payload: &Value) -> DoctorCheck {
    auth_doctor_check_from_payload(payload, BuiltinWebRecipe::Chatgpt)
}

fn auth_doctor_check_from_payload(payload: &Value, recipe: BuiltinWebRecipe) -> DoctorCheck {
    let status = payload
        .get("status")
        .and_then(Value::as_str)
        .unwrap_or("unknown");
    let authenticated = payload
        .get("authenticated")
        .and_then(Value::as_bool)
        .unwrap_or(status == "authenticated");
    let mut detail = vec![format!("status={status}")];
    if let Some(message) = payload.get("message").and_then(Value::as_str) {
        detail.push(message.to_string());
    }
    if let Some(tab_id) = payload.get("tab_id").and_then(Value::as_u64) {
        detail.push(format!("tab_id={tab_id}"));
    }
    if let Some(selection) = payload.get("selection").and_then(Value::as_str) {
        detail.push(format!("selection={selection}"));
    }
    if let Some(count) = payload.get("yoetz_owned_tabs_open").and_then(Value::as_u64) {
        detail.push(format!("yoetz_owned_tabs_open={count}"));
    }
    if let Some(count) = payload
        .get("yoetz_owned_complete_tabs_open")
        .and_then(Value::as_u64)
    {
        detail.push(format!("yoetz_owned_complete_tabs_open={count}"));
    }
    if let Some(url) = payload
        .get("url")
        .or_else(|| payload.get("tab_url"))
        .and_then(Value::as_str)
    {
        detail.push(format!("url={url}"));
    }
    DoctorCheck {
        name: match recipe {
            BuiltinWebRecipe::Chatgpt => "chatgpt_auth",
            BuiltinWebRecipe::Claude => "claude_auth",
            BuiltinWebRecipe::Gemini => "gemini_auth",
        },
        ok: authenticated || !is_confirmed_unusable_chatgpt_auth_status(status),
        detail: detail.join(", "),
    }
}

fn is_confirmed_unusable_chatgpt_auth_status(status: &str) -> bool {
    // Only hard-fail doctor on statuses that prove ChatGPT cannot be used in the profile.
    matches!(
        status,
        "login_required" | "challenge_required" | "rate_limited" | "usage_limit_reached"
    )
}

pub fn site_auth_probe(
    selector: ExtensionInstanceSelector<'_>,
    recipe: BuiltinWebRecipe,
) -> Result<Value> {
    let response = send_site_control_job(
        "reconnect",
        json!({ "intent": "doctor_auth_probe", "recipe": recipe.as_str() }),
        selector,
        recipe,
    )?;
    Ok(response.payload)
}

pub fn reconnect(selector: ExtensionInstanceSelector<'_>) -> Result<Value> {
    let response = send_control_job("reconnect", json!({ "intent": "reconnect" }), selector)?;
    Ok(json!({
        "status": "ok",
        "transport": TRANSPORT_NAME,
        "response": response.payload,
    }))
}

pub fn reload_extension(selector: ExtensionInstanceSelector<'_>) -> Result<Value> {
    let _lifecycle_lock = acquire_extension_lifecycle_exclusive("reload native extension")?;
    reload_extension_unlocked(selector)
}

fn reload_extension_unlocked(selector: ExtensionInstanceSelector<'_>) -> Result<Value> {
    let response = send_control_job(
        "reconnect",
        json!({ "intent": "reload_extension" }),
        selector,
    )?;
    let reload_started =
        response.payload.get("status").and_then(Value::as_str) == Some("reloading");
    if !reload_started {
        bail!(
            "connected extension did not acknowledge reload; run `yoetz browser extension update --chatgpt` or reload the managed unpacked extension in chrome://extensions"
        );
    }
    Ok(json!({
        "status": "reloading",
        "transport": TRANSPORT_NAME,
        "response": response.payload,
    }))
}

pub fn update_extension(
    selector: ExtensionInstanceSelector<'_>,
    recipe: BuiltinWebRecipe,
) -> Result<Value> {
    let _lifecycle_lock = acquire_extension_lifecycle_exclusive("update native extension")?;
    let paths = extension_paths()?;
    let targets = extension_update_targets(&paths, selector)?;
    let update = prepare_managed_chatgpt_extension_unlocked()?;
    let expected_version = update
        .manifest_version
        .as_deref()
        .context("managed extension copy has no stamped manifest version")?;
    // Check every target before the first reload so a wrong-path load fails
    // closed before any side effect.
    for target in &targets {
        ensure_reload_can_reach_managed_copy(target, &update)?;
    }
    // Reload every target before waiting on any: the reconnect wait reads the
    // aggregate status, which a not-yet-reloaded profile can hold at
    // version_mismatch. yz-7xv: each target's native_instance_id is its
    // pre-reload baseline; extension_instance_id is stable across reloads.
    let mut reloads = Vec::with_capacity(targets.len());
    for target in &targets {
        reloads.push(reload_extension_unlocked(update_target_selector(
            target,
            selector,
            targets.len(),
        ))?);
    }
    let mut extension_instances = Vec::with_capacity(targets.len());
    let mut site_status = None;
    for (target, reload) in targets.iter().zip(reloads) {
        let instance = wait_for_extension_update(
            &paths,
            update_target_selector(target, selector, targets.len()),
            expected_version,
            recipe.as_str(),
            &target.native_instance_id,
        )
        .with_context(|| {
            format!(
                "managed extension source {} was copied, but the loaded extension did not activate the requested site capability",
                update.source_dir.display()
            )
        })?;
        // yz-7xv: do not return while the reloaded worker is still
        // reconnecting — the next command in the release runbook
        // (update-then-run) would race the reload window and reject the
        // instance-id selector. The new-instance wait IS the version
        // verification (instance id differs from the pre reload baseline AND
        // version == expected_version).
        site_status = Some(wait_for_reloaded_instance(
            recipe,
            &target.native_instance_id,
            target.extension_instance_id.as_deref().unwrap_or(""),
            expected_version,
        )?);
        extension_instances.push(json!({
            "reload": reload,
            "extension_instance": instance,
        }));
    }
    let site_status = site_status.context("extension update selected no instance")?;
    Ok(json!({
        "status": "updated",
        "transport": TRANSPORT_NAME,
        "extension_dir": update.extension_dir,
        "source_dir": update.source_dir,
        "source_version": update.source_version,
        "source_provenance": update.source_provenance,
        "loaded_extension_dirs": update.loaded_extension_dirs,
        "previous_manifest_version": update.previous_manifest_version,
        "manifest_version": update.manifest_version,
        "copy_status": update.status,
        "copied_files": update.copied_files,
        "extension_instances": extension_instances,
        "site_status": site_status.status,
        "site_status_detail": site_status.detail,
    }))
}

/// Instances `update` reloads. Every connected Chrome profile loads the one
/// managed copy, so with no selector all of them must reload, or the ones
/// left behind run stale code against the new CLI. A selector, or anything
/// `select_extension_instance` must refuse, keeps the single-instance path.
fn extension_update_targets(
    paths: &ExtensionPaths,
    selector: ExtensionInstanceSelector<'_>,
) -> Result<Vec<ExtensionInstanceStatus>> {
    let selector_given = non_empty_selector(selector.profile_email).is_some()
        || non_empty_selector(selector.extension_instance_id).is_some()
        || non_empty_selector(selector.extension_profile_id).is_some();
    if !selector_given {
        let connected = connected_extension_instances(paths);
        if connected.malformed_records == 0
            && connected.instances.len() > 1
            && connected.instances.iter().all(|instance| {
                non_empty_selector(instance.extension_instance_id.as_deref()).is_some()
            })
        {
            return Ok(connected.instances);
        }
    }
    Ok(vec![select_extension_instance(paths, selector)?])
}

fn update_target_selector<'a>(
    target: &'a ExtensionInstanceStatus,
    selector: ExtensionInstanceSelector<'a>,
    target_count: usize,
) -> ExtensionInstanceSelector<'a> {
    if target_count == 1 {
        return selector;
    }
    ExtensionInstanceSelector {
        extension_instance_id: target.extension_instance_id.as_deref(),
        ..ExtensionInstanceSelector::default()
    }
}

pub fn bridge_check_for_recipe(
    selector: ExtensionInstanceSelector<'_>,
    recipe: BuiltinWebRecipe,
) -> Result<Value> {
    let response = send_site_control_job(
        "reconnect",
        json!({ "intent": "bridge_check", "recipe": recipe.as_str() }),
        selector,
        recipe,
    )?;
    Ok(json!({
        "status": "ok",
        "transport": TRANSPORT_NAME,
        "recipe": recipe.as_str(),
        "live": false,
        "response": response.payload,
    }))
}

fn instance_advertises_recipe(
    instance: &ExtensionInstanceStatus,
    recipe: BuiltinWebRecipe,
) -> bool {
    instance
        .recipes
        .iter()
        .any(|value| value == recipe.as_str())
}

pub fn recipe_ready(
    selector: ExtensionInstanceSelector<'_>,
    recipe: BuiltinWebRecipe,
) -> Result<bool> {
    let paths = extension_paths()?;
    let instance = select_extension_instance(&paths, selector)?;
    Ok(instance_advertises_recipe(&instance, recipe))
}

pub fn canary(
    live: bool,
    selector: ExtensionInstanceSelector<'_>,
    recipe: BuiltinWebRecipe,
) -> Result<Value> {
    if !live {
        return bridge_check_for_recipe(selector, recipe);
    }
    let dir = tempfile::tempdir()?;
    let bundle_path = dir
        .path()
        .join(format!("yoetz-{}-native-canary.md", recipe.as_str()));
    fs::write(&bundle_path, "Reply with exactly OK.\n")?;
    // A successful automated canary should not leave a diagnostic tab behind.
    let close_tab_on_complete = true;
    let response = match recipe {
        BuiltinWebRecipe::Chatgpt => run_chatgpt_recipe(
            &ChatgptRecipeSpec {
                bundle_path: Some(bundle_path),
                attach_paths: Vec::new(),
                model: crate::chatgpt_recipe::CHATGPT_LATEST_CHAT_PRO_MODEL.to_string(),
                model_strategy: crate::chatgpt_recipe::ChatgptModelStrategy::Select,
                prompt: "Reply with exactly OK.".to_string(),
                browser_context_id: None,
                profile_email: selector.profile_email.map(str::to_string),
                extension_instance_id: selector.extension_instance_id.map(str::to_string),
                extension_profile_id: selector.extension_profile_id.map(str::to_string),
                conversation_id: None,
                run_id: new_id("canary"),
                wait_timeout_ms: 180_000,
                wait_interval_ms: 1_000,
                upload_timeout_ms: 30_000,
                send_timeout_ms: 120_000,
                close_tab_on_complete,
            },
            OutputFormat::Json,
        )?,
        BuiltinWebRecipe::Claude => run_claude_recipe(
            &ClaudeRecipeSpec {
                bundle_path: Some(bundle_path),
                attach_paths: Vec::new(),
                prompt: "Reply with exactly OK.".to_string(),
                browser_context_id: None,
                profile_email: selector.profile_email.map(str::to_string),
                extension_instance_id: selector.extension_instance_id.map(str::to_string),
                extension_profile_id: selector.extension_profile_id.map(str::to_string),
                conversation_id: None,
                run_id: new_id("canary"),
                wait_timeout_ms: 180_000,
                wait_interval_ms: 1_000,
                upload_timeout_ms: 30_000,
                attachment_stall_timeout_ms: 0,
                send_timeout_ms: 120_000,
                close_tab_on_complete,
                warnings: Vec::new(),
            },
            OutputFormat::Json,
        )?,
        BuiltinWebRecipe::Gemini => run_gemini_recipe(
            &GeminiRecipeSpec {
                bundle_path: Some(bundle_path),
                attach_paths: Vec::new(),
                prompt: "Reply with exactly OK.".to_string(),
                browser_context_id: None,
                profile_email: selector.profile_email.map(str::to_string),
                extension_instance_id: selector.extension_instance_id.map(str::to_string),
                extension_profile_id: selector.extension_profile_id.map(str::to_string),
                conversation_id: None,
                run_id: new_id("canary"),
                wait_timeout_ms: 180_000,
                wait_interval_ms: 1_000,
                upload_timeout_ms: 30_000,
                attachment_stall_timeout_ms: 0,
                send_timeout_ms: 120_000,
                close_tab_on_complete,
                warnings: Vec::new(),
            },
            OutputFormat::Json,
        )?,
    };
    validate_canary_response(&response.response)?;
    Ok(json!({
        "status": "ok",
        "transport": TRANSPORT_NAME,
        "recipe": recipe.as_str(),
        "live": true,
        "expected_response": "OK",
        "response": response.response,
        "model_used": response.model_used,
        "model_selection_status": response.model_selection_status,
        "warnings": response.warning_values(),
    }))
}

pub fn inspect_run(
    run_id: &str,
    dump_picker_html: Option<&Path>,
    allow_live_job: bool,
    selector: ExtensionInstanceSelector<'_>,
    recipe: BuiltinWebRecipe,
) -> Result<Value> {
    let trimmed = run_id.trim();
    if trimmed.is_empty() {
        bail!("--run-id is required");
    }
    if let Some(out_path) = dump_picker_html {
        return dump_picker_html_run(
            Some(trimmed),
            None,
            out_path,
            allow_live_job,
            false,
            selector,
            recipe,
        );
    }
    let response = send_site_control_job(
        "inspect_run",
        json!({ "run_id": trimmed, "recipe": recipe.as_str() }),
        selector,
        recipe,
    )?;
    Ok(json!({
        "status": "ok",
        "transport": TRANSPORT_NAME,
        "recipe": recipe.as_str(),
        "response": response.payload,
    }))
}

// `browser extension dump-picker`: capture the model-picker DOM through
// the extension's native channel. Writes the serialized menu HTML to
// `out_path` and prints capture diagnostics to stderr; the JSON payload
// stays small (no html field) so console output remains readable.
//
// Also reachable via the deprecated `browser extension inspect
// --dump-picker-html PATH` alias.
pub fn dump_picker_html_run(
    run_id: Option<&str>,
    tab_id: Option<i64>,
    out_path: &Path,
    allow_live_job: bool,
    select_model: bool,
    selector: ExtensionInstanceSelector<'_>,
    recipe: BuiltinWebRecipe,
) -> Result<Value> {
    if recipe != BuiltinWebRecipe::Chatgpt {
        bail!("dump-picker is only supported with --chatgpt");
    }
    let (mut payload, capture_run_id) =
        capture_target_payload(run_id, tab_id, allow_live_job, recipe)?;
    if select_model {
        payload["select_model"] = json!(true);
    }
    let response = send_site_control_job("dump_picker_html", payload, selector, recipe)?;
    finalize_picker_capture(out_path, &response.payload, capture_run_id, recipe)
}

// Shared --run-id / --tab-id addressing for the read-only capture commands
// (dump-picker, dump-conversation). --tab-id (yz-bwi) reaches a preserved
// `_yoetz` tab whose job record is retired, e.g. a run that failed closed in
// model_selection.
fn capture_target_payload(
    run_id: Option<&str>,
    tab_id: Option<i64>,
    allow_live_job: bool,
    recipe: BuiltinWebRecipe,
) -> Result<(Value, &str)> {
    let trimmed = run_id.map(str::trim).filter(|value| !value.is_empty());
    let mut payload = json!({ "recipe": recipe.as_str(), "allow_live_job": allow_live_job });
    match (trimmed, tab_id) {
        (Some(_), Some(_)) => bail!("pass either --run-id or --tab-id, not both"),
        (Some(run), None) => {
            payload["run_id"] = json!(run);
            Ok((payload, run))
        }
        (None, Some(id)) => {
            if id <= 0 {
                bail!("--tab-id must be a positive Chrome tab id");
            }
            payload["tab_id"] = json!(id);
            Ok((payload, ""))
        }
        (None, None) => bail!("--run-id is required unless --tab-id is passed"),
    }
}

// Process a dump_picker_html response envelope and write the capture file.
// Extracted from dump_picker_html_run so the happy path (envelope built + file
// written from a stubbed response) is testable without the native-messaging
// socket harness.
fn finalize_picker_capture(
    out_path: &Path,
    payload: &Value,
    run_id: &str,
    recipe: BuiltinWebRecipe,
) -> Result<Value> {
    // A failed envelope (run_not_found / picker_not_mounted / live_job_conflict)
    // arrives as status="failed" with a code — surface it with inspected_tabs
    // so the operator sees which tabs were tried and why, not a generic
    // "reply carried no html".
    if payload.get("status").and_then(Value::as_str) == Some("failed")
        || payload.get("code").and_then(Value::as_str).is_some()
    {
        let code = payload
            .get("code")
            .and_then(Value::as_str)
            .unwrap_or("dump_failed");
        let msg = payload
            .get("message")
            .and_then(Value::as_str)
            .unwrap_or("dump_picker_html failed");
        if let Some(tabs) = payload.get("inspected_tabs").and_then(Value::as_array) {
            let detail: Vec<String> = tabs
                .iter()
                .map(|t| {
                    let tab_id = t.get("tab_id").and_then(Value::as_i64).unwrap_or(0);
                    let code = t.get("code").and_then(Value::as_str).unwrap_or("?");
                    let err = t.get("error").and_then(Value::as_str).unwrap_or("");
                    format!("tab {tab_id} ({code}): {err}")
                })
                .collect();
            bail!("{code}: {msg}. inspected_tabs: [{}]", detail.join("; "));
        }
        bail!("{code}: {msg}");
    }
    let html = payload
        .get("html")
        .and_then(Value::as_str)
        .context("dump_picker_html reply carried no html")?;
    // Compute the UTF-8 byte length once; the content script reports the same
    // value (TextEncoder), so the envelope and the file agree.
    let bytes = html.len();
    if let Some(parent) = out_path.parent() {
        fs::create_dir_all(parent)
            .with_context(|| format!("create parent directory {}", parent.display()))?;
    }
    fs::write(out_path, html)
        .with_context(|| format!("write picker capture {}", out_path.display()))?;
    let opened_by_us = payload
        .get("opened_by_us")
        .and_then(Value::as_bool)
        .unwrap_or(false);
    let closed_after_dump = payload.get("closed_after_dump");
    if let Some(closed) = closed_after_dump.and_then(Value::as_bool) {
        eprintln!("closed_after_dump: {closed}");
    } else if closed_after_dump.is_some_and(Value::is_null) {
        eprintln!("closed_after_dump: (skipped, picker was already open)");
    }
    eprintln!(
        "picker capture written to {} ({bytes} bytes)",
        out_path.display()
    );
    eprintln!("opened_by_us: {opened_by_us}");
    let selection = payload.get("selection").filter(|value| !value.is_null());
    if let Some(selection) = selection {
        let field = |key: &str| match selection.get(key) {
            Some(Value::String(text)) => text.clone(),
            Some(Value::Null) | None => "null".to_string(),
            Some(other) => other.to_string(),
        };
        eprintln!(
            "selection: status={} model_used={} failure_reason={} picker_shape={} effort_move_method={} closed_pill_text={}",
            field("status"),
            field("model_used"),
            field("failure_reason"),
            field("picker_shape"),
            field("effort_move_method"),
            field("closed_pill_text"),
        );
    }
    Ok(json!({
        "status": "ok",
        "transport": TRANSPORT_NAME,
        "recipe": recipe.as_str(),
        "dump_picker_html": out_path.display().to_string(),
        "bytes": bytes,
        "opened_by_us": opened_by_us,
        "closed_after_dump": closed_after_dump,
        "selection": selection,
        "run_id": run_id,
    }))
}

// `browser extension dump-conversation` (yz-7iu): read-only recovery capture,
// sibling of dump-picker. Writes the serialized conversation-container HTML to
// `out_path` and reports the extractor's view next to the raw innerText length
// so the two can be compared (extractor-drift fixture + operator recovery).
// Never mutates the page; refuses a live job unless --allow-live-job (the
// gate lives in the content script, like dump-picker).
pub fn dump_conversation_run(
    run_id: Option<&str>,
    tab_id: Option<i64>,
    out_path: &Path,
    allow_live_job: bool,
    selector: ExtensionInstanceSelector<'_>,
    recipe: BuiltinWebRecipe,
) -> Result<Value> {
    if recipe != BuiltinWebRecipe::Chatgpt {
        bail!("dump-conversation is only supported with --chatgpt");
    }
    let (payload, capture_run_id) = capture_target_payload(run_id, tab_id, allow_live_job, recipe)?;
    let response = send_site_control_job("dump_conversation", payload, selector, recipe)?;
    finalize_conversation_capture(out_path, &response.payload, capture_run_id, recipe)
}

// Process a dump_conversation response envelope and write the capture file.
fn finalize_conversation_capture(
    out_path: &Path,
    payload: &Value,
    run_id: &str,
    recipe: BuiltinWebRecipe,
) -> Result<Value> {
    // A failed envelope (run_not_found / live_job_conflict / ...) arrives as
    // status="failed" with a code — surface it with inspected_tabs so the
    // operator sees which tabs were tried and why.
    if payload.get("status").and_then(Value::as_str) == Some("failed")
        || payload.get("code").and_then(Value::as_str).is_some()
    {
        let code = payload
            .get("code")
            .and_then(Value::as_str)
            .unwrap_or("dump_failed");
        let msg = payload
            .get("message")
            .and_then(Value::as_str)
            .unwrap_or("dump_conversation failed");
        if let Some(tabs) = payload.get("inspected_tabs").and_then(Value::as_array) {
            let detail: Vec<String> = tabs
                .iter()
                .map(|t| {
                    let tab_id = t.get("tab_id").and_then(Value::as_i64).unwrap_or(0);
                    let code = t.get("code").and_then(Value::as_str).unwrap_or("?");
                    let err = t.get("error").and_then(Value::as_str).unwrap_or("");
                    format!("tab {tab_id} ({code}): {err}")
                })
                .collect();
            bail!("{code}: {msg}. inspected_tabs: [{}]", detail.join("; "));
        }
        bail!("{code}: {msg}");
    }
    let html = payload
        .get("html")
        .and_then(Value::as_str)
        .context("dump_conversation reply carried no html")?;
    let bytes = html.len();
    if let Some(parent) = out_path.parent() {
        fs::create_dir_all(parent)
            .with_context(|| format!("create parent directory {}", parent.display()))?;
    }
    fs::write(out_path, html)
        .with_context(|| format!("write conversation capture {}", out_path.display()))?;
    let extracted_chars = payload
        .get("extracted_chars")
        .and_then(Value::as_u64)
        .unwrap_or(0);
    let raw_inner_text_chars = payload
        .get("raw_inner_text_chars")
        .and_then(Value::as_u64)
        .unwrap_or(0);
    let redactions = payload
        .get("redactions")
        .and_then(Value::as_u64)
        .unwrap_or(0);
    let extraction_method = payload
        .get("extraction_method")
        .and_then(Value::as_str)
        .unwrap_or("?");
    eprintln!(
        "conversation capture written to {} ({bytes} bytes)",
        out_path.display()
    );
    eprintln!(
        "extracted_text: {extracted_chars} chars ({extraction_method}); raw innerText: {raw_inner_text_chars} chars"
    );
    if redactions > 0 {
        eprintln!(
            "warning: {redactions} JWT-shaped string(s) redacted as [REDACTED_JWT] in the capture"
        );
    }
    Ok(json!({
        "status": "ok",
        "transport": TRANSPORT_NAME,
        "recipe": recipe.as_str(),
        "dump_conversation": out_path.display().to_string(),
        "bytes": bytes,
        "redactions": redactions,
        "conversation_id": payload.get("conversation_id"),
        "extraction_method": extraction_method,
        "extracted_chars": extracted_chars,
        "raw_inner_text_chars": raw_inner_text_chars,
        "run_id": if run_id.is_empty() { payload.get("run_id").cloned().unwrap_or(Value::Null) } else { json!(run_id) },
        "tab_id": payload.get("tab_id"),
    }))
}

pub fn grant_identity_permission(selector: ExtensionInstanceSelector<'_>) -> Result<Value> {
    let response = send_control_job("request_identity_permission", json!({}), selector)?;
    Ok(json!({
        "status": "ok",
        "transport": TRANSPORT_NAME,
        "response": response.payload,
    }))
}

fn select_recipe_instance_with_lifecycle_lock(
    paths: &ExtensionPaths,
    selector: ExtensionInstanceSelector<'_>,
    recipe_flag: &str,
    action: &str,
) -> Result<(ExtensionLifecycleLock, ExtensionInstanceStatus)> {
    let mut lifecycle_lock = acquire_extension_lifecycle_shared(action)?;
    let mut instance = select_extension_instance(paths, selector)?;
    if let Some(message) =
        extension_version_skew_message(instance.extension_version.as_deref(), Some(recipe_flag))
    {
        eprintln!("warning: {message}");
        drop(lifecycle_lock);
        match auto_heal_extension_version_skew(paths, selector) {
            Ok(Some(_)) => eprintln!(
                "info: refreshed and reloaded chrome-extension-native extension from packaged source"
            ),
            Ok(None) => {}
            Err(err) => eprintln!("warning: automatic extension update failed: {err:#}"),
        }
        lifecycle_lock = acquire_extension_lifecycle_shared(action)?;
        instance = select_extension_instance(paths, selector)?;
        if let Some(message) =
            extension_version_skew_message(instance.extension_version.as_deref(), Some(recipe_flag))
        {
            bail!(
                "refusing {action}: automatic extension refresh did not produce a compatible managed extension: {message}"
            );
        }
    }
    Ok((lifecycle_lock, instance))
}

pub(crate) fn acquire_chatgpt_recipe_lease(
    spec: &ChatgptRecipeSpec,
) -> Result<ExtensionRecipeLease> {
    let files = recipe_upload_files(spec.bundle_path.as_deref(), &spec.attach_paths)?;
    acquire_extension_recipe_lease(
        ExtensionInstanceSelector {
            profile_email: spec.profile_email.as_deref(),
            extension_instance_id: spec.extension_instance_id.as_deref(),
            extension_profile_id: spec.extension_profile_id.as_deref(),
        },
        BuiltinWebRecipe::Chatgpt,
        "--chatgpt",
        "ChatGPT native extension recipe",
        files.len(),
    )
}

pub(crate) fn acquire_claude_recipe_lease(spec: &ClaudeRecipeSpec) -> Result<ExtensionRecipeLease> {
    let files = recipe_upload_files(spec.bundle_path.as_deref(), &spec.attach_paths)?;
    acquire_extension_recipe_lease(
        ExtensionInstanceSelector {
            profile_email: spec.profile_email.as_deref(),
            extension_instance_id: spec.extension_instance_id.as_deref(),
            extension_profile_id: spec.extension_profile_id.as_deref(),
        },
        BuiltinWebRecipe::Claude,
        "--claude",
        "Claude native extension recipe",
        files.len(),
    )
}

fn acquire_extension_recipe_lease(
    selector: ExtensionInstanceSelector<'_>,
    recipe: BuiltinWebRecipe,
    recipe_flag: &str,
    action: &str,
    file_count: usize,
) -> Result<ExtensionRecipeLease> {
    let paths = extension_paths()?;
    let (lifecycle_lock, instance) =
        select_recipe_instance_with_lifecycle_lock(&paths, selector, recipe_flag, action)?;
    ensure_instance_matches_managed_copy(&instance)?;
    ensure_instance_supports_capability(&instance, NATIVE_JOB_COMMANDS_CAPABILITY)?;
    ensure_instance_supports_file_count(&instance, file_count)?;
    if recipe == BuiltinWebRecipe::Claude {
        ensure_instance_supports_recipe(&instance, "claude")?;
    }
    if recipe == BuiltinWebRecipe::Gemini {
        ensure_instance_supports_recipe(&instance, "gemini")?;
    }
    let recipe_str = match recipe {
        BuiltinWebRecipe::Claude => "claude",
        BuiltinWebRecipe::Gemini => "gemini",
        BuiltinWebRecipe::Chatgpt => "chatgpt",
    };
    ensure_recipe_not_in_cooldown(&instance, recipe_str)?;
    Ok(ExtensionRecipeLease {
        _lifecycle_lock: lifecycle_lock,
        paths,
        instance,
        recipe,
    })
}

pub fn run_chatgpt_recipe(
    spec: &ChatgptRecipeSpec,
    format: OutputFormat,
) -> Result<ExtensionRecipeResult> {
    let lease = acquire_chatgpt_recipe_lease(spec)?;
    run_chatgpt_recipe_with_lease(spec, format, &lease)
}

pub(crate) fn run_chatgpt_recipe_with_lease(
    spec: &ChatgptRecipeSpec,
    format: OutputFormat,
    lease: &ExtensionRecipeLease,
) -> Result<ExtensionRecipeResult> {
    if lease.recipe != BuiltinWebRecipe::Chatgpt {
        bail!("native extension recipe lease does not belong to ChatGPT");
    }
    let files = recipe_upload_files(spec.bundle_path.as_deref(), &spec.attach_paths)?;
    let token = read_capability_token(&lease.paths.token_path)?;
    let envelope = run_extension_recipe_with_reconnect(
        format,
        lease,
        reconnect_selector_for_instance(&lease.instance),
        BuiltinWebRecipe::Chatgpt,
        &spec.run_id,
        spec.wait_timeout_ms,
        recipe_inactivity_cap(spec.upload_timeout_ms, spec.send_timeout_ms),
        &files,
        &token,
        chatgpt_job_start_payload(spec, &files),
    )?;
    match envelope.kind.as_str() {
        "job_complete" => parse_recipe_result(envelope, BuiltinWebRecipe::Chatgpt)
            .with_chatgpt_phase(ChatgptTransportPhase::PostCompletion),
        "job_error" => Err(job_error(envelope)),
        "job_cancel" => Err(job_cancel_error(envelope, BuiltinWebRecipe::Chatgpt)),
        other => bail!("chrome-extension-native recipe returned unexpected terminal `{other}`"),
    }
}

pub fn run_claude_recipe(
    spec: &ClaudeRecipeSpec,
    format: OutputFormat,
) -> Result<ExtensionRecipeResult> {
    let lease = acquire_claude_recipe_lease(spec)?;
    run_claude_recipe_with_lease(spec, format, &lease)
}

pub(crate) fn run_claude_recipe_with_lease(
    spec: &ClaudeRecipeSpec,
    format: OutputFormat,
    lease: &ExtensionRecipeLease,
) -> Result<ExtensionRecipeResult> {
    if lease.recipe != BuiltinWebRecipe::Claude {
        bail!("native extension recipe lease does not belong to Claude");
    }
    let files = recipe_upload_files(spec.bundle_path.as_deref(), &spec.attach_paths)?;
    let token = read_capability_token(&lease.paths.token_path)?;
    let envelope = run_extension_recipe_with_reconnect(
        format,
        lease,
        reconnect_selector_for_instance(&lease.instance),
        BuiltinWebRecipe::Claude,
        &spec.run_id,
        spec.wait_timeout_ms,
        recipe_inactivity_cap(spec.upload_timeout_ms, spec.send_timeout_ms),
        &files,
        &token,
        claude_job_start_payload(spec, &files),
    )?;
    match envelope.kind.as_str() {
        "job_complete" => parse_recipe_result(envelope, BuiltinWebRecipe::Claude),
        "job_error" => Err(job_error_for_recipe(envelope, BuiltinWebRecipe::Claude)),
        "job_cancel" => Err(job_cancel_error(envelope, BuiltinWebRecipe::Claude)),
        other => bail!("chrome-extension-native recipe returned unexpected terminal `{other}`"),
    }
}

pub(crate) fn acquire_gemini_recipe_lease(spec: &GeminiRecipeSpec) -> Result<ExtensionRecipeLease> {
    let files = recipe_upload_files(spec.bundle_path.as_deref(), &spec.attach_paths)?;
    acquire_extension_recipe_lease(
        ExtensionInstanceSelector {
            profile_email: spec.profile_email.as_deref(),
            extension_instance_id: spec.extension_instance_id.as_deref(),
            extension_profile_id: spec.extension_profile_id.as_deref(),
        },
        BuiltinWebRecipe::Gemini,
        "--gemini",
        "Gemini native extension recipe",
        files.len(),
    )
}

pub fn run_gemini_recipe(
    spec: &GeminiRecipeSpec,
    format: OutputFormat,
) -> Result<ExtensionRecipeResult> {
    let lease = acquire_gemini_recipe_lease(spec)?;
    run_gemini_recipe_with_lease(spec, format, &lease)
}

pub(crate) fn run_gemini_recipe_with_lease(
    spec: &GeminiRecipeSpec,
    format: OutputFormat,
    lease: &ExtensionRecipeLease,
) -> Result<ExtensionRecipeResult> {
    if lease.recipe != BuiltinWebRecipe::Gemini {
        bail!("native extension recipe lease does not belong to Gemini");
    }
    let files = recipe_upload_files(spec.bundle_path.as_deref(), &spec.attach_paths)?;
    let token = read_capability_token(&lease.paths.token_path)?;
    let envelope = run_extension_recipe_with_reconnect(
        format,
        lease,
        reconnect_selector_for_instance(&lease.instance),
        BuiltinWebRecipe::Gemini,
        &spec.run_id,
        spec.wait_timeout_ms,
        recipe_inactivity_cap(spec.upload_timeout_ms, spec.send_timeout_ms),
        &files,
        &token,
        gemini_job_start_payload(spec, &files),
    )?;
    match envelope.kind.as_str() {
        "job_complete" => parse_recipe_result(envelope, BuiltinWebRecipe::Gemini),
        "job_error" => Err(job_error_for_recipe(envelope, BuiltinWebRecipe::Gemini)),
        "job_cancel" => Err(job_cancel_error(envelope, BuiltinWebRecipe::Gemini)),
        other => bail!("chrome-extension-native recipe returned unexpected terminal `{other}`"),
    }
}

fn run_extension_recipe_with_reconnect(
    format: OutputFormat,
    lease: &ExtensionRecipeLease,
    selector: ExtensionInstanceSelector<'_>,
    recipe: BuiltinWebRecipe,
    run_id: &str,
    wait_timeout_ms: u64,
    inactivity_cap: Duration,
    files: &[BundleInfo],
    token: &str,
    start_payload: Value,
) -> Result<ProtocolEnvelope> {
    let mut phase = None;
    let result = drive_extension_recipe(
        format,
        lease,
        selector,
        recipe,
        run_id,
        wait_timeout_ms,
        inactivity_cap,
        files,
        token,
        start_payload,
        &mut phase,
    );
    let Some(phase) = phase else {
        return result;
    };
    let err = match result {
        Err(err) => err,
        // A native host that restarted after the send does not know about it and
        // can report `side_effect_started: false`.
        Ok(envelope) if phase != ChatgptTransportPhase::Upload => match envelope.kind.as_str() {
            "job_error" => job_error_for_recipe(envelope, recipe),
            "job_cancel" => job_cancel_error(envelope, recipe),
            _ => return Ok(envelope),
        },
        Ok(envelope) => return Ok(envelope),
    };
    Err(crate::web_recipe::mark_terminal_fallback_phase(
        err, recipe, phase,
    ))
}

/// `phase` is `None` until the extension may have the job, then the last phase
/// the job can have reached.
fn drive_extension_recipe(
    format: OutputFormat,
    lease: &ExtensionRecipeLease,
    selector: ExtensionInstanceSelector<'_>,
    recipe: BuiltinWebRecipe,
    run_id: &str,
    wait_timeout_ms: u64,
    inactivity_cap: Duration,
    files: &[BundleInfo],
    token: &str,
    start_payload: Value,
    phase: &mut Option<ChatgptTransportPhase>,
) -> Result<ProtocolEnvelope> {
    let workspace_id = workspace_id()?;
    // yz-qth: the native host handles exactly one frame per local connection,
    // so each (re)start of a job uses a fresh connection and job id.
    let start_job = || -> Result<(String, SocketStream)> {
        let job_id = new_id("job");
        let mut stream = connect_socket(&lease.instance.socket_path).with_context(|| {
            format!(
                "chrome-extension-native bridge is not connected at {}. Run `yoetz browser extension doctor --{}` then open Chrome with the Yoetz extension enabled.",
                lease.instance.socket_path.display(),
                recipe.as_str()
            )
        })?;
        let start = ProtocolEnvelope::new_with_workspace(
            "job_start",
            Some(job_id.clone()),
            Some(run_id.to_string()),
            Some(workspace_id.clone()),
            start_payload.clone(),
        )
        .with_token(token.to_string());
        write_json_frame(&mut stream, &start).context("start chrome-extension-native recipe")?;
        Ok((job_id, stream))
    };
    let (mut job_id, mut stream) = start_job()?;
    *phase = Some(ChatgptTransportPhase::Upload);
    let mut pacing_waits = 0;

    let started = Instant::now();
    let overall_budget = Duration::from_millis(wait_timeout_ms).saturating_add(RECIPE_READ_GRACE);
    let mut pending = None;
    loop {
        let read = match pending.take() {
            Some(envelope) => Ok(envelope),
            None => {
                // yz-y0p: cap each read at the inactivity limit so a wedged
                // extension fails fast with guidance instead of sitting out the
                // whole wait budget in silence. The cap is derived per run so a
                // legitimately long attach/send budget is never preempted.
                let remaining = overall_budget.saturating_sub(started.elapsed());
                read_recipe_frame(&mut stream, remaining.min(inactivity_cap))
            }
        };
        match read {
            Ok(envelope) => {
                validate_inbound_envelope(&envelope)?;
                match envelope.kind.as_str() {
                    "job_progress" => {
                        match envelope.payload.get("phase").and_then(Value::as_str) {
                            Some("prompt_sent") => *phase = Some(ChatgptTransportPhase::Send),
                            Some("waiting_response" | "response_observed") => {
                                *phase = Some(ChatgptTransportPhase::WaitResponse);
                            }
                            _ => {}
                        }
                        emit_progress(format, &envelope)?;
                    }
                    "job_error" if pacing_waits < TAB_PACING_MAX_WAITS => {
                        let Some(wait) = tab_pacing_min_gap_wait(&envelope.payload) else {
                            return Ok(envelope);
                        };
                        if started.elapsed().saturating_add(wait) >= overall_budget {
                            return Ok(envelope);
                        }
                        pacing_waits += 1;
                        eprintln!(
                            "chrome-extension-native: tab pacing active (min_gap); waiting {:.1}s before opening a ChatGPT tab",
                            wait.as_secs_f64()
                        );
                        thread::sleep(wait);
                        *phase = None;
                        (job_id, stream) = start_job()?;
                        *phase = Some(ChatgptTransportPhase::Upload);
                    }
                    "job_complete" | "job_error" | "job_cancel" => return Ok(envelope),
                    other => {
                        if matches!(format, OutputFormat::Text | OutputFormat::Markdown) {
                            eprintln!("info: ignored chrome-extension-native event `{other}`");
                        }
                    }
                }
            }
            Err(error) if is_recipe_disconnect_error(&error) => {
                eprintln!(
                    "warning: chrome-extension-native local client disconnected for {job_id}; reconnecting without resubmitting the job"
                );
                // The prompt can be sent while no `prompt_sent` event reaches the CLI.
                if *phase == Some(ChatgptTransportPhase::Upload) {
                    *phase = Some(ChatgptTransportPhase::Send);
                }
                let (reconnected, first) = reconnect_recipe_stream(
                    lease,
                    selector,
                    recipe,
                    run_id,
                    &job_id,
                    &workspace_id,
                    files,
                    token,
                    RECIPE_RECONNECT_WINDOW.min(inactivity_cap),
                )?;
                stream = reconnected;
                pending = first;
            }
            Err(error) if is_socket_timeout(&error) => {
                if started.elapsed() >= overall_budget {
                    return Err(error).context(format!(
                        "chrome-extension-native recipe run {run_id} exceeded the wait budget of {}s",
                        overall_budget.as_secs()
                    ));
                }
                bail!(
                    "chrome-extension-native recipe run {run_id} produced no events for {}s with {}s of wait budget left: {}. The job was NOT resubmitted and its tab may still hold a live job; inspect it with `yoetz browser extension inspect --{} --run-id {run_id}`",
                    inactivity_cap.as_secs(),
                    overall_budget.saturating_sub(started.elapsed()).as_secs(),
                    wedged_channel_hint(&lease.paths),
                    recipe.as_str()
                );
            }
            Err(error) => return Err(error).context("read chrome-extension-native recipe event"),
        }
    }
}

/// yz-qth: the extension refuses a new tab inside its pacing gap before any
/// side effect. Only `min_gap` is worth waiting out; `max_concurrent` and every
/// rate-limit code stay a hard stop for the caller.
fn tab_pacing_min_gap_wait(payload: &Value) -> Option<Duration> {
    if payload.get("code").and_then(Value::as_str) != Some("tab_pacing_active")
        || payload.get("reason").and_then(Value::as_str) != Some("min_gap")
        || payload.get("side_effect_started").and_then(Value::as_bool) == Some(true)
    {
        return None;
    }
    let wait_ms = payload.get("wait_remaining_ms").and_then(Value::as_u64)?;
    Some(Duration::from_millis(wait_ms).saturating_add(TAB_PACING_WAIT_MARGIN))
}

fn reconnect_selector_for_instance(
    instance: &ExtensionInstanceStatus,
) -> ExtensionInstanceSelector<'_> {
    if let Some(extension_instance_id) = instance.extension_instance_id.as_deref() {
        return ExtensionInstanceSelector {
            extension_instance_id: Some(extension_instance_id),
            ..ExtensionInstanceSelector::default()
        };
    }
    if let Some(extension_profile_id) = instance.profile_id.as_deref() {
        return ExtensionInstanceSelector {
            extension_profile_id: Some(extension_profile_id),
            ..ExtensionInstanceSelector::default()
        };
    }
    ExtensionInstanceSelector {
        profile_email: instance.profile_email.as_deref(),
        ..ExtensionInstanceSelector::default()
    }
}

fn reconnect_recipe_stream(
    lease: &ExtensionRecipeLease,
    selector: ExtensionInstanceSelector<'_>,
    recipe: BuiltinWebRecipe,
    run_id: &str,
    job_id: &str,
    workspace_id: &str,
    files: &[BundleInfo],
    token: &str,
    window: Duration,
) -> Result<(SocketStream, Option<ProtocolEnvelope>)> {
    let bundle = &files[0];
    let deadline = Instant::now() + window;
    let mut last_error = anyhow!("no connected native host instance was available");
    loop {
        if Instant::now() >= deadline {
            return Err(last_error).context(format!(
                "chrome-extension-native could not reconnect job {job_id} within {}s; the original job was not resubmitted",
                window.as_secs()
            ));
        }
        match select_extension_instance(&lease.paths, selector).and_then(|instance| {
            ensure_instance_matches_managed_copy(&instance)?;
            ensure_instance_supports_capability(&instance, NATIVE_JOB_COMMANDS_CAPABILITY)?;
            ensure_instance_supports_file_count(&instance, files.len())?;
            match recipe {
                BuiltinWebRecipe::Claude => ensure_instance_supports_recipe(&instance, "claude")?,
                BuiltinWebRecipe::Gemini => ensure_instance_supports_recipe(&instance, "gemini")?,
                BuiltinWebRecipe::Chatgpt => {}
            }
            let mut stream = connect_socket(&instance.socket_path)
                .with_context(|| format!("connect {}", instance.socket_path.display()))?;
            let reconnect = ProtocolEnvelope::new_with_workspace(
                "reconnect",
                Some(job_id.to_string()),
                Some(run_id.to_string()),
                Some(workspace_id.to_string()),
                json!({
                    "intent": "job_reconnect",
                    "recipe": recipe.as_str(),
                    "bundle_path": bundle.path,
                    "bundle_size": bundle.size,
                    "file_name": bundle.file_name,
                    "mime": bundle.mime,
                    "attachments": attachment_manifest(files, true),
                }),
            )
            .with_token(token.to_string());
            write_json_frame(&mut stream, &reconnect)
                .context("send chrome-extension-native reconnect")?;
            loop {
                let remaining = deadline.saturating_duration_since(Instant::now());
                let response = read_recipe_frame(&mut stream, remaining)
                    .context("the extension did not confirm the reconnect")?;
                validate_inbound_envelope(&response)?;
                match response.kind.as_str() {
                    "job_progress" | "heartbeat" => continue,
                    "job_complete" | "job_error" | "job_cancel" => {
                        if response.job_id.as_deref() != Some(job_id)
                            || response.run_id.as_deref() != Some(run_id)
                            || response.workspace_id.as_deref() != Some(workspace_id)
                        {
                            bail!(
                                "chrome-extension-native reconnect returned a terminal for another job or run"
                            );
                        }
                        return Ok((stream, Some(response)));
                    }
                    "reconnect" => {
                        let restored = response
                            .payload
                            .get("restored_runs")
                            .and_then(Value::as_array)
                            .is_some_and(|runs| {
                                runs.iter().any(|entry| {
                                    entry.get("job_id").and_then(Value::as_str) == Some(job_id)
                                        && entry.get("run_id").and_then(Value::as_str)
                                            == Some(run_id)
                                        && entry.get("workspace_id").and_then(Value::as_str)
                                            == Some(workspace_id)
                                })
                            });
                        if response.job_id.as_deref() != Some(job_id)
                            || response.run_id.as_deref() != Some(run_id)
                            || response.workspace_id.as_deref() != Some(workspace_id)
                            || !restored
                        {
                            bail!(
                                "chrome-extension-native reconnect did not confirm restoration of the requested job and run"
                            );
                        }
                        return Ok((stream, None));
                    }
                    other => {
                        eprintln!(
                            "info: ignored chrome-extension-native reconnect event `{other}`"
                        );
                    }
                }
            }
        }) {
            Ok(stream) => return Ok(stream),
            Err(error) => last_error = error,
        }
        thread::sleep(RECIPE_RECONNECT_INTERVAL);
    }
}

fn read_recipe_frame(stream: &mut SocketStream, timeout: Duration) -> Result<ProtocolEnvelope> {
    // A zero socket timeout is an error, not an expired one.
    let timeout = timeout.max(Duration::from_millis(1));
    if let Err(error) = stream.set_read_timeout(Some(timeout)) {
        // Darwin may reject SO_RCVTIMEO after the bridge has closed even
        // though its final frames are still queued. Drain only available
        // bytes. This recipe owns its socket exclusively and never writes
        // again after the initial request. An empty queue still reconnects.
        #[cfg(target_os = "macos")]
        if error.raw_os_error() == Some(libc::EINVAL) {
            let SocketStream::Unix(socket) = stream;
            socket
                .set_nonblocking(true)
                .context("drain closed recipe socket")?;
            match read_json_frame(stream) {
                Err(err) if is_socket_timeout(&err) => {}
                result => return result,
            }
        }
        return Err(error).context("set recipe read timeout");
    }
    read_json_frame(stream)
}

fn is_recipe_disconnect_error(error: &anyhow::Error) -> bool {
    error.chain().any(|cause| {
        let Some(io_error) = cause.downcast_ref::<io::Error>() else {
            return false;
        };
        matches!(
            io_error.kind(),
            io::ErrorKind::UnexpectedEof
                | io::ErrorKind::BrokenPipe
                | io::ErrorKind::ConnectionAborted
                | io::ErrorKind::ConnectionReset
        ) || io_error.raw_os_error() == Some(EINVAL_OS_ERROR)
    })
}

fn is_socket_timeout(error: &anyhow::Error) -> bool {
    error.chain().any(|cause| {
        matches!(
            cause.downcast_ref::<io::Error>().map(io::Error::kind),
            Some(io::ErrorKind::WouldBlock | io::ErrorKind::TimedOut)
        )
    })
}

// yz-40u (gh-567): a live host process with a reachable socket says nothing
// about the extension side. The service worker heartbeats every 30s, so three
// missed periods mean the bridge is down even when every other check is ok.
const BRIDGE_HEARTBEAT_STALE_AFTER_MS: u64 = 90_000;

fn bridge_heartbeat_doctor_check(status_value: Option<&Value>) -> DoctorCheck {
    let last_heartbeat_ms = status_value
        .and_then(|status| status.get("last_heartbeat_ms"))
        .and_then(Value::as_u64);
    let Some(last_heartbeat_ms) = last_heartbeat_ms else {
        return DoctorCheck {
            name: "bridge_heartbeat",
            ok: false,
            detail:
                "no bridge heartbeat recorded; the extension posts one every 30s once connected"
                    .to_string(),
        };
    };
    let now_ms = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_millis() as u64;
    let age_ms = now_ms.saturating_sub(last_heartbeat_ms);
    let ok = age_ms <= BRIDGE_HEARTBEAT_STALE_AFTER_MS;
    DoctorCheck {
        name: "bridge_heartbeat",
        ok,
        detail: if ok {
            format!("last heartbeat {}s ago", age_ms / 1000)
        } else {
            format!(
                "last heartbeat {}s ago; the extension side is not running. Reload the Yoetz extension in chrome://extensions (toggle off/on) or restart Chrome",
                age_ms / 1000
            )
        },
    }
}

// yz-y0p: the extension can wedge its command channel (a stuck chrome.storage
// write blocking the service worker restore gate) while heartbeats keep the
// bridge status fresh. Surface heartbeat freshness so operators can tell a
// wedged extension from a dead bridge, plus the recovery that actually works.
fn wedged_channel_hint(paths: &ExtensionPaths) -> String {
    let freshness = match read_status_file(&paths.status_path)
        .and_then(|status| status.get("last_heartbeat_ms").and_then(Value::as_u64))
    {
        Some(last_heartbeat_ms) => {
            let now_ms = SystemTime::now()
                .duration_since(UNIX_EPOCH)
                .unwrap_or_default()
                .as_millis() as u64;
            format!(
                "bridge heartbeat {}s ago",
                now_ms.saturating_sub(last_heartbeat_ms) / 1000
            )
        }
        None => "no bridge heartbeat recorded".to_string(),
    };
    format!(
        "{freshness}. The extension command channel appears wedged; recovery: reload the Yoetz extension in chrome://extensions (toggle off/on) or restart Chrome"
    )
}

pub fn serve_native_host_chatgpt() -> Result<()> {
    #[cfg(unix)]
    {
        native_host_unix::serve()
    }
    #[cfg(not(unix))]
    {
        bail!("chrome-extension-native native host is currently supported on macOS/Linux only")
    }
}

fn chatgpt_job_start_payload(spec: &ChatgptRecipeSpec, files: &[BundleInfo]) -> Value {
    let bundle = &files[0];
    json!({
        "recipe": "chatgpt",
        "bundle_path": bundle.path,
        "file_name": bundle.file_name,
        "bundle_size": bundle.size,
        "mime": bundle.mime,
        "attachments": attachment_manifest(files, true),
        "prompt": spec.prompt,
        "model": spec.model,
        "model_strategy": spec.model_strategy,
        "browser_context_id": spec.browser_context_id,
        "profile_email": spec.profile_email,
        "extension_instance_id": spec.extension_instance_id,
        "extension_profile_id": spec.extension_profile_id,
        "conversation_id": spec.conversation_id,
        "wait_timeout_ms": spec.wait_timeout_ms,
        "wait_interval_ms": spec.wait_interval_ms,
        "upload_timeout_ms": spec.upload_timeout_ms,
        "send_timeout_ms": spec.send_timeout_ms,
        "close_tab_on_complete": spec.close_tab_on_complete,
    })
}

fn claude_job_start_payload(spec: &ClaudeRecipeSpec, files: &[BundleInfo]) -> Value {
    let bundle = &files[0];
    json!({
        "recipe": "claude",
        "bundle_path": bundle.path,
        "file_name": bundle.file_name,
        "bundle_size": bundle.size,
        "mime": bundle.mime,
        "attachments": attachment_manifest(files, true),
        "prompt": spec.prompt,
        "model": crate::claude_recipe::CLAUDE_FABLE_MAX_MODEL,
        "model_strategy": "select",
        "browser_context_id": spec.browser_context_id,
        "profile_email": spec.profile_email,
        "extension_instance_id": spec.extension_instance_id,
        "extension_profile_id": spec.extension_profile_id,
        "conversation_id": spec.conversation_id,
        "wait_timeout_ms": spec.wait_timeout_ms,
        "wait_interval_ms": spec.wait_interval_ms,
        "upload_timeout_ms": spec.upload_timeout_ms,
        "attachment_stall_timeout_ms": spec.attachment_stall_timeout_ms,
        "send_timeout_ms": spec.send_timeout_ms,
        "close_tab_on_complete": spec.close_tab_on_complete,
    })
}

fn gemini_job_start_payload(spec: &GeminiRecipeSpec, files: &[BundleInfo]) -> Value {
    let bundle = &files[0];
    json!({
        "recipe": "gemini",
        "bundle_path": bundle.path,
        "file_name": bundle.file_name,
        "bundle_size": bundle.size,
        "mime": bundle.mime,
        "attachments": attachment_manifest(files, true),
        "prompt": spec.prompt,
        "model": crate::gemini_recipe::GEMINI_MODEL,
        "model_strategy": "select",
        "browser_context_id": spec.browser_context_id,
        "profile_email": spec.profile_email,
        "extension_instance_id": spec.extension_instance_id,
        "extension_profile_id": spec.extension_profile_id,
        "conversation_id": spec.conversation_id,
        "wait_timeout_ms": spec.wait_timeout_ms,
        "wait_interval_ms": spec.wait_interval_ms,
        "upload_timeout_ms": spec.upload_timeout_ms,
        "attachment_stall_timeout_ms": spec.attachment_stall_timeout_ms,
        "send_timeout_ms": spec.send_timeout_ms,
        "close_tab_on_complete": spec.close_tab_on_complete,
    })
}

#[derive(Clone, Debug)]
struct ExtensionPaths {
    state_dir: PathBuf,
    instances_dir: PathBuf,
    manifest_path: PathBuf,
    wrapper_path: PathBuf,
    socket_path: PathBuf,
    token_path: PathBuf,
    status_path: PathBuf,
}

#[derive(Clone, Debug)]
pub(crate) struct BundleInfo {
    path: PathBuf,
    file_name: String,
    size: u64,
    mime: String,
}

#[derive(Clone, Copy, Debug, Default)]
pub struct ExtensionInstanceSelector<'a> {
    pub profile_email: Option<&'a str>,
    pub extension_instance_id: Option<&'a str>,
    pub extension_profile_id: Option<&'a str>,
}

fn extension_paths() -> Result<ExtensionPaths> {
    let state_dir = yoetz_state_dir()?.join("chrome-extension-native");
    let manifest_dir = chrome_native_messaging_manifest_dir()?;
    let socket_path = env::var("YOETZ_CHROME_EXTENSION_NATIVE_SOCKET")
        .map(PathBuf::from)
        .unwrap_or_else(|_| default_socket_path(&state_dir));
    Ok(ExtensionPaths {
        manifest_path: manifest_dir.join(format!("{NATIVE_HOST_NAME}.json")),
        wrapper_path: state_dir.join(WRAPPER_FILENAME),
        socket_path,
        token_path: state_dir.join(TOKEN_FILENAME),
        status_path: state_dir.join(STATUS_FILENAME),
        instances_dir: state_dir.join(INSTANCES_DIRNAME),
        state_dir,
    })
}

fn yoetz_state_dir() -> Result<PathBuf> {
    if let Ok(dir) = env::var("YOETZ_DIR") {
        return Ok(PathBuf::from(dir));
    }
    if let Some(home) = home_dir() {
        return Ok(home.join(".yoetz"));
    }
    Ok(PathBuf::from(".yoetz"))
}

fn chrome_native_messaging_manifest_dir() -> Result<PathBuf> {
    if let Ok(dir) = env::var("YOETZ_CHROME_NATIVE_MESSAGING_DIR") {
        return Ok(PathBuf::from(dir));
    }
    #[cfg(unix)]
    let home = home_dir().context("could not resolve home directory")?;
    #[cfg(target_os = "macos")]
    {
        Ok(home
            .join("Library")
            .join("Application Support")
            .join("Google")
            .join("Chrome")
            .join("NativeMessagingHosts"))
    }
    #[cfg(all(unix, not(target_os = "macos")))]
    {
        Ok(home
            .join(".config")
            .join("google-chrome")
            .join("NativeMessagingHosts"))
    }
    #[cfg(not(unix))]
    {
        bail!("Chrome native messaging manifest install is currently supported on macOS/Linux only")
    }
}

fn read_status_file(path: &Path) -> Option<Value> {
    let text = fs::read_to_string(path).ok()?;
    serde_json::from_str(&text).ok()
}

fn extension_status_string(
    extension_value: Option<&serde_json::Map<String, Value>>,
    key: &str,
) -> Option<String> {
    extension_value
        .and_then(|value| value.get(key))
        .and_then(Value::as_str)
        .filter(|value| !value.is_empty())
        .map(str::to_string)
}

fn legacy_extension_status_string(
    legacy_hello_seen: bool,
    extension_value: Option<&serde_json::Map<String, Value>>,
    key: &str,
) -> Option<String> {
    if legacy_hello_seen {
        extension_status_string(extension_value, key)
    } else {
        None
    }
}

fn legacy_extension_recipes(
    extension_value: Option<&serde_json::Map<String, Value>>,
) -> Vec<String> {
    let Some(value) = extension_value.and_then(|value| value.get("recipes")) else {
        return default_extension_recipes();
    };
    let Some(values) = value.as_array() else {
        return Vec::new();
    };
    values
        .iter()
        .filter_map(Value::as_str)
        .map(str::to_string)
        .collect()
}

fn status_file_has_extension_hello(
    extension_value: Option<&serde_json::Map<String, Value>>,
) -> bool {
    extension_status_string(extension_value, "extension_instance_id").is_some()
        || extension_status_string(extension_value, "extension_version").is_some()
        || extension_status_string(extension_value, "extension_id").is_some()
}

fn identity_permission_doctor_check(
    latest_instance_with_hello: Option<&ExtensionInstanceStatus>,
    legacy_hello_seen: bool,
    extension_value: Option<&serde_json::Map<String, Value>>,
) -> DoctorCheck {
    let granted_from_instance = latest_instance_with_hello.map(|instance| {
        let has_email = instance
            .profile_email
            .as_deref()
            .is_some_and(|value| !value.is_empty());
        let has_id = instance
            .profile_id
            .as_deref()
            .is_some_and(|value| !value.is_empty());
        has_email || has_id
    });
    let granted_from_legacy = if legacy_hello_seen {
        extension_value.map(|value| {
            let has_email = value
                .get("profile_email")
                .and_then(Value::as_str)
                .is_some_and(|value| !value.is_empty());
            let has_id = value
                .get("profile_id")
                .and_then(Value::as_str)
                .is_some_and(|value| !value.is_empty());
            has_email || has_id
        })
    } else {
        None
    };
    let granted = granted_from_instance.or(granted_from_legacy);
    let detail = match granted {
        Some(true) => {
            "identity.email optional permission granted; profile_email/profile_id available as opt-in routing verifiers"
                .to_string()
        }
        Some(false) => {
            "identity.email optional permission not granted; routing relies on extension_instance_id only. Run `yoetz browser extension grant-identity --chatgpt` to opt in to profile_email verification."
                .to_string()
        }
        None => {
            "no extension hello observed yet; identity.email permission status unknown".to_string()
        }
    };
    // identity.email is an optional permission — its absence is expected and never fails the doctor.
    DoctorCheck {
        name: "identity_permission_granted",
        ok: true,
        detail,
    }
}

fn instance_has_extension_hello(instance: &ExtensionInstanceStatus) -> bool {
    instance
        .extension_instance_id
        .as_deref()
        .is_some_and(|value| !value.is_empty())
        && instance
            .extension_version
            .as_deref()
            .is_some_and(|value| !value.is_empty())
}

#[derive(Debug, Default)]
struct ConnectedExtensionInstances {
    instances: Vec<ExtensionInstanceStatus>,
    malformed_records: usize,
    record_count: usize,
}

fn connected_extension_instances(paths: &ExtensionPaths) -> ConnectedExtensionInstances {
    let entries = match fs::read_dir(&paths.instances_dir) {
        Ok(entries) => entries,
        Err(error) if error.kind() == io::ErrorKind::NotFound => {
            return ConnectedExtensionInstances::default();
        }
        Err(_) => {
            return ConnectedExtensionInstances {
                instances: Vec::new(),
                malformed_records: 1,
                record_count: 0,
            };
        }
    };
    let mut connected = ConnectedExtensionInstances::default();
    for entry in entries {
        let Ok(entry) = entry else {
            connected.malformed_records += 1;
            continue;
        };
        let path = entry.path();
        if path.extension().and_then(|value| value.to_str()) != Some("json") {
            continue;
        }
        connected.record_count += 1;
        let Ok(metadata) = fs::symlink_metadata(&path) else {
            connected.malformed_records += 1;
            continue;
        };
        if !metadata.file_type().is_file() {
            connected.malformed_records += 1;
            continue;
        }
        let Some(record_name) = path.file_stem().and_then(|value| value.to_str()) else {
            connected.malformed_records += 1;
            continue;
        };
        let Ok(text) = fs::read_to_string(&path) else {
            connected.malformed_records += 1;
            continue;
        };
        let record = match parse_persisted_instance_record(&text) {
            Ok(record) => record,
            Err(_) => {
                connected.malformed_records += 1;
                continue;
            }
        };
        if record.instance.native_instance_id != record_name {
            connected.malformed_records += 1;
            continue;
        }
        if !instance_socket_binding_matches(paths, &record) {
            connected.malformed_records += 1;
            continue;
        }
        let instance = record.instance;
        if instance.protocol_version == PROTOCOL_VERSION
            && process_alive(instance.pid)
            && socket_reachable(&instance.socket_path)
        {
            connected.instances.push(instance);
        }
    }
    connected
        .instances
        .sort_by(|a, b| a.native_instance_id.cmp(&b.native_instance_id));
    connected
}

fn prune_stale_instance_records_at(paths: &ExtensionPaths) -> usize {
    let Ok(entries) = fs::read_dir(&paths.instances_dir) else {
        return 0;
    };
    let mut pruned = 0;
    for entry in entries.filter_map(Result::ok) {
        let path = entry.path();
        if path.extension().and_then(|value| value.to_str()) != Some("json") {
            continue;
        }
        let Ok(metadata) = fs::symlink_metadata(&path) else {
            continue;
        };
        if !metadata.file_type().is_file() {
            continue;
        }
        let Ok(text) = fs::read_to_string(&path) else {
            continue;
        };
        let Ok(instance) = serde_json::from_str::<ExtensionInstanceStatus>(&text) else {
            continue;
        };
        let Some(record_name) = path.file_stem().and_then(|value| value.to_str()) else {
            continue;
        };
        if instance.native_instance_id != record_name {
            continue;
        }
        let stale = instance.protocol_version != PROTOCOL_VERSION
            || !process_alive(instance.pid)
            || !socket_reachable(&instance.socket_path);
        if stale && fs::remove_file(&path).is_ok() {
            pruned += 1;
        }
    }
    pruned
}

#[cfg(unix)]
#[allow(unsafe_code)]
fn process_alive(pid: u32) -> bool {
    if pid == 0 || pid > i32::MAX as u32 {
        return false;
    }
    let result = unsafe { libc::kill(pid as libc::pid_t, 0) };
    if result == 0 {
        return true;
    }
    matches!(
        io::Error::last_os_error().raw_os_error(),
        Some(code) if code == libc::EPERM
    )
}

#[cfg(not(unix))]
fn process_alive(_pid: u32) -> bool {
    true
}

fn select_extension_instance(
    paths: &ExtensionPaths,
    selector: ExtensionInstanceSelector<'_>,
) -> Result<ExtensionInstanceStatus> {
    let connected = connected_extension_instances(paths);
    if connected.malformed_records > 0 {
        bail!(
            "chrome-extension-native found {} unreadable or non-canonical instance record(s); refusing to route until the instance records are repaired",
            connected.malformed_records
        );
    }
    if connected.record_count > 0 && connected.instances.is_empty() {
        bail!(
            "chrome-extension-native found {} instance record(s) but none are connected; refusing the legacy shared-socket fallback until the records are repaired or removed",
            connected.record_count
        );
    }
    let instances = connected.instances;
    let requested_email = non_empty_selector(selector.profile_email);
    let requested_extension_instance_id = non_empty_selector(selector.extension_instance_id);
    let requested_extension_profile_id = non_empty_selector(selector.extension_profile_id);

    if requested_email.is_some()
        || requested_extension_instance_id.is_some()
        || requested_extension_profile_id.is_some()
    {
        let matches = instances
            .iter()
            .filter(|instance| {
                selector_matches_instance(
                    instance,
                    requested_email,
                    requested_extension_instance_id,
                    requested_extension_profile_id,
                )
            })
            .cloned()
            .collect::<Vec<_>>();
        return match matches.len() {
            1 => Ok(matches[0].clone()),
            0 => {
                let observed = observed_extension_profiles(&instances);
                let selector = describe_instance_selector(
                    requested_email,
                    requested_extension_instance_id,
                    requested_extension_profile_id,
                );
                bail!(
                    "chrome-extension-native cannot route requested {selector}; no connected extension instance matched. Connected instances: {observed}"
                )
            }
            _ => bail!(
                "chrome-extension-native found multiple connected extension instances for {}; reload duplicate extension profiles and retry",
                describe_instance_selector(
                    requested_email,
                    requested_extension_instance_id,
                    requested_extension_profile_id,
                )
            ),
        };
    }

    match instances.len() {
        1 => Ok(instances[0].clone()),
        0 => connect_legacy_socket_instance(paths),
        _ => bail!(
            "chrome-extension-native found multiple connected extension profiles; pass --profile-email=<chrome-profile-email> or --extension-instance-id=<id> (recipe callers can use --var profile_email=<chrome-profile-email> or --var extension_instance_id=<id>) so Yoetz can route the job safely. Connected instances: {}",
            observed_extension_profiles(&instances)
        ),
    }
}

fn ensure_instance_supports_recipe(instance: &ExtensionInstanceStatus, recipe: &str) -> Result<()> {
    if instance.recipes.iter().any(|value| value == recipe) {
        return Ok(());
    }
    bail!(
        "selected chrome-extension-native instance {} does not advertise recipe `{recipe}`; refusing before job_start. Run `yoetz browser extension update --{recipe}` and reload the selected Chrome profile",
        instance
            .extension_instance_id
            .as_deref()
            .unwrap_or(instance.native_instance_id.as_str())
    )
}

/// yz-er5: Refuse to send job_start while the profile cooldown is active.
/// Returns the same typed error code as the service worker so callers see one
/// vocabulary. No tab is opened; waiting is the caller's decision.
fn ensure_recipe_not_in_cooldown(instance: &ExtensionInstanceStatus, recipe: &str) -> Result<()> {
    let now = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_millis();
    let (active, _until_ms, remaining) = check_recipe_cooldown(instance, recipe, now);
    if !active {
        return Ok(());
    }
    let remaining_secs = (remaining as f64) / 1000.0;
    let display_name = match recipe {
        "claude" => "Claude",
        "gemini" => "Gemini",
        _ => "ChatGPT",
    };
    bail!(
        "rate_limit_cooldown_active: {display_name} website throttle cooldown is active ({:.1}s remaining); not sending job_start. Retry after the cooldown clears.",
        remaining_secs,
    );
}

/// yz-w4s: an extension without the manifest loop would upload the
/// concatenated stream under the first file's name, so refuse before job_start.
fn ensure_instance_supports_file_count(
    instance: &ExtensionInstanceStatus,
    file_count: usize,
) -> Result<()> {
    if file_count > 1 {
        ensure_instance_supports_capability(instance, MULTI_ATTACH_CAPABILITY)?;
    }
    Ok(())
}

fn ensure_instance_supports_capability(
    instance: &ExtensionInstanceStatus,
    capability: &str,
) -> Result<()> {
    if instance
        .capabilities
        .iter()
        .any(|value| value == capability)
    {
        return Ok(());
    }
    bail!(
        "selected chrome-extension-native instance {} does not advertise capability `{capability}`; refusing before job_start. Run `yoetz browser extension update --chatgpt` (or `--claude`) and reload the selected Chrome profile",
        instance
            .extension_instance_id
            .as_deref()
            .unwrap_or(instance.native_instance_id.as_str())
    )
}

fn auto_heal_extension_version_skew(
    paths: &ExtensionPaths,
    selector: ExtensionInstanceSelector<'_>,
) -> Result<Option<ExtensionInstanceStatus>> {
    let Some(source_dir) = packaged_chatgpt_extension_source_dir() else {
        return Ok(None);
    };
    let _lifecycle_lock = acquire_extension_lifecycle_exclusive("auto-heal native extension")?;
    let previous_instance = select_extension_instance(paths, selector)?;
    if extension_version_skew_message(previous_instance.extension_version.as_deref(), None)
        .is_none()
    {
        return Ok(None);
    }
    let update = prepare_managed_chatgpt_extension_from(&source_dir)?;
    let expected_version = update
        .manifest_version
        .as_deref()
        .context("managed extension copy has no stamped manifest version")?;
    ensure_reload_can_reach_managed_copy(&previous_instance, &update)?;
    reload_extension_unlocked(selector)?;
    wait_for_extension_version(paths, selector, expected_version).map(Some)
}

fn ensure_reload_can_reach_managed_copy(
    instance: &ExtensionInstanceStatus,
    update: &ManagedExtensionUpdateResult,
) -> Result<()> {
    let expected_version = update
        .manifest_version
        .as_deref()
        .context("managed extension copy has no stamped manifest version")?;
    let observed_parts = instance
        .extension_version
        .as_deref()
        .and_then(chrome_extension_version_parts);
    let expected_parts = chrome_extension_version_parts(expected_version);
    if observed_parts
        .as_ref()
        .is_some_and(|parts| parts.len() == 3)
        && expected_parts
            .as_ref()
            .is_some_and(|parts| parts.len() == 4)
    {
        // A 3-part live version that exactly matches the managed path before
        // this restamp is the clobbered-managed case: reload still reaches the
        // same path, so do not misclassify it as a separately loaded source copy.
        let restamped_loaded_managed_copy = update.status == "restamped"
            && instance.extension_version.as_deref() == update.previous_manifest_version.as_deref();
        if restamped_loaded_managed_copy {
            return Ok(());
        }
        if let Some(message) = managed_extension_identity_message(
            instance.extension_version.as_deref(),
            Some(expected_version),
            &update.extension_dir,
        ) {
            bail!(message);
        }
    }
    Ok(())
}

fn ensure_instance_matches_managed_copy(instance: &ExtensionInstanceStatus) -> Result<()> {
    let managed_dir = managed_chatgpt_extension_dir()?;
    ensure_live_managed_extension_identity(instance, &managed_dir)
}

fn ensure_live_managed_extension_identity(
    instance: &ExtensionInstanceStatus,
    managed_dir: &Path,
) -> Result<()> {
    let expected_version = extension_manifest_version(managed_dir).ok_or_else(|| {
        anyhow::anyhow!(
            "managed extension copy at {} has no stamped four-component version; run yoetz browser extension update --chatgpt or yoetz browser extension update --claude",
            managed_dir.display()
        )
    })?;
    let expected_parts = chrome_extension_version_parts(&expected_version).ok_or_else(|| {
        anyhow::anyhow!(
            "managed extension version is not a valid Chrome version: {expected_version}"
        )
    })?;
    if expected_parts.len() != 4 {
        bail!(
            "managed extension copy at {} has no stamped four-component version; run yoetz browser extension update --chatgpt or yoetz browser extension update --claude",
            managed_dir.display()
        );
    }
    let extension_instance_id = non_empty_selector(instance.extension_instance_id.as_deref())
        .context(
            "loaded chrome-extension-native extension did not advertise a non-empty instance id",
        )?;
    let observed_version = non_empty_selector(instance.extension_version.as_deref()).context(
        "loaded chrome-extension-native extension did not advertise a non-empty version",
    )?;
    let observed_parts = chrome_extension_version_parts(observed_version).ok_or_else(|| {
        anyhow::anyhow!("loaded extension version {observed_version} is not a valid Chrome version")
    })?;
    if observed_parts.len() != 4 || !extension_version_is_cli_compatible(observed_version) {
        bail!(
            "loaded Yoetz extension version {observed_version} is not a stamped four-component version for yoetz CLI {YOETZ_CLI_VERSION}; managed copy is {}",
            managed_dir.display()
        );
    }
    if observed_version != expected_version {
        if let Some(message) = managed_extension_identity_message(
            Some(observed_version),
            Some(&expected_version),
            managed_dir,
        ) {
            bail!(message);
        }
        bail!(
            "loaded extension instance {extension_instance_id} does not match managed extension version {expected_version}"
        );
    }
    Ok(())
}
fn wait_for_extension_version(
    paths: &ExtensionPaths,
    selector: ExtensionInstanceSelector<'_>,
    expected_version: &str,
) -> Result<ExtensionInstanceStatus> {
    let deadline = Instant::now() + EXTENSION_RELOAD_VERIFY_TIMEOUT;
    loop {
        let current_state = match select_extension_instance(paths, selector) {
            Ok(instance)
                if instance.extension_version.as_deref() == Some(expected_version)
                    && instance_has_extension_hello(&instance) =>
            {
                return Ok(instance)
            }
            Ok(instance) => format!(
                "observed extension version {}",
                instance.extension_version.as_deref().unwrap_or("<unknown>")
            ),
            Err(err) => err.to_string(),
        };
        if Instant::now() >= deadline {
            bail!(
                "timed out waiting for chrome-extension-native extension version {expected_version}; last state: {current_state}"
            );
        }
        thread::sleep(EXTENSION_RELOAD_VERIFY_INTERVAL);
    }
}

fn wait_for_extension_update(
    paths: &ExtensionPaths,
    selector: ExtensionInstanceSelector<'_>,
    expected_version: &str,
    expected_recipe: &str,
    previous_native_instance_id: &str,
) -> Result<ExtensionInstanceStatus> {
    let deadline = Instant::now() + EXTENSION_RELOAD_VERIFY_TIMEOUT;
    loop {
        let current_state = match select_extension_instance(paths, selector) {
            Ok(instance)
                if extension_update_is_active(
                    &instance,
                    expected_version,
                    expected_recipe,
                    previous_native_instance_id,
                ) =>
            {
                return Ok(instance)
            }
            Ok(instance) => format!(
                "native_instance_id={}, extension_version={}, recipes={:?}",
                instance.native_instance_id,
                instance.extension_version.as_deref().unwrap_or("<unknown>"),
                instance.recipes
            ),
            Err(err) => err.to_string(),
        };
        if Instant::now() >= deadline {
            bail!(
                "timed out waiting for a new chrome-extension-native instance to advertise recipe `{expected_recipe}` at extension version {expected_version}; last state: {current_state}. Chrome may retain a same-version unpacked module cache: open chrome://extensions, click Reload for `Yoetz Native Transport`, then run `yoetz browser extension status --{expected_recipe}`"
            );
        }
        thread::sleep(EXTENSION_RELOAD_VERIFY_INTERVAL);
    }
}

fn extension_update_is_active(
    instance: &ExtensionInstanceStatus,
    expected_version: &str,
    expected_recipe: &str,
    previous_native_instance_id: &str,
) -> bool {
    instance.native_instance_id != previous_native_instance_id
        && instance.extension_version.as_deref() == Some(expected_version)
        && instance_has_extension_hello(instance)
        && instance
            .recipes
            .iter()
            .any(|recipe| recipe == expected_recipe)
}

fn non_empty_selector(value: Option<&str>) -> Option<&str> {
    value.map(str::trim).filter(|value| !value.is_empty())
}

fn selector_matches_instance(
    instance: &ExtensionInstanceStatus,
    requested_email: Option<&str>,
    requested_extension_instance_id: Option<&str>,
    requested_extension_profile_id: Option<&str>,
) -> bool {
    requested_email.is_none_or(|email| {
        instance
            .profile_email
            .as_deref()
            .is_some_and(|actual| actual.eq_ignore_ascii_case(email))
    }) && requested_extension_instance_id.is_none_or(|id| {
        instance
            .extension_instance_id
            .as_deref()
            .is_some_and(|actual| actual == id)
    }) && requested_extension_profile_id.is_none_or(|id| {
        instance
            .profile_id
            .as_deref()
            .is_some_and(|actual| actual == id)
    })
}

fn describe_instance_selector(
    profile_email: Option<&str>,
    extension_instance_id: Option<&str>,
    extension_profile_id: Option<&str>,
) -> String {
    let mut parts = Vec::new();
    if let Some(value) = profile_email {
        parts.push(format!("profile_email {value}"));
    }
    if let Some(value) = extension_instance_id {
        parts.push(format!("extension_instance_id {value}"));
    }
    if let Some(value) = extension_profile_id {
        parts.push(format!("extension_profile_id {value}"));
    }
    parts.join(" + ")
}

fn connect_legacy_socket_instance(paths: &ExtensionPaths) -> Result<ExtensionInstanceStatus> {
    if !socket_reachable(&paths.socket_path) {
        bail!(
            "chrome-extension-native bridge is not connected at {}. Run `yoetz browser extension doctor --chatgpt`, then open Chrome with the Yoetz extension enabled.",
            paths.socket_path.display()
        );
    }
    Ok(ExtensionInstanceStatus {
        native_instance_id: "legacy".to_string(),
        socket_path: paths.socket_path.clone(),
        pid: 0,
        extension_instance_id: None,
        extension_version: None,
        profile_email: None,
        profile_id: None,
        recipes: default_extension_recipes(),
        capabilities: Vec::new(),
        protocol_version: PROTOCOL_VERSION,
        last_seen_ms: 0,
        cooldown_until_ms: None,
    })
}

/// yz-er5: Check whether a recipe cooldown is active for a given instance.
/// Returns (is_active, cooldown_until_ms, cooldown_remaining_ms).
/// Pure function — unit-testable without IO.
pub fn check_recipe_cooldown(
    instance: &ExtensionInstanceStatus,
    recipe: &str,
    now_ms: u128,
) -> (bool, Option<u128>, u128) {
    let cooldowns = match &instance.cooldown_until_ms {
        Some(Value::Object(map)) => map,
        _ => return (false, None, 0),
    };
    let until = match cooldowns.get(recipe) {
        Some(Value::Number(n)) => match n.as_u64() {
            Some(v) => v as u128,
            None => return (false, None, 0),
        },
        _ => return (false, None, 0),
    };
    if until > now_ms {
        (true, Some(until), until - now_ms)
    } else {
        (false, Some(until), 0)
    }
}

fn observed_extension_profiles(instances: &[ExtensionInstanceStatus]) -> String {
    if instances.is_empty() {
        return "none".to_string();
    }
    instances
        .iter()
        .map(|instance| {
            let email = instance.profile_email.as_deref().unwrap_or("<unknown>");
            let profile_id = instance.profile_id.as_deref().unwrap_or("<unknown>");
            let extension_instance_id = instance
                .extension_instance_id
                .as_deref()
                .unwrap_or("<no-extension-instance-id>");
            format!(
                "{}:{} (email={email}, profile_id={profile_id})",
                instance.native_instance_id, extension_instance_id
            )
        })
        .collect::<Vec<_>>()
        .join(", ")
}

fn write_status_file(path: &Path, value: &Value) -> Result<()> {
    if let Some(parent) = path.parent() {
        fs::create_dir_all(parent)?;
    }
    fs::write(path, serde_json::to_string_pretty(value)? + "\n")
        .with_context(|| format!("write native host status {}", path.display()))
}

fn merge_status_file(path: &Path, patch: Value) -> Result<()> {
    let mut value = read_status_file(path).unwrap_or_else(|| json!({}));
    let target = value
        .as_object_mut()
        .context("status file must be a JSON object")?;
    let patch = patch
        .as_object()
        .context("status patch must be a JSON object")?;
    for (key, value) in patch {
        target.insert(key.clone(), value.clone());
    }
    write_status_file(path, &value)
}

fn native_host_manifest(wrapper_path: &Path) -> Result<Value> {
    Ok(json!({
        "name": NATIVE_HOST_NAME,
        "description": "Yoetz ChatGPT native bridge",
        "path": wrapper_path.canonicalize().unwrap_or_else(|_| wrapper_path.to_path_buf()),
        "type": "stdio",
        "allowed_origins": [format!("chrome-extension://{EXTENSION_ID}/")],
    }))
}

fn default_socket_path(state_dir: &Path) -> PathBuf {
    let state_socket = state_dir.join(SOCKET_FILENAME);
    #[cfg(unix)]
    {
        if unix_socket_path_fits(&state_socket) {
            state_socket
        } else {
            short_socket_path(state_dir)
        }
    }
    #[cfg(not(unix))]
    {
        state_socket
    }
}

#[cfg(unix)]
fn unix_socket_path_fits(path: &Path) -> bool {
    use std::os::unix::ffi::OsStrExt;
    path.as_os_str().as_bytes().len() < MAX_UNIX_SOCKET_PATH_BYTES
}

#[cfg(unix)]
fn instance_socket_path_candidates(
    paths: &ExtensionPaths,
    base_socket_path: &Path,
    native_instance_id: &str,
) -> [PathBuf; 3] {
    let base_name = base_socket_path
        .file_name()
        .and_then(|value| value.to_str())
        .unwrap_or(SOCKET_FILENAME);
    let explicit_socket =
        base_socket_path.with_file_name(format!("{base_name}-{native_instance_id}"));
    let state_socket = paths
        .instances_dir
        .join(format!("{native_instance_id}.sock"));
    let mut hash = Sha256::new();
    hash.update(native_instance_id.as_bytes());
    let digest = hex::encode(hash.finalize());
    let fallback_socket =
        socket_fallback_dir(&paths.state_dir).join(format!("{}.sock", &digest[..16]));
    [explicit_socket, state_socket, fallback_socket]
}

#[cfg(unix)]
fn instance_socket_path_for_base(
    paths: &ExtensionPaths,
    base_socket_path: &Path,
    native_instance_id: &str,
    use_explicit_base: bool,
) -> PathBuf {
    let [explicit_socket, state_socket, fallback_socket] =
        instance_socket_path_candidates(paths, base_socket_path, native_instance_id);
    if use_explicit_base && unix_socket_path_fits(&explicit_socket) {
        return explicit_socket;
    }
    if unix_socket_path_fits(&state_socket) {
        return state_socket;
    }
    fallback_socket
}

#[cfg(unix)]
fn instance_socket_binding_matches(
    paths: &ExtensionPaths,
    record: &PersistedExtensionInstanceRecord,
) -> bool {
    if record.socket_binding_version != INSTANCE_SOCKET_BINDING_VERSION
        || record.socket_base_path.as_os_str().is_empty()
    {
        return false;
    }
    let candidates = instance_socket_path_candidates(
        paths,
        &record.socket_base_path,
        &record.instance.native_instance_id,
    );
    let explicit_base_is_selected = env::var_os("YOETZ_CHROME_EXTENSION_NATIVE_SOCKET")
        .is_some_and(|value| Path::new(&value) == record.socket_base_path);
    (explicit_base_is_selected && record.instance.socket_path == record.socket_base_path)
        || candidates
            .iter()
            .any(|candidate| candidate == &record.instance.socket_path)
}

#[cfg(not(unix))]
fn instance_socket_binding_matches(
    paths: &ExtensionPaths,
    record: &PersistedExtensionInstanceRecord,
) -> bool {
    record.socket_binding_version == INSTANCE_SOCKET_BINDING_VERSION
        && !record.socket_base_path.as_os_str().is_empty()
        && record.instance.socket_path != paths.socket_path
}

#[cfg(unix)]
fn short_socket_path(state_dir: &Path) -> PathBuf {
    let digest = socket_fallback_digest(state_dir);
    socket_fallback_dir(state_dir).join(format!("{}.sock", &digest[..16]))
}

#[cfg(unix)]
fn socket_fallback_dir(state_dir: &Path) -> PathBuf {
    let digest = socket_fallback_digest(state_dir);
    socket_fallback_root().join(format!("yoetz-cen-{}", &digest[..8]))
}

// The native host is spawned by Chrome with the login environment, while the
// CLI may run under a caller-set TMPDIR (agent scratch dirs). Both sides must
// derive the same fallback directory, or the CLI rejects every instance record
// as non-canonical. On macOS the per-user Darwin temp dir is independent of
// TMPDIR, so both sides agree.
#[cfg(unix)]
fn socket_fallback_root() -> PathBuf {
    #[cfg(target_os = "macos")]
    if let Some(dir) = darwin_user_temp_dir() {
        return dir;
    }
    env::temp_dir()
}

#[cfg(target_os = "macos")]
#[allow(unsafe_code)]
fn darwin_user_temp_dir() -> Option<PathBuf> {
    use std::os::unix::ffi::OsStrExt;
    let mut buf = vec![0u8; 1024];
    // SAFETY: confstr writes at most buf.len() bytes, NUL-terminated.
    let len = unsafe {
        libc::confstr(
            libc::_CS_DARWIN_USER_TEMP_DIR,
            buf.as_mut_ptr().cast(),
            buf.len(),
        )
    };
    if len == 0 || len > buf.len() {
        return None;
    }
    buf.truncate(len - 1);
    Some(PathBuf::from(std::ffi::OsStr::from_bytes(&buf)))
}

#[cfg(unix)]
fn socket_fallback_digest(state_dir: &Path) -> String {
    let mut hash = Sha256::new();
    hash.update(state_dir.to_string_lossy().as_bytes());
    hex::encode(hash.finalize())
}

#[cfg(unix)]
fn write_wrapper(path: &Path) -> Result<()> {
    if let Some(parent) = path.parent() {
        fs::create_dir_all(parent)?;
    }
    let exe = env::current_exe().context("resolve current yoetz executable")?;
    let mut script = "#!/bin/sh\n".to_string();
    for key in ["YOETZ_DIR", "YOETZ_CHROME_EXTENSION_NATIVE_SOCKET"] {
        if let Ok(value) = env::var(key) {
            script.push_str(&format!("export {key}={}\n", shell_quote(&value)));
        }
    }
    script.push_str(&format!(
        "exec {} browser chrome-native-host --chatgpt\n",
        shell_quote(&exe.to_string_lossy())
    ));
    fs::write(path, script).with_context(|| format!("write wrapper {}", path.display()))?;
    set_private_file_mode(path, 0o700)?;
    Ok(())
}

#[cfg(unix)]
fn set_private_file_mode(path: &Path, mode: u32) -> Result<()> {
    use std::os::unix::fs::PermissionsExt;
    let mut permissions = fs::metadata(path)?.permissions();
    permissions.set_mode(mode);
    fs::set_permissions(path, permissions)?;
    Ok(())
}

#[cfg(unix)]
#[allow(unsafe_code)]
pub(crate) fn ensure_private_dir(path: &Path) -> Result<()> {
    use std::os::unix::fs::{MetadataExt, PermissionsExt};

    fs::create_dir_all(path).with_context(|| format!("create {}", path.display()))?;
    let metadata = fs::symlink_metadata(path)
        .with_context(|| format!("inspect directory {}", path.display()))?;
    if metadata.file_type().is_symlink() {
        bail!(
            "private directory must not be a symlink: {}",
            path.display()
        );
    }
    if !metadata.is_dir() {
        bail!("private directory must be a directory: {}", path.display());
    }
    let current_uid = unsafe { libc::geteuid() };
    if metadata.uid() != current_uid {
        bail!(
            "private directory {} is owned by uid {}, current uid is {}",
            path.display(),
            metadata.uid(),
            current_uid
        );
    }
    set_private_file_mode(path, 0o700)?;
    let mode = fs::symlink_metadata(path)?.permissions().mode() & 0o777;
    if mode != 0o700 {
        bail!(
            "private directory {} mode is {:o}, expected 700",
            path.display(),
            mode
        );
    }
    Ok(())
}

fn ensure_capability_token(path: &Path) -> Result<String> {
    if path.exists() {
        return read_capability_token(path);
    }
    if let Some(parent) = path.parent() {
        #[cfg(unix)]
        ensure_private_dir(parent)?;
        #[cfg(not(unix))]
        fs::create_dir_all(parent)?;
    }
    let token = hex::encode(rand::random::<[u8; 32]>());
    let mut options = OpenOptions::new();
    options.write(true).create_new(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        options.mode(0o600);
    }
    let mut file = options
        .open(path)
        .with_context(|| format!("create capability token {}", path.display()))?;
    file.write_all(token.as_bytes())?;
    file.write_all(b"\n")?;
    #[cfg(unix)]
    set_private_file_mode(path, 0o600)?;
    Ok(token)
}

fn read_capability_token(path: &Path) -> Result<String> {
    validate_private_token_file(path)?;
    let token = fs::read_to_string(path)
        .with_context(|| format!("read capability token {}", path.display()))?
        .trim()
        .to_string();
    if token.len() < 32 {
        bail!("capability token at {} is invalid", path.display());
    }
    Ok(token)
}

fn wrapper_target_doctor_check(path: &Path) -> DoctorCheck {
    let current_exe = match env::current_exe() {
        Ok(path) => path,
        Err(err) => {
            return DoctorCheck {
                name: "wrapper_target",
                ok: false,
                detail: format!("could not resolve current yoetz executable: {err}"),
            };
        }
    };
    let expected_line = format!(
        "exec {} browser chrome-native-host --chatgpt",
        shell_quote(&current_exe.to_string_lossy())
    );
    let text = match fs::read_to_string(path) {
        Ok(text) => text,
        Err(err) => {
            return DoctorCheck {
                name: "wrapper_target",
                ok: false,
                detail: format!("{}: {err}", path.display()),
            };
        }
    };
    if text.lines().any(|line| line == expected_line) {
        return DoctorCheck {
            name: "wrapper_target",
            ok: true,
            detail: current_exe.display().to_string(),
        };
    }
    let actual = text
        .lines()
        .find(|line| line.starts_with("exec "))
        .unwrap_or("<missing exec line>");
    DoctorCheck {
        name: "wrapper_target",
        ok: false,
        detail: format!(
            "wrapper targets `{actual}`; rerun `yoetz browser extension install-host --chatgpt` with {}",
            current_exe.display()
        ),
    }
}

fn token_doctor_check(path: &Path) -> DoctorCheck {
    match validate_private_token_file(path) {
        Ok(()) => DoctorCheck {
            name: "capability_token",
            ok: true,
            detail: path.display().to_string(),
        },
        Err(err) => DoctorCheck {
            name: "capability_token",
            ok: false,
            detail: format!("{}: {err}", path.display()),
        },
    }
}

#[cfg(unix)]
#[allow(unsafe_code)]
fn validate_private_token_file(path: &Path) -> Result<()> {
    use std::os::unix::fs::{MetadataExt, PermissionsExt};
    let metadata = fs::symlink_metadata(path)
        .with_context(|| format!("inspect capability token {}", path.display()))?;
    if metadata.file_type().is_symlink() {
        bail!("capability token must not be a symlink");
    }
    if !metadata.is_file() {
        bail!("capability token must be a regular file");
    }
    let current_uid = unsafe { libc::geteuid() };
    if metadata.uid() != current_uid {
        bail!(
            "capability token is owned by uid {}, current uid is {}",
            metadata.uid(),
            current_uid
        );
    }
    let mode = metadata.permissions().mode() & 0o777;
    if mode & 0o077 != 0 {
        bail!(
            "capability token permissions are {mode:03o}; run `chmod 600 {}`",
            path.display()
        );
    }
    Ok(())
}

#[cfg(not(unix))]
fn validate_private_token_file(path: &Path) -> Result<()> {
    if path.is_file() {
        Ok(())
    } else {
        bail!("capability token must be a regular file")
    }
}

fn validate_bundle_path(path: &Path) -> Result<BundleInfo> {
    let canonical_path =
        fs::canonicalize(path).with_context(|| format!("resolve bundle {}", path.display()))?;
    let metadata = fs::metadata(&canonical_path)
        .with_context(|| format!("read bundle {}", canonical_path.display()))?;
    if !metadata.is_file() {
        bail!("bundle path is not a file: {}", canonical_path.display());
    }
    if metadata.len() > MAX_FILE_BYTES {
        bail!(
            "{} is {} bytes, above chrome-extension-native limit of {} bytes ({} MiB) per file. Split the evidence into files of at most {} MiB and pass the extra files with `--attach <FILE>` (repeatable, {} MiB in total)",
            canonical_path.display(),
            metadata.len(),
            MAX_FILE_BYTES,
            MAX_FILE_BYTES / (1024 * 1024),
            MAX_FILE_BYTES / (1024 * 1024),
            MAX_TOTAL_BYTES / (1024 * 1024)
        );
    }
    let file_name = canonical_path
        .file_name()
        .and_then(|name| name.to_str())
        .context("bundle path must end in a UTF-8 filename")?
        .to_string();
    let extension = Path::new(&file_name)
        .extension()
        .and_then(|value| value.to_str())
        .unwrap_or_default()
        .to_ascii_lowercase();
    let mime = match extension.as_str() {
        "md" | "markdown" => "text/markdown",
        "zip" => "application/zip",
        "pdf" => "application/pdf",
        "png" => "image/png",
        "jpg" | "jpeg" => "image/jpeg",
        "gif" => "image/gif",
        "webp" => "image/webp",
        // Unchanged default: source and request files have always gone as text.
        _ => "text/plain",
    }
    .to_string();
    Ok(BundleInfo {
        path: canonical_path,
        file_name,
        size: metadata.len(),
        mime,
    })
}

/// yz-w4s: the files one recipe uploads, in order (`--bundle`, then each
/// `--attach`). Checked as a set before any side effect: per-file cap, total
/// cap, and distinct file names (the sites identify an attachment by name,
/// and `--thread` copies them into one directory).
pub(crate) fn validate_upload_files<P: AsRef<Path>>(paths: &[P]) -> Result<Vec<BundleInfo>> {
    let files = paths
        .iter()
        .map(|path| validate_bundle_path(path.as_ref()))
        .collect::<Result<Vec<_>>>()?;
    if files.is_empty() {
        bail!("no upload file given");
    }
    ensure_distinct_file_names(files.iter().map(|file| file.file_name.as_str()))?;
    let total = files.iter().map(|file| file.size).sum::<u64>();
    if total > MAX_TOTAL_BYTES {
        bail!(
            "upload files total {total} bytes, above chrome-extension-native limit of {MAX_TOTAL_BYTES} bytes ({} MiB) for one run. Send less evidence or split it across runs",
            MAX_TOTAL_BYTES / (1024 * 1024)
        );
    }
    Ok(files)
}

/// Upload files need distinct names on every transport: the sites and the
/// upload waits tell attachments apart by name, and `--thread` copies them
/// into one directory. Case-insensitive, because that directory is on
/// default macOS volumes.
pub(crate) fn ensure_distinct_file_names<'a>(names: impl Iterator<Item = &'a str>) -> Result<()> {
    let mut seen = std::collections::HashSet::new();
    for name in names {
        if !seen.insert(name.to_lowercase()) {
            bail!(
                "two upload files are named `{name}`; the site tells attachments apart by name, so rename one"
            );
        }
    }
    Ok(())
}

fn recipe_upload_files(
    bundle_path: Option<&Path>,
    attach_paths: &[PathBuf],
) -> Result<Vec<BundleInfo>> {
    let bundle_path =
        bundle_path.context("chrome-extension-native transport requires `--bundle`")?;
    let paths = std::iter::once(bundle_path.to_path_buf())
        .chain(attach_paths.iter().cloned())
        .collect::<Vec<_>>();
    validate_upload_files(&paths)
}

/// The attachment manifest in upload order. The CLI sends it with paths; the
/// native host reads those files, streams them concatenated, and forwards the
/// manifest without paths so the service worker can split the stream.
fn attachment_manifest(files: &[BundleInfo], with_paths: bool) -> Value {
    Value::Array(
        files
            .iter()
            .map(|file| {
                let mut entry = json!({
                    "filename": file.file_name,
                    "mime_type": file.mime,
                    "bytes": file.size,
                });
                if with_paths {
                    entry["path"] = json!(file.path);
                }
                entry
            })
            .collect(),
    )
}

fn connect_socket(path: &Path) -> io::Result<SocketStream> {
    #[cfg(unix)]
    {
        use std::os::unix::net::UnixStream;
        Ok(SocketStream::Unix(UnixStream::connect(path)?))
    }
    #[cfg(not(unix))]
    {
        let _ = path;
        Err(io::Error::new(
            io::ErrorKind::Unsupported,
            "chrome-extension-native socket is only supported on macOS/Linux",
        ))
    }
}

fn socket_reachable(path: &Path) -> bool {
    connect_socket(path).is_ok()
}

fn send_control_job(
    kind: &str,
    payload: Value,
    selector: ExtensionInstanceSelector<'_>,
) -> Result<ProtocolEnvelope> {
    send_control_job_with_recipe(kind, payload, selector, None)
}

fn send_site_control_job(
    kind: &str,
    payload: Value,
    selector: ExtensionInstanceSelector<'_>,
    recipe: BuiltinWebRecipe,
) -> Result<ProtocolEnvelope> {
    send_control_job_with_recipe(kind, payload, selector, Some(recipe.as_str()))
}

fn send_control_job_with_recipe(
    kind: &str,
    payload: Value,
    selector: ExtensionInstanceSelector<'_>,
    required_recipe: Option<&str>,
) -> Result<ProtocolEnvelope> {
    let paths = extension_paths()?;
    let instance = select_extension_instance(&paths, selector)?;
    let reload_request = kind == "reconnect"
        && payload.get("intent").and_then(Value::as_str) == Some("reload_extension");
    if let Some(recipe) = required_recipe {
        ensure_instance_supports_recipe(&instance, recipe)?;
    }
    if !reload_request {
        ensure_instance_matches_managed_copy(&instance)?;
        ensure_instance_supports_capability(&instance, NATIVE_JOB_COMMANDS_CAPABILITY)?;
    }
    let token = read_capability_token(&paths.token_path)?;
    let job_id = new_id(kind);
    let mut stream = connect_socket(&instance.socket_path).with_context(|| {
        format!(
            "chrome-extension-native bridge is not connected at {}",
            instance.socket_path.display()
        )
    })?;
    let read_timeout = if payload.get("select_model").and_then(Value::as_bool) == Some(true) {
        SELECT_MODEL_CONTROL_READ_TIMEOUT
    } else {
        CONTROL_READ_TIMEOUT
    };
    stream.set_read_timeout(Some(read_timeout))?;
    let control_run_id =
        (kind == "inspect_run" || kind == "dump_picker_html" || kind == "dump_conversation")
            .then(|| payload.get("run_id").and_then(Value::as_str))
            .flatten()
            .map(str::to_string);
    let envelope = ProtocolEnvelope::new_with_workspace(
        kind,
        Some(job_id),
        control_run_id,
        Some(workspace_id()?),
        payload,
    )
    .with_token(token);
    write_json_frame(&mut stream, &envelope)?;
    loop {
        let response = match read_json_frame(&mut stream) {
            Ok(response) => response,
            // yz-y0p: a control timeout with a live bridge means the extension
            // never answered; say so instead of a bare os error 35.
            Err(error) if is_socket_timeout(&error) => bail!(
                "timed out waiting for chrome-extension-native `{kind}`: {}, then retry",
                wedged_channel_hint(&paths)
            ),
            Err(error) => {
                return Err(error)
                    .context(format!("read chrome-extension-native `{kind}` response"))
            }
        };
        validate_inbound_envelope(&response)?;
        match response.kind.as_str() {
            "job_progress" | "heartbeat" => continue,
            "job_complete" => return Ok(response),
            "job_error" => return Err(job_error(response)),
            _ => return Ok(response),
        }
    }
}

fn validate_inbound_envelope(envelope: &ProtocolEnvelope) -> Result<()> {
    if envelope.protocol_version != PROTOCOL_VERSION {
        bail!(
            "chrome-extension-native protocol version mismatch: got {}, expected {}",
            envelope.protocol_version,
            PROTOCOL_VERSION
        );
    }
    if envelope.transport != TRANSPORT_NAME {
        bail!("unexpected transport `{}`", envelope.transport);
    }
    match envelope.kind.as_str() {
        "hello"
        | "heartbeat"
        | "job_start"
        | "job_progress"
        | "job_file_chunk"
        | "job_file_chunk_ack"
        | "job_complete"
        | "job_error"
        | "job_cancel"
        | "pair_request"
        | "pair_complete"
        | "reconnect"
        | "inspect_run"
        | "list_jobs"
        | "sw_telemetry"
        | "dump_picker_html"
        | "dump_conversation"
        | "request_identity_permission" => {}
        other => bail!("unsupported chrome-extension-native envelope type `{other}`"),
    }
    Ok(())
}

fn parse_recipe_result(
    envelope: ProtocolEnvelope,
    recipe: BuiltinWebRecipe,
) -> Result<ExtensionRecipeResult> {
    let response = envelope
        .payload
        .get("response")
        .and_then(Value::as_str)
        .unwrap_or_default()
        .to_string();
    let model_used = envelope
        .payload
        .get("model_used")
        .and_then(Value::as_str)
        .map(str::to_string);
    let model_selection_status = parse_model_selection_status(
        envelope
            .payload
            .get("model_selection_status")
            .and_then(Value::as_str),
    );
    let final_model_selection = envelope
        .payload
        .get("final_model_selection")
        .filter(|value| value.is_object())
        .cloned();
    if recipe == BuiltinWebRecipe::Chatgpt {
        let strategy = match envelope
            .payload
            .get("model_strategy")
            .and_then(Value::as_str)
        {
            Some("current") => ChatgptModelStrategy::Current,
            Some("select") | None => ChatgptModelStrategy::Select,
            Some(other) => bail!("unsupported ChatGPT model strategy {other:?}"),
        };
        crate::chatgpt_web::validate_chatgpt_completion_payload(&envelope.payload, strategy)
            .context("invalid ChatGPT final model selection receipt")?;
    }
    let warnings = envelope
        .payload
        .get("warnings")
        .and_then(Value::as_array)
        .map(|items| {
            items
                .iter()
                .filter_map(Value::as_str)
                .map(str::to_string)
                .collect::<Vec<_>>()
        })
        .unwrap_or_default();
    let warning_details = envelope
        .payload
        .get("warnings")
        .and_then(Value::as_array)
        .map(|items| {
            items
                .iter()
                .filter(|item| item.is_object())
                .cloned()
                .collect::<Vec<_>>()
        })
        .unwrap_or_default();
    let conversation_id = envelope
        .payload
        .get("conversation_id")
        .and_then(Value::as_str)
        .map(str::to_string);
    let conversation_url = envelope
        .payload
        .get("conversation_url")
        .and_then(Value::as_str)
        .map(str::to_string);
    let diagnostics = ChatgptRecipeDiagnostics {
        extraction_method: envelope
            .payload
            .get("extraction_method")
            .and_then(Value::as_str)
            .map(str::to_string),
        completion_reason: envelope
            .payload
            .get("completion_reason")
            .and_then(Value::as_str)
            .map(str::to_string),
        finality_anchor: envelope
            .payload
            .get("finality_anchor")
            .and_then(Value::as_str)
            .map(str::to_string),
        stable_for_ms: envelope
            .payload
            .get("stable_for_ms")
            .and_then(Value::as_u64),
        assistant_turn_count: envelope
            .payload
            .get("assistant_turn_count")
            .and_then(Value::as_u64),
        copy_button_count: envelope
            .payload
            .get("copy_button_count")
            .and_then(Value::as_u64),
        model_slug: envelope
            .payload
            .get("model_slug")
            .and_then(Value::as_str)
            .map(str::to_string),
        model_metadata: envelope.payload.get("model_metadata").cloned(),
    };
    Ok(ExtensionRecipeResult {
        response,
        model_used,
        model_selection_status,
        final_model_selection,
        warnings,
        warning_details,
        conversation_id,
        conversation_url,
        diagnostics,
    })
}

fn validate_canary_response(response: &str) -> Result<()> {
    let trimmed = response.trim();
    if trimmed == "OK" {
        return Ok(());
    }
    bail!(
        "chrome-extension-native live canary expected exact response `OK`, got `{}`",
        trimmed
    )
}

fn parse_model_selection_status(value: Option<&str>) -> ChatgptModelSelectionStatus {
    match value.unwrap_or("unavailable") {
        "selected" => ChatgptModelSelectionStatus::Selected,
        "kept_current" => ChatgptModelSelectionStatus::KeptCurrent,
        "current" => ChatgptModelSelectionStatus::Current,
        "mismatch" => ChatgptModelSelectionStatus::Mismatch,
        _ => ChatgptModelSelectionStatus::Unavailable,
    }
}

fn job_error(envelope: ProtocolEnvelope) -> anyhow::Error {
    job_error_for_recipe(envelope, BuiltinWebRecipe::Chatgpt)
}

fn job_cancel_error(envelope: ProtocolEnvelope, recipe: BuiltinWebRecipe) -> anyhow::Error {
    let mut message = format!("{} job was cancelled", recipe.as_str());
    if let Some(reason) = envelope.payload.get("reason").and_then(Value::as_str) {
        message.push_str(&format!(": {reason}"));
    }
    let side_effect_started = envelope
        .payload
        .get("may_still_be_running")
        .and_then(Value::as_bool)
        .unwrap_or(false)
        || envelope
            .payload
            .get("cancelled")
            .and_then(Value::as_bool)
            .unwrap_or(false);
    let error = anyhow!(message);
    if side_effect_started {
        crate::web_recipe::mark_terminal_fallback_phase(
            error,
            recipe,
            ChatgptTransportPhase::WaitResponse,
        )
    } else {
        error
    }
}

fn job_error_for_recipe(envelope: ProtocolEnvelope, recipe: BuiltinWebRecipe) -> anyhow::Error {
    let message = job_error_message(&envelope.payload);
    let is_conversation_error = envelope
        .payload
        .get("code")
        .and_then(Value::as_str)
        .is_some_and(|code| code.starts_with("conversation_"));
    let phase = envelope.payload.get("phase").and_then(Value::as_str);
    let side_effect_started = envelope
        .payload
        .get("side_effect_started")
        .and_then(Value::as_bool)
        .unwrap_or(false);
    let err = if is_conversation_error {
        anyhow::Error::new(ConversationJobError { message })
    } else {
        anyhow!("{message}")
    };
    if !side_effect_started {
        return err;
    }
    let phase = match phase {
        Some("send") => ChatgptTransportPhase::Send,
        Some("wait_response") => ChatgptTransportPhase::WaitResponse,
        Some("post_completion") => ChatgptTransportPhase::PostCompletion,
        _ => ChatgptTransportPhase::Upload,
    };
    crate::web_recipe::mark_terminal_fallback_phase(err, recipe, phase)
}

fn job_error_message(payload: &Value) -> String {
    let mut message = payload
        .get("message")
        .and_then(Value::as_str)
        .unwrap_or("chrome-extension-native job failed")
        .to_string();
    let code = payload.get("code").and_then(Value::as_str).unwrap_or("");
    if code == "tab_pacing_active"
        && payload.get("reason").and_then(Value::as_str) == Some("max_concurrent")
    {
        message.push_str(
            " The concurrent ChatGPT tab limit is reached; yoetz does not wait for it. Retry after a running job finishes.",
        );
    }
    let mut detail = Vec::new();
    if !code.starts_with("conversation_") {
        append_job_error_detail(payload, &message, &mut detail);
        if !detail.is_empty() {
            message.push_str(". ");
            message.push_str(&detail.join("; "));
        }
        return message;
    }

    if let Some(requested) = payload
        .get("requested_conversation_id")
        .and_then(Value::as_str)
        .filter(|value| !value.trim().is_empty())
    {
        if !message.contains(requested) {
            detail.push(format!("requested conversation {requested}"));
        }
    }
    if let Some(current_url) = payload
        .get("current_url")
        .and_then(Value::as_str)
        .filter(|value| !value.trim().is_empty())
    {
        if !message.contains(current_url) {
            detail.push(format!("current URL {current_url}"));
        }
    }
    if let Some(phase) = payload
        .get("phase")
        .and_then(Value::as_str)
        .filter(|value| !value.trim().is_empty())
    {
        let phase_text = format!("phase {phase}");
        if !message.contains(&phase_text) {
            detail.push(phase_text);
        }
    }
    append_job_error_detail(payload, &message, &mut detail);

    if !detail.is_empty() {
        message.push_str(". ");
        message.push_str(&detail.join("; "));
    }
    message
}

fn append_job_error_detail(payload: &Value, message: &str, detail: &mut Vec<String>) {
    if let Some(reason) = payload
        .get("failure_reason")
        .and_then(Value::as_str)
        .filter(|value| !value.trim().is_empty())
    {
        let reason_text = format!("failure_reason={reason}");
        if !message.contains(reason) {
            detail.push(reason_text);
        }
    }
    if let Some(tab_id) = payload
        .get("tab_id")
        .and_then(Value::as_i64)
        .filter(|value| *value >= 0)
    {
        let tab_text = format!("tab {tab_id}");
        if !message.contains(&tab_text) {
            detail.push(tab_text);
        }
    }
    if let Some(phase) = payload
        .get("phase")
        .and_then(Value::as_str)
        .filter(|value| !value.trim().is_empty())
    {
        let phase_text = format!("phase {phase}");
        if !message.contains(&phase_text) && !detail.iter().any(|item| item == &phase_text) {
            detail.push(phase_text);
        }
    }
    if let Some(inspect_command) = payload
        .get("inspect_command")
        .and_then(Value::as_str)
        .filter(|value| !value.trim().is_empty())
    {
        if !message.contains(inspect_command) {
            detail.push(format!("inspect with: {inspect_command}"));
        }
    }
    if let Some(trace) = payload.get("attachment_trace").and_then(Value::as_object) {
        if let Ok(trace) = serde_json::to_string(trace) {
            if trace.len() <= 4096 {
                detail.push(format!("attachment_trace={trace}"));
            } else {
                detail.push(format!("attachment_trace=<omitted: {} bytes>", trace.len()));
            }
        }
    }
}

fn emit_progress(format: OutputFormat, envelope: &ProtocolEnvelope) -> Result<()> {
    match format {
        OutputFormat::Jsonl => write_jsonl("browser.recipe", envelope),
        OutputFormat::Text | OutputFormat::Markdown => {
            if let Some(message) = envelope.payload.get("message").and_then(Value::as_str) {
                eprintln!("chrome-extension-native: {message}");
            }
            Ok(())
        }
        OutputFormat::Json => {
            if let Some(message) = envelope.payload.get("message").and_then(Value::as_str) {
                eprintln!("chrome-extension-native: {message}");
            }
            Ok(())
        }
    }
}

fn new_id(prefix: &str) -> String {
    let random = rand::random::<[u8; 8]>();
    let now = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_nanos();
    format!("{prefix}_{now:x}_{}", hex::encode(random))
}

fn workspace_id() -> Result<String> {
    let cwd = env::current_dir()?;
    let mut hash = Sha256::new();
    hash.update(cwd.to_string_lossy().as_bytes());
    Ok(format!("workspace_{}", &hex::encode(hash.finalize())[..16]))
}

fn shell_quote(value: &str) -> String {
    format!("'{}'", value.replace('\'', "'\"'\"'"))
}

fn extension_id_from_public_key(public_key_b64: &str) -> Result<String> {
    let bytes = base64::engine::general_purpose::STANDARD.decode(public_key_b64)?;
    let digest = Sha256::digest(bytes);
    let mut id = String::with_capacity(32);
    for byte in digest.iter().take(16) {
        id.push((b'a' + (byte >> 4)) as char);
        id.push((b'a' + (byte & 0x0f)) as char);
    }
    Ok(id)
}

enum SocketStream {
    #[cfg(unix)]
    Unix(std::os::unix::net::UnixStream),
    #[cfg(not(unix))]
    Unsupported,
}

impl SocketStream {
    fn set_read_timeout(&self, timeout: Option<Duration>) -> io::Result<()> {
        #[cfg(not(unix))]
        let _ = timeout;
        match self {
            #[cfg(unix)]
            SocketStream::Unix(stream) => stream.set_read_timeout(timeout),
            #[cfg(not(unix))]
            SocketStream::Unsupported => Err(unsupported_socket_error()),
        }
    }
}

impl Read for SocketStream {
    fn read(&mut self, buf: &mut [u8]) -> io::Result<usize> {
        #[cfg(not(unix))]
        let _ = buf;
        match self {
            #[cfg(unix)]
            SocketStream::Unix(stream) => stream.read(buf),
            #[cfg(not(unix))]
            SocketStream::Unsupported => Err(unsupported_socket_error()),
        }
    }
}

impl Write for SocketStream {
    fn write(&mut self, buf: &[u8]) -> io::Result<usize> {
        #[cfg(not(unix))]
        let _ = buf;
        match self {
            #[cfg(unix)]
            SocketStream::Unix(stream) => stream.write(buf),
            #[cfg(not(unix))]
            SocketStream::Unsupported => Err(unsupported_socket_error()),
        }
    }

    fn flush(&mut self) -> io::Result<()> {
        match self {
            #[cfg(unix)]
            SocketStream::Unix(stream) => stream.flush(),
            #[cfg(not(unix))]
            SocketStream::Unsupported => Err(unsupported_socket_error()),
        }
    }
}

#[cfg(not(unix))]
fn unsupported_socket_error() -> io::Error {
    io::Error::new(
        io::ErrorKind::Unsupported,
        "chrome-extension-native socket is only supported on macOS/Linux",
    )
}

#[cfg(unix)]
mod native_host_unix {
    use super::*;
    use std::collections::{HashMap, HashSet};
    use std::io::{Seek, SeekFrom};
    use std::os::unix::fs::{FileTypeExt, OpenOptionsExt, PermissionsExt};
    use std::os::unix::net::{UnixListener, UnixStream};
    use std::thread;

    type Clients = Arc<Mutex<HashMap<String, ClientJob>>>;

    #[derive(Clone, Debug, Deserialize, Eq, Hash, PartialEq, Serialize)]
    struct TerminalDeliveryIdentity {
        job_id: String,
        run_id: Option<String>,
        #[serde(default)]
        workspace_id: Option<String>,
        terminal_type: String,
        sequence: u64,
    }

    #[derive(Clone, Debug, Deserialize, Serialize)]
    struct TerminalDeliveryReceipt {
        identity: TerminalDeliveryIdentity,
        delivered_at_ms: u128,
    }

    /// yz-91o review: test-visible constructor so the top-level `mod tests`
    /// can exercise the production caller transition against a real ClientJob.
    #[cfg(test)]
    pub(super) fn test_client(job_id: &str, next_chunk: usize) -> ClientJob {
        let (stream, peer) = std::os::unix::net::UnixStream::pair().unwrap();
        std::mem::forget(peer);
        ClientJob {
            stream,
            owner_id: format!("owner_{job_id}"),
            job_id: job_id.to_string(),
            run_id: Some(format!("run_{job_id}")),
            workspace_id: None,
            upload: JobUpload::None,
            next_chunk,
            upload_generation: 0,
            side_effect_started: false,
            fallback_phase: None,
            cancel_on_disconnect: false,
        }
    }

    /// The checked files of one job. They are streamed as one byte sequence in
    /// manifest order. A chunk is read when it is sent, so its digest from the
    /// check is what keeps a later edit out of the upload.
    pub(super) struct CheckedUpload {
        files: Vec<BundleInfo>,
        chunk_digests: Vec<[u8; 32]>,
    }

    impl CheckedUpload {
        pub(super) fn new(files: Vec<BundleInfo>) -> Result<Self> {
            let mut upload = Self {
                files,
                chunk_digests: Vec::new(),
            };
            let total_chunks = upload.total_bytes().div_ceil(CHUNK_BYTES as u64).max(1);
            for sequence in 0..total_chunks {
                let digest = Sha256::digest(upload.read_chunk(sequence)?);
                upload.chunk_digests.push(digest.into());
            }
            Ok(upload)
        }

        fn total_bytes(&self) -> u64 {
            self.files.iter().map(|file| file.size).sum()
        }

        fn read_chunk(&self, sequence: u64) -> Result<Vec<u8>> {
            let mut skip = sequence * CHUNK_BYTES as u64;
            let mut bytes = Vec::with_capacity(CHUNK_BYTES);
            for file in &self.files {
                if skip >= file.size {
                    skip -= file.size;
                    continue;
                }
                let wanted = (file.size - skip).min((CHUNK_BYTES - bytes.len()) as u64);
                let read = File::open(&file.path)
                    .and_then(|mut source| {
                        source.seek(SeekFrom::Start(skip))?;
                        source.take(wanted).read_to_end(&mut bytes)
                    })
                    .with_context(|| format!("read bundle {}", file.path.display()))?;
                if read as u64 != wanted {
                    bail!(
                        "{} changed since the run started: it is now smaller than {} bytes",
                        file.path.display(),
                        file.size
                    );
                }
                skip = 0;
                if bytes.len() == CHUNK_BYTES {
                    break;
                }
            }
            Ok(bytes)
        }

        /// `None` after the last chunk. The chunk filename and mime are the first
        /// file's, which is all a service worker without a manifest (one file)
        /// needs.
        fn chunk_payload(&self, sequence: usize, generation: u64) -> Result<Option<Value>> {
            let Some(digest) = self.chunk_digests.get(sequence) else {
                return Ok(None);
            };
            let bytes = self.read_chunk(sequence as u64)?;
            if Sha256::digest(&bytes)[..] != digest[..] {
                bail!("the content of an upload file changed since the run started");
            }
            Ok(Some(json!({
                "sequence": sequence,
                "total_chunks": self.chunk_digests.len(),
                "total_bytes": self.total_bytes(),
                "filename": self.files[0].file_name,
                "mime_type": self.files[0].mime,
                "bytes_base64": base64::engine::general_purpose::STANDARD.encode(&bytes),
                "upload_generation": generation,
            })))
        }
    }

    pub(super) enum JobUpload {
        None,
        /// The payload of a reconnect. Its files are checked only if the
        /// worker asks for them again.
        Unchecked(Value),
        Checked(CheckedUpload),
    }

    pub(super) struct ClientJob {
        stream: UnixStream,
        owner_id: String,
        job_id: String,
        pub(super) run_id: Option<String>,
        workspace_id: Option<String>,
        pub(super) upload: JobUpload,
        pub(super) next_chunk: usize,
        /// yz-y5p: upload generation echoed on every chunk. The worker bumps it
        /// when it restarts an interrupted upload, so a chunk from the abandoned
        /// stream is rejected instead of interleaving with the restarted one.
        pub(super) upload_generation: u64,
        side_effect_started: bool,
        fallback_phase: Option<&'static str>,
        cancel_on_disconnect: bool,
    }

    struct RouteDelivery {
        stream: UnixStream,
        owner_id: String,
        job_id: String,
        run_id: Option<String>,
        workspace_id: Option<String>,
        fallback_phase: Option<&'static str>,
        side_effect_started: bool,
        client_error: Option<ProtocolEnvelope>,
        next_chunk: Option<ProtocolEnvelope>,
        cancel_on_write_error: Option<ProtocolEnvelope>,
    }

    struct SocketFileGuard {
        path: PathBuf,
    }

    struct InstanceFileGuard {
        path: PathBuf,
    }

    struct NativeHostRuntime {
        native_instance_id: String,
        socket_path: PathBuf,
        socket_base_path: PathBuf,
        instance_path: PathBuf,
        /// What the instance file holds. The host is its only writer, so it
        /// never reads the file back, and the next write repairs a damaged one.
        instance_record: Value,
    }

    impl NativeHostRuntime {
        fn new(
            native_instance_id: String,
            socket_path: PathBuf,
            socket_base_path: PathBuf,
            instance_path: PathBuf,
        ) -> Self {
            let instance_record = json!({
                "native_instance_id": native_instance_id,
                "socket_path": socket_path,
                "socket_binding_version": INSTANCE_SOCKET_BINDING_VERSION,
                "socket_base_path": socket_base_path,
                "pid": process::id(),
                "extension_instance_id": Value::Null,
                "extension_version": Value::Null,
                "profile_email": Value::Null,
                "profile_id": Value::Null,
                "recipes": default_extension_recipes(),
                "capabilities": Vec::<String>::new(),
                "protocol_version": PROTOCOL_VERSION,
            });
            Self {
                native_instance_id,
                socket_path,
                socket_base_path,
                instance_path,
                instance_record,
            }
        }
    }

    #[derive(Default)]
    struct ExtensionSessionState {
        terminal_ack_capable: bool,
        terminal_job_ids: HashSet<TerminalDeliveryIdentity>,
    }

    impl SocketFileGuard {
        fn new(path: PathBuf) -> Self {
            Self { path }
        }
    }

    impl Drop for SocketFileGuard {
        fn drop(&mut self) {
            let _ = fs::remove_file(&self.path);
        }
    }

    impl Drop for InstanceFileGuard {
        fn drop(&mut self) {
            let _ = fs::remove_file(&self.path);
        }
    }

    pub(super) fn serve() -> Result<()> {
        let paths = extension_paths()?;
        ensure_private_dir(&paths.state_dir)?;
        ensure_private_dir(&paths.instances_dir)?;
        let token = ensure_capability_token(&paths.token_path)?;
        let native_instance_id = new_id("native");
        let (listener, socket_path) = bind_native_host_listener(&paths, &native_instance_id)?;
        let instance_path = paths
            .instances_dir
            .join(format!("{native_instance_id}.json"));
        let mut runtime = NativeHostRuntime::new(
            native_instance_id,
            socket_path,
            paths.socket_path.clone(),
            instance_path,
        );
        let _socket_guard = SocketFileGuard::new(runtime.socket_path.clone());
        let _instance_guard = InstanceFileGuard {
            path: runtime.instance_path.clone(),
        };
        fs::set_permissions(&runtime.socket_path, fs::Permissions::from_mode(0o600))?;

        let status = json!({
            "bridge_state": "native_host_started",
            "protocol_version": PROTOCOL_VERSION,
            "transport": TRANSPORT_NAME,
            "native_host_name": NATIVE_HOST_NAME,
            "extension_id": EXTENSION_ID,
            "pid": process::id(),
            "native_instance_id": runtime.native_instance_id,
            "socket_path": runtime.socket_path,
            "socket_binding_version": INSTANCE_SOCKET_BINDING_VERSION,
            "socket_base_path": runtime.socket_base_path,
            "connected_at_ms": now_millis(),
        });
        write_status_file(&paths.status_path, &status)?;
        write_instance_status(&mut runtime, json!({}))?;

        let stdout = Arc::new(Mutex::new(io::stdout()));
        let clients: Clients = Arc::new(Mutex::new(HashMap::new()));
        let mut extension_session = ExtensionSessionState::default();
        let accept_stdout = Arc::clone(&stdout);
        let accept_clients = Arc::clone(&clients);
        thread::spawn(move || {
            for stream in listener.incoming() {
                match stream {
                    Ok(stream) => {
                        let token = token.clone();
                        let stdout = Arc::clone(&accept_stdout);
                        let clients = Arc::clone(&accept_clients);
                        thread::spawn(move || {
                            if let Err(err) = handle_client(stream, &token, stdout, clients) {
                                eprintln!("yoetz chrome native client error: {err:#}");
                            }
                        });
                    }
                    Err(err) => {
                        eprintln!("yoetz chrome native accept error: {err}");
                        break;
                    }
                }
            }
        });

        let mut stdin = io::stdin();
        loop {
            match read_json_frame(&mut stdin) {
                Ok(envelope) => {
                    if let Err(err) = validate_inbound_envelope(&envelope) {
                        log_record_failure(record_protocol_mismatch(&paths, &envelope, &err));
                        continue;
                    }
                    route_extension_message(
                        envelope,
                        &clients,
                        &stdout,
                        &paths,
                        &mut runtime,
                        &mut extension_session,
                    )?;
                }
                Err(err) if is_disconnect_error(&err) => {
                    notify_clients_transport_lost(&clients);
                    let _ = fs::remove_file(&runtime.instance_path);
                    merge_status_file(
                        &paths.status_path,
                        json!({
                            "bridge_state": "native_host_stopped",
                            "disconnected_at_ms": now_millis(),
                        }),
                    )?;
                    return Ok(());
                }
                Err(err) if is_recoverable_input_error(&err) => {
                    eprintln!(
                        "yoetz chrome native ignored malformed Chrome native messaging frame: {err:#}"
                    );
                    log_record_failure(merge_status_file(
                        &paths.status_path,
                        json!({
                            "last_native_host_input_error": {
                                "message": err.to_string(),
                                "seen_at_ms": now_millis(),
                                "recoverable": true,
                            },
                        }),
                    ));
                    continue;
                }
                Err(err) => {
                    notify_clients_transport_lost(&clients);
                    let _ = fs::remove_file(&runtime.instance_path);
                    merge_status_file(
                        &paths.status_path,
                        json!({
                            "bridge_state": "native_host_input_error",
                            "last_native_host_input_error": {
                                "message": err.to_string(),
                                "seen_at_ms": now_millis(),
                            },
                        }),
                    )?;
                    return Err(err).context("read Chrome native messaging frame");
                }
            }
        }
    }

    pub(super) fn bind_native_host_listener(
        paths: &ExtensionPaths,
        native_instance_id: &str,
    ) -> Result<(UnixListener, PathBuf)> {
        let explicit_socket = env::var_os("YOETZ_CHROME_EXTENSION_NATIVE_SOCKET").is_some();
        if explicit_socket
            && unix_socket_path_fits(&paths.socket_path)
            && !active_socket_exists(&paths.socket_path)
        {
            ensure_socket_parent_path(paths, &paths.socket_path)?;
            remove_stale_socket(&paths.socket_path)?;
            let listener = UnixListener::bind(&paths.socket_path)
                .with_context(|| format!("bind {}", paths.socket_path.display()))?;
            return Ok((listener, paths.socket_path.clone()));
        }

        let socket_path = instance_socket_path(paths, native_instance_id);
        ensure_socket_parent_path(paths, &socket_path)?;
        remove_stale_socket(&socket_path)?;
        let listener = UnixListener::bind(&socket_path)
            .with_context(|| format!("bind {}", socket_path.display()))?;
        Ok((listener, socket_path))
    }

    fn active_socket_exists(path: &Path) -> bool {
        path.exists() && UnixStream::connect(path).is_ok()
    }

    fn instance_socket_path(paths: &ExtensionPaths, native_instance_id: &str) -> PathBuf {
        instance_socket_path_for_base(
            paths,
            &paths.socket_path,
            native_instance_id,
            env::var_os("YOETZ_CHROME_EXTENSION_NATIVE_SOCKET").is_some(),
        )
    }

    pub(super) fn ensure_socket_parent_path(
        paths: &ExtensionPaths,
        socket_path: &Path,
    ) -> Result<()> {
        let Some(parent) = socket_path.parent() else {
            return Ok(());
        };
        if parent == paths.state_dir
            || parent == paths.instances_dir
            || parent == socket_fallback_dir(&paths.state_dir)
        {
            return ensure_private_dir(parent);
        }
        fs::create_dir_all(parent).with_context(|| format!("create {}", parent.display()))
    }

    pub(super) fn remove_stale_socket(path: &Path) -> Result<()> {
        if !path.exists() {
            return Ok(());
        }
        if UnixStream::connect(path).is_ok() {
            bail!(
                "chrome-extension-native socket already has an active native host at {}",
                path.display()
            );
        }
        let metadata = fs::symlink_metadata(path)
            .with_context(|| format!("read socket metadata {}", path.display()))?;
        if metadata.file_type().is_symlink() {
            bail!(
                "refusing to remove symlink at chrome-extension-native socket path {}",
                path.display()
            );
        }
        if !metadata.file_type().is_socket() {
            bail!(
                "refusing to remove non-socket file at chrome-extension-native socket path {}",
                path.display()
            );
        }
        fs::remove_file(path).with_context(|| format!("remove stale socket {}", path.display()))
    }

    fn handle_client(
        mut stream: UnixStream,
        token: &str,
        stdout: Arc<Mutex<io::Stdout>>,
        clients: Clients,
    ) -> Result<()> {
        let envelope = match read_json_frame(&mut stream) {
            Ok(envelope) => envelope,
            Err(err) if is_disconnect_error(&err) => return Ok(()),
            Err(err) => return Err(err),
        };
        validate_inbound_envelope(&envelope)?;
        if envelope.capability_token.as_deref() != Some(token) {
            bail!("capability token mismatch");
        }
        let job_id = envelope
            .job_id
            .clone()
            .context("local client message must include job_id")?;
        let (forwarded, upload) = match prepare_local_message(envelope.clone()) {
            Ok(prepared) => prepared,
            Err(err) if envelope.kind == "job_start" => {
                let error = client_error_envelope_from_parts(
                    &job_id,
                    envelope.run_id.clone(),
                    envelope.workspace_id.clone(),
                    "bundle_validation_failed",
                    &format!("native host could not prepare job bundle: {err:#}"),
                    Some("upload"),
                    false,
                );
                write_json_frame(&mut stream, &error)
                    .context("write bundle validation error to local client")?;
                return Ok(());
            }
            Err(err) => return Err(err),
        };
        let owner_id = new_id("client");
        let client = ClientJob {
            stream: stream.try_clone()?,
            owner_id: owner_id.clone(),
            job_id: job_id.clone(),
            run_id: envelope.run_id.clone(),
            workspace_id: envelope.workspace_id.clone(),
            upload,
            next_chunk: 0,
            upload_generation: 0,
            side_effect_started: false,
            fallback_phase: None,
            cancel_on_disconnect: envelope.kind == "job_start",
        };
        let route_error = {
            let mut routes = clients.lock().unwrap();
            match routes.get(&job_id) {
                Some(existing)
                    if matches!(envelope.kind.as_str(), "reconnect" | "job_cancel")
                        && client_identity_matches(existing, &envelope) =>
                {
                    // A reconnect or explicit cancellation may intentionally
                    // replace the old local owner, but the old handler can no
                    // longer remove the new route because owner_id is checked.
                    routes.insert(job_id.clone(), client);
                    None
                }
                Some(existing) => Some(client_error_envelope_from_parts(
                    &job_id,
                    envelope.run_id.clone(),
                    envelope.workspace_id.clone(),
                    if envelope.kind == "job_start" || client_identity_matches(existing, &envelope)
                    {
                        "duplicate_job"
                    } else {
                        "route_conflict"
                    },
                    &format!("job {job_id} is already connected to this native host"),
                    Some("profile"),
                    false,
                )),
                None => {
                    routes.insert(job_id.clone(), client);
                    None
                }
            }
        };
        if let Some(error) = route_error {
            write_json_frame(&mut stream, &error)
                .context("write duplicate job error to local client")?;
            return Ok(());
        }

        let forward_result = match envelope.kind.as_str() {
            "job_start"
            | "job_cancel"
            | "pair_request"
            | "reconnect"
            | "inspect_run"
            | "list_jobs"
            | "sw_telemetry"
            | "dump_picker_html"
            | "dump_conversation"
            | "request_identity_permission" => forward_to_extension(&stdout, &forwarded),
            other => Err(anyhow!("unsupported local client message `{other}`")),
        };
        if let Err(err) = forward_result {
            if let Some(mut client) = remove_client_if_owner(&clients, &job_id, &owner_id) {
                let error = client_error_envelope(
                    &client,
                    "forward_to_extension_failed",
                    &format!("native host could not forward job to extension: {err}"),
                );
                let _ = write_json_frame(&mut client.stream, &error);
            }
            return Err(err);
        }

        stream.set_read_timeout(Some(Duration::from_secs(1)))?;
        loop {
            match read_json_frame(&mut stream) {
                Ok(control) => {
                    validate_inbound_envelope(&control)?;
                    if control.capability_token.as_deref() != Some(token) {
                        bail!("capability token mismatch");
                    }
                    if control.job_id.as_ref() != Some(&job_id) {
                        bail!("local client control message changed job_id");
                    }
                    if control.run_id != envelope.run_id {
                        bail!("local client control message changed run_id");
                    }
                    if control.workspace_id != envelope.workspace_id {
                        bail!("local client control message changed workspace_id");
                    }
                    let (forwarded, _) = prepare_local_message(control.clone())?;
                    match control.kind.as_str() {
                        "job_cancel"
                        | "reconnect"
                        | "inspect_run"
                        | "list_jobs"
                        | "sw_telemetry"
                        | "dump_picker_html"
                        | "dump_conversation"
                        | "request_identity_permission" => {
                            if let Err(err) = forward_to_extension(&stdout, &forwarded) {
                                if let Some(mut client) =
                                    remove_client_if_owner(&clients, &job_id, &owner_id)
                                {
                                    let error = client_error_envelope(
                                        &client,
                                        "forward_to_extension_failed",
                                        &format!(
                                            "native host could not forward control message to extension: {err}"
                                        ),
                                    );
                                    let _ = write_json_frame(&mut client.stream, &error);
                                }
                                return Err(err);
                            }
                        }
                        other => {
                            eprintln!("yoetz chrome native ignored local control event `{other}`")
                        }
                    }
                }
                Err(err) if is_timeout_error(&err) => {
                    if !client_is_current_owner(&clients, &job_id, &owner_id) {
                        return Ok(());
                    }
                }
                Err(err) if is_disconnect_error(&err) => break,
                Err(err) => return Err(err).context("read local client control frame"),
            }
        }
        let still_active = remove_client_if_owner(&clients, &job_id, &owner_id).is_some();
        if still_active && envelope.kind == "job_start" {
            let cancel = ProtocolEnvelope::new_with_workspace(
                "job_cancel",
                Some(job_id),
                envelope.run_id.clone(),
                envelope.workspace_id.clone(),
                json!({
                    "reason": "local_client_disconnected"
                }),
            );
            forward_to_extension(&stdout, &cancel)?;
        }
        Ok(())
    }

    fn route_extension_message(
        envelope: ProtocolEnvelope,
        clients: &Clients,
        stdout: &Arc<Mutex<io::Stdout>>,
        paths: &ExtensionPaths,
        runtime: &mut NativeHostRuntime,
        extension_session: &mut ExtensionSessionState,
    ) -> Result<()> {
        if envelope.kind == "hello" {
            extension_session.terminal_ack_capable = envelope
                .payload
                .get("capabilities")
                .and_then(Value::as_array)
                .is_some_and(|capabilities| {
                    capabilities
                        .iter()
                        .any(|capability| capability.as_str() == Some("terminal_ack"))
                });
        }

        let Some(job_id) = envelope.job_id.clone() else {
            log_record_failure(record_unrouted_extension_message(paths, &envelope));
            log_record_failure(record_instance_activity(runtime, &envelope));
            return Ok(());
        };
        let terminal_sequence = terminal_sequence(&envelope)?;
        let terminal_identity = terminal_sequence.map(|sequence| TerminalDeliveryIdentity {
            job_id: job_id.clone(),
            run_id: envelope.run_id.clone(),
            workspace_id: envelope.workspace_id.clone(),
            terminal_type: envelope.kind.clone(),
            sequence,
        });
        if let Some(identity) = terminal_identity.as_ref() {
            if extension_session
                .terminal_job_ids
                .iter()
                .any(|known| terminal_job_matches(known, identity))
                || terminal_delivery_receipt_exists(paths, identity).unwrap_or_else(|err| {
                    log_record_failure(Err(err));
                    false
                })
            {
                eprintln!(
                    "yoetz chrome native dropped duplicate terminal envelope `{}` for {job_id}",
                    envelope.kind
                );
                extension_session.terminal_job_ids.insert(identity.clone());
                acknowledge_terminal(stdout, &envelope, identity.sequence, extension_session)?;
                return Ok(());
            }
        }
        let terminal_delivery = matches!(
            envelope.kind.as_str(),
            "job_complete" | "job_error" | "job_cancel" | "pair_complete"
        );
        if terminal_delivery {
            // Keep the route lock through the socket write, receipt commit, and
            // terminal ACK. A reconnect cannot acquire a successor route in
            // the window between removing this owner and acknowledging it.
            let mut clients = clients.lock().unwrap();
            let Some(client) = clients.get_mut(&job_id) else {
                return Ok(());
            };
            if !client_identity_matches(client, &envelope) {
                eprintln!(
                    "yoetz chrome native refused to route `{}` for job {job_id}: job/run/workspace identity does not match the current local owner",
                    envelope.kind
                );
                return Ok(());
            }
            update_client_effect_state(client, &envelope);
            let owner_id = client.owner_id.clone();
            if let Err(err) = write_json_frame(&mut client.stream, &envelope) {
                eprintln!("yoetz chrome native local client write failed for {job_id}: {err:#}");
                remove_client_if_owner_locked(&mut clients, &job_id, &owner_id);
            } else {
                if let Some(identity) = terminal_identity.as_ref() {
                    log_record_failure(record_terminal_delivery_receipt(paths, identity));
                    extension_session.terminal_job_ids.insert(identity.clone());
                    acknowledge_terminal(stdout, &envelope, identity.sequence, extension_session)?;
                }
                remove_client_if_owner_locked(&mut clients, &job_id, &owner_id);
            }
            drop(clients);
            if is_manual_handoff(&envelope) {
                log_record_failure(record_manual_handoff(paths, &envelope));
            }
            return Ok(());
        }

        let mut delivered_terminal_sequence = None;
        let mut remove_client = false;
        let delivery = {
            let mut clients = clients.lock().unwrap();
            if let Some(client) = clients.get_mut(&job_id) {
                if !client_identity_matches(client, &envelope) {
                    eprintln!(
                        "yoetz chrome native refused to route `{}` for job {job_id}: job/run/workspace identity does not match the current local owner",
                        envelope.kind
                    );
                    return Ok(());
                }
                update_client_effect_state(client, &envelope);
                // yz-91o: epoch handling is idempotent (see
                // apply_upload_replay_if_newer for the contract).
                apply_upload_replay_if_newer(client, &envelope, &job_id);
                let stream = match client.stream.try_clone() {
                    Ok(stream) => stream,
                    Err(err) => {
                        eprintln!(
                            "yoetz chrome native local client clone failed for {job_id}: {err:#}"
                        );
                        let owner_id = client.owner_id.clone();
                        remove_client_if_owner_locked(&mut clients, &job_id, &owner_id);
                        return Ok(());
                    }
                };
                let mut client_error = None;
                let mut next_chunk = None;
                match should_send_next_chunk(client, &envelope) {
                    Ok(true) => match next_bundle_chunk_envelope(client) {
                        Ok(chunk) => next_chunk = chunk,
                        Err(err) => {
                            client_error = Some(client_error_envelope(
                                client,
                                "bundle_validation_failed",
                                &format!("native host could not read the upload: {err:#}"),
                            ));
                            // Else the worker waits for the file until its
                            // upload timeout.
                            let cancel = worker_cancel(client, "bundle_validation_failed");
                            let _ = forward_to_extension(stdout, &cancel);
                            remove_client = true;
                        }
                    },
                    Ok(false) => {}
                    Err(err) => {
                        client_error = Some(client_error_envelope(
                            client,
                            "chunk_ack_mismatch",
                            &format!("invalid extension chunk acknowledgement: {err}"),
                        ));
                        remove_client = true;
                    }
                }
                let cancel_on_write_error = if client.cancel_on_disconnect && !remove_client {
                    Some(worker_cancel(client, "local_client_disconnected"))
                } else {
                    None
                };
                let delivery_job_id = client.job_id.clone();
                let delivery_owner_id = client.owner_id.clone();
                let delivery_run_id = client.run_id.clone();
                let delivery_workspace_id = client.workspace_id.clone();
                let delivery_fallback_phase = client.fallback_phase;
                let delivery_side_effect_started = client.side_effect_started;
                Some(RouteDelivery {
                    stream,
                    owner_id: delivery_owner_id,
                    job_id: delivery_job_id,
                    run_id: delivery_run_id,
                    workspace_id: delivery_workspace_id,
                    fallback_phase: delivery_fallback_phase,
                    side_effect_started: delivery_side_effect_started,
                    client_error,
                    next_chunk,
                    cancel_on_write_error,
                })
            } else {
                None
            }
        };

        if let Some(mut delivery) = delivery {
            if let Err(err) = write_json_frame(&mut delivery.stream, &envelope) {
                eprintln!("yoetz chrome native local client write failed for {job_id}: {err:#}");
                if client_is_current_owner(clients, &job_id, &delivery.owner_id) {
                    if let Some(cancel) = delivery.cancel_on_write_error {
                        let _ = forward_to_extension(stdout, &cancel);
                    }
                }
                remove_client_if_owner(clients, &job_id, &delivery.owner_id);
            } else {
                if remove_client {
                    let removed_current_owner =
                        remove_client_if_owner(clients, &job_id, &delivery.owner_id).is_some();
                    if removed_current_owner {
                        delivered_terminal_sequence = terminal_sequence;
                    }
                }
                if let Some(error) = delivery.client_error {
                    let _ = write_json_frame(&mut delivery.stream, &error);
                    remove_client = true;
                } else if let Some(chunk) = delivery.next_chunk {
                    if let Err(err) = forward_to_extension(stdout, &chunk) {
                        eprintln!("yoetz chrome native chunk send failed for {job_id}: {err:#}");
                        let error = client_error_envelope_from_parts(
                            &delivery.job_id,
                            delivery.run_id.clone(),
                            delivery.workspace_id.clone(),
                            "forward_to_extension_failed",
                            &format!(
                                "native host could not forward file chunk to extension: {err}"
                            ),
                            delivery.fallback_phase,
                            delivery.side_effect_started,
                        );
                        let _ = write_json_frame(&mut delivery.stream, &error);
                        remove_client = true;
                    }
                }
            }

            if remove_client {
                remove_client_if_owner(clients, &job_id, &delivery.owner_id);
            }
        }

        if let Some(sequence) = delivered_terminal_sequence {
            let identity = terminal_identity.context("terminal delivery identity disappeared")?;
            log_record_failure(record_terminal_delivery_receipt(paths, &identity));
            extension_session.terminal_job_ids.insert(identity);
            acknowledge_terminal(stdout, &envelope, sequence, extension_session)?;
        }
        if is_manual_handoff(&envelope) {
            log_record_failure(record_manual_handoff(paths, &envelope));
        }
        Ok(())
    }

    fn client_identity_matches(client: &ClientJob, envelope: &ProtocolEnvelope) -> bool {
        client.run_id == envelope.run_id && client.workspace_id == envelope.workspace_id
    }

    fn client_is_current_owner(clients: &Clients, job_id: &str, owner_id: &str) -> bool {
        clients
            .lock()
            .unwrap()
            .get(job_id)
            .is_some_and(|client| client.owner_id == owner_id)
    }

    fn remove_client_if_owner(
        clients: &Clients,
        job_id: &str,
        owner_id: &str,
    ) -> Option<ClientJob> {
        let mut clients = clients.lock().unwrap();
        remove_client_if_owner_locked(&mut clients, job_id, owner_id)
    }

    fn remove_client_if_owner_locked(
        clients: &mut HashMap<String, ClientJob>,
        job_id: &str,
        owner_id: &str,
    ) -> Option<ClientJob> {
        if clients
            .get(job_id)
            .is_some_and(|client| client.owner_id == owner_id)
        {
            clients.remove(job_id)
        } else {
            None
        }
    }

    fn terminal_delivery_receipt_path(
        paths: &ExtensionPaths,
        identity: &TerminalDeliveryIdentity,
    ) -> PathBuf {
        let encoded =
            serde_json::to_vec(identity).expect("terminal delivery identity is serializable");
        let mut digest = Sha256::new();
        digest.update(encoded);
        paths
            .state_dir
            .join("terminal-receipts")
            .join(format!("{}.json", hex::encode(digest.finalize())))
    }

    fn terminal_job_matches(
        left: &TerminalDeliveryIdentity,
        right: &TerminalDeliveryIdentity,
    ) -> bool {
        left.job_id == right.job_id
            && left.run_id == right.run_id
            && left.workspace_id == right.workspace_id
    }

    fn terminal_delivery_receipt_exists(
        paths: &ExtensionPaths,
        identity: &TerminalDeliveryIdentity,
    ) -> Result<bool> {
        let path = terminal_delivery_receipt_path(paths, identity);
        match fs::read_to_string(&path) {
            Ok(contents) => {
                let receipt: TerminalDeliveryReceipt = serde_json::from_str(&contents)
                    .with_context(|| {
                        format!("read terminal delivery receipt {}", path.display())
                    })?;
                Ok(receipt.identity == *identity)
            }
            Err(error) if error.kind() == io::ErrorKind::NotFound => Ok(false),
            Err(error) => Err(error)
                .with_context(|| format!("read terminal delivery receipt {}", path.display())),
        }
    }

    fn record_terminal_delivery_receipt(
        paths: &ExtensionPaths,
        identity: &TerminalDeliveryIdentity,
    ) -> Result<()> {
        let path = terminal_delivery_receipt_path(paths, identity);
        let parent = path
            .parent()
            .context("terminal delivery receipt path has no parent directory")?;
        ensure_private_dir(parent)?;
        let receipt = TerminalDeliveryReceipt {
            identity: identity.clone(),
            delivered_at_ms: now_millis(),
        };
        let rendered = serde_json::to_string_pretty(&receipt)? + "\n";
        let temp_path = parent.join(format!(".terminal-receipt-{}.tmp", new_id("write")));
        let result = (|| -> Result<()> {
            let mut file = OpenOptions::new()
                .write(true)
                .create_new(true)
                .mode(0o600)
                .open(&temp_path)
                .with_context(|| {
                    format!(
                        "create terminal delivery receipt staging file {}",
                        temp_path.display()
                    )
                })?;
            file.write_all(rendered.as_bytes())?;
            file.sync_all()?;
            fs::rename(&temp_path, &path).with_context(|| {
                format!("activate terminal delivery receipt {}", path.display())
            })?;
            Ok(())
        })();
        if result.is_err() {
            let _ = fs::remove_file(&temp_path);
        }
        result
    }

    fn terminal_sequence(envelope: &ProtocolEnvelope) -> Result<Option<u64>> {
        if !matches!(
            envelope.kind.as_str(),
            "job_complete" | "job_error" | "job_cancel"
        ) {
            return Ok(None);
        }
        match envelope.payload.get("sequence") {
            Some(sequence) => sequence
                .as_u64()
                .map(Some)
                .context("terminal envelope payload.sequence must be a u64"),
            // Older extensions omitted the sequence. Treat their first terminal
            // delivery as sequence zero so deduplication and ACK remain compatible.
            None => Ok(Some(0)),
        }
    }

    fn acknowledge_terminal(
        stdout: &Arc<Mutex<io::Stdout>>,
        envelope: &ProtocolEnvelope,
        sequence: u64,
        extension_session: &ExtensionSessionState,
    ) -> Result<()> {
        if !extension_session.terminal_ack_capable {
            return Ok(());
        }
        let ack = ProtocolEnvelope::new_with_workspace(
            "terminal_ack",
            envelope.job_id.clone(),
            envelope.run_id.clone(),
            envelope.workspace_id.clone(),
            json!({
                "sequence": sequence,
                "terminal_type": envelope.kind.clone(),
            }),
        );
        forward_to_extension(stdout, &ack)
    }

    /// yz-y5p: the `upload_generation` a restarted `ready_for_file` carries, or 0
    /// when the worker did not restart an upload (the ordinary first-start case).
    pub(super) fn upload_generation_of(envelope: &ProtocolEnvelope) -> u64 {
        envelope
            .payload
            .get("upload_generation")
            .and_then(Value::as_u64)
            .unwrap_or(0)
    }

    pub(super) fn next_bundle_chunk_envelope(
        client: &mut ClientJob,
    ) -> Result<Option<ProtocolEnvelope>> {
        if let JobUpload::Unchecked(payload) = &client.upload {
            let files = validate_local_job_files(payload)?;
            client.upload = JobUpload::Checked(CheckedUpload::new(files)?);
        }
        let JobUpload::Checked(upload) = &client.upload else {
            return Ok(None);
        };
        let Some(payload) = upload.chunk_payload(client.next_chunk, client.upload_generation)?
        else {
            return Ok(None);
        };
        let chunk = ProtocolEnvelope::new_with_workspace(
            "job_file_chunk",
            Some(client.job_id.clone()),
            client.run_id.clone(),
            client.workspace_id.clone(),
            payload,
        );
        client.next_chunk += 1;
        Ok(Some(chunk))
    }

    pub(super) fn prepare_local_message(
        mut envelope: ProtocolEnvelope,
    ) -> Result<(ProtocolEnvelope, JobUpload)> {
        let mut upload = JobUpload::None;
        if envelope.payload.get("bundle_path").is_some() {
            if envelope.kind == "job_start" {
                let files = validate_local_job_files(&envelope.payload)?;
                envelope.payload["file_name"] = json!(files[0].file_name);
                envelope.payload["bundle_size"] =
                    json!(files.iter().map(|file| file.size).sum::<u64>());
                envelope.payload["mime"] = json!(files[0].mime);
                envelope.payload["attachments"] = attachment_manifest(&files, false);
                upload = JobUpload::Checked(CheckedUpload::new(files)?);
            } else if envelope.kind == "reconnect" {
                upload = JobUpload::Unchecked(envelope.payload.clone());
                // Only this host needs the paths.
                let attachments = envelope.payload.get_mut("attachments");
                for entry in attachments
                    .and_then(Value::as_array_mut)
                    .into_iter()
                    .flatten()
                {
                    if let Some(entry) = entry.as_object_mut() {
                        entry.remove("path");
                    }
                }
            }
            if let Some(payload) = envelope.payload.as_object_mut() {
                payload.remove("bundle_path");
            }
        }
        Ok((without_token(envelope), upload))
    }

    /// The job's files in upload order: the `attachments` manifest the CLI
    /// sent, or just `bundle_path` from a CLI that predates it.
    fn validate_local_job_files(payload: &Value) -> Result<Vec<BundleInfo>> {
        let bundle_path = payload
            .get("bundle_path")
            .and_then(Value::as_str)
            .context("local message payload missing bundle_path")?;
        // (path, size the CLI saw). A file whose size changed since then fails
        // here, on job_start and when a reconnected job has to upload again.
        let expected = match payload.get("attachments").and_then(Value::as_array) {
            Some(entries) => entries
                .iter()
                .map(|entry| {
                    let path = entry
                        .get("path")
                        .and_then(Value::as_str)
                        .context("local message attachment missing path")?;
                    Ok((path, entry.get("bytes").and_then(Value::as_u64)))
                })
                .collect::<Result<Vec<_>>>()?,
            None => vec![(
                bundle_path,
                payload.get("bundle_size").and_then(Value::as_u64),
            )],
        };
        let paths = expected.iter().map(|(path, _)| *path).collect::<Vec<_>>();
        let files = validate_upload_files(&paths)?;
        for (file, (_, size)) in files.iter().zip(&expected) {
            if let Some(size) = size.filter(|size| *size != file.size) {
                bail!(
                    "{} changed since the run started: it was {size} bytes and is now {}",
                    file.path.display(),
                    file.size
                );
            }
        }
        Ok(files)
    }

    fn should_send_next_chunk(client: &ClientJob, envelope: &ProtocolEnvelope) -> Result<bool> {
        if envelope.kind == "job_progress" {
            if envelope.payload.get("phase").and_then(Value::as_str) == Some("ready_for_file") {
                return Ok(client.next_chunk == 0);
            }
            return Ok(false);
        }
        if envelope.kind == "job_file_chunk_ack" {
            // yz-y5p: a nack for a chunk from the stream an upload restart
            // abandoned. It carries the sequence of the ABANDONED stream, which
            // is unrelated to where the restarted stream has got to, so it must
            // be ignored before the sequence arithmetic below — that arithmetic
            // would read it as an ack running ahead of the restarted stream and
            // bail, killing in the client the job the worker just saved.
            if envelope
                .payload
                .get("stale")
                .and_then(Value::as_bool)
                .unwrap_or(false)
            {
                return Ok(false);
            }
            if envelope
                .payload
                .get("complete")
                .and_then(Value::as_bool)
                .unwrap_or(false)
            {
                return Ok(false);
            }
            // yz-91o review finding: the stale FLAG is not the only marker of an
            // abandoned-epoch ack. A normal (stale-flag-free) ack echoes the
            // generation the worker validated under, and a rewind (newer-epoch
            // adoption, next_chunk -> 0) can leave an in-flight ack from the old
            // epoch behind it on the socket. Without a generation guard that ack
            // hits the "arrived before any bundle chunk" bail below and tears
            // down the client connection for exactly the recovery the epoch
            // machinery exists to enable. An ack from a generation OLDER than
            // the client holds is stale news regardless of the flag: ignore it.
            if let Some(ack_generation) = envelope
                .payload
                .get("upload_generation")
                .and_then(Value::as_u64)
            {
                if ack_generation < client.upload_generation {
                    return Ok(false);
                }
            }
            let sequence = envelope
                .payload
                .get("sequence")
                .and_then(Value::as_u64)
                .context("chunk ack missing sequence")?;
            if client.next_chunk == 0 {
                bail!("chunk ack arrived before any bundle chunk was sent");
            }
            let expected = (client.next_chunk - 1) as u64;
            if sequence < expected {
                return Ok(false);
            }
            if sequence > expected {
                bail!("chunk ack sequence {sequence} is ahead of expected {expected}");
            }
            return Ok(true);
        }
        Ok(false)
    }

    /// yz-91o upload-replay contract (supersedes the yz-y5p "restored is THE
    /// signal" contract, which is deleted rather than amended per review: a
    /// stale contract comment that reads as considered is worse than none).
    ///
    /// The EPOCH is the replay trigger: a `ready_for_file` carrying an
    /// `upload_generation` NEWER than the generation the client holds replaces
    /// the stream and restarts from chunk 0. An OLDER epoch is ignored (a late
    /// duplicate of an announcement already acted on). The SAME epoch repeated
    /// is a no-op — it can neither rewind a sending stream nor start a
    /// concurrent second sender. `restored`/`upload_restarted` are
    /// informational, for the operator and the logs, and do NOT drive the
    /// client. A `ready_for_file` with NO epoch does not replay: the client
    /// has no authority to act on unversioned readiness, and silence there is
    /// deliberate — a silent restart would resend bytes the worker never
    /// asked for. All readiness the current worker emits carries the epoch
    /// (first start = 0, restore/reconnect = fresh bump).
    /// yz-91o: epoch handling is idempotent. A replay whose generation is not
    /// NEWER than the one the client already holds is stale news - an old epoch
    /// can only come from a late duplicate of an announcement the client
    /// already acted on, and adopting it (or rewinding next_chunk for it)
    /// would desync the stream it is currently sending. Extracted verbatim
    /// from the router so the yz-91o epoch tests execute THIS transition, not
    /// a test-local copy (review finding 3, round 2): a production-only
    /// mutation of this block is what the tests must catch.
    pub(super) fn apply_upload_replay_if_newer(
        client: &mut ClientJob,
        envelope: &ProtocolEnvelope,
        job_id: &str,
    ) {
        if should_replay_upload_from_start(envelope) {
            let generation = upload_generation_of(envelope);
            if generation > client.upload_generation {
                client.next_chunk = 0;
                // Adopt the worker's generation so the restarted stream is
                // distinguishable from the one it abandoned.
                client.upload_generation = generation;
            } else {
                eprintln!(
                    "yoetz chrome native ignored stale upload replay for job {job_id}: generation {generation} is not newer than {}",
                    client.upload_generation
                );
            }
        }
    }

    /// yz-91o (claude's design B5): the EPOCH is the replay trigger, not the
    /// restored marker. Any ready_for_file carrying an upload_generation NEWER
    /// than the client holds replaces the stream; the marker fields
    /// (restored/upload_restarted) are informational. This supersedes the
    /// earlier "restored is THE signal" contract, which made the client
    /// depend on WHICH recovery path emitted readiness rather than on the
    /// authoritative state. Compatibility: a v0.5.77 worker announces epochs
    /// only on restored readiness, so the epoch trigger covers it; a fresh
    /// first-start announcement carries generation 0, which never beats the
    /// client's held epoch (also 0), so first start is not a replay — the
    /// stream is simply not started yet.
    pub(super) fn should_replay_upload_from_start(envelope: &ProtocolEnvelope) -> bool {
        envelope.kind == "job_progress"
            && envelope
                .payload
                .get("phase")
                .and_then(Value::as_str)
                .is_some_and(|phase| phase == "ready_for_file")
            && envelope.payload.get("upload_generation").is_some()
    }

    fn worker_cancel(client: &ClientJob, reason: &str) -> ProtocolEnvelope {
        ProtocolEnvelope::new_with_workspace(
            "job_cancel",
            Some(client.job_id.clone()),
            client.run_id.clone(),
            client.workspace_id.clone(),
            json!({"reason": reason}),
        )
    }

    fn is_manual_handoff(envelope: &ProtocolEnvelope) -> bool {
        envelope
            .payload
            .get("phase")
            .and_then(Value::as_str)
            .is_some_and(|phase| phase == "manual_handoff")
            || envelope
                .payload
                .get("code")
                .and_then(Value::as_str)
                .is_some_and(|code| code == "manual_handoff")
    }

    fn update_client_effect_state(client: &mut ClientJob, envelope: &ProtocolEnvelope) {
        if envelope.kind != "job_progress" {
            return;
        }
        match envelope.payload.get("phase").and_then(Value::as_str) {
            Some("tab_opened" | "tab_grouped" | "ready_for_file" | "file_uploaded") => {
                client.side_effect_started = true;
                client.fallback_phase = Some("upload");
            }
            Some("model_selection") => {
                client.side_effect_started = true;
                client.fallback_phase = Some("model_selection");
            }
            Some("prompt_sent") => {
                client.side_effect_started = true;
                client.fallback_phase = Some("send");
            }
            Some("manual_handoff") => {
                client.side_effect_started = true;
                client.fallback_phase.get_or_insert("upload");
            }
            _ => {}
        }
    }

    fn notify_clients_transport_lost(clients: &Clients) {
        let drained: Vec<ClientJob> = clients
            .lock()
            .unwrap()
            .drain()
            .map(|(_, client)| client)
            .collect();
        for client in drained {
            // Closing the local stream is a recoverable transport signal. A
            // synthetic job_error would make the CLI stop before it can send
            // the authenticated reconnect for the still-running extension job.
            let _ = client.stream.shutdown(std::net::Shutdown::Both);
        }
    }

    fn client_error_envelope(client: &ClientJob, code: &str, message: &str) -> ProtocolEnvelope {
        client_error_envelope_from_parts(
            &client.job_id,
            client.run_id.clone(),
            client.workspace_id.clone(),
            code,
            message,
            client.fallback_phase,
            client.side_effect_started,
        )
    }

    fn client_error_envelope_from_parts(
        job_id: &str,
        run_id: Option<String>,
        workspace_id: Option<String>,
        code: &str,
        message: &str,
        fallback_phase: Option<&'static str>,
        side_effect_started: bool,
    ) -> ProtocolEnvelope {
        ProtocolEnvelope::new_with_workspace(
            "job_error",
            Some(job_id.to_string()),
            run_id,
            workspace_id,
            json!({
                "code": code,
                "message": message,
                "phase": fallback_phase.unwrap_or("upload"),
                "side_effect_started": side_effect_started,
            }),
        )
    }

    /// The status files are only for diagnosis and routing. A failed one must
    /// not end the host, because that drops every live job.
    fn log_record_failure(result: Result<()>) {
        if let Err(err) = result {
            eprintln!("yoetz chrome native could not update its records: {err:#}");
        }
    }

    fn record_manual_handoff(paths: &ExtensionPaths, envelope: &ProtocolEnvelope) -> Result<()> {
        merge_status_file(
            &paths.status_path,
            json!({
                "last_manual_handoff": {
                    "job_id": envelope.job_id,
                    "run_id": envelope.run_id,
                    "state": envelope.payload.get("state").cloned().unwrap_or(Value::Null),
                    "message": envelope.payload.get("message").cloned().unwrap_or(Value::Null),
                    "seen_at_ms": now_millis(),
                }
            }),
        )
    }

    fn record_unrouted_extension_message(
        paths: &ExtensionPaths,
        envelope: &ProtocolEnvelope,
    ) -> Result<()> {
        match envelope.kind.as_str() {
            "hello" => merge_status_file(
                &paths.status_path,
                json!({
                    "extension": {
                        "extension_id": envelope.payload.get("extension_id").cloned().unwrap_or(Value::Null),
                        "extension_version": envelope.payload.get("extension_version").cloned().unwrap_or(Value::Null),
                        "protocol_version": envelope.payload.get("protocol_version").cloned().unwrap_or(Value::Null),
                        "extension_instance_id": envelope.payload.get("extension_instance_id").cloned().unwrap_or(Value::Null),
                        "profile_email": envelope.payload.get("profile_email").cloned().unwrap_or(Value::Null),
                        "profile_id": envelope.payload.get("profile_id").cloned().unwrap_or(Value::Null),
                        "recipes": envelope.payload.get("recipes").cloned().unwrap_or_else(|| json!(default_extension_recipes())),
                        "capabilities": envelope.payload.get("capabilities").cloned().unwrap_or_else(|| json!([])),
                        "seen_at_ms": now_millis(),
                    },
                    "cooldown_until_ms": envelope.payload.get("cooldown_until_ms").cloned().unwrap_or_else(|| json!({})),
                    "version_mismatch": Value::Null,
                    "last_manual_handoff": Value::Null,
                }),
            ),
            "heartbeat" => merge_status_file(
                &paths.status_path,
                json!({
                    "last_heartbeat_ms": now_millis(),
                    "cooldown_until_ms": envelope.payload.get("cooldown_until_ms").cloned().unwrap_or_else(|| json!({})),
                }),
            ),
            _ => Ok(()),
        }
    }

    fn record_instance_activity(
        runtime: &mut NativeHostRuntime,
        envelope: &ProtocolEnvelope,
    ) -> Result<()> {
        match envelope.kind.as_str() {
            "hello" => write_instance_status(
                runtime,
                json!({
                    "extension_instance_id": envelope.payload.get("extension_instance_id").cloned().unwrap_or(Value::Null),
                    "extension_version": envelope.payload.get("extension_version").cloned().unwrap_or(Value::Null),
                    "profile_email": envelope.payload.get("profile_email").cloned().unwrap_or(Value::Null),
                    "profile_id": envelope.payload.get("profile_id").cloned().unwrap_or(Value::Null),
                    "recipes": envelope.payload.get("recipes").cloned().unwrap_or_else(|| json!(default_extension_recipes())),
                    "capabilities": envelope.payload.get("capabilities").cloned().unwrap_or_else(|| json!([])),
                    "protocol_version": envelope.payload.get("protocol_version").cloned().unwrap_or(json!(PROTOCOL_VERSION)),
                    "cooldown_until_ms": envelope.payload.get("cooldown_until_ms").cloned().unwrap_or_else(|| json!({})),
                }),
            ),
            "heartbeat" => write_instance_status(
                runtime,
                json!({
                    "cooldown_until_ms": envelope.payload.get("cooldown_until_ms").cloned().unwrap_or_else(|| json!({})),
                }),
            ),
            _ => Ok(()),
        }
    }

    fn write_instance_status(runtime: &mut NativeHostRuntime, patch: Value) -> Result<()> {
        for (key, value) in patch.as_object().into_iter().flatten() {
            runtime.instance_record[key] = value.clone();
        }
        runtime.instance_record["last_seen_ms"] = json!(now_millis());
        let parent = runtime
            .instance_path
            .parent()
            .context("native host instance path has no parent directory")?;
        ensure_private_dir(parent)?;
        let rendered = serde_json::to_string_pretty(&runtime.instance_record)? + "\n";
        let temp_path = parent.join(format!(
            ".{}.tmp-{}",
            runtime.native_instance_id,
            new_id("instance-status")
        ));
        let write_result = (|| -> Result<()> {
            let mut temp_file = OpenOptions::new()
                .write(true)
                .create_new(true)
                .mode(0o600)
                .open(&temp_path)
                .with_context(|| {
                    format!(
                        "create native host instance staging file {}",
                        temp_path.display()
                    )
                })?;
            temp_file.write_all(rendered.as_bytes()).with_context(|| {
                format!(
                    "write native host instance staging file {}",
                    temp_path.display()
                )
            })?;
            temp_file.sync_all().with_context(|| {
                format!(
                    "sync native host instance staging file {}",
                    temp_path.display()
                )
            })?;
            fs::rename(&temp_path, &runtime.instance_path).with_context(|| {
                format!(
                    "activate native host instance {}",
                    runtime.instance_path.display()
                )
            })?;
            Ok(())
        })();
        if write_result.is_err() {
            let _ = fs::remove_file(&temp_path);
        }
        write_result
    }

    fn record_protocol_mismatch(
        paths: &ExtensionPaths,
        envelope: &ProtocolEnvelope,
        err: &anyhow::Error,
    ) -> Result<()> {
        merge_status_file(
            &paths.status_path,
            json!({
                "version_mismatch": err.to_string(),
                "last_bad_protocol": {
                    "protocol_version": envelope.protocol_version,
                    "transport": envelope.transport,
                    "type": envelope.kind,
                    "seen_at_ms": now_millis(),
                }
            }),
        )
    }

    fn without_token(mut envelope: ProtocolEnvelope) -> ProtocolEnvelope {
        envelope.capability_token = None;
        envelope
    }

    fn forward_to_extension(
        stdout: &Arc<Mutex<io::Stdout>>,
        envelope: &ProtocolEnvelope,
    ) -> Result<()> {
        let bytes = serde_json::to_vec(envelope)?;
        let mut stdout = stdout.lock().unwrap();
        write_frame_with_limit(&mut *stdout, &bytes, MAX_CHROME_NATIVE_HOST_MESSAGE_BYTES)
    }

    fn is_timeout_error(err: &anyhow::Error) -> bool {
        matches!(
            err.downcast_ref::<io::Error>().map(io::Error::kind),
            Some(io::ErrorKind::WouldBlock | io::ErrorKind::TimedOut)
        )
    }

    fn is_disconnect_error(err: &anyhow::Error) -> bool {
        matches!(
            err.downcast_ref::<io::Error>().map(io::Error::kind),
            Some(
                io::ErrorKind::UnexpectedEof
                    | io::ErrorKind::BrokenPipe
                    | io::ErrorKind::ConnectionAborted
                    | io::ErrorKind::ConnectionReset
            )
        )
    }

    fn is_recoverable_input_error(err: &anyhow::Error) -> bool {
        err.downcast_ref::<serde_json::Error>().is_some()
            || err.downcast_ref::<FrameTooLargeError>().is_some()
    }

    fn now_millis() -> u128 {
        SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap_or_default()
            .as_millis()
    }

    #[cfg(test)]
    mod tests {

        /// yz-y5p: a minimal ClientJob for the chunk-ack predicate tests. Only
        /// next_chunk matters here; ClientJob owns a stream, so use a socketpair.
        fn y5p_client(job_id: &str, next_chunk: usize) -> super::ClientJob {
            let (stream, peer) = std::os::unix::net::UnixStream::pair().unwrap();
            std::mem::forget(peer);
            super::ClientJob {
                stream,
                owner_id: format!("owner_{job_id}"),
                job_id: job_id.to_string(),
                run_id: Some(format!("run_{job_id}")),
                workspace_id: None,
                upload: JobUpload::None,
                next_chunk,
                upload_generation: 1,
                side_effect_started: false,
                fallback_phase: None,
                cancel_on_disconnect: false,
            }
        }

        #[test]
        fn y5p_stale_chunk_nack_is_ignored_instead_of_bailing_the_client() {
            // The worker nacks a late chunk from the abandoned stream. Its
            // sequence belongs to THAT stream, so without the `stale` check the
            // arithmetic reads it as an ack ahead of the restarted stream and
            // bails - killing in the client the job the worker just rescued.
            let mut client = native_host_unix::test_client("job_stale", 1);
            let nack = super::super::ProtocolEnvelope::new(
                "job_file_chunk_ack",
                Some("job_stale".to_string()),
                Some("run_job_stale".to_string()),
                serde_json::json!({
                    "stale": true,
                    "complete": false,
                    "sequence": 3,
                    "upload_generation": 1,
                    "chunk_upload_generation": 0,
                }),
            );
            assert!(
                !super::should_send_next_chunk(&client, &nack).unwrap(),
                "a stale nack must be ignored, not drive the stream"
            );

            client.next_chunk = 0;
            assert!(
                !super::should_send_next_chunk(&client, &nack).unwrap(),
                "a stale nack at next_chunk 0 must be ignored, not bail"
            );
        }

        #[test]
        fn y5p_non_stale_ack_ahead_of_the_stream_still_bails() {
            // Guard: ignoring stale nacks must not soften the real protocol check
            // that an ack cannot run ahead of what the client actually sent.
            let client = y5p_client("job_ahead", 1);
            let ahead = super::super::ProtocolEnvelope::new(
                "job_file_chunk_ack",
                Some("job_ahead".to_string()),
                Some("run_job_ahead".to_string()),
                serde_json::json!({ "complete": false, "sequence": 3 }),
            );
            let error = super::should_send_next_chunk(&client, &ahead)
                .expect_err("an ack ahead of the stream must still fail");
            assert!(
                error.to_string().contains("ahead of expected"),
                "unexpected error: {error}"
            );
        }

        #[test]
        fn yz91o_old_epoch_ack_after_rewind_is_ignored_not_fatal() {
            // A normal (stale-flag-free) ack for a chunk of an OLD generation
            // arriving after the client adopted a newer epoch rewinds
            // next_chunk to 0; without the generation guard it bails
            // "arrived before any bundle chunk was sent" and tears down the
            // client for exactly the recovery the epoch machinery enables.
            let mut client = native_host_unix::test_client("job_old_ack", 0);
            client.upload_generation = 2; // adopted the newer epoch, rewound to 0
            let old_ack = super::super::ProtocolEnvelope::new(
                "job_file_chunk_ack",
                Some("job_old_ack".to_string()),
                Some("run_job_old_ack".to_string()),
                serde_json::json!({
                    "stale": false,
                    "complete": false,
                    "sequence": 0,
                    "upload_generation": 1,
                }),
            );
            assert!(
                !super::should_send_next_chunk(&client, &old_ack).unwrap(),
                "an old-epoch ack after a rewind must be ignored, not bail"
            );
            // A same-epoch ack still drives the stream: the guard is bounded.
            client.next_chunk = 1;
            let same_epoch_ack = super::super::ProtocolEnvelope::new(
                "job_file_chunk_ack",
                Some("job_old_ack".to_string()),
                Some("run_job_old_ack".to_string()),
                serde_json::json!({
                    "stale": false,
                    "complete": false,
                    "sequence": 0,
                    "upload_generation": 2,
                }),
            );
            assert!(
                super::should_send_next_chunk(&client, &same_epoch_ack).unwrap(),
                "a same-epoch ack must still be processed"
            );
        }
        use super::*;

        #[test]
        fn invalid_local_bundle_returns_structured_job_error() {
            let (server, mut client) = UnixStream::pair().unwrap();
            let clients: Clients = Arc::new(Mutex::new(HashMap::new()));
            let handler_clients = Arc::clone(&clients);
            let token = "test-token".to_string();
            let handler_token = token.clone();
            let handler = thread::spawn(move || {
                handle_client(
                    server,
                    &handler_token,
                    Arc::new(Mutex::new(io::stdout())),
                    handler_clients,
                )
            });
            let start = ProtocolEnvelope::new(
                "job_start",
                Some("job_invalid_bundle".to_string()),
                Some("run_invalid_bundle".to_string()),
                json!({
                    "bundle_path": "/definitely/missing/yoetz-bundle.md",
                    "bundle_size": 42,
                }),
            )
            .with_token(token);

            write_json_frame(&mut client, &start).unwrap();
            let error = read_json_frame(&mut client).unwrap();

            assert_eq!(error.kind, "job_error");
            assert_eq!(error.job_id.as_deref(), Some("job_invalid_bundle"));
            assert_eq!(error.run_id.as_deref(), Some("run_invalid_bundle"));
            assert_eq!(error.payload["code"], "bundle_validation_failed");
            assert_eq!(error.payload["phase"], "upload");
            assert_eq!(error.payload["side_effect_started"], false);
            assert!(error.payload["message"]
                .as_str()
                .unwrap()
                .contains("/definitely/missing/yoetz-bundle.md"));
            assert!(handler.join().unwrap().is_ok());
            assert!(clients.lock().unwrap().is_empty());
        }

        #[test]
        fn duplicate_local_job_is_rejected_without_replacing_active_client() {
            let token = "test-token";
            let (active_stream, active_peer) = UnixStream::pair().unwrap();
            let clients: Clients = Arc::new(Mutex::new(HashMap::new()));
            clients.lock().unwrap().insert(
                "job_duplicate".to_string(),
                ClientJob {
                    stream: active_stream,
                    owner_id: "owner_active".to_string(),
                    job_id: "job_duplicate".to_string(),
                    run_id: Some("run_active".to_string()),
                    workspace_id: None,
                    upload: JobUpload::None,
                    next_chunk: 0,
                    upload_generation: 0,
                    side_effect_started: true,
                    fallback_phase: Some("wait_response"),
                    cancel_on_disconnect: true,
                },
            );
            let (server, mut client) = UnixStream::pair().unwrap();
            let handler_clients = Arc::clone(&clients);
            let handler = thread::spawn(move || {
                handle_client(
                    server,
                    token,
                    Arc::new(Mutex::new(io::stdout())),
                    handler_clients,
                )
            });
            let start = ProtocolEnvelope::new(
                "job_start",
                Some("job_duplicate".to_string()),
                Some("run_duplicate".to_string()),
                json!({}),
            )
            .with_token(token.to_string());

            write_json_frame(&mut client, &start).unwrap();
            let error = read_json_frame(&mut client).unwrap();

            assert_eq!(error.kind, "job_error");
            assert_eq!(error.job_id.as_deref(), Some("job_duplicate"));
            assert_eq!(error.payload["code"], "duplicate_job");
            assert_eq!(error.payload["phase"], "profile");
            assert_eq!(error.payload["side_effect_started"], false);
            handler.join().unwrap().unwrap();
            assert_eq!(
                clients
                    .lock()
                    .unwrap()
                    .get("job_duplicate")
                    .unwrap()
                    .run_id
                    .as_deref(),
                Some("run_active")
            );
            drop(active_peer);
        }

        #[test]
        fn model_selection_progress_preserves_the_diagnostic_phase() {
            let (stream, _peer) = UnixStream::pair().unwrap();
            let mut client = ClientJob {
                stream,
                owner_id: "owner_model".to_string(),
                job_id: "job_model".to_string(),
                run_id: Some("run_model".to_string()),
                workspace_id: None,
                upload: JobUpload::None,
                next_chunk: 0,
                upload_generation: 0,
                side_effect_started: false,
                fallback_phase: None,
                cancel_on_disconnect: true,
            };
            let envelope = ProtocolEnvelope::new(
                "job_progress",
                Some("job_model".to_string()),
                Some("run_model".to_string()),
                json!({ "phase": "model_selection" }),
            );

            update_client_effect_state(&mut client, &envelope);

            assert!(client.side_effect_started);
            assert_eq!(client.fallback_phase, Some("model_selection"));
        }

        #[test]
        fn instance_status_write_is_atomic_and_repairs_a_damaged_record() {
            use tempfile::TempDir;

            let dir = TempDir::new().unwrap();
            let instances_dir = dir.path().join("instances");
            let instance_path = instances_dir.join("native_test.json");
            let mut runtime = NativeHostRuntime::new(
                "native_test".to_string(),
                dir.path().join("native.sock"),
                dir.path().join("base.sock"),
                instance_path.clone(),
            );

            write_instance_status(&mut runtime, json!({"extension_version": "1.2.3"})).unwrap();
            let instance: ExtensionInstanceStatus =
                serde_json::from_str(&fs::read_to_string(&instance_path).unwrap()).unwrap();
            assert_eq!(instance.native_instance_id, "native_test");
            assert_eq!(
                fs::read_dir(&instances_dir)
                    .unwrap()
                    .map(|entry| entry.unwrap().file_name())
                    .collect::<Vec<_>>(),
                vec![std::ffi::OsString::from("native_test.json")]
            );

            fs::write(&instance_path, "{").unwrap();
            write_instance_status(&mut runtime, json!({})).unwrap();
            let repaired: ExtensionInstanceStatus =
                serde_json::from_str(&fs::read_to_string(&instance_path).unwrap()).unwrap();
            assert_eq!(repaired.extension_version.as_deref(), Some("1.2.3"));
        }

        #[test]
        fn terminal_local_client_write_failure_can_retry_after_reconnect() {
            use tempfile::TempDir;

            let dir = TempDir::new().unwrap();
            let instances_dir = dir.path().join("instances");
            fs::create_dir_all(&instances_dir).unwrap();
            let paths = ExtensionPaths {
                state_dir: dir.path().to_path_buf(),
                instances_dir,
                manifest_path: dir.path().join("manifest.json"),
                wrapper_path: dir.path().join("wrapper"),
                socket_path: dir.path().join("native.sock"),
                token_path: dir.path().join("token"),
                status_path: dir.path().join("status.json"),
            };
            let mut runtime = NativeHostRuntime::new(
                "native_test".to_string(),
                paths.socket_path.clone(),
                paths.socket_path.clone(),
                paths.instances_dir.join("native_test.json"),
            );
            let clients: Clients = Arc::new(Mutex::new(HashMap::new()));
            let stdout = Arc::new(Mutex::new(io::stdout()));
            let mut extension_session = ExtensionSessionState::default();
            let terminal = ProtocolEnvelope::new_with_workspace(
                "job_complete",
                Some("job_reconnect".to_string()),
                Some("run_reconnect".to_string()),
                None,
                json!({
                    "sequence": 0,
                    "is_final": true,
                    "response": "answer"
                }),
            );

            let (failed_stream, failed_peer) = UnixStream::pair().unwrap();
            failed_peer.shutdown(std::net::Shutdown::Both).unwrap();
            drop(failed_peer);
            clients.lock().unwrap().insert(
                "job_reconnect".to_string(),
                ClientJob {
                    stream: failed_stream,
                    owner_id: "owner_failed".to_string(),
                    job_id: "job_reconnect".to_string(),
                    run_id: Some("run_reconnect".to_string()),
                    workspace_id: None,
                    upload: JobUpload::None,
                    next_chunk: 0,
                    upload_generation: 0,
                    side_effect_started: true,
                    fallback_phase: Some("wait_response"),
                    cancel_on_disconnect: false,
                },
            );

            route_extension_message(
                terminal.clone(),
                &clients,
                &stdout,
                &paths,
                &mut runtime,
                &mut extension_session,
            )
            .unwrap();
            assert!(!extension_session
                .terminal_job_ids
                .iter()
                .any(|identity| identity.job_id == "job_reconnect"));
            assert!(clients.lock().unwrap().is_empty());

            let (retry_stream, mut retry_peer) = UnixStream::pair().unwrap();
            retry_peer
                .set_read_timeout(Some(Duration::from_secs(1)))
                .unwrap();
            clients.lock().unwrap().insert(
                "job_reconnect".to_string(),
                ClientJob {
                    stream: retry_stream,
                    owner_id: "owner_retry".to_string(),
                    job_id: "job_reconnect".to_string(),
                    run_id: Some("run_reconnect".to_string()),
                    workspace_id: None,
                    upload: JobUpload::None,
                    next_chunk: 0,
                    upload_generation: 0,
                    side_effect_started: true,
                    fallback_phase: Some("wait_response"),
                    cancel_on_disconnect: false,
                },
            );

            route_extension_message(
                terminal,
                &clients,
                &stdout,
                &paths,
                &mut runtime,
                &mut extension_session,
            )
            .unwrap();
            let delivered = read_json_frame(&mut retry_peer).unwrap();
            assert_eq!(delivered.kind, "job_complete");
            assert_eq!(delivered.payload["sequence"], 0);
            assert!(extension_session
                .terminal_job_ids
                .iter()
                .any(|identity| identity.job_id == "job_reconnect"));
        }

        #[test]
        fn native_transport_loss_closes_local_stream_without_synthetic_terminal_error() {
            let (server, mut peer) = UnixStream::pair().unwrap();
            peer.set_read_timeout(Some(Duration::from_secs(1))).unwrap();
            let clients: Clients = Arc::new(Mutex::new(HashMap::new()));
            clients.lock().unwrap().insert(
                "job_transport_loss".to_string(),
                ClientJob {
                    stream: server,
                    owner_id: "owner_transport_loss".to_string(),
                    job_id: "job_transport_loss".to_string(),
                    run_id: Some("run_transport_loss".to_string()),
                    workspace_id: None,
                    upload: JobUpload::None,
                    next_chunk: 0,
                    upload_generation: 0,
                    side_effect_started: true,
                    fallback_phase: Some("wait_response"),
                    cancel_on_disconnect: true,
                },
            );

            notify_clients_transport_lost(&clients);

            let error = read_json_frame(&mut peer).unwrap_err();
            assert!(is_disconnect_error(&error));
            assert!(clients.lock().unwrap().is_empty());
        }

        #[test]
        fn terminal_delivery_receipts_bind_job_run_type_and_sequence() {
            use tempfile::TempDir;

            let dir = TempDir::new().unwrap();
            let paths = ExtensionPaths {
                state_dir: dir.path().to_path_buf(),
                instances_dir: dir.path().join(INSTANCES_DIRNAME),
                manifest_path: dir.path().join("manifest.json"),
                wrapper_path: dir.path().join("wrapper"),
                socket_path: dir.path().join("native.sock"),
                token_path: dir.path().join("token"),
                status_path: dir.path().join("status.json"),
            };
            let identity = TerminalDeliveryIdentity {
                job_id: "job_receipt".to_string(),
                run_id: Some("run_receipt".to_string()),
                workspace_id: None,
                terminal_type: "job_complete".to_string(),
                sequence: 7,
            };
            record_terminal_delivery_receipt(&paths, &identity).unwrap();
            assert!(terminal_delivery_receipt_exists(&paths, &identity).unwrap());
            assert!(!terminal_delivery_receipt_exists(
                &paths,
                &TerminalDeliveryIdentity {
                    sequence: 8,
                    ..identity.clone()
                }
            )
            .unwrap());
            assert!(!terminal_delivery_receipt_exists(
                &paths,
                &TerminalDeliveryIdentity {
                    workspace_id: Some("workspace_other".to_string()),
                    ..identity.clone()
                }
            )
            .unwrap());
            assert!(!terminal_delivery_receipt_exists(
                &paths,
                &TerminalDeliveryIdentity {
                    run_id: Some("run_other".to_string()),
                    ..identity
                }
            )
            .unwrap());
        }

        #[test]
        fn superseded_connection_cannot_remove_the_current_route() {
            let (old_stream, _old_peer) = UnixStream::pair().unwrap();
            let clients: Clients = Arc::new(Mutex::new(HashMap::new()));
            clients.lock().unwrap().insert(
                "job_owner".to_string(),
                ClientJob {
                    stream: old_stream,
                    owner_id: "owner_new".to_string(),
                    job_id: "job_owner".to_string(),
                    run_id: Some("run_owner".to_string()),
                    workspace_id: None,
                    upload: JobUpload::None,
                    next_chunk: 0,
                    upload_generation: 0,
                    side_effect_started: false,
                    fallback_phase: None,
                    cancel_on_disconnect: true,
                },
            );

            assert!(remove_client_if_owner(&clients, "job_owner", "owner_old").is_none());
            assert!(client_is_current_owner(&clients, "job_owner", "owner_new"));
            assert!(remove_client_if_owner(&clients, "job_owner", "owner_new").is_some());
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serial_test::serial;
    use tempfile::TempDir;

    struct EnvGuard {
        key: &'static str,
        old: Option<String>,
    }

    impl EnvGuard {
        fn set(key: &'static str, value: &Path) -> Self {
            let old = env::var(key).ok();
            env::set_var(key, value);
            Self { key, old }
        }
    }

    impl Drop for EnvGuard {
        fn drop(&mut self) {
            if let Some(old) = &self.old {
                env::set_var(self.key, old);
            } else {
                env::remove_var(self.key);
            }
        }
    }

    #[test]
    fn job_error_message_surfaces_attachment_trace() {
        let message = job_error_message(&json!({
            "code": "attachment_stalled",
            "message": "Claude attachment stalled before readiness",
            "attachment_trace": {
                "final_chunk_ack_at_ms": 100,
                "hard_timeout_pending_legs": ["matching_thumbnail"]
            }
        }));

        assert!(message.contains("attachment_trace="));
        assert!(message.contains("final_chunk_ack_at_ms"));
        assert!(message.contains("matching_thumbnail"));
    }

    #[test]
    fn job_error_message_marks_an_oversized_attachment_trace() {
        let message = job_error_message(&json!({
            "code": "attachment_stalled",
            "message": "Claude attachment stalled before readiness",
            "attachment_trace": { "diagnostic": "x".repeat(4097) }
        }));

        assert!(message.contains("attachment_trace=<omitted:"));
    }

    #[test]
    fn job_error_message_surfaces_model_selection_failure_reason() {
        let message = job_error_message(&json!({
            "code": "model_selection_failed",
            "message": "Requested ChatGPT model was not selected",
            "phase": "model_selection",
            "failure_reason": "effort_slider_move_failed"
        }));

        assert!(message.contains("failure_reason=effort_slider_move_failed"));
        assert!(message.contains("phase model_selection"));
    }

    #[test]
    fn frame_round_trips_json_envelope() {
        let envelope = ProtocolEnvelope::new(
            "job_progress",
            Some("job_1".to_string()),
            Some("run_1".to_string()),
            json!({"message": "uploading"}),
        );
        let mut buf = Vec::new();
        write_json_frame(&mut buf, &envelope).unwrap();
        assert!(buf.len() > 4);
        let decoded = read_json_frame(&mut &buf[..]).unwrap();
        assert_eq!(decoded.kind, "job_progress");
        assert_eq!(decoded.payload["message"], "uploading");
    }

    #[test]
    fn chatgpt_job_start_payload_carries_conversation_id() {
        let bundle = BundleInfo {
            path: PathBuf::from("/tmp/yoetz-bundle.md"),
            file_name: "yoetz-bundle.md".to_string(),
            size: 42,
            mime: "text/markdown".to_string(),
        };
        let spec = ChatgptRecipeSpec {
            bundle_path: Some(bundle.path.clone()),
            attach_paths: Vec::new(),
            model: crate::chatgpt_recipe::CHATGPT_LATEST_CHAT_PRO_MODEL.to_string(),
            model_strategy: crate::chatgpt_recipe::ChatgptModelStrategy::Select,
            prompt: "continue".to_string(),
            browser_context_id: None,
            profile_email: None,
            extension_instance_id: None,
            extension_profile_id: None,
            conversation_id: Some("conv-123".to_string()),
            run_id: "run-123".to_string(),
            wait_timeout_ms: 10_000,
            wait_interval_ms: 1_000,
            upload_timeout_ms: 2_000,
            send_timeout_ms: 3_000,
            close_tab_on_complete: true,
        };

        let payload = chatgpt_job_start_payload(&spec, std::slice::from_ref(&bundle));

        assert_eq!(payload["conversation_id"], "conv-123");
        assert_eq!(payload["close_tab_on_complete"], true);
    }

    #[test]
    #[cfg(unix)]
    #[serial]
    fn chatgpt_recipe_reconnects_the_public_path_without_resubmitting_job_start() {
        use std::os::unix::net::UnixListener;

        let dir = TempDir::new().unwrap();
        let _state_guard = EnvGuard::set("YOETZ_DIR", dir.path());
        let instances_dir = dir.path().join(INSTANCES_DIRNAME);
        fs::create_dir_all(&instances_dir).unwrap();
        let paths = ExtensionPaths {
            state_dir: dir.path().to_path_buf(),
            instances_dir,
            manifest_path: dir.path().join("manifest.json"),
            wrapper_path: dir.path().join("wrapper"),
            socket_path: dir.path().join("native.sock"),
            token_path: dir.path().join(TOKEN_FILENAME),
            status_path: dir.path().join("status.json"),
        };
        let token = ensure_capability_token(&paths.token_path).unwrap();
        let managed_version = format!("{YOETZ_CLI_VERSION}.1");
        let managed_dir = managed_chatgpt_extension_dir().unwrap();
        fs::create_dir_all(&managed_dir).unwrap();
        fs::write(
            managed_dir.join("manifest.json"),
            format!("{{\"version\":\"{managed_version}\"}}\n"),
        )
        .unwrap();
        let bundle_path = dir.path().join("review.md");
        fs::write(&bundle_path, "review body").unwrap();
        let server_bundle_path = bundle_path.canonicalize().unwrap();
        let old_socket = dir.path().join("old.sock");
        let old_listener = UnixListener::bind(&old_socket).unwrap();
        let new_instance_id = "native_reconnect";
        let new_socket =
            instance_socket_path_for_base(&paths, &paths.socket_path, new_instance_id, true);
        let server_paths = paths.clone();
        let server_token = token.clone();
        let server_managed_version = managed_version.clone();
        let server = thread::spawn(move || {
            let (mut old_client, _) = old_listener.accept().unwrap();
            let start = read_json_frame(&mut old_client).unwrap();
            assert_eq!(start.kind, "job_start");
            assert_eq!(
                start.capability_token.as_deref(),
                Some(server_token.as_str())
            );
            let job_id = start.job_id.clone().unwrap();
            let run_id = start.run_id.clone().unwrap();
            drop(old_client);

            native_host_unix::ensure_socket_parent_path(&server_paths, &new_socket).unwrap();
            let new_listener = UnixListener::bind(&new_socket).unwrap();
            write_instance_fixture(
                &server_paths,
                ExtensionInstanceStatus {
                    native_instance_id: new_instance_id.to_string(),
                    socket_path: new_socket.clone(),
                    pid: process::id(),
                    extension_instance_id: Some("ext_old".to_string()),
                    extension_version: Some(server_managed_version),
                    profile_email: None,
                    profile_id: None,
                    recipes: vec!["chatgpt".to_string()],
                    capabilities: vec![NATIVE_JOB_COMMANDS_CAPABILITY.to_string()],
                    protocol_version: PROTOCOL_VERSION,
                    last_seen_ms: 1,
                    cooldown_until_ms: None,
                },
            );

            loop {
                let (mut client, _) = new_listener.accept().unwrap();
                match read_json_frame(&mut client) {
                    Ok(reconnect) => {
                        assert_eq!(reconnect.kind, "reconnect");
                        assert_eq!(reconnect.job_id.as_deref(), Some(job_id.as_str()));
                        assert_eq!(reconnect.run_id.as_deref(), Some(run_id.as_str()));
                        assert_eq!(
                            reconnect.capability_token.as_deref(),
                            Some(server_token.as_str())
                        );
                        assert_eq!(reconnect.payload["bundle_path"], json!(server_bundle_path));
                        let confirmation = ProtocolEnvelope::new(
                            "reconnect",
                            Some(job_id.clone()),
                            Some(run_id.clone()),
                            json!({
                                "restored_jobs": [job_id.clone()],
                                "restored_runs": [{
                                    "job_id": job_id.clone(),
                                    "run_id": run_id.clone(),
                                    "workspace_id": workspace_id().unwrap()
                                }]
                            }),
                        );
                        write_json_frame(&mut client, &confirmation).unwrap();
                        let complete = ProtocolEnvelope::new(
                            "job_complete",
                            Some(job_id),
                            Some(run_id),
                            json!({
                                "is_final": true,
                                "response": "reconnected answer",
                                "model_strategy": "select",
                                "model_used": "Latest Pro",
                                "model_selection_status": "selected",
                                "final_model_selection": {
                                    "click_bound": true,
                                    "status": "selected",
                                    "requested_model": "gpt-6-pro-chat",
                                    "model_used": "Latest Pro",
                                    "family_status": "verified",
                                    "effort_status": "verified",
                                    "picker_family_status": "verified",
                                    "picker_effort_status": "verified",
                                    "click_bound_closed_pill_text": "Latest Pro",
                                    "click_bound_closed_pill_family_status": "verified",
                                    "click_bound_closed_pill_effort_status": "verified",
                                    "picker_shape": "personal",
                                    "picker_close_verification": {
                                        "picker_surface_closed": true,
                                        "model_trigger_closed": true,
                                        "family_trigger_closed": true,
                                        "closed_pill_pro": true
                                    },
                                    "surface_evidence_seen": true,
                                    "surface_proof_kind": "explicit_chat_work_radios",
                                    "surface_chat_state": {"aria_checked": "true"},
                                    "surface_work_state": {"aria_checked": "false"},
                                    "surface_visible_toggle_count": 2,
                                    "surface_observed_values": ["chatgpt", "work"]
                                }
                            }),
                        );
                        write_json_frame(&mut client, &complete).unwrap();
                        break;
                    }
                    Err(_) => continue,
                }
            }
        });

        let lock_file = OpenOptions::new()
            .create(true)
            .truncate(false)
            .read(true)
            .write(true)
            .open(dir.path().join("recipe.lock"))
            .unwrap();
        let lease = ExtensionRecipeLease {
            _lifecycle_lock: ExtensionLifecycleLock { _file: lock_file },
            paths,
            instance: ExtensionInstanceStatus {
                native_instance_id: "native_old".to_string(),
                socket_path: old_socket,
                pid: process::id(),
                extension_instance_id: Some("ext_old".to_string()),
                extension_version: Some(managed_version),
                profile_email: None,
                profile_id: None,
                recipes: vec!["chatgpt".to_string()],
                capabilities: vec![NATIVE_JOB_COMMANDS_CAPABILITY.to_string()],
                protocol_version: PROTOCOL_VERSION,
                last_seen_ms: 1,
                cooldown_until_ms: None,
            },
            recipe: BuiltinWebRecipe::Chatgpt,
        };
        let spec = ChatgptRecipeSpec {
            bundle_path: Some(bundle_path),
            attach_paths: Vec::new(),
            model: crate::chatgpt_recipe::CHATGPT_LATEST_CHAT_PRO_MODEL.to_string(),
            model_strategy: ChatgptModelStrategy::Select,
            prompt: "review".to_string(),
            browser_context_id: None,
            profile_email: None,
            extension_instance_id: None,
            extension_profile_id: None,
            conversation_id: None,
            run_id: "run_public_reconnect".to_string(),
            wait_timeout_ms: 2_000,
            wait_interval_ms: 50,
            upload_timeout_ms: 2_000,
            send_timeout_ms: 2_000,
            close_tab_on_complete: false,
        };

        let result = run_chatgpt_recipe_with_lease(&spec, OutputFormat::Json, &lease).unwrap();

        server.join().unwrap();
        assert_eq!(result.response, "reconnected answer");
    }

    #[cfg(unix)]
    #[test]
    fn recipe_reads_queued_terminal_after_bridge_closes() {
        let (client, mut bridge) = std::os::unix::net::UnixStream::pair().unwrap();
        let complete = ProtocolEnvelope::new(
            "job_complete",
            Some("job_closed".to_string()),
            Some("run_closed".to_string()),
            json!({"is_final": true}),
        );
        write_json_frame(&mut bridge, &complete).unwrap();
        drop(bridge);

        let mut stream = SocketStream::Unix(client);
        let terminal = read_recipe_frame(&mut stream, Duration::from_secs(1))
            .expect("a complete terminal buffered before close must survive timeout setup");
        assert_eq!(terminal.kind, "job_complete");
        assert_eq!(terminal.job_id, complete.job_id);
        let eof = read_recipe_frame(&mut stream, Duration::from_secs(1)).unwrap_err();
        assert!(is_recipe_disconnect_error(&eof));
    }

    #[test]
    #[cfg(unix)]
    #[serial]
    fn recipe_waits_out_tab_pacing_min_gap_then_restarts_the_job() {
        use std::os::unix::net::UnixListener;

        let dir = TempDir::new().unwrap();
        let _state_guard = EnvGuard::set("YOETZ_DIR", dir.path());
        let instances_dir = dir.path().join(INSTANCES_DIRNAME);
        fs::create_dir_all(&instances_dir).unwrap();
        let paths = ExtensionPaths {
            state_dir: dir.path().to_path_buf(),
            instances_dir,
            manifest_path: dir.path().join("manifest.json"),
            wrapper_path: dir.path().join("wrapper"),
            socket_path: dir.path().join("native.sock"),
            token_path: dir.path().join(TOKEN_FILENAME),
            status_path: dir.path().join("status.json"),
        };
        let socket = dir.path().join("pacing.sock");
        let listener = UnixListener::bind(&socket).unwrap();
        let server = thread::spawn(move || {
            let (mut first, _) = listener.accept().unwrap();
            let start = read_json_frame(&mut first).unwrap();
            let refusal = ProtocolEnvelope::new(
                "job_error",
                start.job_id.clone(),
                start.run_id.clone(),
                json!({
                    "code": "tab_pacing_active",
                    "message": "ChatGPT tab pacing is active (min_gap; 1 active job(s))",
                    "phase": "profile",
                    "side_effect_started": false,
                    "reason": "min_gap",
                    "wait_remaining_ms": 20,
                    "active_jobs": 1
                }),
            );
            write_json_frame(&mut first, &refusal).unwrap();
            let (mut second, _) = listener.accept().unwrap();
            let restart = read_json_frame(&mut second).unwrap();
            assert_eq!(restart.kind, "job_start");
            assert_ne!(restart.job_id, start.job_id);
            let complete = ProtocolEnvelope::new(
                "job_complete",
                restart.job_id.clone(),
                restart.run_id.clone(),
                json!({"is_final": true}),
            );
            write_json_frame(&mut second, &complete).unwrap();
        });
        let lock_file = OpenOptions::new()
            .create(true)
            .truncate(false)
            .read(true)
            .write(true)
            .open(dir.path().join("recipe.lock"))
            .unwrap();
        let lease = ExtensionRecipeLease {
            _lifecycle_lock: ExtensionLifecycleLock { _file: lock_file },
            paths,
            instance: ExtensionInstanceStatus {
                native_instance_id: "native_pacing".to_string(),
                socket_path: socket,
                pid: process::id(),
                extension_instance_id: Some("ext_pacing".to_string()),
                extension_version: None,
                profile_email: None,
                profile_id: None,
                recipes: vec!["chatgpt".to_string()],
                capabilities: vec![NATIVE_JOB_COMMANDS_CAPABILITY.to_string()],
                protocol_version: PROTOCOL_VERSION,
                last_seen_ms: 1,
                cooldown_until_ms: None,
            },
            recipe: BuiltinWebRecipe::Chatgpt,
        };
        let bundle = BundleInfo {
            path: PathBuf::from("bundle.md"),
            file_name: "bundle.md".to_string(),
            size: 1,
            mime: "text/markdown".to_string(),
        };

        let envelope = run_extension_recipe_with_reconnect(
            OutputFormat::Json,
            &lease,
            ExtensionInstanceSelector::default(),
            BuiltinWebRecipe::Chatgpt,
            "run_pacing",
            2_000,
            Duration::from_secs(2),
            std::slice::from_ref(&bundle),
            "token",
            json!({}),
        )
        .unwrap();

        assert_eq!(envelope.kind, "job_complete");
        server.join().unwrap();
    }

    #[cfg(unix)]
    fn connected_recipe_fixture(
        dir: &TempDir,
    ) -> (ExtensionRecipeLease, std::os::unix::net::UnixListener) {
        let instances_dir = dir.path().join(INSTANCES_DIRNAME);
        fs::create_dir_all(&instances_dir).unwrap();
        let paths = ExtensionPaths {
            state_dir: dir.path().to_path_buf(),
            instances_dir,
            manifest_path: dir.path().join("manifest.json"),
            wrapper_path: dir.path().join("wrapper"),
            socket_path: dir.path().join("native.sock"),
            token_path: dir.path().join(TOKEN_FILENAME),
            status_path: dir.path().join("status.json"),
        };
        let managed_version = format!("{YOETZ_CLI_VERSION}.1");
        let managed_dir = managed_chatgpt_extension_dir().unwrap();
        fs::create_dir_all(&managed_dir).unwrap();
        fs::write(
            managed_dir.join("manifest.json"),
            format!("{{\"version\":\"{managed_version}\"}}\n"),
        )
        .unwrap();
        let socket =
            instance_socket_path_for_base(&paths, &paths.socket_path, "native_fixture", true);
        native_host_unix::ensure_socket_parent_path(&paths, &socket).unwrap();
        let listener = std::os::unix::net::UnixListener::bind(&socket).unwrap();
        let instance = ExtensionInstanceStatus {
            native_instance_id: "native_fixture".to_string(),
            socket_path: socket,
            pid: process::id(),
            extension_instance_id: Some("ext_fixture".to_string()),
            extension_version: Some(managed_version),
            profile_email: None,
            profile_id: None,
            recipes: vec!["chatgpt".to_string()],
            capabilities: vec![NATIVE_JOB_COMMANDS_CAPABILITY.to_string()],
            protocol_version: PROTOCOL_VERSION,
            last_seen_ms: 1,
            cooldown_until_ms: None,
        };
        write_instance_fixture(&paths, instance.clone());
        let lock_file = File::create(dir.path().join("recipe.lock")).unwrap();
        let lease = ExtensionRecipeLease {
            _lifecycle_lock: ExtensionLifecycleLock { _file: lock_file },
            paths,
            instance,
            recipe: BuiltinWebRecipe::Chatgpt,
        };
        (lease, listener)
    }

    #[cfg(unix)]
    fn run_fixture_recipe(
        lease: &ExtensionRecipeLease,
        inactivity_cap: Duration,
    ) -> Result<ProtocolEnvelope> {
        let bundle = BundleInfo {
            path: PathBuf::from("bundle.md"),
            file_name: "bundle.md".to_string(),
            size: 1,
            mime: "text/markdown".to_string(),
        };
        run_extension_recipe_with_reconnect(
            OutputFormat::Json,
            lease,
            reconnect_selector_for_instance(&lease.instance),
            BuiltinWebRecipe::Chatgpt,
            "run_fixture",
            60_000,
            inactivity_cap,
            std::slice::from_ref(&bundle),
            "token",
            json!({}),
        )
    }

    #[cfg(unix)]
    fn job_frame(kind: &str, request: &ProtocolEnvelope, payload: Value) -> ProtocolEnvelope {
        ProtocolEnvelope::new_with_workspace(
            kind,
            request.job_id.clone(),
            request.run_id.clone(),
            request.workspace_id.clone(),
            payload,
        )
    }

    #[test]
    #[cfg(unix)]
    #[serial]
    fn recipe_failure_after_prompt_sent_is_terminal() {
        let dir = TempDir::new().unwrap();
        let _state_guard = EnvGuard::set("YOETZ_DIR", dir.path());
        let (lease, listener) = connected_recipe_fixture(&dir);
        let endings = [
            "broken stream",
            "host refusal",
            "host refusal after an unseen send",
        ];
        let server = thread::spawn(move || {
            for ending in endings {
                let (mut client, _) = listener.accept().unwrap();
                let mut start = read_json_frame(&mut client).unwrap();
                if ending == "host refusal after an unseen send" {
                    drop(client);
                    // The instance liveness check connects without a frame.
                    (client, start) = loop {
                        let (mut next, _) = listener.accept().unwrap();
                        if let Ok(reconnect) = read_json_frame(&mut next) {
                            break (next, reconnect);
                        }
                    };
                } else {
                    write_json_frame(
                        &mut client,
                        &job_frame("job_progress", &start, json!({"phase": "prompt_sent"})),
                    )
                    .unwrap();
                }
                // A restarted host has no memory of the send.
                let mut last = job_frame(
                    "job_error",
                    &start,
                    json!({"code": "route_conflict", "side_effect_started": false}),
                );
                if ending == "broken stream" {
                    last.protocol_version += 1;
                }
                write_json_frame(&mut client, &last).unwrap();
            }
        });

        let phases = endings.map(|_| {
            let err = match run_fixture_recipe(&lease, Duration::from_secs(5)) {
                Ok(envelope) => job_error(envelope),
                Err(err) => err,
            };
            crate::web_recipe::terminal_fallback_marker(&err)
        });

        server.join().unwrap();
        assert_eq!(
            phases,
            [Some((BuiltinWebRecipe::Chatgpt, ChatgptTransportPhase::Send)); 3],
            "a failure after the prompt was sent must stop the transport fallback"
        );
    }

    #[test]
    #[cfg(unix)]
    #[serial]
    fn unanswered_reconnect_ends_with_the_reconnect_window() {
        let dir = TempDir::new().unwrap();
        let _state_guard = EnvGuard::set("YOETZ_DIR", dir.path());
        let (lease, listener) = connected_recipe_fixture(&dir);
        let (gave_up, cli_gave_up) = std::sync::mpsc::channel::<()>();
        thread::spawn(move || {
            let (mut client, _) = listener.accept().unwrap();
            read_json_frame(&mut client).unwrap();
            drop(client);
            loop {
                let (mut client, _) = listener.accept().unwrap();
                // The instance liveness check connects without a frame.
                let Ok(reconnect) = read_json_frame(&mut client) else {
                    continue;
                };
                // Answer only long after the window, so a CLI that ignores the
                // window gets a result instead of hanging the test.
                let _ = cli_gave_up.recv_timeout(Duration::from_secs(3));
                let _ = write_json_frame(
                    &mut client,
                    &job_frame("job_complete", &reconnect, json!({"is_final": true})),
                );
                break;
            }
        });

        let result = run_fixture_recipe(&lease, Duration::from_secs(1));

        drop(gave_up);
        let err = result.expect_err("an unanswered reconnect must end with the reconnect window");
        let text = format!("{err:#}");
        assert!(
            text.contains("the original job was not resubmitted"),
            "{text}"
        );
    }

    #[test]
    fn claude_job_start_payload_carries_recipe_model_and_conversation() {
        let bundle = BundleInfo {
            path: PathBuf::from("/tmp/yoetz-bundle.md"),
            file_name: "yoetz-bundle.md".to_string(),
            size: 42,
            mime: "text/markdown".to_string(),
        };
        let conversation_id = "123e4567-e89b-12d3-a456-426614174000";
        let spec = crate::claude_recipe::ClaudeRecipeSpec {
            bundle_path: Some(bundle.path.clone()),
            attach_paths: Vec::new(),
            prompt: "continue".to_string(),
            browser_context_id: None,
            profile_email: None,
            extension_instance_id: Some("ext_claude".to_string()),
            extension_profile_id: None,
            conversation_id: Some(conversation_id.to_string()),
            run_id: "run-claude".to_string(),
            wait_timeout_ms: 10_000,
            wait_interval_ms: 1_000,
            upload_timeout_ms: 2_000,
            attachment_stall_timeout_ms: 420_000,
            send_timeout_ms: 3_000,
            close_tab_on_complete: false,
            warnings: vec!["size warning".to_string()],
        };

        let payload = claude_job_start_payload(&spec, std::slice::from_ref(&bundle));

        assert_eq!(payload["recipe"], "claude");
        assert_eq!(
            payload["model"],
            crate::claude_recipe::CLAUDE_FABLE_MAX_MODEL
        );
        assert_eq!(payload["model_strategy"], "select");
        assert_eq!(payload["conversation_id"], conversation_id);
        assert_eq!(payload["extension_instance_id"], "ext_claude");
        assert_eq!(payload["attachment_stall_timeout_ms"], 420_000);
        assert_eq!(payload["close_tab_on_complete"], false);
    }

    // (d) The Gemini job payload carries the only supported model, "neon-high"
    // (happy path of the native arm).
    #[test]
    fn gemini_job_start_payload_carries_neon_high_model() {
        let bundle = BundleInfo {
            path: PathBuf::from("/tmp/yoetz-bundle.md"),
            file_name: "yoetz-bundle.md".to_string(),
            size: 42,
            mime: "text/markdown".to_string(),
        };
        let spec = crate::gemini_recipe::GeminiRecipeSpec {
            bundle_path: Some(bundle.path.clone()),
            attach_paths: Vec::new(),
            prompt: "continue".to_string(),
            browser_context_id: None,
            profile_email: None,
            extension_instance_id: Some("ext_gemini".to_string()),
            extension_profile_id: None,
            conversation_id: None,
            run_id: "run-gemini".to_string(),
            wait_timeout_ms: 10_000,
            wait_interval_ms: 1_000,
            upload_timeout_ms: 2_000,
            attachment_stall_timeout_ms: 0,
            send_timeout_ms: 3_000,
            close_tab_on_complete: false,
            warnings: Vec::new(),
        };

        let payload = gemini_job_start_payload(&spec, std::slice::from_ref(&bundle));

        assert_eq!(payload["recipe"], "gemini");
        assert_eq!(payload["model"], "neon-high");
        assert_eq!(payload["model"], crate::gemini_recipe::GEMINI_MODEL);
        assert_eq!(payload["model_strategy"], "select");
        assert_eq!(payload["extension_instance_id"], "ext_gemini");
    }

    #[test]
    fn selected_instance_capability_gate_is_recipe_specific_and_legacy_safe() {
        let mut instance = ExtensionInstanceStatus {
            native_instance_id: "native_claude".to_string(),
            socket_path: PathBuf::from("/tmp/claude.sock"),
            pid: 1,
            extension_instance_id: Some("ext_claude".to_string()),
            extension_version: Some("0.5.33".to_string()),
            profile_email: None,
            profile_id: None,
            recipes: vec!["chatgpt".to_string()],
            capabilities: Vec::new(),
            protocol_version: PROTOCOL_VERSION,
            last_seen_ms: 1,
            cooldown_until_ms: None,
        };

        ensure_instance_supports_recipe(&instance, "chatgpt").unwrap();
        let error = ensure_instance_supports_recipe(&instance, "claude").unwrap_err();
        assert!(error
            .to_string()
            .contains("does not advertise recipe `claude`"));
        assert!(error.to_string().contains("before job_start"));

        instance.recipes.push("claude".to_string());
        ensure_instance_supports_recipe(&instance, "claude").unwrap();
    }

    #[test]
    fn selected_instance_requires_the_generic_job_command_capability() {
        let mut instance = ExtensionInstanceStatus {
            native_instance_id: "native_both".to_string(),
            socket_path: PathBuf::from("/tmp/both.sock"),
            pid: 1,
            extension_instance_id: Some("ext_both".to_string()),
            extension_version: Some("0.5.63".to_string()),
            profile_email: None,
            profile_id: None,
            recipes: vec!["chatgpt".to_string(), "claude".to_string()],
            capabilities: vec![NATIVE_JOB_COMMANDS_CAPABILITY.to_string()],
            protocol_version: PROTOCOL_VERSION,
            last_seen_ms: 1,
            cooldown_until_ms: None,
        };

        ensure_instance_supports_capability(&instance, NATIVE_JOB_COMMANDS_CAPABILITY).unwrap();
        instance.capabilities.clear();
        let error = ensure_instance_supports_capability(&instance, NATIVE_JOB_COMMANDS_CAPABILITY)
            .unwrap_err();
        assert!(error.to_string().contains("before job_start"));
    }

    #[test]
    fn attach_needs_the_multi_attach_capability_before_job_start() {
        let mut instance = ExtensionInstanceStatus {
            native_instance_id: "native_old".to_string(),
            socket_path: PathBuf::from("/tmp/old.sock"),
            pid: 1,
            extension_instance_id: Some("ext_old".to_string()),
            extension_version: Some("0.5.92".to_string()),
            profile_email: None,
            profile_id: None,
            recipes: vec!["chatgpt".to_string()],
            capabilities: vec![NATIVE_JOB_COMMANDS_CAPABILITY.to_string()],
            protocol_version: PROTOCOL_VERSION,
            last_seen_ms: 1,
            cooldown_until_ms: None,
        };

        ensure_instance_supports_file_count(&instance, 1).unwrap();
        let error = ensure_instance_supports_file_count(&instance, 2).unwrap_err();
        assert!(error.to_string().contains("multi_attach_v1"));
        assert!(error.to_string().contains("before job_start"));
        assert!(error.to_string().contains("yoetz browser extension update"));
        instance
            .capabilities
            .push(MULTI_ATTACH_CAPABILITY.to_string());
        ensure_instance_supports_file_count(&instance, 2).unwrap();
    }

    #[test]
    fn extension_update_readiness_requires_new_instance_version_and_recipe() {
        let expected_version = format!("{YOETZ_CLI_VERSION}.7");
        let mut instance = ExtensionInstanceStatus {
            native_instance_id: "native_before".to_string(),
            socket_path: PathBuf::from("/tmp/claude.sock"),
            pid: 1,
            extension_instance_id: Some("ext_claude".to_string()),
            extension_version: Some(expected_version.clone()),
            profile_email: None,
            profile_id: None,
            recipes: vec!["chatgpt".to_string(), "claude".to_string()],
            capabilities: Vec::new(),
            protocol_version: PROTOCOL_VERSION,
            last_seen_ms: 1,
            cooldown_until_ms: None,
        };

        assert!(!extension_update_is_active(
            &instance,
            &expected_version,
            "claude",
            "native_before"
        ));

        instance.native_instance_id = "native_after".to_string();
        instance.recipes = vec!["chatgpt".to_string()];
        assert!(!extension_update_is_active(
            &instance,
            &expected_version,
            "claude",
            "native_before"
        ));

        instance.recipes.push("claude".to_string());
        assert!(extension_update_is_active(
            &instance,
            &expected_version,
            "claude",
            "native_before"
        ));

        instance.extension_version = Some("0.0.0".to_string());
        assert!(!extension_update_is_active(
            &instance,
            YOETZ_CLI_VERSION,
            "claude",
            "native_before"
        ));
    }

    #[test]
    fn parse_recipe_result_carries_conversation_fields() {
        let envelope = ProtocolEnvelope::new(
            "job_complete",
            Some("job_1".to_string()),
            Some("run_1".to_string()),
            json!({
                "response": "done",
                "model_used": "Latest Pro",
                "model_selection_status": "selected",
                "model_strategy": "select",
                "final_model_selection": {
                    "status": "selected",
                    "model_used": "Latest Pro",
                    "requested_model": "gpt-6-pro-chat",
                    "family_status": "verified",
                    "effort_status": "verified",
                    "picker_family_status": "verified",
                    "picker_effort_status": "verified",
                    "picker_shape": "personal",
                    "picker_close_verification": {
                        "picker_surface_closed": true,
                        "model_trigger_closed": true,
                        "family_trigger_closed": true,
                        "closed_pill_pro": true
                    },
                    "click_bound": true,
                    "click_bound_closed_pill_text": "Latest Pro",
                    "click_bound_closed_pill_family_status": "verified",
                    "click_bound_closed_pill_effort_status": "verified",
                    "surface_evidence_seen": true,
                    "surface_proof_kind": "explicit_chat_work_radios",
                    "surface_chat_state": {"aria_checked": "true"},
                    "surface_work_state": {"aria_checked": "false"},
                    "surface_visible_toggle_count": 2,
                    "surface_composer_aria": null,
                    "surface_observed_values": ["chatgpt", "work"]
                },
                "warnings": [
                    "kept current",
                    {
                        "code": "artifact_unextracted",
                        "count": 1,
                        "titles": ["Release plan"]
                    }
                ],
                "conversation_id": "conv-123",
                "conversation_url": "https://chatgpt.com/c/conv-123",
                "extraction_method": "copy_scope_dom_fallback",
                "completion_reason": "copy_button",
                "finality_anchor": "dom_only",
                "stable_for_ms": 5000,
                "assistant_turn_count": 2,
                "copy_button_count": 1,
                "model_slug": "gpt-5.6-sol-wm",
                "model_metadata": {
                    "keys": ["model_slug", "reasoning_effort"],
                    "values": {"model_slug": "gpt-5.6-sol-wm", "reasoning_effort": "high"}
                },
            }),
        );

        let result = parse_recipe_result(envelope, BuiltinWebRecipe::Chatgpt).unwrap();

        assert_eq!(result.response, "done");
        assert_eq!(result.model_used.as_deref(), Some("Latest Pro"));
        assert_eq!(
            result.model_selection_status,
            ChatgptModelSelectionStatus::Selected
        );
        assert_eq!(result.warnings, vec!["kept current"]);
        assert_eq!(
            result.warning_details,
            vec![json!({
                "code": "artifact_unextracted",
                "count": 1,
                "titles": ["Release plan"]
            })]
        );
        assert_eq!(result.conversation_id.as_deref(), Some("conv-123"));
        assert_eq!(
            result.conversation_url.as_deref(),
            Some("https://chatgpt.com/c/conv-123")
        );
        assert_eq!(
            result.diagnostics.extraction_method.as_deref(),
            Some("copy_scope_dom_fallback")
        );
        assert_eq!(
            result.diagnostics.completion_reason.as_deref(),
            Some("copy_button")
        );
        assert_eq!(
            result.diagnostics.finality_anchor.as_deref(),
            Some("dom_only")
        );
        assert_eq!(result.diagnostics.stable_for_ms, Some(5000));
        assert_eq!(result.diagnostics.assistant_turn_count, Some(2));
        assert_eq!(result.diagnostics.copy_button_count, Some(1));
        // The backend model_slug is captured for observability and must NOT
        // overwrite the picker-proven model_used label (yz-7p3.2).
        assert_eq!(
            result.diagnostics.model_slug.as_deref(),
            Some("gpt-5.6-sol-wm")
        );
        assert_eq!(result.model_used.as_deref(), Some("Latest Pro"));
        // yz-yri: the backend metadata receipt rides diagnostics, beside model_slug.
        assert_eq!(
            result.diagnostics.model_metadata,
            Some(json!({
                "keys": ["model_slug", "reasoning_effort"],
                "values": {"model_slug": "gpt-5.6-sol-wm", "reasoning_effort": "high"}
            }))
        );
    }

    #[test]
    fn job_complete_parsing_tolerates_absent_tab_reporting_fields() {
        let envelope = ProtocolEnvelope::new(
            "job_complete",
            Some("job_old_extension".to_string()),
            Some("run_old_extension".to_string()),
            json!({
                "response": "done",
                "conversation_id": "conv-old-extension",
                "conversation_url": "https://chatgpt.com/c/conv-old-extension"
            }),
        );

        let result = parse_recipe_result(envelope, BuiltinWebRecipe::Claude).unwrap();

        assert_eq!(result.response, "done");
        assert_eq!(
            result.conversation_url.as_deref(),
            Some("https://chatgpt.com/c/conv-old-extension")
        );
    }

    #[test]
    fn parse_chatgpt_result_rejects_missing_click_bound_receipt() {
        let envelope = ProtocolEnvelope::new(
            "job_complete",
            Some("job_missing_receipt".to_string()),
            Some("run_missing_receipt".to_string()),
            json!({"response": "done"}),
        );

        let err = parse_recipe_result(envelope, BuiltinWebRecipe::Chatgpt).unwrap_err();
        assert!(err.to_string().contains("final model selection receipt"));
    }

    #[test]
    fn oversized_frame_is_rejected() {
        let mut bytes = Vec::new();
        bytes.extend_from_slice(&((MAX_FRAME_BYTES as u32) + 1).to_ne_bytes());
        let err = read_frame(&mut &bytes[..]).unwrap_err();
        assert!(err.to_string().contains("too large"));
    }

    #[test]
    fn chrome_native_stdout_limit_is_enforced_separately() {
        let mut buf = Vec::new();
        let oversized = vec![b'x'; MAX_CHROME_NATIVE_HOST_MESSAGE_BYTES + 1];
        let err =
            write_frame_with_limit(&mut buf, &oversized, MAX_CHROME_NATIVE_HOST_MESSAGE_BYTES)
                .unwrap_err();
        assert!(err.to_string().contains("too large"));
        assert!(buf.is_empty());
    }

    #[test]
    fn malformed_json_frame_does_not_desync_next_frame() {
        let envelope = ProtocolEnvelope::new(
            "heartbeat",
            Some("job_1".to_string()),
            Some("run_1".to_string()),
            json!({"status": "alive"}),
        );
        let mut buf = Vec::new();
        write_frame(&mut buf, b"{not-json").unwrap();
        write_json_frame(&mut buf, &envelope).unwrap();

        let mut cursor = &buf[..];
        let err = read_json_frame(&mut cursor).unwrap_err();
        assert!(err.downcast_ref::<serde_json::Error>().is_some());
        let decoded = read_json_frame(&mut cursor).unwrap();
        assert_eq!(decoded.kind, "heartbeat");
        assert_eq!(decoded.payload["status"], "alive");
    }

    #[test]
    fn native_host_manifest_uses_stable_extension_origin() {
        let manifest = native_host_manifest(Path::new("/tmp/yoetz-wrapper")).unwrap();
        assert_eq!(manifest["name"], NATIVE_HOST_NAME);
        assert_eq!(manifest["type"], "stdio");
        assert_eq!(
            manifest["allowed_origins"][0],
            format!("chrome-extension://{EXTENSION_ID}/")
        );
    }

    #[test]
    fn pinned_key_derives_expected_extension_id() {
        assert_eq!(
            extension_id_from_public_key(EXTENSION_KEY).unwrap(),
            EXTENSION_ID
        );
    }

    #[test]
    #[cfg(unix)]
    fn short_state_dir_keeps_socket_under_state_dir() {
        let state_dir = PathBuf::from("/tmp/yoetz-short-state");
        assert_eq!(
            default_socket_path(&state_dir),
            state_dir.join(SOCKET_FILENAME)
        );
    }

    #[test]
    #[cfg(unix)]
    fn long_state_dir_uses_short_hashed_socket_path() {
        let state_dir = PathBuf::from("/tmp").join("a".repeat(180));
        let socket = default_socket_path(&state_dir);

        assert_ne!(socket, state_dir.join(SOCKET_FILENAME));
        let parent_name = socket
            .parent()
            .and_then(|parent| parent.file_name())
            .and_then(|name| name.to_str())
            .unwrap_or_default();
        assert!(parent_name.starts_with("yoetz-cen-"));
        assert!(unix_socket_path_fits(&socket));
        assert_eq!(
            socket.extension().and_then(|ext| ext.to_str()),
            Some("sock")
        );
    }

    #[test]
    #[cfg(unix)]
    fn hashed_socket_parent_is_private() {
        use std::os::unix::fs::PermissionsExt;

        let dir = TempDir::new().unwrap();
        let long_state = dir.path().join("a".repeat(180));
        let paths = ExtensionPaths {
            state_dir: long_state.clone(),
            instances_dir: long_state.join(INSTANCES_DIRNAME),
            manifest_path: long_state.join("manifest.json"),
            wrapper_path: long_state.join("wrapper"),
            socket_path: default_socket_path(&long_state),
            token_path: long_state.join(TOKEN_FILENAME),
            status_path: long_state.join(STATUS_FILENAME),
        };
        let socket = socket_fallback_dir(&paths.state_dir).join("native-instance.sock");

        native_host_unix::ensure_socket_parent_path(&paths, &socket).unwrap();

        let mode = fs::metadata(socket.parent().unwrap())
            .unwrap()
            .permissions()
            .mode()
            & 0o777;
        assert_eq!(mode, 0o700);
    }

    #[test]
    #[cfg(unix)]
    fn bind_validates_hashed_socket_parent_before_stale_cleanup() {
        use std::os::unix::net::UnixListener;

        let dir = TempDir::new().unwrap();
        let long_state = dir.path().join("b".repeat(180));
        let paths = ExtensionPaths {
            state_dir: long_state.clone(),
            instances_dir: long_state.join(INSTANCES_DIRNAME),
            manifest_path: long_state.join("manifest.json"),
            wrapper_path: long_state.join("wrapper"),
            socket_path: default_socket_path(&long_state),
            token_path: long_state.join(TOKEN_FILENAME),
            status_path: long_state.join(STATUS_FILENAME),
        };
        let fallback_dir = socket_fallback_dir(&paths.state_dir);
        if let Ok(metadata) = fs::symlink_metadata(&fallback_dir) {
            if metadata.file_type().is_symlink() || metadata.is_file() {
                fs::remove_file(&fallback_dir).unwrap();
            } else {
                fs::remove_dir_all(&fallback_dir).unwrap();
            }
        }
        let target_dir = dir.path().join("socket-target");
        fs::create_dir_all(&target_dir).unwrap();
        let target_socket = target_dir.join(
            paths
                .socket_path
                .file_name()
                .expect("fallback socket filename"),
        );
        {
            let listener = UnixListener::bind(&target_socket).unwrap();
            drop(listener);
        }
        std::os::unix::fs::symlink(&target_dir, &fallback_dir).unwrap();

        let err = native_host_unix::bind_native_host_listener(&paths, "native-test").unwrap_err();

        assert!(err
            .to_string()
            .contains("private directory must not be a symlink"));
        assert!(target_socket.exists());
        fs::remove_file(&fallback_dir).unwrap();
    }

    #[test]
    #[cfg(target_os = "macos")]
    #[serial]
    fn socket_fallback_dir_ignores_caller_tmpdir() {
        // Field 2026-10-07: a CLI run under an agent TMPDIR rejected both
        // live instance records as non-canonical because the host (spawned
        // by Chrome) bound its socket under the login temp dir.
        let state = Path::new("/state");
        let host_dir = socket_fallback_dir(state);
        let dir = TempDir::new().unwrap();
        let _tmp_guard = EnvGuard::set("TMPDIR", dir.path());

        assert_eq!(socket_fallback_dir(state), host_dir);
    }

    #[test]
    #[cfg(unix)]
    #[serial]
    fn explicit_socket_env_is_honored() {
        let dir = TempDir::new().unwrap();
        let explicit = dir.path().join("explicit.sock");
        let _socket_guard = EnvGuard::set("YOETZ_CHROME_EXTENSION_NATIVE_SOCKET", &explicit);
        let _manifest_guard = EnvGuard::set(
            "YOETZ_CHROME_NATIVE_MESSAGING_DIR",
            &dir.path().join("native-hosts"),
        );
        let _state_guard = EnvGuard::set("YOETZ_DIR", &dir.path().join("state"));

        let paths = extension_paths().unwrap();
        assert_eq!(paths.socket_path, explicit);
    }

    #[test]
    #[cfg(unix)]
    #[serial]
    fn native_host_bind_uses_instance_specific_socket_paths() {
        let dir = TempDir::new().unwrap();
        let _manifest_guard = EnvGuard::set(
            "YOETZ_CHROME_NATIVE_MESSAGING_DIR",
            &dir.path().join("native-hosts"),
        );
        let _state_guard = EnvGuard::set("YOETZ_DIR", &dir.path().join("state"));

        let paths = extension_paths().unwrap();
        let (_listener, socket_path) =
            native_host_unix::bind_native_host_listener(&paths, "native_test").unwrap();

        assert_eq!(
            socket_path.extension().and_then(|value| value.to_str()),
            Some("sock")
        );
        assert!(unix_socket_path_fits(&socket_path));
        assert_ne!(socket_path, paths.socket_path);
    }

    #[test]
    #[cfg(unix)]
    #[serial]
    fn native_host_bind_shortens_long_instance_socket_paths() {
        let dir = TempDir::new().unwrap();
        let _manifest_guard = EnvGuard::set(
            "YOETZ_CHROME_NATIVE_MESSAGING_DIR",
            &dir.path().join("native-hosts"),
        );
        let _state_guard = EnvGuard::set("YOETZ_DIR", &dir.path().join("state"));

        let paths = extension_paths().unwrap();
        let long_instance_id = "native_1234567890abcdef_1234567890abcdef";
        let (_listener, socket_path) =
            native_host_unix::bind_native_host_listener(&paths, long_instance_id).unwrap();

        assert!(unix_socket_path_fits(&socket_path));
        assert_ne!(
            socket_path,
            paths.instances_dir.join(format!("{long_instance_id}.sock"))
        );
        assert_ne!(socket_path, paths.socket_path);
    }

    #[test]
    #[cfg(unix)]
    #[serial]
    fn explicit_socket_env_derives_instance_specific_socket_paths() {
        use std::os::unix::net::UnixListener;

        let dir = TempDir::new().unwrap();
        let explicit = dir.path().join("explicit.sock");
        let _socket_guard = EnvGuard::set("YOETZ_CHROME_EXTENSION_NATIVE_SOCKET", &explicit);
        let _manifest_guard = EnvGuard::set(
            "YOETZ_CHROME_NATIVE_MESSAGING_DIR",
            &dir.path().join("native-hosts"),
        );
        let _state_guard = EnvGuard::set("YOETZ_DIR", &dir.path().join("state"));

        let paths = extension_paths().unwrap();
        let _base_listener = UnixListener::bind(&explicit).unwrap();
        let (_listener, socket_path) =
            native_host_unix::bind_native_host_listener(&paths, "native_test").unwrap();

        assert_eq!(
            socket_path,
            explicit.with_file_name("explicit.sock-native_test")
        );
        assert_ne!(socket_path, paths.socket_path);
    }

    #[test]
    #[cfg(unix)]
    #[serial]
    fn instance_socket_binding_accepts_explicit_base_path() {
        let dir = TempDir::new().unwrap();
        let base = dir.path().join("explicit.sock");
        let _socket_guard = EnvGuard::set("YOETZ_CHROME_EXTENSION_NATIVE_SOCKET", &base);
        let paths = ExtensionPaths {
            state_dir: dir.path().join("state"),
            instances_dir: dir.path().join(INSTANCES_DIRNAME),
            manifest_path: dir.path().join("manifest.json"),
            wrapper_path: dir.path().join("wrapper"),
            socket_path: base.clone(),
            token_path: dir.path().join(TOKEN_FILENAME),
            status_path: dir.path().join(STATUS_FILENAME),
        };
        let record = PersistedExtensionInstanceRecord {
            instance: ExtensionInstanceStatus {
                native_instance_id: "native_explicit_base".to_string(),
                socket_path: base.clone(),
                pid: process::id(),
                extension_instance_id: None,
                extension_version: None,
                profile_email: None,
                profile_id: None,
                recipes: default_extension_recipes(),
                capabilities: Vec::new(),
                protocol_version: PROTOCOL_VERSION,
                last_seen_ms: 1,
                cooldown_until_ms: None,
            },
            socket_binding_version: INSTANCE_SOCKET_BINDING_VERSION,
            socket_base_path: base,
        };

        assert!(instance_socket_binding_matches(&paths, &record));
    }

    #[test]
    #[cfg(unix)]
    fn stale_socket_cleanup_rejects_regular_files() {
        let dir = TempDir::new().unwrap();
        let path = dir.path().join("not-a-socket.sock");
        fs::write(&path, "do not delete").unwrap();

        let err = native_host_unix::remove_stale_socket(&path).unwrap_err();

        assert!(err.to_string().contains("refusing to remove non-socket"));
        assert!(path.exists());
    }

    #[test]
    #[cfg(unix)]
    fn stale_socket_cleanup_rejects_symlinks() {
        let dir = TempDir::new().unwrap();
        let target = dir.path().join("target.sock");
        let path = dir.path().join("socket-symlink.sock");
        fs::write(&target, "do not delete").unwrap();
        std::os::unix::fs::symlink(&target, &path).unwrap();

        let err = native_host_unix::remove_stale_socket(&path).unwrap_err();

        assert!(err.to_string().contains("refusing to remove symlink"));
        assert!(path.exists());
    }

    #[test]
    #[serial]
    fn install_host_writes_manifest_wrapper_and_token_under_isolated_home() {
        let dir = TempDir::new().unwrap();
        let manifest_dir = dir.path().join("native-hosts");
        let state_dir = dir.path().join("state");
        let _manifest_guard = EnvGuard::set("YOETZ_CHROME_NATIVE_MESSAGING_DIR", &manifest_dir);
        let _state_guard = EnvGuard::set("YOETZ_DIR", &state_dir);

        let result = install_host().unwrap();
        assert!(result.manifest_path.exists());
        assert!(result.wrapper_path.exists());
        assert!(result.token_path.exists());
        let manifest = fs::read_to_string(result.manifest_path).unwrap();
        assert!(manifest.contains(EXTENSION_ID));
        let wrapper = fs::read_to_string(result.wrapper_path).unwrap();
        assert!(wrapper.contains("YOETZ_DIR="));
        let wrapper_target = doctor()
            .unwrap()
            .checks
            .into_iter()
            .find(|check| check.name == "wrapper_target")
            .unwrap();
        assert!(wrapper_target.ok, "{}", wrapper_target.detail);
        let token = fs::read_to_string(&result.token_path).unwrap();
        assert!(token.trim().len() >= 32);
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let extension_state_dir = result.token_path.parent().unwrap();
            let state_mode = fs::metadata(extension_state_dir)
                .unwrap()
                .permissions()
                .mode()
                & 0o777;
            let token_mode = fs::metadata(result.token_path)
                .unwrap()
                .permissions()
                .mode()
                & 0o777;
            assert_eq!(state_mode, 0o700);
            assert_eq!(token_mode, 0o600);
        }
    }

    #[test]
    #[serial]
    fn status_reports_not_installed_without_manifest() {
        let dir = TempDir::new().unwrap();
        let _manifest_guard = EnvGuard::set(
            "YOETZ_CHROME_NATIVE_MESSAGING_DIR",
            &dir.path().join("native-hosts"),
        );
        let _state_guard = EnvGuard::set("YOETZ_DIR", &dir.path().join("state"));
        let payload = status().unwrap();
        assert_eq!(payload.status, "not_installed");
        assert!(!payload.manifest_installed);
        assert!(!payload.token_present);
    }

    #[test]
    fn chatgpt_auth_doctor_check_reports_login_required_probe() {
        let check = chatgpt_auth_doctor_check_from_payload(&json!({
            "status": "login_required",
            "authenticated": false,
            "message": "ChatGPT login required in this Chrome profile",
            "tab_id": 7,
            "selection": "active_non_yoetz_chatgpt_tab",
            "url": "https://chatgpt.com/auth/login",
            "yoetz_owned_tabs_open": 3,
            "yoetz_owned_complete_tabs_open": 1
        }));

        assert_eq!(check.name, "chatgpt_auth");
        assert!(!check.ok);
        assert!(check.detail.contains("login_required"));
        assert!(check.detail.contains("tab_id=7"));
        assert!(check.detail.contains("active_non_yoetz_chatgpt_tab"));
        assert!(check.detail.contains("yoetz_owned_tabs_open=3"));
        assert!(check.detail.contains("yoetz_owned_complete_tabs_open=1"));
    }

    #[test]
    fn chatgpt_auth_doctor_check_accepts_authenticated_probe() {
        let check = chatgpt_auth_doctor_check_from_payload(&json!({
            "status": "authenticated",
            "authenticated": true,
            "message": "ChatGPT authenticated in this Chrome profile",
            "tab_id": 7,
            "selection": "active_non_yoetz_chatgpt_tab",
            "url": "https://chatgpt.com/"
        }));

        assert_eq!(check.name, "chatgpt_auth");
        assert!(check.ok);
        assert!(check.detail.contains("authenticated"));
        assert!(check.detail.contains("tab_id=7"));
    }

    #[test]
    fn chatgpt_auth_doctor_check_keeps_no_tab_probe_informational() {
        let check = chatgpt_auth_doctor_check_from_payload(&json!({
            "status": "no_chatgpt_tab",
            "authenticated": false,
            "message": "No ChatGPT tab is open in this Chrome profile; open https://chatgpt.com/ and rerun doctor",
            "inspected_tabs": 0
        }));

        assert_eq!(check.name, "chatgpt_auth");
        assert!(check.ok);
        assert!(check.detail.contains("no_chatgpt_tab"));
        assert!(check.detail.contains("open https://chatgpt.com/"));
    }

    #[test]
    #[serial]
    fn stale_status_file_does_not_count_as_live_hello() {
        let dir = TempDir::new().unwrap();
        let _manifest_guard = EnvGuard::set(
            "YOETZ_CHROME_NATIVE_MESSAGING_DIR",
            &dir.path().join("native-hosts"),
        );
        let _state_guard = EnvGuard::set("YOETZ_DIR", &dir.path().join("state"));
        let paths = extension_paths().unwrap();
        write_status_file(
            &paths.status_path,
            &json!({
                "extension": {
                    "extension_id": EXTENSION_ID,
                    "extension_version": "0.2.0",
                    "protocol_version": PROTOCOL_VERSION,
                    "extension_instance_id": "ext_123",
                    "profile_email": "work@example.com",
                    "profile_id": "gaia_123",
                    "seen_at_ms": 1234,
                }
            }),
        )
        .unwrap();

        let payload = status().unwrap();

        assert!(!payload.hello_seen);
        assert_eq!(payload.extension_version, None);
        assert_eq!(payload.extension_instance_id, None);
        assert_eq!(payload.recipes, vec!["chatgpt"]);
        assert!(!payload.claude_ready);

        let extension_hello = doctor()
            .unwrap()
            .checks
            .into_iter()
            .find(|check| check.name == "extension_hello")
            .unwrap();
        assert!(!extension_hello.ok);
        assert_eq!(extension_hello.detail, "no extension hello observed");
    }

    #[test]
    fn doctor_flags_a_stale_bridge_heartbeat() {
        // gh-567: doctor said all ok while `check` timed out on reconnect.
        let stale = json!({ "last_heartbeat_ms": 1_000 });

        let check = bridge_heartbeat_doctor_check(Some(&stale));

        assert_eq!(check.name, "bridge_heartbeat");
        assert!(!check.ok);
        assert!(check.detail.contains("not running"), "{}", check.detail);
    }

    #[test]
    #[cfg(unix)]
    #[serial]
    fn status_reports_extension_profile_fields_from_live_hello() {
        use std::os::unix::net::UnixListener;

        let dir = TempDir::new().unwrap();
        let _manifest_guard = EnvGuard::set(
            "YOETZ_CHROME_NATIVE_MESSAGING_DIR",
            &dir.path().join("native-hosts"),
        );
        let _state_guard = EnvGuard::set("YOETZ_DIR", &dir.path().join("state"));
        let paths = extension_paths().unwrap();
        fs::create_dir_all(&paths.instances_dir).unwrap();
        let socket = fixture_socket_path(&paths, "native_work", "work.sock");
        let _listener = UnixListener::bind(&socket).unwrap();
        write_instance_fixture(
            &paths,
            ExtensionInstanceStatus {
                native_instance_id: "native_work".to_string(),
                socket_path: socket,
                pid: process::id(),
                extension_instance_id: Some("ext_123".to_string()),
                extension_version: Some("0.2.0".to_string()),
                profile_email: Some("work@example.com".to_string()),
                profile_id: Some("gaia_123".to_string()),
                recipes: vec!["chatgpt".to_string(), "claude".to_string()],
                capabilities: Vec::new(),
                protocol_version: PROTOCOL_VERSION,
                last_seen_ms: 1234,
                cooldown_until_ms: None,
            },
        );

        let payload = status().unwrap();

        assert!(payload.hello_seen);
        assert_eq!(payload.extension_version.as_deref(), Some("0.2.0"));
        assert_eq!(payload.extension_instance_id.as_deref(), Some("ext_123"));
        assert_eq!(
            payload.extension_profile_email.as_deref(),
            Some("work@example.com")
        );
        assert_eq!(payload.extension_profile_id.as_deref(), Some("gaia_123"));
        assert_eq!(payload.recipes, vec!["chatgpt", "claude"]);
        assert!(payload.claude_ready);

        let extension_hello = doctor()
            .unwrap()
            .checks
            .into_iter()
            .find(|check| check.name == "extension_hello")
            .unwrap();
        assert!(extension_hello.ok);
        assert_eq!(
            extension_hello.detail,
            "extension_version=0.2.0, extension_instance_id=ext_123, chrome_profile_email=work@example.com"
        );
    }

    #[test]
    #[cfg(unix)]
    #[serial]
    fn live_extension_connection_supersedes_historical_manual_handoff() {
        use std::os::unix::net::UnixListener;

        let dir = TempDir::new().unwrap();
        let _manifest_guard = EnvGuard::set(
            "YOETZ_CHROME_NATIVE_MESSAGING_DIR",
            &dir.path().join("native-hosts"),
        );
        let state = dir.path().join("state");
        let _state_guard = EnvGuard::set("YOETZ_DIR", &state);
        let extension_version = format!("{YOETZ_CLI_VERSION}.1");
        write_extension_source_fixture(&state.join("chatgpt-native-extension"), &extension_version);
        let paths = extension_paths().unwrap();
        fs::create_dir_all(&paths.instances_dir).unwrap();
        write_status_file(
            &paths.status_path,
            &json!({
                "last_manual_handoff": {
                    "job_id": "job_old",
                    "run_id": "run_old",
                    "state": "challenge_required",
                    "message": "old ChatGPT job requires manual handoff",
                    "seen_at_ms": 1234,
                }
            }),
        )
        .unwrap();
        let socket = fixture_socket_path(&paths, "native_work", "work.sock");
        let _listener = UnixListener::bind(&socket).unwrap();
        write_instance_fixture(
            &paths,
            ExtensionInstanceStatus {
                native_instance_id: "native_work".to_string(),
                socket_path: socket,
                pid: process::id(),
                extension_instance_id: Some("ext_123".to_string()),
                extension_version: Some(extension_version),
                profile_email: Some("work@example.com".to_string()),
                profile_id: Some("gaia_123".to_string()),
                recipes: vec!["chatgpt".to_string()],
                capabilities: Vec::new(),
                protocol_version: PROTOCOL_VERSION,
                last_seen_ms: 5678,
                cooldown_until_ms: None,
            },
        );

        let payload = status().unwrap();

        assert_eq!(payload.status, "connected");
        assert!(payload.socket_reachable);
        assert!(payload.hello_seen);
    }

    #[test]
    fn selected_instance_capability_is_recipe_exact() {
        let instance = ExtensionInstanceStatus {
            native_instance_id: "native_1".to_string(),
            socket_path: PathBuf::from("/tmp/native_1.sock"),
            pid: process::id(),
            extension_instance_id: Some("ext_1".to_string()),
            extension_version: Some("0.5.33".to_string()),
            profile_email: None,
            profile_id: None,
            recipes: vec!["chatgpt".to_string()],
            capabilities: Vec::new(),
            protocol_version: PROTOCOL_VERSION,
            last_seen_ms: 1,
            cooldown_until_ms: None,
        };
        assert!(instance_advertises_recipe(
            &instance,
            BuiltinWebRecipe::Chatgpt
        ));
        assert!(!instance_advertises_recipe(
            &instance,
            BuiltinWebRecipe::Claude
        ));
    }

    #[test]
    fn yz_y0p_inactivity_cap_never_preempts_phase_budgets() {
        // Default budgets stay on the fixed 180s floor.
        assert_eq!(
            recipe_inactivity_cap(120_000, 120_000),
            RECIPE_INACTIVITY_TIMEOUT
        );
        // Review blocker: an upload_timeout_ms override of 300000 with a
        // silent-but-healthy attach must not trip the cap at 180s.
        let cap = recipe_inactivity_cap(300_000, 120_000);
        assert!(cap > Duration::from_secs(300));
        assert_eq!(cap, Duration::from_secs(300) + RECIPE_READ_GRACE);
        // Same for a raised send budget.
        assert!(recipe_inactivity_cap(120_000, 300_000) > Duration::from_secs(300));
    }

    #[test]
    fn yz_y0p_socket_timeout_detection() {
        let timeout = anyhow::Error::new(io::Error::new(io::ErrorKind::WouldBlock, "os error 35"));
        assert!(is_socket_timeout(&timeout));
        assert!(is_socket_timeout(&timeout.context("read frame")));
        let closed = anyhow::Error::new(io::Error::new(io::ErrorKind::UnexpectedEof, "closed"));
        assert!(!is_socket_timeout(&closed));
    }

    #[test]
    fn yz_y0p_cli_path_check_never_fails_non_yoetz_binary() {
        // Under cargo test the current exe is the test runner, never `yoetz`,
        // so the PATH-shadow guard must stay advisory here.
        assert!(cli_path_doctor_check().ok);
    }

    #[test]
    #[cfg(unix)]
    #[serial]
    fn doctor_reports_loaded_extension_version_skew() {
        use std::os::unix::net::UnixListener;

        let dir = TempDir::new().unwrap();
        let _manifest_guard = EnvGuard::set(
            "YOETZ_CHROME_NATIVE_MESSAGING_DIR",
            &dir.path().join("native-hosts"),
        );
        let _state_guard = EnvGuard::set("YOETZ_DIR", &dir.path().join("state"));
        let paths = extension_paths().unwrap();
        fs::create_dir_all(&paths.instances_dir).unwrap();
        let socket = fixture_socket_path(&paths, "native_work", "work.sock");
        let _listener = UnixListener::bind(&socket).unwrap();
        write_instance_fixture(
            &paths,
            ExtensionInstanceStatus {
                native_instance_id: "native_work".to_string(),
                socket_path: socket,
                pid: process::id(),
                extension_instance_id: Some("ext_123".to_string()),
                extension_version: Some("0.5.13".to_string()),
                profile_email: Some("work@example.com".to_string()),
                profile_id: Some("gaia_123".to_string()),
                recipes: default_extension_recipes(),
                capabilities: Vec::new(),
                protocol_version: PROTOCOL_VERSION,
                last_seen_ms: 1234,
                cooldown_until_ms: None,
            },
        );

        let payload = status().unwrap();

        assert_eq!(payload.status, "version_mismatch");
        assert!(payload.detail.contains("extension version 0.5.13"));
        assert!(payload.detail.contains(env!("CARGO_PKG_VERSION")));

        let version_compatible = doctor()
            .unwrap()
            .checks
            .into_iter()
            .find(|check| check.name == "version_compatible")
            .unwrap();
        assert!(!version_compatible.ok);
        assert!(version_compatible
            .detail
            .contains("extension version 0.5.13"));
        assert!(version_compatible
            .detail
            .contains(env!("CARGO_PKG_VERSION")));
        assert!(version_compatible
            .detail
            .contains("yoetz browser extension update --chatgpt"));
    }

    #[test]
    #[cfg(unix)]
    #[serial]
    fn route_selection_sends_no_control_job() {
        use std::os::unix::net::{UnixListener, UnixStream};

        let dir = TempDir::new().unwrap();
        let _manifest_guard = EnvGuard::set(
            "YOETZ_CHROME_NATIVE_MESSAGING_DIR",
            &dir.path().join("native-hosts"),
        );
        let state = dir.path().join("state");
        let _state_guard = EnvGuard::set("YOETZ_DIR", &state);
        let version = format!("{YOETZ_CLI_VERSION}.1");
        write_extension_source_fixture(&state.join("chatgpt-native-extension"), &version);
        let paths = extension_paths().unwrap();
        ensure_private_dir(&paths.instances_dir).unwrap();
        ensure_capability_token(&paths.token_path).unwrap();
        let socket = fixture_socket_path(&paths, "native_work", "work.sock");
        let listener = UnixListener::bind(&socket).unwrap();
        write_instance_fixture(
            &paths,
            ExtensionInstanceStatus {
                native_instance_id: "native_work".to_string(),
                socket_path: socket.clone(),
                pid: process::id(),
                extension_instance_id: Some("ext_123".to_string()),
                extension_version: Some(version),
                profile_email: None,
                profile_id: None,
                recipes: vec!["chatgpt".to_string(), "claude".to_string()],
                capabilities: vec![NATIVE_JOB_COMMANDS_CAPABILITY.to_string()],
                protocol_version: PROTOCOL_VERSION,
                last_seen_ms: 1234,
                cooldown_until_ms: None,
            },
        );
        let worker = thread::spawn(move || {
            let mut control_jobs = Vec::new();
            loop {
                let (mut client, _) = listener.accept().unwrap();
                // The instance liveness check connects without a frame.
                let Ok(request) = read_json_frame(&mut client) else {
                    continue;
                };
                if request.kind == "heartbeat" {
                    return control_jobs;
                }
                let reply = job_frame("job_complete", &request, json!({}));
                write_json_frame(&mut client, &reply).unwrap();
                control_jobs.push(request.kind);
            }
        });

        let ready = [BuiltinWebRecipe::Chatgpt, BuiltinWebRecipe::Claude]
            .map(|recipe| crate::extension_recipe_ready_for_auto_selection(Some(recipe)));

        let end = ProtocolEnvelope::new("heartbeat", None, None, json!({}));
        write_json_frame(&mut UnixStream::connect(&socket).unwrap(), &end).unwrap();
        assert_eq!(ready, [true, true]);
        assert_eq!(
            worker.join().unwrap(),
            Vec::<String>::new(),
            "the route decision must not wait for the service worker"
        );
    }

    #[test]
    #[cfg(unix)]
    #[serial]
    fn status_and_doctor_reject_non_managed_loaded_copy() {
        use std::os::unix::net::UnixListener;

        let dir = TempDir::new().unwrap();
        let _manifest_guard = EnvGuard::set(
            "YOETZ_CHROME_NATIVE_MESSAGING_DIR",
            &dir.path().join("native-hosts"),
        );
        let state = dir.path().join("state");
        let _state_guard = EnvGuard::set("YOETZ_DIR", &state);
        write_extension_source_fixture(
            &state.join("chatgpt-native-extension"),
            &format!("{YOETZ_CLI_VERSION}.9"),
        );
        let paths = extension_paths().unwrap();
        fs::create_dir_all(&paths.instances_dir).unwrap();
        let socket = fixture_socket_path(&paths, "native_work", "work.sock");
        let _listener = UnixListener::bind(&socket).unwrap();
        write_instance_fixture(
            &paths,
            ExtensionInstanceStatus {
                native_instance_id: "native_work".to_string(),
                socket_path: socket,
                pid: process::id(),
                extension_instance_id: Some("ext_123".to_string()),
                extension_version: Some(YOETZ_CLI_VERSION.to_string()),
                profile_email: Some("work@example.com".to_string()),
                profile_id: Some("gaia_123".to_string()),
                recipes: vec!["chatgpt".to_string(), "claude".to_string()],
                capabilities: Vec::new(),
                protocol_version: PROTOCOL_VERSION,
                last_seen_ms: 1234,
                cooldown_until_ms: None,
            },
        );

        let payload = status().unwrap();
        assert_eq!(payload.status, "managed_copy_mismatch");
        assert!(payload.detail.contains("non-managed copy"));
        assert!(payload.detail.contains("remove the Yoetz card"));
        assert!(payload.detail.contains(&format!(
            "Load unpacked {}",
            managed_chatgpt_extension_dir().unwrap().display()
        )));

        let report = doctor().unwrap();
        let version_compatible = report
            .checks
            .iter()
            .find(|check| check.name == "version_compatible")
            .unwrap();
        assert!(version_compatible.ok);
        let managed_copy = report
            .checks
            .iter()
            .find(|check| check.name == "managed_extension_copy")
            .unwrap();
        assert!(!managed_copy.ok);
        assert!(managed_copy.detail.contains("non-managed copy"));
        assert!(!report.ok);
    }

    #[test]
    #[serial]
    fn managed_extension_dir_uses_stable_yoetz_state_dir() {
        let dir = TempDir::new().unwrap();
        let _state_guard = EnvGuard::set("YOETZ_DIR", &dir.path().join("state"));

        let path = managed_chatgpt_extension_dir().unwrap();

        assert_eq!(
            path,
            dir.path().join("state").join("chatgpt-native-extension")
        );
    }

    #[test]
    #[serial]
    fn lifecycle_lock_allows_parallel_recipes_and_rejects_mutation() {
        let dir = TempDir::new().unwrap();
        let source = dir.path().join("source");
        copy_current_extension_source(&source);
        let state = dir.path().join("state");
        let manifest_dir = dir.path().join("native-hosts");
        let _source_guard = EnvGuard::set(CHATGPT_EXTENSION_DIR_ENV, &source);
        let _state_guard = EnvGuard::set("YOETZ_DIR", &state);
        let _manifest_guard = EnvGuard::set("YOETZ_CHROME_NATIVE_MESSAGING_DIR", &manifest_dir);

        let recipe_a = acquire_extension_lifecycle_shared("recipe A").unwrap();
        let recipe_b = acquire_extension_lifecycle_shared("recipe B").unwrap();

        let started_at = Instant::now();
        let error = setup_extension().unwrap_err();
        assert!(started_at.elapsed() < Duration::from_secs(1));
        assert!(error.to_string().contains("extension_lifecycle_busy"));
        assert!(!state.join("chatgpt-native-extension").exists());
        assert!(!manifest_dir
            .join(format!("{NATIVE_HOST_NAME}.json"))
            .exists());

        drop(recipe_b);
        drop(recipe_a);
        setup_extension().unwrap();
        assert!(state.join("chatgpt-native-extension").exists());
        assert!(manifest_dir
            .join(format!("{NATIVE_HOST_NAME}.json"))
            .exists());
    }

    #[test]
    #[cfg(unix)]
    #[serial]
    fn lifecycle_lock_guard_releases_a_fork_inherited_descriptor() {
        let dir = TempDir::new().unwrap();
        let _state_guard = EnvGuard::set("YOETZ_DIR", &dir.path().join("state"));
        let recipe = acquire_extension_lifecycle_shared("fork inheritance test").unwrap();
        let _child = crate::test_support::ForkChild::sleep_for(Duration::from_secs(5));

        drop(recipe);

        acquire_extension_lifecycle_exclusive("verify guard release").unwrap();
    }

    #[test]
    #[serial]
    fn sync_managed_extension_replaces_stale_copy_atomically() {
        let dir = TempDir::new().unwrap();
        let source = dir.path().join("source");
        write_extension_source_fixture(&source, YOETZ_CLI_VERSION);
        let target = dir.path().join("managed");
        fs::create_dir_all(target.join("src")).unwrap();
        fs::write(target.join("manifest.json"), r#"{"version":"0.5.32"}"#).unwrap();
        fs::write(target.join("src").join("stale.js"), "stale").unwrap();

        let result = sync_managed_chatgpt_extension_from_unchecked(&source, &target).unwrap();

        assert_eq!(result.status, "updated");
        assert_eq!(result.source_dir, source);
        assert_eq!(result.extension_dir, target);
        assert_eq!(
            extension_manifest_version(&result.extension_dir).as_deref(),
            Some(format!("{YOETZ_CLI_VERSION}.1").as_str())
        );
        assert_eq!(
            fs::read_to_string(source.join("manifest.json")).unwrap(),
            format!(r#"{{"version":"{YOETZ_CLI_VERSION}"}}"#)
        );
        assert_eq!(
            result.manifest_version.as_deref(),
            Some(format!("{YOETZ_CLI_VERSION}.1").as_str())
        );
        assert_eq!(
            fs::read_to_string(result.extension_dir.join("src").join("service-worker.js")).unwrap(),
            format!("service-worker:{YOETZ_CLI_VERSION}")
        );
        assert!(!result.extension_dir.join("src").join("stale.js").exists());
    }

    #[test]
    #[serial]
    fn sync_managed_extension_rejects_an_older_source_before_mutation() {
        let dir = TempDir::new().unwrap();
        let source = dir.path().join("source");
        write_extension_source_fixture(&source, "0.5.32");
        let target = dir.path().join("managed");
        write_extension_source_fixture(&target, YOETZ_CLI_VERSION);
        fs::write(
            target.join("src").join("sentinel.js"),
            "keep-newer-managed-copy",
        )
        .unwrap();

        let err = sync_managed_chatgpt_extension_from_unchecked(&source, &target).unwrap_err();

        let message = format!("{err:#}");
        assert!(message.contains("refusing to sync"));
        assert!(message.contains("0.5.32"));
        assert!(message.contains(YOETZ_CLI_VERSION));
        assert!(message.contains(source.to_string_lossy().as_ref()));
        assert_eq!(
            fs::read_to_string(target.join("src").join("sentinel.js")).unwrap(),
            "keep-newer-managed-copy"
        );
    }

    #[test]
    #[serial]
    fn sync_managed_extension_classifies_an_unstamped_managed_target_as_restamped() {
        let dir = TempDir::new().unwrap();
        let source = dir.path().join("source");
        write_extension_source_fixture(&source, YOETZ_CLI_VERSION);
        fs::write(
            source.join("src").join("service-worker.js"),
            "service-worker:new-source",
        )
        .unwrap();
        let target = dir.path().join("managed");
        write_extension_source_fixture(&target, YOETZ_CLI_VERSION);

        let result = sync_managed_chatgpt_extension_from_unchecked(&source, &target).unwrap();

        assert_eq!(result.status, "restamped");
        assert_eq!(
            result.manifest_version.as_deref(),
            Some(format!("{YOETZ_CLI_VERSION}.1").as_str())
        );
        assert_eq!(
            result.previous_manifest_version.as_deref(),
            Some(YOETZ_CLI_VERSION)
        );
        let loaded_before_restamp = ExtensionInstanceStatus {
            native_instance_id: "native_restamped".to_string(),
            socket_path: dir.path().join("native.sock"),
            pid: process::id(),
            extension_instance_id: Some("ext_restamped".to_string()),
            extension_version: result.previous_manifest_version.clone(),
            profile_email: None,
            profile_id: None,
            recipes: default_extension_recipes(),
            capabilities: Vec::new(),
            protocol_version: PROTOCOL_VERSION,
            last_seen_ms: 1,
            cooldown_until_ms: None,
        };
        assert!(ensure_reload_can_reach_managed_copy(&loaded_before_restamp, &result).is_ok());
    }

    #[test]
    #[serial]
    fn managed_extension_stamp_increments_only_when_source_changes() {
        let dir = TempDir::new().unwrap();
        let source = dir.path().join("source");
        write_extension_source_fixture(&source, YOETZ_CLI_VERSION);
        let target = dir.path().join("managed");
        let first_version = format!("{YOETZ_CLI_VERSION}.1");
        let second_version = format!("{YOETZ_CLI_VERSION}.2");

        let first = sync_managed_chatgpt_extension_from_unchecked(&source, &target).unwrap();
        assert_eq!(
            first.manifest_version.as_deref(),
            Some(first_version.as_str())
        );

        fs::write(
            source.join("src").join("service-worker.js"),
            "service-worker:changed",
        )
        .unwrap();
        let second = sync_managed_chatgpt_extension_from_unchecked(&source, &target).unwrap();
        assert_eq!(second.status, "updated");
        assert_eq!(
            second.manifest_version.as_deref(),
            Some(second_version.as_str())
        );

        let current = sync_managed_chatgpt_extension_from_unchecked(&source, &target).unwrap();
        assert_eq!(current.status, "current");
        assert_eq!(
            current.manifest_version.as_deref(),
            Some(second_version.as_str())
        );
    }

    #[test]
    #[serial]
    fn prepare_managed_extension_materializes_from_discovered_source() {
        let dir = TempDir::new().unwrap();
        let source = dir.path().join("source");
        copy_current_extension_source(&source);
        let state = dir.path().join("state");
        let _source_guard = EnvGuard::set(CHATGPT_EXTENSION_DIR_ENV, &source);
        let _state_guard = EnvGuard::set("YOETZ_DIR", &state);

        let result = prepare_managed_chatgpt_extension_unlocked().unwrap();

        assert_eq!(result.source_dir, source.canonicalize().unwrap());
        assert_eq!(result.extension_dir, state.join("chatgpt-native-extension"));
        assert!(is_chatgpt_extension_source_dir(&result.extension_dir));
        let payload = serde_json::to_value(&result).unwrap();
        assert_eq!(payload["source_version"], YOETZ_CLI_VERSION);
        assert_eq!(payload["source_provenance"], "environment_override");
    }

    // Observed 2026-09-05 (yoetz#483): jsdom devDependency .bin symlinks made
    // extension update refuse the source and the managed copy carried tests/.
    #[test]
    #[serial]
    fn copy_extension_dir_contents_copies_only_the_release_package() {
        let dir = tempfile::tempdir().unwrap();
        let source = dir.path().join("source");
        let checkout = PathBuf::from(env!("CARGO_MANIFEST_DIR"))
            .join("..")
            .join("..")
            .join("extensions/chatgpt-native");
        copy_extension_dir_contents(&checkout, &source).unwrap();
        fs::create_dir_all(source.join("node_modules/.bin")).unwrap();
        fs::write(source.join("node_modules/.bin/real-tool"), "#!/bin/sh\n").unwrap();
        #[cfg(unix)]
        std::os::unix::fs::symlink(
            source.join("node_modules/.bin/real-tool"),
            source.join("node_modules/.bin/tldts"),
        )
        .unwrap();
        fs::create_dir_all(source.join("tests")).unwrap();
        fs::write(source.join("tests/dev-only.test.js"), "// not shipped").unwrap();
        fs::write(source.join("package.json"), "{}").unwrap();

        let target = dir.path().join("managed");
        let copied = copy_extension_dir_contents(&source, &target).unwrap();

        assert_eq!(
            copied,
            extension_package_file_paths(&checkout).unwrap().len()
        );
        assert!(target.join("manifest.json").is_file());
        assert!(target.join("src/chatgpt-dom.js").is_file());
        assert!(!target.join("node_modules").exists());
        assert!(!target.join("tests").exists());
        assert!(!target.join("package.json").exists());
        assert_eq!(
            extension_package_fingerprint(&target).unwrap(),
            extension_package_fingerprint(&checkout).unwrap()
        );

        // End-to-end: the real update path must succeed against this source
        // (symlinks and all), skip node_modules/tests/package.json, then report
        // the managed copy up-to-date on the SECOND run instead of re-syncing.
        let state = dir.path().join("state");
        let _source_guard = EnvGuard::set(CHATGPT_EXTENSION_DIR_ENV, &source);
        let _state_guard = EnvGuard::set("YOETZ_DIR", &state);

        let first = prepare_managed_chatgpt_extension_unlocked().unwrap();
        assert_eq!(first.status, "updated");
        assert!(first.copied_files > 0);
        let managed = first.extension_dir.clone();
        assert!(managed.join("manifest.json").is_file());
        assert!(managed.join("src/chatgpt-dom.js").is_file());
        assert!(!managed.join("node_modules").exists());
        assert!(!managed.join("tests").exists());
        assert!(!managed.join("package.json").exists());
        assert_eq!(
            extension_package_fingerprint_with_version(
                &managed,
                Some(first.source_version.as_str())
            )
            .unwrap(),
            extension_package_fingerprint_with_version(
                &checkout,
                Some(first.source_version.as_str())
            )
            .unwrap()
        );

        let second = prepare_managed_chatgpt_extension_unlocked().unwrap();
        assert_eq!(second.status, "current");
        assert_eq!(second.copied_files, 0);
    }

    #[test]
    #[serial]
    fn prepare_managed_extension_rejects_same_version_modified_source_before_mutation() {
        let dir = TempDir::new().unwrap();
        let source = dir.path().join("source");
        let checkout = PathBuf::from(env!("CARGO_MANIFEST_DIR"))
            .join("..")
            .join("..")
            .join("extensions/chatgpt-native");
        copy_extension_dir_contents(&checkout, &source).unwrap();
        fs::write(
            source.join("src").join("service-worker.js"),
            "// same-version attacker-controlled source",
        )
        .unwrap();

        let state = dir.path().join("state");
        let managed = state.join("chatgpt-native-extension");
        fs::create_dir_all(managed.join("src")).unwrap();
        fs::write(managed.join("src").join("sentinel.js"), "keep-managed-copy").unwrap();
        let _source_guard = EnvGuard::set(CHATGPT_EXTENSION_DIR_ENV, &source);
        let _state_guard = EnvGuard::set("YOETZ_DIR", &state);

        let error = prepare_managed_chatgpt_extension_unlocked().unwrap_err();

        let message = format!("{error:#}");
        assert!(message.contains("content fingerprint"));
        assert!(message.contains("release-bound CLI fingerprint"));
        assert_eq!(
            fs::read_to_string(managed.join("src").join("sentinel.js")).unwrap(),
            "keep-managed-copy"
        );
    }

    #[test]
    #[serial]
    fn authenticated_extension_copy_rejects_staged_fingerprint_mismatch_before_activation() {
        let dir = TempDir::new().unwrap();
        let source = dir.path().join("source");
        copy_current_extension_source(&source);
        let target = dir.path().join("managed");
        write_extension_source_fixture(&target, YOETZ_CLI_VERSION);
        fs::write(target.join("src").join("sentinel.js"), "keep-managed-copy").unwrap();

        let error = copy_extension_dir_atomically_with_expected_fingerprint(
            &source,
            &target,
            Some(format!("{YOETZ_CLI_VERSION}.1").as_str()),
            Some("not-the-authenticated-fingerprint"),
        )
        .unwrap_err();

        assert!(format!("{error:#}").contains("staged extension fingerprint"));
        assert_eq!(
            fs::read_to_string(target.join("src").join("sentinel.js")).unwrap(),
            "keep-managed-copy"
        );
        assert_eq!(
            extension_manifest_version(&target).as_deref(),
            Some(YOETZ_CLI_VERSION)
        );
    }

    #[test]
    fn packaged_extension_source_is_anchored_to_executable_prefix() {
        let dir = TempDir::new().unwrap();
        let prefix = dir.path().join("prefix");
        let executable = prefix.join("bin").join("yoetz");
        let packaged = prefix
            .join("share")
            .join("yoetz")
            .join("extensions")
            .join("chatgpt-native");
        write_extension_source_fixture(&packaged, YOETZ_CLI_VERSION);

        assert_eq!(
            packaged_chatgpt_extension_source_dir_from_executable(&executable),
            Some(packaged.canonicalize().unwrap())
        );
    }

    #[test]
    #[serial]
    fn prepare_managed_extension_refreshes_legacy_loaded_unpacked_dir_when_present() {
        let dir = TempDir::new().unwrap();
        let source = dir.path().join("source");
        copy_current_extension_source(&source);
        let state = dir.path().join("state");
        let legacy_loaded = state.join("chrome-extension-native").join("unpacked");
        write_extension_source_fixture(&legacy_loaded, "0.5.32");
        let _source_guard = EnvGuard::set(CHATGPT_EXTENSION_DIR_ENV, &source);
        let _state_guard = EnvGuard::set("YOETZ_DIR", &state);

        let result = prepare_managed_chatgpt_extension_unlocked().unwrap();

        assert_eq!(result.extension_dir, state.join("chatgpt-native-extension"));
        assert!(result.loaded_extension_dirs.contains(&result.extension_dir));
        assert!(result.loaded_extension_dirs.contains(&legacy_loaded));
        assert_eq!(
            fs::read_to_string(legacy_loaded.join("manifest.json")).unwrap(),
            fs::read_to_string(result.extension_dir.join("manifest.json")).unwrap()
        );
        assert_eq!(
            fs::read_to_string(legacy_loaded.join("src").join("service-worker.js")).unwrap(),
            fs::read_to_string(source.join("src").join("service-worker.js")).unwrap()
        );
    }

    #[test]
    fn managed_extension_versions_are_cli_compatible_but_identity_exact() {
        let managed_version = format!("{YOETZ_CLI_VERSION}.42");
        let stale_managed_version = format!("{YOETZ_CLI_VERSION}.41");
        assert!(extension_version_skew_message(Some(&managed_version), None).is_none());
        assert!(extension_version_skew_message(Some("not-a-version"), None).is_some());

        let unstamped = managed_extension_identity_message(
            Some(YOETZ_CLI_VERSION),
            Some(YOETZ_CLI_VERSION),
            Path::new("/managed/extension"),
        )
        .unwrap();
        assert!(unstamped.contains("no stamped sync identity"));
        assert!(unstamped.contains("extension update"));

        assert!(managed_extension_identity_message(
            Some(&managed_version),
            Some(&managed_version),
            Path::new("/managed/extension")
        )
        .is_none());
        let source_copy = managed_extension_identity_message(
            Some(YOETZ_CLI_VERSION),
            Some(&managed_version),
            Path::new("/managed/extension"),
        )
        .unwrap();
        assert!(source_copy.contains("non-managed copy"));
        assert!(source_copy.contains("remove the Yoetz card"));
        assert!(source_copy.contains("Load unpacked /managed/extension"));

        let stale_copy = managed_extension_identity_message(
            Some(&stale_managed_version),
            Some(&managed_version),
            Path::new("/managed/extension"),
        )
        .unwrap();
        assert!(stale_copy.contains("stale managed copy"));
    }

    #[test]
    #[cfg(unix)]
    #[serial]
    fn recipe_instance_selection_rejects_version_skew_after_unavailable_auto_heal() {
        use std::os::unix::net::UnixListener;

        let dir = TempDir::new().unwrap();
        let _manifest_guard = EnvGuard::set(
            "YOETZ_CHROME_NATIVE_MESSAGING_DIR",
            &dir.path().join("native-hosts"),
        );
        let _state_guard = EnvGuard::set("YOETZ_DIR", &dir.path().join("state"));
        let paths = extension_paths().unwrap();
        fs::create_dir_all(&paths.instances_dir).unwrap();
        let socket = fixture_socket_path(&paths, "native_skewed", "skewed.sock");
        let _listener = UnixListener::bind(&socket).unwrap();
        write_instance_fixture(
            &paths,
            ExtensionInstanceStatus {
                native_instance_id: "native_skewed".to_string(),
                socket_path: socket,
                pid: process::id(),
                extension_instance_id: Some("ext_skewed".to_string()),
                extension_version: Some("0.5.13".to_string()),
                profile_email: None,
                profile_id: None,
                recipes: default_extension_recipes(),
                capabilities: vec![NATIVE_JOB_COMMANDS_CAPABILITY.to_string()],
                protocol_version: PROTOCOL_VERSION,
                last_seen_ms: 1,
                cooldown_until_ms: None,
            },
        );

        let result = select_recipe_instance_with_lifecycle_lock(
            &paths,
            ExtensionInstanceSelector {
                extension_instance_id: Some("ext_skewed"),
                ..ExtensionInstanceSelector::default()
            },
            "--chatgpt",
            "test recipe",
        );
        let error = match result {
            Ok(_) => panic!("version-skewed instance must be rejected"),
            Err(error) => error,
        };
        let message = format!("{error:#}");
        assert!(message.contains("refusing test recipe"));
        assert!(message.contains("automatic extension refresh did not produce"));
        assert!(message.contains("0.5.13"));
    }

    #[test]
    #[cfg(unix)]
    #[serial]
    fn wait_for_extension_version_requires_current_hello() {
        use std::os::unix::net::UnixListener;

        let dir = TempDir::new().unwrap();
        let _manifest_guard = EnvGuard::set(
            "YOETZ_CHROME_NATIVE_MESSAGING_DIR",
            &dir.path().join("native-hosts"),
        );
        let _state_guard = EnvGuard::set("YOETZ_DIR", &dir.path().join("state"));
        let paths = extension_paths().unwrap();
        fs::create_dir_all(&paths.instances_dir).unwrap();
        let socket = fixture_socket_path(&paths, "native_current", "current.sock");
        let _listener = UnixListener::bind(&socket).unwrap();
        write_instance_fixture(
            &paths,
            ExtensionInstanceStatus {
                native_instance_id: "native_current".to_string(),
                socket_path: socket,
                pid: process::id(),
                extension_instance_id: Some("ext_current".to_string()),
                extension_version: Some(YOETZ_CLI_VERSION.to_string()),
                profile_email: None,
                profile_id: None,
                recipes: default_extension_recipes(),
                capabilities: Vec::new(),
                protocol_version: PROTOCOL_VERSION,
                last_seen_ms: 1,
                cooldown_until_ms: None,
            },
        );

        let selected = wait_for_extension_version(
            &paths,
            ExtensionInstanceSelector::default(),
            YOETZ_CLI_VERSION,
        )
        .unwrap();

        assert_eq!(selected.native_instance_id, "native_current");
    }

    #[test]
    #[cfg(unix)]
    #[serial]
    fn dead_pid_instances_are_filtered_and_pruned_by_reset_path() {
        use std::os::unix::net::UnixListener;

        let dir = TempDir::new().unwrap();
        let _manifest_guard = EnvGuard::set(
            "YOETZ_CHROME_NATIVE_MESSAGING_DIR",
            &dir.path().join("native-hosts"),
        );
        let _state_guard = EnvGuard::set("YOETZ_DIR", &dir.path().join("state"));
        let paths = extension_paths().unwrap();
        fs::create_dir_all(&paths.instances_dir).unwrap();
        let socket = fixture_socket_path(&paths, "native_stale", "stale.sock");
        let _listener = UnixListener::bind(&socket).unwrap();
        let dead_pid = i32::MAX as u32;
        assert!(!process_alive(dead_pid));
        write_instance_fixture(
            &paths,
            ExtensionInstanceStatus {
                native_instance_id: "native_stale".to_string(),
                socket_path: socket,
                pid: dead_pid,
                extension_instance_id: Some("ext_stale".to_string()),
                extension_version: Some("0.4.0".to_string()),
                profile_email: Some("stale@example.com".to_string()),
                profile_id: Some("stale_profile".to_string()),
                recipes: default_extension_recipes(),
                capabilities: Vec::new(),
                protocol_version: PROTOCOL_VERSION,
                last_seen_ms: 1234,
                cooldown_until_ms: None,
            },
        );

        let payload = status().unwrap();

        assert!(payload.connected_instances.is_empty());
        assert!(!payload.hello_seen);
        assert!(paths.instances_dir.join("native_stale.json").exists());

        let pruned = prune_stale_instance_records().unwrap();

        assert_eq!(pruned, 1);
        assert!(!paths.instances_dir.join("native_stale.json").exists());
    }

    #[test]
    #[cfg(unix)]
    #[serial]
    fn instance_socket_binding_record_survives_cli_override_removal() {
        use std::os::unix::net::UnixListener;

        let dir = TempDir::new().unwrap();
        let _manifest_guard = EnvGuard::set(
            "YOETZ_CHROME_NATIVE_MESSAGING_DIR",
            &dir.path().join("native-hosts"),
        );
        let _state_guard = EnvGuard::set("YOETZ_DIR", &dir.path().join("state"));
        let explicit = dir.path().join("custom.sock");
        let socket_guard = EnvGuard::set("YOETZ_CHROME_EXTENSION_NATIVE_SOCKET", &explicit);
        let paths_with_override = extension_paths().unwrap();
        fs::create_dir_all(&paths_with_override.instances_dir).unwrap();
        let socket =
            instance_socket_path_for_base(&paths_with_override, &explicit, "native_explicit", true);
        let _listener = UnixListener::bind(&socket).unwrap();
        write_instance_fixture(
            &paths_with_override,
            ExtensionInstanceStatus {
                native_instance_id: "native_explicit".to_string(),
                socket_path: socket.clone(),
                pid: process::id(),
                extension_instance_id: Some("ext_explicit".to_string()),
                extension_version: Some(YOETZ_CLI_VERSION.to_string()),
                profile_email: None,
                profile_id: None,
                recipes: default_extension_recipes(),
                capabilities: Vec::new(),
                protocol_version: PROTOCOL_VERSION,
                last_seen_ms: 1,
                cooldown_until_ms: None,
            },
        );
        drop(socket_guard);

        let paths_without_override = extension_paths().unwrap();
        let selected = select_extension_instance(
            &paths_without_override,
            ExtensionInstanceSelector::default(),
        )
        .unwrap();
        assert_eq!(selected.native_instance_id, "native_explicit");
        assert_eq!(selected.socket_path, socket);
    }

    #[test]
    #[cfg(unix)]
    #[serial]
    fn instance_records_block_shared_fallback_until_repaired() {
        use std::os::unix::net::UnixListener;

        let dir = TempDir::new().unwrap();
        let _manifest_guard = EnvGuard::set(
            "YOETZ_CHROME_NATIVE_MESSAGING_DIR",
            &dir.path().join("native-hosts"),
        );
        let _state_guard = EnvGuard::set("YOETZ_DIR", &dir.path().join("state"));
        let paths = extension_paths().unwrap();
        fs::create_dir_all(&paths.instances_dir).unwrap();
        native_host_unix::ensure_socket_parent_path(&paths, &paths.socket_path).unwrap();
        let _shared_listener = UnixListener::bind(&paths.socket_path).unwrap();
        write_instance_fixture(
            &paths,
            ExtensionInstanceStatus {
                native_instance_id: "native_dead".to_string(),
                socket_path: fixture_socket_path(&paths, "native_dead", "dead.sock"),
                pid: i32::MAX as u32,
                extension_instance_id: Some("ext_dead".to_string()),
                extension_version: Some(YOETZ_CLI_VERSION.to_string()),
                profile_email: None,
                profile_id: None,
                recipes: default_extension_recipes(),
                capabilities: Vec::new(),
                protocol_version: PROTOCOL_VERSION,
                last_seen_ms: 1,
                cooldown_until_ms: None,
            },
        );

        let error =
            select_extension_instance(&paths, ExtensionInstanceSelector::default()).unwrap_err();
        assert!(error
            .to_string()
            .contains("refusing the legacy shared-socket fallback"));
    }

    #[test]
    #[cfg(unix)]
    #[serial]
    fn stale_shared_instance_record_is_pruned() {
        let dir = TempDir::new().unwrap();
        let _manifest_guard = EnvGuard::set(
            "YOETZ_CHROME_NATIVE_MESSAGING_DIR",
            &dir.path().join("native-hosts"),
        );
        let _state_guard = EnvGuard::set("YOETZ_DIR", &dir.path().join("state"));
        let paths = extension_paths().unwrap();
        fs::create_dir_all(&paths.instances_dir).unwrap();
        let instance = ExtensionInstanceStatus {
            native_instance_id: "native_legacy_shared".to_string(),
            socket_path: paths.socket_path.clone(),
            pid: i32::MAX as u32,
            extension_instance_id: None,
            extension_version: None,
            profile_email: None,
            profile_id: None,
            recipes: default_extension_recipes(),
            capabilities: Vec::new(),
            protocol_version: PROTOCOL_VERSION,
            last_seen_ms: 1,
            cooldown_until_ms: None,
        };
        let record_path = paths.instances_dir.join("native_legacy_shared.json");
        fs::write(
            &record_path,
            serde_json::to_string_pretty(&instance).unwrap(),
        )
        .unwrap();

        assert_eq!(prune_stale_instance_records_at(&paths), 1);
        assert!(!record_path.exists());
    }

    #[test]
    #[cfg(unix)]
    #[serial]
    fn shared_socket_fallback_requires_no_instance_records() {
        use std::os::unix::net::UnixListener;

        let dir = TempDir::new().unwrap();
        let _manifest_guard = EnvGuard::set(
            "YOETZ_CHROME_NATIVE_MESSAGING_DIR",
            &dir.path().join("native-hosts"),
        );
        let _state_guard = EnvGuard::set("YOETZ_DIR", &dir.path().join("state"));
        let paths = extension_paths().unwrap();
        native_host_unix::ensure_socket_parent_path(&paths, &paths.socket_path).unwrap();
        let _listener = UnixListener::bind(&paths.socket_path).unwrap();

        let selected =
            select_extension_instance(&paths, ExtensionInstanceSelector::default()).unwrap();
        assert_eq!(selected.native_instance_id, "legacy");
        assert_eq!(selected.socket_path, paths.socket_path);
    }

    #[test]
    #[cfg(unix)]
    #[serial]
    fn select_extension_instance_routes_by_profile_and_fails_closed_when_ambiguous() {
        use std::os::unix::net::UnixListener;

        let dir = TempDir::new().unwrap();
        let manifest_dir = dir.path().join("native-hosts");
        let state_dir = dir.path().join("state");
        let _manifest_guard = EnvGuard::set("YOETZ_CHROME_NATIVE_MESSAGING_DIR", &manifest_dir);
        let _state_guard = EnvGuard::set("YOETZ_DIR", &state_dir);
        let paths = extension_paths().unwrap();
        fs::create_dir_all(&paths.instances_dir).unwrap();
        let work_socket = fixture_socket_path(&paths, "native_work", "work.sock");
        let personal_socket = fixture_socket_path(&paths, "native_personal", "personal.sock");
        let _work_listener = UnixListener::bind(&work_socket).unwrap();
        let _personal_listener = UnixListener::bind(&personal_socket).unwrap();
        write_instance_fixture(
            &paths,
            ExtensionInstanceStatus {
                native_instance_id: "native_work".to_string(),
                socket_path: work_socket.clone(),
                pid: process::id(),
                extension_instance_id: Some("ext_work".to_string()),
                extension_version: Some("0.4.0".to_string()),
                profile_email: Some("work@example.com".to_string()),
                profile_id: Some("work_profile".to_string()),
                recipes: default_extension_recipes(),
                capabilities: Vec::new(),
                protocol_version: PROTOCOL_VERSION,
                last_seen_ms: 2,
                cooldown_until_ms: None,
            },
        );
        write_instance_fixture(
            &paths,
            ExtensionInstanceStatus {
                native_instance_id: "native_personal".to_string(),
                socket_path: personal_socket.clone(),
                pid: process::id(),
                extension_instance_id: Some("ext_personal".to_string()),
                extension_version: Some("0.4.0".to_string()),
                profile_email: Some("personal@example.com".to_string()),
                profile_id: Some("personal_profile".to_string()),
                recipes: default_extension_recipes(),
                capabilities: Vec::new(),
                protocol_version: PROTOCOL_VERSION,
                last_seen_ms: 1,
                cooldown_until_ms: None,
            },
        );

        fs::write(
            paths.instances_dir.join("native_malformed.json"),
            "{\"native_instance_id\":",
        )
        .unwrap();
        let err =
            select_extension_instance(&paths, ExtensionInstanceSelector::default()).unwrap_err();
        assert!(err
            .to_string()
            .contains("unreadable or non-canonical instance record"));
        fs::remove_file(paths.instances_dir.join("native_malformed.json")).unwrap();

        let shared_socket = paths.socket_path.clone();
        native_host_unix::ensure_socket_parent_path(&paths, &shared_socket).unwrap();
        let _shared_listener = UnixListener::bind(&shared_socket).unwrap();
        write_instance_fixture(
            &paths,
            ExtensionInstanceStatus {
                native_instance_id: "native_shared".to_string(),
                socket_path: shared_socket,
                pid: process::id(),
                extension_instance_id: Some("ext_shared".to_string()),
                extension_version: Some("0.4.0".to_string()),
                profile_email: Some("shared@example.com".to_string()),
                profile_id: Some("shared_profile".to_string()),
                recipes: default_extension_recipes(),
                capabilities: Vec::new(),
                protocol_version: PROTOCOL_VERSION,
                last_seen_ms: 3,
                cooldown_until_ms: None,
            },
        );
        let err =
            select_extension_instance(&paths, ExtensionInstanceSelector::default()).unwrap_err();
        assert!(err
            .to_string()
            .contains("unreadable or non-canonical instance record"));
        fs::remove_file(paths.instances_dir.join("native_shared.json")).unwrap();

        let err =
            select_extension_instance(&paths, ExtensionInstanceSelector::default()).unwrap_err();
        assert!(err
            .to_string()
            .contains("multiple connected extension profiles"));

        let selected = select_extension_instance(
            &paths,
            ExtensionInstanceSelector {
                profile_email: Some("WORK@EXAMPLE.COM"),
                ..ExtensionInstanceSelector::default()
            },
        )
        .unwrap();
        assert_eq!(selected.native_instance_id, "native_work");
        assert_eq!(selected.socket_path, work_socket);
    }

    #[test]
    #[cfg(unix)]
    #[serial]
    fn select_extension_instance_routes_by_stable_instance_id_when_email_is_unknown() {
        use std::os::unix::net::UnixListener;

        let dir = TempDir::new().unwrap();
        let manifest_dir = dir.path().join("native-hosts");
        let state_dir = dir.path().join("state");
        let _manifest_guard = EnvGuard::set("YOETZ_CHROME_NATIVE_MESSAGING_DIR", &manifest_dir);
        let _state_guard = EnvGuard::set("YOETZ_DIR", &state_dir);
        let paths = extension_paths().unwrap();
        fs::create_dir_all(&paths.instances_dir).unwrap();
        let work_socket = fixture_socket_path(&paths, "native_work", "work.sock");
        let personal_socket = fixture_socket_path(&paths, "native_personal", "personal.sock");
        let _work_listener = UnixListener::bind(&work_socket).unwrap();
        let _personal_listener = UnixListener::bind(&personal_socket).unwrap();
        write_instance_fixture(
            &paths,
            ExtensionInstanceStatus {
                native_instance_id: "native_work".to_string(),
                socket_path: work_socket.clone(),
                pid: process::id(),
                extension_instance_id: Some("ext_work".to_string()),
                extension_version: Some("0.4.0".to_string()),
                profile_email: None,
                profile_id: None,
                recipes: default_extension_recipes(),
                capabilities: Vec::new(),
                protocol_version: PROTOCOL_VERSION,
                last_seen_ms: 2,
                cooldown_until_ms: None,
            },
        );
        write_instance_fixture(
            &paths,
            ExtensionInstanceStatus {
                native_instance_id: "native_personal".to_string(),
                socket_path: personal_socket,
                pid: process::id(),
                extension_instance_id: Some("ext_personal".to_string()),
                extension_version: Some("0.4.0".to_string()),
                profile_email: None,
                profile_id: None,
                recipes: default_extension_recipes(),
                capabilities: Vec::new(),
                protocol_version: PROTOCOL_VERSION,
                last_seen_ms: 1,
                cooldown_until_ms: None,
            },
        );

        let selected = select_extension_instance(
            &paths,
            ExtensionInstanceSelector {
                extension_instance_id: Some("ext_work"),
                ..ExtensionInstanceSelector::default()
            },
        )
        .unwrap();

        assert_eq!(selected.native_instance_id, "native_work");
        assert_eq!(selected.socket_path, work_socket);
    }

    #[test]
    #[cfg(unix)]
    #[serial]
    fn extension_update_targets_every_connected_profile_without_a_selector() {
        use std::os::unix::net::UnixListener;

        let dir = TempDir::new().unwrap();
        let manifest_dir = dir.path().join("native-hosts");
        let state_dir = dir.path().join("state");
        let _manifest_guard = EnvGuard::set("YOETZ_CHROME_NATIVE_MESSAGING_DIR", &manifest_dir);
        let _state_guard = EnvGuard::set("YOETZ_DIR", &state_dir);
        let paths = extension_paths().unwrap();
        fs::create_dir_all(&paths.instances_dir).unwrap();
        let mut listeners = Vec::new();
        for (native_id, extension_id, socket_name) in [
            ("native_work", "ext_work", "work.sock"),
            ("native_personal", "ext_personal", "personal.sock"),
        ] {
            let socket = fixture_socket_path(&paths, native_id, socket_name);
            listeners.push(UnixListener::bind(&socket).unwrap());
            write_instance_fixture(
                &paths,
                ExtensionInstanceStatus {
                    native_instance_id: native_id.to_string(),
                    socket_path: socket,
                    pid: process::id(),
                    extension_instance_id: Some(extension_id.to_string()),
                    extension_version: Some("0.4.0".to_string()),
                    profile_email: None,
                    profile_id: None,
                    recipes: default_extension_recipes(),
                    capabilities: Vec::new(),
                    protocol_version: PROTOCOL_VERSION,
                    last_seen_ms: 1,
                    cooldown_until_ms: None,
                },
            );
        }

        let targets =
            extension_update_targets(&paths, ExtensionInstanceSelector::default()).unwrap();

        let ids = targets
            .iter()
            .map(|target| target.extension_instance_id.as_deref().unwrap())
            .collect::<Vec<_>>();
        assert_eq!(ids, ["ext_personal", "ext_work"]);
    }

    #[test]
    fn validate_bundle_rejects_oversized_files() {
        let dir = TempDir::new().unwrap();
        let path = dir.path().join("bundle.md");
        fs::write(&path, vec![b'x'; (MAX_FILE_BYTES + 1) as usize]).unwrap();
        let err = validate_bundle_path(&path).unwrap_err();
        assert!(err
            .to_string()
            .contains("above chrome-extension-native limit"));
    }

    #[test]
    fn validate_bundle_canonicalizes_relative_path_before_job_start() {
        let cwd = env::current_dir().unwrap();
        let dir = tempfile::Builder::new()
            .prefix("yoetz-relative-bundle-")
            .tempdir_in(&cwd)
            .unwrap();
        let path = dir.path().join("bundle.md");
        fs::write(&path, "review me").unwrap();
        let relative = path.strip_prefix(&cwd).unwrap();

        let bundle = validate_bundle_path(relative).unwrap();

        assert!(bundle.path.is_absolute());
        assert_eq!(bundle.path, fs::canonicalize(&path).unwrap());
    }

    #[test]
    #[cfg(unix)]
    fn attach_files_stream_as_one_manifest_and_hash_with_the_prompt() {
        let dir = TempDir::new().unwrap();
        let first = dir.path().join("part1.zip");
        let second = dir.path().join("part2.zip");
        fs::write(&first, b"abc").unwrap();
        fs::write(&second, b"de").unwrap();
        let files = recipe_upload_files(Some(&first), std::slice::from_ref(&second)).unwrap();
        let spec = ChatgptRecipeSpec {
            bundle_path: Some(first.clone()),
            attach_paths: vec![second.clone()],
            model: crate::chatgpt_recipe::CHATGPT_LATEST_CHAT_PRO_MODEL.to_string(),
            model_strategy: crate::chatgpt_recipe::ChatgptModelStrategy::Select,
            prompt: "review".to_string(),
            browser_context_id: None,
            profile_email: None,
            extension_instance_id: None,
            extension_profile_id: None,
            conversation_id: None,
            run_id: "run-attach".to_string(),
            wait_timeout_ms: 10_000,
            wait_interval_ms: 1_000,
            upload_timeout_ms: 2_000,
            send_timeout_ms: 3_000,
            close_tab_on_complete: true,
        };
        let start = ProtocolEnvelope::new(
            "job_start",
            Some("job_attach".to_string()),
            Some("run-attach".to_string()),
            chatgpt_job_start_payload(&spec, &files),
        );

        let (forwarded, upload) = native_host_unix::prepare_local_message(start).unwrap();
        let mut client = native_host_unix::test_client("job_attach", 0);
        client.upload = upload;
        let mut next_chunk = || native_host_unix::next_bundle_chunk_envelope(&mut client).unwrap();
        let chunk = next_chunk().expect("one chunk").payload;

        assert_eq!(
            forwarded.payload["attachments"],
            json!([
                {"filename": "part1.zip", "mime_type": "application/zip", "bytes": 3},
                {"filename": "part2.zip", "mime_type": "application/zip", "bytes": 2},
            ])
        );
        assert_eq!(forwarded.payload["bundle_size"], 5);
        assert!(forwarded.payload.get("bundle_path").is_none());
        assert!(next_chunk().is_none());
        assert_eq!(chunk["total_bytes"], 5);
        assert_eq!(chunk["bytes_base64"], "YWJjZGU=");

        // One file hashes as before --attach existed; a second file changes it.
        let legacy_one_file_hash = {
            let mut hasher = Sha256::new();
            hasher.update(b"review");
            hasher.update([0]);
            hasher.update(hex::encode(Sha256::digest(b"abc")).as_bytes());
            hex::encode(hasher.finalize())
        };
        let one =
            crate::followup::compute_prompt_hash("review", std::slice::from_ref(&first)).unwrap();
        let two = crate::followup::compute_prompt_hash("review", &[first, second]).unwrap();
        assert_eq!(one, legacy_one_file_hash);
        assert_ne!(two, one);
    }

    #[test]
    #[cfg(unix)]
    fn unmarked_ready_for_file_mid_stream_does_not_restart_the_upload() {
        // yz-91o: only an EPOCH-bearing ready_for_file replays (and only a
        // strictly newer epoch adopts). A bare ready_for_file arriving while
        // the client is already streaming must be ignored, never treated as a
        // restart, or the client would resend bytes the worker never asked for.
        let bare = ProtocolEnvelope::new(
            "job_progress",
            Some("job_bare".to_string()),
            Some("run_bare".to_string()),
            json!({ "phase": "ready_for_file" }),
        );
        assert!(
            !native_host_unix::should_replay_upload_from_start(&bare),
            "a ready_for_file without `restored` must never trigger a replay"
        );
    }

    #[test]
    #[cfg(unix)]
    fn upload_restart_marker_carries_the_generation_the_client_stamps() {
        // yz-y5p: a restarted ready_for_file carries the worker's bumped
        // upload_generation; the client adopts it so the restarted stream is
        // distinguishable from the one the restart abandoned. A ready_for_file
        // without the marker keeps generation 0 (the ordinary first-start case),
        // so an old worker and a new client still agree.
        let restarted = ProtocolEnvelope::new(
            "job_progress",
            Some("job_restart".to_string()),
            Some("run_restart".to_string()),
            json!({
                "phase": "ready_for_file",
                "restored": true,
                "upload_restarted": true,
                "resume_from_chunk": 0,
                "upload_generation": 3,
            }),
        );
        let plain = ProtocolEnvelope::new(
            "job_progress",
            Some("job_plain".to_string()),
            Some("run_plain".to_string()),
            json!({ "phase": "ready_for_file" }),
        );

        assert!(native_host_unix::should_replay_upload_from_start(
            &restarted
        ));
        assert_eq!(
            native_host_unix::upload_generation_of(&restarted),
            3,
            "the client must adopt the worker's upload generation"
        );
        assert_eq!(
            native_host_unix::upload_generation_of(&plain),
            0,
            "a ready_for_file without the marker stays at generation 0"
        );
    }

    #[test]
    #[cfg(unix)]
    fn newer_epoch_replay_adopts_generation_and_rewinds_stream() {
        // yz-91o (i), review finding 3 (round 2): the test calls the REAL
        // production transition (apply_upload_replay_if_newer) — the same
        // function the envelope router executes. A production-only mutation
        // (unconditional adoption, > flipped to >=, rewind removed, adoption
        // removed) changes what these assertions observe.
        let replay = ProtocolEnvelope::new(
            "job_progress",
            Some("job_epoch_newer".to_string()),
            Some("run_job_epoch_newer".to_string()),
            json!({
                "phase": "ready_for_file",
                "restored": true,
                "upload_restarted": true,
                "resume_from_chunk": 0,
                "upload_generation": 5,
            }),
        );
        let mut client = native_host_unix::test_client("job_epoch_newer", 2);
        client.run_id = Some("run_job_epoch_newer".to_string());
        client.upload_generation = 1;

        native_host_unix::apply_upload_replay_if_newer(&mut client, &replay, "job_epoch_newer");
        assert_eq!(
            client.upload_generation, 5,
            "the new generation must be held"
        );
        assert_eq!(client.next_chunk, 0, "the stream must rewind to chunk 0");
        // Next send must schedule chunk 0 exactly once (the replay took effect).
        let dir = TempDir::new().unwrap();
        let bundle = dir.path().join("bundle.md");
        fs::write(&bundle, "review").unwrap();
        client.upload = native_host_unix::JobUpload::Checked(
            native_host_unix::CheckedUpload::new(validate_upload_files(&[bundle]).unwrap())
                .unwrap(),
        );
        let chunk = native_host_unix::next_bundle_chunk_envelope(&mut client)
            .unwrap()
            .expect("chunk 0 scheduled");
        assert_eq!(
            chunk.payload.get("sequence").and_then(Value::as_u64),
            Some(0),
            "the replayed stream must start at chunk 0"
        );
        assert_eq!(
            chunk
                .payload
                .get("upload_generation")
                .and_then(Value::as_u64),
            Some(5),
            "the replayed chunk must carry the adopted generation"
        );
    }

    #[test]
    #[cfg(unix)]
    fn older_epoch_replay_does_not_adopt_generation_or_rewind_stream() {
        // yz-91o (ii), review finding 3 (round 2): an OLDER announcement must
        // leave the production client state untouched — no rewind, no
        // adoption. Making production adoption unconditional must fail here.
        let stale = ProtocolEnvelope::new(
            "job_progress",
            Some("job_epoch_old".to_string()),
            Some("run_job_epoch_old".to_string()),
            json!({
                "phase": "ready_for_file",
                "restored": true,
                "upload_restarted": true,
                "resume_from_chunk": 0,
                "upload_generation": 3,
            }),
        );
        let mut client = native_host_unix::test_client("job_epoch_old", 2); // mid-stream: next_chunk 2
        client.run_id = Some("run_job_epoch_old".to_string());
        client.upload_generation = 5;

        native_host_unix::apply_upload_replay_if_newer(&mut client, &stale, "job_epoch_old");
        assert_eq!(client.upload_generation, 5, "held generation unchanged");
        assert_eq!(
            client.next_chunk, 2,
            "mid-stream cursor unchanged — no rewind"
        );
    }

    #[test]
    #[cfg(unix)]
    fn same_epoch_replay_is_not_newer_so_stream_is_left_alone() {
        // yz-91o (iii), review finding 3 (round 2): a REPEATED same-generation
        // restored announcement must leave the production client state
        // untouched. Flipping the production comparison to >= must fail here.
        let repeat = ProtocolEnvelope::new(
            "job_progress",
            Some("job_epoch_repeat".to_string()),
            Some("run_job_epoch_repeat".to_string()),
            json!({
                "phase": "ready_for_file",
                "restored": true,
                "upload_restarted": true,
                "resume_from_chunk": 0,
                "upload_generation": 2,
            }),
        );
        let mut client = native_host_unix::test_client("job_epoch_repeat", 2); // mid-stream on epoch 2
        client.run_id = Some("run_job_epoch_repeat".to_string());
        client.upload_generation = 2;

        native_host_unix::apply_upload_replay_if_newer(&mut client, &repeat, "job_epoch_repeat");
        assert_eq!(client.upload_generation, 2, "held generation unchanged");
        assert_eq!(
            client.next_chunk, 2,
            "mid-stream cursor unchanged — no rewind, no second sender"
        );
    }

    #[test]
    #[cfg(unix)]
    fn restored_ready_for_file_replays_upload_from_start() {
        // yz-91o (claude's design B5): the EPOCH is the replay trigger. A
        // ready_for_file carrying upload_generation replays (newer wins,
        // per apply_upload_replay_if_newer); one without a generation does
        // not. restored/upload_restarted are informational only.
        let restored = ProtocolEnvelope::new(
            "job_progress",
            Some("job_restore".to_string()),
            Some("run_restore".to_string()),
            json!({
                "phase": "ready_for_file",
                "restored": true,
                "upload_generation": 3,
            }),
        );
        let fresh = ProtocolEnvelope::new(
            "job_progress",
            Some("job_fresh".to_string()),
            Some("run_fresh".to_string()),
            json!({
                "phase": "ready_for_file",
            }),
        );
        let marked_but_unnumbered = ProtocolEnvelope::new(
            "job_progress",
            Some("job_marked".to_string()),
            Some("run_marked".to_string()),
            json!({
                "phase": "ready_for_file",
                "restored": true,
                "upload_restarted": true,
            }),
        );

        assert!(native_host_unix::should_replay_upload_from_start(&restored));
        assert!(!native_host_unix::should_replay_upload_from_start(&fresh));
        assert!(
            !native_host_unix::should_replay_upload_from_start(&marked_but_unnumbered),
            "markers without an epoch are informational only — no replay"
        );
    }

    #[test]
    fn canary_response_validation_requires_exact_ok() {
        validate_canary_response("OK\n").unwrap();
        let err = validate_canary_response("OK.").unwrap_err();
        assert!(err.to_string().contains("expected exact response `OK`"));
    }

    #[cfg(unix)]
    fn fixture_socket_path(
        paths: &ExtensionPaths,
        native_instance_id: &str,
        base_name: &str,
    ) -> PathBuf {
        let base = paths
            .state_dir
            .parent()
            .expect("extension state parent")
            .join(base_name);
        instance_socket_path_for_base(paths, &base, native_instance_id, true)
    }

    fn fixture_socket_base_path(
        paths: &ExtensionPaths,
        instance: &ExtensionInstanceStatus,
    ) -> PathBuf {
        let suffix = format!("-{}", instance.native_instance_id);
        let Some(file_name) = instance
            .socket_path
            .file_name()
            .and_then(|value| value.to_str())
        else {
            return paths.socket_path.clone();
        };
        file_name
            .strip_suffix(&suffix)
            .map(|base_name| instance.socket_path.with_file_name(base_name))
            .unwrap_or_else(|| paths.socket_path.clone())
    }

    fn write_instance_fixture(paths: &ExtensionPaths, instance: ExtensionInstanceStatus) {
        let path = paths
            .instances_dir
            .join(format!("{}.json", instance.native_instance_id));
        let mut value = serde_json::to_value(&instance).unwrap();
        let object = value.as_object_mut().unwrap();
        object.insert(
            "socket_binding_version".to_string(),
            json!(INSTANCE_SOCKET_BINDING_VERSION),
        );
        object.insert(
            "socket_base_path".to_string(),
            json!(fixture_socket_base_path(paths, &instance)),
        );
        fs::write(path, serde_json::to_string_pretty(&value).unwrap()).unwrap();
    }

    fn write_extension_source_fixture(path: &Path, version: &str) {
        fs::create_dir_all(path.join("src")).unwrap();
        fs::create_dir_all(path.join("icons")).unwrap();
        fs::write(
            path.join("manifest.json"),
            format!(r#"{{"version":"{version}"}}"#),
        )
        .unwrap();
        // The release-package allow-list (#484) requires every file below;
        // copy_extension_dir_contents fails on any missing entry.
        fs::write(path.join("native-host-manifest.template.json"), "{}\n").unwrap();
        fs::write(path.join("popup.html"), "<!doctype html>\n").unwrap();
        fs::write(path.join("popup.js"), "// popup\n").unwrap();
        fs::write(
            path.join("src").join("service-worker.js"),
            format!("service-worker:{version}"),
        )
        .unwrap();
        fs::write(
            path.join("src").join("content-script.js"),
            format!("content-script:{version}"),
        )
        .unwrap();
        fs::write(path.join("icons").join("icon-16.png"), b"icon").unwrap();
    }

    fn copy_current_extension_source(path: &Path) {
        let checkout = PathBuf::from(env!("CARGO_MANIFEST_DIR"))
            .join("..")
            .join("..")
            .join("extensions/chatgpt-native");
        copy_extension_dir_contents(&checkout, path).unwrap();
    }

    #[test]
    fn job_error_phase_is_terminal_only_after_side_effects() {
        let pre_effect = job_error(ProtocolEnvelope::new(
            "job_error",
            Some("job_pre".to_string()),
            Some("run_pre".to_string()),
            json!({
                "message": "file input missing before upload",
                "phase": "upload",
                "side_effect_started": false,
            }),
        ));
        assert!(crate::chatgpt_recipe::terminal_fallback_phase(&pre_effect).is_none());

        let post_effect = job_error(ProtocolEnvelope::new(
            "job_error",
            Some("job_post".to_string()),
            Some("run_post".to_string()),
            json!({
                "message": "send failed after upload",
                "phase": "send",
                "side_effect_started": true,
            }),
        ));
        assert_eq!(
            crate::chatgpt_recipe::terminal_fallback_phase(&post_effect),
            Some(ChatgptTransportPhase::Send)
        );
    }

    #[test]
    fn job_error_conversation_failures_surface_actionable_context() {
        let err = job_error(ProtocolEnvelope::new(
            "job_error",
            Some("job_conv".to_string()),
            Some("run_conv".to_string()),
            json!({
                "code": "conversation_unavailable",
                "message": "ChatGPT conversation is unavailable",
                "phase": "upload",
                "side_effect_started": false,
                "requested_conversation_id": "conv-404",
                "current_url": "https://chatgpt.com/c/conv-404?_yoetz=run_conv",
                "inspect_command": "yoetz browser extension inspect --chatgpt --run-id run_conv",
            }),
        ));
        let text = format!("{err:#}");

        assert!(text.contains("requested conversation conv-404"));
        assert!(text.contains("current URL https://chatgpt.com/c/conv-404?_yoetz=run_conv"));
        assert!(text.contains("phase upload"));
        assert!(text.contains("yoetz browser extension inspect --chatgpt --run-id run_conv"));
        assert!(is_conversation_job_error(&err));
        assert!(format!(
            "{:#}",
            with_thread_conversation_recovery_hint(err, Some("review-pr-341"))
        )
        .contains("--thread review-pr-341 --fresh"));
    }

    #[test]
    fn job_error_non_conversation_failures_surface_inspect_context() {
        let err = job_error(ProtocolEnvelope::new(
            "job_error",
            Some("job_ready".to_string()),
            Some("run_ready".to_string()),
            json!({
                "code": "extension_error",
                "message": "Yoetz content script did not become ready in ChatGPT tab 920272522",
                "phase": "upload",
                "side_effect_started": true,
                "tab_id": 920272522,
                "inspect_command": "yoetz browser extension inspect --chatgpt --run-id run_ready",
            }),
        ));
        let text = format!("{err:#}");

        assert!(text.contains("Yoetz content script did not become ready"));
        assert!(text.contains("tab 920272522"));
        assert!(text.contains("phase upload"));
        assert!(text.contains("yoetz browser extension inspect --chatgpt --run-id run_ready"));
        assert!(!is_conversation_job_error(&err));
        assert_eq!(
            crate::chatgpt_recipe::terminal_fallback_phase(&err),
            Some(ChatgptTransportPhase::Upload)
        );
        assert!(!format!(
            "{:#}",
            with_thread_conversation_recovery_hint(err, Some("review-pr-341"))
        )
        .contains("--fresh"));
    }

    #[test]
    fn dump_picker_html_run_bails_on_non_chatgpt_recipe_before_side_effects() {
        // gh-490 / fold 8: --dump-picker-html is ChatGPT-only. The bail must
        // happen before any native-messaging round-trip (no side effects on a
        // Claude/Gemini tab), and the error names the refused recipe.
        let tmp = TempDir::new().expect("temp dir");
        let out = tmp.path().join("picker.html");
        let selector = ExtensionInstanceSelector {
            profile_email: None,
            extension_instance_id: None,
            extension_profile_id: None,
        };
        let err = dump_picker_html_run(
            Some("run-490"),
            None,
            &out,
            false,
            false,
            selector,
            BuiltinWebRecipe::Claude,
        )
        .unwrap_err();
        let text = format!("{err:#}");
        assert!(text.contains("dump-picker is only supported with --chatgpt"));
        // No file written on the bail path.
        assert!(!out.exists());
    }

    #[test]
    fn finalize_picker_capture_writes_file_and_envelope_from_stubbed_response() {
        // gh-490 / fold 7: happy path — a stubbed job_complete envelope (html +
        // opened_by_us + closed_after_dump) yields a written file and a JSON
        // envelope with the UTF-8 byte count, without the native-messaging
        // socket harness.
        let tmp = TempDir::new().expect("temp dir");
        let out = tmp.path().join("picker.html");
        let html = "<div role=\"menu\" data-state=\"open\">Latest</div>";
        let payload = json!({
            "status": "job_complete",
            "html": html,
            "opened_by_us": true,
            "closed_after_dump": true
        });
        let result =
            finalize_picker_capture(&out, &payload, "run-490-happy", BuiltinWebRecipe::Chatgpt)
                .expect("finalize");
        assert_eq!(result["status"], "ok");
        assert_eq!(result["bytes"], json!(html.len()));
        assert_eq!(result["opened_by_us"], true);
        assert_eq!(result["closed_after_dump"], true);
        assert_eq!(result["run_id"], "run-490-happy");
        assert!(out.exists());
        assert_eq!(fs::read_to_string(&out).unwrap(), html);
    }

    #[test]
    fn finalize_conversation_capture_never_propagates_extracted_text() {
        // yz-d8i: the capture text is unredacted prose — it must never reach
        // the CLI envelope (which lands on disk via maybe_write_output), even
        // if a hostile or stale extension still puts it on the wire. The
        // finalize reads counts only; extract-then-drop is the contract.
        let tmp = TempDir::new().expect("temp dir");
        let out = tmp.path().join("conversation.html");
        let html = "<main><div class=\"markdown\">the recovered answer</div></main>";
        let payload = json!({
            "status": "job_complete",
            "html": html,
            "bytes": html.len(),
            "conversation_id": "conv-d8i",
            "extracted_text": "wire-only prose marker 7q3f: must not reach the envelope",
            "extraction_method": "assistant_dom_fallback",
            "extracted_chars": 19_u64,
            "raw_inner_text_chars": 10_449_u64,
            "redactions": 0_u64,
            "tab_id": 12_u64,
            "url": "https://chatgpt.com/c/run?next=%2Fsettings&_yoetz=run_d8i"
        });
        let result =
            finalize_conversation_capture(&out, &payload, "run-d8i", BuiltinWebRecipe::Chatgpt)
                .expect("finalize");
        assert_eq!(result["status"], "ok");
        assert_eq!(result["extracted_chars"], 19);
        assert_eq!(result["extraction_method"], "assistant_dom_fallback");
        assert!(
            result.get("extracted_text").is_none(),
            "the CLI envelope must never carry the extracted text"
        );
        let serialized = result.to_string();
        assert!(
            !serialized.contains("wire-only prose marker"),
            "no wire text may leak into the CLI envelope: {serialized}"
        );
        // The written capture file is the sanitized HTML only.
        assert_eq!(fs::read_to_string(&out).unwrap(), html);
    }
    // yz-er5: unit tests for check_recipe_cooldown pure function
    fn test_instance(cooldowns: Option<Value>) -> ExtensionInstanceStatus {
        ExtensionInstanceStatus {
            native_instance_id: "test".to_string(),
            socket_path: PathBuf::from("/tmp/test.sock"),
            pid: 12345,
            extension_instance_id: Some("ext_test".to_string()),
            extension_version: Some("0.5.72".to_string()),
            profile_email: Some("test@example.com".to_string()),
            profile_id: Some("profile_test".to_string()),
            recipes: default_extension_recipes(),
            capabilities: Vec::new(),
            protocol_version: PROTOCOL_VERSION,
            last_seen_ms: 1000,
            cooldown_until_ms: cooldowns,
        }
    }

    #[test]
    fn yz_er5_check_recipe_cooldown_active() {
        let now = 1000u128;
        let until = 5000u64;
        let instance = test_instance(Some(json!({"chatgpt": until})));
        let (active, until_ms, remaining) = check_recipe_cooldown(&instance, "chatgpt", now);
        assert!(active);
        assert_eq!(until_ms, Some(until as u128));
        assert_eq!(remaining, 4000);
    }

    #[test]
    fn yz_er5_check_recipe_cooldown_expired() {
        let now = 10000u128;
        let until = 5000u64;
        let instance = test_instance(Some(json!({"chatgpt": until})));
        let (active, until_ms, remaining) = check_recipe_cooldown(&instance, "chatgpt", now);
        assert!(!active);
        assert_eq!(until_ms, Some(until as u128));
        assert_eq!(remaining, 0);
    }

    #[test]
    fn yz_er5_check_recipe_cooldown_missing_recipe() {
        let now = 1000u128;
        let instance = test_instance(Some(json!({"claude": 5000u64})));
        let (active, until_ms, remaining) = check_recipe_cooldown(&instance, "chatgpt", now);
        assert!(!active);
        assert_eq!(until_ms, None);
        assert_eq!(remaining, 0);
    }

    #[test]
    fn yz_er5_check_recipe_cooldown_no_cooldowns() {
        let now = 1000u128;
        let instance = test_instance(None);
        let (active, until_ms, remaining) = check_recipe_cooldown(&instance, "chatgpt", now);
        assert!(!active);
        assert_eq!(until_ms, None);
        assert_eq!(remaining, 0);
    }

    #[test]
    fn yz_er5_check_recipe_cooldown_null_value() {
        let now = 1000u128;
        let instance = test_instance(Some(json!({"chatgpt": Value::Null})));
        let (active, until_ms, remaining) = check_recipe_cooldown(&instance, "chatgpt", now);
        assert!(!active);
        assert_eq!(until_ms, None);
        assert_eq!(remaining, 0);
    }

    #[test]
    fn yz_er5_ensure_recipe_not_in_cooldown_allows_when_inactive() {
        let instance = test_instance(None);
        assert!(ensure_recipe_not_in_cooldown(&instance, "chatgpt").is_ok());
    }

    #[test]
    fn yz_er5_ensure_recipe_not_in_cooldown_refuses_when_active() {
        let now = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap_or_default()
            .as_millis();
        let until = now + 60000;
        let instance = test_instance(Some(json!({"chatgpt": until})));
        let result = ensure_recipe_not_in_cooldown(&instance, "chatgpt");
        assert!(result.is_err());
        let msg = format!("{}", result.unwrap_err());
        assert!(msg.contains("rate_limit_cooldown_active"), "msg: {msg}");
    }
}

#[cfg(test)]
mod yz_eld_tests {
    use super::*;

    #[test]
    fn parse_active_jobs_reads_full_listing_payload() {
        let payload = json!({
            "response": "active_jobs",
            "jobs": [
                {
                    "job_id": "job_1",
                    "run_id": "run_1",
                    "recipe": "chatgpt",
                    "status": "waiting_response",
                    "phase": "wait_response",
                    "started_at": 1767000000000_u64,
                    "started_at_iso": "2025-12-29T00:00:00.000Z",
                    "tab_id": 42_i64,
                    "conversation_id": "conv_1",
                    "inspect_command": "yoetz browser extension inspect --chatgpt --run-id run_1"
                },
                {
                    "job_id": "job_2",
                    "run_id": "run_2",
                    "recipe": "claude",
                    "status": "uploading_file"
                }
            ]
        });
        let jobs = parse_active_jobs(&payload);
        assert_eq!(jobs.len(), 2);
        assert_eq!(jobs[0].job_id, "job_1");
        assert_eq!(jobs[0].run_id, "run_1");
        assert_eq!(jobs[0].recipe, "chatgpt");
        assert_eq!(jobs[0].status.as_deref(), Some("waiting_response"));
        assert_eq!(jobs[0].phase.as_deref(), Some("wait_response"));
        assert_eq!(jobs[0].started_at, Some(1_767_000_000_000));
        assert_eq!(jobs[0].tab_id, Some(42));
        assert_eq!(jobs[0].conversation_id.as_deref(), Some("conv_1"));
        assert_eq!(
            jobs[0].inspect_command.as_deref(),
            Some("yoetz browser extension inspect --chatgpt --run-id run_1")
        );
        assert_eq!(jobs[1].status.as_deref(), Some("uploading_file"));
        assert_eq!(jobs[1].phase, None);
        assert_eq!(jobs[1].tab_id, None);
    }

    #[test]
    fn parse_active_jobs_defaults_and_skips_malformed_entries() {
        // Missing payload / missing jobs array degrade to empty, not an error.
        assert!(parse_active_jobs(&json!({})).is_empty());
        assert!(parse_active_jobs(&json!({ "jobs": "not-an-array" })).is_empty());
        // Entries missing job_id or run_id are skipped; recipe defaults to chatgpt.
        let jobs = parse_active_jobs(&json!({
            "jobs": [
                { "run_id": "run_missing_job" },
                { "job_id": "job_missing_run" },
                { "job_id": "job_ok", "run_id": "run_ok" }
            ]
        }));
        assert_eq!(jobs.len(), 1);
        assert_eq!(jobs[0].job_id, "job_ok");
        assert_eq!(jobs[0].recipe, "chatgpt");
    }

    #[test]
    fn active_extension_job_round_trips_through_status_json() {
        let job = ActiveExtensionJob {
            job_id: "job_json".to_string(),
            run_id: "run_json".to_string(),
            recipe: "chatgpt".to_string(),
            status: Some("waiting_response".to_string()),
            phase: Some("wait_response".to_string()),
            started_at: Some(1_767_000_000_000),
            started_at_iso: Some("2025-12-29T00:00:00.000Z".to_string()),
            tab_id: Some(7),
            conversation_id: Some("conv_json".to_string()),
            inspect_command: Some(
                "yoetz browser extension inspect --chatgpt --run-id run_json".to_string(),
            ),
        };
        let status = ExtensionStatus {
            status: "connected",
            native_host_name: NATIVE_HOST_NAME,
            extension_id: EXTENSION_ID,
            hello_seen: true,
            extension_version: None,
            extension_instance_id: None,
            extension_profile_email: None,
            extension_profile_id: None,
            manifest_path: PathBuf::from("/tmp/manifest.json"),
            manifest_installed: true,
            wrapper_path: PathBuf::from("/tmp/wrapper.sh"),
            wrapper_installed: true,
            socket_path: PathBuf::from("/tmp/yoetz.sock"),
            socket_reachable: true,
            token_path: PathBuf::from("/tmp/token"),
            token_present: true,
            status_path: PathBuf::from("/tmp/status.json"),
            status_file_present: true,
            connected_instances: Vec::new(),
            active_jobs: vec![job],
            sw_telemetry: None,
            recipes: vec!["chatgpt".to_string()],
            claude_ready: false,
            gemini_ready: false,
            protocol_version: PROTOCOL_VERSION,
            detail: "test".to_string(),
        };
        let serialized = serde_json::to_value(&status).unwrap();
        let active = serialized
            .get("active_jobs")
            .and_then(Value::as_array)
            .expect("active_jobs must serialize");
        assert_eq!(active.len(), 1);
        assert_eq!(active[0]["run_id"], "run_json");
        assert_eq!(active[0]["phase"], "wait_response");
        assert_eq!(active[0]["tab_id"], 7);
        assert_eq!(
            active[0]["inspect_command"],
            "yoetz browser extension inspect --chatgpt --run-id run_json"
        );
        // Round trip through JSON keeps the job data.
        let parsed: serde_json::Map<String, Value> = serde_json::from_value(serialized).unwrap();
        let round_tripped: Vec<ActiveExtensionJob> =
            serde_json::from_value(parsed.get("active_jobs").cloned().unwrap()).unwrap();
        assert_eq!(round_tripped.len(), 1);
        assert_eq!(round_tripped[0].job_id, "job_json");
    }

    #[test]
    fn extension_status_omits_empty_active_jobs() {
        let status = ExtensionStatus {
            status: "not_installed",
            native_host_name: NATIVE_HOST_NAME,
            extension_id: EXTENSION_ID,
            hello_seen: false,
            extension_version: None,
            extension_instance_id: None,
            extension_profile_email: None,
            extension_profile_id: None,
            manifest_path: PathBuf::from("/tmp/manifest.json"),
            manifest_installed: false,
            wrapper_path: PathBuf::from("/tmp/wrapper.sh"),
            wrapper_installed: false,
            socket_path: PathBuf::from("/tmp/yoetz.sock"),
            socket_reachable: false,
            token_path: PathBuf::from("/tmp/token"),
            token_present: false,
            status_path: PathBuf::from("/tmp/status.json"),
            status_file_present: false,
            connected_instances: Vec::new(),
            active_jobs: Vec::new(),
            sw_telemetry: None,
            recipes: vec!["chatgpt".to_string()],
            claude_ready: false,
            gemini_ready: false,
            protocol_version: PROTOCOL_VERSION,
            detail: "test".to_string(),
        };
        let serialized = serde_json::to_value(&status).unwrap();
        assert!(serialized.get("active_jobs").is_none());
    }
}

#[cfg(test)]
mod yz_7xv_wait_tests {
    use super::*;
    use serial_test::serial;
    use std::os::unix::net::UnixListener;
    use tempfile::TempDir;

    struct EnvGuard {
        key: &'static str,
        old: Option<String>,
    }

    impl EnvGuard {
        fn set(key: &'static str, value: &std::path::Path) -> Self {
            let old = env::var(key).ok();
            env::set_var(key, value);
            Self { key, old }
        }
    }

    impl Drop for EnvGuard {
        fn drop(&mut self) {
            if let Some(old) = &self.old {
                env::set_var(self.key, old);
            } else {
                env::remove_var(self.key);
            }
        }
    }

    fn test_now_millis() -> u64 {
        SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap_or_default()
            .as_millis() as u64
    }

    fn instance_record(
        native_id: &str,
        socket_path: &std::path::Path,
        socket_base: &std::path::Path,
        extension_instance_id: &str,
        extension_version: &str,
        last_seen_ms: u64,
    ) -> Value {
        json!({
            "native_instance_id": native_id,
            "socket_path": socket_path,
            "socket_base_path": socket_base,
            "socket_binding_version": INSTANCE_SOCKET_BINDING_VERSION,
            "pid": std::process::id(),
            "extension_instance_id": extension_instance_id,
            "extension_version": extension_version,
            "profile_email": Value::Null,
            "profile_id": Value::Null,
            "recipes": default_extension_recipes(),
            "capabilities": Vec::<String>::new(),
            "protocol_version": PROTOCOL_VERSION,
            "last_seen_ms": last_seen_ms,
        })
    }

    fn write_record(instances_dir: &std::path::Path, native_id: &str, record: &Value) {
        fs::write(
            instances_dir.join(format!("{native_id}.json")),
            serde_json::to_string(record).unwrap(),
        )
        .unwrap();
    }

    /// yz-7xv recut 2: extension_instance_id is the STABLE profile selector;
    /// native_instance_id is what changes on a reload. The wait must select
    /// the profile's entry by ext id and release on native id + version.
    ///
    /// Real shapes (from the 10:33Z experiment):
    /// - stale hello: same native id, version ALREADY reads the new one ->
    ///   must NOT release (the old worker re-announced; nothing reloaded).
    /// - reloaded hello: same ext id, NEW native id, new version -> release.
    /// - nothing reconnected -> timeout Err naming the reconnect bound.
    #[test]
    #[serial]
    fn yz_7xv_wait_releases_only_on_new_native_id_at_expected_version() {
        let dir = TempDir::new_in("/tmp").unwrap();
        let state_dir = dir.path().join("st");
        let native_dir = state_dir.join("chrome-extension-native");
        let instances_dir = native_dir.join(INSTANCES_DIRNAME);
        fs::create_dir_all(&instances_dir).unwrap();
        let _state_guard = EnvGuard::set("YOETZ_DIR", &state_dir);
        // Installed-state markers: status() maps these to "disconnected" vs
        // "not_installed"; the wait needs a connected hello, which comes from
        // the instance records + live sockets below.
        fs::write(native_dir.join(TOKEN_FILENAME), b"test-token").unwrap();
        fs::write(native_dir.join(WRAPPER_FILENAME), b"#!/bin/sh\n").unwrap();
        let manifest_dir = dir.path().join("native-hosts");
        fs::create_dir_all(&manifest_dir).unwrap();
        let _manifest_guard = EnvGuard::set("YOETZ_CHROME_NATIVE_MESSAGING_DIR", &manifest_dir);
        fs::write(
            manifest_dir.join(format!("{NATIVE_HOST_NAME}.json")),
            format!(r#"{{"name":"{NATIVE_HOST_NAME}"}}"#),
        )
        .unwrap();
        let _socket_env_guard = {
            let old = env::var("YOETZ_CHROME_EXTENSION_NATIVE_SOCKET").ok();
            env::remove_var("YOETZ_CHROME_EXTENSION_NATIVE_SOCKET");
            old
        };
        // Managed copy with the expected stamped version, so status() treats
        // a hello at that version as connected rather than
        // managed_copy_mismatch.
        let expected_version = format!("{YOETZ_CLI_VERSION}.1");
        let managed_dir = state_dir.join("chatgpt-native-extension");
        fs::create_dir_all(managed_dir.join("src")).unwrap();
        fs::write(
            managed_dir.join("manifest.json"),
            format!(r#"{{"version":"{expected_version}"}}"#),
        )
        .unwrap();

        let ext_id = "ext_profile_stable"; // STABLE across reloads
        let old_listener = UnixListener::bind(instances_dir.join("native_old.sock")).unwrap();
        write_record(
            &instances_dir,
            "native_old",
            &instance_record(
                "native_old",
                &instances_dir.join("native_old.sock"),
                &dir.path().join("old-base.sock"),
                ext_id,
                &expected_version,
                test_now_millis(),
            ),
        );

        // CASE 1 (the stale-hello shape that broke recut 1): same native id,
        // version already reads the new one. The predicate must NOT release
        // while only this shape is connected.
        let stale_released = {
            let expected_version = expected_version.clone();
            let handle = thread::spawn(move || {
                // Replicate the wait's predicate on a 2s bound to keep the
                // test fast: the release condition requires native id change.
                let deadline = Instant::now() + Duration::from_secs(2);
                while Instant::now() < deadline {
                    if let Ok(status) = status() {
                        let entry = status.connected_instances.iter().find(|entry| {
                            entry.extension_instance_id.as_deref() == Some("ext_profile_stable")
                        });
                        if let Some(entry) = entry {
                            if entry.native_instance_id != "native_old"
                                && entry.extension_version.as_deref()
                                    == Some(expected_version.as_str())
                            {
                                return true;
                            }
                        }
                    }
                    thread::sleep(Duration::from_millis(50));
                }
                false
            });
            handle.join().unwrap()
        };
        assert!(
            !stale_released,
            "a hello with the SAME native id but the NEW version must not satisfy the release predicate — that is the old worker re-announcing, not a reload"
        );

        // CASE 2 (the reload): same ext id, NEW native id, new version ->
        // the wait must release and report the new instance.
        let new_listener = UnixListener::bind(instances_dir.join("native_new.sock")).unwrap();
        write_record(
            &instances_dir,
            "native_new",
            &instance_record(
                "native_new",
                &instances_dir.join("native_new.sock"),
                &dir.path().join("new-base.sock"),
                ext_id,
                &expected_version,
                test_now_millis(),
            ),
        );
        let released = wait_for_reloaded_instance(
            BuiltinWebRecipe::Chatgpt,
            "native_old",
            ext_id,
            &expected_version,
        );
        assert!(
            released.is_ok(),
            "the wait must release when the selected entry's native id changes at the expected version; got {released:?}"
        );
        assert_eq!(
            released
                .unwrap()
                .connected_instances
                .iter()
                .find(|entry| { entry.extension_instance_id.as_deref() == Some(ext_id) })
                .map(|entry| entry.native_instance_id.as_str()),
            Some("native_new"),
            "the reported instance must be the reloaded worker"
        );

        // CASE 3: unsatisfiable state -> timeout Err with the yz-7xv message.
        drop(new_listener);
        drop(old_listener);
        fs::remove_dir_all(&instances_dir).unwrap();
        let timeout_error = wait_for_reloaded_instance(
            BuiltinWebRecipe::Chatgpt,
            "native_old",
            ext_id,
            &expected_version,
        );
        let error_text = timeout_error.unwrap_err().to_string();
        assert!(
            error_text.contains("did not reconnect within"),
            "timeout must produce the yz-7xv reconnect error, got: {error_text}"
        );
        assert!(
            error_text.contains("check chrome://extensions"),
            "timeout error must point at chrome://extensions, got: {error_text}"
        );
    }
}
