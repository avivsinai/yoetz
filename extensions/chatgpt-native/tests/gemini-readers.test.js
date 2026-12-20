import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { JSDOM } from "jsdom";
import {
  configureModelState,
  readPickerState,
  readResponseFinality,
  extractResponseText,
  isNeonModelRow,
  extractResponse,
  isErrorAnswer,
  sendAcceptanceBaseline,
  uploadedFilesInLastUserTurn
} from "../src/gemini-dom.js";

const FIX = new URL("./fixtures/", import.meta.url);
function load(rel) {
  return new JSDOM(readFileSync(new URL(rel, FIX), "utf8")).window.document;
}

// --- Picker readers (real captures) -----------------------------------------

// 2026-12-20: the sublabel dropped its version ("4 Neon" became "Neon") and
// run 20261220T075304Z_a7270d failed closed with "mode is unavailable".
for (const [fixture, sublabel] of [
  ["s2-picker-open.html", "4 Neon"],
  ["s3-picker-thinking-open-2026-12-20.html", "Neon"]
]) test(`picker reader: ${fixture} has Neon checked and thinking Low checked`, () => {
  const doc = load(`gemini-picker/${fixture}`);
  const state = readPickerState(doc);
  assert.equal(state.checked_model?.title, "Deeper analysis");
  assert.equal(state.checked_model?.sublabel, sublabel);
  assert.equal(state.checked_model?.checked, true);
  // Thinking Low is pre-checked; the driver must switch it to High.
  assert.match(state.checked_thinking?.title ?? "", /^low/i);
  const neonRow = [...doc.querySelectorAll("gem-menu-item[role='menuitemradio'][data-mode-id]")].find(isNeonModelRow);
  assert.ok(neonRow, `Neon model row is found by its sublabel ${sublabel}`);
  assert.equal(isNeonModelRow(neonRow), true);
});

test("picker reader: s2b exposes Low/Medium/High thinking rows", () => {
  const doc = load("gemini-picker/s2b-picker-thinking-open.html");
  const state = readPickerState(doc);
  const labels = state.thinking.map((t) => t.title.toLowerCase());
  assert.ok(labels.some((l) => l.startsWith("low")));
  assert.ok(labels.some((l) => l.startsWith("medium")));
  assert.ok(labels.some((l) => l.startsWith("high")));
  // Low is still the checked one in the capture.
  assert.match(state.checked_thinking?.title ?? "", /^low/i);
});

// --- Finality readers (real captures) ---------------------------------------

test("finality: g1-settled is final (no stop, aria-busy false, footer complete)", () => {
  const doc = load("gemini-conversation/g1-settled.html");
  const f = readResponseFinality(doc);
  assert.equal(f.has_response, true);
  assert.equal(f.stop_present, false);
  assert.equal(f.aria_busy, "false");
  assert.equal(f.footer_complete, true);
  assert.equal(f.final, true);
});

test("finality: g1-generating is not final (stop present, no response yet)", () => {
  const doc = load("gemini-conversation/g1-generating.html");
  const f = readResponseFinality(doc);
  assert.equal(f.stop_present, true);
  assert.equal(f.final, false);
});

test("finality: s7 error turn never completes (busy + pending)", () => {
  const doc = load("gemini-conversation/s7-error-turn.html");
  const f = readResponseFinality(doc);
  assert.equal(f.pending, true);
  assert.equal(f.footer_complete, false);
  assert.equal(f.final, false);
});

// --- Extraction (real captures) ----------------------------------------------

test("extract: g1 answer is the exact expected markdown", () => {
  const doc = load("gemini-conversation/g1-settled.html");
  const expected = "- 2\n- 3\n- 5\n\n```python\nprimes = [2, 3, 5]\nprint(primes)\n```\n\nWant me to show how to generate prime numbers up to a given limit in Python?";
  assert.equal(extractResponseText(doc), expected);
  const result = extractResponse(doc);
  assert.equal(result.method, "response_dom");
  assert.equal(result.final, true);
  assert.equal(result.is_generating, false);
});

