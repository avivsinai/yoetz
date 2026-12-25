import assert from "node:assert/strict";
import test from "node:test";
import {
  chatgptConversationJobUrl,
  chatgptJobUrl,
  classifyManualHandoff,
  classifyWaitManualHandoff,
  ensureConversationLoaded,
  ensureFreshChat,
  findAuthenticatedComposer,
  findComposer,
  insertPrompt,
  manualHandoffContext,
  normalizeText,
  ownedWindowName,
  parseOwnedWindowName,
  rateLimitedHandoff,
  dismissRateLimitModal,
  rateLimitModalOpen,
  clickSend,
  isResponseGenerating,
  extractResponse,
  isContentPolicyFlagged
} from "../src/chatgpt-dom.js";
import { chatgptSiteAdapter } from "../src/sites/chatgpt.js";
import { claudeSiteAdapter } from "../src/sites/claude.js";
import { JSDOM } from "jsdom";
import { readFileSync } from "node:fs";

test("ownedWindowName round trips run and job ids", () => {
  const job = { run_id: "run_abc", job_id: "job_xyz" };
  assert.deepEqual(parseOwnedWindowName(ownedWindowName(job)), job);
  assert.equal(parseOwnedWindowName("not-yoetz"), null);
});

test("ownedWindowName binds workspace and ownership nonce when present", () => {
  const job = {
    run_id: "run_abc",
    job_id: "job_xyz",
    workspace_id: "workspace_/release",
    ownership_nonce: "nonce-123"
  };
  assert.deepEqual(parseOwnedWindowName(ownedWindowName(job)), job);
});

test("chatgptJobUrl scopes jobs to chatgpt.com with a Yoetz marker", () => {
  assert.equal(chatgptJobUrl("run 1"), "https://chatgpt.com/?_yoetz=run+1");
});

test("chatgptConversationJobUrl scopes resume jobs to a canonical conversation with a Yoetz marker", () => {
  assert.equal(
    chatgptConversationJobUrl("conv-123", "run 1"),
    "https://chatgpt.com/c/conv-123?_yoetz=run+1"
  );
});

test("classifyManualHandoff detects login, challenge, and rate limits", () => {
  assert.equal(classifyManualHandoff({ url: "https://chatgpt.com/auth/login" }).state, "login_required");
  assert.equal(classifyManualHandoff({ text: "Verify you are human" }).state, "challenge_required");
  assert.equal(classifyManualHandoff({ text: "Too many requests, try again later" }).state, "rate_limited");
  assert.equal(classifyManualHandoff({ text: "Message ChatGPT" }), null);
});

test("classifyManualHandoff classifies a usage-limit wall as usage_limit_reached, not challenge_required", () => {
  // gh-496 / yz-728: an authenticated ChatGPT Work surface hit by the
  // Enterprise/Team monthly usage cap was misclassified as challenge_required
  // because the sidebar carried a "security check" nav item. The usage-limit
  // check runs before the challenge check and carries the remaining-percent
  // text. Fixture text copied from the live run-b53b19 inspect JSON (no /tmp
  // dependency).
  const usageLimitText = [
    "Security Review",
    "Adversarial Design Review",
    "Monthly usage limit",
    "0% remaining",
    "Increase monthly limit",
    "taboola-enterprise",
    "Enterprise",
    "Chat",
    "Work",
    "What should we work on?",
    "Usage limit reached",
    "You can keep using basic ChatGPT features or request a limit increase from your workspace admin to use more advanced features.",
    "Request Increase",
    "GPT-5.6 Luna",
    "Medium"
  ].join("\n");
  const handoff = classifyManualHandoff({
    url: "https://chatgpt.com/?_yoetz=run_b53b19",
    title: "ChatGPT",
    text: usageLimitText
  });
  assert.equal(handoff.state, "usage_limit_reached");
  assert.match(handoff.message, /0% remaining/);
});

test("classifyManualHandoff does not classify a healthy usage widget as usage_limit_reached", () => {
  // gh-496 r1: an Enterprise account carries a "Monthly usage limit —
  // 43% remaining / Increase monthly limit" usage widget while perfectly
  // usable. Only the wall-up signals ("Usage limit reached" / "0% remaining")
  // trigger; the widget strings alone must return null.
  const healthyWidgetText = [
    "Security Review",
    "Monthly usage limit",
    "43% remaining",
    "Increase monthly limit",
    "What should we work on?",
    "GPT-5.6 Luna",
    "Medium"
  ].join("\n");
  assert.equal(
    classifyManualHandoff({
      url: "https://chatgpt.com/c/abc",
      title: "ChatGPT",
      text: healthyWidgetText
    }),
    null
  );
});

test("classifyManualHandoff does not let composer authentication suppress a real handoff", () => {
  assert.equal(
    classifyManualHandoff({
      title: "ChatGPT",
      text: "Security check",
      authenticated: true
    }).state,
    "challenge_required"
  );
});

test("classifyManualHandoff does not match login words inside ordinary words", () => {
  for (const text of [
    "Design integration plan",
    "Blog index redesign",
    "Catalog inventory sync",
    "Assign inbox owners"
  ]) {
    assert.equal(classifyManualHandoff({ text }), null, text);
  }
});

test("classifyManualHandoff recognizes common Cloudflare challenge metadata", () => {
  assert.equal(classifyManualHandoff({ title: "Just a moment..." }).state, "challenge_required");
  assert.equal(
    classifyManualHandoff({
      url: "https://chatgpt.com/cdn-cgi/challenge-platform/h/g/orchestrate/chl_page/v1",
      authenticated: true
    }).state,
    "challenge_required"
  );
});

test("classifyManualHandoff parses routes without scanning conversation ids or query text", () => {
  for (const url of [
    "https://chatgpt.com/c/login",
    "https://chatgpt.com/c/cloudflare",
    "https://chatgpt.com/c/captcha-notes",
    "https://chatgpt.com/c/opaque-id?_yoetz=security-check"
  ]) {
    assert.equal(classifyManualHandoff({ url }), null, url);
  }
  assert.equal(classifyManualHandoff({ url: "https://chatgpt.com/auth/login" }).state, "login_required");
  assert.equal(classifyManualHandoff({ url: "https://chatgpt.com/auth/oauth" }).state, "login_required");
  assert.equal(
    classifyManualHandoff({
      url: "https://chatgpt.com/cdn-cgi/challenge-platform/h/g/orchestrate/chl_page/v1"
    }).state,
    "challenge_required"
  );
});

