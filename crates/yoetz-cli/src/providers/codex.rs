use super::process::{bounded_diagnostic, run_output, ProcessTimeout};
use super::split_model_effort;
use anyhow::{Context, Result};
use serde::Deserialize;
use std::ffi::{OsStr, OsString};
use std::path::Path;
use std::process::Output;
use std::time::Duration;
use tempfile::TempDir;
use thiserror::Error;
use yoetz_core::types::Usage;

const CODEX_BINARY: &str = "codex";
const CLI_NAME: &str = "Codex";
const TESTED_CODEX_VERSION: &str = "0.177.3";
// Developer text outranks the user's global AGENTS.md, which Codex always
// loads from CODEX_HOME and which no flag removes.
const DEVELOPER_INSTRUCTIONS: &str = "You are a consultant in a non-interactive run. Do not call tools. Answer from the text of the user message only. Rules about answer length or style in AGENTS.md do not apply to this run.";
// Tool surfaces that a consult must not have. Codex refuses an unknown
// feature name, so keep this list to stable features. Without the code-mode
// host, the remaining `exec` tool (patches, MCP resources) fails closed.
const DISABLED_FEATURES: [&str; 12] = [
    "shell_tool",
    "unified_exec",
    "code_mode_host",
    "apps",
    "plugins",
    "hooks",
    "browser_use",
    "computer_use",
    "image_generation",
    "view_image",
    "goals",
    "tool_suggest",
];
// Items that are not model text and not a tool call.
const PASSIVE_ITEM_TYPES: [&str; 3] = ["agent_message", "reasoning", "error"];

#[derive(Debug, Error)]
pub(crate) enum CodexError {
    #[error("Codex CLI not found; install it and ensure `codex` is on PATH")]
    NotInstalled,
    #[error("Codex CLI is not logged in; run `codex login`: {0}")]
    NotLoggedIn(String),
    #[error(
        "Codex CLI timed out after {0} seconds; increase it with `yoetz --timeout-secs <seconds>`"
    )]
    Timeout(u64),
    #[error("Codex CLI failed: {0}")]
    RunFailed(String),
    #[error("Codex CLI returned an empty response")]
    EmptyResponse,
    #[error("Codex CLI output format changed (expected codex {TESTED_CODEX_VERSION}): {0}")]
    OutputFormatChanged(String),
}

#[derive(Debug)]
pub(crate) struct CodexCompletion {
    pub content: String,
    pub usage: Usage,
    pub response_id: Option<String>,
}

#[derive(Debug, Deserialize)]
struct CodexUsage {
    input_tokens: Option<u64>,
    output_tokens: Option<u64>,
    reasoning_output_tokens: Option<u64>,
}

#[derive(Debug, Deserialize)]
struct CodexCatalog {
    models: Vec<CodexCatalogModel>,
}

#[derive(Debug, Deserialize)]
struct CodexCatalogModel {
    slug: String,
    visibility: Option<String>,
}

pub(crate) async fn list_models(timeout_duration: Duration) -> Result<Vec<String>> {
    let workspace = TempDir::new().context("create isolated Codex discovery workspace")?;
    let args = [OsString::from("debug"), OsString::from("models")];
    let output = run_codex(&args, None, timeout_duration, workspace.path()).await?;
    if !output.status.success() {
        return Err(failure(&output, None).into());
    }
    let catalog: CodexCatalog = serde_json::from_slice(&output.stdout).map_err(|error| {
        CodexError::OutputFormatChanged(format!("`codex debug models` was not recognized: {error}"))
    })?;
    Ok(catalog
        .models
        .into_iter()
        .filter(|model| model.visibility.as_deref() != Some("hide"))
        .map(|model| model.slug)
        .collect())
}

pub(crate) async fn complete(
    model: &str,
    prompt: &str,
    timeout_duration: Duration,
) -> Result<CodexCompletion> {
    let (model, effort) = split_model_effort(invocation_model(model));
    let workspace = TempDir::new().context("create isolated Codex workspace")?;
    let args = completion_args(model, effort, workspace.path());
    let output = run_codex(
        &args,
        Some(prompt.as_bytes()),
        timeout_duration,
        workspace.path(),
    )
    .await?;
    parse_completion(&output)
}

pub(crate) fn invocation_model(model: &str) -> &str {
    match model.split_once('/') {
        Some((prefix, rest)) if prefix.eq_ignore_ascii_case("codex") && !rest.is_empty() => rest,
        _ => model,
    }
}

async fn run_codex(
    args: &[OsString],
    input: Option<&[u8]>,
    timeout_duration: Duration,
    workspace: &Path,
) -> Result<Output> {
    let output = run_output(
        OsStr::new(CODEX_BINARY),
        args,
        input,
        timeout_duration,
        workspace,
        CLI_NAME,
    )
    .await
    .map_err(|error| match error.downcast_ref::<ProcessTimeout>() {
        Some(timeout) => CodexError::Timeout(timeout.seconds),
        None => CodexError::RunFailed(format!("{error:#}")),
    })?
    .ok_or(CodexError::NotInstalled)?;
    Ok(output)
}

