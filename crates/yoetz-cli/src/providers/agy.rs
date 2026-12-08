use super::process::{bounded_diagnostic, remaining_timeout, run_output, ProcessTimeout};
use anyhow::{anyhow, Context, Result};
use serde::Deserialize;
use std::collections::{HashMap, HashSet};
use std::ffi::{OsStr, OsString};
use std::path::{Path, PathBuf};
use std::process::Output;
use std::sync::Arc;
use std::time::Duration;
use tempfile::TempDir;
use thiserror::Error;
use tokio::sync::OnceCell;
use tokio::time::Instant;
use yoetz_core::types::Usage;

const AGY_BINARY: &str = "agy";
const CLI_NAME: &str = "Antigravity";
const TESTED_AGY_VERSION: &str = "1.5.25";
const INLINE_PREAMBLE: &str = "Do not use tools. Answer from the text below only.";
// Deny rules override user allow rules and every execution mode. Read access
// remains available for chunk files, as it is for a normal agy session.
const CHUNKED_SESSION_PERMISSIONS: &str = r#"{"permissions":{"allow":["read_file(*)"],"deny":["command(*)","unsandboxed(*)","write_file(*)","mcp(*)","read_url(*)","execute_url(*)","download_url(*)"]}}"#;
const INLINE_SESSION_PERMISSIONS: &str = r#"{"permissions":{"deny":["command(*)","unsandboxed(*)","write_file(*)","mcp(*)","read_url(*)","execute_url(*)","download_url(*)","read_file(*)"]}}"#;
// agy 1.5.25 clipped model-bound user content at 192,000 bytes on 2026-12-08.
// Leave room for the inline preamble and its /plan wrapper.
const MAX_INLINE_PROMPT_BYTES: usize = 180_000;
// agy 1.5.25 read_file capped each call at 46,080 bytes on 2026-12-08,
// including long physical lines, and an unrestricted read returned at most 800
// lines in the T3 probe. Keep margins below both observed per-read limits.
const PROMPT_CHUNK_BYTES: usize = 32 * 1024;
const PROMPT_CHUNK_LINES: usize = 600;

