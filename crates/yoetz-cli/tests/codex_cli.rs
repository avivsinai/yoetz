#![cfg(unix)]

use assert_cmd::Command;
use serde_json::Value;
use std::fs;
use std::path::{Path, PathBuf};
use tempfile::TempDir;

const ANSWER: &str = r#"printf '%s\n' '{"type":"thread.started","thread_id":"codex-thread"}'
printf '%s\n' '{"type":"turn.started"}'
printf '%s\n' '{"type":"item.completed","item":{"id":"item_0","type":"agent_message","text":"codex answer","phase":"final_answer"}}'
printf '%s\n' '{"type":"turn.completed","usage":{"input_tokens":120,"cached_input_tokens":0,"output_tokens":7,"reasoning_output_tokens":3}}'
"#;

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

struct CodexFixture {
    dir: TempDir,
}

impl CodexFixture {
    /// A fake `codex` that logs its arguments and stdin, then runs `completion`.
    fn new(completion: &str) -> Self {
        let dir = tempfile::tempdir().unwrap();
        fs::create_dir(dir.path().join("bin")).unwrap();
        fs::write(
            dir.path().join("config.toml"),
            "[registry]\nauto_sync_secs = 0\n",
        )
        .unwrap();
        fs::write(
            dir.path().join("registry.json"),
            r#"{"version":1,"updated_at":null,"models":[]}"#,
        )
        .unwrap();
        let codex = dir.path().join("bin/codex");
        let codex_body = dir.path().join("bin/codex-body");
        fs::write(
            &codex_body,
            format!(
                r#"#!/bin/sh
if [ "$1" = "debug" ]; then
  printf '%s\n' '{{"models":[{{"slug":"gpt-6-astra","visibility":"list"}},{{"slug":"codex-auto-review","visibility":"hide"}}]}}'
  exit 0
fi
printf '%s\n' "$@" > "$CODEX_ARGS_PATH"
/bin/cat > "$CODEX_STDIN_PATH"
{completion}"#
            ),
        )
        .unwrap();
        install_executable(&codex_body, &codex);
        Self { dir }
    }

    fn path(&self, name: &str) -> PathBuf {
        self.dir.path().join(name)
    }

    fn command(&self) -> Command {
        #[allow(deprecated)]
        let mut command = Command::cargo_bin("yoetz").unwrap();
        command
            .env("YOETZ_CONFIG_PATH", self.path("config.toml"))
            .env("YOETZ_REGISTRY_PATH", self.path("registry.json"))
            .env("YOETZ_DIR", self.path("state"))
            .env("PATH", self.path("bin"))
            .env("CODEX_ARGS_PATH", self.path("args.log"))
            .env("CODEX_STDIN_PATH", self.path("stdin.log"))
            .env_remove("OPENAI_API_KEY")
            .env_remove("OPENROUTER_API_KEY")
            .args(["--format", "json"]);
        command
    }

    fn ask(&self, model: &str) -> std::process::Output {
        self.command()
            .args(["ask", "--no-session", "--model", model, "--prompt", "2+2?"])
            .output()
            .unwrap()
    }

    fn args(&self) -> Vec<String> {
        fs::read_to_string(self.path("args.log"))
            .unwrap()
            .lines()
            .map(str::to_string)
            .collect()
    }
}

fn has_pair(args: &[String], flag: &str, value: &str) -> bool {
    args.windows(2)
        .any(|pair| pair[0] == flag && pair[1] == value)
}

