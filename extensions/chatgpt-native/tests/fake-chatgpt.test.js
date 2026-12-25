import assert from "node:assert/strict";
import { test as _test } from "node:test";
// When imported as a module for parity testing (YOETZ_PARITY_IMPORT=1), skip
// test registration so the builders can be imported without running the suite.
const test = process.env.YOETZ_PARITY_IMPORT === "1" ? (name, fn) => {} : _test;
import {
  clickSend,
  clickStopGenerating,
  configureModelState,
  confirmGenerationStopped,
  ensureConversationLoaded,
  ensureFreshChat,
  ensureChatSurface,
  extractResponse,
  findModelButton,
  insertPrompt,
  isResponseGenerating,
  classifyBlockingState,
  modelSelectionDiagnostics,
  resetModelSelectionState,
  sendAcceptanceBaseline,
  verifyChatgptModelSelectionBeforeSend,
  verifyChatSurface,
  proUsageNoticeOpen,
  rateLimitedHandoff,
  retrySendAfterProUsageNotice,
  uploadFile,
  waitForSendAccepted
} from "../src/chatgpt-dom.js";

// Run the picker and its fixture on one clock, including hydration scheduled
// before configureModelState. Yield between milliseconds so promise callbacks
// can observe each timer before later deadlines fire. The test timeout is real.
function pickerTest(name, run) {
  test(name, { timeout: 5000 }, async (t) => {
    t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: Date.now() });
    function advance() {
      t.mock.timers.tick(1);
      timer = setImmediate(advance);
    }
    let timer = setImmediate(advance);
    t.after(() => clearImmediate(timer));
    await run();
  });
}

class FakeElement {
  constructor(tagName, attrs = {}, text = "") {
    this.tagName = tagName.toUpperCase();
    this.attrs = { ...attrs };
    this.children = [];
    this.parentElement = null;
    this.ownerDocument = null;
    this.disabled = Boolean(attrs.disabled);
    this.clicked = false;
    this.focused = false;
    this.events = [];
    this.value = attrs.value ?? "";
    this.files = null;
    this.textContent = text;
    this.innerText = text;
    this.onClick = attrs.onClick;
    this.onPointerDown = attrs.onPointerDown;
    this.onPointerLeave = attrs.onPointerLeave;
    this.onMouseLeave = attrs.onMouseLeave;
    this.onPointerMove = attrs.onPointerMove;
    this.onMouseMove = attrs.onMouseMove;
    this.onKeyDown = attrs.onKeyDown;
    this.hidden = Boolean(attrs.hidden);
    this.onChange = attrs.onChange;
    delete this.attrs.onClick;
    delete this.attrs.onPointerDown;
    delete this.attrs.onPointerLeave;
    delete this.attrs.onMouseLeave;
    delete this.attrs.onPointerMove;
    delete this.attrs.onMouseMove;
    delete this.attrs.onKeyDown;
    delete this.attrs.onChange;
  }

  append(...children) {
    for (const child of children) {
      child.parentElement = this;
      if (this.ownerDocument) {
        setOwner(child, this.ownerDocument);
      } else {
        child.ownerDocument = null;
      }
      this.children.push(child);
    }
    return this;
  }

  setAttribute(name, value) {
    this.attrs[name] = String(value);
  }

  removeAttribute(name) {
    delete this.attrs[name];
  }

  getAttribute(name) {
    return this.attrs[name] ?? null;
  }

  focus() {
    this.focused = true;
  }

  click() {
    if (this.isInertSubtree()) return;
    this.recordClick();
    this.onClick?.();
  }

  recordClick() {
    this.clicked = true;
  }

  isInertSubtree() {
    for (let node = this; node; node = node.parentElement) {
      if (node.getAttribute?.("inert") != null) return true;
    }
    return false;
  }

  dispatchEvent(event) {
    this.events.push(event.type);
    // Model the real DOM: an inert ancestor suppresses pointer/keyboard input
    // (yz-c1l split-view effort slider stays mounted but must ignore keys).
    if (this.isInertSubtree()
      && (event.type === "keydown"
        || event.type === "click"
        || event.type === "pointerdown"
        || event.type === "pointermove"
        || event.type === "mousemove")) {
      return true;
    }
    if (event.type === "pointerdown") {
      this.onPointerDown?.(event);
    }
    if (event.type === "pointerleave") {
      this.onPointerLeave?.(event);
    }
    if (event.type === "mouseleave") {
      this.onMouseLeave?.(event);
    }
    if (event.type === "pointermove") {
      this.onPointerMove?.(event);
    }
    if (event.type === "mousemove") {
      this.onMouseMove?.(event);
    }
    if (event.type === "click") {
      this.recordClick();
      this.onClick?.(event);
    }
    if (event.type === "keydown") {
      this.onKeyDown?.(event);
    }
    if (event.type === "change") {
      this.onChange?.();
    }
    return true;
  }

  getClientRects() {
    if (this.attrs.noLayout) {
      return [];
    }
    return [{}];
  }

  getBoundingClientRect() {
    if (this.attrs.zeroLayout) {
      return { left: 10, top: 20, width: 0, height: 0, right: 10, bottom: 20 };
    }
    return { left: 10, top: 20, width: 200, height: 20, right: 210, bottom: 40 };
  }

  checkVisibility(options = {}) {
    const style = String(this.attrs.style ?? "");
    if (/display\s*:\s*none/i.test(style) || /visibility\s*:\s*hidden/i.test(style)) {
      return false;
    }
    if (options.checkOpacity && /opacity\s*:\s*0(?:\.0+)?\b/i.test(style)) {
      return false;
    }
    if (this.attrs.noLayout) {
      return false;
    }
    return true;
  }

  get nodeType() {
    return 1;
  }

  // Without explicit nodes: the text that is not a child's own, then the children.
  get childNodes() {
    if (this.nodes) return this.nodes;
    const ownText = this.children.reduce((text, child) => text.replace(child.textContent, ""), this.textContent);
    return ownText.trim() ? [new FakeTextNode(ownText), ...this.children] : this.children;
  }

  cloneNode() {
    const clone = new FakeElement(this.tagName, this.attrs, this.textContent);
    if (this.nodes) {
      return withChildNodes(clone, ...this.nodes.map((node) => node.cloneNode()));
    }
    return clone.append(...this.children.map((child) => child.cloneNode()));
  }

  remove() {
    const parent = this.parentElement;
    parent.nodes = parent.childNodes.filter((child) => child !== this);
    parent.children = parent.children.filter((child) => child !== this);
  }

  querySelectorAll(selector) {
    return flatten(this).filter((element) => element !== this && matchesSelector(element, selector));
  }

  querySelector(selector) {
    return this.querySelectorAll(selector)[0] ?? null;
  }

  closest(selector) {
    let current = this;
    while (current) {
      if (matchesSelector(current, selector)) {
        return current;
      }
      current = current.parentElement;
    }
    return null;
  }

  contains(candidate) {
    return this === candidate || this.children.some((child) => child.contains?.(candidate));
  }
}

class FakeTextNode {
  constructor(text) {
    this.nodeType = 3;
    this.textContent = text;
    this.nodeValue = text;
    this.parentElement = null;
  }

  cloneNode() {
    return new FakeTextNode(this.textContent);
  }
}

function withChildNodes(element, ...nodes) {
  element.nodes = nodes;
  element.children = nodes.filter((node) => node?.nodeType !== 3);
  for (const node of nodes) {
    node.parentElement = element;
  }
  element.textContent = nodes.map((node) => String(node.textContent ?? "")).join("");
  element.innerText = element.textContent;
  return element;
}

class FakeDocument {
  constructor(body) {
    this.body = body;
    this.documentElement = new FakeElement("html").append(body);
    this.defaultView = {
      KeyboardEvent: class extends Event {
        constructor(type, init = {}) {
          super(type, init);
          this.key = init.key;
          this.code = init.code;
        }
      },
      getComputedStyle: (element) => {
        const style = String(element.attrs.style ?? "");
        return {
          display: /display\s*:\s*none/i.test(style) ? "none" : "block",
          visibility: /visibility\s*:\s*hidden/i.test(style) ? "hidden" : "visible",
          opacity: /opacity\s*:\s*0(?:\.0+)?\b/i.test(style) ? "0" : "1",
          pointerEvents: /pointer-events\s*:\s*none/i.test(style) ? "none" : "auto",
          contentVisibility: /content-visibility\s*:\s*hidden/i.test(style) ? "hidden" : "visible"
        };
      },
      location: {
        pathname: "/"
      }
    };
    setOwner(this.documentElement, this);
  }

  querySelectorAll(selector) {
    return this.documentElement.querySelectorAll(selector);
  }

  querySelector(selector) {
    return this.documentElement.querySelector(selector);
  }

  getElementById(id) {
    return flatten(this.documentElement).find((element) => element.getAttribute?.("id") === id) ?? null;
  }
}

function appendChatSurfaceToggle(body, {
  surface = "chat",
  chatClickUpdates = true,
  chatStateUpdateDelayMs = 0,
  chatSurfaceValue = "chatgpt",
  workSurfaceValue = "work",
  workChecked = null
} = {}) {
  const initialWorkSelected = workChecked ?? surface === "work";
  const setSurface = (selected) => {
    const chatSelected = selected === "chat" || selected === "chatgpt";
    chat.setAttribute("aria-checked", String(chatSelected));
    chat.setAttribute("data-state", chatSelected ? "on" : "off");
    work.setAttribute("aria-checked", String(selected === "work"));
    work.setAttribute("data-state", selected === "work" ? "on" : "off");
  };
  const chat = new FakeElement("button", {
    role: "radio",
    "data-tpp-toggle-value": chatSurfaceValue,
    "aria-checked": String(surface === "chat" || surface === "chatgpt"),
    "data-state": surface === "chat" || surface === "chatgpt" ? "on" : "off",
    class: "box-border flex h-full w-full items-center justify-center rounded-[inherit] py-2 text-sm transition-colors duration-150 motion-reduce:transition-none ps-11 pe-9",
    onClick: () => {
      if (!chatClickUpdates) return;
      if (chatStateUpdateDelayMs > 0) {
        setTimeout(() => setSurface("chatgpt"), chatStateUpdateDelayMs);
      } else {
        setSurface("chatgpt");
      }
    }
  }, "Chat");
  const work = new FakeElement("button", {
    role: "radio",
    "data-tpp-toggle-value": workSurfaceValue,
    "aria-checked": String(initialWorkSelected),
    "data-state": initialWorkSelected ? "on" : "off",
    class: "box-border flex h-full w-full items-center justify-center rounded-[inherit] py-2 text-sm transition-colors duration-150 motion-reduce:transition-none ps-9 pe-11",
    onClick: () => {
      setSurface("work");
    }
  }, "Work");
  const track = new FakeElement("div", {
    class: "relative z-10 grid h-full grid-cols-2"
  }).append(chat, work);
  const group = new FakeElement("div", {
    role: "radiogroup",
    "aria-label": "Select chat surface",
    class: "bg-token-bg-primary relative h-9 rounded-full p-0 select-none group/tpp-toggle touch-pan-y [&_*]:cursor-pointer cursor-pointer"
  }).append(track);
  body.append(group);
  return { chat, work, group, track };
}

// yz-c1l: the 2026-09-28 "Composer mode" surface — plain buttons in a
// role=group, selected via aria-pressed (no radio semantics, no
// data-tpp-toggle-value hooks).
function appendChatSurfaceModeGroup(body, {
  surface = "chat",
  chatClickUpdates = true,
  ignoredChatClicks = 0
} = {}) {
  let chatClicks = 0;
  const setSurface = (selected) => {
    chat.setAttribute("aria-pressed", String(selected === "chat"));
    work.setAttribute("aria-pressed", String(selected === "work"));
  };
  const chat = new FakeElement("button", {
    "aria-pressed": String(surface === "chat"),
    onClick: () => {
      chatClicks += 1;
      if (chatClickUpdates && chatClicks > ignoredChatClicks) setSurface("chat");
    }
  }, "Chat");
  const work = new FakeElement("button", {
    "aria-pressed": String(surface === "work"),
    onClick: () => setSurface("work")
  }, "Work");
  const group = new FakeElement("div", {
    role: "group",
    "aria-label": "Composer mode"
  }).append(chat, work);
  body.append(group);
  return { chat, work, group };
}

class FakeDataTransfer {
  constructor() {
    this.files = [];
    this.items = {
      add: (file) => {
        this.files.push(file);
      }
    };
  }
}

test("fake ChatGPT page supports prompt upload send and stable extraction", async () => {
  const previousDataTransfer = globalThis.DataTransfer;
  const previousInputEvent = globalThis.InputEvent;
  globalThis.DataTransfer = FakeDataTransfer;
  globalThis.InputEvent = class extends Event {
    constructor(type, init = {}) {
      super(type, init);
      this.inputType = init.inputType;
      this.data = init.data;
    }
  };
  try {
    const composer = new FakeElement("textarea", { placeholder: "Message ChatGPT" });
    const upload = new FakeElement("input", {
      type: "file",
      accept: "text/markdown",
      onChange: () => body.append(new FakeElement("div", { "data-testid": "attachment-file" }, "bundle.md"))
    });
    const send = new FakeElement("button", { "aria-label": "Send message" }, "Send");
    const stop = new FakeElement("button", { "aria-label": "Stop generating" }, "Stop");
    const copy = new FakeElement("button", { "aria-label": "Copy" }, "Copy");
    const assistant = new FakeElement("article", { "data-message-author-role": "assistant" }, "Final answer").append(copy);
    const body = new FakeElement("body", {}, "Message ChatGPT Final answer").append(composer, upload, send, stop, assistant);
    const doc = new FakeDocument(body);

    await insertPrompt(doc, "Review this bundle");
    assert.equal(composer.value, "Review this bundle");
    assert.deepEqual(composer.events, ["input", "change"]);

    const file = new File(["bundle"], "bundle.md", { type: "text/markdown" });
    await uploadFile(doc, file);
    assert.equal(upload.files[0].name, "bundle.md");
    assert.ok(upload.events.includes("change"));

    await clickSend(doc);
    assert.equal(send.clicked, true);

    assert.equal(extractResponse(doc).is_generating, true);
    stop.attrs.style = "display:none";
    body.children = body.children.filter((child) => child !== stop);
    const extraction = extractResponse(doc);
    assert.equal(extraction.method, "copy_scope_dom_fallback");
    assert.equal(extraction.text, "Final answer");
    assert.equal(extraction.is_generating, false);
  } finally {
    globalThis.DataTransfer = previousDataTransfer;
    globalThis.InputEvent = previousInputEvent;
  }
});

test("uploadFile preserves the legacy enabled-Send upload commit signal", async () => {
  const previousDataTransfer = globalThis.DataTransfer;
  const previousInputEvent = globalThis.InputEvent;
  globalThis.DataTransfer = FakeDataTransfer;
  globalThis.InputEvent = class extends Event {
    constructor(type, init = {}) {
      super(type, init);
      this.inputType = init.inputType;
      this.data = init.data;
    }
  };
  try {
    const composer = new FakeElement("textarea", { placeholder: "Message ChatGPT" });
    // The legacy UI enables Send only after the uploaded attachment commits.
    const send = new FakeElement("button", { "aria-label": "Send message" }, "Send");
    send.disabled = true;
    let committedAt = null;
    const upload = new FakeElement("input", {
      type: "file",
      accept: "text/markdown",
      onChange: () => {
        body.append(new FakeElement("div", { "data-testid": "attachment-file" }, "fixture.md"));
        setTimeout(() => {
          send.disabled = false;
          committedAt = Date.now();
        }, 80);
      }
    });
    const body = new FakeElement("body", {}, "Message ChatGPT").append(composer, upload, send);
    const doc = new FakeDocument(body);

    const file = new File(["bundle"], "fixture.md", { type: "text/markdown" });
    const result = await uploadFile(doc, file, {
      timeoutMs: 5000,
      intervalMs: 20,
      requiredStableTicks: 2
    });
    const returnedAt = Date.now();

    assert.deepEqual(result, { upload_commit_signal: "send_enabled" });
    assert.ok(committedAt !== null, "the delayed upload readiness transition should occur");
    assert.ok(returnedAt >= committedAt, "uploadFile must not outrun the legacy commit signal");
    assert.equal(upload.files[0].name, "fixture.md");
  } finally {
    globalThis.DataTransfer = previousDataTransfer;
    globalThis.InputEvent = previousInputEvent;
  }
});

test("uploadFile accepts the disabled-empty composer variant after a bounded stable window", async () => {
  const previousDataTransfer = globalThis.DataTransfer;
  globalThis.DataTransfer = FakeDataTransfer;
  try {
    const composer = new FakeElement("textarea", { placeholder: "Message ChatGPT" });
    const send = new FakeElement("button", { "aria-label": "Send message" }, "Send");
    send.disabled = true;
    const upload = new FakeElement("input", {
      type: "file",
      accept: "text/markdown",
      onChange: () => body.append(
        new FakeElement("div", { "data-testid": "attachment-file" }, "fixture.md")
      )
    });
    const body = new FakeElement("body", {}, "Message ChatGPT").append(composer, upload, send);
    const doc = new FakeDocument(body);

    const startedAt = Date.now();
    const result = await uploadFile(
      doc,
      new File(["bundle"], "fixture.md", { type: "text/markdown" }),
      { timeoutMs: 1000, intervalMs: 10, emptyComposerVariantStableTicks: 8 }
    );

    assert.deepEqual(result, { upload_commit_signal: "empty_composer_variant" });
    assert.equal(send.disabled, true);
    assert.ok(Date.now() - startedAt >= 60, "the variant fallback must not accept one transient tick");
  } finally {
    globalThis.DataTransfer = previousDataTransfer;
  }
});

test("new upload variant survives a text-enabled drop race before final Send readiness", async () => {
  const previousDataTransfer = globalThis.DataTransfer;
  const previousInputEvent = globalThis.InputEvent;
  globalThis.DataTransfer = FakeDataTransfer;
  globalThis.InputEvent = class extends Event {
    constructor(type, init = {}) {
      super(type, init);
      this.inputType = init.inputType;
      this.data = init.data;
    }
  };
  try {
    const composer = new FakeElement("textarea", { placeholder: "Message ChatGPT" });
    const send = new FakeElement("button", { "aria-label": "Send message" }, "Send");
    send.disabled = true;
    const upload = new FakeElement("input", {
      type: "file",
      accept: "text/markdown",
      onChange: () => body.append(
        new FakeElement("div", { "data-testid": "attachment-file" }, "fixture.md")
      )
    });
    const body = new FakeElement("body", {}, "Message ChatGPT").append(composer, upload, send);
    const doc = new FakeDocument(body);

    const uploadResult = await uploadFile(
      doc,
      new File(["bundle"], "fixture.md", { type: "text/markdown" }),
      { timeoutMs: 1000, intervalMs: 5, emptyComposerVariantStableTicks: 8 }
    );
    assert.deepEqual(uploadResult, { upload_commit_signal: "empty_composer_variant" });

    await insertPrompt(doc, "Review this bundle", { timeoutMs: 250, intervalMs: 5 });
    send.disabled = false;
    setTimeout(() => {
      send.disabled = true;
    }, 4);
    setTimeout(() => {
      send.disabled = false;
    }, 50);

    const sending = clickSend(doc, {
      timeoutMs: 500,
      intervalMs: 10,
      requiredStableTicks: 2,
      minTimeoutMs: 0
    });
    await new Promise((resolve) => setTimeout(resolve, 25));
    assert.equal(send.clicked, false, "clickSend must not accept the text-enabled upload blip");
    await sending;
    assert.equal(send.clicked, true, "clickSend should accept two stable ticks after final commit");
  } finally {
    globalThis.DataTransfer = previousDataTransfer;
    globalThis.InputEvent = previousInputEvent;
  }
});

test("clickStopGenerating clicks a visible Stop streaming button and reports stopped", () => {
  const stop = new FakeElement("button", { "aria-label": "Stop streaming" }, "Stop");
  const body = new FakeElement("body", {}, "Stop").append(stop);
  const doc = new FakeDocument(body);

  assert.equal(clickStopGenerating(doc), true);
  assert.equal(stop.clicked, true);
});

test("clickStopGenerating returns false when no stop control is rendered", () => {
  const body = new FakeElement("body", {}, "ChatGPT settled");
  const doc = new FakeDocument(body);

  assert.equal(clickStopGenerating(doc), false);
});

test("clickStopGenerating ignores hidden stop controls", () => {
  const stop = new FakeElement("button", { "aria-label": "Stop generating", style: "display:none" }, "Stop");
  const body = new FakeElement("body", {}, "Stop").append(stop);
  const doc = new FakeDocument(body);

  assert.equal(clickStopGenerating(doc), false);
  assert.equal(stop.clicked, false);
});

test("confirmGenerationStopped reports confirmed_idle immediately when already idle", async () => {
  const body = new FakeElement("body", {}, "ChatGPT settled");
  const doc = new FakeDocument(body);

  const result = await confirmGenerationStopped(doc, { timeoutMs: 1000, intervalMs: 10 });
  assert.deepEqual(result, { stopped: false, confirmed_idle: true, waited_ms: 0 });
});

test("confirmGenerationStopped clicks stop then waits until generation goes idle", async () => {
  // Clicking stop hides the control on the next poll, mirroring ChatGPT removing
  // the Stop button once it accepts the abort.
  const stop = new FakeElement("button", {
    "aria-label": "Stop streaming",
    onClick: () => {
      stop.attrs.style = "display:none";
    }
  }, "Stop");
  const body = new FakeElement("body", {}, "Stop").append(stop);
  const doc = new FakeDocument(body);

  assert.equal(isResponseGenerating(doc), true);
  const result = await confirmGenerationStopped(doc, { timeoutMs: 1000, intervalMs: 10 });
  assert.equal(stop.clicked, true);
  assert.equal(result.stopped, true);
  assert.equal(result.confirmed_idle, true);
  assert.equal(isResponseGenerating(doc), false);
});

test("confirmGenerationStopped re-clicks once when generation persists after the first interval", async () => {
  // First click is ignored (transitional control); the SECOND click halts.
  let clicks = 0;
  const stop = new FakeElement("button", {
    "aria-label": "Stop streaming",
    onClick: () => {
      clicks += 1;
      if (clicks >= 2) {
        stop.attrs.style = "display:none";
      }
    }
  }, "Stop");
  const body = new FakeElement("body", {}, "Stop").append(stop);
  const doc = new FakeDocument(body);

  const result = await confirmGenerationStopped(doc, { timeoutMs: 1000, intervalMs: 10 });
  assert.equal(clicks, 2, "expected exactly one re-click after the first interval");
  assert.equal(result.stopped, true);
  assert.equal(result.confirmed_idle, true);
});

test("confirmGenerationStopped re-clicks at most once and reports not idle on timeout", async () => {
  // Generation never stops no matter how many times we click → timeout path.
  let clicks = 0;
  const stop = new FakeElement("button", {
    "aria-label": "Stop streaming",
    onClick: () => {
      clicks += 1;
    }
  }, "Stop");
  const body = new FakeElement("body", {}, "Stop").append(stop);
  const doc = new FakeDocument(body);

  const result = await confirmGenerationStopped(doc, { timeoutMs: 80, intervalMs: 10 });
  assert.equal(result.stopped, true);
  assert.equal(result.confirmed_idle, false, "must report not-idle when generation outlasts the timeout");
  assert.ok(result.waited_ms >= 0);
  // Initial click + exactly one re-click, never more (re-click is bounded to once).
  assert.equal(clicks, 2, "re-click must fire at most once even across many poll cycles");
});

test("confirmGenerationStopped never throws when the page tears down mid-poll", async () => {
  let polls = 0;
  const stop = new FakeElement("button", { "aria-label": "Stop streaming" }, "Stop");
  const body = new FakeElement("body", {}, "Stop").append(stop);
  const doc = new FakeDocument(body);
  // Simulate the document being torn down (navigated/removed) after the stop
  // click, so a later querySelectorAll throws.
  const realQuery = doc.querySelectorAll.bind(doc);
  doc.querySelectorAll = (selector) => {
    polls += 1;
    if (polls > 1) {
      throw new Error("document detached");
    }
    return realQuery(selector);
  };

  const result = await confirmGenerationStopped(doc, { timeoutMs: 200, intervalMs: 10 });
  assert.equal(result.confirmed_idle, false);
  assert.equal(typeof result.stopped, "boolean");
});

test("confirmGenerationStopped refuses the first Stop click when ownership is unverified", async () => {
  const stop = new FakeElement("button", { "aria-label": "Stop streaming" }, "Stop");
  const body = new FakeElement("body", {}, "Stop").append(stop);
  const doc = new FakeDocument(body);
  const ownershipError = Object.assign(new Error("ownership changed"), {
    code: "ownership_unverified"
  });

  await assert.rejects(
    confirmGenerationStopped(doc, {
      beforeStopClick: async () => {
        throw ownershipError;
      }
    }),
    (error) => error === ownershipError
  );
  assert.equal(stop.clicked, false);
});

test("confirmGenerationStopped rechecks ownership before its bounded Stop re-click", async () => {
  const stop = new FakeElement("button", { "aria-label": "Stop streaming" }, "Stop");
  const body = new FakeElement("body", {}, "Stop").append(stop);
  const doc = new FakeDocument(body);
  const ownershipError = Object.assign(new Error("ownership changed"), {
    code: "ownership_unverified"
  });
  let ownershipChecks = 0;

  await assert.rejects(
    confirmGenerationStopped(doc, {
      timeoutMs: 100,
      intervalMs: 10,
      beforeStopClick: async () => {
        ownershipChecks += 1;
        if (ownershipChecks > 1) {
          throw ownershipError;
        }
      }
    }),
    (error) => error === ownershipError
  );
  assert.equal(ownershipChecks, 2);
  assert.equal(stop.clicked, true);
});

test("extractResponse ignores user prompt articles and copy controls", () => {
  const userCopy = new FakeElement("button", { "aria-label": "Copy" }, "Copy");
  const userTurn = new FakeElement("article", { "data-message-author-role": "user" }, "bundle.md\nFile\nReview the attached file and provide your analysis.")
    .append(userCopy);
  const body = new FakeElement("body", {}, "bundle.md File Review the attached file and provide your analysis.").append(userTurn);
  const doc = new FakeDocument(body);

  const extraction = extractResponse(doc);
  assert.equal(extraction.method, "page_text_fallback");
  assert.equal(extraction.assistant_count, 0);
  assert.notEqual(extraction.text, "bundle.md\nFile\nReview the attached file and provide your analysis.");
});

test("extractResponse treats Thinking page text as complete without a stop control", () => {
  const copy = new FakeElement("button", { "aria-label": "Copy" }, "Copy");
  const assistant = new FakeElement("article", { "data-message-author-role": "assistant" }, "Thinking smoke answer")
    .append(copy);
  const body = new FakeElement("body", {}, "GPT-5.4 Thinking Thinking smoke answer").append(assistant);
  const doc = new FakeDocument(body);

  const extraction = extractResponse(doc);
  assert.equal(extraction.method, "copy_scope_dom_fallback");
  assert.equal(extraction.text, "Thinking smoke answer");
  assert.equal(extraction.is_generating, false);
});

test("extractResponse keeps an Answer now reasoning turn in progress while the stop control is transitional", () => {
  const user = new FakeElement("article", { "data-message-author-role": "user" }, "Review the attached bundle");
  const assistant = new FakeElement("div", { class: "agent-turn" }, [
    "I’ll verify the artifact identity, then run the adversarial review.",
    "Answer now",
    "Verified patch hash and extracted patch data",
    "Checked repository state"
  ].join("\n\n"))
    .append(
      new FakeElement("div", { class: "markdown prose" }, "I’ll verify the artifact identity, then run the adversarial review."),
      new FakeElement("button", {}, "Answer now"),
      new FakeElement("div", { class: "markdown prose" }, "Verified patch hash and extracted patch data")
    );
  const conversation = new FakeElement("main", { role: "main" }, "Review the attached bundle").append(user, assistant);
  const stop = new FakeElement("button", {
    "aria-label": "Stop answering",
    "aria-disabled": "true",
    "data-testid": "stop-button"
  }, "");
  const doc = new FakeDocument(new FakeElement("body", {}, "Review the attached bundle").append(conversation, stop));

  const extraction = extractResponse(doc);

  assert.equal(extraction.method, "assistant_dom_fallback");
  assert.equal(extraction.is_generating, true);
});

test("extractResponse prefers the newest assistant turn over an older copy button", () => {
  const oldCopy = new FakeElement("button", { "aria-label": "Copy" }, "Copy");
  const oldAssistant = new FakeElement("article", { "data-message-author-role": "assistant" }, "Old answer")
    .append(oldCopy);
  const newAssistant = new FakeElement("article", { "data-message-author-role": "assistant" }, "New partial answer");
  const body = new FakeElement("body", {}, "Old answer New partial answer").append(oldAssistant, newAssistant);
  const doc = new FakeDocument(body);

  const extraction = extractResponse(doc);

  assert.equal(extraction.method, "assistant_dom_fallback");
  assert.equal(extraction.text, "New partial answer");
  assert.equal(extraction.has_copy_button, false);
  assert.equal(extraction.copy_button_count, 1);
  assert.equal(extraction.turn_index, 1);
});

test("extractResponse can use copy-scoped turns without assistant role markers", () => {
  const copy = new FakeElement("button", { "aria-label": "Copy" }, "Copy");
  const assistant = new FakeElement("article", {}, "Answer from current ChatGPT DOM")
    .append(copy);
  const body = new FakeElement("body", {}, "Answer from current ChatGPT DOM").append(assistant);
  const doc = new FakeDocument(body);

  const extraction = extractResponse(doc);

  assert.equal(extraction.method, "copy_scope_dom_fallback");
  assert.equal(extraction.text, "Answer from current ChatGPT DOM");
  assert.equal(extraction.has_copy_button, true);
  assert.equal(extraction.assistant_count, 1);
});

test("extractResponse can use ChatGPT markdown assistant content without role markers", () => {
  const assistant = new FakeElement("article", { class: "agent-turn" }, "Markdown answer")
    .append(new FakeElement("div", { class: "markdown prose" }, "Markdown answer"));
  const body = new FakeElement("body", {}, "Markdown answer").append(assistant);
  const doc = new FakeDocument(body);

  const extraction = extractResponse(doc);

  assert.equal(extraction.method, "assistant_dom_fallback");
  assert.equal(extraction.text, "Markdown answer");
  assert.equal(extraction.has_copy_button, false);
  assert.equal(extraction.assistant_count, 1);
});

// yz-c1l: 2026-09-28 live ChatGPT dropped data-message-author-role / article wrappers.
// Assistant content is data-conversation-role + data-markdown-text-style + *:assistant unit keys.
test("extractResponse uses 2026-09-28 conversation-role markdown without author-role markers", () => {
  const userBubble = new FakeElement("div", {
    "data-user-message-bubble": "true",
    class: "bg-user-message text-user-message"
  }, "Reply with exactly: YOETZ_E2E_OK");
  const userCopy = new FakeElement("button", { "aria-label": "Copy message" }, "Copy");
  const userUnit = new FakeElement("div", {
    class: "group/user-message flex flex-col items-end gap-2",
    "data-content-search-unit-key": "fallback-turn-0:0:user"
  }, "").append(userBubble, userCopy);
  const assistantLabel = new FakeElement("h4", {
    class: "sr-only m-0 select-none",
    "data-conversation-role": "assistant"
  }, "ChatGPT said:");
  const assistantMarkdown = new FakeElement("div", {
    "data-markdown-text-style": "assistant-message",
    class: "MarkdownRoot-rZKhxa"
  }, "YOETZ_E2E_OK");
  const assistantUnit = new FakeElement("div", {
    "data-content-search-unit-key": "fallback-turn-0:2:assistant",
    "data-chatgpt-search-unit-key": "fallback-turn-0:2:assistant"
  }, "").append(assistantLabel, assistantMarkdown);
  const turn = new FakeElement("div", {
    "data-turn-key": "fixture-turn-a"
  }, "").append(userUnit, assistantUnit);
  const conversation = new FakeElement("main", { role: "main" }, "")
    .append(turn);
  const body = new FakeElement("body", {}, "You said:\nReply with exactly: YOETZ_E2E_OK\nChatGPT said:\nYOETZ_E2E_OK")
    .append(conversation);
  const doc = new FakeDocument(body);

  const extraction = extractResponse(doc);

  assert.notEqual(extraction.method, "page_text_fallback");
  assert.equal(extraction.text, "YOETZ_E2E_OK");
  assert.equal(/chatgpt\s+said:/i.test(extraction.text), false);
  assert.equal(/you\s+said:/i.test(extraction.text), false);
  assert.equal(extraction.text.includes("Reply with exactly"), false);
  assert.ok(extraction.assistant_count >= 1);
});

// M13: user Copy under *:user must not promote the shared data-turn-key / article wrapper
// (which also contains the prompt) into an assistant turn. Deleting the
// isUserUnitContainer / looksLikeUserTurn early-return in assistantTurnForNode must fail this.
test("extractResponse keeps 2026-09-28 user unit copy out of combined turn-key assistant scope", () => {
  const prompt = "YZ_C1L_M13_USER_PROMPT_MUST_NOT_LEAK";
  const userBubble = new FakeElement("div", {
    "data-user-message-bubble": "true",
    class: "bg-user-message text-user-message"
  }, prompt);
  const userCopy = new FakeElement("button", { "aria-label": "Copy message" }, "Copy");
  const userUnit = new FakeElement("div", {
    class: "group/user-message flex flex-col items-end gap-2",
    "data-content-search-unit-key": "fallback-turn-0:0:user"
  }, "").append(userBubble, userCopy);
  // Answer text lives on the *:assistant unit itself (FakeElement does not roll child
  // textContent up). No markdown-text-style so a wrongly promoted article wrapper
  // falls through to cleanAssistantText(article) and would leak the prompt.
  const assistantUnit = new FakeElement("div", {
    "data-content-search-unit-key": "fallback-turn-0:2:assistant",
    "data-chatgpt-search-unit-key": "fallback-turn-0:2:assistant"
  }, "YZ_C1L_M13_ASSISTANT_ONLY");
  const turnKey = new FakeElement("div", {
    "data-turn-key": "fixture-turn-m13"
  }, "").append(userUnit, assistantUnit);
  const wrapper = new FakeElement("article", {
    "data-testid": "conversation-turn-0"
  }, "").append(turnKey);
  // Aggregate transcript text onto the article the way a real DOM textContent walk would.
  wrapper.textContent = `${prompt}\nYZ_C1L_M13_ASSISTANT_ONLY`;
  wrapper.innerText = wrapper.textContent;
  const conversation = new FakeElement("main", { role: "main" }, "").append(wrapper);
  const body = new FakeElement("body", {}, `${prompt}\nYZ_C1L_M13_ASSISTANT_ONLY`)
    .append(conversation);
  const doc = new FakeDocument(body);

  const extraction = extractResponse(doc);

  assert.notEqual(extraction.method, "page_text_fallback");
  assert.equal(extraction.text, "YZ_C1L_M13_ASSISTANT_ONLY");
  assert.equal(extraction.text.includes(prompt), false);
  assert.match(extraction.text, /^YZ_C1L_M13_ASSISTANT_ONLY$/);
});

// M14: strip leaked "ChatGPT said:" / "You said:" role labels from assistant text.
// Deleting the h4.sr-only chrome selector must fail this.
test("extractResponse strips ChatGPT said and You said labels from 2026-09-28 assistant text", () => {
  const assistantMarkdown = withChildNodes(
    new FakeElement("div", {
      "data-markdown-text-style": "assistant-message",
      class: "MarkdownRoot-rZKhxa"
    }),
    new FakeElement("h4", { class: "sr-only m-0 select-none" }, "ChatGPT said:"),
    new FakeTextNode("YOETZ_E2E_OK"),
    new FakeElement("h4", { class: "sr-only m-0 select-none" }, "You said:")
  );
  const assistantUnit = new FakeElement("div", {
    "data-content-search-unit-key": "fallback-turn-0:2:assistant",
    "data-chatgpt-search-unit-key": "fallback-turn-0:2:assistant"
  }, "").append(assistantMarkdown);
  const body = new FakeElement("body", {}, "ChatGPT said:\nYOETZ_E2E_OK\nYou said:")
    .append(new FakeElement("main", { role: "main" }, "").append(assistantUnit));
  const doc = new FakeDocument(body);

  const extraction = extractResponse(doc);

  assert.notEqual(extraction.method, "page_text_fallback");
  assert.equal(extraction.text, "YOETZ_E2E_OK");
  assert.equal(/chatgpt\s+said:/i.test(extraction.text), false);
  assert.equal(/you\s+said:/i.test(extraction.text), false);
});

test("extractResponse scopes sibling markdown to a later copy control", () => {
  const user = new FakeElement("article", { "data-message-author-role": "user" }, "Review this bundle");
  const answer = new FakeElement("div", { class: "markdown prose" }, "Complete answer from the personal profile");
  const actions = new FakeElement("article", {}, "Copy")
    .append(new FakeElement("button", { "aria-label": "Copy" }, "Copy"));
  const conversation = new FakeElement("main", { role: "main" }, "")
    .append(user, answer, actions);
  const doc = new FakeDocument(new FakeElement("body", {}, "").append(conversation));

  const extraction = extractResponse(doc);

  assert.equal(extraction.method, "copy_scope_dom_fallback");
  assert.equal(extraction.text, "Complete answer from the personal profile");
  assert.equal(extraction.assistant_count, 1);
  assert.equal(extraction.copy_button_count, 1);
});

test("extractResponse promotes assistant role marker to enclosing turn content", () => {
  const roleMarker = new FakeElement("div", { "data-message-author-role": "assistant" }, "");
  const markdown = new FakeElement("div", { class: "markdown prose" }, "Sibling markdown answer");
  const copy = new FakeElement("button", { "aria-label": "Copy" }, "Copy");
  const turn = new FakeElement("article", { "data-testid": "conversation-turn-2" }, "")
    .append(roleMarker, markdown, copy);
  const body = new FakeElement("body", {}, "Sibling markdown answer").append(turn);
  const doc = new FakeDocument(body);

  const extraction = extractResponse(doc);

  assert.equal(extraction.method, "copy_scope_dom_fallback");
  assert.equal(extraction.text, "Sibling markdown answer");
  assert.equal(extraction.turn_index, 0);
  assert.equal(extraction.has_copy_button, true);
});

test("extractResponse associates sibling copy controls with nested assistant content", () => {
  const markdown = new FakeElement("div", { "data-testid": "assistant-message", class: "markdown prose" }, "Nested answer");
  const copy = new FakeElement("button", { "aria-label": "Copy" }, "Copy");
  const turn = new FakeElement("article", { "data-testid": "conversation-turn-2" }, "")
    .append(markdown, copy);
  const body = new FakeElement("body", {}, "Nested answer").append(turn);
  const doc = new FakeDocument(body);

  const extraction = extractResponse(doc);

  assert.equal(extraction.method, "copy_scope_dom_fallback");
  assert.equal(extraction.text, "Nested answer");
  assert.equal(extraction.has_copy_button, true);
});

test("extractResponse does not associate user-turn copy controls with assistant content", () => {
  const prompt = new FakeElement("div", { class: "markdown prose" }, "Review bundle");
  const userCopy = new FakeElement("button", { "aria-label": "Copy" }, "Copy");
  const user = new FakeElement("article", { "data-message-author-role": "user", class: "user-turn" }, "Review bundle")
    .append(prompt, userCopy);
  const assistant = new FakeElement("article", { "data-message-author-role": "assistant" }, "Final answer")
    .append(new FakeElement("div", { class: "markdown prose" }, "Final answer"));
  const conversation = new FakeElement("main", { role: "main" }, "Review bundle Final answer")
    .append(user, assistant);
  const body = new FakeElement("body", {}, "Review bundle Final answer").append(conversation);
  const doc = new FakeDocument(body);

  const extraction = extractResponse(doc);

  assert.equal(extraction.method, "assistant_dom_fallback");
  assert.equal(extraction.text, "Final answer");
  assert.equal(extraction.has_copy_button, false);
});

test("extractResponse does not promote mixed user and assistant role turns", () => {
  const userMarker = new FakeElement("div", { "data-message-author-role": "user" }, "User prompt");
  const roleMarker = new FakeElement("div", { "data-message-author-role": "assistant" }, "Assistant marker");
  const markdown = new FakeElement("div", { class: "markdown prose" }, "Sibling markdown answer");
  const copy = new FakeElement("button", { "aria-label": "Copy" }, "Copy");
  const turn = new FakeElement("article", { "data-testid": "conversation-turn-mixed" }, "")
    .append(userMarker, roleMarker, markdown, copy);
  const body = new FakeElement("body", {}, "User prompt Sibling markdown answer").append(turn);
  const doc = new FakeDocument(body);

  const extraction = extractResponse(doc);

  assert.equal(extraction.method, "assistant_dom_fallback");
  assert.equal(extraction.text, "Assistant marker");
  assert.equal(extraction.has_copy_button, false);
});

test("extractResponse ignores ChatGPT model status text when assistant content is not ready", () => {
  const copy = new FakeElement("button", { "aria-label": "Copy" }, "Copy");
  const assistant = new FakeElement("article", { "data-message-author-role": "assistant" }, "Pro thinking")
    .append(copy);
  const body = new FakeElement("body", {}, "Pro thinking").append(assistant);
  const doc = new FakeDocument(body);

  const extraction = extractResponse(doc);

  assert.equal(extraction.method, "page_text_fallback");
  assert.equal(extraction.assistant_count, 1);
  assert.equal(extraction.has_copy_button, true);
});

test("extractResponse recognizes new GPT-6 picker labels only as whole-line status chrome", () => {
  for (const status of ["Sol", "Instant", "Medium", "High", "Pro", "GPT-5.6 Sol", "5.6 Pro", "5.5 High", "Latest", "6 Pro"]) {
    const assistant = new FakeElement("article", { "data-message-author-role": "assistant" }, status)
      .append(new FakeElement("button", { "aria-label": "Copy" }, "Copy"));
    const doc = new FakeDocument(new FakeElement("body", {}, status).append(assistant));
    assert.equal(extractResponse(doc).method, "page_text_fallback", `${status} should be treated as model chrome`);
  }

  const prose = "High confidence is earned through verification.";
  const assistant = new FakeElement("article", { "data-message-author-role": "assistant" }, prose)
    .append(new FakeElement("button", { "aria-label": "Copy" }, "Copy"));
  const doc = new FakeDocument(new FakeElement("body", {}, prose).append(assistant));
  assert.equal(extractResponse(doc).text, prose);
});

test("extractResponse prefers assistant markdown over wrapper model status text", () => {
  const copy = new FakeElement("button", { "aria-label": "Copy" }, "Copy");
  const assistant = new FakeElement("article", { "data-message-author-role": "assistant" }, "Pro thinking")
    .append(new FakeElement("div", { class: "markdown prose" }, "YOETZ_EXTENSION_NATIVE_SMOKE_OK"))
    .append(copy);
  const body = new FakeElement("body", {}, "Pro thinking YOETZ_EXTENSION_NATIVE_SMOKE_OK").append(assistant);
  const doc = new FakeDocument(body);

  const extraction = extractResponse(doc);

  assert.equal(extraction.method, "copy_scope_dom_fallback");
  assert.equal(extraction.text, "YOETZ_EXTENSION_NATIVE_SMOKE_OK");
  assert.equal(extraction.has_copy_button, true);
});

test("extractResponse returns single-letter assistant text with a copy affordance", () => {
  const copy = new FakeElement("button", { "aria-label": "Copy" }, "Copy");
  const assistant = new FakeElement("article", { "data-message-author-role": "assistant" }, "I")
    .append(copy);
  const body = new FakeElement("body", {}, "I").append(assistant);
  const doc = new FakeDocument(body);

  const extraction = extractResponse(doc);

  assert.equal(extraction.method, "copy_scope_dom_fallback");
  assert.equal(extraction.text, "I");
  assert.equal(extraction.has_copy_button, true);
  assert.equal(extraction.assistant_count, 1);
});

test("extractResponse returns single-letter assistant markdown with a copy affordance", () => {
  const copy = new FakeElement("button", { "aria-label": "Copy" }, "Copy");
  const assistant = new FakeElement("article", { "data-message-author-role": "assistant" }, "Thought for 7m 44s\n\nI")
    .append(new FakeElement("div", { class: "markdown prose" }, "I"), copy);
  const body = new FakeElement("body", {}, "Thought for 7m 44s I").append(assistant);
  const doc = new FakeDocument(body);

  const extraction = extractResponse(doc);

  assert.equal(extraction.method, "copy_scope_dom_fallback");
  assert.equal(extraction.text, "I");
  assert.equal(extraction.has_copy_button, true);
});

test("extractResponse recovers the full answer when innerText is virtualized to a head char (textContent body reader)", () => {
  // P1 regression guard for the live 955 KB Pro-review failure: ChatGPT virtualized/clipped the
  // long assistant turn, so the markdown body's innerText collapsed to the rendered head "I" while
  // textContent still held the full answer. The body reader must use textContent, recover the full
  // review, and leave out the code-block "Copy code" button without eating the code body or prose.
  const copy = new FakeElement("button", { "aria-label": "Copy" }, "Copy");
  const markdownAnswer = withChildNodes(
    new FakeElement("div", { class: "markdown prose" }),
    new FakeTextNode("## Findings\n1. The cutover gate can be green with fabricated evidence."),
    withChildNodes(
      new FakeElement("pre"),
      new FakeElement("button", {}, "Copy code"),
      new FakeElement("code", {}, "const gate = verify(report);")
    ),
    new FakeTextNode("2. Rollback transcript verification is sound.")
  );
  // Simulate virtualization: layout-derived innerText shows only the rendered head; textContent
  // retains the full DOM text.
  markdownAnswer.innerText = "I";
  const assistant = new FakeElement("article", { "data-message-author-role": "assistant" }, "Thought for 9m 44s\n\nI")
    .append(markdownAnswer, copy);
  const body = new FakeElement("body", {}, "I").append(assistant);

  const extraction = extractResponse(new FakeDocument(body));

  assert.equal(extraction.method, "copy_scope_dom_fallback");
  assert.equal(extraction.has_copy_button, true);
  assert.ok(extraction.text.includes("## Findings"), `expected full review, got: ${extraction.text}`);
  assert.ok(extraction.text.includes("Rollback transcript verification is sound."));
  assert.ok(extraction.text.includes("const gate = verify(report);"), "code body must survive");
  assert.ok(!/copy code/i.test(extraction.text), `"Copy code" leaked: ${extraction.text}`);
  assert.notEqual(extraction.text, "I");
});

test("extractResponse selects the answer turn when its class embeds a chrome keyword inside a Tailwind CSS expression", () => {
  // Live regression (conversation 6a1d4327, GPT-5.5 Pro "OK" canary on branch tip 03685ec): the
  // assistant turn <section data-testid="conversation-turn-2"> carries a Tailwind utility token
  // scroll-mt-[calc(var(--header-height)+min(200px,max(70px,20svh)))]. The old chrome filter ran a
  // /\bheader\b/i test against the whole class string, so the "header" inside var(--header-height)
  // mis-flagged the entire answer turn as non-conversation chrome. extractResponse dropped the
  // "OK" markdown node and fell to page_text_fallback (excluded from completion), so the wait loop
  // hung (stable_for_ms=90553) even though the answer "OK" + a copy button were present and
  // is_generating=false. The toggle button "Thought for 16s" is the collapsed reasoning header and
  // must not be mistaken for the answer. The chrome filter must only treat WHOLE class tokens as
  // chrome, never substrings of arbitrary CSS expressions.
  const turnSectionClass = "text-token-text-primary w-full focus:outline-none "
    + "has-data-writing-block:pointer-events-none "
    + "scroll-mt-[calc(var(--header-height)+min(200px,max(70px,20svh)))]";
  const reasoningToggle = new FakeElement("button", { type: "button", class: "text-token-text-tertiary" }, "Thought for 16s");
  const reasoningHeader = new FakeElement("div", { class: "flex items-center justify-between" }, "Thought for 16s")
    .append(reasoningToggle);
  const answerMarkdown = new FakeElement("div", { class: "markdown prose dark:prose-invert markdown-new-styling" }, "OK");
  const answerWrap = new FakeElement("div", { class: "flex w-full flex-col gap-1 empty:hidden" }, "OK").append(answerMarkdown);
  const assistantMessage = new FakeElement("div", {
    "data-message-author-role": "assistant",
    "data-message-model-slug": "gpt-5-5-pro",
    class: "min-h-8 text-message"
  }, "OK").append(answerWrap);
  const grow = new FakeElement("div", { class: "flex max-w-full flex-col gap-4 grow" }, "Thought for 16s OK")
    .append(reasoningHeader, assistantMessage);
  const turnMessages = new FakeElement("div", { class: "mx-auto group/turn-messages flex w-full" }, "Thought for 16s OK").append(grow);
  const copy = new FakeElement("button", { "aria-label": "Copy response", "data-testid": "copy-turn-action-button" }, "Copy");
  const actions = new FakeElement("div", { "aria-label": "Response actions", role: "group" }, "Copy").append(copy);
  const turnSection = new FakeElement("section", { "data-testid": "conversation-turn-2", "data-turn": "assistant", class: turnSectionClass }, "Thought for 16s OK")
    .append(turnMessages, actions);
  const user = new FakeElement("section", { "data-testid": "conversation-turn-1" }, "Reply with OK")
    .append(new FakeElement("div", { "data-message-author-role": "user", class: "user-turn" }, "Reply with OK"));
  const conversation = new FakeElement("main", { role: "main" }, "Reply with OK Thought for 16s OK").append(user, turnSection);
  const body = new FakeElement("body", {}, "Reply with OK Thought for 16s OK").append(conversation);

  const extraction = extractResponse(new FakeDocument(body));

  assert.equal(extraction.method, "copy_scope_dom_fallback", `expected scoped extraction, got ${extraction.method} (${JSON.stringify(extraction.text)})`);
  assert.equal(extraction.text, "OK");
  assert.equal(extraction.has_copy_button, true);
  assert.equal(extraction.is_generating, false);
  assert.notEqual(extraction.turn_index, -1);
  assert.equal(extraction.model_slug, "gpt-5-5-pro");
  assert.ok(extraction.diagnostics.assistant_turn_snippets.some((entry) => entry.model_slug === "gpt-5-5-pro"));
});

test("extractResponse diagnostics expose textContent length next to innerText length for the truncation fork", () => {
  // P2: a single native inspect must discriminate innerText-truncation from a genuine short
  // answer. The selected markdown snippet must report text_chars (innerText) == 1 while
  // text_content_chars (textContent) reflects the full answer — that per-node gap is the fork
  // discriminator codex reads live. (The page-level page_text_content_chars field is also added in
  // code for live inspects; it is not asserted here because this fake DOM stores textContent as a
  // flat per-node string rather than aggregating descendants like a real DOM, so a page-level
  // textContent length is not meaningful under the harness.)
  const fullReview = "## Findings\nThis is a long completed review body with many characters.";
  const copy = new FakeElement("button", { "aria-label": "Copy" }, "Copy");
  const markdownAnswer = new FakeElement("div", { class: "markdown prose" }, fullReview);
  markdownAnswer.innerText = "I";
  const assistant = new FakeElement("article", { "data-message-author-role": "assistant" }, "I")
    .append(markdownAnswer, copy);
  const body = new FakeElement("body", {}, "I").append(assistant);
  body.innerText = "I";

  const extraction = extractResponse(new FakeDocument(body));

  const snippet = extraction.diagnostics.markdown_snippets.find((s) => s.text_chars === 1);
  assert.ok(snippet, "expected a markdown snippet whose innerText is the truncated head");
  assert.equal(snippet.text_chars, 1);
  assert.ok(snippet.text_content_chars > 10, `text_content_chars should expose full length, got ${snippet.text_content_chars}`);
  // Field is present on the diagnostics for live inspects to read.
  assert.equal(typeof extraction.diagnostics.page_text_content_chars, "number");
});

test("extractResponse preserves one-word assistant markdown answers that look like model status labels", () => {
  for (const answer of ["GPT-5", "Pro", "Thinking"]) {
    const user = new FakeElement("article", { "data-message-author-role": "user", class: "user-turn" }, "One word");
    const marker = new FakeElement("div", { "data-message-author-role": "assistant" }, "");
    const markdown = new FakeElement("div", { class: "markdown prose" }, answer);
    const copy = new FakeElement("button", { "aria-label": "Copy" }, "Copy");
    const conversation = new FakeElement("main", { role: "main" }, `One word ${answer} Copy`)
      .append(user, marker, markdown, copy);
    const body = new FakeElement("body", {}, `One word ${answer} Copy`).append(conversation);
    const doc = new FakeDocument(body);

    const extraction = extractResponse(doc);

    assert.equal(extraction.method, "copy_scope_dom_fallback");
    assert.equal(extraction.text, answer);
    assert.equal(extraction.has_copy_button, true);
  }
});

test("extractResponse ignores assistant-like preview chrome without structural ownership", () => {
  const user = new FakeElement("article", { "data-message-author-role": "user", class: "user-turn" }, "Review bundle");
  const previewCopy = new FakeElement("button", { "aria-label": "Copy" }, "Copy");
  const preview = new FakeElement("div", { class: "assistant-preview thinking-node" }, "I")
    .append(previewCopy);
  const conversation = new FakeElement("main", { role: "main" }, "Review bundle I Copy")
    .append(user, preview);
  const body = new FakeElement("body", {}, "Review bundle I Copy").append(conversation);
  const doc = new FakeDocument(body);

  const extraction = extractResponse(doc);

  assert.equal(extraction.method, "page_text_fallback");
  assert.equal(extraction.assistant_count, 0);
  assert.equal(extraction.has_copy_button, false);
});

test("extractResponse does not reuse an earlier assistant copy button for a newer assistant text", () => {
  const user = new FakeElement("article", { "data-message-author-role": "user", class: "user-turn" }, "Review bundle");
  const oldMarker = new FakeElement("div", { "data-message-author-role": "assistant" }, "");
  const oldMarkdown = new FakeElement("div", { class: "markdown prose" }, "Old answer");
  const oldTurn = new FakeElement("div", { class: "turn-messages" }, "Old answer").append(oldMarker, oldMarkdown);
  const oldCopy = new FakeElement("button", { "aria-label": "Copy" }, "Copy");
  const oldActionRow = new FakeElement("div", { class: "agent-turn" }, "Copy").append(oldCopy);
  const newMarker = new FakeElement("div", { "data-message-author-role": "assistant" }, "");
  const newMarkdown = new FakeElement("div", { class: "markdown prose" }, "Partial answer");
  const newTurn = new FakeElement("div", { class: "turn-messages" }, "Partial answer").append(newMarker, newMarkdown);
  const conversation = new FakeElement("main", { role: "main" }, "Review bundle Old answer Copy Partial answer")
    .append(user, oldTurn, oldActionRow, newTurn);
  const body = new FakeElement("body", {}, "Review bundle Old answer Copy Partial answer").append(conversation);
  const doc = new FakeDocument(body);

  const extraction = extractResponse(doc);

  assert.equal(extraction.method, "assistant_dom_fallback");
  assert.equal(extraction.text, "Partial answer");
  assert.equal(extraction.has_copy_button, false);
  assert.equal(extraction.copy_button_count, 1);
});

test("extractResponse associates a split copy button before assistant markdown within the same response", () => {
  const user = new FakeElement("article", { "data-message-author-role": "user", class: "user-turn" }, "Review bundle");
  const marker = new FakeElement("div", { "data-message-author-role": "assistant" }, "");
  const copy = new FakeElement("button", { "aria-label": "Copy", noLayout: true }, "Copy");
  const actionRow = new FakeElement("div", { class: "agent-turn" }, "Copy").append(copy);
  const markdown = new FakeElement("div", { class: "markdown prose" }, "I");
  const responseShell = new FakeElement("div", { "data-testid": "conversation-turn-2", class: "thread" }, "Copy I")
    .append(marker, actionRow, markdown);
  const conversation = new FakeElement("main", { role: "main" }, "Review bundle Copy I")
    .append(user, responseShell);
  const body = new FakeElement("body", {}, "Review bundle Copy I").append(conversation);
  const doc = new FakeDocument(body);

  const extraction = extractResponse(doc);

  assert.equal(extraction.method, "copy_scope_dom_fallback");
  assert.equal(extraction.text, "I");
  assert.equal(extraction.has_copy_button, true);
});

test("extractResponse does not reuse a copy button from an earlier response frame", () => {
  const user = new FakeElement("article", { "data-message-author-role": "user", class: "user-turn" }, "Review bundle");
  const oldMarker = new FakeElement("div", { "data-message-author-role": "assistant" }, "");
  const oldMarkdown = new FakeElement("div", { class: "markdown prose" }, "Old answer");
  const oldCopy = new FakeElement("button", { "aria-label": "Copy" }, "Copy");
  const oldFrame = new FakeElement("div", { "data-testid": "conversation-turn-old" }, "Old answer Copy")
    .append(oldMarker, oldMarkdown, new FakeElement("div", { class: "agent-turn" }, "Copy").append(oldCopy));
  const newMarker = new FakeElement("div", { "data-message-author-role": "assistant" }, "");
  const newMarkdown = new FakeElement("div", { class: "markdown prose" }, "Partial answer");
  const newFrame = new FakeElement("div", { "data-testid": "conversation-turn-new" }, "Partial answer")
    .append(newMarker, newMarkdown);
  const conversation = new FakeElement("main", { role: "main" }, "Review bundle Old answer Copy Partial answer")
    .append(user, oldFrame, newFrame);
  const body = new FakeElement("body", {}, "Review bundle Old answer Copy Partial answer").append(conversation);
  const doc = new FakeDocument(body);

  const extraction = extractResponse(doc);

  assert.equal(extraction.method, "assistant_dom_fallback");
  assert.equal(extraction.text, "Partial answer");
  assert.equal(extraction.has_copy_button, false);
});

test("extractResponse accepts one transcript copy button for one assistant response after the latest user", () => {
  const user = new FakeElement("article", { "data-message-author-role": "user", class: "user-turn" }, "Review bundle");
  const marker = new FakeElement("div", { "data-message-author-role": "assistant" }, "");
  const markdown = new FakeElement("div", { class: "markdown prose" }, "I");
  const assistantTurn = new FakeElement("div", { class: "turn-messages" }, "I").append(marker, markdown);
  const copy = new FakeElement("button", { "aria-label": "Copy", noLayout: true }, "Copy");
  const detachedActionRow = new FakeElement("div", { class: "agent-turn" }, "Copy").append(copy);
  const conversation = new FakeElement("main", { role: "main" }, "Review bundle I Copy")
    .append(user, assistantTurn, detachedActionRow);
  const body = new FakeElement("body", {}, "Review bundle I Copy").append(conversation);
  const doc = new FakeDocument(body);

  const extraction = extractResponse(doc);

  assert.equal(extraction.method, "copy_scope_dom_fallback");
  assert.equal(extraction.text, "I");
  assert.equal(extraction.has_copy_button, true);
});

test("extractResponse does not use an unscoped transcript copy button when multiple assistant responses follow the latest user", () => {
  const user = new FakeElement("article", { "data-message-author-role": "user", class: "user-turn" }, "Review bundle");
  const oldMarker = new FakeElement("div", { "data-message-author-role": "assistant" }, "");
  const oldMarkdown = new FakeElement("div", { class: "markdown prose" }, "Old answer");
  const oldTurn = new FakeElement("div", { class: "turn-messages" }, "Old answer").append(oldMarker, oldMarkdown);
  const copy = new FakeElement("button", { "aria-label": "Copy", noLayout: true }, "Copy");
  const detachedActionRow = new FakeElement("div", { class: "agent-turn" }, "Copy").append(copy);
  const newMarker = new FakeElement("div", { "data-message-author-role": "assistant" }, "");
  const newMarkdown = new FakeElement("div", { class: "markdown prose" }, "Partial answer");
  const newTurn = new FakeElement("div", { class: "turn-messages" }, "Partial answer").append(newMarker, newMarkdown);
  const conversation = new FakeElement("main", { role: "main" }, "Review bundle Old answer Copy Partial answer")
    .append(user, oldTurn, detachedActionRow, newTurn);
  const body = new FakeElement("body", {}, "Review bundle Old answer Copy Partial answer").append(conversation);
  const doc = new FakeDocument(body);

  const extraction = extractResponse(doc);

  assert.equal(extraction.method, "assistant_dom_fallback");
  assert.equal(extraction.text, "Partial answer");
  assert.equal(extraction.has_copy_button, false);
});

test("extractResponse reports long idle assistant text with an unscoped copy affordance", () => {
  const longAnswer = "Final Pro review paragraph with concrete evidence.\n".repeat(160);
  const user = new FakeElement("article", { "data-message-author-role": "user", class: "user-turn" }, "Review bundle");
  const oldMarker = new FakeElement("div", { "data-message-author-role": "assistant" }, "");
  const oldMarkdown = new FakeElement("div", { class: "markdown prose" }, "Old answer");
  const oldTurn = new FakeElement("div", { class: "turn-messages" }, "Old answer").append(oldMarker, oldMarkdown);
  const copy = new FakeElement("button", { "aria-label": "Copy", noLayout: true }, "Copy");
  const detachedActionRow = new FakeElement("div", { class: "agent-turn" }, "Copy").append(copy);
  const newMarker = new FakeElement("div", { "data-message-author-role": "assistant" }, "");
  const newMarkdown = new FakeElement("div", { class: "markdown prose" }, longAnswer);
  const newTurn = new FakeElement("div", { class: "turn-messages" }, longAnswer).append(newMarker, newMarkdown);
  const conversation = new FakeElement("main", { role: "main" }, `Review bundle Old answer Copy ${longAnswer}`)
    .append(user, oldTurn, detachedActionRow, newTurn);
  const body = new FakeElement("body", {}, `Review bundle Old answer Copy ${longAnswer}`).append(conversation);
  const doc = new FakeDocument(body);

  const extraction = extractResponse(doc);

  assert.equal(extraction.method, "assistant_dom_fallback");
  assert.equal(extraction.text, longAnswer.trim());
  assert.equal(extraction.is_generating, false);
  assert.equal(extraction.copy_button_count, 1);
  assert.equal(extraction.has_copy_button, false);
});

test("extractResponse associates a copy button after the assistant markdown text node", () => {
  const user = new FakeElement("article", { "data-message-author-role": "user", class: "user-turn" }, "Review bundle");
  const marker = new FakeElement("div", { "data-message-author-role": "assistant" }, "");
  const markdown = new FakeElement("div", { class: "markdown prose" }, "I");
  const assistantTurn = new FakeElement("div", { class: "turn-messages" }, "Thought for 7m 44s\n\nI")
    .append(marker, markdown);
  const copy = new FakeElement("button", { "aria-label": "Copy" }, "Copy");
  const copyTurn = new FakeElement("div", { class: "agent-turn" }, "Copy").append(copy);
  const conversation = new FakeElement("main", { role: "main" }, "Review bundle Thought for 7m 44s I Copy")
    .append(user, assistantTurn, copyTurn);
  const body = new FakeElement("body", {}, "Review bundle Thought for 7m 44s I Copy").append(conversation);
  const doc = new FakeDocument(body);

  const extraction = extractResponse(doc);

  assert.equal(extraction.method, "copy_scope_dom_fallback");
  assert.equal(extraction.text, "I");
  assert.equal(extraction.has_copy_button, true);
  assert.equal(extraction.copy_button_count, 1);
});

test("extractResponse associates a copy button before the assistant markdown text node", () => {
  const user = new FakeElement("article", { "data-message-author-role": "user", class: "user-turn" }, "Review bundle");
  const marker = new FakeElement("div", { "data-message-author-role": "assistant" }, "");
  const copy = new FakeElement("button", { "aria-label": "Copy" }, "Copy");
  const markdown = new FakeElement("div", { class: "markdown prose" }, "I");
  const assistantTurn = new FakeElement("div", { class: "turn-messages" }, "Thought for 7m 44s\n\nI")
    .append(marker, copy, markdown);
  const conversation = new FakeElement("main", { role: "main" }, "Review bundle Copy Thought for 7m 44s I")
    .append(user, assistantTurn);
  const body = new FakeElement("body", {}, "Review bundle Copy Thought for 7m 44s I").append(conversation);
  const doc = new FakeDocument(body);

  const extraction = extractResponse(doc);

  assert.equal(extraction.method, "copy_scope_dom_fallback");
  assert.equal(extraction.text, "I");
  assert.equal(extraction.has_copy_button, true);
  assert.equal(extraction.copy_button_count, 1);
});

test("extractResponse associates a visually hidden copy button with assistant markdown", () => {
  const user = new FakeElement("article", { "data-message-author-role": "user", class: "user-turn" }, "Review bundle");
  const marker = new FakeElement("div", { "data-message-author-role": "assistant" }, "");
  const markdown = new FakeElement("div", { class: "markdown prose" }, "I");
  const copy = new FakeElement("button", { "aria-label": "Copy", style: "opacity:0; pointer-events:none" }, "Copy");
  const assistantTurn = new FakeElement("div", { class: "turn-messages" }, "Thought for 7m 24s\n\nI")
    .append(marker, markdown);
  const copyTurn = new FakeElement("div", { class: "agent-turn" }, "Copy").append(copy);
  const conversation = new FakeElement("main", { role: "main" }, "Review bundle Thought for 7m 24s I Copy")
    .append(user, assistantTurn, copyTurn);
  const body = new FakeElement("body", {}, "Review bundle Thought for 7m 24s I Copy").append(conversation);
  const doc = new FakeDocument(body);

  const extraction = extractResponse(doc);

  assert.equal(extraction.method, "copy_scope_dom_fallback");
  assert.equal(extraction.text, "I");
  assert.equal(extraction.has_copy_button, true);
});

test("extractResponse associates a zero-layout hidden copy button with assistant markdown", () => {
  const user = new FakeElement("article", { "data-message-author-role": "user", class: "user-turn" }, "Review bundle");
  const marker = new FakeElement("div", { "data-message-author-role": "assistant" }, "");
  const markdown = new FakeElement("div", { class: "markdown prose" }, "I");
  const copy = new FakeElement("button", { "aria-label": "Copy", noLayout: true }, "Copy");
  const assistantTurn = new FakeElement("div", { class: "turn-messages" }, "I")
    .append(marker, markdown);
  const copyTurn = new FakeElement("div", { class: "agent-turn" }, "Copy").append(copy);
  const conversation = new FakeElement("main", { role: "main" }, "Review bundle I Copy")
    .append(user, assistantTurn, copyTurn);
  const body = new FakeElement("body", {}, "Review bundle I Copy").append(conversation);
  const doc = new FakeDocument(body);

  const extraction = extractResponse(doc);

  assert.equal(extraction.method, "copy_scope_dom_fallback");
  assert.equal(extraction.text, "I");
  assert.equal(extraction.has_copy_button, true);
});

test("extractResponse returns all rendered markdown blocks from one assistant turn", () => {
  const user = new FakeElement("article", { "data-message-author-role": "user", class: "user-turn" }, "Review bundle");
  const marker = new FakeElement("div", { "data-message-author-role": "assistant" }, "");
  const intro = new FakeElement("div", { class: "markdown prose" }, "I will review this.");
  const findings = new FakeElement("div", { class: "markdown prose" }, "I have actionable comments.");
  const copy = new FakeElement("button", { "aria-label": "Copy", style: "opacity:0; pointer-events:none" }, "Copy");
  const assistantTurn = new FakeElement("div", { class: "turn-messages" }, "I will review this. I have actionable comments.")
    .append(marker, intro, findings);
  const actionRow = new FakeElement("div", { class: "agent-turn" }, "Copy").append(copy);
  const conversation = new FakeElement("main", { role: "main" }, "Review bundle I will review this. I have actionable comments. Copy")
    .append(user, assistantTurn, actionRow);
  const body = new FakeElement("body", {}, "Review bundle I will review this. I have actionable comments. Copy").append(conversation);
  const doc = new FakeDocument(body);

  const extraction = extractResponse(doc);

  assert.equal(extraction.method, "copy_scope_dom_fallback");
  assert.equal(extraction.text, "I will review this.\n\nI have actionable comments.");
  assert.equal(extraction.has_copy_button, true);
});

test("extractResponse excludes a nested Sources citation affordance from the assistant answer", () => {
  const user = new FakeElement("article", { "data-message-author-role": "user", class: "user-turn" }, "Review bundle");
  const answer = new FakeElement("div", { class: "markdown prose" }, "PASS\nReview evidence only.");
  const sources = new FakeElement("button", {
    "aria-label": "Sources",
    "aria-expanded": "false",
    "data-testid": "citations-button"
  }, "Sources").append(new FakeElement("div", { class: "markdown" }, "Sources"));
  const copy = new FakeElement("button", { "aria-label": "Copy" }, "Copy");
  const assistant = new FakeElement(
    "article",
    { "data-message-author-role": "assistant" },
    "PASS\nReview evidence only.\nSources\nCopy"
  ).append(answer, sources, copy);
  const conversation = new FakeElement("main", { role: "main" }, "Review bundle PASS Review evidence only. Sources Copy")
    .append(user, assistant);
  const body = new FakeElement("body", {}, "Review bundle PASS Review evidence only. Sources Copy").append(conversation);
  const doc = new FakeDocument(body);

  const extraction = extractResponse(doc);

  assert.equal(extraction.method, "copy_scope_dom_fallback");
  assert.equal(extraction.text, "PASS\nReview evidence only.");
  assert.equal(extraction.has_copy_button, true);
});

test("extractResponse preserves a legitimate answer button labeled Sources", () => {
  const user = new FakeElement("article", { "data-message-author-role": "user", class: "user-turn" }, "Choose an action");
  const answerButton = withChildNodes(
    new FakeElement("button", { "aria-label": "Sources" }),
    new FakeTextNode("Sources")
  );
  const answer = withChildNodes(
    new FakeElement("div", { class: "markdown prose" }),
    new FakeTextNode("Choose "),
    answerButton,
    new FakeTextNode(" to continue.")
  );
  const copy = new FakeElement("button", { "aria-label": "Copy" }, "Copy");
  const assistant = new FakeElement(
    "article",
    { "data-message-author-role": "assistant" },
    "Choose Sources to continue.\nCopy"
  ).append(answer, copy);
  const conversation = new FakeElement("main", { role: "main" }, "Choose an action Choose Sources to continue. Copy")
    .append(user, assistant);
  const body = new FakeElement("body", {}, "Choose an action Choose Sources to continue. Copy").append(conversation);
  const doc = new FakeDocument(body);

  const extraction = extractResponse(doc);

  assert.equal(extraction.method, "copy_scope_dom_fallback");
  assert.equal(extraction.text, "Choose Sources to continue.");
});

test("extractResponse preserves a button-only answer in an explicit nested assistant node", () => {
  const user = new FakeElement("article", { "data-message-author-role": "user", class: "user-turn" }, "Choose an action");
  const answerButton = withChildNodes(
    new FakeElement("button", { "aria-label": "Sources" }),
    new FakeTextNode("Sources")
  );
  const explicitAssistant = new FakeElement(
    "div",
    { "data-message-author-role": "assistant" },
    "Sources"
  ).append(answerButton);
  const copy = new FakeElement("button", { "aria-label": "Copy response" }, "Copy response");
  const assistantTurn = new FakeElement("div", { class: "turn-messages" }, "Sources Copy response")
    .append(explicitAssistant, copy);
  const conversation = new FakeElement("main", { role: "main" }, "Choose an action Sources Copy response")
    .append(user, assistantTurn);
  const body = new FakeElement("body", {}, "Choose an action Sources Copy response").append(conversation);
  const doc = new FakeDocument(body);

  const extraction = extractResponse(doc);

  assert.equal(extraction.method, "copy_scope_dom_fallback");
  assert.equal(extraction.text, "Sources");
  assert.equal(extraction.has_copy_button, true);
});

test("extractResponse preserves legitimate answer markup titled Open source repository", () => {
  const user = new FakeElement("article", { "data-message-author-role": "user", class: "user-turn" }, "Where is the code?");
  const repositoryLink = withChildNodes(
    new FakeElement("a", { title: "Open source repository" }),
    new FakeTextNode("the repository")
  );
  const answer = withChildNodes(
    new FakeElement("div", { class: "markdown prose" }),
    new FakeTextNode("Visit "),
    repositoryLink,
    new FakeTextNode(" now.")
  );
  const copy = new FakeElement("button", { "aria-label": "Copy" }, "Copy");
  const assistant = new FakeElement(
    "article",
    { "data-message-author-role": "assistant" },
    "Visit the repository now.\nCopy"
  ).append(answer, copy);
  const conversation = new FakeElement("main", { role: "main" }, "Where is the code? Visit the repository now. Copy")
    .append(user, assistant);
  const body = new FakeElement("body", {}, "Where is the code? Visit the repository now. Copy").append(conversation);
  const doc = new FakeDocument(body);

  const extraction = extractResponse(doc);

  assert.equal(extraction.method, "copy_scope_dom_fallback");
  assert.equal(extraction.text, "Visit the repository now.");
});

test("extractResponse excludes a localized citation widget by stable structural class", () => {
  const user = new FakeElement("article", { "data-message-author-role": "user", class: "user-turn" }, "Revisar");
  const citation = withChildNodes(
    new FakeElement("button", { "aria-label": "Fuentes", class: "group/footnote bg-transparent" }),
    new FakeTextNode("Fuentes")
  );
  const answer = withChildNodes(
    new FakeElement("div", { class: "markdown prose" }),
    new FakeTextNode("APROBADO"),
    citation
  );
  const copy = new FakeElement("button", { "aria-label": "Copy" }, "Copy");
  const assistant = new FakeElement(
    "article",
    { "data-message-author-role": "assistant" },
    "APROBADO Fuentes Copy"
  ).append(answer, copy);
  const conversation = new FakeElement("main", { role: "main" }, "Revisar APROBADO Fuentes Copy")
    .append(user, assistant);
  const body = new FakeElement("body", {}, "Revisar APROBADO Fuentes Copy").append(conversation);
  const doc = new FakeDocument(body);

  const extraction = extractResponse(doc);

  assert.equal(extraction.method, "copy_scope_dom_fallback");
  assert.equal(extraction.text, "APROBADO");
});

test("extractResponse preserves interleaved textContent semantics while removing a citation subtree", () => {
  const user = new FakeElement("article", { "data-message-author-role": "user", class: "user-turn" }, "Review");
  const emphasis = withChildNodes(
    new FakeElement("strong"),
    new FakeTextNode("inline")
  );
  const citation = withChildNodes(
    new FakeElement("button", { "aria-label": "Sources", class: "group/footnote bg-transparent" }),
    new FakeTextNode("Sources")
  );
  const answer = withChildNodes(
    new FakeElement("div", { class: "markdown prose" }),
    new FakeTextNode("Review "),
    emphasis,
    new FakeTextNode(" answer"),
    citation,
    new FakeTextNode(" after.")
  );
  const copy = new FakeElement("button", { "aria-label": "Copy" }, "Copy");
  const assistant = new FakeElement(
    "article",
    { "data-message-author-role": "assistant" },
    "Review inline answerSources after.\nCopy"
  ).append(answer, copy);
  const conversation = new FakeElement("main", { role: "main" }, "Review Review inline answerSources after. Copy")
    .append(user, assistant);
  const body = new FakeElement("body", {}, "Review Review inline answerSources after. Copy").append(conversation);
  const doc = new FakeDocument(body);

  const extraction = extractResponse(doc);

  assert.equal(extraction.method, "copy_scope_dom_fallback");
  assert.equal(extraction.text, "Review **inline** answer after.");
});

test("extractResponse does not promote a Sources-only citation affordance to assistant text", () => {
  const user = new FakeElement("article", { "data-message-author-role": "user", class: "user-turn" }, "Review bundle");
  const sources = new FakeElement("button", {
    "aria-label": "Sources",
    "aria-expanded": "false",
    "data-testid": "citations-button"
  }, "Sources").append(new FakeElement("div", { class: "markdown" }, "Sources"));
  const copy = new FakeElement("button", { "aria-label": "Copy" }, "Copy");
  const assistant = new FakeElement("article", { "data-message-author-role": "assistant" }, "Sources\nCopy")
    .append(sources, copy);
  const conversation = new FakeElement("main", { role: "main" }, "Review bundle Sources Copy")
    .append(user, assistant);
  const body = new FakeElement("body", {}, "Review bundle Sources Copy").append(conversation);
  const doc = new FakeDocument(body);

  const extraction = extractResponse(doc);

  assert.equal(extraction.method, "page_text_fallback");
  assert.equal(extraction.turn_index, -1);
});

test("extractResponse preserves a legitimate Sources heading and answer content", () => {
  const user = new FakeElement("article", { "data-message-author-role": "user", class: "user-turn" }, "List sources");
  const answer = new FakeElement(
    "div",
    { class: "markdown prose" },
    "Sources\n- Architecture.md\n- PLAN.md"
  );
  const copy = new FakeElement("button", { "aria-label": "Copy" }, "Copy");
  const assistant = new FakeElement(
    "article",
    { "data-message-author-role": "assistant" },
    "Sources\n- Architecture.md\n- PLAN.md\nCopy"
  ).append(answer, copy);
  const conversation = new FakeElement("main", { role: "main" }, "List sources Sources Architecture PLAN Copy")
    .append(user, assistant);
  const body = new FakeElement("body", {}, "List sources Sources Architecture PLAN Copy").append(conversation);
  const doc = new FakeDocument(body);

  const extraction = extractResponse(doc);

  assert.equal(extraction.method, "copy_scope_dom_fallback");
  assert.equal(extraction.text, "Sources\n- Architecture.md\n- PLAN.md");
});

test("extractResponse uses the latest user transcript scope for split action rows", () => {
  const user = new FakeElement("article", { "data-message-author-role": "user", class: "user-turn" }, "Review bundle");
  const marker = new FakeElement("div", { "data-message-author-role": "assistant" }, "");
  const markdown = new FakeElement("div", { class: "markdown prose" }, "Final answer");
  const innerThread = new FakeElement("div", { class: "thread" }, "Final answer")
    .append(marker, markdown);
  const copy = new FakeElement("button", { "aria-label": "Copy", style: "opacity:0; pointer-events:none" }, "Copy");
  const actionRow = new FakeElement("div", { class: "agent-turn" }, "Copy").append(copy);
  const conversation = new FakeElement("main", { role: "main" }, "Review bundle Final answer Copy")
    .append(user, innerThread, actionRow);
  const body = new FakeElement("body", {}, "Review bundle Final answer Copy").append(conversation);
  const doc = new FakeDocument(body);

  const extraction = extractResponse(doc);

  assert.equal(extraction.method, "copy_scope_dom_fallback");
  assert.equal(extraction.text, "Final answer");
  assert.equal(extraction.has_copy_button, true);
});

test("extractResponse does not promote a sibling response-action Sources button over assistant text", () => {
  const user = new FakeElement("article", { "data-message-author-role": "user", class: "user-turn" }, "Review bundle");
  const marker = new FakeElement("div", { "data-message-author-role": "assistant" }, "");
  const markdown = new FakeElement("div", { class: "markdown prose" }, "PASS\nReview evidence only.");
  const assistantTurn = new FakeElement("div", { class: "turn-messages" }, "PASS\nReview evidence only.")
    .append(marker, markdown);
  const copy = new FakeElement("button", { "aria-label": "Copy response" }, "Copy response");
  const sources = new FakeElement("button", { "aria-label": "Sources" }, "Sources");
  const actionRow = withChildNodes(
    new FakeElement("div", { class: "agent-turn", "aria-label": "Response actions" }),
    copy,
    sources
  );
  const conversation = new FakeElement("main", { role: "main" }, "Review bundle PASS Review evidence only. Copy response Sources")
    .append(user, assistantTurn, actionRow);
  const body = new FakeElement("body", {}, "Review bundle PASS Review evidence only. Copy response Sources").append(conversation);
  const doc = new FakeDocument(body);

  const extraction = extractResponse(doc);

  assert.equal(extraction.method, "copy_scope_dom_fallback");
  assert.equal(extraction.text, "PASS\nReview evidence only.");
  assert.equal(extraction.has_copy_button, true);
});

test("extractResponse preserves unmarked copy-scoped div text outside action controls", () => {
  const copy = new FakeElement("button", { "aria-label": "Copy response" }, "Copy response");
  const assistant = withChildNodes(
    new FakeElement("div", { class: "agent-turn" }),
    new FakeTextNode("Plain assistant answer"),
    copy
  );
  const body = new FakeElement("body", {}, "Plain assistant answer Copy response").append(assistant);
  const doc = new FakeDocument(body);

  const extraction = extractResponse(doc);

  assert.equal(extraction.method, "copy_scope_dom_fallback");
  assert.equal(extraction.text, "Plain assistant answer");
  assert.equal(extraction.has_copy_button, true);
});

test("extractResponse walks past plain thread wrappers to the transcript scope", () => {
  const userMarkdown = new FakeElement("div", { class: "markdown prose" }, "Review bundle");
  const user = new FakeElement("div", { class: "thread" }, "Review bundle")
    .append(new FakeElement("div", { class: "turn-messages", "data-message-author-role": "user" }, "Review bundle").append(userMarkdown));
  const marker = new FakeElement("div", { "data-message-author-role": "assistant" }, "");
  const markdown = new FakeElement("div", { class: "markdown prose" }, "I");
  const assistant = new FakeElement("div", { class: "thread" }, "I")
    .append(new FakeElement("div", { class: "turn-messages" }, "I").append(marker, markdown));
  const copy = new FakeElement("button", { "aria-label": "Copy", noLayout: true }, "Copy");
  const actionRow = new FakeElement("div", { class: "agent-turn" }, "Copy").append(copy);
  const transcript = new FakeElement("main", { role: "main" }, "Review bundle I Copy")
    .append(user, assistant, actionRow);
  const body = new FakeElement("body", {}, "Review bundle I Copy").append(transcript);
  const doc = new FakeDocument(body);

  const extraction = extractResponse(doc);

  assert.equal(extraction.method, "copy_scope_dom_fallback");
  assert.equal(extraction.text, "I");
  assert.equal(extraction.has_copy_button, true);
});

test("extractResponse ignores display-none copy buttons after assistant markdown", () => {
  const user = new FakeElement("article", { "data-message-author-role": "user", class: "user-turn" }, "Review bundle");
  const marker = new FakeElement("div", { "data-message-author-role": "assistant" }, "");
  const markdown = new FakeElement("div", { class: "markdown prose" }, "I");
  const copy = new FakeElement("button", { "aria-label": "Copy", style: "display:none" }, "Copy");
  const assistantTurn = new FakeElement("div", { class: "turn-messages" }, "Thought for 7m 24s\n\nI")
    .append(marker, markdown);
  const copyTurn = new FakeElement("div", { class: "agent-turn" }, "Copy").append(copy);
  const conversation = new FakeElement("main", { role: "main" }, "Review bundle Thought for 7m 24s I Copy")
    .append(user, assistantTurn, copyTurn);
  const body = new FakeElement("body", {}, "Review bundle Thought for 7m 24s I Copy").append(conversation);
  const doc = new FakeDocument(body);

  const extraction = extractResponse(doc);

  assert.equal(extraction.method, "assistant_dom_fallback");
  assert.equal(extraction.text, "I");
  assert.equal(extraction.has_copy_button, false);
});

test("extractResponse does not associate a stale copy button before the latest user turn", () => {
  const oldAnswer = new FakeElement("div", { class: "markdown prose" }, "Old answer");
  const oldCopy = new FakeElement("button", { "aria-label": "Copy" }, "Copy");
  const user = new FakeElement("article", { "data-message-author-role": "user", class: "user-turn" }, "Review bundle");
  const marker = new FakeElement("div", { "data-message-author-role": "assistant" }, "");
  const markdown = new FakeElement("div", { class: "markdown prose" }, "I");
  const assistantTurn = new FakeElement("div", { class: "turn-messages" }, "Thought for 7m 44s\n\nI")
    .append(marker, markdown);
  const conversation = new FakeElement("main", { role: "main" }, "Old answer Copy Review bundle Thought for 7m 44s I")
    .append(oldAnswer, oldCopy, user, assistantTurn);
  const body = new FakeElement("body", {}, "Old answer Copy Review bundle Thought for 7m 44s I").append(conversation);
  const doc = new FakeDocument(body);

  const extraction = extractResponse(doc);

  assert.equal(extraction.method, "assistant_dom_fallback");
  assert.equal(extraction.text, "I");
  assert.equal(extraction.has_copy_button, false);
});

test("extractResponse ignores popover copy controls after assistant markdown", () => {
  const user = new FakeElement("article", { "data-message-author-role": "user", class: "user-turn" }, "Review bundle");
  const marker = new FakeElement("div", { "data-message-author-role": "assistant" }, "");
  const markdown = new FakeElement("div", { class: "markdown prose" }, "Final answer");
  const assistantTurn = new FakeElement("div", { class: "turn-messages" }, "Final answer")
    .append(marker, markdown);
  const popover = new FakeElement("div", { role: "dialog" }, "Copy link")
    .append(new FakeElement("button", { "aria-label": "Copy link" }, "Copy"));
  const conversation = new FakeElement("main", { role: "main" }, "Review bundle Final answer Copy link")
    .append(user, assistantTurn, popover);
  const body = new FakeElement("body", {}, "Review bundle Final answer Copy link").append(conversation);
  const doc = new FakeDocument(body);

  const extraction = extractResponse(doc);

  assert.equal(extraction.method, "assistant_dom_fallback");
  assert.equal(extraction.text, "Final answer");
  assert.equal(extraction.has_copy_button, false);
});

test("extractResponse ignores thought-only assistant chrome", () => {
  const assistant = new FakeElement("article", { "data-message-author-role": "assistant" }, "Thought for 9m 55s\n\nShow more");
  const body = new FakeElement("body", {}, "Question Thought for 9m 55s Show more").append(assistant);
  const doc = new FakeDocument(body);

  const extraction = extractResponse(doc);

  assert.equal(extraction.method, "page_text_fallback");
  assert.equal(extraction.assistant_count, 1);
});

test("extractResponse strips thought chrome while keeping a real assistant answer", () => {
  const assistant = new FakeElement("article", { "data-message-author-role": "assistant" }, "Thought for 9m 55s\n\nHigh - real finding remains.");
  const body = new FakeElement("body", {}, "Question High - real finding remains.").append(assistant);
  const doc = new FakeDocument(body);

  const extraction = extractResponse(doc);

  assert.equal(extraction.method, "assistant_dom_fallback");
  assert.equal(extraction.text, "High - real finding remains.");
});

test("extractResponse does not treat Show more reasoning link as assistant content", () => {
  const assistant = new FakeElement("article", { "data-message-author-role": "assistant" }, "Show reasoning");
  const body = new FakeElement("body", {}, "Question Show reasoning").append(assistant);
  const doc = new FakeDocument(body);

  const extraction = extractResponse(doc);

  assert.equal(extraction.method, "page_text_fallback");
  assert.equal(extraction.assistant_count, 1);
});

test("extractResponse falls back to textContent when assistant innerText is empty", () => {
  const copy = new FakeElement("button", { "aria-label": "Copy" }, "Copy");
  const assistant = new FakeElement("article", { "data-message-author-role": "assistant" }, "Answer only in textContent")
    .append(copy);
  assistant.innerText = "";
  const body = new FakeElement("body", {}, "Answer only in textContent").append(assistant);
  const doc = new FakeDocument(body);

  const extraction = extractResponse(doc);

  assert.equal(extraction.method, "copy_scope_dom_fallback");
  assert.equal(extraction.text, "Answer only in textContent");
  assert.equal(extraction.has_copy_button, true);
});

test("extractResponse does not treat user markdown as assistant content", () => {
  const user = new FakeElement("article", { "data-message-author-role": "user", class: "user-turn" }, "")
    .append(new FakeElement("div", { class: "markdown prose" }, "User prompt"));
  const body = new FakeElement("body", {}, "User prompt").append(user);
  const doc = new FakeDocument(body);

  const extraction = extractResponse(doc);

  assert.equal(extraction.method, "page_text_fallback");
  assert.equal(extraction.assistant_count, 0);
});

test("extractResponse uses standalone assistant markdown after an assistant role marker", () => {
  const user = new FakeElement("article", { "data-message-author-role": "user", class: "user-turn" }, "Review bundle");
  const marker = new FakeElement("div", { "data-message-author-role": "assistant" }, "");
  const answer = new FakeElement("div", { class: "markdown prose" }, "Final answer");
  const copy = new FakeElement("button", { "aria-label": "Copy" }, "Copy");
  const conversation = new FakeElement("main", { role: "main" }, "Review bundle Final answer").append(user, marker, answer, copy);
  const body = new FakeElement("body", {}, "Review bundle Final answer").append(conversation);
  const doc = new FakeDocument(body);

  const extraction = extractResponse(doc);

  assert.equal(extraction.method, "copy_scope_dom_fallback");
  assert.equal(extraction.text, "Final answer");
  assert.equal(extraction.preceding_user_count, 1);
  assert.equal(extraction.has_copy_button, true);
  assert.equal(extraction.assistant_count, 1);
});

test("extractResponse uses standalone markdown with zero-layout role markers", () => {
  const user = new FakeElement("div", { "data-message-author-role": "user", noLayout: true }, "Review bundle");
  const marker = new FakeElement("div", { "data-message-author-role": "assistant", noLayout: true }, "");
  const answer = new FakeElement("div", { class: "markdown prose" }, "Final answer");
  const copy = new FakeElement("button", { "aria-label": "Copy" }, "Copy");
  const conversation = new FakeElement("main", { role: "main" }, "Review bundle Final answer").append(user, marker, answer, copy);
  const body = new FakeElement("body", {}, "Review bundle Final answer").append(conversation);
  const doc = new FakeDocument(body);

  const extraction = extractResponse(doc);

  assert.equal(extraction.method, "copy_scope_dom_fallback");
  assert.equal(extraction.text, "Final answer");
  assert.equal(extraction.user_count, 1);
  assert.equal(extraction.assistant_count, 1);
  assert.equal(extraction.has_copy_button, true);
});

test("extractResponse returns all standalone markdown blocks after one assistant role marker", () => {
  const user = new FakeElement("article", { "data-message-author-role": "user", class: "user-turn" }, "Review bundle");
  const marker = new FakeElement("div", { "data-message-author-role": "assistant" }, "");
  const intro = new FakeElement("div", { class: "markdown prose" }, "First part.");
  const conclusion = new FakeElement("div", { class: "markdown prose" }, "Second part.");
  const copy = new FakeElement("button", { "aria-label": "Copy" }, "Copy");
  const conversation = new FakeElement("main", { role: "main" }, "Review bundle First part. Second part. Copy")
    .append(user, marker, intro, conclusion, copy);
  const body = new FakeElement("body", {}, "Review bundle First part. Second part. Copy").append(conversation);
  const doc = new FakeDocument(body);

  const extraction = extractResponse(doc);

  assert.equal(extraction.method, "copy_scope_dom_fallback");
  assert.equal(extraction.text, "First part.\n\nSecond part.");
  assert.equal(extraction.has_copy_button, true);
});

test("extractResponse ignores standalone markdown with copy but without assistant ownership", () => {
  const user = new FakeElement("article", { "data-message-author-role": "user", class: "user-turn" }, "Review bundle");
  const answer = new FakeElement("div", { class: "markdown prose" }, "Final answer");
  const copy = new FakeElement("button", { "aria-label": "Copy" }, "Copy");
  const conversation = new FakeElement("main", { role: "main" }, "Review bundle Final answer").append(user, answer, copy);
  const body = new FakeElement("body", {}, "Review bundle Final answer").append(conversation);
  const doc = new FakeDocument(body);

  const extraction = extractResponse(doc);

  assert.equal(extraction.method, "page_text_fallback");
});

test("extractResponse does not use user-turn copy controls for standalone markdown", () => {
  const prompt = new FakeElement("div", { class: "markdown prose" }, "Review bundle");
  const userCopy = new FakeElement("button", { "aria-label": "Copy" }, "Copy");
  const user = new FakeElement("article", { "data-message-author-role": "user", class: "user-turn" }, "Review bundle")
    .append(prompt, userCopy);
  const marker = new FakeElement("div", { "data-message-author-role": "assistant" }, "");
  const answer = new FakeElement("div", { class: "markdown prose" }, "Final answer");
  const conversation = new FakeElement("main", { role: "main" }, "Review bundle Final answer")
    .append(user, marker, answer);
  const body = new FakeElement("body", {}, "Review bundle Final answer").append(conversation);
  const doc = new FakeDocument(body);

  const extraction = extractResponse(doc);

  assert.equal(extraction.method, "assistant_dom_fallback");
  assert.equal(extraction.text, "Final answer");
  assert.equal(extraction.has_copy_button, false);
});

test("extractResponse does not let a turn-like user wrapper hide later standalone markdown", () => {
  const user = new FakeElement("article", { "data-message-author-role": "user", "data-testid": "conversation-turn-1" }, "Review bundle");
  const marker = new FakeElement("div", { "data-message-author-role": "assistant" }, "");
  const answer = new FakeElement("div", { class: "markdown prose" }, "Final answer");
  const copy = new FakeElement("button", { "aria-label": "Copy" }, "Copy");
  const conversation = new FakeElement("main", { role: "main" }, "Review bundle Final answer").append(user, marker, answer, copy);
  const body = new FakeElement("body", {}, "Review bundle Final answer").append(conversation);
  const doc = new FakeDocument(body);

  const extraction = extractResponse(doc);

  assert.equal(extraction.method, "copy_scope_dom_fallback");
  assert.equal(extraction.text, "Final answer");
});

test("extractResponse uses standalone assistant markdown with a sibling role marker", () => {
  const user = new FakeElement("article", { "data-message-author-role": "user", class: "user-turn" }, "Review bundle");
  const marker = new FakeElement("div", { "data-message-author-role": "assistant" }, "");
  const answer = new FakeElement("div", { class: "markdown prose" }, "Final answer");
  const conversation = new FakeElement("main", { role: "main" }, "Review bundle Final answer").append(user, marker, answer);
  const body = new FakeElement("body", {}, "Review bundle Final answer").append(conversation);
  const doc = new FakeDocument(body);

  const extraction = extractResponse(doc);

  assert.equal(extraction.method, "assistant_dom_fallback");
  assert.equal(extraction.text, "Final answer");
  assert.equal(extraction.preceding_user_count, 1);
  assert.equal(extraction.has_copy_button, false);
  assert.equal(extraction.assistant_count, 1);
});

test("extractResponse uses the latest standalone assistant markdown candidate", () => {
  const user = new FakeElement("article", { "data-message-author-role": "user", class: "user-turn" }, "Review bundle");
  const partialMarker = new FakeElement("div", { "data-message-author-role": "assistant" }, "");
  const partial = new FakeElement("div", { class: "markdown prose" }, "Partial answer");
  const partialCopy = new FakeElement("button", { "aria-label": "Copy" }, "Copy");
  const answerMarker = new FakeElement("div", { "data-message-author-role": "assistant" }, "");
  const answer = new FakeElement("div", { class: "markdown prose" }, "Final answer");
  const copy = new FakeElement("button", { "aria-label": "Copy" }, "Copy");
  const conversation = new FakeElement("main", { role: "main" }, "Review bundle Partial answer Final answer")
    .append(user, partialMarker, partial, partialCopy, answerMarker, answer, copy);
  const body = new FakeElement("body", {}, "Review bundle Partial answer Final answer").append(conversation);
  const doc = new FakeDocument(body);

  const extraction = extractResponse(doc);

  assert.equal(extraction.method, "copy_scope_dom_fallback");
  assert.equal(extraction.text, "Final answer");
  assert.equal(extraction.has_copy_button, true);
});

test("extractResponse ignores standalone markdown when the assistant marker follows it", () => {
  const user = new FakeElement("article", { "data-message-author-role": "user", class: "user-turn" }, "Review bundle");
  const answer = new FakeElement("div", { class: "markdown prose" }, "Final answer");
  const marker = new FakeElement("div", { "data-message-author-role": "assistant" }, "");
  const conversation = new FakeElement("main", { role: "main" }, "Review bundle Final answer").append(user, answer, marker);
  const body = new FakeElement("body", {}, "Review bundle Final answer").append(conversation);
  const doc = new FakeDocument(body);

  const extraction = extractResponse(doc);

  assert.equal(extraction.method, "page_text_fallback");
});

test("extractResponse preserves generating state for standalone assistant markdown", () => {
  const user = new FakeElement("article", { "data-message-author-role": "user", class: "user-turn" }, "Review bundle");
  const marker = new FakeElement("div", { "data-message-author-role": "assistant" }, "");
  const answer = new FakeElement("div", { class: "markdown prose" }, "Partial answer");
  const copy = new FakeElement("button", { "aria-label": "Copy" }, "Copy");
  const stop = new FakeElement("button", { "aria-label": "Stop generating" }, "Stop");
  const conversation = new FakeElement("main", { role: "main" }, "Review bundle Partial answer Stop").append(user, marker, answer, copy, stop);
  const body = new FakeElement("body", {}, "Review bundle Partial answer Stop").append(conversation);
  const doc = new FakeDocument(body);

  const extraction = extractResponse(doc);

  assert.equal(extraction.method, "copy_scope_dom_fallback");
  assert.equal(extraction.text, "Partial answer");
  assert.equal(extraction.is_generating, true);
});

test("extractResponse ignores split user-role markdown with copy controls", () => {
  const marker = new FakeElement("div", { "data-message-author-role": "user" }, "");
  const prompt = new FakeElement("div", { class: "markdown prose" }, "User prompt");
  const copy = new FakeElement("button", { "aria-label": "Copy" }, "Copy");
  const userTurn = new FakeElement("div", { class: "turn-messages" }, "User prompt").append(marker, prompt, copy);
  const conversation = new FakeElement("main", { role: "main" }, "User prompt").append(userTurn);
  const body = new FakeElement("body", {}, "User prompt").append(conversation);
  const doc = new FakeDocument(body);

  const extraction = extractResponse(doc);

  assert.equal(extraction.method, "page_text_fallback");
  assert.equal(extraction.assistant_count, 0);
});

test("extractResponse ignores standalone markdown without assistant evidence", () => {
  const user = new FakeElement("article", { "data-message-author-role": "user", class: "user-turn" }, "Review bundle");
  const sidebar = new FakeElement("div", { class: "markdown prose" }, "Sidebar note");
  const conversation = new FakeElement("main", { role: "main" }, "Review bundle").append(user);
  const body = new FakeElement("body", {}, "Review bundle Sidebar note").append(conversation, sidebar);
  const doc = new FakeDocument(body);

  const extraction = extractResponse(doc);

  assert.equal(extraction.method, "page_text_fallback");
});

test("extractResponse ignores sidebar thread markdown with a copy button", () => {
  const user = new FakeElement("article", { "data-message-author-role": "user", class: "user-turn" }, "Review bundle");
  const conversation = new FakeElement("main", { role: "main" }, "Review bundle").append(user);
  const sidebar = new FakeElement("aside", {}, "Sidebar note")
    .append(new FakeElement("div", { class: "thread" }, "Sidebar note")
      .append(new FakeElement("div", { class: "markdown prose" }, "Sidebar note"), new FakeElement("button", { "aria-label": "Copy" }, "Copy")));
  const body = new FakeElement("body", {}, "Review bundle Sidebar note").append(conversation, sidebar);
  const doc = new FakeDocument(body);

  const extraction = extractResponse(doc);

  assert.equal(extraction.method, "page_text_fallback");
});

test("extractResponse ignores sidebar markdown with a copy button", () => {
  const user = new FakeElement("article", { "data-message-author-role": "user", class: "user-turn" }, "Review bundle");
  const conversation = new FakeElement("main", { role: "main" }, "Review bundle").append(user);
  const sidebar = new FakeElement("aside", {}, "Sidebar note")
    .append(new FakeElement("div", { class: "markdown prose" }, "Sidebar note"), new FakeElement("button", { "aria-label": "Copy" }, "Copy"));
  const body = new FakeElement("body", {}, "Review bundle Sidebar note").append(conversation, sidebar);
  const doc = new FakeDocument(body);

  const extraction = extractResponse(doc);

  assert.equal(extraction.method, "page_text_fallback");
});

test("extractResponse ignores sidebar markdown inside the conversation landmark", () => {
  const user = new FakeElement("article", { "data-message-author-role": "user", class: "user-turn" }, "Review bundle");
  const sidebar = new FakeElement("aside", {}, "Sidebar note")
    .append(new FakeElement("div", { class: "markdown prose" }, "Sidebar note"), new FakeElement("button", { "aria-label": "Copy" }, "Copy"));
  const conversation = new FakeElement("main", { role: "main" }, "Review bundle Sidebar note").append(user, sidebar);
  const body = new FakeElement("body", {}, "Review bundle Sidebar note").append(conversation);
  const doc = new FakeDocument(body);

  const extraction = extractResponse(doc);

  assert.equal(extraction.method, "page_text_fallback");
});

test("extractResponse does not reuse standalone markdown before the latest user turn", () => {
  const oldAnswer = new FakeElement("div", { class: "markdown prose" }, "Old answer");
  const copy = new FakeElement("button", { "aria-label": "Copy" }, "Copy");
  const user = new FakeElement("article", { "data-message-author-role": "user", class: "user-turn" }, "New prompt");
  const conversation = new FakeElement("main", { role: "main" }, "Old answer New prompt").append(oldAnswer, copy, user);
  const body = new FakeElement("body", {}, "Old answer New prompt").append(conversation);
  const doc = new FakeDocument(body);

  const extraction = extractResponse(doc);

  assert.equal(extraction.method, "page_text_fallback");
});

test("ensureFreshChat rejects existing attachments", async () => {
  const composer = new FakeElement("textarea", { placeholder: "Message ChatGPT" });
  const attachment = new FakeElement("div", { "data-testid": "attachment-file" }, "old.md");
  const body = new FakeElement("body", {}, "old.md").append(composer, attachment);
  const doc = new FakeDocument(body);

  await assert.rejects(
    () => ensureFreshChat(doc, { run_id: "run_dirty" }, { timeoutMs: 30, intervalMs: 10 }),
    /not a clean fresh chat/
  );
});

// Field failure: a new chat that held a 191-character draft from an earlier
// failed run refused every later run with composer_text_chars 191.
test("ensureFreshChat clears a leftover new-chat draft", async () => {
  const composer = new FakeElement("textarea", { placeholder: "Message ChatGPT", value: "old draft" });
  const body = new FakeElement("body", {}, "").append(composer);
  const doc = new FakeDocument(body);

  const fresh = await ensureFreshChat(doc, { run_id: "run_draft" }, { timeoutMs: 100, intervalMs: 10 });

  assert.equal(fresh.status, "fresh");
  assert.equal(fresh.cleared_draft_chars, "old draft".length);
  assert.equal(composer.value, "");
});

test("ensureFreshChat clicks New Chat before accepting an existing conversation", async () => {
  const composer = new FakeElement("textarea", { placeholder: "Message ChatGPT" });
  const body = new FakeElement("body", {}, "").append(composer);
  const doc = new FakeDocument(body);
  doc.defaultView.location.pathname = "/c/existing";
  const newChat = new FakeElement("a", {
    href: "/",
    "aria-label": "New chat",
    onClick: () => {
      doc.defaultView.location.pathname = "/";
    }
  }, "New chat");
  body.append(newChat);

  const fresh = await ensureFreshChat(doc, { run_id: "run_fresh" }, { timeoutMs: 100, intervalMs: 10 });

  assert.equal(newChat.clicked, true);
  assert.equal(fresh.status, "fresh");
  assert.equal(fresh.pathname, "/");
});

test("ensureFreshChat rejects old transcript residue on a fresh-looking path", async () => {
  const composer = new FakeElement("textarea", { placeholder: "Message ChatGPT" });
  const user = new FakeElement("article", { "data-message-author-role": "user" }, "old prompt");
  const assistant = new FakeElement("article", { "data-message-author-role": "assistant" }, "old answer");
  const body = new FakeElement("body", {}, "Message ChatGPT old prompt old answer").append(composer, user, assistant);
  const doc = new FakeDocument(body);

  await assert.rejects(
    () => ensureFreshChat(doc, { run_id: "run_dirty" }, { timeoutMs: 30, intervalMs: 10 }),
    /old conversation transcript did not clear|not a clean fresh chat/
  );
});

test("ensureConversationLoaded accepts the requested conversation with a composer", async () => {
  const composer = new FakeElement("textarea", { placeholder: "Message ChatGPT" });
  const body = new FakeElement("body", {}, "").append(composer);
  const doc = new FakeDocument(body);
  doc.defaultView.location.pathname = "/c/conv-123";

  const loaded = await ensureConversationLoaded(doc, "conv-123", { timeoutMs: 30, intervalMs: 10 });

  assert.equal(loaded.status, "loaded");
  assert.equal(loaded.conversation_id, "conv-123");
  assert.equal(loaded.pathname, "/c/conv-123");
});

test("ensureConversationLoaded rejects the wrong conversation before send", async () => {
  const composer = new FakeElement("textarea", { placeholder: "Message ChatGPT" });
  const body = new FakeElement("body", {}, "").append(composer);
  const doc = new FakeDocument(body);
  doc.defaultView.location.pathname = "/c/other";

  await assert.rejects(
    () => ensureConversationLoaded(doc, "conv-123", { timeoutMs: 30, intervalMs: 10 }),
    (error) => error.code === "conversation_not_loaded"
  );
});

test("ensureConversationLoaded reports unavailable when the requested conversation has no composer", async () => {
  const body = new FakeElement("body", {}, "Conversation not found");
  const doc = new FakeDocument(body);
  doc.defaultView.location.pathname = "/c/conv-123";
  doc.defaultView.location.href = "https://chatgpt.com/c/conv-123?_yoetz=run_resume";

  await assert.rejects(
    () => ensureConversationLoaded(doc, "conv-123", { timeoutMs: 30, intervalMs: 10 }),
    (error) => {
      assert.equal(error.code, "conversation_unavailable");
      assert.equal(error.phase, "upload");
      assert.equal(error.side_effect_started, false);
      assert.equal(error.requested_conversation_id, "conv-123");
      assert.equal(error.current_url, "https://chatgpt.com/c/conv-123?_yoetz=run_resume");
      return true;
    }
  );
});

test("ensureConversationLoaded reports unavailable when an error page still renders a composer", async () => {
  const composer = new FakeElement("textarea", { placeholder: "Message ChatGPT" });
  const body = new FakeElement("body", {}, "Conversation not found Message ChatGPT").append(composer);
  const doc = new FakeDocument(body);
  doc.defaultView.location.pathname = "/c/conv-404";
  doc.defaultView.location.href = "https://chatgpt.com/c/conv-404?_yoetz=run_resume";

  await assert.rejects(
    () => ensureConversationLoaded(doc, "conv-404", { timeoutMs: 30, intervalMs: 10 }),
    (error) => {
      assert.equal(error.code, "conversation_unavailable");
      assert.equal(error.phase, "upload");
      assert.equal(error.side_effect_started, false);
      assert.equal(error.requested_conversation_id, "conv-404");
      assert.equal(error.current_conversation_id, "conv-404");
      assert.equal(error.current_url, "https://chatgpt.com/c/conv-404?_yoetz=run_resume");
      return true;
    }
  );
});

test("ensureConversationLoaded reports unavailable from page banner even with prior transcript residue", async () => {
  const priorAssistant = new FakeElement("article", { "data-message-author-role": "assistant" }, "Earlier assistant answer");
  const banner = new FakeElement("div", { role: "alert" }, "This conversation has been archived");
  const composer = new FakeElement("textarea", { placeholder: "Message ChatGPT" });
  const body = new FakeElement("body", {}, "Earlier assistant answer This conversation has been archived Message ChatGPT")
    .append(priorAssistant, banner, composer);
  const doc = new FakeDocument(body);
  doc.defaultView.location.pathname = "/c/conv-archived";
  doc.defaultView.location.href = "https://chatgpt.com/c/conv-archived?_yoetz=run_resume";

  await assert.rejects(
    () => ensureConversationLoaded(doc, "conv-archived", { timeoutMs: 30, intervalMs: 10 }),
    (error) => {
      assert.equal(error.code, "conversation_unavailable");
      assert.equal(error.phase, "upload");
      assert.equal(error.side_effect_started, false);
      assert.equal(error.requested_conversation_id, "conv-archived");
      assert.equal(error.current_conversation_id, "conv-archived");
      assert.equal(error.current_url, "https://chatgpt.com/c/conv-archived?_yoetz=run_resume");
      return true;
    }
  );
});

test("ensureConversationLoaded ignores unavailable text quoted inside prior transcript residue", async () => {
  const priorAssistant = new FakeElement("article", { "data-message-author-role": "assistant" }, "Example text: you do not have access to this conversation");
  const composer = new FakeElement("textarea", { placeholder: "Message ChatGPT" });
  const body = new FakeElement("body", {}, "Example text: you do not have access to this conversation Message ChatGPT")
    .append(priorAssistant, composer);
  const doc = new FakeDocument(body);
  doc.defaultView.location.pathname = "/c/conv-123";

  const loaded = await ensureConversationLoaded(doc, "conv-123", { timeoutMs: 30, intervalMs: 10 });

  assert.equal(loaded.status, "loaded");
  assert.equal(loaded.conversation_id, "conv-123");
});

test("uploadFile accepts hidden composer-scoped file inputs", async () => {
  const previousDataTransfer = globalThis.DataTransfer;
  globalThis.DataTransfer = FakeDataTransfer;
  try {
    const composer = new FakeElement("textarea", { placeholder: "Message ChatGPT" });
    const upload = new FakeElement("input", {
      type: "file",
      accept: "text/markdown",
      style: "display:none",
      onChange: () => body.append(new FakeElement("div", { "data-testid": "attachment-file" }, "hidden.md"))
    });
    const body = new FakeElement("body", {}, "").append(composer, upload);
    const doc = new FakeDocument(body);

    const file = new File(["bundle"], "hidden.md", { type: "text/markdown" });
    await uploadFile(doc, file, { timeoutMs: 100, intervalMs: 10 });

    assert.equal(upload.files[0].name, "hidden.md");
    assert.ok(upload.events.includes("change"));
  } finally {
    globalThis.DataTransfer = previousDataTransfer;
  }
});

test("uploadFile opens attachment UI when the file input is lazy", async () => {
  const previousDataTransfer = globalThis.DataTransfer;
  globalThis.DataTransfer = FakeDataTransfer;
  try {
    const composer = new FakeElement("textarea", { placeholder: "Message ChatGPT" });
    const body = new FakeElement("body", {}, "lazy.md").append(composer);
    const attach = new FakeElement("button", {
      "aria-label": "Attach files",
      onClick: () => {
        body.append(new FakeElement("input", {
          type: "file",
          accept: "text/markdown",
          style: "display:none",
          onChange: () => body.append(new FakeElement("div", { "data-testid": "attachment-file" }, "lazy.md"))
        }));
      }
    }, "Attach");
    body.append(attach);
    const doc = new FakeDocument(body);

    const file = new File(["bundle"], "lazy.md", { type: "text/markdown" });
    await uploadFile(doc, file, { timeoutMs: 100, intervalMs: 10, attachmentMenuDelayMs: 0 });

    const upload = body.children.find((child) => child.tagName === "INPUT");
    assert.equal(attach.clicked, true);
    assert.equal(upload.files[0].name, "lazy.md");
  } finally {
    globalThis.DataTransfer = previousDataTransfer;
  }
});

test("fake ChatGPT controls can mount after the tab reports loaded", async () => {
  const previousDataTransfer = globalThis.DataTransfer;
  const previousInputEvent = globalThis.InputEvent;
  globalThis.DataTransfer = FakeDataTransfer;
  globalThis.InputEvent = class extends Event {
    constructor(type, init = {}) {
      super(type, init);
      this.inputType = init.inputType;
      this.data = init.data;
    }
  };
  try {
    const body = new FakeElement("body", {}, "");
    const doc = new FakeDocument(body);
    const composer = new FakeElement("textarea", { id: "prompt-textarea", placeholder: "Message ChatGPT" });
    const upload = new FakeElement("input", {
      type: "file",
      accept: "text/markdown",
      onChange: () => body.append(new FakeElement("div", { "data-testid": "attachment-file" }, "bundle.md"))
    });
    const send = new FakeElement("button", { "data-testid": "send-button", "aria-label": "Send prompt" }, "Send");
    send.disabled = true;

    setTimeout(() => body.append(composer), 20);
    await insertPrompt(doc, "late prompt", { timeoutMs: 250, intervalMs: 10 });
    assert.equal(composer.value, "late prompt");

    setTimeout(() => body.append(upload), 20);
    const file = new File(["bundle"], "bundle.md", { type: "text/markdown" });
    await uploadFile(doc, file, { timeoutMs: 250, intervalMs: 10 });
    assert.equal(upload.files[0].name, "bundle.md");

    body.append(send);
    setTimeout(() => {
      send.disabled = false;
    }, 20);
    await clickSend(doc, { timeoutMs: 250, intervalMs: 10 });
    assert.equal(send.clicked, true);
  } finally {
    globalThis.DataTransfer = previousDataTransfer;
    globalThis.InputEvent = previousInputEvent;
  }
});

test("uploadFile waits for a new composer-scoped attachment tile", async () => {
  const previousDataTransfer = globalThis.DataTransfer;
  globalThis.DataTransfer = FakeDataTransfer;
  try {
    const composer = new FakeElement("textarea", { placeholder: "Message ChatGPT" });
    const upload = new FakeElement("input", { type: "file", accept: "text/markdown", style: "display:none" });
    const staleSidebar = new FakeElement("div", { "data-testid": "attachment-sidebar" }, "bundle.md");
    const body = new FakeElement("body", {}, "bundle.md").append(composer, upload, staleSidebar);
    const doc = new FakeDocument(body);

    const started = uploadFile(doc, new File(["bundle"], "bundle.md", { type: "text/markdown" }), {
      timeoutMs: 250,
      intervalMs: 10
    });
    await new Promise((resolve) => setTimeout(resolve, 25));
    assert.equal(upload.files[0].name, "bundle.md");
    assert.equal(staleSidebar.parentElement, body);

    const composerTile = new FakeElement("div", { "data-testid": "attachment-file" }, "bundle.md");
    composer.parentElement.append(composerTile);
    await started;
  } finally {
    globalThis.DataTransfer = previousDataTransfer;
  }
});

test("uploadFile accepts ChatGPT deduped attachment filenames", async () => {
  const previousDataTransfer = globalThis.DataTransfer;
  globalThis.DataTransfer = FakeDataTransfer;
  try {
    const composer = new FakeElement("textarea", { placeholder: "Message ChatGPT" });
    const send = new FakeElement("button", { "aria-label": "Send message" }, "Send");
    const upload = new FakeElement("input", {
      type: "file",
      accept: "text/markdown",
      style: "display:none",
      onChange: () => composer.parentElement.append(
        new FakeElement("div", { "aria-label": "bundle(13).md", class: "file-tile" }, "bundle(13).md")
      )
    });
    const body = new FakeElement("body", {}, "Message ChatGPT").append(composer, upload, send);
    const doc = new FakeDocument(body);

    await uploadFile(doc, new File(["bundle"], "bundle.md", { type: "text/markdown" }), {
      timeoutMs: 250,
      intervalMs: 10
    });

    assert.equal(upload.files[0].name, "bundle.md");
  } finally {
    globalThis.DataTransfer = previousDataTransfer;
  }
});

// Live 2026-10-08 (runs 20261008T080445Z_71232f, 20261008T080449Z_8e577c): the
// upload attached, but ChatGPT renamed the repeat upload with a timestamp and
// mounted it as a span.group/composer-attachment tile, so uploadFile reported
// attached=false with attachment_tiles=[].
test("uploadFile accepts ChatGPT timestamp-renamed attachment tiles", async () => {
  const previousDataTransfer = globalThis.DataTransfer;
  globalThis.DataTransfer = FakeDataTransfer;
  try {
    const composer = new FakeElement("textarea", { placeholder: "Message ChatGPT" });
    const send = new FakeElement("button", { "aria-label": "Send message" }, "Send");
    const upload = new FakeElement("input", {
      type: "file",
      accept: "text/markdown",
      style: "display:none",
      onChange: () => composer.parentElement.append(
        new FakeElement("span", { class: "group/composer-attachment relative block" }, "bundle(20261008-080525).md")
          .append(new FakeElement("button", { "aria-label": "Remove bundle(20261008-080525).md" }))
      )
    });
    const body = new FakeElement("body", {}, "Message ChatGPT").append(composer, upload, send);
    const doc = new FakeDocument(body);

    await uploadFile(doc, new File(["bundle"], "bundle.md", { type: "text/markdown" }), {
      timeoutMs: 250,
      intervalMs: 10
    });

    assert.equal(upload.files[0].name, "bundle.md");
  } finally {
    globalThis.DataTransfer = previousDataTransfer;
  }
});

test("uploadFile accepts one new attachment tile when ChatGPT hides the filename", async () => {
  const previousDataTransfer = globalThis.DataTransfer;
  globalThis.DataTransfer = FakeDataTransfer;
  try {
    const composer = new FakeElement("textarea", { placeholder: "Message ChatGPT" });
    const send = new FakeElement("button", { "aria-label": "Send message" }, "Send");
    const upload = new FakeElement("input", {
      type: "file",
      accept: "text/markdown",
      style: "display:none",
      onChange: () => composer.parentElement.append(
        new FakeElement("div", { "aria-label": "Attached file", class: "file-tile" }, "File")
      )
    });
    const body = new FakeElement("body", {}, "Message ChatGPT").append(composer, upload, send);
    const doc = new FakeDocument(body);

    await uploadFile(doc, new File(["bundle"], "bundle.md", { type: "text/markdown" }), {
      timeoutMs: 250,
      intervalMs: 10
    });

    assert.equal(upload.files[0].name, "bundle.md");
  } finally {
    globalThis.DataTransfer = previousDataTransfer;
  }
});

test("uploadFile rejects a pre-existing composer-scoped node bearing only the filename", async () => {
  // Locks the regression behind H6: a composer-scoped node whose text
  // contains the bundle filename but which lacks any attachment-tile
  // selector (no [class*="file-tile"], no [data-testid*="attachment"]) must
  // not satisfy hasAttachmentNamed on the first poll. Pre-fix the broad
  // hasAttachmentNamed fallback matched such nodes while the narrow
  // baseline selector skipped them during capture, so uploadFile completed
  // without an actual file being attached. Aligning baseline capture to
  // the same broad candidate selector closes the gap.
  const previousDataTransfer = globalThis.DataTransfer;
  globalThis.DataTransfer = FakeDataTransfer;
  try {
    const composer = new FakeElement("textarea", { placeholder: "Message ChatGPT" });
    const upload = new FakeElement("input", { type: "file", accept: "text/markdown", style: "display:none" });
    const stalePlaceholder = new FakeElement("div", {}, "Drop bundle.md here to attach");
    const body = new FakeElement("body", {}, "Drop bundle.md here to attach")
      .append(composer, upload, stalePlaceholder);
    const doc = new FakeDocument(body);

    await assert.rejects(
      () => uploadFile(doc, new File(["bundle"], "bundle.md", { type: "text/markdown" }), {
        timeoutMs: 40,
        intervalMs: 10
      }),
      /did not complete/
    );
  } finally {
    globalThis.DataTransfer = previousDataTransfer;
  }
});

test("uploadFile does not accept a stale pre-upload composer attachment", async () => {
  const previousDataTransfer = globalThis.DataTransfer;
  globalThis.DataTransfer = FakeDataTransfer;
  try {
    const composer = new FakeElement("textarea", { placeholder: "Message ChatGPT" });
    const upload = new FakeElement("input", { type: "file", accept: "text/markdown", style: "display:none" });
    const staleTile = new FakeElement("div", { "data-testid": "attachment-file" }, "bundle.md");
    const body = new FakeElement("body", {}, "bundle.md").append(composer, upload, staleTile);
    const doc = new FakeDocument(body);

    await assert.rejects(
      () => uploadFile(doc, new File(["bundle"], "bundle.md", { type: "text/markdown" }), {
        timeoutMs: 40,
        intervalMs: 10
      }),
      /did not complete/
    );
  } finally {
    globalThis.DataTransfer = previousDataTransfer;
  }
});

test("extractResponse ignores code-copy buttons as final assistant affordances", () => {
  const codeCopy = new FakeElement("button", { "aria-label": "Copy code" }, "Copy");
  const pre = new FakeElement("pre", {}, "const x = 1;").append(codeCopy);
  const assistant = new FakeElement("article", { "data-message-author-role": "assistant" }, "const x = 1;")
    .append(pre);
  const body = new FakeElement("body", {}, "const x = 1;").append(assistant);
  const doc = new FakeDocument(body);

  const extraction = extractResponse(doc);

  assert.equal(extraction.has_copy_button, false);
  assert.equal(extraction.copy_button_count, 0);
});

test("hidden ancestors make controls invisible", async () => {
  const send = new FakeElement("button", { "aria-label": "Send message" }, "Send");
  const hiddenForm = new FakeElement("form", { "aria-hidden": "true" }, "").append(send);
  const composer = new FakeElement("textarea", { placeholder: "Message ChatGPT" });
  const body = new FakeElement("body", {}, "").append(composer, hiddenForm);
  const doc = new FakeDocument(body);

  await assert.rejects(
    () => clickSend(doc, { timeoutMs: 40, intervalMs: 10, minTimeoutMs: 0 }),
    /send button not found/
  );
});

test("clickSend rejects conversation drift immediately before clicking send", async () => {
  const composer = new FakeElement("div", { id: "prompt-textarea", role: "textbox" }, "Review this");
  const send = new FakeElement("button", { "aria-label": "Send prompt", "aria-disabled": "true" }, "");
  const body = new FakeElement("body", {}, "Review this").append(composer, send);
  const doc = new FakeDocument(body);
  doc.defaultView.location.href = "https://chatgpt.com/c/conv-123?_yoetz=run_resume";
  doc.defaultView.location.pathname = "/c/conv-123";

  setTimeout(() => {
    doc.defaultView.location.href = "https://chatgpt.com/c/other?_yoetz=run_resume";
    doc.defaultView.location.pathname = "/c/other";
    delete send.attrs["aria-disabled"];
  }, 20);

  await assert.rejects(
    () => clickSend(doc, {
      expectedConversationId: "conv-123",
      timeoutMs: 250,
      intervalMs: 10,
      minTimeoutMs: 0
    }),
    (error) => {
      assert.equal(error.code, "conversation_changed");
      assert.equal(error.phase, "send");
      assert.equal(error.side_effect_started, true);
      assert.equal(error.requested_conversation_id, "conv-123");
      assert.equal(error.current_conversation_id, "other");
      return true;
    }
  );
  assert.equal(send.clicked, false);
});

test("clickSend waits for a visible ChatGPT send control to become enabled", async () => {
  const composer = new FakeElement("div", { id: "prompt-textarea", role: "textbox" }, "Review this");
  const send = new FakeElement("button", { "aria-label": "Send prompt", "aria-disabled": "true" }, "");
  const body = new FakeElement("body", {}, "Review this").append(composer, send);
  const doc = new FakeDocument(body);

  setTimeout(() => {
    delete send.attrs["aria-disabled"];
  }, 20);

  await clickSend(doc, { timeoutMs: 250, intervalMs: 10 });
  assert.equal(send.clicked, true);
});

// yz-uv4: the one-time "Pro consumes usage faster" notice mounts after the
// picker sets Pro and would eat the send click. clickSend must dismiss it with
// "Got it" (never "Adjust effort") before the irreversible click, and fail
// closed if it stays open. Fails on main (no dismissal there).
test("yz-uv4: clickSend dismisses the Pro usage notice with Got it before sending", async () => {
  const composer = new FakeElement("div", { id: "prompt-textarea", role: "textbox" }, "Reply with exactly: ASTRA-OK");
  const send = new FakeElement("button", { "aria-label": "Send prompt" }, "");
  const adjustEffort = new FakeElement("button", {}, "Adjust effort");
  const gotIt = new FakeElement("button", {}, "Got it");
  const dialog = new FakeElement("div", { role: "dialog", "data-state": "open" },
    "Pro consumes usage faster\nPro thinks more to help with challenging tasks, so you may reach your usage limit sooner.")
    .append(adjustEffort, gotIt);
  const body = new FakeElement("body", {}).append(composer, send, dialog);
  const doc = new FakeDocument(body);
  // Got it dismisses the notice (Radix flips data-state on the next commit).
  gotIt.onClick = () => { dialog.setAttribute("data-state", "closed"); };

  await clickSend(doc, { timeoutMs: 250, intervalMs: 10 });

  assert.equal(gotIt.clicked, true, "the notice must be dismissed with Got it");
  assert.equal(adjustEffort.clicked ?? false, false, "Adjust effort must never be clicked");
  assert.equal(send.clicked, true, "the send click lands after the notice is dismissed");
});

// yz-uv4 post-click recovery: the notice mounts on the FIRST send click (the
// pre-click check saw no dialog). retrySendAfterProUsageNotice must dismiss it
// and re-send exactly once, producing one user turn; status ok.
test("yz-uv4: notice mounting on the first send click is recovered with one re-send", async () => {
  // The notice is a Radix modal portal under <body>: while open it sets
  // aria-hidden="true" on the app root holding the composer and the turns, so
  // isVisible() rejects them (findComposer null, findUserTurns []). The
  // recovery must dismiss FIRST, then read. Models run cd0676.
  const composer = new FakeElement("div", { id: "prompt-textarea", role: "textbox", value: "ASTRA-OK" }, "ASTRA-OK");
  const send = new FakeElement("button", { "aria-label": "Send prompt" }, "");
  const adjustEffort = new FakeElement("button", {}, "Adjust effort");
  const gotIt = new FakeElement("button", {}, "Got it");
  const dialog = new FakeElement("div", { role: "dialog", "data-state": "open" },
    "Pro consumes usage faster").append(adjustEffort, gotIt);
  // App root holds the composer and (later) the user turn; hidden while open.
  const appRoot = new FakeElement("div", { "aria-hidden": "true" }, "").append(composer, send);
  const body = new FakeElement("body", {}).append(appRoot, dialog);
  const doc = new FakeDocument(body);
  // Sanity: notice open; the composer/turns are invisible to the lookups.
  assert.equal(proUsageNoticeOpen(doc), true);
  assert.equal(sendAcceptanceBaseline(doc).user_count, 0);
  let clicks = 0;
  // The re-send (after Got it dismisses the notice) produces the user turn.
  send.onClick = () => {
    clicks += 1;
    composer.value = "";
    composer.innerText = "";
    composer.textContent = "";
    appRoot.append(new FakeElement("article", { "data-message-author-role": "user" }, "ASTRA-OK"));
  };
  gotIt.onClick = () => {
    dialog.setAttribute("data-state", "closed");
    appRoot.removeAttribute("aria-hidden"); // Radix clears hideOthers on close
  };

  // Pre-click baseline: no user turns yet.
  const baseline = sendAcceptanceBaseline(doc);
  const result = await retrySendAfterProUsageNotice(doc, { timeoutMs: 250, intervalMs: 10 }, baseline);
  assert.deepEqual(result, { retried: true });
  assert.equal(clicks, 1, "exactly one re-send");
  assert.equal(gotIt.clicked, true);
  assert.equal(adjustEffort.clicked ?? false, false);
  assert.equal(sendAcceptanceBaseline(doc).user_count, 1, "exactly one user turn");
});

test("yz-uv4: a resumed conversation retries past its earlier turns", async () => {
  // --resume: one earlier turn already exists. The recovery must re-send when
  // the count is unchanged from the baseline (1 == 1), producing ONE new turn.
  const composer = new FakeElement("div", { id: "prompt-textarea", role: "textbox", value: "ASTRA-OK" }, "ASTRA-OK");
  const send = new FakeElement("button", { "aria-label": "Send prompt" }, "");
  const gotIt = new FakeElement("button", {}, "Got it");
  const dialog = new FakeElement("div", { role: "dialog", "data-state": "open" },
    "Pro consumes usage faster").append(gotIt);
  const earlierTurn = new FakeElement("article", { "data-message-author-role": "user" }, "earlier");
  const appRoot = new FakeElement("div", { "aria-hidden": "true" }, "").append(composer, send, earlierTurn);
  const body = new FakeElement("body", {}).append(appRoot, dialog);
  const doc = new FakeDocument(body);
  const baseline = { user_count: 1 };
  let clicks = 0;
  send.onClick = () => {
    clicks += 1;
    composer.value = "";
    composer.innerText = "";
    composer.textContent = "";
    appRoot.append(new FakeElement("article", { "data-message-author-role": "user" }, "ASTRA-OK"));
  };
  gotIt.onClick = () => {
    dialog.setAttribute("data-state", "closed");
    appRoot.removeAttribute("aria-hidden");
  };
  const result = await retrySendAfterProUsageNotice(doc, { timeoutMs: 250, intervalMs: 10 }, baseline);
  assert.deepEqual(result, { retried: true }, "earlier turns must not block the retry");
  assert.equal(clicks, 1, "exactly one re-send");
  assert.equal(sendAcceptanceBaseline(doc).user_count, 2, "one earlier + one new turn");
});

test("yz-uv4: recovery refuses to re-send when a user turn already exists", async () => {
  // A user turn EXISTS behind the modal (aria-hidden). After dismissing, the
  // visible lookup finds it, so the guard must refuse to re-send.
  const composer = new FakeElement("div", { id: "prompt-textarea", role: "textbox" }, "");
  const send = new FakeElement("button", { "aria-label": "Send prompt" }, "");
  const gotIt = new FakeElement("button", {}, "Got it");
  const dialog = new FakeElement("div", { role: "dialog", "data-state": "open" },
    "Pro consumes usage faster").append(gotIt);
  const userTurn = new FakeElement("article", { "data-message-author-role": "user" }, "ASTRA-OK");
  const appRoot = new FakeElement("div", { "aria-hidden": "true" }, "").append(composer, send, userTurn);
  const body = new FakeElement("body", {}).append(appRoot, dialog);
  const doc = new FakeDocument(body);
  gotIt.onClick = () => {
    dialog.setAttribute("data-state", "closed");
    appRoot.removeAttribute("aria-hidden");
  };
  // Baseline 0: the turn that appeared is a NEW acceptance, so do not re-send.
  const result = await retrySendAfterProUsageNotice(doc, { timeoutMs: 250, intervalMs: 10 }, { user_count: 0 });
  assert.equal(result, null, "no re-send once a turn exists (duplicate-submission guard)");
  assert.equal(send.clicked ?? false, false);
});

test("yz-uv4: clickSend fails closed when the Pro usage notice stays open", async () => {
  const composer = new FakeElement("div", { id: "prompt-textarea", role: "textbox" }, "hi");
  const send = new FakeElement("button", { "aria-label": "Send prompt" }, "");
  const gotIt = new FakeElement("button", {}, "Got it");
  const dialog = new FakeElement("div", { role: "dialog", "data-state": "open" },
    "Pro consumes usage faster").append(gotIt);
  const body = new FakeElement("body", {}).append(composer, send, dialog);
  const doc = new FakeDocument(body);
  // Got it does NOT dismiss (defect): the notice stays open.

  await assert.rejects(
    () => clickSend(doc, { timeoutMs: 250, intervalMs: 10, minTimeoutMs: 0 }),
    (error) => error.code === "pro_usage_notice_not_dismissed"
  );
  assert.equal(send.clicked ?? false, false, "the send click must not land behind the open modal");
});

test("clickSend runs the final guard before clicking the current send control", async () => {
  const composer = new FakeElement("div", { id: "prompt-textarea", role: "textbox" }, "Review this");
  const send = new FakeElement("button", { "aria-label": "Send prompt" }, "");
  const replacement = new FakeElement("button", { "aria-label": "Send prompt" }, "");
  const body = new FakeElement("body", {}, "Review this").append(composer, send);
  const doc = new FakeDocument(body);
  let guardCalls = 0;

  await clickSend(doc, {
    timeoutMs: 250,
    intervalMs: 10,
    beforeClick: async () => {
      guardCalls += 1;
      send.hidden = true;
      body.append(replacement);
    }
  });

  assert.equal(guardCalls, 1);
  assert.equal(send.clicked, false);
  assert.equal(replacement.clicked, true);
});

test("clickSend rejects a surface flip between async guard and the click", async () => {
  const composer = new FakeElement("div", { id: "prompt-textarea", role: "textbox" }, "Review this");
  const send = new FakeElement("button", { "aria-label": "Send prompt" }, "");
  const body = new FakeElement("body", {}, "Review this").append(composer, send);
  const doc = new FakeDocument(body);
  let surface = "chat";

  await assert.rejects(
    () => clickSend(doc, {
      timeoutMs: 250,
      intervalMs: 10,
      beforeClick: async () => {
        queueMicrotask(() => { surface = "work"; });
      },
      verifyBeforeClick: () => {
        if (surface !== "chat") throw new Error("surface changed before send click");
      }
    }),
    /surface changed before send click/
  );
  assert.equal(send.clicked, false);
});

test("waitForSendAccepted requires a post-click conversation signal", async () => {
  const composer = new FakeElement("textarea", { placeholder: "Message ChatGPT", value: "Review this" });
  const send = new FakeElement("button", { "aria-label": "Send prompt" }, "Send");
  const body = new FakeElement("body", {}, "Review this").append(composer, send);
  const doc = new FakeDocument(body);
  const baseline = sendAcceptanceBaseline(doc);

  setTimeout(() => {
    body.append(new FakeElement("article", { "data-message-author-role": "user" }, "Review this"));
  }, 20);

  await clickSend(doc, { timeoutMs: 250, intervalMs: 10 });
  const accepted = await waitForSendAccepted(doc, baseline, { timeoutMs: 250, intervalMs: 10 });

  assert.equal(send.clicked, true);
  assert.equal(accepted.send_acceptance_signal, "user_turn");
});

test("waitForSendAccepted rejects a click that leaves ChatGPT idle", async () => {
  const composer = new FakeElement("textarea", { placeholder: "Message ChatGPT", value: "Review this" });
  const send = new FakeElement("button", { "aria-label": "Send prompt" }, "Send");
  const body = new FakeElement("body", {}, "Review this").append(composer, send);
  const doc = new FakeDocument(body);
  const baseline = sendAcceptanceBaseline(doc);

  await clickSend(doc, { timeoutMs: 250, intervalMs: 10 });

  await assert.rejects(
    () => waitForSendAccepted(doc, baseline, { timeoutMs: 30, intervalMs: 10 }),
    /did not accept the prompt/
  );
});

// yz-c1l: 2026-09-28 stop control is aria-label="Stop" (no stop-button testid).
test("yz-c1l: waitForSendAccepted accepts aria-label Stop as generation evidence", async () => {
  const composer = new FakeElement("div", {
    contenteditable: "true",
    role: "textbox",
    "aria-label": "Ask ChatGPT",
    class: "ProseMirror"
  }, "");
  const send = new FakeElement("button", { "aria-label": "Send prompt" }, "Send");
  const body = new FakeElement("body", {}, "").append(composer, send);
  const doc = new FakeDocument(body);
  const baseline = sendAcceptanceBaseline(doc);

  setTimeout(() => {
    body.append(new FakeElement("button", { "aria-label": "Stop", type: "button" }, ""));
  }, 20);

  await clickSend(doc, { timeoutMs: 250, intervalMs: 10 });
  const accepted = await waitForSendAccepted(doc, baseline, { timeoutMs: 250, intervalMs: 10 });

  assert.equal(accepted.send_acceptance_signal, "stop_control");
});

test("yz-c1l: waitForSendAccepted accepts a data-user-message-bubble turn", async () => {
  const composer = new FakeElement("div", {
    contenteditable: "true",
    role: "textbox",
    "aria-label": "Ask ChatGPT",
    class: "ProseMirror"
  }, "Review this");
  const send = new FakeElement("button", { "aria-label": "Send prompt" }, "Send");
  const body = new FakeElement("body", {}, "Review this").append(composer, send);
  const doc = new FakeDocument(body);
  const baseline = sendAcceptanceBaseline(doc);

  setTimeout(() => {
    const turn = new FakeElement("div", { "data-turn-key": "live-turn-0" });
    turn.append(new FakeElement("div", { "data-user-message-bubble": "true" }, "Review this"));
    body.append(turn);
  }, 20);

  await clickSend(doc, { timeoutMs: 250, intervalMs: 10 });
  const accepted = await waitForSendAccepted(doc, baseline, { timeoutMs: 250, intervalMs: 10 });

  assert.equal(accepted.send_acceptance_signal, "user_turn");
});

test("clickSend reports disabled send controls distinctly from missing controls", async () => {
  const composer = new FakeElement("div", { id: "prompt-textarea", role: "textbox" }, "Review this");
  const send = new FakeElement("button", { "aria-label": "Send prompt", "aria-disabled": "true" }, "");
  const body = new FakeElement("body", {}, "Review this").append(composer, send);
  const doc = new FakeDocument(body);

  await assert.rejects(
    () => clickSend(doc, { timeoutMs: 30, intervalMs: 10, minTimeoutMs: 0 }),
    (error) => {
      assert.match(error.message, /send button remained disabled/);
      assert.match(error.message, /composer_text_chars/);
      assert.match(error.message, /attachment_tiles/);
      assert.match(error.message, /alerts/);
      return true;
    }
  );
  assert.equal(send.clicked, false);
});

for (const testCase of [
  {
    name: "fails closed when the Chat surface control is absent",
    fixture: { includeChatSurface: false },
    selectionOptions: { model_selection_timeout_ms: 30, model_selection_interval_ms: 5 },
    expected: { status: "unavailable", failure_reason: "chat_surface_control_not_found" },
    mainOpens: 0,
    pillEvents: []
  },
  {
    name: "switches Work to Chat before selecting Latest Pro",
    fixture: { surface: "work" },
    expected: { status: "selected", model_used: "Latest Pro" },
    surface: { chatChecked: "true", workChecked: "false", chatClicked: true },
    mainOpens: 2
  },
  {
    name: "fails closed when Chat and Work are both marked selected",
    fixture: { surface: "chat", workChecked: true, chatClickUpdates: false },
    selectionOptions: { model_selection_timeout_ms: 30, model_selection_interval_ms: 5 },
    expected: { status: "unavailable", failure_reason: "chat_surface_selection_mismatch" },
    surface: { chatChecked: "true", workChecked: "true", chatClicked: true },
    mainOpens: 0
  },
  {
    name: "re-reads a delayed Chat surface toggle settle",
    fixture: { surface: "work", chatStateUpdateDelayMs: 100 },
    selectionOptions: { model_selection_timeout_ms: 500, model_selection_interval_ms: 5 },
    expected: {
      status: "selected",
      surface_state: { aria_checked: "true", aria_pressed: null, data_state: "on" }
    },
    minimumSurfaceVerificationAttempts: 2
  },
  {
    name: "fails closed when surface radio values do not match",
    fixture: { chatSurfaceValue: "unexpected-chat", workSurfaceValue: "unexpected-work" },
    selectionOptions: { model_selection_timeout_ms: 30, model_selection_interval_ms: 5 },
    expected: {
      status: "unavailable",
      failure_reason: "chat_surface_control_not_found",
      surface_observed_values: ["unexpected-chat", "unexpected-work"],
      surface_state: { aria_checked: null, aria_pressed: null, data_state: null }
    },
    mainOpens: 0
  },
  {
    name: "fails closed when Work cannot switch to Chat",
    fixture: { surface: "work", chatClickUpdates: false },
    selectionOptions: { model_selection_timeout_ms: 30, model_selection_interval_ms: 5 },
    expected: { status: "unavailable", failure_reason: "chat_surface_selection_mismatch" },
    surface: { chatClicked: true, workChecked: "true" },
    mainOpens: 0
  }
]) {
  pickerTest(`ChatGPT model selection surface: ${testCase.name}`, async () => {
    const fixture = makeLatestPickerFixture({
      family: "Latest",
      effort: "Pro",
      ...testCase.fixture
    });
    const result = await configureModelState(fixture.doc, testCase.selectionOptions ?? {});

    for (const [field, expected] of Object.entries(testCase.expected)) {
      assert.deepEqual(result[field], expected);
    }
    if (testCase.minimumSurfaceVerificationAttempts) {
      assert.ok(result.surface_verification_attempts >= testCase.minimumSurfaceVerificationAttempts);
    }
    if (testCase.surface) {
      if (testCase.surface.chatChecked) {
        assert.equal(fixture.surface.chat.getAttribute("aria-checked"), testCase.surface.chatChecked);
      }
      if (testCase.surface.workChecked) {
        assert.equal(fixture.surface.work.getAttribute("aria-checked"), testCase.surface.workChecked);
      }
      if (testCase.surface.chatClicked) {
        assert.equal(fixture.surface.chat.events.includes("click"), true);
      }
    }
    if (testCase.mainOpens !== undefined) assert.equal(fixture.mainOpens(), testCase.mainOpens);
    if (testCase.pillEvents) assert.deepEqual(fixture.pill.events, testCase.pillEvents);
  });
}

// yz-oke live 2026-10-08 (run 20261008T064017Z_7c31ff): a fresh chat labels
// the target family radio "GPT-6"; every leg verified, but model_used came
// out "GPT-6 Pro" and the send-time proof gate (model_used === "Latest Pro")
// refused the verified selection.
pickerTest("ChatGPT model selection reports Latest Pro when the family radio reads GPT-6", async () => {
  const fixture = makeLatestPickerFixture({
    family: "GPT-6",
    effort: "Pro",
    proLabel: "6 Pro",
    families: ["GPT-6", "GPT-5.6 Sol", "GPT-5.5"]
  });

  const result = await configureModelState(fixture.doc, {});

  assert.equal(result.status, "selected", JSON.stringify(result));
  assert.equal(result.model_used, "Latest Pro");
  assert.equal(result.closed_pill_text, "Pro");
  assert.equal(verifyChatgptModelSelectionBeforeSend(fixture.doc, result).ok, true);
});

// yz-89b live 2026-12-15 (run 20261215T110359Z_eb5134): after the GPT-6.3
// Astra drift the fresh-chat family rows are "Default" (checked),
// "GPT-6.3 Astra", "GPT-6.2 Sol", "GPT-6.1 Terra", "GPT-6 Luna Older
// models". Exact "Latest"/"GPT-6" labels no longer exist, so the target is the
// NEWEST versioned GPT row; "Default" and "Older models" are never selected.
pickerTest("yz-89b: ChatGPT model selection picks the newest versioned family, never Default", async () => {
  const fixture = makeLatestPickerFixture({
    family: "Default",
    effort: "Pro",
    proLabel: "Pro",
    families: ["Default", "GPT-6.3 Astra", "GPT-6.2 Sol", "GPT-6.1 Terra", "GPT-6 Luna"]
  });

  const result = await configureModelState(fixture.doc, {});

  assert.equal(result.status, "selected", JSON.stringify(result));
  assert.equal(result.model_used, "Latest Pro");
  assert.equal(result.family_label, "GPT-6.3 Astra");
  assert.equal(fixture.familyClicks(), 1, "exactly one family click, on the newest row");
  // Item 6: the codename pill "6.3 Astra Pro" must verify BOTH family and
  // effort, and "6.3 Astra" must not be read as naming another listed family
  // (the "6" token against "GPT-6 Luna").
  assert.equal(result.closed_pill_text, "6.3 Astra Pro");
  assert.equal(result.closed_pill_family_status, "verified");
  assert.equal(result.closed_pill_effort_status, "verified");
  assert.equal(verifyChatgptModelSelectionBeforeSend(fixture.doc, result).ok, true);
});

// Review item 3: a checked OLDEST row ("GPT-6 Luna") must not self-verify; the
// driver clicks the newest (GPT-6.3 Astra) even though Luna is checked. Bare
// "GPT-6" no longer has priority over a newer versioned row.
pickerTest("yz-89b: checked oldest family still selects the newest versioned row", async () => {
  const fixture = makeLatestPickerFixture({
    family: "GPT-6 Luna",
    effort: "Pro",
    proLabel: "Pro",
    families: ["Default", "GPT-6.3 Astra", "GPT-6.2 Sol", "GPT-6.1 Terra", "GPT-6 Luna"]
  });

  const result = await configureModelState(fixture.doc, {});

  assert.equal(result.status, "selected", JSON.stringify(result));
  assert.equal(result.model_used, "Latest Pro");
  assert.equal(result.family_label, "GPT-6.3 Astra");
  assert.equal(fixture.familyClicks(), 1, "one click, moving Luna -> Astra");
});

pickerTest("yz-89b: bare GPT-6 does not outrank a newer versioned family", async () => {
  const fixture = makeLatestPickerFixture({
    family: "GPT-6",
    effort: "Pro",
    proLabel: "Pro",
    families: ["GPT-6", "GPT-6.3 Astra"]
  });

  const result = await configureModelState(fixture.doc, {});

  assert.equal(result.status, "selected", JSON.stringify(result));
  assert.equal(result.family_label, "GPT-6.3 Astra");
  assert.equal(fixture.familyClicks(), 1);
});

pickerTest("yz-89b: no versioned family row fails closed instead of clicking Default", async () => {
  const fixture = makeLatestPickerFixture({
    family: "Default",
    effort: "Pro",
    families: ["Default", "Older models"]
  });

  const result = await configureModelState(fixture.doc, {});

  assert.equal(result.status, "unavailable", JSON.stringify(result));
  assert.equal(result.failure_reason, "model_family_not_found");
  assert.equal(fixture.familyClicks(), 0);
});

pickerTest("ChatGPT model selection prefers literal Latest over an earlier GPT-6 row", async () => {
  const fixture = makeLatestPickerFixture({
    family: "GPT-6",
    effort: "Pro",
    families: ["GPT-6", "Latest", "GPT-5.6 Sol"]
  });

  const result = await configureModelState(fixture.doc, {
    pickerTimeoutMs: 100, picker_settle_ms: 5, intervalMs: 25, actionSettleMs: 5
  });

  assert.equal(result.status, "selected", JSON.stringify(result));
  assert.equal(result.model_used, "Latest Pro");
  assert.equal(result.family_label, "Latest", "DOM order must not replace literal Latest with GPT-6");
  assert.equal(fixture.familyClicks(), 1);
});

pickerTest("ChatGPT model selection rejects a family change after the effort move", async () => {
  const fixture = makeLatestPickerFixture({
    family: "Latest",
    effort: "High",
    families: ["Latest", "GPT-6", "GPT-5.6 Sol"],
    familyAfterEffortSelection: "GPT-6"
  });

  const result = await configureModelState(fixture.doc, {
    pickerTimeoutMs: 100, picker_settle_ms: 5, intervalMs: 25, actionSettleMs: 5
  });

  assert.equal(result.status, "unavailable", JSON.stringify(result));
  assert.equal(result.failure_reason, "model_selection_verification_failed");
  assert.equal(result.family_label, "GPT-6");
});

pickerTest("ChatGPT post-close reread rejects a different automatic family", async () => {
  const fixture = makeLatestPickerFixture({
    family: "Latest",
    effort: "Pro",
    families: ["Latest", "GPT-6", "GPT-5.6 Sol"],
    proLabel: "6 Pro",
    pillLabelAfterSelection: "6 Pro",
    familyAfterFirstClose: "GPT-6"
  });

  const result = await configureModelState(fixture.doc, {
    pickerTimeoutMs: 100, picker_settle_ms: 5, intervalMs: 25, actionSettleMs: 5
  });

  assert.equal(result.status, "unavailable", "the post-close reread accepted GPT-6 after establishing Latest");
  assert.equal(result.closed_pill_text, "6 Pro");
  assert.equal(result.failure_reason, "post_close_model_reverification_failed");
  assert.equal(result.family_label, "Latest");
  assert.equal(result.post_close_family_status, "unverified");
  assert.equal(verifyChatgptModelSelectionBeforeSend(fixture.doc, result).ok, false);
});

// The label is documented by OpenAI; the menu uses the synthetic picker fixture.
pickerTest("ChatGPT selects the documented 6 Pro row under Latest and verifies the send proof", async () => {
  const fixture = makeLatestPickerFixture({ family: "Latest", effort: "High", proLabel: "6 Pro" });
  const selection = await configureModelState(fixture.doc, {
    pickerTimeoutMs: 200,
    intervalMs: 5,
    settleMs: 5,
    actionSettleMs: 5
  });

  assert.equal(selection.status, "selected", selection.failure_reason);
  assert.equal(fixture.effortClicks(), 1);
  assert.equal(selection.model_used, "Latest Pro");
  assert.equal(selection.closed_pill_text, "6\nPro");
  assert.equal(selection.post_close_family_status, "verified");
  assert.equal(selection.post_close_effort_status, "verified");
  fixture.pill.innerText = fixture.pill.textContent = "6 Pro";
  assert.equal(verifyChatgptModelSelectionBeforeSend(fixture.doc, selection).ok, true);
});

pickerTest("ChatGPT accepts an explicit Latest Pro pill with a checked 6 Pro tier", async () => {
  const fixture = makeLatestPickerFixture({
    family: "Latest",
    effort: "Pro",
    proLabel: "6 Pro",
    pillLabelAfterSelection: "Latest Pro"
  });
  const selection = await configureModelState(fixture.doc, {
    pickerTimeoutMs: 200, intervalMs: 5, settleMs: 5, actionSettleMs: 5
  });

  assert.equal(selection.status, "selected", selection.failure_reason);
  assert.equal(selection.closed_pill_family_status, "verified");
  assert.equal(verifyChatgptModelSelectionBeforeSend(fixture.doc, selection).ok, true);
});

for (const pillText of ["6.2 Pro", "7 Pro"]) {
  pickerTest(`ChatGPT refuses ${pillText} on first close of a checked 6 Pro tier`, async () => {
    const fixture = makeLatestPickerFixture({
      family: "Latest",
      effort: "Pro",
      proLabel: "6 Pro",
      pillLabelAfterSelection: pillText
    });
    const selection = await configureModelState(fixture.doc, {
      pickerTimeoutMs: 200, intervalMs: 5, settleMs: 5, actionSettleMs: 5
    });

    assert.equal(selection.closed_pill_text, pillText);
    assert.equal(selection.status, "unavailable", `verified ${pillText} as 6 Pro`);
  });

  pickerTest(`ChatGPT refuses ${pillText} drift just before send after selecting 6 Pro`, async () => {
    const fixture = makeLatestPickerFixture({ family: "Latest", effort: "Pro", proLabel: "6 Pro" });
    const selection = await configureModelState(fixture.doc, {
      pickerTimeoutMs: 200, intervalMs: 5, settleMs: 5, actionSettleMs: 5
    });
    assert.equal(selection.status, "selected", selection.failure_reason);
    assert.equal(selection.closed_pill_text, "6\nPro");

    fixture.pill.innerText = fixture.pill.textContent = pillText;
    const proof = verifyChatgptModelSelectionBeforeSend(fixture.doc, selection);
    assert.equal(proof.current_closed_pill_text, pillText);
    assert.equal(proof.ok, false, `send permitted after pill changed to ${pillText}`);
  });
}

pickerTest("ChatGPT does not treat 6.2 Pro as the documented Pro row", async () => {
  const fixture = makeLatestPickerFixture({ family: "Latest", effort: "High", proLabel: "6.2 Pro" });
  const selection = await configureModelState(fixture.doc, {
    pickerTimeoutMs: 200,
    intervalMs: 5,
    settleMs: 5,
    actionSettleMs: 5
  });

  assert.equal(selection.status, "unavailable");
  assert.equal(fixture.effortClicks(), 0);
  assert.equal(verifyChatgptModelSelectionBeforeSend(fixture.doc, selection).ok, false);
});

pickerTest("ChatGPT model selection accepts an absent surface toggle only with Chat composer proof", async () => {
  const fixture = makeLatestPickerFixture({
    family: "Latest",
    effort: "Pro",
    includeChatSurface: false
  });
  fixture.composer.setAttribute("aria-label", "Chat with ChatGPT");

  const result = await configureModelState(fixture.doc, {});

  assert.equal(result.status, "selected", JSON.stringify(result));
  assert.equal(result.model_used, "Latest Pro");
  assert.deepEqual(result.surface_observed_values, []);
  assert.equal(fixture.mainOpens(), 2);
});

pickerTest("ChatGPT model selection does not use composer proof when the surface group is hidden", async () => {
  const fixture = makeLatestPickerFixture({ family: "Latest", effort: "Pro" });
  fixture.surface.group.hidden = true;
  fixture.composer.setAttribute("aria-label", "Chat with ChatGPT");

  const result = await configureModelState(fixture.doc, {
    model_selection_timeout_ms: 30,
    model_selection_interval_ms: 5
  });

  assert.equal(result.status, "unavailable", JSON.stringify(result));
  assert.equal(result.failure_reason, "chat_surface_control_not_found");
  assert.equal(result.surface_evidence_seen, true);
  assert.deepEqual(result.surface_observed_values, []);
  assert.equal(fixture.mainOpens(), 0);
});

pickerTest("ChatGPT model selection does not hide a Work surface behind composer proof", async () => {
  const fixture = makeLatestPickerFixture({
    family: "Latest",
    effort: "Pro",
    surface: "work"
  });
  fixture.surface.group.hidden = true;
  fixture.composer.setAttribute("aria-label", "Chat with ChatGPT");

  const result = await configureModelState(fixture.doc, {
    model_selection_timeout_ms: 30,
    model_selection_interval_ms: 5
  });

  assert.equal(result.status, "unavailable", JSON.stringify(result));
  assert.equal(result.failure_reason, "chat_surface_control_not_found");
  assert.equal(result.surface_evidence_seen, true);
  assert.equal(fixture.mainOpens(), 0);
});

pickerTest("ChatGPT model selection waits for late surface controls before implicit proof", async () => {
  const fixture = makeLatestPickerFixture({
    family: "Latest",
    effort: "Pro",
    includeChatSurface: false
  });
  fixture.composer.setAttribute("aria-label", "Chat with ChatGPT");
  setTimeout(() => appendChatSurfaceToggle(fixture.doc.body), 100);

  const result = await configureModelState(fixture.doc, {
    model_selection_timeout_ms: 1500,
    model_selection_interval_ms: 5
  });

  assert.equal(result.status, "selected", JSON.stringify(result));
  assert.deepEqual(result.surface_observed_values, ["chatgpt", "work"]);
  assert.equal(fixture.mainOpens(), 2);
});

pickerTest("ChatGPT model selection still fails closed when an absent surface toggle has no Chat proof", async () => {
  const fixture = makeLatestPickerFixture({
    family: "Latest",
    effort: "Pro",
    includeChatSurface: false
  });
  fixture.composer.setAttribute("aria-label", "Work with ChatGPT");

  const result = await configureModelState(fixture.doc, {
    model_selection_timeout_ms: 30,
    model_selection_interval_ms: 5
  });

  assert.equal(result.status, "unavailable");
  assert.equal(result.failure_reason, "chat_surface_control_not_found");
  assert.equal(fixture.mainOpens(), 0);
});

pickerTest("ChatGPT model selection accepts a layoutless surface wrapper with visible Chat and Work radios", async () => {
  const fixture = makeLatestPickerFixture({ family: "Latest", effort: "Pro" });
  fixture.surface.group.attrs.zeroLayout = true;

  const result = await configureModelState(fixture.doc, {});

  assert.equal(result.status, "selected", JSON.stringify(result));
  assert.equal(result.model_used, "Latest Pro");
  assert.equal(fixture.surface.chat.getAttribute("aria-checked"), "true");
  assert.equal(fixture.surface.work.getAttribute("aria-checked"), "false");
});

pickerTest("ChatGPT model selection accepts an interactive surface inside a pointer-events-none wrapper", async () => {
  const fixture = makeLatestPickerFixture({ family: "Latest", effort: "Pro" });
  const interactive = new FakeElement("div", { style: "pointer-events:auto" }).append(fixture.surface.group);
  const wrapper = new FakeElement("div", { style: "pointer-events:none" }).append(interactive);
  fixture.doc.body.children = fixture.doc.body.children.filter((child) => child !== fixture.surface.group);
  fixture.doc.body.append(wrapper);

  const result = await configureModelState(fixture.doc, {});

  assert.equal(result.status, "selected", JSON.stringify(result));
  assert.equal(result.model_used, "Latest Pro");
});

pickerTest("ChatGPT model selection ignores a hidden duplicate surface group", async () => {
  const fixture = makeLatestPickerFixture({ family: "Latest", effort: "Pro" });
  fixture.surface.group.hidden = true;
  const visible = appendChatSurfaceToggle(fixture.doc.body);

  const result = await configureModelState(fixture.doc, {});

  assert.equal(result.status, "selected", JSON.stringify(result));
  assert.equal(visible.chat.getAttribute("aria-checked"), "true");
  assert.deepEqual(result.surface_observed_values, ["chatgpt", "work"]);
});

test("ChatGPT model selection does not fall back after surface evidence disappears", async () => {
  const fixture = makeLatestPickerFixture({ family: "Latest", effort: "Pro", surface: "work" });
  fixture.composer.setAttribute("aria-label", "Chat with ChatGPT");
  const originalChatClick = fixture.surface.chat.onClick;
  fixture.surface.chat.onClick = () => {
    originalChatClick?.();
    fixture.surface.group.hidden = true;
  };

  const result = await ensureChatSurface(fixture.doc, { timeoutMs: 40, intervalMs: 5 });

  assert.equal(result.ok, false);
  assert.equal(result.failure_reason, "chat_surface_selection_mismatch");
  assert.equal(fixture.surface.chat.clicked, true);
});

test("ChatGPT final surface guard accepts stable explicit Chat without clicking", async () => {
  const fixture = makeLatestPickerFixture({ family: "Latest", effort: "Pro" });

  const result = await ensureChatSurface(fixture.doc, {
    timeoutMs: 100,
    intervalMs: 5,
    selectChat: false
  });

  assert.equal(result.ok, true, JSON.stringify(result));
  assert.equal(result.surface_evidence_seen, true);
  assert.equal(fixture.surface.chat.clicked, false);
});

test("ChatGPT final surface guard rejects explicit Work without composer fallback", async () => {
  const fixture = makeLatestPickerFixture({
    family: "Latest",
    effort: "Pro",
    surface: "work"
  });
  fixture.composer.setAttribute("aria-label", "Chat with ChatGPT");

  const result = await ensureChatSurface(fixture.doc, {
    timeoutMs: 100,
    intervalMs: 5,
    selectChat: false
  });

  assert.equal(result.ok, false, JSON.stringify(result));
  assert.equal(result.failure_reason, "chat_surface_selection_mismatch");
  assert.equal(result.surface_evidence_seen, true);
  assert.equal(fixture.surface.chat.clicked, false);
});

pickerTest("ChatGPT final model proof rejects effort drift before send", async () => {
  const fixture = makeLatestPickerFixture({ family: "Latest", effort: "Pro" });
  const selection = await configureModelState(fixture.doc, {});

  assert.equal(selection.status, "selected", JSON.stringify(selection));
  assert.equal(selection.post_close_family_status, "verified");
  assert.equal(selection.post_close_effort_status, "verified");
  assert.equal(
    verifyChatgptModelSelectionBeforeSend(fixture.doc, selection).ok,
    true
  );

  fixture.pill.innerText = "High";
  fixture.pill.textContent = "High";
  const drift = verifyChatgptModelSelectionBeforeSend(fixture.doc, selection);
  assert.equal(drift.ok, false, JSON.stringify(drift));
  assert.equal(drift.failure_reason, "effort_composer_pill_unverified");
});

test("verifyChatSurface does not downgrade explicit evidence after controls disappear", () => {
  const fixture = makeLatestPickerFixture({ family: "Latest", effort: "Pro" });
  fixture.surface.group.hidden = true;
  fixture.composer.setAttribute("aria-label", "Chat with ChatGPT");

  const result = verifyChatSurface(fixture.doc, { surfaceEvidenceSeen: true });

  assert.equal(result.ok, false, JSON.stringify(result));
  assert.equal(result.failure_reason, "chat_surface_control_not_found");
  assert.equal(result.surface_evidence_seen, true);
});

test("clickSend uses the real Chat surface guards before sending explicit Chat", async () => {
  const fixture = makeLatestPickerFixture({ family: "Latest", effort: "Pro" });
  const send = new FakeElement("button", {
    "data-testid": "send-button",
    "aria-label": "Send prompt"
  }, "Send");
  fixture.composer.parentElement.append(send);
  let surfaceEvidenceSeen = false;

  await clickSend(fixture.doc, {
    timeoutMs: 100,
    intervalMs: 5,
    minTimeoutMs: 0,
    requiredStableTicks: 1,
    beforeClick: async () => {
      const result = await ensureChatSurface(fixture.doc, {
        timeoutMs: 100,
        intervalMs: 5,
        selectChat: false,
        surfaceEvidenceSeen
      });
      assert.equal(result.ok, true, JSON.stringify(result));
      surfaceEvidenceSeen = surfaceEvidenceSeen || result.surface_evidence_seen === true;
    },
    verifyBeforeClick: () => {
      const result = verifyChatSurface(fixture.doc, { surfaceEvidenceSeen });
      assert.equal(result.ok, true, JSON.stringify(result));
    }
  });

  assert.equal(send.clicked, true);
});

pickerTest("ChatGPT menu selection rejects a closed pill that does not confirm Pro", async () => {
  const fixture = makeLatestPickerFixture({
    family: "Latest",
    effort: "High",
    pillLabelAfterSelection: "High"
  });

  const result = await configureModelState(fixture.doc, {});

  assert.equal(result.status, "unavailable", JSON.stringify(result));
  assert.equal(result.failure_reason, "effort_composer_pill_unverified");
  assert.equal(result.picker_close_verification.closed_pill_pro, false);
});

pickerTest("ChatGPT model selection rejects an incomplete visible group beside a complete group", async () => {
  const fixture = makeLatestPickerFixture({ family: "Latest", effort: "Pro" });
  const incomplete = appendChatSurfaceToggle(fixture.doc.body);
  incomplete.chat.attrs.zeroLayout = true;

  const result = await configureModelState(fixture.doc, {
    model_selection_timeout_ms: 30,
    model_selection_interval_ms: 5
  });

  assert.equal(result.status, "unavailable");
  assert.equal(result.failure_reason, "chat_surface_control_not_found");
  assert.equal(fixture.mainOpens(), 0);
});

test("verifyChatSurface rejects a visible orphan surface toggle", async () => {
  const fixture = makeLatestPickerFixture({ family: "Latest", effort: "Pro" });
  fixture.doc.body.append(new FakeElement("button", {
    role: "radio",
    "data-tpp-toggle-value": "work",
    "aria-checked": "false"
  }, "Work"));

  const result = verifyChatSurface(fixture.doc);

  assert.equal(result.ok, false);
  assert.deepEqual(result.observed_values, ["chatgpt", "work"]);
});

pickerTest("ChatGPT model selection fails closed on contradictory visible surface groups", async () => {
  const fixture = makeLatestPickerFixture({ family: "Latest", effort: "Pro" });
  appendChatSurfaceToggle(fixture.doc.body, { surface: "work" });

  const result = await configureModelState(fixture.doc, {
    model_selection_timeout_ms: 30,
    model_selection_interval_ms: 5
  });

  assert.equal(result.status, "unavailable");
  assert.equal(result.failure_reason, "chat_surface_control_not_found");
  assert.equal(fixture.mainOpens(), 0);
});

pickerTest("ChatGPT model selection fails closed on duplicate visible Chat radios", async () => {
  const fixture = makeLatestPickerFixture({ family: "Latest", effort: "Pro" });
  fixture.surface.group.append(new FakeElement("button", {
    role: "radio",
    "data-tpp-toggle-value": "chatgpt",
    "aria-checked": "true",
    "data-state": "on"
  }, "Chat"));

  const result = await configureModelState(fixture.doc, {
    model_selection_timeout_ms: 30,
    model_selection_interval_ms: 5
  });

  assert.equal(result.status, "unavailable");
  assert.equal(result.failure_reason, "chat_surface_control_not_found");
  assert.equal(fixture.mainOpens(), 0);
});

pickerTest("ChatGPT model selection rejects zero-area surface radios", async () => {
  const fixture = makeLatestPickerFixture({ family: "Latest", effort: "Pro" });
  fixture.surface.chat.attrs.zeroLayout = true;

  const result = await configureModelState(fixture.doc, {
    model_selection_timeout_ms: 30,
    model_selection_interval_ms: 5
  });

  assert.equal(result.status, "unavailable");
  assert.equal(result.failure_reason, "chat_surface_control_not_found");
  assert.equal(fixture.mainOpens(), 0);
});

pickerTest("ChatGPT model selection rejects implicit proof with any toggle evidence", async () => {
  const fixture = makeLatestPickerFixture({
    family: "Latest",
    effort: "Pro",
    includeChatSurface: false
  });
  fixture.composer.setAttribute("aria-label", "Chat with ChatGPT");
  fixture.doc.body.append(new FakeElement("button", {
    role: "radio",
    "data-tpp-toggle-value": "work",
    "aria-checked": "true"
  }, "Work"));

  const result = await configureModelState(fixture.doc, {
    model_selection_timeout_ms: 30,
    model_selection_interval_ms: 5
  });

  assert.equal(result.status, "unavailable");
  assert.equal(result.failure_reason, "chat_surface_control_not_found");
  assert.equal(fixture.mainOpens(), 0);
});

pickerTest("ChatGPT model selection requires the exact implicit Chat composer label", async () => {
  const fixture = makeLatestPickerFixture({
    family: "Latest",
    effort: "Pro",
    includeChatSurface: false
  });
  fixture.composer.setAttribute("aria-label", " chat with chatgpt ");

  const result = await configureModelState(fixture.doc, {
    model_selection_timeout_ms: 30,
    model_selection_interval_ms: 5
  });

  assert.equal(result.status, "unavailable");
  assert.equal(result.failure_reason, "chat_surface_control_not_found");
  assert.equal(fixture.mainOpens(), 0);
});

for (const testCase of [
  {
    name: "rejects checked GPT-5.5 Pro Extended as stale",
    options: { family: "GPT-5.5", effort: "Pro Extended" },
    requestedModel: true,
    familyClicks: 1,
    effortClicks: 1
  },
  {
    name: "upgrades High effort to Pro and verifies both proofs",
    options: { family: "Latest", effort: "High" },
    familyClicks: 0,
    effortClicks: 1,
    mainOpensAtLeast: 2
  },
  {
    name: "switches GPT-5.5 Instant to Latest Pro",
    options: { family: "GPT-5.5", effort: "Instant", remountPillOnSelection: true },
    familyClicks: 1,
    effortClicks: 1,
    expectPillPointerdown: true
  },
  {
    name: "recovers from the o3 family",
    options: { family: "o3", effort: "High" },
    familyClicks: 1,
    effortClicks: 1
  },
  {
    name: "verifies already-correct Pro state with one menu open",
    options: { family: "Latest", effort: "Pro" },
    familyClicks: 0,
    effortClicks: 0,
    mainOpens: 2,
    availableFamilies: [
      "Latest",
      "GPT-5.6 Sol",
      "GPT-5.5",
      "GPT-5.4\nLeaving on July 23",
      "GPT-5.3",
      "o3"
    ]
  },
  {
    name: "accepts Enterprise Pro and reports the tier",
    options: { family: "Latest", effort: "Pro" },
    requestedModel: true,
    familyClicks: 0,
    effortClicks: 0
  },
  {
    name: "ignores transcript text that describes the Advanced picker",
    options: { family: "Latest", effort: "High", transcriptPickerDecoy: true },
    pickerShape: "menu",
    mainOpens: 3,
    effortClicks: 1
  }
]) {
  pickerTest(`Latest picker: ${testCase.name}`, async () => {
    const fixture = makeLatestPickerFixture(testCase.options);
    const result = await configureModelState(fixture.doc, {});

    assert.equal(result.status, "selected");
    assert.equal(result.model_used, "Latest Pro");
    assert.equal(result.family_status, "verified");
    assert.equal(result.effort_status, "verified");
    if (testCase.requestedModel) {
      assert.equal(result.requested_model, "gpt-6-pro-chat");
    }
    if (testCase.pickerShape) assert.equal(result.picker_shape, testCase.pickerShape);
    if (testCase.availableFamilies) assert.deepEqual(result.available_families, testCase.availableFamilies);
    if (testCase.familyClicks !== undefined) assert.equal(fixture.familyClicks(), testCase.familyClicks);
    if (testCase.effortClicks !== undefined) assert.equal(fixture.effortClicks(), testCase.effortClicks);
    if (testCase.mainOpens !== undefined) assert.equal(fixture.mainOpens(), testCase.mainOpens);
    if (testCase.mainOpensAtLeast !== undefined) {
      assert.ok(fixture.mainOpens() >= testCase.mainOpensAtLeast, "selection must reopen the picker to verify");
    }
    if (testCase.expectPillPointerdown) assert.ok(fixture.pill.events.includes("pointerdown"));
    assert.equal(fixture.menusOpen(), 0);
  });
}

test("restored ChatGPT model selection closes an open picker before restart", async () => {
  const fixture = makeLatestPickerFixture({ family: "Latest", effort: "High" });
  fixture.pill.onPointerDown();
  assert.equal(fixture.menusOpen(), 1);

  const result = await resetModelSelectionState(fixture.doc);

  assert.deepEqual(result, { reset: true, picker_was_open: true });
  assert.equal(fixture.menusOpen(), 0);
});

test("findModelButton skips a leading Thinking effort pill and selects 5.6 Sol\\nMax", () => {
  const fixture = makeTwoPillComposerFixture();
  const selected = findModelButton(fixture.doc);
  assert.equal(selected, fixture.modelPill);
  assert.equal(selected.innerText, "5.6 Sol\nMax");
});

test("findModelButton selects a lone captured 5.6 Sol\\nMax pill", () => {
  const fixture = makeTwoPillComposerFixture({ includeThinking: false });
  const selected = findModelButton(fixture.doc);
  assert.equal(selected, fixture.modelPill);
  assert.equal(selected.innerText, "5.6 Sol\nMax");
});

test("findModelButton finds a lone Thinking effort composer pill", () => {
  const fixture = makeTwoPillComposerFixture({ includeModel: false });
  const selected = findModelButton(fixture.doc);
  assert.equal(selected, fixture.thinkingPill);
  assert.equal(selected.innerText, "Thinking effort");
});

test("findModelButton recovers a lone 5.6 Sol\\nUltra pill via family token", () => {
  const fixture = makeTwoPillComposerFixture({
    includeThinking: false,
    modelLabel: "5.6 Sol\nUltra"
  });
  const selected = findModelButton(fixture.doc);
  assert.equal(selected, fixture.modelPill);
  assert.equal(selected.innerText, "5.6 Sol\nUltra");
});

test("findModelButton skips Thinking effort and recovers 5.6 Sol\\nUltra", () => {
  const fixture = makeTwoPillComposerFixture({ modelLabel: "5.6 Sol\nUltra" });
  const selected = findModelButton(fixture.doc);
  assert.equal(selected, fixture.modelPill);
  assert.equal(selected.innerText, "5.6 Sol\nUltra");
});

test("resetModelSelectionState closes an opacity-0 leftover family menu", async () => {
  const fixture = makeOpacityZeroLeftoverFixture();
  assert.equal(fixture.leftoverOpen(), true);

  const result = await resetModelSelectionState(fixture.doc);

  assert.deepEqual(result, { reset: true, picker_was_open: true });
  assert.equal(fixture.leftoverOpen(), false);
  assert.equal(fixture.thinkingPill.getAttribute("aria-expanded"), "false");
  assert.equal(fixture.thinkingPill.getAttribute("data-state"), "closed");
});

pickerTest("hybrid simple-view slider with inline Latest/Sol/5.5 radios selects verified Pro", async () => {
  const fixture = makeHybridSimpleViewFixture();
  const result = await configureModelState(fixture.doc, {});
  assert.equal(result.status, "selected", JSON.stringify(result));
  assert.equal(result.picker_shape, "slider");
  assert.equal(result.model_used, "Latest Pro");
  assert.equal(result.family_status, "verified");
  assert.equal(result.effort_status, "verified");
  assert.equal(result.family_label, "Latest");
  assert.equal(result.closed_pill_text, "Pro");
  assert.equal(result.closed_pill_effort_status, "verified");
  assert.equal(result.closed_pill_family_status, "skipped");
  assert.equal(result.post_close_family_status, "verified");
  assert.equal(result.post_close_effort_status, "verified");
  assert.equal(findModelButton(fixture.doc), fixture.pill);
});

pickerTest("hybrid simple-view activates Select model before reading an inert family panel", async () => {
  const fixture = makeHybridSimpleViewFixture({ familyViewInitiallyActive: false });
  const result = await configureModelState(fixture.doc, {});

  assert.equal(result.status, "selected", JSON.stringify(result));
  assert.equal(result.model_used, "Latest Pro");
  assert.equal(result.family_label, "Latest");
  assert.equal(fixture.viewToggleClicks() > 0, true);
});

// September 2026 enterprise picker: no aria-controls on the pill (visible-only
// surface trust), family radios collapsed behind an aria-expanded "Select
// model" toggle inside an inert advanced view, and the reveal animation's
// opacity-0 wrapper never settles in background tabs.
pickerTest("collapsed Select model view verifies Latest via expanded-toggle trust while the wrapper stays opacity-0", async () => {
  const fixture = makeHybridSimpleViewFixture({
    pillAriaControls: false,
    collapsedFamilyView: true,
    familyWrapperOpacityOnExpand: "0"
  });
  const result = await configureModelState(fixture.doc, {});

  assert.equal(result.status, "selected", JSON.stringify(result));
  assert.equal(result.picker_shape, "slider");
  assert.equal(result.surface_trust, "visible");
  assert.equal(result.model_used, "Latest Pro");
  assert.equal(result.family_status, "verified");
  assert.equal(result.effort_status, "verified");
  assert.equal(result.family_label, "Latest");
  assert.equal(
    ["family_menu_checked", "inline_family_radio"].includes(result.family_label_source),
    true,
    result.family_label_source
  );
  assert.equal(fixture.viewToggleClicks() > 0, true);
});

// Live failure shape from 2026-09-02: the menu mounts open at opacity 0
// mid-animation, the pill has no aria-controls yet, the family radios are
// still inert, so the freshly opened menu is not classifiable on the tick
// the gesture checks it — and the gesture's trailing click toggles it closed.
pickerTest("mid-animation unclassifiable menu is not toggled closed by the trailing click", async () => {
  const fixture = makeHybridSimpleViewFixture({
    pillAriaControls: false,
    collapsedFamilyView: true,
    opacity: "0",
    clickToggles: true
  });
  const result = await configureModelState(fixture.doc, {});

  assert.equal(result.status, "selected", JSON.stringify(result));
  assert.equal(result.model_used, "Latest Pro");
  assert.equal(result.family_label, "Latest");
});

pickerTest("hidden tab with the shim present waits for hydration instead of node stability", async () => {
  const fixture = makeHybridSimpleViewFixture({ pillAriaControls: false, collapsedFamilyView: true });
  fixture.doc.hidden = true;
  fixture.doc.documentElement.setAttribute("data-yoetz-shim", "1");
  setTimeout(() => fixture.doc.documentElement.setAttribute("data-yoetz-hydrated", "1"), 6000);
  const startedAt = Date.now();
  const result = await configureModelState(fixture.doc, {});

  assert.equal(result.status, "selected", JSON.stringify(result));
  assert.ok(Date.now() - startedAt >= 6000, "a stable skeleton pill must not short-circuit the hydration wait");
});

pickerTest("hidden tab waits for the shim's hydration flag before touching the page", async () => {
  const fixture = makeHybridSimpleViewFixture({ pillAriaControls: false, collapsedFamilyView: true });
  fixture.doc.hidden = true;
  fixture.doc.documentElement.setAttribute("data-yoetz-shim", "1");
  fixture.doc.documentElement.setAttribute("data-yoetz-hydrated", "1");
  const startedAt = Date.now();
  const result = await configureModelState(fixture.doc, {});

  assert.equal(result.status, "selected", JSON.stringify(result));
  assert.ok(Date.now() - startedAt < 10000, "flagged hydration must not wait for the fallback budget");
});

pickerTest("hidden tab without a hydration flag falls back to node stability within its budget", async () => {
  const fixture = makeHybridSimpleViewFixture({ pillAriaControls: false, collapsedFamilyView: true });
  fixture.doc.hidden = true;
  const result = await configureModelState(fixture.doc, {
    hydration_timeout_ms: 1500,
    hydration_stability_ms: 500
  });

  assert.equal(result.status, "selected", JSON.stringify(result));
});

// Live state from 2026-09-02 stage probe: the menu opens with the family view
// already expanded — the simple view (and the Select-model toggle inside it)
// is inert+aria-hidden, the slider is the degenerate Instant control — so the
// readable inline family radios are the only classification anchor.
pickerTest("pre-expanded menu with an inert simple view classifies from the inline family radios", async () => {
  const fixture = makeHybridSimpleViewFixture({
    pillAriaControls: false,
    simpleViewInert: true,
    sliderLabel: "Instant",
    sliderNow: 1,
    sliderMin: 1,
    sliderMax: 1
  });
  const result = await configureModelState(fixture.doc, {});

  assert.equal(result.status, "unavailable");
  assert.equal(result.family_status, "verified", JSON.stringify(result));
  assert.equal(result.family_label, "Latest");
  assert.equal(result.failure_reason, "effort_control_not_found");
});

pickerTest("inline family radios beside a Faster/Smarter power slider never drag the power slider", async () => {
  const fixture = makeHybridSimpleViewFixture({
    pillAriaControls: false,
    simpleViewInert: true,
    sliderAriaLabel: "Faster to Smarter",
    sliderLabel: "Balanced",
    sliderNow: 1,
    sliderMin: 1,
    sliderMax: 3
  });
  const result = await configureModelState(fixture.doc, {});

  assert.equal(result.status, "unavailable");
  assert.equal(result.effort_status, "unverified");
  assert.equal(fixture.sliderKeys(), 0, "power slider must not receive key presses");
  assert.equal(fixture.sliderNow(), 1);
});

pickerTest("a stale display:none family menu does not suppress picker activation", async () => {
  const fixture = makeHybridSimpleViewFixture({ leftoverHiddenFamilyMenu: true });
  const startedAt = Date.now();
  const result = await configureModelState(fixture.doc, {});

  assert.equal(result.status, "selected", JSON.stringify(result));
  assert.equal(result.model_used, "Latest Pro");
  assert.ok(Date.now() - startedAt < 10000, "activation must not burn the open-retry budget");
});

pickerTest("a retained opacity-0 bare family submenu neither suppresses activation nor classifies", async () => {
  const fixture = makeHybridSimpleViewFixture({ leftoverBareFamilyMenu: true });
  const startedAt = Date.now();
  const result = await configureModelState(fixture.doc, {});

  assert.equal(result.status, "selected", JSON.stringify(result));
  assert.equal(result.model_used, "Latest Pro");
  assert.ok(Date.now() - startedAt < 10000);
});

pickerTest("a retained picker menu inside a display:none wrapper is not classified as open", async () => {
  const fixture = makeHybridSimpleViewFixture({ leftoverWrappedHiddenMenu: true });
  const result = await configureModelState(fixture.doc, {});

  assert.equal(result.status, "selected", JSON.stringify(result));
  assert.equal(result.picker_close_verification.picker_surface_closed, true);
});

pickerTest("a family view that mounts before its effort controls waits instead of failing effort_control_not_found", async () => {
  const fixture = makeHybridSimpleViewFixture({ advancedViewInitiallyEmpty: true });
  const result = await configureModelState(fixture.doc, {});

  assert.equal(result.status, "selected", JSON.stringify(result));
  assert.equal(result.model_used, "Latest Pro");
});

pickerTest("hidden-tab hydration gate never exceeds its total budget with the shim present", async () => {
  const fixture = makeHybridSimpleViewFixture({ pillAriaControls: false, collapsedFamilyView: true });
  fixture.doc.hidden = true;
  fixture.doc.documentElement.setAttribute("data-yoetz-shim", "1");
  const startedAt = Date.now();
  const result = await configureModelState(fixture.doc, { hydration_timeout_ms: 4000, hydration_stability_ms: 1000 });

  assert.equal(result.status, "selected", JSON.stringify(result));
  assert.equal(result.hydration_signal, "flag_timeout_node_stability");
  // Gate must finish inside hydration_timeout_ms (4s); selection itself is ~1.5s.
  assert.ok(Date.now() - startedAt < 4000 + 2000, `gate + selection took ${Date.now() - startedAt}ms`);
});

pickerTest("collapsed Select model view tolerates a retained closed menu with a stale expanded toggle", async () => {
  const fixture = makeHybridSimpleViewFixture({
    pillAriaControls: false,
    collapsedFamilyView: true,
    retainMountedMenu: true
  });
  const result = await configureModelState(fixture.doc, {});

  assert.equal(result.status, "selected", JSON.stringify(result));
  assert.equal(result.model_used, "Latest Pro");
  assert.equal(result.picker_close_verification.family_trigger_closed, true);
  assert.equal(result.picker_close_verification.picker_surface_closed, true);
});

pickerTest("collapsed Select model view with GPT-5.5 checked clicks Latest and verifies Pro", async () => {
  const fixture = makeHybridSimpleViewFixture({
    pillAriaControls: false,
    collapsedFamilyView: true,
    family: "GPT-5.5"
  });
  const result = await configureModelState(fixture.doc, {});

  assert.equal(result.status, "selected", JSON.stringify(result));
  assert.equal(result.model_used, "Latest Pro");
  assert.equal(result.family_label, "Latest");
});

pickerTest("collapsed Select model view fails closed when the toggle never expands", async () => {
  const fixture = makeHybridSimpleViewFixture({
    pillAriaControls: false,
    collapsedFamilyView: true,
    expandStalls: true
  });
  const result = await configureModelState(fixture.doc, {});

  assert.equal(result.status, "unavailable");
  assert.equal(result.failure_reason, "model_family_menu_unverified");
  assert.equal(result.family_status, "unverified");
});

pickerTest("thinking-effort list picker clicks Pro and verifies Latest from inline radios", async () => {
  const fixture = makeThinkingEffortListFixture();
  const result = await configureModelState(fixture.doc, {});

  assert.equal(result.status, "selected", JSON.stringify(result));
  assert.equal(result.picker_shape, "menu");
  assert.equal(result.model_used, "Latest Pro");
  assert.equal(result.family_status, "verified");
  assert.equal(result.effort_status, "verified");
  assert.equal(result.family_label, "Latest");
  assert.equal(result.closed_pill_text, "Pro");
  assert.notEqual(result.failure_reason, "effort_slider_move_failed");
});

pickerTest("thinking-effort list picker already at Pro verifies without clicking", async () => {
  const fixture = makeThinkingEffortListFixture({ effort: "Pro" });
  const result = await configureModelState(fixture.doc, {});

  assert.equal(result.status, "selected", JSON.stringify(result));
  assert.equal(result.model_used, "Latest Pro");
});

pickerTest("thinking-effort list picker at opacity 0 verifies via aria-controls structural trust", async () => {
  const fixture = makeThinkingEffortListFixture({ opacity: "0" });
  const result = await configureModelState(fixture.doc, {});

  assert.equal(result.status, "selected", JSON.stringify(result));
  assert.equal(result.surface_trust, "aria_controls_structural");
  assert.equal(result.model_used, "Latest Pro");
});

pickerTest("thinking-effort list picker fails closed when Pro is missing", async () => {
  const fixture = makeThinkingEffortListFixture({ efforts: ["Medium", "High"] });
  const result = await configureModelState(fixture.doc, {});

  assert.equal(result.status, "unavailable");
  assert.equal(result.failure_reason, "effort_control_not_found");
  assert.equal(result.family_status, "verified");
  assert.equal(result.effort_status, "unverified");
});

pickerTest("wedged empty menus are closed and reopened until items hydrate", async () => {
  const fixture = makeThinkingEffortListFixture({ emptyMenuOpens: 2 });
  const result = await configureModelState(fixture.doc, {});

  assert.equal(result.status, "selected", JSON.stringify(result));
  assert.equal(result.model_used, "Latest Pro");
});

pickerTest("quota-locked effort ladder fails closed with effort_options_disabled and the limit reason", async () => {
  const fixture = makeThinkingEffortListFixture({
    effort: null,
    effortsDisabled: true,
    disabledReason: "Limit reached. Try again after Oct 1, 2026."
  });
  const result = await configureModelState(fixture.doc, {});

  assert.equal(result.status, "unavailable");
  assert.equal(result.failure_reason, "effort_options_disabled");
  assert.equal(result.family_status, "verified");
  assert.match(result.warning, /Limit reached\. Try again after Oct 1, 2026\./);
});

pickerTest("quota-locked effort ladder without a tooltip still names the disabled state", async () => {
  const fixture = makeThinkingEffortListFixture({ effort: null, effortsDisabled: true });
  const result = await configureModelState(fixture.doc, {});

  assert.equal(result.status, "unavailable");
  assert.equal(result.failure_reason, "effort_options_disabled");
  assert.match(result.warning, /Pro effort is disabled/);
});

pickerTest("thinking-effort list picker with GPT-5.5 checked clicks Latest and verifies", async () => {
  const fixture = makeThinkingEffortListFixture({ family: "GPT-5.5" });
  const result = await configureModelState(fixture.doc, {});

  assert.equal(result.status, "selected", JSON.stringify(result));
  assert.equal(result.family_label, "Latest");
  assert.equal(result.model_used, "Latest Pro");
});

pickerTest("collapsed Select model view fails closed when only GPT-5.5 exists", async () => {
  const fixture = makeHybridSimpleViewFixture({
    pillAriaControls: false,
    collapsedFamilyView: true,
    family: "GPT-5.5",
    families: ["GPT-5.5"]
  });
  const result = await configureModelState(fixture.doc, {});

  assert.equal(result.status, "unavailable");
  assert.equal(result.failure_reason, "model_family_not_found");
});

pickerTest("hybrid simple-view ignores a retained closed menu after Pro verification", async () => {
  const fixture = makeHybridSimpleViewFixture({ retainMountedMenu: true });
  const result = await configureModelState(fixture.doc, {});

  assert.equal(result.status, "selected", JSON.stringify(result));
  assert.equal(result.model_used, "Latest Pro");
  assert.equal(result.picker_close_verification.picker_surface_closed, true);
  assert.equal(modelSelectionDiagnostics(fixture.doc).picker_shape, null);
});

pickerTest("hybrid slider fails closed when the closed pill stays Thinking effort", async () => {
  const fixture = makeHybridSimpleViewFixture({ relabelOnClose: false });
  const result = await configureModelState(fixture.doc, {});
  assert.equal(result.status, "unavailable");
  assert.equal(result.failure_reason, "effort_composer_pill_unverified");
  assert.equal(result.closed_pill_text, "Thinking effort");
  assert.equal(result.closed_pill_effort_status, "unverified");
});

pickerTest("hybrid slider at max with a non-Pro label fails closed", async () => {
  const fixture = makeHybridSimpleViewFixture({ sliderLabel: "Expert" });
  const result = await configureModelState(fixture.doc, {});
  assert.equal(result.status, "unavailable");
  assert.equal(result.failure_reason, "effort_slider_move_failed");
});

pickerTest("hybrid slider with GPT-5.5 checked clicks Latest and verifies Pro", async () => {
  const fixture = makeHybridSimpleViewFixture({ family: "GPT-5.5" });
  const result = await configureModelState(fixture.doc, {});
  assert.equal(result.status, "selected", JSON.stringify(result));
  assert.equal(result.picker_shape, "slider");
  assert.equal(result.model_used, "Latest Pro");
  assert.equal(result.family_status, "verified");
  assert.equal(result.effort_status, "verified");
  assert.equal(result.family_label, "Latest");
});

pickerTest("hybrid slider with GPT-5.5 checked fails closed", async () => {
  const fixture = makeHybridSimpleViewFixture({ family: "GPT-5.5", families: ["GPT-5.5"] });
  const result = await configureModelState(fixture.doc, {});
  assert.equal(result.status, "unavailable");
  assert.equal(result.failure_reason, "model_family_not_found");
});

pickerTest("menu picker with Sol checked switches to Latest and never stays on Sol", async () => {
  const fixture = makeLatestPickerFixture({ family: "GPT-5.6 Sol", effort: "Pro" });
  const result = await configureModelState(fixture.doc, {});
  assert.equal(result.status, "selected", JSON.stringify(result));
  assert.equal(result.model_used, "Latest Pro");
  assert.equal(result.family_label, "Latest");
  assert.equal(result.family_status, "verified");
  assert.equal(fixture.familyClicks(), 1);
});

pickerTest("menu picker with only Sol visible fails closed and refuses the Sol fallback", async () => {
  const fixture = makeLatestPickerFixture({ family: "GPT-5.6 Sol", effort: "Pro", families: ["GPT-5.6 Sol"] });
  const result = await configureModelState(fixture.doc, {});
  assert.equal(result.status, "unavailable");
  assert.equal(result.failure_reason, "model_family_not_found");
  assert.match(result.warning, /refusing to fall back to Sol/);
  assert.equal(fixture.familyClicks(), 0);
});

pickerTest("opacity-0 hybrid surface classifies via structural aria-controls trust", async () => {
  const fixture = makeHybridSimpleViewFixture({ opacity: "0", startsOpen: true });
  const result = await configureModelState(fixture.doc, {});
  assert.equal(result.status, "selected", JSON.stringify(result));
  assert.equal(result.picker_shape, "slider");
  assert.equal(result.surface_trust, "aria_controls_structural");
  assert.equal(result.model_used, "Latest Pro");
});

pickerTest("Latest ignores a controlled picker below a closed ancestor", async () => {
  const fixture = makeLatestSliderFixture({
    backgroundFrozen: true,
    closedAncestor: true,
    keyboardMode: "end"
  });

  const result = await configureModelState(fixture.doc, { pickerTimeoutMs: 100, picker_settle_ms: 5, intervalMs: 25 });

  assert.equal(result.status, "unavailable");
  assert.equal(result.failure_reason, "model_picker_open_failed");
  assert.deepEqual(fixture.keyAttempts(), []);
});

pickerTest("Latest picker closes a hover submenu before the final neutral click", async () => {
  const fixture = makeLatestPickerFixture({
    family: "Latest",
    effort: "Pro",
    escapeCloses: false,
    familyEscapeCloses: false,
    hoverLeaveCloses: true,
    neutralClickCloses: true
  });

  const result = await configureModelState(fixture.doc, {});

  assert.equal(result.status, "selected", JSON.stringify(result));
  assert.equal(result.model_used, "Latest Pro");
  assert.equal(result.picker_close_method, "escape+hover_leave+trigger_escape+neutral_click");
  assert.equal(result.picker_close_verification.family_trigger_closed, true);
  assert.equal(result.picker_close_verification.picker_surface_closed, true);
  assert.equal(result.picker_close_verification.closed_pill_pro, true);
  assert.equal(fixture.menusOpen(), 0);
});

pickerTest("Latest picker fails closed when no close path works", async () => {
  const fixture = makeLatestPickerFixture({
    family: "Latest",
    effort: "Pro",
    escapeCloses: false,
    familyEscapeCloses: false,
    hoverLeaveCloses: false,
    neutralClickCloses: false
  });

  const result = await configureModelState(fixture.doc, {});

  assert.equal(result.status, "unavailable");
  assert.equal(result.family_status, "verified");
  assert.equal(result.effort_status, "verified");
  assert.equal(result.picker_family_status, "verified");
  assert.equal(result.closed_pill_family_status, "skipped");
  assert.match(result.warning, /picker remained open/);
  assert.equal(result.picker_close_verification.picker_surface_closed, false);
  assert.equal(fixture.menusOpen(), 2);
});

pickerTest("Latest picker fails loudly on the legacy model-switcher DOM", async () => {
  const composer = new FakeElement("textarea", { placeholder: "Ask anything" });
  const legacyButton = new FakeElement("button", {
    "data-testid": "model-switcher-dropdown-button",
    "aria-haspopup": "menu"
  }, "Pro Extended");
  const form = new FakeElement("form", { "data-testid": "composer" }, "").append(composer);
  const body = new FakeElement("body", {}, "Ask anything Pro Extended").append(form, legacyButton);
  appendChatSurfaceToggle(body);
  const doc = new FakeDocument(body);

  const result = await configureModelState(doc, {
    model_selection_timeout_ms: 30,
    model_selection_interval_ms: 10
  });

  assert.equal(result.status, "unavailable");
  assert.equal(result.family_status, "unverified");
  assert.equal(result.effort_status, "unverified");
  assert.match(result.warning, /legacy ChatGPT picker detected; this yoetz version requires the composer-pill picker UI/);
  assert.equal(legacyButton.events.includes("pointerdown"), false);
});

pickerTest("Latest Advanced picker moves the scoped effort slider with End", async () => {
  const fixture = makeLatestSliderFixture({ keyboardMode: "end" });

  const result = await configureModelState(fixture.doc, {});

  assert.equal(result.status, "selected");
  assert.equal(result.picker_shape, "slider");
  assert.equal(result.effort_move_method, "keyboard_end");
  assert.equal(result.effort_control.value_text, "Pro, 5 of 5");
  assert.deepEqual(fixture.keyAttempts(), ["End"]);
  assert.equal(fixture.pointerAttempts(), 0);
  assert.equal(fixture.pickerOpen(), false);
  assert.equal(result.pill_text, "6\nPro");
});

for (const testCase of [
  {
    name: "verifies the live two-line composer pill",
    options: {
      levels: ["Instant", "Medium", "High", "Heavy", "Pro"],
      initialValue: 5,
      pillFamilyLabel: "6"
    },
    initialPill: "6\nPro"
  },
  {
    name: "upgrades the live two-line Light pill",
    options: {
      keyboardMode: "end",
      levels: ["Instant", "Light", "Standard", "Heavy", "Pro"],
      initialValue: 2,
      pillFamilyLabel: "6"
    },
    initialPill: "6\nLight"
  }
]) {
  pickerTest(`Latest Advanced picker: ${testCase.name}`, async () => {
    const fixture = makeLatestSliderFixture(testCase.options);
    assert.equal(fixture.pill.innerText, testCase.initialPill);

    const result = await configureModelState(fixture.doc, {});

    assert.equal(result.status, "selected", JSON.stringify(result));
    assert.equal(result.effort_control.label, "pro");
    assert.equal(result.pill_text, "6\nPro");
  });
}

pickerTest("Latest Advanced picker accepts an already-Pro slider without moving (stale-snapshot regression)", async () => {
  // Reproduces the 2026-08-25 live failure (dump: /tmp/amq-effort-slider-move-failed-diagnostics.txt):
  // the structural slider is already at 5/5 Pro on a fresh read, but the move
  // loop used to miss that state and report no movement method.
  // while selectionFailure recomputed verified on the final state. Under current semantics
  // this run must pass as Pro without entering the move loop at all.
  const fixture = makeLatestSliderFixture({
    backgroundFrozen: true,
    initialValue: 5,
    keyboardMode: "none"
  });

  const result = await configureModelState(fixture.doc, {});

  assert.equal(result.status, "selected", JSON.stringify(result));
  assert.equal(result.picker_shape, "slider");
  assert.equal(result.effort_move_method, null);
  assert.equal(result.effort_control.value_now, 4);
  assert.equal(result.effort_control.value_max, 4);
  assert.equal(result.effort_control.label, "pro");
  assert.equal(result.effort_status, "verified");
  assert.equal(result.picker_effort_status, "verified");
  assert.deepEqual(fixture.keyAttempts(), []);
  assert.equal(result.pill_text, "6\nPro");
});

pickerTest("Latest structural slider moves from below max to Pro and verifies (move-loop regression)", async () => {
  // The 2026-08-25 live failure (dump: /tmp/amq-effort-slider-move-failed-diagnostics.txt) showed
  // effort_slider_move_failed while the final state verified Pro. This exercises the move
  // loop on the structural (backgroundFrozen) path starting below max: End must move the slider to
  // 5/5 Pro and the in-loop findPickerState read must recognize the verified target.
  const fixture = makeLatestSliderFixture({
    backgroundFrozen: true,
    initialValue: 3,
    keyboardMode: "end"
  });

  const result = await configureModelState(fixture.doc, {});

  assert.equal(result.status, "selected", JSON.stringify(result));
  assert.equal(result.picker_shape, "slider");
  assert.equal(result.effort_move_method, "keyboard_end");
  assert.equal(result.effort_control.label, "pro");
  assert.equal(result.effort_status, "verified");
  assert.equal(result.picker_effort_status, "verified");
  assert.deepEqual(fixture.keyAttempts(), ["End"]);
  assert.equal(result.pill_text, "6\nPro");
});

pickerTest("Latest Advanced picker accepts Pro at the Enterprise slider maximum", async () => {
  const fixture = makeLatestSliderFixture({
    keyboardMode: "end",
    levels: ["Instant", "Medium", "High", "Heavy", "Pro"]
  });

  const result = await configureModelState(fixture.doc, {});

  assert.equal(result.status, "selected");
  assert.equal(result.model_used, "Latest Pro");
  assert.equal(result.requested_model, "gpt-6-pro-chat");
  assert.equal(result.effort_control.value_text, "Pro, 5 of 5");
  assert.equal(result.pill_text, "6\nPro");
});

pickerTest("Latest personal picker verifies Effort Pro without moving the power slider", async () => {
  const fixture = makePersonalPickerFixture();

  const result = await configureModelState(fixture.doc, {});

  assert.equal(result.status, "selected", JSON.stringify(result));
  assert.equal(result.picker_shape, "personal");
  assert.equal(result.surface_trust, "aria_controls_structural");
  assert.equal(result.family_label, "Latest");
  assert.equal(result.model_used, "Latest Pro");
  assert.equal(result.effort_control.value_text, "Pro");
  assert.equal(result.picker_family_status, "verified");
  // The "6 Pro" pill carries no family token: family proof is skipped at
  // close and re-verified by reopening the picker (probe contract).
  assert.equal(result.closed_pill_family_status, "skipped");
  assert.equal(result.closed_pill_text, "6\nPro");
  assert.equal(result.post_close_family_status, "verified");
  assert.equal(result.post_close_effort_status, "verified");
  assert.equal(result.effort_move_method, null);
  assert.deepEqual(fixture.keyAttempts(), []);
  assert.equal(fixture.sliderValue(), 2);
  assert.equal(fixture.pickerOpen(), false);
});

pickerTest("Latest personal picker trusts a Radix wrapper whose inner menu is open", async () => {
  const fixture = makePersonalPickerFixture({ wrappedRadix: true, startsOpen: true });

  const result = await configureModelState(fixture.doc, { pickerTimeoutMs: 200, intervalMs: 25 });

  assert.equal(result.status, "selected", JSON.stringify(result));
  assert.equal(result.picker_shape, "personal");
  assert.equal(result.surface_trust, "aria_controls_structural");
  assert.equal(result.model_used, "Latest Pro");
  assert.deepEqual(fixture.keyAttempts(), []);
  assert.equal(fixture.sliderValue(), 2);
});

pickerTest("Latest personal picker classifies a visible simple picker", async () => {
  const fixture = makePersonalPickerFixture({ backgroundFrozen: false });

  const result = await configureModelState(fixture.doc, {});

  assert.equal(result.status, "selected", JSON.stringify(result));
  assert.equal(result.picker_shape, "personal");
  assert.equal(result.surface_trust, "visible");
  assert.equal(result.model_used, "Latest Pro");
  assert.deepEqual(fixture.keyAttempts(), []);
});

pickerTest("Latest personal picker upgrades High effort via the Effort row", async () => {
  const fixture = makePersonalPickerFixture({
    effort: "High",
    effortOptions: ["Standard", "High", "Pro"]
  });

  const result = await configureModelState(fixture.doc, {});

  assert.equal(result.status, "selected", JSON.stringify(result));
  assert.equal(result.model_used, "Latest Pro");
  assert.equal(result.effort_move_method, "effort_row_select");
  assert.equal(fixture.effortClicks(), 1);
  assert.deepEqual(fixture.keyAttempts(), []);
  assert.equal(fixture.sliderValue(), 2);
});

const versionedProPickers = [
  {
    name: "direct radio remount",
    shape: "menu",
    make: (label) => makeLatestPickerFixture({
      family: "Latest",
      effort: "High",
      proLabel: "6 Pro",
      checkedProLabel: "Pro",
      pillLabelAfterSelection: label
    }),
    settledLabel: (selection) => selection.effort_options.find((option) => option.checked)?.label
  },
  {
    name: "personal submenu",
    shape: "personal",
    make: (label) => makePersonalPickerFixture({
      effort: "High",
      effortOptions: ["High", "6 Pro"],
      genericProSummary: true,
      pillFamilyLabel: "",
      pillEffortLabel: label
    }),
    settledLabel: (selection) => selection.effort_control.value_text
  }
];
const versionedProPills = [
  { label: "6 Pro", accepted: true },
  { label: "Pro", accepted: true },
  { label: "Latest Pro", accepted: true },
  { label: "6.2 Pro", accepted: false },
  { label: "7 Pro", accepted: false }
];

for (const { name, shape, make, settledLabel } of versionedProPickers) {
  for (const { label, accepted } of versionedProPills) {
    pickerTest(`versioned Pro ${name} ${accepted ? "accepts" : "rejects"} ${label} at first close`, async () => {
      const fixture = make(label);
      const selection = await configureModelState(fixture.doc, {});

      assert.equal(selection.picker_shape, shape);
      assert.equal(fixture.effortClicks(), 1);
      assert.equal(settledLabel(selection), "Pro");
      assert.equal(selection.closed_pill_text, label);
      assert.equal(selection.status, accepted ? "selected" : "unavailable", JSON.stringify(selection));
      if (accepted) {
        assert.equal(selection.verified_effort_label, "6 Pro");
        assert.equal(verifyChatgptModelSelectionBeforeSend(fixture.doc, selection).ok, true);
      } else {
        assert.equal(selection.closed_pill_effort_status, "unverified");
      }
    });
  }

  pickerTest(`versioned Pro ${name} rejects pre-send disagreement`, async () => {
    const fixture = make("6 Pro");
    const selection = await configureModelState(fixture.doc, {});
    assert.equal(selection.status, "selected", selection.failure_reason);

    for (const { label } of versionedProPills.filter(({ accepted }) => !accepted)) {
      fixture.pill.innerText = fixture.pill.textContent = label;
      const proof = verifyChatgptModelSelectionBeforeSend(fixture.doc, selection);
      assert.equal(proof.ok, false, label);
      assert.equal(proof.current_closed_pill_effort_status, "unverified", label);

      const reselection = await configureModelState(fixture.doc, {
        verified_six_pro: selection.verified_effort_label === "6 Pro"
      });
      assert.equal(reselection.status, "unavailable", label);
      assert.equal(fixture.effortClicks(), 1);
    }
  });
}

pickerTest("Latest personal picker rejects an unknown Effort label", async () => {
  const fixture = makePersonalPickerFixture({ effort: "Expert" });

  const result = await configureModelState(fixture.doc, {});

  assert.equal(result.status, "unavailable");
  assert.equal(result.failure_reason, "effort_control_not_found");
  assert.equal(result.effort_control.value_text, "Expert");
  assert.deepEqual(fixture.keyAttempts(), []);
  assert.equal(fixture.sliderValue(), 2);
  assert.equal(fixture.pickerOpen(), false);
});

pickerTest("Latest personal picker ignores a retained closed menu sibling", async () => {
  const fixture = makePersonalPickerFixture();
  const decoy = new FakeElement("div", {
    role: "menu",
    "data-state": "closed",
    style: "opacity:1; pointer-events:auto"
  }, "Faster\nSmarter\nModel\nGPT-5.6 Sol\nEffort\nExpert\nSpeed\nStandard").append(
    new FakeElement("div", { role: "menuitem", "aria-haspopup": "menu" }, "Model GPT-5.6 Sol").append(
      new FakeElement("span", {}, "Model"),
      new FakeElement("span", { "data-state": "checked" }, "GPT-5.6 Sol")
    ),
    new FakeElement("div", { role: "menuitem" }, "Effort Expert"),
    new FakeElement("div", { role: "menuitem" }, "Speed Standard")
  );
  fixture.doc.body.append(decoy);

  const result = await configureModelState(fixture.doc, {});

  assert.equal(result.status, "selected", JSON.stringify(result));
  assert.equal(result.picker_shape, "personal");
  assert.equal(result.model_used, "Latest Pro");
  assert.equal(result.effort_control.value_text, "Pro");
  assert.equal(modelSelectionDiagnostics(fixture.doc).picker_shape, null);
});

pickerTest("Latest personal picker does not rediscover a mounted closed Radix wrapper", async () => {
  const fixture = makePersonalPickerFixture({
    wrappedRadix: true,
    retainMountedWrapper: true
  });

  const result = await configureModelState(fixture.doc, {});

  assert.equal(result.status, "selected", JSON.stringify(result));
  assert.equal(result.picker_shape, "personal");
  assert.equal(result.model_used, "Latest Pro");
  assert.equal(result.failure_reason, null);
  assert.equal(fixture.wrapperMounted(), true);
  assert.equal(fixture.nestedMenuState(), "closed");
  assert.equal(modelSelectionDiagnostics(fixture.doc).picker_shape, null);
});

pickerTest("Latest ignores a personal picker below a closed ancestor", async () => {
  const fixture = makePersonalPickerFixture({
    wrappedRadix: true,
    startsOpen: true,
    closedAncestor: true
  });

  const result = await configureModelState(fixture.doc, { pickerTimeoutMs: 100, picker_settle_ms: 5, intervalMs: 25 });

  assert.equal(result.status, "unavailable");
  assert.equal(result.failure_reason, "model_picker_open_failed");
  assert.equal(fixture.keyAttempts().length, 0);
});

pickerTest("Latest Advanced picker waits for an expanded Radix surface to finish animating", async () => {
  const fixture = makeLatestSliderFixture({ keyboardMode: "end", animatedReveal: true });

  const result = await configureModelState(fixture.doc, {
    pickerTimeoutMs: 1600,
    intervalMs: 25
  });

  assert.equal(result.status, "selected");
  assert.equal(result.picker_shape, "slider");
  assert.equal(result.effort_move_method, "keyboard_end");
  assert.equal(result.effort_control.value_text, "Pro, 5 of 5");
  assert.equal(fixture.pickerOpen(), false);
});

pickerTest("Latest structurally trusts its controlled open picker in a frozen background tab", async () => {
  const fixture = makeLatestSliderFixture({ keyboardMode: "end", animatedReveal: true, backgroundFrozen: true });

  const result = await configureModelState(fixture.doc, { pickerTimeoutMs: 200, intervalMs: 25 });

  assert.equal(result.status, "selected");
  assert.equal(result.surface_trust, "aria_controls_structural");
  assert.equal(result.effort_control.value_text, "Pro, 5 of 5");
  assert.equal(result.family_label_source, "family_menu_checked");
  assert.deepEqual(fixture.keyAttempts(), ["End"]);
});

for (const testCase of [
  {
    name: "trusts the checked family menu over structural family ghosts",
    options: {
      familyLabel: "GPT-5.5",
      familyGhostLabels: ["GPT-5.6 Sol"],
      initialValue: 5
    },
    familyClicks: 1
  },
  {
    name: "records checked family menu proof despite structural family ghosts",
    options: {
      familyGhostLabels: ["GPT-5.6 Sol"],
      familyValueAttributes: { "data-state": "checked" },
      initialValue: 5
    }
  }
]) {
  pickerTest(`Latest family proof: ${testCase.name}`, async () => {
    const fixture = makeLatestSliderFixture({
      animatedReveal: true,
      backgroundFrozen: true,
      ...testCase.options
    });

    const result = await configureModelState(fixture.doc, { pickerTimeoutMs: 200, intervalMs: 25 });

    assert.equal(result.status, "selected", JSON.stringify(result));
    assert.equal(result.failure_reason, null);
    assert.deepEqual(result.family_label_candidates, ["Latest", "GPT-5.6 Sol", "GPT-5.5"]);
    assert.equal(result.family_label_source, "family_menu_checked");
    if (testCase.familyClicks !== undefined) assert.equal(fixture.familyClicks(), testCase.familyClicks);
  });
}

pickerTest("Latest fails closed when the family menu has no checked item", async () => {
  const fixture = makeLatestSliderFixture({
    animatedReveal: true,
    backgroundFrozen: true,
    familyMenuChecked: false,
    initialValue: 5,
    pillFamilyLabel: ""
  });

  const result = await configureModelState(fixture.doc, { pickerTimeoutMs: 200, intervalMs: 25 });

  assert.equal(result.status, "unavailable");
  assert.equal(result.failure_reason, "model_family_menu_unverified");
  assert.equal(result.picker_family_status, "unverified");
  assert.equal(result.picker_effort_status, "verified");
  assert.equal(result.closed_pill_text, "Pro");
  assert.deepEqual(result.family_label_candidates, ["Latest", "GPT-5.6 Sol", "GPT-5.5"]);
  assert.equal(fixture.familyClicks(), 0);
});

for (const testCase of [
  {
    name: "slider accepts a 6 Pro closed pill with family skipped and post-close proof",
    kind: "slider",
    options: { initialValue: 5, pillFamilyLabel: "6", pillEffortLabel: "Pro" },
    status: "selected",
    closed_pill_family_status: "skipped",
    closed_pill_effort_status: "verified",
    closed_pill_text: "6\nPro",
    family_status: "verified",
    effort_status: "verified"
  },
  {
    name: "slider rejects a Sol-family closed pill after Latest picker proof",
    kind: "slider",
    options: { initialValue: 5, pillFamilyLabel: "GPT-5.6 Sol" },
    status: "unavailable",
    failure_reason: "family_composer_pill_unverified",
    closed_pill_family_status: "unverified",
    closed_pill_effort_status: "verified",
    closed_pill_text: "GPT-5.6 Sol\nPro",
    family_status: "unverified",
    effort_status: "verified"
  },
  {
    name: "slider rejects a single-line Sol-plus-effort closed pill",
    kind: "slider",
    options: { initialValue: 5, pillFamilyLabel: "5.6 Sol Pro", pillEffortLabel: "" },
    status: "unavailable",
    failure_reason: "family_composer_pill_unverified",
    closed_pill_family_status: "unverified",
    closed_pill_effort_status: "verified",
    closed_pill_text: "5.6 Sol Pro",
    family_status: "unverified",
    effort_status: "verified"
  },
  {
    name: "slider rejects a Sol Pro closed pill even with Pro effort",
    kind: "slider",
    options: { initialValue: 5, pillFamilyLabel: "5.6 Sol", pillEffortLabel: "Pro" },
    status: "unavailable",
    failure_reason: "family_composer_pill_unverified",
    closed_pill_family_status: "unverified",
    closed_pill_effort_status: "verified",
    closed_pill_text: "5.6 Sol\nPro",
    family_status: "unverified",
    effort_status: "verified"
  },
  {
    name: "slider effort-only Pro relies on the fresh picker family proof",
    kind: "slider",
    options: { initialValue: 5, pillFamilyLabel: "", pillEffortLabel: "Pro" },
    status: "selected",
    picker_shape: "slider",
    failure_reason: null,
    closed_pill_family_status: "skipped",
    closed_pill_effort_status: "verified",
    family_status: "verified",
    effort_status: "verified",
    closed_pill_text: "Pro",
    pill_text: "Pro"
  },
  {
    name: "slider rejects a non-Pro effort on a 6 generation pill",
    kind: "slider",
    options: { initialValue: 5, pillFamilyLabel: "6", pillEffortLabel: "High" },
    status: "unavailable",
    failure_reason: "effort_composer_pill_unverified",
    closed_pill_family_status: "skipped",
    closed_pill_effort_status: "unverified",
    family_status: "verified",
    effort_status: "unverified",
    closed_pill_text: "6\nHigh"
  },
  {
    name: "slider rejects a closed pill that corroborates another family",
    kind: "slider",
    options: { initialValue: 5, pillFamilyLabel: "5.5" },
    status: "unavailable",
    failure_reason: "family_composer_pill_unverified",
    closed_pill_family_status: "unverified",
    closed_pill_effort_status: "verified",
    family_status: "unverified",
    effort_status: "verified",
    closed_pill_text: "5.5\nPro",
    pill_text: "5.5\nPro"
  },
  {
    name: "personal rejects a stale non-Pro 6 pill after Pro picker proof",
    kind: "personal",
    options: { pillFamilyLabel: "6", pillEffortLabel: "High" },
    status: "unavailable",
    failure_reason: "effort_composer_pill_unverified",
    closed_pill_family_status: "skipped",
    closed_pill_effort_status: "unverified",
    closed_pill_text: "6\nHigh"
  },
  {
    name: "personal rejects a Sol-family closed pill after Latest picker proof",
    kind: "personal",
    options: { pillFamilyLabel: "GPT-5.6 Sol", pillEffortLabel: "Pro" },
    status: "unavailable",
    failure_reason: "family_composer_pill_unverified",
    closed_pill_family_status: "unverified",
    closed_pill_effort_status: "verified",
    closed_pill_text: "GPT-5.6 Sol\nPro",
    family_status: "unverified",
    effort_status: "verified"
  },
  {
    name: "personal effort-only Pro relies on the fresh picker family proof",
    kind: "personal",
    options: { pillFamilyLabel: "", pillEffortLabel: "Pro" },
    status: "selected",
    picker_shape: "personal",
    failure_reason: null,
    closed_pill_family_status: "skipped",
    closed_pill_effort_status: "verified",
    family_status: "verified",
    effort_status: "verified",
    closed_pill_text: "Pro",
    pill_text: "Pro"
  }
]) {
  pickerTest(`closed-pill diagnostics: ${testCase.name}`, async () => {
    const fixture = testCase.kind === "personal"
      ? makePersonalPickerFixture(testCase.options)
      : makeLatestSliderFixture({
        animatedReveal: true,
        backgroundFrozen: true,
        ...testCase.options
      });
    const result = await configureModelState(fixture.doc, { pickerTimeoutMs: 200, intervalMs: 25 });
    assert.equal(result.status, testCase.status, JSON.stringify(result));
    assert.equal(result.picker_family_status, "verified");
    assert.equal(result.picker_effort_status, "verified");
    assert.equal(result.closed_pill_family_status, testCase.closed_pill_family_status);
    assert.equal(result.closed_pill_effort_status, testCase.closed_pill_effort_status);
    assert.equal(result.closed_pill_text, testCase.closed_pill_text);
    if (testCase.failure_reason !== undefined) assert.equal(result.failure_reason, testCase.failure_reason);
    if (testCase.family_status !== undefined) assert.equal(result.family_status, testCase.family_status);
    if (testCase.effort_status !== undefined) assert.equal(result.effort_status, testCase.effort_status);
    if (testCase.picker_shape !== undefined) assert.equal(result.picker_shape, testCase.picker_shape);
    if (testCase.pill_text !== undefined) assert.equal(result.pill_text, testCase.pill_text);
  });
}

pickerTest("Latest fails closed when the structural slider maximum has an unknown label", async () => {
  const fixture = makeLatestSliderFixture({
    keyboardMode: "end",
    animatedReveal: true,
    backgroundFrozen: true,
    maxLabelOverride: "Expert",
    transcriptEffortDecoy: "Pro, 5 of 5."
  });

  const result = await configureModelState(fixture.doc, {});

  assert.equal(result.status, "unavailable");
  assert.equal(result.failure_reason, "effort_slider_move_failed");
  assert.equal(result.effort_control.value_now, 4);
  assert.deepEqual(fixture.keyAttempts(), ["End", "ArrowRight", "ArrowRight", "ArrowRight", "ArrowRight", "ArrowRight"]);
});

pickerTest("Latest slider unknown ceiling is not rescued by the final fresh re-check (yz-7p3.4 guard)", async () => {
  // The final_fresh_recheck guard in moveEffortSliderToProTier must only rescue a
  // VERIFIED Pro tier. An unknown ceiling label ("Expert") must still fail closed, and the re-check must
  // NOT report it as verified.
  const fixture = makeLatestSliderFixture({
    keyboardMode: "end",
    backgroundFrozen: true,
    maxLabelOverride: "Expert",
    initialValue: 3
  });

  const result = await configureModelState(fixture.doc, {});

  assert.equal(result.status, "unavailable", JSON.stringify(result));
  assert.equal(result.failure_reason, "effort_slider_move_failed");
  assert.notEqual(result.effort_move_method, "final_fresh_recheck");
  assert.equal(result.effort_status, "unverified");
  assert.equal(result.picker_effort_status, "unverified");
});

pickerTest("Latest fails closed on an unknown effort label", async () => {
  const fixture = makeLatestSliderFixture({
    keyboardMode: "end",
    backgroundFrozen: true,
    levels: ["Minimal", "Light", "Standard", "Heavy", "Expert"],
    initialValue: 2,
    includeSpeedRows: true
  });

  const result = await configureModelState(fixture.doc, {});

  assert.equal(result.status, "unavailable");
  assert.equal(result.failure_reason, "effort_slider_move_failed");
  assert.equal(result.effort_control.label, "expert");
  assert.equal(result.effort_control.value_now, 4);
  assert.deepEqual(fixture.keyAttempts(), ["End", "ArrowRight", "ArrowRight", "ArrowRight", "ArrowRight", "ArrowRight"]);
});

pickerTest("Latest rejects an identical hidden picker without trigger ownership", async () => {
  const fixture = makeLatestSliderFixture({
    keyboardMode: "end",
    animatedReveal: true,
    backgroundFrozen: true,
    disconnectedTrigger: true
  });

  const result = await configureModelState(fixture.doc, { pickerTimeoutMs: 100, picker_settle_ms: 5, intervalMs: 20 });

  assert.equal(result.status, "unavailable");
  assert.equal(result.failure_reason, "model_picker_open_failed");
  assert.deepEqual(fixture.keyAttempts(), []);
});

pickerTest("Latest selects a non-Sol family from a structurally controlled submenu", async () => {
  const fixture = makeLatestSliderFixture({
    familyLabel: "GPT-5.5",
    keyboardMode: "end",
    animatedReveal: true,
    backgroundFrozen: true
  });

  const result = await configureModelState(fixture.doc, {});

  assert.equal(result.status, "selected");
  assert.equal(result.family_label, "Latest");
  assert.equal(result.surface_trust, "aria_controls_structural");
  assert.equal(fixture.familyClicks(), 1);
});

pickerTest("structural picker failures capture bounded failure-time descendant topology", async () => {
  const fixture = makeLatestSliderFixture({
    animatedReveal: true,
    backgroundFrozen: true,
    keyboardMode: "end",
    maxLabelOverride: "Expert"
  });

  const result = await configureModelState(fixture.doc, {});

  assert.equal(result.status, "unavailable");
  assert.equal(result.failure_reason, "effort_slider_move_failed");
  assert.equal(result.surface_trust, "aria_controls_structural");
  assert.equal(result.surface_descendants.some((node) => node.role === "slider" && node.aria_valuenow === "4"), true);
  assert.equal(result.surface_descendants.some((node) => node.role === "menuitem" && node.aria_haspopup === "menu"), true);
});

test("model selection diagnostics capture an invisible portaled Advanced surface and its sliders", () => {
  const fixture = makeLatestSliderFixture({ animatedReveal: true });
  fixture.pill.dispatchEvent(new Event("pointerdown"));
  const panel = fixture.panel();
  fixture.doc.body.children = fixture.doc.body.children.filter((child) => child !== panel);
  const ancestor = new FakeElement("div", { style: "display:none" }, "Advanced Effort page wrapper").append(panel);
  fixture.doc.body.append(ancestor);

  const diagnostics = modelSelectionDiagnostics(fixture.doc);

  assert.equal(diagnostics.picker_shape, null);
  assert.equal(diagnostics.surface_trust, null);
  assert.equal(diagnostics.advanced_picker_candidates.length, 1);
  assert.equal(diagnostics.advanced_picker_candidates[0].role, "dialog");
  assert.equal(diagnostics.advanced_picker_candidates[0].opacity, "0");
  assert.equal(diagnostics.advanced_picker_candidates[0].pointer_events, "none");
  assert.equal(diagnostics.advanced_picker_candidates[0].check_visibility, false);
  assert.equal(diagnostics.advanced_picker_candidates[0].inner_text_chars > 0, true);
  assert.equal(diagnostics.advanced_picker_candidates[0].text_content_chars > 0, true);
  assert.equal(diagnostics.advanced_picker_candidates[0].first_non_rendered_ancestor.display, "none");
  assert.equal(diagnostics.advanced_picker_candidates[0].sliders.length, 2);
  assert.equal(diagnostics.advanced_picker_candidates[0].sliders[1].role, "slider");
  assert.equal(diagnostics.model_button_wiring.aria_controls, "advanced-picker");
  assert.equal(diagnostics.model_button_wiring.controlled_node.role, "dialog");
  assert.equal(diagnostics.mounted_picker_roles.sliders.length, 2);
  assert.equal(diagnostics.mounted_picker_roles.dialogs.length, 1);
});

pickerTest("Latest Advanced picker accepts trailing punctuation in aria-valuetext", async () => {
  const fixture = makeLatestSliderFixture({ keyboardMode: "end", valueTextSuffix: "." });

  const result = await configureModelState(fixture.doc, {});

  assert.equal(result.status, "selected");
  assert.equal(result.effort_move_method, "keyboard_end");
  assert.equal(result.effort_control.value_text, "Pro, 5 of 5.");
});

pickerTest("Latest Advanced picker falls through End to bounded ArrowRight steps", async () => {
  const fixture = makeLatestSliderFixture({ keyboardMode: "arrows" });

  const result = await configureModelState(fixture.doc, {});

  assert.equal(result.status, "selected");
  assert.equal(result.effort_move_method, "keyboard_arrow_right");
  assert.deepEqual(fixture.keyAttempts(), ["End", "ArrowRight", "ArrowRight"]);
  assert.equal(fixture.pointerAttempts(), 0);
});

pickerTest("Latest Advanced picker uses a max-track pointer fallback after keyboard no-ops", async () => {
  const fixture = makeLatestSliderFixture({ keyboardMode: "none", pointerMoves: true });

  const result = await configureModelState(fixture.doc, {});

  assert.equal(result.status, "selected");
  assert.equal(result.effort_move_method, "pointer_pro");
  assert.equal(fixture.keyAttempts()[0], "End");
  assert.ok(fixture.keyAttempts().includes("ArrowRight"));
  assert.equal(fixture.pointerAttempts(), 1);
  assert.equal(result.effort_control.value_now, 5);
});

pickerTest("Latest Advanced picker fails closed when neither keyboard nor pointer moves effort", async () => {
  const fixture = makeLatestSliderFixture({ keyboardMode: "none", pointerMoves: false });

  const result = await configureModelState(fixture.doc, {});

  assert.equal(result.status, "unavailable");
  assert.equal(result.failure_reason, "effort_slider_move_failed");
  assert.equal(result.picker_shape, "slider");
  assert.equal(result.effort_status, "unverified");
  assert.equal(result.effort_control.value_text, "High, 3 of 5");
  assert.equal(fixture.pointerAttempts(), 1);
  assert.equal(fixture.pickerOpen(), false);
});

pickerTest("Latest Advanced picker fails closed when the effort slider disappears after End", async () => {
  const fixture = makeLatestSliderFixture({ sliderDisappearsOnEnd: true });

  const result = await configureModelState(fixture.doc, {});

  assert.equal(result.status, "unavailable");
  assert.equal(result.failure_reason, "effort_slider_move_failed");
  assert.deepEqual(fixture.keyAttempts(), ["End"]);
  assert.equal(fixture.pointerAttempts(), 0);
  assert.equal(fixture.pickerOpen(), false);
});

pickerTest("Latest Advanced picker rejects the Faster/Smarter master slider as effort", async () => {
  const fixture = makeLatestSliderFixture({ includeEffortSlider: false });

  const result = await configureModelState(fixture.doc, {});

  assert.equal(result.status, "unavailable");
  assert.equal(result.failure_reason, "effort_control_not_found");
  assert.equal(result.picker_shape, "slider");
  assert.equal(result.effort_control, null);
  assert.equal(fixture.pointerAttempts(), 0);
  assert.equal(fixture.pickerOpen(), false);
});

pickerTest("current model strategy waits briefly for the pill and reads it without picker clicks", async () => {
  const composer = new FakeElement("textarea", { placeholder: "Ask anything" });
  const form = new FakeElement("form", { "data-testid": "composer" }, "").append(composer);
  const body = new FakeElement("body", {}, "Ask anything").append(form);
  appendChatSurfaceToggle(body);
  const doc = new FakeDocument(body);
  const pill = new FakeElement("button", { "aria-haspopup": "menu", class: "__composer-pill" }, "5.5\nInstant");

  setTimeout(() => {
    form.append(pill);
  }, 300);

  const result = await configureModelState(doc, { model_strategy: "current" });

  assert.equal(result.status, "current");
  assert.equal(result.model_used, "5.5\nInstant");
  assert.equal(result.requested_model, "current");
  assert.equal(result.pill_text, "5.5\nInstant");
  assert.equal(result.family_status, "skipped");
  assert.equal(result.effort_status, "skipped");
  assert.deepEqual(result.warnings, []);
  assert.equal(pill.events.length, 0);
  assert.equal(pill.clicked, false);
});

pickerTest("current model strategy does not require a Chat surface control", async () => {
  const composer = new FakeElement("textarea", { placeholder: "Ask anything" });
  composer.setAttribute("aria-label", "Chat with ChatGPT");
  const form = new FakeElement("form", { "data-testid": "composer" }, "").append(composer);
  const body = new FakeElement("body", {}, "Ask anything").append(form);
  const doc = new FakeDocument(body);
  const pill = new FakeElement("button", { "aria-haspopup": "menu", class: "__composer-pill" }, "Pro");
  form.append(pill);

  const result = await configureModelState(doc, { model_strategy: "current" });

  assert.equal(result.status, "current");
  assert.equal(result.model_used, "Pro");
  assert.equal(result.surface_state.aria_checked, null);
  assert.ok(result.surface_attempts >= 2);
  assert.equal(pill.events.length, 0);
  assert.equal(pill.clicked, false);
});

function makeLatestPickerFixture({
  family,
  effort,
  // Family radios mounted in the fake family menu. Defaults to the live
  // 2026-09-05 probe shape (Latest + Sol + 5.5 + legacy rows); pass a subset
  // such as ["GPT-5.6 Sol"] for Sol-only fail-closed tests.
  families = ["Latest", "GPT-5.6 Sol", "GPT-5.5", "GPT-5.4\nLeaving on July 23", "GPT-5.3", "o3"],
  escapeCloses = true,
  familyEscapeCloses = escapeCloses,
  hoverLeaveCloses = false,
  neutralClickCloses = false,
  remountPillOnSelection = false,
  transcriptPickerDecoy = false,
  includeChatSurface = true,
  surface = "chat",
  chatClickUpdates = true,
  chatStateUpdateDelayMs = 0,
  chatSurfaceValue = "chatgpt",
  workSurfaceValue = "work",
  workChecked = null,
  pillLabelAfterSelection = null,
  proLabel = "Pro",
  checkedProLabel = proLabel,
  familyAfterEffortSelection = null,
  familyAfterFirstClose = null
}) {
  let currentFamily = family;
  let currentEffort = effort;
  let mainOpenCount = 0;
  let familyClickCount = 0;
  let effortClickCount = 0;
  let mainMenu = null;
  let familyMenu = null;
  let pill = null;
  let familyTrigger = null;

  const composer = new FakeElement("textarea", { placeholder: "Ask anything" });
  const form = new FakeElement("form", { "data-testid": "composer" }, "").append(composer);
  const body = new FakeElement("body", {}, "Ask anything").append(form);
  const chatSurface = includeChatSurface
    ? appendChatSurfaceToggle(body, {
      surface,
      chatClickUpdates,
      chatStateUpdateDelayMs,
      chatSurfaceValue,
      workSurfaceValue,
      workChecked
    })
    : { chat: null, work: null, group: null, track: null };
  if (transcriptPickerDecoy) {
    body.append(new FakeElement(
      "div",
      { "data-message-author-role": "assistant" },
      "Advanced Faster Smarter Model GPT-5.6 Sol Effort High, 3 of 5."
    ));
  }

  const removeMenu = (menu) => {
    if (!menu) return;
    body.children = body.children.filter((child) => child !== menu);
    menu.parentElement = null;
  };
  const closeMenus = () => {
    removeMenu(mainMenu);
    removeMenu(familyMenu);
    mainMenu = null;
    familyMenu = null;
    familyTrigger?.setAttribute("aria-expanded", "false");
    familyTrigger?.setAttribute("data-state", "closed");
    if (mainOpenCount === 1 && familyAfterFirstClose) {
      currentFamily = familyAfterFirstClose;
    }
  };
  const updatePill = (remount = false) => {
    const pillEffort = currentEffort === "Pro Extended" ? "Pro" : currentEffort;
    // Live probe 2026-09-05: the Latest pin shows a "6 Pro" pill (generation
    // number + effort, no family token — corroborates effort only).
    // Live 2026-10-08: the fresh-chat "GPT-6" family shows a bare "Pro" pill.
    // 2026-12-15 Astra: a versioned family pill carries its codename
    // ("6.3 Astra" before Pro, "6.3 Astra Pro" after); the automatic "Default"
    // row and bare "GPT-6" show a bare "Pro" pill (no family token).
    const codename = currentFamily.match(/^GPT-\d+(?:\.\d+)?\s+(.+)$/);
    const label = codename
      ? `${currentFamily.match(/^GPT-(\d+(?:\.\d+)?)/)[1]} ${codename[1]}${currentEffort === "Pro" ? " Pro" : ""}`
      : currentFamily === "GPT-5.6 Sol" || currentFamily === "Default" || /^GPT-\d/.test(currentFamily) ? pillEffort
      : currentFamily === "Latest" ? `6\n${pillEffort}`
      : `5.5\n${pillEffort}`;
    const displayedLabel = pillLabelAfterSelection && currentEffort === "Pro"
      ? pillLabelAfterSelection
      : label;
    if (remount && remountPillOnSelection) {
      const previousPill = pill;
      pill = createPill();
      const index = form.children.indexOf(previousPill);
      form.children[index] = pill;
      pill.parentElement = form;
      pill.ownerDocument = form.ownerDocument;
      previousPill.parentElement = null;
      previousPill.onPointerDown = undefined;
      previousPill.onKeyDown = undefined;
    }
    pill.innerText = displayedLabel;
    pill.textContent = displayedLabel;
  };
  const effortLabels = () => ["Instant\n5.5", "Medium", "High", "Extra High", "Pro"];
  const openFamilyMenu = () => {
    removeMenu(familyMenu);
    familyMenu = new FakeElement("div", { role: "menu", "data-radix-menu-content": "" });
    familyTrigger?.setAttribute("aria-expanded", "true");
    familyTrigger?.setAttribute("data-state", "open");
    for (const label of families) {
      const radio = new FakeElement("div", {
        role: "menuitemradio",
        "aria-checked": String(label === currentFamily),
        "data-state": label === currentFamily ? "checked" : "unchecked",
        onClick: () => {
          if (label === "Latest" || label === "GPT-5.6 Sol" || label === "GPT-5.5" || /^GPT-\d/.test(label)) {
            currentFamily = label;
            if (currentFamily === "GPT-5.6 Sol") {
              currentEffort = currentEffort === "Pro Extended" || currentEffort === "Instant" ? "Medium" : currentEffort;
            } else if (currentFamily === "GPT-5.5" && currentEffort === "Pro") {
              currentEffort = "Pro Extended";
            }
            // Latest keeps the effort tier (probe: Latest checked at Pro).
            familyClickCount += 1;
            updatePill(true);
          }
          closeMenus();
        }
      }, label);
      familyMenu.append(radio);
    }
    body.append(familyMenu);
  };
  const openMainMenu = () => {
    closeMenus();
    mainOpenCount += 1;
    mainMenu = new FakeElement("div", { role: "menu", "data-radix-menu-content": "" });
    mainMenu.append(new FakeElement("div", {}, "Intelligence"));
    for (const label of effortLabels()) {
      const checked = label === currentEffort;
      const radio = new FakeElement("div", {
        role: "menuitemradio",
        "aria-checked": String(checked),
        "data-state": checked ? "checked" : "unchecked",
        class: "group __menu-item",
        onClick: () => {
          effortClickCount += 1;
          if (label === "Instant\n5.5") {
            currentFamily = "GPT-5.5";
            currentEffort = "Instant";
          } else {
            currentEffort = label;
          }
          if (label === "Pro" && familyAfterEffortSelection) {
            currentFamily = familyAfterEffortSelection;
          }
          updatePill(true);
          closeMenus();
        }
      }, label === "Pro" ? (checked ? checkedProLabel : proLabel) : label);
      mainMenu.append(radio);
    }
    familyTrigger = new FakeElement("div", {
      role: "menuitem",
      "aria-haspopup": "menu",
      onPointerDown: openFamilyMenu,
      onKeyDown: (event) => {
        if (event.key === "Escape" && familyEscapeCloses) {
          removeMenu(familyMenu);
          familyMenu = null;
          familyTrigger.setAttribute("aria-expanded", "false");
          familyTrigger.setAttribute("data-state", "closed");
        }
      }
    }, currentFamily);
    if (hoverLeaveCloses) {
      const closeFamilyOnHoverLeave = () => {
        removeMenu(familyMenu);
        familyMenu = null;
        familyTrigger.setAttribute("aria-expanded", "false");
        familyTrigger.setAttribute("data-state", "closed");
      };
      familyTrigger.onPointerLeave = closeFamilyOnHoverLeave;
      familyTrigger.onMouseLeave = closeFamilyOnHoverLeave;
      familyTrigger.onPointerMove = closeFamilyOnHoverLeave;
      familyTrigger.onMouseMove = closeFamilyOnHoverLeave;
    }
    mainMenu.append(familyTrigger);
    mainMenu.append(new FakeElement("div", { role: "menuitem", "aria-haspopup": "menu" }, ""));
    body.append(mainMenu);
  };

  const createPill = () => new FakeElement("button", {
    class: "__composer-pill __composer-pill--neutral text-body-regular! group/pill",
    "aria-haspopup": "menu",
    onPointerDown: openMainMenu,
    onKeyDown: (event) => {
      if (event.key === "Escape" && escapeCloses) closeMenus();
    }
  });
  pill = createPill();
  form.append(pill);
  if (neutralClickCloses) composer.onPointerDown = closeMenus;
  updatePill();
  const doc = new FakeDocument(body);

  return {
    doc,
    pill,
    composer,
    mainOpens: () => mainOpenCount,
    familyClicks: () => familyClickCount,
    effortClicks: () => effortClickCount,
    menusOpen: () => [mainMenu, familyMenu].filter(Boolean).length,
    surface: chatSurface
  };
}

function capturedModelPillLabel() {
  return "5.6 Sol\nMax";
}

function makeTwoPillComposerFixture({
  includeThinking = true,
  includeModel = true,
  modelLabel = capturedModelPillLabel()
} = {}) {
  const composer = new FakeElement("textarea", { placeholder: "Ask anything" });
  const form = new FakeElement("form", { "data-testid": "composer", class: "group/composer w-full relative z-1" }, "").append(composer);
  const body = new FakeElement("body", {}, "Ask anything").append(form);
  appendChatSurfaceToggle(body);
  let thinkingPill = null;
  let modelPill = null;
  if (includeThinking) {
    thinkingPill = new FakeElement("button", {
      class: "__composer-pill __composer-pill--neutral",
      "aria-haspopup": "menu",
      "aria-expanded": "false",
      "data-state": "closed"
    }, "Thinking effort");
    form.append(thinkingPill);
  }
  if (includeModel) {
    modelPill = new FakeElement("button", {
      class: "__composer-pill __composer-pill--neutral",
      "aria-haspopup": "menu",
      "aria-expanded": "false",
      "data-state": "closed"
    }, modelLabel);
    form.append(modelPill);
  }
  return { doc: new FakeDocument(body), thinkingPill, modelPill, form };
}

function makeHybridSimpleViewFixture({
  family = "Latest",
  families = ["Latest", "GPT-5.6 Sol", "GPT-5.5"],
  sliderLabel = "Pro",
  sliderNow = 5,
  sliderMin = 1,
  sliderMax = 5,
  opacity = "1",
  startsOpen = false,
  relabelOnClose = true,
  retainMountedMenu = false,
  familyViewInitiallyActive = true,
  pillAriaControls = true,
  collapsedFamilyView = false,
  expandStalls = false,
  familyWrapperOpacityOnExpand = "0",
  clickToggles = false,
  simpleViewInert = false,
  sliderAriaLabel = null,
  leftoverHiddenFamilyMenu = false,
  leftoverBareFamilyMenu = false,
  leftoverWrappedHiddenMenu = false,
  advancedViewInitiallyEmpty = false,
  // yz-2mf: from this open onward the family radios are absent, so a reopen
  // reads no checked family. Models ChatGPT re-rendering the picker without
  // the family view, which is what drives post-close reverification failure.
  familyRadiosMissingFromOpen = 0
} = {}) {
  const composer = new FakeElement("textarea", { placeholder: "Ask anything" });
  const form = new FakeElement("form", { "data-testid": "composer", class: "group/composer w-full relative z-1" }, "").append(composer);
  const body = new FakeElement("body", {}, "Ask anything").append(form);
  appendChatSurfaceToggle(body);
  let menu = null;
  let currentFamily = family;
  let currentNow = sliderNow;
  let viewToggleClicks = 0;
  let sliderKeys = 0;
  let openCount = 0;
  const ordinal = () => currentNow - sliderMin + 1;
  const total = sliderMax - sliderMin + 1;
  const valueText = () => `${sliderLabel}, ${ordinal()} of ${total}.`;
  const closeMenu = () => {
    if (!menu) return;
    if (retainMountedMenu) {
      menu.setAttribute("data-state", "closed");
      pill.setAttribute("aria-expanded", "false");
      pill.setAttribute("data-state", "closed");
      if (relabelOnClose) {
        pill.innerText = sliderLabel;
        pill.textContent = sliderLabel;
      }
      return;
    }
    body.children = body.children.filter((child) => child !== menu);
    menu.parentElement = null;
    menu = null;
    pill.setAttribute("aria-expanded", "false");
    pill.setAttribute("data-state", "closed");
    if (relabelOnClose) {
      pill.innerText = sliderLabel;
      pill.textContent = sliderLabel;
    }
  };
  const openMenu = () => {
    if (menu?.getAttribute("data-state") === "open") return;
    openCount += 1;
    if (menu) {
      body.children = body.children.filter((child) => child !== menu);
      menu.parentElement = null;
      menu = null;
    }
    const slider = new FakeElement("span", {
      role: "slider",
      "aria-hidden": "true",
      ...(sliderAriaLabel ? { "aria-label": sliderAriaLabel } : {}),
      "aria-valuemin": String(sliderMin),
      "aria-valuemax": String(sliderMax),
      "aria-valuenow": String(currentNow),
      onKeyDown: (event) => {
        sliderKeys += 1;
        if (event.key === "End") {
          currentNow = sliderMax;
          slider.setAttribute("aria-valuenow", String(currentNow));
          label.innerText = valueText();
          label.textContent = label.innerText;
        }
      }
    });
    const label = new FakeElement("span", {}, valueText());
    const control = new FakeElement("div", {
      class: "group __menu-item d1BZWq_SliderControl"
    }).append(slider, label);
    const simple = new FakeElement("div", {
      class: "d1BZWq_SimpleView",
      ...(simpleViewInert ? { inert: "", "aria-hidden": "true" } : {})
    }).append(
      new FakeElement("div", {}, "Pro"),
      control,
      new FakeElement("div", {}, "Use Left and Right arrow keys to adjust power.")
    );
    const familyView = new FakeElement("div", {
      "data-testid": "composer-model-picker-slider-advanced-view",
      ...(familyViewInitiallyActive && !collapsedFamilyView ? {} : { inert: "" })
    });
    if (advancedViewInitiallyEmpty && openCount === 1) {
      // First open: family radios + container mounted, effort controls not yet.
      body.append(new FakeElement("div", { id: "hybrid-simple-menu", role: "menu", "data-state": "open" })
        .append(familyView));
      for (const radioLabel of families) {
        familyView.append(new FakeElement("div", { role: "menuitemradio", "aria-checked": String(radioLabel === currentFamily) }, radioLabel));
      }
      menu = body.children[body.children.length - 1];
      pill.setAttribute("aria-expanded", "true");
      pill.setAttribute("data-state", "open");
      // Effort controls hydrate shortly after.
      setTimeout(() => {
        if (menu?.getAttribute("data-state") !== "open") return;
        menu.append(simple);
      }, 700);
      return;
    }
    const familyWrapper = collapsedFamilyView
      ? new FakeElement("div", { style: "opacity:0" })
      : null;
    if (familyWrapper) familyView.append(familyWrapper);
    const viewToggle = new FakeElement("div", {
      role: "menuitem",
      "aria-label": "Select model",
      tabindex: "0",
      ...(collapsedFamilyView ? { "aria-expanded": "false" } : {}),
      onPointerDown: () => {
        viewToggleClicks += 1;
        if (expandStalls) return;
        delete familyView.attrs.inert;
        if (collapsedFamilyView) {
          viewToggle.setAttribute("aria-expanded", "true");
          familyWrapper.setAttribute("style", `opacity:${familyWrapperOpacityOnExpand}`);
        }
      }
    }, "Pro");
    simple.append(viewToggle);
    menu = new FakeElement("div", {
      id: "hybrid-simple-menu",
      role: "menu",
      "data-state": "open",
      style: `opacity:${opacity}`
    }).append(simple, familyView);
    const familyRadiosPresent = !(familyRadiosMissingFromOpen > 0 && openCount >= familyRadiosMissingFromOpen);
    for (const radioLabel of familyRadiosPresent ? families : []) {
      (familyWrapper ?? familyView).append(new FakeElement("div", {
        role: "menuitemradio",
        "aria-checked": String(radioLabel === currentFamily),
        onClick: () => {
          currentFamily = radioLabel;
          for (const child of menu.children) {
            if (child.getAttribute?.("role") === "menuitemradio") {
              child.setAttribute("aria-checked", String(child.innerText === radioLabel));
            }
          }
        }
      }, radioLabel));
    }
    body.append(menu);
    pill.setAttribute("aria-expanded", "true");
    pill.setAttribute("data-state", "open");
  };
  const pill = new FakeElement("button", {
    class: "__composer-pill __composer-pill--neutral",
    "aria-haspopup": "menu",
    "aria-expanded": startsOpen ? "true" : "false",
    "data-state": startsOpen ? "open" : "closed",
    ...(pillAriaControls ? { "aria-controls": "hybrid-simple-menu" } : {}),
    onPointerDown: openMenu,
    // Radix opens on pointerdown; a trailing click on the now-open trigger
    // toggles it closed again.
    onClick: () => {
      if (clickToggles && menu?.getAttribute("data-state") === "open") closeMenu();
    },
    onKeyDown: (event) => {
      if (event.key === "Escape") closeMenu();
    }
  }, "Thinking effort");
  form.append(pill);
  composer.onPointerDown = closeMenu;
  if (leftoverBareFamilyMenu) {
    // A retained, opacity-0 family submenu with only family radios (legacy
    // family-menu shape, no slider / advanced view, no data-state).
    const leftover = new FakeElement("div", { role: "menu", style: "opacity:0" });
    for (const label of families) {
      leftover.append(new FakeElement("div", { role: "menuitemradio", "aria-checked": String(label === "GPT-5.6 Sol") }, label));
    }
    body.append(leftover);
  }
  if (leftoverWrappedHiddenMenu) {
    // A retained full picker menu inside a display:none portal wrapper, with
    // no data-state anywhere on the chain.
    const wrapper = new FakeElement("div", { style: "display:none" });
    const leftover = new FakeElement("div", { role: "menu" });
    leftover.append(new FakeElement("div", { role: "menuitem", "aria-label": "Select model", tabindex: "0" }, "Pro"));
    const view = new FakeElement("div", { "data-testid": "composer-model-picker-slider-advanced-view" });
    for (const label of families) {
      view.append(new FakeElement("div", { role: "menuitemradio", "aria-checked": String(label === "GPT-5.6 Sol") }, label));
    }
    leftover.append(view);
    wrapper.append(leftover);
    body.append(wrapper);
  }
  if (leftoverHiddenFamilyMenu) {
    // A stale, display:none family menu left over from an earlier picker
    // interaction; it must never count as the mounted-open picker.
    const leftover = new FakeElement("div", { role: "menu", style: "display:none" });
    for (const label of families) {
      leftover.append(new FakeElement("div", { role: "menuitemradio", "aria-checked": "false" }, label));
    }
    body.append(leftover);
  }
  const doc = new FakeDocument(body);
  if (startsOpen) openMenu();
  return {
    doc,
    pill,
    openMenu,
    closeMenu,
    viewToggleClicks: () => viewToggleClicks,
    sliderKeys: () => sliderKeys,
    sliderNow: () => currentNow
  };
}

// yz-c1l: the 2026-09-28 split-view picker (live capture:
// fixtures/chatgpt-picker/2026-09-28-gpt6-chat-live-capture.html). The
// composer pill lost the __composer-pill class — the trigger is the button
// labeled "Select ChatGPT model" — and the picker splits effort and family
// into mutually exclusive views behind the "Select model" toggle: exactly one
// view is live at a time (the other is inert + aria-hidden), the toggle is
// inert inside the family view, and reopening lands in the effort view. The
// inert slider's aria-valuetext stays readable from the family view.
// rememberView: the 2026-10-09 enterprise behavior — reopening lands in the
// last active view, and clicking the already-checked family radio returns to
// the effort view with the menu still open.
function makeSplitViewPickerFixture({
  family = "Latest",
  families = ["Latest", "GPT-5.6 Sol", "GPT-5.5"],
  sliderNow = 4,
  keyboardMode = "end",
  surface = "chat",
  rememberView = false,
  pillGeneration = "",
  mountOnClick = false,
  splitViewPower = false,
  viewToggleReadyMs = 0,
  // Per checked family: { generation, slug, effort } shown by the closed pill.
  pillByFamily = null,
  // Live 2026-12-11 Power row: no aria-valuetext, the status node sits in the
  // 9th ancestor scope of the slider and the row names it by aria-describedby.
  describedByPowerRow = false,
  // yz-3wi state A (ChatGPT Enterprise fresh chat): the effort view shows only
  // the header (data-effort-header="false", data-inline-model="true", model
  // label "GPT-6.2") with NO Power row and NO [role=slider]; the advanced view
  // container carries data-max-power-selection="false". The "Select model"
  // toggle is present and the family list mounts inert, exactly like the real
  // capture. Closed pill reads "GPT-6.2".
  noEffortControl = false
} = {}) {
  const levels = ["Instant", "Medium", "High", "Extra High", "Pro"];
  const sliderMin = 0;
  const sliderMax = 4;
  let menu = null;
  let currentFamily = family;
  let currentNow = sliderNow;
  let familyViewActive = false;
  let toggleClicks = 0;
  let sliderKeyCount = 0;
  let familyClickCount = 0;
  let openCount = 0;
  let effortView = null;
  let familyView = null;
  let openedAt = 0;
  const labelFor = (value) => levels[Math.max(sliderMin, Math.min(sliderMax, value))];
  const valueText = () => `${labelFor(currentNow)}, ${currentNow - sliderMin + 1} of ${sliderMax - sliderMin + 1}.`;
  const composer = new FakeElement("div", {
    contenteditable: "true",
    role: "textbox",
    "aria-label": "Ask ChatGPT",
    class: "ProseMirror"
  });
  const form = new FakeElement("form", { "data-testid": "composer" }, "").append(composer);
  const body = new FakeElement("body", {}, "Ask ChatGPT").append(form);
  appendChatSurfaceModeGroup(body, { surface });

  const pillFor = () => pillByFamily?.[currentFamily] ?? {};
  const pillLabel = () => {
    if (noEffortControl) return "GPT-6.2";
    const generation = pillFor().generation ?? pillGeneration;
    const effort = pillFor().effort ?? labelFor(currentNow);
    return generation ? `${generation} ${effort}` : effort;
  };
  // Live markup: <span data-model-selection-label="gpt-5-6-pro">5.6</span> Pro.
  const slugSpan = new FakeElement("span", {}, "");
  const updatePill = () => {
    pill.innerText = pillLabel();
    pill.textContent = pill.innerText;
    if (pillFor().slug) slugSpan.setAttribute("data-model-selection-label", pillFor().slug);
    else delete slugSpan.attrs["data-model-selection-label"];
  };
  const closeMenu = () => {
    if (menu) {
      body.children = body.children.filter((child) => child !== menu);
      menu.parentElement = null;
      menu = null;
      effortView = null;
      familyView = null;
    }
    pill.setAttribute("aria-expanded", "false");
    pill.setAttribute("data-state", "closed");
    updatePill();
  };
  const setFamilyViewActive = (active) => {
    familyViewActive = active;
    if (!effortView || !familyView) return;
    if (active) {
      effortView.setAttribute("inert", "");
      effortView.setAttribute("aria-hidden", "true");
      delete familyView.attrs.inert;
      delete familyView.attrs["aria-hidden"];
    } else {
      familyView.setAttribute("inert", "");
      familyView.setAttribute("aria-hidden", "true");
      delete effortView.attrs.inert;
      delete effortView.attrs["aria-hidden"];
    }
  };
  const openMenu = () => {
    if (menu) closeMenu();
    openCount += 1;
    openedAt = Date.now();
    const slider = new FakeElement("span", {
      role: "slider",
      "aria-valuemin": String(sliderMin),
      "aria-valuemax": String(sliderMax),
      "aria-valuenow": String(currentNow),
      ...(describedByPowerRow ? {} : { "aria-valuetext": valueText() }),
      onKeyDown: (event) => {
        sliderKeyCount += 1;
        const next = event.key === "End" ? sliderMax : event.key === "ArrowRight" ? currentNow + 1 : null;
        if (next === null) return;
        currentNow = Math.max(sliderMin, Math.min(sliderMax, next));
        slider.setAttribute("aria-valuenow", String(currentNow));
        if (!describedByPowerRow) slider.setAttribute("aria-valuetext", valueText());
        status.innerText = valueText();
        status.textContent = status.innerText;
      }
    });
    const status = new FakeElement("span", { role: "status" }, valueText());
    const sliderScope = splitViewPower
      ? new FakeElement("div", { "data-model-picker-power-slider": "true" })
      : new FakeElement("span", {}, "");
    const wrap = (leaf, tags) => tags.reduceRight((child, tag) => new FakeElement(tag).append(child), leaf);
    let powerRow;
    if (describedByPowerRow) {
      status.setAttribute("id", "power-status");
      const row = new FakeElement("div", {
        role: "menuitem",
        "aria-label": "Power",
        "aria-describedby": "power-status power-hint",
        "data-reasoning-slider": "true"
      }).append(wrap(slider, ["div", "span", "div", "span"]));
      powerRow = new FakeElement("div").append(
        status,
        new FakeElement("span", { id: "power-hint" }, "Use Left and Right arrow keys to adjust power"),
        sliderScope.append(wrap(row, ["span", "div"]))
      );
    } else {
      powerRow = new FakeElement("div", {
        role: "menuitem",
        "aria-label": "Power",
        "data-reasoning-slider": "true"
      }, "Power").append(sliderScope.append(slider), status);
    }
    // The toggle swaps the views; it has no aria-expanded/data-state and is
    // inert while the family view is active.
    const viewToggle = new FakeElement("div", {
      role: "menuitem",
      "aria-label": "Select model",
      "data-model-picker-view-toggle": "true",
      onClick: () => {
        toggleClicks += 1;
        if (viewToggleReadyMs > 0 && currentNow === sliderMin && Date.now() - openedAt < viewToggleReadyMs) {
          closeMenu();
          return;
        }
        setFamilyViewActive(!familyViewActive);
      }
    }, noEffortControl ? "GPT-6.2" : "6 Pro");
    if (noEffortControl) {
      // yz-3wi state A: the advanced effort view shows only the header
      // (data-effort-header="false", data-inline-model="true", model label
      // "GPT-6.2"). No Power row, no [role=slider]; the container carries
      // data-max-power-selection="false".
      const header = new FakeElement("div", {
        "data-inline-model": "true",
        "data-effort-header": "false"
      }).append(new FakeElement("span", { "data-model-selection-label": "gpt-6-2" }, "GPT-6.2"));
      effortView = new FakeElement("div", {
        "data-model-picker-view": "advanced",
        "data-max-power-selection": "false"
      }, "Select model").append(viewToggle, header);
    } else {
      effortView = new FakeElement("div", splitViewPower
        ? { "data-model-picker-view": "advanced", "data-effort-header": "true" }
        : {}, "Select model Power").append(viewToggle, powerRow);
    }
    familyView = new FakeElement("div", { inert: "", "aria-hidden": "true" });
    for (const radioLabel of families) {
      familyView.append(new FakeElement("div", {
        role: "menuitemradio",
        "aria-checked": String(radioLabel === currentFamily),
        onClick: () => {
          if (rememberView && radioLabel === currentFamily) {
            familyClickCount += 1;
            setFamilyViewActive(false);
            return;
          }
          currentFamily = radioLabel;
          familyClickCount += 1;
          for (const radio of familyView.querySelectorAll('[role="menuitemradio"]')) {
            radio.setAttribute("aria-checked", String(radio.innerText === radioLabel));
          }
          // Radix closes the menu on a radio selection.
          closeMenu();
        }
      }, radioLabel));
    }
    const reopenInFamilyView = rememberView && familyViewActive;
    familyViewActive = false;
    menu = new FakeElement("div", {
      id: "split-view-menu",
      role: "menu",
      "data-state": "open"
    }).append(effortView, familyView);
    body.append(menu);
    if (reopenInFamilyView) setFamilyViewActive(true);
    pill.setAttribute("aria-expanded", "true");
    pill.setAttribute("data-state", "open");
  };
  const pill = new FakeElement("button", {
    "aria-label": "Select ChatGPT model",
    "aria-haspopup": "menu",
    "aria-expanded": "false",
    "data-state": "closed",
    "aria-controls": "split-view-menu",
    "data-codex-intelligence-trigger": "true",
    onPointerDown: () => {
      if (mountOnClick) {
        pill.setAttribute("aria-expanded", "true");
        pill.setAttribute("data-state", "open");
      } else {
        openMenu();
      }
    },
    onClick: () => {
      if (mountOnClick && !menu) openMenu();
    },
    onKeyDown: (event) => {
      if (event.key === "Escape") closeMenu();
    }
  }, pillLabel());
  pill.append(slugSpan);
  updatePill();
  form.append(pill);
  const doc = new FakeDocument(body);

  return {
    doc,
    pill,
    viewToggleClicks: () => toggleClicks,
    sliderKeys: () => sliderKeyCount,
    familyClicks: () => familyClickCount,
    openCount: () => openCount,
    pickerOpen: () => Boolean(menu),
    familyViewActive: () => familyViewActive
  };
}

// yz-3wi: ChatGPT Enterprise fresh chat, state A. Latest is checked but the
// effort view holds no [role=slider], no Power row and no Pro tier row
// (data-max-power-selection="false"), so Latest resolves to a model with no
// effort choice and yoetz cannot select Pro. The driver makes no family-row
// click and fails closed with effort_control_absent. On main the settled
// capture reads shape slider with empty effort rows -> effort_control_not_found.
// Clearer refusal, not a fix: Pro selection on this account state is not solved.
pickerTest("yz-3wi: Enterprise fresh chat with no effort control fails closed with effort_control_absent", async () => {
  const fixture = makeSplitViewPickerFixture({
    noEffortControl: true,
    families: ["Latest", "GPT-6.2", "GPT-6", "GPT-5.6 Luna"]
  });

  const result = await configureModelState(fixture.doc, FAST_PICKER);

  assert.equal(result.status, "unavailable", JSON.stringify(result));
  assert.equal(result.failure_reason, "effort_control_absent");
  assert.equal(fixture.familyClicks(), 0, "no family-row click (no click-based recovery)");
  assert.equal(fixture.pickerOpen(), false, "picker closed after the refusal");
});

test("yz-c1l: Composer mode surface group (aria-pressed buttons) verifies Chat", () => {
  const body = new FakeElement("body", {}, "Ask ChatGPT");
  appendChatSurfaceModeGroup(body);
  const doc = new FakeDocument(body);

  const result = verifyChatSurface(doc);

  assert.equal(result.ok, true, JSON.stringify(result));
  assert.equal(result.state.aria_pressed, "true");
  assert.equal(result.surface_proof_kind, "explicit_composer_mode_buttons");
  assert.deepEqual(result.surface_observed_labels, ["Chat", "Work"]);
  assert.equal(result.surface_foreign_pressed, false);
  assert.deepEqual(result.observed_values, []);
});

test("yz-c1l: Composer mode surface on Work is clicked back to Chat and verified", async () => {
  const body = new FakeElement("body", {}, "Ask ChatGPT");
  const { chat } = appendChatSurfaceModeGroup(body, { surface: "work" });
  const doc = new FakeDocument(body);

  const result = await ensureChatSurface(doc, { timeoutMs: 400, intervalMs: 10 });

  assert.equal(result.ok, true, JSON.stringify(result));
  assert.equal(chat.clicked, true);
  assert.equal(chat.getAttribute("aria-pressed"), "true");
});

// Live 2026-10-17, a ChatGPT Enterprise workspace that opens in Work: the one
// Chat click landed before the toggle was live, Work stayed selected for the
// whole budget, and the run failed with chat_surface_selection_mismatch.
test("Composer mode surface clicks Chat again when the first click does not take", async () => {
  const body = new FakeElement("body", {}, "Ask ChatGPT");
  const { chat } = appendChatSurfaceModeGroup(body, { surface: "work", ignoredChatClicks: 1 });
  const doc = new FakeDocument(body);

  const result = await ensureChatSurface(doc, { timeoutMs: 1000, intervalMs: 10 });

  assert.equal(result.ok, true, JSON.stringify(result));
  assert.equal(result.clicks, 2);
  assert.equal(chat.getAttribute("aria-pressed"), "true");
});

test("yz-c1l: Composer mode group with a third pressed mode fails closed", () => {
  const body = new FakeElement("body", {}, "Ask ChatGPT");
  const { group } = appendChatSurfaceModeGroup(body);
  group.append(new FakeElement("button", { "aria-pressed": "true" }, "Projects"));
  const doc = new FakeDocument(body);

  const result = verifyChatSurface(doc);

  assert.equal(result.ok, false);
  assert.equal(result.failure_reason, "chat_surface_control_not_found");
});

test("yz-c1l: Composer mode group without a Work button fails closed", () => {
  const body = new FakeElement("body", {}, "Ask ChatGPT");
  body.append(new FakeElement("div", { role: "group", "aria-label": "Composer mode" })
    .append(new FakeElement("button", { "aria-pressed": "true" }, "Chat")));
  const doc = new FakeDocument(body);

  const result = verifyChatSurface(doc);

  assert.equal(result.ok, false);
  assert.equal(result.failure_reason, "chat_surface_control_not_found");
});

// M1: surfaceSelectionIsChat must require Chat pressed AND Work unpressed.
test("yz-c1l: Composer mode Chat with no aria-pressed fails closed", () => {
  const body = new FakeElement("body", {}, "Ask ChatGPT");
  const { chat } = appendChatSurfaceModeGroup(body);
  delete chat.attrs["aria-pressed"];
  const doc = new FakeDocument(body);

  const result = verifyChatSurface(doc);

  assert.equal(result.ok, false);
  assert.equal(result.failure_reason, "chat_surface_selection_mismatch");
});

test("yz-c1l: Composer mode Chat and Work both pressed fails closed", () => {
  const body = new FakeElement("body", {}, "Ask ChatGPT");
  const { chat, work } = appendChatSurfaceModeGroup(body);
  chat.setAttribute("aria-pressed", "true");
  work.setAttribute("aria-pressed", "true");
  const doc = new FakeDocument(body);

  const result = verifyChatSurface(doc);

  assert.equal(result.ok, false);
  assert.equal(result.failure_reason, "chat_surface_selection_mismatch");
});

test("yz-c1l: Composer mode Work pressed with Chat attribute missing fails closed", () => {
  const body = new FakeElement("body", {}, "Ask ChatGPT");
  const { chat, work } = appendChatSurfaceModeGroup(body, { surface: "work" });
  delete chat.attrs["aria-pressed"];
  work.setAttribute("aria-pressed", "true");
  const doc = new FakeDocument(body);

  const result = verifyChatSurface(doc);

  assert.equal(result.ok, false);
  assert.equal(result.failure_reason, "chat_surface_selection_mismatch");
});

// M3 (superseded): before 2026-12-15 "Ask ChatGPT" alone did not prove the
// Chat surface. yz-89b: live 2026-12-15 a fresh chat renders NO Chat/Work
// toggle and its composer reads "Ask ChatGPT" (run 20261215T110359Z_eb5134
// failed closed with chat_surface_control_not_found). The implicit path now
// proves Chat on fresh pages too, still only after the absence window and two
// stable observations.
test("yz-89b: Ask ChatGPT composer without a surface toggle proves implicit Chat on a fresh page", () => {
  const composer = new FakeElement("div", {
    contenteditable: "true",
    role: "textbox",
    "aria-label": "Ask ChatGPT",
    class: "ProseMirror"
  });
  const body = new FakeElement("body", {}, "Ask ChatGPT").append(composer);
  const doc = new FakeDocument(body);
  doc.defaultView.location.pathname = "/";

  const result = verifyChatSurface(doc);

  assert.equal(result.ok, true, JSON.stringify(result));
  assert.equal(result.surface_proof_kind, "implicit_chat_composer_aria");
  assert.equal(result.surface_evidence_seen, false);
});

test("yz-89b: Work with ChatGPT composer without a toggle still fails closed", () => {
  const composer = new FakeElement("div", {
    contenteditable: "true",
    role: "textbox",
    "aria-label": "Work with ChatGPT",
    class: "ProseMirror"
  });
  const body = new FakeElement("body", {}, "Work with ChatGPT").append(composer);
  const doc = new FakeDocument(body);
  doc.defaultView.location.pathname = "/";

  const result = verifyChatSurface(doc);

  assert.equal(result.ok, false);
  assert.equal(result.failure_reason, "chat_surface_control_not_found");
});

test("yz-89b: fresh-page Ask composer waits out the implicit absence window", async () => {
  const composer = new FakeElement("div", {
    contenteditable: "true",
    role: "textbox",
    "aria-label": "Ask ChatGPT",
    class: "ProseMirror"
  });
  const body = new FakeElement("body", {}, "Ask ChatGPT").append(composer);
  const doc = new FakeDocument(body);
  doc.defaultView.location.pathname = "/";

  // Shorter than MIN_IMPLICIT_SURFACE_ABSENCE_MS: the absence window is not
  // skipped even though the fresh-page composer label matches.
  const early = await ensureChatSurface(doc, { timeoutMs: 40, intervalMs: 5 });
  assert.equal(early.ok, false);
  assert.equal(early.failure_reason, "chat_surface_control_not_found");

  const settled = await ensureChatSurface(doc, { timeoutMs: 4000, intervalMs: 25 });
  assert.equal(settled.ok, true, JSON.stringify(settled));
  // The settled receipt carries the implicit proof kind (surface_proof_kind is
  // a receipt field, not an ensureChatSurface field).
  const receipt = verifyChatSurface(doc);
  assert.equal(receipt.surface_proof_kind, "implicit_chat_composer_aria");
});

// Live 2026-12-16 (run 20261216T111235Z_af3d6f): the open notice hides the
// composer, so the run failed with "toggle not found".
function chatPageBehindDialog(title) {
  const composer = new FakeElement("div", {
    contenteditable: "true",
    role: "textbox",
    "aria-label": "Ask ChatGPT",
    class: "ProseMirror"
  });
  const app = new FakeElement("div", { "aria-hidden": "true" }).append(composer);
  const start = new FakeElement("button", {}, "Start chatting");
  const close = new FakeElement("button", {}, "Close dialog");
  const dialog = new FakeElement("div", { role: "dialog", "data-state": "open" })
    .append(new FakeElement("h2", {}, title), start, close);
  close.onClick = () => {
    dialog.setAttribute("data-state", "closed");
    app.removeAttribute("aria-hidden");
  };
  return { doc: new FakeDocument(new FakeElement("body", {}).append(app, dialog)), close };
}

test("closes the one-time Chat and Work notice and proves the Chat surface", async () => {
  const { doc } = chatPageBehindDialog("Chat and Work, all in one place");

  const result = await ensureChatSurface(doc, { timeoutMs: 2500, intervalMs: 25 });

  assert.equal(result.ok, true, JSON.stringify(result));
});

test("names an unknown dialog that blocks the page and leaves it open", async () => {
  const { doc, close } = chatPageBehindDialog("Something new");

  const result = await ensureChatSurface(doc, { timeoutMs: 40, intervalMs: 5 });

  assert.equal(result.ok, false);
  assert.match(result.warning, /blocks the page: "Something new"/);
  assert.equal(close.clicked ?? false, false);
});

test("yz-c1l: Chat with ChatGPT composer still proves implicit Chat surface", () => {
  const composer = new FakeElement("div", {
    contenteditable: "true",
    role: "textbox",
    "aria-label": "Chat with ChatGPT",
    class: "ProseMirror"
  });
  const body = new FakeElement("body", {}, "Chat with ChatGPT").append(composer);
  const doc = new FakeDocument(body);

  const result = verifyChatSurface(doc);

  assert.equal(result.ok, true, JSON.stringify(result));
  assert.equal(result.surface_proof_kind, "implicit_chat_composer_aria");
});

// M5: look-alike labels must not be taken as the Chat/Work pair.
test("yz-c1l: Composer mode group with Chat history look-alike fails closed", () => {
  const body = new FakeElement("body", {}, "Ask ChatGPT");
  const group = new FakeElement("div", { role: "group", "aria-label": "Composer mode" });
  group.append(
    new FakeElement("button", { "aria-pressed": "true" }, "Chat history"),
    new FakeElement("button", { "aria-pressed": "false" }, "Work")
  );
  body.append(group);
  const doc = new FakeDocument(body);

  const result = verifyChatSurface(doc);

  assert.equal(result.ok, false);
  assert.equal(result.failure_reason, "chat_surface_control_not_found");
});

pickerTest("yz-c1l: split-view picker verifies Latest Pro end to end", async () => {
  const fixture = makeSplitViewPickerFixture();

  const result = await configureModelState(fixture.doc, {});

  assert.equal(result.status, "selected", JSON.stringify(result));
  assert.equal(result.model_used, "Latest Pro");
  assert.equal(result.family_status, "verified");
  assert.equal(result.effort_status, "verified");
  assert.ok(fixture.viewToggleClicks() >= 1, "family view reached via the view toggle");
});

pickerTest("yz-c1l: split-view picker moves a Medium effort slider to Pro after close+reopen to the effort view", async () => {
  const fixture = makeSplitViewPickerFixture({ sliderNow: 1 });

  const result = await configureModelState(fixture.doc, {});

  assert.equal(result.status, "selected", JSON.stringify(result));
  assert.equal(result.model_used, "Latest Pro");
  assert.ok(fixture.sliderKeys() >= 1, "slider received keyboard moves");
  assert.ok(fixture.openCount() >= 2, "picker closed and reopened into the effort view");
});

// Field runs 2026-10-09 (enterprise account, effort Medium): close + reopen
// stayed in the family view, so the slider was still inert and the run failed
// closed with effort_control_not_found before any upload.
pickerTest("split-view picker that reopens into the family view returns to the effort view through the checked family radio", async () => {
  const fixture = makeSplitViewPickerFixture({ sliderNow: 1, rememberView: true });

  const result = await configureModelState(fixture.doc, {});

  assert.equal(result.status, "selected", JSON.stringify(result));
  assert.equal(result.model_used, "Latest Pro");
  assert.equal(fixture.familyClicks(), 1, "clicked the checked Latest radio once");
  assert.ok(fixture.sliderKeys() >= 1, "slider received keyboard moves");
});

// Live 2026-10-17, a ChatGPT Enterprise workspace where Latest is GPT-5.6: the
// closed pill reads "5.6 Pro". The version names no other listed family, so
// the run must not fail closed with family_composer_pill_unverified.
pickerTest("split-view picker accepts a 5.6 Pro closed pill for Latest through the post-close re-read", async () => {
  const fixture = makeSplitViewPickerFixture({ pillGeneration: "5.6" });

  const result = await configureModelState(fixture.doc, { pickerTimeoutMs: 100, picker_settle_ms: 5, intervalMs: 25 });

  assert.equal(result.status, "selected", JSON.stringify(result));
  assert.equal(result.model_used, "Latest Pro");
  assert.equal(result.closed_pill_text, "5.6 Pro");
  assert.equal(result.closed_pill_family_status, "skipped");
  assert.equal(result.post_close_family_status, "verified");
  const proof = verifyChatgptModelSelectionBeforeSend(fixture.doc, result);
  assert.equal(proof.ok, true, JSON.stringify(proof));

  // The legacy picker exposes an unversioned Pro row. A different capsule
  // cannot reuse the family proof from the previously observed 5.6 Pro.
  fixture.pill.innerText = fixture.pill.textContent = "7 Pro";
  const drift = verifyChatgptModelSelectionBeforeSend(fixture.doc, result);
  assert.equal(drift.ok, false);
  assert.equal(drift.failure_reason, "family_composer_pill_unverified");
});

// The reader returns a deprecated row with its note glued on (fixture
// 2026-10-09-enterprise-family-view-medium.html); a pill naming that family
// still fails closed.
pickerTest("split-view picker rejects a 5.5 Pro closed pill that names a listed family with a row note", async () => {
  const fixture = makeSplitViewPickerFixture({
    pillGeneration: "5.5",
    families: ["Latest", "GPT-5.6 Sol", "GPT-5.5Leaving on October 14"]
  });

  const result = await configureModelState(fixture.doc, { pickerTimeoutMs: 100, picker_settle_ms: 5, intervalMs: 25 });

  assert.equal(result.status, "unavailable", JSON.stringify(result));
  assert.equal(result.failure_reason, "family_composer_pill_unverified");
});

// Live 2026-12-07, ChatGPT Enterprise (fixture
// 2026-12-07-enterprise-latest-5-6-pro-family-view.html): Latest is checked but
// resolves to 5.6 Pro while GPT-6 rows are also listed. The driver must not
// change the automatic family; Pro effort resolves to a supported model.
const ENTERPRISE_DEC_FAMILIES = ["Latest", "GPT-6.2", "GPT-6", "GPT-5.6Leaving on December 23"];
const LATEST_RESOLVES_5_6_PRO = { Latest: { generation: "5.6", slug: "gpt-5-6-pro" } };
const FAST_PICKER = { pickerTimeoutMs: 100, picker_settle_ms: 5, intervalMs: 25 };

// Enterprise trigger activation can report open on pointerdown while the
// menu still mounts on the trailing click.
pickerTest("split-view picker completes the click when pointerdown only opens the trigger", async () => {
  const fixture = makeSplitViewPickerFixture({ mountOnClick: true });

  const result = await configureModelState(fixture.doc, FAST_PICKER);

  assert.equal(result.status, "selected", JSON.stringify(result));
  assert.equal(result.model_used, "Latest Pro");
  assert.equal(fixture.openCount(), 2, "initial selection and post-close re-read");
});

pickerTest("split-view Instant waits for the interactive view and moves its power slider to Pro", async () => {
  const fixture = makeSplitViewPickerFixture({
    sliderNow: 0,
    splitViewPower: true,
    viewToggleReadyMs: 750
  });

  const result = await configureModelState(fixture.doc, {
    pickerTimeoutMs: 1500,
    picker_settle_ms: 5,
    intervalMs: 25
  });

  assert.equal(result.status, "selected", JSON.stringify(result));
  assert.equal(result.model_used, "Latest Pro");
  assert.equal(result.family_label, "Latest");
  assert.equal(result.effort_move_method, "keyboard_end");
  assert.ok(fixture.sliderKeys() >= 1);
  assert.equal(verifyChatgptModelSelectionBeforeSend(fixture.doc, result).ok, true);
});

pickerTest("split-view picker keeps the automatic family when Latest resolves to 5.6 Pro", async () => {
  const fixture = makeSplitViewPickerFixture({
    families: ENTERPRISE_DEC_FAMILIES,
    sliderNow: 1,
    pillByFamily: { ...LATEST_RESOLVES_5_6_PRO, "GPT-6": { generation: "6", slug: "gpt-6-pro" } }
  });

  const result = await configureModelState(fixture.doc, FAST_PICKER);

  assert.equal(result.status, "selected", JSON.stringify(result));
  assert.equal(result.model_used, "Latest Pro");
  assert.equal(result.family_label, "Latest");
  assert.equal(result.closed_pill_text, "5.6 Pro");
  assert.equal(result.post_close_family_status, "verified");
  assert.equal(verifyChatgptModelSelectionBeforeSend(fixture.doc, result).ok, true);
});

// Live 2026-12-11, personal account (fixture
// 2026-12-11-personal-latest-6-pro-deeper-power-row.html): the picker was
// already at Latest Pro, but the "Pro, 5 of 5." status moved one wrapper out of
// the reader's reach and the run failed with effort_slider_move_failed.
pickerTest("split-view picker reads Pro from the status node the Power row is described by", async () => {
  const fixture = makeSplitViewPickerFixture({
    families: ENTERPRISE_DEC_FAMILIES,
    splitViewPower: true,
    describedByPowerRow: true,
    pillByFamily: { Latest: { generation: "6", slug: "gpt-6-pro" } }
  });

  const result = await configureModelState(fixture.doc, FAST_PICKER);

  assert.equal(result.status, "selected", JSON.stringify(result));
  assert.equal(result.model_used, "Latest Pro");
  assert.equal(result.closed_pill_text, "6 Pro");
  assert.equal(fixture.sliderKeys(), 0, "the slider is already at Pro");
  assert.equal(verifyChatgptModelSelectionBeforeSend(fixture.doc, result).ok, true);
});

pickerTest("split-view picker falls back to Latest's 5.6 Pro when no GPT-6 row is listed", async () => {
  const fixture = makeSplitViewPickerFixture({
    families: ["Latest", "GPT-6.2", "GPT-5.6Leaving on December 23"],
    sliderNow: 1,
    pillByFamily: LATEST_RESOLVES_5_6_PRO
  });

  const result = await configureModelState(fixture.doc, FAST_PICKER);

  assert.equal(result.status, "selected", JSON.stringify(result));
  assert.equal(result.family_label, "Latest");
  assert.equal(result.post_close_family_status, "verified");
  assert.match(result.warning, /resolves to gpt-5-6-pro/);
  assert.equal(verifyChatgptModelSelectionBeforeSend(fixture.doc, result).ok, true);

  // Without the plain Pro slug of the same version the pill still contradicts Latest.
  for (const slug of ["", "gpt-5-6-sol-pro", "gpt-6-2-pro"]) {
    const other = makeSplitViewPickerFixture({
      families: ["Latest", "GPT-6.2", "GPT-5.6Leaving on December 23"],
      pillByFamily: { Latest: { generation: "5.6", slug } }
    });
    const refused = await configureModelState(other.doc, FAST_PICKER);
    assert.equal(refused.failure_reason, "family_composer_pill_unverified", slug);
  }
});

pickerTest("yz-c1l: split-view picker with Sol checked clicks Latest in the family view", async () => {
  const fixture = makeSplitViewPickerFixture({ family: "GPT-5.6 Sol" });

  const result = await configureModelState(fixture.doc, {});

  assert.equal(result.status, "selected", JSON.stringify(result));
  assert.equal(result.model_used, "Latest Pro");
  assert.equal(fixture.familyClicks(), 1);
});

pickerTest("yz-c1l: split-view picker with a Sol-only family fails closed", async () => {
  const fixture = makeSplitViewPickerFixture({ family: "GPT-5.6 Sol", families: ["GPT-5.6 Sol"] });

  const result = await configureModelState(fixture.doc, {});

  assert.equal(result.status, "unavailable");
  assert.equal(result.failure_reason, "model_family_not_found");
  assert.match(result.warning, /refusing to fall back to Sol/);
});

test("yz-c1l: findModelButton anchors the labeled trigger without __composer-pill", () => {
  const fixture = makeSplitViewPickerFixture();

  assert.equal(findModelButton(fixture.doc), fixture.pill);
});

// September 2026 "Thinking effort" list picker: one menu holding inline family
// radios (GPT-5.6 Sol / GPT-5.5), explicit effort radios (Medium / High /
// Extra High / Pro), and a single-position "Instant, 1 of 1." speed slider
// that must never be read as the effort control. The pill starts as
// "Thinking effort" and carries aria-controls wiring.
function makeThinkingEffortListFixture({
  families = ["Latest", "GPT-5.6 Sol", "GPT-5.5"],
  family = "Latest",
  efforts = ["Medium", "High", "Extra High", "Pro"],
  effort = "High",
  opacity = "1",
  effortsDisabled = false,
  disabledReason = null,
  emptyMenuOpens = 0
} = {}) {
  const composer = new FakeElement("textarea", { placeholder: "Ask anything" });
  const form = new FakeElement("form", { "data-testid": "composer", class: "group/composer w-full relative z-1" }, "").append(composer);
  const body = new FakeElement("body", {}, "Ask anything").append(form);
  appendChatSurfaceToggle(body);
  let menu = null;
  let currentFamily = family;
  let currentEffort = effort;
  const closeMenu = () => {
    if (!menu) return;
    body.children = body.children.filter((child) => child !== menu);
    menu.parentElement = null;
    menu = null;
    pill.setAttribute("aria-expanded", "false");
    pill.setAttribute("data-state", "closed");
    pill.innerText = currentEffort;
    pill.textContent = currentEffort;
  };
  let openCount = 0;
  const openMenu = () => {
    if (menu?.getAttribute("data-state") === "open") return;
    openCount += 1;
    menu = new FakeElement("div", {
      id: "thinking-effort-list-menu",
      role: "menu",
      "data-state": "open",
      style: `opacity:${opacity}`
    });
    // A menu opened mid-hydration mounts with no items at all.
    if (openCount <= emptyMenuOpens) {
      body.append(menu);
      pill.setAttribute("aria-expanded", "true");
      pill.setAttribute("data-state", "open");
      return;
    }
    menu.append(new FakeElement("div", {}, "5.6 Sol"));
    const instantSlider = new FakeElement("span", {
      role: "slider",
      "aria-hidden": "true",
      "aria-valuemin": "0",
      "aria-valuemax": "0",
      "aria-valuenow": "0"
    });
    menu.append(new FakeElement("div", {}).append(
      instantSlider,
      new FakeElement("span", {}, "Instant, 1 of 1."),
      new FakeElement("span", {}, "Use Left and Right arrow keys to adjust power.")
    ));
    const radios = [];
    for (const label of families) {
      radios.push(new FakeElement("div", {
        role: "menuitemradio",
        "aria-checked": String(label === currentFamily),
        onClick: () => {
          currentFamily = label;
          for (const radio of radios) {
            if (families.includes(radio.innerText)) {
              radio.setAttribute("aria-checked", String(radio.innerText === label));
            }
          }
        }
      }, label));
    }
    // Live effort tier rows carry their label only through aria-label.
    for (const label of efforts) {
      radios.push(new FakeElement("div", {
        role: "menuitemradio",
        "aria-checked": String(label === currentEffort),
        "aria-label": label,
        ...(effortsDisabled
          ? {
              "aria-disabled": "true",
              "data-disabled": "",
              ...(disabledReason ? { "aria-describedby": "effort-limit-tip" } : {})
            }
          : {}),
        onClick: () => {
          if (effortsDisabled) return;
          currentEffort = label;
          for (const radio of radios) {
            const radioLabel = radio.getAttribute("aria-label");
            if (radioLabel && efforts.includes(radioLabel)) {
              radio.setAttribute("aria-checked", String(radioLabel === label));
            }
          }
        }
      }));
    }
    // Live DOM wraps the family + tier radios in the advanced-view container.
    const advancedView = new FakeElement("div", {
      "data-testid": "composer-model-picker-slider-advanced-view"
    });
    for (const radio of radios) advancedView.append(radio);
    menu.append(advancedView);
    body.append(menu);
    pill.setAttribute("aria-expanded", "true");
    pill.setAttribute("data-state", "open");
  };
  const pill = new FakeElement("button", {
    class: "__composer-pill __composer-pill--neutral",
    "aria-haspopup": "menu",
    "aria-expanded": "false",
    "data-state": "closed",
    "aria-controls": "thinking-effort-list-menu",
    onPointerDown: openMenu,
    onKeyDown: (event) => {
      if (event.key === "Escape") closeMenu();
    }
  }, "Thinking effort");
  form.append(pill);
  if (disabledReason) {
    body.append(new FakeElement("div", { id: "effort-limit-tip" }, disabledReason));
  }
  composer.onPointerDown = closeMenu;
  const doc = new FakeDocument(body);
  return { doc, pill, openMenu, closeMenu };
}

function makeOpacityZeroLeftoverFixture() {
  const fixture = makeTwoPillComposerFixture();
  const closeLeftover = () => {
    if (menu) {
      menu.parentElement?.children && (menu.parentElement.children = menu.parentElement.children.filter((child) => child !== menu));
      menu.parentElement = null;
      menu = null;
    }
    fixture.thinkingPill.setAttribute("aria-expanded", "false");
    fixture.thinkingPill.setAttribute("data-state", "closed");
  };
  let menu = new FakeElement("div", {
    id: "leftover-family-menu",
    role: "menu",
    "data-state": "open",
    style: "opacity:0"
  });
  for (const label of ["Pro", "GPT-5.6 Sol", "GPT-5.5"]) {
    menu.append(new FakeElement("div", {
      role: "menuitemradio",
      "aria-checked": String(label === "GPT-5.6 Sol")
    }, label));
  }
  fixture.thinkingPill.setAttribute("aria-expanded", "true");
  fixture.thinkingPill.setAttribute("data-state", "open");
  fixture.thinkingPill.setAttribute("aria-controls", "leftover-family-menu");
  fixture.thinkingPill.onKeyDown = (event) => {
    if (event.key === "Escape") closeLeftover();
  };
  fixture.doc.body.append(menu);
  return {
    ...fixture,
    leftoverOpen: () => Boolean(menu) && menu.getAttribute("data-state") === "open",
    closeLeftover
  };
}

function makeLatestSliderFixture({
  keyboardMode = "none",
  pointerMoves = false,
  includeEffortSlider = true,
  sliderDisappearsOnEnd = false,
  valueTextSuffix = "",
  animatedReveal = false,
  backgroundFrozen = false,
  disconnectedTrigger = false,
  maxLabelOverride = null,
  levels = ["Instant", "Medium", "High", "Heavy", "Pro"],
  initialValue = 3,
  includeSpeedRows = false,
  transcriptEffortDecoy = null,
  familyLabel = "Latest",
  familyGhostLabels = [],
  familyValueAttributes = {},
  familyMenuChecked = null,
  pillFamilyLabel = "6",
  pillEffortLabel = null,
  closedAncestor = false
} = {}) {
  let currentFamily = familyLabel;
  let currentValue = initialValue;
  let panel = null;
  let panelMount = null;
  let effortSlider = null;
  let effortLabel = null;
  let pointerAttemptCount = 0;
  let revealGeneration = 0;
  let familyClickCount = 0;
  let familyMenu = null;
  let familyValueNode = null;
  const keyAttemptLog = [];
  const pillTextForEffort = (label) => {
    const effort = pillEffortLabel == null ? label : pillEffortLabel;
    if (!pillFamilyLabel) return effort;
    if (!effort) return pillFamilyLabel;
    return `${pillFamilyLabel}\n${effort}`;
  };
  const composer = new FakeElement("textarea", { placeholder: "Ask anything" });
  const form = new FakeElement("form", { "data-testid": "composer" }, "").append(composer);
  const body = new FakeElement("body", {}, "Ask anything").append(form);
  appendChatSurfaceToggle(body);
  if (transcriptEffortDecoy) {
    body.append(new FakeElement("div", { "data-message-author-role": "user" }, transcriptEffortDecoy));
  }

  const closePanel = () => {
    revealGeneration += 1;
    if (!panel) return;
    const mountedPanel = panelMount ?? panel;
    body.children = body.children.filter((child) => child !== mountedPanel);
    mountedPanel.parentElement = null;
    panelMount = null;
    panel = null;
    if (familyMenu) {
      body.children = body.children.filter((child) => child !== familyMenu);
      familyMenu = null;
    }
    pill?.setAttribute("aria-expanded", "false");
    pill?.setAttribute("data-state", "closed");
  };
  const updateValue = (value) => {
    currentValue = Math.max(1, Math.min(5, value));
    const label = currentValue === 5 && maxLabelOverride ? maxLabelOverride : levels[currentValue - 1];
    effortSlider?.setAttribute("aria-valuenow", backgroundFrozen ? currentValue - 1 : currentValue);
    if (!backgroundFrozen) effortSlider?.setAttribute("aria-valuetext", `${label}, ${currentValue} of 5${valueTextSuffix}`);
    if (effortLabel) {
      effortLabel.innerText = `${label}, ${currentValue} of 5${valueTextSuffix}`;
      effortLabel.textContent = effortLabel.innerText;
    }
    pill.innerText = pillTextForEffort(label);
    pill.textContent = pill.innerText;
  };
  const makeEffortSlider = () => new FakeElement("div", {
    role: "slider",
    ...(backgroundFrozen ? { "aria-hidden": "true" } : {}),
    "aria-label": "Effort",
    "aria-valuemin": backgroundFrozen ? "0" : "1",
    "aria-valuemax": backgroundFrozen ? "4" : "5",
    "aria-valuenow": String(backgroundFrozen ? currentValue - 1 : currentValue),
    ...(!backgroundFrozen ? { "aria-valuetext": `${levels[currentValue - 1]}, ${currentValue} of 5${valueTextSuffix}` } : {}),
    onKeyDown: (event) => {
      keyAttemptLog.push(event.key);
      if (sliderDisappearsOnEnd && event.key === "End") {
        panel.children = panel.children.filter((child) => child !== effortSlider);
        effortSlider.parentElement = null;
        effortSlider = null;
        return;
      }
      if (keyboardMode === "end" && event.key === "End") updateValue(5);
      if (keyboardMode === "arrows" && event.key === "ArrowRight") updateValue(currentValue + 1);
      if (event.key === "ArrowLeft") updateValue(currentValue - 1);
    },
    onPointerDown: () => {
      pointerAttemptCount += 1;
      if (pointerMoves) updateValue(5);
    }
  });
  const openPanel = () => {
    closePanel();
    panel = new FakeElement(
      "div",
      { id: "advanced-picker", role: "dialog", ...(backgroundFrozen ? { "data-state": "open" } : {}), ...(animatedReveal ? { style: "opacity:0; pointer-events:none" } : {}) },
      `Advanced Faster Smarter Model ${currentFamily} Effort High 3 of 5`
    );
    const masterSlider = new FakeElement("div", {
      role: "slider",
      "aria-label": "Faster or smarter",
      "aria-valuemin": "1",
      "aria-valuemax": "5",
      "aria-valuenow": "3",
      "aria-valuetext": "High, 3 of 5"
    });
    const openFamilyMenu = () => {
      family.setAttribute("aria-expanded", "true");
      family.setAttribute("data-state", "open");
      familyMenu = new FakeElement("div", {
        id: "family-picker",
        role: "menu",
        "data-state": "open",
        style: backgroundFrozen ? "opacity:0" : ""
      });
      const oldFamily = new FakeElement("div", {
        role: "menuitemradio",
        "aria-checked": familyMenuChecked === null ? String(currentFamily === "GPT-5.5") : "false"
      }, "GPT-5.5");
      const latestFamily = new FakeElement("div", {
        role: "menuitemradio",
        "aria-checked": String(familyMenuChecked === null ? currentFamily === "Latest" : familyMenuChecked),
        ...(familyMenuChecked === false ? { "data-state": "checked" } : {}),
        onClick: () => {
          currentFamily = "Latest";
          familyClickCount += 1;
          oldFamily.setAttribute("aria-checked", "false");
          solFamily.setAttribute("aria-checked", "false");
          latestFamily.setAttribute("aria-checked", "true");
          if (familyValueNode) {
            familyValueNode.innerText = "Latest";
            familyValueNode.textContent = "Latest";
          }
          family.innerText = "Model\nLatest";
          family.textContent = family.innerText;
          family.setAttribute("aria-expanded", "false");
          family.setAttribute("data-state", "closed");
          body.children = body.children.filter((child) => child !== familyMenu);
          familyMenu = null;
        }
      }, "Latest");
      // Sol stays mounted (unchecked) so "never select Sol" is structural: the
      // driver must pick the Latest radio, never this one.
      const solFamily = new FakeElement("div", {
        role: "menuitemradio",
        "aria-checked": "false",
        onClick: () => {
          currentFamily = "GPT-5.6 Sol";
          familyClickCount += 1;
          oldFamily.setAttribute("aria-checked", "false");
          latestFamily.setAttribute("aria-checked", "false");
          solFamily.setAttribute("aria-checked", "true");
          if (familyValueNode) {
            familyValueNode.innerText = "GPT-5.6 Sol";
            familyValueNode.textContent = "GPT-5.6 Sol";
          }
          family.innerText = "Model\nGPT-5.6 Sol";
          family.textContent = family.innerText;
          family.setAttribute("aria-expanded", "false");
          family.setAttribute("data-state", "closed");
          body.children = body.children.filter((child) => child !== familyMenu);
          familyMenu = null;
        }
      }, "GPT-5.6 Sol");
      familyMenu.append(latestFamily, solFamily, oldFamily);
      body.append(familyMenu);
    };
    const family = backgroundFrozen
      ? new FakeElement("div", { role: "menuitem", tabindex: "0", "aria-haspopup": "menu", "aria-expanded": "false", "aria-controls": "family-picker", "data-state": "closed", onPointerDown: openFamilyMenu, onKeyDown: (event) => {
        if (event.key !== "Escape") return;
        family.setAttribute("aria-expanded", "false");
        family.setAttribute("data-state", "closed");
        if (familyMenu) {
          body.children = body.children.filter((child) => child !== familyMenu);
          familyMenu.parentElement = null;
          familyMenu = null;
        }
      } }, `Model\n${currentFamily}`)
        .append(
          new FakeElement("div", {}, "Model"),
          ...familyGhostLabels.map((label) => new FakeElement("div", {}, label)),
          (familyValueNode = new FakeElement("div", familyValueAttributes, currentFamily))
        )
      : new FakeElement("button", {
        "aria-haspopup": "menu",
        onPointerDown: openFamilyMenu,
        onKeyDown: (event) => {
          if (event.key === "Escape") {
            body.children = body.children.filter((child) => child !== familyMenu);
            familyMenu = null;
          }
        }
      }, currentFamily);
    if (backgroundFrozen) {
      const group = new FakeElement("div", { role: "group", "data-testid": "composer-intelligence-picker-content" });
      const simple = new FakeElement("div", { "data-testid": "composer-model-picker-slider-simple-view" });
      const advanced = new FakeElement("div", { "data-testid": "composer-model-picker-slider-advanced-view" });
      if (includeEffortSlider) {
        effortSlider = makeEffortSlider();
        effortLabel = new FakeElement("span", {}, `${levels[currentValue - 1]}, ${currentValue} of 5${valueTextSuffix}`);
        const sliderControl = new FakeElement("div", { class: "d1BZWq_SliderControl" })
          .append(new FakeElement("div", { class: "_9wXMRW_Container" })
            .append(new FakeElement("span", { class: "_9wXMRW_Root" })
              .append(new FakeElement("span").append(effortSlider))));
        simple.append(sliderControl, effortLabel);
      }
      advanced.append(new FakeElement("div", { role: "menuitem", tabindex: "0", "aria-expanded": "false" }, "Advanced"), family);
      if (includeSpeedRows) {
        const speedRow = new FakeElement("div", { role: "menuitem" }, "Speed Standard")
          .append(new FakeElement("span", {}, "Speed"), new FakeElement("span", {}, "Standard"));
        const tooltip = new FakeElement("div", { id: "pro-speed-tooltip", role: "tooltip" }, "Consumes usage limits faster");
        let speedMenu = null;
        const checkbox = new FakeElement("div", {
          role: "menuitemcheckbox",
          "aria-checked": "false",
          "aria-describedby": "pro-speed-tooltip",
          onKeyDown: (event) => {
            if (event.key !== " ") return;
            const enabled = checkbox.getAttribute("aria-checked") !== "true";
            checkbox.setAttribute("aria-checked", String(enabled));
            if (enabled) {
              speedMenu = new FakeElement("div", { role: "menu" })
                .append(
                  new FakeElement("div", { role: "menuitemradio", "aria-checked": "true" }, "Standard"),
                  new FakeElement("div", { role: "menuitemradio", "aria-checked": "false" }, "Extended")
                );
              speedRow.append(speedMenu);
            } else if (speedMenu) {
              speedRow.children = speedRow.children.filter((child) => child !== speedMenu);
              speedMenu.parentElement = null;
              speedMenu = null;
            }
          }
        }, "Faster Smarter").append(new FakeElement("span", {}, "Faster"), new FakeElement("span", {}, "Smarter"));
        advanced.append(speedRow, checkbox, tooltip);
      }
      group.append(simple, advanced);
      panel.append(group);
    } else {
      panel.append(masterSlider, family);
      if (includeEffortSlider) {
        effortSlider = makeEffortSlider();
        panel.append(effortSlider);
      } else {
        effortSlider = null;
      }
    }
    if (closedAncestor) {
      panelMount = new FakeElement("div", { "data-state": "closed" }).append(panel);
      body.append(panelMount);
    } else {
      body.append(panel);
    }
    pill.setAttribute("aria-expanded", "true");
    pill.setAttribute("data-state", "open");
    if (animatedReveal && !backgroundFrozen) {
      const generation = revealGeneration;
      const openingPanel = panel;
      setTimeout(() => {
        if (generation === revealGeneration && panel === openingPanel) {
          openingPanel.setAttribute("style", "opacity:1; pointer-events:auto");
        }
      }, 900);
    }
  };
  const togglePanel = () => {
    if (panel) closePanel();
    else openPanel();
  };
  const pill = new FakeElement("button", {
    class: "__composer-pill __composer-pill--neutral",
    "aria-haspopup": "menu",
    "aria-expanded": "false",
    "data-state": "closed",
    ...(disconnectedTrigger ? {} : { "aria-controls": "advanced-picker" }),
    onPointerDown: animatedReveal ? togglePanel : openPanel,
    onClick: animatedReveal ? togglePanel : undefined,
    onKeyDown: (event) => {
      if (event.key === "Escape") closePanel();
      if (animatedReveal && (event.key === "Enter" || event.key === " ")) togglePanel();
    }
  }, pillTextForEffort(levels[currentValue - 1]));
  form.append(pill);
  const doc = new FakeDocument(body);

  return {
    doc,
    pill,
    keyAttempts: () => [...keyAttemptLog],
    pointerAttempts: () => pointerAttemptCount,
    pickerOpen: () => Boolean(panel),
    panel: () => panel,
    familyClicks: () => familyClickCount,
    familyMenuOpen: () => Boolean(familyMenu)
  };
}

function makePersonalPickerFixture({
  effort = "Pro",
  backgroundFrozen = true,
  wrappedRadix = false,
  startsOpen = false,
  retainMountedWrapper = false,
  effortOptions = null,
  genericProSummary = false,
  pillFamilyLabel = "6",
  pillEffortLabel = null,
  familyMenuChecked = true,
  closedAncestor = false
} = {}) {
  let panel = null;
  let panelMount = null;
  let menuNode = null;
  let currentValue = 2;
  let currentEffort = effort;
  const currentEffortSummary = () => genericProSummary && currentEffort === "6 Pro" ? "Pro" : currentEffort;
  let effortClicks = 0;
  let effortMenu = null;
  let familyMenu = null;
  let familyValueNode = null;
  const keyAttempts = [];
  const composer = new FakeElement("div", {
    id: "prompt-textarea",
    contenteditable: "true",
    role: "textbox",
    "aria-label": "Chat with ChatGPT",
    class: "ProseMirror"
  });
  const form = new FakeElement("form", { class: "group/composer" }, "").append(composer);
  const body = new FakeElement("body", {}, "").append(form);
  appendChatSurfaceToggle(body);
  const pickerText = () => [
    "Light, 2 of 5.",
    "Use Left and Right arrow keys to adjust power.",
    "Reset to default",
    "Faster",
    "Smarter",
    "Consumes usage limits faster",
    "Model",
    "Latest",
    "Effort",
    currentEffortSummary(),
    "Speed",
    "Standard"
  ].join("\n");
  const frozenStyle = backgroundFrozen ? "opacity:0; pointer-events:auto" : "";
  const pillTextForEffort = (label) => {
    const effort = pillEffortLabel == null ? label : pillEffortLabel;
    if (!pillFamilyLabel) return effort;
    if (!effort) return pillFamilyLabel;
    return `${pillFamilyLabel}\n${effort}`;
  };
  const closeEffortMenu = () => {
    if (!effortMenu) return;
    body.children = body.children.filter((child) => child !== effortMenu);
    effortMenu.parentElement = null;
    effortMenu = null;
  };
  const closeFamilyMenu = () => {
    if (!familyMenu) return;
    body.children = body.children.filter((child) => child !== familyMenu);
    familyMenu.parentElement = null;
    familyMenu = null;
  };
  const detachPanel = () => {
    closeEffortMenu();
    closeFamilyMenu();
    if (!panel) return;
    const mountedPanel = panelMount ?? panel;
    body.children = body.children.filter((child) => child !== mountedPanel);
    mountedPanel.parentElement = null;
    panelMount = null;
    panel = null;
    menuNode = null;
  };
  const closePanel = () => {
    closeEffortMenu();
    if (panel && retainMountedWrapper) {
      menuNode?.setAttribute("data-state", "closed");
      panel.setAttribute("style", "opacity:1; pointer-events:auto");
    } else {
      detachPanel();
    }
    pill.setAttribute("aria-expanded", "false");
    pill.setAttribute("data-state", "closed");
  };
  let slider = null;
  let effortRow = null;
  const openEffortMenu = () => {
    closeEffortMenu();
    if (!effortOptions) return;
    effortMenu = new FakeElement("div", { id: "effort-picker", role: "menu", "data-state": "open" });
    for (const label of effortOptions) {
      effortMenu.append(new FakeElement("div", {
        role: "menuitemradio",
        "aria-checked": label === currentEffort ? "true" : "false",
        onPointerDown: () => {
          currentEffort = label;
          effortRow.innerText = `Effort ${currentEffortSummary()}`;
          effortRow.textContent = effortRow.innerText;
          pill.innerText = pillTextForEffort(label);
          pill.textContent = pill.innerText;
          closeEffortMenu();
        }
      }, label));
    }
    body.append(effortMenu);
  };
  const openPanel = () => {
    detachPanel();
    slider = new FakeElement("span", {
      role: "slider",
      "aria-hidden": "true",
      style: "pointer-events:none",
      "aria-valuemin": "1",
      "aria-valuemax": "5",
      "aria-valuenow": String(currentValue),
      "aria-valuetext": `Light, ${currentValue} of 5.`,
      onKeyDown: (event) => {
        keyAttempts.push(event.key);
      }
    });
    const openFamilyMenu = () => {
      closeFamilyMenu();
      const oldFamily = new FakeElement("div", {
        role: "menuitemradio",
        "aria-checked": "false"
      }, "GPT-5.5");
      const latestFamily = new FakeElement("div", {
        role: "menuitemradio",
        "aria-checked": String(familyMenuChecked),
        onClick: () => {
          oldFamily.setAttribute("aria-checked", "false");
          solFamily.setAttribute("aria-checked", "false");
          latestFamily.setAttribute("aria-checked", "true");
          familyValueNode.innerText = "Latest";
          familyValueNode.textContent = "Latest";
          family.setAttribute("aria-expanded", "false");
          family.setAttribute("data-state", "closed");
          closeFamilyMenu();
        }
      }, "Latest");
      // Sol stays mounted (unchecked, never clicked by the driver).
      const solFamily = new FakeElement("div", {
        role: "menuitemradio",
        "aria-checked": "false"
      }, "GPT-5.6 Sol");
      familyMenu = new FakeElement("div", {
        id: "personal-family-picker",
        role: "menu",
        "data-state": "open"
      }).append(latestFamily, solFamily, oldFamily);
      body.append(familyMenu);
      family.setAttribute("aria-expanded", "true");
      family.setAttribute("data-state", "open");
    };
    const family = new FakeElement("div", {
      role: "menuitem",
      "aria-haspopup": "menu",
      "aria-expanded": "false",
      "data-state": "closed",
      onPointerDown: openFamilyMenu,
      onKeyDown: (event) => {
        if (event.key === "Escape") {
          closeFamilyMenu();
          family.setAttribute("aria-expanded", "false");
          family.setAttribute("data-state", "closed");
        }
      }
    }, "Model Latest").append(
      new FakeElement("span", {}, "Model"),
      (familyValueNode = new FakeElement("span", { "data-state": "checked" }, "Latest"))
    );
    effortRow = new FakeElement("div", {
      role: "menuitem",
      ...(effortOptions ? { "aria-haspopup": "menu" } : {}),
      onPointerDown: () => {
        effortClicks += 1;
        openEffortMenu();
      }
    }, `Effort ${currentEffortSummary()}`);
    const speedRow = new FakeElement("div", { role: "menuitem" }, "Speed Standard");
    menuNode = new FakeElement("div", {
      role: "menu",
      "data-state": "open",
      style: frozenStyle
    }, pickerText());
    menuNode.append(slider, family, effortRow, speedRow);
    if (wrappedRadix) {
      panel = new FakeElement("div", {
        id: "personal-picker",
        class: "z-50 popover",
        style: frozenStyle
      }, pickerText());
      panel.append(menuNode);
    } else {
      menuNode.setAttribute("id", "personal-picker");
      panel = menuNode;
    }
    if (closedAncestor) {
      panelMount = new FakeElement("div", { "data-state": "closed" }).append(panel);
      body.append(panelMount);
    } else {
      body.append(panel);
    }
    pill.setAttribute("aria-expanded", "true");
    pill.setAttribute("data-state", "open");
  };
  const pill = new FakeElement("button", {
    class: "__composer-pill __composer-pill--neutral",
    "aria-haspopup": "menu",
    "aria-controls": "personal-picker",
    "aria-expanded": "false",
    "data-state": "closed",
    onPointerDown: openPanel,
    onKeyDown: (event) => {
      if (event.key === "Escape") closePanel();
    }
  }, pillTextForEffort(currentEffort));
  form.append(pill);
  const doc = new FakeDocument(body);
  if (startsOpen) openPanel();
  return {
    doc,
    pill,
    keyAttempts: () => [...keyAttempts],
    sliderValue: () => currentValue,
    effortClicks: () => effortClicks,
    pickerOpen: () => menuNode?.getAttribute("data-state") === "open"
      || panel?.getAttribute("data-state") === "open",
    wrapperMounted: () => Boolean(panel),
    nestedMenuState: () => menuNode?.getAttribute("data-state") ?? null
  };
}

function flatten(root) {
  return [root, ...root.children.flatMap(flatten)];
}

function setOwner(element, doc) {
  element.ownerDocument = doc;
  for (const child of element.children) {
    setOwner(child, doc);
  }
}

function matchesSelector(element, selector) {
  return selector
    .split(",")
    .some((part) => matchesSimpleSelector(element, part.trim()));
}

function matchesSimpleSelector(element, selector) {
  if (!selector) return false;
  const tag = element.tagName.toLowerCase();
  const attr = (name) => element.attrs[name];
  const text = String(element.innerText ?? element.textContent ?? "");

  if (selector === "*") return true;
  const exactAttribute = selector.match(/^\[([a-zA-Z0-9_-]+)(?:="([^"]*)")?\]$/);
  if (exactAttribute) {
    const value = attr(exactAttribute[1]);
    return exactAttribute[2] === undefined ? value != null : value === exactAttribute[2];
  }

  if (selector === '[class~="group/footnote"]') {
    return String(attr("class") ?? "").split(/\s+/).includes("group/footnote");
  }
  if (selector === "h4.sr-only") {
    return tag === "h4" && String(attr("class") ?? "").includes("sr-only");
  }
  if (selector === "pre button") return tag === "button" && Boolean(element.closest("pre"));
  if (selector === 'button[data-testid*="copy"]') {
    return tag === "button" && String(attr("data-testid") ?? "").includes("copy");
  }
  if (selector === 'button[aria-label^="Copy" i]') {
    return tag === "button" && /^copy/i.test(String(attr("aria-label") ?? ""));
  }
  if (selector.startsWith("button:has(")) {
    const inner = selector.slice("button:has(".length, -1);
    return tag === "button" && element.querySelectorAll(inner).length > 0;
  }
  if (selector === '[data-message-author-role="assistant"] [class*="markdown"]') {
    return String(attr("class") ?? "").includes("markdown")
      && Boolean(element.closest('[data-message-author-role="assistant"]'));
  }
  if (selector === 'article:not([data-message-author-role="user"]) [class*="markdown"]') {
    const article = element.closest("article");
    return String(attr("class") ?? "").includes("markdown")
      && article
      && article.getAttribute("data-message-author-role") !== "user";
  }
  if (selector === '[data-testid*="conversation-turn"] [class*="markdown"]') {
    return String(attr("class") ?? "").includes("markdown")
      && Boolean(element.closest('[data-testid*="conversation-turn"]'));
  }
  if (selector === '[class*="agent-turn"] [class*="markdown"]') {
    return String(attr("class") ?? "").includes("markdown")
      && Boolean(element.closest('[class*="agent-turn"]'));
  }
  if (selector === "form") return tag === "form";
  if (selector === "main") return tag === "main";
  if (selector === "#prompt-textarea") return attr("id") === "prompt-textarea";
  if (selector === "button") return tag === "button";
  if (selector === "div") return tag === "div";
  if (selector === "span") return tag === "span";
  if (selector === "header") return tag === "header";
  if (selector === "h2") return tag === "h2";
  if (selector === "nav") return tag === "nav";
  if (selector === "article") return tag === "article";
  if (selector === "pre") return tag === "pre";
  if (selector === "code") return tag === "code";
  if (selector.startsWith("textarea")) return tag === "textarea";
  if (selector.includes('[role="textbox"]')) {
    return attr("role") === "textbox";
  }
  if (selector === 'input[type="file"]') return tag === "input" && attr("type") === "file";
  if (selector.startsWith('input[type="file"][accept*=')) {
    return tag === "input" && attr("type") === "file" && String(attr("accept") ?? "").includes("text");
  }
  if (selector.includes('[data-testid*="composer"]')) {
    return String(attr("data-testid") ?? "").includes("composer");
  }
  if (selector.includes('[data-testid*="attach"]')) {
    return tag === "button" && String(attr("data-testid") ?? "").includes("attach");
  }
  if (selector.includes('[data-testid*="upload"][data-state*="loading"]')) {
    return String(attr("data-testid") ?? "").includes("upload")
      && String(attr("data-state") ?? "").includes("loading");
  }
  if (selector.includes('[data-testid*="attachment"][data-state*="loading"]')) {
    return String(attr("data-testid") ?? "").includes("attachment")
      && String(attr("data-state") ?? "").includes("loading");
  }
  if (selector.includes('[data-testid*="attachment"]')) {
    return String(attr("data-testid") ?? "").includes("attachment");
  }
  if (selector.includes('[data-testid*="stop"]')) {
    return tag === "button" && String(attr("data-testid") ?? "").includes("stop");
  }
  if (selector.includes('[class*="code"]')) {
    return String(attr("class") ?? "").includes("code");
  }
  if (selector.includes('[class*="file-tile"]')) {
    return String(attr("class") ?? "").includes("file-tile");
  }
  if (selector.includes('[class*="markdown"]')) {
    if (!String(attr("class") ?? "").includes("markdown")) {
      return false;
    }
    if (selector.includes('[data-message-author-role="assistant"]')) {
      return Boolean(element.closest('[data-message-author-role="assistant"]'));
    }
    if (selector.includes('article:not([data-message-author-role="user"])')) {
      const article = element.closest("article");
      return article && article.getAttribute("data-message-author-role") !== "user";
    }
    return true;
  }
  if (selector.includes('[data-testid*="conversation-turn"]')) {
    return String(attr("data-testid") ?? "").includes("conversation-turn");
  }
  if (selector.includes('[class*="agent-turn"]')) {
    return String(attr("class") ?? "").includes("agent-turn");
  }
  if (selector.includes('[class*="turn-messages"]')) {
    return String(attr("class") ?? "").includes("turn-messages");
  }
  if (selector.includes('[class*="user-turn"]')) {
    return String(attr("class") ?? "").includes("user-turn");
  }
  if (selector.includes('[class*="composer"]')) {
    return String(attr("class") ?? "").includes("composer");
  }
  if (selector.includes('[data-testid*="assistant-message"]')) {
    return String(attr("data-testid") ?? "").includes("assistant-message");
  }
  if (selector.includes('[data-testid*="assistant-response"]')) {
    return String(attr("data-testid") ?? "").includes("assistant-response");
  }
  if (selector.includes('[role="main"]')) {
    return attr("role") === "main";
  }
  if (selector.includes('[role="banner"]')) {
    return attr("role") === "banner";
  }
  if (selector.includes('[data-testid="model-switcher-dropdown-button"]')) {
    return attr("data-testid") === "model-switcher-dropdown-button";
  }
  if (selector.includes('[data-testid^="model-switcher-"]')) {
    const testId = String(attr("data-testid") ?? "");
    return testId.startsWith("model-switcher-") && testId !== "model-switcher-selected-model";
  }
  if (selector.includes('[data-testid="model-switcher-selected-model"]')) {
    return attr("data-testid") === "model-switcher-selected-model";
  }
  if (selector.includes("[aria-haspopup=")) {
    return tag === "button" && Boolean(attr("aria-haspopup"));
  }
  if (selector.includes('[aria-label*="click to remove"]')) {
    return tag === "button" && /click to remove/.test(attr("aria-label") ?? "") && /Extended/.test(attr("aria-label") ?? "");
  }
  if (selector.includes('[data-testid*="extended"')) {
    return /extended/i.test(attr("data-testid") ?? "");
  }
  if (selector.includes('[aria-label*="Send"]')) {
    return tag === "button" && /Send/.test(attr("aria-label") ?? "") && !element.disabled;
  }
  if (selector.includes('[aria-label*="Attach"]')) {
    return tag === "button" && /Attach/i.test(attr("aria-label") ?? "");
  }
  if (selector.includes('[aria-label*="Upload"]')) {
    return tag === "button" && /Upload/i.test(attr("aria-label") ?? "");
  }
  if (selector.includes('[aria-label*="New chat"]')) {
    return /New chat/i.test(attr("aria-label") ?? "");
  }
  if (selector === 'a[href="/"]') {
    return tag === "a" && attr("href") === "/";
  }
  if (selector.includes('[data-testid="send-button"]')) {
    return tag === "button" && attr("data-testid") === "send-button" && !element.disabled;
  }
  if (selector.includes('[data-testid="fruitjuice-send-button"]')) {
    return tag === "button" && attr("data-testid") === "fruitjuice-send-button" && !element.disabled;
  }
  if (selector === '[role="radiogroup"][aria-label="Select chat surface"]') {
    return attr("role") === "radiogroup" && attr("aria-label") === "Select chat surface";
  }
  if (selector === '[role="group"][aria-label="Composer mode"]') {
    return attr("role") === "group" && attr("aria-label") === "Composer mode";
  }
  if (selector === '[role="radio"][data-tpp-toggle-value="chatgpt"]') {
    return attr("role") === "radio" && attr("data-tpp-toggle-value") === "chatgpt";
  }
  if (selector === '[role="radio"][data-tpp-toggle-value="work"]') {
    return attr("role") === "radio" && attr("data-tpp-toggle-value") === "work";
  }
  if (selector === '[role="radio"][data-tpp-toggle-value]') {
    return attr("role") === "radio" && attr("data-tpp-toggle-value") != null;
  }
  if (selector === '[data-tpp-toggle-value]') {
    return attr("data-tpp-toggle-value") != null;
  }
  if (selector.includes('button[type="submit"]')) {
    return tag === "button" && attr("type") === "submit" && !element.disabled;
  }
  if (selector.includes('aria-label*="Stop generating"')) {
    return tag === "button" && /Stop generating/i.test(attr("aria-label") ?? "");
  }
  if (selector.includes('aria-label*="Stop streaming"')) {
    return tag === "button" && /Stop streaming/i.test(attr("aria-label") ?? "");
  }
  if (selector.includes('aria-label*="Stop answering"')) {
    return tag === "button" && /Stop answering/i.test(attr("aria-label") ?? "");
  }
  // Exact aria-label="Stop" (2026-09-28 composer); match before the *="Stop" catch-all.
  if (/aria-label="Stop"/i.test(selector)) {
    return tag === "button" && /^Stop$/i.test(attr("aria-label") ?? "");
  }
  if (selector.includes('aria-label*="Stop"')) {
    return tag === "button" && /^(Stop generating|Stop streaming|Stop answering|Stop)$/i.test(attr("aria-label") ?? "");
  }
  if (selector.includes('[data-user-message-bubble="true"]')) {
    return attr("data-user-message-bubble") === "true";
  }
  if (selector.includes('[data-conversation-role="assistant"]')) {
    return attr("data-conversation-role") === "assistant";
  }
  if (selector.includes('[data-conversation-role="user"]')) {
    return attr("data-conversation-role") === "user";
  }
  if (selector.includes('[data-markdown-text-style="assistant-message"]')) {
    return attr("data-markdown-text-style") === "assistant-message";
  }
  if (selector === "[data-content-search-unit-key]" || selector.includes("[data-content-search-unit-key]")) {
    return attr("data-content-search-unit-key") != null;
  }
  if (selector === "[data-chatgpt-search-unit-key]" || selector.includes("[data-chatgpt-search-unit-key]")) {
    return attr("data-chatgpt-search-unit-key") != null;
  }
  if (selector.includes('[class*="user-message"]')) {
    return String(attr("class") ?? "").includes("user-message");
  }
  if (selector.includes('[aria-label*="Copy"]')) {
    return tag === "button" && /Copy/.test(attr("aria-label") ?? "");
  }
  if (selector.includes('[data-message-author-role="assistant"]')) {
    return attr("data-message-author-role") === "assistant";
  }
  if (selector === "[data-model-selection-label]") {
    return attr("data-model-selection-label") != null;
  }
  if (selector.includes('[data-message-model-slug]')) {
    return Boolean(attr("data-message-model-slug"));
  }
  if (selector.includes('[data-message-author-role="user"]')) {
    return attr("data-message-author-role") === "user";
  }
  if (selector.includes('[role="menuitem"]')) {
    return attr("role") === "menuitem";
  }
  if (selector.includes('[role="menuitemradio"]')) {
    return attr("role") === "menuitemradio";
  }
  if (selector.includes('[role="menu"]')) {
    return attr("role") === "menu";
  }
  if (selector.includes('[role="dialog"]')) {
    if (attr("role") !== "dialog") return false;
    // Honor a data-state qualifier (yz-uv4 Pro usage notice, yz-83b rate limit):
    // [role=dialog][data-state=open] matches only while the dialog is open.
    if (selector.includes('[data-state="open"]')) {
      return attr("data-state") === "open";
    }
    return true;
  }
  if (selector.includes('[role="slider"]')) {
    return attr("role") === "slider";
  }
  if (selector.includes('[role="option"]')) {
    return attr("role") === "option";
  }
  if (selector.includes('[aria-checked="true"]')) {
    return attr("aria-checked") === "true";
  }
  if (selector.includes('[aria-selected="true"]')) {
    return attr("aria-selected") === "true";
  }
  return text && selector === "*";
}

// Wave 2 marker: the value-based selectSolChatProModel driver path (consumes
// readPicker) drives a quota-locked fixture to effort_options_disabled with
// family verified — the field-observed behavior (enterprise account, the quota
// lock is our oracle until Oct 1).
pickerTest("Wave 2 driver: quota-locked fixture → effort_options_disabled, family verified", async () => {
  const fixture = makeThinkingEffortListFixture({
    effort: null,
    effortsDisabled: true,
    disabledReason: "Limit reached until 2026-10-01."
  });
  const result = await configureModelState(fixture.doc, {});
  assert.equal(result.status, "unavailable");
  assert.equal(result.failure_reason, "effort_options_disabled");
  assert.equal(result.family_status, "verified");
  assert.equal(result.picker_family_status, "verified");
  assert.match(result.warning, /Limit reached until 2026-10-01/);
});

// yz-2fz: The fake DOM gives each element a static innerText at construction
// and never aggregates descendants, so body.innerText is empty. Real Chrome
// aggregates innerText over the whole subtree — which is exactly how the
// sidebar title reached the classifier on the field run. This helper mirrors
// that aggregation for the fallback read under test.
function aggregateInnerText(node) {
  if (!node) return "";
  const own = String(node.innerText ?? node.textContent ?? "").trim();
  const childText = (node.children ?? [])
    .map((child) => aggregateInnerText(child))
    .filter(Boolean)
    .join("\n");
  return [own, childText].filter(Boolean).join("\n");
}

// Exported for scripts/picker-reader-fake-parity.mjs (Wave 2 T5). The test()
// calls above register but do not execute when this file is imported as a
// module (only the node --test runner runs them), so importing is safe.
export {
  FakeElement,
  FakeDocument,
  makeLatestPickerFixture,
  makeTwoPillComposerFixture,
  makeHybridSimpleViewFixture,
  makeThinkingEffortListFixture,
  makeOpacityZeroLeftoverFixture,
  makeLatestSliderFixture,
  makePersonalPickerFixture
};

// yz-ad7: A user-turn count increase from unrelated history loading during
// beforeClick (inside the clickSend loop, BEFORE the click fires) must not be
// accepted as a submission signal. The baseline must be captured at the END
// of verifyBeforeClick — i.e. inside the clickSend loop after beforeClick and
// immediately before the click — not before clickSend is called. The yz-kio
// capture point (before clickSend) was a no-op for its own scenario: both
// hooks run inside clickSend, so a history load during beforeClick still
// landed AFTER the baseline.
test("yz-ad7: user-turn increase during beforeClick is baseline, not acceptance", async () => {
  const composer = new FakeElement("textarea", { placeholder: "Message ChatGPT", value: "Review this" });
  const send = new FakeElement("button", { "aria-label": "Send prompt" }, "Send");
  const body = new FakeElement("body", {}, "Review this").append(composer, send);
  const doc = new FakeDocument(body);

  // The caller captures the baseline BEFORE clickSend (the yz-kio capture
  // point). History then loads during beforeClick — inside the clickSend
  // loop, after that baseline.
  const staleBaseline = sendAcceptanceBaseline(doc);
  assert.equal(staleBaseline.user_count, 0, "stale baseline predates the history load");

  await clickSend(doc, {
    timeoutMs: 250,
    intervalMs: 10,
    beforeClick: async () => {
      // Unrelated history loads during model reconfiguration
      body.append(new FakeElement("article", { "data-message-author-role": "user" }, "old history"));
    },
    verifyBeforeClick: () => {
      // yz-ad7 capture point: END of verifyBeforeClick, immediately before
      // the click. The pre-click history turn is now IN the baseline.
      const freshBaseline = sendAcceptanceBaseline(doc);
      assert.equal(freshBaseline.user_count, 1, "fresh baseline must include the pre-click history turn");
      // No post-click signal follows (the click is a no-op here), so a
      // caller holding the STALE baseline would accept the history turn as
      // a submission; the caller holding the fresh baseline must not.
      return freshBaseline;
    }
  });

  await assert.rejects(
    () => waitForSendAccepted(doc, sendAcceptanceBaseline(doc), { timeoutMs: 30, intervalMs: 10 }),
    /did not accept the prompt/
  );
});

// yz-2mf: the post-close reverification-failed branch passed an undefined
// identifier to selectionFailure, so a genuine post-close failure (including
// the effort_options_disabled quota lock) threw a ReferenceError instead of
// returning the structured refusal the caller reads quota state from. No test
// reached this branch before, which is how it survived a review and CI.
pickerTest("yz-2mf: post-close reverification failure returns a structured refusal, not a ReferenceError", async () => {
  // Open 1 verifies Latest + Pro. The picker reopens for post-close
  // reverification without the family radios, so the family cannot be re-read
  // and reverifyModelSelectionAfterClose reports ok:false.
  const fixture = makeHybridSimpleViewFixture({ familyRadiosMissingFromOpen: 2 });

  const result = await configureModelState(fixture.doc, {});

  assert.equal(result.status, "unavailable", JSON.stringify(result));
  assert.equal(result.failure_reason, "post_close_model_reverification_failed");
  assert.equal(result.post_close_family_status, "unverified");
});

// yz-dl0: hasUploadPending used to scan the WHOLE document for the words
// uploading/attaching/processing/scanning, using subtree text with div in the
// candidate set. Any such word anywhere visible on the page pinned pending
// true forever. Field symptom, twice on 2026-09-13:
// attached=true, pending=true, send_enabled=true, repeating to the deadline.
function makeComposerWithSidebar({ sidebarText = "", inComposer = null } = {}) {
  const composer = new FakeElement("textarea", { id: "prompt-textarea", placeholder: "Message ChatGPT" });
  const send = new FakeElement("button", { "data-testid": "send-button", "aria-label": "Send prompt" }, "Send");
  const form = new FakeElement("form", { "data-testid": "composer" }, "").append(composer);
  const input = new FakeElement("input", {
    type: "file",
    accept: "text/markdown",
    onChange: () => form.append(new FakeElement("div", { "data-testid": "attachment-file" }, "bundle.md"))
  });
  form.append(input, send);
  if (inComposer) form.append(inComposer);
  // The history sidebar lives outside the composer form, exactly as on the
  // page. A plain div, which is in the predicate's own candidate selector.
  const sidebar = new FakeElement("div", {}, sidebarText);
  const body = new FakeElement("body", {}, "").append(sidebar, form);
  return { doc: new FakeDocument(body), form };
}

test("yz-dl0: a sidebar conversation title containing 'processing' does not wedge the upload", async () => {
  const previousDataTransfer = globalThis.DataTransfer;
  globalThis.DataTransfer = FakeDataTransfer;
  try {
    // A perfectly ordinary conversation title. On the previous predicate this
    // alone made pending true for the life of the tab.
    const { doc } = makeComposerWithSidebar({ sidebarText: "Processing pipeline redesign" });
    const file = new File(["bundle"], "bundle.md", { type: "text/markdown" });

    const result = await uploadFile(doc, file, { timeoutMs: 400, intervalMs: 10, attachmentMenuDelayMs: 0 });

    assert.ok(result?.upload_commit_signal, `upload must commit, got ${JSON.stringify(result)}`);
  } finally {
    globalThis.DataTransfer = previousDataTransfer;
  }
});

test("yz-dl0: an in-progress label inside the composer still blocks the upload", async () => {
  const previousDataTransfer = globalThis.DataTransfer;
  globalThis.DataTransfer = FakeDataTransfer;
  try {
    // Guard: the fix must not pass by simply never reporting pending. A leaf
    // node inside the composer saying "Uploading" is a genuine in-progress
    // signal and must still hold the upload open.
    // (The structural markers -- [role="progressbar"] and friends -- are
    // unchanged in logic and only re-scoped; the fake DOM's selector engine
    // has no generic attribute matcher, so they are not expressible here.)
    // Built with an inline child, which is the shape leaf-only matching missed:
    // the outer span has children, and the inner leaf's text is just the dots.
    const label = new FakeElement("span", {}, "Uploading")
      .append(new FakeElement("span", { class: "dots" }, "\u2026"));
    const { doc } = makeComposerWithSidebar({ inComposer: label });
    const file = new File(["bundle"], "bundle.md", { type: "text/markdown" });

    await assert.rejects(
      () => uploadFile(doc, file, { timeoutMs: 200, intervalMs: 10, attachmentMenuDelayMs: 0 }),
      /upload|attach|timed out|did not/i,
      "an Uploading label in the composer must keep the upload pending"
    );
  } finally {
    globalThis.DataTransfer = previousDataTransfer;
  }
});

test("yz-dl0: an upload-specific loading marker outside the composer still blocks", async () => {
  const previousDataTransfer = globalThis.DataTransfer;
  globalThis.DataTransfer = FakeDataTransfer;
  try {
    // A read-only probe of a live ChatGPT tab found upload inputs and file
    // tiles mounted OUTSIDE the composer form. So a node that declares itself
    // an attachment in a loading state must be honoured wherever it renders:
    // scoping these to the composer would risk a false negative, which is
    // worse than the false positive this bead fixes, because it would send the
    // prompt before the attachment commits.
    const { doc, form } = makeComposerWithSidebar({});
    const body = form.parentElement;
    body.append(new FakeElement("div", {
      "data-testid": "attachment-upload",
      "data-state": "loading"
    }, ""));
    const file = new File(["bundle"], "bundle.md", { type: "text/markdown" });

    await assert.rejects(
      () => uploadFile(doc, file, { timeoutMs: 200, intervalMs: 10, attachmentMenuDelayMs: 0 }),
      /upload|attach|timed out|did not/i,
      "an attachment marked loading outside the composer must keep the upload pending"
    );
  } finally {
    globalThis.DataTransfer = previousDataTransfer;
  }
});

// yz-2fz: rateLimitedHandoff's no-transcript body fallback read raw
// body.innerText. Real Chrome aggregates innerText over the whole subtree, so
// the shell (nav/aside/header/sidebar) carried conversation-history titles and
// a title merely containing "rate limit" classified a healthy,
// composer-visible page as rate_limited with no wall present — the v0.5.74
// proof run fired the hard stop with the conversation surface fully rendered
// (run fd4a47, via assertNoBlockingState -> classifyBlockingState ->
// rateLimitedHandoff at model_selection). The fallback must go through the
// same shell-skipping collector as the surface scan, while a portal-div modal
// appended to body (the shape the fallback exists for) still surfaces its
// text.
test("yz-2fz: a sidebar conversation title containing 'rate limit' does not classify the page rate_limited", () => {
  const composer = new FakeElement("div", {
    id: "prompt-textarea",
    "data-testid": "composer",
    contenteditable: "true"
  });
  const nav = new FakeElement("nav", {}, "");
  nav.append(new FakeElement("ul", {}, "").append(
    new FakeElement("li", {}, "").append(new FakeElement("a", {}, "Review Rate Limit Feature")),
    new FakeElement("li", {}, "").append(new FakeElement("a", {}, "Onboarding checklist")),
    new FakeElement("li", {}, "").append(new FakeElement("a", {}, "Design integration plan"))
  ));
  const main = new FakeElement("main", {}, "");
  main.append(composer);
  const body = new FakeElement("body", {}, "").append(nav, main);
  const doc = new FakeDocument(body);
  doc.defaultView.location.href = "https://chatgpt.com/?_yoetz=run_2fz_sidebar";
  doc.title = "ChatGPT";
  // Chrome aggregates innerText over the subtree; the fake DOM does not.
  doc.body.innerText = aggregateInnerText(doc.body);
  doc.body.textContent = doc.body.innerText;

  assert.equal(rateLimitedHandoff(doc), null);
  assert.equal(classifyBlockingState(doc), null);
});

test("yz-2fz: a portal-div rate-limit modal on the body still classifies rate_limited", () => {
  // No transcript (no user/assistant turns, no copy buttons) and no
  // [role=alert]/[role=dialog]/[aria-live] markers: the modal is a plain div
  // appended to body — the exact shape the no-transcript body fallback exists
  // for. It must still surface through both entry points after the fallback
  // stops reading the shell.
  const modal = new FakeElement("div", { class: "portal" },
    "Too many requests. We've temporarily limited access to your conversations.");
  const composer = new FakeElement("div", {
    id: "prompt-textarea",
    "data-testid": "composer",
    contenteditable: "true"
  });
  const main = new FakeElement("main", {}, "");
  main.append(composer);
  const body = new FakeElement("body", {}, "").append(main, modal);
  const doc = new FakeDocument(body);
  doc.defaultView.location.href = "https://chatgpt.com/?_yoetz=run_2fz_portal";
  doc.title = "ChatGPT";
  doc.body.innerText = aggregateInnerText(doc.body);
  doc.body.textContent = doc.body.innerText;

  assert.deepEqual(rateLimitedHandoff(doc), {
    state: "rate_limited",
    message: "ChatGPT is rate limited"
  });
  assert.equal(classifyBlockingState(doc)?.code, "rate_limited");
});
