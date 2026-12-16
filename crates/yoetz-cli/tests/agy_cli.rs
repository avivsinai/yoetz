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

struct AgyFixture {
    _dir: TempDir,
    config_path: PathBuf,
    registry_path: PathBuf,
    state_dir: PathBuf,
    bin_dir: PathBuf,
    source_path: PathBuf,
    args_path: PathBuf,
    stdin_path: PathBuf,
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
        };
        fixture.write_agy(
            r#"printf '%s\n' 'update available'
printf '%s\n' '{"event":"result","result":{"conversation_id":"agy-session","status":"SUCCESS","response":"agy answer","num_turns":1,"usage":{"input_tokens":11,"output_tokens":4,"thinking_tokens":2,"total_tokens":15}}}'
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
        let agy_body = self.bin_dir.join("agy-body");
        fs::write(
            &agy_body,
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
        install_executable(&agy_body, &agy);
    }

    fn fail_before_reading_stdin(&self) {
        let agy = self.bin_dir.join("agy");
        let agy_body = self.bin_dir.join("agy-body");
        fs::write(
            &agy_body,
            r#"#!/bin/sh
if [ "$1" = "models" ]; then
  printf 'gemini-4-neon-xhigh\tGemini 4 Neon (XHigh)\n'
fi
printf '%s\n' 'not logged in: test account' >&2
exit 1
"#,
        )
        .unwrap();
        install_executable(&agy_body, &agy);
    }

    fn large_prompt(&self) -> PathBuf {
        let path = self.source_path.with_file_name("large-prompt.md");
        let mut text = String::new();
        while text.len() <= 200_000 {
            text.push_str(&format!("line: {:04} {}\n", text.len(), "é".repeat(80)));
        }
        fs::write(&path, text).unwrap();
        path
    }

    fn multipart_results(&self) {
        self.write_agy(
            r#"printf '%s\n' '{"event":"result","result":{"conversation_id":"agy-session","status":"SUCCESS","response":"ACK","num_turns":1,"usage":{"input_tokens":100,"output_tokens":20,"thinking_tokens":5,"total_tokens":125}}}'
printf '%s\n' '{"event":"result","result":{"conversation_id":"agy-session","status":"SUCCESS","response":"multipart answer","num_turns":2,"usage":{"input_tokens":150,"output_tokens":30,"thinking_tokens":8,"total_tokens":188}}}'
"#,
        );
    }

    fn duplicate_first_result(&self) {
        self.write_agy(
            r#"printf '%s\n' '{"event":"result","result":{"conversation_id":"agy-session","status":"SUCCESS","response":"ACK","num_turns":1,"usage":{}}}'
printf '%s\n' '{"event":"result","result":{"conversation_id":"agy-session","status":"SUCCESS","response":"ACK","num_turns":1,"usage":{}}}'
"#,
        );
    }

    fn missing_result(&self) {
        self.write_agy(
            r#"printf '%s\n' '{"event":"result","result":{"conversation_id":"agy-session","status":"SUCCESS","response":"ACK","num_turns":1,"usage":{}}}'
"#,
        );
    }

    fn extra_result(&self) {
        self.multipart_results();
        let agy = self.bin_dir.join("agy");
        let agy_body = self.bin_dir.join("agy-body");
        let mut text = fs::read_to_string(&agy).unwrap();
        text.push_str(
            r#"printf '%s\n' '{"event":"result","result":{"conversation_id":"agy-session","status":"SUCCESS","response":"must not pass","num_turns":3,"usage":{}}}'
"#,
        );
        fs::write(&agy_body, text).unwrap();
        install_executable(&agy_body, &agy);
    }

    fn denied_empty_result(&self) {
        self.write_agy(
            r#"printf '%s\n' 'jetski: no output produced — a tool required the "read_file" permission that headless mode cannot prompt for, so it was auto-denied.' >&2
printf '%s\n' '{"event":"result","result":{"conversation_id":"agy-session","status":"SUCCESS","response":"","num_turns":1,"denied_actions":[{"action":"read_file","display_name":"ReadFile"}],"usage":{}}}'
"#,
        );
    }

    fn tool_event(&self) {
        self.write_agy(
            r#"printf '%s\n' '{"event":"step_update","step_update":{"state":"ERROR","step_type":"tool","tool_name":"read_file","tool_info":{"name":"read_file","parameters":{"Path":"/secret"}}}}'
printf '%s\n' '{"event":"result","result":{"conversation_id":"agy-session","status":"SUCCESS","response":"must not pass","num_turns":1,"usage":{}}}'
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
            "--format",
            "json",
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
            r#"{"permissions":{"deny":["command(*)","unsandboxed(*)","write_file(*)","mcp(*)","read_url(*)","execute_url(*)","download_url(*)","read_file(*)"]}}"#
        )
    }));
    assert!(!args.lines().any(|arg| arg == "--effort"));
}

