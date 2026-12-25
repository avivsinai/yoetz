#![cfg(unix)]

use base64::Engine as _;
use serde_json::{json, Value};
use std::collections::VecDeque;
use std::fs;
use std::io::{BufRead, BufReader, Read, Write};
use std::os::unix::net::UnixStream;
use std::path::{Path, PathBuf};
use std::process::{Child, ChildStdin, Command, Stdio};
use std::sync::mpsc::{self, Receiver};
use std::thread;
use std::time::{Duration, Instant};
use tempfile::TempDir;

const FRAME_TIMEOUT: Duration = Duration::from_secs(5);
const STARTUP_TIMEOUT: Duration = Duration::from_secs(30);
const CHUNK_BYTES: usize = 192 * 1024;

#[test]
fn native_host_multiplexes_clients_and_isolates_disconnect_cancellation() {
    let mut host = NativeHost::start();
    let token = wait_for_token(&host.token_path);

    let bundle_a = write_bundle(host.temp.path(), "a.md", CHUNK_BYTES + 11, b'a');
    let bundle_b = write_bundle(host.temp.path(), "b.md", CHUNK_BYTES + 17, b'b');
    let client_a = LocalClient::connect(&host.socket_path, "job_a", &bundle_a, &token);
    let client_b = LocalClient::connect(&host.socket_path, "job_b", &bundle_b, &token);

    host.output.take("job_start", "job_a");
    host.output.take("job_start", "job_b");

    host.send(extension_frame(
        "job_progress",
        "job_a",
        json!({"phase": "ready_for_file"}),
    ));
    client_a.take("job_progress");
    assert_chunk(&host.output.take("job_file_chunk", "job_a"), 0, 2);

    host.send(extension_frame(
        "job_progress",
        "job_b",
        json!({"phase": "ready_for_file"}),
    ));
    client_b.take("job_progress");
    assert_chunk(&host.output.take("job_file_chunk", "job_b"), 0, 2);

    host.send(extension_frame(
        "job_file_chunk_ack",
        "job_a",
        json!({"sequence": 0, "complete": false}),
    ));
    client_a.take("job_file_chunk_ack");
    assert_chunk(&host.output.take("job_file_chunk", "job_a"), 1, 2);

    host.send(extension_frame(
        "job_file_chunk_ack",
        "job_b",
        json!({"sequence": 0, "complete": false}),
    ));
    client_b.take("job_file_chunk_ack");
    assert_chunk(&host.output.take("job_file_chunk", "job_b"), 1, 2);

    host.send(extension_frame(
        "job_file_chunk_ack",
        "job_b",
        json!({"sequence": 1, "complete": true}),
    ));
    client_b.take("job_file_chunk_ack");
    host.send(extension_frame(
        "job_complete",
        "job_b",
        json!({"response": "B finished first"}),
    ));
    assert_eq!(
        client_b.take("job_complete")["payload"]["response"],
        "B finished first"
    );

    host.send(extension_frame(
        "job_file_chunk_ack",
        "job_a",
        json!({"sequence": 1, "complete": true}),
    ));
    client_a.take("job_file_chunk_ack");
    host.send(extension_frame(
        "job_complete",
        "job_a",
        json!({"response": "A finished second"}),
    ));
    assert_eq!(
        client_a.take("job_complete")["payload"]["response"],
        "A finished second"
    );

    let bundle_c = write_bundle(host.temp.path(), "c.md", 4, b'c');
    let bundle_d = write_bundle(host.temp.path(), "d.md", 4, b'd');
    let client_c = LocalClient::connect(&host.socket_path, "job_c", &bundle_c, &token);
    let client_d = LocalClient::connect(&host.socket_path, "job_d", &bundle_d, &token);
    host.output.take("job_start", "job_c");
    host.output.take("job_start", "job_d");

    host.send(extension_frame(
        "job_progress",
        "job_c",
        json!({"phase": "ready_for_file"}),
    ));
    assert_eq!(client_c.take("job_progress")["job_id"], "job_c");
    assert_chunk(&host.output.take("job_file_chunk", "job_c"), 0, 1);
    host.send(extension_frame(
        "job_progress",
        "job_d",
        json!({"phase": "ready_for_file"}),
    ));
    client_d.take("job_progress");
    assert_chunk(&host.output.take("job_file_chunk", "job_d"), 0, 1);

    drop(client_c);
    host.send(extension_frame(
        "job_file_chunk_ack",
        "job_d",
        json!({"sequence": 0, "complete": true}),
    ));
    client_d.take("job_file_chunk_ack");
    host.send(extension_frame(
        "job_complete",
        "job_d",
        json!({"response": "D survived C disconnect"}),
    ));
    assert_eq!(
        client_d.take("job_complete")["payload"]["response"],
        "D survived C disconnect"
    );

    let cancel = host.output.take("job_cancel", "job_c");
    assert_eq!(cancel["payload"]["reason"], "local_client_disconnected");
}

