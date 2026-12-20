import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { JSDOM } from "jsdom";
import {
  classifyBlockingState,
  clickSend,
  configureModelState,
  resetModelSelectionState,
  ensureConversationLoaded,
  ensureFreshChat,
  extractResponse,
  insertPrompt,
  isResponseGenerating,
  uploadFile,
  waitForSendAccepted
} from "../src/claude-dom.js";
import { claudeSiteAdapter } from "../src/sites/claude.js";

const claudeDomSource = await readFile(new URL("../src/claude-dom.js", import.meta.url), "utf8");

function fakeCreditBanner({
  excluded = false,
  visible = true,
  text = "Your org is out of usage credits for the month. We let your admin know. Switch models to continue chatting.",
  depth = 8,
  style = {},
  rect = null,
  ancestorRect = null,
  conversationDescendant = false,
  hiddenAncestor = false,
  switchControlQueryable = true,
  role = "alert",
  ariaLive = null,
  tagName = null,
  nestedMessage = false,
  renderedText = text,
  messageHidden = false,
  messageRect = rect,
  messageStyle = {},
  displayContentsAncestor = false,
  shellStyle = {}
} = {}) {
  const shell = {
    innerText: renderedText,
    textContent: text,
    tagName: "BODY",
    parentElement: null,
    getAttribute() {
      return null;
    },
    closest() {
      return excluded ? {} : null;
    },
    querySelector() {
      return conversationDescendant ? {} : null;
    },
    getClientRects() {
      return displayContentsAncestor ? [] : [{}];
    },
    getBoundingClientRect() {
      return ancestorRect;
    }
  };
  const banner = {
    attrs: { role, "aria-live": ariaLive },
    innerText: renderedText,
    textContent: text,
    tagName,
    parentElement: shell,
    getAttribute(name) {
      return this.attrs[name] ?? null;
    },
    getClientRects() {
      return visible ? [{}] : [];
    },
    getBoundingClientRect() {
      return messageRect;
    },
    closest() {
      return excluded ? {} : null;
    },
    querySelector() {
      return conversationDescendant ? {} : null;
    }
  };
  const message = nestedMessage || messageHidden ? {
    attrs: {},
    innerText: text,
    textContent: text,
    tagName: "P",
    parentElement: banner,
    getAttribute(name) {
      return this.attrs[name] ?? null;
    },
    getClientRects() {
      return messageHidden ? [] : [{}];
    },
    getBoundingClientRect() {
      return rect;
    },
    closest() {
      return excluded ? {} : null;
    },
    querySelector() {
      return null;
    }
  } : null;
  const switchModels = {
    attrs: { role: "button" },
    innerText: "Switch models",
    textContent: "Switch models",
    parentElement: null,
    clickCount: 0,
    click() {
      this.clickCount += 1;
    },
    closest() {
      return excluded ? {} : null;
    },
    getAttribute(name) {
      return this.attrs[name] ?? null;
    },
    getClientRects() {
      return visible ? [{}] : [];
    },
    getBoundingClientRect() {
      return rect;
    }
  };
  let parent = banner;
  for (let index = 0; index < depth; index += 1) {
    parent = {
      innerText: "Switch models",
      textContent: "Switch models",
      parentElement: parent,
      getAttribute() {
        return null;
      },
      getClientRects() {
        return visible ? [{}] : [];
      },
      getBoundingClientRect() {
        return rect;
      }
    };
  }
  switchModels.parentElement = parent;
  const root = {
    body: shell,
    documentElement: shell,
    defaultView: {
      innerWidth: 1200,
      innerHeight: 800,
      getComputedStyle: (element) => ({
        display: messageHidden && element === message
          ? "none"
          : (displayContentsAncestor && element === shell ? "contents" : (visible ? "block" : "none")),
        visibility: messageHidden && element === message ? "hidden" : (visible ? "visible" : "hidden"),
        opacity: hiddenAncestor && element === shell ? "0" : (visible ? "1" : "0"),
        ...(element === banner ? style : {}),
        ...(element === message ? messageStyle : {}),
        ...(element === shell ? shellStyle : {})
      })
    },
    querySelectorAll(selector) {
      if (selector === "body *") return [message, banner, switchModels].filter(Boolean);
      return switchControlQueryable && selector.includes("button") ? [switchModels] : [];
    }
  };
  return { root, shell, banner, message, switchModels };
}

test("classifyBlockingState detects the visible organization credit banner", () => {
  const banner = fakeCreditBanner();

  assert.deepEqual(classifyBlockingState(banner.root), {
    state: "usage_credits_exhausted",
    code: "usage_credits_exhausted",
    requested_model: "fable-5-max",
    provider_message: "Your org is out of usage credits for the month. We let your admin know. Switch models to continue chatting.",
    provider_dom: {
      container: {
        found: true,
        tag: null,
        role: "alert",
        testid: null,
        class_fragment: null
      },
      switch_models_control: {
        found: true,
        tag: null,
        role: "button",
        testid: null,
        class_fragment: null
      }
    },
    message: "Claude cannot run Fable 5 Max because this organization is out of monthly usage credits. Yoetz did not switch models."
  });
  assert.equal(banner.switchModels.clickCount, 0);
});

test("classifyBlockingState survives unknown Switch models markup and records diagnostics", () => {
  const banner = fakeCreditBanner({ switchControlQueryable: false });

  const blockingState = classifyBlockingState(banner.root);

  assert.equal(blockingState?.code, "usage_credits_exhausted");
  assert.deepEqual(blockingState?.provider_dom.switch_models_control, { found: false });
  assert.equal(banner.switchModels.clickCount, 0);
});

test("classifyBlockingState bounds credit text to a provider notice surface", () => {
  const sidebarTitle = fakeCreditBanner({
    role: null,
    tagName: "ASIDE",
    switchControlQueryable: false
  });
  const ordinaryPageText = fakeCreditBanner({
    role: null,
    text: "Your org is out of usage credits for the month.",
    switchControlQueryable: false
  });
  const alertWithoutControl = fakeCreditBanner({ switchControlQueryable: false });
  const nestedAlert = fakeCreditBanner({ nestedMessage: true, depth: 1 });
  const controlBackedNotice = fakeCreditBanner({ role: null, nestedMessage: true, depth: 1 });

  assert.equal(classifyBlockingState(sidebarTitle.root), null);
  assert.equal(classifyBlockingState(ordinaryPageText.root), null);
  assert.equal(classifyBlockingState(alertWithoutControl.root)?.code, "usage_credits_exhausted");
  assert.equal(classifyBlockingState(nestedAlert.root)?.provider_dom.switch_models_control.found, true);
  assert.equal(classifyBlockingState(controlBackedNotice.root)?.code, "usage_credits_exhausted");
});

test("classifyBlockingState matches rendered notice text and painted visibility", () => {
  const hiddenMatchingChild = fakeCreditBanner({
    renderedText: "A different visible notification.",
    messageHidden: true,
    switchControlQueryable: false
  });
  const zeroArea = fakeCreditBanner({
    rect: { left: 10, top: 10, right: 10, bottom: 10, width: 0, height: 0 }
  });
  const transparentMatchingChild = fakeCreditBanner({
    nestedMessage: true,
    messageStyle: { opacity: "0" },
    switchControlQueryable: false
  });
  const offscreenMatchingChild = fakeCreditBanner({
    nestedMessage: true,
    messageRect: { left: 0, top: 900, right: 500, bottom: 1000, width: 500, height: 100 },
    switchControlQueryable: false
  });
  const zeroAreaMatchingChild = fakeCreditBanner({
    nestedMessage: true,
    messageRect: { left: 10, top: 10, right: 10, bottom: 10, width: 0, height: 0 },
    switchControlQueryable: false
  });
  const visibleClipPath = fakeCreditBanner({ style: { clipPath: "inset(0)" } });
  const overflowAutoClipped = fakeCreditBanner({
    rect: { left: 200, top: 200, right: 300, bottom: 300, width: 100, height: 100 },
    ancestorRect: { left: 0, top: 0, right: 100, bottom: 100, width: 100, height: 100 },
    shellStyle: { overflow: "auto" }
  });
  const overflowScrollClipped = fakeCreditBanner({
    rect: { left: 200, top: 200, right: 300, bottom: 300, width: 100, height: 100 },
    ancestorRect: { left: 0, top: 0, right: 100, bottom: 100, width: 100, height: 100 },
    shellStyle: { overflow: "scroll" }
  });
  const displayContentsAncestor = fakeCreditBanner({ displayContentsAncestor: true });

  assert.equal(classifyBlockingState(hiddenMatchingChild.root), null);
  assert.equal(classifyBlockingState(zeroArea.root), null);
  assert.equal(classifyBlockingState(transparentMatchingChild.root), null);
  assert.equal(classifyBlockingState(offscreenMatchingChild.root), null);
  assert.equal(classifyBlockingState(zeroAreaMatchingChild.root), null);
  assert.equal(classifyBlockingState(visibleClipPath.root)?.code, "usage_credits_exhausted");
  assert.equal(classifyBlockingState(overflowAutoClipped.root), null);
  assert.equal(classifyBlockingState(overflowScrollClipped.root), null);
  assert.equal(classifyBlockingState(displayContentsAncestor.root)?.code, "usage_credits_exhausted");
});