#[test]
fn ask_rejects_denied_action_with_empty_real_result_shape() {
    let fixture = AgyFixture::new();
    fixture.denied_empty_result();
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
            "read a file",
        ])
        .output()
        .unwrap();
    assert!(!output.status.success());
    let stderr = String::from_utf8_lossy(&output.stderr);
    assert!(stderr.contains("part 1"), "stderr: {stderr}");
    assert!(stderr.contains("read_file"), "stderr: {stderr}");
}

#[test]
fn ask_rejects_unexpected_tool_event() {
    let fixture = AgyFixture::new();
    fixture.tool_event();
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
            "answer",
        ])
        .output()
        .unwrap();
    assert!(!output.status.success());
    let stderr = String::from_utf8_lossy(&output.stderr);
    assert!(stderr.contains("unexpected tool event"), "stderr: {stderr}");
    assert!(stderr.contains("read_file"), "stderr: {stderr}");
}

#[test]
fn ask_reports_run_failure_when_failed_result_has_no_num_turns() {
    let fixture = AgyFixture::new();
    fixture.write_agy(
        r#"printf '%s\n' '{"event":"result","result":{"conversation_id":"agy-session","status":"ERROR","response":"","error":"quota exhausted","usage":{}}}'
"#,
    );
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
            "answer",
        ])
        .output()
        .unwrap();
    assert!(!output.status.success());
    let stderr = String::from_utf8_lossy(&output.stderr);
    assert!(
        stderr.contains("Antigravity CLI failed"),
        "stderr: {stderr}"
    );
    assert!(stderr.contains("part 1 failed: quota exhausted"));
    assert!(!stderr.contains("output format changed"));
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
fn ask_delivers_large_prompt_as_byte_identical_inline_parts() {
    let fixture = AgyFixture::new();
    fixture.multipart_results();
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
    let payload = json_stdout(&output);
    assert_eq!(payload["content"], "multipart answer");
    assert_eq!(payload["usage"]["input_tokens"], 150);
    assert_eq!(payload["usage"]["output_tokens"], 30);
    assert_eq!(payload["usage"]["thoughts_tokens"], 8);
    assert_eq!(payload["usage"]["total_tokens"], 188);

    let stdin = fs::read(&fixture.stdin_path).unwrap();
    let messages: Vec<Value> = serde_json::Deserializer::from_slice(&stdin)
        .into_iter()
        .map(|message| message.unwrap())
        .collect();
    assert_eq!(messages.len(), 2);
    let mut reconstructed = String::new();
    for (index, message) in messages.iter().enumerate() {
        let text = message["message"]["content"].as_str().unwrap();
        assert!(text.len() <= 180_000);
        let (header, part) = text.split_once("\n\n").unwrap();
        assert!(header.contains(&format!("Part {} of 2", index + 1)));
        if index + 1 < messages.len() {
            assert!(header.contains("Reply with only: ACK"));
        } else {
            assert!(header.contains("the last part"));
        }
        assert!(part.is_empty() || part.ends_with('\n'));
        reconstructed.push_str(part);
    }
    assert_eq!(reconstructed.as_bytes(), prompt_text.as_bytes());
    let args = fs::read_to_string(&fixture.args_path).unwrap();
    assert!(args
        .lines()
        .zip(args.lines().skip(1))
        .any(|pair| pair.0 == "--settings"
            && !pair.1.contains("allow")
            && pair.1.contains("read_file(*)")));
}

