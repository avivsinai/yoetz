import assert from "node:assert/strict";
import test from "node:test";
import { JSDOM } from "jsdom";
import {
  configureModelState,
  uploadFile,
  insertPrompt,
  clickSend,
  sendAcceptanceBaseline,
  waitForSendAccepted,
  extractResponse,
  isResponseGenerating,
  confirmGenerationStopped
} from "../src/gemini-dom.js";
import { geminiSiteAdapter } from "../src/sites/gemini.js";

// A scripted Gemini page: jsdom document + click handlers that simulate the
// Angular menu/upload/send behavior the driver depends on. Every driver
// mutation is followed by a structural DOM change, so the driver's re-read is
// exercised for real. Nothing here is a captured live state; the live captures
// are the gemini-* fixtures exercised by gemini-readers.test.js.

function makePickerPage({ initialThinking = "low", lazyThinking = false } = {}) {
  const dom = new JSDOM(`<!DOCTYPE html><html><body>
    <button data-test-id="bard-mode-menu-button" aria-expanded="false">Everyday help</button>
    <div id="menu-host"></div>
    <rich-textarea><div class="ql-editor ql-blank" contenteditable="true" role="textbox"></div></rich-textarea>
  </body></html>`, { url: "https://gemini.google.com/app" });
  const doc = dom.window.document;
  const trigger = doc.querySelector("[data-test-id='bard-mode-menu-button']");
  const host = doc.getElementById("menu-host");

  const state = { model: lazyThinking ? "auto" : "everyday", thinking: initialThinking, open: false, thinkingOpen: false };

  function renderMenu() {
    host.innerHTML = "";
    // The trigger chip reflects the selected model, as real Gemini does.
    const chip = { everyday: "Everyday help", neon: "Deeper analysis 4 Neon" }[state.model] ?? state.model;
    trigger.textContent = chip;
    trigger.innerText = chip;
    if (!state.open) { trigger.setAttribute("aria-expanded", "false"); return; }
    trigger.setAttribute("aria-expanded", "true");
    // Mode menu (gem-menu #1): model rows + the thinking-submenu trigger.
    const modeMenu = doc.createElement("gem-menu");
    const models = [
      { id: "a0", label: "Auto", sub: "Adapts to your needs", key: "auto" },
      { id: "a1", label: "Everyday help", sub: "4 Hydrogen", key: "everyday" },
      { id: "b2", label: "Deeper analysis", sub: "4 Neon", key: "neon" }
    ];
    for (const m of models) {
      const el = doc.createElement("gem-menu-item");
      el.setAttribute("role", "menuitemradio");
      el.setAttribute("data-mode-id", m.id);
      el.setAttribute("aria-checked", String(state.model === m.key));
      el.innerHTML = `<span class="label">${m.label}</span><div class="sublabel">${m.sub}</div>`;
      el.addEventListener("click", () => { state.model = m.key; state.open = false; state.thinkingOpen = false; renderMenu(); });
      modeMenu.appendChild(el);
    }
    // Thinking-level submenu trigger (aria-haspopup), as in capture s2.
    const trig = doc.createElement("gem-menu-item");
    trig.setAttribute("role", "menuitem");
    trig.setAttribute("aria-haspopup", "true");
    trig.setAttribute("aria-expanded", String(state.thinkingOpen));
    trig.innerHTML = `<span class="label">Thinking level</span>`;
    trig.addEventListener("click", () => { state.thinkingOpen = true; renderMenu(); });
    modeMenu.appendChild(trig);
    host.appendChild(modeMenu);
    // Thinking submenu (gem-menu #2): exactly 3 thinking rows, no model rows.
    // The inline picker mounts the rows only while the submenu is open.
    if (lazyThinking && !state.thinkingOpen) return;
    const subMenu = doc.createElement("gem-menu");
    for (const lvl of ["low", "medium", "high"]) {
      const t = doc.createElement("gem-menu-item");
      t.setAttribute("role", "menuitemradio");
      t.setAttribute("aria-checked", String(state.thinking === lvl));
      t.innerHTML = `<span class="label">${lvl[0].toUpperCase() + lvl.slice(1)}</span>`;
      t.addEventListener("click", () => { state.thinking = lvl; state.open = false; state.thinkingOpen = false; renderMenu(); });
      subMenu.appendChild(t);
    }
    host.appendChild(subMenu);
  }
  trigger.addEventListener("click", () => { state.open = !state.open; renderMenu(); });
  // Escape closes.
  doc.addEventListener("keydown", (e) => { if (e.key === "Escape") { state.open = false; state.thinkingOpen = false; renderMenu(); } });
  renderMenu();
  return { dom, doc, state, trigger };
}

