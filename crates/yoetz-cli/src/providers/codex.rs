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
// feature name, so keep this list to stable features.
const DISABLED_FEATURES: [&str; 11] = [
    "shell_tool",
    "unified_exec",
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
    #[error("Codex reasoning effort '{0}' is not valid; use lowercase letters only, for example `gpt-6-astra:xhigh`. `yoetz models list --provider codex` lists the models")]
    InvalidEffort(String),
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
struct CodexEvent {
    #[serde(rename = "type")]
    kind: String,
    thread_id: Option<String>,
    item: Option<CodexItem>,
    usage: Option<CodexUsage>,
    message: Option<String>,
    error: Option<CodexFailure>,
}

#[derive(Debug, Deserialize)]
struct CodexItem {
    #[serde(rename = "type")]
    kind: String,
    text: Option<String>,
}

#[derive(Debug, Deserialize)]
struct CodexFailure {
    message: String,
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
    if let Some(effort) = effort {
        // The effort goes into a `key=value` config override.
        if !effort.bytes().all(|byte| byte.is_ascii_lowercase()) {
            return Err(CodexError::InvalidEffort(effort.to_string()).into());
        }
    }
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
        "--model".into(),
        model.into(),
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
    let mut last_error = None;
    for line in String::from_utf8_lossy(&output.stdout).lines() {
        let Ok(event) = serde_json::from_str::<CodexEvent>(line) else {
            continue;
        };
        match event.kind.as_str() {
            "thread.started" => thread_id = event.thread_id,
            "item.started" | "item.completed" => {
                let Some(item) = event.item else { continue };
                if !PASSIVE_ITEM_TYPES.contains(&item.kind.as_str()) {
                    return Err(CodexError::RunFailed(format!(
                        "unexpected tool event '{}'; a consult must not use tools",
                        item.kind
                    ))
                    .into());
                }
                if item.kind == "agent_message" && event.kind == "item.completed" {
                    answer = item.text;
                }
            }
            "turn.completed" => usage = event.usage,
            "turn.failed" => last_error = event.error.map(|error| error.message),
            "error" => last_error = event.message,
            _ => {}
        }
    }
    if !output.status.success() {
        return Err(failure(output, last_error).into());
    }
    let usage = usage.ok_or_else(|| {
        CodexError::OutputFormatChanged("no `turn.completed` event in the output".to_string())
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
                .map(|(input, output)| input + output),
            ..Usage::default()
        },
        response_id: thread_id,
    })
}

fn failure(output: &Output, event_error: Option<String>) -> CodexError {
    let diagnostic = event_error.unwrap_or_else(|| bounded_diagnostic(output));
    let lowered = diagnostic.to_ascii_lowercase();
    if ["not logged in", "codex login", "401 unauthorized"]
        .iter()
        .any(|needle| lowered.contains(needle))
    {
        CodexError::NotLoggedIn(diagnostic)
    } else {
        CodexError::RunFailed(diagnostic)
    }
}