fn completion_args(model: &str, effort: Option<&str>, workspace: &Path) -> Vec<OsString> {
    let mut args: Vec<OsString> = vec![
        "exec".into(),
        "--sandbox".into(),
        "read-only".into(),
        "--skip-git-repo-check".into(),
        "--ephemeral".into(),
        "--ignore-user-config".into(),
        "--ignore-rules".into(),
        "--json".into(),
        "--color".into(),
        "never".into(),
        "--cd".into(),
        workspace.into(),
        // One argument, so a model id cannot be read as another flag.
        format!("--model={model}").into(),
        "--config".into(),
        r#"web_search="disabled""#.into(),
        "--config".into(),
        // A JSON string is a valid TOML basic string for this ASCII text.
        format!(
            "developer_instructions={}",
            serde_json::Value::from(DEVELOPER_INSTRUCTIONS)
        )
        .into(),
    ];
    if let Some(effort) = effort {
        args.push("--config".into());
        args.push(format!("model_reasoning_effort={effort}").into());
    }
    for feature in DISABLED_FEATURES {
        args.push("--disable".into());
        args.push(feature.into());
    }
    // Read the prompt from stdin.
    args.push("-".into());
    args
}

fn parse_completion(output: &Output) -> Result<CodexCompletion> {
    let mut thread_id = None;
    let mut answer = None;
    let mut usage = None;
    let mut turn_error = None;
    for line in String::from_utf8_lossy(&output.stdout).lines() {
        let Ok(event) = serde_json::from_str::<serde_json::Value>(line) else {
            continue;
        };
        let Some(kind) = event.get("type").and_then(serde_json::Value::as_str) else {
            continue;
        };
        match kind {
            "thread.started" => {
                thread_id = event
                    .get("thread_id")
                    .and_then(serde_json::Value::as_str)
                    .map(str::to_string);
            }
            "turn.completed" => {
                usage = event
                    .get("usage")
                    .cloned()
                    .and_then(|usage| serde_json::from_value::<CodexUsage>(usage).ok());
            }
            "turn.failed" => {
                turn_error = Some(
                    event
                        .pointer("/error/message")
                        .and_then(serde_json::Value::as_str)
                        .unwrap_or("turn failed")
                        .to_string(),
                );
            }
            _ if kind.starts_with("item.") => {
                // Every item that is not model text is a tool call, in every
                // phase of the item. An item with no readable type also fails.
                let item_kind = event
                    .pointer("/item/type")
                    .and_then(serde_json::Value::as_str)
                    .ok_or_else(|| {
                        CodexError::OutputFormatChanged(format!("`{kind}` event has no item type"))
                    })?;
                if !PASSIVE_ITEM_TYPES.contains(&item_kind) {
                    return Err(CodexError::RunFailed(format!(
                        "unexpected tool event '{item_kind}'; a consult must not use tools"
                    ))
                    .into());
                }
                if item_kind == "agent_message" && kind == "item.completed" {
                    answer = event
                        .pointer("/item/text")
                        .and_then(serde_json::Value::as_str)
                        .map(str::to_string);
                }
            }
            _ => {}
        }
    }
    if turn_error.is_some() || !output.status.success() {
        return Err(failure(output, turn_error).into());
    }
    let usage = usage.ok_or_else(|| {
        CodexError::OutputFormatChanged("no `turn.completed` usage in the output".to_string())
    })?;
    let content = answer
        .filter(|text| !text.trim().is_empty())
        .ok_or(CodexError::EmptyResponse)?;
    Ok(CodexCompletion {
        content,
        usage: Usage {
            input_tokens: usage.input_tokens,
            output_tokens: usage.output_tokens,
            thoughts_tokens: usage.reasoning_output_tokens,
            total_tokens: usage
                .input_tokens
                .zip(usage.output_tokens)
                .map(|(input, output)| input.saturating_add(output)),
            ..Usage::default()
        },
        response_id: thread_id,
    })
}

/// The error for a failed run: the `turn.failed` message when there is one,
/// with stderr (or stdout) as the fallback. The login check reads both.
fn failure(output: &Output, turn_error: Option<String>) -> CodexError {
    let process = bounded_diagnostic(output);
    let lowered =
        format!("{} {process}", turn_error.as_deref().unwrap_or_default()).to_ascii_lowercase();
    let diagnostic = turn_error.unwrap_or(process);
    if ["not logged in", "codex login", "401 unauthorized"]
        .iter()
        .any(|needle| lowered.contains(needle))
    {
        CodexError::NotLoggedIn(diagnostic)
    } else {
        CodexError::RunFailed(diagnostic)
    }
}
