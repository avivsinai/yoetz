#![cfg(unix)]

use assert_cmd::Command;
use serde_json::Value;
use std::fs;
use std::path::{Path, PathBuf};
use tempfile::TempDir;

fn yoetz() -> Command {
    #[allow(deprecated)]
    Command::cargo_bin("yoetz").unwrap()
}

/// yz-qkd: build an executable via a child `install` so this process never
/// holds a write descriptor on it (a forking test thread would inherit it, and
/// Linux refuses to exec a file open for writing — 'Text file busy').
fn install_executable(data: &Path, script: &Path) {
    let status = std::process::Command::new("install")
        .arg("-m")
        .arg("700")
        .arg(data)
        .arg(script)
        .status()
        .unwrap();
    assert!(status.success(), "install -m 700 failed");
}

struct ClaudeFixture {
    _dir: TempDir,
    config_path: PathBuf,
    registry_path: PathBuf,
    state_dir: PathBuf,
    bin_dir: PathBuf,
    args_path: PathBuf,
    stdin_path: PathBuf,
}

impl ClaudeFixture {
    fn new() -> Self {
        let dir = tempfile::tempdir().unwrap();
        let config_path = dir.path().join("config.toml");
        let registry_path = dir.path().join("registry.json");
        let state_dir = dir.path().join("state");
        let bin_dir = dir.path().join("bin");
        let args_path = dir.path().join("claude-args.log");
        let stdin_path = dir.path().join("claude-stdin.log");
        fs::create_dir(&bin_dir).unwrap();
        fs::write(&config_path, "[registry]\nauto_sync_secs = 0\n").unwrap();
        fs::write(
            &registry_path,
            r#"{"version":1,"updated_at":null,"models":[]}"#,
        )
        .unwrap();
        let fixture = Self {
            _dir: dir,
            config_path,
            registry_path,
            state_dir,
            bin_dir,
            args_path,
            stdin_path,
        };
        fixture.write_claude(
            r#"printf '%s\n' 'harmless warning' >&2
printf '%s\n' '{"type":"result","subtype":"success","is_error":false,"num_turns":1,"result":"PONG","session_id":"session-123","total_cost_usd":0.0767,"permission_denials":[],"terminal_reason":"completed","usage":{"input_tokens":2,"cache_creation_input_tokens":4775,"cache_read_input_tokens":649,"output_tokens":5,"output_tokens_details":{"thinking_tokens":3}}}'
"#,
        );
        fixture
    }

    fn command(&self) -> Command {
        let mut command = yoetz();
        command
            .env("YOETZ_CONFIG_PATH", &self.config_path)
            .env("YOETZ_REGISTRY_PATH", &self.registry_path)
            .env("YOETZ_DIR", &self.state_dir)
            .env("PATH", &self.bin_dir)
            .env("CLAUDE_ARGS_PATH", &self.args_path)
            .env("CLAUDE_STDIN_PATH", &self.stdin_path)
            .env_remove("OPENAI_API_KEY")
            .env_remove("ANTHROPIC_API_KEY")
            .env_remove("GEMINI_API_KEY")
            .env_remove("OPENROUTER_API_KEY")
            .env_remove("XAI_API_KEY")
            .args(["--format", "json"]);
        command
    }

    fn write_claude(&self, completion: &str) {
        let claude = self.bin_dir.join("claude");
        let claude_body = self.bin_dir.join("claude-body");
        fs::write(
            &claude_body,
            format!(
                r#"#!/bin/sh
printf '%s\n' "$@" > "$CLAUDE_ARGS_PATH"
/bin/cat > "$CLAUDE_STDIN_PATH"
{completion}"#,
            ),
        )
        .unwrap();
        install_executable(&claude_body, &claude);
    }

    fn args(&self) -> String {
        fs::read_to_string(&self.args_path).unwrap()
    }
}

fn json_stdout(output: &std::process::Output) -> Value {
    serde_json::from_slice(&output.stdout).unwrap_or_else(|error| {
        panic!(
            "stdout was not JSON: {error}\nstdout: {}\nstderr: {}",
            String::from_utf8_lossy(&output.stdout),
            String::from_utf8_lossy(&output.stderr)
        )
    })
}

fn assert_arg_pair(args: &str, flag: &str, value: &str) {
    assert!(
        args.lines()
            .zip(args.lines().skip(1))
            .any(|pair| pair == (flag, value)),
        "missing {flag} {value} in:\n{args}"
    );
}