test("classifyManualHandoff ignores user-derived conversation titles", () => {
  for (const title of ["Rate limit design", "Too many requests", "Just a moment..."]) {
    assert.equal(
      classifyManualHandoff({
        url: "https://chatgpt.com/c/opaque-id",
        title
      }),
      null,
      title
    );
  }
});

test("findAuthenticatedComposer rejects permissive editor fallbacks", () => {
  const genericEditor = visibleElement({ contenteditable: "true" });
  const genericTextbox = visibleElement({ contenteditable: "true", role: "textbox" });
  const genericRoot = selectorRoot(new Map([
    ['div[contenteditable="true"][role="textbox"]', [genericTextbox]],
    ['div[contenteditable="true"]', [genericEditor]]
  ]));

  assert.equal(findComposer(genericRoot), genericTextbox);
  assert.equal(findAuthenticatedComposer(genericRoot), null);

  const chatgptComposer = visibleElement({ id: "prompt-textarea" });
  const chatgptRoot = selectorRoot(new Map([
    ["#prompt-textarea", [chatgptComposer]]
  ]));

  assert.equal(findAuthenticatedComposer(chatgptRoot), chatgptComposer);

  // yz-c1l: the 2026-09-28 composer dropped #prompt-textarea; the ProseMirror
  // class qualifies the contenteditable textbox as the authenticated composer.
  const prosemirrorComposer = visibleElement({ contenteditable: "true", role: "textbox", class: "ProseMirror" });
  const prosemirrorRoot = selectorRoot(new Map([
    ['div[contenteditable="true"][role="textbox"].ProseMirror', [prosemirrorComposer]]
  ]));

  assert.equal(findAuthenticatedComposer(prosemirrorRoot), prosemirrorComposer);
});

test("manualHandoffContext suppresses all page text when the strict composer is visible", () => {
  const composer = visibleElement({ id: "prompt-textarea" });
  const main = visibleElement();
  main.innerText = "Rate limit design\nSecurity check\nAsk ChatGPT";
  const root = selectorRoot(new Map([
    ["#prompt-textarea", [composer]],
    ["main", [main]]
  ]));
  root.body = {
    innerText: "New chat\nPre-execution security check\nDesign integration plan\nAsk ChatGPT"
  };
  root.title = "Pre-execution security check";

  assert.deepEqual(manualHandoffContext(root), {
    authenticated: true,
    title: "",
    text: ""
  });
});

test("manualHandoffContext excludes transcript turns and conversation titles", () => {
  const transcript = visibleElement();
  transcript.innerText = [
    "Security check",
    "Log in rollout",
    "Rate limit design"
  ].join("\n");
  transcript.closest = (selector) => selector.includes("[data-message-author-role]") ? transcript : null;
  const safeLeaf = visibleElement();
  safeLeaf.innerText = "Ask ChatGPT";
  const main = visibleElement();
  main.children = [transcript, safeLeaf];
  const root = selectorRoot(new Map([
    ["main", [main]]
  ]));
  root.title = "Rate limit design";
  root.body = { innerText: "Sidebar\nSecurity check\nRate limit design" };

  const context = manualHandoffContext(root);
  assert.equal(context.authenticated, false);
  assert.equal(context.title, "");
  assert.equal(context.text, "Ask ChatGPT");
  assert.equal(
    classifyManualHandoff({
      url: "https://chatgpt.com/c/opaque-id",
      title: context.title,
      text: context.text
    }),
    null
  );
});

test("manualHandoffContext excludes standalone response text beside an assistant marker", () => {
  const assistantMarker = visibleElement({ "data-message-author-role": "assistant" });
  const standaloneAnswer = visibleElement();
  standaloneAnswer.innerText = "Rate limit design";
  const main = visibleElement();
  main.children = [assistantMarker, standaloneAnswer];
  const root = selectorRoot(new Map([
    ["main", [main]],
    ['[data-message-author-role="assistant"]', [assistantMarker]]
  ]));
  root.title = "Rate limit design";
  root.body = {
    innerText: "Rate limit design",
    children: [main]
  };

  assert.deepEqual(manualHandoffContext(root), {
    authenticated: false,
    title: "",
    text: ""
  });
});

test("manualHandoffContext excludes user text from an unrecognized editor variant", () => {
  const genericEditor = visibleElement({ contenteditable: "true" });
  genericEditor.innerText = "Security check";
  const safeLeaf = visibleElement();
  safeLeaf.innerText = "Welcome";
  const main = visibleElement();
  main.children = [genericEditor, safeLeaf];
  const root = selectorRoot(new Map([
    ["main", [main]],
    ['div[contenteditable="true"]', [genericEditor]]
  ]));
  root.title = "ChatGPT";
  root.body = { innerText: "Security check\nWelcome", children: [main] };

  assert.deepEqual(manualHandoffContext(root), {
    authenticated: false,
    title: "",
    text: "Welcome"
  });
});

test("manualHandoffContext does not fall back to sidebar text while shell chrome exists", () => {
  const nav = visibleElement();
  nav.innerText = "Security check\nDesign integration plan";
  const root = selectorRoot(new Map([
    ["nav", [nav]]
  ]));
  root.title = "Security check";
  root.body = { innerText: "Security check\nDesign integration plan" };

  assert.deepEqual(manualHandoffContext(root), {
    authenticated: false,
    title: "",
    text: ""
  });
});

test("manualHandoffContext does not fall back during header-only shell hydration", () => {
  const header = visibleElement();
  header.innerText = "Security check";
  const root = selectorRoot(new Map([
    ["header", [header]]
  ]));
  root.title = "Security check";
  root.body = { innerText: "Security check", children: [header] };

  assert.deepEqual(manualHandoffContext(root), {
    authenticated: false,
    title: "",
    text: ""
  });
});

test("manualHandoffContext recognizes class-token sidebar shell hydration", () => {
  const sidebar = visibleElement({ class: "sidebar" });
  sidebar.innerText = "Security check";
  const root = selectorRoot(new Map([
    ['[class~="sidebar"]', [sidebar]]
  ]));
  root.title = "Security check";
  root.body = { innerText: "Security check", children: [sidebar] };

  assert.deepEqual(manualHandoffContext(root), {
    authenticated: false,
    title: "",
    text: ""
  });
});

