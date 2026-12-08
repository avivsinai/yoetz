#![cfg(unix)]

use assert_cmd::Command;
use serde_json::Value;
use std::fs;
use std::os::unix::fs::PermissionsExt;
use std::path::PathBuf;
use tempfile::TempDir;

fn yoetz() -> Command {
    #[allow(deprecated)]
    Command::cargo_bin("yoetz").unwrap()
}

struct AgyFixture {
    _dir: TempDir,
    config_path: PathBuf,
    registry_path: PathBuf,
    state_dir: PathBuf,
    bin_dir: PathBuf,
    source_path: PathBuf,
    args_path: PathBuf,
    stdin_path: PathBuf,
    reconstructed_path: PathBuf,
}

impl AgyFixture {
    fn new() -> Self {
        let dir = tempfile::tempdir().unwrap();
        let config_path = dir.path().join("config.toml");
        let registry_path = dir.path().join("registry.json");
        let state_dir = dir.path().join("state");
        let bin_dir = dir.path().join("bin");
        let source_path = dir.path().join("source.rs");
        let args_path = dir.path().join("agy-args.log");
        let stdin_path = dir.path().join("agy-stdin.log");
        let reconstructed_path = dir.path().join("reconstructed.md");
        fs::create_dir(&bin_dir).unwrap();
        fs::write(&source_path, "fn answer() -> u8 { 42 }\n").unwrap();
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
            source_path,
            args_path,
            stdin_path,
            reconstructed_path,
        };
        fixture.write_agy(
            r#"printf '%s\n' 'update available'
printf '%s\n' '{"event":"result","result":{"conversation_id":"agy-session","status":"SUCCESS","response":"agy answer","usage":{"input_tokens":11,"output_tokens":4,"thinking_tokens":2,"total_tokens":15}}}'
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
            .env("AGY_ARGS_PATH", &self.args_path)
            .env("AGY_STDIN_PATH", &self.stdin_path)
            .env("AGY_RECONSTRUCTED_PATH", &self.reconstructed_path)
            .env_remove("OPENAI_API_KEY")
            .env_remove("ANTHROPIC_API_KEY")
            .env_remove("GEMINI_API_KEY")
            .env_remove("OPENROUTER_API_KEY")
            .env_remove("XAI_API_KEY")
            .args(["--format", "json"]);
        command
    }

    fn write_agy(&self, completion: &str) {
        let agy = self.bin_dir.join("agy");
        fs::write(
            &agy,
            format!(
                r#"#!/bin/sh
if [ "$1" = "models" ]; then
  printf '%s\n' 'Fetching available models...' >&2
  printf 'gemini-4-neon-xhigh\tGemini 4 Neon (XHigh)\n'
  exit 0
fi
printf '%s\n' "$@" > "$AGY_ARGS_PATH"
/bin/cat > "$AGY_STDIN_PATH"
{completion}"#,
            ),
        )
        .unwrap();
        let mut permissions = fs::metadata(&agy).unwrap().permissions();
        permissions.set_mode(0o700);
        fs::set_permissions(agy, permissions).unwrap();
    }

    fn fail_before_reading_stdin(&self) {
        let agy = self.bin_dir.join("agy");
        fs::write(
            &agy,
            r#"#!/bin/sh
if [ "$1" = "models" ]; then
  printf 'gemini-4-neon-xhigh\tGemini 4 Neon (XHigh)\n'
  exit 0
fi
printf '%s\n' 'not logged in: test account' >&2
exit 1
"#,
        )
        .unwrap();
        let mut permissions = fs::metadata(&agy).unwrap().permissions();
        permissions.set_mode(0o700);
        fs::set_permissions(agy, permissions).unwrap();
    }

    fn large_prompt(&self) -> PathBuf {
        let path = self.source_path.with_file_name("large-prompt.md");
        fs::write(&path, "x".repeat(200_000)).unwrap();
        path
    }

