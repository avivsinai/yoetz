import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { JSDOM } from "jsdom";
import {
  readPickerState,
  readResponseFinality,
  extractResponseText,
  isNeonModelRow,
  extractResponse,
  isErrorAnswer
} from "../src/gemini-dom.js";

const FIX = new URL("./fixtures/", import.meta.url);
function load(rel) {
  return new JSDOM(readFileSync(new URL(rel, FIX), "utf8")).window.document;
}

// --- Picker readers (real captures) -----------------------------------------

test("picker reader: s2 has Neon checked and thinking Low checked", () => {
  const doc = load("gemini-picker/s2-picker-open.html");
  const state = readPickerState(doc);
  assert.equal(state.checked_model?.title, "Deeper analysis");
  assert.equal(state.checked_model?.sublabel, "4 Neon");
  assert.equal(state.checked_model?.checked, true);
  // Thinking Low is pre-checked; the driver must switch it to High.
  assert.match(state.checked_thinking?.title ?? "", /^low/i);
  const neonRow = [...doc.querySelectorAll("gem-menu-item[role='menuitemradio'][data-mode-id]")].find(isNeonModelRow);
  assert.ok(neonRow, "Neon model row is found by exact sublabel 4 Neon");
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

test("finality: g2-settled is final", () => {
  const doc = load("gemini-conversation/g2-settled.html");
  assert.equal(readResponseFinality(doc).final, true);
});

test("finality: s7 error turn never completes (busy + pending)", () => {
  const doc = load("gemini-conversation/s7-error-turn.html");
  const f = readResponseFinality(doc);
  assert.equal(f.pending, true);
  assert.equal(f.footer_complete, false);
  assert.equal(f.final, false);
});

test("finality: s8 three failed turns never completes", () => {
  const doc = load("gemini-conversation/s8-three-failed-turns.html");
  assert.equal(readResponseFinality(doc).final, false);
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

test("extract: s7 error turn yields no final text", () => {
  const doc = load("gemini-conversation/s7-error-turn.html");
  const result = extractResponse(doc);
  assert.equal(result.final, false);
});

// Error rule (a): a no-Stop, not-final error turn (s7) stays busy/pending and
// never reaches finality, so the bounded 45 s wait fails typed instead of
// burning the whole recipe timeout.
test("error rule (a): s7 latest turn is not final and not an error answer", () => {
  const doc = load("gemini-conversation/s7-error-turn.html");
  const result = extractResponse(doc);
  assert.equal(result.final, false);
  assert.equal(result.is_generating, true);
  assert.equal(result.error_answer, false);
});

// Error rule (b): a structurally-final error turn (s8 turn 0, read as a
// single-turn page) is rejected by whole-answer equality, never status ok.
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

// --- Attachment (real captures) ----------------------------------------------

test("attachment: g2-uploading has a chip with a spinner (not ready)", () => {
  const doc = load("gemini-attachment/g2-uploading.html");
  const chip = doc.querySelector("uploader-file-preview");
  assert.ok(chip, "chip present while uploading");
  assert.ok(chip.querySelector("mat-spinner"), "spinner present => still uploading");
});

test("attachment: g2-file-attached has a chip with no spinner (ready)", () => {
  const doc = load("gemini-attachment/g2-file-attached.html");
  const chip = doc.querySelector("uploader-file-preview");
  assert.ok(chip, "chip present");
  assert.equal(chip.querySelector("mat-spinner"), null, "spinner gone => attached");
  assert.match(chip.textContent, /yoetz-capture-test/);
});