test("manualHandoffContext falls back to a document-only interstitial", () => {
  const root = selectorRoot(new Map());
  root.title = "Just a moment...";
  root.body = { innerText: "Just a moment...\nChecking your browser" };

  assert.deepEqual(manualHandoffContext(root), {
    authenticated: false,
    title: "Just a moment...",
    text: "Just a moment...\nChecking your browser"
  });
});

test("every advertised site adapter implements the manual handoff context contract", () => {
  for (const adapter of [chatgptSiteAdapter, claudeSiteAdapter]) {
    assert.equal(typeof adapter.dom.manualHandoffContext, "function", adapter.recipe);
  }

  const claudeComposer = visibleElement({ "data-testid": "chat-input" });
  const claudeRoot = selectorRoot(new Map([
    ["[data-testid='chat-input']", [claudeComposer]]
  ]));
  claudeRoot.title = "Claude";
  claudeRoot.body = { innerText: "Welcome to Claude" };
  assert.deepEqual(claudeSiteAdapter.dom.manualHandoffContext(claudeRoot), {
    authenticated: true,
    title: "",
    text: ""
  });
});

test("Claude ignores login text in signed-in chats and still recognizes a login page", () => {
  const { classifyManualHandoff, manualHandoffContext } = claudeSiteAdapter.dom;
  const chat = new JSDOM(`<title>Login issue</title><aside><a>Sign in flow bug</a></aside>
    <div data-testid="chat-input" contenteditable="true"></div>`).window.document;
  assert.equal(classifyManualHandoff(manualHandoffContext(chat)), null, "chat text triggered a login handoff");

  const login = new JSDOM("<button>Log in</button>").window.document;
  assert.equal(classifyManualHandoff(manualHandoffContext(login))?.state, "login_required");
});

test("classifyWaitManualHandoff avoids prompt and response text false positives", () => {
  assert.equal(classifyWaitManualHandoff({ url: "https://chatgpt.com/auth/login" }).state, "login_required");
  assert.equal(classifyWaitManualHandoff({ title: "Just a moment..." }).state, "challenge_required");
  assert.equal(classifyWaitManualHandoff({ title: "Too many requests | ChatGPT" }).state, "rate_limited");
  assert.equal(
    classifyWaitManualHandoff({
      url: "https://chatgpt.com/c/opaque-id",
      title: "Security check | ChatGPT"
    }),
    null
  );
  assert.equal(
    classifyWaitManualHandoff({
      url: "https://chatgpt.com/c/opaque-id",
      title: "Just a moment...",
      text: "Checking your browser"
    }).state,
    "challenge_required"
  );
  assert.equal(
    classifyWaitManualHandoff({
      extraction: {
        method: "page_text_fallback",
        text: "Too many requests. Please wait a few minutes.",
        user_count: 0,
        assistant_count: 0
      }
    }),
    null
  );
  assert.equal(
    classifyWaitManualHandoff({
      extraction: {
        method: "assistant_dom_fallback",
        text: "A rate limit is HTTP 429.",
        user_count: 1,
        assistant_count: 1
      }
    }),
    null
  );
  assert.equal(
    classifyWaitManualHandoff({
      extraction: {
        method: "page_text_fallback",
        text: "Explain rate limit handling",
        user_count: 1,
        assistant_count: 0
      }
    }),
    null
  );
});

test("normalizeText trims repeated whitespace conservatively", () => {
  assert.equal(normalizeText(" hello \n\n\n world \r\n"), "hello\n\n world");
});

test("rateLimitedHandoff detects a late 'Too many requests' modal when the composer is mounted", () => {
  // gh-471 second failure: a rate-limit overlay can leave the composer
  // visible while suppressing interaction. manualHandoffContext short-circuits
  // on findAuthenticatedComposer and returns empty text, so the modal is
  // missed and the phase fails with a generic not-found. rateLimitedHandoff
  // scans the interstitial surfaces (here a [role=dialog]) without the
  // composer short-circuit — the real page shape.
  const dialogMessage = visibleElement({ role: "dialog" });
  dialogMessage.innerText = "Too many requests. Please wait a few minutes and try again later.";
  dialogMessage.textContent = dialogMessage.innerText;
  dialogMessage.children = [];
  const root = selectorRoot(new Map([
    ["#prompt-textarea", [visibleElement({ id: "prompt-textarea" })]],
    ['[role="dialog"]', [dialogMessage]]
  ]));
  root.title = "ChatGPT";
  root.body = { innerText: "", textContent: "" };
  root.defaultView = { location: { href: "https://chatgpt.com/?_yoetz=run_late", pathname: "/" } };
  assert.deepEqual(rateLimitedHandoff(root), {
    state: "rate_limited",
    message: "ChatGPT is rate limited"
  });
});

test("rateLimitedHandoff detects a late 'Too many requests' modal when the composer is absent", () => {
  // The field defect (gh-471): the prepare-time classifyManualHandoff scan
  // runs once before side effects, so a rate-limit modal that mounts late
  // surfaced as 'ChatGPT composer not found'. rateLimitedHandoff re-reads the
  // manual-handoff context at the phase failure and returns the handoff.
  const root = rateLimitModalRoot("https://chatgpt.com/?_yoetz=run_late");
  assert.deepEqual(rateLimitedHandoff(root), {
    state: "rate_limited",
    message: "ChatGPT is rate limited"
  });
  // A clean ChatGPT shell with an authenticated composer is not rate-limited.
  const cleanRoot = selectorRoot(new Map([
    ["#prompt-textarea", [visibleElement({ id: "prompt-textarea" })]]
  ]));
  cleanRoot.defaultView = { location: { href: "https://chatgpt.com/?_yoetz=run_clean" } };
  assert.equal(rateLimitedHandoff(cleanRoot), null);
});

test("ensureFreshChat fails closed with rate_limited when the late modal suppresses the composer", async () => {
  const root = rateLimitModalRoot("https://chatgpt.com/?_yoetz=run_late");
  await assert.rejects(
    ensureFreshChat(root, { run_id: "run_late" }, { timeoutMs: 5, intervalMs: 5 }),
    (error) => error.code === "rate_limited"
      && error.state === "rate_limited"
      && error.phase === "upload"
      && error.side_effect_started === false
  );
});

test("ensureConversationLoaded fails closed with rate_limited when the late modal suppresses the composer", async () => {
  // A conversation route that loaded but whose composer never mounted because
  // the rate-limit modal appeared: must report rate_limited, not
  // conversation_unavailable.
  const root = rateLimitModalRoot("https://chatgpt.com/c/conv-late?_yoetz=run_late");
  await assert.rejects(
    ensureConversationLoaded(root, "conv-late", { timeoutMs: 5, intervalMs: 5 }),
    (error) => error.code === "rate_limited" && error.state === "rate_limited"
  );
});

