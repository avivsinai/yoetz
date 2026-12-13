use super::process::{bounded_diagnostic, run_output, ProcessTimeout};
use super::split_model_effort;
use anyhow::{Context, Result};
use serde::Deserialize;
use std::ffi::{OsStr, OsString};
use std::process::Output;
use std::time::Duration;
use tempfile::TempDir;
use thiserror::Error;
use yoetz_core::types::Usage;

const CLAUDE_BINARY: &str = "claude";
const CLI_NAME: &str = "Claude Code";
const SYSTEM_PROMPT: &str =
    "You are a consultant. You have no tools. Answer from the text of the user message only.";
const VALID_EFFORTS: &[&str] = &["low", "medium", "high", "xhigh", "max"];

#[derive(Debug, Error)]
pub(crate) enum ClaudeError {
    #[error("Claude Code CLI not found; install it and ensure `claude` is on PATH")]
    NotInstalled,
    #[error("Claude Code CLI is not logged in; run `claude` and sign in: {0}")]
    NotLoggedIn(String),
    #[error("Claude Code CLI timed out after {0} seconds; increase it with `yoetz --timeout-secs <seconds>`")]
    Timeout(u64),
    #[error("Claude Code CLI failed: {0}")]
    RunFailed(String),
    #[error("Claude Code CLI returned an empty response")]
    EmptyResponse,
    #[error("Claude Code CLI output format changed: {0}")]
    OutputFormatChanged(String),
    #[error("invalid Claude Code effort '{0}'; expected one of: low, medium, high, xhigh, max")]
    InvalidEffort(String),
}

#[derive(Debug)]
pub(crate) struct ClaudeCompletion {
    pub content: String,
    pub usage: Usage,
    pub response_id: Option<String>,
}

#[derive(Debug, Deserialize)]
struct ClaudeResponse {
    #[serde(rename = "type")]
    kind: String,
    subtype: String,
    is_error: bool,
    // Error results can carry `errors` and no `result`.
    #[serde(default)]
    result: String,
    #[serde(default)]
    errors: Vec<String>,
    num_turns: Option<u64>,
    session_id: Option<String>,
    #[serde(default)]
    permission_denials: Vec<serde_json::Value>,
    #[serde(default)]
    usage: ClaudeUsage,
}

#[derive(Debug, Default, Deserialize)]
struct ClaudeUsage {
    input_tokens: Option<u64>,
    cache_creation_input_tokens: Option<u64>,
    cache_read_input_tokens: Option<u64>,
    output_tokens: Option<u64>,
    #[serde(default)]
    output_tokens_details: ClaudeOutputTokenDetails,
}

#[derive(Debug, Default, Deserialize)]
struct ClaudeOutputTokenDetails {
    thinking_tokens: Option<u64>,
}

pub(crate) async fn complete(
    model: &str,
    prompt: &str,
    timeout_duration: Duration,
) -> Result<ClaudeCompletion> {
    let (model, effort) = invocation_model(model);
    if let Some(effort) = effort.filter(|effort| !VALID_EFFORTS.contains(effort)) {
        return Err(ClaudeError::InvalidEffort(effort.to_string()).into());
    }

    let workspace = TempDir::new().context("create isolated Claude Code workspace")?;
    let args = completion_args(model, effort);
    let output = run_output(
        OsStr::new(CLAUDE_BINARY),
        &args,
        Some(prompt.as_bytes()),
        timeout_duration,
        workspace.path(),
        CLI_NAME,
    )
    .await
    .map_err(map_process_error)?
    .ok_or(ClaudeError::NotInstalled)?;
    parse_completion(output)
}

fn invocation_model(model: &str) -> (&str, Option<&str>) {
    let model = match model.split_once('/') {
        Some((prefix, rest)) if prefix.eq_ignore_ascii_case("claude") && !rest.is_empty() => rest,
        _ => model,
    };
    split_model_effort(model)
}