test("extract: g2 answer is the exact expected markdown with a table separator row", () => {
  const doc = load("gemini-conversation/g2-settled.html");
  const expected = "The attached file is a harmless test fixture for a DOM capture that includes a short description and a simple Rust code snippet printing \"yoetz capture test\".\n\n| Attribute | Value |\n| --- | --- |\n| Name | yoetz-capture-test.md |\n| Format | Markdown (.md) |";
  assert.equal(extractResponseText(doc), expected);
});

test("error rule (a) clock: error_turn trips only after the wait elapses (mock Date)", (t) => {
  const doc = load("gemini-conversation/s7-error-turn.html");
  // s7 latest turn: response present, no Stop, not final => stuck.
  const t0 = 1_000_000;
  t.mock.timers.enable({ apis: ["Date"], now: t0 });
  const first = extractResponse(doc);
  assert.equal(first.error_turn, false, "first stuck read starts the clock");
  t.mock.timers.setTime(t0 + 1000);
  const early = extractResponse(doc);
  assert.equal(early.error_turn, false, "still within the wait window");
  t.mock.timers.setTime(t0 + 46000);
  const late = extractResponse(doc);
  assert.equal(late.error_turn, true, "error_turn once the wait has elapsed");
  assert.equal(late.final, false);
  // A fresh element whose clock has not yet started does not trip even when the
  // wait has already elapsed for a different element (clock is per-element).
  const doc2 = load("gemini-conversation/s7-error-turn.html");
  t.mock.timers.setTime(t0);
  const fresh = extractResponse(doc2);
  assert.equal(fresh.error_turn, false, "fresh element starts its own clock");
  t.mock.timers.setTime(t0 + 46000);
  const later = extractResponse(doc2);
  assert.equal(later.error_turn, true, "second element trips after its own wait");
});

// Error rule (b): a structurally-final error turn (s8 turn 0, read as a
// single-turn page) is rejected by whole-answer equality, never status ok.
test("error rule (b): s8 turn 0 alone is structurally final but flagged error_answer", () => {
  const doc = load("gemini-conversation/s8-three-failed-turns.html");
  const responses = [...doc.querySelectorAll("model-response")];
  responses[1].remove();
  responses[2].remove();
  assert.equal(readResponseFinality(doc).final, true);
  const result = extractResponse(doc);
  assert.equal(result.error_answer, true);
  assert.equal(result.final, false);
  assert.equal(isErrorAnswer(result.text), true);
});

// --- Attachment readers (real captures) --------------------------------------

test("attachment readers count the attached composer chip and the sent user-turn file", () => {
  const attached = load("gemini-attachment/g2-file-attached.html");
  assert.equal(sendAcceptanceBaseline(attached).attachment_count, 1);
  const generating = load("gemini-conversation/g2-generating.html");
  assert.equal(uploadedFilesInLastUserTurn(generating), 1);
});

test("inline picker reads checked High after opening the submenu without selecting a radio", async () => {
  const doc = load("gemini-picker/inline-mode.html");
  const expanded = load("gemini-picker/inline-thinking.html");
  const trigger = doc.querySelector("button[data-test-id='bard-mode-menu-button']");
  assert.equal(readPickerState(doc).checked_thinking, null);
  const submenu = doc.querySelector("gem-menu-item[aria-haspopup='true']");
  const clicks = [];
  doc.addEventListener("click", (event) => {
    if (event.target.matches("[role=menuitemradio]")) clicks.push(event.target.textContent);
  });
  submenu.addEventListener("click", () => {
    submenu.setAttribute("aria-expanded", "true");
    submenu.after(expanded.getElementById(submenu.getAttribute("aria-controls")));
  });
  doc.addEventListener("keydown", (event) => {
    if (event.key === "Escape") trigger.setAttribute("aria-expanded", "false");
  });
  const result = await configureModelState(doc, { model_selection_timeout_ms: 1000 });
  assert.deepEqual(clicks, [], "reading the checked level must not select it again");
  assert.equal(result.status, "selected", result.warning);
  assert.equal(result.model_used, "Neon High");
});