#[derive(Debug, Error)]
pub(crate) enum AgyError {
    #[error("Antigravity CLI not found; install it and ensure `agy` is on PATH")]
    NotInstalled,
    #[error("Antigravity CLI is not logged in; run `agy` to sign in: {0}")]
    NotLoggedIn(String),
    #[error("Antigravity CLI timed out after {0} seconds; increase it with `yoetz --timeout-secs <seconds>`")]
    Timeout(u64),
    #[error("Antigravity CLI failed: {0}")]
    RunFailed(String),
    #[error("Antigravity CLI returned an empty response: {0}")]
    EmptyResponse(String),
    #[error("Antigravity CLI returned an incomplete prompt read: {0}")]
    IncompletePrompt(String),
    #[error("Antigravity CLI output format changed (expected agy {version}): {detail}")]
    OutputFormatChanged {
        version: &'static str,
        detail: String,
    },
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct AgyModel {
    pub id: String,
}

#[derive(Debug)]
pub(crate) struct AgyCompletion {
    pub content: String,
    pub usage: Usage,
    pub response_id: Option<String>,
}

#[derive(Debug, Clone)]
pub(crate) struct AgyDiscovery {
    binary: OsString,
    models: Vec<AgyModel>,
}

pub(crate) type AgyDiscoveryOutcome = std::result::Result<AgyDiscovery, String>;

#[derive(Debug)]
struct PromptChunk {
    name: String,
    path: PathBuf,
    bytes: usize,
    lines: usize,
}

#[derive(Debug, Deserialize)]
struct AgyResult {
    conversation_id: Option<String>,
    status: String,
    response: String,
    error: Option<String>,
    #[serde(default)]
    usage: AgyUsage,
}

#[derive(Debug, Default, Deserialize)]
struct AgyUsage {
    input_tokens: Option<u64>,
    output_tokens: Option<u64>,
    thinking_tokens: Option<u64>,
    total_tokens: Option<u64>,
}

pub(crate) async fn list_models(
    timeout_duration: Duration,
    discovery: &Arc<OnceCell<AgyDiscoveryOutcome>>,
) -> Result<Vec<AgyModel>> {
    Ok(cached_discovery(timeout_duration, discovery)
        .await?
        .models
        .clone())
}

pub(crate) async fn complete(
    model: &str,
    prompt: &str,
    timeout_duration: Duration,
    discovery: &Arc<OnceCell<AgyDiscoveryOutcome>>,
) -> Result<AgyCompletion> {
    let started = Instant::now();
    let discovery = cached_discovery(timeout_duration, discovery).await?;
    let remaining = remaining_timeout(timeout_duration, started.elapsed(), CLI_NAME)
        .map_err(map_process_error)?;
    complete_with_discovered(
        &discovery.binary,
        &discovery.models,
        model,
        prompt,
        remaining,
    )
    .await
}

async fn cached_discovery(
    timeout_duration: Duration,
    discovery: &Arc<OnceCell<AgyDiscoveryOutcome>>,
) -> Result<&AgyDiscovery> {
    let outcome = discovery
        .get_or_init(|| async {
            discover_agy(timeout_duration)
                .await
                .map_err(|error| format!("{error:#}"))
        })
        .await;
    outcome.as_ref().map_err(|error| anyhow!("{error}"))
}

async fn complete_with_discovered(
    binary: &OsStr,
    models: &[AgyModel],
    model: &str,
    prompt: &str,
    timeout_duration: Duration,
) -> Result<AgyCompletion> {
    let invocation_model = invocation_model(model);
    if !models
        .iter()
        .any(|candidate| candidate.id == invocation_model)
    {
        return Err(AgyError::RunFailed(format!(
            "model '{invocation_model}' is unavailable; run `yoetz models list --provider agy --format json` to resolve an installed model"
        ))
        .into());
    }

    let workspace = TempDir::new().context("create isolated Antigravity workspace")?;
    let inline_prompt = format!("{INLINE_PREAMBLE}\n\n{prompt}");
    let chunks = if inline_prompt.len() <= MAX_INLINE_PROMPT_BYTES {
        Vec::new()
    } else {
        write_prompt_chunks(workspace.path(), prompt)?
    };
    let prompt = if chunks.is_empty() {
        inline_prompt
    } else {
        chunk_instruction(&chunks)
    };
    let mut input = serde_json::to_vec(&serde_json::json!({
        "event": "user",
        "message": {"role": "user", "content": prompt}
    }))
    .context("serialize Antigravity CLI input")?;
    input.push(b'\n');
    let args = completion_args(invocation_model, timeout_duration, chunks.is_empty());
    let output = run_output(
        binary,
        &args,
        Some(&input),
        timeout_duration,
        workspace.path(),
        CLI_NAME,
    )
    .await
    .map_err(map_process_error)?
    .ok_or(AgyError::NotInstalled)?;
    parse_completion(output, &chunks)
}

fn write_prompt_chunks(workspace: &Path, prompt: &str) -> Result<Vec<PromptChunk>> {
    let ranges = prompt_chunk_ranges(prompt);
    let total = ranges.len();
    ranges
        .into_iter()
        .enumerate()
        .map(|(index, (start, end))| {
            let content = &prompt[start..end];
            let name = format!("bundle.part-{:03}-of-{total:03}.md", index + 1);
            let path = workspace.join(&name);
            std::fs::write(&path, content)
                .with_context(|| format!("write isolated Antigravity prompt chunk {name}"))?;
            Ok(PromptChunk {
                name,
                path,
                bytes: content.len(),
                lines: content.lines().count(),
            })
        })
        .collect()
}

fn prompt_chunk_ranges(prompt: &str) -> Vec<(usize, usize)> {
    let mut ranges = Vec::new();
    let mut start = 0;
    while start < prompt.len() {
        let mut end = (start + PROMPT_CHUNK_BYTES).min(prompt.len());
        while !prompt.is_char_boundary(end) {
            end -= 1;
        }
        if let Some((index, _)) = prompt[start..end]
            .match_indices('\n')
            .nth(PROMPT_CHUNK_LINES - 1)
        {
            end = start + index + 1;
        }
        ranges.push((start, end));
        start = end;
    }
    ranges
}

fn chunk_instruction(chunks: &[PromptChunk]) -> String {
    let mut instruction = "The files listed below are consecutive parts of ONE document, split at arbitrary byte positions. Read every file with exactly one unrestricted read_file call per file, in the listed order, before answering. Do not set ByteOffset, StartLine, or EndLine. Do not use shell commands or other tools. Answer from that document only.\n\n".to_string();
    for chunk in chunks {
        instruction.push_str(&chunk.name);
        instruction.push('\n');
    }
    instruction
}

pub(crate) fn invocation_model(model: &str) -> &str {
    match model.split_once('/') {
        Some((prefix, rest)) if prefix.eq_ignore_ascii_case("agy") && !rest.is_empty() => rest,
        _ => model,
    }
}

fn completion_args(model: &str, timeout_duration: Duration, inline: bool) -> Vec<OsString> {
    vec![
        "--print=".into(),
        "--input-format".into(),
        "stream-json".into(),
        "--output-format".into(),
        "stream-json".into(),
        "--mode".into(),
        "plan".into(),
        "--sandbox".into(),
        "--settings".into(),
        if inline {
            INLINE_SESSION_PERMISSIONS
        } else {
            CHUNKED_SESSION_PERMISSIONS
        }
        .into(),
        "--model".into(),
        model.into(),
        "--print-timeout".into(),
        format!("{}s", timeout_duration.as_secs().max(1)).into(),
    ]
}

async fn discover_agy(timeout_duration: Duration) -> Result<AgyDiscovery> {
    let workspace = TempDir::new().context("create isolated Antigravity discovery workspace")?;
    let args = [OsString::from("models")];
    let output = run_output(
        OsStr::new(AGY_BINARY),
        &args,
        None,
        timeout_duration,
        workspace.path(),
        CLI_NAME,
    )
    .await
    .map_err(map_process_error)?
    .ok_or(AgyError::NotInstalled)?;
    if !output.status.success() {
        return Err(output_error(output, "model discovery failed").into());
    }
    let models = parse_models(&String::from_utf8_lossy(&output.stdout))?;
    Ok(AgyDiscovery {
        binary: OsString::from(AGY_BINARY),
        models,
    })
}

fn parse_completion(output: Output, chunks: &[PromptChunk]) -> Result<AgyCompletion> {
    if !output.status.success() {
        return Err(output_error(output, "consult failed").into());
    }
    if output.stdout.iter().all(|byte| byte.is_ascii_whitespace()) {
        return Err(AgyError::EmptyResponse(empty_diagnostic(&output, None)).into());
    }

    let mut result = None;
    let mut result_seen = false;
    let mut coverage = ReadCoverage::default();
    for line in String::from_utf8_lossy(&output.stdout).lines() {
        if line.trim().is_empty() {
            continue;
        }
        let Ok(event) = serde_json::from_str::<serde_json::Value>(line) else {
            continue;
        };
        if !event.is_object() {
            continue;
        }
        if event.get("event").and_then(serde_json::Value::as_str) == Some("result") {
            if result_seen {
                return Err(AgyError::OutputFormatChanged {
                    version: TESTED_AGY_VERSION,
                    detail: "multiple result events; exactly one terminal result is required"
                        .to_string(),
                }
                .into());
            }
            let value = event
                .get("result")
                .cloned()
                .ok_or_else(|| anyhow!("Antigravity CLI result event has no result field"))?;
            result = Some(
                serde_json::from_value::<AgyResult>(value)
                    .context("Antigravity CLI returned an unrecognized result")?,
            );
            result_seen = true;
        } else if result_seen {
            return Err(AgyError::OutputFormatChanged {
                version: TESTED_AGY_VERSION,
                detail: format!("unexpected event after terminal result: {event}"),
            }
            .into());
        } else {
            record_chunk_read(&event, chunks, &mut coverage);
        }
    }
    let result = result.ok_or_else(|| {
        AgyError::RunFailed(
            "stream-json ended without a result event; check `agy` logging and authentication"
                .to_string(),
        )
    })?;
    if result.status != "SUCCESS" {
        let detail = result
            .error
            .unwrap_or_else(|| format!("status={}", result.status));
        return Err(AgyError::RunFailed(detail).into());
    }
    if result.response.trim().is_empty() {
        return Err(
            AgyError::EmptyResponse(empty_diagnostic(&output, result.error.as_deref())).into(),
        );
    }
    verify_chunk_coverage(chunks, &coverage)?;

    Ok(AgyCompletion {
        content: result.response,
        usage: Usage {
            input_tokens: result.usage.input_tokens,
            output_tokens: result.usage.output_tokens,
            thoughts_tokens: result.usage.thinking_tokens,
            total_tokens: result.usage.total_tokens,
            ..Usage::default()
        },
        response_id: result.conversation_id,
    })
}

#[derive(Default)]
struct ReadCoverage {
    verified: HashSet<usize>,
    read_events: usize,
    failed_reads: HashMap<usize, String>,
    format_drift: HashMap<usize, String>,
    unattributed_format_drift: Option<String>,
}

fn record_chunk_read(
    event: &serde_json::Value,
    chunks: &[PromptChunk],
    coverage: &mut ReadCoverage,
) {
    let Some(step) = event.get("step_update") else {
        return;
    };
    if step.get("step_type").and_then(serde_json::Value::as_str) != Some("tool")
        || step.get("tool_name").and_then(serde_json::Value::as_str) != Some("read_file")
    {
        return;
    }
    let Some(info) = step.get("tool_info") else {
        coverage.unattributed_format_drift = Some("read_file event has no tool_info".to_string());
        return;
    };
    let Some(parameters) = info
        .get("parameters")
        .and_then(serde_json::Value::as_object)
    else {
        coverage.unattributed_format_drift =
            Some("read_file event has no parameters object".to_string());
        return;
    };
    let Some(path) = parameters.get("Path").and_then(serde_json::Value::as_str) else {
        coverage.unattributed_format_drift =
            Some("read_file parameters have no Path string".to_string());
        return;
    };
    let Some(index) = chunks
        .iter()
        .position(|chunk| chunk.path.to_string_lossy() == path)
    else {
        return;
    };
    let name = &chunks[index].name;
    if ["ByteOffset", "StartLine", "EndLine"]
        .iter()
        .any(|key| parameters.contains_key(*key))
    {
        coverage
            .failed_reads
            .insert(index, "a ranged read but no verified full read".to_string());
        return;
    }
    match step.get("state").and_then(serde_json::Value::as_str) {
        Some("ACTIVE") => return,
        Some("DONE") => {}
        state => {
            coverage.failed_reads.insert(
                index,
                format!("a failed read (state={state:?}) but no verified full read"),
            );
            return;
        }
    }
    let expected = format!(
        "{} lines, {} bytes",
        chunks[index].lines, chunks[index].bytes
    );
    match info.get("output").and_then(serde_json::Value::as_str) {
        Some(actual) if actual == expected => {
            coverage.verified.insert(index);
            coverage.read_events += 1;
        }
        actual => {
            coverage.format_drift.insert(
                index,
                format!("{name} read summary was {actual:?}, expected {expected:?}"),
            );
        }
    }
}

fn verify_chunk_coverage(chunks: &[PromptChunk], coverage: &ReadCoverage) -> Result<()> {
    if chunks.is_empty() {
        return Ok(());
    }
    if let Some((index, chunk)) = chunks
        .iter()
        .enumerate()
        .find(|(index, _)| !coverage.verified.contains(index))
    {
        if let Some(detail) = coverage
            .format_drift
            .get(&index)
            .or(coverage.unattributed_format_drift.as_ref())
        {
            return Err(AgyError::OutputFormatChanged {
                version: TESTED_AGY_VERSION,
                detail: detail.clone(),
            }
            .into());
        }
        let seen = coverage
            .failed_reads
            .get(&index)
            .map(String::as_str)
            .unwrap_or("no full-file read");
        return Err(AgyError::IncompletePrompt(format!(
            "first unverified chunk is {}; seen: {seen}; verified {}/{} chunks",
            chunk.name,
            coverage.verified.len(),
            chunks.len()
        ))
        .into());
    }
    eprintln!(
        "agy prompt delivery: {} chunks; verified {} full-file reads for all chunks",
        chunks.len(),
        coverage.read_events
    );
    Ok(())
}

fn output_error(output: Output, action: &str) -> AgyError {
    let diagnostic = bounded_diagnostic(&output);
    if is_auth_error(&diagnostic) {
        AgyError::NotLoggedIn(diagnostic)
    } else {
        AgyError::RunFailed(format!("{action}: {diagnostic}"))
    }
}

fn empty_diagnostic(output: &Output, result_error: Option<&str>) -> String {
    let mut details = Vec::new();
    if let Some(error) = result_error.filter(|error| !error.trim().is_empty()) {
        details.push(error.trim().to_string());
    }
    if !output.stderr.is_empty() {
        details.push(format!("stderr: {}", bounded_diagnostic(output)));
    }
    if details.is_empty() {
        "no response text; check `agy` logs for a tool-permission denial".to_string()
    } else {
        details.join("; ")
    }
}

fn is_auth_error(diagnostic: &str) -> bool {
    let diagnostic = diagnostic.to_ascii_lowercase();
    [
        "not logged in",
        "unauthenticated",
        "authentication required",
        "sign in",
        "sign-in",
    ]
    .iter()
    .any(|needle| diagnostic.contains(needle))
}

fn map_process_error(error: anyhow::Error) -> anyhow::Error {
    if let Some(timeout) = error.downcast_ref::<ProcessTimeout>() {
        return AgyError::Timeout(timeout.seconds).into();
    }
    AgyError::RunFailed(format!("{error:#}")).into()
}

pub(crate) fn parse_models(stdout: &str) -> Result<Vec<AgyModel>> {
    let models: Vec<_> = stdout
        .lines()
        .filter_map(|line| {
            let (id, label) = line.trim().split_once('\t')?;
            (!id.is_empty() && !label.trim().is_empty() && id.chars().all(|ch| !ch.is_whitespace()))
                .then(|| AgyModel { id: id.to_string() })
        })
        .collect();
    if models.is_empty() {
        return Err(AgyError::RunFailed(
            "model output was not recognized; update Yoetz or Antigravity CLI".to_string(),
        )
        .into());
    }
    Ok(models)
}