#[test]
fn native_host_deduplicates_terminals_and_capability_gates_acknowledgements() {
    let mut host = NativeHost::start();
    let token = wait_for_token(&host.token_path);

    let legacy_bundle = write_bundle(host.temp.path(), "legacy.md", 4, b'l');
    let legacy_client =
        LocalClient::connect(&host.socket_path, "job_legacy", &legacy_bundle, &token);
    host.output.take("job_start", "job_legacy");

    let legacy_terminal = extension_frame(
        "job_complete",
        "job_legacy",
        json!({"response": "legacy first wins"}),
    );
    host.send(legacy_terminal.clone());
    assert_eq!(
        legacy_client.take("job_complete")["payload"]["response"],
        "legacy first wins"
    );
    host.output
        .assert_absent("terminal_ack", "job_legacy", Duration::from_millis(500));

    host.send(legacy_terminal);
    host.output
        .assert_absent("terminal_ack", "job_legacy", Duration::from_millis(500));
    host.stderr
        .take_containing("dropped duplicate terminal envelope `job_complete` for job_legacy");

    host.send(json!({
        "protocol_version": 1,
        "transport": "chrome-extension-native",
        "request_id": "req_hello_unknown_capability",
        "type": "hello",
        "payload": {
            "capabilities": ["unknown_future_capability"]
        }
    }));
    let unknown_bundle = write_bundle(host.temp.path(), "unknown.md", 4, b'u');
    let unknown_client =
        LocalClient::connect(&host.socket_path, "job_unknown", &unknown_bundle, &token);
    host.output.take("job_start", "job_unknown");
    host.send(extension_frame(
        "job_complete",
        "job_unknown",
        json!({"response": "unknown is not terminal_ack", "sequence": 3}),
    ));
    unknown_client.take("job_complete");
    host.output
        .assert_absent("terminal_ack", "job_unknown", Duration::from_millis(500));

    host.send(json!({
        "protocol_version": 1,
        "transport": "chrome-extension-native",
        "request_id": "req_hello_terminal_ack",
        "type": "hello",
        "payload": {
            "capabilities": ["unknown_future_capability", "terminal_ack"]
        }
    }));

    let unrouted_terminal = extension_frame(
        "job_complete",
        "job_unrouted",
        json!({"response": "retain until routed", "sequence": 6}),
    );
    host.send(unrouted_terminal.clone());
    host.output
        .assert_absent("terminal_ack", "job_unrouted", Duration::from_millis(500));
    let unrouted_bundle = write_bundle(host.temp.path(), "unrouted.md", 4, b'r');
    let unrouted_client =
        LocalClient::connect(&host.socket_path, "job_unrouted", &unrouted_bundle, &token);
    host.output.take("job_start", "job_unrouted");
    host.send(unrouted_terminal);
    assert_eq!(
        unrouted_client.take("job_complete")["payload"]["response"],
        "retain until routed"
    );
    assert_eq!(
        host.output.take("terminal_ack", "job_unrouted")["payload"]["sequence"],
        6
    );

    let capable_bundle = write_bundle(host.temp.path(), "capable.md", 4, b'c');
    let capable_client =
        LocalClient::connect(&host.socket_path, "job_capable", &capable_bundle, &token);
    host.output.take("job_start", "job_capable");

    host.send(extension_frame(
        "job_complete",
        "job_capable",
        json!({"response": "capable first wins", "sequence": 7}),
    ));
    assert_eq!(
        capable_client.take("job_complete")["payload"]["response"],
        "capable first wins"
    );
    assert_eq!(
        host.output.take("terminal_ack", "job_capable")["payload"]["sequence"],
        7
    );

    host.send(extension_frame(
        "job_error",
        "job_capable",
        json!({"message": "must be dropped", "sequence": 8}),
    ));
    assert_eq!(
        host.output.take("terminal_ack", "job_capable")["payload"]["sequence"],
        8
    );
    host.stderr
        .take_containing("dropped duplicate terminal envelope `job_error` for job_capable");

    let default_bundle = write_bundle(host.temp.path(), "default.md", 4, b'd');
    let default_client = LocalClient::connect(
        &host.socket_path,
        "job_default_sequence",
        &default_bundle,
        &token,
    );
    host.output.take("job_start", "job_default_sequence");
    host.send(extension_frame(
        "job_cancel",
        "job_default_sequence",
        json!({"reason": "legacy replay"}),
    ));
    default_client.take("job_cancel");
    assert_eq!(
        host.output.take("terminal_ack", "job_default_sequence")["payload"]["sequence"],
        0
    );

    // Check after both duplicate envelopes were processed by the host.
    legacy_client.assert_terminal_eof();
    capable_client.assert_terminal_eof();
}