    fn complete_chunk_reads(&self) {
        self.write_agy(
            r#"test -f "$PWD/bundle.part-001-of-007.md" || exit 23
/bin/cat "$PWD"/bundle.part-* > "$AGY_RECONSTRUCTED_PATH"
emit_read() {
  printf '%s\n' "{\"event\":\"step_update\",\"step_update\":{\"state\":\"DONE\",\"step_type\":\"tool\",\"tool_name\":\"read_file\",\"tool_info\":{\"name\":\"read_file\",\"parameters\":{\"Path\":\"$PWD/$1\"},\"output\":\"1 lines, $2 bytes\"}}}"
}
emit_read bundle.part-002-of-007.md 32768
emit_read bundle.part-001-of-007.md 32768
emit_read bundle.part-003-of-007.md 32768
emit_read bundle.part-004-of-007.md 32768
emit_read bundle.part-005-of-007.md 32768
emit_read bundle.part-006-of-007.md 32768
emit_read bundle.part-002-of-007.md 32768
printf '%s\n' "{\"event\":\"step_update\",\"step_update\":{\"state\":\"DONE\",\"step_type\":\"tool\",\"tool_name\":\"read_file\",\"tool_info\":{\"name\":\"read_file\",\"parameters\":{\"Path\":\"$PWD/bundle.part-002-of-007.md\",\"StartLine\":2,\"EndLine\":3},\"output\":\"2 lines, 100 bytes\"}}}"
emit_read bundle.part-007-of-007.md 3392
printf '%s\n' '{"event":"result","result":{"conversation_id":"agy-session","status":"SUCCESS","response":"chunk answer","usage":{}}}'
"#,
        );
    }

    fn incomplete_chunk_reads(&self) {
        self.write_agy(
            r#"printf '%s\n' "{\"event\":\"step_update\",\"step_update\":{\"state\":\"DONE\",\"step_type\":\"tool\",\"tool_name\":\"read_file\",\"tool_info\":{\"name\":\"read_file\",\"parameters\":{\"Path\":\"$PWD/bundle.part-001-of-007.md\"},\"output\":\"1 lines, 32768 bytes\"}}}"
printf '%s\n' '{"event":"result","result":{"conversation_id":"agy-session","status":"SUCCESS","response":"must not pass","usage":{}}}'
"#,
        );
    }

