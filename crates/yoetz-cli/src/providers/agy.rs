use super::process::{bounded_diagnostic, remaining_timeout, run_output, ProcessTimeout};
use anyhow::{anyhow, Context, Result};
use serde::Deserialize;
use std::ffi::{OsStr, OsString};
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
// Deny rules override user allow rules and every execution mode.
const SESSION_PERMISSIONS: &str = r#"{"permissions":{"deny":["command(*)","unsandboxed(*)","write_file(*)","mcp(*)","read_url(*)","execute_url(*)","download_url(*)","read_file(*)"]}}"#;
// agy 1.5.25 clipped model-bound user content at 192,000 bytes on 2026-12-08.
// Leave room for the message header and its /plan wrapper.
const MAX_INLINE_PROMPT_BYTES: usize = 180_000;
const PART_HEADER_RESERVE_BYTES: usize = 160;
// The largest verified real run is 289,046 bytes. Larger sizes up to this
// 288 KiB cap are accepted but not verified.
pub(crate) const MAX_TOTAL_PROMPT_BYTES: usize = 288 * 1024;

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
    #[error("Antigravity CLI prompt is {size} bytes; the total cap is {limit} bytes. Split the bundle before asking")]
    PromptTooLarge { size: usize, limit: usize },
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

#[derive(Debug, Deserialize)]
struct AgyResult {
    conversation_id: Option<String>,
    status: String,
    response: String,
    error: Option<String>,
    num_turns: Option<u64>,
    #[serde(default)]
    denied_actions: Vec<AgyDeniedAction>,
    #[serde(default)]
    usage: AgyUsage,
}

#[derive(Debug, Deserialize)]
struct AgyDeniedAction {
    action: String,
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
    if prompt.len() > MAX_TOTAL_PROMPT_BYTES {
        return Err(AgyError::PromptTooLarge {
            size: prompt.len(),
            limit: MAX_TOTAL_PROMPT_BYTES,
        }
        .into());
    }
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
    let messages = prompt_messages(prompt);
    let part_count = messages.len();
    let mut input = Vec::new();
    for content in messages {
        serde_json::to_writer(
            &mut input,
            &serde_json::json!({
                "event": "user",
                "message": {"role": "user", "content": content}
            }),
        )
        .context("serialize Antigravity CLI input")?;
        input.push(b'\n');
    }
    let args = completion_args(invocation_model, timeout_duration);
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
    parse_completion(output, part_count)
}

fn prompt_messages(prompt: &str) -> Vec<String> {
    let inline = format!("{INLINE_PREAMBLE}\n\n{prompt}");
    if inline.len() <= MAX_INLINE_PROMPT_BYTES {
        return vec![inline];
    }

    let part_bytes = MAX_INLINE_PROMPT_BYTES - PART_HEADER_RESERVE_BYTES;
    // A bundle ends with a copy of the task. Keep that copy whole in the last
    // part when it fits one part, so the answering turn reads the full task.
    let task_copy = prompt
        .rfind(&format!("\n{}", crate::PROMPT_REPEAT_HEADING))
        .map(|newline| newline + 1)
        .filter(|start| prompt.len() - start <= part_bytes);

    let mut ranges = Vec::new();
    let mut start = 0;
    while start < prompt.len() {
        let mut end = (start + part_bytes).min(prompt.len());
        while !prompt.is_char_boundary(end) {
            end -= 1;
        }
        if let Some(newline) = prompt[start..end].rfind('\n') {
            end = start + newline + 1;
        }
        if let Some(copy_start) = task_copy {
            if start < copy_start && copy_start < end && end < prompt.len() {
                end = copy_start;
            }
        }
        ranges.push((start, end));
        start = end;
    }
    let total = ranges.len();
    ranges
        .into_iter()
        .enumerate()
        .map(|(index, (start, end))| {
            let part = index + 1;
            let header = if part < total {
                format!(
                    "Part {part} of {total} of ONE document. More parts follow. Do not answer yet. Reply with only: ACK"
                )
            } else {
                format!(
                    "Part {part} of {total}, the last part. The {total} parts in order are one document. Do not use tools. Now answer from the whole document."
                )
            };
            format!("{header}\n\n{}", &prompt[start..end])
        })
        .collect()
}

pub(crate) fn invocation_model(model: &str) -> &str {
    match model.split_once('/') {
        Some((prefix, rest)) if prefix.eq_ignore_ascii_case("agy") && !rest.is_empty() => rest,
        _ => model,
    }
}