test("insertPrompt fails closed with rate_limited at send time when the late modal suppresses the composer", async () => {
  // The send-phase composer lookup is post-side-effect, so the rate_limited
  // failure carries side_effect_started=true and phase=send.
  const root = rateLimitModalRoot("https://chatgpt.com/?_yoetz=run_late");
  await assert.rejects(
    insertPrompt(root, "hello", { timeoutMs: 5, intervalMs: 5 }),
    (error) => error.code === "rate_limited"
      && error.state === "rate_limited"
      && error.phase === "send"
      && error.side_effect_started === true
  );
});

function rateLimitModalRoot(href) {
  const pathname = (() => {
    try {
      return new URL(href).pathname;
    } catch {
      return "/";
    }
  })();
  const root = selectorRoot(new Map());
  root.title = "Too many requests | ChatGPT";
  root.body = { innerText: "Too many requests. Please wait a few minutes and try again later." };
  root.defaultView = { location: { href, pathname } };
  return root;
}

function selectorRoot(selectors) {
  return {
    querySelector(selector) {
      return selectors.get(selector)?.[0] ?? null;
    },
    querySelectorAll(selector) {
      return selectors.get(selector) ?? [];
    }
  };
}

function visibleElement(attributes = {}) {
  return {
    disabled: false,
    hidden: false,
    ownerDocument: {
      defaultView: {
        getComputedStyle() {
          return {};
        }
      }
    },
    parentElement: null,
    checkVisibility() {
      return true;
    },
    getAttribute(name) {
      return attributes[name] ?? null;
    },
    getClientRects() {
      return [{}];
    }
  };
}

// yz-5bd: During wait_response, a "Too many requests" modal can mount after
// the answer is rendered. rateLimitedHandoff must detect it from the modal
// dialog text (not just the title) so the extraction path can surface the
// typed handoff instead of waiting forever on a zero-turn page_text_fallback.
// The page text (partial answer) stays non-final diagnostics.
test("rateLimitedHandoff detects the wait_response modal from dialog text when page text contains the answer", () => {
  // Observed shape: a [role=dialog] with the modal text, a mounted composer
  // (so manualHandoffContext would short-circuit), and body text that includes
  // both the modal text and the answer.
  const dialogMessage = visibleElement({ role: "dialog" });
  dialogMessage.innerText = "Too many requests. You're making requests too quickly. We've temporarily limited access to your conversations to protect your data.";
  dialogMessage.textContent = dialogMessage.innerText;
  dialogMessage.children = [];
  const root = selectorRoot(new Map([
    ["#prompt-textarea", [visibleElement({ id: "prompt-textarea" })]],
    ['[role="dialog"]', [dialogMessage]]
  ]));
  root.title = "ChatGPT";
  root.body = {
    innerText: "Too many requests. Yoetz is a command-line tool that orchestrates AI models.",
    textContent: "Too many requests. Yoetz is a command-line tool that orchestrates AI models."
  };
  root.defaultView = { location: { href: "https://chatgpt.com/c/conv-rl-modal?_yoetz=run_wait_rl", pathname: "/c/conv-rl-modal" } };
  const handoff = rateLimitedHandoff(root);
  assert.deepEqual(handoff, {
    state: "rate_limited",
    message: "ChatGPT is rate limited"
  });
});

// yz-5bd: An answer or prompt that quotes "Too many requests" in ordinary
// conversation content must NOT produce a false rate_limited handoff. The
// detector must require a modal/dialog surface, not just body text matching.
test("rateLimitedHandoff does not false-positive on conversation content quoting the modal text", () => {
  // No dialog/modal surface; body text contains the answer which quotes the
  // error wording. A real conversation with an authenticated composer and
  // conversation turns (so hasConversationResidue is true and body text is
  // NOT scanned by rateLimitedHandoff).
  const assistantTurn = visibleElement({ "data-message-author-role": "assistant" });
  assistantTurn.innerText = "The error said 'Too many requests' but the answer is here.";
  assistantTurn.textContent = assistantTurn.innerText;
  const userTurn = visibleElement({ "data-message-author-role": "user" });
  userTurn.innerText = "What does the error mean?";
  userTurn.textContent = userTurn.innerText;
  const root = selectorRoot(new Map([
    ["#prompt-textarea", [visibleElement({ id: "prompt-textarea" })]],
    ['[data-message-author-role="assistant"]', [assistantTurn]],
    ['[data-message-author-role="user"]', [userTurn]]
  ]));
  root.title = "ChatGPT";
  root.body = {
    innerText: "The error said 'Too many requests' but the answer is here. Yoetz is a CLI tool.",
    textContent: "The error said 'Too many requests' but the answer is here. Yoetz is a CLI tool."
  };
  root.defaultView = { location: { href: "https://chatgpt.com/c/conv-quote?_yoetz=run_quote", pathname: "/c/conv-quote" } };
  const handoff = rateLimitedHandoff(root);
  // Verified: rateLimitedHandoff does NOT scan body text once conversation
  // turns are present (hasConversationResidue gates the body scan), so quoted
  // error wording in an answer does not produce a false rate_limited handoff.
  assert.equal(handoff, null, "quoted error text in conversation content must not produce rate_limited");
});