test("configureModelState selects Neon and switches thinking Low -> High", async () => {
  const { doc, state } = makePickerPage({ initialThinking: "low" });
  const result = await configureModelState(doc, { model_selection_timeout_ms: 2000 });
  assert.equal(state.model, "neon", "Neon model selected");
  assert.equal(state.thinking, "high", "thinking switched Low -> High");
  assert.equal(result.status, "selected", JSON.stringify(result));
  assert.equal(result.requested_model, "neon-high");
  assert.equal(result.model_used, "Neon High");
  assert.equal(result.neonVerified, true);
  assert.equal(result.highVerified, true);
  assert.equal(result.menuClosed, true);
  assert.equal(geminiSiteAdapter.isAcceptableModelSelection(result), true, JSON.stringify(result));
});

test("configureModelState is acceptable when Neon High is already selected", async () => {
  const page = makePickerPage({ initialThinking: "high" });
  page.state.model = "neon";
  const result = await configureModelState(page.doc, { model_selection_timeout_ms: 2000 });
  assert.equal(page.state.thinking, "high");
  assert.equal(result.status, "selected", JSON.stringify(result));
  assert.equal(geminiSiteAdapter.isAcceptableModelSelection(result), true, JSON.stringify(result));
});

test("configureModelState verifies Neon High from Auto after the submenu unmounts", async () => {
  const { doc, state } = makePickerPage({ lazyThinking: true });
  const result = await configureModelState(doc, { model_selection_timeout_ms: 1000 });
  assert.equal(result.status, "selected", result.warning);
  assert.equal(result.model_used, "Neon High");
  assert.equal(state.model, "neon");
  assert.equal(state.thinking, "high");
  assert.equal(state.open, false);
});

function makeUploadPage() {
  const dom = new JSDOM(`<!DOCTYPE html><html><body>
    <div data-test-id="uploader-images-files-button-advanced"><input type="file" accept="*/*"></div>
    <div id="chip-host"></div>
    <rich-textarea><div class="ql-editor ql-blank" contenteditable="true" role="textbox"></div></rich-textarea>
    <div data-test-id="send-button-container"><button aria-label="Send message"></button></div>
  </body></html>`, { url: "https://gemini.google.com/app" });
  const doc = dom.window.document;
  const input = doc.querySelector("input[type='file']");
  const chipHost = doc.getElementById("chip-host");
  // jsdom's HTMLInputElement validates `files` as a real FileList and there is
  // no jsdom DataTransfer. Redefine `files` as a plain writable own-property so
  // the driver's `input.files = transfer.files` assignment works under jsdom;
  // the change event below still drives the chip.
  Object.defineProperty(input, "files", { writable: true, configurable: true, value: null });
  // On change: show a chip with a spinner, then (on next microtask tick the
  // test controls) remove the spinner to simulate upload completion.
  let complete = false;
  input.addEventListener("change", () => {
    chipHost.innerHTML = `<uploader-file-preview>${complete ? "yoetz-capture-test" : "<mat-spinner></mat-spinner>"}</uploader-file-preview>`;
  });
  return {
    doc,
    finishUpload() {
      complete = true;
      chipHost.innerHTML = `<uploader-file-preview>yoetz-capture-test</uploader-file-preview>`;
    }
  };
}

test("uploadFile waits for the chip spinner to clear before resolving", async () => {
  const page = makeUploadPage();
  // jsdom has no DataTransfer constructor for files; stub it.
  globalThis.DataTransfer = class { constructor() { const self=this; this.files=[]; this.items={ add(f){ self.files.push(f); } }; } };
  const file = new (class { constructor() { this.name = "yoetz-capture-test.md"; } })();
  const pending = uploadFile(page.doc, file, { timeoutMs: 2000, stallTimeoutMs: 3000 });
  // Chip should appear with a spinner; finish after a tick.
  await new Promise((r) => setTimeout(r, 50));
  page.finishUpload();
  const result = await pending;
  assert.equal(result, true);
});

test("uploadFile fails typed when the chip never proves attached", async () => {
  const page = makeUploadPage();
  globalThis.DataTransfer = class { constructor() { const self=this; this.files=[]; this.items={ add(f){ self.files.push(f); } }; } };
  const file = new (class { constructor() { this.name = "x.md"; } })();
  await assert.rejects(
    uploadFile(page.doc, file, { timeoutMs: 200, stallTimeoutMs: 300 }),
    (error) => error?.code === "attachment_stalled"
  );
});