test("classifyBlockingState accepts wording drift but rejects structural false positives", () => {
  const quoted = fakeCreditBanner({ excluded: true });
  const hidden = fakeCreditBanner({ visible: false });
  const transparent = fakeCreditBanner({ style: { opacity: "0" } });
  const offscreen = fakeCreditBanner({
    rect: { left: 0, top: 900, right: 500, bottom: 1000, width: 500, height: 100 }
  });
  const shortened = fakeCreditBanner({
    text: "Your org is out of usage credits for the month. Switch models to continue chatting."
  });
  const reordered = fakeCreditBanner({
    text: "Switch models to continue chatting. We let your admin know. Your org is out of usage credits for the month."
  });
  const extra = fakeCreditBanner({
    text: "Your org is out of usage credits for the month. We let your admin know. Prompt quoted this notice. Switch models to continue chatting."
  });
  const drifted = fakeCreditBanner({
    text: "You're out of usage credits. Switch models to continue."
  });
  const conversationCompleted = fakeCreditBanner({ conversationDescendant: true });
  const ancestorHidden = fakeCreditBanner({ hiddenAncestor: true });
  const unrelated = fakeCreditBanner({
    text: "Your organization has a billing notice. Switch models to continue chatting."
  });

  assert.equal(classifyBlockingState(quoted.root), null);
  assert.equal(classifyBlockingState(hidden.root), null);
  assert.equal(classifyBlockingState(transparent.root), null);
  assert.equal(classifyBlockingState(offscreen.root), null);
  assert.equal(classifyBlockingState(shortened.root)?.code, "usage_credits_exhausted");
  assert.equal(classifyBlockingState(reordered.root)?.code, "usage_credits_exhausted");
  assert.equal(classifyBlockingState(extra.root)?.code, "usage_credits_exhausted");
  assert.equal(classifyBlockingState(drifted.root)?.code, "usage_credits_exhausted");
  assert.equal(classifyBlockingState(conversationCompleted.root), null);
  assert.equal(classifyBlockingState(ancestorHidden.root), null);
  assert.equal(classifyBlockingState(unrelated.root), null);
});

test("classifyBlockingState distinguishes terminal semantic notices from warnings", () => {
  const terminal = fakeCreditBanner({
    text: "You're out of usage credits.",
    switchControlQueryable: false
  });
  const terminalAfterUnrelatedNegation = fakeCreditBanner({
    text: "We could not verify your billing. Your org is out of usage credits.",
    switchControlQueryable: false
  });
  const warnings = [
    "You're almost out of usage credits.",
    "You're nearly out of usage credits.",
    "Your org is not out of usage credits.",
    "You are no longer out of usage credits.",
    "Your org isn't out of usage credits.",
    "You aren't out of usage credits.",
    "You're about to be out of usage credits.",
    "You're running low, not out of usage credits."
  ].map((text) => fakeCreditBanner({ text, switchControlQueryable: false }));
  const controlCorroborated = fakeCreditBanner({
    role: null,
    nestedMessage: true,
    depth: 1,
    text: "You're almost out of usage credits. Switch models."
  });

  assert.equal(classifyBlockingState(terminal.root)?.code, "usage_credits_exhausted");
  assert.equal(classifyBlockingState(terminalAfterUnrelatedNegation.root)?.code, "usage_credits_exhausted");
  for (const warning of warnings) {
    assert.equal(classifyBlockingState(warning.root), null);
  }
  assert.equal(classifyBlockingState(controlCorroborated.root)?.code, "usage_credits_exhausted");
});

test("classifyBlockingState throttles repeated full-DOM scans for quoted credit text", () => {
  const quoted = fakeCreditBanner({ excluded: true });
  const querySelectorAll = quoted.root.querySelectorAll.bind(quoted.root);
  let bodyScans = 0;
  quoted.root.querySelectorAll = (selector) => {
    if (selector === "body *") bodyScans += 1;
    return querySelectorAll(selector);
  };

  assert.equal(classifyBlockingState(quoted.root), null);
  assert.equal(classifyBlockingState(quoted.root), null);
  assert.equal(bodyScans, 1);
  assert.equal(classifyBlockingState(quoted.root, { forceScan: true }), null);
  assert.equal(bodyScans, 2);
});

test("clickSend force-scans after a cached negative before clicking", async () => {
  const banner = fakeCreditBanner();
  const querySelectorAll = banner.root.querySelectorAll.bind(banner.root);
  let mounted = false;
  banner.root.querySelectorAll = (selector) => {
    if (selector === "body *") {
      return mounted ? [banner.banner, banner.switchModels] : [];
    }
    if (selector.includes("button")) {
      return mounted ? [banner.switchModels] : [];
    }
    return querySelectorAll(selector);
  };
  const send = {
    disabled: false,
    clickCount: 0,
    getAttribute() {
      return null;
    },
    click() {
      this.clickCount += 1;
    }
  };
  banner.root.querySelector = (selector) => (
    selector === "button[aria-label='Send message']" ? send : null
  );

  assert.equal(classifyBlockingState(banner.root), null);
  mounted = true;
  await assert.rejects(
    clickSend(banner.root, { timeoutMs: 1 }),
    (error) => error?.code === "usage_credits_exhausted"
      && error?.phase === "send"
      && error?.send_committed === false
  );
  assert.equal(send.clickCount, 0);
});

test("Claude waits reclassify a persistent credit banner instead of timing out", async () => {
  const composerWait = fakeCreditBanner();
  composerWait.root.querySelector = () => null;
  await assert.rejects(
    ensureFreshChat(composerWait.root, {}, { timeoutMs: 1 }),
    (error) => error?.code === "usage_credits_exhausted"
      && error?.phase === "upload"
      && error?.send_committed === false
  );

  const sendWait = fakeCreditBanner();
  sendWait.root.querySelector = () => null;
  await assert.rejects(
    clickSend(sendWait.root, { timeoutMs: 1 }),
    (error) => error?.code === "usage_credits_exhausted"
      && error?.phase === "send"
      && error?.send_committed === false
  );
  assert.equal(sendWait.switchModels.clickCount, 0);
});

test("waitForSendAccepted fails with typed credit state without switching models", async () => {
  const banner = fakeCreditBanner();
  banner.root.querySelectorAll = (selector) => {
    if (selector === "body *") return [banner.banner, banner.switchModels];
    if (selector.includes("button") || selector.includes("[role=")) return [banner.switchModels];
    if (selector === "[data-testid='user-message']") return [];
    if (selector === "[data-is-streaming]") return [];
    return [];
  };

  await assert.rejects(
    waitForSendAccepted(banner.root, { user_count: 0, assistant_count: 0 }, {
      timeoutMs: 20,
      intervalMs: 1
    }),
    (error) => {
      assert.equal(error.code, "usage_credits_exhausted");
      assert.equal(error.state, "usage_credits_exhausted");
      assert.equal(error.requested_model, "fable-5-max");
      assert.equal(error.send_committed, true);
      return true;
    }
  );
  assert.equal(banner.switchModels.clickCount, 0);
});