#[test]
fn ask_runs_codex_read_only_without_tools_and_prints_answer() {
    let fixture = CodexFixture::new(ANSWER);
    let output = fixture.ask("codex/gpt-6-astra:xhigh");
    assert!(
        output.status.success(),
        "stderr: {}",
        String::from_utf8_lossy(&output.stderr)
    );
    let payload: Value = serde_json::from_slice(&output.stdout).unwrap();
    assert_eq!(payload["provider"], "codex");
    assert_eq!(payload["content"], "codex answer");
    assert_eq!(payload["usage"]["input_tokens"], 120);
    assert_eq!(payload["usage"]["output_tokens"], 7);
    assert_eq!(payload["usage"]["thoughts_tokens"], 3);
    assert_eq!(payload["usage"]["total_tokens"], 127);

    assert_eq!(
        fs::read_to_string(fixture.path("stdin.log")).unwrap(),
        "2+2?"
    );
    let args = fixture.args();
    assert_eq!(args[0], "exec");
    assert!(has_pair(&args, "--sandbox", "read-only"));
    assert!(args.iter().any(|arg| arg == "--model=gpt-6-astra"));
    assert!(has_pair(&args, "--config", "model_reasoning_effort=xhigh"));
    assert!(has_pair(&args, "--config", r#"web_search="disabled""#));
    assert!(has_pair(&args, "--disable", "shell_tool"));
    assert!(has_pair(&args, "--disable", "code_mode_host"));
    assert!(args.iter().any(|arg| arg == "--ignore-user-config"));
    assert!(!args.iter().any(|arg| arg.contains("dangerously")));
}

#[test]
fn ask_without_effort_leaves_the_codex_default() {
    let fixture = CodexFixture::new(ANSWER);
    let output = fixture
        .command()
        .args(["ask", "--no-session", "--provider", "codex"])
        .args(["--model", "gpt-6-astra", "--prompt", "2+2?"])
        .output()
        .unwrap();
    assert!(output.status.success());
    let args = fixture.args();
    assert!(args.iter().any(|arg| arg == "--model=gpt-6-astra"));
    assert!(!args
        .iter()
        .any(|arg| arg.contains("model_reasoning_effort")));
}

#[test]
fn ask_rejects_a_tool_event() {
    let fixture = CodexFixture::new(
        r#"printf '%s\n' '{"type":"item.updated","item":{"id":"item_0","type":"command_execution","text":["not a string"]}}'
printf '%s\n' '{"type":"item.completed","item":{"id":"item_1","type":"agent_message","text":"must not pass"}}'
printf '%s\n' '{"type":"turn.completed","usage":{"input_tokens":1,"output_tokens":1}}'
"#,
    );
    let output = fixture.ask("codex/gpt-6-astra");
    assert!(!output.status.success());
    let stderr = String::from_utf8_lossy(&output.stderr);
    assert!(
        stderr.contains("unexpected tool event 'command_execution'"),
        "stderr: {stderr}"
    );
}

#[test]
fn ask_reports_the_codex_turn_failure() {
    let fixture = CodexFixture::new(
        r#"printf '%s\n' '{"type":"error","message":"Reconnecting... 1/5"}'
printf '%s\n' '{"type":"turn.failed","error":{"message":"The model is not supported when using Codex with a ChatGPT account."}}'
"#,
    );
    let output = fixture.ask("codex/no-such-model");
    assert!(!output.status.success());
    let stderr = String::from_utf8_lossy(&output.stderr);
    assert!(
        stderr.contains("Codex CLI failed: The model is not supported"),
        "stderr: {stderr}"
    );
}

#[test]
fn lists_visible_codex_models() {
    let fixture = CodexFixture::new(ANSWER);
    let output = fixture
        .command()
        .args(["models", "list", "--provider", "codex"])
        .output()
        .unwrap();
    assert!(
        output.status.success(),
        "stderr: {}",
        String::from_utf8_lossy(&output.stderr)
    );
    let payload: Value = serde_json::from_slice(&output.stdout).unwrap();
    let models = payload["models"].as_array().unwrap();
    assert_eq!(models.len(), 1);
    assert_eq!(models[0]["id"], "gpt-6-astra");
    assert_eq!(models[0]["provider"], "codex");
}

#[test]
fn codex_model_prefix_wins_over_a_configured_default_provider() {
    let fixture = CodexFixture::new(ANSWER);
    fs::write(
        fixture.path("config.toml"),
        "[registry]\nauto_sync_secs = 0\n\n[defaults]\nprovider = \"openrouter\"\n",
    )
    .unwrap();
    let output = fixture.ask("codex/gpt-6-astra");
    assert!(
        output.status.success(),
        "stderr: {}",
        String::from_utf8_lossy(&output.stderr)
    );
    let payload: Value = serde_json::from_slice(&output.stdout).unwrap();
    assert_eq!(payload["provider"], "codex");
}