fn agy_messages(fixture: &AgyFixture) -> Vec<String> {
    let stdin = fs::read(&fixture.stdin_path).unwrap();
    serde_json::Deserializer::from_slice(&stdin)
        .into_iter::<Value>()
        .map(|message| {
            message.unwrap()["message"]["content"]
                .as_str()
                .unwrap()
                .to_string()
        })
        .collect()
}

#[test]
fn ask_bundle_keeps_the_repeated_task_whole_in_the_last_agy_part() {
    let fixture = AgyFixture::new();
    fixture.multipart_results();
    // Sizes put the plain part boundary (about 180 KB) inside the repeated
    // task, which starts near 160 KB.
    // A file, not argv: Linux caps one argument at 128 KiB.
    // The task also quotes the repeat heading: the split must still be at the
    // real block, which is found by structure.
    let task_text = format!(
        "{}Keep this heading in your answer:\n\n## User Prompt (repeated)\n\n{}",
        "task line\n".repeat(3_500),
        "task line\n".repeat(3_500)
    );
    let task = fixture.source_path.with_file_name("task.md");
    fs::write(&task, &task_text).unwrap();
    let notes = fixture.source_path.with_file_name("notes.txt");
    fs::write(&notes, "note line\n".repeat(9_000)).unwrap();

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
            task.to_str().unwrap(),
            "--files",
            notes.to_str().unwrap(),
        ])
        .output()
        .unwrap();
    assert!(
        output.status.success(),
        "stderr: {}",
        String::from_utf8_lossy(&output.stderr)
    );

    let messages = agy_messages(&fixture);
    assert_eq!(messages.len(), 2);
    let (_, last_part) = messages[1].split_once("\n\n").unwrap();
    assert!(
        last_part.starts_with("## User Prompt (repeated)\n\nThe same prompt as at the top"),
        "last part starts with: {:?}",
        &last_part[..last_part.len().min(80)]
    );
    assert!(last_part.ends_with(&format!("```text\n{task_text}```\n")));
}

#[test]
fn ask_bundle_near_the_agy_limit_is_sent_without_the_repeat() {
    let fixture = AgyFixture::new();
    fixture.multipart_results();
    // A file, not argv: Linux caps one argument at 128 KiB.
    let task = fixture.source_path.with_file_name("task.md");
    fs::write(&task, "task line\n".repeat(10_000)).unwrap();
    let notes = fixture.source_path.with_file_name("notes.txt");
    fs::write(&notes, "note line\n".repeat(15_000)).unwrap();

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
            task.to_str().unwrap(),
            "--files",
            notes.to_str().unwrap(),
        ])
        .output()
        .unwrap();
    assert!(
        output.status.success(),
        "stderr: {}",
        String::from_utf8_lossy(&output.stderr)
    );

    let sent: usize = agy_messages(&fixture).iter().map(String::len).sum();
    assert!(
        sent > 250_000 && sent <= 288 * 1024 + 2 * 160,
        "sent {sent}"
    );
    assert!(!agy_messages(&fixture)
        .iter()
        .any(|part| part.contains("## User Prompt (repeated)")));
}

#[test]
fn ask_bundle_at_the_agy_limit_is_sent_without_the_manifest() {
    // Plain rendering of these two files with the prompt `review` is exactly
    // the agy cap (294,912 bytes). The manifest alone would cross it.
    let ask = |second_file_bytes: usize| {
        let fixture = AgyFixture::new();
        fixture.multipart_results();
        let dir = fixture.source_path.parent().unwrap().join("notes");
        fs::create_dir(&dir).unwrap();
        fs::write(dir.join("notes-a.txt"), "a".repeat(147_000)).unwrap();
        fs::write(dir.join("notes-b.txt"), "b".repeat(second_file_bytes)).unwrap();
        let output = fixture
            .command()
            .current_dir(&dir)
            .args([
                "ask",
                "--provider",
                "agy",
                "--model",
                "gemini-4-neon-xhigh",
                "--prompt",
                "review",
                "--files",
                "notes-a.txt",
                "--files",
                "notes-b.txt",
            ])
            .output()
            .unwrap();
        (fixture, output)
    };

    let (fixture, output) = ask(147_470);
    assert!(
        output.status.success(),
        "stderr: {}",
        String::from_utf8_lossy(&output.stderr)
    );
    let sent: String = agy_messages(&fixture)
        .iter()
        .map(|message| message.split_once("\n\n").unwrap().1)
        .collect();
    assert_eq!(sent.len(), 288 * 1024);
    assert!(!sent.contains("## Manifest"));
    // The saved artifact keeps the manifest.
    let payload = json_stdout(&output);
    let saved = fs::read_to_string(payload["artifacts"]["bundle_md"].as_str().unwrap()).unwrap();
    assert!(saved.contains("## Manifest"));

    let (_fixture, output) = ask(147_471);
    assert!(!output.status.success());
    // One byte more: the plain form is over the cap too, so nothing is sent.
    assert!(String::from_utf8_lossy(&output.stderr).contains("total cap is 294912 bytes"));
}

