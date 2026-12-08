// tests/chatgpt-picker-reader.test.js
//
// Fixture-driven reader tests (Wave 1+). Each fixture in
// tests/fixtures/chatgpt-picker/*.html is loaded into jsdom and asserted
// against tests/fixtures/chatgpt-picker/expectations.json. See
// ARCHITECTURE.md ("ChatGPT recipe").

import { readFileSync, readdirSync, existsSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { test } from "node:test";
import assert from "node:assert/strict";
import { JSDOM } from "jsdom";
import { readPicker } from "../src/chatgpt-picker-reader.js";
import { serializePickerMenu } from "../src/picker-serializer.js";

const __dirname = dirname(fileURLToPath(import.meta.url));
const fixturesDir = join(__dirname, "fixtures", "chatgpt-picker");
const expectationsPath = join(fixturesDir, "expectations.json");

const fixtures = existsSync(fixturesDir)
  ? readdirSync(fixturesDir).filter((name) => name.endsWith(".html"))
  : [];

const expectations = existsSync(expectationsPath)
  ? JSON.parse(readFileSync(expectationsPath, "utf8"))
  : {};

for (const name of fixtures) {
  test(`fixture ${name} has exactly one [role="menu"]`, () => {
    const html = readFileSync(join(fixturesDir, name), "utf8");
    const dom = new JSDOM(html);
    const menus = dom.window.document.querySelectorAll('[role="menu"]');
    assert.equal(menus.length, 1, `expected one [role="menu"], found ${menus.length}`);
  });

  const expected = expectations[name];
  if (!expected) continue;

  test(`readPicker on ${name} matches expectations`, () => {
    const html = readFileSync(join(fixturesDir, name), "utf8");
    const dom = new JSDOM(html);
    const read = readPicker(dom.window.document);

    assert.equal(read.shape, expected.shape, "shape");
    assert.equal(read.ready, expected.ready, "ready");

    if (expected.family) {
      assert.equal(read.family.label, expected.family.label, "family.label");
      assert.equal(read.family.checked, expected.family.checked, "family.checked");
      assert.equal(read.family.checkedCount, expected.family.checkedCount, "family.checkedCount");
      assert.deepEqual(read.family.options, expected.family.options, "family.options");
      if (expected.family.latest !== undefined) {
        assert.equal(Boolean(read.family.latestOption), expected.family.latest, "family.latest");
      }
    }
    if (expected.effort) {
      assert.equal(read.effort.label, expected.effort.label, "effort.label");
      assert.equal(read.effort.disabled, expected.effort.disabled, "effort.disabled");
      assert.equal(read.effort.kind, expected.effort.kind, "effort.kind");
      assert.deepEqual(read.effort.options, expected.effort.options, "effort.options");
    }
    if (expected.nav) {
      assert.equal(read.nav.expanded, expected.nav.expanded, "nav.expanded");
    }
  });
}

test("Enterprise Instant fixture scopes its sibling power slider to the active picker", () => {
  const html = readFileSync(join(fixturesDir, "2026-12-07-enterprise-latest-5-6-pro-family-view.html"), "utf8");
  const dom = new JSDOM(html);
  const document = dom.window.document;
  const surface = document.querySelector('[role="menu"]');
  const localSlider = surface.querySelector('[data-model-picker-power-slider] [role="slider"]');
  localSlider.setAttribute("aria-valuenow", "0");
  surface.querySelector('[role="status"]').textContent = "Instant, 1 of 5.";
  const foreign = document.createElement("div");
  foreign.innerHTML = `<div data-effort-header="true">
    <div data-model-picker-power-slider><span role="slider" aria-valuemin="0" aria-valuemax="4" aria-valuenow="0"></span></div>
  </div>`;
  document.body.insertBefore(foreign, surface);
  const foreignSlider = foreign.querySelector('[role="slider"]');

  const read = readPicker(document);

  assert.equal(read.family.label, "Latest");
  assert.equal(read.effort.label, null, "Instant must not be read as an effort tier");
  assert.equal(read.effort.control, localSlider, "use the active surface's sibling power slider, not a foreign slider");
  assert.notEqual(read.effort.control, foreignSlider);
  assert.equal(read.effort.kind, "slider");
  assert.equal(read.ready, true);
});

// Boundary lock: the reader module must contain ZERO layout-dependent
// identifiers. The reader is jsdom-pure; if any of these leak in, jsdom
// fixtures would silently diverge from live Chrome. See ARCHITECTURE.md
// ("ChatGPT recipe").
test("reader module contains no layout-dependent identifiers (jsdom boundary lock)", () => {
  const readerSource = readFileSync(join(__dirname, "..", "src", "chatgpt-picker-reader.js"), "utf8");
  const forbidden = [
    "isVisible",
    "checkVisibility",
    "getBoundingClientRect",
    "getComputedStyle",
    "findModelButton",
    "modelControlScopes",
    "composerMenuTriggers",
    "openComposerPickerLeftovers",
    "findComposer",
    "isTranscriptModelControl",
    "modelControlLabel",
    "modelPillSummaryMatches",
    "pillHasModelFamilyToken"
  ];
  const failures = [];
  for (const name of forbidden) {
    const re = new RegExp(`\\b${name}\\b`);
    if (re.test(readerSource)) {
      failures.push(name);
    }
  }
  assert.deepEqual(failures, [], `forbidden identifiers found in reader: ${failures.join(", ")}`);
});

// Regression: a tier row inside an inert or display:none ancestor must not be
// reported as a live effort option (fail-closed). Observed in Wave 1 review:
// the slider-shape "rows" branch bypassed structurallyReadable, so an
// aria-checked row under <div inert> became effort.label.
test("readPicker ignores tier rows under inert/display:none ancestors (fail-closed)", () => {
  // Slider-shape surface: the only checked tier row (Medium) is inside an
  // inert wrapper; High is under display:none. Pro is readable but unchecked.
  // Before F1, Medium leaked through as effort.label and High as an option.
  const html = `<div role="menu" data-state="open">
    <div role="menuitem" aria-label="Select model" aria-expanded="true"></div>
    <div role="menuitemradio" aria-checked="true">GPT-5.6 Sol</div>
    <div role="menuitemradio" aria-checked="false">GPT-5.5</div>
    <div role="menuitemradio" aria-checked="false" aria-label="Pro">Pro</div>
    <div inert><div role="menuitemradio" aria-checked="true" aria-label="Medium">Medium</div></div>
    <div style="display:none"><div role="menuitemradio" aria-checked="true" aria-label="High">High</div></div>
  </div>`;
  const dom = new JSDOM(html);
  const read = readPicker(dom.window.document);
  assert.equal(read.shape, "slider");
  assert.equal(read.effort.label, null, "inert/display:none checked rows must not become effort.label");
  assert.deepEqual(read.effort.options, ["Pro"], "only the readable row should be an option");
});

test("serializePickerMenu runs on a real jsdom DOM and bakes hidden state so the reader drops it", () => {
  // gh-490 / fold 6: the dump_picker_html path calls the real serializer
  // (not a stub). Verify it runs on jsdom (no layout engine), bakes computed
  // hidden state inline so the reader's attribute+inline-style predicate can
  // see the hiding, and strips script/svg bodies. The hidden state is driven
  // from a stylesheet (display:none) and an inert ancestor so the baking is
  // actually exercised (literal inline attributes would pass even if sync()
  // were a no-op).
  const html = `<style>[data-hidden] { display: none; }</style>
  <div role="menu" data-state="open">
    <div role="menuitemradio" aria-checked="true">Latest</div>
    <div inert><div role="menuitemradio" aria-checked="true">Medium</div></div>
    <div data-hidden><div role="menuitemradio" aria-checked="true">High</div></div>
    <script>document.body.dataset.x="1"</script>
  </div>`;
  const dom = new JSDOM(html, { runScripts: "dangerously" });
  const serialized = serializePickerMenu(dom.window.document);
  assert.match(serialized, /role="menu"/);
  // The inert ancestor is baked as an inert attribute on the clone.
  assert.match(serialized, /inert=""/);
  // The stylesheet-driven display:none is baked inline so jsdom's lack of
  // layout does not hide it from the reader.
  assert.match(serialized, /display:\s*none/);
  // Script bodies are stripped (no executable content in the fixture).
  assert.doesNotMatch(serialized, /dataset\.x/);
});