#[test]
fn ask_maps_claude_success_and_safe_args() {
    let fixture = ClaudeFixture::new();
    let output = fixture
        .command()
        .args([
            "ask",
            "--no-session",
            "--provider",
            "claude",
            "--model",
            "fable:max",
            "--prompt",
            "Say PONG",
        ])
        .output()
        .unwrap();

    assert!(
        output.status.success(),
        "stderr: {}",
        String::from_utf8_lossy(&output.stderr)
    );
    let payload = json_stdout(&output);
    assert_eq!(payload["provider"], "claude");
    assert_eq!(payload["content"], "PONG");
    assert_eq!(payload["usage"]["input_tokens"], 5426);
    assert_eq!(payload["usage"]["output_tokens"], 5);
    assert_eq!(payload["usage"]["thoughts_tokens"], 3);
    assert_eq!(payload["usage"]["total_tokens"], 5431);
    assert!(payload["usage"]["cost_usd"].is_null());

    let args = fixture.args();
    assert!(args.lines().any(|line| line == "--model=fable"));
    assert_arg_pair(&args, "--effort", "max");
    assert_arg_pair(&args, "--permission-prompts", "none");
    assert!(args.lines().any(|line| line == "--safe-mode"));
    assert!(args.lines().any(|line| line == "--strict-mcp-config"));
    assert!(args.lines().any(|line| line == "--disable-slash-commands"));
    assert!(args.lines().any(|line| line == "--no-session-persistence"));
    let tools = args.lines().position(|line| line == "--tools").unwrap();
    assert_eq!(args.lines().nth(tools + 1), Some(""));
    assert!(!args.contains("dangerously"));
    assert_eq!(fs::read_to_string(&fixture.stdin_path).unwrap(), "Say PONG");
}

#[test]
fn claude_prefix_wins_over_a_configured_default_provider_and_sends_no_effort() {
    let fixture = ClaudeFixture::new();
    fs::write(
        &fixture.config_path,
        "[registry]\nauto_sync_secs = 0\n\n[defaults]\nprovider = \"openrouter\"\n",
    )
    .unwrap();
    let output = fixture
        .command()
        .args([
            "ask",
            "--no-session",
            "--model",
            "claude/opus",
            "--prompt",
            "Say PONG",
        ])
        .output()
        .unwrap();

    assert!(
        output.status.success(),
        "stderr: {}",
        String::from_utf8_lossy(&output.stderr)
    );
    assert_eq!(json_stdout(&output)["provider"], "claude");
    let args = fixture.args();
    assert!(args.lines().any(|line| line == "--model=opus"));
    assert!(!args.lines().any(|line| line == "--effort"));
}

#[test]
fn ask_rejects_unknown_effort_before_running_claude() {
    let fixture = ClaudeFixture::new();
    let output = fixture
        .command()
        .args([
            "ask",
            "--no-session",
            "--provider",
            "claude",
            "--model",
            "fable:turbo",
            "--prompt",
            "Say PONG",
        ])
        .output()
        .unwrap();

    assert!(!output.status.success());
    let stderr = String::from_utf8_lossy(&output.stderr);
    assert!(stderr.contains("turbo"), "stderr: {stderr}");
    for effort in ["low", "medium", "high", "xhigh", "max"] {
        assert!(stderr.contains(effort), "stderr: {stderr}");
    }
    assert!(!fixture.args_path.exists());
}

#[test]
fn ask_reports_claude_json_error_from_failed_process() {
    let fixture = ClaudeFixture::new();
    fixture.write_claude(
        // The real shape of an unknown-model failure, with a stderr warning.
        r#"printf '%s\n' 'Warning: a harmless notice' >&2
printf '%s\n' '{"type":"result","subtype":"success","is_error":true,"terminal_reason":"api_error","result":"There is an issue with the selected model (no-such-model-xyz).","permission_denials":[]}'
exit 1
"#,
    );
    let output = fixture
        .command()
        .args([
            "ask",
            "--no-session",
            "--provider",
            "claude",
            "--model",
            "no-such-model-xyz",
            "--prompt",
            "Say PONG",
        ])
        .output()
        .unwrap();

    assert!(!output.status.success());
    let stderr = String::from_utf8_lossy(&output.stderr);
    assert!(
        stderr.contains("Claude Code CLI failed: There is an issue with the selected model"),
        "stderr: {stderr}"
    );
}

#[test]
fn ask_rejects_permission_denials() {
    let fixture = ClaudeFixture::new();
    fixture.write_claude(
        r#"printf '%s\n' '{"type":"result","subtype":"success","is_error":false,"result":"must not pass","session_id":"session-123","permission_denials":[{"tool_name":"Bash"}],"usage":{}}'
"#,
    );
    let output = fixture
        .command()
        .args([
            "ask",
            "--no-session",
            "--provider",
            "claude",
            "--model",
            "fable",
            "--prompt",
            "Say PONG",
        ])
        .output()
        .unwrap();

    assert!(!output.status.success());
    let stderr = String::from_utf8_lossy(&output.stderr);
    assert!(stderr.contains("permission denial"));
}