#[test]
fn damaged_instance_record_is_repaired_and_drops_no_job() {
    let mut host = NativeHost::start();
    let token = wait_for_token(&host.token_path);
    host.send(json!({
        "protocol_version": 1,
        "transport": "chrome-extension-native",
        "request_id": "req_hello",
        "type": "hello",
        "payload": {"extension_instance_id": "ext_live", "extension_version": "1.2.3"}
    }));
    let bundle = write_bundle(host.temp.path(), "a.md", 4, b'a');
    let client_a = LocalClient::connect(&host.socket_path, "job_a", &bundle, &token);
    let client_b = LocalClient::connect(&host.socket_path, "job_b", &bundle, &token);
    host.output.take("job_start", "job_a");
    host.output.take("job_start", "job_b");
    // An answer to a later frame shows that the hello is on record.
    host.send(extension_frame("reconnect", "job_a", json!({})));
    client_a.take("reconnect");
    let record = host.instance_record();

    fs::write(&record, "{").unwrap();
    host.heartbeat_then_complete("job_a");
    let answer = try_read_frame(&mut &client_a.stream);
    assert!(
        answer
            .as_ref()
            .is_ok_and(|frame| frame["type"] == "job_complete"),
        "an unreadable instance record must not drop a live job: {answer:?}"
    );
    let repaired: Value = serde_json::from_str(&fs::read_to_string(&record).unwrap()).unwrap();
    assert_eq!(repaired["extension_instance_id"], "ext_live");

    // A folder in its place makes every record write fail.
    fs::remove_file(&record).unwrap();
    fs::create_dir(&record).unwrap();
    host.heartbeat_then_complete("job_b");
    let answer = try_read_frame(&mut &client_b.stream);
    assert!(
        answer
            .as_ref()
            .is_ok_and(|frame| frame["type"] == "job_complete"),
        "a failed instance record write must not drop a live job: {answer:?}"
    );
    host.stderr.take_containing("native host instance");
}

#[test]
fn reconnect_checks_an_edited_upload_only_when_the_worker_asks_for_it() {
    let mut host = NativeHost::start();
    let token = wait_for_token(&host.token_path);
    let bundle = write_bundle(host.temp.path(), "edited.md", 1030, b'e');
    let reconnect = |job_id: &str| {
        LocalClient::connect_control(
            &host.socket_path,
            job_id,
            &token,
            "reconnect",
            json!({
                "intent": "job_reconnect",
                "bundle_path": bundle,
                "bundle_size": 1000,
                "file_name": "edited.md",
                "mime": "text/markdown",
                "attachments": [{
                    "filename": "edited.md",
                    "mime_type": "text/markdown",
                    "bytes": 1000,
                    "path": bundle,
                }],
            }),
        )
    };

    let answered = reconnect("job_answered");
    let asked_again = reconnect("job_asked_again");
    let forwarded = host
        .output
        .try_take("reconnect", "job_answered")
        .expect("a file that was edited after the upload must not stop the reconnect");
    assert!(
        !forwarded
            .to_string()
            .contains(&*host.temp.path().to_string_lossy()),
        "the reconnect must not carry local paths: {forwarded}"
    );
    host.send(extension_frame(
        "job_complete",
        "job_answered",
        json!({"response": "finished answer"}),
    ));
    assert_eq!(
        answered.take("job_complete")["payload"]["response"],
        "finished answer"
    );

    host.output.take("reconnect", "job_asked_again");
    host.send(extension_frame(
        "job_progress",
        "job_asked_again",
        json!({"phase": "ready_for_file", "upload_generation": 1}),
    ));
    asked_again.take("job_progress");
    let error = asked_again.take("job_error");
    assert_eq!(error["payload"]["code"], "bundle_validation_failed");
    assert!(error["payload"]["message"]
        .as_str()
        .unwrap()
        .contains("edited.md changed since the run started"));
    host.output.take("job_cancel", "job_asked_again");
    host.output.assert_absent(
        "job_file_chunk",
        "job_asked_again",
        Duration::from_millis(100),
    );
}

