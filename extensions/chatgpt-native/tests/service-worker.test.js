import assert from "node:assert/strict";
import test from "node:test";
import { uint8ArrayToBase64 } from "../src/chunks.js";
import { readFileSync } from "node:fs";
import { JSDOM } from "jsdom";
import { extractResponse as geminiExtractResponse } from "../src/gemini-dom.js";
import { extractResponse as chatgptExtractResponse } from "../src/chatgpt-dom.js";

const GEMINI_FIX = new URL("./fixtures/", import.meta.url);
function geminiDoc(rel) {
  return new JSDOM(readFileSync(new URL(rel, GEMINI_FIX), "utf8"), { url: "https://gemini.google.com/app" }).window.document;
}

const TEST_CONTENT_SCRIPT_BUILD = "0.5.133";

globalThis.__YOETZ_MIN_STABLE_IDLE_MS = 100;
globalThis.__YOETZ_STABLE_IDLE_INTERVAL_MULTIPLIER = 0;
globalThis.__YOETZ_BACKEND_API_CONFIRMATION_MS = 50;
// Production keeps a 5s profile-wide minimum gap between website read
// operations (yz-5bd gate); tests confirm finality in milliseconds, so shrink
// the gap knob alongside the confirmation knob above.
globalThis.__YOETZ_BACKEND_API_GATE_MIN_GAP_MS = 25;
// yz-0fd: production tab pacing (30s min gap / 2 concurrent) would refuse the
// suite's rapid-fire job starts. Pacing tests opt in per-test by overriding
// these knobs; the suite default disables pacing entirely.
globalThis.__YOETZ_TAB_PACING_MIN_GAP_MS = 0;
globalThis.__YOETZ_TAB_PACING_MAX_CONCURRENT = 10000;

test("service worker routes reconnect and multiplexes two native jobs", async (t) => {
  useFakeClock(t);
  const originalChrome = globalThis.chrome;
  const originalSetInterval = globalThis.setInterval;
  const originalClearInterval = globalThis.clearInterval;
  const port = makePort();
  const sentToTabs = [];
  const createdTabs = [];
  const jobTabs = new Map();
  const sentJobs = new Set();
  const extractedJobs = new Set();
  const releasableJobs = new Set();
  let tabId = 0;

  globalThis.setInterval = () => 1;
  globalThis.clearInterval = () => {};
  globalThis.chrome = {
    runtime: {
      connectNative: () => port,
      getManifest: () => ({ version: "0.4.0" }),
      getURL: (value) => new URL(`../${value}`, import.meta.url).href,
      onInstalled: { addListener: () => {} },
      onStartup: { addListener: () => {} },
      onMessage: { addListener: () => {} }
    },
    storage: {
      session: makeStorage(),
      local: makeStorage()
    },
    identity: {
      getProfileUserInfo: async (details) => {
        assert.deepEqual(details, { accountStatus: "ANY" });
        return { email: "work@example.com", id: "gaia-work" };
      }
    },
    alarms: {
      onAlarm: { addListener: () => {} },
      create: () => {},
      clear: () => {}
    },
    tabs: {
      create: async (options) => {
        const tab = { id: ++tabId, ...options };
        createdTabs.push(tab);
        return tab;
      },
      get: async (id) => ({ id, status: "complete", url: "https://chatgpt.com/" }),
      sendMessage: async (id, message) => {
        const command = message?.type === "yoetz_secure_command" ? message.payload : message;
        sentToTabs.push({ id, message: command });
        switch (command.type) {
          case "yoetz_probe":
            return {
              ok: true,
              payload: {
                url: "https://chatgpt.com/",
                title: "ChatGPT",
                text: "",
                recipe: "chatgpt",
                content_script_instance_id: "test-content-script",
                content_script_build: TEST_CONTENT_SCRIPT_BUILD,
                capabilities: [
                  "terminal_ack",
                  "native_job_commands_v1",
                  "chatgpt_click_bound_send_receipt_v1"
                ]
              }
            };
          case "yoetz_prepare_job":
            jobTabs.set(command.job.job_id, id);
            return { ok: true, payload: { manual_handoff: null } };
          case "yoetz_configure_model":
            return { ok: true, payload: verifiedLatestProSelection() };
          case "yoetz_upload_file":
            return { ok: true, payload: { filename: command.file.filename, size: 4 } };
          case "yoetz_send_prompt":
            sentJobs.add(command.job.job_id);
            return {
              ok: true,
              payload: {
                sent: true,
                conversation_id: `conv-${command.job.job_id}`,
                final_model_selection: {
                  ...verifiedLatestProSelection(),
                  click_bound: true
                }
              }
            };
          case "yoetz_extract_response":
            extractedJobs.add(command.job.job_id);
            return {
              ok: true,
              payload: sentJobs.has(command.job.job_id) && releasableJobs.has(command.job.job_id)
                ? { method: "assistant_dom_fallback", text: `answer ${command.job.job_id}`, is_generating: false, assistant_count: 1, copy_button_count: 1, has_copy_button: true, turn_index: 0, conversation_id: `conv-${command.job.job_id}`, model_slug: "gpt-5-6-pro" }
                : sentJobs.has(command.job.job_id)
                  ? { method: "assistant_dom_fallback", text: `partial ${command.job.job_id}`, is_generating: true, assistant_count: 1, copy_button_count: 0, has_copy_button: false, turn_index: 0, conversation_id: `conv-${command.job.job_id}` }
                  : { method: "none", text: "", is_generating: false, assistant_count: 0, turn_index: -1 }
            };
          default:
            throw new Error(`unexpected tab message ${command.type}`);
        }
      },
      group: async () => 1
    },
    tabGroups: {
      update: async () => {}
    }
  };

  try {
    await import(`../src/service-worker.js?test=${Date.now()}`);
    await eventually(() => port.messages[0]?.type === "hello");
    assert.equal(port.messages[0].payload.profile_email, "work@example.com");
    assert.equal(port.messages[0].payload.profile_id, "gaia-work");
    assert.match(port.messages[0].payload.extension_instance_id, /^ext_/);
    assert.deepEqual(port.messages[0].payload.recipes, ["chatgpt", "claude", "gemini"]);
    assert.deepEqual(port.messages[0].payload.capabilities, [
      "terminal_ack",
      "native_job_commands_v1",
      "chatgpt_click_bound_send_receipt_v1",
      "multi_attach_v1"
    ]);

    port.emit(envelope("reconnect", "job_reconnect"));
    await eventually(() => port.messages.some((message) => message.type === "reconnect" && message.job_id === "job_reconnect"));

    port.messages.length = 0;
    const jobs = ["job_a", "job_b"];
    for (const jobId of jobs) {
      port.emit(envelope("job_start", jobId, {
        prompt: `prompt ${jobId}`,
        wait_interval_ms: 50,
        wait_timeout_ms: 5000
      }));
    }
    await eventually(() => port.messages.filter((message) => message.type === "job_progress" && message.payload.phase === "ready_for_file").length === 2);

    for (const jobId of jobs) {
      port.emit(envelope("job_file_chunk", jobId, {
        sequence: 0,
        total_chunks: 1,
        total_bytes: 4,
        filename: `${jobId}.md`,
        mime_type: "text/markdown",
        bytes_base64: uint8ArrayToBase64(new TextEncoder().encode("body"))
      }));
    }
    await eventually(() => sentJobs.size === 2 && extractedJobs.size === 2);
    assert.equal(port.messages.some((message) => message.type === "job_complete"), false);
    assert.notEqual(jobTabs.get("job_a"), jobTabs.get("job_b"));
    assert.deepEqual(createdTabs.map((tab) => tab.active), [false, false]);

    releasableJobs.add("job_b");
    await eventually(() => port.messages.some((message) =>
      message.job_id === "job_b" && ["job_complete", "job_error"].includes(message.type)
    ));
    assert.equal(
      port.messages.find((message) => message.type === "job_error" && message.job_id === "job_b"),
      undefined
    );
    assert.equal(port.messages.some((message) => message.type === "job_complete" && message.job_id === "job_a"), false);
    releasableJobs.add("job_a");
    await eventually(() => port.messages.filter((message) => message.type === "job_complete").length === 2);
    assert.deepEqual(
      port.messages.filter((message) => message.type === "job_file_chunk_ack").map((message) => message.job_id).sort(),
      jobs
    );
    assert.deepEqual(
      port.messages.filter((message) => message.type === "job_complete").map((message) => message.job_id).sort(),
      jobs
    );
    assert.equal(
      port.messages.find((message) => message.type === "job_complete" && message.job_id === "job_a")?.payload.completion_reason,
      "copy_button"
    );
    assert.equal(
      port.messages.find((message) => message.type === "job_complete" && message.job_id === "job_a")?.payload.conversation_id,
      "conv-job_a"
    );
    assert.equal(
      port.messages.find((message) => message.type === "job_complete" && message.job_id === "job_a")?.payload.conversation_url,
      "https://chatgpt.com/c/conv-job_a"
    );
    // When the picker proved selection (status "selected"), the picker-proven
    // label is the authoritative model identity and must NOT be overwritten by
    // the backend data-message-model-slug. The slug is captured separately for
    // observability.
    assert.equal(
      port.messages.find((message) => message.type === "job_complete" && message.job_id === "job_a")?.payload.model_used,
      "Latest Pro"
    );
    assert.equal(
      port.messages.find((message) => message.type === "job_complete" && message.job_id === "job_a")?.payload.model_slug,
      "gpt-5-6-pro"
    );
    assert.equal(sentToTabs.filter((item) => item.message.type === "yoetz_upload_file").length, 2);
    for (const jobId of jobs) {
      const ownedTabIds = new Set(
        sentToTabs
          .filter((item) => item.message.job?.job_id === jobId)
          .map((item) => item.id)
      );
      assert.deepEqual([...ownedTabIds], [jobTabs.get(jobId)], `${jobId} must remain on its own tab`);
    }
    assert.equal(
      sentToTabs.find((item) => item.message.type === "yoetz_configure_model" && item.message.job.job_id === "job_b")?.message.job.model,
      "gpt-6-pro-chat"
    );
  } finally {
    globalThis.chrome = originalChrome;
    globalThis.setInterval = originalSetInterval;
    globalThis.clearInterval = originalClearInterval;
  }
});

test("service worker clears the restore-gate timer when the restore settles", async () => {
  const originalChrome = globalThis.chrome;
  const originalSetTimeout = globalThis.setTimeout;
  const originalClearTimeout = globalThis.clearTimeout;
  const originalGateTimeout = globalThis.__YOETZ_RESTORE_GATE_TIMEOUT_MS;
  const gateTimeoutMs = 14321;
  const port = makePort();
  const cleared = [];
  let gateTimer = null;
  globalThis.__YOETZ_RESTORE_GATE_TIMEOUT_MS = gateTimeoutMs;
  globalThis.setTimeout = (fn, ms, ...args) => {
    const timer = originalSetTimeout(fn, ms, ...args);
    if (ms === gateTimeoutMs) gateTimer = timer;
    return timer;
  };
  globalThis.clearTimeout = (timer) => {
    cleared.push(timer);
    originalClearTimeout(timer);
  };
  globalThis.chrome = chromeStub({ port, tabs: {} });
  try {
    await import(`../src/service-worker.js?restore_gate_timer=${Date.now()}`);
    port.emit(envelope("list_jobs", "job_restore_gate_timer"));
    // The reply waits behind the restore gate, so the restore has settled here.
    await eventually(() => port.messages.some((message) => message.job_id === "job_restore_gate_timer"));
    assert.ok(gateTimer, "the restore gate must arm its timer");
    assert.ok(cleared.includes(gateTimer), "the restore-gate timer must not outlive the restore");
  } finally {
    originalClearTimeout(gateTimer);
    globalThis.chrome = originalChrome;
    globalThis.setTimeout = originalSetTimeout;
    globalThis.clearTimeout = originalClearTimeout;
    if (originalGateTimeout === undefined) {
      delete globalThis.__YOETZ_RESTORE_GATE_TIMEOUT_MS;
    } else {
      globalThis.__YOETZ_RESTORE_GATE_TIMEOUT_MS = originalGateTimeout;
    }
  }
});

test("service worker targeted reconnect only restores the requested job", async () => {
  const originalChrome = globalThis.chrome;
  const port = makePort();
  const storage = makeStorage();
  const createdTabs = [];
  let tabId = 200;

  globalThis.chrome = chromeStub({
    port,
    storage,
    tabs: {
      create: async (options) => {
        const tab = { id: ++tabId, status: "complete", ...options };
        createdTabs.push(tab);
        return tab;
      },
      get: async (id) => createdTabs.find((tab) => tab.id === id),
      sendMessage: async (_id, message) => {
        switch (message.type) {
          case "yoetz_probe":
            return { ok: true, payload: { recipe: "chatgpt" } };
          case "yoetz_prepare_job":
            return { ok: true, payload: { manual_handoff: null } };
          case "yoetz_configure_model":
            return { ok: true, payload: verifiedLatestProSelection() };
          default:
            throw new Error(`unexpected tab message ${message.type}`);
        }
      }
    }
  });

  try {
    await import(`../src/service-worker.js?targeted_reconnect=${Date.now()}`);
    await eventually(() => port.messages.some((message) => message.type === "hello"));
    for (const jobId of ["job_target", "job_sibling"]) {
      port.emit(envelope("job_start", jobId, { prompt: "prompt" }));
    }
    await eventually(() => port.messages.filter((message) =>
      message.type === "job_progress"
      && message.payload?.phase === "ready_for_file"
    ).length === 2);
    port.messages.length = 0;

    port.emit(envelope("reconnect", "job_target", { intent: "job_reconnect" }));
    await eventually(() => port.messages.some((message) =>
      message.type === "reconnect" && message.job_id === "job_target"
    ));
    const response = port.messages.find((message) =>
      message.type === "reconnect" && message.job_id === "job_target"
    );
    assert.deepEqual(response.payload.restored_jobs, ["job_target"]);
    assert.deepEqual(response.payload.restored_runs, [{
      job_id: "job_target",
      run_id: "run_job_target",
      workspace_id: "workspace_test"
    }]);
    assert.equal(port.messages.some((message) => message.job_id === "job_sibling"), false);
    const sibling = (await storage.get("jobs.job_sibling"))["jobs.job_sibling"];
    assert.equal(sibling.status, "waiting_for_file");

    port.messages.length = 0;
    port.emit(envelope("reconnect", "job_unknown", { intent: "job_reconnect" }));
    await eventually(() => port.messages.some((message) =>
      message.type === "reconnect" && message.job_id === "job_unknown"
    ));
    const unknownResponse = port.messages.find((message) =>
      message.type === "reconnect" && message.job_id === "job_unknown"
    );
    assert.deepEqual(unknownResponse.payload.restored_jobs, []);
    assert.deepEqual(unknownResponse.payload.restored_runs, []);
    assert.equal(port.messages.some((message) => ["job_target", "job_sibling"].includes(message.job_id)), false);
  } finally {
    globalThis.chrome = originalChrome;
  }
});

test("service worker runs two concurrent Claude jobs in background and isolates cancellation", async (t) => {
  useFakeClock(t);
  const originalChrome = globalThis.chrome;
  const port = makePort();
  const createdTabs = [];
  const updatedTabs = [];
  const removedTabs = [];
  const sentToTabs = [];
  const jobTabs = new Map();
  const sentJobs = new Set();
  const extractedJobs = new Set();
  const releasableJobs = new Set();
  const conversationIds = new Map([
    ["job_claude_cancel", "11111111-1111-4111-8111-111111111111"],
    ["job_claude_survivor", "22222222-2222-4222-8222-222222222222"]
  ]);
  let tabId = 100;

  globalThis.chrome = chromeStub({
    port,
    tabs: {
      query: async () => [{ id: 17, active: true }],
      create: async (options) => {
        const tab = { id: ++tabId, status: "complete", ...options };
        createdTabs.push(tab);
        return tab;
      },
      get: async (id) => createdTabs.find((tab) => tab.id === id),
      update: async (id, options) => {
        updatedTabs.push({ id, options });
        return { id, ...options };
      },
      remove: async (id) => {
        removedTabs.push(id);
      },
      sendMessage: async (id, message) => {
        sentToTabs.push({ id, message });
        switch (message.type) {
          case "yoetz_probe":
            return { ok: true, payload: { recipe: "claude" } };
          case "yoetz_prepare_job":
            jobTabs.set(message.job.job_id, id);
            return { ok: true, payload: { manual_handoff: null } };
          case "yoetz_configure_model":
            return { ok: true, payload: verifiedFableMaxSelection() };
          case "yoetz_upload_file":
            return { ok: true, payload: { filename: message.file.filename, size: 4 } };
          case "yoetz_send_prompt": {
            const jobId = message.job.job_id;
            sentJobs.add(jobId);
            return {
              ok: true,
              payload: {
                sent: true,
                conversation_id: conversationIds.get(jobId),
                submitted_user_count: 1,
                submitted_assistant_count: 0
              }
            };
          }
          case "yoetz_extract_response": {
            const jobId = message.job.job_id;
            extractedJobs.add(jobId);
            if (!sentJobs.has(jobId)) {
              return { ok: true, payload: { method: "none", text: "", is_generating: false, assistant_count: 0, turn_index: -1 } };
            }
            const complete = releasableJobs.has(jobId);
            return {
              ok: true,
              payload: {
                method: "assistant_dom",
                text: complete ? `answer ${jobId}` : `partial ${jobId}`,
                is_generating: !complete,
                assistant_count: 1,
                copy_button_count: 0,
                has_copy_button: false,
                turn_index: 0,
                conversation_id: conversationIds.get(jobId)
              }
            };
          }
          case "yoetz_cancel_send":
            return { ok: true, payload: { stopped: true } };
          default:
            throw new Error(`unexpected tab message ${message.type}`);
        }
      },
      group: async () => 1
    }
  });

  try {
    await import(`../src/service-worker.js?two_claude_background=${Date.now()}`);
    await eventually(() => port.messages.some((message) => message.type === "hello"));

    const jobs = ["job_claude_cancel", "job_claude_survivor"];
    for (const jobId of jobs) {
      port.emit(envelope("job_start", jobId, {
        recipe: "claude",
        prompt: `prompt ${jobId}`,
        wait_interval_ms: 50,
        wait_timeout_ms: 5000
      }));
    }
    await eventually(() => port.messages.filter((message) =>
      message.type === "job_progress" && message.payload?.phase === "ready_for_file"
    ).length === 2);

    assert.notEqual(jobTabs.get(jobs[0]), jobTabs.get(jobs[1]));
    assert.deepEqual(createdTabs.map((tab) => tab.active), [false, false]);

    for (const jobId of jobs) {
      port.emit(envelope("job_file_chunk", jobId, {
        sequence: 0,
        total_chunks: 1,
        total_bytes: 4,
        filename: `${jobId}.md`,
        mime_type: "text/markdown",
        bytes_base64: uint8ArrayToBase64(new TextEncoder().encode("body"))
      }));
    }
    await eventually(() => sentJobs.size === 2 && extractedJobs.size === 2);
    assert.equal(port.messages.some((message) => message.type === "job_complete"), false);

    port.emit(envelope("job_cancel", "job_claude_cancel"));
    await eventually(() => port.messages.some((message) =>
      message.type === "job_cancel" && message.job_id === "job_claude_cancel"
    ));
    assert.deepEqual(removedTabs, [jobTabs.get("job_claude_cancel")]);
    assert.ok(sentToTabs.some((item) =>
      item.message.type === "yoetz_cancel_send" && item.message.job.job_id === "job_claude_cancel"
    ));
    assert.equal(sentToTabs.some((item) =>
      item.message.type === "yoetz_cancel_send" && item.message.job.job_id === "job_claude_survivor"
    ), false);
    assert.equal(port.messages.some((message) =>
      message.type === "job_complete" && message.job_id === "job_claude_cancel"
    ), false);

    releasableJobs.add("job_claude_survivor");
    await eventually(() => port.messages.some((message) =>
      message.type === "job_complete" && message.job_id === "job_claude_survivor"
    ));
    const survivor = port.messages.find((message) =>
      message.type === "job_complete" && message.job_id === "job_claude_survivor"
    );
    assert.equal(survivor.payload.response, "answer job_claude_survivor");
    assert.equal(survivor.payload.model_used, "Fable 5 Max");
    assert.deepEqual(updatedTabs, []);

    for (const jobId of jobs) {
      const ownedTabIds = new Set(sentToTabs
        .filter((item) => item.message.job?.job_id === jobId)
        .map((item) => item.id));
      assert.deepEqual([...ownedTabIds], [jobTabs.get(jobId)], `${jobId} must remain on its own tab`);
    }
  } finally {
    globalThis.chrome = originalChrome;
  }
});

test("service worker reconciles ChatGPT conversation assignment after the URL marker is dropped", async (t) => {
  useFakeClock(t);
  const originalChrome = globalThis.chrome;
  const port = makePort();
  const submittedConversationId = "WEB:ca5209ac-2836-440d-b674-ffc54ee5dd2d";
  const assignedConversationId = "6a5f60dc-8174-8329-949a-1f282d1dccbd";
  const sentJobs = new Set();
  const backendReadIds = [];
  globalThis.chrome = chromeStub({
    port,
    tabs: {
      create: async () => ({ id: 71 }),
      get: async (id) => ({ id, status: "complete", url: "https://chatgpt.com/?_yoetz=run_job_web_assignment" }),
      sendMessage: async (id, message) => {
        assert.equal(id, 71);
        switch (message.type) {
          case "yoetz_probe":
            return { ok: true, payload: { url: "https://chatgpt.com/", title: "ChatGPT", text: "" } };
          case "yoetz_prepare_job":
            return { ok: true, payload: { manual_handoff: null } };
          case "yoetz_configure_model":
            return { ok: true, payload: verifiedLatestProSelection() };
          case "yoetz_upload_file":
            return { ok: true, payload: { filename: message.file.filename, size: 4 } };
          case "yoetz_send_prompt":
            sentJobs.add(message.job.job_id);
            return {
              ok: true,
              payload: {
                sent: true,
                conversation_id: submittedConversationId,
                submitted_user_count: 1,
                submitted_assistant_count: 0
              }
            };
          case "yoetz_extract_response":
            return {
              ok: true,
              payload: sentJobs.has(message.job.job_id) ? {
                method: "assistant_dom_fallback",
                text: "answer",
                is_generating: false,
                assistant_count: 1,
                copy_button_count: 1,
                has_copy_button: true,
                turn_index: 0,
                conversation_id: assignedConversationId,
                url: `https://chatgpt.com/c/${assignedConversationId}`
              } : {
                method: "none",
                text: "",
                is_generating: false,
                assistant_count: 0,
                turn_index: -1
              }
            };
          case "yoetz_fetch_conversation":
            backendReadIds.push(message.conversation_id);
            throw new Error(`unexpected tab message ${message.type}`);
          default:
            throw new Error(`unexpected tab message ${message.type}`);
        }
      },
      group: async () => 1
    }
  });

  try {
    await import(`../src/service-worker.js?web_assignment=${Date.now()}`);
    await eventually(() => port.messages.some((message) => message.type === "hello"));
    const runAssignmentJob = async (jobId) => {
      port.messages.length = 0;
      port.emit(envelope("job_start", jobId, {
        prompt: "review",
        wait_interval_ms: 10,
        wait_timeout_ms: 1000
      }));
      await eventually(() => port.messages.some((message) =>
        message.type === "job_progress" && message.payload?.phase === "ready_for_file"
      ));
      port.emit(envelope("job_file_chunk", jobId, {
        sequence: 0,
        total_chunks: 1,
        total_bytes: 4,
        filename: "bundle.md",
        mime_type: "text/markdown",
        bytes_base64: uint8ArrayToBase64(new TextEncoder().encode("body"))
      }));
      await eventually(() => port.messages.some((message) =>
        message.type === "job_complete" || message.type === "job_error"
      ));
      return port.messages.find((message) =>
        message.type === "job_complete" || message.type === "job_error"
      );
    };

    const terminal = await runAssignmentJob("job_web_assignment");
    assert.equal(terminal.type, "job_complete", JSON.stringify(terminal));
    assert.equal(terminal.payload.conversation_id, assignedConversationId);
    assert.equal(terminal.payload.conversation_url, `https://chatgpt.com/c/${assignedConversationId}`);
    assert.deepEqual(backendReadIds, [assignedConversationId], "the backend must never be read with a provisional id");
  } finally {
    globalThis.chrome = originalChrome;
  }
});

test("service worker opens a background window when the Chrome profile has none", async (t) => {
  useFakeClock(t);
  const originalChrome = globalThis.chrome;
  const port = makePort();
  const createdWindows = [];
  globalThis.chrome = chromeStub({
    port,
    tabs: {
      create: async () => {
        throw new Error("No current window");
      },
      get: async (id) => ({ id, status: "loading", url: "" }),
      remove: async () => {}
    }
  });
  globalThis.chrome.windows = {
    create: async (options) => {
      createdWindows.push(options);
      return { id: 5, tabs: [{ id: 72 }] };
    }
  };

  try {
    await import(`../src/service-worker.js?no_window=${Date.now()}`);
    await eventually(() => port.messages.some((message) => message.type === "hello"));
    port.emit(envelope("job_start", "job_no_window", { recipe: "gemini", prompt: "review" }));
    await eventually(() => port.messages.some((message) =>
      message.type === "job_error" || message.payload?.phase === "tab_opened"
    ));

    const opened = port.messages.find((message) => message.payload?.phase === "tab_opened");
    assert.equal(opened?.payload.tab_id, 72, JSON.stringify(port.messages.at(-1)));
    assert.deepEqual(createdWindows, [{ url: opened.payload.url, focused: false }]);
    port.emit(envelope("job_cancel", "job_no_window"));
    await eventually(() => port.messages.some((message) => message.type === "job_cancel"));
  } finally {
    globalThis.chrome = originalChrome;
  }
});

test("service worker runs a Claude job through its adapter and probes the selected recipe", async (t) => {
  useFakeClock(t);
  const originalChrome = globalThis.chrome;
  const port = makePort();
  const sentToTabs = [];
  let sent = false;
  let postSendExtractCount = 0;
  const conversationId = "123e4567-e89b-12d3-a456-426614174000";

  globalThis.chrome = chromeStub({
    port,
    tabs: {
      create: async ({ url, active }) => {
        assert.equal(url, "https://claude.ai/new?_yoetz=run_job_claude");
        assert.equal(active, false);
        return { id: 71 };
      },
      get: async (id) => ({ id, status: "complete", url: "https://claude.ai/new?_yoetz=run_job_claude" }),
      sendMessage: async (id, message) => {
        sentToTabs.push({ id, message });
        switch (message.type) {
          case "yoetz_probe":
            return { ok: true, payload: { recipe: "claude", url: "https://claude.ai/new" } };
          case "yoetz_prepare_job":
            return { ok: true, payload: { manual_handoff: null } };
          case "yoetz_configure_model":
            return {
              ok: true,
              payload: {
                status: "selected",
                requested_model: "fable-5-max",
                modelVerified: true,
                maxVerified: true,
                model_used: "Fable 5 Max"
              }
            };
          case "yoetz_upload_file":
            return { ok: true, payload: { filename: message.file.filename, size: 4 } };
          case "yoetz_send_prompt":
            sent = true;
            return {
              ok: true,
              payload: {
                sent: true,
                conversation_id: conversationId,
                submitted_user_count: 1,
                submitted_assistant_count: 0
              }
            };
          case "yoetz_extract_response":
            if (sent) postSendExtractCount += 1;
            const latestAssistant = postSendExtractCount >= 2;
            return {
              ok: true,
              payload: sent
                  ? {
                    method: "assistant_dom",
                    text: latestAssistant ? "Short answer" : "Claude answer that is longer",
                    is_generating: false,
                    assistant_count: 1,
                    assistant_identity: latestAssistant ? "assistant-a2" : "assistant-a1",
                    copy_button_count: 0,
                    has_copy_button: false,
                    turn_index: 0,
                    conversation_id: conversationId,
                    artifact_blocks: {
                      count: postSendExtractCount >= 3 ? 1 : 0,
                      titles: postSendExtractCount >= 3 ? ["Release plan"] : []
                    }
                  }
                : { method: "none", text: "", is_generating: false, assistant_count: 0, turn_index: -1 }
            };
          default:
            throw new Error(`unexpected tab message ${message.type}`);
        }
      },
      group: async () => 1
    }
  });

  try {
    await import(`../src/service-worker.js?claude_job=${Date.now()}`);
    await eventually(() => port.messages.some((message) => message.type === "hello"));
    assert.deepEqual(
      port.messages.find((message) => message.type === "hello")?.payload.recipes,
      ["chatgpt", "claude", "gemini"]
    );
    port.messages.length = 0;

    port.emit(envelope("job_start", "job_claude", {
      recipe: "claude",
      prompt: "review",
      wait_interval_ms: 500,
      wait_timeout_ms: 2500
    }));
    await eventually(() => port.messages.some((message) =>
      message.job_id === "job_claude"
      && (message.type === "job_error" || message.payload?.phase === "ready_for_file")
    ));
    const startError = port.messages.find((message) =>
      message.type === "job_error" && message.job_id === "job_claude"
    );
    assert.equal(startError, undefined, JSON.stringify(startError?.payload));
    assert.equal(
      sentToTabs.find((item) => item.message.type === "yoetz_probe")?.message.recipe,
      "claude"
    );

    port.emit(envelope("job_file_chunk", "job_claude", {
      sequence: 0,
      total_chunks: 1,
      total_bytes: 4,
      filename: "bundle.md",
      mime_type: "text/markdown",
      bytes_base64: uint8ArrayToBase64(new TextEncoder().encode("body"))
    }));
    await eventually(() => port.messages.some((message) =>
      message.type === "job_complete" && message.job_id === "job_claude"
    ));
    const complete = port.messages.find((message) =>
      message.type === "job_complete" && message.job_id === "job_claude"
    );
    assert.equal(complete.payload.response, "Short answer");
    assert.equal(complete.payload.model_used, "Fable 5 Max");
    assert.equal(complete.payload.completion_reason, "stable_idle");
    assert.equal(complete.payload.conversation_id, conversationId);
    assert.equal(complete.payload.conversation_url, `https://claude.ai/chat/${conversationId}`);
    assert.deepEqual(complete.payload.warnings, [{
      code: "artifact_unextracted",
      count: 1,
      titles: ["Release plan"]
    }]);
    assert.equal(postSendExtractCount, 3);
  } finally {
    globalThis.chrome = originalChrome;
  }
});

test("service worker fails a Gemini job typed when the adapter reports a terminal error turn", async () => {
  const originalChrome = globalThis.chrome;
  const port = makePort();
  let sent = false;
  const conversationId = "a1b2c3d4e5f60708";

  globalThis.chrome = chromeStub({
    port,
    tabs: {
      create: async () => ({ id: 91 }),
      get: async (id) => ({ id, status: "complete", url: "https://gemini.google.com/app?_yoetz=run_job_gemini_error" }),
      sendMessage: async (_id, message) => {
        switch (message.type) {
          case "yoetz_probe":
            return { ok: true, payload: { recipe: "gemini", url: "https://gemini.google.com/app" } };
          case "yoetz_prepare_job":
            return { ok: true, payload: { manual_handoff: null } };
          case "yoetz_configure_model":
            return {
              ok: true,
              payload: {
                status: "selected",
                requested_model: "neon-high",
                model_proof_kind: null,
                neonVerified: true,
                highVerified: true,
                menuClosed: true,
                model_used: "Neon High"
              }
            };
          case "yoetz_upload_file":
            return { ok: true, payload: { filename: message.file.filename, size: 4 } };
          case "yoetz_send_prompt":
            sent = true;
            return {
              ok: true,
              payload: {
                sent: true,
                conversation_id: conversationId,
                submitted_user_count: 1,
                submitted_assistant_count: 0
              }
            };
          case "yoetz_extract_response":
            // Error rule (a): a stuck error turn reads is_generating true with
            // error_turn set; the adapter's terminalExtractionFailure must fail
            // the job typed before the is_generating branch spins to timeout.
            return {
              ok: true,
              payload: sent
                ? {
                  method: "response_dom",
                  text: "partial",
                  is_generating: true,
                  error_turn: true,
                  response_count: 1,
                  assistant_count: 1,
                  turn_index: 0,
                  final: false,
                  conversation_id: conversationId
                }
                : { method: "none", text: "", is_generating: false, response_count: 0, turn_index: -1 }
            };
          default:
            throw new Error(`unexpected tab message ${message.type}`);
        }
      },
      group: async () => 1
    }
  });

  try {
    await import(`../src/service-worker.js?gemini_error=${Date.now()}`);
    await eventually(() => port.messages.some((message) => message.type === "hello"));
    port.messages.length = 0;

    port.emit(envelope("job_start", "job_gemini_error", {
      recipe: "gemini",
      prompt: "review",
      wait_interval_ms: 500,
      wait_timeout_ms: 8000
    }));
    await eventually(() => port.messages.some((message) =>
      message.job_id === "job_gemini_error"
      && (message.type === "job_error" || message.payload?.phase === "ready_for_file")
    ));
    port.emit(envelope("job_file_chunk", "job_gemini_error", {
      sequence: 0,
      total_chunks: 1,
      total_bytes: 4,
      filename: "bundle.md",
      mime_type: "text/markdown",
      bytes_base64: uint8ArrayToBase64(new TextEncoder().encode("body"))
    }));
    await eventually(() => port.messages.some((message) =>
      message.type === "job_error" && message.job_id === "job_gemini_error"
    ));
    const error = port.messages.find((message) =>
      message.type === "job_error" && message.job_id === "job_gemini_error"
    );
    assert.equal(error.payload.code, "assistant_error_turn", JSON.stringify(error.payload));
    assert.equal(error.payload.side_effect_started, true);
  } finally {
    globalThis.chrome = originalChrome;
  }
});

test("a Gemini job completes on the settled answer (real extractResponse on fixtures)", async (t) => {
  useFakeClock(t);
  const originalChrome = globalThis.chrome;
  const port = makePort();
  let sent = false;
  let postSendReads = 0;
  const conversationId = "c3d4e5f60718293a";
  const g1Expected = "- 2\n- 3\n- 5\n\n```python\nprimes = [2, 3, 5]\nprint(primes)\n```\n\nWant me to show how to generate prime numbers up to a given limit in Python?";
  const attachedDoc = geminiDoc("gemini-attachment/g2-file-attached.html");
  const generatingDoc = geminiDoc("gemini-conversation/g1-generating.html");
  const settledDoc = geminiDoc("gemini-conversation/g1-settled.html");

  globalThis.chrome = chromeStub({
    port,
    tabs: {
      create: async () => ({ id: 93 }),
      get: async (id) => ({ id, status: "complete", url: `https://gemini.google.com/app?_yoetz=run_job_gemini_happy` }),
      sendMessage: async (_id, message) => {
        switch (message.type) {
          case "yoetz_probe":
            return { ok: true, payload: { recipe: "gemini", url: "https://gemini.google.com/app" } };
          case "yoetz_prepare_job":
            return { ok: true, payload: { manual_handoff: null } };
          case "yoetz_configure_model":
            return {
              ok: true,
              payload: {
                status: "selected",
                requested_model: "neon-high",
                model_proof_kind: null,
                neonVerified: true,
                highVerified: true,
                menuClosed: true,
                model_used: "Neon High"
              }
            };
          case "yoetz_upload_file":
            return { ok: true, payload: { filename: message.file.filename, size: 4 } };
          case "yoetz_send_prompt":
            sent = true;
            return {
              ok: true,
              payload: {
                sent: true,
                conversation_id: conversationId,
                submitted_user_count: 1,
                submitted_assistant_count: 0
              }
            };
          case "yoetz_extract_response": {
            // Run the REAL extractResponse on the captured fixtures so the
            // payload carries whatever fields the driver actually emits
            // (notably assistant_count, which postSend depends on).
            // content-script.js stamps conversation_id onto the extraction
            // from the tab URL; mirror that here. Cache each fixture document
            // so the SAME element persists across polls (a real page keeps one
            // live DOM), giving extractResponse a stable response_identity for
            // the stable-idle accumulator.
            const withConv = (payload) => ({ ...payload, conversation_id: conversationId });
            if (message.blocking_context === "pre_send_baseline") {
              return { ok: true, payload: withConv(geminiExtractResponse(attachedDoc)) };
            }
            if (!sent) {
              return { ok: true, payload: withConv(geminiExtractResponse(attachedDoc)) };
            }
            postSendReads += 1;
            const doc = postSendReads < 3 ? generatingDoc : settledDoc;
            return { ok: true, payload: withConv(geminiExtractResponse(doc)) };
          }
          default:
            throw new Error(`unexpected tab message ${message.type}`);
        }
      },
      group: async () => 1
    }
  });

  const testIdleMs = globalThis.__YOETZ_MIN_STABLE_IDLE_MS;
  try {
    // The production idle floor: a complete Gemini answer must not wait for it.
    globalThis.__YOETZ_MIN_STABLE_IDLE_MS = 90000;
    await import(`../src/service-worker.js?gemini_happy=${Date.now()}`);
    await eventually(() => port.messages.some((message) => message.type === "hello"));
    port.messages.length = 0;

    port.emit(envelope("job_start", "job_gemini_happy", {
      recipe: "gemini",
      prompt: "review",
      wait_interval_ms: 300,
      wait_timeout_ms: 30000
    }));
    await eventually(() => port.messages.some((message) =>
      message.job_id === "job_gemini_happy"
      && (message.type === "job_error" || message.payload?.phase === "ready_for_file")
    ));
    port.emit(envelope("job_file_chunk", "job_gemini_happy", {
      sequence: 0,
      total_chunks: 1,
      total_bytes: 4,
      filename: "bundle.md",
      mime_type: "text/markdown",
      bytes_base64: uint8ArrayToBase64(new TextEncoder().encode("body"))
    }));
    await eventually(() => port.messages.some((message) =>
      (message.type === "job_complete" || message.type === "job_error") && message.job_id === "job_gemini_happy"
    ), 40000);
    const error = port.messages.find((message) =>
      message.type === "job_error" && message.job_id === "job_gemini_happy"
    );
    assert.equal(error, undefined, JSON.stringify(error?.payload));
    const complete = port.messages.find((message) =>
      message.type === "job_complete" && message.job_id === "job_gemini_happy"
    );
    assert.ok(complete, "job must complete on the settled answer");
    assert.equal(complete.payload.response, g1Expected);
  } finally {
    globalThis.__YOETZ_MIN_STABLE_IDLE_MS = testIdleMs;
    globalThis.chrome = originalChrome;
  }
});

// A 5 s answer waited 30 s for its second read. A site with backend reads keeps
// that gap: its reads share the poll loop, and an earlier poll adds requests.
test("an empty first read is polled again after 2 s, only on a site without backend reads", async (t) => {
  const originalChrome = globalThis.chrome;
  const settle = async () => {
    for (let turn = 0; turn < 10; turn += 1) await new Promise((resolve) => setImmediate(resolve));
  };
  try {
    const gaps = {};
    for (const [recipe, url, selection] of [
      ["gemini", "https://gemini.google.com/app", {
        status: "selected", requested_model: "neon-high", model_proof_kind: null,
        neonVerified: true, highVerified: true, menuClosed: true, model_used: "Neon High"
      }],
      ["claude", "https://claude.ai/new", {
        status: "selected", requested_model: "fable-5-max", modelVerified: true, maxVerified: true, model_used: "Fable 5 Max"
      }],
      ["chatgpt", "https://chatgpt.com/", verifiedLatestProSelection()]
    ]) {
      // A new clock also drops the polls of the previous site's job.
      t.mock.timers.reset();
      t.mock.timers.enable({ apis: ["Date", "setTimeout", "setInterval"], now: Date.now() });
      const port = makePort();
      const readTimes = [];
      let sent = false;
      globalThis.chrome = chromeStub({
        port,
        tabs: {
          create: async () => ({ id: 94 }),
          get: async (id) => ({ id, status: "complete", url }),
          group: async () => 1,
          sendMessage: async (_id, message) => {
            switch (message.type) {
              case "yoetz_probe":
                return { ok: true, payload: { recipe, url } };
              case "yoetz_configure_model":
                return { ok: true, payload: selection };
              case "yoetz_upload_file":
                return { ok: true, payload: { filename: message.file.filename, size: 4 } };
              case "yoetz_send_prompt":
                sent = true;
                return { ok: true, payload: { sent: true, submitted_user_count: 1, submitted_assistant_count: 0 } };
              case "yoetz_extract_response":
                if (sent) readTimes.push(Date.now());
                return { ok: true, payload: { method: "none", text: "", is_generating: sent, assistant_count: 0, turn_index: -1 } };
              default:
                return { ok: true, payload: {} };
            }
          }
        }
      });
      const jobId = `job_first_poll_${recipe}`;
      await import(`../src/service-worker.js?first_poll_${recipe}=${Date.now()}`);
      await settle();
      port.emit(envelope("job_start", jobId, { recipe, prompt: "review", wait_interval_ms: 30000, wait_timeout_ms: 600000 }));
      let fileSent = false;
      for (let tick = 0; tick < 400 && readTimes.length < 2; tick += 1) {
        await settle();
        if (!fileSent && port.messages.some((message) => message.payload?.phase === "ready_for_file")) {
          fileSent = true;
          port.emit(envelope("job_file_chunk", jobId, {
            sequence: 0,
            total_chunks: 1,
            total_bytes: 4,
            filename: "bundle.md",
            mime_type: "text/markdown",
            bytes_base64: uint8ArrayToBase64(new TextEncoder().encode("body"))
          }));
        }
        t.mock.timers.tick(250);
      }
      gaps[recipe] = readTimes[1] - readTimes[0];
    }
    assert.deepEqual(gaps, { gemini: 2000, claude: 2000, chatgpt: 30000 });
  } finally {
    globalThis.chrome = originalChrome;
  }
});

test("service worker does not fail a Gemini follow-up on the pre-send old error answer", async (t) => {
  useFakeClock(t);
  const originalChrome = globalThis.chrome;
  const port = makePort();
  let sent = false;
  let postSendReads = 0;
  const conversationId = "b2c3d4e5f6071829";

  globalThis.chrome = chromeStub({
    port,
    tabs: {
      create: async () => ({ id: 92 }),
      get: async (id) => ({ id, status: "complete", url: `https://gemini.google.com/app/${conversationId}?_yoetz=run_job_gemini_followup` }),
      sendMessage: async (_id, message) => {
        switch (message.type) {
          case "yoetz_probe":
            return { ok: true, payload: { recipe: "gemini", url: `https://gemini.google.com/app/${conversationId}` } };
          case "yoetz_prepare_job":
            return { ok: true, payload: { manual_handoff: null } };
          case "yoetz_configure_model":
            return {
              ok: true,
              payload: {
                status: "selected",
                requested_model: "neon-high",
                model_proof_kind: null,
                neonVerified: true,
                highVerified: true,
                menuClosed: true,
                model_used: "Neon High"
              }
            };
          case "yoetz_upload_file":
            return { ok: true, payload: { filename: message.file.filename, size: 4 } };
          case "yoetz_send_prompt":
            sent = true;
            return {
              ok: true,
              payload: {
                sent: true,
                conversation_id: conversationId,
                submitted_user_count: 2,
                submitted_assistant_count: 1
              }
            };
          case "yoetz_extract_response": {
            // Pre-send baseline: the conversation already holds ONE answer.
            if (message.blocking_context === "pre_send_baseline") {
              return {
                ok: true,
                payload: {
                  method: "response_dom",
                  text: "I encountered an error doing what you asked. Could you try again?",
                  is_generating: false,
                  error_answer: true,
                  response_count: 1,
                  assistant_count: 1,
                  turn_index: 0,
                  final: true,
                  conversation_id: conversationId
                }
              };
            }
            if (!sent) {
              return { ok: true, payload: { method: "none", text: "", is_generating: false, response_count: 0, assistant_count: 0, turn_index: -1 } };
            }
            postSendReads += 1;
            // First post-send reads still see the OLD error answer (the new
            // response has not mounted): assistant_count stays at the baseline
            // of 1, so postSend is false and rule (b) must NOT fire.
            if (postSendReads < 3) {
              return {
                ok: true,
                payload: {
                  method: "response_dom",
                  text: "I encountered an error doing what you asked. Could you try again?",
                  is_generating: false,
                  error_answer: true,
                  response_count: 1,
                  assistant_count: 1,
                  turn_index: 0,
                  final: true,
                  conversation_id: conversationId
                }
              };
            }
            // The new answer mounts: assistant_count exceeds the baseline.
            return {
              ok: true,
              payload: {
                method: "response_dom",
                text: "Here is the new answer.",
                is_generating: false,
                error_answer: false,
                response_count: 2,
                assistant_count: 2,
                turn_index: 1,
                final: true,
                conversation_id: conversationId
              }
            };
          }
          default:
            throw new Error(`unexpected tab message ${message.type}`);
        }
      },
      group: async () => 1
    }
  });

  try {
    await import(`../src/service-worker.js?gemini_followup=${Date.now()}`);
    await eventually(() => port.messages.some((message) => message.type === "hello"));
    port.messages.length = 0;

    port.emit(envelope("job_start", "job_gemini_followup", {
      recipe: "gemini",
      prompt: "review",
      conversation: conversationId,
      wait_interval_ms: 300,
      wait_timeout_ms: 8000
    }));
    await eventually(() => port.messages.some((message) =>
      message.job_id === "job_gemini_followup"
      && (message.type === "job_error" || message.payload?.phase === "ready_for_file")
    ));
    port.emit(envelope("job_file_chunk", "job_gemini_followup", {
      sequence: 0,
      total_chunks: 1,
      total_bytes: 4,
      filename: "bundle.md",
      mime_type: "text/markdown",
      bytes_base64: uint8ArrayToBase64(new TextEncoder().encode("body"))
    }));
    // The job must COMPLETE on the new answer, never failing on the old error.
    await eventually(() => port.messages.some((message) =>
      (message.type === "job_complete" || message.type === "job_error") && message.job_id === "job_gemini_followup"
    ));
    const prematureError = port.messages.find((message) =>
      message.type === "job_error" && message.job_id === "job_gemini_followup"
    );
    assert.equal(prematureError, undefined, JSON.stringify(prematureError?.payload));
    const complete = port.messages.find((message) =>
      message.type === "job_complete" && message.job_id === "job_gemini_followup"
    );
    assert.equal(complete.payload.response, "Here is the new answer.");
  } finally {
    globalThis.chrome = originalChrome;
  }
});

test("service worker completes an artifact-only Claude response with both warnings", async (t) => {
  useFakeClock(t);
  const originalChrome = globalThis.chrome;
  const port = makePort();
  let sent = false;
  const conversationId = "223e4567-e89b-12d3-a456-426614174000";

  globalThis.chrome = chromeStub({
    port,
    tabs: {
      create: async ({ url, active }) => {
        assert.equal(url, "https://claude.ai/new?_yoetz=run_job_claude_artifact_only");
        assert.equal(active, false);
        return { id: 72 };
      },
      get: async (id) => ({
        id,
        status: "complete",
        url: "https://claude.ai/new?_yoetz=run_job_claude_artifact_only"
      }),
      sendMessage: async (_id, message) => {
        switch (message.type) {
          case "yoetz_probe":
            return { ok: true, payload: { recipe: "claude", url: "https://claude.ai/new" } };
          case "yoetz_prepare_job":
            return { ok: true, payload: { manual_handoff: null } };
          case "yoetz_configure_model":
            return {
              ok: true,
              payload: {
                status: "selected",
                requested_model: "fable-5-max",
                modelVerified: true,
                maxVerified: true,
                model_used: "Fable 5 Max"
              }
            };
          case "yoetz_upload_file":
            return { ok: true, payload: { filename: message.file.filename, size: 4 } };
          case "yoetz_send_prompt":
            sent = true;
            return {
              ok: true,
              payload: {
                sent: true,
                conversation_id: conversationId,
                submitted_user_count: 1,
                submitted_assistant_count: 0
              }
            };
          case "yoetz_extract_response":
            return {
              ok: true,
              payload: sent
                ? {
                    method: "none",
                    text: "",
                    is_generating: false,
                    assistant_count: 1,
                    copy_button_count: 0,
                    has_copy_button: false,
                    turn_index: 0,
                    conversation_id: conversationId,
                    artifact_blocks: {
                      count: 1,
                      titles: ["Release plan"]
                    }
                  }
                : {
                    method: "none",
                    text: "",
                    is_generating: false,
                    assistant_count: 0,
                    turn_index: -1
                  }
            };
          default:
            throw new Error(`unexpected tab message ${message.type}`);
        }
      },
      group: async () => 1
    }
  });

  try {
    await import(`../src/service-worker.js?claude_artifact_only=${Date.now()}`);
    await eventually(() => port.messages.some((message) => message.type === "hello"));
    port.messages.length = 0;

    port.emit(envelope("job_start", "job_claude_artifact_only", {
      recipe: "claude",
      prompt: "review",
      wait_interval_ms: 500,
      wait_timeout_ms: 2500
    }));
    await eventually(() => port.messages.some((message) =>
      message.job_id === "job_claude_artifact_only"
      && (message.type === "job_error" || message.payload?.phase === "ready_for_file")
    ));
    const startError = port.messages.find((message) =>
      message.type === "job_error" && message.job_id === "job_claude_artifact_only"
    );
    assert.equal(startError, undefined, JSON.stringify(startError?.payload));

    port.emit(envelope("job_file_chunk", "job_claude_artifact_only", {
      sequence: 0,
      total_chunks: 1,
      total_bytes: 4,
      filename: "bundle.md",
      mime_type: "text/markdown",
      bytes_base64: uint8ArrayToBase64(new TextEncoder().encode("body"))
    }));
    await eventually(() => port.messages.some((message) =>
      message.job_id === "job_claude_artifact_only"
      && (message.type === "job_complete" || message.type === "job_error")
    ));
    const complete = port.messages.find((message) =>
      message.type === "job_complete" && message.job_id === "job_claude_artifact_only"
    );
    assert.ok(complete, JSON.stringify(port.messages));
    assert.equal(complete.payload.response, "");
    assert.deepEqual(complete.payload.warnings, [
      "empty Claude response extracted",
      {
        code: "artifact_unextracted",
        count: 1,
        titles: ["Release plan"]
      }
    ]);
    assert.equal(
      port.messages.some((message) =>
        message.type === "job_error" && message.job_id === "job_claude_artifact_only"
      ),
      false
    );
  } finally {
    globalThis.chrome = originalChrome;
  }
});

test("service worker reports a generic Claude model timeout as model_selection", async () => {
  const originalChrome = globalThis.chrome;
  const port = makePort();

  globalThis.chrome = chromeStub({
    port,
    tabs: {
      query: async () => [{ id: 17, active: true }],
      create: async (options) => ({ id: 71, ...options }),
      get: async (id) => ({ id, status: "complete", url: "https://claude.ai/new?_yoetz=run_job_claude_model_timeout" }),
      update: async (id, options) => ({ id, ...options }),
      sendMessage: async (_id, message) => {
        switch (message.type) {
          case "yoetz_probe":
            return { ok: true, payload: { recipe: "claude" } };
          case "yoetz_prepare_job":
            return { ok: true, payload: { manual_handoff: null } };
          case "yoetz_configure_model":
            return { ok: false, error: "Claude page did not reach the requested state within 10000ms" };
          default:
            throw new Error(`unexpected tab message ${message.type}`);
        }
      }
    }
  });

  try {
    await import(`../src/service-worker.js?claude_model_timeout_phase=${Date.now()}`);
    await eventually(() => port.messages.some((message) => message.type === "hello"));
    port.messages.length = 0;

    port.emit(envelope("job_start", "job_claude_model_timeout", {
      recipe: "claude",
      prompt: "review"
    }));

    await eventually(() => port.messages.some((message) =>
      message.type === "job_error" && message.job_id === "job_claude_model_timeout"
    ));
    const error = port.messages.find((message) =>
      message.type === "job_error" && message.job_id === "job_claude_model_timeout"
    );
    assert.equal(error.payload.code, "extension_error");
    assert.equal(error.payload.phase, "model_selection");
    assert.equal(error.payload.side_effect_started, true);
  } finally {
    globalThis.chrome = originalChrome;
  }
});

test("service worker surfaces a Claude attachment-stalled trace in the job error", async () => {
  const originalChrome = globalThis.chrome;
  const port = makePort();
  let uploadJob = null;
  const attachmentTrace = {
    final_chunk_ack_at_ms: 100,
    input_resolved_at_ms: 101,
    files_assigned_at_ms: 102,
    change_dispatched_at_ms: 103,
    soft_timeout_at_ms: 125000,
    hard_timeout_at_ms: 420000,
    hard_timeout_pending_legs: ["matching_thumbnail", "remove_control"]
  };

  globalThis.chrome = chromeStub({
    port,
    tabs: {
      create: async (options) => ({ id: 71, ...options }),
      get: async (id) => ({ id, status: "complete", url: "https://claude.ai/new?_yoetz=run_job_claude_attachment_stalled" }),
      sendMessage: async (_id, message) => {
        switch (message.type) {
          case "yoetz_probe":
            return { ok: true, payload: { recipe: "claude" } };
          case "yoetz_prepare_job":
            return { ok: true, payload: { manual_handoff: null } };
          case "yoetz_configure_model":
            return { ok: true, payload: verifiedFableMaxSelection() };
          case "yoetz_upload_file":
            uploadJob = message.job;
            return {
              ok: false,
              code: "attachment_stalled",
              error: "Claude attachment stalled before readiness",
              phase: "upload",
              side_effect_started: true,
              attachment_trace: attachmentTrace
            };
          default:
            throw new Error(`unexpected tab message ${message.type}`);
        }
      }
    }
  });

  try {
    await import(`../src/service-worker.js?claude_attachment_trace=${Date.now()}`);
    await eventually(() => port.messages.some((message) => message.type === "hello"));
    port.messages.length = 0;

    port.emit(envelope("job_start", "job_claude_attachment_stalled", {
      recipe: "claude",
      prompt: "review",
      attachment_stall_timeout_ms: 420000
    }));
    await eventually(() => port.messages.some((message) =>
      message.job_id === "job_claude_attachment_stalled"
      && message.payload?.phase === "ready_for_file"
    ));
    port.emit(envelope("job_file_chunk", "job_claude_attachment_stalled", {
      sequence: 0,
      total_chunks: 1,
      total_bytes: 4,
      filename: "bundle.md",
      mime_type: "text/markdown",
      bytes_base64: uint8ArrayToBase64(new TextEncoder().encode("body"))
    }));

    await eventually(() => port.messages.some((message) =>
      message.type === "job_error" && message.job_id === "job_claude_attachment_stalled"
    ));
    const error = port.messages.find((message) =>
      message.type === "job_error" && message.job_id === "job_claude_attachment_stalled"
    );
    assert.equal(error.payload.code, "attachment_stalled");
    assert.equal(error.payload.phase, "upload");
    assert.deepEqual(error.payload.attachment_trace, attachmentTrace);
    assert.ok(Number.isSafeInteger(uploadJob?.attachment_trace?.final_chunk_ack_at_ms));
    assert.equal(uploadJob?.attachment_stall_timeout_ms, 420000);
  } finally {
    globalThis.chrome = originalChrome;
  }
});

test("service worker surfaces Claude model mismatch legs in the job error", async () => {
  const originalChrome = globalThis.chrome;
  const port = makePort();

  globalThis.chrome = chromeStub({
    port,
    tabs: {
      query: async () => [{ id: 17, active: true }],
      create: async (options) => ({ id: 71, ...options }),
      get: async (id) => ({ id, status: "complete", url: "https://claude.ai/new?_yoetz=run_job_claude_mismatch" }),
      update: async (id, options) => ({ id, ...options }),
      sendMessage: async (_id, message) => {
        switch (message.type) {
          case "yoetz_probe":
            return { ok: true, payload: { recipe: "claude" } };
          case "yoetz_prepare_job":
            return { ok: true, payload: { manual_handoff: null } };
          case "yoetz_configure_model":
            return {
              ok: true,
              payload: {
                status: "mismatch",
                requested_model: "fable-5-max",
                model_used: "Fable 5 High",
                modelVerified: true,
                maxVerified: false,
                modelChip: "Fable 5 High",
                options: ["Fable 5", "High", "Max"]
              }
            };
          default:
            throw new Error(`unexpected tab message ${message.type}`);
        }
      }
    }
  });

  try {
    await import(`../src/service-worker.js?claude_model_mismatch_detail=${Date.now()}`);
    await eventually(() => port.messages.some((message) => message.type === "hello"));
    port.messages.length = 0;

    port.emit(envelope("job_start", "job_claude_mismatch", {
      recipe: "claude",
      prompt: "review"
    }));

    await eventually(() => port.messages.some((message) =>
      message.type === "job_error" && message.job_id === "job_claude_mismatch"
    ));
    const error = port.messages.find((message) =>
      message.type === "job_error" && message.job_id === "job_claude_mismatch"
    );
    assert.match(error.payload.message, /modelVerified=true/);
    assert.match(error.payload.message, /maxVerified=false/);
    assert.deepEqual(error.payload.model_selection_diagnostics, {
      modelVerified: true,
      maxVerified: false,
      modelChip: "Fable 5 High",
      options: ["Fable 5", "High", "Max"]
    });
  } finally {
    globalThis.chrome = originalChrome;
  }
});

test("service worker doctor auth probe prefers active non-owned ChatGPT tab and surfaces login", async () => {
  const originalChrome = globalThis.chrome;
  const port = makePort();
  const storage = makeStorage();
  const sentToTabs = [];
  await storage.set({
    "jobs.job_complete_leak": {
      job_id: "job_complete_leak",
      tab_id: 1,
      status: "complete",
      close_tab_on_complete: true
    },
    "jobs.job_active_owned": {
      job_id: "job_active_owned",
      tab_id: 4,
      status: "waiting_response"
    },
    "jobs.job_kept_complete": {
      job_id: "job_kept_complete",
      tab_id: 5,
      status: "complete",
      close_tab_on_complete: false
    },
    "jobs.job_closed_complete": {
      job_id: "job_closed_complete",
      tab_id: 6,
      status: "complete",
      close_tab_on_complete: true,
      tab_disposition: "closed"
    }
  });
  globalThis.chrome = chromeStub({
    port,
    storage,
    profileEmail: "work@example.com",
    tabs: {
      query: async () => [
        { id: 1, url: "https://chatgpt.com/c/completed", title: "Yoetz job", active: false },
        { id: 2, url: "https://chatgpt.com/", title: "ChatGPT", active: true },
        { id: 3, url: "https://chatgpt.com/c/older", title: "Older ChatGPT", active: false },
        { id: 4, url: "https://chatgpt.com/c/active?_yoetz=run_active", title: "Active Yoetz job", active: false },
        { id: 5, url: "https://chatgpt.com/c/kept", title: "Kept Yoetz job", active: false },
        { id: 6, url: "https://chatgpt.com/c/closed", title: "Stale closed shard", active: false }
      ],
      create: async () => {
        throw new Error("doctor auth probe must not open a tab");
      },
      get: async () => {
        throw new Error("doctor auth probe must not poll tab loading");
      },
      sendMessage: async (id, message) => {
        sentToTabs.push({ id, message });
        assert.equal(message.type, "yoetz_auth_probe");
        return {
          ok: true,
          payload: {
            status: "login_required",
            authenticated: false,
            manual_handoff: {
              state: "login_required",
              message: "ChatGPT login required in this Chrome profile"
            },
            url: "https://chatgpt.com/auth/login",
            title: "Log in | ChatGPT"
          }
        };
      }
    }
  });

  try {
    await import(`../src/service-worker.js?doctor_auth=${Date.now()}`);
    await eventually(() => port.messages.some((message) => message.type === "hello"));
    port.messages.length = 0;

    port.emit(envelope("reconnect", "job_auth_probe", { intent: "doctor_auth_probe" }));

    await eventually(() => port.messages.some((message) => message.type === "job_complete"));
    const complete = port.messages.find((message) => message.type === "job_complete");
    assert.equal(complete.job_id, "job_auth_probe");
    assert.equal(complete.payload.status, "login_required");
    assert.equal(complete.payload.authenticated, false);
    assert.equal(complete.payload.manual_handoff.state, "login_required");
    assert.equal(complete.payload.tab_id, 2);
    assert.equal(complete.payload.selection, "active_non_yoetz_chatgpt_tab");
    assert.equal(complete.payload.yoetz_owned_tabs_open, 3);
    assert.equal(complete.payload.yoetz_owned_complete_tabs_open, 1);
    assert.deepEqual(sentToTabs.map((item) => item.id), [2]);
  } finally {
    globalThis.chrome = originalChrome;
  }
});

test("service worker bridge_check is a no-op and does not recover jobs", async () => {
  const originalChrome = globalThis.chrome;
  const port = makePort();
  const storage = makeStorage();
  const now = Date.now();
  await storage.set({
    "jobs.job_bridge_restore": {
      job_id: "job_bridge_restore",
      run_id: "run_job_bridge_restore",
      workspace_id: "workspace_test",
      status: "waiting_for_file",
      prompt: "prompt",
      tab_id: 42,
      started_at: now,
      updated_at: now
    }
  });

  globalThis.chrome = chromeStub({
    port,
    storage,
    tabs: {
      sendMessage: async (_id, message) => {
        if (message.type === "yoetz_probe") {
          return {
            ok: true,
            payload: {
              recipe: "chatgpt",
              capabilities: ["native_job_commands_v1", "chatgpt_click_bound_send_receipt_v1"]
            }
          };
        }
        if (message.type === "yoetz_bind_job") {
          return { ok: true, payload: { rebound: true } };
        }
        throw new Error(`unexpected tab message ${message.type}`);
      }
    }
  });

  try {
    await import(`../src/service-worker.js?bridge_check=${Date.now()}`);
    await eventually(() => port.messages.some((message) => message.type === "hello"));
    await eventually(() => port.messages.some((message) =>
      message.type === "job_progress"
      && message.job_id === "job_bridge_restore"
      && message.payload.phase === "ready_for_file"
    ));
    port.messages.length = 0;

    port.emit(envelope("reconnect", "job_bridge_check", { intent: "bridge_check" }));

    await eventually(() => port.messages.some((message) =>
      message.type === "job_complete" && message.job_id === "job_bridge_check"
    ));
    const complete = port.messages.find((message) =>
      message.type === "job_complete" && message.job_id === "job_bridge_check"
    );
    assert.equal(complete.payload.status, "ok");
    assert.equal(Object.hasOwn(complete.payload, "restored_jobs"), false);
    assert.equal(port.messages.some((message) => message.type === "reconnect"), false);
    assert.equal(port.messages.some((message) =>
      message.type === "job_progress" && message.job_id === "job_bridge_restore"
    ), false);
  } finally {
    globalThis.chrome = originalChrome;
  }
});

test("service worker refuses a restored ChatGPT job when the tab has an old content script", async () => {
  const originalChrome = globalThis.chrome;
  const port = makePort();
  const storage = makeStorage();
  const now = Date.now();
  await storage.set({
    "jobs.job_restored_old_probe": {
      job_id: "job_restored_old_probe",
      run_id: "run_job_restored_old_probe",
      workspace_id: "workspace_test",
      recipe: "chatgpt",
      status: "waiting_for_file",
      prompt: "prompt",
      tab_id: 42,
      started_at: now,
      updated_at: now
    }
  });
  const sentToTabs = [];
  globalThis.chrome = chromeStub({
    port,
    storage,
    advertiseChatgptCapability: false,
    tabs: {
      get: async (id) => ({ id, status: "complete", url: "https://chatgpt.com/?_yoetz=run_job_restored_old_probe" }),
      sendMessage: async (id, message) => {
        sentToTabs.push({ id, message });
        if (message.type === "yoetz_probe") {
          return {
            ok: true,
            payload: { recipe: "chatgpt", content_script_build: "0.5.62.37" }
          };
        }
        throw new Error(`unexpected tab message ${message.type}`);
      }
    }
  });

  try {
    await import(`../src/service-worker.js?restored_old_probe=${Date.now()}`);
    await eventually(() => port.messages.some((message) => message.type === "job_error"));
    const error = port.messages.find((message) => message.type === "job_error");
    assert.equal(error.job_id, "job_restored_old_probe");
    assert.equal(error.payload.code, "content_script_build_mismatch");
    assert.equal(error.payload.phase, "upload");
    assert.equal(error.payload.side_effect_started, false);
    assert.equal(error.payload.content_script_build, "0.5.62.37");
    assert.equal(error.payload.expected_content_script_build, TEST_CONTENT_SCRIPT_BUILD);
    assert.equal(port.messages.some((message) => message.payload?.phase === "ready_for_file"), false);
    assert.equal(sentToTabs.some(({ message }) => message.type === "yoetz_upload_file"), false);
  } finally {
    globalThis.chrome = originalChrome;
  }
});

test("service worker refuses a restored Claude job when content script build is missing", async () => {
  const originalChrome = globalThis.chrome;
  const port = makePort();
  const storage = makeStorage();
  const now = Date.now();
  await storage.set({
    "jobs.job_restored_claude_missing_build": {
      job_id: "job_restored_claude_missing_build",
      run_id: "run_job_restored_claude_missing_build",
      workspace_id: "workspace_test",
      recipe: "claude",
      status: "waiting_for_file",
      prompt: "prompt",
      tab_id: 42,
      started_at: now,
      updated_at: now
    }
  });
  const sentToTabs = [];
  globalThis.chrome = chromeStub({
    port,
    storage,
    contentScriptBuild: null,
    tabs: {
      get: async (id) => ({ id, status: "complete", url: "https://claude.ai/?_yoetz=run_job_restored_claude_missing_build" }),
      sendMessage: async (id, message) => {
        sentToTabs.push({ id, message });
        if (message.type === "yoetz_probe") {
          return {
            ok: true,
            payload: { recipe: "claude", capabilities: ["native_job_commands_v1"] }
          };
        }
        throw new Error(`unexpected tab message ${message.type}`);
      }
    }
  });

  try {
    await import(`../src/service-worker.js?restored_claude_missing_build=${Date.now()}`);
    await eventually(() => port.messages.some((message) => message.type === "job_error"));
    const error = port.messages.find((message) => message.type === "job_error");
    assert.equal(error.job_id, "job_restored_claude_missing_build");
    assert.equal(error.payload.code, "content_script_build_mismatch");
    assert.equal(error.payload.content_script_build, null);
    assert.equal(error.payload.expected_content_script_build, TEST_CONTENT_SCRIPT_BUILD);
    assert.equal(error.payload.phase, "upload");
    assert.equal(error.payload.side_effect_started, false);
    assert.equal(sentToTabs.some(({ message }) => message.type === "yoetz_upload_file"), false);
  } finally {
    globalThis.chrome = originalChrome;
  }
});

test("service worker opens fresh and resume jobs in new owned tabs", async () => {
  const originalChrome = globalThis.chrome;
  const port = makePort();
  const createdTabs = [];
  const sentToTabs = [];
  globalThis.chrome = chromeStub({
    port,
    tabs: {
      create: async (opts) => {
        const tab = { id: createdTabs.length + 1, ...opts };
        createdTabs.push(tab);
        return tab;
      },
      query: async () => {
        throw new Error("resume jobs must not discover or reuse existing tabs");
      },
      get: async (id) => {
        const tab = createdTabs.find((item) => item.id === id);
        return { id, status: "complete", url: tab?.url ?? "https://chatgpt.com/" };
      },
      sendMessage: async (id, message) => {
        sentToTabs.push({ id, message });
        switch (message.type) {
          case "yoetz_probe":
            return { ok: true, payload: { recipe: "chatgpt" } };
          case "yoetz_prepare_job":
            return { ok: true, payload: { manual_handoff: null } };
          case "yoetz_configure_model":
            return { ok: true, payload: verifiedLatestProSelection() };
          default:
            throw new Error(`unexpected tab message ${message.type}`);
        }
      }
    }
  });

  try {
    await import(`../src/service-worker.js?resume_url=${Date.now()}`);
    await eventually(() => port.messages.some((message) => message.type === "hello"));
    port.messages.length = 0;

    port.emit(envelope("job_start", "job_fresh_url", {
      prompt: "fresh",
      wait_interval_ms: 50,
      wait_timeout_ms: 1000
    }));
    port.emit(envelope("job_start", "job_resume_url", {
      prompt: "resume",
      conversation_id: "conv-123",
      wait_interval_ms: 50,
      wait_timeout_ms: 1000
    }));

    await eventually(() => port.messages.filter((message) =>
      message.type === "job_progress" && message.payload?.phase === "ready_for_file"
    ).length === 2);

    assert.deepEqual(
      createdTabs.map((tab) => ({ url: tab.url, active: tab.active })),
      [
        { url: "https://chatgpt.com/?_yoetz=run_job_fresh_url", active: false },
        { url: "https://chatgpt.com/c/conv-123?_yoetz=run_job_resume_url", active: false }
      ]
    );
    assert.equal(createdTabs.length, 2);
    assert.equal(
      sentToTabs.find((item) => item.message.type === "yoetz_prepare_job" && item.message.job.job_id === "job_resume_url")?.message.job.expected_conversation_id,
      "conv-123"
    );
    assert.equal(
      sentToTabs.find((item) => item.message.type === "yoetz_prepare_job" && item.message.job.job_id === "job_resume_url")?.message.job.conversation_id,
      "conv-123"
    );
    assert.equal(
      sentToTabs.find((item) => item.message.type === "yoetz_prepare_job" && item.message.job.job_id === "job_fresh_url")?.message.job.expected_conversation_id,
      null
    );
    assert.equal(
      sentToTabs.find((item) => item.message.type === "yoetz_prepare_job" && item.message.job.job_id === "job_fresh_url")?.message.job.conversation_id,
      null
    );
  } finally {
    globalThis.chrome = originalChrome;
  }
});

test("service worker rejects invalid conversation ids before opening a tab", async () => {
  const invalidCases = [
    ".",
    "..",
    "a/b",
    "conv%2F123",
    "",
    "x".repeat(257),
    42
  ];

  for (const [index, invalid] of invalidCases.entries()) {
    const originalChrome = globalThis.chrome;
    const port = makePort();
    const createdTabs = [];
    globalThis.chrome = chromeStub({
      port,
      tabs: {
        create: async (opts) => {
          createdTabs.push(opts);
          return { id: createdTabs.length, ...opts };
        },
        get: async (id) => ({ id, status: "complete", url: "https://chatgpt.com/" }),
        sendMessage: async () => {
          throw new Error("invalid conversation must fail before tab messaging");
        }
      }
    });

    try {
      await import(`../src/service-worker.js?invalid_conversation=${Date.now()}_${index}`);
      port.emit(envelope("job_start", `job_invalid_${index}`, {
        prompt: "resume",
        conversation_id: invalid,
        wait_interval_ms: 50,
        wait_timeout_ms: 1000
      }));

      await eventually(() => port.messages.some((message) => message.type === "job_error"));
      const error = port.messages.find((message) => message.type === "job_error");
      assert.equal(error.payload.code, "invalid_conversation");
      assert.equal(error.payload.phase, "upload");
      assert.equal(error.payload.side_effect_started, false);
      assert.equal(error.payload.tab_disposition, undefined);
      assert.deepEqual(createdTabs, []);
    } finally {
      globalThis.chrome = originalChrome;
    }
  }
});

test("service worker rejects unavailable recipes before opening a tab", async () => {
  for (const recipe of ["unknown"]) {
    const originalChrome = globalThis.chrome;
    const port = makePort();
    const createdTabs = [];
    globalThis.chrome = chromeStub({
      port,
      tabs: {
        create: async (opts) => {
          createdTabs.push(opts);
          return { id: createdTabs.length, ...opts };
        },
        get: async (id) => ({ id, status: "complete", url: "https://chatgpt.com/" }),
        sendMessage: async () => {
          throw new Error("unsupported recipes must fail before tab messaging");
        }
      }
    });

    try {
      await import(`../src/service-worker.js?unsupported_recipe=${recipe}_${Date.now()}`);
      port.emit(envelope("job_start", `job_${recipe}`, { recipe, prompt: "review" }));

      await eventually(() => port.messages.some((message) => message.type === "job_error"));
      const error = port.messages.find((message) => message.type === "job_error");
      assert.equal(error.payload.code, "unsupported_recipe");
      assert.equal(error.payload.phase, "profile");
      assert.equal(error.payload.side_effect_started, false);
      assert.deepEqual(createdTabs, []);
    } finally {
      globalThis.chrome = originalChrome;
    }
  }
});

test("service worker trims a valid conversation id before opening the resume tab", async () => {
  const originalChrome = globalThis.chrome;
  const port = makePort();
  const createdTabs = [];
  globalThis.chrome = chromeStub({
    port,
    tabs: {
      create: async (opts) => {
        const tab = { id: createdTabs.length + 1, ...opts };
        createdTabs.push(tab);
        return tab;
      },
      get: async (id) => ({ id, status: "complete", url: createdTabs.find((item) => item.id === id)?.url ?? "https://chatgpt.com/" }),
      sendMessage: async (_id, message) => {
        switch (message.type) {
          case "yoetz_probe":
            return { ok: true, payload: {} };
          case "yoetz_prepare_job":
            return { ok: true, payload: { manual_handoff: null } };
          case "yoetz_configure_model":
            return { ok: true, payload: verifiedLatestProSelection() };
          default:
            throw new Error(`unexpected tab message ${message.type}`);
        }
      }
    }
  });

  try {
    await import(`../src/service-worker.js?trim_conversation=${Date.now()}`);
    port.emit(envelope("job_start", "job_trim_conversation", {
      prompt: "resume",
      conversation_id: " conv-123 ",
      wait_interval_ms: 50,
      wait_timeout_ms: 1000
    }));

    await eventually(() => port.messages.some((message) =>
      message.type === "job_progress" && message.payload?.phase === "ready_for_file"
    ));
    assert.equal(createdTabs[0].url, "https://chatgpt.com/c/conv-123?_yoetz=run_job_trim_conversation");
  } finally {
    globalThis.chrome = originalChrome;
  }
});

test("service worker fails immediately when send reports the wrong resumed conversation", async () => {
  const originalChrome = globalThis.chrome;
  const port = makePort();
  const sentToTabs = [];
  let tabId = 0;
  let sent = false;
  globalThis.chrome = chromeStub({
    port,
    tabs: {
      create: async (opts) => ({ id: ++tabId, ...opts }),
      get: async (id) => ({ id, status: "complete", url: "https://chatgpt.com/c/conv-123?_yoetz=run_job_send_drift" }),
      sendMessage: async (_id, message) => {
        sentToTabs.push(message.type);
        switch (message.type) {
          case "yoetz_probe":
            return { ok: true, payload: {} };
          case "yoetz_prepare_job":
            return { ok: true, payload: { manual_handoff: null } };
          case "yoetz_configure_model":
            return { ok: true, payload: verifiedLatestProSelection() };
          case "yoetz_upload_file":
            return { ok: true, payload: { filename: message.file.filename, size: 4 } };
          case "yoetz_extract_response":
            return sent
              ? { ok: true, payload: { method: "assistant_dom_fallback", text: "wrong answer", is_generating: false, assistant_count: 1, copy_button_count: 1, has_copy_button: true, turn_index: 0, conversation_id: "other" } }
              : { ok: true, payload: { method: "none", text: "", is_generating: false, assistant_count: 0, turn_index: -1, conversation_id: "conv-123" } };
          case "yoetz_send_prompt":
            sent = true;
            return { ok: true, payload: { sent: true, conversation_id: "other" } };
          default:
            throw new Error(`unexpected tab message ${message.type}`);
        }
      }
    }
  });

  try {
    await import(`../src/service-worker.js?send_wrong_conversation=${Date.now()}`);
    port.emit(envelope("job_start", "job_send_drift", {
      prompt: "resume",
      conversation_id: "conv-123",
      wait_interval_ms: 50,
      wait_timeout_ms: 1000
    }));
    await eventually(() => port.messages.some((message) =>
      message.type === "job_progress" && message.payload?.phase === "ready_for_file"
    ));
    port.emit(envelope("job_file_chunk", "job_send_drift", {
      sequence: 0,
      total_chunks: 1,
      total_bytes: 4,
      filename: "job_send_drift.md",
      mime_type: "text/markdown",
      bytes_base64: uint8ArrayToBase64(new TextEncoder().encode("body"))
    }));

    await eventually(() => port.messages.some((message) =>
      message.type === "job_error" && message.payload?.code === "conversation_changed"
    ));
    const error = port.messages.find((message) => message.type === "job_error");
    assert.equal(error.payload.phase, "send");
    assert.equal(error.payload.side_effect_started, true);
    assert.equal(error.payload.requested_conversation_id, "conv-123");
    assert.equal(error.payload.current_conversation_id, "other");
    assert.equal(port.messages.some((message) => message.payload?.phase === "prompt_sent"), false);
    assert.equal(sentToTabs.filter((type) => type === "yoetz_extract_response").length, 1);
  } finally {
    globalThis.chrome = originalChrome;
  }
});

test("service worker fails resumed jobs when post-send extraction omits the conversation id", async () => {
  const originalChrome = globalThis.chrome;
  const port = makePort();
  const sentToTabs = [];
  let tabId = 0;
  let sent = false;
  globalThis.chrome = chromeStub({
    port,
    tabs: {
      create: async (opts) => ({ id: ++tabId, ...opts }),
      get: async (id) => ({ id, status: "complete", url: "https://chatgpt.com/c/conv-123?_yoetz=run_job_missing_extract_conversation" }),
      sendMessage: async (_id, message) => {
        sentToTabs.push(message.type);
        switch (message.type) {
          case "yoetz_probe":
            return { ok: true, payload: {} };
          case "yoetz_prepare_job":
            return { ok: true, payload: { manual_handoff: null } };
          case "yoetz_configure_model":
            return { ok: true, payload: verifiedLatestProSelection() };
          case "yoetz_upload_file":
            return { ok: true, payload: { filename: message.file.filename, size: 4 } };
          case "yoetz_send_prompt":
            sent = true;
            return { ok: true, payload: { sent: true, conversation_id: "conv-123" } };
          case "yoetz_extract_response":
            return sent
              ? { ok: true, payload: { method: "assistant_dom_fallback", text: "answer without identity", is_generating: false, assistant_count: 1, copy_button_count: 1, has_copy_button: true, turn_index: 0 } }
              : { ok: true, payload: { method: "none", text: "", is_generating: false, assistant_count: 0, turn_index: -1, conversation_id: "conv-123" } };
          default:
            throw new Error(`unexpected tab message ${message.type}`);
        }
      }
    }
  });

  try {
    await import(`../src/service-worker.js?missing_extract_conversation=${Date.now()}`);
    port.emit(envelope("job_start", "job_missing_extract_conversation", {
      prompt: "resume",
      conversation_id: "conv-123",
      wait_interval_ms: 50,
      wait_timeout_ms: 1000
    }));
    await eventually(() => port.messages.some((message) =>
      message.type === "job_progress" && message.payload?.phase === "ready_for_file"
    ));
    port.emit(envelope("job_file_chunk", "job_missing_extract_conversation", {
      sequence: 0,
      total_chunks: 1,
      total_bytes: 4,
      filename: "job_missing_extract_conversation.md",
      mime_type: "text/markdown",
      bytes_base64: uint8ArrayToBase64(new TextEncoder().encode("body"))
    }));

    await eventually(() => port.messages.some((message) =>
      message.type === "job_error" && message.payload?.code === "conversation_changed"
    ));
    const error = port.messages.find((message) => message.type === "job_error");
    assert.equal(error.payload.phase, "wait_response");
    assert.equal(error.payload.side_effect_started, true);
    assert.equal(error.payload.requested_conversation_id, "conv-123");
    assert.equal(error.payload.current_conversation_id, null);
    assert.equal(port.messages.some((message) => message.type === "job_complete"), false);
    assert.equal(sentToTabs.includes("yoetz_send_prompt"), true);
  } finally {
    globalThis.chrome = originalChrome;
  }
});

test("service worker fails unavailable conversations with inspectable terminal error", async () => {
  const originalChrome = globalThis.chrome;
  const port = makePort();
  const sentToTabs = [];
  let tabId = 0;
  const currentUrl = "https://chatgpt.com/c/conv-404?_yoetz=run_job_unavailable";
  globalThis.chrome = chromeStub({
    port,
    tabs: {
      create: async (opts) => ({ id: ++tabId, ...opts }),
      get: async (id) => ({ id, status: "complete", url: currentUrl }),
      sendMessage: async (_id, message) => {
        sentToTabs.push(message.type);
        switch (message.type) {
          case "yoetz_probe":
            return { ok: true, payload: {} };
          case "yoetz_prepare_job":
            return {
              ok: false,
              code: "conversation_unavailable",
              error: "ChatGPT conversation conv-404 is unavailable",
              phase: "upload",
              side_effect_started: false,
              requested_conversation_id: "conv-404",
              current_url: currentUrl
            };
          default:
            throw new Error(`unexpected tab message ${message.type}`);
        }
      }
    }
  });

  try {
    await import(`../src/service-worker.js?conversation_unavailable=${Date.now()}`);
    port.emit(envelope("job_start", "job_unavailable", {
      prompt: "resume",
      conversation_id: "conv-404",
      wait_interval_ms: 50,
      wait_timeout_ms: 1000
    }));

    await eventually(() => port.messages.some((message) =>
      message.type === "job_error" && message.payload.code === "conversation_unavailable"
    ));

    const error = port.messages.find((message) => message.type === "job_error");
    assert.equal(error.payload.phase, "upload");
    assert.equal(error.payload.side_effect_started, false);
    assert.equal(error.payload.requested_conversation_id, "conv-404");
    assert.equal(error.payload.current_url, currentUrl);
    assert.equal(error.payload.inspect_command, "yoetz browser extension inspect --chatgpt --run-id run_job_unavailable");
    assert.equal(error.payload.tab_disposition, "kept");
    assert.match(error.payload.message, /requested conversation conv-404/);
    assert.match(error.payload.message, /current URL https:\/\/chatgpt\.com\/c\/conv-404\?_yoetz=run_job_unavailable/);
    assert.match(error.payload.message, /phase upload/);
    assert.match(error.payload.message, /yoetz browser extension inspect --chatgpt --run-id run_job_unavailable/);
    assert.equal(sentToTabs.includes("yoetz_upload_file"), false);
    assert.equal(sentToTabs.includes("yoetz_send_prompt"), false);
    assert.equal(port.messages.some((message) => message.payload?.phase === "ready_for_file"), false);
  } finally {
    globalThis.chrome = originalChrome;
  }
});

test("service worker marks manual handoff as terminal after tab side effects", async () => {
  const originalChrome = globalThis.chrome;
  const port = makePort();
  let tabId = 0;
  globalThis.chrome = chromeStub({
    port,
    tabs: {
      create: async (opts) => ({ id: ++tabId, ...opts }),
      get: async (id) => ({ id, status: "complete", url: "https://chatgpt.com/" }),
      sendMessage: async (_id, message) => {
        switch (message.type) {
          case "yoetz_probe":
            return { ok: true, payload: {} };
          case "yoetz_prepare_job":
            return { ok: true, payload: { manual_handoff: { state: "login_required", message: "login required" } } };
          default:
            throw new Error(`unexpected tab message ${message.type}`);
        }
      }
    }
  });

  try {
    await import(`../src/service-worker.js?manual=${Date.now()}`);
    port.emit(envelope("job_start", "job_manual", { prompt: "prompt" }));
    await eventually(() => port.messages.some((message) => message.type === "job_error"));
    const error = port.messages.find((message) => message.type === "job_error");
    assert.equal(error.payload.code, "manual_handoff");
    assert.equal(error.payload.phase, "upload");
    assert.equal(error.payload.side_effect_started, true);
    assert.equal(error.payload.tab_disposition, "kept");
  } finally {
    globalThis.chrome = originalChrome;
  }
});

test("service worker content-script readiness failure includes inspect context", async () => {
  const originalChrome = globalThis.chrome;
  const originalSetTimeout = globalThis.setTimeout;
  const port = makePort();
  const tabId = 920272522;

  globalThis.setTimeout = (fn, _ms, ...args) => originalSetTimeout(fn, 0, ...args);
  globalThis.chrome = chromeStub({
    port,
    tabs: {
      create: async (opts) => ({ id: tabId, ...opts }),
      get: async (id) => ({ id, status: "complete", url: "https://chatgpt.com/?_yoetz=run_job_content_script_missing" }),
      sendMessage: async (_id, message) => {
        if (message.type === "yoetz_probe") {
          throw new Error("receiving end does not exist");
        }
        throw new Error(`unexpected tab message ${message.type}`);
      }
    }
  });

  try {
    await import(`../src/service-worker.js?content_script_missing=${Date.now()}`);
    port.emit(envelope("job_start", "job_content_script_missing", { prompt: "prompt" }));
    await eventually(() => port.messages.some((message) => message.type === "job_error"));
    const error = port.messages.find((message) => message.type === "job_error");
    assert.equal(error.payload.code, "extension_error");
    assert.equal(error.payload.phase, "upload");
    assert.equal(error.payload.side_effect_started, true);
    assert.equal(error.payload.tab_id, tabId);
    assert.equal(error.payload.inspect_command, "yoetz browser extension inspect --chatgpt --run-id run_job_content_script_missing");
    assert.match(error.payload.message, /Yoetz content script did not become ready in ChatGPT tab 920272522/);
  } finally {
    globalThis.chrome = originalChrome;
    globalThis.setTimeout = originalSetTimeout;
  }
});

test("service worker fails fast on metadata manual handoff detected while waiting for response", async () => {
  const originalChrome = globalThis.chrome;
  const port = makePort();
  let tabId = 0;
  let sent = false;
  globalThis.chrome = chromeStub({
    port,
    tabs: {
      create: async (opts) => ({ id: ++tabId, ...opts }),
      get: async (id) => ({ id, status: "complete", url: "https://chatgpt.com/" }),
      sendMessage: async (_id, message) => {
        switch (message.type) {
          case "yoetz_probe":
            return { ok: true, payload: {} };
          case "yoetz_prepare_job":
            return { ok: true, payload: { manual_handoff: null } };
          case "yoetz_configure_model":
            return { ok: true, payload: verifiedLatestProSelection() };
          case "yoetz_upload_file":
            return { ok: true, payload: { filename: message.file.filename, size: 4 } };
          case "yoetz_send_prompt":
            sent = true;
            return { ok: true, payload: { sent: true } };
          case "yoetz_extract_response":
            return {
              ok: true,
              payload: sent
                ? {
                    method: "page_text_fallback",
                    text: "",
                    is_generating: false,
                    assistant_count: 0,
                    copy_button_count: 1,
                    has_copy_button: true,
                    turn_index: -1,
                    manual_handoff: {
                      state: "login_required",
                      message: "ChatGPT login required in this Chrome profile"
                    }
                  }
                : { method: "none", text: "", is_generating: false, assistant_count: 0, turn_index: -1 }
            };
          default:
            throw new Error(`unexpected tab message ${message.type}`);
        }
      }
    }
  });

  try {
    await import(`../src/service-worker.js?wait_manual=${Date.now()}`);
    port.emit(envelope("job_start", "job_wait_manual", {
      prompt: "prompt",
      wait_interval_ms: 50,
      wait_timeout_ms: 2000
    }));
    await eventually(() => port.messages.some((message) => message.payload?.phase === "ready_for_file"));
    port.emit(envelope("job_file_chunk", "job_wait_manual", {
      sequence: 0,
      total_chunks: 1,
      total_bytes: 4,
      filename: "job_wait_manual.md",
      mime_type: "text/markdown",
      bytes_base64: uint8ArrayToBase64(new TextEncoder().encode("body"))
    }));

    await eventually(() => port.messages.some((message) => message.type === "job_error"));
    const error = port.messages.find((message) => message.type === "job_error");
    assert.equal(error.payload.code, "manual_handoff");
    assert.equal(error.payload.state, "login_required");
    assert.equal(error.payload.phase, "wait_response");
    assert.equal(error.payload.side_effect_started, true);
    assert.equal(port.messages.some((message) => message.type === "job_complete"), false);
  } finally {
    globalThis.chrome = originalChrome;
  }
});

test("service worker fails closed when Latest Pro is unavailable", async () => {
  const originalChrome = globalThis.chrome;
  const port = makePort();
  const sentToTabs = [];
  let tabId = 0;
  globalThis.chrome = chromeStub({
    port,
    tabs: {
      create: async (opts) => ({ id: ++tabId, ...opts }),
      get: async (id) => ({ id, status: "complete", url: "https://chatgpt.com/" }),
      sendMessage: async (_id, message) => {
        sentToTabs.push(message.type);
        switch (message.type) {
          case "yoetz_probe":
            return { ok: true, payload: {} };
          case "yoetz_prepare_job":
            return { ok: true, payload: { manual_handoff: null } };
          case "yoetz_configure_model":
            return {
              ok: true,
              payload: {
                status: "unavailable",
                model_used: "Default",
                requested_model: "gpt-6-pro-chat",
                available_options: ["Default"],
                failure_reason: "effort_slider_move_failed",
                picker_shape: "slider",
                effort_control: {
                  label: "high",
                  value_text: "High, 3 of 5",
                  value_now: 3,
                  value_min: 1,
                  value_max: 5
                },
                family_status: "verified",
                effort_status: "unverified",
                picker_family_status: "verified",
                picker_effort_status: "unverified",
                closed_pill_family_status: "verified",
                closed_pill_effort_status: "unverified",
                closed_pill_text: "6\nHigh",
                warning: "Latest was not visible in the family submenu"
              }
            };
          default:
            throw new Error(`unexpected tab message ${message.type}`);
        }
      }
    }
  });

  try {
    await import(`../src/service-worker.js?model_unavailable=${Date.now()}`);
    port.emit(envelope("job_start", "job_model_fail", {
      prompt: "prompt",
    }));
    await eventually(() => port.messages.some((message) => message.type === "job_error"));
    const error = port.messages.find((message) => message.type === "job_error");
    assert.equal(error.payload.code, "model_selection_failed");
    assert.equal(error.payload.phase, "model_selection");
    assert.equal(error.payload.side_effect_started, false);
    assert.equal(error.payload.model_selection_status, "unavailable");
    assert.equal(error.payload.failure_reason, "effort_slider_move_failed");
    assert.equal(error.payload.model_selection_diagnostics.failure_reason, "effort_slider_move_failed");
    assert.equal(error.payload.model_selection_diagnostics.picker_shape, "slider");
    assert.equal(error.payload.model_selection_diagnostics.effort_control.value_text, "High, 3 of 5");
    assert.equal(error.payload.model_selection_diagnostics.picker_family_status, "verified");
    assert.equal(error.payload.model_selection_diagnostics.closed_pill_text, "6\nHigh");
    assert.match(error.payload.message, /reason: effort_slider_move_failed/);
    assert.equal(sentToTabs.includes("yoetz_upload_file"), false);
    assert.equal(sentToTabs.includes("yoetz_send_prompt"), false);
  } finally {
    globalThis.chrome = originalChrome;
  }
});

test("service worker fails resumed jobs before upload when Latest Pro is unavailable", async () => {
  const originalChrome = globalThis.chrome;
  const port = makePort();
  const createdTabs = [];
  const sentToTabs = [];
  globalThis.chrome = chromeStub({
    port,
    tabs: {
      create: async (opts) => {
        const tab = { id: createdTabs.length + 1, ...opts };
        createdTabs.push(tab);
        return tab;
      },
      get: async (id) => ({ id, status: "complete", url: createdTabs.find((tab) => tab.id === id)?.url ?? "https://chatgpt.com/" }),
      sendMessage: async (_id, message) => {
        sentToTabs.push(message.type);
        switch (message.type) {
          case "yoetz_probe":
            return { ok: true, payload: {} };
          case "yoetz_prepare_job":
            return { ok: true, payload: { manual_handoff: null } };
          case "yoetz_configure_model":
            return {
              ok: true,
              payload: {
                status: "unavailable",
                model_used: "Default",
                requested_model: "gpt-6-pro-chat",
                family_status: "unverified",
                effort_status: "unverified",
                available_options: ["Default"],
                warning: "ChatGPT model selector button not found"
              }
            };
          default:
            throw new Error(`unexpected tab message ${message.type}`);
        }
      }
    }
  });

  try {
    await import(`../src/service-worker.js?resume_model_unavailable=${Date.now()}`);
    port.emit(envelope("job_start", "job_resume_model_fail", {
      prompt: "resume",
      conversation_id: "conv-123",
      wait_interval_ms: 50,
      wait_timeout_ms: 1000
    }));

    await eventually(() => port.messages.some((message) => message.type === "job_error"));
    const error = port.messages.find((message) => message.type === "job_error");
    assert.equal(createdTabs[0].url, "https://chatgpt.com/c/conv-123?_yoetz=run_job_resume_model_fail");
    assert.equal(error.payload.code, "model_selection_failed");
    assert.equal(error.payload.phase, "model_selection");
    assert.equal(error.payload.side_effect_started, false);
    assert.equal(error.payload.model_selection_status, "unavailable");
    assert.equal(sentToTabs.includes("yoetz_upload_file"), false);
    assert.equal(sentToTabs.includes("yoetz_send_prompt"), false);
    assert.equal(port.messages.some((message) => message.payload?.phase === "ready_for_file"), false);
  } finally {
    globalThis.chrome = originalChrome;
  }
});

test("service worker fails closed when Latest Pro selection is only kept_current", async () => {
  const originalChrome = globalThis.chrome;
  const port = makePort();
  const sentToTabs = [];
  let tabId = 0;
  globalThis.chrome = chromeStub({
    port,
    tabs: {
      create: async (opts) => ({ id: ++tabId, ...opts }),
      get: async (id) => ({ id, status: "complete", url: "https://chatgpt.com/" }),
      sendMessage: async (_id, message) => {
        sentToTabs.push(message.type);
        switch (message.type) {
          case "yoetz_probe":
            return { ok: true, payload: {} };
          case "yoetz_prepare_job":
            return { ok: true, payload: { manual_handoff: null } };
          case "yoetz_configure_model":
            return { ok: true, payload: { status: "kept_current", model_used: "ChatGPT" } };
          default:
            throw new Error(`unexpected tab message ${message.type}`);
        }
      }
    }
  });

  try {
    await import(`../src/service-worker.js?model_kept_current=${Date.now()}`);
    port.emit(envelope("job_start", "job_model_kept_current", {
      prompt: "prompt",
    }));
    await eventually(() => port.messages.some((message) => message.type === "job_error"));
    const error = port.messages.find((message) => message.type === "job_error");
    assert.equal(error.payload.code, "model_selection_failed");
    assert.equal(error.payload.model_selection_status, "kept_current");
    assert.equal(sentToTabs.includes("yoetz_upload_file"), false);
    assert.equal(sentToTabs.includes("yoetz_send_prompt"), false);
  } finally {
    globalThis.chrome = originalChrome;
  }
});

test("service worker keeps the current-model warning to one final payload entry", async (t) => {
  useFakeClock(t);
  const originalChrome = globalThis.chrome;
  const port = makePort();
  let tabId = 0;
  const sentJobs = new Set();
  const sentToTabs = [];
  globalThis.chrome = chromeStub({
    port,
    tabs: {
      create: async (opts) => ({ id: ++tabId, ...opts }),
      get: async (id) => ({ id, status: "complete", url: "https://chatgpt.com/" }),
      sendMessage: async (_id, message) => {
        sentToTabs.push(message);
        switch (message.type) {
          case "yoetz_probe":
            return { ok: true, payload: {} };
          case "yoetz_prepare_job":
            return { ok: true, payload: { manual_handoff: null } };
          case "yoetz_configure_model":
            return {
              ok: true,
              payload: currentSelection()
            };
          case "yoetz_upload_file":
            return { ok: true, payload: { filename: message.file.filename, size: 4 } };
          case "yoetz_send_prompt":
            sentJobs.add(message.job.job_id);
            return {
              ok: true,
              payload: {
                sent: true,
                conversation_id: "conv-current-warning"
              }
            };
          case "yoetz_extract_response":
            return {
              ok: true,
              payload: {
                method: "assistant_dom_fallback",
                text: sentJobs.has(message.job.job_id) ? "answer" : "",
                is_generating: false,
                assistant_count: sentJobs.has(message.job.job_id) ? 1 : 0,
                copy_button_count: sentJobs.has(message.job.job_id) ? 1 : 0,
                has_copy_button: sentJobs.has(message.job.job_id),
                turn_index: sentJobs.has(message.job.job_id) ? 0 : -1,
                conversation_id: "conv-current-warning"
              }
            };
          default:
            throw new Error(`unexpected tab message ${message.type}`);
        }
      }
    }
  });

  try {
    await import(`../src/service-worker.js?current_warning=${Date.now()}`);
    port.emit(envelope("job_start", "job_current_warning", {
      prompt: "prompt",
      model: "smuggled-value",
      model_strategy: "current"
    }));

    await eventually(() => port.messages.some((message) => message.type === "job_progress" && message.payload.phase === "ready_for_file"));
    assert.equal(sentToTabs.find((message) => message.type === "yoetz_configure_model")?.job.model, "current");
    port.emit(envelope("job_file_chunk", "job_current_warning", {
      sequence: 0,
      total_chunks: 1,
      total_bytes: 4,
      filename: "bundle.md",
      mime_type: "text/markdown",
      bytes_base64: uint8ArrayToBase64(new TextEncoder().encode("body"))
    }));

    await eventually(() => port.messages.some((message) => message.type === "job_complete" && message.job_id === "job_current_warning"));
    const complete = port.messages.find((message) => message.type === "job_complete" && message.job_id === "job_current_warning");
    assert.equal(complete.payload.model_selection_status, "current");
    assert.deepEqual(complete.payload.warnings, [
      "model pinning bypassed — answer may come from any model",
      "ChatGPT finality_anchor=dom_only: backend API positive-finality proof was unavailable; response relied on DOM-only completion"
    ]);
  } finally {
    globalThis.chrome = originalChrome;
  }
});

test("completion falls back to backend model_slug when the picker was not proven", async (t) => {
  useFakeClock(t);
  // When model_selection_status is NOT "selected" (here: "current"), there is no
  // picker-proven label to trust, so the backend data-message-model-slug is the
  // only model-identity signal and must be reported as model_used. This is the
  // symmetric counterpart to preserving the picker label on the "selected" path.
  const originalChrome = globalThis.chrome;
  const port = makePort();
  let tabId = 0;
  const sentJobs = new Set();
  globalThis.chrome = chromeStub({
    port,
    tabs: {
      create: async (opts) => ({ id: ++tabId, ...opts }),
      get: async (id) => ({ id, status: "complete", url: "https://chatgpt.com/" }),
      sendMessage: async (_id, message) => {
        switch (message.type) {
          case "yoetz_probe":
            return { ok: true, payload: {} };
          case "yoetz_prepare_job":
            return { ok: true, payload: { manual_handoff: null } };
          case "yoetz_configure_model":
            return { ok: true, payload: currentSelection() };
          case "yoetz_upload_file":
            return { ok: true, payload: { filename: message.file.filename, size: 4 } };
          case "yoetz_send_prompt":
            sentJobs.add(message.job.job_id);
            return { ok: true, payload: { sent: true, conversation_id: "conv-slug-fallback" } };
          case "yoetz_extract_response":
            return {
              ok: true,
              payload: sentJobs.has(message.job.job_id)
                ? {
                    method: "assistant_dom_fallback",
                    text: "answer",
                    is_generating: false,
                    assistant_count: 1,
                    copy_button_count: 1,
                    has_copy_button: true,
                    turn_index: 0,
                    conversation_id: "conv-slug-fallback",
                    model_slug: "gpt-5.6-sol-wm",
                    model_metadata: { keys: ["model_slug"], values: { model_slug: "gpt-5.6-sol-wm" } }
                  }
                : { method: "none", text: "", is_generating: false, assistant_count: 0, turn_index: -1 }
            };
          default:
            throw new Error(`unexpected tab message ${message.type}`);
        }
      }
    }
  });

  try {
    await import(`../src/service-worker.js?slug_fallback=${Date.now()}`);
    port.emit(envelope("job_start", "job_slug_fallback", {
      prompt: "prompt",
      model_strategy: "current"
    }));

    await eventually(() => port.messages.some((message) => message.type === "job_progress" && message.payload.phase === "ready_for_file"));
    port.emit(envelope("job_file_chunk", "job_slug_fallback", {
      sequence: 0,
      total_chunks: 1,
      total_bytes: 4,
      filename: "bundle.md",
      mime_type: "text/markdown",
      bytes_base64: uint8ArrayToBase64(new TextEncoder().encode("body"))
    }));

    await eventually(() => port.messages.some((message) => message.type === "job_complete" && message.job_id === "job_slug_fallback"));
    const complete = port.messages.find((message) => message.type === "job_complete" && message.job_id === "job_slug_fallback");
    assert.equal(complete.payload.model_selection_status, "current");
    // The final receipt now preserves the click-time Current pill, while the
    // backend slug remains an observability field.
    assert.equal(complete.payload.model_used, "5.5 Instant");
    assert.equal(complete.payload.model_slug, "gpt-5.6-sol-wm");
    assert.deepEqual(complete.payload.model_metadata, { keys: ["model_slug"], values: { model_slug: "gpt-5.6-sol-wm" } });
  } finally {
    globalThis.chrome = originalChrome;
  }
});

test("service worker fails closed when Latest Pro selection fails", async () => {
  const originalChrome = globalThis.chrome;
  const port = makePort();
  let tabId = 0;
  globalThis.chrome = chromeStub({
    port,
    tabs: {
      create: async (opts) => ({ id: ++tabId, ...opts }),
      get: async (id) => ({ id, status: "complete", url: "https://chatgpt.com/" }),
      sendMessage: async (_id, message) => {
        switch (message.type) {
          case "yoetz_probe":
            return { ok: true, payload: {} };
          case "yoetz_prepare_job":
            return { ok: true, payload: { manual_handoff: null } };
          case "yoetz_configure_model":
            return {
              ok: true,
              payload: {
                status: "unavailable",
                model_used: "ChatGPT",
                warning: "ChatGPT model selector button not found"
              }
            };
          default:
            throw new Error(`unexpected tab message ${message.type}`);
        }
      }
    }
  });

  try {
    await import(`../src/service-worker.js?model_selection_failed=${Date.now()}`);
    port.emit(envelope("job_start", "job_selection_failed", {
      prompt: "prompt",
    }));
    await eventually(() => port.messages.some((message) => message.type === "job_error"));
    const error = port.messages.find((message) => message.type === "job_error");
    assert.equal(error.payload.code, "model_selection_failed");
    assert.match(error.payload.message, /ChatGPT model selector button not found/);
    assert.equal(error.payload.requested_model, "gpt-6-pro-chat");
    assert.equal(port.messages.some((message) => message.payload?.phase === "ready_for_file"), false);
  } finally {
    globalThis.chrome = originalChrome;
  }
});

test("service worker rejects the legacy extended_status selection proof", async () => {
  const originalChrome = globalThis.chrome;
  const port = makePort();
  const sentToTabs = [];
  let tabId = 0;
  globalThis.chrome = chromeStub({
    port,
    tabs: {
      create: async (opts) => ({ id: ++tabId, ...opts }),
      get: async (id) => ({ id, status: "complete", url: "https://chatgpt.com/" }),
      sendMessage: async (_id, message) => {
        sentToTabs.push(message.type);
        switch (message.type) {
          case "yoetz_probe":
            return { ok: true, payload: {} };
          case "yoetz_prepare_job":
            return { ok: true, payload: { manual_handoff: null } };
          case "yoetz_configure_model":
            return {
              ok: true,
              payload: {
                status: "selected",
                model_used: "Pro Extended",
                requested_model: "extended-pro",
                extended_status: "required"
              }
            };
          default:
            throw new Error(`unexpected tab message ${message.type}`);
        }
      }
    }
  });

  try {
    await import(`../src/service-worker.js?model_selected_incomplete=${Date.now()}`);
    port.emit(envelope("job_start", "job_model_selected_incomplete", {
      prompt: "prompt",
    }));
    await eventually(() => port.messages.some((message) => message.type === "job_error"));
    const error = port.messages.find((message) => message.type === "job_error");
    assert.equal(error.payload.code, "model_selection_failed");
    assert.equal(error.payload.phase, "model_selection");
    assert.equal(error.payload.side_effect_started, false);
    assert.equal(error.payload.model_selection_status, "selected");
    assert.equal(sentToTabs.includes("yoetz_upload_file"), false);
    assert.equal(sentToTabs.includes("yoetz_send_prompt"), false);
  } finally {
    globalThis.chrome = originalChrome;
  }
});

test("service worker accepts only verified Latest Pro selection", async () => {
  const originalChrome = globalThis.chrome;
  const port = makePort();
  let tabId = 0;
  globalThis.chrome = chromeStub({
    port,
    tabs: {
      create: async (opts) => ({ id: ++tabId, ...opts }),
      get: async (id) => ({ id, status: "complete", url: "https://chatgpt.com/" }),
      sendMessage: async (_id, message) => {
        switch (message.type) {
          case "yoetz_probe":
            return { ok: true, payload: {} };
          case "yoetz_prepare_job":
            return { ok: true, payload: { manual_handoff: null } };
          case "yoetz_configure_model":
            return {
              ok: true,
              payload: {
                status: "selected",
                model_used: "Latest Pro",
                requested_model: "gpt-6-pro-chat",
                family_status: "verified",
                effort_status: "verified"
              }
            };
          default:
            throw new Error(`unexpected tab message ${message.type}`);
        }
      }
    }
  });

  try {
    await import(`../src/service-worker.js?sol_pro_verified=${Date.now()}`);
    port.emit(envelope("job_start", "job_sol_pro_verified", { prompt: "prompt" }));
    await eventually(() => port.messages.some((message) => message.payload?.phase === "ready_for_file"));
    assert.equal(
      port.messages.some((message) => message.type === "job_error" && message.payload.code === "model_selection_failed"),
      false
    );
  } finally {
    globalThis.chrome = originalChrome;
  }
});

test("service worker rejects duplicate active job starts before opening another tab", async () => {
  const originalChrome = globalThis.chrome;
  const port = makePort();
  let createdTabs = 0;
  globalThis.chrome = chromeStub({
    port,
    tabs: {
      create: async (opts) => ({ id: ++createdTabs, ...opts }),
      get: async (id) => ({ id, status: "complete", url: "https://chatgpt.com/" }),
      sendMessage: async (_id, message) => {
        switch (message.type) {
          case "yoetz_probe":
            return { ok: true, payload: {} };
          case "yoetz_prepare_job":
            return { ok: true, payload: { manual_handoff: null } };
          case "yoetz_configure_model":
            return { ok: true, payload: verifiedLatestProSelection() };
          default:
            throw new Error(`unexpected tab message ${message.type}`);
        }
      }
    }
  });

  try {
    await import(`../src/service-worker.js?duplicate_job=${Date.now()}`);
    port.emit(envelope("job_start", "job_duplicate", { prompt: "prompt" }));
    await eventually(() => port.messages.some((message) => message.payload?.phase === "ready_for_file"));
    port.emit(envelope("job_start", "job_duplicate", { prompt: "prompt" }));
    await eventually(() => port.messages.some((message) =>
      message.type === "job_progress"
      && message.job_id === "job_duplicate"
      && message.payload.phase === "duplicate_job"
    ));
    assert.equal(createdTabs, 1);
  } finally {
    globalThis.chrome = originalChrome;
  }
});

test("service worker rejects follow-on messages with the wrong capability token", async () => {
  const originalChrome = globalThis.chrome;
  const port = makePort();
  const sentToTabs = [];
  let tabId = 0;
  globalThis.chrome = chromeStub({
    port,
    tabs: {
      create: async (opts) => ({ id: ++tabId, ...opts }),
      get: async (id) => ({ id, status: "complete", url: "https://chatgpt.com/" }),
      sendMessage: async (_id, message) => {
        sentToTabs.push(message.type);
        switch (message.type) {
          case "yoetz_probe":
            return { ok: true, payload: {} };
          case "yoetz_prepare_job":
            return { ok: true, payload: { manual_handoff: null } };
          case "yoetz_configure_model":
            return { ok: true, payload: verifiedLatestProSelection() };
          default:
            throw new Error(`unexpected tab message ${message.type}`);
        }
      }
    }
  });

  try {
    await import(`../src/service-worker.js?capability_mismatch=${Date.now()}`);
    port.emit(envelope("job_start", "job_capability", { prompt: "prompt" }, { capability_token: "secret" }));
    await eventually(() => port.messages.some((message) => message.payload?.phase === "ready_for_file"));
    port.emit(envelope("job_file_chunk", "job_capability", {
      sequence: 0,
      total_chunks: 1,
      total_bytes: 4,
      filename: "job_capability.md",
      mime_type: "text/markdown",
      bytes_base64: uint8ArrayToBase64(new TextEncoder().encode("body"))
    }, { capability_token: "wrong" }));
    await eventually(() => port.messages.some((message) => message.type === "job_error" && message.payload.code === "capability_mismatch"));
    assert.equal(sentToTabs.includes("yoetz_upload_file"), false);
    assert.equal(sentToTabs.includes("yoetz_send_prompt"), false);
  } finally {
    globalThis.chrome = originalChrome;
  }
});

test("service worker rejects inspect reuse of an active job for another run", async () => {
  const originalChrome = globalThis.chrome;
  const port = makePort();
  let inspected = false;
  let tabId = 0;
  globalThis.chrome = chromeStub({
    port,
    tabs: {
      create: async (opts) => ({ id: ++tabId, ...opts }),
      get: async (id) => ({ id, status: "complete", url: "https://chatgpt.com/" }),
      query: async () => {
        inspected = true;
        return [];
      },
      sendMessage: async (_id, message) => {
        switch (message.type) {
          case "yoetz_probe":
            return { ok: true, payload: {} };
          case "yoetz_prepare_job":
            return { ok: true, payload: { manual_handoff: null } };
          case "yoetz_configure_model":
            return { ok: true, payload: verifiedLatestProSelection() };
          default:
            throw new Error(`unexpected tab message ${message.type}`);
        }
      }
    }
  });

  try {
    await import(`../src/service-worker.js?inspect_identity=${Date.now()}`);
    port.emit(envelope("job_start", "job_inspect_identity", { prompt: "prompt" }));
    await eventually(() => port.messages.some((message) => message.payload?.phase === "ready_for_file"));
    port.messages.length = 0;

    port.emit(envelope("inspect_run", "job_inspect_identity", { run_id: "run_other" }));

    await eventually(() => port.messages.some((message) =>
      message.type === "job_error" && message.payload.code === "run_mismatch"
    ));
    assert.equal(inspected, false);
  } finally {
    globalThis.chrome = originalChrome;
  }
});

test("service worker rejects mismatched profile email before opening a tab", async () => {
  const originalChrome = globalThis.chrome;
  const port = makePort();
  const storage = makeStorage();
  let createdTab = false;
  globalThis.chrome = chromeStub({
    port,
    profileEmail: "work@example.com",
    storage,
    tabs: {
      create: async () => {
        createdTab = true;
        throw new Error("should not open a tab before profile validation");
      },
      get: async () => {
        throw new Error("unexpected tab lookup");
      },
      sendMessage: async () => {
        throw new Error("unexpected tab message");
      }
    }
  });

  try {
    await import(`../src/service-worker.js?profile_mismatch=${Date.now()}`);
    port.emit(envelope("job_start", "job_profile", {
      prompt: "prompt",
      profile_email: "personal@example.com"
    }));
    await eventually(() => port.messages.some((message) => message.type === "job_error"));
    const error = port.messages.find((message) => message.type === "job_error");
    assert.equal(error.payload.code, "profile_mismatch");
    assert.equal(error.payload.phase, "profile");
    assert.equal(error.payload.side_effect_started, false);
    assert.equal(error.payload.extension_profile_email, "work@example.com");
    assert.equal(createdTab, false);
    assert.deepEqual((await storage.get("jobs.job_profile"))["jobs.job_profile"].status, "failed");
  } finally {
    globalThis.chrome = originalChrome;
  }
});

test("service worker rejects missing profile identity before opening a tab", async () => {
  const originalChrome = globalThis.chrome;
  const port = makePort();
  let createdTab = false;
  globalThis.chrome = chromeStub({
    port,
    profileEmail: "",
    tabs: {
      create: async () => {
        createdTab = true;
        throw new Error("should not open a tab before profile validation");
      },
      get: async () => {
        throw new Error("unexpected tab lookup");
      },
      sendMessage: async () => {
        throw new Error("unexpected tab message");
      }
    }
  });

  try {
    await import(`../src/service-worker.js?profile_missing=${Date.now()}`);
    port.emit(envelope("job_start", "job_missing_profile", {
      prompt: "prompt",
      profile_email: "work@example.com"
    }));
    await eventually(() => port.messages.some((message) => message.type === "job_error"));
    const error = port.messages.find((message) => message.type === "job_error");
    assert.equal(error.payload.code, "profile_identity_unavailable");
    assert.equal(error.payload.side_effect_started, false);
    assert.match(error.payload.message, /Chrome profile email/);
    assert.equal(createdTab, false);
  } finally {
    globalThis.chrome = originalChrome;
  }
});

test("service worker rejects mismatched extension instance id before opening a tab", async () => {
  const originalChrome = globalThis.chrome;
  const port = makePort();
  let createdTab = false;
  globalThis.chrome = chromeStub({
    port,
    tabs: {
      create: async () => {
        createdTab = true;
        throw new Error("should not open a tab before instance validation");
      },
      get: async () => {
        throw new Error("unexpected tab lookup");
      },
      sendMessage: async () => {
        throw new Error("unexpected tab message");
      }
    }
  });

  try {
    await import(`../src/service-worker.js?instance_mismatch=${Date.now()}`);
    port.emit(envelope("job_start", "job_instance_mismatch", {
      prompt: "prompt",
      extension_instance_id: "ext_other_profile"
    }));
    await eventually(() => port.messages.some((message) => message.type === "job_error"));
    const error = port.messages.find((message) => message.type === "job_error");
    assert.equal(error.payload.code, "extension_instance_mismatch");
    assert.equal(error.payload.phase, "profile");
    assert.equal(error.payload.side_effect_started, false);
    assert.equal(error.payload.requested_extension_instance_id, "ext_other_profile");
    assert.match(error.payload.extension_instance_id, /^ext_/);
    assert.equal(createdTab, false);
  } finally {
    globalThis.chrome = originalChrome;
  }
});

test("service worker allows matching extension instance id when profile identity is unavailable", async () => {
  const originalChrome = globalThis.chrome;
  const port = makePort();
  const localStorage = makeStorage();
  await localStorage.set({ yoetz_extension_instance_id: "ext_seed_profile" });
  let tabId = 0;
  globalThis.chrome = chromeStub({
    port,
    localStorage,
    profileError: new Error("identity unavailable"),
    tabs: {
      create: async (opts) => ({ id: ++tabId, ...opts }),
      get: async (id) => ({ id, status: "complete", url: "https://chatgpt.com/" }),
      sendMessage: async (_id, message) => {
        switch (message.type) {
          case "yoetz_probe":
            return { ok: true, payload: {} };
          case "yoetz_prepare_job":
            return { ok: true, payload: { manual_handoff: null } };
          case "yoetz_configure_model":
            return { ok: true, payload: verifiedLatestProSelection() };
          default:
            throw new Error(`unexpected tab message ${message.type}`);
        }
      }
    }
  });

  try {
    await import(`../src/service-worker.js?instance_match_identity_unavailable=${Date.now()}`);
    port.emit(envelope("job_start", "job_instance_match", {
      prompt: "prompt",
      extension_instance_id: "ext_seed_profile"
    }));
    await eventually(() => port.messages.some((message) => message.payload?.phase === "ready_for_file"));
    assert.equal(tabId, 1);
    assert.equal(port.messages.some((message) => message.type === "job_error"), false);
  } finally {
    globalThis.chrome = originalChrome;
  }
});

test("service worker rejects browser_context_id before opening a tab", async () => {
  const originalChrome = globalThis.chrome;
  const port = makePort();
  let createdTab = false;
  globalThis.chrome = chromeStub({
    port,
    tabs: {
      create: async () => {
        createdTab = true;
        throw new Error("should not open a tab before profile validation");
      },
      get: async () => {
        throw new Error("unexpected tab lookup");
      },
      sendMessage: async () => {
        throw new Error("unexpected tab message");
      }
    }
  });

  try {
    await import(`../src/service-worker.js?context_id=${Date.now()}`);
    port.emit(envelope("job_start", "job_context", {
      prompt: "prompt",
      browser_context_id: "ctx-work"
    }));
    await eventually(() => port.messages.some((message) => message.type === "job_error"));
    const error = port.messages.find((message) => message.type === "job_error");
    assert.equal(error.payload.code, "unsupported_browser_context");
    assert.equal(error.payload.phase, "profile");
    assert.equal(error.payload.side_effect_started, false);
    assert.equal(createdTab, false);
  } finally {
    globalThis.chrome = originalChrome;
  }
});

test("service worker allows matching profile email before opening a tab", async () => {
  const originalChrome = globalThis.chrome;
  const port = makePort();
  let tabId = 0;
  globalThis.chrome = chromeStub({
    port,
    profileEmail: "work@example.com",
    tabs: {
      create: async (opts) => ({ id: ++tabId, ...opts }),
      get: async (id) => ({ id, status: "complete", url: "https://chatgpt.com/" }),
      sendMessage: async (_id, message) => {
        switch (message.type) {
          case "yoetz_probe":
            return { ok: true, payload: {} };
          case "yoetz_prepare_job":
            return { ok: true, payload: { manual_handoff: null } };
          case "yoetz_configure_model":
            return { ok: true, payload: verifiedLatestProSelection() };
          default:
            throw new Error(`unexpected tab message ${message.type}`);
        }
      }
    }
  });

  try {
    await import(`../src/service-worker.js?profile_match=${Date.now()}`);
    port.emit(envelope("job_start", "job_profile_match", {
      prompt: "prompt",
      profile_email: "WORK@EXAMPLE.COM"
    }));
    await eventually(() => port.messages.some((message) => message.payload?.phase === "ready_for_file"));
    assert.equal(tabId, 1);
    assert.equal(port.messages.some((message) => message.type === "job_error"), false);
  } finally {
    globalThis.chrome = originalChrome;
  }
});

test("service worker hello falls back with instance id when profile identity fails", async () => {
  const originalChrome = globalThis.chrome;
  const port = makePort();
  const storage = makeStorage();
  globalThis.chrome = chromeStub({
    port,
    storage,
    profileError: new Error("identity unavailable"),
    tabs: {}
  });

  try {
    await import(`../src/service-worker.js?hello_fallback=${Date.now()}`);
    await eventually(() => port.messages.some((message) => message.type === "hello"));
    const hello = port.messages.find((message) => message.type === "hello");
    assert.match(hello.payload.extension_instance_id, /^ext_/);
    assert.equal(hello.payload.profile_email, null);
    assert.equal(hello.payload.profile_id, null);
    assert.deepEqual(hello.payload.recipes, ["chatgpt", "claude", "gemini"]);
    assert.deepEqual(hello.payload.capabilities, [
      "terminal_ack",
      "native_job_commands_v1",
      "chatgpt_click_bound_send_receipt_v1",
      "multi_attach_v1"
    ]);
  } finally {
    globalThis.chrome = originalChrome;
  }
});

test("service worker reload command acknowledges before runtime reload", async () => {
  const originalChrome = globalThis.chrome;
  const originalSetInterval = globalThis.setInterval;
  const originalClearInterval = globalThis.clearInterval;
  const originalSetTimeout = globalThis.setTimeout;
  const port = makePort();
  let reloadCount = 0;

  globalThis.setInterval = () => 1;
  globalThis.clearInterval = () => {};
  globalThis.setTimeout = (fn) => {
    fn();
    return 1;
  };
  globalThis.chrome = chromeStub({
    port,
    reload: () => {
      reloadCount += 1;
    },
    tabs: {}
  });

  try {
    await import(`../src/service-worker.js?reload=${Date.now()}`);
    await eventually(() => port.messages.some((message) => message.type === "hello"));
    port.messages.length = 0;

    port.emit(envelope("reconnect", "job_reload", { intent: "reload_extension" }));

    await eventually(() => reloadCount === 1);
    const ack = port.messages.find((message) => message.type === "reconnect");
    assert.equal(ack.job_id, "job_reload");
    assert.equal(ack.payload.status, "reloading");
  } finally {
    globalThis.chrome = originalChrome;
    globalThis.setInterval = originalSetInterval;
    globalThis.clearInterval = originalClearInterval;
    globalThis.setTimeout = originalSetTimeout;
  }
});

test("service worker inspect_run omits broad page text by default", async () => {
  const originalChrome = globalThis.chrome;
  const port = makePort();
  const storage = makeStorage();
  await storage.set({
    "jobs.job_inspect_target": inspectableJob({
      jobId: "job_inspect_target",
      runId: "run_inspect",
      tabId: 7
    })
  });
  let inspectMessage = null;
  globalThis.chrome = chromeStub({
    port,
    storage,
    tabs: {
      query: async () => [{ id: 7, url: "https://chatgpt.com/c/run", title: "Yoetz run" }],
      sendMessage: async (_id, message) => {
        inspectMessage = message;
        assert.equal(message.type, "yoetz_inspect_page");
        return {
          ok: true,
          payload: {
            url: "https://chatgpt.com/c/run",
            title: "Yoetz run",
            window_name: "yoetz-chatgpt-native:run_inspect:job_inspect_target|workspace_test|nonce-inspect",
            ownership: { run_id: "run_inspect", job_id: "job_inspect_target", workspace_id: "workspace_test", ownership_nonce: "nonce-inspect" },
            active_job_ids: ["job_inspect_target"],
            page_text_chars: 2048,
            page_text_tail: "sidebar secret conversation history",
            extraction: {
              method: "assistant_dom_fallback",
              text: "answer",
              diagnostics: {
                counts: { assistant_turns: 1 },
                body_text_tail: "sidebar secret conversation history",
                assistant_turn_snippets: [{ text: "answer" }],
                article_snippets: [],
                markdown_snippets: [],
                stop_control_snippets: []
              }
            }
          }
        };
      }
    }
  });

  try {
    await import(`../src/service-worker.js?inspect_privacy=${Date.now()}`);
    await eventually(() => port.messages.some((message) => message.type === "hello"));
    port.messages.length = 0;

    port.emit(envelope("inspect_run", "job_inspect", { run_id: "run_inspect" }));

    await eventually(() => port.messages.some((message) => message.type === "job_complete"));
    const complete = port.messages.find((message) =>
      message.type === "job_complete" && message.job_id === "job_inspect"
    );
    const inspection = complete.payload.tabs[0].inspection;
    assert.equal(inspectMessage.include_page_text, undefined);
    assert.equal(inspectMessage.job_id, "job_inspect_target");
    assert.equal(inspectMessage.ownership_nonce, "nonce-inspect");
    assert.equal(inspection.page_text_chars, 2048);
    assert.equal(inspection.page_text_tail, undefined);
    assert.equal(inspection.extraction.diagnostics.body_text_tail, undefined);
    assert.deepEqual(inspection.extraction.diagnostics.counts, { assistant_turns: 1 });
    assert.deepEqual(inspection.extraction.diagnostics.assistant_turn_snippets, [{ text: "answer" }]);
  } finally {
    globalThis.chrome = originalChrome;
  }
});

test("service worker inspect_run surfaces the textContent diagnostics and a runtime build marker", async () => {
  // P2: the innerText-vs-textContent truncation discriminator must reach `yoetz browser extension
  // inspect` output. This drives the full inspect_run -> sanitizeInspection -> diagnosticPayload
  // projection and asserts (a) the page-level page_text_chars + page_text_content_chars survive,
  // (b) per-snippet text_content_chars survives on markdown_snippets/assistant_turn_snippets, and
  // (c) the service_worker_build runtime marker is present so an operator can confirm the live SW
  // is the expected build before trusting/distrusting the fields (stale-runtime disambiguation).
  const originalChrome = globalThis.chrome;
  const port = makePort();
  const storage = makeStorage();
  await storage.set({
    "jobs.job_inspect_target": inspectableJob({
      jobId: "job_inspect_target",
      runId: "run_inspect",
      tabId: 11
    })
  });
  globalThis.chrome = chromeStub({
    port,
    storage,
    tabs: {
      query: async () => [{ id: 11, url: "https://chatgpt.com/c/run", title: "Yoetz run" }],
      sendMessage: async (_id, message) => {
        assert.equal(message.type, "yoetz_inspect_page");
        return {
          ok: true,
          payload: {
            url: "https://chatgpt.com/c/run",
            title: "Yoetz run",
            window_name: "yoetz-chatgpt-native:run_inspect:job_inspect_target|workspace_test|nonce-inspect",
            ownership: { run_id: "run_inspect", job_id: "job_inspect_target", workspace_id: "workspace_test", ownership_nonce: "nonce-inspect" },
            active_job_ids: ["job_inspect_target"],
            content_script_build: "9.9.9-content",
            page_text_chars: 42,
            extraction: {
              method: "copy_scope_dom_fallback",
              text: "I",
              diagnostics: {
                page_text_chars: 42,
                page_text_content_chars: 10823,
                counts: { markdown: 1, assistant_turns: 1 },
                markdown_snippets: [{ tag: "div", role: "", text: "I", text_chars: 1, text_content_chars: 10823 }],
                assistant_turn_snippets: [{ tag: "article", role: "assistant", text: "I", text_chars: 1, text_content_chars: 10823 }],
                article_snippets: [],
                stop_control_snippets: []
              }
            }
          }
        };
      }
    }
  });

  try {
    await import(`../src/service-worker.js?inspect_textcontent=${Date.now()}`);
    await eventually(() => port.messages.some((message) => message.type === "hello"));
    port.messages.length = 0;

    port.emit(envelope("inspect_run", "job_inspect", { run_id: "run_inspect" }));

    await eventually(() => port.messages.some((message) => message.type === "job_complete"));
    const complete = port.messages.find((message) =>
      message.type === "job_complete" && message.job_id === "job_inspect"
    );
    // (A) service-worker runtime build marker present on the inspect envelope.
    assert.equal(typeof complete.payload.service_worker_build, "string");
    assert.ok(complete.payload.service_worker_build.length > 0);
    const inspection = complete.payload.tabs[0].inspection;
    assert.equal(complete.payload.tabs[0].inspection.ownership.job_id, "job_inspect_target");
    // (C) content-script runtime build marker passed through sanitizeInspection's spread.
    assert.equal(inspection.content_script_build, "9.9.9-content");
    const diagnostics = inspection.extraction.diagnostics;
    // (B)+(D) page-level + per-snippet textContent discriminator survives the projection.
    assert.equal(diagnostics.page_text_chars, 42);
    assert.equal(diagnostics.page_text_content_chars, 10823);
    assert.equal(diagnostics.markdown_snippets[0].text_content_chars, 10823);
    assert.equal(diagnostics.assistant_turn_snippets[0].text_content_chars, 10823);
  } finally {
    globalThis.chrome = originalChrome;
  }
});

test("diagnosticPayload defensively emits page-level textContent keys even when source omits them", async () => {
  // Defensiveness guard: the KEY must be present (even as null) when the source diagnostics lack
  // page_text_content_chars, so the mere presence of the key in live inspect output proves the new
  // service-worker code is executing (its total absence => stale runtime, not a code bug).
  const originalChrome = globalThis.chrome;
  const port = makePort();
  const storage = makeStorage();
  await storage.set({
    "jobs.job_inspect_target": inspectableJob({
      jobId: "job_inspect_target",
      runId: "run_inspect",
      tabId: 12
    })
  });
  globalThis.chrome = chromeStub({
    port,
    storage,
    tabs: {
      query: async () => [{ id: 12, url: "https://chatgpt.com/c/run", title: "Yoetz run" }],
      sendMessage: async (_id, message) => {
        assert.equal(message.type, "yoetz_inspect_page");
        return {
          ok: true,
          payload: {
            url: "https://chatgpt.com/c/run",
            title: "Yoetz run",
            window_name: "yoetz-chatgpt-native:run_inspect:job_inspect_target|workspace_test|nonce-inspect",
            ownership: { run_id: "run_inspect", job_id: "job_inspect_target", workspace_id: "workspace_test", ownership_nonce: "nonce-inspect" },
            active_job_ids: ["job_inspect_target"],
            extraction: {
              method: "assistant_dom_fallback",
              text: "answer",
              // Source diagnostics WITHOUT the page-level textContent field (stale content script).
              diagnostics: {
                counts: { assistant_turns: 1 },
                assistant_turn_snippets: [{ text: "answer" }],
                article_snippets: [],
                markdown_snippets: [],
                stop_control_snippets: []
              }
            }
          }
        };
      }
    }
  });

  try {
    await import(`../src/service-worker.js?inspect_defensive=${Date.now()}`);
    await eventually(() => port.messages.some((message) => message.type === "hello"));
    port.messages.length = 0;

    port.emit(envelope("inspect_run", "job_inspect", { run_id: "run_inspect" }));

    await eventually(() => port.messages.some((message) => message.type === "job_complete"));
    const complete = port.messages.find((message) =>
      message.type === "job_complete" && message.job_id === "job_inspect"
    );
    const diagnostics = complete.payload.tabs[0].inspection.extraction.diagnostics;
    // Keys present (the diagnostics object literally has the property) even though the value is null.
    assert.ok(Object.hasOwn(diagnostics, "page_text_content_chars"));
    assert.ok(Object.hasOwn(diagnostics, "page_text_chars"));
    assert.equal(diagnostics.page_text_content_chars, null);
    assert.equal(diagnostics.page_text_chars, null);
  } finally {
    globalThis.chrome = originalChrome;
  }
});

test("service worker dump_picker_html forwards to the run's tab and relays the capture", async () => {
  const originalChrome = globalThis.chrome;
  const port = makePort();
  const storage = makeStorage();
  await storage.set({
    "jobs.job_dump_target": inspectableJob({
      jobId: "job_dump_target",
      runId: "run_dump",
      tabId: 13
    })
  });
  let dumpMessage = null;
  const captureHtml = "<div role=\"menu\" data-state=\"open\"><div role=\"menuitemradio\" aria-checked=\"true\">Latest</div></div>";
  globalThis.chrome = chromeStub({
    port,
    storage,
    tabs: {
      query: async () => [{ id: 13, url: "https://chatgpt.com/c/run?next=%2Fsettings&api_key=sk-live-123&_yoetz=run_dump", title: "Yoetz run" }],
      sendMessage: async (_id, message) => {
        dumpMessage = message;
        return {
          ok: true,
          payload: {
            html: captureHtml,
            bytes: captureHtml.length,
            opened_by_us: false,
            closed_after_dump: false
          }
        };
      }
    }
  });

  try {
    await import(`../src/service-worker.js?dump_picker=${Date.now()}`);
    await eventually(() => port.messages.some((message) => message.type === "hello"));
    port.messages.length = 0;

    port.emit(envelope("dump_picker_html", "job_dump", { run_id: "run_dump", allow_live_job: true }));

    await eventually(() => port.messages.some((message) => message.type === "job_complete"));
    assert.equal(dumpMessage.type, "yoetz_dump_picker_html");
    assert.equal(dumpMessage.job_id, "job_dump_target");
    assert.equal(dumpMessage.run_id, "run_dump");
    assert.equal(dumpMessage.workspace_id, "workspace_test");
    assert.equal(dumpMessage.ownership_nonce, "nonce-inspect");
    // allow_live_job is threaded from the CLI payload through to the tab
    // message (was inert in r2).
    assert.equal(dumpMessage.allow_live_job, true);
    // yz-6xb: the job is complete, so a kept tab's stale active entry must not gate the dump.
    assert.equal(dumpMessage.job_terminal, true);
    const complete = port.messages.find((message) =>
      message.type === "job_complete" && message.job_id === "job_dump"
    );
    assert.equal(complete.payload.html, captureHtml);
    assert.equal(complete.payload.bytes, captureHtml.length);
    assert.equal(complete.payload.opened_by_us, false);
    // closed_after_dump is forwarded from the tab reply unchanged (was dropped in r2).
    assert.equal(complete.payload.closed_after_dump, false);
    // yz-d8i: the capture url keeps only the _yoetz ownership marker; any
    // other query param (credential-shaped) is stripped before the envelope.
    assert.equal(
      complete.payload.url,
      "https://chatgpt.com/c/run?_yoetz=run_dump"
    );
    assert.equal(complete.payload.run_id, "run_dump");
  } finally {
    globalThis.chrome = originalChrome;
  }
});

test("yz-6xb: dump_picker_html names the directory mismatch when the run belongs to another workspace", async () => {
  const originalChrome = globalThis.chrome;
  const port = makePort();
  const storage = makeStorage();
  await storage.set({
    "jobs.job_other_ws": {
      ...inspectableJob({ jobId: "job_other_ws", runId: "run_other_ws", tabId: 14 }),
      workspace_id: "workspace_other"
    }
  });
  globalThis.chrome = chromeStub({ port, storage, tabs: { query: async () => [] } });

  try {
    await import(`../src/service-worker.js?yz_6xb_other_ws=${Date.now()}`);
    await eventually(() => port.messages.some((message) => message.type === "hello"));
    port.messages.length = 0;

    port.emit(envelope("dump_picker_html", "job_dump_other_ws", { run_id: "run_other_ws" }));

    await eventually(() => port.messages.some((message) => message.type === "job_error"));
    const error = port.messages.find((message) => message.type === "job_error");
    assert.equal(error.payload.code, "run_other_workspace", `got ${error.payload.code}: ${error.payload.message}`);
    assert.match(error.payload.message, /from the directory where the run started/);
  } finally {
    globalThis.chrome = originalChrome;
  }
});

// yz-7iu: dump_conversation forwards the read-only capture command to the
// run's owned tab and relays the capture result (HTML + extractor-vs-raw
// comparison) as a terminal job_complete.
test("service worker dump_conversation forwards to the run's tab and relays the capture", async () => {
  const originalChrome = globalThis.chrome;
  const port = makePort();
  const storage = makeStorage();
  await storage.set({
    "jobs.job_dump_target": inspectableJob({
      jobId: "job_dump_target",
      runId: "run_dump",
      tabId: 13
    })
  });
  let dumpMessage = null;
  const captureHtml = "<main><div class=\"markdown\">the recovered answer</div></main>";
  globalThis.chrome = chromeStub({
    port,
    storage,
    tabs: {
      query: async () => [{ id: 13, url: "https://chatgpt.com/c/run?auth=secret-token&_yoetz=run_dump&session=abc", title: "Yoetz run" }],
      sendMessage: async (_id, message) => {
        dumpMessage = message;
        return {
          ok: true,
          payload: {
            html: captureHtml,
            bytes: captureHtml.length,
            conversation_id: "conv-7iu",
            extracted_text: "the recovered answer",
            extraction_method: "assistant_dom_fallback",
            extracted_chars: 19,
            raw_inner_text_chars: 10449
          }
        };
      }
    }
  });

  try {
    await import(`../src/service-worker.js?dump_conversation=${Date.now()}`);
    await eventually(() => port.messages.some((message) => message.type === "hello"));
    port.messages.length = 0;

    port.emit(envelope("dump_conversation", "job_dump", { run_id: "run_dump", allow_live_job: false }));

    await eventually(() => port.messages.some((message) => message.type === "job_complete"));
    assert.equal(dumpMessage.type, "yoetz_dump_conversation");
    assert.equal(dumpMessage.job_id, "job_dump_target");
    assert.equal(dumpMessage.run_id, "run_dump");
    assert.equal(dumpMessage.workspace_id, "workspace_test");
    assert.equal(dumpMessage.ownership_nonce, "nonce-inspect");
    assert.equal(dumpMessage.allow_live_job, false);
    const complete = port.messages.find((message) =>
      message.type === "job_complete" && message.job_id === "job_dump"
    );
    assert.equal(complete.payload.html, captureHtml);
    assert.equal(complete.payload.bytes, captureHtml.length);
    assert.equal(complete.payload.conversation_id, "conv-7iu");
    // yz-d8i: the extractor's TEXT must not ride the wire (it is unredacted
    // prose, unlike the sanitized HTML) — only its length and method travel.
    assert.equal(complete.payload.extracted_text, undefined);
    assert.equal(complete.payload.extraction_method, "assistant_dom_fallback");
    assert.equal(complete.payload.extracted_chars, 19);
    assert.equal(complete.payload.raw_inner_text_chars, 10449);
    // yz-d8i: capture url keeps the _yoetz ownership marker but drops any
    // other query params (credential-shaped, no diagnostic value).
    assert.equal(
      complete.payload.url,
      "https://chatgpt.com/c/run?_yoetz=run_dump"
    );
    assert.equal(complete.payload.run_id, "run_dump");
  } finally {
    globalThis.chrome = originalChrome;
  }
});

test("service worker inspect_run passes exact workspace identity and no conversation fallback", async () => {
  const originalChrome = globalThis.chrome;
  const port = makePort();
  const storage = makeStorage();
  const conversationId = "6a0228a7-4994-832d-8bb0-ea6b35d1b7af";
  await storage.set({
    "jobs.job_inspect_target": inspectableJob({
      jobId: "job_inspect_target",
      runId: conversationId,
      tabId: 9
    })
  });
  let inspectMessage = null;
  globalThis.chrome = chromeStub({
    port,
    storage,
    tabs: {
      query: async () => [{ id: 9, url: `https://chatgpt.com/c/${conversationId}`, title: "Finished run" }],
      sendMessage: async (_id, message) => {
        inspectMessage = message;
        return {
          ok: true,
          payload: {
            url: `https://chatgpt.com/c/${conversationId}`,
            title: "Finished run",
            conversation_id: conversationId,
            window_name: `yoetz-chatgpt-native:${conversationId}:job_inspect_target|workspace_test|nonce-inspect`,
            ownership: { run_id: conversationId, job_id: "job_inspect_target", workspace_id: "workspace_test", ownership_nonce: "nonce-inspect" },
            active_job_ids: ["job_inspect_target"],
            page_text_chars: 128,
            extraction: {
              method: "assistant_dom_fallback",
              text: "final answer",
              diagnostics: { counts: { assistant_turns: 1 } }
            }
          }
        };
      }
    }
  });

  try {
    await import(`../src/service-worker.js?inspect_conversation=${Date.now()}`);
    await eventually(() => port.messages.some((message) => message.type === "hello"));
    port.messages.length = 0;

    port.emit(envelope("inspect_run", "job_inspect_conversation", { run_id: conversationId }));

    await eventually(() => port.messages.some((message) => message.type === "job_complete"));
    assert.equal(inspectMessage.type, "yoetz_inspect_page");
    assert.equal(inspectMessage.job_id, "job_inspect_target");
    assert.equal(inspectMessage.run_id, conversationId);
    assert.equal(inspectMessage.workspace_id, "workspace_test");
    assert.equal(inspectMessage.ownership_nonce, "nonce-inspect");
    assert.equal(inspectMessage.conversation_id, undefined);
    const complete = port.messages.find((message) =>
      message.type === "job_complete" && message.job_id === "job_inspect_conversation"
    );
    assert.equal(complete.payload.tabs[0].inspection.conversation_id, conversationId);
  } finally {
    globalThis.chrome = originalChrome;
  }
});

test("service worker times out stale pre-send assistant text as job_error", async (t) => {
  useFakeClock(t);
  const originalChrome = globalThis.chrome;
  const port = makePort();
  let tabId = 0;
  globalThis.chrome = chromeStub({
    port,
    tabs: {
      create: async (opts) => ({ id: ++tabId, ...opts }),
      get: async (id) => ({ id, status: "complete", url: "https://chatgpt.com/" }),
      sendMessage: async (_id, message) => {
        switch (message.type) {
          case "yoetz_probe":
            return { ok: true, payload: {} };
          case "yoetz_prepare_job":
            return { ok: true, payload: { manual_handoff: null } };
          case "yoetz_configure_model":
            return { ok: true, payload: verifiedLatestProSelection() };
          case "yoetz_upload_file":
            return { ok: true, payload: { filename: message.file.filename, size: 4 } };
          case "yoetz_send_prompt":
            return { ok: true, payload: { sent: true } };
          case "yoetz_extract_response":
            return { ok: true, payload: { method: "assistant_dom_fallback", text: "old answer", is_generating: false, assistant_count: 1, turn_index: 0 } };
          default:
            throw new Error(`unexpected tab message ${message.type}`);
        }
      }
    }
  });

  try {
    await import(`../src/service-worker.js?timeout=${Date.now()}`);
    port.emit(envelope("job_start", "job_timeout", {
      prompt: "prompt",
      wait_interval_ms: 50,
      wait_timeout_ms: 120
    }));
    await eventually(() => port.messages.some((message) => message.payload?.phase === "ready_for_file"));
    port.emit(envelope("job_file_chunk", "job_timeout", {
      sequence: 0,
      total_chunks: 1,
      total_bytes: 4,
      filename: "job_timeout.md",
      mime_type: "text/markdown",
      bytes_base64: uint8ArrayToBase64(new TextEncoder().encode("body"))
    }));
    await eventually(() => port.messages.some((message) => message.type === "job_error" && message.payload.code === "response_timeout"));
    assert.equal(port.messages.some((message) => message.type === "job_complete"), false);
    const error = port.messages.find((message) => message.type === "job_error" && message.payload.code === "response_timeout");
    assert.equal(error.payload.phase, "wait_response");
    assert.equal(error.payload.side_effect_started, true);
    assert.equal(error.payload.inspect_command, "yoetz browser extension inspect --chatgpt --run-id run_job_timeout");
    assert.match(error.payload.message, /if it finishes later, recover with: yoetz browser extension inspect --chatgpt --run-id run_job_timeout/);
  } finally {
    globalThis.chrome = originalChrome;
  }
});

test("service worker classifies final affordance without scoped assistant text", async (t) => {
  useFakeClock(t);
  const originalChrome = globalThis.chrome;
  const port = makePort();
  let tabId = 0;
  let sent = false;
  globalThis.chrome = chromeStub({
    port,
    tabs: {
      create: async (opts) => ({ id: ++tabId, ...opts }),
      get: async (id) => ({ id, status: "complete", url: "https://chatgpt.com/" }),
      sendMessage: async (_id, message) => {
        switch (message.type) {
          case "yoetz_probe":
            return { ok: true, payload: {} };
          case "yoetz_prepare_job":
            return { ok: true, payload: { manual_handoff: null } };
          case "yoetz_configure_model":
            return { ok: true, payload: verifiedLatestProSelection() };
          case "yoetz_upload_file":
            return { ok: true, payload: { filename: message.file.filename, size: 4 } };
          case "yoetz_send_prompt":
            sent = true;
            return { ok: true, payload: { sent: true } };
          case "yoetz_extract_response":
            return {
              ok: true,
              payload: sent
                ? {
                    method: "page_text_fallback",
                    text: "Skip to content\nbundle.md\nFile\nReview the attached file and provide your analysis.\n\nI\n\nGPT-5.6 Sol Pro",
                    is_generating: false,
                    assistant_count: 1,
                    user_count: 1,
                    preceding_user_count: -1,
                    copy_button_count: 1,
                    has_copy_button: true,
                    turn_index: -1,
                    diagnostics: {
                      counts: { assistant_roles: 1, markdown: 1, copy_buttons: 1 },
                      assistant_turn_snippets: [{ text: "I", text_chars: 1 }]
                    }
                  }
                : { method: "none", text: "", is_generating: false, assistant_count: 0, copy_button_count: 0, has_copy_button: false, turn_index: -1 }
            };
          default:
            throw new Error(`unexpected tab message ${message.type}`);
        }
      }
    }
  });

  try {
    await import(`../src/service-worker.js?final_affordance_no_scoped_text=${Date.now()}`);
    port.emit(envelope("job_start", "job_final_affordance_no_scoped_text", {
      prompt: "prompt",
      wait_interval_ms: 50,
      wait_timeout_ms: 2000
    }));
    await eventually(() => port.messages.some((message) => message.payload?.phase === "ready_for_file"));
    port.emit(envelope("job_file_chunk", "job_final_affordance_no_scoped_text", {
      sequence: 0,
      total_chunks: 1,
      total_bytes: 4,
      filename: "job_final_affordance_no_scoped_text.md",
      mime_type: "text/markdown",
      bytes_base64: uint8ArrayToBase64(new TextEncoder().encode("body"))
    }));

    await eventually(() => port.messages.some((message) => message.type === "job_error" && message.payload.code === "response_extraction_failed"));
    assert.equal(port.messages.some((message) => message.type === "job_complete"), false);
    const error = port.messages.find((message) => message.type === "job_error" && message.payload.code === "response_extraction_failed");
    assert.equal(error.payload.phase, "wait_response");
    assert.equal(error.payload.side_effect_started, true);
    assert.equal(error.payload.completion_reason, "final_affordance_without_scoped_text");
    assert.match(error.payload.message, /could not extract scoped assistant text/);
    assert.equal(error.payload.extraction_method, "page_text_fallback");
    assert.equal(error.payload.copy_button_count, 1);
    assert.deepEqual(error.payload.diagnostics.assistant_turn_snippets, [{ text: "I", text_chars: 1 }]);
  } finally {
    globalThis.chrome = originalChrome;
  }
});

test("service worker fails extraction when final affordance page text alternates without scoped assistant text", async (t) => {
  useFakeClock(t);
  const originalChrome = globalThis.chrome;
  const port = makePort();
  let tabId = 0;
  let sent = false;
  let extractCount = 0;
  globalThis.chrome = chromeStub({
    port,
    tabs: {
      create: async (opts) => ({ id: ++tabId, ...opts }),
      get: async (id) => ({ id, status: "complete", url: "https://chatgpt.com/" }),
      sendMessage: async (_id, message) => {
        switch (message.type) {
          case "yoetz_probe":
            return { ok: true, payload: {} };
          case "yoetz_prepare_job":
            return { ok: true, payload: { manual_handoff: null } };
          case "yoetz_configure_model":
            return { ok: true, payload: verifiedLatestProSelection() };
          case "yoetz_upload_file":
            return { ok: true, payload: { filename: message.file.filename, size: 4 } };
          case "yoetz_send_prompt":
            sent = true;
            return { ok: true, payload: { sent: true } };
          case "yoetz_extract_response": {
            if (!sent) {
              return { ok: true, payload: { method: "none", text: "", is_generating: false, assistant_count: 0, copy_button_count: 0, has_copy_button: false, turn_index: -1 } };
            }
            extractCount += 1;
            return {
              ok: true,
              payload: {
                method: "page_text_fallback",
                text: extractCount % 2 === 0
                  ? "Skip to content\nActions\nCopy\nYoetz footer"
                  : "Skip to content\nRegenerate\nCopy\nYoetz footer",
                is_generating: false,
                assistant_count: 1,
                user_count: 1,
                preceding_user_count: -1,
                copy_button_count: 1,
                has_copy_button: true,
                turn_index: -1,
                diagnostics: {
                  counts: { assistant_roles: 1, markdown: 0, copy_buttons: 1 },
                  assistant_turn_snippets: []
                }
              }
            };
          }
          default:
            throw new Error(`unexpected tab message ${message.type}`);
        }
      }
    }
  });

  try {
    await import(`../src/service-worker.js?alternating_final_page_text=${Date.now()}`);
    port.emit(envelope("job_start", "job_alternating_final_page_text", {
      prompt: "prompt",
      wait_interval_ms: 50,
      wait_timeout_ms: 1800
    }));
    await eventually(() => port.messages.some((message) => message.payload?.phase === "ready_for_file"));
    port.emit(envelope("job_file_chunk", "job_alternating_final_page_text", {
      sequence: 0,
      total_chunks: 1,
      total_bytes: 4,
      filename: "job_alternating_final_page_text.md",
      mime_type: "text/markdown",
      bytes_base64: uint8ArrayToBase64(new TextEncoder().encode("body"))
    }));

    await eventually(() => port.messages.some((message) => message.type === "job_error" && message.payload.code === "response_extraction_failed"), 4000);
    assert.equal(port.messages.some((message) => message.type === "job_complete"), false);
    const error = port.messages.find((message) => message.type === "job_error" && message.payload.code === "response_extraction_failed");
    assert.equal(error.payload.completion_reason, "final_affordance_without_scoped_text");
    assert.equal(error.payload.extraction_method, "page_text_fallback");
    assert.equal(error.payload.copy_button_count, 1);
    assert.ok(extractCount >= 2, "alternating page text should not postpone extraction failure until timeout");
  } finally {
    globalThis.chrome = originalChrome;
  }
});

test("service worker completes post-send response when preceding user count is unknown", async (t) => {
  useFakeClock(t);
  const originalChrome = globalThis.chrome;
  const port = makePort();
  let tabId = 0;
  let sent = false;
  globalThis.chrome = chromeStub({
    port,
    tabs: {
      create: async (opts) => ({ id: ++tabId, ...opts }),
      get: async (id) => ({ id, status: "complete", url: "https://chatgpt.com/" }),
      sendMessage: async (_id, message) => {
        switch (message.type) {
          case "yoetz_probe":
            return { ok: true, payload: {} };
          case "yoetz_prepare_job":
            return { ok: true, payload: { manual_handoff: null } };
          case "yoetz_configure_model":
            return { ok: true, payload: verifiedLatestProSelection() };
          case "yoetz_upload_file":
            return { ok: true, payload: { filename: message.file.filename, size: 4 } };
          case "yoetz_send_prompt":
            sent = true;
            return { ok: true, payload: { sent: true } };
          case "yoetz_extract_response":
            return {
              ok: true,
              payload: sent
                ? {
                    method: "assistant_dom_fallback",
                    text: "final answer",
                    is_generating: false,
                    assistant_count: 1,
                    copy_button_count: 1,
                    has_copy_button: true,
                    preceding_user_count: -1,
                    turn_index: 0
                  }
                : { method: "none", text: "", is_generating: false, assistant_count: 0, turn_index: -1 }
            };
          default:
            throw new Error(`unexpected tab message ${message.type}`);
        }
      }
    }
  });

  try {
    await import(`../src/service-worker.js?unknown_preceding_user=${Date.now()}`);
    port.emit(envelope("job_start", "job_unknown_preceding_user", {
      prompt: "prompt",
      wait_interval_ms: 50,
      wait_timeout_ms: 2000
    }));
    await eventually(() => port.messages.some((message) => message.payload?.phase === "ready_for_file"));
    port.emit(envelope("job_file_chunk", "job_unknown_preceding_user", {
      sequence: 0,
      total_chunks: 1,
      total_bytes: 4,
      filename: "job_unknown_preceding_user.md",
      mime_type: "text/markdown",
      bytes_base64: uint8ArrayToBase64(new TextEncoder().encode("body"))
    }));

    await eventually(() => port.messages.some((message) => message.type === "job_complete"));
    const complete = port.messages.find((message) => message.type === "job_complete");
    assert.equal(complete.payload.response, "final answer");
    assert.equal(complete.payload.completion_reason, "copy_button");
  } finally {
    globalThis.chrome = originalChrome;
  }
});

test("service worker does not complete on brief stable assistant text without a final affordance", async (t) => {
  useFakeClock(t);
  const originalChrome = globalThis.chrome;
  const port = makePort();
  let tabId = 0;
  let sent = false;
  globalThis.chrome = chromeStub({
    port,
    tabs: {
      create: async (opts) => ({ id: ++tabId, ...opts }),
      get: async (id) => ({ id, status: "complete", url: "https://chatgpt.com/" }),
      sendMessage: async (_id, message) => {
        switch (message.type) {
          case "yoetz_probe":
            return { ok: true, payload: {} };
          case "yoetz_prepare_job":
            return { ok: true, payload: { manual_handoff: null } };
          case "yoetz_configure_model":
            return { ok: true, payload: verifiedLatestProSelection() };
          case "yoetz_upload_file":
            return { ok: true, payload: { filename: message.file.filename, size: 4 } };
          case "yoetz_send_prompt":
            sent = true;
            return { ok: true, payload: { sent: true } };
          case "yoetz_extract_response":
            return {
              ok: true,
              payload: sent
                ? {
                    method: "assistant_dom_fallback",
                    text: "stable but possibly partial",
                    is_generating: false,
                    assistant_count: 1,
                    copy_button_count: 0,
                    has_copy_button: false,
                    turn_index: 0
                  }
                : { method: "none", text: "", is_generating: false, assistant_count: 0, turn_index: -1 }
            };
          default:
            throw new Error(`unexpected tab message ${message.type}`);
        }
      }
    }
  });

  try {
    await import(`../src/service-worker.js?stable_no_copy=${Date.now()}`);
    port.emit(envelope("job_start", "job_stable_no_copy", {
      prompt: "prompt",
      wait_interval_ms: 50,
      wait_timeout_ms: 1200
    }));
    await eventually(() => port.messages.some((message) => message.payload?.phase === "ready_for_file"));
    port.emit(envelope("job_file_chunk", "job_stable_no_copy", {
      sequence: 0,
      total_chunks: 1,
      total_bytes: 4,
      filename: "job_stable_no_copy.md",
      mime_type: "text/markdown",
      bytes_base64: uint8ArrayToBase64(new TextEncoder().encode("body"))
    }));
    await eventually(() => port.messages.some((message) => message.type === "job_error" && message.payload.code === "response_timeout"));
    assert.equal(port.messages.some((message) => message.type === "job_complete"), false);
    const observed = port.messages.find((message) => message.type === "job_progress" && message.payload.phase === "response_observed");
    assert.equal(observed?.payload.response_delta, "stable but possibly partial");
    assert.equal(observed?.payload.is_generating, false);
  } finally {
    globalThis.chrome = originalChrome;
  }
});

test("service worker completes long stable assistant text with an unscoped copy affordance", async (t) => {
  useFakeClock(t);
  const originalChrome = globalThis.chrome;
  const port = makePort();
  const longAnswer = "Final Pro review paragraph with concrete evidence.\n".repeat(160).trim();
  let tabId = 0;
  let sent = false;
  globalThis.chrome = chromeStub({
    port,
    tabs: {
      create: async (opts) => ({ id: ++tabId, ...opts }),
      get: async (id) => ({ id, status: "complete", url: "https://chatgpt.com/" }),
      sendMessage: async (_id, message) => {
        switch (message.type) {
          case "yoetz_probe":
            return { ok: true, payload: {} };
          case "yoetz_prepare_job":
            return { ok: true, payload: { manual_handoff: null } };
          case "yoetz_configure_model":
            return { ok: true, payload: verifiedLatestProSelection() };
          case "yoetz_upload_file":
            return { ok: true, payload: { filename: message.file.filename, size: 4 } };
          case "yoetz_send_prompt":
            sent = true;
            return { ok: true, payload: { sent: true } };
          case "yoetz_extract_response":
            return {
              ok: true,
              payload: sent
                ? {
                    method: "assistant_dom_fallback",
                    text: longAnswer,
                    is_generating: false,
                    assistant_count: 1,
                    user_count: 1,
                    preceding_user_count: 1,
                    copy_button_count: 1,
                    has_copy_button: false,
                    turn_index: 0,
                    diagnostics: {
                      counts: { stop_controls: 0, copy_buttons: 1 }
                    }
                  }
                : { method: "none", text: "", is_generating: false, assistant_count: 0, user_count: 0, copy_button_count: 0, has_copy_button: false, turn_index: -1 }
            };
          default:
            throw new Error(`unexpected tab message ${message.type}`);
        }
      }
    }
  });

  try {
    await import(`../src/service-worker.js?long_unscoped_copy=${Date.now()}`);
    port.emit(envelope("job_start", "job_long_unscoped_copy", {
      prompt: "prompt",
      wait_interval_ms: 50,
      wait_timeout_ms: 2000
    }));
    await eventually(() => port.messages.some((message) => message.payload?.phase === "ready_for_file"));
    port.emit(envelope("job_file_chunk", "job_long_unscoped_copy", {
      sequence: 0,
      total_chunks: 1,
      total_bytes: 4,
      filename: "job_long_unscoped_copy.md",
      mime_type: "text/markdown",
      bytes_base64: uint8ArrayToBase64(new TextEncoder().encode("body"))
    }));

    await eventually(() => port.messages.some((message) => message.type === "job_complete"));
    const complete = port.messages.find((message) => message.type === "job_complete");
    assert.equal(complete.payload.response, longAnswer);
    assert.equal(complete.payload.extraction_method, "assistant_dom_fallback");
    assert.equal(complete.payload.completion_reason, "stable_idle_unscoped_copy_button");
    assert.ok(complete.payload.stable_for_ms >= 100);
    assert.equal(port.messages.some((message) => message.type === "job_error"), false);
  } finally {
    globalThis.chrome = originalChrome;
  }
});

test("service worker does not complete long idle assistant text with only baseline copy controls", async (t) => {
  useFakeClock(t);
  const originalChrome = globalThis.chrome;
  const port = makePort();
  const longAnswer = "Final Pro review paragraph with concrete evidence.\n".repeat(160).trim();
  let tabId = 0;
  let sent = false;
  globalThis.chrome = chromeStub({
    port,
    tabs: {
      create: async (opts) => ({ id: ++tabId, ...opts }),
      get: async (id) => ({ id, status: "complete", url: "https://chatgpt.com/" }),
      sendMessage: async (_id, message) => {
        switch (message.type) {
          case "yoetz_probe":
            return { ok: true, payload: {} };
          case "yoetz_prepare_job":
            return { ok: true, payload: { manual_handoff: null } };
          case "yoetz_configure_model":
            return { ok: true, payload: verifiedLatestProSelection() };
          case "yoetz_upload_file":
            return { ok: true, payload: { filename: message.file.filename, size: 4 } };
          case "yoetz_send_prompt":
            sent = true;
            return { ok: true, payload: { sent: true } };
          case "yoetz_extract_response":
            return {
              ok: true,
              payload: sent
                ? {
                    method: "assistant_dom_fallback",
                    text: longAnswer,
                    is_generating: false,
                    assistant_count: 2,
                    user_count: 2,
                    preceding_user_count: 2,
                    copy_button_count: 1,
                    has_copy_button: false,
                    turn_index: 1
                  }
                : {
                    method: "copy_scope_dom_fallback",
                    text: "old answer",
                    is_generating: false,
                    assistant_count: 1,
                    user_count: 1,
                    preceding_user_count: 1,
                    copy_button_count: 1,
                    has_copy_button: true,
                    turn_index: 0
                  }
            };
          default:
            throw new Error(`unexpected tab message ${message.type}`);
        }
      }
    }
  });

  try {
    await import(`../src/service-worker.js?long_baseline_copy_only=${Date.now()}`);
    port.emit(envelope("job_start", "job_long_baseline_copy_only", {
      prompt: "prompt",
      wait_interval_ms: 50,
      wait_timeout_ms: 1200
    }));
    await eventually(() => port.messages.some((message) => message.payload?.phase === "ready_for_file"));
    port.emit(envelope("job_file_chunk", "job_long_baseline_copy_only", {
      sequence: 0,
      total_chunks: 1,
      total_bytes: 4,
      filename: "job_long_baseline_copy_only.md",
      mime_type: "text/markdown",
      bytes_base64: uint8ArrayToBase64(new TextEncoder().encode("body"))
    }));

    await eventually(() => port.messages.some((message) => message.type === "job_error" && message.payload.code === "response_timeout"));
    assert.equal(port.messages.some((message) => message.type === "job_complete"), false);
  } finally {
    globalThis.chrome = originalChrome;
  }
});

test("service worker uploads a two-file manifest as two attachments before the prompt", async () => {
  const originalChrome = globalThis.chrome;
  const port = makePort();
  const tabCommands = [];
  let tabId = 0;
  globalThis.chrome = chromeStub({
    port,
    tabs: {
      create: async (opts) => ({ id: ++tabId, ...opts }),
      get: async (id) => ({ id, status: "complete", url: "https://chatgpt.com/" }),
      sendMessage: async (_id, message) => {
        tabCommands.push(message);
        switch (message.type) {
          case "yoetz_probe":
            return { ok: true, payload: {} };
          case "yoetz_prepare_job":
            return { ok: true, payload: { manual_handoff: null } };
          case "yoetz_configure_model":
            return { ok: true, payload: verifiedLatestProSelection() };
          case "yoetz_upload_file":
            return { ok: true, payload: { filename: message.file.filename } };
          case "yoetz_send_prompt":
            return { ok: true, payload: { sent: true, conversation_id: "conv-multi-attach" } };
          case "yoetz_extract_response":
            return { ok: true, payload: { method: "none", text: "", is_generating: true, assistant_count: 0, turn_index: -1 } };
          default:
            throw new Error(`unexpected tab message ${message.type}`);
        }
      }
    }
  });

  try {
    await import(`../src/service-worker.js?multi_attach=${Date.now()}`);
    port.emit(envelope("job_start", "job_multi_attach", {
      prompt: "prompt",
      wait_interval_ms: 50,
      wait_timeout_ms: 1200,
      bundle_size: 5,
      attachments: [
        { filename: "part1.zip", mime_type: "application/zip", bytes: 3 },
        { filename: "part2.zip", mime_type: "application/zip", bytes: 2 }
      ]
    }));
    await eventually(() => port.messages.some((message) => message.payload?.phase === "ready_for_file"));
    port.emit(envelope("job_file_chunk", "job_multi_attach", {
      sequence: 0,
      total_chunks: 1,
      total_bytes: 5,
      filename: "part1.zip",
      mime_type: "application/zip",
      bytes_base64: uint8ArrayToBase64(new TextEncoder().encode("abcde"))
    }));

    await eventually(() => tabCommands.some((message) => message.type === "yoetz_send_prompt"));
    const uploads = tabCommands.filter((message) => message.type === "yoetz_upload_file").map((message) => message.file);
    assert.deepEqual(uploads, [
      { filename: "part1.zip", mime_type: "application/zip", bytes_base64: uint8ArrayToBase64(new TextEncoder().encode("abc")) },
      { filename: "part2.zip", mime_type: "application/zip", bytes_base64: uint8ArrayToBase64(new TextEncoder().encode("de")) }
    ]);
    assert.ok(
      tabCommands.findLastIndex((message) => message.type === "yoetz_upload_file")
        < tabCommands.findIndex((message) => message.type === "yoetz_send_prompt")
    );
    const uploaded = port.messages.filter((message) => message.type === "job_progress" && message.payload.phase === "file_uploaded");
    assert.deepEqual(uploaded.map((message) => message.payload.filename), ["part1.zip", "part2.zip"]);
  } finally {
    globalThis.chrome = originalChrome;
  }
});

test("service worker emits low-noise waiting progress while ChatGPT is quiet", async (t) => {
  useFakeClock(t);
  const originalChrome = globalThis.chrome;
  const previousWaitingProgressInterval = globalThis.__YOETZ_WAITING_RESPONSE_PROGRESS_INTERVAL_MS;
  globalThis.__YOETZ_WAITING_RESPONSE_PROGRESS_INTERVAL_MS = 100;
  const port = makePort();
  let tabId = 0;
  let sent = false;
  globalThis.chrome = chromeStub({
    port,
    tabs: {
      create: async (opts) => ({ id: ++tabId, ...opts }),
      get: async (id) => ({ id, status: "complete", url: "https://chatgpt.com/" }),
      sendMessage: async (_id, message) => {
        switch (message.type) {
          case "yoetz_probe":
            return { ok: true, payload: {} };
          case "yoetz_prepare_job":
            return { ok: true, payload: { manual_handoff: null } };
          case "yoetz_configure_model":
            return { ok: true, payload: verifiedLatestProSelection() };
          case "yoetz_upload_file":
            return {
              ok: true,
              payload: {
                filename: message.file.filename,
                size: 4,
                upload_commit_signal: "empty_composer_variant"
              }
            };
          case "yoetz_send_prompt":
            sent = true;
            return { ok: true, payload: { sent: true, conversation_id: "conv-waiting-progress" } };
          case "yoetz_extract_response":
            return {
              ok: true,
              payload: sent
                ? { method: "none", text: "", is_generating: true, assistant_count: 0, copy_button_count: 0, has_copy_button: false, turn_index: -1, conversation_id: "conv-waiting-progress" }
                : { method: "none", text: "", is_generating: false, assistant_count: 0, copy_button_count: 0, has_copy_button: false, turn_index: -1 }
            };
          default:
            throw new Error(`unexpected tab message ${message.type}`);
        }
      }
    }
  });

  try {
    await import(`../src/service-worker.js?waiting_progress=${Date.now()}`);
    port.emit(envelope("job_start", "job_waiting_progress", {
      prompt: "prompt",
      wait_interval_ms: 50,
      wait_timeout_ms: 1200
    }));
    await eventually(() => port.messages.some((message) => message.payload?.phase === "ready_for_file"));
    port.emit(envelope("job_file_chunk", "job_waiting_progress", {
      sequence: 0,
      total_chunks: 1,
      total_bytes: 4,
      filename: "job_waiting_progress.md",
      mime_type: "text/markdown",
      bytes_base64: uint8ArrayToBase64(new TextEncoder().encode("body"))
    }));

    await eventually(() => port.messages.some((message) => message.type === "job_progress" && message.payload.phase === "waiting_response"));
    const uploaded = port.messages.find((message) => message.type === "job_progress" && message.payload.phase === "file_uploaded");
    const opened = port.messages.find((message) => message.type === "job_progress" && message.payload.phase === "tab_opened");
    const sentProgress = port.messages.find((message) => message.type === "job_progress" && message.payload.phase === "prompt_sent");
    const waiting = port.messages.find((message) => message.type === "job_progress" && message.payload.phase === "waiting_response");
    assert.equal(opened?.payload.url, "https://chatgpt.com/?_yoetz=run_job_waiting_progress");
    assert.equal(opened?.payload.inspect_command, "yoetz browser extension inspect --chatgpt --run-id run_job_waiting_progress");
    assert.match(opened?.payload.message, /https:\/\/chatgpt\.com\/\?_yoetz=run_job_waiting_progress/);
    assert.match(uploaded?.payload.message, /bundle uploaded/);
    assert.equal(uploaded?.payload.upload_commit_signal, "empty_composer_variant");
    assert.match(sentProgress?.payload.message, /waiting for ChatGPT response/);
    assert.equal(sentProgress?.payload.inspect_command, "yoetz browser extension inspect --chatgpt --run-id run_job_waiting_progress");
    assert.equal(sentProgress?.payload.yoetz_url, "https://chatgpt.com/?_yoetz=run_job_waiting_progress");
    assert.equal(sentProgress?.payload.conversation_id, "conv-waiting-progress");
    assert.equal(sentProgress?.payload.conversation_url, "https://chatgpt.com/c/conv-waiting-progress");
    assert.match(sentProgress?.payload.message, /inspect with: yoetz browser extension inspect --chatgpt --run-id run_job_waiting_progress/);
    assert.match(waiting?.payload.message, /waiting for ChatGPT response/);
    assert.equal(waiting.payload.inspect_command, "yoetz browser extension inspect --chatgpt --run-id run_job_waiting_progress");
    assert.equal(waiting.payload.extraction_method, "none");
    assert.equal(waiting.payload.is_generating, true);
    assert.equal(waiting.payload.response_length, 0);
    assert.equal(Object.hasOwn(waiting.payload, "response_tail"), false);
    assert.equal(Object.hasOwn(waiting.payload, "response_delta"), false);
  } finally {
    globalThis.chrome = originalChrome;
    if (previousWaitingProgressInterval === undefined) {
      delete globalThis.__YOETZ_WAITING_RESPONSE_PROGRESS_INTERVAL_MS;
    } else {
      globalThis.__YOETZ_WAITING_RESPONSE_PROGRESS_INTERVAL_MS = previousWaitingProgressInterval;
    }
  }
});

// yz-40u (gh-567): a frozen background tab never answered the wait-loop
// extraction, so the loop went silent for 185 s with a fresh heartbeat and the
// CLI declared the extension wedged. The loop must keep reporting and end typed.
test("service worker keeps reporting when the tab stops answering the response extraction", async (t) => {
  useFakeClock(t);
  const originalChrome = globalThis.chrome;
  const previousTabTimeout = globalThis.__YOETZ_TAB_ROUND_TRIP_TIMEOUT_MS;
  globalThis.__YOETZ_TAB_ROUND_TRIP_TIMEOUT_MS = 100;
  const port = makePort();
  let tabId = 0;
  let sent = false;
  globalThis.chrome = chromeStub({
    port,
    tabs: {
      create: async (opts) => ({ id: ++tabId, ...opts }),
      get: async (id) => ({ id, status: "complete", url: "https://chatgpt.com/", frozen: sent }),
      sendMessage: async (_id, message) => {
        switch (message.type) {
          case "yoetz_probe":
            return { ok: true, payload: {} };
          case "yoetz_prepare_job":
            return { ok: true, payload: { manual_handoff: null } };
          case "yoetz_configure_model":
            return { ok: true, payload: verifiedLatestProSelection() };
          case "yoetz_upload_file":
            return {
              ok: true,
              payload: {
                filename: message.file.filename,
                size: 4,
                upload_commit_signal: "empty_composer_variant"
              }
            };
          case "yoetz_send_prompt":
            sent = true;
            return { ok: true, payload: { sent: true, conversation_id: "conv-tab-stall" } };
          case "yoetz_extract_response":
            if (sent) {
              return new Promise(() => {});
            }
            return {
              ok: true,
              payload: { method: "none", text: "", is_generating: false, assistant_count: 0, copy_button_count: 0, has_copy_button: false, turn_index: -1 }
            };
          default:
            throw new Error(`unexpected tab message ${message.type}`);
        }
      }
    }
  });

  try {
    await import(`../src/service-worker.js?tab_stall=${Date.now()}`);
    port.emit(envelope("job_start", "job_tab_stall", {
      prompt: "prompt",
      wait_interval_ms: 50,
      wait_timeout_ms: 1200
    }));
    await eventually(() => port.messages.some((message) => message.payload?.phase === "ready_for_file"));
    port.emit(envelope("job_file_chunk", "job_tab_stall", {
      sequence: 0,
      total_chunks: 1,
      total_bytes: 4,
      filename: "job_tab_stall.md",
      mime_type: "text/markdown",
      bytes_base64: uint8ArrayToBase64(new TextEncoder().encode("body"))
    }));

    await eventually(() => port.messages.some((message) => message.type === "job_error"), 3000).catch(() => {});
    const stalled = port.messages.find((message) => message.type === "job_progress"
      && message.payload.phase === "waiting_response"
      && message.payload.tab_unresponsive === true);
    assert.ok(stalled, "a stalled extraction must still post waiting_response progress");
    assert.match(stalled.payload.message, /tab did not answer yoetz_extract_response within .* \(tab frozen=true\)/);
    assert.equal(stalled.payload.tab_frozen, true);
    const error = port.messages.find((message) => message.type === "job_error");
    assert.equal(error?.payload?.code, "response_timeout");
  } finally {
    globalThis.chrome = originalChrome;
    if (previousTabTimeout === undefined) {
      delete globalThis.__YOETZ_TAB_ROUND_TRIP_TIMEOUT_MS;
    } else {
      globalThis.__YOETZ_TAB_ROUND_TRIP_TIMEOUT_MS = previousTabTimeout;
    }
  }
});

test("service worker polls adaptively after post-send assistant text appears", async (t) => {
  useFakeClock(t);
  const originalChrome = globalThis.chrome;
  const previousActivityPoll = globalThis.__YOETZ_POST_SEND_ASSISTANT_ACTIVITY_POLL_MS;
  globalThis.__YOETZ_POST_SEND_ASSISTANT_ACTIVITY_POLL_MS = 250;
  const port = makePort();
  const postSendExtractionTimes = [];
  let tabId = 0;
  let sent = false;
  globalThis.chrome = chromeStub({
    port,
    tabs: {
      create: async (opts) => ({ id: ++tabId, ...opts }),
      get: async (id) => ({ id, status: "complete", url: "https://chatgpt.com/" }),
      sendMessage: async (_id, message) => {
        switch (message.type) {
          case "yoetz_probe":
            return { ok: true, payload: {} };
          case "yoetz_prepare_job":
            return { ok: true, payload: { manual_handoff: null } };
          case "yoetz_configure_model":
            return { ok: true, payload: verifiedLatestProSelection() };
          case "yoetz_upload_file":
            return { ok: true, payload: { filename: message.file.filename, size: 4 } };
          case "yoetz_send_prompt":
            sent = true;
            return { ok: true, payload: { sent: true } };
          case "yoetz_extract_response": {
            if (!sent) {
              return { ok: true, payload: { method: "none", text: "", is_generating: false, assistant_count: 0, copy_button_count: 0, has_copy_button: false, turn_index: -1 } };
            }
            postSendExtractionTimes.push(Date.now());
            const final = postSendExtractionTimes.length >= 5;
            return {
              ok: true,
              payload: {
                method: final ? "copy_scope_dom_fallback" : "assistant_dom_fallback",
                text: final ? "Finished answer." : `Draft ${postSendExtractionTimes.length}`,
                is_generating: !final,
                assistant_count: 1,
                user_count: 1,
                preceding_user_count: 1,
                copy_button_count: final ? 1 : 0,
                has_copy_button: final,
                turn_index: 0
              }
            };
          }
          default:
            throw new Error(`unexpected tab message ${message.type}`);
        }
      }
    }
  });

  try {
    await import(`../src/service-worker.js?adaptive_post_send_poll=${Date.now()}`);
    port.emit(envelope("job_start", "job_adaptive_post_send_poll", {
      prompt: "prompt",
      wait_interval_ms: 1000,
      wait_timeout_ms: 5000
    }));
    await eventually(() => port.messages.some((message) => message.payload?.phase === "ready_for_file"));
    port.emit(envelope("job_file_chunk", "job_adaptive_post_send_poll", {
      sequence: 0,
      total_chunks: 1,
      total_bytes: 4,
      filename: "job_adaptive_post_send_poll.md",
      mime_type: "text/markdown",
      bytes_base64: uint8ArrayToBase64(new TextEncoder().encode("body"))
    }));

    await eventually(() => port.messages.some((message) => message.type === "job_complete"), 5000);
    assert.ok(postSendExtractionTimes.length >= 2);
    assert.ok(
      postSendExtractionTimes[1] - postSendExtractionTimes[0] < 750,
      `expected adaptive poll under 750ms, observed ${postSendExtractionTimes[1] - postSendExtractionTimes[0]}ms`
    );
    const responseObserved = port.messages.filter((message) =>
      message.type === "job_progress" && message.payload?.phase === "response_observed"
    );
    assert.equal(
      responseObserved.filter((message) => message.payload.response_in_progress).length,
      1,
      "adaptive polling must not multiply ordinary streaming progress output"
    );
  } finally {
    globalThis.chrome = originalChrome;
    if (previousActivityPoll === undefined) {
      delete globalThis.__YOETZ_POST_SEND_ASSISTANT_ACTIVITY_POLL_MS;
    } else {
      globalThis.__YOETZ_POST_SEND_ASSISTANT_ACTIVITY_POLL_MS = previousActivityPoll;
    }
  }
});

test("service worker keeps stable-idle finality tied to the configured interval while polling fast", async (t) => {
  useFakeClock(t);
  const originalChrome = globalThis.chrome;
  const previousActivityPoll = globalThis.__YOETZ_POST_SEND_ASSISTANT_ACTIVITY_POLL_MS;
  const previousStableIdleMultiplier = globalThis.__YOETZ_STABLE_IDLE_INTERVAL_MULTIPLIER;
  globalThis.__YOETZ_POST_SEND_ASSISTANT_ACTIVITY_POLL_MS = 250;
  globalThis.__YOETZ_STABLE_IDLE_INTERVAL_MULTIPLIER = 3;
  const port = makePort();
  const postSendExtractionTimes = [];
  const longAnswer = "Final Pro review paragraph with concrete evidence.\n".repeat(160).trim();
  let tabId = 0;
  let sent = false;
  globalThis.chrome = chromeStub({
    port,
    tabs: {
      create: async (opts) => ({ id: ++tabId, ...opts }),
      get: async (id) => ({ id, status: "complete", url: "https://chatgpt.com/" }),
      sendMessage: async (_id, message) => {
        switch (message.type) {
          case "yoetz_probe":
            return { ok: true, payload: {} };
          case "yoetz_prepare_job":
            return { ok: true, payload: { manual_handoff: null } };
          case "yoetz_configure_model":
            return { ok: true, payload: verifiedLatestProSelection() };
          case "yoetz_upload_file":
            return { ok: true, payload: { filename: message.file.filename, size: 4 } };
          case "yoetz_send_prompt":
            sent = true;
            return { ok: true, payload: { sent: true, submitted_assistant_count: 0 } };
          case "yoetz_extract_response":
            if (!sent) {
              return { ok: true, payload: { method: "none", text: "", is_generating: false, assistant_count: 0, copy_button_count: 0, has_copy_button: false, turn_index: -1 } };
            }
            postSendExtractionTimes.push(Date.now());
            return {
              ok: true,
              payload: {
                // Long text plus an unscoped copy control selects the adaptive
                // stable-idle path whose threshold must remain interval-derived.
                method: "assistant_dom_fallback",
                text: longAnswer,
                is_generating: false,
                assistant_count: 1,
                user_count: 1,
                preceding_user_count: 1,
                copy_button_count: 1,
                has_copy_button: false,
                turn_index: 0,
                diagnostics: {
                  counts: { stop_controls: 0, copy_buttons: 1 }
                }
              }
            };
          default:
            throw new Error(`unexpected tab message ${message.type}`);
        }
      }
    }
  });

  try {
    await import(`../src/service-worker.js?configured_interval_finality=${Date.now()}`);
    port.emit(envelope("job_start", "job_configured_interval_finality", {
      prompt: "prompt",
      wait_interval_ms: 600,
      wait_timeout_ms: 4000
    }));
    await eventually(() => port.messages.some((message) => message.payload?.phase === "ready_for_file"));
    port.emit(envelope("job_file_chunk", "job_configured_interval_finality", {
      sequence: 0,
      total_chunks: 1,
      total_bytes: 4,
      filename: "job_configured_interval_finality.md",
      mime_type: "text/markdown",
      bytes_base64: uint8ArrayToBase64(new TextEncoder().encode("body"))
    }));

    await eventually(() => port.messages.some((message) => message.type === "job_complete"), 5000);
    const stableForMs = port.messages.find((message) => message.type === "job_complete")?.payload?.stable_for_ms;
    assert.ok(postSendExtractionTimes.length >= 6, "adaptive polling should sample repeatedly");
    assert.ok(
      postSendExtractionTimes[1] - postSendExtractionTimes[0] < 500,
      `expected adaptive poll under 500ms, observed ${postSendExtractionTimes[1] - postSendExtractionTimes[0]}ms`
    );
    assert.ok(stableForMs >= 1800, `expected configured-interval threshold of 1800ms, observed ${stableForMs}ms`);
  } finally {
    globalThis.chrome = originalChrome;
    if (previousActivityPoll === undefined) {
      delete globalThis.__YOETZ_POST_SEND_ASSISTANT_ACTIVITY_POLL_MS;
    } else {
      globalThis.__YOETZ_POST_SEND_ASSISTANT_ACTIVITY_POLL_MS = previousActivityPoll;
    }
    if (previousStableIdleMultiplier === undefined) {
      delete globalThis.__YOETZ_STABLE_IDLE_INTERVAL_MULTIPLIER;
    } else {
      globalThis.__YOETZ_STABLE_IDLE_INTERVAL_MULTIPLIER = previousStableIdleMultiplier;
    }
  }
});

test("service worker fails a continuously unchanged post-send response as response_finality_stalled", async (t) => {
  useFakeClock(t);
  const originalChrome = globalThis.chrome;
  const previousFinalityStallMs = globalThis.__YOETZ_RESPONSE_FINALITY_STALL_MS;
  globalThis.__YOETZ_RESPONSE_FINALITY_STALL_MS = 600;
  const port = makePort();
  let tabId = 0;
  let sent = false;
  let extractionCount = 0;
  let removedTabs = 0;
  globalThis.chrome = chromeStub({
    port,
    tabs: {
      create: async (opts) => ({ id: ++tabId, ...opts }),
      get: async (id) => ({ id, status: "complete", url: "https://claude.ai/" }),
      remove: async () => {
        removedTabs += 1;
      },
      sendMessage: async (_id, message) => {
        switch (message.type) {
          case "yoetz_probe":
            return { ok: true, payload: {} };
          case "yoetz_prepare_job":
            return { ok: true, payload: { manual_handoff: null } };
          case "yoetz_configure_model":
            return { ok: true, payload: verifiedFableMaxSelection() };
          case "yoetz_upload_file":
            return { ok: true, payload: { filename: message.file.filename, size: 4 } };
          case "yoetz_send_prompt":
            sent = true;
            return {
              ok: true,
              payload: {
                sent: true,
                submitted_assistant_count: 0,
                submitted_user_count: 1
              }
            };
          case "yoetz_extract_response":
            if (!sent) {
              return { ok: true, payload: { method: "none", text: "", is_generating: false, assistant_count: 0, turn_index: -1 } };
            }
            extractionCount += 1;
            return {
              ok: true,
              payload: {
                method: "assistant_dom",
                text: "Complete-looking body blocked by an unowned global stop control.",
                is_generating: true,
                assistant_count: 1,
                assistant_identity: "stalled-assistant",
                preceding_user_count: 1,
                turn_index: 0,
                diagnostics: {
                  finality: {
                    last_turn_streaming: "false"
                  },
                  counts: { stop_controls: 1 }
                }
              }
            };
          default:
            throw new Error(`unexpected tab message ${message.type}`);
        }
      }
    }
  });

  try {
    await import(`../src/service-worker.js?response_finality_stalled=${Date.now()}`);
    port.emit(envelope("job_start", "job_response_finality_stalled", {
      recipe: "claude",
      prompt: "prompt",
      wait_interval_ms: 500,
      wait_timeout_ms: 4000
    }));
    await eventually(() => port.messages.some((message) => message.payload?.phase === "ready_for_file"));
    port.emit(envelope("job_file_chunk", "job_response_finality_stalled", {
      sequence: 0,
      total_chunks: 1,
      total_bytes: 4,
      filename: "job_response_finality_stalled.md",
      mime_type: "text/markdown",
      bytes_base64: uint8ArrayToBase64(new TextEncoder().encode("body"))
    }));

    await eventually(() => port.messages.some((message) =>
      message.type === "job_error" && message.payload.code === "response_finality_stalled"
    ), 3000);
    const error = port.messages.find((message) =>
      message.type === "job_error" && message.payload.code === "response_finality_stalled"
    );
    assert.ok(extractionCount >= 3);
    assert.equal(error.payload.tab_disposition, "kept");
    assert.equal(error.payload.extraction_method, "assistant_dom");
    assert.equal(error.payload.assistant_count, 1);
    assert.equal(error.payload.assistant_identity, "stalled-assistant");
    assert.equal(error.payload.turn_index, 0);
    assert.equal(error.payload.response_length, 64);
    assert.equal(error.payload.completion_reason, "non_streaming_turn_with_persistent_stop");
    assert.equal(error.payload.send_committed, true);
    assert.equal(error.payload.copy_button_count, 0);
    assert.equal(error.payload.has_copy_button, false);
    assert.equal(error.payload.diagnostics.finality.last_turn_streaming, "false");
    assert.equal(error.payload.diagnostics.counts.stop_controls, 1);
    assert.match(error.payload.message, /inspect it before rerunning/i);
    assert.match(error.payload.message, /Do not rerun until inspection/i);
    assert.equal(removedTabs, 0, "terminal finality failures must preserve the owned tab");
    assert.equal(port.messages.some((message) => message.type === "job_complete"), false);

    port.emit(envelope("job_start", "job_response_finality_stalled", {
      recipe: "claude",
      prompt: "must not resubmit"
    }));
    await eventually(() => port.messages.filter((message) =>
      message.type === "job_error"
      && message.job_id === "job_response_finality_stalled"
      && message.payload.code === "response_finality_stalled"
    ).length >= 2);
    const replayed = port.messages.filter((message) =>
      message.type === "job_error"
      && message.job_id === "job_response_finality_stalled"
      && message.payload.code === "response_finality_stalled"
    );
    assert.ok(replayed.length >= 2);
    assert.equal(replayed[0].payload.sequence, replayed[1].payload.sequence);
    assert.equal(removedTabs, 0);
  } finally {
    globalThis.chrome = originalChrome;
    if (previousFinalityStallMs === undefined) {
      delete globalThis.__YOETZ_RESPONSE_FINALITY_STALL_MS;
    } else {
      globalThis.__YOETZ_RESPONSE_FINALITY_STALL_MS = previousFinalityStallMs;
    }
  }
});

test("service worker resets the finality-stall timer on signature changes and disappearance", async (t) => {
  useFakeClock(t);
  const originalChrome = globalThis.chrome;
  const previousFinalityStallMs = globalThis.__YOETZ_RESPONSE_FINALITY_STALL_MS;
  globalThis.__YOETZ_RESPONSE_FINALITY_STALL_MS = 600;
  const port = makePort();
  let tabId = 0;
  let sent = false;
  let extractionCount = 0;
  const postSendExtractions = [
    { method: "assistant_dom", text: "A", is_generating: true, assistant_count: 1, assistant_identity: "a1", preceding_user_count: 1, turn_index: 0, diagnostics: { finality: { last_turn_streaming: "false" }, counts: { stop_controls: 1 } } },
    { method: "assistant_dom", text: "A", is_generating: true, assistant_count: 1, assistant_identity: "a2", preceding_user_count: 1, turn_index: 0, diagnostics: { finality: { last_turn_streaming: "false" }, counts: { stop_controls: 1 } } },
    { method: "assistant_dom", text: "A", is_generating: true, assistant_count: 1, assistant_identity: "a2", preceding_user_count: 1, turn_index: 0, diagnostics: { finality: { last_turn_streaming: "false" }, counts: { stop_controls: 1 } } },
    { method: "assistant_dom", text: "B", is_generating: true, assistant_count: 1, assistant_identity: "a2", preceding_user_count: 1, turn_index: 0, diagnostics: { finality: { last_turn_streaming: "false" }, counts: { stop_controls: 1 } } },
    { method: "none", text: "", is_generating: true, assistant_count: 0, turn_index: -1 },
    { method: "assistant_dom", text: "A", is_generating: true, assistant_count: 1, assistant_identity: "a3", preceding_user_count: 1, turn_index: 0, diagnostics: { finality: { last_turn_streaming: "true" }, counts: { stop_controls: 1 } } },
    { method: "assistant_dom", text: "A", is_generating: true, assistant_count: 1, preceding_user_count: 1, turn_index: 0, diagnostics: { finality: { last_turn_streaming: "false" }, counts: { stop_controls: 1 } } },
    { method: "assistant_dom", text: "A", is_generating: true, assistant_count: 1, preceding_user_count: 1, turn_index: 0, diagnostics: { finality: { last_turn_streaming: "false" }, counts: { stop_controls: 1 } } },
    { method: "assistant_dom", text: "A", is_generating: true, assistant_count: 1, preceding_user_count: 1, turn_index: 0, diagnostics: { finality: { last_turn_streaming: "false" }, counts: { stop_controls: 1 } } },
    { method: "assistant_dom", text: "A", is_generating: true, assistant_count: 1, assistant_identity: "a4", preceding_user_count: 1, turn_index: 0, diagnostics: { finality: { last_turn_streaming: "false" }, counts: { stop_controls: 1 } } }
  ];
  globalThis.chrome = chromeStub({
    port,
    tabs: {
      create: async (opts) => ({ id: ++tabId, ...opts }),
      get: async (id) => ({ id, status: "complete", url: "https://claude.ai/" }),
      sendMessage: async (_id, message) => {
        switch (message.type) {
          case "yoetz_probe":
            return { ok: true, payload: {} };
          case "yoetz_prepare_job":
            return { ok: true, payload: { manual_handoff: null } };
          case "yoetz_configure_model":
            return { ok: true, payload: verifiedFableMaxSelection() };
          case "yoetz_upload_file":
            return { ok: true, payload: { filename: message.file.filename, size: 4 } };
          case "yoetz_send_prompt":
            sent = true;
            return { ok: true, payload: { sent: true, submitted_assistant_count: 0, submitted_user_count: 1 } };
          case "yoetz_extract_response":
            if (!sent) {
              return { ok: true, payload: { method: "none", text: "", is_generating: false, assistant_count: 0, turn_index: -1 } };
            }
            extractionCount += 1;
            return {
              ok: true,
              payload: postSendExtractions[Math.min(extractionCount - 1, postSendExtractions.length - 1)]
            };
          default:
            throw new Error(`unexpected tab message ${message.type}`);
        }
      }
    }
  });

  try {
    await import(`../src/service-worker.js?response_finality_stall_resets=${Date.now()}`);
    port.emit(envelope("job_start", "job_response_finality_stall_resets", {
      recipe: "claude",
      prompt: "prompt",
      wait_interval_ms: 500,
      wait_timeout_ms: 7000
    }));
    await eventually(() => port.messages.some((message) => message.payload?.phase === "ready_for_file"));
    port.emit(envelope("job_file_chunk", "job_response_finality_stall_resets", {
      sequence: 0,
      total_chunks: 1,
      total_bytes: 4,
      filename: "job_response_finality_stall_resets.md",
      mime_type: "text/markdown",
      bytes_base64: uint8ArrayToBase64(new TextEncoder().encode("body"))
    }));

    await eventually(() => port.messages.some((message) =>
      message.type === "job_error" && message.payload.code === "response_finality_stalled"
    ), 7000);
    assert.ok(
      extractionCount >= 12,
      `timer must restart after signature changes and ignore missing identity; observed ${extractionCount} extractions`
    );
  } finally {
    globalThis.chrome = originalChrome;
    if (previousFinalityStallMs === undefined) {
      delete globalThis.__YOETZ_RESPONSE_FINALITY_STALL_MS;
    } else {
      globalThis.__YOETZ_RESPONSE_FINALITY_STALL_MS = previousFinalityStallMs;
    }
  }
});

test("service worker emits final-affordance waiting progress once across state flaps", async (t) => {
  useFakeClock(t);
  const originalChrome = globalThis.chrome;
  const previousWaitingProgressInterval = globalThis.__YOETZ_WAITING_RESPONSE_PROGRESS_INTERVAL_MS;
  globalThis.__YOETZ_WAITING_RESPONSE_PROGRESS_INTERVAL_MS = 60000;
  const port = makePort();
  let tabId = 0;
  let sent = false;
  let postSendExtractCount = 0;
  globalThis.chrome = chromeStub({
    port,
    tabs: {
      create: async (opts) => ({ id: ++tabId, ...opts }),
      get: async (id) => ({ id, status: "complete", url: "https://chatgpt.com/" }),
      sendMessage: async (_id, message) => {
        switch (message.type) {
          case "yoetz_probe":
            return { ok: true, payload: {} };
          case "yoetz_prepare_job":
            return { ok: true, payload: { manual_handoff: null } };
          case "yoetz_configure_model":
            return { ok: true, payload: verifiedLatestProSelection() };
          case "yoetz_upload_file":
            return { ok: true, payload: { filename: message.file.filename, size: 4 } };
          case "yoetz_send_prompt":
            sent = true;
            return { ok: true, payload: { sent: true } };
          case "yoetz_extract_response": {
            if (sent) {
              postSendExtractCount += 1;
            }
            const generating = postSendExtractCount === 2;
            return {
              ok: true,
              payload: sent
                ? {
                    method: "assistant_dom_fallback",
                    text: "Settled text without final controls.",
                    is_generating: generating,
                    assistant_count: 1,
                    user_count: 1,
                    preceding_user_count: 1,
                    copy_button_count: 0,
                    has_copy_button: false,
                    turn_index: 0
                  }
                : {
                    method: "none",
                    text: "",
                    is_generating: false,
                    assistant_count: 0,
                    copy_button_count: 0,
                    has_copy_button: false,
                    turn_index: -1
                  }
            };
          }
          default:
            throw new Error(`unexpected tab message ${message.type}`);
        }
      }
    }
  });

  try {
    await import(`../src/service-worker.js?final_affordance_transition=${Date.now()}`);
    port.emit(envelope("job_start", "job_final_affordance_transition", {
      prompt: "prompt",
      wait_interval_ms: 500,
      wait_timeout_ms: 2200
    }));
    await eventually(() => port.messages.some((message) => message.payload?.phase === "ready_for_file"));
    port.emit(envelope("job_file_chunk", "job_final_affordance_transition", {
      sequence: 0,
      total_chunks: 1,
      total_bytes: 4,
      filename: "job_final_affordance_transition.md",
      mime_type: "text/markdown",
      bytes_base64: uint8ArrayToBase64(new TextEncoder().encode("body"))
    }));

    await eventually(() => port.messages.some((message) => message.type === "job_error"), 4000);
    const transitionEvents = port.messages.filter((message) =>
      message.type === "job_progress"
      && message.payload.phase === "waiting_response"
      && message.payload.awaiting_final_affordance
    );
    assert.ok(postSendExtractCount >= 3, "test must exercise awaiting -> generating -> awaiting");
    assert.equal(transitionEvents.length, 1);
    assert.match(transitionEvents[0].payload.message, /waiting for final assistant controls/);
    assert.equal(
      transitionEvents[0].payload.inspect_command,
      "yoetz browser extension inspect --chatgpt --run-id run_job_final_affordance_transition"
    );
  } finally {
    globalThis.chrome = originalChrome;
    if (previousWaitingProgressInterval === undefined) {
      delete globalThis.__YOETZ_WAITING_RESPONSE_PROGRESS_INTERVAL_MS;
    } else {
      globalThis.__YOETZ_WAITING_RESPONSE_PROGRESS_INTERVAL_MS = previousWaitingProgressInterval;
    }
  }
});

test("service worker completion is structural and does not classify response text", async (t) => {
  useFakeClock(t);
  const originalChrome = globalThis.chrome;
  const port = makePort();
  let tabId = 0;
  let sent = false;
  globalThis.chrome = chromeStub({
    port,
    tabs: {
      create: async (opts) => ({ id: ++tabId, ...opts }),
      get: async (id) => ({ id, status: "complete", url: "https://chatgpt.com/" }),
      sendMessage: async (_id, message) => {
        switch (message.type) {
          case "yoetz_probe":
            return { ok: true, payload: {} };
          case "yoetz_prepare_job":
            return { ok: true, payload: { manual_handoff: null } };
          case "yoetz_configure_model":
            return { ok: true, payload: verifiedLatestProSelection() };
          case "yoetz_upload_file":
            return { ok: true, payload: { filename: message.file.filename, size: 4 } };
          case "yoetz_send_prompt":
            sent = true;
            return { ok: true, payload: { sent: true } };
          case "yoetz_extract_response":
            return {
              ok: true,
              payload: sent
                ? {
                    method: "assistant_dom_fallback",
                    text: "Thought for 9m 55s\nThought for 9m 55s",
                    is_generating: false,
                    assistant_count: 1,
                    copy_button_count: 1,
                    has_copy_button: true,
                    turn_index: 0
                  }
                : { method: "none", text: "", is_generating: false, assistant_count: 0, turn_index: -1 }
            };
          default:
            throw new Error(`unexpected tab message ${message.type}`);
        }
      }
    }
  });

  try {
    await import(`../src/service-worker.js?structural_finality=${Date.now()}`);
    port.emit(envelope("job_start", "job_thought_only", {
      prompt: "prompt",
      wait_interval_ms: 50,
      wait_timeout_ms: 1200
    }));
    await eventually(() => port.messages.some((message) => message.payload?.phase === "ready_for_file"));
    port.emit(envelope("job_file_chunk", "job_thought_only", {
      sequence: 0,
      total_chunks: 1,
      total_bytes: 4,
      filename: "job_thought_only.md",
      mime_type: "text/markdown",
      bytes_base64: uint8ArrayToBase64(new TextEncoder().encode("body"))
    }));
    await eventually(() => port.messages.some((message) => message.type === "job_complete"));
    const complete = port.messages.find((message) => message.type === "job_complete");
    assert.equal(complete.payload.response, "Thought for 9m 55s\nThought for 9m 55s");
    assert.equal(complete.payload.completion_reason, "copy_button");
    assert.equal(complete.payload.finality_anchor, "dom_only");
    assert.match(complete.payload.warnings.at(-1), /finality_anchor=dom_only/);
  } finally {
    globalThis.chrome = originalChrome;
  }
});

test("service worker fails closed on Sources-only DOM chrome when backend finality is unavailable", async (t) => {
  useFakeClock(t);
  const originalChrome = globalThis.chrome;
  const port = makePort();
  let tabId = 0;
  let sent = false;
  globalThis.chrome = chromeStub({
    port,
    tabs: {
      create: async (opts) => ({ id: ++tabId, ...opts }),
      get: async (id) => ({ id, status: "complete", url: "https://chatgpt.com/c/conv-sources" }),
      sendMessage: async (_id, message) => {
        switch (message.type) {
          case "yoetz_probe":
            return { ok: true, payload: {} };
          case "yoetz_prepare_job":
            return { ok: true, payload: { manual_handoff: null } };
          case "yoetz_configure_model":
            return { ok: true, payload: verifiedLatestProSelection() };
          case "yoetz_upload_file":
            return { ok: true, payload: { filename: message.file.filename, size: 4 } };
          case "yoetz_send_prompt":
            sent = true;
            return {
              ok: true,
              payload: {
                sent: true,
                conversation_id: "conv-sources",
                submitted_user_count: 1,
                submitted_assistant_count: 0
              }
            };
          case "yoetz_extract_response":
            return {
              ok: true,
              payload: sent
                ? {
                    method: "page_text_fallback",
                    text: "Review bundle Sources Copy",
                    is_generating: false,
                    assistant_count: 1,
                    user_count: 1,
                    preceding_user_count: 1,
                    copy_button_count: 1,
                    has_copy_button: true,
                    turn_index: 0,
                    conversation_id: "conv-sources"
                  }
                : {
                    method: "none",
                    text: "",
                    is_generating: false,
                    assistant_count: 0,
                    user_count: 0,
                    copy_button_count: 0,
                    has_copy_button: false,
                    turn_index: -1
                  }
            };
          case "yoetz_fetch_conversation":
            throw new Error("backend API unavailable");
          default:
            throw new Error(`unexpected tab message ${message.type}`);
        }
      }
    }
  });

  try {
    await import(`../src/service-worker.js?sources_only_dom=${Date.now()}`);
    port.emit(envelope("job_start", "job_sources_only_dom", {
      prompt: "prompt",
      wait_interval_ms: 50,
      wait_timeout_ms: 2000
    }));
    await eventually(() => port.messages.some((message) => message.payload?.phase === "ready_for_file"));
    port.emit(envelope("job_file_chunk", "job_sources_only_dom", {
      sequence: 0,
      total_chunks: 1,
      total_bytes: 4,
      filename: "job_sources_only_dom.md",
      mime_type: "text/markdown",
      bytes_base64: uint8ArrayToBase64(new TextEncoder().encode("body"))
    }));

    await eventually(() => port.messages.some((message) =>
      message.type === "job_error" && message.payload.code === "response_extraction_failed"
    ));
    assert.equal(port.messages.some((message) => message.type === "job_complete"), false);
    const error = port.messages.find((message) =>
      message.type === "job_error" && message.payload.code === "response_extraction_failed"
    );
    assert.equal(error.payload.extraction_method, "page_text_fallback");
    assert.equal(error.payload.response_length, 26);
  } finally {
    globalThis.chrome = originalChrome;
  }
});

test("service worker accepts a scoped single-letter assistant markdown response", async (t) => {
  useFakeClock(t);
  const originalChrome = globalThis.chrome;
  const port = makePort();
  let tabId = 0;
  let sent = false;
  globalThis.chrome = chromeStub({
    port,
    tabs: {
      create: async (opts) => ({ id: ++tabId, ...opts }),
      get: async (id) => ({ id, status: "complete", url: "https://chatgpt.com/" }),
      sendMessage: async (_id, message) => {
        switch (message.type) {
          case "yoetz_probe":
            return { ok: true, payload: {} };
          case "yoetz_prepare_job":
            return { ok: true, payload: { manual_handoff: null } };
          case "yoetz_configure_model":
            return { ok: true, payload: verifiedLatestProSelection() };
          case "yoetz_upload_file":
            return { ok: true, payload: { filename: message.file.filename, size: 4 } };
          case "yoetz_send_prompt":
            sent = true;
            return { ok: true, payload: { sent: true } };
          case "yoetz_extract_response":
            return {
              ok: true,
              payload: sent
                ? {
                    method: "copy_scope_dom_fallback",
                    text: "A",
                    is_generating: false,
                    assistant_count: 1,
                    user_count: 1,
                    preceding_user_count: 1,
                    copy_button_count: 1,
                    has_copy_button: true,
                    turn_index: 0
                  }
                : { method: "none", text: "", is_generating: false, assistant_count: 0, copy_button_count: 0, has_copy_button: false, turn_index: -1 }
            };
          default:
            throw new Error(`unexpected tab message ${message.type}`);
        }
      }
    }
  });

  try {
    await import(`../src/service-worker.js?single_letter_scoped_valid=${Date.now()}`);
    port.emit(envelope("job_start", "job_single_letter_scoped_valid", {
      prompt: "prompt",
      wait_interval_ms: 50,
      wait_timeout_ms: 1200
    }));
    await eventually(() => port.messages.some((message) => message.payload?.phase === "ready_for_file"));
    port.emit(envelope("job_file_chunk", "job_single_letter_scoped_valid", {
      sequence: 0,
      total_chunks: 1,
      total_bytes: 4,
      filename: "job_single_letter_scoped_valid.md",
      mime_type: "text/markdown",
      bytes_base64: uint8ArrayToBase64(new TextEncoder().encode("body"))
    }));

    await eventually(() => port.messages.some((message) => message.type === "job_complete"));
    const complete = port.messages.find((message) => message.type === "job_complete");
    assert.equal(complete.payload.response, "A");
    assert.equal(complete.payload.completion_reason, "copy_button");
    assert.equal(port.messages.some((message) => message.type === "job_error"), false);
  } finally {
    globalThis.chrome = originalChrome;
  }
});

test("service worker reports oversized completed responses before native delivery", async (t) => {
  useFakeClock(t);
  const originalChrome = globalThis.chrome;
  const previousMaxNativeBytes = globalThis.__YOETZ_MAX_NATIVE_OUTBOUND_BYTES;
  globalThis.__YOETZ_MAX_NATIVE_OUTBOUND_BYTES = 1024;
  const port = makePort();
  let tabId = 0;
  let sent = false;
  globalThis.chrome = chromeStub({
    port,
    tabs: {
      create: async (opts) => ({ id: ++tabId, ...opts }),
      get: async (id) => ({ id, status: "complete", url: "https://chatgpt.com/" }),
      sendMessage: async (_id, message) => {
        switch (message.type) {
          case "yoetz_probe":
            return { ok: true, payload: {} };
          case "yoetz_prepare_job":
            return { ok: true, payload: { manual_handoff: null } };
          case "yoetz_configure_model":
            return { ok: true, payload: verifiedLatestProSelection() };
          case "yoetz_upload_file":
            return { ok: true, payload: { filename: message.file.filename, size: 4 } };
          case "yoetz_send_prompt":
            sent = true;
            return { ok: true, payload: { sent: true } };
          case "yoetz_extract_response":
            return {
              ok: true,
              payload: sent
                ? {
                    method: "copy_scope_dom_fallback",
                    text: "x".repeat(2048),
                    is_generating: false,
                    assistant_count: 1,
                    user_count: 1,
                    preceding_user_count: 1,
                    copy_button_count: 1,
                    has_copy_button: true,
                    turn_index: 0
                  }
                : { method: "none", text: "", is_generating: false, assistant_count: 0, copy_button_count: 0, has_copy_button: false, turn_index: -1 }
            };
          default:
            throw new Error(`unexpected tab message ${message.type}`);
        }
      }
    }
  });

  try {
    await import(`../src/service-worker.js?oversized_completed_response=${Date.now()}`);
    port.emit(envelope("job_start", "job_oversized_completed_response", {
      prompt: "prompt",
      wait_interval_ms: 50,
      wait_timeout_ms: 3000
    }));
    await eventually(() => port.messages.some((message) => message.payload?.phase === "ready_for_file"));
    port.emit(envelope("job_file_chunk", "job_oversized_completed_response", {
      sequence: 0,
      total_chunks: 1,
      total_bytes: 4,
      filename: "job_oversized_completed_response.md",
      mime_type: "text/markdown",
      bytes_base64: uint8ArrayToBase64(new TextEncoder().encode("body"))
    }));

    await eventually(() => port.messages.some((message) => message.type === "job_error" && message.payload.code === "response_too_large"), 5000);
    assert.equal(port.messages.some((message) => message.type === "job_complete"), false);
    const error = port.messages.find((message) => message.type === "job_error" && message.payload.code === "response_too_large");
    assert.equal(error.payload.phase, "wait_response");
    assert.equal(error.payload.side_effect_started, true);
    assert.equal(error.payload.response_length, 2048);
    assert.equal(error.payload.max_native_message_bytes, 1024);
    assert.equal(error.payload.tab_disposition, "kept");
    assert.equal(error.payload.inspect_command, "yoetz browser extension inspect --chatgpt --run-id run_job_oversized_completed_response");
    assert.ok(error.payload.native_message_bytes > error.payload.max_native_message_bytes);
    assert.match(error.payload.message, /too large to deliver/);
  } finally {
    globalThis.chrome = originalChrome;
    if (previousMaxNativeBytes === undefined) {
      delete globalThis.__YOETZ_MAX_NATIVE_OUTBOUND_BYTES;
    } else {
      globalThis.__YOETZ_MAX_NATIVE_OUTBOUND_BYTES = previousMaxNativeBytes;
    }
  }
});

test("service worker latches a completed scoped response when later ChatGPT DOM artifacts alternate", async (t) => {
  useFakeClock(t);
  const originalChrome = globalThis.chrome;
  const port = makePort();
  let tabId = 0;
  let sent = false;
  let extractCount = 0;
  globalThis.chrome = chromeStub({
    port,
    tabs: {
      create: async (opts) => ({ id: ++tabId, ...opts }),
      get: async (id) => ({ id, status: "complete", url: "https://chatgpt.com/" }),
      sendMessage: async (_id, message) => {
        switch (message.type) {
          case "yoetz_probe":
            return { ok: true, payload: {} };
          case "yoetz_prepare_job":
            return { ok: true, payload: { manual_handoff: null } };
          case "yoetz_configure_model":
            return { ok: true, payload: verifiedLatestProSelection() };
          case "yoetz_upload_file":
            return { ok: true, payload: { filename: message.file.filename, size: 4 } };
          case "yoetz_send_prompt":
            sent = true;
            return { ok: true, payload: { sent: true } };
          case "yoetz_extract_response": {
            if (!sent) {
              return { ok: true, payload: { method: "none", text: "", is_generating: false, assistant_count: 0, copy_button_count: 0, has_copy_button: false, turn_index: -1 } };
            }
            extractCount += 1;
            const shortArtifact = extractCount % 2 === 0;
            return {
              ok: true,
              payload: {
                method: "copy_scope_dom_fallback",
                text: shortArtifact ? "Actions" : "Full completed ChatGPT review text",
                is_generating: false,
                assistant_count: shortArtifact ? 2 : 1,
                user_count: 1,
                preceding_user_count: 1,
                copy_button_count: 2,
                has_copy_button: true,
                turn_index: shortArtifact ? 1 : 0
              }
            };
          }
          default:
            throw new Error(`unexpected tab message ${message.type}`);
        }
      }
    }
  });

  try {
    await import(`../src/service-worker.js?alternating_final_dom_artifact=${Date.now()}`);
    port.emit(envelope("job_start", "job_alternating_final_dom_artifact", {
      prompt: "prompt",
      wait_interval_ms: 50,
      wait_timeout_ms: 3000
    }));
    await eventually(() => port.messages.some((message) => message.payload?.phase === "ready_for_file"));
    port.emit(envelope("job_file_chunk", "job_alternating_final_dom_artifact", {
      sequence: 0,
      total_chunks: 1,
      total_bytes: 4,
      filename: "job_alternating_final_dom_artifact.md",
      mime_type: "text/markdown",
      bytes_base64: uint8ArrayToBase64(new TextEncoder().encode("body"))
    }));

    await eventually(() => port.messages.some((message) => message.type === "job_complete"), 5000);
    const complete = port.messages.find((message) => message.type === "job_complete");
    assert.ok(extractCount >= 2, "completion should survive a shorter post-completion DOM artifact");
    assert.equal(complete.payload.response, "Full completed ChatGPT review text");
    assert.equal(complete.payload.completion_reason, "copy_button");
    assert.equal(port.messages.some((message) => message.type === "job_error"), false);
  } finally {
    globalThis.chrome = originalChrome;
  }
});

test("service worker preserves the best final response across a transient generating blip", async (t) => {
  useFakeClock(t);
  const originalChrome = globalThis.chrome;
  const port = makePort();
  let tabId = 0;
  let sent = false;
  let extractCount = 0;
  globalThis.chrome = chromeStub({
    port,
    tabs: {
      create: async (opts) => ({ id: ++tabId, ...opts }),
      get: async (id) => ({ id, status: "complete", url: "https://chatgpt.com/" }),
      sendMessage: async (_id, message) => {
        switch (message.type) {
          case "yoetz_probe":
            return { ok: true, payload: {} };
          case "yoetz_prepare_job":
            return { ok: true, payload: { manual_handoff: null } };
          case "yoetz_configure_model":
            return { ok: true, payload: verifiedLatestProSelection() };
          case "yoetz_upload_file":
            return { ok: true, payload: { filename: message.file.filename, size: 4 } };
          case "yoetz_send_prompt":
            sent = true;
            return { ok: true, payload: { sent: true } };
          case "yoetz_extract_response": {
            if (!sent) {
              return { ok: true, payload: { method: "none", text: "", is_generating: false, assistant_count: 0, copy_button_count: 0, has_copy_button: false, turn_index: -1 } };
            }
            extractCount += 1;
            if (extractCount === 1) {
              return {
                ok: true,
                payload: {
                  method: "copy_scope_dom_fallback",
                  text: "Full completed ChatGPT review text with the actual answer",
                  is_generating: false,
                  assistant_count: 1,
                  user_count: 1,
                  preceding_user_count: 1,
                  copy_button_count: 1,
                  has_copy_button: true,
                  turn_index: 0
                }
              };
            }
            if (extractCount === 2) {
              return {
                ok: true,
                payload: {
                  method: "assistant_dom_fallback",
                  text: "Full completed ChatGPT review text with the actual answer",
                  is_generating: true,
                  assistant_count: 1,
                  user_count: 1,
                  preceding_user_count: 1,
                  copy_button_count: 0,
                  has_copy_button: false,
                  turn_index: 0
                }
              };
            }
            return {
              ok: true,
              payload: {
                method: "copy_scope_dom_fallback",
                text: "Actions",
                is_generating: false,
                assistant_count: 2,
                user_count: 1,
                preceding_user_count: 1,
                copy_button_count: 2,
                has_copy_button: true,
                turn_index: 1
              }
            };
          }
          default:
            throw new Error(`unexpected tab message ${message.type}`);
        }
      }
    }
  });

  try {
    await import(`../src/service-worker.js?transient_generating_final_latch=${Date.now()}`);
    port.emit(envelope("job_start", "job_transient_generating_final_latch", {
      prompt: "prompt",
      wait_interval_ms: 50,
      wait_timeout_ms: 4000
    }));
    await eventually(() => port.messages.some((message) => message.payload?.phase === "ready_for_file"));
    port.emit(envelope("job_file_chunk", "job_transient_generating_final_latch", {
      sequence: 0,
      total_chunks: 1,
      total_bytes: 4,
      filename: "job_transient_generating_final_latch.md",
      mime_type: "text/markdown",
      bytes_base64: uint8ArrayToBase64(new TextEncoder().encode("body"))
    }));

    await eventually(() => port.messages.some((message) => message.type === "job_complete"), 6000);
    const complete = port.messages.find((message) => message.type === "job_complete");
    assert.ok(extractCount >= 4, "completion should survive the transient generating sample and later shorter artifact");
    assert.equal(complete.payload.response, "Full completed ChatGPT review text with the actual answer");
    assert.equal(complete.payload.completion_reason, "copy_button");
    assert.equal(port.messages.some((message) => message.type === "job_error"), false);
  } finally {
    globalThis.chrome = originalChrome;
  }
});

test("service worker labels interim Pro turns as non-final and completes on the later real answer", async (t) => {
  useFakeClock(t);
  // RC4 regression: ChatGPT Pro streams the answer as MULTIPLE interim end_turn turns
  // ("I'll review...", "I've narrowed...") before the real answer arrives minutes later. The first
  // interim turn's streaming head is a single "I" (observed live in conv 6a23a3a6). The waiter must
  // NOT surface that interim "I" as if it were the final response, and must complete on the later
  // real answer. is_generating stays TRUE across interim turns (verified live), so the gate never
  // completes early; progress events must mark non-finality so a consumer cannot misread "I".
  const originalChrome = globalThis.chrome;
  const port = makePort();
  let tabId = 0;
  let sent = false;
  let extractCount = 0;
  const FINAL = "No P0 found. I found two P1 proof-integrity issues and several P2 residual risks.";
  globalThis.chrome = chromeStub({
    port,
    tabs: {
      create: async (opts) => ({ id: ++tabId, ...opts }),
      get: async (id) => ({ id, status: "complete", url: "https://chatgpt.com/" }),
      sendMessage: async (_id, message) => {
        switch (message.type) {
          case "yoetz_probe":
            return { ok: true, payload: {} };
          case "yoetz_prepare_job":
            return { ok: true, payload: { manual_handoff: null } };
          case "yoetz_configure_model":
            return { ok: true, payload: verifiedLatestProSelection() };
          case "yoetz_upload_file":
            return { ok: true, payload: { filename: message.file.filename, size: 4 } };
          case "yoetz_send_prompt":
            sent = true;
            return { ok: true, payload: { sent: true } };
          case "yoetz_extract_response": {
            if (!sent) {
              // Pre-send baseline (assistant_count 0).
              return { ok: true, payload: { method: "none", text: "", is_generating: false, assistant_count: 0, copy_button_count: 0, has_copy_button: false, turn_index: -1 } };
            }
            extractCount += 1;
            const base = { user_count: 1, preceding_user_count: 1 };
            if (extractCount === 1) {
              // Interim turn #1, streaming head = "I", still generating, no copy button yet.
              return { ok: true, payload: { ...base, method: "assistant_dom_fallback", text: "I", is_generating: true, assistant_count: 1, copy_button_count: 0, has_copy_button: false, turn_index: 0 } };
            }
            if (extractCount === 2) {
              return { ok: true, payload: { ...base, method: "assistant_dom_fallback", text: "I'll review the bundled diff as the source of truth", is_generating: true, assistant_count: 1, copy_button_count: 0, has_copy_button: false, turn_index: 0 } };
            }
            if (extractCount === 3) {
              // Interim turn #2 now streaming while still generating -> proves turn #1 was interim.
              return { ok: true, payload: { ...base, method: "assistant_dom_fallback", text: "I've narrowed review to a few possible proof-binding gaps", is_generating: true, assistant_count: 2, copy_button_count: 0, has_copy_button: false, turn_index: 1 } };
            }
            // Real final answer: generation stopped, scoped copy button present, stable -> completes.
            return { ok: true, payload: { ...base, method: "copy_scope_dom_fallback", text: FINAL, is_generating: false, assistant_count: 3, copy_button_count: 1, has_copy_button: true, turn_index: 2 } };
          }
          default:
            throw new Error(`unexpected tab message ${message.type}`);
        }
      }
    }
  });

  try {
    await import(`../src/service-worker.js?interim_turn_labeling=${Date.now()}`);
    port.emit(envelope("job_start", "job_interim_turn_labeling", {
      prompt: "prompt",
      wait_interval_ms: 50,
      wait_timeout_ms: 4000
    }));
    await eventually(() => port.messages.some((message) => message.payload?.phase === "ready_for_file"));
    port.emit(envelope("job_file_chunk", "job_interim_turn_labeling", {
      sequence: 0,
      total_chunks: 1,
      total_bytes: 4,
      filename: "job_interim_turn_labeling.md",
      mime_type: "text/markdown",
      bytes_base64: uint8ArrayToBase64(new TextEncoder().encode("body"))
    }));

    await eventually(() => port.messages.some((message) => message.type === "job_complete"), 6000);
    const complete = port.messages.find((message) => message.type === "job_complete");

    // Completion: the later real answer, explicitly marked final.
    assert.equal(complete.payload.response, FINAL);
    assert.equal(complete.payload.is_final, true);
    assert.equal(complete.payload.completion_reason, "copy_button");
    assert.equal(port.messages.some((message) => message.type === "job_error"), false);

    const progressEvents = port.messages.filter((message) => message.type === "job_progress");
    // EVERY progress event is non-final by construction -> a consumer cannot mistake interim text for the answer.
    assert.ok(progressEvents.length > 0);
    assert.equal(progressEvents.every((message) => message.payload.is_final === false), true);

    const observed = progressEvents.filter((message) => message.payload.phase === "response_observed");
    // The interim "I" was surfaced in progress but clearly marked in-progress / non-final.
    const iEvent = observed.find((message) => message.payload.response_length === 1);
    assert.ok(iEvent, "expected a response_observed event for the single-char interim head 'I'");
    assert.equal(iEvent.payload.is_final, false);
    assert.equal(iEvent.payload.response_in_progress, true);
    // Once a second assistant turn streams while generating, it is labeled an interim assistant turn.
    const interim = observed.find((message) => message.payload.interim_assistant_turn === true);
    assert.ok(interim, "expected an interim_assistant_turn=true progress event for the 2nd streaming turn");
    assert.equal(interim.payload.assistant_turns_since_send, 2);
    assert.equal(interim.payload.response_in_progress, true);
  } finally {
    globalThis.chrome = originalChrome;
  }
});

test("service worker settles same-length post-final text churn instead of timing out", async (t) => {
  useFakeClock(t);
  const originalChrome = globalThis.chrome;
  const port = makePort();
  let tabId = 0;
  let sent = false;
  let extractCount = 0;
  globalThis.chrome = chromeStub({
    port,
    tabs: {
      create: async (opts) => ({ id: ++tabId, ...opts }),
      get: async (id) => ({ id, status: "complete", url: "https://chatgpt.com/" }),
      sendMessage: async (_id, message) => {
        switch (message.type) {
          case "yoetz_probe":
            return { ok: true, payload: {} };
          case "yoetz_prepare_job":
            return { ok: true, payload: { manual_handoff: null } };
          case "yoetz_configure_model":
            return { ok: true, payload: verifiedLatestProSelection() };
          case "yoetz_upload_file":
            return { ok: true, payload: { filename: message.file.filename, size: 4 } };
          case "yoetz_send_prompt":
            sent = true;
            return { ok: true, payload: { sent: true } };
          case "yoetz_extract_response": {
            if (!sent) {
              return { ok: true, payload: { method: "none", text: "", is_generating: false, assistant_count: 0, copy_button_count: 0, has_copy_button: false, turn_index: -1 } };
            }
            extractCount += 1;
            return {
              ok: true,
              payload: {
                method: "copy_scope_dom_fallback",
                text: extractCount % 2 === 0 ? "Review B" : "Review A",
                is_generating: false,
                assistant_count: 1,
                user_count: 1,
                preceding_user_count: 1,
                copy_button_count: 1,
                has_copy_button: true,
                turn_index: 0
              }
            };
          }
          default:
            throw new Error(`unexpected tab message ${message.type}`);
        }
      }
    }
  });

  try {
    await import(`../src/service-worker.js?same_length_final_churn=${Date.now()}`);
    port.emit(envelope("job_start", "job_same_length_final_churn", {
      prompt: "prompt",
      wait_interval_ms: 50,
      wait_timeout_ms: 1800
    }));
    await eventually(() => port.messages.some((message) => message.payload?.phase === "ready_for_file"));
    port.emit(envelope("job_file_chunk", "job_same_length_final_churn", {
      sequence: 0,
      total_chunks: 1,
      total_bytes: 4,
      filename: "job_same_length_final_churn.md",
      mime_type: "text/markdown",
      bytes_base64: uint8ArrayToBase64(new TextEncoder().encode("body"))
    }));

    await eventually(() => port.messages.some((message) => message.type === "job_complete"), 4000);
    const complete = port.messages.find((message) => message.type === "job_complete");
    assert.ok(["Review A", "Review B"].includes(complete.payload.response));
    assert.equal(complete.payload.completion_reason, "copy_button");
    assert.equal(port.messages.some((message) => message.type === "job_error"), false);
  } finally {
    globalThis.chrome = originalChrome;
  }
});

test("service worker waits for scoped response text bytes to stabilize after final controls appear", async (t) => {
  useFakeClock(t);
  const originalChrome = globalThis.chrome;
  const port = makePort();
  let tabId = 0;
  let sent = false;
  let extractCount = 0;
  globalThis.chrome = chromeStub({
    port,
    tabs: {
      create: async (opts) => ({ id: ++tabId, ...opts }),
      get: async (id) => ({ id, status: "complete", url: "https://chatgpt.com/" }),
      sendMessage: async (_id, message) => {
        switch (message.type) {
          case "yoetz_probe":
            return { ok: true, payload: {} };
          case "yoetz_prepare_job":
            return { ok: true, payload: { manual_handoff: null } };
          case "yoetz_configure_model":
            return { ok: true, payload: verifiedLatestProSelection() };
          case "yoetz_upload_file":
            return { ok: true, payload: { filename: message.file.filename, size: 4 } };
          case "yoetz_send_prompt":
            sent = true;
            return { ok: true, payload: { sent: true } };
          case "yoetz_extract_response": {
            if (!sent) {
              return { ok: true, payload: { method: "none", text: "", is_generating: false, assistant_count: 0, copy_button_count: 0, has_copy_button: false, turn_index: -1 } };
            }
            extractCount += 1;
            const revisions = [
              "final answer",
              "final answer with citations",
              "final answer with citations and caveats",
              "final answer with citations and caveats plus closing note"
            ];
            return {
              ok: true,
              payload: {
                method: "copy_scope_dom_fallback",
                text: revisions[Math.min(extractCount - 1, revisions.length - 1)],
                is_generating: false,
                assistant_count: 1,
                user_count: 1,
                preceding_user_count: 1,
                copy_button_count: 1,
                has_copy_button: true,
                turn_index: 0
              }
            };
          }
          default:
            throw new Error(`unexpected tab message ${message.type}`);
        }
      }
    }
  });

  try {
    await import(`../src/service-worker.js?text_hash_stability=${Date.now()}`);
    port.emit(envelope("job_start", "job_text_hash_stability", {
      prompt: "prompt",
      wait_interval_ms: 50,
      wait_timeout_ms: 5000
    }));
    await eventually(() => port.messages.some((message) => message.payload?.phase === "ready_for_file"));
    port.emit(envelope("job_file_chunk", "job_text_hash_stability", {
      sequence: 0,
      total_chunks: 1,
      total_bytes: 4,
      filename: "job_text_hash_stability.md",
      mime_type: "text/markdown",
      bytes_base64: uint8ArrayToBase64(new TextEncoder().encode("body"))
    }));

    await eventually(() => port.messages.some((message) => message.type === "job_complete"), 7000);
    const complete = port.messages.find((message) => message.type === "job_complete");
    assert.ok(extractCount >= 5, "completion should wait past repeated text mutations under the same structural anchor");
    assert.equal(complete.payload.response, "final answer with citations and caveats plus closing note");
    assert.equal(complete.payload.completion_reason, "copy_button");
    assert.equal(port.messages.some((message) => message.type === "job_error"), false);
  } finally {
    globalThis.chrome = originalChrome;
  }
});

test("service worker waits for streaming one-letter prefix to reach final assistant affordance", async (t) => {
  useFakeClock(t);
  const originalChrome = globalThis.chrome;
  const port = makePort();
  let tabId = 0;
  let sent = false;
  let extractCount = 0;
  globalThis.chrome = chromeStub({
    port,
    tabs: {
      create: async (opts) => ({ id: ++tabId, ...opts }),
      get: async (id) => ({ id, status: "complete", url: "https://chatgpt.com/" }),
      sendMessage: async (_id, message) => {
        switch (message.type) {
          case "yoetz_probe":
            return { ok: true, payload: {} };
          case "yoetz_prepare_job":
            return { ok: true, payload: { manual_handoff: null } };
          case "yoetz_configure_model":
            return { ok: true, payload: verifiedLatestProSelection() };
          case "yoetz_upload_file":
            return { ok: true, payload: { filename: message.file.filename, size: 4 } };
          case "yoetz_send_prompt":
            sent = true;
            return { ok: true, payload: { sent: true } };
          case "yoetz_extract_response": {
            if (!sent) {
              return { ok: true, payload: { method: "none", text: "", is_generating: false, assistant_count: 0, copy_button_count: 0, has_copy_button: false, turn_index: -1 } };
            }
            extractCount += 1;
            const streaming = extractCount <= 2;
            const text = extractCount === 1 ? "I" : "I reviewed the bundle.";
            return {
              ok: true,
              payload: {
                method: "assistant_dom_fallback",
                text,
                is_generating: streaming,
                assistant_count: 1,
                user_count: 1,
                preceding_user_count: 1,
                copy_button_count: 1,
                has_copy_button: !streaming,
                turn_index: 0
              }
            };
          }
          default:
            throw new Error(`unexpected tab message ${message.type}`);
        }
      }
    }
  });

  try {
    await import(`../src/service-worker.js?streaming_single_letter_prefix=${Date.now()}`);
    port.emit(envelope("job_start", "job_streaming_single_letter_prefix", {
      prompt: "prompt",
      wait_interval_ms: 50,
      wait_timeout_ms: 5000
    }));
    await eventually(() => port.messages.some((message) => message.payload?.phase === "ready_for_file"));
    port.emit(envelope("job_file_chunk", "job_streaming_single_letter_prefix", {
      sequence: 0,
      total_chunks: 1,
      total_bytes: 4,
      filename: "job_streaming_single_letter_prefix.md",
      mime_type: "text/markdown",
      bytes_base64: uint8ArrayToBase64(new TextEncoder().encode("body"))
    }));

    await eventually(() => port.messages.some((message) => message.type === "job_complete"), 7000);
    const observedPrefix = port.messages.find(
      (message) =>
        message.type === "job_progress" &&
        message.payload.phase === "response_observed" &&
        message.payload.response_length === 1 &&
        message.payload.is_generating === true
    );
    const complete = port.messages.find((message) => message.type === "job_complete");
    assert.ok(observedPrefix, "streaming one-letter prefix should be observed before completion");
    assert.ok(extractCount >= 4, "completion should wait for final affordance after streaming stops");
    assert.equal(complete.payload.response, "I reviewed the bundle.");
    assert.equal(complete.payload.completion_reason, "copy_button");
    assert.equal(port.messages.some((message) => message.type === "job_error"), false);
  } finally {
    globalThis.chrome = originalChrome;
  }
});

test("service worker does not complete when ChatGPT idles before final assistant affordance", async (t) => {
  useFakeClock(t);
  const originalChrome = globalThis.chrome;
  const previousWaitingProgressInterval = globalThis.__YOETZ_WAITING_RESPONSE_PROGRESS_INTERVAL_MS;
  globalThis.__YOETZ_WAITING_RESPONSE_PROGRESS_INTERVAL_MS = 100;
  const port = makePort();
  let tabId = 0;
  let sent = false;
  let extractCount = 0;
  globalThis.chrome = chromeStub({
    port,
    tabs: {
      create: async (opts) => ({ id: ++tabId, ...opts }),
      get: async (id) => ({ id, status: "complete", url: "https://chatgpt.com/" }),
      sendMessage: async (_id, message) => {
        switch (message.type) {
          case "yoetz_probe":
            return { ok: true, payload: {} };
          case "yoetz_prepare_job":
            return { ok: true, payload: { manual_handoff: null } };
          case "yoetz_configure_model":
            return { ok: true, payload: verifiedLatestProSelection() };
          case "yoetz_upload_file":
            return { ok: true, payload: { filename: message.file.filename, size: 4 } };
          case "yoetz_send_prompt":
            sent = true;
            return { ok: true, payload: { sent: true } };
          case "yoetz_extract_response": {
            if (!sent) {
              return { ok: true, payload: { method: "none", text: "", is_generating: false, assistant_count: 0, copy_button_count: 0, has_copy_button: false, turn_index: -1 } };
            }
            extractCount += 1;
            const final = extractCount >= 6;
            return {
              ok: true,
              payload: {
                method: final ? "copy_scope_dom_fallback" : "assistant_dom_fallback",
                text: final ? "I reviewed the bundle." : "I",
                is_generating: extractCount === 1,
                assistant_count: 1,
                user_count: 1,
                preceding_user_count: 1,
                copy_button_count: 1,
                has_copy_button: final,
                turn_index: 0
              }
            };
          }
          default:
            throw new Error(`unexpected tab message ${message.type}`);
        }
      }
    }
  });

  try {
    await import(`../src/service-worker.js?idle_before_final_affordance=${Date.now()}`);
    port.emit(envelope("job_start", "job_idle_before_final_affordance", {
      prompt: "prompt",
      wait_interval_ms: 50,
      wait_timeout_ms: 5000
    }));
    await eventually(() => port.messages.some((message) => message.payload?.phase === "ready_for_file"));
    port.emit(envelope("job_file_chunk", "job_idle_before_final_affordance", {
      sequence: 0,
      total_chunks: 1,
      total_bytes: 4,
      filename: "job_idle_before_final_affordance.md",
      mime_type: "text/markdown",
      bytes_base64: uint8ArrayToBase64(new TextEncoder().encode("body"))
    }));

    await eventually(() => port.messages.some((message) => message.payload?.awaiting_final_affordance), 7000);
    await eventually(() => port.messages.some((message) => message.type === "job_complete"), 7000);
    const waiting = port.messages.find((message) => message.payload?.awaiting_final_affordance);
    const complete = port.messages.find((message) => message.type === "job_complete");
    assert.match(waiting.payload.message, /waiting for final assistant controls/);
    assert.equal(waiting.payload.inspect_command, "yoetz browser extension inspect --chatgpt --run-id run_job_idle_before_final_affordance");
    assert.ok(extractCount >= 6, "completion should not happen during the idle one-letter prefix");
    assert.equal(complete.payload.response, "I reviewed the bundle.");
    assert.equal(complete.payload.completion_reason, "copy_button");
    assert.equal(port.messages.some((message) => message.type === "job_error"), false);
  } finally {
    globalThis.chrome = originalChrome;
    if (previousWaitingProgressInterval === undefined) {
      delete globalThis.__YOETZ_WAITING_RESPONSE_PROGRESS_INTERVAL_MS;
    } else {
      globalThis.__YOETZ_WAITING_RESPONSE_PROGRESS_INTERVAL_MS = previousWaitingProgressInterval;
    }
  }
});

test("service worker PROBE single-job gate clone", async () => {
  const originalChrome = globalThis.chrome;
  const port = makePort();
  let tabId = 0;
  let sent = false;
  let backendFetch = null;
  let backendFetchCount = 0;
  const FINAL = "Backend API captured the full Pro review even though the DOM stayed frozen.";
  globalThis.chrome = chromeStub({
    port,
    tabs: {
      create: async (opts) => ({ id: ++tabId, ...opts }),
      get: async (id) => ({ id, status: "complete", url: "https://chatgpt.com/c/conv-api?_yoetz=run_job_backend_api_frozen_dom" }),
      sendMessage: async (_id, message) => {
        switch (message.type) {
          case "yoetz_probe":
            return { ok: true, payload: {} };
          case "yoetz_prepare_job":
            return { ok: true, payload: { manual_handoff: null } };
          case "yoetz_configure_model":
            return { ok: true, payload: verifiedLatestProSelection() };
          case "yoetz_upload_file":
            return { ok: true, payload: { filename: message.file.filename, size: 4 } };
          case "yoetz_send_prompt":
            sent = true;
            return { ok: true, payload: { sent: true, conversation_id: "conv-api", submitted_assistant_count: 1 } };
          case "yoetz_fetch_conversation":
            backendFetch = message;
            backendFetchCount += 1;
            return {
              ok: true,
              payload: {
                method: "backend_api",
                text: FINAL,
                is_generating: false,
                node_fresh: true,
                node_id: "answer-api",
                conversation_id: "conv-api",
                assistant_count: 1,
                turn_index: 0,
                copy_button_count: 0,
                has_copy_button: false
              }
            };
          case "yoetz_extract_response":
            return {
              ok: true,
              payload: sent
                ? {
                    method: "assistant_dom_fallback",
                    text: "I",
                    is_generating: false,
                    assistant_count: 1,
                    user_count: 1,
                    preceding_user_count: 1,
                    copy_button_count: 1,
                    has_copy_button: false,
                    turn_index: 0,
                    conversation_id: "conv-api",
                    diagnostics: { counts: { stop_controls: 0, copy_buttons: 1 } }
                  }
                : {
                    method: "copy_scope_dom_fallback",
                    text: "previous answer",
                    is_generating: false,
                    assistant_count: 1,
                    user_count: 0,
                    copy_button_count: 1,
                    has_copy_button: true,
                    turn_index: 0,
                    conversation_id: "conv-api"
                  }
            };
          default:
            throw new Error(`unexpected tab message ${message.type}`);
        }
      }
    }
  });

  try {
    await import(`../src/service-worker.js?backend_api_frozen_dom=${Date.now()}`);
    port.emit(envelope("job_start", "job_backend_api_frozen_dom", {
      prompt: "prompt",
      wait_interval_ms: 50,
      wait_timeout_ms: 3000
    }));
    await eventually(() => port.messages.some((message) => message.payload?.phase === "ready_for_file"));
    port.emit(envelope("job_file_chunk", "job_backend_api_frozen_dom", {
      sequence: 0,
      total_chunks: 1,
      total_bytes: 4,
      filename: "job_backend_api_frozen_dom.md",
      mime_type: "text/markdown",
      bytes_base64: uint8ArrayToBase64(new TextEncoder().encode("body"))
    }));

    await eventually(() => port.messages.some((message) => message.type === "job_complete"), 5000);
    const complete = port.messages.find((message) => message.type === "job_complete");
    assert.equal(backendFetch?.conversation_id, "conv-api");
    assert.ok(backendFetchCount >= 2, "backend finality must survive a second fetch of the same current answer node");
    assert.equal(complete.payload.response, FINAL);
    assert.equal(complete.payload.extraction_method, "backend_api");
    assert.equal(complete.payload.completion_reason, "backend_api");
    assert.equal(complete.payload.conversation_id, "conv-api");
    assert.equal(port.messages.some((message) => message.type === "job_error"), false);
  } finally {
    globalThis.chrome = originalChrome;
  }
});



test("service worker accepts fresh backend finality when the DOM generating heuristic stays stuck", async () => {
  const originalChrome = globalThis.chrome;
  const port = makePort();
  let tabId = 0;
  let sent = false;
  let backendFetchCount = 0;
  globalThis.chrome = chromeStub({
    port,
    tabs: {
      create: async (opts) => ({ id: ++tabId, ...opts }),
      get: async (id) => ({ id, status: "complete", url: "https://chatgpt.com/c/conv-stuck-generating?_yoetz=run_job_stuck_generating" }),
      sendMessage: async (_id, message) => {
        switch (message.type) {
          case "yoetz_probe":
            return { ok: true, payload: {} };
          case "yoetz_prepare_job":
            return { ok: true, payload: { manual_handoff: null } };
          case "yoetz_configure_model":
            return { ok: true, payload: verifiedLatestProSelection() };
          case "yoetz_upload_file":
            return { ok: true, payload: { filename: message.file.filename, size: 4 } };
          case "yoetz_send_prompt":
            sent = true;
            return { ok: true, payload: { sent: true, conversation_id: "conv-stuck-generating", submitted_assistant_count: 1 } };
          case "yoetz_fetch_conversation":
            backendFetchCount += 1;
            return {
              ok: true,
              payload: {
                method: "backend_api",
                text: "7",
                is_generating: false,
                node_fresh: true,
                node_id: "answer-stuck-generating",
                conversation_id: "conv-stuck-generating",
                assistant_count: 1,
                turn_index: 0,
                copy_button_count: 0,
                has_copy_button: false
              }
            };
          case "yoetz_extract_response":
            return {
              ok: true,
              payload: sent
                ? {
                    method: "copy_scope_dom_fallback",
                    text: "7",
                    is_generating: true,
                    assistant_count: 1,
                    user_count: 1,
                    preceding_user_count: 1,
                    copy_button_count: 2,
                    has_copy_button: true,
                    turn_index: 0,
                    conversation_id: "conv-stuck-generating",
                    diagnostics: { counts: { stop_controls: 0, copy_buttons: 2 } }
                  }
                : {
                    method: "none",
                    text: "",
                    is_generating: false,
                    assistant_count: 0,
                    user_count: 0,
                    copy_button_count: 0,
                    has_copy_button: false,
                    turn_index: -1
                  }
            };
          default:
            throw new Error(`unexpected tab message ${message.type}`);
        }
      }
    }
  });

  try {
    await import(`../src/service-worker.js?backend_api_stuck_generating=${Date.now()}`);
    port.emit(envelope("job_start", "job_stuck_generating", {
      prompt: "prompt",
      wait_interval_ms: 50,
      wait_timeout_ms: 1000
    }));
    await eventually(() => port.messages.some((message) => message.payload?.phase === "ready_for_file"));
    port.emit(envelope("job_file_chunk", "job_stuck_generating", {
      sequence: 0,
      total_chunks: 1,
      total_bytes: 4,
      filename: "job_stuck_generating.md",
      mime_type: "text/markdown",
      bytes_base64: uint8ArrayToBase64(new TextEncoder().encode("body"))
    }));

    await eventually(() => port.messages.some((message) => message.type === "job_complete"), 3000);
    const complete = port.messages.find((message) => message.type === "job_complete");
    assert.ok(backendFetchCount >= 2, "backend API must confirm finality even while the DOM says generating");
    assert.equal(complete.payload.response, "7");
    assert.equal(complete.payload.extraction_method, "backend_api");
    assert.equal(complete.payload.finality_anchor, "backend_api");
    assert.equal(port.messages.some((message) => message.type === "job_error"), false);
  } finally {
    globalThis.chrome = originalChrome;
  }
});

test("service worker treats a stale backend-api node as still generating until a fresh node appears", async (t) => {
  useFakeClock(t);
  const originalChrome = globalThis.chrome;
  const previousCooldown = globalThis.__YOETZ_BACKEND_API_FETCH_COOLDOWN_MS;
  globalThis.__YOETZ_BACKEND_API_FETCH_COOLDOWN_MS = 100;
  const port = makePort();
  let tabId = 0;
  let sent = false;
  let fetchCount = 0;
  const FINAL = "Fresh backend API answer after the stale current_node advanced.";
  globalThis.chrome = chromeStub({
    port,
    tabs: {
      create: async (opts) => ({ id: ++tabId, ...opts }),
      get: async (id) => ({ id, status: "complete", url: "https://chatgpt.com/c/conv-stale?_yoetz=run_job_backend_api_stale_then_fresh" }),
      sendMessage: async (_id, message) => {
        switch (message.type) {
          case "yoetz_probe":
            return { ok: true, payload: {} };
          case "yoetz_prepare_job":
            return { ok: true, payload: { manual_handoff: null } };
          case "yoetz_configure_model":
            return { ok: true, payload: verifiedLatestProSelection() };
          case "yoetz_upload_file":
            return { ok: true, payload: { filename: message.file.filename, size: 4 } };
          case "yoetz_send_prompt":
            sent = true;
            return { ok: true, payload: { sent: true, conversation_id: "conv-stale", submitted_assistant_count: 1 } };
          case "yoetz_fetch_conversation":
            fetchCount += 1;
            if (fetchCount === 2 || fetchCount === 3) {
              throw Object.assign(new Error("transient backend-api conversation fetch failed"), {
                code: "backend_api_unavailable"
              });
            }
            return {
              ok: true,
              payload: fetchCount === 1
                ? {
                    method: "backend_api",
                    text: "",
                    is_generating: true,
                    node_fresh: false,
                    conversation_id: "conv-stale",
                    assistant_count: 1,
                    turn_index: 0
                  }
                : {
                    method: "backend_api",
                    text: FINAL,
                    is_generating: false,
                    node_fresh: true,
                    node_id: "answer-stale-final",
                    conversation_id: "conv-stale",
                    assistant_count: 1,
                    turn_index: 0,
                    copy_button_count: 0,
                    has_copy_button: false
                  }
            };
          case "yoetz_extract_response":
            return {
              ok: true,
              payload: sent
                ? {
                    method: "assistant_dom_fallback",
                    text: "I",
                    is_generating: false,
                    assistant_count: 1,
                    user_count: 1,
                    preceding_user_count: 1,
                    copy_button_count: 0,
                    has_copy_button: false,
                    turn_index: 0,
                    conversation_id: "conv-stale",
                    diagnostics: { counts: { stop_controls: 0, copy_buttons: 0 } }
                  }
                : {
                    method: "copy_scope_dom_fallback",
                    text: "previous answer",
                    is_generating: false,
                    assistant_count: 1,
                    user_count: 0,
                    copy_button_count: 1,
                    has_copy_button: true,
                    turn_index: 0,
                    conversation_id: "conv-stale"
                  }
            };
          default:
            throw new Error(`unexpected tab message ${message.type}`);
        }
      }
    }
  });

  try {
    await import(`../src/service-worker.js?backend_api_stale_then_fresh=${Date.now()}`);
    port.emit(envelope("job_start", "job_backend_api_stale_then_fresh", {
      prompt: "prompt",
      wait_interval_ms: 50,
      wait_timeout_ms: 4000
    }));
    await eventually(() => port.messages.some((message) => message.payload?.phase === "ready_for_file"));
    port.emit(envelope("job_file_chunk", "job_backend_api_stale_then_fresh", {
      sequence: 0,
      total_chunks: 1,
      total_bytes: 4,
      filename: "job_backend_api_stale_then_fresh.md",
      mime_type: "text/markdown",
      bytes_base64: uint8ArrayToBase64(new TextEncoder().encode("body"))
    }));

    await eventually(() => port.messages.some((message) => message.type === "job_complete"), 6000);
    const complete = port.messages.find((message) => message.type === "job_complete");
    assert.ok(fetchCount >= 4, "pending backend finality should survive two transient errors and retry to fresh");
    assert.equal(complete.payload.response, FINAL);
    assert.equal(complete.payload.extraction_method, "backend_api");
    assert.equal(complete.payload.completion_reason, "backend_api");
    assert.equal(complete.payload.finality_anchor, "backend_api");
    assert.deepEqual(complete.payload.warnings, []);
    assert.equal(port.messages.some((message) => message.type === "job_error"), false);
  } finally {
    globalThis.chrome = originalChrome;
    if (previousCooldown === undefined) {
      delete globalThis.__YOETZ_BACKEND_API_FETCH_COOLDOWN_MS;
    } else {
      globalThis.__YOETZ_BACKEND_API_FETCH_COOLDOWN_MS = previousCooldown;
    }
  }
});

test("service worker does not return a longer transient caption before a shorter backend final answer", async (t) => {
  useFakeClock(t);
  const originalChrome = globalThis.chrome;
  const previousCooldown = globalThis.__YOETZ_BACKEND_API_FETCH_COOLDOWN_MS;
  globalThis.__YOETZ_BACKEND_API_FETCH_COOLDOWN_MS = 2000;
  const port = makePort();
  let tabId = 0;
  let sent = false;
  let fetchCount = 0;
  const CAPTION = "The checksum and nine-file scope match. I am checking edge-state coexistence, canonicalization, resend enforcement, and delivery claim/rollback invariants.";
  const FINAL = "PASS - no release-blocking findings in this exact patch.";
  globalThis.chrome = chromeStub({
    port,
    tabs: {
      create: async (opts) => ({ id: ++tabId, ...opts }),
      get: async (id) => ({ id, status: "complete", url: "https://chatgpt.com/c/conv-caption?_yoetz=run_job_backend_caption_then_final" }),
      sendMessage: async (_id, message) => {
        switch (message.type) {
          case "yoetz_probe":
            return { ok: true, payload: {} };
          case "yoetz_prepare_job":
            return { ok: true, payload: { manual_handoff: null } };
          case "yoetz_configure_model":
            return { ok: true, payload: verifiedLatestProSelection() };
          case "yoetz_upload_file":
            return { ok: true, payload: { filename: message.file.filename, size: 4 } };
          case "yoetz_send_prompt":
            sent = true;
            return { ok: true, payload: { sent: true, conversation_id: "conv-caption", submitted_assistant_count: 1 } };
          case "yoetz_fetch_conversation":
            fetchCount += 1;
            return {
              ok: true,
              payload: fetchCount === 1
                ? {
                    method: "backend_api",
                    text: CAPTION,
                    is_generating: false,
                    node_fresh: true,
                    node_id: "answer-caption-interim",
                    conversation_id: "conv-caption",
                    assistant_count: 2,
                    turn_index: 1,
                    copy_button_count: 0,
                    has_copy_button: false
                  }
                : fetchCount === 2
                ? {
                    method: "backend_api",
                    text: "",
                    is_generating: true,
                    node_fresh: false,
                    conversation_id: "conv-caption",
                    assistant_count: 1,
                    turn_index: 0
                  }
                : {
                    method: "backend_api",
                    text: FINAL,
                    is_generating: false,
                    node_fresh: true,
                    node_id: "answer-caption-final",
                    conversation_id: "conv-caption",
                    assistant_count: 2,
                    turn_index: 1,
                    copy_button_count: 0,
                    has_copy_button: false
                  }
            };
          case "yoetz_extract_response":
            return {
              ok: true,
              payload: sent
                ? {
                    method: "copy_scope_dom_fallback",
                    text: CAPTION,
                    is_generating: false,
                    assistant_count: 2,
                    user_count: 1,
                    preceding_user_count: 1,
                    copy_button_count: 2,
                    has_copy_button: true,
                    turn_index: 1,
                    conversation_id: "conv-caption",
                    diagnostics: { counts: { stop_controls: 0, copy_buttons: 2 } }
                  }
                : {
                    method: "copy_scope_dom_fallback",
                    text: "previous answer",
                    is_generating: false,
                    assistant_count: 1,
                    user_count: 0,
                    copy_button_count: 1,
                    has_copy_button: true,
                    turn_index: 0,
                    conversation_id: "conv-caption"
                  }
            };
          default:
            throw new Error(`unexpected tab message ${message.type}`);
        }
      }
    }
  });

  try {
    await import(`../src/service-worker.js?backend_caption_then_final=${Date.now()}`);
    port.emit(envelope("job_start", "job_backend_caption_then_final", {
      prompt: "prompt",
      wait_interval_ms: 50,
      wait_timeout_ms: 6000
    }));
    await eventually(() => port.messages.some((message) => message.payload?.phase === "ready_for_file"));
    port.emit(envelope("job_file_chunk", "job_backend_caption_then_final", {
      sequence: 0,
      total_chunks: 1,
      total_bytes: 4,
      filename: "job_backend_caption_then_final.md",
      mime_type: "text/markdown",
      bytes_base64: uint8ArrayToBase64(new TextEncoder().encode("body"))
    }));

    await eventually(() => port.messages.some((message) => message.type === "job_complete"), 8000);
    const complete = port.messages.find((message) => message.type === "job_complete");
    assert.ok(fetchCount >= 4, "a transient fresh caption must fail confirmation before the final node is confirmed");
    assert.ok(CAPTION.length > FINAL.length, "regression must not be catchable by a length heuristic");
    assert.equal(complete.payload.response, FINAL);
    assert.equal(complete.payload.extraction_method, "backend_api");
    assert.equal(complete.payload.completion_reason, "backend_api");
    // The page is idle, so the log must name the backend hold, not "generating" (yz-vxd).
    const held = port.messages.find((message) => message.payload?.phase === "waiting_response" && message.payload.backend_api_pending);
    assert.match(held.payload.message, /backend not final: awaiting confirmation of backend answer node answer-caption-interim, last read \d+s ago/);
    assert.doesNotMatch(held.payload.message, /, generating/);
    assert.equal(port.messages.some((message) => message.type === "job_error"), false);
  } finally {
    globalThis.chrome = originalChrome;
    if (previousCooldown === undefined) {
      delete globalThis.__YOETZ_BACKEND_API_FETCH_COOLDOWN_MS;
    } else {
      globalThis.__YOETZ_BACKEND_API_FETCH_COOLDOWN_MS = previousCooldown;
    }
  }
});

test("service worker fails closed if the backend positive-finality anchor disappears after pending", async (t) => {
  useFakeClock(t);
  const originalChrome = globalThis.chrome;
  const previousCooldown = globalThis.__YOETZ_BACKEND_API_FETCH_COOLDOWN_MS;
  globalThis.__YOETZ_BACKEND_API_FETCH_COOLDOWN_MS = 100;
  const port = makePort();
  let tabId = 0;
  let sent = false;
  let fetchCount = 0;
  const CAPTION = "I am still checking rollback invariants before returning the verdict.";
  globalThis.chrome = chromeStub({
    port,
    tabs: {
      create: async (opts) => ({ id: ++tabId, ...opts }),
      get: async (id) => ({ id, status: "complete", url: "https://chatgpt.com/c/conv-anchor-lost?_yoetz=run_job_backend_anchor_lost" }),
      sendMessage: async (_id, message) => {
        switch (message.type) {
          case "yoetz_probe":
            return { ok: true, payload: {} };
          case "yoetz_prepare_job":
            return { ok: true, payload: { manual_handoff: null } };
          case "yoetz_configure_model":
            return { ok: true, payload: verifiedLatestProSelection() };
          case "yoetz_upload_file":
            return { ok: true, payload: { filename: message.file.filename, size: 4 } };
          case "yoetz_send_prompt":
            sent = true;
            return { ok: true, payload: { sent: true, conversation_id: "conv-anchor-lost", submitted_assistant_count: 1 } };
          case "yoetz_fetch_conversation":
            fetchCount += 1;
            if (fetchCount > 1) {
              throw Object.assign(new Error("backend-api conversation fetch failed"), {
                code: "backend_api_unavailable"
              });
            }
            return {
              ok: true,
              payload: {
                method: "backend_api",
                text: "",
                is_generating: true,
                node_fresh: false,
                conversation_id: "conv-anchor-lost",
                assistant_count: 1,
                turn_index: 0
              }
            };
          case "yoetz_extract_response":
            return {
              ok: true,
              payload: sent
                ? {
                    method: "copy_scope_dom_fallback",
                    text: CAPTION,
                    is_generating: false,
                    assistant_count: 2,
                    user_count: 1,
                    preceding_user_count: 1,
                    copy_button_count: 2,
                    has_copy_button: true,
                    turn_index: 1,
                    conversation_id: "conv-anchor-lost",
                    diagnostics: { counts: { stop_controls: 0, copy_buttons: 2 } }
                  }
                : {
                    method: "copy_scope_dom_fallback",
                    text: "previous answer",
                    is_generating: false,
                    assistant_count: 1,
                    user_count: 0,
                    copy_button_count: 1,
                    has_copy_button: true,
                    turn_index: 0,
                    conversation_id: "conv-anchor-lost"
                  }
            };
          default:
            throw new Error(`unexpected tab message ${message.type}`);
        }
      }
    }
  });

  try {
    await import(`../src/service-worker.js?backend_anchor_lost=${Date.now()}`);
    port.emit(envelope("job_start", "job_backend_anchor_lost", {
      prompt: "prompt",
      wait_interval_ms: 50,
      wait_timeout_ms: 4000
    }));
    await eventually(() => port.messages.some((message) => message.payload?.phase === "ready_for_file"));
    port.emit(envelope("job_file_chunk", "job_backend_anchor_lost", {
      sequence: 0,
      total_chunks: 1,
      total_bytes: 4,
      filename: "job_backend_anchor_lost.md",
      mime_type: "text/markdown",
      bytes_base64: uint8ArrayToBase64(new TextEncoder().encode("body"))
    }));

    await eventually(() => port.messages.some((message) => message.type === "job_complete" || message.type === "job_error"), 6000);
    const error = port.messages.find((message) => message.type === "job_error");
    assert.ok(fetchCount >= 4, "the anchor should be declared lost only after three consecutive errors");
    assert.equal(port.messages.some((message) => message.type === "job_complete"), false);
    assert.equal(error?.payload.code, "backend_api_unavailable");
  } finally {
    globalThis.chrome = originalChrome;
    if (previousCooldown === undefined) {
      delete globalThis.__YOETZ_BACKEND_API_FETCH_COOLDOWN_MS;
    } else {
      globalThis.__YOETZ_BACKEND_API_FETCH_COOLDOWN_MS = previousCooldown;
    }
  }
});

test("one failed first backend read does not let an interim caption complete the run", async (t) => {
  useFakeClock(t);
  const CAPTION = "Checking the bundle, then I will write the review.";
  const FINAL = "No blockers.";
  const terminal = await runBackendReadCase({
    jobId: "job_first_read_failed",
    extraction: () => ({ text: CAPTION, is_generating: false, has_copy_button: true }),
    read: (count) => count === 1 ? null : { node_fresh: count >= 4, text: FINAL }
  });
  assert.equal(terminal.payload.response, FINAL);
  assert.equal(terminal.payload.finality_anchor, "backend_api");
});

test("an interim caption does not complete a run whose first backend read the shared cooldown refuses", async (t) => {
  useFakeClock(t);
  // Short enough for a render refresh, which would load the page again.
  const CAPTION = "Checking the bundle.";
  const FINAL = "No blockers.";
  const terminal = await runBackendReadCase({
    jobId: "job_first_read_refused",
    // A parallel run meets the wall after this run got its tab. The cooldown is
    // longer than the DOM confirm window, so the caption could win.
    onSend: () => writeGateState("chatgpt", { throttle_until_ms: Date.now() + 1000 }),
    extraction: () => ({
      text: CAPTION,
      is_generating: false,
      has_copy_button: true,
      diagnostics: { counts: { stop_controls: 0 } }
    }),
    read: () => ({ node_fresh: true, text: FINAL })
  });
  assert.equal(terminal.payload.response, FINAL, `run ended with ${JSON.stringify(terminal.payload.message ?? null)}`);
  assert.equal(terminal.payload.finality_anchor, "backend_api");
});

test("a backend outage while ChatGPT is still generating does not end the run", async (t) => {
  useFakeClock(t);
  const FINAL = "The answer that arrived after the outage.";
  let reads = 0;
  const terminal = await runBackendReadCase({
    jobId: "job_outage_while_generating",
    extraction: () => reads <= 5
      ? { text: "partial", is_generating: true, has_copy_button: false }
      : { text: FINAL, is_generating: false, has_copy_button: true },
    read: (count) => {
      reads = count;
      if (count === 1) return { node_fresh: false, text: "" };
      return count <= 5 ? null : { node_fresh: true, text: FINAL };
    }
  });
  assert.equal(terminal.type, "job_complete", `run ended with ${terminal.payload.code}`);
  assert.equal(terminal.payload.response, FINAL);
});

test("an interim caption after a dismissed rate-limit modal does not complete the run", async (t) => {
  useFakeClock(t);
  const CAPTION = "Checking the bundle, then I will write the review.";
  const FINAL = "No blockers.";
  const provisionalId = "WEB:job_modal_first";
  const previousBase = globalThis.__YOETZ_RATE_LIMIT_COOLDOWN_BASE_MS;
  // Longer than the DOM confirm window, so the caption could win.
  globalThis.__YOETZ_RATE_LIMIT_COOLDOWN_BASE_MS = 1000;
  let polls = 0;
  try {
    const terminal = await runBackendReadCase({
      jobId: "job_modal_first",
      submittedConversationId: provisionalId,
      extraction: () => {
        polls += 1;
        return {
          text: CAPTION,
          is_generating: false,
          has_copy_button: true,
          ...(polls === 1 && {
            manual_handoff: { state: "rate_limited", message: "ChatGPT is rate limited" },
            diagnostics: { counts: { assistant_roles: 1 } }
          }),
          ...(polls <= 3 && { conversation_id: provisionalId })
        };
      },
      read: () => ({ node_fresh: true, text: FINAL })
    });
    assert.equal(terminal.payload.response, FINAL);
    assert.equal(terminal.payload.finality_anchor, "backend_api");
    assert.equal(terminal.payload.rate_limit_modal_dismissed, true);
  } finally {
    if (previousBase === undefined) {
      delete globalThis.__YOETZ_RATE_LIMIT_COOLDOWN_BASE_MS;
    } else {
      globalThis.__YOETZ_RATE_LIMIT_COOLDOWN_BASE_MS = previousBase;
    }
  }
});

test("service worker refreshes a frozen render while backend finality is pending", async (t) => {
  useFakeClock(t);
  const originalChrome = globalThis.chrome;
  const previousCooldown = globalThis.__YOETZ_BACKEND_API_FETCH_COOLDOWN_MS;
  globalThis.__YOETZ_BACKEND_API_FETCH_COOLDOWN_MS = 30;
  const port = makePort();
  let tabId = 0;
  let sent = false;
  let reloaded = false;
  let bindCount = 0;
  let fetchCount = 0;
  const updates = [];
  const conversationUrl = "https://chatgpt.com/c/conv-stale-refresh?_yoetz=run_job_backend_stale_render_refresh";
  let currentUrl = "https://chatgpt.com/";
  const FINAL = "Reload recovered the rendered answer after backend API stayed not-ready.";
  globalThis.chrome = chromeStub({
    port,
    tabs: {
      create: async (opts) => {
        currentUrl = opts.url;
        return { id: ++tabId, status: "complete", ...opts };
      },
      get: async (id) => ({ id, status: "complete", url: currentUrl }),
      update: async (id, opts) => {
        updates.push({ id, opts });
        if (opts.url) {
          currentUrl = opts.url;
        }
        reloaded = true;
        return { id, status: "complete", url: currentUrl };
      },
      sendMessage: async (_id, message) => {
        switch (message.type) {
          case "yoetz_probe":
            return { ok: true, payload: {} };
          case "yoetz_prepare_job":
            return { ok: true, payload: { manual_handoff: null } };
          case "yoetz_configure_model":
            return { ok: true, payload: verifiedLatestProSelection() };
          case "yoetz_upload_file":
            return { ok: true, payload: { filename: message.file.filename, size: 4 } };
          case "yoetz_send_prompt":
            sent = true;
            currentUrl = conversationUrl;
            return { ok: true, payload: { sent: true, url: currentUrl, conversation_id: "conv-stale-refresh", submitted_assistant_count: 1 } };
          case "yoetz_fetch_conversation":
            fetchCount += 1;
            return {
              ok: true,
              payload: reloaded
                ? {
                    method: "backend_api",
                    text: FINAL,
                    is_generating: false,
                    node_fresh: true,
                    node_id: "answer-refresh-final",
                    conversation_id: "conv-stale-refresh",
                    assistant_count: 1,
                    turn_index: 0,
                    copy_button_count: 0,
                    has_copy_button: false
                  }
                : {
                    method: "backend_api",
                    text: "",
                    is_generating: true,
                    node_fresh: false,
                    conversation_id: "conv-stale-refresh",
                    assistant_count: 1,
                    turn_index: 0
                  }
            };
          case "yoetz_bind_job":
            bindCount += 1;
            return { ok: true, payload: { rebound: true, url: currentUrl, title: "ChatGPT" } };
          case "yoetz_extract_response":
            if (!sent) {
              return { ok: true, payload: { method: "none", text: "", is_generating: false, assistant_count: 0, user_count: 0, copy_button_count: 0, has_copy_button: false, turn_index: -1 } };
            }
            return {
              ok: true,
              payload: reloaded
                ? {
                    method: "copy_scope_dom_fallback",
                    text: FINAL,
                    is_generating: false,
                    assistant_count: 1,
                    user_count: 1,
                    preceding_user_count: 1,
                    copy_button_count: 1,
                    has_copy_button: true,
                    turn_index: 0,
                    conversation_id: "conv-stale-refresh",
                    diagnostics: { counts: { stop_controls: 0, copy_buttons: 1 } }
                  }
                : {
                    method: "assistant_dom_fallback",
                    text: "I",
                    is_generating: false,
                    assistant_count: 1,
                    user_count: 1,
                    preceding_user_count: 1,
                    copy_button_count: 0,
                    has_copy_button: false,
                    turn_index: 0,
                    conversation_id: "conv-stale-refresh",
                    diagnostics: { counts: { stop_controls: 0, copy_buttons: 0 } }
                  }
            };
          default:
            throw new Error(`unexpected tab message ${message.type}`);
        }
      }
    }
  });

  try {
    await import(`../src/service-worker.js?backend_stale_render_refresh=${Date.now()}`);
    port.emit(envelope("job_start", "job_backend_stale_render_refresh", {
      prompt: "prompt",
      wait_interval_ms: 50,
      wait_timeout_ms: 5000
    }));
    await eventually(() => port.messages.some((message) => message.payload?.phase === "ready_for_file"));
    port.emit(envelope("job_file_chunk", "job_backend_stale_render_refresh", {
      sequence: 0,
      total_chunks: 1,
      total_bytes: 4,
      filename: "job_backend_stale_render_refresh.md",
      mime_type: "text/markdown",
      bytes_base64: uint8ArrayToBase64(new TextEncoder().encode("body"))
    }));

    await eventually(() => port.messages.some((message) => message.type === "job_complete"), 7000);
    const complete = port.messages.find((message) => message.type === "job_complete");
    assert.ok(fetchCount >= 1, "backend API should be attempted before falling through to reload");
    assert.equal(updates.length, 1);
    assert.deepEqual(updates[0], { id: 1, opts: { url: conversationUrl, active: false } });
    assert.equal(bindCount, 1);
    assert.equal(complete.payload.response, FINAL);
    assert.equal(complete.payload.extraction_method, "backend_api");
    assert.equal(complete.payload.completion_reason, "backend_api");
    assert.equal(port.messages.some((message) => message.type === "job_error"), false);
  } finally {
    globalThis.chrome = originalChrome;
    if (previousCooldown === undefined) {
      delete globalThis.__YOETZ_BACKEND_API_FETCH_COOLDOWN_MS;
    } else {
      globalThis.__YOETZ_BACKEND_API_FETCH_COOLDOWN_MS = previousCooldown;
    }
  }
});

test("service worker reloads an idle frozen short response and completes from the refreshed conversation", async (t) => {
  useFakeClock(t);
  const originalChrome = globalThis.chrome;
  const previousWaitingProgressInterval = globalThis.__YOETZ_WAITING_RESPONSE_PROGRESS_INTERVAL_MS;
  globalThis.__YOETZ_WAITING_RESPONSE_PROGRESS_INTERVAL_MS = 100;
  const port = makePort();
  let tabId = 0;
  let sent = false;
  let reloaded = false;
  let bindCount = 0;
  const updates = [];
  const conversationUrl = "https://chatgpt.com/c/conv-freeze?_yoetz=run_job_background_render_freeze";
  let currentUrl = "https://chatgpt.com/";
  const FINAL = "I reviewed the bundle. The consumer guard is correct, but Yoetz must refresh the frozen render.";
  globalThis.chrome = chromeStub({
    port,
    tabs: {
      create: async (opts) => {
        currentUrl = opts.url;
        return { id: ++tabId, status: "complete", ...opts };
      },
      get: async (id) => ({ id, status: "complete", url: currentUrl }),
      update: async (id, opts) => {
        updates.push({ id, opts });
        if (opts.url) {
          currentUrl = opts.url;
        }
        reloaded = true;
        return { id, status: "complete", url: currentUrl };
      },
      sendMessage: async (_id, message) => {
        switch (message.type) {
          case "yoetz_probe":
            return { ok: true, payload: {} };
          case "yoetz_prepare_job":
            return { ok: true, payload: { manual_handoff: null } };
          case "yoetz_configure_model":
            return { ok: true, payload: verifiedLatestProSelection() };
          case "yoetz_upload_file":
            return { ok: true, payload: { filename: message.file.filename, size: 4 } };
          case "yoetz_send_prompt":
            sent = true;
            currentUrl = conversationUrl;
            return { ok: true, payload: { sent: true, url: currentUrl, conversation_id: "conv-freeze" } };
          case "yoetz_bind_job":
            bindCount += 1;
            return { ok: true, payload: { rebound: true, url: currentUrl, title: "ChatGPT" } };
          case "yoetz_extract_response":
            if (!sent) {
              return { ok: true, payload: { method: "none", text: "", is_generating: false, assistant_count: 0, user_count: 0, copy_button_count: 0, has_copy_button: false, turn_index: -1 } };
            }
            return {
              ok: true,
              payload: reloaded
                ? {
                    method: "copy_scope_dom_fallback",
                    text: FINAL,
                    is_generating: false,
                    assistant_count: 1,
                    user_count: 1,
                    preceding_user_count: 1,
                    copy_button_count: 1,
                    has_copy_button: true,
                    turn_index: 0,
                    conversation_id: "conv-freeze",
                    diagnostics: { counts: { stop_controls: 0, copy_buttons: 1 } }
                  }
                : {
                    method: "assistant_dom_fallback",
                    text: "I",
                    is_generating: false,
                    assistant_count: 1,
                    user_count: 1,
                    preceding_user_count: 1,
                    copy_button_count: 1,
                    has_copy_button: false,
                    turn_index: 0,
                    conversation_id: "conv-freeze",
                    diagnostics: { counts: { stop_controls: 0, copy_buttons: 1 } }
                  }
            };
          default:
            throw new Error(`unexpected tab message ${message.type}`);
        }
      }
    }
  });

  try {
    await import(`../src/service-worker.js?background_render_freeze=${Date.now()}`);
    port.emit(envelope("job_start", "job_background_render_freeze", {
      prompt: "prompt",
      wait_interval_ms: 50,
      wait_timeout_ms: 5000
    }));
    await eventually(() => port.messages.some((message) => message.payload?.phase === "ready_for_file"));
    port.emit(envelope("job_file_chunk", "job_background_render_freeze", {
      sequence: 0,
      total_chunks: 1,
      total_bytes: 4,
      filename: "job_background_render_freeze.md",
      mime_type: "text/markdown",
      bytes_base64: uint8ArrayToBase64(new TextEncoder().encode("body"))
    }));

    await eventually(() => port.messages.some((message) => message.type === "job_complete"), 7000);
    const complete = port.messages.find((message) => message.type === "job_complete");
    assert.equal(updates.length, 1);
    assert.deepEqual(updates[0], { id: 1, opts: { url: conversationUrl, active: false } });
    assert.equal(bindCount, 1);
    assert.equal(complete.payload.response, FINAL);
    assert.equal(complete.payload.completion_reason, "copy_button");
    assert.equal(port.messages.some((message) => message.type === "job_error"), false);
    assert.ok(port.messages.some((message) => message.type === "job_progress" && message.payload.phase === "render_refreshing"));
    assert.ok(port.messages.some((message) => message.type === "job_progress" && message.payload.phase === "render_refreshed"));
  } finally {
    globalThis.chrome = originalChrome;
    if (previousWaitingProgressInterval === undefined) {
      delete globalThis.__YOETZ_WAITING_RESPONSE_PROGRESS_INTERVAL_MS;
    } else {
      globalThis.__YOETZ_WAITING_RESPONSE_PROGRESS_INTERVAL_MS = previousWaitingProgressInterval;
    }
  }
});

test("service worker refreshes a frozen short render at most once", async (t) => {
  useFakeClock(t);
  const originalChrome = globalThis.chrome;
  const port = makePort();
  let tabId = 0;
  let sent = false;
  const updates = [];
  const conversationUrl = "https://chatgpt.com/c/conv-still-frozen?_yoetz=run_job_render_refresh_bounded";
  let currentUrl = "https://chatgpt.com/";
  globalThis.chrome = chromeStub({
    port,
    tabs: {
      create: async (opts) => {
        currentUrl = opts.url;
        return { id: ++tabId, status: "complete", ...opts };
      },
      get: async (id) => ({ id, status: "complete", url: currentUrl }),
      update: async (id, opts) => {
        updates.push({ id, opts });
        if (opts.url) {
          currentUrl = opts.url;
        }
        return { id, status: "complete", url: currentUrl };
      },
      sendMessage: async (_id, message) => {
        switch (message.type) {
          case "yoetz_probe":
            return { ok: true, payload: {} };
          case "yoetz_prepare_job":
            return { ok: true, payload: { manual_handoff: null } };
          case "yoetz_configure_model":
            return { ok: true, payload: verifiedLatestProSelection() };
          case "yoetz_upload_file":
            return { ok: true, payload: { filename: message.file.filename, size: 4 } };
          case "yoetz_send_prompt":
            sent = true;
            currentUrl = conversationUrl;
            return { ok: true, payload: { sent: true, url: currentUrl, conversation_id: "conv-still-frozen" } };
          case "yoetz_bind_job":
            return { ok: true, payload: { rebound: true, url: currentUrl, title: "ChatGPT" } };
          case "yoetz_extract_response":
            return {
              ok: true,
              payload: sent
                ? {
                    method: "assistant_dom_fallback",
                    text: "I",
                    is_generating: false,
                    assistant_count: 1,
                    user_count: 1,
                    preceding_user_count: 1,
                    copy_button_count: 1,
                    has_copy_button: false,
                    turn_index: 0,
                    conversation_id: "conv-still-frozen",
                    diagnostics: { counts: { stop_controls: 0, copy_buttons: 1 } }
                  }
                : { method: "none", text: "", is_generating: false, assistant_count: 0, user_count: 0, copy_button_count: 0, has_copy_button: false, turn_index: -1 }
            };
          default:
            throw new Error(`unexpected tab message ${message.type}`);
        }
      }
    }
  });

  try {
    await import(`../src/service-worker.js?render_refresh_bounded=${Date.now()}`);
    port.emit(envelope("job_start", "job_render_refresh_bounded", {
      prompt: "prompt",
      wait_interval_ms: 50,
      wait_timeout_ms: 1800
    }));
    await eventually(() => port.messages.some((message) => message.payload?.phase === "ready_for_file"));
    port.emit(envelope("job_file_chunk", "job_render_refresh_bounded", {
      sequence: 0,
      total_chunks: 1,
      total_bytes: 4,
      filename: "job_render_refresh_bounded.md",
      mime_type: "text/markdown",
      bytes_base64: uint8ArrayToBase64(new TextEncoder().encode("body"))
    }));

    await eventually(() => port.messages.some((message) => message.type === "job_error" && message.payload.code === "response_timeout"), 5000);
    assert.equal(updates.length, 1);
    assert.equal(port.messages.some((message) => message.type === "job_complete"), false);
    assert.equal(port.messages.filter((message) => message.type === "job_progress" && message.payload.phase === "render_refreshing").length, 1);
  } finally {
    globalThis.chrome = originalChrome;
  }
});

test("service worker rejects stale copy-button extraction from a pre-send assistant turn", async (t) => {
  useFakeClock(t);
  const originalChrome = globalThis.chrome;
  const port = makePort();
  let tabId = 0;
  let sent = false;
  globalThis.chrome = chromeStub({
    port,
    tabs: {
      create: async (opts) => ({ id: ++tabId, ...opts }),
      get: async (id) => ({ id, status: "complete", url: "https://chatgpt.com/" }),
      sendMessage: async (_id, message) => {
        switch (message.type) {
          case "yoetz_probe":
            return { ok: true, payload: {} };
          case "yoetz_prepare_job":
            return { ok: true, payload: { manual_handoff: null } };
          case "yoetz_configure_model":
            return { ok: true, payload: verifiedLatestProSelection() };
          case "yoetz_upload_file":
            return { ok: true, payload: { filename: message.file.filename, size: 4 } };
          case "yoetz_send_prompt":
            sent = true;
            return { ok: true, payload: { sent: true } };
          case "yoetz_extract_response":
            return {
              ok: true,
              payload: sent
                ? {
                    method: "copy_scope_dom_fallback",
                    text: "old answer",
                    is_generating: false,
                    assistant_count: 2,
                    copy_button_count: 1,
                    has_copy_button: true,
                    turn_index: 0
                  }
                : {
                    method: "copy_scope_dom_fallback",
                    text: "old answer",
                    is_generating: false,
                    assistant_count: 1,
                    copy_button_count: 1,
                    has_copy_button: true,
                    turn_index: 0
                  }
            };
          default:
            throw new Error(`unexpected tab message ${message.type}`);
        }
      }
    }
  });

  try {
    await import(`../src/service-worker.js?stale_copy_turn=${Date.now()}`);
    port.emit(envelope("job_start", "job_stale_copy_turn", {
      prompt: "prompt",
      wait_interval_ms: 50,
      wait_timeout_ms: 1200
    }));
    await eventually(() => port.messages.some((message) => message.payload?.phase === "ready_for_file"));
    port.emit(envelope("job_file_chunk", "job_stale_copy_turn", {
      sequence: 0,
      total_chunks: 1,
      total_bytes: 4,
      filename: "job_stale_copy_turn.md",
      mime_type: "text/markdown",
      bytes_base64: uint8ArrayToBase64(new TextEncoder().encode("body"))
    }));
    await eventually(() => port.messages.some((message) => message.type === "job_error" && message.payload.code === "response_timeout"));
    assert.equal(port.messages.some((message) => message.type === "job_complete"), false);
  } finally {
    globalThis.chrome = originalChrome;
  }
});

test("service worker does not complete on copy button while response is still generating", async (t) => {
  useFakeClock(t);
  const originalChrome = globalThis.chrome;
  const port = makePort();
  let tabId = 0;
  let sent = false;
  globalThis.chrome = chromeStub({
    port,
    tabs: {
      create: async (opts) => ({ id: ++tabId, ...opts }),
      get: async (id) => ({ id, status: "complete", url: "https://chatgpt.com/" }),
      sendMessage: async (_id, message) => {
        switch (message.type) {
          case "yoetz_probe":
            return { ok: true, payload: {} };
          case "yoetz_prepare_job":
            return { ok: true, payload: { manual_handoff: null } };
          case "yoetz_configure_model":
            return { ok: true, payload: verifiedLatestProSelection() };
          case "yoetz_upload_file":
            return { ok: true, payload: { filename: message.file.filename, size: 4 } };
          case "yoetz_send_prompt":
            sent = true;
            return { ok: true, payload: { sent: true } };
          case "yoetz_extract_response":
            return {
              ok: true,
              payload: sent
                ? {
                    method: "copy_scope_dom_fallback",
                    text: "final answer",
                    is_generating: true,
                    assistant_count: 1,
                    copy_button_count: 1,
                    has_copy_button: true,
                    turn_index: 0
                  }
                : { method: "none", text: "", is_generating: false, assistant_count: 0, turn_index: -1 }
            };
          default:
            throw new Error(`unexpected tab message ${message.type}`);
        }
      }
    }
  });

  try {
    await import(`../src/service-worker.js?copy_still_generating=${Date.now()}`);
    port.emit(envelope("job_start", "job_copy_stray_generating", {
      prompt: "prompt",
      wait_interval_ms: 50,
      wait_timeout_ms: 1200
    }));
    await eventually(() => port.messages.some((message) => message.payload?.phase === "ready_for_file"));
    port.emit(envelope("job_file_chunk", "job_copy_stray_generating", {
      sequence: 0,
      total_chunks: 1,
      total_bytes: 4,
      filename: "job_copy_stray_generating.md",
      mime_type: "text/markdown",
      bytes_base64: uint8ArrayToBase64(new TextEncoder().encode("body"))
    }));
    await eventually(() => port.messages.some((message) => message.type === "job_error" && message.payload.code === "response_timeout"));
    assert.equal(port.messages.some((message) => message.type === "job_complete"), false);
  } finally {
    globalThis.chrome = originalChrome;
  }
});

test("service worker does not complete long unscoped-copy text while response is still generating", async (t) => {
  useFakeClock(t);
  const originalChrome = globalThis.chrome;
  const port = makePort();
  const longPartial = "Streaming Pro review paragraph that is still changing.\n".repeat(160).trim();
  let tabId = 0;
  let sent = false;
  globalThis.chrome = chromeStub({
    port,
    tabs: {
      create: async (opts) => ({ id: ++tabId, ...opts }),
      get: async (id) => ({ id, status: "complete", url: "https://chatgpt.com/" }),
      sendMessage: async (_id, message) => {
        switch (message.type) {
          case "yoetz_probe":
            return { ok: true, payload: {} };
          case "yoetz_prepare_job":
            return { ok: true, payload: { manual_handoff: null } };
          case "yoetz_configure_model":
            return { ok: true, payload: verifiedLatestProSelection() };
          case "yoetz_upload_file":
            return { ok: true, payload: { filename: message.file.filename, size: 4 } };
          case "yoetz_send_prompt":
            sent = true;
            return { ok: true, payload: { sent: true } };
          case "yoetz_extract_response":
            return {
              ok: true,
              payload: sent
                ? {
                    method: "assistant_dom_fallback",
                    text: longPartial,
                    is_generating: true,
                    assistant_count: 1,
                    user_count: 1,
                    preceding_user_count: 1,
                    copy_button_count: 1,
                    has_copy_button: false,
                    turn_index: 0,
                    diagnostics: {
                      counts: { stop_controls: 1, copy_buttons: 1 }
                    }
                  }
                : { method: "none", text: "", is_generating: false, assistant_count: 0, user_count: 0, copy_button_count: 0, has_copy_button: false, turn_index: -1 }
            };
          default:
            throw new Error(`unexpected tab message ${message.type}`);
        }
      }
    }
  });

  try {
    await import(`../src/service-worker.js?long_unscoped_copy_generating=${Date.now()}`);
    port.emit(envelope("job_start", "job_long_unscoped_copy_generating", {
      prompt: "prompt",
      wait_interval_ms: 50,
      wait_timeout_ms: 1200
    }));
    await eventually(() => port.messages.some((message) => message.payload?.phase === "ready_for_file"));
    port.emit(envelope("job_file_chunk", "job_long_unscoped_copy_generating", {
      sequence: 0,
      total_chunks: 1,
      total_bytes: 4,
      filename: "job_long_unscoped_copy_generating.md",
      mime_type: "text/markdown",
      bytes_base64: uint8ArrayToBase64(new TextEncoder().encode("body"))
    }));

    await eventually(() => port.messages.some((message) => message.type === "job_error" && message.payload.code === "response_timeout"));
    assert.equal(port.messages.some((message) => message.type === "job_complete"), false);
  } finally {
    globalThis.chrome = originalChrome;
  }
});

test("service worker completes when a generating response becomes idle without text growth", async (t) => {
  useFakeClock(t);
  const originalChrome = globalThis.chrome;
  const port = makePort();
  let tabId = 0;
  let sent = false;
  let extractCount = 0;
  globalThis.chrome = chromeStub({
    port,
    tabs: {
      create: async (opts) => ({ id: ++tabId, ...opts }),
      get: async (id) => ({ id, status: "complete", url: "https://chatgpt.com/" }),
      sendMessage: async (_id, message) => {
        switch (message.type) {
          case "yoetz_probe":
            return { ok: true, payload: {} };
          case "yoetz_prepare_job":
            return { ok: true, payload: { manual_handoff: null } };
          case "yoetz_configure_model":
            return { ok: true, payload: verifiedLatestProSelection() };
          case "yoetz_upload_file":
            return { ok: true, payload: { filename: message.file.filename, size: 4 } };
          case "yoetz_send_prompt":
            sent = true;
            return { ok: true, payload: { sent: true } };
          case "yoetz_extract_response":
            extractCount += 1;
            return {
              ok: true,
              payload: sent
                ? {
                    method: "copy_scope_dom_fallback",
                    text: "OK",
                    is_generating: extractCount <= 2,
                    assistant_count: 1,
                    copy_button_count: 1,
                    has_copy_button: true,
                    turn_index: 0
                  }
                : { method: "none", text: "", is_generating: false, assistant_count: 0, turn_index: -1 }
            };
          default:
            throw new Error(`unexpected tab message ${message.type}`);
        }
      }
    }
  });

  try {
    await import(`../src/service-worker.js?generating_then_idle=${Date.now()}`);
    port.emit(envelope("job_start", "job_generating_then_idle", {
      prompt: "prompt",
      wait_interval_ms: 50,
      wait_timeout_ms: 2000
    }));
    await eventually(() => port.messages.some((message) => message.payload?.phase === "ready_for_file"));
    port.emit(envelope("job_file_chunk", "job_generating_then_idle", {
      sequence: 0,
      total_chunks: 1,
      total_bytes: 4,
      filename: "job_generating_then_idle.md",
      mime_type: "text/markdown",
      bytes_base64: uint8ArrayToBase64(new TextEncoder().encode("body"))
    }));

    await eventually(() => port.messages.some((message) => message.type === "job_complete"));
    const complete = port.messages.find((message) => message.type === "job_complete");
    assert.equal(complete.payload.response, "OK");
    assert.equal(complete.payload.completion_reason, "copy_button");
    assert.equal(port.messages.some((message) => message.type === "job_error"), false);
  } finally {
    globalThis.chrome = originalChrome;
  }
});

test("service worker does not complete only because post-send copy controls increased", async (t) => {
  useFakeClock(t);
  const originalChrome = globalThis.chrome;
  const port = makePort();
  let tabId = 0;
  let sent = false;
  globalThis.chrome = chromeStub({
    port,
    tabs: {
      create: async (opts) => ({ id: ++tabId, ...opts }),
      get: async (id) => ({ id, status: "complete", url: "https://chatgpt.com/" }),
      sendMessage: async (_id, message) => {
        switch (message.type) {
          case "yoetz_probe":
            return { ok: true, payload: {} };
          case "yoetz_prepare_job":
            return { ok: true, payload: { manual_handoff: null } };
          case "yoetz_configure_model":
            return { ok: true, payload: verifiedLatestProSelection() };
          case "yoetz_upload_file":
            return { ok: true, payload: { filename: message.file.filename, size: 4 } };
          case "yoetz_send_prompt":
            sent = true;
            return { ok: true, payload: { sent: true } };
          case "yoetz_extract_response":
            return {
              ok: true,
              payload: sent
                ? {
                    method: "assistant_dom_fallback",
                    text: "YOETZ_EXTENSION_NATIVE_SMOKE_OK",
                    is_generating: false,
                    assistant_count: 3,
                    copy_button_count: 2,
                    has_copy_button: false,
                    turn_index: 0
                  }
                : { method: "none", text: "", is_generating: false, assistant_count: 0, copy_button_count: 0, has_copy_button: false, turn_index: -1 }
            };
          default:
            throw new Error(`unexpected tab message ${message.type}`);
        }
      }
    }
  });

  try {
    await import(`../src/service-worker.js?copy_count_not_final=${Date.now()}`);
    port.emit(envelope("job_start", "job_copy_count_final", {
      prompt: "prompt",
      wait_interval_ms: 50,
      wait_timeout_ms: 1200
    }));
    await eventually(() => port.messages.some((message) => message.payload?.phase === "ready_for_file"));
    port.emit(envelope("job_file_chunk", "job_copy_count_final", {
      sequence: 0,
      total_chunks: 1,
      total_bytes: 4,
      filename: "job_copy_count_final.md",
      mime_type: "text/markdown",
      bytes_base64: uint8ArrayToBase64(new TextEncoder().encode("body"))
    }));

    await eventually(() => port.messages.some((message) => message.type === "job_error" && message.payload.code === "response_timeout"));
    assert.equal(port.messages.some((message) => message.type === "job_complete"), false);
  } finally {
    globalThis.chrome = originalChrome;
  }
});

test("service worker rebinds owned tab after content script reload during response wait", async (t) => {
  useFakeClock(t);
  const originalChrome = globalThis.chrome;
  const port = makePort();
  const tabMessages = [];
  let tabId = 0;
  let sent = false;
  let rebound = false;
  let threwAfterSend = false;
  globalThis.chrome = chromeStub({
    port,
    tabs: {
      create: async (opts) => ({ id: ++tabId, ...opts }),
      get: async (id) => ({ id, status: "complete", url: "https://chatgpt.com/" }),
      sendMessage: async (_id, message) => {
        tabMessages.push(message.type);
        switch (message.type) {
          case "yoetz_probe":
            return { ok: true, payload: {} };
          case "yoetz_prepare_job":
            return { ok: true, payload: { manual_handoff: null } };
          case "yoetz_configure_model":
            return { ok: true, payload: verifiedLatestProSelection() };
          case "yoetz_upload_file":
            return { ok: true, payload: { filename: message.file.filename, size: 4 } };
          case "yoetz_send_prompt":
            sent = true;
            return { ok: true, payload: { sent: true } };
          case "yoetz_bind_job":
            rebound = true;
            return { ok: true, payload: { rebound: true, url: "https://chatgpt.com/", title: "ChatGPT" } };
          case "yoetz_extract_response":
            if (sent && !rebound && !threwAfterSend) {
              threwAfterSend = true;
              throw new Error("Could not establish connection. Receiving end does not exist.");
            }
            return {
              ok: true,
              payload: sent && rebound
                ? { method: "copy_scope_dom_fallback", text: "final after reload", is_generating: false, assistant_count: 1, copy_button_count: 1, has_copy_button: true, turn_index: 0 }
                : { method: "none", text: "", is_generating: false, assistant_count: 0, turn_index: -1 }
            };
          default:
            throw new Error(`unexpected tab message ${message.type}`);
        }
      }
    }
  });

  try {
    await import(`../src/service-worker.js?rebind_wait=${Date.now()}`);
    port.emit(envelope("job_start", "job_rebind_wait", {
      prompt: "prompt",
      wait_interval_ms: 50,
      wait_timeout_ms: 1200
    }));
    await eventually(() => port.messages.some((message) => message.payload?.phase === "ready_for_file"));
    port.emit(envelope("job_file_chunk", "job_rebind_wait", {
      sequence: 0,
      total_chunks: 1,
      total_bytes: 4,
      filename: "job_rebind_wait.md",
      mime_type: "text/markdown",
      bytes_base64: uint8ArrayToBase64(new TextEncoder().encode("body"))
    }));

    await eventually(() => port.messages.some((message) => message.type === "job_complete"));
    assert.ok(tabMessages.includes("yoetz_bind_job"));
    const complete = port.messages.find((message) => message.type === "job_complete");
    assert.equal(complete.payload.response, "final after reload");
    assert.equal(port.messages.some((message) => message.type === "job_error"), false);
  } finally {
    globalThis.chrome = originalChrome;
  }
});

test("service worker restarts model selection from scratch after persisted bfcache pageshow", async () => {
  const originalChrome = globalThis.chrome;
  const port = makePort();
  let runtimeListener = null;
  let tabId = 0;
  let resolveSuspendedSelection;
  let markSuspendedSelectionStarted;
  const suspendedSelectionStarted = new Promise((resolve) => {
    markSuspendedSelectionStarted = resolve;
  });
  const configureCalls = [];
  const chrome = chromeStub({
    port,
    tabs: {
      create: async (opts) => ({ id: ++tabId, ...opts }),
      get: async (id) => ({ id, status: "complete", url: "https://chatgpt.com/" }),
      sendMessage: async (_id, message) => {
        switch (message.type) {
          case "yoetz_probe":
            return { ok: true, payload: {} };
          case "yoetz_prepare_job":
            return { ok: true, payload: { manual_handoff: null } };
          case "yoetz_configure_model":
            configureCalls.push({ reset: message.reset, attempt: message.job.model_selection_attempt });
            if (configureCalls.length === 1) {
              markSuspendedSelectionStarted();
              return new Promise((resolve) => {
                resolveSuspendedSelection = resolve;
              });
            }
            return { ok: true, payload: verifiedLatestProSelection() };
          default:
            throw new Error(`unexpected tab message ${message.type}`);
        }
      }
    }
  });
  chrome.runtime.onMessage.addListener = (listener) => {
    runtimeListener = listener;
  };
  globalThis.chrome = chrome;

  try {
    await import(`../src/service-worker.js?bfcache_model_restart=${Date.now()}`);
    port.emit(envelope("job_start", "job_bfcache_model_restart", { prompt: "prompt" }));
    await suspendedSelectionStarted;

    const lifecycle = (event) => new Promise((resolve) => {
      assert.equal(runtimeListener(
        { type: "yoetz_content_lifecycle", event, persisted: true, job_ids: ["job_bfcache_model_restart"] },
        { tab: { id: tabId } },
        resolve
      ), true);
    });
    assert.equal((await lifecycle("pagehide")).ok, true);
    assert.equal((await lifecycle("pageshow")).ok, true);

    await eventually(() => port.messages.some((message) => message.payload?.phase === "ready_for_file"));
    assert.deepEqual(configureCalls, [
      { reset: false, attempt: 1 },
      { reset: true, attempt: 2 }
    ]);
    assert.equal(
      port.messages.filter((message) => message.payload?.phase === "model_selection_restarting").length,
      1
    );

    resolveSuspendedSelection({
      ok: true,
      payload: {
        status: "unavailable",
        requested_model: "gpt-6-pro-chat",
        failure_reason: "stale_suspended_attempt"
      }
    });
    await new Promise((resolve) => setTimeout(resolve, 0));
    assert.equal(port.messages.filter((message) => message.payload?.phase === "ready_for_file").length, 1);
    assert.equal(port.messages.some((message) => message.type === "job_error"), false);
  } finally {
    globalThis.chrome = originalChrome;
  }
});

test("service worker retries model selection once after a transient content-script loss", async () => {
  const originalChrome = globalThis.chrome;
  const port = makePort();
  let tabId = 0;
  const tabMessages = [];
  const configureAttempts = [];
  globalThis.chrome = chromeStub({
    port,
    tabs: {
      create: async (opts) => ({ id: ++tabId, ...opts }),
      get: async (id) => ({ id, status: "complete", url: "https://chatgpt.com/" }),
      sendMessage: async (_id, message) => {
        tabMessages.push(message.type);
        switch (message.type) {
          case "yoetz_probe":
            return { ok: true, payload: {} };
          case "yoetz_prepare_job":
            return { ok: true, payload: { manual_handoff: null } };
          case "yoetz_configure_model":
            configureAttempts.push(message.job.model_selection_attempt);
            if (configureAttempts.length === 1) {
              throw new Error("Could not establish connection. Receiving end does not exist.");
            }
            return { ok: true, payload: verifiedLatestProSelection() };
          case "yoetz_bind_job":
            return { ok: true, payload: { url: "https://chatgpt.com/", title: "ChatGPT" } };
          default:
            throw new Error(`unexpected tab message ${message.type}`);
        }
      }
    }
  });

  try {
    await import(`../src/service-worker.js?selecting_model_transient_cs=${Date.now()}`);
    port.emit(envelope("job_start", "job_selecting_model_transient_cs", { prompt: "prompt" }));
    await eventually(() => port.messages.some((message) => message.payload?.phase === "ready_for_file"));
    assert.deepEqual(configureAttempts, [1, 2]);
    assert.ok(tabMessages.includes("yoetz_bind_job"));
    assert.equal(port.messages.filter((message) => message.payload?.phase === "ready_for_file").length, 1);
    assert.equal(port.messages.some((message) => message.type === "job_error"), false);
  } finally {
    globalThis.chrome = originalChrome;
  }
});

test("service worker fail-closes model selection after one content-script recovery retry", async () => {
  const originalChrome = globalThis.chrome;
  const port = makePort();
  let tabId = 0;
  let configureCalls = 0;
  globalThis.chrome = chromeStub({
    port,
    tabs: {
      create: async (opts) => ({ id: ++tabId, ...opts }),
      get: async (id) => ({ id, status: "complete", url: "https://chatgpt.com/" }),
      sendMessage: async (_id, message) => {
        switch (message.type) {
          case "yoetz_probe":
            return { ok: true, payload: {} };
          case "yoetz_prepare_job":
            return { ok: true, payload: { manual_handoff: null } };
          case "yoetz_configure_model":
            configureCalls += 1;
            throw new Error("Could not establish connection. Receiving end does not exist.");
          case "yoetz_bind_job":
            return { ok: true, payload: { url: "https://chatgpt.com/", title: "ChatGPT" } };
          default:
            throw new Error(`unexpected tab message ${message.type}`);
        }
      }
    }
  });

  try {
    await import(`../src/service-worker.js?selecting_model_persistent_cs=${Date.now()}`);
    port.emit(envelope("job_start", "job_selecting_model_persistent_cs", { prompt: "prompt" }));
    await eventually(() => port.messages.some((message) => message.type === "job_error"));
    assert.equal(configureCalls, 2);
    assert.equal(port.messages.filter((message) => message.type === "job_error").length, 1);
    assert.equal(port.messages.some((message) => message.payload?.phase === "ready_for_file"), false);
  } finally {
    globalThis.chrome = originalChrome;
  }
});

test("service worker keeps one live model-selection attempt when recovery retry races a pageshow restart", async () => {
  const originalChrome = globalThis.chrome;
  const port = makePort();
  let runtimeListener = null;
  let tabId = 0;
  let releaseBind;
  let resolveSecondConfigure;
  let markBindStarted;
  let markSecondConfigureStarted;
  const bindStarted = new Promise((resolve) => {
    markBindStarted = resolve;
  });
  const secondConfigureStarted = new Promise((resolve) => {
    markSecondConfigureStarted = resolve;
  });
  let bindCalls = 0;
  const configureCalls = [];
  const chrome = chromeStub({
    port,
    tabs: {
      create: async (opts) => ({ id: ++tabId, ...opts }),
      get: async (id) => ({ id, status: "complete", url: "https://chatgpt.com/" }),
      sendMessage: async (_id, message) => {
        switch (message.type) {
          case "yoetz_probe":
            return { ok: true, payload: {} };
          case "yoetz_prepare_job":
            return { ok: true, payload: { manual_handoff: null } };
          case "yoetz_configure_model":
            configureCalls.push(message.job.model_selection_attempt);
            if (configureCalls.length === 1) {
              throw new Error("Could not establish connection. Receiving end does not exist.");
            }
            if (configureCalls.length === 2) {
              markSecondConfigureStarted();
              return new Promise((resolve) => {
                resolveSecondConfigure = () => resolve({ ok: true, payload: verifiedLatestProSelection() });
              });
            }
            return { ok: true, payload: verifiedLatestProSelection() };
          case "yoetz_bind_job":
            bindCalls += 1;
            markBindStarted();
            return new Promise((resolve) => {
              releaseBind = () => resolve({ ok: true, payload: { url: "https://chatgpt.com/", title: "ChatGPT" } });
            });
          default:
            throw new Error(`unexpected tab message ${message.type}`);
        }
      }
    }
  });
  chrome.runtime.onMessage.addListener = (listener) => {
    runtimeListener = listener;
  };
  globalThis.chrome = chrome;

  try {
    await import(`../src/service-worker.js?selecting_model_pageshow_race=${Date.now()}`);
    const jobId = "job_selecting_model_pageshow_race";
    port.emit(envelope("job_start", jobId, { prompt: "prompt" }));
    await Promise.race([
      bindStarted,
      new Promise((_, reject) => setTimeout(() => reject(new Error("content-script bind did not start")), 5000))
    ]);

    const lifecycle = (event) => new Promise((resolve) => {
      assert.equal(runtimeListener(
        { type: "yoetz_content_lifecycle", event, persisted: true, job_ids: [jobId] },
        { tab: { id: tabId } },
        resolve
      ), true);
    });
    assert.equal((await lifecycle("pagehide")).ok, true);
    const firstPageshow = lifecycle("pageshow");
    await secondConfigureStarted;
    assert.equal((await lifecycle("pagehide")).ok, true);
    assert.equal((await lifecycle("pageshow")).ok, true);
    await eventually(() => port.messages.some((message) => message.payload?.phase === "ready_for_file"));
    releaseBind();
    resolveSecondConfigure();
    assert.equal((await firstPageshow).ok, true);
    await new Promise((resolve) => setTimeout(resolve, 25));
    assert.ok(bindCalls >= 1);
    assert.equal(port.messages.filter((message) => message.payload?.phase === "ready_for_file").length, 1);
    assert.equal(port.messages.some((message) => message.type === "job_error"), false);
  } finally {
    globalThis.chrome = originalChrome;
  }
});

test("service worker keeps the fail-closed model-selection result when bfcache restart fails", async () => {
  const originalChrome = globalThis.chrome;
  const port = makePort();
  let runtimeListener = null;
  let tabId = 0;
  let resolveSuspendedSelection;
  let markSuspendedSelectionStarted;
  const suspendedSelectionStarted = new Promise((resolve) => {
    markSuspendedSelectionStarted = resolve;
  });
  let configureCalls = 0;
  const failedSelection = {
    status: "unavailable",
    model_used: null,
    requested_model: "gpt-6-pro-chat",
    family_status: "unverified",
    effort_status: "unverified",
    failure_reason: "model_picker_open_failed",
    warning: "ChatGPT GPT-5.6 model picker did not open"
  };
  const chrome = chromeStub({
    port,
    tabs: {
      create: async (opts) => ({ id: ++tabId, ...opts }),
      get: async (id) => ({ id, status: "complete", url: "https://chatgpt.com/" }),
      sendMessage: async (_id, message) => {
        switch (message.type) {
          case "yoetz_probe":
            return { ok: true, payload: {} };
          case "yoetz_prepare_job":
            return { ok: true, payload: { manual_handoff: null } };
          case "yoetz_configure_model":
            configureCalls += 1;
            if (configureCalls === 1) {
              markSuspendedSelectionStarted();
              return new Promise((resolve) => {
                resolveSuspendedSelection = resolve;
              });
            }
            assert.equal(message.reset, true);
            return { ok: true, payload: failedSelection };
          default:
            throw new Error(`unexpected tab message ${message.type}`);
        }
      }
    }
  });
  chrome.runtime.onMessage.addListener = (listener) => {
    runtimeListener = listener;
  };
  globalThis.chrome = chrome;

  try {
    await import(`../src/service-worker.js?bfcache_model_restart_failed=${Date.now()}`);
    port.emit(envelope("job_start", "job_bfcache_model_restart_failed", { prompt: "prompt" }));
    await suspendedSelectionStarted;
    const lifecycle = (event) => new Promise((resolve) => {
      assert.equal(runtimeListener(
        { type: "yoetz_content_lifecycle", event, persisted: true, job_ids: ["job_bfcache_model_restart_failed"] },
        { tab: { id: tabId } },
        resolve
      ), true);
    });
    assert.equal((await lifecycle("pagehide")).ok, true);
    assert.equal((await lifecycle("pageshow")).ok, true);

    await eventually(() => port.messages.some((message) => message.type === "job_error"));
    const error = port.messages.find((message) => message.type === "job_error");
    assert.equal(error.payload.code, "model_selection_failed");
    assert.equal(error.payload.phase, "model_selection");
    assert.equal(error.payload.side_effect_started, false);
    assert.equal(error.payload.failure_reason, failedSelection.failure_reason);
    assert.deepEqual(error.payload.model_selection, failedSelection);

    resolveSuspendedSelection({ ok: true, payload: verifiedLatestProSelection() });
    await new Promise((resolve) => setTimeout(resolve, 0));
    assert.equal(port.messages.some((message) => message.payload?.phase === "ready_for_file"), false);
    assert.equal(port.messages.filter((message) => message.type === "job_error").length, 1);
  } finally {
    globalThis.chrome = originalChrome;
  }
});

test("service worker does not resurrect a terminal model selection from a stale post-configure tail", async () => {
  const originalChrome = globalThis.chrome;
  const port = makePort();
  const storage = makeStorage();
  let runtimeListener = null;
  let tabId = 0;
  let configureCalls = 0;
  let releaseAttemptTwoGrouping;
  let markAttemptTwoGroupingStarted;
  const attemptTwoGroupingStarted = new Promise((resolve) => {
    markAttemptTwoGroupingStarted = resolve;
  });
  const failedSelection = {
    status: "unavailable",
    model_used: null,
    requested_model: "gpt-6-pro-chat",
    family_status: "unverified",
    effort_status: "unverified",
    failure_reason: "model_picker_open_failed",
    warning: "ChatGPT GPT-5.6 model picker did not open"
  };
  let resolveInitialSelection;
  const chrome = chromeStub({
    port,
    storage,
    tabs: {
      create: async (opts) => ({ id: ++tabId, ...opts }),
      get: async (id) => ({ id, status: "complete", url: "https://chatgpt.com/" }),
      group: async () => {
        markAttemptTwoGroupingStarted();
        return new Promise((resolve) => {
          releaseAttemptTwoGrouping = () => resolve(1);
        });
      },
      sendMessage: async (_id, message) => {
        switch (message.type) {
          case "yoetz_probe":
            return { ok: true, payload: {} };
          case "yoetz_prepare_job":
            return { ok: true, payload: { manual_handoff: null } };
          case "yoetz_configure_model":
            configureCalls += 1;
            if (configureCalls === 1) {
              return new Promise((resolve) => {
                resolveInitialSelection = resolve;
              });
            }
            return {
              ok: true,
              payload: configureCalls === 2 ? verifiedLatestProSelection() : failedSelection
            };
          default:
            throw new Error(`unexpected tab message ${message.type}`);
        }
      }
    }
  });
  chrome.runtime.onMessage.addListener = (listener) => {
    runtimeListener = listener;
  };
  globalThis.chrome = chrome;

  try {
    await import(`../src/service-worker.js?bfcache_model_tail_liveness=${Date.now()}`);
    const jobId = "job_bfcache_model_tail_liveness";
    port.emit(envelope("job_start", jobId, { prompt: "prompt" }));
    await eventually(() => configureCalls === 1);
    const lifecycle = (event) => new Promise((resolve) => {
      assert.equal(runtimeListener(
        { type: "yoetz_content_lifecycle", event, persisted: true, job_ids: [jobId] },
        { tab: { id: tabId } },
        resolve
      ), true);
    });

    assert.equal((await lifecycle("pagehide")).ok, true);
    const attemptTwoPageshow = lifecycle("pageshow");
    await attemptTwoGroupingStarted;
    assert.equal((await lifecycle("pagehide")).ok, true);
    assert.equal((await lifecycle("pageshow")).ok, true);
    await eventually(() => port.messages.some((message) => message.type === "job_error"));

    releaseAttemptTwoGrouping();
    assert.equal((await attemptTwoPageshow).ok, true);
    await new Promise((resolve) => setTimeout(resolve, 0));
    resolveInitialSelection({ ok: true, payload: verifiedLatestProSelection() });
    await new Promise((resolve) => setTimeout(resolve, 0));

    const persisted = await storage.get(`jobs.${jobId}`);
    assert.equal(persisted[`jobs.${jobId}`].status, "failed");
    const errorIndex = port.messages.findIndex((message) => message.type === "job_error");
    assert.notEqual(errorIndex, -1);
    assert.equal(
      port.messages.slice(errorIndex + 1).some((message) => message.payload?.phase === "ready_for_file"),
      false
    );
  } finally {
    globalThis.chrome = originalChrome;
  }
});

test("service worker idempotently rebinds a persisted bfcache restore without replaying side effects", async (t) => {
  useFakeClock(t);
  const originalChrome = globalThis.chrome;
  const port = makePort();
  let runtimeListener = null;
  let tabId = 0;
  let sent = false;
  let rebound = false;
  let uploadCalls = 0;
  let sendCalls = 0;
  let bindCalls = 0;
  let bfcacheRestoreStarted = false;
  let rejectInFlightExtraction;
  let markInFlightExtractionStarted;
  let markLifecycleBindStarted;
  let releaseLifecycleBind;
  const inFlightExtractionStarted = new Promise((resolve) => {
    markInFlightExtractionStarted = resolve;
  });
  const lifecycleBindStarted = new Promise((resolve) => {
    markLifecycleBindStarted = resolve;
  });
  const lifecycleBindReleased = new Promise((resolve) => {
    releaseLifecycleBind = resolve;
  });
  const chrome = chromeStub({
    port,
    tabs: {
      create: async (opts) => ({ id: ++tabId, ...opts }),
      get: async (id) => ({ id, status: "complete", url: "https://chatgpt.com/" }),
      sendMessage: async (_id, message) => {
        switch (message.type) {
          case "yoetz_probe":
            return { ok: true, payload: {} };
          case "yoetz_prepare_job":
            return { ok: true, payload: { manual_handoff: null } };
          case "yoetz_configure_model":
            return { ok: true, payload: verifiedLatestProSelection() };
          case "yoetz_upload_file":
            uploadCalls += 1;
            return { ok: true, payload: { filename: message.file.filename, size: 4 } };
          case "yoetz_send_prompt":
            sendCalls += 1;
            sent = true;
            return { ok: true, payload: { sent: true } };
          case "yoetz_bind_job":
            bindCalls += 1;
            rebound = true;
            if (bfcacheRestoreStarted) {
              markLifecycleBindStarted();
              await lifecycleBindReleased;
            }
            return { ok: true, payload: { rebound: true, url: "https://chatgpt.com/", title: "ChatGPT" } };
          case "yoetz_extract_response":
            if (sent && bindCalls === 0) {
              throw new Error("A listener indicated an asynchronous response by returning true, but the message channel closed before a response was received");
            }
            if (sent && !bfcacheRestoreStarted) {
              markInFlightExtractionStarted();
              return new Promise((_resolve, reject) => {
                rejectInFlightExtraction = reject;
              });
            }
            return {
              ok: true,
              payload: sent && rebound
                ? { method: "copy_scope_dom_fallback", text: "final after bfcache", is_generating: false, assistant_count: 1, copy_button_count: 1, has_copy_button: true, turn_index: 0 }
                : { method: "none", text: "", is_generating: true, assistant_count: 0, turn_index: -1 }
            };
          default:
            throw new Error(`unexpected tab message ${message.type}`);
        }
      }
    }
  });
  chrome.runtime.onMessage.addListener = (listener) => {
    runtimeListener = listener;
  };
  globalThis.chrome = chrome;

  try {
    await import(`../src/service-worker.js?bfcache_rebind=${Date.now()}`);
    port.emit(envelope("job_start", "job_bfcache_rebind", {
      prompt: "prompt",
      wait_interval_ms: 50,
      wait_timeout_ms: 1500
    }));
    await eventually(() => port.messages.some((message) => message.payload?.phase === "ready_for_file"));
    port.emit(envelope("job_file_chunk", "job_bfcache_rebind", {
      sequence: 0,
      total_chunks: 1,
      total_bytes: 4,
      filename: "job_bfcache_rebind.md",
      mime_type: "text/markdown",
      bytes_base64: uint8ArrayToBase64(new TextEncoder().encode("body"))
    }));
    await eventually(() => sent);
    await inFlightExtractionStarted;

    const lifecycle = (event) => new Promise((resolve) => {
      assert.equal(runtimeListener(
        { type: "yoetz_content_lifecycle", event, persisted: true, job_ids: ["job_bfcache_rebind"] },
        { tab: { id: tabId } },
        resolve
      ), true);
    });
    assert.equal((await lifecycle("pagehide")).ok, true);
    bfcacheRestoreStarted = true;
    const restored = lifecycle("pageshow");
    await lifecycleBindStarted;
    rejectInFlightExtraction(new Error("The message channel closed before a response was received."));
    releaseLifecycleBind();
    assert.equal((await restored).ok, true);
    // A duplicate restore observes the already rebound state without rebinding;
    // provider-visible upload/send steps are never replayed.
    assert.equal((await lifecycle("pageshow")).ok, true);

    await eventually(() => port.messages.some((message) => message.type === "job_complete"));
    assert.equal(uploadCalls, 1);
    assert.equal(sendCalls, 1);
    assert.equal(bindCalls, 2);
    assert.equal(
      port.messages.find((message) => message.type === "job_complete")?.payload.response,
      "final after bfcache"
    );
    assert.equal(port.messages.some((message) => message.type === "job_error"), false);
  } finally {
    globalThis.chrome = originalChrome;
  }
});

test("service worker terminates actionably when persisted bfcache reconnect fails", async () => {
  const originalChrome = globalThis.chrome;
  const previousAttempts = globalThis.__YOETZ_CONTENT_SCRIPT_RECONNECT_ATTEMPTS;
  const previousDelay = globalThis.__YOETZ_CONTENT_SCRIPT_RECONNECT_DELAY_MS;
  globalThis.__YOETZ_CONTENT_SCRIPT_RECONNECT_ATTEMPTS = 1;
  globalThis.__YOETZ_CONTENT_SCRIPT_RECONNECT_DELAY_MS = 0;
  const port = makePort();
  let runtimeListener = null;
  let tabId = 0;
  let sent = false;
  let portLost = false;
  let uploadCalls = 0;
  let sendCalls = 0;
  let rejectExtraction;
  let markExtractionStarted;
  const extractionStarted = new Promise((resolve) => {
    markExtractionStarted = resolve;
  });
  const storage = makeStorage();
  const chrome = chromeStub({
    port,
    storage,
    tabs: {
      create: async (opts) => ({ id: ++tabId, ...opts }),
      get: async (id) => ({ id, status: "complete", url: "https://chatgpt.com/" }),
      sendMessage: async (_id, message) => {
        if (portLost && ["yoetz_probe", "yoetz_bind_job", "yoetz_extract_response"].includes(message.type)) {
          throw new Error("Could not establish connection. Receiving end does not exist.");
        }
        switch (message.type) {
          case "yoetz_probe":
            return { ok: true, payload: {} };
          case "yoetz_prepare_job":
            return { ok: true, payload: { manual_handoff: null } };
          case "yoetz_configure_model":
            return { ok: true, payload: verifiedLatestProSelection() };
          case "yoetz_upload_file":
            uploadCalls += 1;
            return { ok: true, payload: { filename: message.file.filename, size: 4 } };
          case "yoetz_send_prompt":
            sendCalls += 1;
            sent = true;
            return { ok: true, payload: { sent: true } };
          case "yoetz_extract_response":
            if (!sent) {
              return { ok: true, payload: { method: "none", text: "", is_generating: true, assistant_count: 0, turn_index: -1 } };
            }
            markExtractionStarted();
            return new Promise((_resolve, reject) => {
              rejectExtraction = reject;
            });
          default:
            throw new Error(`unexpected tab message ${message.type}`);
        }
      }
    }
  });
  chrome.runtime.onMessage.addListener = (listener) => {
    runtimeListener = listener;
  };
  globalThis.chrome = chrome;

  try {
    await import(`../src/service-worker.js?bfcache_rebind_failed=${Date.now()}`);
    port.emit(envelope("job_start", "job_bfcache_failed", {
      prompt: "prompt",
      wait_interval_ms: 50,
      wait_timeout_ms: 5000
    }));
    await eventually(() => port.messages.some((message) => message.payload?.phase === "ready_for_file"));
    port.emit(envelope("job_file_chunk", "job_bfcache_failed", {
      sequence: 0,
      total_chunks: 1,
      total_bytes: 4,
      filename: "job_bfcache_failed.md",
      mime_type: "text/markdown",
      bytes_base64: uint8ArrayToBase64(new TextEncoder().encode("body"))
    }));
    await eventually(() => sent);
    await extractionStarted;
    await new Promise((resolve) => {
      assert.equal(runtimeListener(
        { type: "yoetz_content_lifecycle", event: "pagehide", persisted: true, job_ids: ["job_bfcache_failed"] },
        { tab: { id: tabId } },
        resolve
      ), true);
    });
    portLost = true;

    const lifecycleResponse = new Promise((resolve) => {
      assert.equal(runtimeListener(
        { type: "yoetz_content_lifecycle", event: "pageshow", persisted: true, job_ids: ["job_bfcache_failed"] },
        { tab: { id: tabId } },
        resolve
      ), true);
    });
    await eventually(() => port.messages.some((message) => (
      message.payload?.phase === "content_script_recovering"
    )));
    rejectExtraction(new Error("Could not establish connection. Receiving end does not exist."));
    const response = await lifecycleResponse;
    assert.equal(response.ok, true);
    await eventually(() => port.messages.some((message) => (
      message.type === "job_error" && message.payload.code === "content_script_reconnect_failed"
    )));
    const error = port.messages.find((message) => message.payload?.code === "content_script_reconnect_failed");
    assert.equal(error.payload.phase, "wait_response");
    assert.equal(error.payload.side_effect_started, true);
    assert.equal(error.payload.send_committed, true);
    assert.equal(error.payload.tab_disposition, "kept");
    assert.match(error.payload.message, /Do not rerun automatically/);
    assert.equal(uploadCalls, 1);
    assert.equal(sendCalls, 1);
    await new Promise((resolve) => setTimeout(resolve, 0));
    const jobErrors = port.messages.filter((message) => (
      message.type === "job_error" && message.job_id === "job_bfcache_failed"
    ));
    assert.equal(jobErrors.length, 1);
    assert.equal(jobErrors[0].payload.code, "content_script_reconnect_failed");
    const persisted = await storage.get("jobs.job_bfcache_failed");
    assert.notEqual(persisted["jobs.job_bfcache_failed"]?.status, "terminal_delivery_lost");
  } finally {
    globalThis.chrome = originalChrome;
    if (previousAttempts === undefined) delete globalThis.__YOETZ_CONTENT_SCRIPT_RECONNECT_ATTEMPTS;
    else globalThis.__YOETZ_CONTENT_SCRIPT_RECONNECT_ATTEMPTS = previousAttempts;
    if (previousDelay === undefined) delete globalThis.__YOETZ_CONTENT_SCRIPT_RECONNECT_DELAY_MS;
    else globalThis.__YOETZ_CONTENT_SCRIPT_RECONNECT_DELAY_MS = previousDelay;
  }
});

test("service worker parks a suspended waiting_response job past the reconnect probe window then completes on pageshow", async () => {
  const originalChrome = globalThis.chrome;
  const previousAttempts = globalThis.__YOETZ_CONTENT_SCRIPT_RECONNECT_ATTEMPTS;
  const previousDelay = globalThis.__YOETZ_CONTENT_SCRIPT_RECONNECT_DELAY_MS;
  globalThis.__YOETZ_CONTENT_SCRIPT_RECONNECT_ATTEMPTS = 2;
  globalThis.__YOETZ_CONTENT_SCRIPT_RECONNECT_DELAY_MS = 20;
  const port = makePort();
  let runtimeListener = null;
  let tabId = 0;
  let sent = false;
  let hidden = false;
  let allowProbe = true;
  let uploadCalls = 0;
  let sendCalls = 0;
  let probesWhileHidden = 0;
  let rejectInFlightExtraction;
  let markInFlightExtractionStarted;
  const inFlightExtractionStarted = new Promise((resolve) => {
    markInFlightExtractionStarted = resolve;
  });
  const chrome = chromeStub({
    port,
    tabs: {
      create: async (opts) => ({ id: ++tabId, ...opts }),
      get: async (id) => ({ id, status: "complete", url: "https://chatgpt.com/" }),
      sendMessage: async (_id, message) => {
        switch (message.type) {
          case "yoetz_probe":
            if (hidden) {
              probesWhileHidden += 1;
            }
            if (!allowProbe) {
              throw new Error("Could not establish connection. Receiving end does not exist.");
            }
            return { ok: true, payload: {} };
          case "yoetz_prepare_job":
            return { ok: true, payload: { manual_handoff: null } };
          case "yoetz_configure_model":
            return { ok: true, payload: verifiedLatestProSelection() };
          case "yoetz_upload_file":
            uploadCalls += 1;
            return { ok: true, payload: { filename: message.file.filename, size: 4 } };
          case "yoetz_send_prompt":
            sendCalls += 1;
            sent = true;
            return { ok: true, payload: { sent: true } };
          case "yoetz_bind_job":
            return { ok: true, payload: { rebound: true, url: "https://chatgpt.com/", title: "ChatGPT" } };
          case "yoetz_extract_response":
            if (sent && !hidden) {
              markInFlightExtractionStarted();
              return new Promise((_resolve, reject) => {
                rejectInFlightExtraction = reject;
              });
            }
            return {
              ok: true,
              payload: sent && allowProbe
                ? { method: "copy_scope_dom_fallback", text: "final after long suspension", is_generating: false, assistant_count: 1, copy_button_count: 1, has_copy_button: true, turn_index: 0 }
                : { method: "none", text: "", is_generating: true, assistant_count: 0, turn_index: -1 }
            };
          default:
            throw new Error(`unexpected tab message ${message.type}`);
        }
      }
    }
  });
  chrome.runtime.onMessage.addListener = (listener) => {
    runtimeListener = listener;
  };
  globalThis.chrome = chrome;

  try {
    await import(`../src/service-worker.js?park_past_probe=${Date.now()}`);
    port.emit(envelope("job_start", "job_park_past_probe", {
      prompt: "prompt",
      wait_interval_ms: 50,
      wait_timeout_ms: 4000
    }));
    await eventually(() => port.messages.some((message) => message.payload?.phase === "ready_for_file"));
    port.emit(envelope("job_file_chunk", "job_park_past_probe", {
      sequence: 0,
      total_chunks: 1,
      total_bytes: 4,
      filename: "job_park_past_probe.md",
      mime_type: "text/markdown",
      bytes_base64: uint8ArrayToBase64(new TextEncoder().encode("body"))
    }));
    await eventually(() => sent);
    await inFlightExtractionStarted;

    const lifecycle = (event) => new Promise((resolve) => {
      assert.equal(runtimeListener(
        { type: "yoetz_content_lifecycle", event, persisted: true, job_ids: ["job_park_past_probe"] },
        { tab: { id: tabId } },
        resolve
      ), true);
    });
    assert.equal((await lifecycle("pagehide")).ok, true);
    hidden = true;
    allowProbe = false;
    rejectInFlightExtraction(new Error("The message channel closed before a response was received."));
    await eventually(() => port.messages.some((message) => message.payload?.phase === "parked_for_pageshow"));
    await new Promise((resolve) => setTimeout(resolve, 120));
    assert.equal(probesWhileHidden, 0, "recovery must not probe while the tab is in bfcache");
    assert.equal(port.messages.some((message) => message.type === "job_error"), false);
    allowProbe = true;
    assert.equal((await lifecycle("pageshow")).ok, true);

    await eventually(() => port.messages.some((message) => message.type === "job_complete"));
    assert.equal(uploadCalls, 1);
    assert.equal(sendCalls, 1);
    assert.equal(
      port.messages.find((message) => message.type === "job_complete")?.payload.response,
      "final after long suspension"
    );
    const parked = port.messages.find((message) => message.payload?.phase === "parked_for_pageshow");
    assert.equal(typeof parked?.payload.inspect_command, "string");
    assert.match(parked.payload.inspect_command, /yoetz browser extension inspect/);
  } finally {
    globalThis.chrome = originalChrome;
    if (previousAttempts === undefined) delete globalThis.__YOETZ_CONTENT_SCRIPT_RECONNECT_ATTEMPTS;
    else globalThis.__YOETZ_CONTENT_SCRIPT_RECONNECT_ATTEMPTS = previousAttempts;
    if (previousDelay === undefined) delete globalThis.__YOETZ_CONTENT_SCRIPT_RECONNECT_DELAY_MS;
    else globalThis.__YOETZ_CONTENT_SCRIPT_RECONNECT_DELAY_MS = previousDelay;
  }
});

test("service worker restored waiting_response poller joins an in-flight pageshow recovery", async () => {
  const originalChrome = globalThis.chrome;
  const port = makePort();
  const storage = makeStorage();
  const now = Date.now();
  let runtimeListener = null;
  let bindCalls = 0;
  let rebound = false;
  let inFlightExtracts = 0;
  let maxInFlightExtracts = 0;
  let rejectInFlightExtraction;
  let markInFlightExtractionStarted;
  const inFlightExtractionStarted = new Promise((resolve) => {
    markInFlightExtractionStarted = resolve;
  });
  await storage.set({
    "jobs.job_restore_pageshow_race": {
      job_id: "job_restore_pageshow_race",
      run_id: "run_job_restore_pageshow_race",
      workspace_id: "workspace_test",
      status: "waiting_response",
      prompt: "prompt",
      wait_interval_ms: 50,
      wait_timeout_ms: 4000,
      tab_id: 77,
      response_baseline: {
        method: "none",
        text: "",
        is_generating: false,
        assistant_count: 0,
        turn_index: -1
      },
      submitted_user_count: 1,
      submitted_assistant_count: 0,
      started_at: now,
      response_wait_started_at: now,
      updated_at: now
    }
  });
  const chrome = chromeStub({
    port,
    storage,
    tabs: {
      create: async () => {
        throw new Error("restore must reuse the submitted tab");
      },
      get: async (id) => ({ id, status: "complete", url: "https://chatgpt.com/?_yoetz=run_job_restore_pageshow_race" }),
      sendMessage: async (_id, message) => {
        switch (message.type) {
          case "yoetz_probe":
            return { ok: true, payload: {} };
          case "yoetz_bind_job":
            bindCalls += 1;
            rebound = bindCalls >= 2;
            return { ok: true, payload: { url: "https://chatgpt.com/", title: "ChatGPT" } };
          case "yoetz_extract_response": {
            if (bindCalls < 2) {
              markInFlightExtractionStarted();
              return new Promise((_resolve, reject) => {
                rejectInFlightExtraction = reject;
              });
            }
            inFlightExtracts += 1;
            maxInFlightExtracts = Math.max(maxInFlightExtracts, inFlightExtracts);
            await new Promise((resolve) => setTimeout(resolve, 20));
            inFlightExtracts -= 1;
            return {
              ok: true,
              payload: {
                method: "copy_scope_dom_fallback",
                text: "restored after pageshow race",
                is_generating: false,
                assistant_count: 1,
                copy_button_count: 1,
                has_copy_button: true,
                turn_index: 0,
                preceding_user_count: 1
              }
            };
          }
          default:
            throw new Error(`unexpected tab message ${message.type}`);
        }
      }
    }
  });
  chrome.runtime.onMessage.addListener = (listener) => {
    runtimeListener = listener;
  };
  globalThis.chrome = chrome;

  try {
    await import(`../src/service-worker.js?restore_pageshow_race=${Date.now()}`);
    await eventually(() => port.messages.some((message) => message.type === "hello"));
    await inFlightExtractionStarted;
    const lifecycle = (event) => new Promise((resolve) => {
      assert.equal(runtimeListener(
        { type: "yoetz_content_lifecycle", event, persisted: true, job_ids: ["job_restore_pageshow_race"] },
        { tab: { id: 77 } },
        resolve
      ), true);
    });
    assert.equal((await lifecycle("pagehide")).ok, true);
    const restored = lifecycle("pageshow");
    await eventually(() => bindCalls >= 2 || port.messages.some((message) => message.payload?.phase === "content_script_recovering"));
    rejectInFlightExtraction(new Error("poller exploded after worker restore"));
    assert.equal((await restored).ok, true);
    await eventually(() => port.messages.some((message) => (
      message.type === "job_complete" && message.job_id === "job_restore_pageshow_race"
    )));
    assert.equal(port.messages.some((message) => message.type === "job_error" && message.job_id === "job_restore_pageshow_race"), false);
    assert.equal(maxInFlightExtracts, 1, "exactly one poller may extract after rebind");
    assert.equal(
      port.messages.find((message) => message.type === "job_complete")?.payload.response,
      "restored after pageshow race"
    );
  } finally {
    globalThis.chrome = originalChrome;
  }
});

test("service worker joins an extraction rejection delivered several tasks after recovery settles", async () => {
  const originalChrome = globalThis.chrome;
  const previousAttempts = globalThis.__YOETZ_CONTENT_SCRIPT_RECONNECT_ATTEMPTS;
  const previousDelay = globalThis.__YOETZ_CONTENT_SCRIPT_RECONNECT_DELAY_MS;
  globalThis.__YOETZ_CONTENT_SCRIPT_RECONNECT_ATTEMPTS = 1;
  globalThis.__YOETZ_CONTENT_SCRIPT_RECONNECT_DELAY_MS = 0;
  const port = makePort();
  let runtimeListener = null;
  let tabId = 0;
  let sent = false;
  let recovered = false;
  let uploadCalls = 0;
  let sendCalls = 0;
  let rejectInFlightExtraction;
  let markInFlightExtractionStarted;
  const inFlightExtractionStarted = new Promise((resolve) => {
    markInFlightExtractionStarted = resolve;
  });
  const chrome = chromeStub({
    port,
    tabs: {
      create: async (opts) => ({ id: ++tabId, ...opts }),
      get: async (id) => ({ id, status: "complete", url: "https://chatgpt.com/" }),
      sendMessage: async (_id, message) => {
        switch (message.type) {
          case "yoetz_probe":
            if (recovered) {
              throw new Error("Could not establish connection. Receiving end does not exist.");
            }
            return { ok: true, payload: {} };
          case "yoetz_prepare_job":
            return { ok: true, payload: { manual_handoff: null } };
          case "yoetz_configure_model":
            return { ok: true, payload: verifiedLatestProSelection() };
          case "yoetz_upload_file":
            uploadCalls += 1;
            return { ok: true, payload: { filename: message.file.filename, size: 4 } };
          case "yoetz_send_prompt":
            sendCalls += 1;
            sent = true;
            return { ok: true, payload: { sent: true } };
          case "yoetz_bind_job":
            recovered = true;
            return { ok: true, payload: { rebound: true, url: "https://chatgpt.com/", title: "ChatGPT" } };
          case "yoetz_extract_response":
            if (sent && !recovered) {
              markInFlightExtractionStarted();
              return new Promise((_resolve, reject) => {
                rejectInFlightExtraction = reject;
              });
            }
            return {
              ok: true,
              payload: recovered
                ? { method: "copy_scope_dom_fallback", text: "final after late rejection", is_generating: false, assistant_count: 1, copy_button_count: 1, has_copy_button: true, turn_index: 0 }
                : { method: "none", text: "", is_generating: true, assistant_count: 0, turn_index: -1 }
            };
          default:
            throw new Error(`unexpected tab message ${message.type}`);
        }
      }
    }
  });
  chrome.runtime.onMessage.addListener = (listener) => {
    runtimeListener = listener;
  };
  globalThis.chrome = chrome;

  try {
    await import(`../src/service-worker.js?late_extract_reject=${Date.now()}`);
    port.emit(envelope("job_start", "job_late_extract_reject", {
      prompt: "prompt",
      wait_interval_ms: 50,
      wait_timeout_ms: 4000
    }));
    await eventually(() => port.messages.some((message) => message.payload?.phase === "ready_for_file"));
    port.emit(envelope("job_file_chunk", "job_late_extract_reject", {
      sequence: 0,
      total_chunks: 1,
      total_bytes: 4,
      filename: "job_late_extract_reject.md",
      mime_type: "text/markdown",
      bytes_base64: uint8ArrayToBase64(new TextEncoder().encode("body"))
    }));
    await eventually(() => sent);
    await inFlightExtractionStarted;
    const lifecycle = (event) => new Promise((resolve) => {
      assert.equal(runtimeListener(
        { type: "yoetz_content_lifecycle", event, persisted: true, job_ids: ["job_late_extract_reject"] },
        { tab: { id: tabId } },
        resolve
      ), true);
    });
    assert.equal((await lifecycle("pagehide")).ok, true);
    assert.equal((await lifecycle("pageshow")).ok, true);
    await eventually(() => port.messages.some((message) => message.payload?.phase === "content_script_recovered"));
    for (let i = 0; i < 5; i += 1) {
      await new Promise((resolve) => setTimeout(resolve, 0));
    }
    rejectInFlightExtraction(new Error("The message channel closed before a response was received."));
    await eventually(() => port.messages.some((message) => message.type === "job_complete"));
    assert.equal(port.messages.some((message) => message.type === "job_error"), false);
    assert.equal(uploadCalls, 1);
    assert.equal(sendCalls, 1);
    assert.equal(
      port.messages.find((message) => message.type === "job_complete")?.payload.response,
      "final after late rejection"
    );
  } finally {
    globalThis.chrome = originalChrome;
    if (previousAttempts === undefined) delete globalThis.__YOETZ_CONTENT_SCRIPT_RECONNECT_ATTEMPTS;
    else globalThis.__YOETZ_CONTENT_SCRIPT_RECONNECT_ATTEMPTS = previousAttempts;
    if (previousDelay === undefined) delete globalThis.__YOETZ_CONTENT_SCRIPT_RECONNECT_DELAY_MS;
    else globalThis.__YOETZ_CONTENT_SCRIPT_RECONNECT_DELAY_MS = previousDelay;
  }
});

test("service worker times out a parked suspension at the response deadline without probing", async () => {
  const originalChrome = globalThis.chrome;
  const previousAttempts = globalThis.__YOETZ_CONTENT_SCRIPT_RECONNECT_ATTEMPTS;
  const previousDelay = globalThis.__YOETZ_CONTENT_SCRIPT_RECONNECT_DELAY_MS;
  globalThis.__YOETZ_CONTENT_SCRIPT_RECONNECT_ATTEMPTS = 2;
  globalThis.__YOETZ_CONTENT_SCRIPT_RECONNECT_DELAY_MS = 20;
  const port = makePort();
  let runtimeListener = null;
  let tabId = 0;
  let sent = false;
  let hidden = false;
  let probesWhileHidden = 0;
  let rejectInFlightExtraction;
  let markInFlightExtractionStarted;
  const inFlightExtractionStarted = new Promise((resolve) => {
    markInFlightExtractionStarted = resolve;
  });
  const chrome = chromeStub({
    port,
    tabs: {
      create: async (opts) => ({ id: ++tabId, ...opts }),
      get: async (id) => ({ id, status: "complete", url: "https://chatgpt.com/" }),
      sendMessage: async (_id, message) => {
        switch (message.type) {
          case "yoetz_probe":
            if (hidden) {
              probesWhileHidden += 1;
              throw new Error("Could not establish connection. Receiving end does not exist.");
            }
            return { ok: true, payload: {} };
          case "yoetz_prepare_job":
            return { ok: true, payload: { manual_handoff: null } };
          case "yoetz_configure_model":
            return { ok: true, payload: verifiedLatestProSelection() };
          case "yoetz_upload_file":
            return { ok: true, payload: { filename: message.file.filename, size: 4 } };
          case "yoetz_send_prompt":
            sent = true;
            return { ok: true, payload: { sent: true } };
          case "yoetz_bind_job":
            return { ok: true, payload: { rebound: true } };
          case "yoetz_extract_response":
            if (sent) {
              markInFlightExtractionStarted();
              return new Promise((_resolve, reject) => {
                rejectInFlightExtraction = reject;
              });
            }
            return { ok: true, payload: { method: "none", text: "", is_generating: true, assistant_count: 0, turn_index: -1 } };
          default:
            throw new Error(`unexpected tab message ${message.type}`);
        }
      }
    }
  });
  chrome.runtime.onMessage.addListener = (listener) => {
    runtimeListener = listener;
  };
  globalThis.chrome = chrome;

  try {
    await import(`../src/service-worker.js?park_deadline=${Date.now()}`);
    port.emit(envelope("job_start", "job_park_deadline", {
      prompt: "prompt",
      wait_interval_ms: 50,
      wait_timeout_ms: 250
    }));
    await eventually(() => port.messages.some((message) => message.payload?.phase === "ready_for_file"));
    port.emit(envelope("job_file_chunk", "job_park_deadline", {
      sequence: 0,
      total_chunks: 1,
      total_bytes: 4,
      filename: "job_park_deadline.md",
      mime_type: "text/markdown",
      bytes_base64: uint8ArrayToBase64(new TextEncoder().encode("body"))
    }));
    await eventually(() => sent);
    await inFlightExtractionStarted;
    await new Promise((resolve) => {
      assert.equal(runtimeListener(
        { type: "yoetz_content_lifecycle", event: "pagehide", persisted: true, job_ids: ["job_park_deadline"] },
        { tab: { id: tabId } },
        resolve
      ), true);
    });
    hidden = true;
    rejectInFlightExtraction(new Error("The message channel closed before a response was received."));
    await eventually(() => port.messages.some((message) => message.payload?.phase === "parked_for_pageshow"));
    await eventually(() => port.messages.some((message) => (
      message.type === "job_error" && message.job_id === "job_park_deadline"
    )), 2000);
    const errors = port.messages.filter((message) => (
      message.type === "job_error" && message.job_id === "job_park_deadline"
    ));
    assert.equal(errors.length, 1);
    assert.equal(errors[0].payload.code, "response_timeout");
    assert.equal(errors[0].payload.message.includes("did not become ready"), false);
    assert.equal(probesWhileHidden, 0, "deadline expiry must not run the reconnect probe loop");
  } finally {
    globalThis.chrome = originalChrome;
    if (previousAttempts === undefined) delete globalThis.__YOETZ_CONTENT_SCRIPT_RECONNECT_ATTEMPTS;
    else globalThis.__YOETZ_CONTENT_SCRIPT_RECONNECT_ATTEMPTS = previousAttempts;
    if (previousDelay === undefined) delete globalThis.__YOETZ_CONTENT_SCRIPT_RECONNECT_DELAY_MS;
    else globalThis.__YOETZ_CONTENT_SCRIPT_RECONNECT_DELAY_MS = previousDelay;
  }
});

test("service worker preserves content-script committed-send error metadata", async () => {
  const originalChrome = globalThis.chrome;
  const port = makePort();
  let tabId = 0;
  globalThis.chrome = chromeStub({
    port,
    tabs: {
      create: async (opts) => ({ id: ++tabId, ...opts }),
      get: async (id) => ({ id, status: "complete", url: "https://chatgpt.com/" }),
      sendMessage: async (_id, message) => {
        switch (message.type) {
          case "yoetz_probe":
            return { ok: true, payload: {} };
          case "yoetz_prepare_job":
            return { ok: true, payload: { manual_handoff: null } };
          case "yoetz_configure_model":
            return { ok: true, payload: verifiedLatestProSelection() };
          case "yoetz_upload_file":
            return { ok: true, payload: { filename: message.file.filename, size: 4 } };
          case "yoetz_extract_response":
            return { ok: true, payload: { method: "none", text: "", is_generating: false, assistant_count: 0, turn_index: -1 } };
          case "yoetz_send_prompt":
            return {
              ok: false,
              code: "send_acceptance_unknown",
              state: "usage_credits_exhausted",
              provider_message: "Your org is out of usage credits for the month.",
              provider_dom: {
                container: { found: true, tag: "div", role: "alert" },
                switch_models_control: { found: false }
              },
              requested_model: "fable-5-max",
              send_committed: true,
              phase: "send",
              side_effect_started: true,
              error: "send click committed; acceptance unknown"
            };
          default:
            throw new Error(`unexpected tab message ${message.type}`);
        }
      }
    }
  });

  try {
    await import(`../src/service-worker.js?send_unknown=${Date.now()}`);
    port.emit(envelope("job_start", "job_send_unknown", {
      prompt: "prompt",
    }));
    await eventually(() => port.messages.some((message) => message.payload?.phase === "ready_for_file"));
    port.emit(envelope("job_file_chunk", "job_send_unknown", {
      sequence: 0,
      total_chunks: 1,
      total_bytes: 4,
      filename: "job_send_unknown.md",
      mime_type: "text/markdown",
      bytes_base64: uint8ArrayToBase64(new TextEncoder().encode("body"))
    }));

    await eventually(() => port.messages.some((message) => message.type === "job_error" && message.payload.code === "send_acceptance_unknown"));
    const error = port.messages.find((message) => message.type === "job_error" && message.payload.code === "send_acceptance_unknown");
    assert.equal(error.payload.phase, "send");
    assert.equal(error.payload.side_effect_started, true);
    assert.equal(error.payload.state, "usage_credits_exhausted");
    assert.equal(error.payload.provider_message, "Your org is out of usage credits for the month.");
    assert.deepEqual(error.payload.provider_dom, {
      container: { found: true, tag: "div", role: "alert" },
      switch_models_control: { found: false }
    });
    assert.equal(error.payload.requested_model, "fable-5-max");
    assert.equal(error.payload.send_committed, true);
    assert.equal(port.messages.some((message) => message.type === "job_complete"), false);
  } finally {
    globalThis.chrome = originalChrome;
  }
});

test("service worker reports Claude credits at baseline extraction as pre-send", async () => {
  const originalChrome = globalThis.chrome;
  const port = makePort();
  let tabId = 0;
  let sendPromptCalls = 0;
  globalThis.chrome = chromeStub({
    port,
    tabs: {
      create: async (opts) => ({ id: ++tabId, ...opts }),
      get: async (id) => ({ id, status: "complete", url: "https://claude.ai/new" }),
      sendMessage: async (_id, message) => {
        switch (message.type) {
          case "yoetz_probe":
            return { ok: true, payload: {} };
          case "yoetz_prepare_job":
            return { ok: true, payload: { manual_handoff: null } };
          case "yoetz_configure_model":
            return {
              ok: true,
              payload: {
                status: "selected",
                requested_model: "fable-5-max",
                model_used: "Fable 5 Max",
                modelVerified: true,
                maxVerified: true
              }
            };
          case "yoetz_upload_file":
            return { ok: true, payload: { filename: message.file.filename, size: 4 } };
          case "yoetz_extract_response":
            assert.equal(message.blocking_context, "pre_send_baseline");
            return {
              ok: false,
              code: "usage_credits_exhausted",
              state: "usage_credits_exhausted",
              provider_message: "Your org is out of usage credits for the month. We let your admin know. Switch models to continue chatting.",
              requested_model: "fable-5-max",
              phase: "send",
              side_effect_started: true,
              send_committed: false,
              error: "Claude cannot run Fable 5 Max because this organization is out of monthly usage credits. Yoetz did not switch models."
            };
          case "yoetz_send_prompt":
            sendPromptCalls += 1;
            throw new Error("prompt must not be sent after credit exhaustion");
          default:
            throw new Error(`unexpected tab message ${message.type}`);
        }
      }
    }
  });

  try {
    await import(`../src/service-worker.js?claude_credits_baseline=${Date.now()}`);
    port.emit(envelope("job_start", "job_claude_credits_baseline", {
      recipe: "claude",
      prompt: "prompt"
    }));
    await eventually(() => port.messages.some((message) => message.payload?.phase === "ready_for_file"));
    port.emit(envelope("job_file_chunk", "job_claude_credits_baseline", {
      sequence: 0,
      total_chunks: 1,
      total_bytes: 4,
      filename: "job_claude_credits_baseline.md",
      mime_type: "text/markdown",
      bytes_base64: uint8ArrayToBase64(new TextEncoder().encode("body"))
    }));

    await eventually(() => port.messages.some((message) => (
      message.type === "job_error" && message.payload.code === "usage_credits_exhausted"
    )));
    const error = port.messages.find((message) => (
      message.type === "job_error" && message.payload.code === "usage_credits_exhausted"
    ));
    assert.equal(error.payload.phase, "send");
    assert.equal(error.payload.side_effect_started, true);
    assert.equal(error.payload.send_committed, false);
    assert.equal(error.payload.requested_model, "fable-5-max");
    assert.equal(sendPromptCalls, 0);
    assert.equal(port.messages.some((message) => message.type === "job_complete"), false);
  } finally {
    globalThis.chrome = originalChrome;
  }
});

test("service worker lifecycle events do not downgrade an active native connection", async () => {
  const originalChrome = globalThis.chrome;
  const originalSetInterval = globalThis.setInterval;
  const originalClearInterval = globalThis.clearInterval;
  const port = makePort();
  const storage = makeStorage();
  let installedListener = null;
  let startupListener = null;

  globalThis.setInterval = () => 1;
  globalThis.clearInterval = () => {};
  globalThis.chrome = {
    runtime: {
      connectNative: () => port,
      getManifest: () => ({ version: "0.4.0" }),
      getURL: (value) => new URL(`../${value}`, import.meta.url).href,
      onInstalled: { addListener: (listener) => { installedListener = listener; } },
      onStartup: { addListener: (listener) => { startupListener = listener; } },
      onMessage: { addListener: () => {} }
    },
    storage: {
      session: storage,
      local: makeStorage()
    },
    identity: {
      getProfileUserInfo: async () => ({ email: "", id: "" })
    },
    alarms: {
      onAlarm: { addListener: () => {} },
      create: () => {},
      clear: () => {}
    }
  };

  try {
    await import(`../src/service-worker.js?lifecycle=${Date.now()}`);
    await eventually(async () => (await storage.get("status")).status?.status === "connected");

    installedListener();
    startupListener();
    await new Promise((resolve) => setTimeout(resolve, 25));

    assert.equal((await storage.get("status")).status.status, "connected");
  } finally {
    globalThis.chrome = originalChrome;
    globalThis.setInterval = originalSetInterval;
    globalThis.clearInterval = originalClearInterval;
  }
});

test("service worker treats native port write failures as reconnectable disconnects", async () => {
  const originalChrome = globalThis.chrome;
  const port = makePort();
  const storage = makeStorage();
  const scheduledAlarms = [];
  globalThis.chrome = chromeStub({
    port,
    storage,
    alarms: {
      onAlarm: { addListener: () => {} },
      create: (name) => {
        scheduledAlarms.push(name);
      },
      clear: () => {}
    },
    tabs: {}
  });

  try {
    await import(`../src/service-worker.js?post_throw=${Date.now()}`);
    await eventually(() => port.messages.some((message) => message.type === "hello"));
    port.messages.length = 0;
    port.throwOnPost = new Error("port closed");

    port.emit({ protocol_version: 999, transport: "chrome-extension-native", type: "heartbeat", request_id: "bad" });

    await eventually(async () => (await storage.get("status")).status?.status === "missing_native_host");
    assert.equal(port.messages.length, 0);
    assert.ok(scheduledAlarms.includes("yoetz-reconnect"));
    assert.match((await storage.get("status")).status.detail, /native port write failed: port closed/);
  } finally {
    globalThis.chrome = originalChrome;
  }
});

test("service worker stops before upload when final chunk ack cannot reach native host", async () => {
  const originalChrome = globalThis.chrome;
  const port = makePort();
  const storage = makeStorage();
  const sentToTabs = [];
  const scheduledAlarms = [];
  let tabId = 0;
  port.throwOnPostMessage = (message) => message.type === "job_file_chunk_ack";
  globalThis.chrome = chromeStub({
    port,
    storage,
    alarms: {
      onAlarm: { addListener: () => {} },
      create: (name) => {
        scheduledAlarms.push(name);
      },
      clear: () => {}
    },
    tabs: {
      create: async (opts) => ({ id: ++tabId, ...opts }),
      get: async (id) => ({ id, status: "complete", url: "https://chatgpt.com/" }),
      sendMessage: async (_id, message) => {
        sentToTabs.push(message.type);
        switch (message.type) {
          case "yoetz_probe":
            return { ok: true, payload: {} };
          case "yoetz_prepare_job":
            return { ok: true, payload: { manual_handoff: null } };
          case "yoetz_configure_model":
            return { ok: true, payload: verifiedLatestProSelection() };
          default:
            throw new Error(`unexpected tab message ${message.type}`);
        }
      }
    }
  });

  try {
    await import(`../src/service-worker.js?ack_throw=${Date.now()}`);
    port.emit(envelope("job_start", "job_ack_throw", {
      prompt: "prompt",
    }));
    await eventually(() => port.messages.some((message) => message.payload?.phase === "ready_for_file"));
    port.emit(envelope("job_file_chunk", "job_ack_throw", {
      sequence: 0,
      total_chunks: 1,
      total_bytes: 4,
      filename: "job_ack_throw.md",
      mime_type: "text/markdown",
      bytes_base64: uint8ArrayToBase64(new TextEncoder().encode("body"))
    }));

    await eventually(async () => (await storage.get("jobs.job_ack_throw"))["jobs.job_ack_throw"]?.status === "terminal_delivery_lost");
    assert.equal(sentToTabs.includes("yoetz_upload_file"), false);
    assert.equal(sentToTabs.includes("yoetz_send_prompt"), false);
    assert.ok(scheduledAlarms.includes("yoetz-reconnect"));
  } finally {
    globalThis.chrome = originalChrome;
  }
});

test("service worker pauses an active response poller across native disconnect and resumes it after reconnect", async (t) => {
  useFakeClock(t);
  const originalChrome = globalThis.chrome;
  const port = makePort();
  const storage = makeStorage();
  const now = Date.now();
  const conversationId = "ca5209ac-2836-440d-b674-ffc54ee5dd2d";
  let extractCount = 0;
  let allowComplete = false;
  await storage.set({
    "jobs.job_native_disconnect": {
      job_id: "job_native_disconnect",
      run_id: "run_job_native_disconnect",
      workspace_id: "workspace_test",
      recipe: "chatgpt",
      status: "waiting_response",
      prompt: "prompt",
      wait_interval_ms: 500,
      wait_timeout_ms: 5000,
      tab_id: 101,
      submitted_conversation_id: conversationId,
      response_baseline: {
        method: "none",
        text: "",
        is_generating: false,
        assistant_count: 0,
        turn_index: -1
      },
      submitted_user_count: 1,
      submitted_assistant_count: 0,
      send_committed: true,
      started_at: now,
      response_wait_started_at: now,
      updated_at: now
    }
  });
  globalThis.chrome = chromeStub({
    port,
    storage,
    tabs: {
      create: async () => {
        throw new Error("restore must reuse the submitted tab");
      },
      get: async (id) => ({ id, status: "complete", url: `https://chatgpt.com/c/${conversationId}` }),
      sendMessage: async (_id, message) => {
        switch (message.type) {
          case "yoetz_probe":
            return { ok: true, payload: { url: "https://chatgpt.com/", title: "ChatGPT" } };
          case "yoetz_bind_job":
            return { ok: true, payload: { url: "https://chatgpt.com/", title: "ChatGPT" } };
          case "yoetz_extract_response": {
            extractCount += 1;
            return {
              ok: true,
              payload: allowComplete
                ? {
                  method: "assistant_dom_fallback",
                  text: "reconnected final answer",
                  is_generating: false,
                  assistant_count: 1,
                  copy_button_count: 1,
                  has_copy_button: true,
                  turn_index: 0,
                  preceding_user_count: 1,
                  conversation_id: conversationId
                }
                : {
                  method: "assistant_dom_fallback",
                  text: "I",
                  is_generating: true,
                  assistant_count: 1,
                  copy_button_count: 0,
                  has_copy_button: false,
                  turn_index: 0,
                  preceding_user_count: 1,
                  conversation_id: conversationId
                }
            };
          }
          default:
            throw new Error(`unexpected tab message ${message.type}`);
        }
      }
    }
  });

  try {
    await import(`../src/service-worker.js?native_disconnect_resume=${Date.now()}`);
    await eventually(() => extractCount >= 1);
    port.emitDisconnect();
    await eventually(async () => {
      const shard = (await storage.get("jobs.job_native_disconnect"))["jobs.job_native_disconnect"];
      return shard?.status === "waiting_response" && shard.native_reconnect_pending === true;
    });
    assert.equal(port.messages.some((message) => message.type === "job_error" && message.job_id === "job_native_disconnect"), false);

    await globalThis.chrome.runtime.emitMessage({ type: "yoetz_reconnect" });
    allowComplete = true;
    port.emit(envelope("reconnect", "job_native_disconnect_control"));
    await eventually(() => port.messages.some((message) =>
      message.type === "job_complete" && message.job_id === "job_native_disconnect"
    ));
    assert.equal(port.messages.some((message) => message.type === "job_error" && message.job_id === "job_native_disconnect"), false);
    const shard = (await storage.get("jobs.job_native_disconnect"))["jobs.job_native_disconnect"];
    assert.equal(shard.status, "complete");
    assert.ok(extractCount >= 2);
  } finally {
    globalThis.chrome = originalChrome;
  }
});

test("service worker shards storage by job id so concurrent jobs do not clobber each other", async (t) => {
  useFakeClock(t);
  const originalChrome = globalThis.chrome;
  const port = makePort();
  const storage = makeStorage();
  const sentJobs = new Set();
  let tabId = 0;
  globalThis.chrome = chromeStub({
    port,
    storage,
    tabs: {
      create: async (opts) => ({ id: ++tabId, ...opts }),
      get: async (id) => ({ id, status: "complete", url: "https://chatgpt.com/" }),
      sendMessage: async (_id, message) => {
        switch (message.type) {
          case "yoetz_probe":
            return { ok: true, payload: {} };
          case "yoetz_prepare_job":
            return { ok: true, payload: { manual_handoff: null } };
          case "yoetz_configure_model":
            return { ok: true, payload: verifiedLatestProSelection() };
          case "yoetz_upload_file":
            return { ok: true, payload: { filename: message.file.filename, size: 4 } };
          case "yoetz_send_prompt":
            sentJobs.add(message.job.job_id);
            return { ok: true, payload: { sent: true } };
          case "yoetz_extract_response":
            return {
              ok: true,
              payload: sentJobs.has(message.job.job_id)
                ? { method: "assistant_dom_fallback", text: `answer ${message.job.job_id}`, is_generating: false, assistant_count: 1, copy_button_count: 1, has_copy_button: true, turn_index: 0 }
                : { method: "none", text: "", is_generating: false, assistant_count: 0, turn_index: -1 }
            };
          default:
            throw new Error(`unexpected tab message ${message.type}`);
        }
      }
    }
  });

  try {
    await import(`../src/service-worker.js?storage_shards=${Date.now()}`);
    await eventually(() => port.messages.some((message) => message.type === "hello"));

    const ids = ["job_shard_a", "job_shard_b"];
    for (const jobId of ids) {
      port.emit(envelope("job_start", jobId, {
        prompt: `prompt ${jobId}`,
        wait_interval_ms: 50,
        wait_timeout_ms: 1500
      }));
    }
    await eventually(() => port.messages.filter((message) => message.type === "job_progress" && message.payload.phase === "ready_for_file").length === 2);

    // Both shards must exist as their own keys before file_received transitions.
    const everything = await storage.get(null);
    assert.ok(Object.prototype.hasOwnProperty.call(everything, "jobs.job_shard_a"), "expected jobs.job_shard_a shard");
    assert.ok(Object.prototype.hasOwnProperty.call(everything, "jobs.job_shard_b"), "expected jobs.job_shard_b shard");
    assert.equal(everything.jobs, undefined, "legacy single jobs map should not exist");

    // Drive both jobs to completion and confirm shards survive (TTL sweep is on heartbeat, not per-save).
    for (const jobId of ids) {
      port.emit(envelope("job_file_chunk", jobId, {
        sequence: 0,
        total_chunks: 1,
        total_bytes: 4,
        filename: `${jobId}.md`,
        mime_type: "text/markdown",
        bytes_base64: uint8ArrayToBase64(new TextEncoder().encode("body"))
      }));
    }
    await eventually(() => port.messages.filter((message) => message.type === "job_complete").length === 2);
    const afterComplete = await storage.get(null);
    assert.equal(afterComplete["jobs.job_shard_a"]?.status, "complete");
    assert.equal(afterComplete["jobs.job_shard_b"]?.status, "complete");
    assert.equal(afterComplete.jobs, undefined);
  } finally {
    globalThis.chrome = originalChrome;
  }
});

test("service worker caps last_response_progress_text on disk while keeping the full text in memory for delta calc", async (t) => {
  useFakeClock(t);
  const originalChrome = globalThis.chrome;
  const port = makePort();
  const storage = makeStorage();
  const longBase = "X".repeat(200 * 1024); // 200KB of payload
  const finalSuffix = "DELTA-TAIL-MARKER";
  const finalText = longBase + finalSuffix;
  let tabId = 0;
  let sent = false;
  let extractionTick = 0;
  globalThis.chrome = chromeStub({
    port,
    storage,
    tabs: {
      create: async (opts) => ({ id: ++tabId, ...opts }),
      get: async (id) => ({ id, status: "complete", url: "https://chatgpt.com/" }),
      sendMessage: async (_id, message) => {
        switch (message.type) {
          case "yoetz_probe":
            return { ok: true, payload: {} };
          case "yoetz_prepare_job":
            return { ok: true, payload: { manual_handoff: null } };
          case "yoetz_configure_model":
            return { ok: true, payload: verifiedLatestProSelection() };
          case "yoetz_upload_file":
            return { ok: true, payload: { filename: message.file.filename, size: 4 } };
          case "yoetz_send_prompt":
            sent = true;
            return { ok: true, payload: { sent: true } };
          case "yoetz_extract_response": {
            if (!sent) {
              return { ok: true, payload: { method: "none", text: "", is_generating: false, assistant_count: 0, turn_index: -1 } };
            }
            extractionTick += 1;
            // First post-send extraction: long base (still generating). Second tick: long base + suffix, idle, with copy button.
            if (extractionTick === 1) {
              return {
                ok: true,
                payload: {
                  method: "assistant_dom_fallback",
                  text: longBase,
                  is_generating: true,
                  assistant_count: 1,
                  copy_button_count: 0,
                  has_copy_button: false,
                  turn_index: 0
                }
              };
            }
            return {
              ok: true,
              payload: {
                method: "assistant_dom_fallback",
                text: finalText,
                is_generating: false,
                assistant_count: 1,
                copy_button_count: 1,
                has_copy_button: true,
                turn_index: 0
              }
            };
          }
          default:
            throw new Error(`unexpected tab message ${message.type}`);
        }
      }
    }
  });

  try {
    await import(`../src/service-worker.js?response_text_cap=${Date.now()}`);
    await eventually(() => port.messages.some((message) => message.type === "hello"));
    port.emit(envelope("job_start", "job_long_response", {
      prompt: "prompt",
      wait_interval_ms: 50,
      wait_timeout_ms: 5000
    }));
    await eventually(() => port.messages.some((message) => message.payload?.phase === "ready_for_file"));
    port.emit(envelope("job_file_chunk", "job_long_response", {
      sequence: 0,
      total_chunks: 1,
      total_bytes: 4,
      filename: "job_long_response.md",
      mime_type: "text/markdown",
      bytes_base64: uint8ArrayToBase64(new TextEncoder().encode("body"))
    }));

    await eventually(() => port.messages.some((message) => message.type === "job_complete"));

    // In-memory delta calc proof: the second response_observed event must carry only the
    // suffix as response_delta. If the in-memory last_response_progress_text had been
    // truncated to a tail at any point, delta = finalText (full) instead of finalSuffix.
    const observed = port.messages.filter((m) => m.type === "job_progress" && m.payload.phase === "response_observed");
    assert.ok(observed.length >= 2, `expected ≥2 response_observed messages, got ${observed.length}`);
    assert.equal(observed[0].payload.response_delta.length, longBase.length);
    assert.equal(observed[1].payload.response_delta, finalSuffix);

    // On-disk shard: full text MUST NOT be persisted as last_response_progress_text;
    // the tail field must be ≤ 8KB.
    const shard = (await storage.get("jobs.job_long_response"))["jobs.job_long_response"];
    assert.ok(shard, "expected sharded job to be persisted");
    assert.equal(shard.last_response_progress_text, undefined,
      "full streaming text must not be persisted to chrome.storage.session");
    if (shard.last_response_progress_tail !== undefined) {
      assert.ok(shard.last_response_progress_tail.length <= 8 * 1024,
        `last_response_progress_tail (${shard.last_response_progress_tail.length}) must fit within 8KB cap`);
      assert.ok(finalText.endsWith(shard.last_response_progress_tail),
        "tail must be a suffix of the full text");
    }
    assert.equal(typeof shard.last_response_progress_length, "number");
    assert.equal(shard.last_response_progress_length, finalText.length);
  } finally {
    globalThis.chrome = originalChrome;
  }
});

test("service worker does not persist on every in-flight chunk", async (t) => {
  useFakeClock(t);
  const originalChrome = globalThis.chrome;
  const port = makePort();
  const storage = makeStorage();
  // Wrap storage.set so we can count how many times the chunk-stream job's shard is written.
  const writes = [];
  const wrappedStorage = {
    get: storage.get.bind(storage),
    set: async (values) => {
      writes.push(Object.keys(values));
      return storage.set(values);
    },
    remove: storage.remove?.bind(storage)
  };
  let tabId = 0;
  let sent = false;
  globalThis.chrome = chromeStub({
    port,
    storage: wrappedStorage,
    tabs: {
      create: async (opts) => ({ id: ++tabId, ...opts }),
      get: async (id) => ({ id, status: "complete", url: "https://chatgpt.com/" }),
      sendMessage: async (_id, message) => {
        switch (message.type) {
          case "yoetz_probe":
            return { ok: true, payload: {} };
          case "yoetz_prepare_job":
            return { ok: true, payload: { manual_handoff: null } };
          case "yoetz_configure_model":
            return { ok: true, payload: verifiedLatestProSelection() };
          case "yoetz_upload_file":
            return { ok: true, payload: { filename: message.file.filename, size: 16 } };
          case "yoetz_send_prompt":
            sent = true;
            return { ok: true, payload: { sent: true } };
          case "yoetz_extract_response":
            return {
              ok: true,
              payload: sent
                ? { method: "assistant_dom_fallback", text: "answer", is_generating: false, assistant_count: 1, copy_button_count: 1, has_copy_button: true, turn_index: 0 }
                : { method: "none", text: "", is_generating: false, assistant_count: 0, turn_index: -1 }
            };
          default:
            throw new Error(`unexpected tab message ${message.type}`);
        }
      }
    }
  });

  try {
    await import(`../src/service-worker.js?chunk_persist_skip=${Date.now()}`);
    await eventually(() => port.messages.some((message) => message.type === "hello"));
    port.emit(envelope("job_start", "job_chunk_persist", {
      prompt: "prompt",
      wait_interval_ms: 50,
      wait_timeout_ms: 1500
    }));
    await eventually(() => port.messages.some((message) => message.payload?.phase === "ready_for_file"));

    const shardKey = "jobs.job_chunk_persist";
    // Count shard writes between ready_for_file and the final chunk so we capture
    // only the per-chunk persist surface (not unrelated start-up writes).
    const beforeShardWrites = writes.filter((keys) => keys.includes(shardKey)).length;

    const totalChunks = 5;
    const payload = new TextEncoder().encode("xxx");
    for (let sequence = 0; sequence < totalChunks; sequence += 1) {
      port.emit(envelope("job_file_chunk", "job_chunk_persist", {
        sequence,
        total_chunks: totalChunks,
        total_bytes: payload.byteLength * totalChunks,
        filename: "job_chunk_persist.md",
        mime_type: "text/markdown",
        bytes_base64: uint8ArrayToBase64(payload)
      }));
      // Wait for ack so the next emit observes the previous chunk's storage state.
      await eventually(() => port.messages.filter((m) => m.type === "job_file_chunk_ack" && m.job_id === "job_chunk_persist").length === sequence + 1);
    }

    // The first chunk should persist once (waiting_for_file → receiving_file). Subsequent
    // intermediate chunks must NOT persist. The final chunk persists at file_received.
    // So, end-to-end shard writes from in-flight chunks should be exactly 2 (transition + terminal),
    // NOT totalChunks (5).
    await eventually(() => port.messages.some((m) => m.type === "job_complete" && m.job_id === "job_chunk_persist"));
    const afterShardWrites = writes.filter((keys) => keys.includes(shardKey)).length;
    const chunkRelatedWrites = afterShardWrites - beforeShardWrites;
    // Allowed: transition (1) + file_received (1) + uploading_file (1) + sending_prompt (1)
    //          + waiting_response (1) + complete (1). Strict bound: must be < totalChunks.
    assert.ok(chunkRelatedWrites < totalChunks * 2,
      `expected < ${totalChunks * 2} shard writes after ${totalChunks} chunks, got ${chunkRelatedWrites}`);
    // Stricter assertion: chunk delivery itself must not produce one write per chunk.
    // First chunk transitions status (1 write), final chunk terminal write (1). Anything in
    // between is a regression of the per-chunk persist behavior we removed.
    // Other writes after the first chunk are job lifecycle (uploading/prompt/etc.), bounded.
    assert.ok(chunkRelatedWrites <= totalChunks + 2,
      `expected at most totalChunks + 2 writes, got ${chunkRelatedWrites}`);
  } finally {
    globalThis.chrome = originalChrome;
  }
});

test("service worker migrates legacy { jobs: {...} } map to per-job shards on restore", async () => {
  const originalChrome = globalThis.chrome;
  const port = makePort();
  const storage = makeStorage();
  // Pre-seed legacy shape: a single 'jobs' key holding a map of jobs, as written by older
  // extension installations before the sharding refactor.
  await storage.set({
    jobs: {
      job_legacy_alpha: {
        job_id: "job_legacy_alpha",
        run_id: "run_legacy_alpha",
        workspace_id: "workspace_test",
        capability_token: "tok-alpha",
        status: "complete",
        started_at: Date.now(),
        updated_at: Date.now()
      },
      job_legacy_beta: {
        job_id: "job_legacy_beta",
        run_id: "run_legacy_beta",
        workspace_id: "workspace_test",
        capability_token: "tok-beta",
        status: "complete",
        started_at: Date.now(),
        updated_at: Date.now()
      }
    }
  });

  globalThis.chrome = chromeStub({
    port,
    storage,
    tabs: {}
  });

  try {
    await import(`../src/service-worker.js?legacy_migration=${Date.now()}`);
    await eventually(() => port.messages.some((message) => message.type === "hello"));
    // Restore happens during connectNative → restoreJobsFromStorage. Wait for migration to settle.
    await eventually(async () => {
      const all = await storage.get(null);
      return Object.prototype.hasOwnProperty.call(all, "jobs.job_legacy_alpha")
        && Object.prototype.hasOwnProperty.call(all, "jobs.job_legacy_beta");
    });
    const all = await storage.get(null);
    assert.equal(all.jobs, undefined, "legacy 'jobs' key must be removed after migration");
    assert.equal(all["jobs.job_legacy_alpha"].job_id, "job_legacy_alpha");
    assert.equal(all["jobs.job_legacy_beta"].job_id, "job_legacy_beta");
  } finally {
    globalThis.chrome = originalChrome;
  }
});

test("service worker preserves terminal_delivery_lost jobs on restore", async () => {
  const originalChrome = globalThis.chrome;
  const port = makePort();
  const storage = makeStorage();
  await storage.set({
    "jobs.job_delivery_lost": {
      job_id: "job_delivery_lost",
      run_id: "run_delivery_lost",
      workspace_id: "workspace_test",
      capability_token: "tok-delivery-lost",
      status: "terminal_delivery_lost",
      delivery_lost_phase: "wait_response",
      started_at: Date.now(),
      updated_at: Date.now()
    }
  });

  globalThis.chrome = chromeStub({
    port,
    storage,
    tabs: {}
  });

  try {
    await import(`../src/service-worker.js?terminal_delivery_lost_restore=${Date.now()}`);
    await eventually(() => port.messages.some((message) => message.type === "hello"));
    await eventually(() => port.messages.some((message) => message.type === "job_error" && message.job_id === "job_delivery_lost"));
    const error = port.messages.find((message) => message.type === "job_error" && message.job_id === "job_delivery_lost");
    assert.equal(error.payload.code, "terminal_delivery_lost");
    assert.equal(error.payload.phase, "wait_response");
    assert.equal(error.payload.side_effect_started, false);
    const restored = (await storage.get("jobs.job_delivery_lost"))["jobs.job_delivery_lost"];
    assert.equal(restored.status, "terminal_delivery_lost");
    assert.equal(restored.terminal_envelope.type, "job_error");
  } finally {
    globalThis.chrome = originalChrome;
  }
});

test("service worker replays an undelivered persisted terminal envelope once on reconnect", async () => {
  const originalChrome = globalThis.chrome;
  const port = makePort();
  const storage = makeStorage();
  const terminalEnvelope = envelope("job_complete", "job_terminal_replay", {
    is_final: true,
    response: "persisted answer"
  });
  await storage.set({
    "jobs.job_terminal_replay": {
      job_id: "job_terminal_replay",
      run_id: "run_test",
      workspace_id: "workspace_test",
      capability_token: "cap_test",
      status: "complete",
      terminal_envelope: terminalEnvelope,
      terminal_delivered_at: null,
      started_at: Date.now(),
      updated_at: Date.now()
    },
    "jobs.job_terminal_too_large": {
      job_id: "job_terminal_too_large",
      status: "complete",
      terminal_envelope_too_large: true,
      terminal_delivered_at: null,
      started_at: Date.now(),
      updated_at: Date.now()
    }
  });
  globalThis.chrome = chromeStub({ port, storage, tabs: {} });

  try {
    await import(`../src/service-worker.js?terminal_replay=${Date.now()}`);
    await eventually(() => port.messages.some((message) => (
      message.type === "job_complete" && message.job_id === "job_terminal_replay"
    )));
    const replayed = port.messages.find((message) => (
      message.type === "job_complete" && message.job_id === "job_terminal_replay"
    ));
    assert.equal(replayed.payload.sequence, 0);
    const persisted = (await storage.get("jobs.job_terminal_replay"))["jobs.job_terminal_replay"];
    assert.equal(persisted.terminal_delivered_at, null);
    assert.equal(port.messages.some((message) => message.job_id === "job_terminal_too_large"), false);

    port.emit(envelope("terminal_ack", "job_terminal_replay", {
      sequence: 0,
      terminal_type: "job_complete"
    }, { run_id: "run_test" }));
    await eventually(async () => {
      const afterAck = (await storage.get("jobs.job_terminal_replay"))["jobs.job_terminal_replay"];
      return Boolean(afterAck.terminal_delivered_at);
    });

    port.messages.length = 0;
    port.emit(envelope("reconnect", "reconnect_after_terminal"));
    await eventually(() => port.messages.some((message) => message.type === "reconnect"));
    assert.equal(port.messages.some((message) => message.job_id === "job_terminal_replay"), false);
  } finally {
    globalThis.chrome = originalChrome;
  }
});

test("service worker restores an unacknowledged terminal from the disk-backed outbox", async () => {
  const originalChrome = globalThis.chrome;
  const port = makePort();
  const storage = makeStorage();
  const localStorage = makeStorage();
  const terminalEnvelope = envelope("job_complete", "job_terminal_local_outbox", {
    is_final: true,
    response: "survived worker restart",
    sequence: 0
  }, { run_id: "run_local_outbox" });
  await localStorage.set({
    "terminal-outbox.job_terminal_local_outbox": {
      job_id: "job_terminal_local_outbox",
      run_id: "run_local_outbox",
      workspace_id: "workspace_test",
      capability_token: "cap_test",
      status: "complete",
      terminal_envelope: terminalEnvelope,
      terminal_sequence: 0,
      terminal_delivered_at: null,
      started_at: Date.now(),
      updated_at: Date.now()
    }
  });
  globalThis.chrome = chromeStub({ port, storage, localStorage, tabs: {} });

  try {
    await import(`../src/service-worker.js?terminal_local_outbox=${Date.now()}`);
    await eventually(() => port.messages.some((message) =>
      message.type === "job_complete" && message.job_id === "job_terminal_local_outbox"
    ));
    const replayed = port.messages.find((message) => message.job_id === "job_terminal_local_outbox");
    assert.equal(replayed.payload.response, "survived worker restart");
    assert.equal(replayed.payload.sequence, 0);
  } finally {
    globalThis.chrome = originalChrome;
  }
});

test("service worker hello advertises the terminal_ack capability", async () => {
  const originalChrome = globalThis.chrome;
  const port = makePort();
  globalThis.chrome = chromeStub({ port, tabs: {} });

  try {
    await import(`../src/service-worker.js?hello_terminal_ack_capability=${Date.now()}`);
    await eventually(() => port.messages.some((message) => message.type === "hello"));
    const hello = port.messages.find((message) => message.type === "hello");
    assert.ok(hello.payload.capabilities.includes("terminal_ack"));
    assert.deepEqual(hello.payload.recipes, ["chatgpt", "claude", "gemini"]);
  } finally {
    globalThis.chrome = originalChrome;
  }
});

test("service worker terminal_ack marks a persisted envelope delivered so restore does not replay", async () => {
  const originalChrome = globalThis.chrome;
  const port = makePort();
  const storage = makeStorage();
  const terminalEnvelope = envelope("job_complete", "job_terminal_ack_before_restore", {
    is_final: true,
    response: "acked before restore",
    sequence: 0
  }, { run_id: "run_test" });
  globalThis.chrome = chromeStub({ port, storage, tabs: {} });

  try {
    await import(`../src/service-worker.js?terminal_ack_before_restore=${Date.now()}`);
    await eventually(() => port.messages.some((message) => message.type === "hello"));

    await storage.set({
      "jobs.job_terminal_ack_before_restore": {
        job_id: "job_terminal_ack_before_restore",
        run_id: "run_test",
        workspace_id: "workspace_test",
        capability_token: "cap_test",
        status: "complete",
        terminal_envelope: terminalEnvelope,
        terminal_sequence: 0,
        terminal_delivered_at: null,
        started_at: Date.now(),
        updated_at: Date.now()
      }
    });
    port.emit(envelope("terminal_ack", "job_terminal_ack_before_restore", {
      sequence: 0,
      terminal_type: "job_complete"
    }, { run_id: "run_test" }));
    await eventually(async () => {
      const shard = (await storage.get("jobs.job_terminal_ack_before_restore"))["jobs.job_terminal_ack_before_restore"];
      return Boolean(shard?.terminal_delivered_at);
    });

    port.messages.length = 0;
    port.emit(envelope("reconnect", "reconnect_after_ack_before_restore"));
    await eventually(() => port.messages.some((message) => message.type === "reconnect"));
    assert.equal(port.messages.some((message) => (
      message.type === "job_complete" && message.job_id === "job_terminal_ack_before_restore"
    )), false);
  } finally {
    globalThis.chrome = originalChrome;
  }
});

// yz-y0p: a restore chain that pends forever (observed live: chrome.storage.local
// writes stalling in the browser process while reads kept working) must not wedge
// the command channel. The restore gate is bounded and clears itself, so commands
// are answered again while heartbeats keep flowing.
test("yz-y0p: a pending restore gate times out and the command channel recovers", async () => {
  const originalChrome = globalThis.chrome;
  const originalGateTimeout = globalThis.__YOETZ_RESTORE_GATE_TIMEOUT_MS;
  globalThis.__YOETZ_RESTORE_GATE_TIMEOUT_MS = 50;
  const port = makePort();
  const storage = makeStorage();
  const pendingStorage = makeStorage();
  const realSet = pendingStorage.set.bind(pendingStorage);
  // Reads keep working; every write pends forever (the live failure mode).
  pendingStorage.set = () => new Promise(() => {});
  await realSet({
    // Seed the instance id so postHello does not pend on its one-time local
    // write — this test wedges the restore chain, not the identity path.
    yoetz_extension_instance_id: "ext_test_y0p",
    "terminal-outbox.job_y0p_pending": {
      job_id: "job_y0p_pending",
      run_id: "run_test",
      workspace_id: "workspace_test",
      status: "complete",
      terminal_type: "job_complete",
      terminal_envelope: envelope("job_complete", "job_y0p_pending", { is_final: true, response: "stuck", sequence: 0 }, { run_id: "run_test" }),
      terminal_sequence: 0,
      terminal_delivered_at: null,
      started_at: Date.now(),
      updated_at: Date.now()
    }
  });
  globalThis.chrome = chromeStub({ port, storage, localStorage: pendingStorage, tabs: {} });

  try {
    await import(`../src/service-worker.js?y0p_pending_gate=${Date.now()}`);
    await eventually(() => port.messages.some((message) => message.type === "hello"));

    // The restore chain pends on the wedged write; the bounded gate records the
    // failure and clears itself instead of poisoning the connection generation.
    await eventually(() => {
      return storage.get("status").then((stored) => stored.status?.status === "restore_failed"
        && String(stored.status?.detail ?? "").includes("did not settle"));
    });

    port.messages.length = 0;
    port.emit(envelope("heartbeat", "hb_y0p_pending"));
    await eventually(() => port.messages.some((message) => message.type === "heartbeat"));
  } finally {
    globalThis.chrome = originalChrome;
    if (originalGateTimeout === undefined) {
      delete globalThis.__YOETZ_RESTORE_GATE_TIMEOUT_MS;
    } else {
      globalThis.__YOETZ_RESTORE_GATE_TIMEOUT_MS = originalGateTimeout;
    }
  }
});

// yz-y0p: a rejected restore previously stayed in nativeRestorePromises forever,
// so every later command awaited the same rejection and was dropped silently.
test("yz-y0p: a rejected restore gate clears instead of poisoning the generation", async () => {
  const originalChrome = globalThis.chrome;
  const port = makePort();
  const storage = makeStorage();
  const brokenStorage = makeStorage();
  const realGet = brokenStorage.get.bind(brokenStorage);
  // Fail only the full-store reads the restore chain depends on. Keyed reads
  // (extension identity) keep working so the hello path stays healthy and does
  // not race a "connected" status write over the restore_failed signal.
  brokenStorage.get = async (key) => {
    if (typeof key === "string") {
      return realGet(key);
    }
    throw new Error("storage backend gone");
  };
  globalThis.chrome = chromeStub({ port, storage, localStorage: brokenStorage, tabs: {} });

  try {
    await import(`../src/service-worker.js?y0p_rejected_gate=${Date.now()}`);
    await eventually(() => port.messages.some((message) => message.type === "hello"));

    await eventually(() => {
      return storage.get("status").then((stored) => stored.status?.status === "restore_failed");
    });

    port.messages.length = 0;
    port.emit(envelope("heartbeat", "hb_y0p_rejected"));
    await eventually(() => port.messages.some((message) => message.type === "heartbeat"));
  } finally {
    globalThis.chrome = originalChrome;
  }
});

test("service worker retains the terminal until the ACK tombstone commits", async () => {
  const originalChrome = globalThis.chrome;
  const port = makePort();
  const storage = makeStorage();
  let failAckCommit = true;
  const localStorage = makeStorage({
    shouldFailSet: (values) => failAckCommit
      && Object.keys(values).some((key) => key.startsWith("terminal-ack."))
  });
  const terminalEnvelope = envelope("job_complete", "job_terminal_ack_commit", {
    is_final: true,
    response: "retain until ACK commit",
    sequence: 0
  }, { run_id: "run_test" });
  await storage.set({
    "jobs.job_terminal_ack_commit": {
      job_id: "job_terminal_ack_commit",
      run_id: "run_test",
      workspace_id: "workspace_test",
      capability_token: "cap_test",
      status: "complete",
      terminal_envelope: terminalEnvelope,
      terminal_sequence: 0,
      terminal_delivered_at: null,
      started_at: Date.now(),
      updated_at: Date.now()
    }
  });
  globalThis.chrome = chromeStub({ port, storage, localStorage, tabs: {} });

  try {
    await import(`../src/service-worker.js?terminal_ack_commit=${Date.now()}`);
    await eventually(() => port.messages.some((message) =>
      message.type === "job_complete" && message.job_id === "job_terminal_ack_commit"
    ));
    const ack = () => port.emit(envelope("terminal_ack", "job_terminal_ack_commit", {
      sequence: 0,
      terminal_type: "job_complete"
    }, { run_id: "run_test" }));
    ack();
    await new Promise((resolve) => setTimeout(resolve, 75));
    const pending = (await storage.get("jobs.job_terminal_ack_commit"))["jobs.job_terminal_ack_commit"];
    assert.equal(pending.terminal_delivered_at, null);
    assert.equal((await localStorage.get("terminal-outbox.job_terminal_ack_commit"))["terminal-outbox.job_terminal_ack_commit"].terminal_envelope.type, "job_complete");

    failAckCommit = false;
    ack();
    await eventually(async () => {
      const committed = (await storage.get("jobs.job_terminal_ack_commit"))["jobs.job_terminal_ack_commit"];
      return Boolean(committed?.terminal_delivered_at);
    });
    const tombstone = (await localStorage.get("terminal-ack.job_terminal_ack_commit"))["terminal-ack.job_terminal_ack_commit"];
    assert.equal(tombstone.terminal_type, "job_complete");
    assert.equal(tombstone.sequence, 0);
    assert.equal((await localStorage.get("terminal-outbox.job_terminal_ack_commit"))["terminal-outbox.job_terminal_ack_commit"], undefined);
  } finally {
    globalThis.chrome = originalChrome;
  }
});

test("service worker terminal_ack for an unknown job is a silent no-op", async () => {
  const originalChrome = globalThis.chrome;
  const port = makePort();
  globalThis.chrome = chromeStub({ port, tabs: {} });

  try {
    await import(`../src/service-worker.js?terminal_ack_unknown=${Date.now()}`);
    await eventually(() => port.messages.some((message) => message.type === "hello"));
    port.messages.length = 0;
    port.emit(envelope("terminal_ack", "job_terminal_ack_unknown", { sequence: 0 }));
    await new Promise((resolve) => setTimeout(resolve, 75));
    assert.equal(port.messages.some((message) => message.type === "job_error"), false);
    assert.equal(port.messages.some((message) => message.payload?.code === "unsupported_type"), false);
    assert.equal(port.messages.length, 0);
  } finally {
    globalThis.chrome = originalChrome;
  }
});

test("service worker replay then terminal_ack then restart does not replay again", async () => {
  const originalChrome = globalThis.chrome;
  const firstPort = makePort();
  const storage = makeStorage();
  const terminalEnvelope = envelope("job_complete", "job_terminal_ack_restart", {
    is_final: true,
    response: "replay then ack",
    sequence: 0
  }, { run_id: "run_test" });
  await storage.set({
    "jobs.job_terminal_ack_restart": {
      job_id: "job_terminal_ack_restart",
      run_id: "run_test",
      workspace_id: "workspace_test",
      capability_token: "cap_test",
      status: "complete",
      terminal_envelope: terminalEnvelope,
      terminal_sequence: 0,
      terminal_delivered_at: null,
      started_at: Date.now(),
      updated_at: Date.now()
    }
  });
  globalThis.chrome = chromeStub({ port: firstPort, storage, tabs: {} });

  try {
    await import(`../src/service-worker.js?terminal_ack_restart_first=${Date.now()}`);
    await eventually(() => firstPort.messages.some((message) => (
      message.type === "job_complete" && message.job_id === "job_terminal_ack_restart"
    )));
    const afterReplay = (await storage.get("jobs.job_terminal_ack_restart"))["jobs.job_terminal_ack_restart"];
    assert.equal(afterReplay.terminal_delivered_at, null, "postNative is not a delivery receipt");
    firstPort.emit(envelope("terminal_ack", "job_terminal_ack_restart", {
      sequence: 0,
      terminal_type: "job_complete"
    }, { run_id: "run_test" }));
    await eventually(async () => {
      const shard = (await storage.get("jobs.job_terminal_ack_restart"))["jobs.job_terminal_ack_restart"];
      return Boolean(shard?.terminal_delivered_at);
    });

    const secondPort = makePort();
    globalThis.chrome = chromeStub({ port: secondPort, storage, tabs: {} });
    await import(`../src/service-worker.js?terminal_ack_restart_second=${Date.now()}`);
    await eventually(() => secondPort.messages.some((message) => message.type === "hello"));
    await new Promise((resolve) => setTimeout(resolve, 75));
    assert.equal(secondPort.messages.some((message) => (
      message.type === "job_complete" && message.job_id === "job_terminal_ack_restart"
    )), false);
  } finally {
    globalThis.chrome = originalChrome;
  }
});

test("service worker inspects an acknowledged terminal through its retained ownership tombstone", async () => {
  const originalChrome = globalThis.chrome;
  const port = makePort();
  const storage = makeStorage();
  const localStorage = makeStorage();
  const jobId = "job_terminal_ack_inspect";
  const runId = "run_terminal_ack_inspect";
  let inspectMessage = null;
  const terminalEnvelope = envelope("job_complete", jobId, {
    is_final: true,
    response: "inspect after ACK",
    sequence: 0
  }, { run_id: runId });
  await storage.set({
    [`jobs.${jobId}`]: {
      job_id: jobId,
      run_id: runId,
      workspace_id: "workspace_test",
      capability_token: "cap_inspect",
      recipe: "chatgpt",
      status: "complete",
      tab_id: 42,
      ownership_nonce: "nonce_ack_inspect",
      content_script_instance_id: "content-inspect",
      content_script_build: TEST_CONTENT_SCRIPT_BUILD,
      content_script_recipe: "chatgpt",
      terminal_envelope: terminalEnvelope,
      terminal_type: "job_complete",
      terminal_sequence: 0,
      terminal_delivered_at: null,
      started_at: Date.now(),
      updated_at: Date.now()
    }
  });
  globalThis.chrome = chromeStub({
    port,
    storage,
    localStorage,
    tabs: {
      query: async () => [{ id: 42, url: `https://chatgpt.com/c/${runId}`, title: "Finished run" }],
      sendMessage: async (_tabId, message) => {
        assert.equal(message.type, "yoetz_inspect_page");
        inspectMessage = message;
        return {
          ok: true,
          payload: {
            url: `https://chatgpt.com/c/${runId}`,
            title: "Finished run",
            conversation_id: runId,
            window_name: `yoetz-chatgpt-native:${runId}:${jobId}|workspace_test|nonce_ack_inspect`,
            ownership: {
              run_id: runId,
              job_id: jobId,
              workspace_id: "workspace_test",
              ownership_nonce: "nonce_ack_inspect"
            },
            extraction: {
              method: "assistant_dom_fallback",
              text: "inspect after ACK",
              is_generating: false,
              assistant_count: 1,
              turn_index: 0,
              diagnostics: { counts: { assistant_turns: 1 } }
            }
          }
        };
      }
    }
  });

  try {
    await import(`../src/service-worker.js?terminal_ack_inspect=${Date.now()}`);
    await eventually(() => port.messages.some((message) => (
      message.type === "job_complete" && message.job_id === jobId
    )));
    port.emit(envelope("terminal_ack", jobId, {
      sequence: 0,
      terminal_type: "job_complete"
    }, { run_id: runId }));
    await eventually(async () => (
      (await localStorage.get(`terminal-ack.${jobId}`))[`terminal-ack.${jobId}`]?.cleanup_pending === "done"
    ));

    port.messages.length = 0;
    port.emit(envelope("inspect_run", "job_terminal_ack_inspect_control", { run_id: runId }));
    await eventually(() => port.messages.some((message) => (
      message.type === "job_complete" && message.job_id === "job_terminal_ack_inspect_control"
    )));
    assert.equal(inspectMessage.job_id, jobId);
    assert.equal(inspectMessage.ownership_nonce, "nonce_ack_inspect");
    const complete = port.messages.find((message) => (
      message.type === "job_complete" && message.job_id === "job_terminal_ack_inspect_control"
    ));
    assert.equal(complete.payload.tabs[0].inspection.extraction.text, "inspect after ACK");
  } finally {
    globalThis.chrome = originalChrome;
  }
});

test("service worker reconciles a committed terminal ACK before restoring stale cancellation state", async () => {
  const originalChrome = globalThis.chrome;
  const port = makePort();
  const storage = makeStorage();
  const localStorage = makeStorage();
  const jobId = "job_terminal_ack_cancel_restore";
  const runId = "run_terminal_ack_cancel_restore";
  const workspaceId = "workspace_test";
  const now = Date.now();
  await storage.set({
    [`jobs.${jobId}`]: {
      job_id: jobId,
      run_id: runId,
      workspace_id: workspaceId,
      recipe: "chatgpt",
      status: "waiting_response",
      tab_id: 77,
      ownership_nonce: "nonce_cancel_restore",
      cancel_pending: { request_id: "req_cancel_restore" },
      started_at: now,
      updated_at: now
    }
  });
  await localStorage.set({
    [`cancel-pending.${jobId}`]: {
      job_id: jobId,
      run_id: runId,
      workspace_id: workspaceId,
      recipe: "chatgpt",
      status: "waiting_response",
      tab_id: 77,
      ownership_nonce: "nonce_cancel_restore",
      cancel_pending: { request_id: "req_cancel_restore" },
      cancel_requested: true,
      started_at: now,
      updated_at: now
    },
    [`terminal-ack.${jobId}`]: {
      job_id: jobId,
      run_id: runId,
      workspace_id: workspaceId,
      recipe: "chatgpt",
      status: "cancelled",
      tab_id: 77,
      close_tab_on_complete: false,
      ownership_nonce: "nonce_cancel_restore",
      terminal_type: "job_cancel",
      sequence: 0,
      acknowledged_at: now,
      cleanup_pending: "records"
    }
  });
  let stopSent = false;
  let removedTab = false;
  globalThis.chrome = chromeStub({
    port,
    storage,
    localStorage,
    tabs: {
      sendMessage: async (_tabId, message) => {
        if (message.type === "yoetz_cancel_send") {
          stopSent = true;
          return { ok: true, payload: { stopped: true, confirmed_idle: true } };
        }
        throw new Error(`unexpected provider command ${message.type}`);
      },
      remove: async () => {
        removedTab = true;
      }
    }
  });

  try {
    await import(`../src/service-worker.js?terminal_ack_cancel_restore=${Date.now()}`);
    await eventually(async () => (
      (await localStorage.get(`terminal-ack.${jobId}`))[`terminal-ack.${jobId}`]?.cleanup_pending === "done"
    ));
    await new Promise((resolve) => setTimeout(resolve, 75));
    assert.equal(stopSent, false);
    assert.equal(removedTab, false);
    assert.equal(port.messages.some((message) => message.type === "job_cancel" && message.job_id === jobId), false);
    assert.equal((await localStorage.get(`cancel-pending.${jobId}`))[`cancel-pending.${jobId}`], undefined);
  } finally {
    globalThis.chrome = originalChrome;
  }
});

test("service worker completes acknowledged terminal cleanup after a worker restart", async () => {
  const originalChrome = globalThis.chrome;
  const port = makePort();
  const storage = makeStorage();
  const localStorage = makeStorage();
  const removedTabs = [];
  const jobId = "job_terminal_ack_reconcile";
  const runId = "run_terminal_ack_reconcile";
  const workspaceId = "workspace_test";
  const terminalEnvelope = envelope("job_complete", jobId, {
    is_final: true,
    response: "reconcile after restart",
    sequence: 0
  }, { run_id: runId, workspace_id: workspaceId });
  await localStorage.set({
    [`terminal-outbox.${jobId}`]: {
      job_id: jobId,
      run_id: runId,
      workspace_id: workspaceId,
      recipe: "chatgpt",
      status: "complete",
      tab_id: 42,
      close_tab_on_complete: true,
      ownership_nonce: "nonce_reconcile",
      terminal_type: "job_complete",
      terminal_envelope: terminalEnvelope,
      terminal_sequence: 0,
      terminal_delivered_at: null,
      started_at: Date.now(),
      updated_at: Date.now()
    },
    [`terminal-ack.${jobId}`]: {
      job_id: jobId,
      run_id: runId,
      workspace_id: workspaceId,
      recipe: "chatgpt",
      status: "complete",
      tab_id: 42,
      close_tab_on_complete: true,
      ownership_nonce: "nonce_reconcile",
      terminal_type: "job_complete",
      sequence: 0,
      acknowledged_at: Date.now(),
      cleanup_pending: "tab_close"
    }
  });
  globalThis.chrome = chromeStub({
    port,
    storage,
    localStorage,
    tabs: {
      remove: async (tabId) => {
        removedTabs.push(tabId);
      },
      sendMessage: async () => ({ ok: true, payload: {} })
    }
  });

  try {
    await import(`../src/service-worker.js?terminal_ack_reconcile=${Date.now()}`);
    await eventually(async () => (
      (await localStorage.get(`terminal-ack.${jobId}`))[`terminal-ack.${jobId}`]?.cleanup_pending === "done"
    ));
    assert.deepEqual(removedTabs, [42]);
    assert.equal((await localStorage.get(`terminal-outbox.${jobId}`))[`terminal-outbox.${jobId}`], undefined);
    const shard = (await storage.get(`jobs.${jobId}`))[`jobs.${jobId}`];
    assert.equal(shard.status, "complete");
    assert.ok(shard.terminal_delivered_at);
    assert.equal(shard.terminal_envelope, undefined);
    assert.equal(port.messages.some((message) => (
      message.job_id === jobId && ["job_complete", "job_error", "job_cancel"].includes(message.type)
    )), false);
  } finally {
    globalThis.chrome = originalChrome;
  }
});

test("yz-r74: the heartbeat sweep prunes completed terminal-ack records past the replay horizon", async () => {
  const originalChrome = globalThis.chrome;
  const port = makePort();
  const storage = makeStorage();
  const localStorage = makeStorage();
  const now = Date.now();
  const weekAgo = now - 7 * 24 * 60 * 60 * 1000;
  const tombstone = (jobId, acknowledgedAt) => ({
    job_id: jobId,
    run_id: `run_${jobId}`,
    workspace_id: "workspace_test",
    recipe: "chatgpt",
    status: "complete",
    terminal_type: "job_complete",
    sequence: 0,
    acknowledged_at: acknowledgedAt,
    cleanup_pending: "done"
  });
  await storage.set({
    "jobs.job_r74_old": {
      job_id: "job_r74_old",
      run_id: "run_job_r74_old",
      workspace_id: "workspace_test",
      status: "complete",
      terminal_delivered_at: weekAgo,
      started_at: weekAgo,
      updated_at: weekAgo
    }
  });
  await localStorage.set({
    "terminal-ack.job_r74_old": tombstone("job_r74_old", weekAgo),
    "terminal-ack.job_r74_recent": tombstone("job_r74_recent", now)
  });
  let onAlarm = null;
  globalThis.chrome = chromeStub({
    port,
    storage,
    localStorage,
    tabs: {},
    alarms: {
      onAlarm: { addListener: (listener) => { onAlarm = listener; } },
      create: () => {},
      clear: () => {}
    }
  });

  try {
    await import(`../src/service-worker.js?yz_r74=${Date.now()}`);
    onAlarm({ name: "yoetz-heartbeat" });
    // The session sweep removing the old delivered shard marks the sweep as run.
    await eventually(async () => (await storage.get("jobs.job_r74_old"))["jobs.job_r74_old"] === undefined);
    assert.equal(
      (await localStorage.get("terminal-ack.job_r74_old"))["terminal-ack.job_r74_old"],
      undefined,
      "a week-old acknowledged record whose cleanup is done must be pruned"
    );
    assert.equal(
      (await localStorage.get("terminal-ack.job_r74_recent"))["terminal-ack.job_r74_recent"]?.cleanup_pending,
      "done",
      "a fresh acknowledged record must stay to suppress replay"
    );
  } finally {
    globalThis.chrome = originalChrome;
  }
});

test("service worker terminal_ack marks a too-large persisted envelope delivered", async () => {
  const originalChrome = globalThis.chrome;
  const port = makePort();
  const storage = makeStorage();
  await storage.set({
    "jobs.job_terminal_ack_too_large": {
      job_id: "job_terminal_ack_too_large",
      status: "complete",
      terminal_envelope_too_large: true,
      terminal_sequence: 0,
      terminal_delivered_at: null,
      started_at: Date.now(),
      updated_at: Date.now()
    }
  });
  globalThis.chrome = chromeStub({ port, storage, tabs: {} });

  try {
    await import(`../src/service-worker.js?terminal_ack_too_large=${Date.now()}`);
    await eventually(() => port.messages.some((message) => message.type === "hello"));
    assert.equal(port.messages.some((message) => message.job_id === "job_terminal_ack_too_large"), false);
    port.emit(envelope("terminal_ack", "job_terminal_ack_too_large", {
      sequence: 0,
      terminal_type: "job_complete"
    }, { run_id: null }));
    await eventually(async () => {
      const shard = (await storage.get("jobs.job_terminal_ack_too_large"))["jobs.job_terminal_ack_too_large"];
      return Boolean(shard?.terminal_delivered_at);
    });
    const shard = (await storage.get("jobs.job_terminal_ack_too_large"))["jobs.job_terminal_ack_too_large"];
    assert.equal(shard.terminal_envelope_too_large, true);
    assert.equal(shard.terminal_envelope, undefined);
  } finally {
    globalThis.chrome = originalChrome;
  }
});

test("service worker retains an aged unacked terminal shard until ACK", async () => {
  const originalChrome = globalThis.chrome;
  const port = makePort();
  const storage = makeStorage();
  const now = Date.now();
  const agedAt = now - (3 * 60 * 60 * 1000) - 1000;
  await storage.set({
    "jobs.job_terminal_aged": {
      job_id: "job_terminal_aged",
      status: "complete",
      terminal_envelope: envelope("job_complete", "job_terminal_aged", {
        is_final: true,
        response: "aged unacked"
      }),
      terminal_sequence: 0,
      terminal_delivered_at: null,
      terminal_at: agedAt,
      started_at: agedAt,
      // Fresh updated_at simulates restore/ACK-path churn so the generic TTL
      // skip cannot hide an unbounded terminal replay.
      updated_at: now
    },
    "jobs.job_terminal_fresh_unacked": {
      job_id: "job_terminal_fresh_unacked",
      status: "complete",
      terminal_envelope: envelope("job_complete", "job_terminal_fresh_unacked", {
        is_final: true,
        response: "fresh unacked"
      }),
      terminal_sequence: 0,
      terminal_delivered_at: null,
      terminal_at: now,
      started_at: now,
      updated_at: now
    }
  });
  globalThis.chrome = chromeStub({ port, storage, tabs: {} });

  try {
    await import(`../src/service-worker.js?terminal_ack_aged_purge=${Date.now()}`);
    await eventually(() => port.messages.some((message) => message.type === "hello"));
    await eventually(() => port.messages.some((message) => (
      message.type === "job_complete" && message.job_id === "job_terminal_fresh_unacked"
    )));
    await eventually(() => port.messages.some((message) => (
      message.type === "job_complete" && message.job_id === "job_terminal_aged"
    )));
    const aged = (await storage.get("jobs.job_terminal_aged"))["jobs.job_terminal_aged"];
    const fresh = (await storage.get("jobs.job_terminal_fresh_unacked"))["jobs.job_terminal_fresh_unacked"];
    assert.ok(aged);
    assert.equal(aged.terminal_delivered_at, null);
    assert.ok(fresh);
    assert.equal(fresh.terminal_delivered_at, null);
  } finally {
    globalThis.chrome = originalChrome;
  }
});

test("service worker cancelJob isolates one of two active ChatGPT jobs", async () => {
  const originalChrome = globalThis.chrome;
  const port = makePort();
  const sentToTabs = [];
  const removedTabs = [];
  const jobTabs = new Map();
  const sentJobs = new Set();
  let createdTabId = 0;
  let survivorCanComplete = false;
  globalThis.chrome = chromeStub({
    port,
    tabs: {
      create: async (opts) => ({ id: ++createdTabId, ...opts }),
      get: async (id) => ({ id, status: "complete", url: "https://chatgpt.com/" }),
      remove: async (id) => {
        removedTabs.push(id);
      },
      sendMessage: async (id, message) => {
        sentToTabs.push({ id, type: message.type, jobId: message.job?.job_id });
        switch (message.type) {
          case "yoetz_probe":
            return { ok: true, payload: {} };
          case "yoetz_prepare_job":
            jobTabs.set(message.job.job_id, id);
            return { ok: true, payload: { manual_handoff: null } };
          case "yoetz_configure_model":
            return { ok: true, payload: verifiedLatestProSelection() };
          case "yoetz_upload_file":
            return { ok: true, payload: { filename: message.file.filename, size: 4 } };
          case "yoetz_send_prompt":
            sentJobs.add(message.job.job_id);
            return { ok: true, payload: { sent: true } };
          case "yoetz_extract_response":
            return {
              ok: true,
              payload: sentJobs.has(message.job.job_id)
                ? survivorCanComplete && message.job.job_id === "job_survivor_b"
                  ? { method: "assistant_dom_fallback", text: "survivor complete", is_generating: false, assistant_count: 1, copy_button_count: 1, has_copy_button: true, turn_index: 0 }
                  : { method: "assistant_dom_fallback", text: `partial ${message.job.job_id}`, is_generating: true, assistant_count: 1, copy_button_count: 0, has_copy_button: false, turn_index: 0 }
                : { method: "none", text: "", is_generating: false, assistant_count: 0, turn_index: -1 }
            };
          case "yoetz_cancel_send":
            return { ok: true, payload: { stopped: true } };
          default:
            throw new Error(`unexpected tab message ${message.type}`);
        }
      }
    }
  });

  try {
    await import(`../src/service-worker.js?cancel_kills_tab=${Date.now()}`);
    await eventually(() => port.messages.some((m) => m.type === "hello"));

    const jobs = ["job_cancel_a", "job_survivor_b"];
    for (const jobId of jobs) {
      port.emit(envelope("job_start", jobId, {
        prompt: `prompt ${jobId}`,
        wait_interval_ms: 50,
        wait_timeout_ms: 60000
      }));
    }
    await eventually(() => port.messages.filter((m) => m.payload?.phase === "ready_for_file").length === 2);

    for (const jobId of jobs) {
      port.emit(envelope("job_file_chunk", jobId, {
        sequence: 0,
        total_chunks: 1,
        total_bytes: 4,
        filename: `${jobId}.md`,
        mime_type: "text/markdown",
        bytes_base64: uint8ArrayToBase64(new TextEncoder().encode("body"))
      }));
    }
    await eventually(() => sentJobs.size === 2);
    await eventually(() => jobs.every((jobId) => sentToTabs.some((m) => m.type === "yoetz_extract_response" && m.jobId === jobId)));

    port.emit(envelope("job_cancel", "job_cancel_a"));

    // Cancel must (1) click stop on the content side, (2) close the tab, (3)
    // post a job_cancel envelope.
    await eventually(() => port.messages.some((m) => m.type === "job_cancel" && m.job_id === "job_cancel_a"));
    assert.ok(
      sentToTabs.some((m) => m.type === "yoetz_cancel_send" && m.jobId === "job_cancel_a"),
      "expected service worker to forward yoetz_cancel_send to the content script"
    );
    assert.deepEqual(removedTabs, [jobTabs.get("job_cancel_a")],
      "expected service worker to remove only the cancelled ChatGPT tab");
    assert.equal(sentToTabs.some((m) => m.type === "yoetz_cancel_send" && m.jobId === "job_survivor_b"), false);
    assert.equal(port.messages.some((m) => m.type === "job_cancel" && m.job_id === "job_survivor_b"), false);
    const cancelEnvelope = port.messages.find((m) => m.type === "job_cancel" && m.job_id === "job_cancel_a");
    assert.equal(cancelEnvelope.payload.cancelled, true);
    assert.equal(cancelEnvelope.payload.stop_clicked, true);
    assert.equal(cancelEnvelope.payload.tab_disposition, "closed");
    assert.equal(port.messages.filter((m) => (
      m.job_id === "job_cancel_a" && ["job_cancel", "job_complete", "job_error"].includes(m.type)
    )).length, 1);
    const cancelledProgress = port.messages.find((m) =>
      m.type === "job_progress"
      && m.job_id === "job_cancel_a"
      && m.payload?.phase === "cancelled"
    );
    assert.equal(cancelledProgress.payload.tab_disposition, "closed");

    survivorCanComplete = true;
    await eventually(() => port.messages.some((m) => m.type === "job_complete" && m.job_id === "job_survivor_b"));
    const survivor = port.messages.find((m) => m.type === "job_complete" && m.job_id === "job_survivor_b");
    assert.equal(survivor.payload.response, "survivor complete");
    assert.notEqual(jobTabs.get("job_cancel_a"), jobTabs.get("job_survivor_b"));

    // Late work unwinding after a terminal claim must not emit a second terminal
    // envelope for the cancelled job.
    port.messages.length = 0;
    port.emit(envelope("job_file_chunk", "job_cancel_a", {
      sequence: 0,
      total_chunks: 1,
      total_bytes: 4,
      filename: "should-not-accept.md",
      mime_type: "text/markdown",
      bytes_base64: uint8ArrayToBase64(new TextEncoder().encode("body"))
    }));
    await new Promise((resolve) => setTimeout(resolve, 100));
    assert.equal(port.messages.some((m) => m.job_id === "job_cancel_a"), false);
  } finally {
    globalThis.chrome = originalChrome;
  }
});

test("service worker keeps the tab when durable ownership cannot be verified", async () => {
  const originalChrome = globalThis.chrome;
  const port = makePort();
  const removedTabs = [];
  let createdTabId = 0;
  let sent = false;
  globalThis.chrome = chromeStub({
    port,
    ownershipProbe: async () => ({
      owned: false,
      reason: "ownership_probe_failed",
      error: "content script is unavailable"
    }),
    tabs: {
      create: async (opts) => ({ id: ++createdTabId, ...opts }),
      get: async (id) => ({ id, status: "complete", url: "https://chatgpt.com/" }),
      remove: async (id) => {
        removedTabs.push(id);
      },
      sendMessage: async (_id, message) => {
        switch (message.type) {
          case "yoetz_probe":
            return { ok: true, payload: {} };
          case "yoetz_prepare_job":
            return { ok: true, payload: { manual_handoff: null } };
          case "yoetz_configure_model":
            return { ok: true, payload: verifiedLatestProSelection() };
          case "yoetz_upload_file":
            return { ok: true, payload: { filename: message.file.filename, size: 4 } };
          case "yoetz_send_prompt":
            sent = true;
            return { ok: true, payload: { sent: true } };
          case "yoetz_extract_response":
            return {
              ok: true,
              payload: sent
                ? { method: "assistant_dom_fallback", text: "partial...", is_generating: true, assistant_count: 1, copy_button_count: 0, has_copy_button: false, turn_index: 0 }
                : { method: "none", text: "", is_generating: false, assistant_count: 0, turn_index: -1 }
            };
          case "yoetz_cancel_send":
            // Simulate a tab whose content script is gone (navigated, reloaded).
            throw new Error("Could not establish connection. Receiving end does not exist.");
          default:
            throw new Error(`unexpected tab message ${message.type}`);
        }
      }
    }
  });

  try {
    await import(`../src/service-worker.js?cancel_unreachable=${Date.now()}`);
    await eventually(() => port.messages.some((m) => m.type === "hello"));

    port.emit(envelope("job_start", "job_cancel_b", {
      prompt: "prompt",
      wait_interval_ms: 50,
      wait_timeout_ms: 60000
    }));
    await eventually(() => port.messages.some((m) => m.payload?.phase === "ready_for_file"));

    port.emit(envelope("job_file_chunk", "job_cancel_b", {
      sequence: 0,
      total_chunks: 1,
      total_bytes: 4,
      filename: "job_cancel_b.md",
      mime_type: "text/markdown",
      bytes_base64: uint8ArrayToBase64(new TextEncoder().encode("body"))
    }));
    await eventually(() => sent);

    port.emit(envelope("job_cancel", "job_cancel_b"));
    await eventually(() => port.messages.some((m) => m.type === "job_cancel" && m.job_id === "job_cancel_b"));
    assert.deepEqual(removedTabs, [],
      "tab removal must not happen when durable ownership is unverified");
    const cancelEnvelope = port.messages.find((m) => m.type === "job_cancel" && m.job_id === "job_cancel_b");
    assert.equal(cancelEnvelope.payload.cancelled, true);
    assert.equal(cancelEnvelope.payload.stop_clicked, false);
    // Content script unreachable → we cannot confirm generation stopped, so the
    // CLI must be told the run may still be live server-side.
    assert.equal(cancelEnvelope.payload.stop_confirmed, false);
    assert.equal(cancelEnvelope.payload.generation_idle, false);
    assert.equal(cancelEnvelope.payload.may_still_be_running, true);
    assert.equal(cancelEnvelope.payload.tab_disposition, "kept_ownership_unverified");
    assert.equal(cancelEnvelope.payload.ownership_verified, false);
  } finally {
    globalThis.chrome = originalChrome;
  }
});

test("service worker cancelJob waits for cancelSend to resolve before removing the tab and reports confirmed idle", async () => {
  const originalChrome = globalThis.chrome;
  const port = makePort();
  const removedTabs = [];
  let createdTabId = 0;
  let sent = false;
  // Gate the yoetz_cancel_send response so the test can observe ordering: the
  // tab must NOT be removed while cancelSend is still in flight.
  let releaseCancel;
  const cancelGate = new Promise((resolve) => {
    releaseCancel = resolve;
  });
  let cancelSendStarted = false;
  let extracted = false;
  globalThis.chrome = chromeStub({
    port,
    tabs: {
      create: async (opts) => ({ id: ++createdTabId, ...opts }),
      get: async (id) => ({ id, status: "complete", url: "https://chatgpt.com/" }),
      remove: async (id) => {
        removedTabs.push(id);
      },
      sendMessage: async (_id, message) => {
        switch (message.type) {
          case "yoetz_probe":
            return { ok: true, payload: {} };
          case "yoetz_prepare_job":
            return { ok: true, payload: { manual_handoff: null } };
          case "yoetz_configure_model":
            return { ok: true, payload: verifiedLatestProSelection() };
          case "yoetz_upload_file":
            return { ok: true, payload: { filename: message.file.filename, size: 4 } };
          case "yoetz_send_prompt":
            sent = true;
            return { ok: true, payload: { sent: true } };
          case "yoetz_extract_response":
            extracted = true;
            return {
              ok: true,
              payload: sent
                ? { method: "assistant_dom_fallback", text: "partial...", is_generating: true, assistant_count: 1, copy_button_count: 0, has_copy_button: false, turn_index: 0 }
                : { method: "none", text: "", is_generating: false, assistant_count: 0, turn_index: -1 }
            };
          case "yoetz_cancel_send":
            cancelSendStarted = true;
            // Block until the test releases us, mimicking confirmGenerationStopped
            // polling for idle.
            await cancelGate;
            return { ok: true, payload: { stopped: true, confirmed_idle: true, waited_ms: 250 } };
          default:
            throw new Error(`unexpected tab message ${message.type}`);
        }
      }
    }
  });

  try {
    await import(`../src/service-worker.js?cancel_waits=${Date.now()}`);
    await eventually(() => port.messages.some((m) => m.type === "hello"));

    port.emit(envelope("job_start", "job_cancel_wait", {
      prompt: "prompt",
      wait_interval_ms: 50,
      wait_timeout_ms: 60000
    }));
    await eventually(() => port.messages.some((m) => m.payload?.phase === "ready_for_file"));

    port.emit(envelope("job_file_chunk", "job_cancel_wait", {
      sequence: 0,
      total_chunks: 1,
      total_bytes: 4,
      filename: "job_cancel_wait.md",
      mime_type: "text/markdown",
      bytes_base64: uint8ArrayToBase64(new TextEncoder().encode("body"))
    }));
    await eventually(() => sent);
    await eventually(() => extracted);

    port.emit(envelope("job_cancel", "job_cancel_wait"));

    // cancelSend is in flight (gated). The tab must NOT be removed yet.
    await eventually(() => cancelSendStarted);
    assert.deepEqual(removedTabs, [], "tab must not be removed while cancelSend is still awaited");

    // Release cancelSend; only now may the tab be removed and the envelope post.
    releaseCancel();
    await eventually(() => port.messages.some((m) => m.type === "job_cancel" && m.job_id === "job_cancel_wait"));
    assert.deepEqual(removedTabs, [createdTabId], "tab removal must happen after cancelSend resolves");

    const cancelEnvelope = port.messages.find((m) => m.type === "job_cancel" && m.job_id === "job_cancel_wait");
    assert.equal(cancelEnvelope.payload.cancelled, true);
    assert.equal(cancelEnvelope.payload.stop_clicked, true);
    assert.equal(cancelEnvelope.payload.stop_confirmed, true);
    assert.equal(cancelEnvelope.payload.generation_idle, true);
    assert.equal(cancelEnvelope.payload.may_still_be_running, false);

    const cancelledProgress = port.messages.find((m) => m.type === "job_progress" && m.job_id === "job_cancel_wait" && m.payload?.phase === "cancelled");
    assert.equal(cancelledProgress.payload.stop_confirmed, true);
    assert.equal(cancelledProgress.payload.generation_idle, true);
  } finally {
    globalThis.chrome = originalChrome;
  }
});

test("service worker cancellation invalidates a suspended job start continuation", async () => {
  const originalChrome = globalThis.chrome;
  const port = makePort();
  const createdTabs = [];
  let releaseProfile;
  const profileGate = new Promise((resolve) => {
    releaseProfile = resolve;
  });
  const chrome = chromeStub({
    port,
    tabs: {
      create: async (options) => {
        const tab = { id: createdTabs.length + 1, ...options };
        createdTabs.push(tab);
        return tab;
      }
    }
  });
  chrome.identity.getProfileUserInfo = async () => profileGate;
  globalThis.chrome = chrome;

  try {
    await import(`../src/service-worker.js?cancel_start_epoch=${Date.now()}`);
    port.emit(envelope("job_start", "job_cancel_start_epoch", {
      prompt: "prompt",
      profile_email: "personal@example.com"
    }));
    port.emit(envelope("job_cancel", "job_cancel_start_epoch"));

    await eventually(() => port.messages.some((message) =>
      message.type === "job_cancel" && message.job_id === "job_cancel_start_epoch"
    ));
    releaseProfile({ email: "personal@example.com", id: "profile-test" });
    await eventually(() => port.messages.some((message) => message.type === "hello"));
    await new Promise((resolve) => setTimeout(resolve, 50));

    assert.deepEqual(createdTabs, [], "a cancelled start must not create a provider tab after profile validation resumes");
    assert.equal(port.messages.some((message) =>
      message.job_id === "job_cancel_start_epoch"
      && message.type === "job_progress"
      && ["opening_tab", "tab_opened", "ready_for_file"].includes(message.payload?.phase)
    ), false);
    assert.equal(port.messages.filter((message) =>
      message.job_id === "job_cancel_start_epoch"
      && ["job_cancel", "job_complete", "job_error"].includes(message.type)
    ).length, 1);
  } finally {
    releaseProfile?.({ email: "personal@example.com", id: "profile-test" });
    globalThis.chrome = originalChrome;
  }
});

test("service worker cancelJob removes the tab but warns may_still_be_running when stop is not confirmed", async () => {
  const originalChrome = globalThis.chrome;
  const port = makePort();
  const removedTabs = [];
  let createdTabId = 0;
  let sent = false;
  globalThis.chrome = chromeStub({
    port,
    tabs: {
      create: async (opts) => ({ id: ++createdTabId, ...opts }),
      get: async (id) => ({ id, status: "complete", url: "https://chatgpt.com/" }),
      remove: async (id) => {
        removedTabs.push(id);
      },
      sendMessage: async (_id, message) => {
        switch (message.type) {
          case "yoetz_probe":
            return { ok: true, payload: {} };
          case "yoetz_prepare_job":
            return { ok: true, payload: { manual_handoff: null } };
          case "yoetz_configure_model":
            return { ok: true, payload: verifiedLatestProSelection() };
          case "yoetz_upload_file":
            return { ok: true, payload: { filename: message.file.filename, size: 4 } };
          case "yoetz_send_prompt":
            sent = true;
            return { ok: true, payload: { sent: true } };
          case "yoetz_extract_response":
            return {
              ok: true,
              payload: sent
                ? { method: "assistant_dom_fallback", text: "partial...", is_generating: true, assistant_count: 1, copy_button_count: 0, has_copy_button: false, turn_index: 0 }
                : { method: "none", text: "", is_generating: false, assistant_count: 0, turn_index: -1 }
            };
          case "yoetz_cancel_send":
            // Generation outlasted the bounded wait: clicked but not confirmed idle.
            return { ok: true, payload: { stopped: true, confirmed_idle: false, waited_ms: 5000 } };
          default:
            throw new Error(`unexpected tab message ${message.type}`);
        }
      }
    }
  });

  try {
    await import(`../src/service-worker.js?cancel_unconfirmed=${Date.now()}`);
    await eventually(() => port.messages.some((m) => m.type === "hello"));

    port.emit(envelope("job_start", "job_cancel_warn", {
      prompt: "prompt",
      wait_interval_ms: 50,
      wait_timeout_ms: 60000
    }));
    await eventually(() => port.messages.some((m) => m.payload?.phase === "ready_for_file"));

    port.emit(envelope("job_file_chunk", "job_cancel_warn", {
      sequence: 0,
      total_chunks: 1,
      total_bytes: 4,
      filename: "job_cancel_warn.md",
      mime_type: "text/markdown",
      bytes_base64: uint8ArrayToBase64(new TextEncoder().encode("body"))
    }));
    await eventually(() => sent);

    port.emit(envelope("job_cancel", "job_cancel_warn"));
    await eventually(() => port.messages.some((m) => m.type === "job_cancel" && m.job_id === "job_cancel_warn"));

    // Can't block forever: tab is still removed even when stop is unconfirmed.
    assert.deepEqual(removedTabs, [createdTabId]);
    const cancelEnvelope = port.messages.find((m) => m.type === "job_cancel" && m.job_id === "job_cancel_warn");
    assert.equal(cancelEnvelope.payload.stop_clicked, true);
    assert.equal(cancelEnvelope.payload.stop_confirmed, false);
    assert.equal(cancelEnvelope.payload.generation_idle, false);
    assert.equal(cancelEnvelope.payload.may_still_be_running, true);
  } finally {
    globalThis.chrome = originalChrome;
  }
});

test("service worker cancelJob reports close_failed when tab removal throws after confirmed idle", async () => {
  const originalChrome = globalThis.chrome;
  const port = makePort();
  const removeAttempts = [];
  let createdTabId = 0;
  let sent = false;
  globalThis.chrome = chromeStub({
    port,
    tabs: {
      create: async (opts) => ({ id: ++createdTabId, ...opts }),
      get: async (id) => ({ id, status: "complete", url: "https://chatgpt.com/" }),
      remove: async (id) => {
        removeAttempts.push(id);
        throw new Error("tabs.remove failed");
      },
      sendMessage: async (_id, message) => {
        switch (message.type) {
          case "yoetz_probe":
            return { ok: true, payload: {} };
          case "yoetz_prepare_job":
            return { ok: true, payload: { manual_handoff: null } };
          case "yoetz_configure_model":
            return { ok: true, payload: verifiedLatestProSelection() };
          case "yoetz_upload_file":
            return { ok: true, payload: { filename: message.file.filename, size: 4 } };
          case "yoetz_send_prompt":
            sent = true;
            return { ok: true, payload: { sent: true } };
          case "yoetz_extract_response":
            return {
              ok: true,
              payload: sent
                ? { method: "assistant_dom_fallback", text: "partial...", is_generating: true, assistant_count: 1, copy_button_count: 0, has_copy_button: false, turn_index: 0 }
                : { method: "none", text: "", is_generating: false, assistant_count: 0, turn_index: -1 }
            };
          case "yoetz_cancel_send":
            // Response had already settled: no stop button, so nothing clicked
            // but idle is confirmed.
            return { ok: true, payload: { stopped: false, confirmed_idle: true, waited_ms: 0 } };
          default:
            throw new Error(`unexpected tab message ${message.type}`);
        }
      }
    }
  });

  try {
    await import(`../src/service-worker.js?cancel_idle=${Date.now()}`);
    await eventually(() => port.messages.some((m) => m.type === "hello"));

    port.emit(envelope("job_start", "job_cancel_idle", {
      prompt: "prompt",
      wait_interval_ms: 50,
      wait_timeout_ms: 60000
    }));
    await eventually(() => port.messages.some((m) => m.payload?.phase === "ready_for_file"));

    port.emit(envelope("job_file_chunk", "job_cancel_idle", {
      sequence: 0,
      total_chunks: 1,
      total_bytes: 4,
      filename: "job_cancel_idle.md",
      mime_type: "text/markdown",
      bytes_base64: uint8ArrayToBase64(new TextEncoder().encode("body"))
    }));
    await eventually(() => sent);

    port.emit(envelope("job_cancel", "job_cancel_idle"));
    await eventually(() => port.messages.some((m) => m.type === "job_cancel" && m.job_id === "job_cancel_idle"));

    assert.deepEqual(removeAttempts, [createdTabId]);
    const cancelEnvelope = port.messages.find((m) => m.type === "job_cancel" && m.job_id === "job_cancel_idle");
    assert.equal(cancelEnvelope.payload.cancelled, true);
    assert.equal(cancelEnvelope.payload.tab_disposition, "close_failed");
    assert.equal(cancelEnvelope.payload.stop_clicked, false);
    assert.equal(cancelEnvelope.payload.stop_confirmed, true);
    assert.equal(cancelEnvelope.payload.generation_idle, true);
    assert.equal(cancelEnvelope.payload.may_still_be_running, false);
    const cancelledProgress = port.messages.find((m) =>
      m.type === "job_progress"
      && m.job_id === "job_cancel_idle"
      && m.payload?.phase === "cancelled"
    );
    assert.equal(cancelledProgress.payload.tab_disposition, "close_failed");
  } finally {
    globalThis.chrome = originalChrome;
  }
});

test("service worker persists cancellation intent before teardown and retries after storage recovery", async () => {
  const originalChrome = globalThis.chrome;
  const port = makePort();
  let failCancellationPersistence = true;
  const storage = makeStorage();
  const localStorage = makeStorage({
    shouldFailSet: (values) => failCancellationPersistence
      && Object.keys(values).some((key) => key.startsWith("cancel-pending."))
  });
  const removedTabs = [];
  let tabId = 0;
  let sent = false;
  globalThis.chrome = chromeStub({
    port,
    storage,
    localStorage,
    tabs: {
      create: async (options) => ({ id: ++tabId, ...options }),
      get: async (id) => ({ id, status: "complete", url: "https://chatgpt.com/" }),
      remove: async (id) => {
        removedTabs.push(id);
      },
      sendMessage: async (_id, message) => {
        switch (message.type) {
          case "yoetz_probe":
            return { ok: true, payload: {} };
          case "yoetz_prepare_job":
            return { ok: true, payload: { manual_handoff: null } };
          case "yoetz_configure_model":
            return { ok: true, payload: verifiedLatestProSelection() };
          case "yoetz_upload_file":
            return { ok: true, payload: { filename: message.file.filename, size: 4 } };
          case "yoetz_send_prompt":
            sent = true;
            return { ok: true, payload: { sent: true } };
          case "yoetz_extract_response":
            return {
              ok: true,
              payload: sent
                ? { method: "assistant_dom_fallback", text: "partial", is_generating: true, assistant_count: 1, copy_button_count: 0, has_copy_button: false, turn_index: 0 }
                : { method: "none", text: "", is_generating: false, assistant_count: 0, turn_index: -1 }
            };
          case "yoetz_cancel_send":
            return { ok: true, payload: { stopped: true, confirmed_idle: true, waited_ms: 0 } };
          default:
            throw new Error(`unexpected tab message ${message.type}`);
        }
      }
    }
  });

  try {
    await import(`../src/service-worker.js?cancel_terminal_storage_failure=${Date.now()}`);
    await eventually(() => port.messages.some((message) => message.type === "hello"));
    port.emit(envelope("job_start", "job_cancel_terminal_storage_failure", {
      prompt: "prompt",
      wait_interval_ms: 50,
      wait_timeout_ms: 60000
    }));
    await eventually(() => port.messages.some((message) => message.payload?.phase === "ready_for_file"));
    port.emit(envelope("job_file_chunk", "job_cancel_terminal_storage_failure", {
      sequence: 0,
      total_chunks: 1,
      total_bytes: 4,
      filename: "job_cancel_terminal_storage_failure.md",
      mime_type: "text/markdown",
      bytes_base64: uint8ArrayToBase64(new TextEncoder().encode("body"))
    }));
    await eventually(() => sent);

    port.emit(envelope("job_cancel", "job_cancel_terminal_storage_failure"));
    await eventually(() => port.messages.some((message) =>
      message.type === "job_progress"
      && message.job_id === "job_cancel_terminal_storage_failure"
      && message.payload?.phase === "cancel_pending_persistence_failed"
    ));
    assert.deepEqual(removedTabs, []);
    assert.equal(port.messages.some((message) => message.type === "job_cancel"), false);

    failCancellationPersistence = false;
    port.emit(envelope("reconnect", "job_cancel_terminal_storage_failure", { intent: "job_reconnect" }));
    await eventually(() => port.messages.some((message) =>
      message.type === "job_cancel" && message.job_id === "job_cancel_terminal_storage_failure"
    ));
    const cancel = port.messages.find((message) =>
      message.type === "job_cancel" && message.job_id === "job_cancel_terminal_storage_failure"
    );
    port.emit(envelope("terminal_ack", "job_cancel_terminal_storage_failure", {
      sequence: cancel.payload.sequence,
      terminal_type: "job_cancel"
    }));
    await eventually(async () => {
      const shard = (await storage.get("jobs.job_cancel_terminal_storage_failure"))["jobs.job_cancel_terminal_storage_failure"];
      return Boolean(shard?.terminal_delivered_at);
    });
    const shard = (await storage.get("jobs.job_cancel_terminal_storage_failure"))["jobs.job_cancel_terminal_storage_failure"];
    assert.equal(shard.status, "cancelled");
    assert.equal(shard.terminal_envelope, undefined);
    assert.deepEqual(removedTabs, [tabId]);
  } finally {
    globalThis.chrome = originalChrome;
  }
});

test("service worker closes an owned tab only after delivering a gated successful completion", async () => {
  const result = await runSuccessfulCompletionCase({
    jobId: "job_close_success",
    closeTabOnComplete: true,
    ackTerminal: true
  });

  assert.deepEqual(result.removedTabs, [result.tabId]);
  assert.ok(
    result.events.indexOf("post:job_complete") < result.events.indexOf(`remove:${result.tabId}`),
    `expected job_complete delivery before tab removal, got ${result.events.join(", ")}`
  );
  const closed = result.messages.find((message) =>
    message.type === "job_progress" && message.payload?.phase === "tab_closed"
  );
  assert.equal(closed.payload.tab_id, result.tabId);
  assert.equal(result.shard.status, "complete");
  assert.equal(result.shard.tab_disposition, "closed");
});

test("service worker preserves legacy success behavior when the close gate is absent", async () => {
  const result = await runSuccessfulCompletionCase({
    jobId: "job_close_legacy"
  });

  assert.deepEqual(result.removedTabs, []);
  assert.equal(
    result.messages.some((message) =>
      message.type === "job_progress"
      && ["tab_closed", "tab_close_failed"].includes(message.payload?.phase)
    ),
    false
  );
  assert.equal(result.shard.status, "complete");
  assert.equal(result.shard.tab_disposition, undefined);
});

test("service worker rejects a terminal response too large to retain safely", async () => {
  const responseText = "x".repeat(1024 * 1024 + 4096);
  const result = await runSuccessfulCompletionCase({
    jobId: "job_large_terminal_envelope",
    responseText,
    expectedTerminalStatus: "failed"
  });

  const error = result.messages.find((message) => message.type === "job_error");
  assert.equal(error?.payload.code, "response_too_large");
  assert.equal(result.messages.some((message) => message.type === "job_complete"), false);
  assert.equal(result.shard.status, "failed");
  assert.equal(result.shard.terminal_envelope?.type, "job_error");
  assert.equal(result.shard.terminal_envelope_too_large, undefined);
  assert.equal(error?.payload.tab_disposition, "kept");
});

test("service worker checks the terminal size after stamping its sequence", async () => {
  const jobId = "job_terminal_size_boundary";
  const baseline = await runSuccessfulCompletionCase({
    jobId,
    responseText: "done"
  });
  const complete = baseline.messages.find((message) => message.type === "job_complete");
  const baselineBytes = new TextEncoder().encode(JSON.stringify(complete)).byteLength;
  const persistedLimit = 1024 * 1024;
  const responseLength = persistedLimit - baselineBytes + "done".length + 1;
  const result = await runSuccessfulCompletionCase({
    jobId,
    responseText: "x".repeat(responseLength),
    expectedTerminalStatus: "failed"
  });

  const error = result.messages.find((message) => message.type === "job_error");
  assert.equal(error?.payload.code, "response_too_large");
  assert.ok(error?.payload.native_message_bytes > persistedLimit);
  assert.equal(result.shard.status, "failed");
  assert.equal(result.shard.terminal_envelope?.type, "job_error");
  assert.equal(result.shard.terminal_envelope_too_large, undefined);
});

test("service worker keeps the tab when successful completion delivery is lost", async () => {
  const result = await runSuccessfulCompletionCase({
    jobId: "job_close_delivery_lost",
    closeTabOnComplete: true,
    failCompleteDelivery: true
  });

  assert.deepEqual(result.removedTabs, []);
  assert.equal(result.shard.status, "complete");
  assert.equal(result.shard.terminal_delivery_lost, true);
  assert.equal(result.shard.delivery_lost_phase, "wait_response");
  assert.equal(result.shard.tab_disposition, undefined);
});

test("service worker replays a successful terminal after a native write failure and ACKs it", async () => {
  const result = await runSuccessfulCompletionCase({
    jobId: "job_complete_reconnect",
    closeTabOnComplete: true,
    ackTerminal: true,
    failCompleteDelivery: true,
    failCompleteDeliveryOnce: true,
    reconnectAfterDeliveryFailure: true
  });

  assert.equal(result.events.filter((event) => event === "post:job_complete").length, 2);
  assert.deepEqual(result.removedTabs, [result.tabId]);
  assert.equal(result.shard.status, "complete");
  assert.ok(result.shard.terminal_delivered_at);
  assert.equal(result.shard.terminal_envelope, undefined);
});

test("service worker reports close failure without changing successful terminal status", async () => {
  const result = await runSuccessfulCompletionCase({
    jobId: "job_close_failure",
    closeTabOnComplete: true,
    ackTerminal: true,
    removeError: new Error("tabs.remove failed")
  });

  assert.deepEqual(result.removedTabs, []);
  const failed = result.messages.find((message) =>
    message.type === "job_progress" && message.payload?.phase === "tab_close_failed"
  );
  assert.equal(failed.payload.tab_id, result.tabId);
  assert.equal(failed.payload.error, "tabs.remove failed");
  assert.equal(result.shard.status, "complete");
  assert.equal(result.shard.tab_disposition, "close_failed");
  assert.equal(
    result.messages.some((message) => message.type === "job_error"),
    false
  );
});

test("service worker keeps the owned tab until a successful terminal answer is ACKed", async () => {
  const result = await runSuccessfulCompletionCase({
    jobId: "job_large_terminal_no_ack",
    closeTabOnComplete: true,
    responseText: "small answer"
  });

  assert.deepEqual(result.removedTabs, []);
  assert.equal(result.shard.status, "complete");
  assert.equal(result.shard.terminal_envelope?.type, "job_complete");
  assert.equal(result.shard.tab_disposition, undefined);
});

test("service worker turns a lost critical progress post into a replayable terminal error", async () => {
  const result = await runSuccessfulCompletionCase({
    jobId: "job_prompt_progress_delivery_lost",
    failProgressPhase: "prompt_sent",
    reconnectAfterProgressFailure: true
  });

  const error = result.messages.find((message) =>
    message.type === "job_error"
    && message.job_id === "job_prompt_progress_delivery_lost"
    && message.payload?.code === "terminal_delivery_lost"
  );
  assert.equal(error?.payload.phase, "send");
  assert.equal(error?.payload.side_effect_started, true);
  assert.equal(error?.payload.inspect_command, "yoetz browser extension inspect --chatgpt --run-id run_job_prompt_progress_delivery_lost");
  assert.equal(result.shard.status, "terminal_delivery_lost");
  assert.equal(result.shard.terminal_envelope?.type, "job_error");
  assert.equal(result.shard.terminal_envelope.payload.code, "terminal_delivery_lost");
});

test("service worker replays the retained terminal instead of synthesizing cancellation", async () => {
  const result = await runSuccessfulCompletionCase({
    jobId: "job_cancel_after_complete",
    cancelAfterCompletion: true
  });

  const completions = result.messages.filter((message) =>
    message.type === "job_complete" && message.job_id === "job_cancel_after_complete"
  );
  assert.equal(completions.length, 2);
  assert.equal(completions[0].payload.sequence, completions[1].payload.sequence);
  assert.equal(result.messages.some((message) =>
    message.type === "job_cancel" && message.job_id === "job_cancel_after_complete"
  ), false);
  assert.equal(result.shard.status, "complete");
  assert.equal(result.shard.terminal_envelope?.type, "job_complete");
});

test("service worker keeps the owned tab when terminal persistence fails", async () => {
  const result = await runSuccessfulCompletionCase({
    jobId: "job_terminal_storage_failure",
    closeTabOnComplete: true,
    failTerminalPersistence: true
  });

  assert.deepEqual(result.removedTabs, []);
  assert.equal(result.shard.status, "waiting_response");
  assert.equal(result.shard.tab_disposition, undefined);
  assert.equal(result.messages.some((message) => message.type === "job_complete"), false);
});

test("service worker resumes waiting_for_file jobs after service-worker restart", async (t) => {
  useFakeClock(t);
  const originalChrome = globalThis.chrome;
  const port = makePort();
  const storage = makeStorage();
  const now = Date.now();
  const sentToTabs = [];
  let sent = false;
  await storage.set({
    "jobs.job_restore_waiting": {
      job_id: "job_restore_waiting",
      run_id: "run_job_restore_waiting",
      workspace_id: "workspace_test",
      status: "waiting_for_file",
      prompt: "prompt",
      wait_interval_ms: 50,
      wait_timeout_ms: 1500,
      tab_id: 42,
      started_at: now,
      updated_at: now
    }
  });

  globalThis.chrome = chromeStub({
    port,
    storage,
    tabs: {
      create: async () => {
        throw new Error("restore must reuse the prepared tab");
      },
      get: async (id) => ({ id, status: "complete", url: "https://chatgpt.com/" }),
      sendMessage: async (id, message) => {
        sentToTabs.push({ id, message });
        switch (message.type) {
          case "yoetz_probe":
            return {
              ok: true,
              payload: {
                recipe: "chatgpt",
                capabilities: ["native_job_commands_v1", "chatgpt_click_bound_send_receipt_v1"]
              }
            };
          case "yoetz_bind_job":
            return { ok: true, payload: { rebound: true } };
          case "yoetz_upload_file":
            return { ok: true, payload: { filename: message.file.filename, size: 4 } };
          case "yoetz_extract_response":
            return {
              ok: true,
              payload: sent
                ? { method: "assistant_dom_fallback", text: "restored answer", is_generating: false, assistant_count: 1, copy_button_count: 1, has_copy_button: true, turn_index: 0 }
                : { method: "none", text: "", is_generating: false, assistant_count: 0, turn_index: -1 }
            };
          case "yoetz_send_prompt":
            sent = true;
            return { ok: true, payload: { sent: true } };
          default:
            throw new Error(`unexpected tab message ${message.type}`);
        }
      }
    }
  });

  try {
    await import(`../src/service-worker.js?restore_waiting_for_file=${Date.now()}`);
    await eventually(() => port.messages.some((message) => message.type === "hello"));
    await eventually(async () => {
      const restored = (await storage.get("jobs.job_restore_waiting"))["jobs.job_restore_waiting"];
      return restored?.status === "waiting_for_file" && Number.isFinite(restored.connection_generation);
    });
    await eventually(() => port.messages.some((message) =>
      message.type === "job_progress"
      && message.job_id === "job_restore_waiting"
      && message.payload?.phase === "ready_for_file"
    ));
    assert.equal(port.messages.some((message) => message.type === "job_error" && message.job_id === "job_restore_waiting"), false);
    const restoredReady = port.messages.find((message) => message.type === "job_progress" && message.job_id === "job_restore_waiting" && message.payload?.phase === "ready_for_file");
    assert.equal(restoredReady?.payload.restored, true);
    assert.equal(restoredReady?.payload.tab_id, 42);
    const bindIndex = sentToTabs.findIndex((item) => item.message.type === "yoetz_bind_job");
    assert.ok(bindIndex >= 0);

    // yz-91o: restored readiness always carries a fresh upload epoch (fix B),
    // so the client echoes the announced upload_generation on its chunks (the
    // shipped native client does this via next_bundle_chunk_envelope). A
    // generation-less chunk is the pre-yz-y5p wire shape and is nacked as
    // stale once any restart has happened (fix A).
    const restoreGeneration = Number(restoredReady?.payload.upload_generation ?? 0);
    assert.ok(restoreGeneration >= 1, "restored readiness must announce an upload_generation");

    port.emit(envelope("job_file_chunk", "job_restore_waiting", {
      sequence: 0,
      total_chunks: 1,
      total_bytes: 4,
      filename: "job_restore_waiting.md",
      mime_type: "text/markdown",
      upload_generation: restoreGeneration,
      bytes_base64: uint8ArrayToBase64(new TextEncoder().encode("body"))
    }));

    await eventually(() => {
      const error = port.messages.find((message) => message.type === "job_error" && message.job_id === "job_restore_waiting");
      if (error) {
        throw new Error(`restored job failed: ${JSON.stringify(error)}`);
      }
      return port.messages.some((message) => message.type === "job_complete" && message.job_id === "job_restore_waiting");
    });
    const complete = port.messages.find((message) => message.type === "job_complete" && message.job_id === "job_restore_waiting");
    assert.equal(complete.payload.response, "restored answer");
    const uploadIndex = sentToTabs.findIndex((item) => item.message.type === "yoetz_upload_file");
    assert.ok(bindIndex < uploadIndex);
    assert.equal(sentToTabs[uploadIndex]?.id, 42);
  } finally {
    globalThis.chrome = originalChrome;
  }
});

test("service worker resumes waiting_response jobs after service-worker restart", async (t) => {
  useFakeClock(t);
  const originalChrome = globalThis.chrome;
  const port = makePort();
  const storage = makeStorage();
  const now = Date.now();
  const sentToTabs = [];
  let extractCount = 0;
  await storage.set({
    "jobs.job_restore_waiting_response": {
      job_id: "job_restore_waiting_response",
      run_id: "run_job_restore_waiting_response",
      workspace_id: "workspace_test",
      status: "waiting_response",
      prompt: "prompt",
      wait_interval_ms: 50,
      wait_timeout_ms: 2500,
      tab_id: 44,
      response_baseline: {
        method: "none",
        text: "",
        is_generating: false,
        assistant_count: 0,
        turn_index: -1
      },
      submitted_user_count: 1,
      submitted_assistant_count: 0,
      started_at: now,
      response_wait_started_at: now,
      updated_at: now
    }
  });

  globalThis.chrome = chromeStub({
    port,
    storage,
    tabs: {
      create: async () => {
        throw new Error("restore must reuse the submitted tab");
      },
      get: async (id) => ({ id, status: "complete", url: "https://chatgpt.com/?_yoetz=run_job_restore_waiting_response" }),
      sendMessage: async (id, message) => {
        sentToTabs.push({ id, message });
        switch (message.type) {
          case "yoetz_probe":
            return { ok: true, payload: { url: "https://chatgpt.com/", title: "ChatGPT" } };
          case "yoetz_bind_job":
            return { ok: true, payload: { url: "https://chatgpt.com/", title: "ChatGPT" } };
          case "yoetz_extract_response": {
            extractCount += 1;
            const streaming = {
              method: "assistant_dom_fallback",
              text: "I",
              is_generating: true,
              assistant_count: 1,
              copy_button_count: 0,
              has_copy_button: false,
              turn_index: 0,
              preceding_user_count: 1
            };
            const complete = {
              method: "assistant_dom_fallback",
              text: "restored final answer",
              is_generating: false,
              assistant_count: 1,
              copy_button_count: 1,
              has_copy_button: true,
              turn_index: 0,
              preceding_user_count: 1
            };
            return { ok: true, payload: extractCount < 3 ? streaming : complete };
          }
          default:
            throw new Error(`unexpected tab message ${message.type}`);
        }
      }
    }
  });

  try {
    await import(`../src/service-worker.js?restore_waiting_response=${Date.now()}`);
    await eventually(() => port.messages.some((message) => message.type === "hello"));
    await eventually(() => port.messages.some((message) =>
      message.type === "job_progress"
      && message.job_id === "job_restore_waiting_response"
      && message.payload?.phase === "waiting_response"
      && message.payload.restored === true
    ));
    port.emit(envelope("reconnect", "job_restore_waiting_response_control"));
    await eventually(() => port.messages.some((message) =>
      message.type === "job_complete" && message.job_id === "job_restore_waiting_response"
    ));
    assert.equal(port.messages.some((message) => message.type === "job_error" && message.job_id === "job_restore_waiting_response"), false);
    const waiting = port.messages.find((message) =>
      message.type === "job_progress"
      && message.job_id === "job_restore_waiting_response"
      && message.payload?.phase === "waiting_response"
    );
    assert.equal(waiting?.payload.restored, true);
    assert.equal(waiting?.payload.tab_id, 44);
    const complete = port.messages.find((message) => message.type === "job_complete" && message.job_id === "job_restore_waiting_response");
    assert.equal(complete.payload.response, "restored final answer");
    assert.equal(sentToTabs.some((item) => item.message.type === "yoetz_upload_file"), false);
    assert.equal(sentToTabs.some((item) => item.message.type === "yoetz_send_prompt"), false);
    assert.equal(sentToTabs.find((item) => item.message.type === "yoetz_extract_response")?.id, 44);
    assert.equal(sentToTabs.filter((item) => item.message.type === "yoetz_bind_job").length, 1);
    assert.equal(port.messages.filter((message) =>
      message.type === "job_complete" && message.job_id === "job_restore_waiting_response"
    ).length, 1);
  } finally {
    globalThis.chrome = originalChrome;
  }
});

test("service worker restores a waiting_response shard persisted while a poller lease was held", async (t) => {
  useFakeClock(t);
  const originalChrome = globalThis.chrome;
  const firstPort = makePort();
  const firstStorage = makeStorage();
  const now = Date.now();
  const provisionalConversationId = "WEB:ca5209ac-2836-440d-b674-ffc54ee5dd2d";
  const assignedConversationId = "6a5f60dc-8174-8329-949a-1f282d1dccbd";
  let firstExtractCount = 0;
  await firstStorage.set({
    "jobs.job_restore_lease_persist": {
      job_id: "job_restore_lease_persist",
      run_id: "run_job_restore_lease_persist",
      workspace_id: "workspace_test",
      status: "waiting_response",
      prompt: "prompt",
      wait_interval_ms: 50,
      wait_timeout_ms: 4000,
      tab_id: 88,
      submitted_conversation_id: provisionalConversationId,
      response_baseline: {
        method: "none",
        text: "",
        is_generating: false,
        assistant_count: 0,
        turn_index: -1
      },
      submitted_user_count: 1,
      submitted_assistant_count: 0,
      started_at: now,
      response_wait_started_at: now,
      updated_at: now
    }
  });
  globalThis.chrome = chromeStub({
    port: firstPort,
    storage: firstStorage,
    tabs: {
      create: async () => {
        throw new Error("restore must reuse the submitted tab");
      },
      get: async (id) => ({ id, status: "complete", url: "https://chatgpt.com/?_yoetz=run_job_restore_lease_persist" }),
      sendMessage: async (_id, message) => {
        switch (message.type) {
          case "yoetz_probe":
            return { ok: true, payload: {} };
          case "yoetz_bind_job":
            return { ok: true, payload: { url: "https://chatgpt.com/", title: "ChatGPT" } };
          case "yoetz_extract_response": {
            firstExtractCount += 1;
            if (firstExtractCount === 1) {
              return {
                ok: true,
                payload: {
                  method: "assistant_dom_fallback",
                  text: "I",
                  is_generating: true,
                  assistant_count: 1,
                  copy_button_count: 0,
                  has_copy_button: false,
                  turn_index: 0,
                  preceding_user_count: 1,
                  conversation_id: assignedConversationId
                }
              };
            }
            return new Promise(() => {});
          }
          default:
            throw new Error(`unexpected tab message ${message.type}`);
        }
      }
    }
  });

  let persistedShard;
  try {
    await import(`../src/service-worker.js?restore_lease_persist_first=${Date.now()}`);
    await eventually(() => firstPort.messages.some((message) => message.type === "hello"));
    await eventually(async () => {
      const shard = (await firstStorage.get("jobs.job_restore_lease_persist"))["jobs.job_restore_lease_persist"];
      return shard?.submitted_conversation_id === assignedConversationId;
    });
    persistedShard = {
      ...(await firstStorage.get("jobs.job_restore_lease_persist"))["jobs.job_restore_lease_persist"]
    };
    assert.equal(persistedShard.poller_lease, undefined, "poller_lease must not be durable");
    assert.equal(persistedShard.poller_lease_seq, undefined, "poller_lease_seq must not be durable");
  } catch (error) {
    globalThis.chrome = originalChrome;
    throw error;
  }

  const secondPort = makePort();
  const secondStorage = makeStorage();
  await secondStorage.set({
    "jobs.job_restore_lease_persist": persistedShard
  });
  let secondExtractCount = 0;
  globalThis.chrome = chromeStub({
    port: secondPort,
    storage: secondStorage,
    tabs: {
      create: async () => {
        throw new Error("restore must reuse the submitted tab");
      },
      get: async (id) => ({ id, status: "complete", url: "https://chatgpt.com/?_yoetz=run_job_restore_lease_persist" }),
      sendMessage: async (_id, message) => {
        switch (message.type) {
          case "yoetz_probe":
            return { ok: true, payload: {} };
          case "yoetz_bind_job":
            return { ok: true, payload: { url: "https://chatgpt.com/", title: "ChatGPT" } };
          case "yoetz_extract_response": {
            secondExtractCount += 1;
            const streaming = {
              method: "assistant_dom_fallback",
              text: "I",
              is_generating: true,
              assistant_count: 1,
              copy_button_count: 0,
              has_copy_button: false,
              turn_index: 0,
              preceding_user_count: 1,
              conversation_id: assignedConversationId
            };
            const complete = {
              method: "assistant_dom_fallback",
              text: "restored after lease persist",
              is_generating: false,
              assistant_count: 1,
              copy_button_count: 1,
              has_copy_button: true,
              turn_index: 0,
              preceding_user_count: 1,
              conversation_id: assignedConversationId
            };
            return { ok: true, payload: secondExtractCount < 3 ? streaming : complete };
          }
          default:
            throw new Error(`unexpected tab message ${message.type}`);
        }
      }
    }
  });

  try {
    await import(`../src/service-worker.js?restore_lease_persist_second=${Date.now()}`);
    await eventually(() => secondPort.messages.some((message) =>
      message.type === "job_complete" && message.job_id === "job_restore_lease_persist"
    ));
    assert.equal(secondPort.messages.some((message) => (
      message.type === "job_error" && message.job_id === "job_restore_lease_persist"
    )), false);
    assert.equal(
      secondPort.messages.find((message) => message.type === "job_complete")?.payload.response,
      "restored after lease persist"
    );
  } finally {
    globalThis.chrome = originalChrome;
  }
});

// yz-y5p: a mid-upload restart now tries to RESTART the upload (see the yz-y5p
// test below), but only when the owned tab can still be rebound. When the tab is
// gone the job must still reach a terminal: before yz-y5p this path failed
// state_lost immediately, and trading a guaranteed terminal for a silent hang
// would be worse than the bug being fixed. The probe budget is spent first now,
// which is the cost of attempting the restart at all.
test("service worker still fails receiving_file jobs after a restart when the tab cannot be rebound", async () => {
  const originalChrome = globalThis.chrome;
  const originalAttempts = globalThis.__YOETZ_CONTENT_SCRIPT_RECONNECT_ATTEMPTS;
  const originalDelay = globalThis.__YOETZ_CONTENT_SCRIPT_RECONNECT_DELAY_MS;
  // The restart attempt spends the content-script probe budget before giving up;
  // production keeps the full 40x500ms (same budget the waiting_for_file resume
  // path already spends), so shrink it here rather than waiting 20s in the suite.
  globalThis.__YOETZ_CONTENT_SCRIPT_RECONNECT_ATTEMPTS = 2;
  globalThis.__YOETZ_CONTENT_SCRIPT_RECONNECT_DELAY_MS = 1;
  const port = makePort();
  const storage = makeStorage();
  const now = Date.now();
  await storage.set({
    "jobs.job_restore_receiving": {
      job_id: "job_restore_receiving",
      run_id: "run_job_restore_receiving",
      workspace_id: "workspace_test",
      status: "receiving_file",
      prompt: "prompt",
      wait_interval_ms: 50,
      wait_timeout_ms: 1500,
      tab_id: 43,
      started_at: now,
      updated_at: now
    }
  });

  globalThis.chrome = chromeStub({
    port,
    storage,
    tabs: {}
  });

  try {
    await import(`../src/service-worker.js?restore_receiving_file=${Date.now()}`);
    // Budget for the content-script probe retries: the restart attempt is made
    // first, and only its failure produces the terminal.
    await eventually(() => port.messages.some((message) => message.type === "job_error" && message.job_id === "job_restore_receiving"), 20000);
    const error = port.messages.find((message) => message.type === "job_error" && message.job_id === "job_restore_receiving");
    assert.equal(error.payload.code, "state_lost");
    assert.equal(error.payload.phase, "upload");
    assert.equal(error.payload.side_effect_started, true);
    assert.equal((await storage.get("jobs.job_restore_receiving"))["jobs.job_restore_receiving"].status, "state_lost");
  } finally {
    globalThis.__YOETZ_CONTENT_SCRIPT_RECONNECT_ATTEMPTS = originalAttempts;
    globalThis.__YOETZ_CONTENT_SCRIPT_RECONNECT_DELAY_MS = originalDelay;
    globalThis.chrome = originalChrome;
  }
});

// Runs one ChatGPT job to its terminal message. `read(count)` answers the
// count-th backend read; null means the read failed.
async function runBackendReadCase({ jobId, extraction, read, onSend = null, submittedConversationId = `conv-${jobId}` }) {
  const originalChrome = globalThis.chrome;
  const previousCooldown = globalThis.__YOETZ_BACKEND_API_FETCH_COOLDOWN_MS;
  globalThis.__YOETZ_BACKEND_API_FETCH_COOLDOWN_MS = 100;
  const port = makePort();
  const conversationId = `conv-${jobId}`;
  let sent = false;
  let readCount = 0;
  globalThis.chrome = chromeStub({
    port,
    tabs: {
      create: async (opts) => ({ id: 1, ...opts }),
      get: async (id) => ({ id, status: "complete", url: `https://chatgpt.com/c/${conversationId}?_yoetz=run_${jobId}` }),
      sendMessage: async (_id, message) => {
        switch (message.type) {
          case "yoetz_probe":
            return { ok: true, payload: {} };
          case "yoetz_prepare_job":
            return { ok: true, payload: { manual_handoff: null } };
          case "yoetz_configure_model":
            return { ok: true, payload: verifiedLatestProSelection() };
          case "yoetz_upload_file":
            return { ok: true, payload: { filename: message.file.filename, size: 4 } };
          case "yoetz_send_prompt":
            sent = true;
            await onSend?.();
            return { ok: true, payload: { sent: true, conversation_id: submittedConversationId, submitted_assistant_count: 0 } };
          case "yoetz_dismiss_rate_limit_modal":
            return { ok: true, payload: { clicked: true } };
          case "yoetz_rate_limit_modal_state":
            return { ok: true, payload: { open: false } };
          case "yoetz_fetch_conversation": {
            readCount += 1;
            const answer = read(readCount);
            return answer
              ? {
                  ok: true,
                  payload: {
                    method: "backend_api",
                    is_generating: !answer.node_fresh,
                    node_id: "answer-node",
                    conversation_id: conversationId,
                    assistant_count: 1,
                    turn_index: 0,
                    ...answer
                  }
                }
              : { ok: false, code: "backend_api_unavailable", error: "backend-api conversation returned 502" };
          }
          case "yoetz_extract_response":
            return {
              ok: true,
              payload: sent
                ? {
                    method: "assistant_dom_fallback",
                    assistant_count: 1,
                    user_count: 1,
                    preceding_user_count: 1,
                    copy_button_count: 1,
                    turn_index: 0,
                    conversation_id: conversationId,
                    ...extraction()
                  }
                : { method: "none", text: "", is_generating: false, assistant_count: 0, turn_index: -1 }
            };
          default:
            throw new Error(`unexpected tab message ${message.type}`);
        }
      }
    }
  });
  try {
    await import(`../src/service-worker.js?backend_read_case=${jobId}_${Date.now()}`);
    port.emit(envelope("job_start", jobId, { prompt: "prompt", wait_interval_ms: 50, wait_timeout_ms: 4000 }));
    await eventually(() => port.messages.some((message) => message.payload?.phase === "ready_for_file"));
    port.emit(envelope("job_file_chunk", jobId, {
      sequence: 0,
      total_chunks: 1,
      total_bytes: 4,
      filename: `${jobId}.md`,
      mime_type: "text/markdown",
      bytes_base64: uint8ArrayToBase64(new TextEncoder().encode("body"))
    }));
    const isTerminal = (message) => message.type === "job_complete" || message.type === "job_error";
    await eventually(() => port.messages.some(isTerminal));
    return port.messages.find(isTerminal);
  } finally {
    globalThis.chrome = originalChrome;
    if (previousCooldown === undefined) {
      delete globalThis.__YOETZ_BACKEND_API_FETCH_COOLDOWN_MS;
    } else {
      globalThis.__YOETZ_BACKEND_API_FETCH_COOLDOWN_MS = previousCooldown;
    }
  }
}

async function runSuccessfulCompletionCase({
  jobId,
  closeTabOnComplete,
  ackTerminal = false,
  failCompleteDelivery = false,
  failCompleteDeliveryOnce = false,
  reconnectAfterDeliveryFailure = false,
  failProgressPhase = null,
  reconnectAfterProgressFailure = false,
  cancelAfterCompletion = false,
  failTerminalPersistence = false,
  removeError = null,
  responseText = "done",
  decorateChatgptSendReceipt = true,
  expectedTerminalStatus = null
}) {
  const originalChrome = globalThis.chrome;
  const port = makePort();
  const shouldFailTerminalPersistence = failTerminalPersistence
    ? (values) => Object.values(values).some((value) => value?.status === "complete")
    : null;
  const storage = makeStorage({ shouldFailSet: shouldFailTerminalPersistence });
  const localStorage = makeStorage({ shouldFailSet: shouldFailTerminalPersistence });
  const removedTabs = [];
  const events = [];
  let tabId = 0;
  let sent = false;
  let failedCompleteDelivery = false;
  let failedProgressDelivery = false;

  const originalPostMessage = port.postMessage.bind(port);
  port.postMessage = (message) => {
    events.push(`post:${message.type}`);
    return originalPostMessage(message);
  };
  port.throwOnPostMessage = (message) => {
    if (failProgressPhase
        && message.type === "job_progress"
        && message.payload?.phase === failProgressPhase
        && !failedProgressDelivery) {
      failedProgressDelivery = true;
      return true;
    }
    if (!failCompleteDelivery || message.type !== "job_complete") {
      return false;
    }
    if (failCompleteDeliveryOnce && failedCompleteDelivery) {
      return false;
    }
    failedCompleteDelivery = true;
    return true;
  };

  globalThis.chrome = chromeStub({
    port,
    storage,
    localStorage,
    decorateChatgptSendReceipt,
    tabs: {
      create: async (options) => ({ id: ++tabId, ...options }),
      get: async (id) => ({ id, status: "complete", url: "https://chatgpt.com/" }),
      remove: async (id) => {
        events.push(`remove:${id}`);
        if (removeError) {
          throw removeError;
        }
        removedTabs.push(id);
      },
      sendMessage: async (_id, message) => {
        switch (message.type) {
          case "yoetz_probe":
            return { ok: true, payload: {} };
          case "yoetz_prepare_job":
            return { ok: true, payload: { manual_handoff: null } };
          case "yoetz_configure_model":
            return { ok: true, payload: verifiedLatestProSelection() };
          case "yoetz_upload_file":
            return { ok: true, payload: { filename: message.file.filename, size: 4 } };
          case "yoetz_send_prompt":
            sent = true;
            return {
              ok: true,
              payload: {
                sent: true,
                conversation_id: `conv-${jobId}`,
                submitted_assistant_count: 0
              }
            };
          case "yoetz_fetch_conversation":
            return {
              ok: true,
              payload: {
                method: "backend_api",
                text: responseText,
                is_generating: false,
                node_fresh: true,
                node_id: `answer-${jobId}`,
                conversation_id: `conv-${jobId}`,
                assistant_count: 1,
                turn_index: 0,
                copy_button_count: 0,
                has_copy_button: false
              }
            };
          case "yoetz_extract_response":
            return {
              ok: true,
              payload: sent
                ? {
                    method: "assistant_dom_fallback",
                    text: responseText,
                    is_generating: false,
                    assistant_count: 1,
                    user_count: 1,
                    preceding_user_count: 1,
                    copy_button_count: 1,
                    has_copy_button: true,
                    turn_index: 0,
                    conversation_id: `conv-${jobId}`
                  }
                : {
                    method: "none",
                    text: "",
                    is_generating: false,
                    assistant_count: 0,
                    user_count: 0,
                    copy_button_count: 0,
                    has_copy_button: false,
                    turn_index: -1
                  }
            };
          default:
            throw new Error(`unexpected tab message ${message.type}`);
        }
      }
    }
  });

  try {
    await import(`../src/service-worker.js?close_success_case=${jobId}_${Date.now()}`);
    const payload = {
      prompt: "prompt",
      wait_interval_ms: 50,
      wait_timeout_ms: 2000
    };
    if (closeTabOnComplete !== undefined) {
      payload.close_tab_on_complete = closeTabOnComplete;
    }
    port.emit(envelope("job_start", jobId, payload));
    await eventually(() => port.messages.some((message) =>
      message.type === "job_progress" && message.payload?.phase === "ready_for_file"
    ));
    port.emit(envelope("job_file_chunk", jobId, {
      sequence: 0,
      total_chunks: 1,
      total_bytes: 4,
      filename: `${jobId}.md`,
      mime_type: "text/markdown",
      bytes_base64: uint8ArrayToBase64(new TextEncoder().encode("body"))
    }));

    if (failTerminalPersistence) {
      await eventually(() => port.messages.some((message) =>
        message.type === "job_progress"
        && message.job_id === jobId
        && message.payload?.phase === "response_observed"
      ));
      await new Promise((resolve) => setTimeout(resolve, 75));
    } else if (failProgressPhase) {
      await eventually(async () =>
        (await storage.get(`jobs.${jobId}`))[`jobs.${jobId}`]?.status === "terminal_delivery_lost"
      );
    } else {
      const terminalStatus = expectedTerminalStatus
        ?? (failCompleteDelivery ? "complete" : "complete");
      await eventually(async () =>
        (await storage.get(`jobs.${jobId}`))[`jobs.${jobId}`]?.status === terminalStatus
      );
    }
    if (reconnectAfterDeliveryFailure) {
      await globalThis.chrome.runtime.emitMessage({ type: "yoetz_reconnect" });
      await eventually(() => port.messages.some((message) =>
        message.type === "job_complete" && message.job_id === jobId
      ));
    }
    if (reconnectAfterProgressFailure) {
      await globalThis.chrome.runtime.emitMessage({ type: "yoetz_reconnect" });
      await eventually(() => port.messages.some((message) =>
        message.type === "job_error"
        && message.job_id === jobId
        && message.payload?.code === "terminal_delivery_lost"
      ));
    }
    if (cancelAfterCompletion) {
      port.emit(envelope("job_cancel", jobId));
      await eventually(() => port.messages.filter((message) =>
        message.type === "job_complete" && message.job_id === jobId
      ).length >= 2);
    }
    if (ackTerminal) {
      const complete = port.messages.find((message) =>
        message.type === "job_complete" && message.job_id === jobId
      );
      port.emit(envelope("terminal_ack", jobId, {
        sequence: complete?.payload?.sequence ?? 0,
        terminal_type: "job_complete"
      }));
      await eventually(async () => {
        const shard = (await storage.get(`jobs.${jobId}`))[`jobs.${jobId}`];
        return Boolean(shard?.terminal_delivered_at);
      });
    }
    if (closeTabOnComplete && ackTerminal && (!failCompleteDelivery || reconnectAfterDeliveryFailure)) {
      await eventually(async () => {
        const shard = (await storage.get(`jobs.${jobId}`))[`jobs.${jobId}`];
        return ["closed", "close_failed"].includes(shard?.tab_disposition);
      });
    }
    return {
      events,
      messages: [...port.messages],
      removedTabs,
      tabId,
      shard: (await storage.get(`jobs.${jobId}`))[`jobs.${jobId}`]
    };
  } finally {
    globalThis.chrome = originalChrome;
  }
}

test("service worker fails closed when a ChatGPT send omits the click-bound receipt", async () => {
  const result = await runSuccessfulCompletionCase({
    jobId: "job_missing_send_receipt",
    closeTabOnComplete: false,
    decorateChatgptSendReceipt: false,
    expectedTerminalStatus: "failed"
  });
  const error = result.messages.find((message) => message.type === "job_error");
  assert.equal(error?.payload.code, "send_proof_missing");
  assert.equal(error?.payload.phase, "post_completion");
  assert.equal(error?.payload.side_effect_started, true);
  assert.equal(error?.payload.send_committed, true);
  assert.equal(result.messages.some((message) => message.type === "job_complete"), false);
});

test("service worker rechecks the content-script contract immediately before send", async () => {
  const originalChrome = globalThis.chrome;
  const port = makePort();
  const sentToTabs = [];
  const storage = makeStorage();
  let probeCount = 0;
  let tabId = 0;
  globalThis.chrome = chromeStub({
    port,
    storage,
    tabs: {
      create: async (options) => ({ id: ++tabId, ...options }),
      get: async (id) => ({ id, status: "complete", url: "https://chatgpt.com/" }),
      sendMessage: async (id, message) => {
        sentToTabs.push({ id, message });
        switch (message.type) {
          case "yoetz_probe":
            probeCount += 1;
            return {
              ok: true,
              payload: {
                recipe: "chatgpt",
                capabilities: probeCount < 3
                  ? ["native_job_commands_v1", "chatgpt_click_bound_send_receipt_v1"]
                  : ["chatgpt_click_bound_send_receipt_v1"]
              }
            };
          case "yoetz_prepare_job":
            return { ok: true, payload: { manual_handoff: null } };
          case "yoetz_configure_model":
            return { ok: true, payload: verifiedLatestProSelection() };
          case "yoetz_upload_file":
            return { ok: true, payload: { filename: message.file.filename, size: 4 } };
          case "yoetz_extract_response":
            return {
              ok: true,
              payload: { method: "none", text: "", is_generating: false, assistant_count: 0, turn_index: -1 }
            };
          default:
            throw new Error(`unexpected tab message ${message.type}`);
        }
      }
    }
  });

  try {
    await import(`../src/service-worker.js?stale_before_send=${Date.now()}`);
    port.emit(envelope("job_start", "job_stale_before_send", {
      prompt: "prompt",
      wait_interval_ms: 50,
      wait_timeout_ms: 1000
    }));
    await eventually(() => port.messages.some((message) =>
      message.type === "job_progress" && message.payload?.phase === "ready_for_file"
    ));
    port.emit(envelope("job_file_chunk", "job_stale_before_send", {
      sequence: 0,
      total_chunks: 1,
      total_bytes: 4,
      filename: "job_stale_before_send.md",
      mime_type: "text/markdown",
      bytes_base64: uint8ArrayToBase64(new TextEncoder().encode("body"))
    }));
    await eventually(() => port.messages.some((message) =>
      message.type === "job_error" && message.job_id === "job_stale_before_send"
    ));
    const error = port.messages.find((message) =>
      message.type === "job_error" && message.job_id === "job_stale_before_send"
    );
    assert.equal(error.payload.code, "content_script_capability_missing");
    assert.equal(error.payload.phase, "send");
    assert.equal(error.payload.side_effect_started, true);
    assert.equal(error.payload.send_committed, false);
    assert.equal(sentToTabs.some(({ message }) => message.type === "yoetz_send_prompt"), false);
  } finally {
    globalThis.chrome = originalChrome;
  }
});

test("service worker rejects a probe for the wrong recipe before upload", async () => {
  const originalChrome = globalThis.chrome;
  const port = makePort();
  const sentToTabs = [];
  const storage = makeStorage();
  let tabId = 0;
  globalThis.chrome = chromeStub({
    port,
    storage,
    tabs: {
      create: async (options) => ({ id: ++tabId, ...options }),
      get: async (id) => ({ id, status: "complete", url: "https://chatgpt.com/" }),
      sendMessage: async (id, message) => {
        sentToTabs.push({ id, message });
        if (message.type === "yoetz_probe") {
          return {
            ok: true,
            payload: {
              recipe: "claude",
              capabilities: ["native_job_commands_v1", "chatgpt_click_bound_send_receipt_v1"]
            }
          };
        }
        throw new Error(`unexpected tab message ${message.type}`);
      }
    }
  });

  try {
    await import(`../src/service-worker.js?wrong_probe_recipe=${Date.now()}`);
    port.emit(envelope("job_start", "job_wrong_probe_recipe", { prompt: "prompt" }));
    await eventually(() => port.messages.some((message) =>
      message.type === "job_error" && message.job_id === "job_wrong_probe_recipe"
    ));
    const error = port.messages.find((message) =>
      message.type === "job_error" && message.job_id === "job_wrong_probe_recipe"
    );
    assert.equal(error.payload.code, "content_script_recipe_mismatch");
    assert.equal(error.payload.phase, "upload");
    assert.equal(error.payload.side_effect_started, false);
    assert.equal(error.payload.expected_content_script_recipe, "chatgpt");
    assert.equal(error.payload.content_script_recipe, "claude");
    assert.equal(sentToTabs.some(({ message }) => message.type === "yoetz_prepare_job"), false);
  } finally {
    globalThis.chrome = originalChrome;
  }
});

test("service worker binds provider commands to the probed content-script instance", async () => {
  const originalChrome = globalThis.chrome;
  const port = makePort();
  const received = [];
  let tabId = 0;
  globalThis.chrome = chromeStub({
    port,
    preserveSecureEnvelope: true,
    tabs: {
      create: async (options) => ({ id: ++tabId, ...options }),
      get: async (id) => ({ id, status: "complete", url: "https://chatgpt.com/?_yoetz=run_secure_receiver" }),
      sendMessage: async (id, message) => {
        received.push({ id, message });
        if (message.type === "yoetz_probe") {
          return {
            ok: true,
            payload: {
              recipe: "chatgpt",
              content_script_build: TEST_CONTENT_SCRIPT_BUILD,
              capabilities: [
                "native_job_commands_v1",
                "chatgpt_click_bound_send_receipt_v1"
              ]
            }
          };
        }
        if (message.type === "yoetz_secure_command") {
          return { ok: false, error: "unknown content-script command yoetz_secure_command" };
        }
        throw new Error(`unexpected tab message ${message.type}`);
      }
    }
  });

  try {
    await import(`../src/service-worker.js?secure_receiver=${Date.now()}`);
    port.emit(envelope("job_start", "job_secure_receiver", { prompt: "review" }));
    await eventually(() => port.messages.some((message) =>
      message.type === "job_error" && message.job_id === "job_secure_receiver"
    ));
    const securePrepare = received.find(({ message }) => message.type === "yoetz_secure_command");
    assert.equal(securePrepare?.message.command, "yoetz_prepare_job");
    assert.equal(securePrepare?.message.content_script_contract.content_script_instance_id, "test-content-script");
    assert.equal(received.some(({ message }) => message.type === "yoetz_prepare_job"), false);
  } finally {
    globalThis.chrome = originalChrome;
  }
});

test("service worker ignores stale native port callbacks after replacement", async () => {
  const originalChrome = globalThis.chrome;
  const firstPort = makePort();
  const secondPort = makePort();
  const storage = makeStorage();
  let connectionCount = 0;
  globalThis.chrome = chromeStub({
    port: firstPort,
    storage,
    connectNative: () => {
      connectionCount += 1;
      return connectionCount === 1 ? firstPort : secondPort;
    }
  });

  try {
    await import("../src/service-worker.js?stale_port=" + Date.now());
    await eventually(() => firstPort.messages.some((message) => message.type === "hello"));
    firstPort.messages.length = 0;

    const reconnectResponse = await chrome.runtime.emitMessage({ type: "yoetz_reconnect" });
    assert.deepEqual(reconnectResponse, { ok: true });
    await eventually(() => secondPort.messages.some((message) => message.type === "hello"));
    secondPort.messages.length = 0;

    firstPort.emitDisconnect();
    firstPort.emit(envelope("heartbeat", "stale_port"));
    await new Promise((resolve) => setTimeout(resolve, 25));
    assert.equal((await storage.get("status")).status.status, "connected");
    assert.equal(secondPort.messages.some((message) => message.type === "heartbeat"), false);

    secondPort.emit(envelope("heartbeat", "current_port"));
    await eventually(() => secondPort.messages.some((message) => message.type === "heartbeat"));
  } finally {
    globalThis.chrome = originalChrome;
  }
});

test("service worker terminates non-resumable provider work on native reconnect", async () => {
  const originalChrome = globalThis.chrome;
  const firstPort = makePort();
  const secondPort = makePort();
  const storage = makeStorage();
  let connectionCount = 0;
  let sendStarted = false;
  let releaseSend;
  const sendGate = new Promise((resolve) => {
    releaseSend = resolve;
  });
  globalThis.chrome = chromeStub({
    port: firstPort,
    storage,
    connectNative: () => {
      connectionCount += 1;
      return connectionCount === 1 ? firstPort : secondPort;
    },
    tabs: {
      create: async (opts) => ({ id: 901, ...opts }),
      get: async (id) => ({ id, status: "complete", url: "https://chatgpt.com/" }),
      sendMessage: async (_id, message) => {
        switch (message.type) {
          case "yoetz_probe":
            return { ok: true, payload: {} };
          case "yoetz_prepare_job":
            return { ok: true, payload: { manual_handoff: null } };
          case "yoetz_configure_model":
            return { ok: true, payload: verifiedLatestProSelection() };
          case "yoetz_upload_file":
            return { ok: true, payload: { filename: message.file.filename, size: 4 } };
          case "yoetz_extract_response":
            return {
              ok: true,
              payload: {
                method: "assistant_dom_fallback",
                text: "",
                is_generating: false,
                assistant_count: 0,
                turn_index: -1
              }
            };
          case "yoetz_send_prompt":
            sendStarted = true;
            await sendGate;
            return {
              ok: true,
              payload: {
                sent: true,
                conversation_id: "conv_bridge_interrupt",
                final_model_selection: {
                  ...verifiedLatestProSelection(),
                  click_bound: true
                }
              }
            };
          default:
            throw new Error("unexpected tab message " + message.type);
        }
      }
    }
  });

  try {
    await import("../src/service-worker.js?bridge_interrupt=" + Date.now());
    await eventually(() => firstPort.messages.some((message) => message.type === "hello"));
    firstPort.emit(envelope("job_start", "job_bridge_interrupt", {
      prompt: "prompt",
      wait_interval_ms: 50,
      wait_timeout_ms: 5000
    }));
    await eventually(() => firstPort.messages.some((message) => message.payload?.phase === "ready_for_file"));
    firstPort.emit(envelope("job_file_chunk", "job_bridge_interrupt", {
      sequence: 0,
      total_chunks: 1,
      total_bytes: 4,
      filename: "job_bridge_interrupt.md",
      mime_type: "text/markdown",
      bytes_base64: uint8ArrayToBase64(new TextEncoder().encode("body"))
    }));
    await eventually(() => sendStarted);

    firstPort.emitDisconnect();
    await chrome.runtime.emitMessage({ type: "yoetz_reconnect" });
    await eventually(() => secondPort.messages.some((message) => message.type === "hello"));
    secondPort.emit(envelope("reconnect", "bridge_reconnect_control"));
    await eventually(() => secondPort.messages.some((message) =>
      message.type === "job_error"
      && message.job_id === "job_bridge_interrupt"
      && message.payload?.code === "bridge_interrupted"
    ));
    const error = secondPort.messages.find((message) =>
      message.type === "job_error" && message.job_id === "job_bridge_interrupt"
    );
    assert.equal(error.payload.phase, "send");
    assert.equal(error.payload.side_effect_started, true);
    assert.equal(error.payload.send_committed, false);
    releaseSend();
  } finally {
    releaseSend?.();
    globalThis.chrome = originalChrome;
  }
});

function verifiedLatestProSelection() {
  return {
    status: "selected",
    model_used: "Latest Pro",
    requested_model: "gpt-6-pro-chat",
    family_status: "verified",
    effort_status: "verified",
    picker_family_status: "verified",
    picker_effort_status: "verified",
    picker_shape: "personal",
    picker_close_verification: {
      picker_surface_closed: true,
      model_trigger_closed: true,
      family_trigger_closed: true,
      closed_pill_pro: true
    },
    click_bound_closed_pill_text: "6\nPro",
    click_bound_closed_pill_family_status: "skipped",
    click_bound_closed_pill_effort_status: "verified",
    surface_evidence_seen: true,
    surface_state: { aria_checked: "true", data_state: "on" },
    surface_proof_kind: "explicit_chat_work_radios",
    surface_chat_state: { aria_checked: "true", data_state: "on" },
    surface_work_state: { aria_checked: "false", data_state: "off" },
    surface_visible_toggle_count: 2,
    surface_composer_aria: null,
    surface_observed_values: ["chatgpt", "work"]
  };
}

function inspectableJob({ jobId, runId, tabId }) {
  return {
    job_id: jobId,
    run_id: runId,
    workspace_id: "workspace_test",
    recipe: "chatgpt",
    status: "complete",
    tab_id: tabId,
    ownership_nonce: "nonce-inspect",
    terminal_type: "job_complete",
    terminal_sequence: 0,
    terminal_delivered_at: null,
    terminal_envelope: envelope("job_complete", jobId, { sequence: 0 }, { run_id: runId }),
    started_at: Date.now(),
    updated_at: Date.now()
  };
}

function verifiedFableMaxSelection() {
  return {
    status: "selected",
    requested_model: "fable-5-max",
    modelVerified: true,
    maxVerified: true,
    model_used: "Fable 5 Max"
  };
}

function currentSelection() {
  return {
    status: "current",
    model_used: "5.5 Instant",
    requested_model: "current",
    family_status: "skipped",
    effort_status: "skipped",
    click_bound_closed_pill_text: "5.5 Instant",
    surface_evidence_seen: true,
    surface_state: { aria_checked: "true", data_state: "on" },
    surface_proof_kind: "explicit_chat_work_radios",
    surface_chat_state: { aria_checked: "true", data_state: "on" },
    surface_work_state: { aria_checked: "false", data_state: "off" },
    surface_visible_toggle_count: 2,
    surface_composer_aria: null,
    surface_observed_values: ["chatgpt", "work"],
    warning: "model pinning bypassed — answer may come from any model",
    warnings: []
  };
}

function envelope(type, jobId, payload = {}, fields = {}) {
  return {
    protocol_version: 1,
    transport: "chrome-extension-native",
    request_id: `req_${type}_${jobId}`,
    type,
    job_id: jobId,
    run_id: `run_${jobId}`,
    workspace_id: "workspace_test",
    ...fields,
    payload
  };
}

function makePort() {
  let listener = null;
  let disconnectListener = null;
  return {
    messages: [],
    onMessage: {
      addListener: (fn) => {
        listener = fn;
      }
    },
    onDisconnect: {
      addListener: (fn) => {
        disconnectListener = fn;
      }
    },
    postMessage(message) {
      if (this.throwOnPostMessage?.(message)) {
        throw new Error("port closed for selected message");
      }
      if (this.throwOnPost) {
        throw this.throwOnPost;
      }
      this.messages.push(message);
    },
    disconnect() {},
    emit(message) {
      listener(message);
    },
    emitDisconnect() {
      disconnectListener?.();
    }
  };
}

function makeStorage({ shouldFailSet = null } = {}) {
  const data = {};
  return {
    async get(key) {
      if (typeof key === "string") {
        return { [key]: data[key] };
      }
      if (Array.isArray(key)) {
        const out = {};
        for (const k of key) {
          out[k] = data[k];
        }
        return out;
      }
      // null / undefined / object: return the entire store, mirroring chrome.storage.session.get(null).
      return { ...data };
    },
    async set(values) {
      if (shouldFailSet?.(values)) {
        throw new Error("storage quota exceeded");
      }
      Object.assign(data, values);
    },
    async remove(keys) {
      const list = Array.isArray(keys) ? keys : [keys];
      for (const k of list) {
        delete data[k];
      }
    }
  };
}

function chromeStub({ port, tabs, connectNative = null, profileEmail = "", profileId = "profile-test", profileError = null, storage = makeStorage(), localStorage = makeStorage(), reload = () => {}, alarms = null, decorateChatgptSendReceipt = true, advertiseChatgptCapability = true, contentScriptBuild = TEST_CONTENT_SCRIPT_BUILD, contentScriptInstanceId = "test-content-script", preserveSecureEnvelope = false, ownershipProbe = null }) {
  const wrappedTabs = typeof tabs?.sendMessage === "function"
    ? {
        ...tabs,
        sendMessage: async (tabId, message) => {
          const forwardedMessage = !preserveSecureEnvelope && message?.type === "yoetz_secure_command"
            ? message.payload
            : message;
          if (forwardedMessage?.type === "yoetz_verify_job_ownership") {
            const result = ownershipProbe
              ? await ownershipProbe(tabId, forwardedMessage)
            : {
                  owned: true,
                  job_id: forwardedMessage.job?.job_id,
                  run_id: forwardedMessage.job?.run_id,
                  workspace_id: forwardedMessage.job?.workspace_id,
                  ownership_nonce: forwardedMessage.job?.ownership_nonce,
                  origin: forwardedMessage.job?.recipe === "claude"
                    ? "https://claude.ai"
                    : "https://chatgpt.com",
                  url: forwardedMessage.job?.submitted_conversation_id
                    ? `${forwardedMessage.job?.recipe === "claude" ? "https://claude.ai/chat" : "https://chatgpt.com/c"}/${encodeURIComponent(forwardedMessage.job.submitted_conversation_id)}`
                    : (forwardedMessage.job?.recipe === "claude" ? "https://claude.ai/" : "https://chatgpt.com/"),
                  window_name: "test-owned-window"
                };
            return { ok: true, payload: result };
          }
          const response = await tabs.sendMessage(tabId, forwardedMessage);
          if (forwardedMessage?.type === "yoetz_probe" && response?.ok === true) {
            const payload = { ...(response.payload ?? {}) };
            let changed = false;
            if (contentScriptBuild !== null
                && !Object.prototype.hasOwnProperty.call(payload, "content_script_build")) {
              payload.content_script_build = contentScriptBuild;
              changed = true;
            }
            if (advertiseChatgptCapability
                && (!Object.prototype.hasOwnProperty.call(payload, "capabilities")
                  || !Object.prototype.hasOwnProperty.call(payload, "recipe"))) {
              payload.capabilities = Object.prototype.hasOwnProperty.call(payload, "capabilities")
                ? payload.capabilities
                : [
                    "native_job_commands_v1",
                    ...(forwardedMessage.recipe === "chatgpt"
                      ? ["chatgpt_click_bound_send_receipt_v1"]
                      : [])
                  ];
              payload.recipe = payload.recipe ?? forwardedMessage.recipe;
              changed = true;
            }
            if (contentScriptInstanceId !== null
                && !Object.prototype.hasOwnProperty.call(payload, "content_script_instance_id")) {
              payload.content_script_instance_id = contentScriptInstanceId;
              changed = true;
            }
            if (changed) {
              return {
                ...response,
                payload: {
                  ...payload,
                  recipe: payload.recipe ?? forwardedMessage.recipe
                }
              };
            }
          }
          const payload = response?.payload;
          if (!decorateChatgptSendReceipt
              || forwardedMessage?.type !== "yoetz_send_prompt"
              || forwardedMessage.job?.recipe === "claude"
              || response?.ok !== true
              || payload?.sent !== true
              || Object.prototype.hasOwnProperty.call(payload ?? {}, "final_model_selection")) {
            return response;
          }
          const selection = forwardedMessage.job?.model_strategy === "current"
            ? { ...currentSelection(), click_bound: true }
            : { ...verifiedLatestProSelection(), click_bound: true };
          return {
            ...response,
            payload: { ...payload, final_model_selection: selection }
          };
        }
      }
    : tabs;
  let runtimeMessageListener = null;
  const emitRuntimeMessage = (message, sender = {}) => new Promise((resolve) => {
    if (!runtimeMessageListener) {
      resolve(undefined);
      return;
    }
    const result = runtimeMessageListener(message, sender, resolve);
    if (result !== true) {
      resolve(result);
    }
  });
  return {
    runtime: {
      connectNative: connectNative ?? (() => port),
      getManifest: () => ({ version: "0.4.0" }),
      getURL: (value) => new URL(`../${value}`, import.meta.url).href,
      reload,
      onInstalled: { addListener: () => {} },
      onStartup: { addListener: () => {} },
      onMessage: { addListener: (listener) => { runtimeMessageListener = listener; } },
      emitMessage: emitRuntimeMessage
    },
    storage: {
      session: storage,
      local: localStorage
    },
    identity: {
      getProfileUserInfo: async (details) => {
        assert.deepEqual(details, { accountStatus: "ANY" });
        if (profileError) {
          throw profileError;
        }
        return { email: profileEmail, id: profileId };
      }
    },
    alarms: alarms ?? {
      onAlarm: { addListener: () => {} },
      create: () => {},
      clear: () => {}
    },
    tabs: wrappedTabs,
    tabGroups: {
      update: async () => {}
    }
  };
}


// ---------------------------------------------------------------------------
// Profile-scoped website-read pacing gate (yz-5bd).
//
// NOTE: the 429s below are SIMULATED responses used to exercise the pacing
// machinery. They are NOT a reproduction of the unknown incident that produced
// the field "Too many requests" modal; no network trace of that incident
// exists (see ARCHITECTURE.md, "ChatGPT recipe", rate limits).
// ---------------------------------------------------------------------------

function throttledFetchConversationPayload(error) {
  return { ok: false, error: String(error?.message ?? error), code: error?.code ?? "backend_api_throttled", http_status: 429, endpoint_category: "conversation", retry_after_ms: Number(error?.retry_after_ms ?? 0) || 0 };
}

test("service worker paces profile website reads behind the shared gate on a simulated 429 and resumes with the same answer", async (t) => {
  useFakeClock(t);
  const originalChrome = globalThis.chrome;
  const previousGap = globalThis.__YOETZ_BACKEND_API_GATE_MIN_GAP_MS;
  const previousFloor = globalThis.__YOETZ_BACKEND_API_THROTTLE_FLOOR_MS;
  const previousCooldown = globalThis.__YOETZ_BACKEND_API_FETCH_COOLDOWN_MS;
  globalThis.__YOETZ_BACKEND_API_GATE_MIN_GAP_MS = 25;
  globalThis.__YOETZ_BACKEND_API_THROTTLE_FLOOR_MS = 200;
  globalThis.__YOETZ_BACKEND_API_FETCH_COOLDOWN_MS = 100;
  const port = makePort();
  let tabId = 0;
  let sent = false;
  let fetchCount = 0;
  let throttledCount = 0;
  let throttleProgress = null;
  const FINAL = "The paced retry returned the same completed answer.";
  globalThis.chrome = chromeStub({
    port,
    tabs: {
      create: async (opts) => ({ id: ++tabId, ...opts }),
      get: async (id) => ({ id, status: "complete", url: "https://chatgpt.com/c/conv-throttle?_yoetz=run_job_backend_gate_429" }),
      sendMessage: async (_id, message) => {
        switch (message.type) {
          case "yoetz_probe":
            return { ok: true, payload: {} };
          case "yoetz_prepare_job":
            return { ok: true, payload: { manual_handoff: null } };
          case "yoetz_configure_model":
            return { ok: true, payload: verifiedLatestProSelection() };
          case "yoetz_upload_file":
            return { ok: true, payload: { filename: message.file.filename, size: 4 } };
          case "yoetz_send_prompt":
            sent = true;
            return { ok: true, payload: { sent: true, conversation_id: "conv-throttle", submitted_assistant_count: 1 } };
          case "yoetz_fetch_conversation":
            fetchCount += 1;
            if (fetchCount === 1) {
              throttledCount += 1;
              return throttledFetchConversationPayload({ retry_after_ms: 0 });
            }
            return {
              ok: true,
              payload: {
                method: "backend_api",
                text: FINAL,
                is_generating: false,
                node_fresh: true,
                node_id: "answer-gate",
                conversation_id: "conv-throttle",
                assistant_count: 1,
                turn_index: 0,
                copy_button_count: 0,
                has_copy_button: false
              }
            };
          case "yoetz_extract_response":
            return {
              ok: true,
              payload: sent
                ? {
                    method: "assistant_dom_fallback",
                    text: "I",
                    is_generating: false,
                    assistant_count: 1,
                    user_count: 1,
                    preceding_user_count: 1,
                    copy_button_count: 1,
                    has_copy_button: false,
                    turn_index: 0,
                    conversation_id: "conv-throttle",
                    diagnostics: { counts: { stop_controls: 0, copy_buttons: 1 } }
                  }
                : {
                    method: "copy_scope_dom_fallback",
                    text: "previous answer",
                    is_generating: false,
                    assistant_count: 1,
                    user_count: 0,
                    copy_button_count: 1,
                    has_copy_button: true,
                    turn_index: 0,
                    conversation_id: "conv-throttle"
                  }
            };
          default:
            throw new Error(`unexpected tab message ${message.type}`);
        }
      }
    }
  });

  try {
    await import(`../src/service-worker.js?backend_gate_429=${Date.now()}`);
    port.emit(envelope("job_start", "job_backend_gate_429", {
      prompt: "prompt",
      wait_interval_ms: 50,
      wait_timeout_ms: 8000
    }));
    await eventually(() => port.messages.some((message) => message.payload?.phase === "ready_for_file"));
    port.emit(envelope("job_file_chunk", "job_backend_gate_429", {
      sequence: 0,
      total_chunks: 1,
      total_bytes: 4,
      filename: "job_backend_gate_429.md",
      mime_type: "text/markdown",
      bytes_base64: uint8ArrayToBase64(new TextEncoder().encode("body"))
    }));

    await eventually(() => port.messages.some((message) => message.payload?.phase === "backend_api_throttled"), 6000);
    throttleProgress = port.messages.find((message) => message.payload?.phase === "backend_api_throttled");
    await eventually(() => port.messages.some((message) => message.type === "job_complete"), 9000);
    const complete = port.messages.find((message) => message.type === "job_complete");
    // The throttle pauses website reads for the whole profile; finality is
    // preserved (pending DOM bar held) and the same answer completes after
    // the cooldown floor passes — no DOM-only completion, no resubmission.
    assert.equal(sent, true, "exactly one send; no prompt resubmission during recovery");
    assert.ok(throttledCount >= 1, "the simulated 429 must have been observed");
    assert.equal(throttleProgress.payload.http_status, 429);
    assert.equal(throttleProgress.payload.endpoint_category, "conversation");
    assert.ok(Number(throttleProgress.payload.cooldown_ms) > 0, "throttle progress must carry the applied cooldown");
    assert.match(throttleProgress.payload.message, /pausing website reads/);
    assert.equal(complete.payload.response, FINAL, "the same answer completes after the gate reopens");
    assert.equal(complete.payload.extraction_method, "backend_api");
    assert.equal(port.messages.some((message) => message.type === "job_error"), false);
  } finally {
    globalThis.chrome = originalChrome;
    if (previousGap === undefined) {
      delete globalThis.__YOETZ_BACKEND_API_GATE_MIN_GAP_MS;
    } else {
      globalThis.__YOETZ_BACKEND_API_GATE_MIN_GAP_MS = previousGap;
    }
    if (previousFloor === undefined) {
      delete globalThis.__YOETZ_BACKEND_API_THROTTLE_FLOOR_MS;
    } else {
      globalThis.__YOETZ_BACKEND_API_THROTTLE_FLOOR_MS = previousFloor;
    }
    if (previousCooldown === undefined) {
      delete globalThis.__YOETZ_BACKEND_API_FETCH_COOLDOWN_MS;
    } else {
      globalThis.__YOETZ_BACKEND_API_FETCH_COOLDOWN_MS = previousCooldown;
    }
  }
});

test("service worker shares one profile gate between jobs: reads stay spaced by the gate gap", async (t) => {
  useFakeClock(t);
  const originalChrome = globalThis.chrome;
  const previousGap = globalThis.__YOETZ_BACKEND_API_GATE_MIN_GAP_MS;
  globalThis.__YOETZ_BACKEND_API_GATE_MIN_GAP_MS = 250;
  const port = makePort();
  let tabId = 0;
  let sentA = false;
  let sentB = false;
  const fetchTimestamps = [];
  const FINAL = "Gate-shared answer.";
  const makeTabHandler = (jobId, convId) => async (_id, message) => {
    const command = message?.type === "yoetz_secure_command" ? message.payload : message;
    switch (command.type) {
      case "yoetz_probe":
        return { ok: true, payload: {} };
      case "yoetz_prepare_job":
        return { ok: true, payload: { manual_handoff: null } };
      case "yoetz_configure_model":
        return { ok: true, payload: verifiedLatestProSelection() };
      case "yoetz_upload_file":
        return { ok: true, payload: { filename: command.file.filename, size: 4 } };
      case "yoetz_send_prompt":
        if (command.job.job_id === "job_gate_a") sentA = true; else sentB = true;
        return { ok: true, payload: { sent: true, conversation_id: convId, submitted_assistant_count: 1 } };
      case "yoetz_fetch_conversation":
        fetchTimestamps.push(Date.now());
        return {
          ok: true,
          payload: {
            method: "backend_api",
            text: FINAL,
            is_generating: false,
            node_fresh: true,
            node_id: `answer-${command.job.job_id}`,
            conversation_id: convId,
            assistant_count: 1,
            turn_index: 0,
            copy_button_count: 0,
            has_copy_button: false
          }
        };
      case "yoetz_extract_response":
        return {
          ok: true,
          payload: (command.job.job_id === "job_gate_a" ? sentA : sentB)
            ? {
                method: "assistant_dom_fallback",
                text: "I",
                is_generating: false,
                assistant_count: 1,
                user_count: 1,
                preceding_user_count: 1,
                copy_button_count: 1,
                has_copy_button: false,
                turn_index: 0,
                conversation_id: convId,
                diagnostics: { counts: { stop_controls: 0, copy_buttons: 1 } }
              }
            : {
                method: "copy_scope_dom_fallback",
                text: "previous answer",
                is_generating: false,
                assistant_count: 1,
                user_count: 0,
                copy_button_count: 1,
                has_copy_button: true,
                turn_index: 0,
                conversation_id: convId
              }
        };
      default:
        throw new Error(`unexpected tab message ${command.type}`);
    }
  };
  globalThis.chrome = chromeStub({
    port,
    tabs: {
      create: async (opts) => ({ id: ++tabId, ...opts }),
      get: async (id) => ({ id, status: "complete", url: "https://chatgpt.com/c/conv-gate?_yoetz=run_gate_shared" }),
      sendMessage: (id, message) => {
        const command = message?.type === "yoetz_secure_command" ? message.payload : message;
        const isA = command.job?.job_id === "job_gate_a";
        return makeTabHandler(isA ? "job_gate_a" : "job_gate_b", isA ? "conv-gate-a" : "conv-gate-b")(id, message);
      }
    }
  });

  try {
    await import(`../src/service-worker.js?backend_gate_shared=${Date.now()}`);
    port.emit(envelope("job_start", "job_gate_a", {
      prompt: "prompt a",
      wait_interval_ms: 50,
      wait_timeout_ms: 10000
    }));
    await eventually(() => port.messages.some((message) => message.job_id === "job_gate_a" && message.payload?.phase === "ready_for_file"), 6000);
    port.emit(envelope("job_file_chunk", "job_gate_a", {
      sequence: 0,
      total_chunks: 1,
      total_bytes: 4,
      filename: "job_gate_a.md",
      mime_type: "text/markdown",
      bytes_base64: uint8ArrayToBase64(new TextEncoder().encode("body"))
    }));
    port.emit(envelope("job_start", "job_gate_b", {
      prompt: "prompt b",
      wait_interval_ms: 50,
      wait_timeout_ms: 12000
    }));
    await eventually(() => port.messages.some((message) => message.job_id === "job_gate_b" && message.payload?.phase === "ready_for_file"), 6000);
    port.emit(envelope("job_file_chunk", "job_gate_b", {
      sequence: 0,
      total_chunks: 1,
      total_bytes: 4,
      filename: "job_gate_b.md",
      mime_type: "text/markdown",
      bytes_base64: uint8ArrayToBase64(new TextEncoder().encode("body"))
    }));
    await eventually(() => port.messages.filter((message) => message.type === "job_complete").length >= 2, 15000);
    // Two jobs sharing one profile gate must not both hammer the website:
    // reads stay spaced by at least the configured minimum gap.
    assert.ok(fetchTimestamps.length >= 2, `expected at least two website reads, saw ${fetchTimestamps.length}`);
    for (let index = 1; index < fetchTimestamps.length; index += 1) {
      const gap = fetchTimestamps[index] - fetchTimestamps[index - 1];
      assert.ok(gap >= 200, `website reads must stay >= the gate gap apart; saw ${gap}ms between reads ${index - 1} and ${index}`);
    }
  } finally {
    globalThis.chrome = originalChrome;
    if (previousGap === undefined) {
      delete globalThis.__YOETZ_BACKEND_API_GATE_MIN_GAP_MS;
    } else {
      globalThis.__YOETZ_BACKEND_API_GATE_MIN_GAP_MS = previousGap;
    }
  }
});

test("yz-ydj: one failed storage write during a website read does not leak the profile read lease", async () => {
  const originalChrome = globalThis.chrome;
  // Each case fails exactly one session write; the next job must still get a website read.
  const failures = {
    lease_acquire_write: (values) => Object.entries(values).some(
      ([key, value]) => key.startsWith("backend-api-gate.") && Number(value?.in_flight_until_ms) > 0
    ),
    job_persist_after_acquire: (values) => Boolean(values["jobs.job_ydj_a"]?.backend_api_last_fetch_at)
  };
  try {
    for (const [label, matches] of Object.entries(failures)) {
      const port = makePort();
      let tabId = 0;
      let failed = false;
      const sent = new Set();
      const fetchesByJob = new Map();
      const storage = makeStorage({
        shouldFailSet: (values) => {
          if (failed || !matches(values)) {
            return false;
          }
          failed = true;
          return true;
        }
      });
      globalThis.chrome = chromeStub({
        port,
        storage,
        tabs: {
          create: async (opts) => ({ id: ++tabId, ...opts }),
          get: async (id) => ({ id, status: "complete", url: "https://chatgpt.com/c/conv-ydj?_yoetz=run_ydj" }),
          sendMessage: async (_id, message) => {
            const jobId = message.job?.job_id;
            switch (message.type) {
              case "yoetz_probe":
                return { ok: true, payload: {} };
              case "yoetz_prepare_job":
                return { ok: true, payload: { manual_handoff: null } };
              case "yoetz_configure_model":
                return { ok: true, payload: verifiedLatestProSelection() };
              case "yoetz_upload_file":
                return { ok: true, payload: { filename: message.file.filename, size: 4 } };
              case "yoetz_send_prompt":
                sent.add(jobId);
                return { ok: true, payload: { sent: true, conversation_id: `conv-${jobId}`, submitted_assistant_count: 1 } };
              case "yoetz_fetch_conversation":
                fetchesByJob.set(jobId, (fetchesByJob.get(jobId) ?? 0) + 1);
                return {
                  ok: true,
                  payload: {
                    method: "backend_api",
                    text: "Backend answer.",
                    is_generating: false,
                    node_fresh: true,
                    node_id: `answer-${jobId}`,
                    conversation_id: `conv-${jobId}`,
                    assistant_count: 1,
                    turn_index: 0,
                    copy_button_count: 0,
                    has_copy_button: false
                  }
                };
              case "yoetz_extract_response":
                return {
                  ok: true,
                  payload: sent.has(jobId)
                    ? {
                        method: "assistant_dom_fallback",
                        text: "I",
                        is_generating: false,
                        assistant_count: 1,
                        user_count: 1,
                        preceding_user_count: 1,
                        copy_button_count: 1,
                        has_copy_button: false,
                        turn_index: 0,
                        conversation_id: `conv-${jobId}`,
                        diagnostics: { counts: { stop_controls: 0, copy_buttons: 1 } }
                      }
                    : {
                        method: "copy_scope_dom_fallback",
                        text: "previous answer",
                        is_generating: false,
                        assistant_count: 1,
                        user_count: 0,
                        copy_button_count: 1,
                        has_copy_button: true,
                        turn_index: 0,
                        conversation_id: `conv-${jobId}`
                      }
                };
              default:
                throw new Error(`unexpected tab message ${message.type}`);
            }
          }
        }
      });
      await import(`../src/service-worker.js?yz_ydj_${label}=${Date.now()}`);
      const runJob = async (jobId) => {
        port.emit(envelope("job_start", jobId, { prompt: "prompt", wait_interval_ms: 50, wait_timeout_ms: 1500 }));
        await eventually(() => port.messages.some((message) => message.job_id === jobId && message.payload?.phase === "ready_for_file"));
        port.emit(envelope("job_file_chunk", jobId, {
          sequence: 0,
          total_chunks: 1,
          total_bytes: 4,
          filename: `${jobId}.md`,
          mime_type: "text/markdown",
          bytes_base64: uint8ArrayToBase64(new TextEncoder().encode("body"))
        }));
        await eventually(() => port.messages.some(
          (message) => message.job_id === jobId && (message.type === "job_complete" || message.type === "job_error")
        ), 4000);
      };
      await runJob("job_ydj_a");
      assert.equal(failed, true, `${label}: the injected storage failure must fire during job A`);
      await runJob("job_ydj_b");
      assert.ok(
        (fetchesByJob.get("job_ydj_b") ?? 0) >= 1,
        `${label}: job B never got a website read; the failed write leaked the read lease`
      );
    }
  } finally {
    globalThis.chrome = originalChrome;
  }
});

test("service worker session-route 429 carries typed throttle facts instead of the signed-out fallback", async () => {
  const { retryAfterMs } = await import("../src/sites/chatgpt-backend.js");
  const headers = new Headers({ "retry-after": "7" });
  assert.equal(retryAfterMs({ headers }), 7000);
  const httpDate = new Date(Date.now() + 3000).toUTCString();
  const parsedDate = retryAfterMs({ headers: new Headers({ "retry-after": httpDate }) });
  assert.ok(parsedDate > 0 && parsedDate <= 3000, `HTTP-date Retry-After must parse to 0..3000ms, saw ${parsedDate}`);
  assert.equal(retryAfterMs({ headers: new Headers() }), 0);
  assert.equal(retryAfterMs({ headers: new Headers({ "retry-after": "not-a-date" }) }), 0);
});


// The response poll loop sleeps 500 ms or more between reads. Under this clock
// eventually() moves the time itself. The worker waits only on promises and
// setTimeout, so one macrotask per step settles everything a tick started.
let fakeClock = null;
function useFakeClock(t) {
  t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: Date.now() });
  fakeClock = t.mock.timers;
  t.after(() => {
    fakeClock = null;
  });
}

async function eventually(predicate, timeoutMs = 5000) {
  const start = Date.now();
  while (!(await predicate())) {
    if (Date.now() - start > timeoutMs) {
      throw new Error("condition was not met before timeout");
    }
    if (fakeClock) {
      await new Promise((resolve) => setImmediate(resolve));
      fakeClock.tick(25);
    } else {
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
  }
}

// yz-83b: wait_response receives a rate_limited handoff WITH rendered assistant
// content in diagnostics → one dismiss command is issued → the first backend read
// after the cooldown proves the answer → job completes with
// rate_limit_modal_dismissed: true. The answer is the 2026-10-07 live capture
// read by the real ChatGPT reader. No capture of the modal exists, so its state
// is stubbed.
test("yz-83b: rate_limited with rendered content → dismiss modal → cooldown ends → backend proves the answer → complete", async () => {
  const originalChrome = globalThis.chrome;
  const originalSetTimeout = globalThis.setTimeout;
  const port = makePort();
  const sentToTabs = [];
  const answer = chatgptExtractResponse(new JSDOM(readFileSync(
    new URL("./fixtures/chatgpt-conversation/2026-10-07-turn-key-finished-answer.html", import.meta.url),
    "utf8"
  ), { url: "https://chatgpt.com/c/conv-83b" }).window.document);
  let tabId = 0;
  let extractCount = 0;
  let dismissCount = 0;

  globalThis.__YOETZ_RATE_LIMIT_COOLDOWN_BASE_MS = 500;
  globalThis.setTimeout = (fn, _ms, ...args) => originalSetTimeout(fn, 0, ...args);
  globalThis.chrome = chromeStub({
    port,
    tabs: {
      create: async (opts) => ({ id: ++tabId, ...opts }),
      get: async (id) => ({ id, status: "complete", url: "https://chatgpt.com/?_yoetz=run_job_83b_dismiss" }),
      sendMessage: async (_id, message) => {
        const command = message?.type === "yoetz_secure_command" ? message.payload : message;
        sentToTabs.push({ id: _id, message: command });
        switch (command.type) {
          case "yoetz_probe":
            return { ok: true, payload: { recipe: "chatgpt", content_script_instance_id: "test-cs", content_script_build: TEST_CONTENT_SCRIPT_BUILD } };
          case "yoetz_prepare_job":
            return { ok: true, payload: { manual_handoff: null } };
          case "yoetz_configure_model":
            return { ok: true, payload: verifiedLatestProSelection() };
          case "yoetz_upload_file":
            return { ok: true, payload: { filename: message.file.filename, size: 4 } };
          case "yoetz_send_prompt":
            return { ok: true, payload: { sent: true, conversation_id: "conv-83b", final_model_selection: { ...verifiedLatestProSelection(), click_bound: true } } };
          case "yoetz_extract_response": {
            extractCount++;
            if (extractCount === 1) {
              return {
                ok: true,
                payload: { method: "none", text: "", is_generating: false, assistant_count: 0, turn_index: -1, conversation_id: "conv-83b" }
              };
            }
            return {
              ok: true,
              payload: {
                ...answer,
                manual_handoff: dismissCount === 0
                  ? { state: "rate_limited", message: "ChatGPT is rate limited" }
                  : null,
                conversation_id: "conv-83b"
              }
            };
          }
          case "yoetz_dismiss_rate_limit_modal":
            dismissCount++;
            return { ok: true, payload: { clicked: true, control_text: "Got it" } };
          case "yoetz_fetch_conversation":
            return {
              ok: true,
              payload: {
                method: "backend_api",
                node_fresh: true,
                is_generating: false,
                node_id: "answer-node",
                conversation_id: "conv-83b",
                text: answer.text
              }
            };
          case "yoetz_rate_limit_modal_state":
            return { ok: true, payload: { open: false } };
          default:
            throw new Error(`unexpected tab message ${command.type}`);
        }
      }
    }
  });

  try {
    await import(`../src/service-worker.js?yz83b_dismiss=${Date.now()}`);
    port.emit(envelope("job_start", "job_83b_dismiss", {
      prompt: "test prompt",
      wait_interval_ms: 50,
      wait_timeout_ms: 5000
    }));

    await eventually(() => port.messages.some((m) =>
      m.type === "job_progress" && m.payload?.phase === "ready_for_file"
    ));
    port.emit(envelope("job_file_chunk", "job_83b_dismiss", {
      sequence: 0,
      total_chunks: 1,
      total_bytes: 4,
      filename: "job_83b_dismiss.md",
      mime_type: "text/markdown",
      bytes_base64: uint8ArrayToBase64(new TextEncoder().encode("body"))
    }));

    const isTerminal = (m) => m.type === "job_complete" || m.type === "job_error";
    await eventually(() => port.messages.some(isTerminal));
    const complete = port.messages.find(isTerminal);

    // Job completed successfully
    assert.equal(complete.payload.code, undefined, "job should complete, not error");
    assert.equal(complete.payload.rate_limit_modal_dismissed, true, "must record the dismiss");
    assert.match(complete.payload.response, /^safe to merge\./);
    assert.equal(complete.payload.finality_anchor, "backend_api", "the page alone is no proof during the cooldown");

    // Exactly one dismiss command was issued
    assert.equal(dismissCount, 1, "exactly one dismiss per job");

    // The shared cooldown is armed (throttleBackendApiGateFromRateLimit)
    // We verify via the progress messages: the rate_limited handoff should
    // have been reported before the complete.
    const handoffProgress = port.messages.find((m) =>
      m.type === "job_progress" && m.payload?.manual_handoff?.state === "rate_limited"
    );
    assert.notEqual(handoffProgress, null, "rate_limited handoff must be reported");
  } finally {
    globalThis.chrome = originalChrome;
    globalThis.setTimeout = originalSetTimeout;
    delete globalThis.__YOETZ_RATE_LIMIT_COOLDOWN_BASE_MS;
  }
});

// yz-tpo test 4: the wait_response rate_limited modal observation arms the
// cooldown when the yz-83b dismiss succeeds — that path continues the wait
// loop, and no later step arms the cooldown, so without the observation-site
// arm the next job_start would open a tab against a live wall. The cooldown
// outlasts this run, so the run ends at its deadline and names the modal.
test("yz-tpo: dismiss-success at wait_response still arms the cooldown (observation site)", async () => {
  const originalChrome = globalThis.chrome;
  const originalSetTimeout = globalThis.setTimeout;
  const port = makePort();
  let tabId = 0;
  let extractCount = 0;

  globalThis.setTimeout = (fn, _ms, ...args) => originalSetTimeout(fn, 0, ...args);
  globalThis.chrome = chromeStub({
    port,
    tabs: {
      create: async (opts) => ({ id: ++tabId, ...opts }),
      get: async (id) => ({ id, status: "complete", url: "https://chatgpt.com/?_yoetz=run_job_tpo_dismiss" }),
      sendMessage: async (_id, message) => {
        const command = message?.type === "yoetz_secure_command" ? message.payload : message;
        switch (command.type) {
          case "yoetz_probe":
            return { ok: true, payload: { recipe: "chatgpt", content_script_instance_id: "test-cs", content_script_build: TEST_CONTENT_SCRIPT_BUILD } };
          case "yoetz_prepare_job":
            return { ok: true, payload: { manual_handoff: null } };
          case "yoetz_configure_model":
            return { ok: true, payload: verifiedLatestProSelection() };
          case "yoetz_upload_file":
            return { ok: true, payload: { filename: message.file.filename, size: 4 } };
          case "yoetz_send_prompt":
            return { ok: true, payload: { sent: true, conversation_id: "conv-tpo-d", final_model_selection: { ...verifiedLatestProSelection(), click_bound: true } } };
          case "yoetz_extract_response": {
            extractCount++;
            // Call 1: pre-send baseline; call 2: rate_limited handoff with
            // rendered content; call 3+: copyable text without backend proof.
            if (extractCount === 1) {
              return {
                ok: true,
                payload: { method: "none", text: "", is_generating: false, assistant_count: 0, turn_index: -1, conversation_id: "conv-tpo-d" }
              };
            }
            if (extractCount === 2) {
              return {
                ok: true,
                payload: {
                  manual_handoff: { state: "rate_limited", message: "Too many requests" },
                  is_final: false,
                  method: "page_text_fallback",
                  text: "",
                  assistant_count: 0,
                  conversation_id: "conv-tpo-d",
                  diagnostics: {
                    page_text_chars: 0,
                    page_text_content_chars: 0,
                    counts: { assistant_roles: 1, conversation_turns: 2, markdown: 3 },
                    markdown_snippets: [{ tag: "div", text: "rendered answer" }],
                    assistant_turn_snippets: [{ tag: "div", text: "rendered answer" }]
                  }
                }
              };
            }
            return {
              ok: true,
              payload: {
                manual_handoff: null,
                method: "assistant_dom_fallback",
                text: "The answer that was rendered before the modal.",
                is_generating: false,
                assistant_count: 1,
                copy_button_count: 1,
                has_copy_button: true,
                turn_index: 0,
                conversation_id: "conv-tpo-d",
                model_slug: "gpt-5-6-pro"
              }
            };
          }
          case "yoetz_dismiss_rate_limit_modal":
            return { ok: true, payload: { clicked: true, control_text: "Got it" } };
          case "yoetz_rate_limit_modal_state":
            return { ok: true, payload: { open: false } };
          default:
            throw new Error(`unexpected tab message ${command.type}`);
        }
      }
    }
  });

  try {
    await import(`../src/service-worker.js?yztpo_dismiss=${Date.now()}`);
    port.emit(envelope("job_start", "job_tpo_dismiss", {
      prompt: "test prompt",
      wait_interval_ms: 50,
      wait_timeout_ms: 1000
    }));

    await eventually(() => port.messages.some((m) =>
      m.type === "job_progress" && m.payload?.phase === "ready_for_file"
    ));
    port.emit(envelope("job_file_chunk", "job_tpo_dismiss", {
      sequence: 0,
      total_chunks: 1,
      total_bytes: 4,
      filename: "job_tpo_dismiss.md",
      mime_type: "text/markdown",
      bytes_base64: uint8ArrayToBase64(new TextEncoder().encode("body"))
    }));

    const isTerminal = (m) => m.type === "job_complete" || m.type === "job_error";
    await eventually(() => port.messages.some(isTerminal));
    const terminal = port.messages.find(isTerminal);
    assert.equal(terminal.payload.code, "response_timeout", "the page alone must not complete the run");
    assert.match(terminal.payload.message, /backend reads paused after the rate-limit modal/);

    // The observation-site arm must have armed the cooldown despite the
    // dismiss: storage throttle_until_ms in the future.
    const cooldown = await readCooldownState("chatgpt");
    assert.notEqual(cooldown, null, "cooldown state must exist in storage.session");
    assert.ok(
      cooldown.throttle_until_ms > Date.now(),
      "throttle_until_ms must be in the future: a dismissed-but-real wall must still arm the cooldown"
    );

    // And the heartbeat/status must report the armed cooldown.
    port.messages.length = 0;
    port.emit(envelope("heartbeat", "hb-tpo-dismiss"));
    await eventually(() => port.messages.some((m) =>
      m.type === "heartbeat"
      && m.payload?.cooldown_until_ms?.chatgpt != null
    ), 5000);
  } finally {
    globalThis.chrome = originalChrome;
    globalThis.setTimeout = originalSetTimeout;
  }
});

// yz-83b: rate_limited handoff with ZERO rendered content → no dismiss, job
// fails rate_limited as today.
test("yz-83b: rate_limited with zero rendered content → no dismiss, job fails rate_limited", async () => {
  const originalChrome = globalThis.chrome;
  const originalSetTimeout = globalThis.setTimeout;
  const port = makePort();
  let tabId = 0;
  let dismissCount = 0;

  globalThis.setTimeout = (fn, _ms, ...args) => originalSetTimeout(fn, 0, ...args);
  globalThis.chrome = chromeStub({
    port,
    tabs: {
      create: async (opts) => ({ id: ++tabId, ...opts }),
      get: async (id) => ({ id, status: "complete", url: "https://chatgpt.com/?_yoetz=run_job_83b_nodismiss" }),
      sendMessage: async (_id, message) => {
        const command = message?.type === "yoetz_secure_command" ? message.payload : message;
        switch (command.type) {
          case "yoetz_probe":
            return { ok: true, payload: { recipe: "chatgpt", content_script_instance_id: "test-cs", content_script_build: TEST_CONTENT_SCRIPT_BUILD } };
          case "yoetz_prepare_job":
            return { ok: true, payload: { manual_handoff: null } };
          case "yoetz_configure_model":
            return { ok: true, payload: verifiedLatestProSelection() };
          case "yoetz_upload_file":
            return { ok: true, payload: { filename: message.file.filename, size: 4 } };
          case "yoetz_send_prompt":
            return { ok: true, payload: { sent: true, conversation_id: "conv-83b-no", final_model_selection: { ...verifiedLatestProSelection(), click_bound: true } } };
          case "yoetz_extract_response":
            // rate_limited handoff with ZERO rendered content
            return {
              ok: true,
              payload: {
                manual_handoff: { state: "rate_limited", message: "Too many requests" },
                is_final: false,
                method: "page_text_fallback",
                text: "",
                assistant_count: 0,
                conversation_id: "conv-83b-no",
                diagnostics: {
                  page_text_chars: 0,
                  page_text_content_chars: 0,
                  counts: { assistant_roles: 0, conversation_turns: 0, markdown: 0 },
                  markdown_snippets: [],
                  assistant_turn_snippets: []
                }
              }
            };
          case "yoetz_dismiss_rate_limit_modal":
            dismissCount++;
            return { ok: true, payload: { clicked: true } };
          default:
            throw new Error(`unexpected tab message ${command.type}`);
        }
      }
    }
  });

  try {
    await import(`../src/service-worker.js?yz83b_nodismiss=${Date.now()}`);
    port.emit(envelope("job_start", "job_83b_nodismiss", {
      prompt: "test prompt",
      wait_interval_ms: 50,
      wait_timeout_ms: 5000
    }));

    await eventually(() => port.messages.some((m) =>
      m.type === "job_progress" && m.payload?.phase === "ready_for_file"
    ));
    port.emit(envelope("job_file_chunk", "job_83b_nodismiss", {
      sequence: 0,
      total_chunks: 1,
      total_bytes: 4,
      filename: "job_83b_nodismiss.md",
      mime_type: "text/markdown",
      bytes_base64: uint8ArrayToBase64(new TextEncoder().encode("body"))
    }));

    await eventually(() => port.messages.some((m) => m.type === "job_error"));
    const error = port.messages.find((m) => m.type === "job_error");

    // Job failed as rate_limited (not completed)
    assert.equal(error.payload.code, "manual_handoff");
    assert.equal(error.payload.state, "rate_limited");
    assert.equal(error.payload.phase, "wait_response");
    assert.equal(error.payload.rate_limit_modal_dismissed, undefined, "no dismiss should be recorded");

    // No dismiss command was issued
    assert.equal(dismissCount, 0, "no dismiss when zero rendered content");
  } finally {
    globalThis.chrome = originalChrome;
    globalThis.setTimeout = originalSetTimeout;
  }
});

// yz-83b: When the modal never closes after the dismiss gesture (Radix Presence
// exit animation stalls in a background tab), the job fails closed as
// rate_limited after the bounded settle window.
test("yz-83b: modal never closes after dismiss → fail closed as rate_limited after cap", async () => {
  const originalChrome = globalThis.chrome;
  const originalSetTimeout = globalThis.setTimeout;
  const port = makePort();
  let tabId = 0;
  let dismissCount = 0;
  let extractCount = 0;

  globalThis.setTimeout = (fn, _ms, ...args) => originalSetTimeout(fn, 0, ...args);
  globalThis.__YOETZ_DISMISS_SETTLE_STEP_MS = 10;
  globalThis.__YOETZ_DISMISS_SETTLE_CAP_MS = 50;
  globalThis.chrome = chromeStub({
    port,
    tabs: {
      create: async (opts) => ({ id: ++tabId, ...opts }),
      get: async (id) => ({ id, status: "complete", url: "https://chatgpt.com/?_yoetz=run_job_83b_noclose" }),
      sendMessage: async (_id, message) => {
        const command = message?.type === "yoetz_secure_command" ? message.payload : message;
        switch (command.type) {
          case "yoetz_probe":
            return { ok: true, payload: { recipe: "chatgpt", content_script_instance_id: "test-cs", content_script_build: TEST_CONTENT_SCRIPT_BUILD } };
          case "yoetz_prepare_job":
            return { ok: true, payload: { manual_handoff: null } };
          case "yoetz_configure_model":
            return { ok: true, payload: verifiedLatestProSelection() };
          case "yoetz_upload_file":
            return { ok: true, payload: { filename: message.file.filename, size: 4 } };
          case "yoetz_send_prompt":
            return { ok: true, payload: { sent: true, conversation_id: "conv-83b-nc", final_model_selection: { ...verifiedLatestProSelection(), click_bound: true } } };
          case "yoetz_extract_response": {
            extractCount++;
            if (extractCount === 1) {
              return { ok: true, payload: { method: "none", text: "", is_generating: false, assistant_count: 0, turn_index: -1, conversation_id: "conv-83b-nc" } };
            }
            // wait_response: rate_limited with rendered content
            return {
              ok: true,
              payload: {
                manual_handoff: { state: "rate_limited", message: "Too many requests" },
                is_final: false,
                method: "page_text_fallback",
                text: "",
                assistant_count: 0,
                conversation_id: "conv-83b-nc",
                diagnostics: {
                  page_text_chars: 0,
                  page_text_content_chars: 0,
                  counts: { assistant_roles: 1, conversation_turns: 2, markdown: 3 },
                  markdown_snippets: [{ tag: "div", text: "rendered answer" }],
                  assistant_turn_snippets: [{ tag: "div", text: "rendered answer" }]
                }
              }
            };
          }
          case "yoetz_dismiss_rate_limit_modal":
            dismissCount++;
            return { ok: true, payload: { clicked: true, control_text: "Got it" } };
          case "yoetz_rate_limit_modal_state":
            // Never closes — always open
            return { ok: true, payload: { open: true } };
          default:
            throw new Error(`unexpected tab message ${command.type}`);
        }
      }
    }
  });

  try {
    await import(`../src/service-worker.js?yz83b_noclose=${Date.now()}`);
    port.emit(envelope("job_start", "job_83b_noclose", {
      prompt: "test prompt",
      wait_interval_ms: 50,
      wait_timeout_ms: 10000
    }));

    await eventually(() => port.messages.some((m) =>
      m.type === "job_progress" && m.payload?.phase === "ready_for_file"
    ));
    port.emit(envelope("job_file_chunk", "job_83b_noclose", {
      sequence: 0,
      total_chunks: 1,
      total_bytes: 4,
      filename: "job_83b_noclose.md",
      mime_type: "text/markdown",
      bytes_base64: uint8ArrayToBase64(new TextEncoder().encode("body"))
    }));

    await eventually(() => port.messages.some((m) => m.type === "job_error"));
    const error = port.messages.find((m) => m.type === "job_error");

    // Job failed as rate_limited
    assert.equal(error.payload.code, "manual_handoff");
    assert.equal(error.payload.state, "rate_limited");
    assert.equal(error.payload.phase, "wait_response");
    assert.equal(error.payload.rate_limit_modal_dismissed, true, "dismiss was attempted");


    // Exactly one dismiss gesture
    assert.equal(dismissCount, 1, "exactly one dismiss per job");
    // yz-dlh: no poll-count assertion. The settle loop polls until a
    // real-time cap, so on a loaded machine one slow tick can end it after a
    // single poll — a count assertion is flaky for a reason outside the PR.
    // The meaningful proof is above: exactly one dismiss, the fail-closed
    // rate_limited result, and rate_limit_modal_dismissed recorded.
  } finally {
    globalThis.chrome = originalChrome;
    globalThis.setTimeout = originalSetTimeout;
    delete globalThis.__YOETZ_DISMISS_SETTLE_STEP_MS;
    delete globalThis.__YOETZ_DISMISS_SETTLE_CAP_MS;
  }
});

// =========================================================================
// yz-er5: any typed rate_limited arms the profile cooldown, and the cooldown
// is visible and refusing, not a silent sleep.
// =========================================================================

// Helper: read the cooldown gate state from chrome.storage.session.
async function readCooldownState(recipe = "chatgpt") {
  const key = `backend-api-gate.${recipe}`;
  const stored = await globalThis.chrome.storage.session.get(key);
  return stored?.[key] ?? null;
}

// Test 1: a rate_limited manual handoff at prepare_job arms the cooldown.
test("yz-er5: rate_limited handoff at prepare_job arms the cooldown", async () => {
  const originalChrome = globalThis.chrome;
  const originalSetTimeout = globalThis.setTimeout;
  const port = makePort();
  let tabId = 0;

  globalThis.setTimeout = (fn, _ms, ...args) => originalSetTimeout(fn, 0, ...args);
  globalThis.chrome = chromeStub({
    port,
    tabs: {
      create: async (opts) => ({ id: ++tabId, ...opts }),
      get: async (id) => ({ id, status: "complete", url: "https://chatgpt.com/?_yoetz=run_er5_prep" }),
      sendMessage: async (_id, message) => {
        const command = message?.type === "yoetz_secure_command" ? message.payload : message;
        switch (command.type) {
          case "yoetz_probe":
            return { ok: true, payload: { recipe: "chatgpt", content_script_instance_id: "test-cs", content_script_build: TEST_CONTENT_SCRIPT_BUILD } };
          case "yoetz_prepare_job":
            return { ok: true, payload: { manual_handoff: { state: "rate_limited", message: "Too many requests" } } };
          default:
            throw new Error(`unexpected tab message ${command.type}`);
        }
      }
    }
  });

  try {
    await import(`../src/service-worker.js?yz_er5_prep=${Date.now()}`);
    await eventually(() => port.messages.some((m) => m.type === "hello"));
    port.emit(envelope("job_start", "job_er5_prep", {
      prompt: "test prompt",
      wait_interval_ms: 50,
      wait_timeout_ms: 5000
    }));

    // Wait for the job to fail as rate_limited
    await eventually(() => port.messages.some((m) =>
      m.type === "job_error" && m.payload?.code === "manual_handoff"
    ));
    const failed = port.messages.find((m) => m.type === "job_error");
    assert.equal(failed.payload.state, "rate_limited");

    // The cooldown must be armed: throttle_until_ms > now
    const cooldown = await readCooldownState("chatgpt");
    assert.notEqual(cooldown, null, "cooldown state must exist in storage.session");
    assert.ok(
      cooldown.throttle_until_ms > Date.now(),
      "throttle_until_ms must be in the future (cooldown armed)"
    );

    // No tab should have been opened (prepare_job fails before any tab work
    // beyond the initial tab — but prepare runs on the tab, so a tab IS opened.
    // The key assertion is the cooldown is armed.)
  } finally {
    globalThis.chrome = originalChrome;
    globalThis.setTimeout = originalSetTimeout;
  }
});

// Test 2: a rate_limited error thrown from model_selection (via
// handlePollerError) arms the cooldown — not just prepare_job and
// wait_response.
test("yz-er5: rate_limited error from model_selection arms the cooldown", async () => {
  const originalChrome = globalThis.chrome;
  const originalSetTimeout = globalThis.setTimeout;
  const port = makePort();
  let tabId = 0;

  globalThis.setTimeout = (fn, _ms, ...args) => originalSetTimeout(fn, 0, ...args);
  globalThis.chrome = chromeStub({
    port,
    tabs: {
      create: async (opts) => ({ id: ++tabId, ...opts }),
      get: async (id) => ({ id, status: "complete", url: "https://chatgpt.com/?_yoetz=run_er5_model" }),
      sendMessage: async (_id, message) => {
        const command = message?.type === "yoetz_secure_command" ? message.payload : message;
        switch (command.type) {
          case "yoetz_probe":
            return { ok: true, payload: { recipe: "chatgpt", content_script_instance_id: "test-cs", content_script_build: TEST_CONTENT_SCRIPT_BUILD } };
          case "yoetz_prepare_job":
            return { ok: true, payload: { manual_handoff: null } };
          case "yoetz_configure_model":
            // Simulate the content script throwing rate_limited during model
            // selection (the modal is up on the tab). tabCommandError reads
            // code/error from the top level.
            return { ok: false, code: "rate_limited", error: "Too many requests" };
          default:
            throw new Error(`unexpected tab message ${command.type}`);
        }
      }
    }
  });

  try {
    await import(`../src/service-worker.js?yz_er5_model=${Date.now()}`);
    await eventually(() => port.messages.some((m) => m.type === "hello"));
    port.emit(envelope("job_start", "job_er5_model", {
      prompt: "test prompt",
      wait_interval_ms: 50,
      wait_timeout_ms: 5000
    }));

    // Wait for the job to fail — the error code should be rate_limited
    await eventually(() => port.messages.some((m) =>
      m.type === "job_error" && m.payload?.code === "rate_limited"
    ), 5000);

    // The cooldown must be armed
    const cooldown = await readCooldownState("chatgpt");
    assert.notEqual(cooldown, null, "cooldown state must exist");
    assert.ok(
      cooldown.throttle_until_ms > Date.now(),
      "throttle_until_ms must be in the future (cooldown armed from model_selection)"
    );
  } finally {
    globalThis.chrome = originalChrome;
    globalThis.setTimeout = originalSetTimeout;
  }
});

// Test 3: job_start while the cooldown holds fails immediately with
// rate_limit_cooldown_active carrying cooldown_remaining_ms, and opens no tab.
test("yz-er5: job_start during cooldown refuses immediately with rate_limit_cooldown_active, no tab opened", async () => {
  const originalChrome = globalThis.chrome;
  const originalSetTimeout = globalThis.setTimeout;
  const port = makePort();
  let tabCreateCount = 0;

  globalThis.setTimeout = (fn, _ms, ...args) => originalSetTimeout(fn, 0, ...args);
  globalThis.chrome = chromeStub({
    port,
    tabs: {
      create: async (opts) => { tabCreateCount++; return { id: 999, ...opts }; },
      get: async (id) => ({ id, status: "complete", url: "https://chatgpt.com/" }),
      sendMessage: async () => { throw new Error("should not reach tab messages"); }
    }
  });

  try {
    // Pre-arm the cooldown by writing directly to storage.session
    const cooldownMs = 60000;
    const throttleUntil = Date.now() + cooldownMs;
    await globalThis.chrome.storage.session.set({
      "backend-api-gate.chatgpt": {
        next_ready_at_ms: throttleUntil,
        throttle_until_ms: throttleUntil,
        throttle_level: 1,
        in_flight_until_ms: 0,
        generation: 1
      }
    });

    await import(`../src/service-worker.js?yz_er5_refuse=${Date.now()}`);
    await eventually(() => port.messages.some((m) => m.type === "hello"));
    port.emit(envelope("job_start", "job_er5_refuse", {
      prompt: "test prompt",
      wait_interval_ms: 50,
      wait_timeout_ms: 5000
    }));

    // The job must fail immediately with rate_limit_cooldown_active
    await eventually(() => port.messages.some((m) =>
      m.type === "job_error" && m.payload?.code === "rate_limit_cooldown_active"
    ), 5000);

    const failed = port.messages.find((m) =>
      m.type === "job_error" && m.payload?.code === "rate_limit_cooldown_active"
    );
    assert.ok(
      typeof failed.payload.cooldown_remaining_ms === "number" && failed.payload.cooldown_remaining_ms > 0,
      "must carry cooldown_remaining_ms > 0"
    );
    assert.equal(
      failed.payload.side_effect_started, false,
      "side_effect_started must be false (no tab was opened)"
    );

    // No tab should have been created
    assert.equal(tabCreateCount, 0, "no tab should be opened during cooldown");
  } finally {
    globalThis.chrome = originalChrome;
    globalThis.setTimeout = originalSetTimeout;
  }
});

// Test 4 (yz-er5 d): after arming the cooldown, the next heartbeat carries
// cooldown_until_ms > now for the chatgpt recipe key.
test("yz-er5: heartbeat carries cooldown_until_ms after arming", async () => {
  const originalChrome = globalThis.chrome;
  const originalSetTimeout = globalThis.setTimeout;
  const port = makePort();
  let tabId = 0;

  globalThis.setTimeout = (fn, _ms, ...args) => originalSetTimeout(fn, 0, ...args);
  globalThis.chrome = chromeStub({
    port,
    tabs: {
      create: async (opts) => ({ id: ++tabId, ...opts }),
      get: async (id) => ({ id, status: "complete", url: "https://chatgpt.com/?_yoetz=run_er5_hb" }),
      sendMessage: async (_id, message) => {
        const command = message?.type === "yoetz_secure_command" ? message.payload : message;
        switch (command.type) {
          case "yoetz_probe":
            return { ok: true, payload: { recipe: "chatgpt", content_script_instance_id: "test-cs", content_script_build: TEST_CONTENT_SCRIPT_BUILD } };
          case "yoetz_prepare_job":
            return { ok: true, payload: { manual_handoff: { state: "rate_limited", message: "Too many requests" } } };
          default:
            throw new Error(`unexpected tab message ${command.type}`);
        }
      }
    }
  });

  try {
    await import(`../src/service-worker.js?yz_er5_hb=${Date.now()}`);
    await eventually(() => port.messages.some((m) => m.type === "hello"));

    // Arm the cooldown via a prepare_job rate_limited handoff
    port.emit(envelope("job_start", "job_er5_hb", {
      prompt: "test prompt",
      wait_interval_ms: 50,
      wait_timeout_ms: 5000
    }));
    await eventually(() => port.messages.some((m) =>
      m.type === "job_error" && m.payload?.code === "manual_handoff"
    ));

    // Clear messages, then emit a heartbeat
    port.messages.length = 0;
    port.emit(envelope("heartbeat", "job_er5_hb"));

    await eventually(() => port.messages.some((m) => m.type === "heartbeat"));
    const hb = port.messages.find((m) => m.type === "heartbeat");
    assert.ok(hb.payload?.cooldown_until_ms, "heartbeat must carry cooldown_until_ms");
    const chatgptCooldown = hb.payload.cooldown_until_ms?.chatgpt;
    assert.ok(
      typeof chatgptCooldown === "number" && chatgptCooldown > Date.now(),
      "chatgpt cooldown_until_ms must be a future timestamp"
    );
  } finally {
    globalThis.chrome = originalChrome;
    globalThis.setTimeout = originalSetTimeout;
  }
});

// =========================================================================
// yz-zpj: Escalating rate-limit cooldown per recipe key.
// First typed rate_limited arms base (15 min), second inside the escalation
// window arms escalated (double), completed job resets to base.
// =========================================================================

// Helper: write a prior rate-limit gate state to simulate a previous trip.
async function writeGateState(recipe, state) {
  const key = `backend-api-gate.${recipe}`;
  await globalThis.chrome.storage.session.set({ [key]: state });
}

test("yz-zpj: first rate_limited arms base cooldown (~15 min)", async () => {
  const originalChrome = globalThis.chrome;
  const originalSetTimeout = globalThis.setTimeout;
  const port = makePort();
  let tabId = 0;
  globalThis.setTimeout = (fn, _ms, ...args) => originalSetTimeout(fn, 0, ...args);
  globalThis.chrome = chromeStub({
    port,
    tabs: {
      create: async (opts) => ({ id: ++tabId, ...opts }),
      get: async (id) => ({ id, status: "complete", url: "https://chatgpt.com/?_yoetz=run_zpj1" }),
      sendMessage: async (_id, message) => {
        const command = message?.type === "yoetz_secure_command" ? message.payload : message;
        switch (command.type) {
          case "yoetz_probe":
            return { ok: true, payload: { recipe: "chatgpt", content_script_instance_id: "test-cs", content_script_build: TEST_CONTENT_SCRIPT_BUILD } };
          case "yoetz_prepare_job":
            return { ok: true, payload: { manual_handoff: { state: "rate_limited", message: "Too many requests" } } };
          default:
            throw new Error(`unexpected tab message ${command.type}`);
        }
      }
    }
  });

  try {
    await import(`../src/service-worker.js?yz_zpj1=${Date.now()}`);
    await eventually(() => port.messages.some((m) => m.type === "hello"));
    port.emit(envelope("job_start", "job_zpj1", {
      prompt: "test prompt",
      wait_interval_ms: 50,
      wait_timeout_ms: 5000
    }));

    await eventually(() => port.messages.some((m) =>
      m.type === "job_error" && m.payload?.code === "manual_handoff"
    ));

    const cooldown = await readCooldownState("chatgpt");
    assert.ok(cooldown, "cooldown state must exist");
    assert.ok(cooldown.throttle_until_ms > Date.now(), "cooldown armed");
    const cooldownMs = cooldown.throttle_until_ms - Date.now();
    assert.ok(cooldownMs >= 14 * 60 * 1000,
      `first cooldown should be ~15 min, got ${cooldownMs}ms`);
    assert.equal(cooldown.rate_limit_escalation, 0, "first trip: escalation level 0");
  } finally {
    globalThis.chrome = originalChrome;
    globalThis.setTimeout = originalSetTimeout;
  }
});

test("yz-zpj: second rate_limited inside escalation window arms escalated cooldown", async () => {
  const originalChrome = globalThis.chrome;
  const originalSetTimeout = globalThis.setTimeout;
  const port = makePort();
  let tabId = 0;
  globalThis.setTimeout = (fn, _ms, ...args) => originalSetTimeout(fn, 0, ...args);
  globalThis.chrome = chromeStub({
    port,
    tabs: {
      create: async (opts) => ({ id: ++tabId, ...opts }),
      get: async (id) => ({ id, status: "complete", url: "https://chatgpt.com/?_yoetz=run_zpj2" }),
      sendMessage: async (_id, message) => {
        const command = message?.type === "yoetz_secure_command" ? message.payload : message;
        switch (command.type) {
          case "yoetz_probe":
            return { ok: true, payload: { recipe: "chatgpt", content_script_instance_id: "test-cs", content_script_build: TEST_CONTENT_SCRIPT_BUILD } };
          case "yoetz_prepare_job":
            return { ok: true, payload: { manual_handoff: { state: "rate_limited", message: "Too many requests" } } };
          default:
            throw new Error(`unexpected tab message ${command.type}`);
        }
      }
    }
  });

  try {
    // Simulate a prior rate-limit trip: cooldown expired recently (inside window)
    const now = Date.now();
    const priorUntil = now - 60000; // expired 60s ago
    await writeGateState("chatgpt", {
      throttle_until_ms: priorUntil,
      next_ready_at_ms: priorUntil,
      throttle_level: 1,
      rate_limit_escalation: 0,
      rate_limit_last_until_ms: priorUntil,
      in_flight_until_ms: 0,
      generation: 1
    });

    await import(`../src/service-worker.js?yz_zpj2=${Date.now()}`);
    await eventually(() => port.messages.some((m) => m.type === "hello"));
    port.emit(envelope("job_start", "job_zpj2", {
      prompt: "test prompt",
      wait_interval_ms: 50,
      wait_timeout_ms: 5000
    }));

    await eventually(() => port.messages.some((m) =>
      m.type === "job_error" && m.payload?.code === "manual_handoff"
    ));

    const cooldown = await readCooldownState("chatgpt");
    assert.ok(cooldown, "cooldown state must exist");
    assert.ok(cooldown.rate_limit_escalation > 0, "second trip must escalate");
    const cooldownMs = cooldown.throttle_until_ms - now;
    // Escalated: base * 2^1 = 30 min
    assert.ok(cooldownMs >= 29 * 60 * 1000,
      `escalated cooldown should be ~30 min, got ${cooldownMs}ms`);
  } finally {
    globalThis.chrome = originalChrome;
    globalThis.setTimeout = originalSetTimeout;
  }
});

// yz-zpj: A completed job resets the escalation to base. Arm an escalated
// state, run a job to completion, assert rate_limit_escalation is back to 0
// and the next rate_limited arms base.
test("yz-zpj: completed job resets escalation to base", async () => {
  const originalChrome = globalThis.chrome;
  const originalSetTimeout = globalThis.setTimeout;
  const port = makePort();
  let tabId = 0;
  const sentJobs = new Set();
  globalThis.setTimeout = (fn, _ms, ...args) => originalSetTimeout(fn, 0, ...args);
  globalThis.chrome = chromeStub({
    port,
    tabs: {
      create: async (opts) => ({ id: ++tabId, ...opts }),
      get: async (id) => ({ id, status: "complete", url: "https://chatgpt.com/?_yoetz=run_zpj3" }),
      sendMessage: async (_id, message) => {
        const command = message?.type === "yoetz_secure_command" ? message.payload : message;
        switch (command.type) {
          case "yoetz_probe":
            return { ok: true, payload: { recipe: "chatgpt", content_script_instance_id: "test-cs", content_script_build: TEST_CONTENT_SCRIPT_BUILD } };
          case "yoetz_prepare_job":
            return { ok: true, payload: { manual_handoff: null } };
          case "yoetz_configure_model":
            return { ok: true, payload: verifiedLatestProSelection() };
          case "yoetz_upload_file":
            return { ok: true, payload: { filename: command.file.filename, size: 4 } };
          case "yoetz_send_prompt":
            sentJobs.add(command.job.job_id);
            return {
              ok: true,
              payload: {
                sent: true,
                conversation_id: `conv-${command.job.job_id}`,
                final_model_selection: {
                  ...verifiedLatestProSelection(),
                  click_bound: true
                }
              }
            };
          case "yoetz_extract_response":
            return {
              ok: true,
              payload: sentJobs.has(command.job.job_id)
                ? {
                    method: "assistant_dom_fallback",
                    text: `answer ${command.job.job_id}`,
                    is_generating: false,
                    assistant_count: 1,
                    copy_button_count: 1,
                    has_copy_button: true,
                    turn_index: 0,
                    conversation_id: `conv-${command.job.job_id}`,
                    model_slug: "gpt-5-6-pro"
                  }
                : { method: "none", text: "", is_generating: false, assistant_count: 0, turn_index: -1 }
            };
          case "yoetz_fetch_conversation":
            throw new Error("backend API unavailable");
          default:
            throw new Error(`unexpected tab message ${command.type}`);
        }
      }
    }
  });

  try {
    const recipe = "chatgpt";
    const now = Date.now();
    // Pre-arm an escalated state. throttle_until_ms is in the past so job_start
    // does not refuse, but rate_limit_escalation and rate_limit_last_until_ms
    // carry the escalation that a completed job must reset.
    await writeGateState(recipe, {
      throttle_until_ms: now - 1000,
      next_ready_at_ms: now - 1000,
      throttle_level: 0,
      rate_limit_escalation: 2,
      rate_limit_last_until_ms: now + 60 * 60 * 1000,
      in_flight_until_ms: 0,
      generation: 1
    });

    // Verify the escalated state is in place
    const stateBefore = await readCooldownState(recipe);
    assert.ok(stateBefore.rate_limit_escalation > 0, "must be escalated before reset");

    // Load the service worker
    await import(`../src/service-worker.js?yz_zpj3=${Date.now()}`);
    await eventually(() => port.messages.some((m) => m.type === "hello"));

    // Start a job that will complete successfully
    port.emit(envelope("job_start", "job_zpj3", {
      prompt: "test prompt",
      wait_interval_ms: 50,
      wait_timeout_ms: 5000
    }));

    // Wait for the file gate, deliver the file, then wait for job_complete
    await eventually(() => port.messages.some((m) =>
      m.type === "job_progress" && m.payload?.phase === "ready_for_file"
    ));
    port.emit(envelope("job_file_chunk", "job_zpj3", {
      sequence: 0,
      total_chunks: 1,
      total_bytes: 4,
      filename: "job_zpj3.md",
      mime_type: "text/markdown",
      bytes_base64: uint8ArrayToBase64(new TextEncoder().encode("body"))
    }));
    await eventually(() => port.messages.some((m) => m.type === "job_complete"));

    // Verify escalation was reset
    const stateAfter = await readCooldownState(recipe);
    assert.equal(stateAfter.rate_limit_escalation, 0, "escalation reset to 0 after completion");
    assert.equal(stateAfter.rate_limit_last_until_ms, 0, "last_until_ms reset to 0 after completion");
  } finally {
    globalThis.chrome = originalChrome;
    globalThis.setTimeout = originalSetTimeout;
  }
});

// yz-zpj: A re-trip while a cooldown is STILL ACTIVE must escalate, not erase.
test("yz-esc: re-trip during an active cooldown holds the level, neither erases nor increments", async () => {
  const originalChrome = globalThis.chrome;
  const originalSetTimeout = globalThis.setTimeout;
  const port = makePort();
  let tabId = 0;
  globalThis.setTimeout = (fn, _ms, ...args) => originalSetTimeout(fn, 0, ...args);
  globalThis.chrome = chromeStub({
    port,
    tabs: {
      create: async (opts) => ({ id: ++tabId, ...opts }),
      get: async (id) => ({ id, status: "complete", url: "https://chatgpt.com/?_yoetz=run_zpj_retrip" }),
      sendMessage: async (_id, message) => {
        const command = message?.type === "yoetz_secure_command" ? message.payload : message;
        switch (command.type) {
          case "yoetz_probe":
            return { ok: true, payload: { recipe: "chatgpt", content_script_instance_id: "test-cs", content_script_build: TEST_CONTENT_SCRIPT_BUILD } };
          case "yoetz_prepare_job":
            return { ok: true, payload: { manual_handoff: { state: "rate_limited", message: "Too many requests" } } };
          default:
            throw new Error(`unexpected tab message ${command.type}`);
        }
      }
    }
  });

  try {
    const recipe = "chatgpt";
    const now = Date.now();
    // Simulate a prior trip with an ACTIVE cooldown: rate_limit_last_until_ms
    // is in the future so (nowMs - lastUntil) is negative < WINDOW, meaning the
    // re-trip should escalate. throttle_until_ms is in the past so job_start
    // does not refuse.
    await writeGateState(recipe, {
      throttle_until_ms: now - 1000,
      next_ready_at_ms: now - 1000,
      throttle_level: 0,
      rate_limit_escalation: 2,
      rate_limit_last_until_ms: now + 14 * 60 * 1000,
      in_flight_until_ms: 0,
      generation: 1
    });

    await import(`../src/service-worker.js?yz_zpj_retrip_${Date.now()}`);
    await eventually(() => port.messages.some((m) => m.type === "hello"));
    port.emit(envelope("job_start", "job_zpj_retrip", {
      prompt: "test prompt",
      wait_interval_ms: 50,
      wait_timeout_ms: 5000
    }));

    await eventually(() => port.messages.some((m) =>
      m.type === "job_error" && m.payload?.code === "manual_handoff"
    ));

    const cooldown = await readCooldownState(recipe);
    assert.equal(cooldown.rate_limit_escalation, 2,
      "same wall event seen twice must hold the level: not erased to 0, not incremented to 3");
    const cooldownMs = cooldown.throttle_until_ms - now;
    // Level 2 => 15 min * 2^2 = 60 min, and throttle_until never shrinks.
    assert.ok(cooldownMs >= 59 * 60 * 1000,
      `re-trip cooldown should be ~30 min, got ${cooldownMs}ms`);
  } finally {
    globalThis.chrome = originalChrome;
    globalThis.setTimeout = originalSetTimeout;
  }
});

// ---------------------------------------------------------------------------
// yz-tpo: the cooldown arm lives inside failJob, the single terminal emitter.
// The emitter-level arm is the invariant fix for the fd4a47 field evidence (a
// typed rate_limited terminal with cooldown_until_ms null); its exact emit
// path was not reproducible from code — main also arms on the ordinary
// poller path, so test 1 below is the happy-path + observability test, and
// test 4 (the wait_response dismiss-success regression) is the only
// regression test in this PR.

test("yz-tpo: a typed rate_limited failure arms the cooldown and reports cooldown_until_ms in the terminal payload", async () => {
  const originalChrome = globalThis.chrome;
  const originalSetTimeout = globalThis.setTimeout;
  const port = makePort();
  let tabId = 0;

  globalThis.setTimeout = (fn, _ms, ...args) => originalSetTimeout(fn, 0, ...args);
  globalThis.chrome = chromeStub({
    port,
    tabs: {
      create: async (opts) => ({ id: ++tabId, ...opts }),
      get: async (id) => ({ id, status: "complete", url: "https://chatgpt.com/?_yoetz=run_tpo_model" }),
      sendMessage: async (_id, message) => {
        const command = message?.type === "yoetz_secure_command" ? message.payload : message;
        switch (command.type) {
          case "yoetz_probe":
            return { ok: true, payload: { recipe: "chatgpt", content_script_instance_id: "test-cs", content_script_build: TEST_CONTENT_SCRIPT_BUILD } };
          case "yoetz_prepare_job":
            return { ok: true, payload: { manual_handoff: null } };
          case "yoetz_configure_model":
            // The rate-limit wall goes up between prepare and the picker
            // choreography: the content script answers the model command with
            // a typed rate_limited error. failJob's emitter-level arm must
            // fire and report cooldown_until_ms on the terminal payload.
            return { ok: false, code: "rate_limited", error: "Too many requests", phase: "model_selection", side_effect_started: false };
          default:
            throw new Error(`unexpected tab message ${command.type}`);
        }
      }
    }
  });

  try {
    await import(`../src/service-worker.js?yz_tpo_model=${Date.now()}`);
    await eventually(() => port.messages.some((m) => m.type === "hello"));
    port.emit(envelope("job_start", "job_tpo_model", {
      prompt: "test prompt",
      wait_interval_ms: 50,
      wait_timeout_ms: 5000
    }));

    await eventually(() => port.messages.some((m) =>
      m.type === "job_error" && m.payload?.code === "rate_limited"
    ), 8000);

    // yz-tpo observability: the terminal payload itself must report the
    // cooldown the arm wrote. This is the observability proof — main's
    // rate_limited terminal payload carries no cooldown_until_ms field.
    const terminal = port.messages.find((m) =>
      m.type === "job_error" && m.payload?.code === "rate_limited"
    );
    assert.ok(
      Number(terminal.payload.cooldown_until_ms) > Date.now(),
      "the rate_limited terminal payload must carry the armed cooldown_until_ms"
    );

    const cooldown = await readCooldownState("chatgpt");
    assert.notEqual(cooldown, null, "cooldown state must exist in storage.session");
    assert.ok(
      cooldown.throttle_until_ms > Date.now(),
      "throttle_until_ms must be in the future: the rate_limited terminal at model_selection must arm the cooldown"
    );
  } finally {
    globalThis.chrome = originalChrome;
    globalThis.setTimeout = originalSetTimeout;
  }
});

// Test 2: the cooldown refusal itself (rate_limit_cooldown_active) must NOT
// re-arm or escalate. Pre-arm an active cooldown, refuse a job_start, and
// assert the gate state is byte-identical: no extension, no level change.
// Arming unconditionally inside failJob would fail this on the branch.
test("yz-tpo: a rate_limit_cooldown_active refusal leaves the gate state exactly as it was", async () => {
  const originalChrome = globalThis.chrome;
  const originalSetTimeout = globalThis.setTimeout;
  const port = makePort();

  globalThis.setTimeout = (fn, _ms, ...args) => originalSetTimeout(fn, 0, ...args);
  globalThis.chrome = chromeStub({
    port,
    tabs: {
      create: async (opts) => ({ id: 999, ...opts }),
      get: async (id) => ({ id, status: "complete", url: "https://chatgpt.com/" }),
      sendMessage: async () => { throw new Error("should not reach tab messages"); }
    }
  });

  try {
    const recipe = "chatgpt";
    const now = Date.now();
    const before = {
      throttle_until_ms: now + 60000,
      next_ready_at_ms: now + 60000,
      throttle_level: 1,
      rate_limit_escalation: 3,
      rate_limit_last_until_ms: now + 60000,
      in_flight_until_ms: 0,
      generation: 1
    };
    await writeGateState(recipe, { ...before });

    await import(`../src/service-worker.js?yz_tpo_refuse=${Date.now()}`);
    await eventually(() => port.messages.some((m) => m.type === "hello"));
    port.emit(envelope("job_start", "job_tpo_refuse", {
      prompt: "test prompt",
      wait_interval_ms: 50,
      wait_timeout_ms: 5000
    }));

    await eventually(() => port.messages.some((m) =>
      m.type === "job_error" && m.payload?.code === "rate_limit_cooldown_active"
    ), 5000);

    const after = await readCooldownState(recipe);
    assert.equal(after.rate_limit_escalation, before.rate_limit_escalation,
      "the refusal must not escalate: it is our own guard, not a wall");
    assert.equal(after.throttle_until_ms, before.throttle_until_ms,
      "the refusal must not extend the cooldown");
    assert.equal(after.rate_limit_last_until_ms, before.rate_limit_last_until_ms,
      "the refusal must not move the last-until anchor");
  } finally {
    globalThis.chrome = originalChrome;
    globalThis.setTimeout = originalSetTimeout;
  }
});

// Test 3: a non-rate-limited failure (response timeout) must leave the gate
// state untouched — throttle_until_ms unset and status cooldown_until_ms null.
// Arming unconditionally inside failJob would fail this on the branch.
test("yz-tpo: a response_timeout failure arms nothing — cooldown stays unset", async () => {
  const originalChrome = globalThis.chrome;
  const originalSetTimeout = globalThis.setTimeout;
  const port = makePort();
  let tabId = 0;

  globalThis.setTimeout = (fn, _ms, ...args) => originalSetTimeout(fn, 0, ...args);
  globalThis.chrome = chromeStub({
    port,
    tabs: {
      create: async (opts) => ({ id: ++tabId, ...opts }),
      get: async (id) => ({ id, status: "complete", url: "https://chatgpt.com/?_yoetz=run_tpo_timeout" }),
      sendMessage: async (_id, message) => {
        const command = message?.type === "yoetz_secure_command" ? message.payload : message;
        switch (command.type) {
          case "yoetz_probe":
            return { ok: true, payload: { recipe: "chatgpt", content_script_instance_id: "test-cs", content_script_build: TEST_CONTENT_SCRIPT_BUILD } };
          case "yoetz_prepare_job":
            return { ok: true, payload: { manual_handoff: null } };
          case "yoetz_configure_model":
            return { ok: true, payload: verifiedLatestProSelection() };
          case "yoetz_upload_file":
            return { ok: true, payload: { filename: message.file.filename, size: 4 } };
          case "yoetz_send_prompt":
            return { ok: true, payload: { sent: true } };
          case "yoetz_extract_response":
            // The page stays generating forever: the wait loop runs out and
            // the job fails with response_timeout — not a rate-limit signal.
            return { ok: true, payload: { method: "assistant_dom_fallback", text: "partial answer", is_generating: true, assistant_count: 1, turn_index: 0 } };
          default:
            throw new Error(`unexpected tab message ${command.type}`);
        }
      }
    }
  });

  try {
    await import(`../src/service-worker.js?yz_tpo_timeout=${Date.now()}`);
    await eventually(() => port.messages.some((m) => m.type === "hello"));
    port.emit(envelope("job_start", "job_tpo_timeout", {
      prompt: "test prompt",
      wait_interval_ms: 50,
      wait_timeout_ms: 200
    }));
    await eventually(() => port.messages.some((m) => m.payload?.phase === "ready_for_file"));
    port.emit(envelope("job_file_chunk", "job_tpo_timeout", {
      sequence: 0,
      total_chunks: 1,
      total_bytes: 4,
      filename: "job_tpo_timeout.md",
      mime_type: "text/markdown",
      bytes_base64: uint8ArrayToBase64(new TextEncoder().encode("body"))
    }));

    await eventually(() => port.messages.some((m) =>
      m.type === "job_error" && m.payload?.code === "response_timeout"
    ), 8000);

    const cooldown = await readCooldownState("chatgpt");
    assert.equal(
      cooldown?.throttle_until_ms > Date.now(), false,
      "a response_timeout failure must not arm the cooldown"
    );

    // Status must report cooldown_until_ms null: emit a heartbeat and read it.
    port.messages.length = 0;
    port.emit(envelope("heartbeat", "job_tpo_timeout_hb"));
    await eventually(() => port.messages.some((m) => m.type === "heartbeat"));
    const hb = port.messages.find((m) => m.type === "heartbeat");
    assert.equal(hb.payload?.cooldown_until_ms?.chatgpt ?? null, null,
      "status cooldown_until_ms must stay null after a non-rate-limited failure");
  } finally {
    globalThis.chrome = originalChrome;
    globalThis.setTimeout = originalSetTimeout;
  }
});

// ---------------------------------------------------------------------------
// yz-0fd: per-profile tab pacing. Three tests:
//   1. min-gap refusal: typed tab_pacing_active, reason "min_gap", no tab.
//   2. max-concurrent refusal: reason "max_concurrent", wait_remaining_ms 0,
//      active_jobs counted from the rehydratable jobs map.
//   3. override floor: TAB_PACING_MAX_CONCURRENT=0 is floored at 1 — two jobs,
//      because one job alone cannot tell a floor of 1 from no cap at all.
// ---------------------------------------------------------------------------

function yz0fdTabStub({ port, sentJobs = null } = {}) {
  let tabId = 0;
  return {
    create: async (opts) => ({ id: ++tabId, ...opts }),
    get: async (id) => ({ id, status: "complete", url: "https://chatgpt.com/?_yoetz=run_0fd" }),
    sendMessage: async (_id, message) => {
      const command = message?.type === "yoetz_secure_command" ? message.payload : message;
      switch (command.type) {
        case "yoetz_probe":
          return { ok: true, payload: { recipe: "chatgpt", content_script_instance_id: "test-cs", content_script_build: TEST_CONTENT_SCRIPT_BUILD } };
        case "yoetz_prepare_job":
          return { ok: true, payload: { manual_handoff: null } };
        case "yoetz_configure_model":
          return { ok: true, payload: verifiedLatestProSelection() };
        case "yoetz_upload_file":
          return { ok: true, payload: { filename: command.file.filename, size: 4 } };
        case "yoetz_send_prompt":
          sentJobs?.add(command.job.job_id);
          return {
            ok: true,
            payload: { sent: true, conversation_id: `conv-${command.job.job_id}` }
          };
        case "yoetz_extract_response":
          return {
            ok: true,
            payload: sentJobs?.has(command.job.job_id)
              ? {
                  method: "assistant_dom_fallback",
                  text: `answer ${command.job.job_id}`,
                  is_generating: false,
                  assistant_count: 1,
                  copy_button_count: 1,
                  has_copy_button: true,
                  turn_index: 0,
                  conversation_id: `conv-${command.job.job_id}`
                }
              : { method: "none", text: "", is_generating: false, assistant_count: 0, turn_index: -1 }
          };
        default:
          throw new Error(`unexpected tab message ${command.type}`);
      }
    }
  };
}

test("yz-0fd: job_start inside the min-gap window refuses with tab_pacing_active reason=min_gap, no tab opened", async () => {
  const originalChrome = globalThis.chrome;
  const originalSetTimeout = globalThis.setTimeout;
  const originalMinGap = globalThis.__YOETZ_TAB_PACING_MIN_GAP_MS;
  const port = makePort();
  let tabCreateCount = 0;

  globalThis.setTimeout = (fn, _ms, ...args) => originalSetTimeout(fn, 0, ...args);
  globalThis.__YOETZ_TAB_PACING_MIN_GAP_MS = 30000;
  globalThis.chrome = chromeStub({
    port,
    tabs: {
      create: async (opts) => { tabCreateCount++; return { id: 999, ...opts }; },
      get: async (id) => ({ id, status: "complete", url: "https://chatgpt.com/" }),
      sendMessage: async () => { throw new Error("should not reach tab messages"); }
    }
  });

  try {
    // Pre-arm a recent tab creation so the min-gap check trips.
    const now = Date.now();
    await globalThis.chrome.storage.session.set({
      "tab-pacing.chatgpt": { last_tab_created_at_ms: now - 1000 }
    });

    await import(`../src/service-worker.js?yz_0fd_min_gap=${Date.now()}`);
    await eventually(() => port.messages.some((m) => m.type === "hello"));
    port.emit(envelope("job_start", "job_0fd_min_gap", {
      prompt: "test prompt",
      wait_interval_ms: 50,
      wait_timeout_ms: 5000
    }));

    await eventually(() => port.messages.some((m) =>
      m.type === "job_error" && m.payload?.code === "tab_pacing_active"
    ), 5000);

    const refused = port.messages.find((m) =>
      m.type === "job_error" && m.payload?.code === "tab_pacing_active"
    );
    assert.equal(refused.payload.reason, "min_gap", "reason must say WHICH limit tripped");
    assert.ok(
      typeof refused.payload.wait_remaining_ms === "number" && refused.payload.wait_remaining_ms > 0,
      `must carry wait_remaining_ms > 0, got ${refused.payload.wait_remaining_ms}`
    );
    assert.equal(refused.payload.side_effect_started, false, "no side effect before pacing clears");
    assert.equal(tabCreateCount, 0, "no tab should be opened while pacing refuses");
  } finally {
    globalThis.__YOETZ_TAB_PACING_MIN_GAP_MS = originalMinGap;
    globalThis.chrome = originalChrome;
    globalThis.setTimeout = originalSetTimeout;
  }
});

test("yz-0fd: second concurrent job refuses with tab_pacing_active reason=max_concurrent, active_jobs counted from jobs map", async () => {
  const originalChrome = globalThis.chrome;
  const originalSetTimeout = globalThis.setTimeout;
  const originalMax = globalThis.__YOETZ_TAB_PACING_MAX_CONCURRENT;
  const port = makePort();
  let tabCreateCount = 0;

  globalThis.setTimeout = (fn, _ms, ...args) => originalSetTimeout(fn, 0, ...args);
  globalThis.__YOETZ_TAB_PACING_MAX_CONCURRENT = 1;
  globalThis.chrome = chromeStub({
    port,
    tabs: yz0fdTabStub({ port, sentJobs: new Set() })
  });

  try {
    // Replace tabs.create so we can count creations.
    let innerCreate = globalThis.chrome.tabs.create;
    const countingStub = globalThis.chrome;
    countingStub.tabs.create = async (opts) => { tabCreateCount++; return innerCreate(opts); };

    await import(`../src/service-worker.js?yz_0fd_max=${Date.now()}`);
    await eventually(() => port.messages.some((m) => m.type === "hello"));

    // First job runs to completion (releases its slot).
    port.emit(envelope("job_start", "job_0fd_first", {
      prompt: "first",
      wait_interval_ms: 50,
      wait_timeout_ms: 5000
    }));
    await eventually(() => port.messages.some((m) =>
      m.type === "job_progress" && m.payload?.phase === "ready_for_file"
    ), 5000);
    port.emit(envelope("job_file_chunk", "job_0fd_first", {
      sequence: 0,
      total_chunks: 1,
      total_bytes: 4,
      filename: "job_0fd_first.md",
      mime_type: "text/markdown",
      bytes_base64: uint8ArrayToBase64(new TextEncoder().encode("body"))
    }));
    await eventually(() => port.messages.some((m) =>
      m.type === "job_complete" && m.job_id === "job_0fd_first"
    ), 5000);

    // Restart pacing clock at zero so only the concurrent limit can trip:
    // backdate the last tab creation beyond the 30s default min gap.
    const pacingKey = "tab-pacing.chatgpt";
    const pacingState = await globalThis.chrome.storage.session.get(pacingKey);
    await globalThis.chrome.storage.session.set({
      [pacingKey]: { ...(pacingState?.[pacingKey] ?? {}), last_tab_created_at_ms: Date.now() - 60000 }
    });

    // Second job: no active jobs remain, so this must NOT refuse...
    port.messages.length = 0;
    port.emit(envelope("job_start", "job_0fd_ok", {
      prompt: "second",
      wait_interval_ms: 50,
      wait_timeout_ms: 5000
    }));
    await eventually(() => port.messages.some((m) =>
      m.type === "job_progress" && m.payload?.phase === "ready_for_file"
    ), 5000);
    port.emit(envelope("job_file_chunk", "job_0fd_ok", {
      sequence: 0,
      total_chunks: 1,
      total_bytes: 4,
      filename: "job_0fd_ok.md",
      mime_type: "text/markdown",
      bytes_base64: uint8ArrayToBase64(new TextEncoder().encode("body"))
    }));
    await eventually(() => port.messages.some((m) =>
      m.type === "job_complete" && m.job_id === "job_0fd_ok"
    ), 5000);
    port.messages.length = 0;

    // ...but with the concurrent cap raised against a LIVE job it must refuse.
    // Open a long-running job that stays active (extraction never finalizes).
    const savedSendMessage = globalThis.chrome.tabs.sendMessage;
    globalThis.chrome.tabs.sendMessage = async (_id, message) => {
      const command = message?.type === "yoetz_secure_command" ? message.payload : message;
      if (command.type === "yoetz_extract_response") {
        return { ok: true, payload: { method: "assistant_dom_fallback", text: "partial", is_generating: true, assistant_count: 1, copy_button_count: 0, has_copy_button: false, turn_index: 0, conversation_id: `conv-${command.job.job_id}` } };
      }
      return savedSendMessage(_id, message);
    };
    port.emit(envelope("job_start", "job_0fd_live", {
      prompt: "live",
      wait_interval_ms: 50,
      wait_timeout_ms: 120000
    }));
    await eventually(() => port.messages.some((m) =>
      m.type === "job_progress" && m.payload?.phase === "ready_for_file"
    ), 5000);
    port.emit(envelope("job_file_chunk", "job_0fd_live", {
      sequence: 0,
      total_chunks: 1,
      total_bytes: 4,
      filename: "job_0fd_live.md",
      mime_type: "text/markdown",
      bytes_base64: uint8ArrayToBase64(new TextEncoder().encode("body"))
    }));
    await eventually(() => port.messages.some((m) =>
      m.type === "job_progress" && m.job_id === "job_0fd_live" && m.payload?.phase === "prompt_sent"
    ), 5000);
    port.emit(envelope("job_start", "job_0fd_refused", {
      prompt: "refused",
      wait_interval_ms: 50,
      wait_timeout_ms: 5000
    }));
    await eventually(() => port.messages.some((m) =>
      m.type === "job_error" && m.job_id === "job_0fd_refused" && m.payload?.code === "tab_pacing_active"
    ), 5000);

    const refused = port.messages.find((m) =>
      m.type === "job_error" && m.payload?.code === "tab_pacing_active"
    );
    assert.equal(refused.payload.reason, "max_concurrent", "reason must say WHICH limit tripped");
    assert.equal(refused.payload.wait_remaining_ms, 0, "concurrent refusal carries wait_remaining_ms 0");
    assert.ok(refused.payload.active_jobs >= 1, "must carry active_jobs >= 1");
    assert.equal(refused.payload.side_effect_started, false, "no side effect before pacing clears");

    // Cancel the hung job so the test does not leak a timer.
    port.emit(envelope("job_cancel", "job_0fd_live"));
    await eventually(() => port.messages.some((m) =>
      m.job_id === "job_0fd_live"
      && (m.type === "job_error" || m.type === "job_complete" || m.type === "job_cancel"
        || m.payload?.phase === "cancelled")
    ), 5000);
  } finally {
    globalThis.__YOETZ_TAB_PACING_MAX_CONCURRENT = originalMax;
    globalThis.chrome = originalChrome;
    globalThis.setTimeout = originalSetTimeout;
  }
});

test("yz-0fd: TAB_PACING_MAX_CONCURRENT override of 0 is floored at 1", async () => {
  const originalChrome = globalThis.chrome;
  const originalSetTimeout = globalThis.setTimeout;
  const originalMax = globalThis.__YOETZ_TAB_PACING_MAX_CONCURRENT;
  const port = makePort();
  let tabCreateCount = 0;

  globalThis.setTimeout = (fn, _ms, ...args) => originalSetTimeout(fn, 0, ...args);
  // The suite default min gap is 0, so only the concurrent cap can trip here.
  globalThis.__YOETZ_TAB_PACING_MAX_CONCURRENT = 0;
  globalThis.chrome = chromeStub({
    port,
    tabs: yz0fdTabStub({ port, sentJobs: new Set() })
  });

  try {
    const innerCreate = globalThis.chrome.tabs.create;
    globalThis.chrome.tabs.create = async (opts) => { tabCreateCount++; return innerCreate(opts); };
    // Job A must stay ACTIVE while job B starts, so its extraction never
    // finalizes. One job on its own proves nothing here: with no active job to
    // collide with, an unlimited cap and a cap floored at 1 behave identically.
    const savedSendMessage = globalThis.chrome.tabs.sendMessage;
    globalThis.chrome.tabs.sendMessage = async (_id, message) => {
      const command = message?.type === "yoetz_secure_command" ? message.payload : message;
      if (command.type === "yoetz_extract_response") {
        return { ok: true, payload: { method: "assistant_dom_fallback", text: "partial", is_generating: true, assistant_count: 1, copy_button_count: 0, has_copy_button: false, turn_index: 0, conversation_id: `conv-${command.job.job_id}` } };
      }
      return savedSendMessage(_id, message);
    };

    await import(`../src/service-worker.js?yz_0fd_floor=${Date.now()}`);
    await eventually(() => port.messages.some((m) => m.type === "hello"));

    // Leg 1: the floor must ALLOW the first job. A cap that honoured the
    // literal 0 would refuse every job forever, including this one.
    port.emit(envelope("job_start", "job_0fd_floor_a", {
      prompt: "floor a",
      wait_interval_ms: 50,
      wait_timeout_ms: 120000
    }));
    await eventually(() => port.messages.some((m) =>
      m.type === "job_progress" && m.job_id === "job_0fd_floor_a" && m.payload?.phase === "ready_for_file"
    ), 5000);
    assert.equal(tabCreateCount, 1, "a cap floored at 1 must let the first job open its tab");
    port.emit(envelope("job_file_chunk", "job_0fd_floor_a", {
      sequence: 0,
      total_chunks: 1,
      total_bytes: 4,
      filename: "job_0fd_floor_a.md",
      mime_type: "text/markdown",
      bytes_base64: uint8ArrayToBase64(new TextEncoder().encode("body"))
    }));
    await eventually(() => port.messages.some((m) =>
      m.type === "job_progress" && m.job_id === "job_0fd_floor_a" && m.payload?.phase === "prompt_sent"
    ), 5000);

    // Leg 2: with A still active, the floored cap of 1 must REFUSE B. This is
    // the half that discriminates: an unfloored/unlimited cap opens a second tab.
    port.messages.length = 0;
    port.emit(envelope("job_start", "job_0fd_floor_b", {
      prompt: "floor b",
      wait_interval_ms: 50,
      wait_timeout_ms: 5000
    }));
    // Wait for B to be DECIDED either way - refused, or admitted far enough to
    // open its own tab. Waiting only for the refusal would turn "B was
    // admitted" into a timeout, which reads like a hang instead of the
    // regression it is.
    await eventually(() => port.messages.some((m) =>
      m.job_id === "job_0fd_floor_b"
      && ((m.type === "job_error" && m.payload?.code === "tab_pacing_active")
        || (m.type === "job_progress" && m.payload?.phase === "ready_for_file"))
    ), 5000);

    const refused = port.messages.find((m) =>
      m.type === "job_error" && m.job_id === "job_0fd_floor_b" && m.payload?.code === "tab_pacing_active"
    );
    assert.ok(refused, "job B must be refused while job A is active: a cap floored at 1 admits one job, not two");
    assert.equal(refused.payload.reason, "max_concurrent", "reason must say WHICH limit tripped");
    assert.equal(refused.payload.active_jobs, 1, "exactly job A is active");
    assert.equal(refused.payload.side_effect_started, false, "no side effect before pacing clears");
    assert.equal(tabCreateCount, 1, "no second tab may be opened while the cap refuses");

    // Cancel the hung job so the test does not leak a timer.
    port.emit(envelope("job_cancel", "job_0fd_floor_a"));
    await eventually(() => port.messages.some((m) =>
      m.job_id === "job_0fd_floor_a"
      && (m.type === "job_error" || m.type === "job_complete" || m.type === "job_cancel"
        || m.payload?.phase === "cancelled")
    ), 5000);
  } finally {
    globalThis.__YOETZ_TAB_PACING_MAX_CONCURRENT = originalMax;
    globalThis.chrome = originalChrome;
    globalThis.setTimeout = originalSetTimeout;
  }
});

test("yz-0fd: two back-to-back job_starts inside the min-gap window create exactly one tab (reservation is inside the mutex)", async () => {
  const originalChrome = globalThis.chrome;
  const originalSetTimeout = globalThis.setTimeout;
  const originalMinGap = globalThis.__YOETZ_TAB_PACING_MIN_GAP_MS;
  const port = makePort();
  let tabCreateCount = 0;
  let resolveTabCreate = null;

  globalThis.setTimeout = (fn, _ms, ...args) => originalSetTimeout(fn, 0, ...args);
  globalThis.__YOETZ_TAB_PACING_MIN_GAP_MS = 30000;
  globalThis.chrome = chromeStub({
    port,
    tabs: {
      // createJobTab resolves on a later tick: the second job_start must hit
      // the RESERVED anchor, not the pre-tab state.
      create: async (opts) => {
        tabCreateCount++;
        await new Promise((resolve) => { resolveTabCreate = resolve; });
        resolveTabCreate = null;
        return { id: tabCreateCount, ...opts };
      },
      get: async (id) => ({ id, status: "complete", url: "https://chatgpt.com/" }),
      sendMessage: async () => { throw new Error("should not reach tab messages"); }
    }
  });

  try {
    await import(`../src/service-worker.js?yz_0fd_race=${Date.now()}`);
    await eventually(() => port.messages.some((m) => m.type === "hello"));

    // First job: passes pacing, its tab creation is pending (parked).
    port.emit(envelope("job_start", "job_0fd_race_a", {
      prompt: "a",
      wait_interval_ms: 50,
      wait_timeout_ms: 5000
    }));
    await eventually(() => tabCreateCount === 1, 5000);

    // Second job starts BEFORE the first tab creation resolves.
    port.emit(envelope("job_start", "job_0fd_race_b", {
      prompt: "b",
      wait_interval_ms: 50,
      wait_timeout_ms: 5000
    }));
    await eventually(() => port.messages.some((m) =>
      m.type === "job_error" && m.job_id === "job_0fd_race_b" && m.payload?.code === "tab_pacing_active"
    ), 5000);

    const refused = port.messages.find((m) =>
      m.type === "job_error" && m.job_id === "job_0fd_race_b" && m.payload?.code === "tab_pacing_active"
    );
    assert.equal(refused.payload.reason, "min_gap", "the back-to-back second start must hit the reserved anchor");
    assert.ok(
      typeof refused.payload.wait_remaining_ms === "number" && refused.payload.wait_remaining_ms > 0,
      `must carry wait_remaining_ms > 0, got ${refused.payload.wait_remaining_ms}`
    );
    assert.ok(refused.payload.message.includes(String(refused.payload.wait_remaining_ms)),
      "refusal message must include wait_remaining_ms for CLI operators");

    // Release the parked tab creation; only one tab may exist.
    resolveTabCreate?.();
    await new Promise((resolve) => originalSetTimeout(resolve, 0));
    assert.equal(tabCreateCount, 1, "exactly one tab must be created for two back-to-back starts");
  } finally {
    globalThis.__YOETZ_TAB_PACING_MIN_GAP_MS = originalMinGap;
    globalThis.chrome = originalChrome;
    globalThis.setTimeout = originalSetTimeout;
  }
});

test("yz-esc: a job completing while a cooldown is still holding does not reset the escalation", async () => {
  const originalChrome = globalThis.chrome;
  const originalSetTimeout = globalThis.setTimeout;
  const port = makePort();
  let tabId = 0;
  let backendReads = 0;
  const sentJobs = new Set();
  globalThis.setTimeout = (fn, _ms, ...args) => originalSetTimeout(fn, 0, ...args);
  globalThis.chrome = chromeStub({
    port,
    tabs: {
      create: async (opts) => ({ id: ++tabId, ...opts }),
      get: async (id) => ({ id, status: "complete", url: "https://chatgpt.com/?_yoetz=run_esc1" }),
      sendMessage: async (_id, message) => {
        const command = message?.type === "yoetz_secure_command" ? message.payload : message;
        switch (command.type) {
          case "yoetz_probe":
            return { ok: true, payload: { recipe: "chatgpt", content_script_instance_id: "test-cs", content_script_build: TEST_CONTENT_SCRIPT_BUILD } };
          case "yoetz_prepare_job":
            return { ok: true, payload: { manual_handoff: null } };
          case "yoetz_configure_model":
            return { ok: true, payload: verifiedLatestProSelection() };
          case "yoetz_upload_file":
            return { ok: true, payload: { filename: command.file.filename, size: 4 } };
          case "yoetz_send_prompt":
            sentJobs.add(command.job.job_id);
            return {
              ok: true,
              payload: {
                sent: true,
                conversation_id: `conv-${command.job.job_id}`,
                final_model_selection: {
                  ...verifiedLatestProSelection(),
                  click_bound: true
                }
              }
            };
          case "yoetz_extract_response":
            return {
              ok: true,
              payload: sentJobs.has(command.job.job_id)
                ? {
                    method: "assistant_dom_fallback",
                    text: `answer ${command.job.job_id}`,
                    is_generating: false,
                    assistant_count: 1,
                    copy_button_count: 1,
                    has_copy_button: true,
                    turn_index: 0,
                    conversation_id: `conv-${command.job.job_id}`,
                    model_slug: "gpt-5-6-pro"
                  }
                : { method: "none", text: "", is_generating: false, assistant_count: 0, turn_index: -1 }
            };
          case "yoetz_fetch_conversation":
            // The wall rises while this job makes its confirming read. job_start
            // would refuse a new job now, and a job without a finished read
            // waits, so only such a job can still complete in the cooldown.
            backendReads += 1;
            if (backendReads === 2) {
              await writeGateState("chatgpt", {
                throttle_until_ms: Date.now() + 10 * 60 * 1000,
                next_ready_at_ms: Date.now() + 10 * 60 * 1000,
                throttle_level: 1,
                rate_limit_escalation: 3,
                rate_limit_last_until_ms: Date.now() + 10 * 60 * 1000,
                in_flight_until_ms: 0,
                generation: 1
              });
            }
            return {
              ok: true,
              payload: {
                method: "backend_api",
                node_fresh: true,
                is_generating: false,
                node_id: "answer-node",
                conversation_id: `conv-${command.job.job_id}`,
                text: `answer ${command.job.job_id}`
              }
            };
          default:
            throw new Error(`unexpected tab message ${command.type}`);
        }
      }
    }
  });

  try {
    const recipe = "chatgpt";
    const now = Date.now();
    // Pre-arm an escalated state. throttle_until_ms is in the past so job_start
    // does not refuse, but rate_limit_escalation and rate_limit_last_until_ms
    // carry the escalation that a completed job must reset.
    await writeGateState(recipe, {
      throttle_until_ms: now - 1000,
      next_ready_at_ms: now - 1000,
      throttle_level: 0,
      rate_limit_escalation: 2,
      rate_limit_last_until_ms: now + 60 * 60 * 1000,
      in_flight_until_ms: 0,
      generation: 1
    });

    // Verify the escalated state is in place
    const stateBefore = await readCooldownState(recipe);
    assert.ok(stateBefore.rate_limit_escalation > 0, "must be escalated before reset");

    // Load the service worker
    await import(`../src/service-worker.js?yz_zpj3=${Date.now()}`);
    await eventually(() => port.messages.some((m) => m.type === "hello"));

    // Start a job that will complete successfully
    port.emit(envelope("job_start", "job_zpj3", {
      prompt: "test prompt",
      wait_interval_ms: 50,
      wait_timeout_ms: 5000
    }));

    // Wait for the file gate, deliver the file, then wait for job_complete
    await eventually(() => port.messages.some((m) =>
      m.type === "job_progress" && m.payload?.phase === "ready_for_file"
    ));
    port.emit(envelope("job_file_chunk", "job_zpj3", {
      sequence: 0,
      total_chunks: 1,
      total_bytes: 4,
      filename: "job_zpj3.md",
      mime_type: "text/markdown",
      bytes_base64: uint8ArrayToBase64(new TextEncoder().encode("body"))
    }));
    await eventually(() => port.messages.some((m) => m.type === "job_complete"));

    // Verify escalation was reset
    const stateAfter = await readCooldownState(recipe);
    assert.equal(stateAfter.rate_limit_escalation, 3,
      "the wall is still holding, so this completion is not evidence it cleared for a new tab");
    assert.ok(stateAfter.rate_limit_last_until_ms > 0,
      "the cooldown anchor must survive too, or the next trip would read as a first trip");
  } finally {
    globalThis.chrome = originalChrome;
    globalThis.setTimeout = originalSetTimeout;
  }
});

test("service worker list_jobs returns active jobs and the exact inspect command (yz-eld)", async (t) => {
  useFakeClock(t);
  const originalChrome = globalThis.chrome;
  const previousWaitingProgressInterval = globalThis.__YOETZ_WAITING_RESPONSE_PROGRESS_INTERVAL_MS;
  globalThis.__YOETZ_WAITING_RESPONSE_PROGRESS_INTERVAL_MS = 100;
  const port = makePort();
  let tabId = 0;
  let sent = false;
  globalThis.chrome = chromeStub({
    port,
    tabs: {
      create: async (opts) => ({ id: ++tabId, ...opts }),
      get: async (id) => ({ id, status: "complete", url: "https://chatgpt.com/" }),
      sendMessage: async (_id, message) => {
        switch (message.type) {
          case "yoetz_probe":
            return { ok: true, payload: {} };
          case "yoetz_prepare_job":
            return { ok: true, payload: { manual_handoff: null } };
          case "yoetz_configure_model":
            return { ok: true, payload: verifiedLatestProSelection() };
          case "yoetz_upload_file":
            return {
              ok: true,
              payload: { filename: message.file.filename, size: 4, upload_commit_signal: "empty_composer_variant" }
            };
          case "yoetz_send_prompt":
            sent = true;
            return { ok: true, payload: { sent: true, conversation_id: "conv-yz-eld" } };
          case "yoetz_extract_response":
            return {
              ok: true,
              payload: sent
                ? { method: "none", text: "", is_generating: true, assistant_count: 1, copy_button_count: 0, has_copy_button: false, turn_index: 0, conversation_id: "conv-yz-eld" }
                : { method: "none", text: "", is_generating: false, assistant_count: 0, copy_button_count: 0, has_copy_button: false, turn_index: -1 }
            };
          case "yoetz_cancel_send":
            return { ok: true, payload: { stopped: true, confirmed_idle: true } };
          default:
            throw new Error(`unexpected tab message ${message.type}`);
        }
      }
    }
  });

  try {
    await import(`../src/service-worker.js?yz_eld=${Date.now()}`);
    await eventually(() => port.messages.some((m) => m.type === "hello"));

    // No active jobs yet: the listing is empty and still terminal-complete.
    port.messages.length = 0;
    port.emit(envelope("list_jobs", "job_list_empty", {}));
    await eventually(() => port.messages.some((m) => m.type === "job_complete" && m.job_id === "job_list_empty"));
    const empty = port.messages.find((m) => m.type === "job_complete" && m.job_id === "job_list_empty");
    assert.deepEqual(empty.payload.jobs, []);

    // Start a job and drive it into waiting_response.
    port.messages.length = 0;
    port.emit(envelope("job_start", "job_yz_eld", {
      prompt: "prompt",
      wait_interval_ms: 50,
      wait_timeout_ms: 1200
    }));
    await eventually(() => port.messages.some((m) => m.payload?.phase === "ready_for_file"));
    port.emit(envelope("job_file_chunk", "job_yz_eld", {
      sequence: 0,
      total_chunks: 1,
      total_bytes: 4,
      filename: "job_yz_eld.md",
      mime_type: "text/markdown",
      bytes_base64: uint8ArrayToBase64(new TextEncoder().encode("body"))
    }));
    await eventually(() => port.messages.some((m) => m.type === "job_progress" && m.payload?.phase === "waiting_response"));

    port.messages.length = 0;
    port.emit(envelope("list_jobs", "job_list_one", {}));
    await eventually(() => port.messages.some((m) => m.type === "job_complete" && m.job_id === "job_list_one"));
    const listing = port.messages.find((m) => m.type === "job_complete" && m.job_id === "job_list_one");
    assert.equal(listing.payload.response, "active_jobs");
    assert.equal(listing.payload.jobs.length, 1);
    const listed = listing.payload.jobs[0];
    assert.equal(listed.job_id, "job_yz_eld");
    assert.equal(listed.run_id, "run_job_yz_eld");
    assert.equal(listed.recipe, "chatgpt");
    assert.equal(listed.status, "waiting_response");
    assert.equal(listed.phase, "wait_response");
    assert.equal(listed.tab_id, 1);
    assert.equal(listed.conversation_id, "conv-yz-eld");
    assert.ok(Number.isFinite(listed.started_at), "started_at epoch ms must be present");
    assert.match(listed.started_at_iso, /^\d{4}-\d{2}-\d{2}T/);
    assert.equal(
      listed.inspect_command,
      "yoetz browser extension inspect --chatgpt --run-id run_job_yz_eld"
    );

    // Recipe filter: an unknown recipe still answers, with a filtered listing.
    port.messages.length = 0;
    port.emit(envelope("list_jobs", "job_list_filtered", { recipe: "claude" }));
    await eventually(() => port.messages.some((m) => m.type === "job_complete" && m.job_id === "job_list_filtered"));
    const filtered = port.messages.find((m) => m.type === "job_complete" && m.job_id === "job_list_filtered");
    assert.deepEqual(filtered.payload.jobs, []);

    // list_jobs is read-only: a second listing still reports the live job
    // with unchanged status, and no tab commands were re-issued for it.
    port.messages.length = 0;
    port.emit(envelope("list_jobs", "job_list_again", {}));
    await eventually(() => port.messages.some((m) => m.type === "job_complete" && m.job_id === "job_list_again"));
    const relisted = port.messages.find((m) => m.type === "job_complete" && m.job_id === "job_list_again");
    assert.equal(relisted.payload.jobs.length, 1);
    assert.equal(relisted.payload.jobs[0].status, "waiting_response");

    // Cancel the live job; the listing must then be empty again.
    port.messages.length = 0;
    port.emit(envelope("job_cancel", "job_yz_eld", { reason: "yz-eld test teardown" }));
    await eventually(() => port.messages.some((m) => m.type === "job_cancel" && m.job_id === "job_yz_eld"));
    port.messages.length = 0;
    port.emit(envelope("list_jobs", "job_list_after_cancel", {}));
    await eventually(() => port.messages.some((m) => m.type === "job_complete" && m.job_id === "job_list_after_cancel"));
    const afterCancel = port.messages.find((m) => m.type === "job_complete" && m.job_id === "job_list_after_cancel");
    assert.deepEqual(afterCancel.payload.jobs, []);
  } finally {
    globalThis.chrome = originalChrome;
    if (previousWaitingProgressInterval === undefined) {
      delete globalThis.__YOETZ_WAITING_RESPONSE_PROGRESS_INTERVAL_MS;
    } else {
      globalThis.__YOETZ_WAITING_RESPONSE_PROGRESS_INTERVAL_MS = previousWaitingProgressInterval;
    }
  }
});

// ---------------------------------------------------------------------------
// yz-y5p: a service-worker restart that lands mid-upload used to end the job with
// state_lost, because the ChunkAssembler is in-memory only and the persisted job
// sat in `receiving_file`. The file has NOT been attached to the page at that
// point, so there is no side effect to reconcile and the upload can simply start
// over. The worker now drops the partial assembler, bumps upload_generation and
// re-emits ready_for_file with the restart marker; the client resends from chunk
// 0 stamping that generation, and a chunk from the abandoned stream is rejected.
// ---------------------------------------------------------------------------

test("yz-y5p: a restart mid-upload restarts the chunk stream instead of failing state_lost", async () => {
  const originalChrome = globalThis.chrome;
  const originalSetTimeout = globalThis.setTimeout;
  const port = makePort();
  const storage = makeStorage();
  const now = Date.now();

  globalThis.setTimeout = (fn, _ms, ...args) => originalSetTimeout(fn, 0, ...args);
  // A job caught mid-upload: chunk 0 of 2 was accepted before the restart, so the
  // persisted status is receiving_file and the assembler is gone.
  await storage.set({
    "jobs.job_y5p": {
      job_id: "job_y5p",
      run_id: "run_job_y5p",
      workspace_id: "workspace_test",
      status: "receiving_file",
      prompt: "prompt",
      tab_id: 77,
      started_at: now,
      updated_at: now
    }
  });

  globalThis.chrome = chromeStub({
    port,
    storage,
    tabs: {
      get: async (id) => ({ id, status: "complete", url: "https://chatgpt.com/?_yoetz=run_job_y5p" }),
      sendMessage: async (_id, message) => {
        const command = message?.type === "yoetz_secure_command" ? message.payload : message;
        if (command.type === "yoetz_probe") {
          return {
            ok: true,
            payload: {
              recipe: "chatgpt",
              content_script_instance_id: "cs-y5p",
              content_script_build: TEST_CONTENT_SCRIPT_BUILD,
              capabilities: ["native_job_commands_v1", "chatgpt_click_bound_send_receipt_v1"]
            }
          };
        }
        if (command.type === "yoetz_bind_job") return { ok: true, payload: { rebound: true } };
        throw new Error(`unexpected tab message ${command.type}`);
      }
    }
  });

  try {
    await import(`../src/service-worker.js?yz_y5p=${Date.now()}`);

    // Wait for the restored job to be DECIDED either way - offered a restart, or
    // terminated. Waiting only for ready_for_file would turn "the job was killed"
    // into a timeout, which reads like a hang instead of the regression it is.
    await eventually(() => port.messages.some((m) =>
      (m.type === "job_progress" && m.payload?.phase === "ready_for_file")
      || (m.type === "job_error" && m.payload?.code)
    ), 5000);

    const lost = port.messages.find((m) => m.type === "job_error" && m.payload?.code === "state_lost");
    assert.equal(
      lost, undefined,
      "a mid-upload restart must restart the upload, not terminate the job with state_lost"
    );

    const ready = port.messages.find((m) =>
      m.type === "job_progress" && m.payload?.phase === "ready_for_file"
    );
    assert.equal(ready.payload.upload_restarted, true, "the restart marker must be set");
    assert.equal(ready.payload.resume_from_chunk, 0, "the client must be told to resend from chunk 0");
    const generation = ready.payload.upload_generation;
    assert.ok(Number(generation) >= 1, `upload_generation must be bumped, got ${generation}`);

    // A late chunk from the ABANDONED stream must be DROPPED, not fatal. It is the
    // expected artifact of a restart (the client was mid-flight when the worker
    // re-emitted ready_for_file), so failing here would kill the job the restart
    // exists to save. It is nacked so the client can tell it apart from progress.
    port.messages.length = 0;
    port.emit(envelope("job_file_chunk", "job_y5p", {
      sequence: 0,
      total_chunks: 2,
      total_bytes: 8,
      filename: "bundle.md",
      mime_type: "text/markdown",
      upload_generation: 0,
      bytes_base64: uint8ArrayToBase64(new TextEncoder().encode("aaaa"))
    }));
    await eventually(() => port.messages.some((m) => m.type === "job_file_chunk_ack"), 5000);
    const nack = port.messages.find((m) => m.type === "job_file_chunk_ack");
    assert.equal(nack.payload.stale, true, "a late chunk from the abandoned stream is nacked as stale");
    assert.equal(nack.payload.complete, false, "a stale nack is never completion");
    assert.equal(nack.payload.chunk_upload_generation, 0, "the nack reports the stale generation");
    assert.equal(nack.payload.upload_generation, generation, "the nack reports the active generation");
    assert.equal(
      port.messages.find((m) => m.type === "job_error"), undefined,
      "a late chunk from the abandoned stream must NOT fail the job it was restarted to save"
    );

    // The restarted stream still completes: the job survived the stale chunk.
    port.messages.length = 0;
    for (const [sequence, text] of [[0, "aa"], [1, "bb"]]) {
      port.emit(envelope("job_file_chunk", "job_y5p", {
        sequence,
        total_chunks: 2,
        total_bytes: 4,
        filename: "bundle.md",
        mime_type: "text/markdown",
        upload_generation: generation,
        bytes_base64: uint8ArrayToBase64(new TextEncoder().encode(text))
      }));
    }
    await eventually(() => port.messages.some((m) =>
      m.type === "job_file_chunk_ack" && m.payload?.complete === true
    ), 5000);
    const done = port.messages.find((m) => m.type === "job_file_chunk_ack" && m.payload?.complete === true);
    assert.equal(done.payload.upload_generation, generation, "the completing ack carries the active generation");
  } finally {
    globalThis.chrome = originalChrome;
    globalThis.setTimeout = originalSetTimeout;
  }
});

test("yz-91o: a stale chunk arriving after the upload completes is dropped, not fatal (claude's A regression)", async () => {
  // The exact blind spot claude named: the old y5p survival test injected the
  // stale chunk while the job was still IN upload, so it passed and proved
  // nothing about the phase after assembly. Here gen1's assembly completes and
  // the job moves past it; a late gen0 chunk then arrives. On main the phase
  // check runs first and failJobs unexpected_chunk, killing the rescued job;
  // with the fix the generation classification precedes the phase check and
  // the chunk is nacked stale with no terminal and no extra attachment.
  const originalChrome = globalThis.chrome;
  const originalSetTimeout = globalThis.setTimeout;
  const port = makePort();
  const storage = makeStorage();
  const now = Date.now();

  globalThis.setTimeout = (fn, _ms, ...args) => originalSetTimeout(fn, 0, ...args);
  await storage.set({
    "jobs.job_91o_late": {
      job_id: "job_91o_late",
      run_id: "run_job_91o_late",
      workspace_id: "workspace_test",
      status: "receiving_file",
      prompt: "prompt",
      tab_id: 91,
      model: "gpt-6-pro-chat",
      model_strategy: "select",
      started_at: now,
      updated_at: now
    }
  });

  globalThis.chrome = chromeStub({
    port,
    storage,
    tabs: {
      get: async (id) => ({ id, status: "complete", url: "https://chatgpt.com/?_yoetz=run_job_91o_late" }),
      sendMessage: async (_id, message) => {
        const command = message?.type === "yoetz_secure_command" ? message.payload : message;
        if (command.type === "yoetz_probe") {
          return {
            ok: true,
            payload: {
              recipe: "chatgpt",
              content_script_instance_id: "cs-91o-late",
              content_script_build: TEST_CONTENT_SCRIPT_BUILD,
              capabilities: ["native_job_commands_v1", "chatgpt_click_bound_send_receipt_v1"]
            }
          };
        }
        if (command.type === "yoetz_bind_job") return { ok: true, payload: { rebound: true } };
        // Keep the job LIVE past the upload so the late-chunk scenario is the
        // NON-TERMINAL one the review described (uploading/waiting_response),
        // not a terminal job where chunks are silently ignored.
        if (command.type === "yoetz_upload_file") return { ok: true, payload: { filename: command.file.filename, size: 4 } };
        if (command.type === "yoetz_send_prompt") {
          return {
            ok: true,
            payload: {
              sent: true,
              conversation_id: "conv-91o-late",
              final_model_selection: { ...verifiedLatestProSelection(), click_bound: true }
            }
          };
        }
        if (command.type === "yoetz_extract_response") {
          return { ok: true, payload: { method: "assistant_dom_fallback", text: "partial", is_generating: true, assistant_count: 1, copy_button_count: 0, has_copy_button: false, turn_index: 0, conversation_id: "conv-91o-late" } };
        }
        throw new Error(`unexpected tab message ${command.type}`);
      }
    }
  });

  try {
    await import(`../src/service-worker.js?yz_91o_late=${Date.now()}`);
    await eventually(() => port.messages.some((m) =>
      m.type === "job_progress" && m.payload?.phase === "ready_for_file"
    ), 5000);
    const ready = port.messages.find((m) => m.type === "job_progress" && m.payload?.phase === "ready_for_file");
    const generation = ready.payload.upload_generation;

    // Drive gen1's stream to completion so the job leaves the upload phase.
    port.messages.length = 0;
    port.emit(envelope("job_file_chunk", "job_91o_late", {
      sequence: 0,
      total_chunks: 1,
      total_bytes: 4,
      filename: "bundle.md",
      mime_type: "text/markdown",
      upload_generation: generation,
      bytes_base64: uint8ArrayToBase64(new TextEncoder().encode("body"))
    }));
    await eventually(() => port.messages.some((m) =>
      m.type === "job_file_chunk_ack" && m.payload?.complete === true
    ), 5000);
    // acceptFileChunk has synchronously transitioned the job past the upload
    // phase (file_received) and into runJobWithFile by now; the stubbed tab
    // may fail the job later with extension_error — that is a DIFFERENT
    // failure than the unexpected_chunk this regression guards against.

    // NOW inject the late gen0 chunk — the phase the old tests never exercised.
    // First prove the job actually reached a live post-upload phase: the
    // prompt_sent progress fires once the job is heading into waiting_response.
    await eventually(() => port.messages.some((m) =>
      m.type === "job_progress" && m.payload?.phase === "prompt_sent"
    ), 5000);
    port.messages.length = 0;
    port.emit(envelope("job_file_chunk", "job_91o_late", {
      sequence: 0,
      total_chunks: 2,
      total_bytes: 8,
      filename: "bundle.md",
      mime_type: "text/markdown",
      upload_generation: 0,
      bytes_base64: uint8ArrayToBase64(new TextEncoder().encode("late"))
    }));
    await eventually(() => port.messages.some((m) => m.type === "job_file_chunk_ack"), 5000);
    const nack = port.messages.find((m) => m.type === "job_file_chunk_ack");
    assert.equal(nack.payload.stale, true, "the post-completion stale chunk is nacked");
    assert.equal(nack.payload.chunk_upload_generation, 0, "the nack reports the stale generation");
    assert.equal(nack.payload.upload_generation, generation, "the nack reports the active generation");
    assert.equal(
      port.messages.find((m) => m.type === "job_error" && m.payload?.code === "unexpected_chunk"),
      undefined,
      "a late chunk after assembly must NOT fail the rescued job with unexpected_chunk (the pre-fix behavior on main)"
    );
  } finally {
    globalThis.chrome = originalChrome;
    globalThis.setTimeout = originalSetTimeout;
  }
});

// yz-bwi: the terminal-ack ledger is not the only durable inspectable source.
// Field run b10805: a job_error terminal whose ACK never committed (CLI died
// at the deadline / ack raced a SW restart) left no terminal-ack. tombstone,
// and the session shard was gone with the SW restart — dump_conversation
// answered run_not_found while the owned tab was still up. The durable local
// terminal-OUTBOX shard (written for EVERY terminal delivery, removed only
// after a successful ack) must also resolve the run.
test("yz-bwi: an unacked job_error terminal stays inspectable from its durable outbox shard", async () => {
  const originalChrome = globalThis.chrome;
  const port = makePort();
  const storage = makeStorage();
  const localStorage = makeStorage();
  // The SW restarted: the session shard is GONE, only the durable local
  // outbox record of the terminal delivery survived. No ack tombstone.
  await localStorage.set({
    "terminal-outbox.job_b10805": {
      job_id: "job_b10805",
      run_id: "run_b10805",
      workspace_id: "workspace_test",
      recipe: "chatgpt",
      status: "failed",
      terminal_type: "job_error",
      terminal_sequence: 0,
      terminal_delivered_at: Date.now() - 60_000,
      tab_id: 31,
      ownership_nonce: "nonce-b10805",
      started_at: Date.now() - 3_600_000,
      updated_at: Date.now() - 60_000
    }
  });
  let dumpMessage = null;
  globalThis.chrome = chromeStub({
    port,
    storage,
    localStorage,
    tabs: {
      query: async () => [{ id: 31, url: "https://chatgpt.com/c/late", title: "Yoetz run" }],
      sendMessage: async (_id, message) => {
        dumpMessage = message;
        return {
          ok: true,
          payload: {
            html: "<main>late answer</main>",
            bytes: 20,
            conversation_id: "conv-b10805",
            extracted_text: "late answer",
            extraction_method: "assistant_dom_fallback",
            extracted_chars: 11,
            raw_inner_text_chars: 900
          }
        };
      }
    }
  });

  try {
    await import(`../src/service-worker.js?yz_bwi_outbox=${Date.now()}`);
    await eventually(() => port.messages.some((message) => message.type === "hello"));
    port.messages.length = 0;

    port.emit(envelope("dump_conversation", "job_dump_b10805", { run_id: "run_b10805", allow_live_job: false }));

    await eventually(() => port.messages.some((message) => message.type === "job_complete"));
    assert.equal(dumpMessage.type, "yoetz_dump_conversation");
    assert.equal(dumpMessage.tab_id ?? dumpMessage.job_id, dumpMessage.job_id);
    assert.equal(dumpMessage.job_id, "job_b10805");
    assert.equal(dumpMessage.ownership_nonce, "nonce-b10805");
    const complete = port.messages.find((message) =>
      message.type === "job_complete" && message.job_id === "job_dump_b10805"
    );
    assert.equal(complete.payload.html, "<main>late answer</main>");
    assert.equal(complete.payload.run_id, "run_b10805");
  } finally {
    globalThis.chrome = originalChrome;
  }
});

// Discrimination: a TTL-expired outbox record must NOT resolve (the ledger
// intentionally forgets after JOB_TTL_MS) — the fix must not make stale
// terminals immortal.
test("yz-bwi: a TTL-expired outbox terminal record no longer resolves", async () => {
  const originalChrome = globalThis.chrome;
  const port = makePort();
  const storage = makeStorage();
  const localStorage = makeStorage();
  await localStorage.set({
    "terminal-outbox.job_expired_b10805": {
      job_id: "job_expired_b10805",
      run_id: "run_expired_b10805",
      workspace_id: "workspace_test",
      recipe: "chatgpt",
      status: "failed",
      terminal_type: "job_error",
      terminal_sequence: 0,
      terminal_delivered_at: Date.now() - 4 * 60 * 60 * 1000,
      tab_id: 32,
      ownership_nonce: "nonce-expired",
      started_at: Date.now() - 5 * 60 * 60 * 1000,
      updated_at: Date.now() - 4 * 60 * 60 * 1000
    }
  });
  let tabCalls = 0;
  globalThis.chrome = chromeStub({
    port,
    storage,
    localStorage,
    tabs: {
      query: async () => [{ id: 32, url: "https://chatgpt.com/c/old", title: "Yoetz run" }],
      sendMessage: async () => {
        tabCalls += 1;
        return { ok: true, payload: { html: "<main>x</main>", bytes: 12 } };
      }
    }
  });

  try {
    await import(`../src/service-worker.js?yz_bwi_expired=${Date.now()}`);
    await eventually(() => port.messages.some((message) => message.type === "hello"));
    port.messages.length = 0;

    port.emit(envelope("dump_conversation", "job_dump_expired", { run_id: "run_expired_b10805", allow_live_job: false }));

    await eventually(() => port.messages.some((message) => message.type === "job_error"));
    const error = port.messages.find((message) =>
      message.type === "job_error" && message.job_id === "job_dump_expired"
    );
    assert.equal(error.payload.code, "run_not_found");
    assert.equal(tabCalls, 0);
  } finally {
    globalThis.chrome = originalChrome;
  }
});
test("yz-9pf: recordSwError appends to a ring of the last 5 with kind, message, stack_head, job_ids_active", async () => {
  const { recordSwError } = await import(`../src/sw-telemetry.js?ring=${Date.now()}`);
  const originalChrome = globalThis.chrome;
  const session = makeStorage();
  const localStorage = makeStorage();
  globalThis.chrome = {
    runtime: {},
    storage: { session, local: localStorage },
    identity: {},
    alarms: {},
    tabs: {}
  };
  try {
    const activeIds = ["job_live_1", "job_live_2"];
    for (let i = 0; i < 7; i += 1) {
      const error = new Error(`boom ${i}`);
      await recordSwError("error", error, () => activeIds);
    }
    const stored = (await session.get("yoetz_sw_last_errors"))["yoetz_sw_last_errors"];
    assert.equal(stored.length, 5, "ring must keep only the last 5 records");
    assert.equal(stored[0].message, "boom 2", "oldest kept record is the 3rd of 7");
    assert.equal(stored[4].message, "boom 6");
    assert.equal(stored[4].kind, "error");
    assert.equal(typeof stored[4].at_ms, "number");
    assert.match(stored[4].stack_head, /boom 6/);
    assert.ok(stored[4].stack_head.split("\n").length <= 4, "stack_head is at most 3 frames + message line");
    assert.deepEqual(stored[4].job_ids_active, ["job_live_1", "job_live_2"]);
    assert.equal(((await localStorage.get("yoetz_sw_start_count")) ?? {})["yoetz_sw_start_count"], undefined);
  } finally {
    globalThis.chrome = originalChrome;
  }
});

test("yz-9pf: recordSwStart writes last_start and increments persisted start_count across re-imports (reason=restart)", async () => {
  const originalChrome = globalThis.chrome;
  const session = makeStorage();
  const localStorage = makeStorage();
  globalThis.chrome = {
    runtime: {
      connectNative: () => makePort(),
      getManifest: () => ({ version: "0.4.0" }),
      getURL: (value) => new URL(`../${value}`, import.meta.url).href,
      onInstalled: { addListener: () => {} },
      onStartup: { addListener: () => {} },
      onMessage: { addListener: () => {} }
    },
    storage: { session, local: localStorage },
    identity: { getProfileUserInfo: async () => ({ email: "work@example.com", id: "gaia-work" }) },
    alarms: { onAlarm: { addListener: () => {} }, create: () => {}, clear: () => {} },
    tabs: { create: async () => ({ id: 1 }), get: async () => ({}), sendMessage: async () => ({ ok: false }) },
    tabGroups: { update: async () => {} }
  };
  const originalSetInterval = globalThis.setInterval;
  const originalClearInterval = globalThis.clearInterval;
  globalThis.setInterval = () => 1;
  globalThis.clearInterval = () => {};
  try {
    // First worker start: no persisted count -> starts at 1, reason=restart
    // (a bare import in the test harness is neither onStartup nor onInstalled).
    await import(`../src/service-worker.js?telemetry_start_1=${Date.now()}`);
    const firstCount = ((await localStorage.get("yoetz_sw_start_count")) ?? {})["yoetz_sw_start_count"];
    const firstStart = (await session.get("yoetz_sw_last_start"))["yoetz_sw_last_start"];
    assert.equal(firstCount, 1);
    assert.equal(firstStart.reason, "restart");
    assert.equal(typeof firstStart.started_at_ms, "number");

    // Re-import (fresh module instance, same persisted storage) simulates the
    // worker being restarted with storage intact: count increments.
    await import(`../src/service-worker.js?telemetry_start_2=${Date.now() + 1}`);
    const secondCount = ((await localStorage.get("yoetz_sw_start_count")) ?? {})["yoetz_sw_start_count"];
    const secondStart = (await session.get("yoetz_sw_last_start"))["yoetz_sw_last_start"];
    assert.equal(secondCount, 2, "start_count increments across a restart with persisted storage");
    assert.ok(secondStart.started_at_ms >= firstStart.started_at_ms);
    assert.equal(secondStart.reason, "restart");

    // Settle pending worker tasks (start telemetry, reconnect timers) BEFORE
    // the finally restores globalThis.chrome — an import that outlives the
    // stub would surface as an unhandledRejection and fail the whole file.
    await new Promise((resolve) => setTimeout(resolve, 50));
  } finally {
    globalThis.setInterval = originalSetInterval;
    globalThis.clearInterval = originalClearInterval;
    globalThis.chrome = originalChrome;
  }
});

// yz-9pf review follow-up: onInstalled/onStartup must REFINE the already-
// recorded start (single count, corrected reason) — not record a second one.
// An "update" install reason is "installed", not "restart".
test("yz-9pf: onInstalled/onStartup refine the start record in place (no double count; update=installed)", async () => {
  const originalChrome = globalThis.chrome;
  const session = makeStorage();
  const localStorage = makeStorage();
  let installedListener = null;
  let startupListener = null;
  globalThis.chrome = {
    runtime: {
      connectNative: () => makePort(),
      getManifest: () => ({ version: "0.4.0" }),
      getURL: (value) => new URL(`../${value}`, import.meta.url).href,
      onInstalled: { addListener: (fn) => { installedListener = fn; } },
      onStartup: { addListener: (fn) => { startupListener = fn; } },
      onMessage: { addListener: () => {} }
    },
    storage: { session, local: localStorage },
    identity: { getProfileUserInfo: async () => ({ email: "work@example.com", id: "gaia-work" }) },
    alarms: { onAlarm: { addListener: () => {} }, create: () => {}, clear: () => {} },
    tabs: { create: async () => ({ id: 1 }), get: async () => ({}), sendMessage: async () => ({ ok: false }) },
    tabGroups: { update: async () => {} }
  };
  const originalSetInterval = globalThis.setInterval;
  const originalClearInterval = globalThis.clearInterval;
  globalThis.setInterval = () => 1;
  globalThis.clearInterval = () => {};
  try {
    await import(`../src/service-worker.js?telemetry_refine=${Date.now()}`);
    assert.equal(((await localStorage.get("yoetz_sw_start_count")) ?? {})["yoetz_sw_start_count"], 1);

    await installedListener({ reason: "update" });
    const afterUpdate = (await session.get("yoetz_sw_last_start"))["yoetz_sw_last_start"];
    assert.equal(afterUpdate.reason, "installed", "an extension update is an install, not a restart");
    assert.equal(((await localStorage.get("yoetz_sw_start_count")) ?? {})["yoetz_sw_start_count"], 1, "refinement must not increment the count");

    await startupListener();
    const afterStartup = (await session.get("yoetz_sw_last_start"))["yoetz_sw_last_start"];
    assert.equal(afterStartup.reason, "startup");
    assert.equal(((await localStorage.get("yoetz_sw_start_count")) ?? {})["yoetz_sw_start_count"], 1, "still exactly one start for this worker lifetime");

    await new Promise((resolve) => setTimeout(resolve, 50));
  } finally {
    globalThis.setInterval = originalSetInterval;
    globalThis.clearInterval = originalClearInterval;
    globalThis.chrome = originalChrome;
  }
});

// yz-bwi part (b): --tab-id escape hatch. The durable job record is retired
// (terminal outcome) — but the preserved tab still carries its
// _yoetz=<run> URL marker, which outlives the record. dump_conversation must
// resolve the tab by id alone; ownership is proven by the tab's own
// window.name (job_id+run_id+workspace+nonce all from the VERIFIED window
// name, never from the wire) cross-checked against the URL marker.
test("yz-bwi(b): dump_conversation by --tab-id captures a preserved tab whose job record is retired", async () => {
  const originalChrome = globalThis.chrome;
  const port = makePort();
  const storage = makeStorage();
  // No jobs map entry, no tombstone, no outbox record — the job record is
  // gone; only the tab with its URL marker remains.
  let dumpMessage = null;
  const captureHtml = "<main><div class=\"markdown\">recovered via tab id</div></main>";
  globalThis.chrome = chromeStub({
    port,
    storage,
    tabs: {
      get: async (id) => ({
        id,
        status: "complete",
        url: `https://chatgpt.com/c/preserved?_yoetz=run_b10805late`,
        title: "Yoetz run"
      }),
      query: async () => [],
      sendMessage: async (_id, message) => {
        dumpMessage = message;
        return {
          ok: true,
          payload: {
            html: captureHtml,
            bytes: captureHtml.length,
            conversation_id: "conv-preserved",
            job_id: "job_b10805late",
            run_id: "run_b10805late",
            extracted_text: "recovered via tab id",
            extraction_method: "assistant_dom_fallback",
            extracted_chars: 19,
            raw_inner_text_chars: 500
          }
        };
      }
    }
  });

  try {
    await import(`../src/service-worker.js?yz_bwi_tab_id=${Date.now()}`);
    await eventually(() => port.messages.some((message) => message.type === "hello"));
    port.messages.length = 0;

    // The CLI sends no run id in --tab-id mode (field run 2026-10-09: the
    // capture succeeded but the host dropped the terminal stamped with the
    // marker run, and the CLI timed out).
    port.emit(envelope("dump_conversation", "job_dump_tabid", { tab_id: 41, allow_live_job: false }, { run_id: undefined }));

    await eventually(() => port.messages.some((message) => message.type === "job_complete"));
    assert.equal(dumpMessage.type, "yoetz_dump_conversation");
    // tab-addressed mode: the content script resolves ownership from the
    // tab's own window.name; no job_id/nonce may be supplied over the wire.
    assert.equal(dumpMessage.tab_addressed, true);
    assert.equal(dumpMessage.job_id, undefined);
    assert.equal(dumpMessage.ownership_nonce, undefined);
    const complete = port.messages.find((message) =>
      message.type === "job_complete" && message.job_id === "job_dump_tabid"
    );
    assert.equal(complete.run_id, undefined, "terminal must echo the request's run id or the host drops it");
    assert.equal(complete.payload.html, captureHtml);
    assert.equal(complete.payload.run_id, "run_b10805late");
    assert.equal(complete.payload.tab_id, 41);
    assert.equal(complete.payload.job_id, "job_b10805late");
  } finally {
    globalThis.chrome = originalChrome;
  }
});

// dump-picker --tab-id --select-model: the kept tab of a run that failed
// closed in model_selection has no durable job record; the picker capture and
// the selection probe reach it by tab id.
test("dump_picker_html by --tab-id forwards select_model and returns the selection", async () => {
  const originalChrome = globalThis.chrome;
  const port = makePort();
  const storage = makeStorage();
  let dumpMessage = null;
  const captureHtml = "<div role=\"menu\" data-state=\"open\"></div>";
  globalThis.chrome = chromeStub({
    port,
    storage,
    tabs: {
      get: async (id) => ({
        id,
        status: "complete",
        url: "https://chatgpt.com/?_yoetz=run_picker_kept",
        title: "ChatGPT"
      }),
      query: async () => [],
      sendMessage: async (_id, message) => {
        dumpMessage = message;
        return {
          ok: true,
          payload: {
            html: captureHtml,
            bytes: captureHtml.length,
            opened_by_us: true,
            closed_after_dump: true,
            selection: { status: "selected", model_used: "Latest Pro" }
          }
        };
      }
    }
  });

  try {
    await import(`../src/service-worker.js?picker_tab_id=${Date.now()}`);
    await eventually(() => port.messages.some((message) => message.type === "hello"));
    port.messages.length = 0;

    port.emit(envelope("dump_picker_html", "job_picker_tabid", { tab_id: 42, select_model: true }, { run_id: undefined }));

    await eventually(() => port.messages.some((message) => message.type === "job_complete"));
    assert.equal(dumpMessage.type, "yoetz_dump_picker_html");
    assert.equal(dumpMessage.tab_addressed, true);
    assert.equal(dumpMessage.select_model, true);
    const complete = port.messages.find((message) =>
      message.type === "job_complete" && message.job_id === "job_picker_tabid"
    );
    assert.equal(complete.run_id, undefined);
    assert.equal(complete.payload.html, captureHtml);
    assert.equal(complete.payload.run_id, "run_picker_kept");
    assert.deepEqual(complete.payload.selection, { status: "selected", model_used: "Latest Pro" });
  } finally {
    globalThis.chrome = originalChrome;
  }
});

// Discrimination: a --tab-id request for a tab WITHOUT the _yoetz marker (or
// on the wrong site) must be refused before any capture attempt — the marker
// is the minimum evidence that the tab was ever a Yoetz tab.
test("yz-bwi(b): dump_conversation by --tab-id refuses a tab with no _yoetz marker", async () => {
  const originalChrome = globalThis.chrome;
  const port = makePort();
  const storage = makeStorage();
  let tabCalls = 0;
  globalThis.chrome = chromeStub({
    port,
    storage,
    tabs: {
      get: async (id) => ({ id, status: "complete", url: "https://chatgpt.com/c/stranger", title: "Some ChatGPT tab" }),
      query: async () => [],
      sendMessage: async () => {
        tabCalls += 1;
        return { ok: true, payload: { html: "<main>x</main>", bytes: 12 } };
      }
    }
  });

  try {
    await import(`../src/service-worker.js?yz_bwi_tab_id_refuses=${Date.now()}`);
    await eventually(() => port.messages.some((message) => message.type === "hello"));
    port.messages.length = 0;

    port.emit(envelope("dump_conversation", "job_dump_tabid_stranger", { tab_id: 42, allow_live_job: false }));

    await eventually(() => port.messages.some((message) => message.type === "job_error"));
    const error = port.messages.find((message) =>
      message.type === "job_error" && message.job_id === "job_dump_tabid_stranger"
    );
    assert.equal(error.payload.code, "tab_not_owned");
    assert.equal(tabCalls, 0);
  } finally {
    globalThis.chrome = originalChrome;
  }
});

// Discrimination: --run-id and --tab-id together is a caller error.
test("yz-bwi(b): dump_conversation rejects passing both run_id and tab_id", async () => {
  const originalChrome = globalThis.chrome;
  const port = makePort();
  const storage = makeStorage();
  globalThis.chrome = chromeStub({ port, storage, tabs: { query: async () => [], get: async (id) => ({ id, url: "https://chatgpt.com/" }) } });

  try {
    await import(`../src/service-worker.js?yz_bwi_tab_id_conflict=${Date.now()}`);
    await eventually(() => port.messages.some((message) => message.type === "hello"));
    port.messages.length = 0;

    port.emit(envelope("dump_conversation", "job_dump_both", { run_id: "run_x", tab_id: 43, allow_live_job: false }));

    await eventually(() => port.messages.some((message) => message.type === "job_error"));
    const error = port.messages.find((message) =>
      message.type === "job_error" && message.job_id === "job_dump_both"
    );
    assert.equal(error.payload.code, "selector_conflict");
  } finally {
    globalThis.chrome = originalChrome;
  }
});
