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
const PREAMBLE: &str = "Do not use tools. Answer from the text below only.";

#[derive(Debug, Error)]
pub(crate) enum AgyError {
    #[error("Antigravity CLI not found; install it and ensure `agy` is on PATH")]
    NotInstalled,
    #[error("Antigravity CLI is not logged in; run `agy` to sign in: {0}")]
    NotLoggedIn(String),
    #[error("Antigravity CLI timed out after {0} seconds")]
    Timeout(u64),
    #[error("Antigravity CLI failed: {0}")]
    RunFailed(String),
    #[error("Antigravity CLI returned an empty response: {0}")]
    EmptyResponse(String),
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
    let prompt = format!("{PREAMBLE}\n\n{prompt}");
    let mut input = serde_json::to_vec(&serde_json::json!({
        "event": "user",
        "message": {"role": "user", "content": prompt}
    }))
    .context("serialize Antigravity CLI input")?;
    input.push(b'\n');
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
    parse_completion(output)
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

fn parse_completion(output: Output) -> Result<AgyCompletion> {
    if !output.status.success() {
        return Err(output_error(output, "consult failed").into());
    }
    if output.stdout.iter().all(|byte| byte.is_ascii_whitespace()) {
        return Err(AgyError::EmptyResponse(empty_diagnostic(&output, None)).into());
    }

    let mut result = None;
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
            let value = event
                .get("result")
                .cloned()
                .ok_or_else(|| anyhow!("Antigravity CLI result event has no result field"))?;
            result = Some(
                serde_json::from_value::<AgyResult>(value)
                    .context("Antigravity CLI returned an unrecognized result")?,
            );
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