// yz-83b: The dismiss locator must find the 'Got it' control inside
// [role=dialog][data-state=open] and nothing else.
test("dismissRateLimitModal finds the Got it button inside the open dialog", () => {
  // Build the captured modal shape: [role=dialog][data-state=open] containing
  // 'Too many requests' text and a 'Got it' button.
  const dialogAttrs = { role: "dialog", "data-state": "open" };
  const dialog = visibleElement(dialogAttrs);
  dialog.setAttribute = (name, value) => { dialogAttrs[name] = value; };
  dialog.innerText = "Too many requests — We've temporarily limited access to your conversations to protect your data. Please wait a few minutes before trying again.";
  dialog.textContent = dialog.innerText;

  const gotItButton = visibleElement({ tag: "BUTTON" });
  gotItButton.innerText = "Got it";
  gotItButton.textContent = "Got it";
  gotItButton.click = () => { dialog.setAttribute("data-state", "closed"); };
  dialog.appendChild = (child) => { dialog.children = [...(dialog.children || []), child]; };
  dialog.children = [gotItButton];
  dialog.querySelector = (sel) => {
    if (sel.includes("button") || sel === "*") return gotItButton;
    return null;
  };
  dialog.querySelectorAll = (sel) => {
    if (sel.includes("button") || sel === "*") return [gotItButton];
    return [];
  };

  const otherButton = visibleElement({ tag: "BUTTON" });
  otherButton.innerText = "Send";
  otherButton.textContent = "Send";

  // After the click, the dialog's data-state changes to "closed", so the
  // querySelectorAll for [role="dialog"][data-state="open"] must return empty.
  // Use a dynamic querySelectorAll that checks the dialog's current state.
  const root = selectorRoot(new Map([
    ["button", [gotItButton, otherButton]]
  ]));
  root.querySelectorAll = (sel) => {
    if (sel === '[role="dialog"][data-state="open"]') {
      return dialog.getAttribute("data-state") === "open" ? [dialog] : [];
    }
    return [];
  };
  root.title = "ChatGPT";
  root.body = { innerText: dialog.innerText, textContent: dialog.innerText };
  root.defaultView = { location: { href: "https://chatgpt.com/c/conv-83b?_yoetz=run_83b", pathname: "/c/conv-83b" } };

  const result = dismissRateLimitModal(root);
  assert.notEqual(result, null, "dismiss locator must find the Got it button");
  assert.equal(result.clicked, true, "gesture was performed");
  assert.equal(result.control_text, "Got it");
});

// yz-83b: rateLimitModalOpen returns true when the dialog is open, false after.
test("rateLimitModalOpen returns true when dialog is open, false when closed", () => {
  const dialogAttrs = { role: "dialog", "data-state": "open" };
  const dialog = visibleElement(dialogAttrs);
  dialog.setAttribute = (name, value) => { dialogAttrs[name] = value; };
  dialog.innerText = "Too many requests";
  dialog.textContent = dialog.innerText;
  const root = {
    querySelectorAll: (sel) => {
      if (sel === '[role="dialog"][data-state="open"]') {
        return dialogAttrs["data-state"] === "open" ? [dialog] : [];
      }
      return [];
    }
  };
  assert.equal(rateLimitModalOpen(root), true, "modal is open");
  dialog.setAttribute("data-state", "closed");
  assert.equal(rateLimitModalOpen(root), false, "modal is closed");
});

// yz-83b: The dismiss locator returns null when no open dialog is present.
test("dismissRateLimitModal returns null when no open dialog is present", () => {
  const root = selectorRoot(new Map([]));
  root.title = "ChatGPT";
  root.body = { innerText: "", textContent: "" };
  root.defaultView = { location: { href: "https://chatgpt.com/c/conv-none?_yoetz=run_none", pathname: "/c/conv-none" } };
  const result = dismissRateLimitModal(root);
  assert.equal(result, null, "no open dialog means no dismiss");
});

// yz-83b: The dismiss locator does NOT match a closed dialog.
test("dismissRateLimitModal returns null when dialog has data-state=closed", () => {
  const closedDialog = visibleElement({ role: "dialog", "data-state": "closed" });
  closedDialog.innerText = "Too many requests";
  closedDialog.textContent = closedDialog.innerText;
  closedDialog.querySelector = () => null;
  closedDialog.querySelectorAll = () => [];

  const root = selectorRoot(new Map([
    ['[role="dialog"][data-state="open"]', []],
    ['[role="dialog"]', [closedDialog]]
  ]));
  root.title = "ChatGPT";
  root.body = { innerText: "", textContent: "" };
  root.defaultView = { location: { href: "https://chatgpt.com/", pathname: "/" } };
  const result = dismissRateLimitModal(root);
  assert.equal(result, null, "closed dialog must not be dismissed");
});

// yz-83b: When the 'Got it' control is not a <button> or [role="button"],
// the fallback finds the DEEPEST element whose own text is 'got it'.
test("dismissRateLimitModal fallback finds deepest 'Got it' element when no button exists", () => {
  const dialogAttrs = { role: "dialog", "data-state": "open" };
  const dialog = visibleElement(dialogAttrs);
  dialog.setAttribute = (name, value) => { dialogAttrs[name] = value; };
  dialog.innerText = "Too many requests\nGot it";
  dialog.textContent = dialog.innerText;

  // Outer wrapper and inner leaf — both have textContent 'Got it'
  const outer = visibleElement({});
  outer.innerText = "Got it";
  outer.textContent = "Got it";
  outer.click = () => { dialog.setAttribute("data-state", "closed"); };
  const inner = visibleElement({});
  inner.innerText = "Got it";
  inner.textContent = "Got it";
  inner.click = () => { dialog.setAttribute("data-state", "closed"); };

  // querySelectorAll returns in document order: outer first, inner second
  dialog.querySelectorAll = (sel) => {
    if (sel === "button, [role=\"button\"]") return [];
    if (sel === "*") return [outer, inner];
    return [];
  };
  dialog.querySelector = (sel) => {
    if (sel === '[role="dialog"][data-state="open"]') return dialogAttrs["data-state"] === "open" ? dialog : null;
    return null;
  };

  const root = {
    querySelectorAll: (sel) => {
      if (sel === '[role="dialog"][data-state="open"]') {
        return dialogAttrs["data-state"] === "open" ? [dialog] : [];
      }
      return [];
    }
  };
  root.title = "ChatGPT";
  root.body = { innerText: dialog.innerText, textContent: dialog.innerText };
  root.defaultView = { location: { href: "https://chatgpt.com/", pathname: "/" } };

  const result = dismissRateLimitModal(root);
  assert.notEqual(result, null, "fallback must find the Got it control");
  assert.equal(result.clicked, true, "gesture was performed");
  assert.equal(result.control_text, "Got it");
});