#[test]
fn upload_streams_every_file_without_a_record_rewrite_per_chunk() {
    let mut host = NativeHost::start();
    let token = wait_for_token(&host.token_path);
    // The second file crosses the chunk boundary, the third fills up the rest.
    let files = [
        write_bundle(host.temp.path(), "one.md", 100, b'1'),
        write_bundle(host.temp.path(), "two.md", CHUNK_BYTES, b'2'),
        write_bundle(host.temp.path(), "three.md", 7, b'3'),
    ];
    let attachments: Vec<Value> = files
        .iter()
        .map(|path| json!({"path": path, "bytes": fs::metadata(path).unwrap().len()}))
        .collect();
    let client = LocalClient::connect_control(
        &host.socket_path,
        "job_stream",
        &token,
        "job_start",
        json!({"bundle_path": files[0], "attachments": attachments}),
    );
    host.output.take("job_start", "job_stream");
    let record = host.instance_record();
    let written = || fs::metadata(&record).unwrap().modified().unwrap();
    let before = written();

    host.send(extension_frame(
        "job_progress",
        "job_stream",
        json!({"phase": "ready_for_file"}),
    ));
    client.take("job_progress");
    let mut uploaded = Vec::new();
    for sequence in 0..2 {
        let chunk = host.output.take("job_file_chunk", "job_stream");
        assert_chunk(&chunk, sequence, 2);
        uploaded.extend(chunk_bytes(&chunk));
        host.send(extension_frame(
            "job_file_chunk_ack",
            "job_stream",
            json!({"sequence": sequence, "complete": sequence == 1}),
        ));
        client.take("job_file_chunk_ack");
    }
    // The host handles one frame at a time, so the acks are done after this.
    host.send(extension_frame("job_complete", "job_stream", json!({})));
    client.take("job_complete");

    let source: Vec<u8> = files
        .iter()
        .flat_map(|path| fs::read(path).unwrap())
        .collect();
    assert!(uploaded == source, "the uploaded bytes must be the files");
    assert_eq!(
        written(),
        before,
        "a chunk must not rewrite the instance record"
    );
}

#[test]
fn file_edited_during_the_upload_ends_with_a_typed_error() {
    let mut host = NativeHost::start();
    let token = wait_for_token(&host.token_path);
    let bundle = write_bundle(host.temp.path(), "live.md", CHUNK_BYTES + 5, b'a');
    let client = LocalClient::connect(&host.socket_path, "job_live", &bundle, &token);
    host.output.take("job_start", "job_live");
    host.send(extension_frame(
        "job_progress",
        "job_live",
        json!({"phase": "ready_for_file"}),
    ));
    client.take("job_progress");
    assert_chunk(&host.output.take("job_file_chunk", "job_live"), 0, 2);

    // Same size, so only the content shows the edit.
    write_bundle(host.temp.path(), "live.md", CHUNK_BYTES + 5, b'b');
    host.send(extension_frame(
        "job_file_chunk_ack",
        "job_live",
        json!({"sequence": 0, "complete": false}),
    ));
    client.take("job_file_chunk_ack");
    assert!(
        host.output.try_take("job_cancel", "job_live").is_some(),
        "a file that was edited during its upload must end the job"
    );
    let error = client.take("job_error");
    assert_eq!(error["payload"]["code"], "bundle_validation_failed");
    host.output
        .assert_absent("job_file_chunk", "job_live", Duration::from_millis(100));
}