fn completion_args(model: &str, timeout_duration: Duration) -> Vec<OsString> {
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
        SESSION_PERMISSIONS.into(),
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

fn parse_completion(output: Output, part_count: usize) -> Result<AgyCompletion> {
    if !output.status.success() {
        return Err(output_error(output, "consult failed").into());
    }
    if output.stdout.iter().all(|byte| byte.is_ascii_whitespace()) {
        return Err(AgyError::EmptyResponse(format!(
            "part 1: {}",
            empty_diagnostic(&output, None)
        ))
        .into());
    }

    let mut results = Vec::with_capacity(part_count);
    let mut conversation_id = None;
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
        if results.len() == part_count {
            return Err(AgyError::OutputFormatChanged {
                version: TESTED_AGY_VERSION,
                detail: format!("unexpected event after part {part_count}: {event}"),
            }
            .into());
        }
        if event.get("event").and_then(serde_json::Value::as_str) == Some("init") {
            if let Some(id) = event
                .get("conversation_id")
                .and_then(serde_json::Value::as_str)
                .filter(|id| !id.is_empty())
            {
                if conversation_id
                    .as_deref()
                    .is_some_and(|expected| expected != id)
                {
                    return Err(AgyError::OutputFormatChanged {
                        version: TESTED_AGY_VERSION,
                        detail: format!("conversation_id mismatch in init: expected {conversation_id:?}, got {id:?}"),
                    }
                    .into());
                }
                conversation_id = Some(id.to_string());
            }
        }
        if let Some(step) = event.get("step_update") {
            if step.get("step_type").and_then(serde_json::Value::as_str) == Some("tool") {
                let tool = step
                    .get("tool_name")
                    .and_then(serde_json::Value::as_str)
                    .unwrap_or("unknown");
                return Err(AgyError::RunFailed(format!(
                    "unexpected tool event '{tool}' during part {}; all tools are denied by the session policy",
                    results.len() + 1
                ))
                .into());
            }
        }
        if event.get("event").and_then(serde_json::Value::as_str) == Some("result") {
            let part = results.len() + 1;
            let value = event
                .get("result")
                .cloned()
                .ok_or_else(|| anyhow!("Antigravity CLI part {part} result has no result field"))?;
            let result = serde_json::from_value::<AgyResult>(value).with_context(|| {
                format!("Antigravity CLI returned an unrecognized part {part} result")
            })?;
            if result.status != "SUCCESS" {
                let detail = result
                    .error
                    .clone()
                    .unwrap_or_else(|| format!("status={}", result.status));
                return Err(AgyError::RunFailed(format!(
                    "Antigravity CLI part {part} failed: {detail}"
                ))
                .into());
            }
            let actual_turn = result
                .num_turns
                .ok_or_else(|| AgyError::OutputFormatChanged {
                    version: TESTED_AGY_VERSION,
                    detail: format!("part {part}: missing num_turns"),
                })?;
            if actual_turn != part as u64 {
                return Err(AgyError::OutputFormatChanged {
                    version: TESTED_AGY_VERSION,
                    detail: format!("part {part}: expected num_turns={part}, got {actual_turn}"),
                }
                .into());
            }
            let actual_id = result
                .conversation_id
                .as_deref()
                .filter(|id| !id.is_empty())
                .ok_or_else(|| AgyError::OutputFormatChanged {
                    version: TESTED_AGY_VERSION,
                    detail: format!("part {part}: missing conversation_id"),
                })?;
            if conversation_id
                .as_deref()
                .is_some_and(|expected| expected != actual_id)
            {
                return Err(AgyError::OutputFormatChanged {
                    version: TESTED_AGY_VERSION,
                    detail: format!("part {part}: conversation_id mismatch; expected {conversation_id:?}, got {actual_id:?}"),
                }
                .into());
            }
            conversation_id = Some(actual_id.to_string());
            if let Some(denied) = result.denied_actions.first() {
                return Err(AgyError::RunFailed(format!(
                    "Antigravity CLI denied tool '{}' during part {part}; all tools must remain unused",
                    denied.action
                ))
                .into());
            }
            results.push(result);
        }
    }
    if results.len() < part_count {
        return Err(AgyError::OutputFormatChanged {
            version: TESTED_AGY_VERSION,
            detail: format!(
                "missing result for part {} of {part_count}; received {} results",
                results.len() + 1,
                results.len()
            ),
        }
        .into());
    }

    for (index, result) in results.iter().enumerate() {
        let part = index + 1;
        if result.response.trim().is_empty() {
            return Err(AgyError::EmptyResponse(format!(
                "part {part}: {}",
                empty_diagnostic(&output, result.error.as_deref())
            ))
            .into());
        }
    }

    let result = results.pop().expect("at least one prompt part");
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