// yz-83b: When two dialogs are open, dismissRateLimitModal must pick the one
// whose text matches /too many requests/i, even if it is second in document
// order. After it closes, rateLimitModalOpen returns false while the other
// dialog stays open.
test("dismissRateLimitModal picks the rate-limit dialog when multiple dialogs are open", () => {
  const shareDialogAttrs = { role: "dialog", "data-state": "open" };
  const shareDialog = visibleElement(shareDialogAttrs);
  shareDialog.innerText = "Share conversation";
  shareDialog.textContent = shareDialog.innerText;
  shareDialog.click = () => {}; // should never be called

  const rateDialogAttrs = { role: "dialog", "data-state": "open" };
  const rateDialog = visibleElement(rateDialogAttrs);
  rateDialog.setAttribute = (name, value) => { rateDialogAttrs[name] = value; };
  rateDialog.innerText = "Too many requests. Please wait a few minutes before trying again.";
  rateDialog.textContent = rateDialog.innerText;

  const gotItButton = visibleElement({ tag: "BUTTON" });
  gotItButton.innerText = "Got it";
  gotItButton.textContent = "Got it";
  gotItButton.click = () => { rateDialog.setAttribute("data-state", "closed"); };
  rateDialog.querySelectorAll = (sel) => {
    if (sel.includes("button")) return [gotItButton];
    if (sel === "*") return [gotItButton];
    return [];
  };

  // shareDialog has no buttons
  shareDialog.querySelectorAll = () => [];

  const root = {
    querySelectorAll: (sel) => {
      if (sel === '[role="dialog"][data-state="open"]') {
        // shareDialog first, rateDialog second (rate-limit is second in doc order)
        const open = [];
        if (shareDialogAttrs["data-state"] === "open") open.push(shareDialog);
        if (rateDialogAttrs["data-state"] === "open") open.push(rateDialog);
        return open;
      }
      return [];
    }
  };
  root.title = "ChatGPT";
  root.body = { innerText: "", textContent: "" };
  root.defaultView = { location: { href: "https://chatgpt.com/", pathname: "/" } };

  // Dismiss must find the rate-limit dialog (second), not the share dialog
  const result = dismissRateLimitModal(root);
  assert.notEqual(result, null, "must find the rate-limit dialog");
  assert.equal(result.clicked, true, "gesture was performed on the rate-limit dialog");
  assert.equal(result.control_text, "Got it");

  // After the rate-limit dialog closes, rateLimitModalOpen must return false
  // even though the share dialog is still open.
  assert.equal(rateLimitModalOpen(root), false, "rate-limit modal is closed, share dialog irrelevant");
  assert.equal(shareDialogAttrs["data-state"], "open", "share dialog stays open");
});

// yz-91m: isResponseGenerating must detect ChatGPT Pro's Stop button
// (data-testid="stop-button", aria-label="Stop answering") and the
// [data-streaming-response-status] interstitial marker.
test("yz-91m: isResponseGenerating returns true for Pro stop-button and streaming-response-status", async () => {
  const stopButtonHtml = await import("node:fs").then(fs =>
    fs.promises.readFile(new URL("./fixtures/chatgpt-conversation/2026-09-14-stop-button.html", import.meta.url), "utf8")
  );
  const agentTurnHtml = await import("node:fs").then(fs =>
    fs.promises.readFile(new URL("./fixtures/chatgpt-conversation/2026-09-14-pro-long-think-agent-turn.html", import.meta.url), "utf8")
  );

  // Build a minimal DOM root with the stop button and agent-turn.
  // jsdom is not available; use a stub element that satisfies firstVisible.
  const stopButton = visibleElement({
    "data-testid": "stop-button",
    "aria-label": "Stop answering",
    "aria-disabled": "false"
  });
  stopButton.disabled = false;
  stopButton.tagName = "BUTTON";
  stopButton.type = "submit";

  const root = {
    querySelectorAll: (sel) => {
      if (sel.includes('button[data-testid*="stop"]') || sel.includes("stop")) return [stopButton];
      if (sel.includes("[data-streaming-response-status]")) return [{}];
      return [];
    },
    querySelector: () => null,
    defaultView: { location: { href: "https://chatgpt.com/", pathname: "/" } }
  };
  root.title = "ChatGPT";
  root.body = { innerText: "", textContent: "" };

  // The stop button must be detected as generating.
  assert.equal(isResponseGenerating(root), true,
    "isResponseGenerating must return true when data-testid=stop-button is present");
});

// yz-91m: isResponseGenerating must detect [data-streaming-response-status]
// inside the latest agent-turn, even without a stop button.
test("yz-91m: isResponseGenerating returns true for data-streaming-response-status interstitial", async () => {
  const streamingMarker = visibleElement({});
  streamingMarker.tagName = "DIV";
  streamingMarker.getAttribute = (name) => {
    if (name === "data-streaming-response-status") return "";
    return null;
  };

  const agentTurn = visibleElement({ "data-message-author-role": "assistant", "class": "agent-turn" });
  agentTurn.tagName = "DIV";
  agentTurn.className = "agent-turn";
  agentTurn.closest = (sel) => {
    if (sel.includes("data-message-author-role") || sel.includes("agent-turn") || sel.includes("turn-messages")) return agentTurn;
    return null;
  };
  agentTurn.querySelector = (sel) => {
    if (sel.includes("data-streaming-response-status")) return streamingMarker;
    return null;
  };
  agentTurn.querySelectorAll = (sel) => {
    if (sel === "button") return [];
    if (sel.includes("data-streaming-response-status")) return [streamingMarker];
    return [];
  };

  const root = {
    querySelectorAll: (sel) => {
      // findAssistantTurns uses [data-message-author-role="assistant"],
      // [class*="agent-turn"], and other selectors
      if (sel.includes("data-message-author-role") || sel.includes("agent-turn") || sel.includes("turn-messages")) return [agentTurn];
      if (sel.includes("stop")) return [];
      return [];
    },
    querySelector: (sel) => {
      // isResponseGenerating checks querySelector for [data-streaming-response-status]
      if (sel.includes("data-streaming-response-status")) return streamingMarker;
      return null;
    },
    defaultView: { location: { href: "https://chatgpt.com/", pathname: "/" } }
  };
  root.title = "ChatGPT";
  root.body = { innerText: "", textContent: "" };

  assert.equal(isResponseGenerating(root), true,
    "isResponseGenerating must return true when data-streaming-response-status is present in the latest agent-turn");
});