struct NativeHost {
    child: Child,
    stdin: ChildStdin,
    output: FrameInbox,
    stderr: LineInbox,
    temp: TempDir,
    socket_path: PathBuf,
    token_path: PathBuf,
}

impl NativeHost {
    fn start() -> Self {
        let temp = tempfile::tempdir().unwrap();
        let state_dir = temp.path().join("state");
        let socket_path = temp.path().join("native.sock");
        let token_path = state_dir
            .join("chrome-extension-native")
            .join("chatgpt-native.token");
        let mut child = Command::new(env!("CARGO_BIN_EXE_yoetz"))
            .args(["browser", "chrome-native-host", "--chatgpt"])
            .env("YOETZ_DIR", &state_dir)
            .env("YOETZ_CHROME_EXTENSION_NATIVE_SOCKET", &socket_path)
            .env(
                "YOETZ_CHROME_NATIVE_MESSAGING_DIR",
                temp.path().join("native-hosts"),
            )
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .spawn()
            .unwrap();
        let stdin = child.stdin.take().unwrap();
        let stdout = child.stdout.take().unwrap();
        let stderr = child.stderr.take().unwrap();
        let output = FrameInbox::from_reader(stdout);
        let stderr = LineInbox::from_reader(stderr);
        // The socket file appears at bind, before listen. The host writes
        // its startup status only after UnixListener::bind has returned.
        wait_for_path(&token_path.with_file_name("chatgpt-native-status.json"));
        Self {
            child,
            stdin,
            output,
            stderr,
            temp,
            socket_path,
            token_path,
        }
    }

    fn send(&mut self, frame: Value) {
        write_frame(&mut self.stdin, &frame);
    }

    /// One write, so the second frame is on its way before the host can stop on
    /// the first one.
    fn heartbeat_then_complete(&mut self, job_id: &str) {
        let mut frames = Vec::new();
        write_frame(
            &mut frames,
            &json!({
                "protocol_version": 1,
                "transport": "chrome-extension-native",
                "request_id": "req_heartbeat",
                "type": "heartbeat",
                "payload": {}
            }),
        );
        write_frame(
            &mut frames,
            &extension_frame("job_complete", job_id, json!({})),
        );
        self.stdin.write_all(&frames).unwrap();
    }

    fn instance_record(&self) -> PathBuf {
        let instances = self.token_path.with_file_name("instances");
        fs::read_dir(instances)
            .unwrap()
            .map(|entry| entry.unwrap().path())
            .find(|path| {
                path.extension()
                    .is_some_and(|extension| extension == "json")
            })
            .unwrap()
    }
}

impl Drop for NativeHost {
    fn drop(&mut self) {
        let _ = self.child.kill();
        let _ = self.child.wait();
    }
}

struct LocalClient {
    stream: UnixStream,
    job_id: String,
}

impl LocalClient {
    fn connect(socket_path: &Path, job_id: &str, bundle_path: &Path, token: &str) -> Self {
        let mut stream = UnixStream::connect(socket_path).unwrap();
        stream.set_read_timeout(Some(FRAME_TIMEOUT)).unwrap();
        let bundle_size = fs::metadata(bundle_path).unwrap().len();
        write_frame(
            &mut stream,
            &json!({
                "protocol_version": 1,
                "transport": "chrome-extension-native",
                "request_id": format!("req_start_{job_id}"),
                "job_id": job_id,
                "run_id": format!("run_{job_id}"),
                "workspace_id": "workspace_test",
                "capability_token": token,
                "type": "job_start",
                "payload": {
                    "recipe": "chatgpt",
                    "bundle_path": bundle_path,
                    "bundle_size": bundle_size,
                    "prompt": format!("prompt {job_id}"),
                    "wait_timeout_ms": 5000
                }
            }),
        );
        Self {
            stream,
            job_id: job_id.to_string(),
        }
    }