fn completion_args(model: &str, effort: Option<&str>) -> Vec<OsString> {
    let mut args = vec![
        "-p".into(),
        "--output-format".into(),
        "json".into(),
        // One argument, so a model id cannot be read as another flag.
        format!("--model={model}").into(),
    ];
    if let Some(effort) = effort {
        args.push("--effort".into());
        args.push(effort.into());
    }
    args.extend([
        "--tools".into(),
        "".into(),
        "--safe-mode".into(),
        "--strict-mcp-config".into(),
        "--disable-slash-commands".into(),
        "--no-session-persistence".into(),
        "--permission-prompts".into(),
        "none".into(),
        "--system-prompt".into(),
        SYSTEM_PROMPT.into(),
    ]);
    args
}

fn parse_completion(output: Output) -> Result<ClaudeCompletion> {
    if !output.status.success() {
        return Err(output_error(output).into());
    }
    let response: ClaudeResponse = serde_json::from_slice(&output.stdout)
        .map_err(|error| ClaudeError::OutputFormatChanged(error.to_string()))?;
    if response.kind != "result" || response.subtype != "success" || response.is_error {
        let detail = response.error_detail().unwrap_or_else(|| {
            format!(
                "type={}, subtype={}, is_error={}",
                response.kind, response.subtype, response.is_error
            )
        });
        return Err(run_error(detail).into());
    }
    // A consult is one model turn with no tool. A denial or a second turn
    // means a tool was tried.
    if !response.permission_denials.is_empty() {
        return Err(ClaudeError::RunFailed(
            "a permission denial was reported; all tools must remain unused".to_string(),
        )
        .into());
    }
    if response.num_turns.is_some_and(|turns| turns > 1) {
        return Err(ClaudeError::RunFailed(
            "the run took more than one turn; all tools must remain unused".to_string(),
        )
        .into());
    }
    if response.result.trim().is_empty() {
        return Err(ClaudeError::EmptyResponse.into());
    }

    let input_tokens = sum_tokens(&[
        response.usage.input_tokens,
        response.usage.cache_creation_input_tokens,
        response.usage.cache_read_input_tokens,
    ]);
    let output_tokens = response.usage.output_tokens;
    let total_tokens = sum_tokens(&[input_tokens, output_tokens]);
    Ok(ClaudeCompletion {
        content: response.result,
        usage: Usage {
            input_tokens,
            output_tokens,
            thoughts_tokens: response.usage.output_tokens_details.thinking_tokens,
            total_tokens,
            ..Usage::default()
        },
        response_id: response.session_id,
    })
}

fn sum_tokens(tokens: &[Option<u64>]) -> Option<u64> {
    let mut values = tokens.iter().flatten();
    let first = values.next()?;
    Some(values.fold(*first, |sum, value| sum.saturating_add(*value)))
}

impl ClaudeResponse {
    /// The CLI's own error text: `result`, or `errors` when there is no result.
    fn error_detail(&self) -> Option<String> {
        if !self.is_error {
            return None;
        }
        [self.result.trim().to_string(), self.errors.join("; ")]
            .into_iter()
            .find(|text| !text.is_empty())
    }
}

fn output_error(output: Output) -> ClaudeError {
    let detail = serde_json::from_slice::<ClaudeResponse>(&output.stdout)
        .ok()
        .and_then(|response| response.error_detail())
        .unwrap_or_else(|| bounded_diagnostic(&output));
    run_error(detail)
}

fn run_error(detail: String) -> ClaudeError {
    if is_auth_error(&detail) {
        ClaudeError::NotLoggedIn(detail)
    } else {
        ClaudeError::RunFailed(detail)
    }
}

fn is_auth_error(diagnostic: &str) -> bool {
    let diagnostic = diagnostic.to_ascii_lowercase();
    [
        "not logged in",
        "authentication required",
        "/login",
        "invalid api key",
    ]
    .iter()
    .any(|needle| diagnostic.contains(needle))
}

fn map_process_error(error: anyhow::Error) -> anyhow::Error {
    if let Some(timeout) = error.downcast_ref::<ProcessTimeout>() {
        return ClaudeError::Timeout(timeout.seconds).into();
    }
    ClaudeError::RunFailed(format!("{error:#}")).into()
}