test("Claude upload uses the native files setter for page-world visibility", () => {
  assert.doesNotMatch(
    claudeDomSource,
    /Object\.defineProperty\(\s*input\s*,\s*["']files["']/
  );
  assert.match(claudeDomSource, /\binput\.files\s*=\s*transfer\.files\b/);
});

test("fake Claude background turn returns the complete scoped response only after final controls", () => {
  const terminalMarker = "YOETZ TERMINAL MARKER";
  const text = `${"A complete long response. ".repeat(300)}${terminalMarker}`;
  const page = fakeClaudePage({ text, streaming: false, copy: true });

  const extraction = extractResponse(page.root);

  assert.equal(extraction.method, "assistant_dom");
  assert.equal(extraction.text.endsWith(terminalMarker), true);
  assert.equal(extraction.is_generating, false);
  assert.equal(extraction.has_copy_button, true);
  assert.equal(claudeSiteAdapter.completion.hasFinalAssistantAffordance(extraction), true);
});

test("fake Claude ProseMirror composer inserts through execCommand", async () => {
  const commands = [];
  const events = [];
  const composer = {
    isContentEditable: true,
    textContent: "",
    getAttribute: (name) => name === "contenteditable" ? "true" : null,
    focus() {
      root.activeElement = this;
    },
    dispatchEvent(event) {
      events.push(event.type);
      return true;
    }
  };
  const root = {
    activeElement: null,
    querySelector: (selector) => selector === "[data-testid='chat-input']" ? composer : null,
    execCommand(command, _showUi, value) {
      commands.push({ command, value });
      assert.equal(root.activeElement, composer);
      composer.textContent = value;
      return true;
    }
  };

  await insertPrompt(root, "Review this bundle");

  assert.deepEqual(commands, [{ command: "insertText", value: "Review this bundle" }]);
  assert.equal(composer.textContent, "Review this bundle");
  assert.deepEqual(events, ["change"]);
});

test("fake Claude upload waits for the committed chip and re-enabled send", async () => {
  const previousDataTransfer = globalThis.DataTransfer;
  globalThis.DataTransfer = FakeDataTransfer;
  try {
    let attachment = null;
    let committedAt = null;
    const send = {
      disabled: true,
      getAttribute: () => null
    };
    const input = {
      files: null,
      dispatchEvent(event) {
        assert.equal(event.type, "change");
        const name = this.files[0].name;
        attachment = {
          querySelector(selector) {
            if (selector === "h3") return { textContent: name };
            if (selector === "button[aria-label='Remove'], button[aria-label^='Remove '], button[data-cds-attachment-remove]") return {};
            return null;
          }
        };
        setTimeout(() => {
          send.disabled = false;
          committedAt = Date.now();
        }, 25);
        return true;
      }
    };
    const root = {
      querySelector(selector) {
        if (selector === "input[data-testid='file-upload']") return input;
        if (selector === "button[aria-label='Send message']") return send;
        return null;
      },
      querySelectorAll(selector) {
        return selector === "[data-testid='file-thumbnail']" && attachment ? [attachment] : [];
      }
    };
    const file = new File(["bundle"], "fixture.md", { type: "text/markdown" });

    await uploadFile(root, file, { timeoutMs: 1000 });

    assert.equal(input.files[0].name, "fixture.md");
    assert.equal(send.disabled, false);
    assert.ok(committedAt !== null && Date.now() >= committedAt);
  } finally {
    globalThis.DataTransfer = previousDataTransfer;
  }
});

test("Claude upload recognizes the 2026-11-02 attachment card (yz-ejp)", async () => {
  // Field defect yz-ejp, run 20261102T133520Z_084ad3: part1.md attached, but
  // the card has no h3 and its remove button is labelled "Remove part1.md",
  // so attachment_readiness timed out with thumbnail_labels=[""].
  const cardHtml = await readFile(
    new URL("./fixtures/claude-attachment/attachment-card-2026-11-02.html", import.meta.url),
    "utf8"
  );
  const page = new JSDOM(`<!doctype html><body>${cardHtml}</body>`).window.document;
  const previousDataTransfer = globalThis.DataTransfer;
  globalThis.DataTransfer = FakeDataTransfer;
  try {
    let attached = false;
    const send = { disabled: false, getAttribute: () => null };
    const input = {
      files: null,
      dispatchEvent() {
        attached = true;
        return true;
      }
    };
    const root = {
      querySelector(selector) {
        if (selector === "input[data-testid='file-upload']") return input;
        if (selector === "button[aria-label='Send message']") return send;
        return null;
      },
      querySelectorAll(selector) {
        return attached ? page.querySelectorAll(selector) : [];
      }
    };
    const file = new File(["bundle"], "part1.md", { type: "text/markdown" });

    assert.equal(await uploadFile(root, file, { timeoutMs: 300 }), true);
  } finally {
    globalThis.DataTransfer = previousDataTransfer;
  }
});

for (const fixture of ["attachment-card-2026-12-08.html", "attachment-card-2026-12-20.html"]) test(`Claude upload recognizes the ${fixture} card without a title attribute`, async () => {
  // Field defects: run 20261208T141936Z_a4b93e (the card link lost its
  // [title], so thumbnail_labels=[""]) and run 20261220T081132Z_01eaf1 (the
  // link text became an aria-hidden stem plus an sr-only name, so
  // thumbnail_labels=["promptprompt.md"]). Both timed out in attachment_readiness.
  const cardHtml = await readFile(
    new URL(`./fixtures/claude-attachment/${fixture}`, import.meta.url),
    "utf8"
  );
  const page = new JSDOM(`<!doctype html><body>${cardHtml}</body>`).window.document;
  const previousDataTransfer = globalThis.DataTransfer;
  globalThis.DataTransfer = FakeDataTransfer;
  try {
    let attached = false;
    const send = { disabled: false, getAttribute: () => null };
    const input = {
      files: null,
      dispatchEvent() {
        attached = true;
        return true;
      }
    };
    const root = {
      querySelector(selector) {
        if (selector === "input[data-testid='file-upload']") return input;
        if (selector === "button[aria-label='Send message']") return send;
        return null;
      },
      querySelectorAll(selector) {
        return attached ? page.querySelectorAll(selector) : [];
      }
    };
    const file = new File(["bundle"], "bundle.md", { type: "text/markdown" });

    assert.equal(await uploadFile(root, file, { timeoutMs: 300 }), true);
  } finally {
    globalThis.DataTransfer = previousDataTransfer;
  }
});

test("fake Claude upload accepts a later duplicate thumbnail that has the remove control", async () => {
  const previousDataTransfer = globalThis.DataTransfer;
  globalThis.DataTransfer = FakeDataTransfer;
  try {
    const input = {
      files: null,
      dispatchEvent() {
        return true;
      }
    };
    const thumbnail = (hasRemoveControl) => ({
      querySelector(selector) {
        if (selector === "h3") return { textContent: "fixture.md" };
        if (selector === "button[aria-label='Remove'], button[aria-label^='Remove '], button[data-cds-attachment-remove]") return hasRemoveControl ? {} : null;
        return null;
      }
    });
    const root = {
      querySelector(selector) {
        if (selector === "input[data-testid='file-upload']") return input;
        if (selector === "button[aria-label='Send message']") {
          return { disabled: false, getAttribute: () => null };
        }
        return null;
      },
      querySelectorAll(selector) {
        return selector === "[data-testid='file-thumbnail']"
          ? [thumbnail(false), thumbnail(true)]
          : [];
      }
    };

    await uploadFile(root, new File(["bundle"], "fixture.md", { type: "text/markdown" }), {
      timeoutMs: 50
    });
  } finally {
    globalThis.DataTransfer = previousDataTransfer;
  }
});

test("fake Claude upload keeps observing after its soft deadline without redispatching", async () => {
  const previousDataTransfer = globalThis.DataTransfer;
  globalThis.DataTransfer = FakeDataTransfer;
  try {
    let attachment = null;
    let dispatches = 0;
    const send = {
      disabled: true,
      getAttribute: () => null
    };
    const input = {
      files: null,
      dispatchEvent(event) {
        assert.equal(event.type, "change");
        dispatches += 1;
        const name = this.files[0].name;
        setTimeout(() => {
          attachment = {
            querySelector(selector) {
              if (selector === "h3") return { textContent: name };
              if (selector === "button[aria-label='Remove'], button[aria-label^='Remove '], button[data-cds-attachment-remove]") return {};
              return null;
            }
          };
          send.disabled = false;
        }, 150);
        return true;
      }
    };
    const root = {
      querySelector(selector) {
        if (selector === "input[data-testid='file-upload']") return input;
        if (selector === "button[aria-label='Send message']") return send;
        return null;
      },
      querySelectorAll(selector) {
        return selector === "[data-testid='file-thumbnail']" && attachment ? [attachment] : [];
      }
    };

    await uploadFile(root, new File(["bundle"], "fixture.md", { type: "text/markdown" }), {
      timeoutMs: 50,
      stallTimeoutMs: 300
    });

    assert.equal(dispatches, 1);
    assert.equal(send.disabled, false);
  } finally {
    globalThis.DataTransfer = previousDataTransfer;
  }
});

test("fake Claude upload reports a bounded attachment trace when it stalls", async () => {
  const previousDataTransfer = globalThis.DataTransfer;
  globalThis.DataTransfer = FakeDataTransfer;
  try {
    let dispatches = 0;
    const input = {
      files: null,
      dispatchEvent() {
        dispatches += 1;
        return true;
      }
    };
    const root = {
      querySelector(selector) {
        if (selector === "input[data-testid='file-upload']") return input;
        if (selector === "button[aria-label='Send message']") {
          return { disabled: true, getAttribute: () => "true" };
        }
        return null;
      },
      querySelectorAll(selector) {
        return selector === "input[data-testid='file-upload']" ? [input] : [];
      }
    };
    const finalChunkAckAtMs = Date.now();

    await assert.rejects(
      () => uploadFile(root, new File(["bundle"], "fixture.md", { type: "text/markdown" }), {
        timeoutMs: 50,
        stallTimeoutMs: 150,
        initialAttachmentTrace: { final_chunk_ack_at_ms: finalChunkAckAtMs }
      }),
      (error) => {
        assert.equal(error.code, "attachment_stalled");
        assert.equal(error.phase, "upload");
        assert.equal(error.side_effect_started, true);
        assert.match(error.message, /attachment stalled/);
        assert.equal(error.attachment_trace.final_chunk_ack_at_ms, finalChunkAckAtMs);
        assert.ok(Number.isFinite(error.attachment_trace.input_resolved_at_ms));
        assert.ok(Number.isFinite(error.attachment_trace.files_assigned_at_ms));
        assert.ok(Number.isFinite(error.attachment_trace.change_dispatched_at_ms));
        assert.ok(Number.isFinite(error.attachment_trace.soft_timeout_at_ms));
        assert.ok(Number.isFinite(error.attachment_trace.hard_timeout_at_ms));
        assert.deepEqual(error.attachment_trace.hard_timeout_pending_legs, [
          "matching_thumbnail",
          "remove_control",
          "send_enabled"
        ]);
        assert.equal(JSON.stringify(error.attachment_trace).includes("fixture.md"), false);
        return true;
      }
    );

    assert.equal(dispatches, 1);
  } finally {
    globalThis.DataTransfer = previousDataTransfer;
  }
});

test("fake Claude upload timeout reports each attachment readiness leg", async () => {
  const previousDataTransfer = globalThis.DataTransfer;
  globalThis.DataTransfer = FakeDataTransfer;
  try {
    const input = {
      files: null,
      dispatchEvent() {
        return true;
      }
    };
    const attachment = {
      textContent: "fixture.md Processing",
      getAttribute(name) {
        if (name === "aria-busy") return "true";
        return null;
      },
      querySelector(selector) {
        if (selector === "h3") return { textContent: "fixture.md" };
        if (selector === "[role='progressbar']") return {};
        return null;
      },
      querySelectorAll() {
        return [];
      }
    };
    const root = {
      querySelector(selector) {
        if (selector === "input[data-testid='file-upload']") return input;
        if (selector === "button[aria-label='Send message']") {
          return { disabled: true, getAttribute: () => "true" };
        }
        return null;
      },
      querySelectorAll(selector) {
        if (selector === "input[data-testid='file-upload']") return [input];
        if (selector === "[data-testid='file-thumbnail']") return [attachment];
        return [];
      }
    };

    await assert.rejects(
      () => uploadFile(root, new File(["bundle"], "fixture.md", { type: "text/markdown" }), {
        timeoutMs: 1
      }),
      (error) => {
        assert.match(error.message, /file_input_count=1/);
        assert.match(error.message, /thumbnail_count=1/);
        assert.match(error.message, /thumbnail_labels=\["fixture\.md"\]/);
        assert.match(error.message, /filename_match=true/);
        assert.match(error.message, /remove_present=false/);
        assert.match(error.message, /attachment_busy=\["fixture\.md"\]/);
        assert.match(error.message, /attachment_failures=\[\]/);
        assert.match(error.message, /send_present=true/);
        assert.match(error.message, /send_disabled=true/);
        assert.match(error.message, /send_aria_disabled="true"/);
        assert.match(error.message, /timeout_stage="attachment_readiness"/);
        return true;
      }
    );
  } finally {
    globalThis.DataTransfer = previousDataTransfer;
  }
});

test("fake Claude upload timeout reports an absent send control", async () => {
  const previousDataTransfer = globalThis.DataTransfer;
  globalThis.DataTransfer = FakeDataTransfer;
  try {
    const input = {
      files: null,
      dispatchEvent() {
        return true;
      }
    };
    const attachment = {
      textContent: "fixture.md",
      getAttribute: () => null,
      querySelector(selector) {
        if (selector === "h3") return { textContent: "fixture.md" };
        if (selector === "button[aria-label='Remove'], button[aria-label^='Remove '], button[data-cds-attachment-remove]") return {};
        return null;
      }
    };
    const root = {
      querySelector(selector) {
        return selector === "input[data-testid='file-upload']" ? input : null;
      },
      querySelectorAll(selector) {
        if (selector === "input[data-testid='file-upload']") return [input];
        if (selector === "[data-testid='file-thumbnail']") return [attachment];
        return [];
      }
    };

    await assert.rejects(
      () => uploadFile(root, new File(["bundle"], "fixture.md", { type: "text/markdown" }), {
        timeoutMs: 1
      }),
      (error) => {
        assert.match(error.message, /filename_match=true/);
        assert.match(error.message, /remove_present=true/);
        assert.match(error.message, /attachment_busy=\[\]/);
        assert.match(error.message, /attachment_failures=\[\]/);
        assert.match(error.message, /send_present=false/);
        assert.match(error.message, /send_disabled=null/);
        assert.match(error.message, /send_aria_disabled=null/);
        assert.match(error.message, /timeout_stage="attachment_readiness"/);
        return true;
      }
    );
  } finally {
    globalThis.DataTransfer = previousDataTransfer;
  }
});

test("fake Claude upload timeout identifies the file-input wait", async () => {
  const root = {
    querySelector: () => null,
    querySelectorAll: () => []
  };

  await assert.rejects(
    () => uploadFile(root, new File(["bundle"], "fixture.md", { type: "text/markdown" }), {
      timeoutMs: 1
    }),
    (error) => {
      assert.match(error.message, /file_input_count=0/);
      assert.match(error.message, /timeout_stage="file_input"/);
      return true;
    }
  );
});

test("fake Claude model picker drives hover-only Max then closes", async () => {
  const fixture = makeClaudeModelFixture();
  const previousPointerEvent = globalThis.PointerEvent;
  const previousMouseEvent = globalThis.MouseEvent;
  const previousKeyboardEvent = globalThis.KeyboardEvent;
  globalThis.PointerEvent = FakePointerEvent;
  globalThis.MouseEvent = FakeMouseEvent;
  globalThis.KeyboardEvent = FakeKeyboardEvent;
  try {
    const result = await configureModelState(fixture.root, { model_selection_timeout_ms: 250 });

    assert.equal(result.status, "selected");
    assert.equal(result.model_used, "Fable 5 Max");
    assert.equal(result.modelVerified, true);
    assert.equal(result.maxVerified, true);
    assert.ok(fixture.hoverEvents >= 3, "effort submenu must be re-hovered for Max and verification");
    assert.equal(fixture.sawMousePointer, true);
    assert.equal(fixture.modelButton.getAttribute("aria-expanded"), "false");
  } finally {
    globalThis.PointerEvent = previousPointerEvent;
    globalThis.MouseEvent = previousMouseEvent;
    globalThis.KeyboardEvent = previousKeyboardEvent;
  }
});

test("fake Claude model picker keeps shared menu visibility semantics for offscreen Fable", async () => {
  const fixture = makeClaudeModelFixture({ offscreenFable: true });
  const previousPointerEvent = globalThis.PointerEvent;
  const previousMouseEvent = globalThis.MouseEvent;
  const previousKeyboardEvent = globalThis.KeyboardEvent;
  globalThis.PointerEvent = FakePointerEvent;
  globalThis.MouseEvent = FakeMouseEvent;
  globalThis.KeyboardEvent = FakeKeyboardEvent;
  try {
    const result = await configureModelState(fixture.root, { model_selection_timeout_ms: 250 });
    assert.equal(result.status, "selected");
    assert.equal(fixture.fableClicks, 1);
  } finally {
    globalThis.PointerEvent = previousPointerEvent;
    globalThis.MouseEvent = previousMouseEvent;
    globalThis.KeyboardEvent = previousKeyboardEvent;
  }
});

test("restored Claude model selection closes an open picker before restart", async () => {
  const fixture = makeClaudeModelFixture();
  fixture.modelButton.click();
  assert.equal(fixture.modelButton.getAttribute("aria-expanded"), "true");

  const result = await resetModelSelectionState(fixture.root);

  assert.deepEqual(result, { reset: true, picker_was_open: true });
  assert.equal(fixture.modelButton.getAttribute("aria-expanded"), "false");
});

test("fake Claude model picker reclassifies credits immediately after Fable selection", async () => {
  const fixture = makeClaudeModelFixture();
  const credits = fakeCreditBanner();
  const originalQuerySelectorAll = fixture.root.querySelectorAll.bind(fixture.root);
  fixture.root.defaultView = {
    ...fixture.root.defaultView,
    ...credits.root.defaultView
  };
  fixture.root.querySelectorAll = (selector) => (
    fixture.modelButton.innerText === "Fable 5 High" && selector === "body *"
      ? [credits.banner, credits.switchModels]
      : fixture.modelButton.innerText === "Fable 5 High" && selector.includes("button")
        ? [credits.switchModels]
        : originalQuerySelectorAll(selector)
  );
  const previousPointerEvent = globalThis.PointerEvent;
  const previousMouseEvent = globalThis.MouseEvent;
  const previousKeyboardEvent = globalThis.KeyboardEvent;
  globalThis.PointerEvent = FakePointerEvent;
  globalThis.MouseEvent = FakeMouseEvent;
  globalThis.KeyboardEvent = FakeKeyboardEvent;
  try {
    await assert.rejects(
      configureModelState(fixture.root, { model_selection_timeout_ms: 250 }),
      (error) => error?.code === "usage_credits_exhausted"
        && error?.phase === "model_selection"
        && error?.send_committed === false
    );
    assert.equal(fixture.fableClicks, 1);
    assert.equal(fixture.maxClicks, 0);
    assert.equal(credits.switchModels.clickCount, 0);
  } finally {
    globalThis.PointerEvent = previousPointerEvent;
    globalThis.MouseEvent = previousMouseEvent;
    globalThis.KeyboardEvent = previousKeyboardEvent;
  }
});

test("fake Claude model picker accepts Fable 5 Max without a Thinking control", async () => {
  const fixture = makeClaudeModelFixture();
  const previousPointerEvent = globalThis.PointerEvent;
  const previousMouseEvent = globalThis.MouseEvent;
  const previousKeyboardEvent = globalThis.KeyboardEvent;
  globalThis.PointerEvent = FakePointerEvent;
  globalThis.MouseEvent = FakeMouseEvent;
  globalThis.KeyboardEvent = FakeKeyboardEvent;
  try {
    const result = await configureModelState(fixture.root, { model_selection_timeout_ms: 25 });

    assert.equal(result.status, "selected");
    assert.equal(result.modelVerified, true);
    assert.equal(result.maxVerified, true);
    assert.equal(result.model_used, "Fable 5 Max");
  } finally {
    globalThis.PointerEvent = previousPointerEvent;
    globalThis.MouseEvent = previousMouseEvent;
    globalThis.KeyboardEvent = previousKeyboardEvent;
  }
});

test("fake Claude model picker waits for a delayed menu close before reopening", async () => {
  const fixture = makeClaudeModelFixture({ delayedSelectionClose: true });
  const previousPointerEvent = globalThis.PointerEvent;
  const previousMouseEvent = globalThis.MouseEvent;
  const previousKeyboardEvent = globalThis.KeyboardEvent;
  globalThis.PointerEvent = FakePointerEvent;
  globalThis.MouseEvent = FakeMouseEvent;
  globalThis.KeyboardEvent = FakeKeyboardEvent;
  try {
    const result = await configureModelState(fixture.root, { model_selection_timeout_ms: 250 });

    assert.equal(result.status, "selected");
    assert.equal(result.model_used, "Fable 5 Max");
    assert.equal(fixture.modelButton.getAttribute("aria-expanded"), "false");
  } finally {
    globalThis.PointerEvent = previousPointerEvent;
    globalThis.MouseEvent = previousMouseEvent;
    globalThis.KeyboardEvent = previousKeyboardEvent;
  }
});

test("fake Claude model picker preserves an already exact selection without clicking options", async () => {
  const fixture = makeClaudeModelFixture({ initiallyConfigured: true });
  const previousPointerEvent = globalThis.PointerEvent;
  const previousMouseEvent = globalThis.MouseEvent;
  const previousKeyboardEvent = globalThis.KeyboardEvent;
  globalThis.PointerEvent = FakePointerEvent;
  globalThis.MouseEvent = FakeMouseEvent;
  globalThis.KeyboardEvent = FakeKeyboardEvent;
  try {
    const result = await configureModelState(fixture.root, { model_selection_timeout_ms: 250 });

    assert.equal(result.status, "selected");
    assert.equal(result.model_used, "Fable 5 Max");
    assert.equal(fixture.fableClicks, 0);
    assert.equal(fixture.maxClicks, 0);
    assert.equal(fixture.modelButtonClicks, 0, "matching chip must skip the model menu");
    assert.equal(fixture.modelButton.getAttribute("aria-expanded"), "false");
  } finally {
    globalThis.PointerEvent = previousPointerEvent;
    globalThis.MouseEvent = previousMouseEvent;
    globalThis.KeyboardEvent = previousKeyboardEvent;
  }
});

test("fake Claude full and already-exact paths both return adapter-acceptable results", async () => {
  const fullSelection = makeClaudeModelFixture();
  const alreadyExact = makeClaudeModelFixture({ initiallyConfigured: true, ignoreEscape: true });
  const previousPointerEvent = globalThis.PointerEvent;
  const previousMouseEvent = globalThis.MouseEvent;
  const previousKeyboardEvent = globalThis.KeyboardEvent;
  globalThis.PointerEvent = FakePointerEvent;
  globalThis.MouseEvent = FakeMouseEvent;
  globalThis.KeyboardEvent = FakeKeyboardEvent;
  try {
    const fullResult = await configureModelState(fullSelection.root, { model_selection_timeout_ms: 250 });
    const exactResult = await configureModelState(alreadyExact.root, { model_selection_timeout_ms: 250 });

    assert.equal(claudeSiteAdapter.isAcceptableModelSelection(fullResult), true);
    assert.equal(claudeSiteAdapter.isAcceptableModelSelection(exactResult), true);
    assert.deepEqual(Object.keys(exactResult).sort(), Object.keys(fullResult).sort());
  } finally {
    globalThis.PointerEvent = previousPointerEvent;
    globalThis.MouseEvent = previousMouseEvent;
    globalThis.KeyboardEvent = previousKeyboardEvent;
  }
});

test("fake Claude missing Fable returns unavailable with live options", async () => {
  const fixture = makeClaudeModelFixture({ includeFable: false });
  const previousPointerEvent = globalThis.PointerEvent;
  const previousMouseEvent = globalThis.MouseEvent;
  const previousKeyboardEvent = globalThis.KeyboardEvent;
  globalThis.PointerEvent = FakePointerEvent;
  globalThis.MouseEvent = FakeMouseEvent;
  globalThis.KeyboardEvent = FakeKeyboardEvent;
  try {
    const result = await configureModelState(fixture.root, { model_selection_timeout_ms: 1 });

    assert.equal(result.status, "unavailable");
    assert.ok(result.options.includes("Sonnet 5"));
    assert.match(result.warning, /live options: Sonnet 5/);
    assert.equal(fixture.modelButton.getAttribute("aria-expanded"), "false");
  } finally {
    globalThis.PointerEvent = previousPointerEvent;
    globalThis.MouseEvent = previousMouseEvent;
    globalThis.KeyboardEvent = previousKeyboardEvent;
  }
});

test("fake Claude missing Max effort returns unavailable with live effort options", async () => {
  const fixture = makeClaudeModelFixture({ includeMax: false });
  const previousPointerEvent = globalThis.PointerEvent;
  const previousMouseEvent = globalThis.MouseEvent;
  const previousKeyboardEvent = globalThis.KeyboardEvent;
  globalThis.PointerEvent = FakePointerEvent;
  globalThis.MouseEvent = FakeMouseEvent;
  globalThis.KeyboardEvent = FakeKeyboardEvent;
  try {
    const result = await configureModelState(fixture.root, { model_selection_timeout_ms: 1 });

    assert.equal(result.status, "unavailable");
    assert.match(result.warning, /Max effort is unavailable; live effort options: High$/);
    assert.equal(fixture.maxClicks, 0);
    assert.equal(fixture.modelButton.getAttribute("aria-expanded"), "false");
  } finally {
    globalThis.PointerEvent = previousPointerEvent;
    globalThis.MouseEvent = previousMouseEvent;
    globalThis.KeyboardEvent = previousKeyboardEvent;
  }
});

test("fake Claude model picker never toggles a late-opening menu closed (gh-472)", async () => {
  // Field defect: openModelMenu retried with a second button.click() when the
  // menu did not open within the attempt budget; in a throttled hidden tab the
  // menu mounts just after that budget and the retry click toggled it closed.
  // Mirror the ChatGPT #469 fix: before any retry click, settle and re-read the
  // structural mounted-open signal (menuitemradio items OR aria-expanded),
  // then confirm with a second settle read.
  //
  // delayedOpenMs schedules the first open on a timer that lands just after
  // the attempt-0 wait (100ms) but inside the retry's settle window
  // (MODEL_MENU_SETTLE_MS=300ms); a second click while the open is pending
  // cancels it (toggle-close). Without the fix the retry cancels the pending
  // open and configureModelState dies with "did not open within 100ms".
  const fixture = makeClaudeModelFixture({ delayedOpenMs: 110 });
  const previousPointerEvent = globalThis.PointerEvent;
  const previousMouseEvent = globalThis.MouseEvent;
  const previousKeyboardEvent = globalThis.KeyboardEvent;
  globalThis.PointerEvent = FakePointerEvent;
  globalThis.MouseEvent = FakeMouseEvent;
  globalThis.KeyboardEvent = FakeKeyboardEvent;
  try {
    const result = await configureModelState(fixture.root, { model_selection_timeout_ms: 100 });

    assert.equal(result.status, "selected", JSON.stringify(result));
    assert.equal(result.model_used, "Fable 5 Max");
    // configureModelState calls openModelMenu three times (open, reopen for
    // effort, reopen for verification); each issues exactly one click. Without
    // the fix the first call retries and cancels the pending open, so the run
    // dies before reaching the later calls.
    assert.equal(fixture.modelButtonClicks, 3, "no openModelMenu call may retry-click a mounted-open trigger");
  } finally {
    globalThis.PointerEvent = previousPointerEvent;
    globalThis.MouseEvent = previousMouseEvent;
    globalThis.KeyboardEvent = previousKeyboardEvent;
  }
});

// Live 2026-12-07: the Base UI trigger ignores a plain click(). Its pointer
// sequence must include the trailing click when no menu items mounted on press.
test("fake Claude model picker completes the pointer fallback with a click", async () => {
  const fixture = makeClaudeModelFixture({ requiresPointerSequence: true });
  const previousPointerEvent = globalThis.PointerEvent;
  const previousMouseEvent = globalThis.MouseEvent;
  const previousKeyboardEvent = globalThis.KeyboardEvent;
  globalThis.PointerEvent = FakePointerEvent;
  globalThis.MouseEvent = FakeMouseEvent;
  globalThis.KeyboardEvent = FakeKeyboardEvent;
  try {
    const result = await configureModelState(fixture.root, { model_selection_timeout_ms: 100 });

    assert.equal(result.status, "selected", JSON.stringify(result));
    assert.equal(result.model_used, "Fable 5 Max");
    assert.equal(fixture.modelButtonClicks, 6, "plain click plus pointer-sequence click for each opening");
  } finally {
    globalThis.PointerEvent = previousPointerEvent;
    globalThis.MouseEvent = previousMouseEvent;
    globalThis.KeyboardEvent = previousKeyboardEvent;
  }
});

test("fake Claude model picker requires the user to acknowledge the Auto notice", async () => {
  const fixture = makeClaudeModelFixture({ requiresDraftAcknowledgement: true });

  await assert.rejects(
    configureModelState(fixture.root, { model_selection_timeout_ms: 100 }),
    (error) => error?.code === "manual_handoff"
      && error?.phase === "model_selection"
      && error?.side_effect_started === false
      && /acknowledge yourself/.test(error?.message ?? "")
  );
  assert.equal(fixture.noticeAcknowledged, false);
  assert.equal(fixture.modelButtonClicks, 0);
});

test("fake Claude matching chip does not bypass the required Auto notice acknowledgement", async () => {
  const fixture = makeClaudeModelFixture({ initiallyConfigured: true, requiresDraftAcknowledgement: true });

  await assert.rejects(
    configureModelState(fixture.root, { model_selection_timeout_ms: 100 }),
    (error) => error?.code === "manual_handoff"
      && error?.phase === "model_selection"
      && error?.side_effect_started === false
      && /acknowledge yourself/.test(error?.message ?? "")
  );
  assert.equal(fixture.noticeAcknowledged, false);
  assert.equal(fixture.modelButtonClicks, 0);
});

test("fake Claude chip-only proof requires a closed picker", async () => {
  const fixture = makeClaudeModelFixture({ initiallyConfigured: true });
  fixture.modelButton.click();
  const previousPointerEvent = globalThis.PointerEvent;
  const previousMouseEvent = globalThis.MouseEvent;
  const previousKeyboardEvent = globalThis.KeyboardEvent;
  globalThis.PointerEvent = FakePointerEvent;
  globalThis.MouseEvent = FakeMouseEvent;
  globalThis.KeyboardEvent = FakeKeyboardEvent;
  try {
    const result = await configureModelState(fixture.root, { model_selection_timeout_ms: 100 });

    assert.equal(result.status, "selected", JSON.stringify(result));
    assert.equal(result.model_proof_kind, null, "an open picker must use the full checked-radio proof");
    assert.equal(result.modelVerified, true);
    assert.equal(result.maxVerified, true);
    assert.equal(result.menuClosed, true);
    assert.equal(claudeSiteAdapter.isAcceptableModelSelection(result), true);
  } finally {
    globalThis.PointerEvent = previousPointerEvent;
    globalThis.MouseEvent = previousMouseEvent;
    globalThis.KeyboardEvent = previousKeyboardEvent;
  }
});

test("fake Claude chip-only proof requires exact chip text in the driver and adapter", async () => {
  const fixture = makeClaudeModelFixture({ initiallyConfigured: true, initialChip: "Fable 5.2 Max Something" });
  const previousPointerEvent = globalThis.PointerEvent;
  const previousMouseEvent = globalThis.MouseEvent;
  const previousKeyboardEvent = globalThis.KeyboardEvent;
  globalThis.PointerEvent = FakePointerEvent;
  globalThis.MouseEvent = FakeMouseEvent;
  globalThis.KeyboardEvent = FakeKeyboardEvent;
  try {
    const result = await configureModelState(fixture.root, { model_selection_timeout_ms: 100 });

    assert.equal(result.status, "selected", JSON.stringify(result));
    assert.equal(result.model_proof_kind, null, "a suffixed chip must not produce chip-only proof");
    const chipSelection = {
      status: "selected",
      requested_model: "fable-5-max",
      model_used: "Fable 5 Max",
      model_proof_kind: "chip_fable_5_2_max",
      modelChip: "Fable 5.2 Max Something",
      menuClosed: true,
      modelVerified: false,
      maxVerified: false
    };
    assert.equal(claudeSiteAdapter.isAcceptableModelSelection(chipSelection), false);
    assert.equal(claudeSiteAdapter.isAcceptableModelSelection({
      ...chipSelection,
      modelChip: "Fable 5.2 Max"
    }), true);
  } finally {
    globalThis.PointerEvent = previousPointerEvent;
    globalThis.MouseEvent = previousMouseEvent;
    globalThis.KeyboardEvent = previousKeyboardEvent;
  }
});

test("fake Claude model picker does not treat an older Fable chip as current", async () => {
  const fixture = makeClaudeModelFixture({ initiallyConfigured: true, initialChip: "Fable 5.1 Max" });
  const previousPointerEvent = globalThis.PointerEvent;
  const previousMouseEvent = globalThis.MouseEvent;
  const previousKeyboardEvent = globalThis.KeyboardEvent;
  globalThis.PointerEvent = FakePointerEvent;
  globalThis.MouseEvent = FakeMouseEvent;
  globalThis.KeyboardEvent = FakeKeyboardEvent;
  try {
    const result = await configureModelState(fixture.root, { model_selection_timeout_ms: 100 });

    assert.equal(result.status, "selected", JSON.stringify(result));
    assert.ok(fixture.modelButtonClicks > 0, "older chip must open and prove the picker selection");
    assert.ok(fixture.noticeAcknowledged === false);
  } finally {
    globalThis.PointerEvent = previousPointerEvent;
    globalThis.MouseEvent = previousMouseEvent;
    globalThis.KeyboardEvent = previousKeyboardEvent;
  }
});

test("Claude model picker selects Fable 5 Max in the 2026-11-02 Base UI menu (yz-ejp)", async () => {
  // Field defect yz-ejp: claude.ai dropped the effort-menu-trigger and
  // effort-option-max testids; model_selection timed out after 10000ms.
  // The model menu is the captured markup. The effort submenu was not captured
  // (it mounts only on hover), so its markup here is an assumption: plain
  // menuitemradio rows without testids.
  const menuHtml = await readFile(
    new URL("./fixtures/claude-picker/model-menu-2026-11-02.html", import.meta.url),
    "utf8"
  );
  const dom = new JSDOM(`<!doctype html><body>
    <button data-testid="model-selector-dropdown" aria-haspopup="menu" aria-expanded="false">Fable 5.1 Medium</button>
    ${menuHtml}</body>`);
  const { window } = dom;
  const document = window.document;
  // jsdom has no layout. Worst case: the retained closed menu still has rects,
  // but its items do not respond.
  window.Element.prototype.getClientRects = function getClientRects() {
    return this.closest("[hidden]") ? [] : [{}];
  };
  const trigger = document.querySelector("[data-testid='model-selector-dropdown']");
  const menu = document.querySelector("[data-cds='ModelSelector']");
  const effort = Array.from(menu.querySelectorAll("[role='menuitem']"))
    .find((item) => item.textContent.startsWith("Effort"));
  let level = "Medium";
  const setOpen = (open) => {
    trigger.setAttribute("aria-expanded", String(open));
    menu.toggleAttribute("data-closed", !open);
    menu.toggleAttribute("data-open", open);
    if (!open) document.querySelector("[data-yoetz-test='effort-submenu']")?.remove();
  };
  trigger.addEventListener("click", () => setOpen(trigger.getAttribute("aria-expanded") !== "true"));
  document.addEventListener("keydown", (event) => event.key === "Escape" && setOpen(false));
  const closed = () => menu.hasAttribute("data-closed");
  effort.addEventListener("pointerenter", () => {
    if (closed() || document.querySelector("[data-yoetz-test='effort-submenu']")) return;
    const submenu = document.createElement("div");
    submenu.setAttribute("role", "menu");
    submenu.setAttribute("data-yoetz-test", "effort-submenu");
    for (const name of ["Low", "Medium", "High", "Max"]) {
      const option = document.createElement("div");
      option.setAttribute("role", "menuitemradio");
      option.setAttribute("aria-checked", String(name === level));
      option.textContent = name;
      option.addEventListener("click", () => {
        level = name;
        trigger.textContent = `Fable 5.1 ${level}`;
        setOpen(false);
      });
      submenu.append(option);
    }
    document.body.append(submenu);
  });
  for (const model of menu.querySelectorAll("[data-model-id]")) {
    model.addEventListener("click", () => {
      if (closed()) return;
      for (const other of menu.querySelectorAll("[data-model-id]")) {
        other.setAttribute("aria-checked", String(other === model));
      }
      setOpen(false);
    });
  }
  const previousPointerEvent = globalThis.PointerEvent;
  const previousMouseEvent = globalThis.MouseEvent;
  globalThis.PointerEvent = window.PointerEvent;
  globalThis.MouseEvent = window.MouseEvent;
  try {
    const result = await configureModelState(document, { model_selection_timeout_ms: 500 });

    assert.equal(result.status, "selected", result.warning ?? JSON.stringify(result));
    assert.equal(result.modelVerified, true);
    assert.equal(result.maxVerified, true);
    assert.equal(trigger.textContent, "Fable 5.1 Max");
    assert.equal(claudeSiteAdapter.isAcceptableModelSelection(result), true);
  } finally {
    globalThis.PointerEvent = previousPointerEvent;
    globalThis.MouseEvent = previousMouseEvent;
  }
});

test("fake Claude Thinking row keeps the response non-final until tool use and streaming stop", () => {
  const page = fakeClaudePage({
    text: "Searching the attached marker file",
    streaming: true,
    copy: true,
    thinking: true
  });

  const interim = extractResponse(page.root);
  assert.equal(interim.is_generating, true);
  assert.equal(claudeSiteAdapter.completion.hasFinalAssistantAffordance(interim), false);

  page.assistant.streaming = false;
  page.assistant.thinking = false;
  page.body.textContent = "Found marker FILE-42. Final answer complete.";
  page.body.innerText = page.body.textContent;
  const complete = extractResponse(page.root);
  assert.equal(complete.is_generating, false);
  assert.equal(complete.text, "Found marker FILE-42. Final answer complete.");
  assert.equal(claudeSiteAdapter.completion.hasFinalAssistantAffordance(complete), true);
});

test("fake Claude extraction excludes collapsed thinking status text from the answer", () => {
  const answer = "Final answer without thinking chrome.";
  const contaminated = [
    "Thinking about concerns with this request",
    "Thinking about concerns with this request",
    "⌄",
    answer
  ].join("\n");
  const page = fakeClaudePage({ text: contaminated, streaming: false, copy: true });
  page.body.cloneNode = () => {
    let text = contaminated;
    return {
      get innerText() {
        return text;
      },
      get textContent() {
        return text;
      },
      querySelectorAll(selector) {
        return selector === "button[class*='group/status']"
          ? [{ remove: () => { text = answer; } }]
          : [];
      }
    };
  };

  const extraction = extractResponse(page.root);

  assert.equal(extraction.text, answer);
});

test("fake Claude extraction excludes a duplicated collapsed thinking subtree", () => {
  const caption = "Scrutinizing verification request authenticity and token protocol";
  const answer = "YOETZ-EXT-VERIFY-20260719-QOPHET";
  const contaminated = `${caption}${answer}`;
  const page = fakeClaudePage({ text: contaminated, streaming: false, copy: true });
  page.body.cloneNode = () => fakeClaudeThinkingClone({
    statusCaption: caption,
    hiddenCaption: caption,
    answer
  });

  const extraction = extractResponse(page.root);

  assert.equal(extraction.text, answer);
});

test("fake Claude extraction excludes a thinking subtree when its hidden caption differs by punctuation", () => {
  const statusCaption = "Thinking about acknowledging a direct instruction request.";
  const hiddenCaption = "Thinking about acknowledging a direct instruction request";
  const answer = "ACK";
  const contaminated = `${hiddenCaption}${answer}`;
  const page = fakeClaudePage({ text: contaminated, streaming: false, copy: true });
  page.body.cloneNode = () => fakeClaudeThinkingClone({
    statusCaption,
    hiddenCaption,
    answer
  });

  const extraction = extractResponse(page.root);

  assert.equal(extraction.text, answer);
});

test("fake Claude extraction excludes a thinking subtree with a duration badge", () => {
  const statusCaption = "Thinking about acknowledging a direct instruction request 12s";
  const hiddenCaption = "Thinking about acknowledging a direct instruction request";
  const answer = "ACK";
  const contaminated = `${hiddenCaption}${answer}`;
  const page = fakeClaudePage({ text: contaminated, streaming: false, copy: true });
  page.body.cloneNode = () => fakeClaudeThinkingClone({
    statusCaption,
    hiddenCaption,
    answer
  });

  const extraction = extractResponse(page.root);

  assert.equal(extraction.text, answer);
});

test("fake Claude unmatched thinking layout removes only the status button and preserves answer text", () => {
  const caption = "Thinking layout changed";
  const answer = "ACK";
  const page = fakeClaudePage({ text: `${caption}${answer}`, streaming: false, copy: true });
  page.body.cloneNode = () => {
    let text = `${caption}\n${answer}`;
    const unsafeParent = {
      getAttribute() {
        return "";
      },
      remove() {
        text = "";
      }
    };
    const statusRow = {
      parentElement: unsafeParent,
      getAttribute() {
        return "group/status";
      },
      remove() {
        text = answer;
      }
    };
    return {
      get innerText() {
        return text;
      },
      get textContent() {
        return text;
      },
      querySelectorAll(selector) {
        return selector === "button[class*='group/status']" ? [statusRow] : [];
      }
    };
  };

  const extraction = extractResponse(page.root);

  assert.equal(extraction.text, answer);
});

test("fake Claude extraction fails closed when final controls are not scoped to the answer", () => {
  const page = fakeClaudePage({ text: "", streaming: false, copy: false });
  page.root.body.innerText = "possibly clipped page text";
  page.root.body.textContent = page.root.body.innerText;
  page.globalCopy = [{}];

  const extraction = extractResponse(page.root);

  assert.equal(extraction.method, "none");
  assert.equal(extraction.text, "");
  assert.equal(extraction.copy_button_count, 1);
  assert.equal(extraction.has_copy_button, false);
  assert.equal(claudeSiteAdapter.completion.hasFinalAssistantAffordance(extraction), false);
});

test("Claude extraction reads the 2026-11-02 assistant turn as a final answer (yz-ejp)", async () => {
  // Field defect yz-ejp, runs 20261102T145140Z_b280b5 and
  // 20261102T145413Z_bd3993: Claude answered, but .font-claude-response and
  // action-bar-copy were gone, so the recipe waited forever (method=none).
  const turnHtml = await readFile(
    new URL("./fixtures/claude-conversation/assistant-turn-2026-11-02.html", import.meta.url),
    "utf8"
  );
  const page = new JSDOM(`<!doctype html><body>${turnHtml}</body>`).window.document;

  const extraction = extractResponse(page);

  assert.equal(extraction.method, "assistant_dom");
  assert.equal(extraction.text, "Attached files: part1.md and part2.md.\nCode words: amber, cobalt.");
  assert.equal(extraction.has_copy_button, true);
  assert.equal(claudeSiteAdapter.completion.hasFinalAssistantAffordance(extraction), true);
});

test("fake Claude completed scoped answer does not require a hover-only copy button", () => {
  const page = fakeClaudePage({ text: "complete without hover", streaming: false, copy: false });

  const extraction = extractResponse(page.root);

  assert.equal(extraction.method, "assistant_dom");
  assert.equal(extraction.has_copy_button, false);
  assert.equal(claudeSiteAdapter.completion.hasFinalAssistantAffordance(extraction), true);
  assert.equal(claudeSiteAdapter.completion.finalAffordanceRequiresStableIdle, true);
});

test("fake Claude reports a non-streaming last turn while a global stop keeps extraction fail-closed", () => {
  const page = fakeClaudePage({
    text: "complete-looking response with a persistent stop control",
    streaming: false,
    copy: false,
    stop: true
  });

  const extraction = extractResponse(page.root);

  assert.equal(extraction.has_copy_button, false);
  assert.equal(extraction.is_generating, true);
  assert.deepEqual(extraction.diagnostics.finality, {
    last_turn_streaming: "false"
  });
  assert.equal(extraction.diagnostics.counts.scoped_copy_buttons, 0);
  assert.equal(extraction.diagnostics.counts.stop_controls, 1);
  assert.equal(claudeSiteAdapter.completion.hasFinalAssistantAffordance(extraction), false);
});

test("fake Claude rejects disconnected user nodes for assistant freshness", () => {
  const page = fakeClaudePage({ text: "answer", streaming: false, copy: false });
  page.user.compareDocumentPosition = () => 37;

  const extraction = extractResponse(page.root);

  assert.equal(extraction.preceding_user_count, 0);
});

test("fake Claude extraction reports artifact cards from only the final assistant root", () => {
  const finalArtifact = fakeArtifactCard("Release plan / Document · MD / Download");
  const finalPage = fakeClaudePage({
    text: "Chat summary",
    streaming: false,
    copy: true,
    artifacts: [finalArtifact]
  });

  assert.deepEqual(extractResponse(finalPage.root).artifact_blocks, {
    count: 1,
    titles: ["Release plan / Document · MD / Download"]
  });

  const resumedPage = fakeClaudePage({
    text: "Current answer",
    streaming: false,
    copy: true
  });
  resumedPage.root.querySelectorAll = (selector) => {
    if (selector === "[data-is-streaming]") {
      return [
        fakeClaudeAssistant({ text: "Earlier answer", artifacts: [finalArtifact] }),
        resumedPage.assistant
      ];
    }
    if (selector === "[data-testid='action-bar-copy'], [data-testid='message-actions'] button[aria-label='Copy']:not([data-testid='user-message-copy'])") return resumedPage.globalCopy;
    if (selector === "button[aria-label='Stop response']") return [];
    if (selector === "button[class*='group/status']") return [];
    if (selector === "[data-testid='user-message']") return [];
    return [];
  };

  assert.deepEqual(extractResponse(resumedPage.root).artifact_blocks, {
    count: 0,
    titles: []
  });
});

test("fake Claude artifact detection survives an open side panel and stays silent without a card", () => {
  const page = fakeClaudePage({
    text: "Chat summary",
    streaming: false,
    copy: true,
    artifacts: [fakeArtifactCard("Open deliverable")]
  });
  page.root.body.innerText = "Chat summary\nOpen side panel body";
  page.root.body.textContent = page.root.body.innerText;

  assert.deepEqual(extractResponse(page.root).artifact_blocks, {
    count: 1,
    titles: ["Open deliverable"]
  });

  const noArtifact = fakeClaudePage({
    text: "Plain answer",
    streaming: false,
    copy: true
  });
  assert.deepEqual(extractResponse(noArtifact.root).artifact_blocks, {
    count: 0,
    titles: []
  });
});

test("fake Claude conversation loader preserves changed and unavailable taxonomy", async () => {
  const originalLocation = globalThis.location;
  const requested = "123e4567-e89b-12d3-a456-426614174000";
  const different = "123e4567-e89b-12d3-a456-426614174001";
  try {
    globalThis.location = {
      pathname: `/chat/${different}`,
      href: `https://claude.ai/chat/${different}`
    };
    await assert.rejects(
      ensureConversationLoaded(fakeConversationRoot(""), requested, { timeoutMs: 1 }),
      (error) => error?.code === "conversation_changed"
        && error?.requested_conversation_id === requested
        && error?.current_conversation_id === different
    );

    globalThis.location = {
      pathname: `/chat/${requested}`,
      href: `https://claude.ai/chat/${requested}`
    };
    await assert.rejects(
      ensureConversationLoaded(
        fakeConversationRoot("This conversation is unavailable. You do not have access."),
        requested,
        { timeoutMs: 1 }
      ),
      (error) => error?.code === "conversation_unavailable"
        && error?.requested_conversation_id === requested
    );
  } finally {
    globalThis.location = originalLocation;
  }
});

test("fake Claude model acceptance requires Fable 5 and Max together", () => {
  const selected = {
    status: "selected",
    requested_model: "fable-5-max",
    model_used: "Fable 5 Max",
    modelVerified: true,
    maxVerified: true
  };
  assert.equal(claudeSiteAdapter.isAcceptableModelSelection(selected), true);
  for (const field of ["modelVerified", "maxVerified"]) {
    assert.equal(
      claudeSiteAdapter.isAcceptableModelSelection({ ...selected, [field]: false }),
      false,
      field
    );
  }
});

function fakeClaudePage({
  text,
  streaming,
  copy,
  thinking = false,
  artifacts = [],
  stop = false
}) {
  const body = { innerText: text, textContent: text };
  const copyButton = {};
  const page = {
    globalCopy: copy ? [copyButton] : []
  };
  const turn = {
    querySelectorAll(selector) {
      return selector === "[data-testid='action-bar-copy'], [data-testid='message-actions'] button[aria-label='Copy']:not([data-testid='user-message-copy'])" && copy ? [copyButton] : [];
    }
  };
  const assistant = fakeClaudeAssistant({ text, streaming, thinking, artifacts, body, turn });
  const user = {
    compareDocumentPosition(target) {
      return target === assistant ? 4 : 0;
    }
  };
  const root = {
    body: { innerText: text, textContent: text },
    querySelector(selector) {
      if (selector === "button[aria-label='Stop response']") return stop ? {} : null;
      return null;
    },
    querySelectorAll(selector) {
      if (selector === "[data-is-streaming]") {
        return [assistant];
      }
      if (selector === "[data-testid='action-bar-copy'], [data-testid='message-actions'] button[aria-label='Copy']:not([data-testid='user-message-copy'])") return page.globalCopy;
      if (selector === "button[aria-label='Stop response']") return stop ? [{}] : [];
      if (selector === "button[class*='group/status']") return thinking ? [{}] : [];
      if (selector === "[data-testid='user-message']") return [user];
      return [];
    }
  };
  page.root = root;
  page.assistant = assistant;
  page.user = user;
  page.body = body;
  return page;
}

function fakeClaudeThinkingClone({ statusCaption, hiddenCaption, answer }) {
  let text = `${statusCaption}\n${hiddenCaption}\n${answer}`;
  const contaminated = `${hiddenCaption}${answer}`;
  const statusSubtree = {
    getAttribute(name) {
      return name === "class" ? "row-start-1 col-start-1 min-w-0" : null;
    },
    remove() {
      text = answer;
    }
  };
  const statusControl = {
    parentElement: statusSubtree,
    getAttribute() {
      return "";
    },
    remove() {
      text = contaminated;
    }
  };
  const statusRow = {
    parentElement: statusControl,
    innerText: statusCaption,
    textContent: statusCaption,
    getAttribute() {
      return "group/status";
    },
    remove() {
      text = contaminated;
    }
  };
  return {
    get innerText() {
      return text;
    },
    get textContent() {
      return text;
    },
    querySelectorAll(selector) {
      return selector === "button[class*='group/status']" ? [statusRow] : [];
    }
  };
}

function fakeClaudeAssistant({
  text,
  streaming = false,
  thinking = false,
  artifacts = [],
  body = { innerText: text, textContent: text },
  turn = { querySelectorAll: () => [] }
}) {
  return {
    streaming,
    thinking,
    getAttribute(name) {
      return name === "data-is-streaming" ? String(this.streaming) : null;
    },
    querySelector(selector) {
      if (selector === ".font-claude-response") return body;
      if (selector === "button[class*='group/status']") return this.thinking ? {} : null;
      return null;
    },
    querySelectorAll(selector) {
      return selector === "[class*='group/artifact-block']" ? artifacts : [];
    },
    closest() {
      return turn;
    }
  };
}

function fakeArtifactCard(title) {
  return { innerText: title, textContent: title };
}

class FakeDataTransfer {
  constructor() {
    this.files = [];
    this.items = { add: (file) => this.files.push(file) };
  }
}

class FakePointerEvent extends Event {
  constructor(type, init = {}) {
    super(type, init);
    this.pointerType = init.pointerType;
    this.pointerId = init.pointerId;
    this.clientX = init.clientX;
    this.clientY = init.clientY;
  }
}

class FakeMouseEvent extends Event {
  constructor(type, init = {}) {
    super(type, init);
    this.clientX = init.clientX;
    this.clientY = init.clientY;
  }
}

class FakeKeyboardEvent extends Event {
  constructor(type, init = {}) {
    super(type, init);
    this.key = init.key;
    this.code = init.code;
  }
}

function makeClaudeModelFixture({
  includeFable = true,
  includeMax = true,
  delayedSelectionClose = false,
  ignoreEscape = false,
  initiallyConfigured = false,
  offscreenFable = false,
  delayedOpenMs = 0,
  initialChip = null,
  requiresPointerSequence = false,
  requiresDraftAcknowledgement = false
} = {}) {
  let menuOpen = false;
  let effortHovered = false;
  let hoverEvents = 0;
  let sawMousePointer = false;
  let fableClicks = 0;
  let maxClicks = 0;
  let modelButtonClicks = 0;
  let draftNotice = null;
  let noticeAcknowledged = false;
  // Late-open simulation (gh-472): the first click on a closed trigger
  // schedules the open on a timer instead of toggling synchronously, modelling
  // a throttled hidden tab where the menu mounts just after the bounded wait
  // times out. A second click while the open is pending cancels it (the
  // trailing click toggles a mounted-open menu closed). Later clicks toggle
  // synchronously so the rest of the configureModelState flow works.
  let pendingOpenTimer = null;
  let firstClickDelayed = delayedOpenMs > 0;

  const control = (attrs, text, onClick = () => {}) => ({
    attrs: { ...attrs },
    innerText: text,
    textContent: text,
    parentElement: null,
    getAttribute(name) {
      return this.attrs[name] ?? null;
    },
    setAttribute(name, value) {
      this.attrs[name] = String(value);
    },
    getClientRects() {
      return [{}];
    },
    getBoundingClientRect() {
      return { left: 10, top: 20, width: 40, height: 20 };
    },
    closest() {
      return null;
    },
    click() {
      onClick(this);
    },
    dispatchEvent(event) {
      if (event.type.startsWith("pointer")) {
        hoverEvents += 1;
        if (event.pointerType === "mouse" && event.pointerId === 1 && event.clientX > 0 && event.clientY > 0) {
          sawMousePointer = true;
          effortHovered = true;
        }
      }
      if (event.type === "keydown" && event.key === "Escape" && !ignoreEscape) {
        menuOpen = false;
        modelButton.setAttribute("aria-expanded", "false");
      }
      if (event.type === "click") onClick(this, event);
      return true;
    }
  });

  const modelButton = control(
    { "data-testid": "model-selector-dropdown", "aria-expanded": "false" },
    initialChip ?? (initiallyConfigured ? "Fable 5.2 Max" : "Sonnet 5 High"),
    (_element, event) => {
      modelButtonClicks += 1;
      if (draftNotice || (requiresPointerSequence
        && (!event || event.clientX <= 0 || event.clientY <= 0))) return;
      if (modelButton.getAttribute("aria-expanded") === "true") {
        menuOpen = false;
        effortHovered = false;
        modelButton.setAttribute("aria-expanded", "false");
        return;
      }
      // First click in a delayed-open fixture schedules the open on a timer;
      // a second click while the open is pending cancels it (toggle-close).
      if (firstClickDelayed && pendingOpenTimer === null) {
        const open = () => {
          pendingOpenTimer = null;
          menuOpen = true;
          effortHovered = false;
          modelButton.setAttribute("aria-expanded", "true");
        };
        pendingOpenTimer = setTimeout(open, delayedOpenMs);
        firstClickDelayed = false;
        return;
      }
      if (pendingOpenTimer !== null) {
        clearTimeout(pendingOpenTimer);
        pendingOpenTimer = null;
        firstClickDelayed = false;
        return;
      }
      menuOpen = true;
      effortHovered = false;
      modelButton.setAttribute("aria-expanded", "true");
    }
  );
  const closeAfterSelection = () => {
    menuOpen = false;
    const markClosed = () => modelButton.setAttribute("aria-expanded", "false");
    if (delayedSelectionClose) {
      setTimeout(markClosed, 10);
    } else {
      markClosed();
    }
  };
  const fable = control({ role: "menuitemradio", "data-model-id": "claude-fable-5", "aria-checked": initiallyConfigured ? "true" : "false" }, "Fable 5", (element) => {
    fableClicks += 1;
    element.setAttribute("aria-checked", "true");
    modelButton.innerText = "Fable 5 High";
    modelButton.textContent = modelButton.innerText;
    closeAfterSelection();
  });
  if (offscreenFable) {
    fable.getBoundingClientRect = () => ({
      left: 10,
      top: 900,
      right: 50,
      bottom: 920,
      width: 40,
      height: 20
    });
  }
  const sonnet = control({ role: "menuitemradio", "data-model-id": "claude-sonnet-5", "aria-checked": includeFable ? "false" : "true" }, "Sonnet 5");
  const effort = control({ role: "menuitem", "aria-haspopup": "menu" }, "Effort High");
  const high = control({ role: "menuitemradio", "aria-checked": "false" }, "High");
  const max = control({ role: "menuitemradio", "aria-checked": initiallyConfigured ? "true" : "false" }, "Max", (element) => {
    maxClicks += 1;
    element.setAttribute("aria-checked", "true");
    modelButton.innerText = "Fable 5 Max";
    modelButton.textContent = modelButton.innerText;
    effortHovered = false;
    closeAfterSelection();
  });
  const acknowledge = control({}, "I acknowledge", () => {
    draftNotice = null;
    noticeAcknowledged = true;
  });
  draftNotice = requiresDraftAcknowledgement
    ? { querySelectorAll: (selector) => selector === "button" ? [acknowledge] : [] }
    : null;
  const root = {
    activeElement: modelButton,
    defaultView: { KeyboardEvent: FakeKeyboardEvent },
    querySelector(selector) {
      if (selector === "[data-testid='model-selector-dropdown']") return modelButton;
      if (selector === "[data-draft-notice]") return draftNotice;
      return null;
    },
    querySelectorAll(selector) {
      if (!menuOpen) return [];
      const effortLevels = effortHovered ? [high, includeMax ? max : null] : [];
      if (selector === "[role='menuitemradio']") {
        return [includeFable ? fable : null, sonnet, ...effortLevels].filter(Boolean);
      }
      if (selector === "[role='menuitem'][aria-haspopup='menu'], [data-testid='effort-menu-trigger']") {
        return [effort];
      }
      if (selector === "[role='menuitemradio'][aria-checked='true']") {
        return [fable, sonnet, includeMax ? max : null]
          .filter((element) => element?.getAttribute("aria-checked") === "true");
      }
      if (selector === "[role='menuitem'], [role='menuitemradio'], button, [role='switch']") {
        return [
          includeFable ? fable : null,
          sonnet,
          effort,
          ...effortLevels
        ].filter(Boolean);
      }
      return [];
    }
  };

  Object.defineProperties(root, {
    hoverEvents: { get: () => hoverEvents },
    sawMousePointer: { get: () => sawMousePointer }
  });
  return {
    root,
    modelButton,
    get fableClicks() { return fableClicks; },
    get maxClicks() { return maxClicks; },
    get modelButtonClicks() { return modelButtonClicks; },
    get noticeAcknowledged() { return noticeAcknowledged; },
    get hoverEvents() { return hoverEvents; },
    get sawMousePointer() { return sawMousePointer; }
  };
}

function fakeConversationRoot(text) {
  return {
    title: "Claude",
    body: { innerText: text, textContent: text },
    querySelector() {
      return null;
    }
  };
}