    // yz-eld: connect with an arbitrary control envelope as the FIRST frame —
    // exercises the validator allowlist (site 1) and the first-frame forward
    // match (site 2) for control kinds that are not job_start.
    fn connect_control(
        socket_path: &Path,
        job_id: &str,
        token: &str,
        kind: &str,
        payload: Value,
    ) -> Self {
        let mut stream = UnixStream::connect(socket_path).unwrap();
        stream.set_read_timeout(Some(FRAME_TIMEOUT)).unwrap();
        write_frame(
            &mut stream,
            &json!({
                "protocol_version": 1,
                "transport": "chrome-extension-native",
                "request_id": format!("req_start_{job_id}"),
                "job_id": job_id,
                "run_id": format!("run_{job_id}"),
                "workspace_id": "workspace_test",
                "capability_token": token,
                "type": kind,
                "payload": payload
            }),
        );
        Self {
            stream,
            job_id: job_id.to_string(),
        }
    }

    fn take(&self, kind: &str) -> Value {
        let frame = read_frame(&mut &self.stream);
        assert_eq!(
            frame["job_id"], self.job_id,
            "client received another job's frame"
        );
        assert_eq!(frame["type"], kind, "client received an unexpected frame");
        frame
    }

    fn assert_terminal_eof(&self) {
        // Keep the original read deadline. Silence is not proof of a terminal
        // reply, and setting a new timeout after peer close can fail on macOS.
        let mut stream = &self.stream;
        assert_eq!(
            stream.read(&mut [0]).unwrap(),
            0,
            "unexpected data after terminal frame"
        );
    }
}

struct FrameInbox {
    receiver: Receiver<Value>,
    pending: VecDeque<Value>,
}

impl FrameInbox {
    fn from_reader(mut reader: impl Read + Send + 'static) -> Self {
        let (sender, receiver) = mpsc::channel();
        thread::spawn(move || {
            while let Ok(frame) = try_read_frame(&mut reader) {
                if sender.send(frame).is_err() {
                    break;
                }
            }
        });
        Self {
            receiver,
            pending: VecDeque::new(),
        }
    }

    fn take(&mut self, kind: &str, job_id: &str) -> Value {
        self.try_take(kind, job_id)
            .unwrap_or_else(|| panic!("no {kind} arrived for {job_id}"))
    }

    fn try_take(&mut self, kind: &str, job_id: &str) -> Option<Value> {
        if let Some(index) = self
            .pending
            .iter()
            .position(|frame| frame["type"] == kind && frame["job_id"] == job_id)
        {
            return self.pending.remove(index);
        }
        let deadline = Instant::now() + FRAME_TIMEOUT;
        loop {
            let remaining = deadline.saturating_duration_since(Instant::now());
            let frame = self.receiver.recv_timeout(remaining).ok()?;
            if frame["type"] == kind && frame["job_id"] == job_id {
                return Some(frame);
            }
            self.pending.push_back(frame);
        }
    }

    fn assert_absent(&mut self, kind: &str, job_id: &str, duration: Duration) {
        assert!(
            !self
                .pending
                .iter()
                .any(|frame| frame["type"] == kind && frame["job_id"] == job_id),
            "found unexpected {kind} for {job_id}"
        );
        let deadline = Instant::now() + duration;
        loop {
            let remaining = deadline.saturating_duration_since(Instant::now());
            match self.receiver.recv_timeout(remaining) {
                Ok(frame) if frame["type"] == kind && frame["job_id"] == job_id => {
                    panic!("found unexpected {kind} for {job_id}: {frame}")
                }
                Ok(frame) => self.pending.push_back(frame),
                Err(mpsc::RecvTimeoutError::Timeout) => return,
                Err(err) => panic!("native host output closed while checking absence: {err}"),
            }
        }
    }
}

struct LineInbox {
    receiver: Receiver<String>,
}

impl LineInbox {
    fn from_reader(reader: impl Read + Send + 'static) -> Self {
        let (sender, receiver) = mpsc::channel();
        thread::spawn(move || {
            for line in BufReader::new(reader).lines().map_while(Result::ok) {
                if sender.send(line).is_err() {
                    break;
                }
            }
        });
        Self { receiver }
    }