    fn late_chunk_receipts(&self) {
        self.write_agy(
            r#"emit_read() {
  printf '%s\n' "{\"event\":\"step_update\",\"step_update\":{\"state\":\"DONE\",\"step_type\":\"tool\",\"tool_name\":\"read_file\",\"tool_info\":{\"name\":\"read_file\",\"parameters\":{\"Path\":\"$PWD/$1\"},\"output\":\"1 lines, $2 bytes\"}}}"
}
emit_read bundle.part-001-of-007.md 32768
printf '%s\n' '{"event":"result","result":{"conversation_id":"agy-session","status":"SUCCESS","response":"must not pass","usage":{}}}'
emit_read bundle.part-002-of-007.md 32768
emit_read bundle.part-003-of-007.md 32768
emit_read bundle.part-004-of-007.md 32768
emit_read bundle.part-005-of-007.md 32768
emit_read bundle.part-006-of-007.md 32768
emit_read bundle.part-007-of-007.md 3392
"#,
        );
    }

    fn multiple_results(&self) {
        self.write_agy(
            r#"emit_read() {
  printf '%s\n' "{\"event\":\"step_update\",\"step_update\":{\"state\":\"DONE\",\"step_type\":\"tool\",\"tool_name\":\"read_file\",\"tool_info\":{\"name\":\"read_file\",\"parameters\":{\"Path\":\"$PWD/$1\"},\"output\":\"1 lines, $2 bytes\"}}}"
}
emit_read bundle.part-001-of-007.md 32768
emit_read bundle.part-002-of-007.md 32768
emit_read bundle.part-003-of-007.md 32768
emit_read bundle.part-004-of-007.md 32768
emit_read bundle.part-005-of-007.md 32768
emit_read bundle.part-006-of-007.md 32768
emit_read bundle.part-007-of-007.md 3392
printf '%s\n' '{"event":"result","result":{"conversation_id":"agy-session","status":"SUCCESS","response":"must not pass","usage":{}}}'
printf '%s\n' '{"event":"result","result":{"conversation_id":"agy-session","status":"SUCCESS","response":"also must not pass","usage":{}}}'
"#,
        );
    }

    fn empty_response_after_denial(&self) {
        self.write_agy(
            r#"printf '%s\n' 'tool permission denied: run_command' >&2
printf '%s\n' '{"event":"result","result":{"conversation_id":"agy-session","status":"SUCCESS","response":"  \n","error":"tool permission denied","usage":{}}}'
"#,
        );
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

#[test]
fn lists_live_agy_models() {
    let fixture = AgyFixture::new();
    let output = fixture
        .command()
        .args(["models", "list", "--provider", "agy", "-s", "neon-xhigh"])
        .output()
        .unwrap();
    assert!(output.status.success());
    let payload = json_stdout(&output);
    assert_eq!(payload["models"].as_array().unwrap().len(), 1);
    assert_eq!(payload["models"][0]["id"], "gemini-4-neon-xhigh");
    assert_eq!(payload["models"][0]["provider"], "agy");
}

#[test]
fn ask_passes_existing_bundle_inline_and_prints_answer() {
    let fixture = AgyFixture::new();
    let bundle = fixture
        .command()
        .args([
            "bundle",
            "--name",
            "agy-test",
            "--prompt",
            "What does answer return? Reply with one number.",
            "--files",
            fixture.source_path.to_str().unwrap(),
        ])
        .output()
        .unwrap();
    assert!(bundle.status.success());
    let bundle_path = json_stdout(&bundle)["artifacts"]["bundle_md"]
        .as_str()
        .unwrap()
        .to_string();
    let bundle_text = fs::read_to_string(&bundle_path).unwrap();

    let output = fixture
        .command()
        .args([
            "ask",
            "--no-session",
            "--provider",
            "agy",
            "--model",
            "gemini-4-neon-xhigh",
            "--prompt-file",
            &bundle_path,
        ])
        .output()
        .unwrap();
    assert!(
        output.status.success(),
        "stderr: {}",
        String::from_utf8_lossy(&output.stderr)
    );
    let payload = json_stdout(&output);
    assert_eq!(payload["provider"], "agy");
    assert_eq!(payload["content"], "agy answer");
    assert_eq!(payload["usage"]["input_tokens"], 11);
    assert_eq!(payload["usage"]["output_tokens"], 4);
    assert_eq!(payload["usage"]["thoughts_tokens"], 2);
    assert_eq!(payload["usage"]["total_tokens"], 15);

    let input: Value = serde_json::from_slice(&fs::read(&fixture.stdin_path).unwrap()).unwrap();
    assert_eq!(input["event"], "user");
    assert_eq!(
        input["message"]["content"].as_str().unwrap(),
        format!("Do not use tools. Answer from the text below only.\n\n{bundle_text}")
    );
    let args = fs::read_to_string(&fixture.args_path).unwrap();
    assert!(args.lines().any(|arg| arg == "--print="));
    assert!(args
        .lines()
        .zip(args.lines().skip(1))
        .any(|pair| pair == ("--model", "gemini-4-neon-xhigh")));
    assert!(args
        .lines()
        .zip(args.lines().skip(1))
        .any(|pair| pair == ("--mode", "plan")));
    assert!(args.lines().any(|arg| arg == "--sandbox"));
    assert!(args.lines().zip(args.lines().skip(1)).any(|pair| {
        pair == (
            "--settings",
            r#"{"permissions":{"allow":["read_file(*)"],"deny":["command(*)","unsandboxed(*)","write_file(*)","mcp(*)","read_url(*)","execute_url(*)","download_url(*)"]}}"#
        )
    }));
    assert!(!args.lines().any(|arg| arg == "--effort"));
}

#[test]
fn ask_fails_when_agy_denial_leaves_an_empty_response() {
    let fixture = AgyFixture::new();
    fixture.empty_response_after_denial();
    let output = fixture
        .command()
        .args([
            "ask",
            "--no-session",
            "--provider",
            "agy",
            "--model",
            "gemini-4-neon-xhigh",
            "--prompt",
            "run ls",
        ])
        .output()
        .unwrap();
    assert!(!output.status.success());
    let stderr = String::from_utf8_lossy(&output.stderr);
    assert!(
        stderr.contains("Antigravity CLI returned an empty response"),
        "stderr: {stderr}"
    );
    assert!(
        stderr.contains("tool permission denied"),
        "stderr: {stderr}"
    );
}

#[test]
fn ask_reports_login_error_when_agy_does_not_read_large_stdin() {
    let fixture = AgyFixture::new();
    fixture.fail_before_reading_stdin();
    let prompt_path = fixture.source_path.with_file_name("large-prompt.md");
    fs::write(&prompt_path, "x".repeat(128 * 1024)).unwrap();

    let output = fixture
        .command()
        .args([
            "ask",
            "--no-session",
            "--provider",
            "agy",
            "--model",
            "gemini-4-neon-xhigh",
            "--prompt-file",
            prompt_path.to_str().unwrap(),
        ])
        .output()
        .unwrap();
    assert!(!output.status.success());
    let stderr = String::from_utf8_lossy(&output.stderr);
    assert!(
        stderr.contains("Antigravity CLI is not logged in"),
        "stderr: {stderr}"
    );
    assert!(stderr.contains("not logged in: test account"));
}

#[test]
fn ask_delivers_large_prompt_as_byte_identical_chunks() {
    let fixture = AgyFixture::new();
    fixture.complete_chunk_reads();
    let prompt_path = fixture.large_prompt();
    let prompt_text = fs::read_to_string(&prompt_path).unwrap();

    let output = fixture
        .command()
        .args([
            "ask",
            "--no-session",
            "--provider",
            "agy",
            "--model",
            "gemini-4-neon-xhigh",
            "--prompt-file",
            prompt_path.to_str().unwrap(),
        ])
        .output()
        .unwrap();
    assert!(
        output.status.success(),
        "stderr: {}",
        String::from_utf8_lossy(&output.stderr)
    );
    assert_eq!(json_stdout(&output)["content"], "chunk answer");
    assert_eq!(
        fs::read_to_string(&fixture.reconstructed_path).unwrap(),
        prompt_text
    );
    let input: Value = serde_json::from_slice(&fs::read(&fixture.stdin_path).unwrap()).unwrap();
    let instruction = input["message"]["content"].as_str().unwrap();
    assert!(instruction.contains("consecutive parts of ONE document"));
    assert!(instruction.contains("bundle.part-007-of-007.md"));
    assert!(!instruction.contains(&prompt_text));
    let stderr = String::from_utf8_lossy(&output.stderr);
    assert!(stderr.contains("7 chunks; verified 8 full-file reads"));
}

#[test]
fn ask_rejects_chunk_receipts_after_the_terminal_result() {
    let fixture = AgyFixture::new();
    fixture.late_chunk_receipts();
    let prompt_path = fixture.large_prompt();

    let output = fixture
        .command()
        .args([
            "ask",
            "--no-session",
            "--provider",
            "agy",
            "--model",
            "gemini-4-neon-xhigh",
            "--prompt-file",
            prompt_path.to_str().unwrap(),
        ])
        .output()
        .unwrap();
    assert!(!output.status.success());
    let stderr = String::from_utf8_lossy(&output.stderr);
    assert!(stderr.contains("after terminal result"), "stderr: {stderr}");
}

#[test]
fn ask_rejects_multiple_terminal_results() {
    let fixture = AgyFixture::new();
    fixture.multiple_results();
    let prompt_path = fixture.large_prompt();

    let output = fixture
        .command()
        .args([
            "ask",
            "--no-session",
            "--provider",
            "agy",
            "--model",
            "gemini-4-neon-xhigh",
            "--prompt-file",
            prompt_path.to_str().unwrap(),
        ])
        .output()
        .unwrap();
    assert!(!output.status.success());
    let stderr = String::from_utf8_lossy(&output.stderr);
    assert!(
        stderr.contains("multiple result events"),
        "stderr: {stderr}"
    );
}

#[test]
fn ask_fails_when_agy_does_not_read_every_chunk() {
    let fixture = AgyFixture::new();
    fixture.incomplete_chunk_reads();
    let prompt_path = fixture.large_prompt();

    let output = fixture
        .command()
        .args([
            "ask",
            "--no-session",
            "--provider",
            "agy",
            "--model",
            "gemini-4-neon-xhigh",
            "--prompt-file",
            prompt_path.to_str().unwrap(),
        ])
        .output()
        .unwrap();
    assert!(!output.status.success());
    let stderr = String::from_utf8_lossy(&output.stderr);
    assert!(
        stderr.contains("incomplete prompt read"),
        "stderr: {stderr}"
    );
    assert!(
        stderr.contains("first unverified chunk is bundle.part-002-of-007.md"),
        "stderr: {stderr}"
    );
}