#[test]
fn ask_bundle_keeps_the_repeated_task_for_agy_when_only_the_manifest_would_drop_it() {
    // Plain: fits the cap with the repeated task. Decorated: the manifest
    // and the fence name leave no room for the repeat.
    let fixture = AgyFixture::new();
    // Three parts: two for the file, one for the repeated task kept whole.
    fixture.write_agy(
        r#"printf '%s\n' '{"event":"result","result":{"conversation_id":"agy-session","status":"SUCCESS","response":"ACK","num_turns":1,"usage":{}}}'
printf '%s\n' '{"event":"result","result":{"conversation_id":"agy-session","status":"SUCCESS","response":"ACK","num_turns":2,"usage":{}}}'
printf '%s\n' '{"event":"result","result":{"conversation_id":"agy-session","status":"SUCCESS","response":"answer","num_turns":3,"usage":{}}}'
"#,
    );
    let dir = fixture.source_path.parent().unwrap().join("code");
    fs::create_dir(&dir).unwrap();
    fs::write(dir.join("x.rs"), "x".repeat(293_170)).unwrap();
    let task = dir.join("task.md");
    fs::write(&task, "t".repeat(600)).unwrap();

    let output = fixture
        .command()
        .current_dir(&dir)
        .args([
            "ask",
            "--provider",
            "agy",
            "--model",
            "gemini-4-neon-xhigh",
            "--prompt-file",
            task.to_str().unwrap(),
            "--files",
            "x.rs",
            "--max-file-bytes",
            "400000",
        ])
        .output()
        .unwrap();
    assert!(
        output.status.success(),
        "stderr: {}",
        String::from_utf8_lossy(&output.stderr)
    );
    let messages = agy_messages(&fixture);
    let last = messages.last().unwrap();
    assert!(last.contains("## User Prompt (repeated)"));
    assert!(!messages.concat().contains("## Manifest"));
}

#[test]
fn bundle_saved_at_the_agy_limit_round_trips_through_ask_prompt_file() {
    // The documented flow: `yoetz bundle`, then `ask --prompt-file`. The plain
    // form of this bundle is exactly the agy cap, the manifest would cross it.
    let fixture = AgyFixture::new();
    fixture.multipart_results();
    let dir = fixture.source_path.parent().unwrap().join("notes");
    fs::create_dir(&dir).unwrap();
    fs::write(dir.join("notes-a.txt"), "a".repeat(147_000)).unwrap();
    fs::write(dir.join("notes-b.txt"), "b".repeat(147_470)).unwrap();

    let bundled = fixture
        .command()
        .current_dir(&dir)
        .args([
            "bundle",
            "--prompt",
            "review",
            "--files",
            "notes-a.txt",
            "--files",
            "notes-b.txt",
        ])
        .output()
        .unwrap();
    assert!(
        bundled.status.success(),
        "stderr: {}",
        String::from_utf8_lossy(&bundled.stderr)
    );
    let bundle_md = json_stdout(&bundled)["artifacts"]["bundle_md"]
        .as_str()
        .unwrap()
        .to_string();
    assert_eq!(fs::metadata(&bundle_md).unwrap().len(), 288 * 1024);
    assert!(
        String::from_utf8_lossy(&bundled.stderr).contains("saved the bundle without the manifest")
    );

    let asked = fixture
        .command()
        .args([
            "ask",
            "--no-session",
            "--provider",
            "agy",
            "--model",
            "gemini-4-neon-xhigh",
            "--prompt-file",
            &bundle_md,
        ])
        .output()
        .unwrap();
    assert!(
        asked.status.success(),
        "stderr: {}",
        String::from_utf8_lossy(&asked.stderr)
    );
    assert_eq!(json_stdout(&asked)["content"], "multipart answer");
}