    fn take_containing(&self, expected: &str) -> String {
        let deadline = Instant::now() + FRAME_TIMEOUT;
        loop {
            let remaining = deadline.saturating_duration_since(Instant::now());
            let line = self.receiver.recv_timeout(remaining).unwrap_or_else(|err| {
                panic!("timed out waiting for stderr containing {expected:?}: {err}")
            });
            if line.contains(expected) {
                return line;
            }
        }
    }
}

fn extension_frame(kind: &str, job_id: &str, payload: Value) -> Value {
    json!({
        "protocol_version": 1,
        "transport": "chrome-extension-native",
        "request_id": format!("req_{kind}_{job_id}"),
        "job_id": job_id,
        "run_id": format!("run_{job_id}"),
        "workspace_id": "workspace_test",
        "type": kind,
        "payload": payload
    })
}

fn assert_chunk(frame: &Value, sequence: u64, total_chunks: u64) {
    assert_eq!(frame["payload"]["sequence"], sequence);
    assert_eq!(frame["payload"]["total_chunks"], total_chunks);
}

fn chunk_bytes(frame: &Value) -> Vec<u8> {
    base64::engine::general_purpose::STANDARD
        .decode(frame["payload"]["bytes_base64"].as_str().unwrap())
        .unwrap()
}

fn write_bundle(dir: &Path, name: &str, size: usize, byte: u8) -> PathBuf {
    let path = dir.join(name);
    fs::write(&path, vec![byte; size]).unwrap();
    path
}

fn wait_for_token(path: &Path) -> String {
    wait_for_path(path);
    fs::read_to_string(path).unwrap().trim().to_string()
}

fn wait_for_path(path: &Path) {
    let deadline = Instant::now() + STARTUP_TIMEOUT;
    while !path.exists() {
        assert!(
            Instant::now() < deadline,
            "timed out waiting for {}",
            path.display()
        );
        thread::sleep(Duration::from_millis(10));
    }
}

fn write_frame(writer: &mut impl Write, frame: &Value) {
    let bytes = serde_json::to_vec(frame).unwrap();
    writer
        .write_all(&(bytes.len() as u32).to_ne_bytes())
        .unwrap();
    writer.write_all(&bytes).unwrap();
    writer.flush().unwrap();
}

fn read_frame(reader: &mut impl Read) -> Value {
    try_read_frame(reader).unwrap()
}

fn try_read_frame(reader: &mut impl Read) -> std::io::Result<Value> {
    let mut len = [0_u8; 4];
    reader.read_exact(&mut len)?;
    let mut bytes = vec![0_u8; u32::from_ne_bytes(len) as usize];
    reader.read_exact(&mut bytes)?;
    serde_json::from_slice(&bytes).map_err(std::io::Error::other)
}

// yz-eld: a `list_jobs` control message must be accepted as the client's
// FIRST frame (validator allowlist site 1 + first-frame forward match site 2),
// forwarded to the extension, and its job_complete reply routed back to the
// requesting local client. Regression: 69cc53e shipped site 3 (the steady-
// state control loop) but missed sites 1 and 2, so a first-frame list_jobs was
// rejected by the validator before it could ever reach the forward match.
#[test]
fn native_host_forwards_list_jobs_and_routes_the_reply() {
    let mut host = NativeHost::start();
    let token = wait_for_token(&host.token_path);

    // The control request's FIRST frame is a list_jobs envelope — no job_start
    // precedes it.
    let client = LocalClient::connect_control(
        &host.socket_path,
        "job_eld",
        &token,
        "list_jobs",
        json!({"recipe": "chatgpt"}),
    );

    // The fake extension asserts it RECEIVED the forwarded list_jobs: it
    // answers with a terminal job_complete carrying the active-job listing for
    // the same job_id, which only makes sense in reply to the listing request.
    let forwarded = host.output.take("list_jobs", "job_eld");
    assert_eq!(forwarded["payload"]["recipe"], "chatgpt");

    host.send(extension_frame(
        "job_complete",
        "job_eld",
        json!({
            "response": "active_jobs",
            "jobs": [
                {
                    "job_id": "job_live",
                    "run_id": "run_live",
                    "recipe": "chatgpt",
                    "status": "waiting_response",
                    "phase": "wait_response",
                    "started_at": 1767000000000_u64,
                    "tab_id": 12,
                    "inspect_command": "yoetz browser extension inspect --chatgpt --run-id run_live"
                }
            ]
        }),
    ));
    let reply = client.take("job_complete");
    assert_eq!(reply["payload"]["response"], "active_jobs");
    assert_eq!(reply["payload"]["jobs"][0]["run_id"], "run_live");
    assert_eq!(reply["payload"]["jobs"][0]["tab_id"], 12);

    // The listing is terminal for the control request: no further frames.
    client.assert_terminal_eof();
}