// yz-gcd (B7): clickSend must not fire the click after the send deadline.
// The timeout is checked at the top of the while loop, but beforeClick (model
// reconfiguration) and verifyBeforeClick can consume the remaining budget.
// The click must be rechecked immediately before the irreversible click.
test("yz-gcd: clickSend throws send_deadline_exceeded when beforeClick overruns the timeout, does not click", async () => {
  const sendButton = visibleElement({ "data-testid": "send-button" });
  sendButton.disabled = false;
  sendButton.innerText = "Send";
  sendButton.textContent = "Send";
  let clicked = false;
  sendButton.click = () => { clicked = true; };

  // Composer scope: findComposer returns a composer element whose closest('form')
  // is the scope that querySelectorAll finds the send button in.
  const formScope = {
    querySelector: () => null,
    querySelectorAll: (sel) => {
      if (sel.includes("send-button") || sel === "button") return [sendButton];
      return [];
    }
  };
  const composer = visibleElement({});
  composer.closest = (sel) => {
    if (sel === "form") return formScope;
    return null;
  };

  const root = {
    querySelector: () => null,
    querySelectorAll: (sel) => {
      // findComposer (via firstVisible/firstMatching) looks for these
      if (sel.includes("prompt-textarea") || sel.includes("contenteditable") || sel.includes("textarea")) {
        return [composer];
      }
      return [];
    },
    defaultView: { location: { href: "https://chatgpt.com/", pathname: "/" } }
  };
  root.title = "ChatGPT";
  root.body = { innerText: "", textContent: "" };

  // 20ms timeout, beforeClick takes 60ms — the deadline passes during beforeClick.
  let beforeClickCalled = false;
  await assert.rejects(
    clickSend(root, {
      timeoutMs: 20,
      minTimeoutMs: 0,
      intervalMs: 1,
      requiredStableTicks: 1,
      beforeClick: async () => {
        beforeClickCalled = true;
        await new Promise((r) => setTimeout(r, 60));
      },
      verifyBeforeClick: () => {}
    }),
    (error) => {
      // Must throw send_deadline_exceeded, not click the button.
      assert.equal(error.code, "send_deadline_exceeded");
      assert.equal(error.side_effect_started, true);
      assert.equal(error.send_committed, false);
      return true;
    }
  );

  // The button must NOT have been clicked.
  assert.equal(clicked, false, "button must not be clicked after the deadline");
  assert.equal(beforeClickCalled, true, "beforeClick must have been called");
});

// yz-mrn: a failed upload keeps Send disabled, so the error must surface from
// the clickSend wait loop itself, not from verifyBeforeClick (which runs only
// once Send is enabled). Send disabled plus the failed attachment tile from the
// 2026-12-23 capture must throw upload_failed_before_send at once; on main the
// loop ignores the alert and dies on the generic disabled-button message.
test("yz-mrn: clickSend reports a failed attachment as upload_failed_before_send while Send is disabled", async () => {
  const fs = await import("node:fs");
  const tileHtml = await fs.promises.readFile(
    new URL("./fixtures/chatgpt-conversation/2026-12-23-upload-failed-attachment-tile.html", import.meta.url),
    "utf8"
  );
  const doc = new JSDOM(
    `<!doctype html><html><head><title>ChatGPT</title></head><body>`
    + `<form><div id="prompt-textarea" contenteditable="true">Review this bundle</div>`
    + `<button data-testid="send-button" type="submit" aria-label="Send prompt" disabled>Send</button>${tileHtml}</form>`
    + `</body></html>`
  ).window.document;
  // jsdom has no layout: every element reports zero client rects, which
  // isVisible reads as hidden. Give visible elements one rect (the same
  // affordance FakeElement provides in fake-chatgpt.test.js); elements that
  // are genuinely hidden through hidden/aria-hidden/display:none still fail
  // isVisible through its other checks.
  for (const el of doc.querySelectorAll("*")) {
    el.getClientRects = () => [{}];
  }

  await assert.rejects(
    clickSend(doc, { timeoutMs: 5000, minTimeoutMs: 0, intervalMs: 5 }),
    (error) => {
      assert.equal(error.code, "upload_failed_before_send",
        "a disabled Send button with an 'Upload failed' tile must report the upload failure, not blame the Send button");
      assert.equal(error.phase, "send");
      assert.equal(error.side_effect_started, true);
      assert.equal(error.send_committed, false);
      assert.match(error.upload_error_text, /Upload failed/);
      return true;
    }
  );
});

// yz-5bc: A latest agent-turn whose text matches /may violate our usage policies/i
// is a terminal server-side outcome. extractResponse must classify it as
// content_policy_flagged so the wait loop fails fast instead of waiting to the
// deadline.
test("yz-5bc: extractResponse classifies usage-policy-flagged agent turn as content_policy_flagged", async () => {
  const fs = await import("node:fs");
  const flaggedHtml = await fs.promises.readFile(
    new URL("./fixtures/chatgpt-conversation/2026-09-14-usage-policy-flagged-agent-turn.html", import.meta.url),
    "utf8"
  );

  // Build a DOM root with the flagged agent turn as the latest turn.
  // The fixture has no [data-message-author-role="assistant"], no streaming
  // marker, no stop control — exactly the field shape.
  const root = {
    querySelectorAll: (sel) => {
      if (sel.includes("article")) return [];
      if (sel.includes("data-message-author-role=\"assistant\"")) return [];
      if (sel.includes("data-message-author-role=\"user\"")) return [];
      if (sel.includes("markdown")) return [];
      if (sel.includes("conversation-turn")) return [];
      if (sel.includes("agent-turn")) return [flaggedAgentTurn];
      if (sel.includes("stop")) return [];
      if (sel.includes("Copy") || sel.includes("copy")) return [];
      return [];
    },
    querySelector: () => null,
    title: "ChatGPT",
    body: {
      innerText: "This content may violate our usage policies.\nCalled tool",
      textContent: "This content may violate our usage policies.\nCalled tool"
    },
    defaultView: { location: { href: "https://chatgpt.com/c/conv-5bc", pathname: "/c/conv-5bc" } }
  };

  // The flagged agent turn node — visible, with the policy-flag text.
  const flaggedAgentTurn = visibleElement({ class: "agent-turn" });
  flaggedAgentTurn.tagName = "DIV";
  flaggedAgentTurn.innerHTML = flaggedHtml;
  flaggedAgentTurn.innerText = "This content may violate our usage policies.\nCalled tool";
  flaggedAgentTurn.textContent = "This content may violate our usage policies.\nCalled tool";
  flaggedAgentTurn.closest = (sel) => {
    if (sel.includes("agent-turn") || sel.includes("turn-messages")) return flaggedAgentTurn;
    return null;
  };
  flaggedAgentTurn.querySelector = () => null;
  flaggedAgentTurn.querySelectorAll = (sel) => {
    if (sel === "button") return [];
    return [];
  };

  const extraction = extractResponse(root);
  assert.equal(extraction.content_policy_flagged, true,
    "extractResponse must set content_policy_flagged: true for a usage-policy-flagged agent turn");
  assert.ok(extraction.text.length > 0, "extraction must include the flagged text");
  assert.match(extraction.text, /may violate our usage policies/i);
});