#[test]
fn ask_rejects_duplicate_first_turn_instead_of_final_answer() {
    let fixture = AgyFixture::new();
    fixture.duplicate_first_result();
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
            fixture.large_prompt().to_str().unwrap(),
        ])
        .output()
        .unwrap();
    assert!(!output.status.success());
    let stderr = String::from_utf8_lossy(&output.stderr);
    assert!(
        stderr.contains("part 2: expected num_turns=2, got 1"),
        "stderr: {stderr}"
    );
}

#[test]
fn ask_rejects_missing_part_result() {
    let fixture = AgyFixture::new();
    fixture.missing_result();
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
            fixture.large_prompt().to_str().unwrap(),
        ])
        .output()
        .unwrap();
    assert!(!output.status.success());
    let stderr = String::from_utf8_lossy(&output.stderr);
    assert!(
        stderr.contains("missing result for part 2 of 2"),
        "stderr: {stderr}"
    );
}

#[test]
fn ask_rejects_extra_part_result() {
    let fixture = AgyFixture::new();
    fixture.extra_result();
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
            fixture.large_prompt().to_str().unwrap(),
        ])
        .output()
        .unwrap();
    assert!(!output.status.success());
    let stderr = String::from_utf8_lossy(&output.stderr);
    assert!(
        stderr.contains("unexpected event after part 2"),
        "stderr: {stderr}"
    );
}

#[test]
fn ask_rejects_prompt_above_total_limit_before_running() {
    let fixture = AgyFixture::new();
    // A file, not argv: Linux caps one argument at 128 KiB.
    let prompt_path = fixture.source_path.with_file_name("too-large.md");
    fs::write(&prompt_path, "x".repeat(288 * 1024 + 1)).unwrap();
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
    assert!(stderr.contains("294913 bytes"), "stderr: {stderr}");
    assert!(
        stderr.contains("total cap is 294912 bytes"),
        "stderr: {stderr}"
    );
    assert!(!fixture.stdin_path.exists());
}

#[test]
fn agy_model_prefix_wins_over_a_configured_default_provider() {
    let fixture = AgyFixture::new();
    fs::write(
        &fixture.config_path,
        "[registry]\nauto_sync_secs = 0\n\n[defaults]\nprovider = \"openrouter\"\n",
    )
    .unwrap();
    let source = fixture.source_path.to_str().unwrap();
    let commands: [&[&str]; 2] = [
        &["ask", "--no-session", "--prompt", "answer"],
        &["review", "file", "--path", source],
    ];
    for args in commands {
        let output = fixture
            .command()
            .args(args)
            .args(["--model", "agy/gemini-4-neon-xhigh"])
            .output()
            .unwrap();
        assert!(
            output.status.success(),
            "{args:?} stderr: {}",
            String::from_utf8_lossy(&output.stderr)
        );
        assert_eq!(json_stdout(&output)["provider"], "agy", "{args:?}");
    }
}

#[test]
fn ask_rejects_a_provider_flag_that_conflicts_with_the_model_prefix() {
    let fixture = AgyFixture::new();
    let output = fixture
        .command()
        .args(["ask", "--no-session", "--provider", "openai"])
        .args(["--model", "agy/gemini-4-neon-xhigh", "--prompt", "answer"])
        .output()
        .unwrap();
    assert!(!output.status.success());
    let stderr = String::from_utf8_lossy(&output.stderr);
    assert!(
        stderr.contains("conflicts with the `agy/` prefix"),
        "stderr: {stderr}"
    );
    assert!(!fixture.args_path.exists());
}