function makeConversationPage() {
  const dom = new JSDOM(`<!DOCTYPE html><html><body>
    <rich-textarea><div class="ql-editor ql-blank" contenteditable="true" role="textbox"></div></rich-textarea>
    <div data-test-id="send-button-container"><button aria-label="Send message"></button></div>
    <div id="turns"></div>
  </body></html>`, { url: "https://gemini.google.com/app" });
  const doc = dom.window.document;
  const editor = doc.querySelector(".ql-editor");
  // execCommand stub writes the text into the editor (Quill behavior).
  doc.execCommand = (_cmd, _ui, value) => {
    editor.textContent = value;
    editor.innerText = value;
    editor.classList.remove("ql-blank");
    return true;
  };
  doc.getSelection = () => ({ removeAllRanges() {}, addRange() {} });
  doc.createRange = () => ({ selectNodeContents() {} });
  const turns = doc.getElementById("turns");
  const sendBtn = doc.querySelector("button[aria-label='Send message']");
  sendBtn.addEventListener("click", () => {
    // Simulate the user turn + a generating response with a Stop control.
    turns.innerHTML = `
      <user-query>prompt</user-query>
      <model-response>
        <message-content><div class="markdown" aria-busy="true"><p>partial</p></div></message-content>
        <div class="response-footer"></div>
      </model-response>`;
    const stop = doc.createElement("button");
    stop.setAttribute("aria-label", "Stop response");
    stop.id = "stop-btn";
    doc.body.appendChild(stop);
  });
  return {
    dom,
    doc,
    settle() {
      // Response completes: busy=false, footer complete, Stop removed.
      const md = doc.querySelector(".markdown");
      md.setAttribute("aria-busy", "false");
      md.innerHTML = "<p>The answer is 5.</p>";
      doc.querySelector(".response-footer").setAttribute("class", "response-footer complete");
      const mr = doc.querySelector("model-response");
      if (!mr.querySelector("message-actions")) {
        const actions = doc.createElement("message-actions");
        mr.appendChild(actions);
      }
      doc.getElementById("stop-btn")?.remove();
    }
  };
}

test("insertPrompt ignores a conversation tab title that mentions rate limit", async () => {
  const dom = new JSDOM(`<!DOCTYPE html><html><head><title>Rate limit design - Gemini</title></head><body>
    <rich-textarea><div class="ql-editor ql-blank" contenteditable="true" role="textbox"></div></rich-textarea>
    <div data-test-id="send-button-container"><button aria-label="Send message"></button></div>
  </body></html>`, { url: "https://gemini.google.com/app/abc123" });
  const doc = dom.window.document;
  const editor = doc.querySelector(".ql-editor");
  doc.execCommand = (_cmd, _ui, value) => {
    editor.innerHTML = `<p>${value}</p>`;
    editor.classList.remove("ql-blank");
    return true;
  };
  doc.getSelection = () => ({ removeAllRanges() {}, addRange() {} });
  doc.createRange = () => ({ selectNodeContents() {} });
  // A composer is present, so the chat title must NOT be classified as a
  // rate-limit wall: insertPrompt resolves instead of throwing rate_limited.
  await insertPrompt(doc, "hello");
  assert.equal(editor.textContent, "hello");
});

test("insertPrompt accepts a multi-line prompt (Quill per-line <p> blocks)", async () => {
  const dom = new JSDOM(`<!DOCTYPE html><html><body>
    <rich-textarea><div class="ql-editor ql-blank" contenteditable="true" role="textbox"></div></rich-textarea>
    <div data-test-id="send-button-container"><button aria-label="Send message"></button></div>
  </body></html>`, { url: "https://gemini.google.com/app" });
  const doc = dom.window.document;
  const editor = doc.querySelector(".ql-editor");
  // Quill holds each line in its own <p>; textContent then joins blocks with
  // no separator ("line one\nline two" -> "line oneline two").
  doc.execCommand = (_cmd, _ui, value) => {
    editor.innerHTML = String(value).split("\n").map((line) => `<p>${line}</p>`).join("");
    editor.classList.remove("ql-blank");
    return true;
  };
  doc.getSelection = () => ({ removeAllRanges() {}, addRange() {} });
  doc.createRange = () => ({ selectNodeContents() {} });
  // Must NOT throw prompt_insert_unverified on a two-line bundle prompt.
  await insertPrompt(doc, "line one\nline two");
  assert.equal(editor.querySelectorAll("p").length, 2);
});

test("send + extract: generating is not final, settled is final with the answer", async () => {
  const page = makeConversationPage();
  await insertPrompt(page.doc, "What is 2+3?");
  const baseline = sendAcceptanceBaseline(page.doc);
  await clickSend(page.doc, { timeoutMs: 2000 });
  // Generating: a response is present and Stop is shown.
  assert.equal(isResponseGenerating(page.doc), true);
  const accepted = await waitForSendAccepted(page.doc, baseline, { timeoutMs: 2000 });
  assert.equal(accepted.accepted, true);
  const midExtraction = extractResponse(page.doc);
  assert.equal(midExtraction.final, false, "generating response is not final");
  // Settle and re-extract.
  page.settle();
  assert.equal(isResponseGenerating(page.doc), false);
  const finalExtraction = extractResponse(page.doc);
  assert.equal(finalExtraction.final, true, "settled response is final");
  assert.match(finalExtraction.text, /answer is 5/);
});