// Field 2026-10-08: `browser extension status` never showed sw_telemetry
// (yz-9pf) on a real host. The host's validator and both forward matches
// rejected the `sw_telemetry` kind, and the CLI swallowed the error.
#[test]
fn native_host_forwards_sw_telemetry_and_routes_the_reply() {
    let mut host = NativeHost::start();
    let token = wait_for_token(&host.token_path);

    let client = LocalClient::connect_control(
        &host.socket_path,
        "job_swt",
        &token,
        "sw_telemetry",
        json!({}),
    );

    host.output.take("sw_telemetry", "job_swt");
    host.send(extension_frame(
        "job_complete",
        "job_swt",
        json!({ "sw_last_errors": [], "sw_start_count": 3 }),
    ));
    let reply = client.take("job_complete");
    assert_eq!(reply["payload"]["sw_start_count"], 3);
    client.assert_terminal_eof();
}

// yz-7iu: a `dump_conversation` control message must be accepted as the
// client's FIRST frame — validator allowlist (site 1), first-frame forward
// match (site 2), and follow-up control match (site 3) all take the kind —
// forwarded to the extension, and its job_complete reply routed back to the
// requesting local client. Sibling of dump-picker; read-only recovery capture.
#[test]
fn native_host_forwards_dump_conversation_and_routes_the_reply() {
    let mut host = NativeHost::start();
    let token = wait_for_token(&host.token_path);

    // The capture request's FIRST frame is a dump_conversation envelope — no
    // job_start precedes it.
    let client = LocalClient::connect_control(
        &host.socket_path,
        "job_7iu",
        &token,
        "dump_conversation",
        json!({"run_id": "run_1846dc", "recipe": "chatgpt", "allow_live_job": false}),
    );

    // The fake extension asserts it RECEIVED the forwarded dump_conversation:
    // it answers with a terminal job_complete carrying the serialized
    // conversation HTML plus the extractor-vs-raw comparison, which only makes
    // sense in reply to the capture request.
    let forwarded = host.output.take("dump_conversation", "job_7iu");
    assert_eq!(forwarded["payload"]["run_id"], "run_1846dc");
    assert_eq!(forwarded["payload"]["recipe"], "chatgpt");
    assert_eq!(forwarded["payload"]["allow_live_job"], false);

    host.send(extension_frame(
        "job_complete",
        "job_7iu",
        json!({
            "payload": {
                "run_id": "run_1846dc",
                "html": "<main><div class=\"markdown\">the recovered answer</div></main>",
                "bytes": 55_u64,
                "conversation_id": "conv-1846dc",
                // yz-d8i: the wire shape no longer carries extracted_text —
                // the unredacted prose stays in the content script; the CLI
                // reads only the counts. A host that synthesized the field
                // would still be relayed verbatim, so its absence here is the
                // contract: the reply asserts what the extension sends.
                "extraction_method": "assistant_dom_fallback",
                "extracted_chars": 19_u64,
                "raw_inner_text_chars": 10_449_u64,
                "tab_id": 12,
                "url": "https://chatgpt.com/c/run?_yoetz=run_1846dc"
            }
        }),
    ));
    let reply = client.take("job_complete");
    // The extension's capture result rides in payload.payload (mirroring
    // makeEnvelope's job_complete shape in the service worker); the host
    // relays it verbatim.
    assert_eq!(reply["payload"]["payload"]["run_id"], "run_1846dc");
    assert_eq!(reply["payload"]["payload"]["extracted_chars"], 19);
    assert_eq!(reply["payload"]["payload"]["raw_inner_text_chars"], 10_449);
    assert_eq!(
        reply["payload"]["payload"]["extraction_method"],
        "assistant_dom_fallback"
    );

    // The capture is terminal for the control request: no further frames.
    client.assert_terminal_eof();
}