// yz-5bc: isContentPolicyFlagged detects the policy-flag text in a node.
test("yz-5bc: isContentPolicyFlagged returns true for policy-flag text", () => {
  const flagNode = visibleElement({});
  flagNode.textContent = "This content may violate our usage policies.";
  flagNode.innerText = "This content may violate our usage policies.";
  assert.equal(isContentPolicyFlagged(flagNode), true);

  const normalNode = visibleElement({});
  normalNode.textContent = "Here is the answer to your question.";
  assert.equal(isContentPolicyFlagged(normalNode), false);
});

// yz-wf0: live capture 2026-10-07 (run 20261007T130518Z_0f17f6). The answer's
// inline code renders as an InlineMarkdownIsolate-* span; the boundary scan
// counted it as a new response and orphaned the answer's own Copy button, so a
// finished answer timed out "waiting for final assistant controls".
test("yz-wf0: finished answer with inline code keeps its Copy button", () => {
  const html = readFileSync(
    new URL("./fixtures/chatgpt-conversation/2026-10-07-turn-key-finished-answer.html", import.meta.url),
    "utf8"
  );
  const extraction = extractResponse(new JSDOM(`<!doctype html><body>${html}`).window.document);

  assert.equal(extraction.method, "copy_scope_dom_fallback");
  assert.equal(extraction.has_copy_button, true);
  assert.equal(extraction.is_generating, false);
  assert.match(extraction.text, /^safe to merge\./);
  assert.ok(chatgptSiteAdapter.completion.hasFinalAssistantAffordance(extraction));
});

// Live 2026-10-08 (run 20261008T084708Z_f87895, v0.5.84): a long Pro think left
// its "Our systems are thinking..." interstitial mounted in a role="status"
// live region between the finished answer and its Copy button. The boundary
// scan counted that status MarkdownRoot as a new response, so the finished
// answer waited for final controls until the timeout.
test("finished answer keeps its Copy button past a role=status interstitial", () => {
  const html = readFileSync(
    new URL("./fixtures/chatgpt-conversation/2026-10-08-status-interstitial-finished-answer.html", import.meta.url),
    "utf8"
  );
  const extraction = extractResponse(new JSDOM(`<!doctype html><body>${html}`).window.document);

  assert.equal(extraction.has_copy_button, true);
  assert.equal(extraction.is_generating, false);
  assert.match(extraction.text, /^Blocking: two credential-preview bypasses/);
  assert.ok(chatgptSiteAdapter.completion.hasFinalAssistantAffordance(extraction));
});

// ext-dom#3: the reader joined textContent, so the 2026-10-07 and 2026-10-08
// captures came back with their paragraphs and <br> lines glued together.
test("a captured ChatGPT answer keeps its paragraphs and line breaks", () => {
  const read = (file) => extractResponse(new JSDOM(`<!doctype html><body>${readFileSync(
    new URL(`./fixtures/chatgpt-conversation/${file}`, import.meta.url),
    "utf8"
  )}`).window.document).text;

  const paragraphs = read("2026-10-07-turn-key-finished-answer.html").split("\n\n");
  assert.deepEqual(paragraphs.map((text) => text.slice(0, 20)), [
    "safe to merge.",
    "No blockers found in",
    "OpenAI’s documentati",
    "Reviewed the supplie"
  ]);
  assert.match(
    read("2026-10-08-status-interstitial-finished-answer.html"),
    /\n\nReproducer: curl .* example\.invalid\nAnother: curl .* example\.invalid\n\nBoth invoke curl/
  );
});

// SYNTHETIC markup: no capture of a ChatGPT list, table or code block exists,
// so this proves the serializer, not the live page.
function syntheticChatgptAnswer(items) {
  return extractResponse(new JSDOM(`<!doctype html><body><main>
    <article data-message-author-role="user">Question</article>
    <article data-message-author-role="assistant"><div class="markdown prose">
      <h2>Steps</h2>
      <ol start="2">${items.map((item) => `<li><p>${item}</p></li>`).join("\n")}</ol>
      <ul><li>outer<ul><li>inner</li></ul></li></ul>
      <pre><div><span>python</span><button>Copy code</button></div><code class="language-python">def f():
    return  1


f()
</code></pre>
      <table><thead><tr><th>Key</th><th>Value</th></tr></thead><tbody><tr><td>a</td><td>x|y</td></tr><tr><td>b</td><td>C:\\d x\\|y</td></tr></tbody></table>
      <p>Done.</p>
    </div><button aria-label="Copy">Copy</button></article>
  </main>`).window.document);
}

test("a ChatGPT answer keeps headings, lists, code and tables (synthetic markup)", () => {
  assert.equal(syntheticChatgptAnswer(["Edit", "Share"]).text, [
    "## Steps",
    "",
    "2. Edit",
    "3. Share",
    "",
    "- outer",
    "  - inner",
    "",
    "```python",
    "def f():",
    "    return  1",
    "",
    "",
    "f()",
    "```",
    "",
    "| Key | Value |",
    "| --- | --- |",
    "| a | x\\|y |",
    "| b | C:\\d x\\\\\\|y |",
    "",
    "Done."
  ].join("\n"));
});

test("a <br> before a newline is one line break, and a formatted status row is no answer (synthetic markup)", () => {
  const read = (turn) => extractResponse(new JSDOM(`<!doctype html><body><main>
    <article data-message-author-role="user">Question</article>
    <article data-message-author-role="assistant">${turn}</article>
  </main>`).window.document).text;

  assert.equal(read('<div class="markdown"><p>one<br>\ntwo</p></div>'), "one\ntwo");
  assert.equal(read("<div><strong>Thinking</strong></div>"), "");
  assert.equal(read("<h4>Thinking</h4>"), "");
});

test("the final-answer candidate settles on repeated reads and restarts when a line named like a control arrives", () => {
  const { selectFinalAffordanceCandidate } = chatgptSiteAdapter.completion;
  const first = syntheticChatgptAnswer(["Edit the file"]);

  assert.equal(selectFinalAffordanceCandidate(first, syntheticChatgptAnswer(["Edit the file"])).resetTimer, false);
  assert.equal(selectFinalAffordanceCandidate(first, syntheticChatgptAnswer(["Edit the file", "Retry"])).resetTimer, true);
});