test("confirmGenerationStopped reports idle once Stop is gone", async () => {
  const page = makeConversationPage();
  await insertPrompt(page.doc, "hi");
  await clickSend(page.doc, { timeoutMs: 2000 });
  assert.equal(isResponseGenerating(page.doc), true);
  // Stop click handler: simulate Gemini halting generation.
  const stop = page.doc.getElementById("stop-btn");
  stop.addEventListener("click", () => page.settle());
  const result = await confirmGenerationStopped(page.doc, { timeoutMs: 2000 });
  assert.equal(result.stopped, true);
  assert.equal(result.confirmed_idle, true);
});


test("waitForSendAccepted fails typed when the user turn shows fewer uploaded files than sent", async (t) => {
  const dom = new JSDOM(`<!DOCTYPE html><html><body>
    <rich-textarea><div class="ql-editor ql-blank" contenteditable="true" role="textbox"></div></rich-textarea>
    <div id="turns"></div>
  </body></html>`, { url: "https://gemini.google.com/app" });
  const doc = dom.window.document;
  // Two files were uploaded: baseline composer holds two chips.
  const chipHost = doc.createElement("div");
  chipHost.innerHTML = "<uploader-file-preview>a.md</uploader-file-preview><uploader-file-preview>b.md</uploader-file-preview>";
  doc.body.appendChild(chipHost);
  const baseline = sendAcceptanceBaseline(doc);
  assert.equal(baseline.attachment_count, 2);
  // After send: composer chips gone, the user turn holds only ONE uploaded-file.
  chipHost.remove();
  doc.getElementById("turns").innerHTML = `
    <user-query>prompt<span data-test-id="uploaded-file">a.md</span></user-query>
    <model-response><message-content><div class="markdown" aria-busy="true"><p>partial</p></div></message-content></model-response>`;
  t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: 1_000_000 });
  const pending = waitForSendAccepted(doc, baseline, { timeoutMs: 60000 });
  const rejection = assert.rejects(pending, (error) =>
    error?.code === "send_upload_unproven"
      && error?.side_effect_started === true
      && error?.send_committed === true
  );
  // tick() is synchronous in this Node; flush microtasks between ticks so the
  // waitFor polling loop observes the advancing clock until the bound trips.
  for (let i = 0; i < 120; i += 1) {
    t.mock.timers.tick(100);
    await Promise.resolve();
    await Promise.resolve();
  }
  await rejection;
});

test("waitForSendAccepted does not accept the OLD user turn upload on a follow-up", async (t) => {
  const dom = new JSDOM(`<!DOCTYPE html><html><body>
    <rich-textarea><div class="ql-editor ql-blank" contenteditable="true" role="textbox"></div></rich-textarea>
    <div id="turns"></div>
  </body></html>`, { url: "https://gemini.google.com/app/abc" });
  const doc = dom.window.document;
  // Follow-up: one file was uploaded for the NEW prompt; baseline composer chip.
  const chipHost = doc.createElement("div");
  chipHost.innerHTML = "<uploader-file-preview>new.md</uploader-file-preview>";
  doc.body.appendChild(chipHost);
  // The pre-existing conversation already holds ONE user turn with its own file.
  doc.getElementById("turns").innerHTML = `
    <user-query>old prompt<span data-test-id="uploaded-file">old.md</span></user-query>`;
  const baseline = sendAcceptanceBaseline(doc);
  assert.equal(baseline.attachment_count, 1);
  assert.equal(baseline.user_count, 1);
  // After send: composer chip gone, a Stop control appears (generating), but NO
  // new user-query mounts yet. The only user-query is still the OLD turn.
  chipHost.remove();
  const stop = doc.createElement("button");
  stop.setAttribute("aria-label", "Stop response");
  doc.body.appendChild(stop);
  // The old turn's uploaded-file must NOT satisfy the proof: it stays waiting
  // and fails typed after the bound rather than accepting.
  t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: 1_000_000 });
  const pending = waitForSendAccepted(doc, baseline, { timeoutMs: 60000 });
  const rejection = assert.rejects(pending, (error) =>
    error?.code === "send_upload_unproven"
      && error?.side_effect_started === true
      && error?.send_committed === true
  );
  // tick() is synchronous in this Node; flush microtasks between ticks so the
  // waitFor polling loop observes the advancing clock until the bound trips.
  for (let i = 0; i < 120; i += 1) {
    t.mock.timers.tick(100);
    await Promise.resolve();
    await Promise.resolve();
  }
  await rejection;
});
