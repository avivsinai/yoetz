export const YOETZ_WINDOW_PREFIX = "yoetz-chatgpt-native:";
export const OWNERSHIP_ATTR = "data-yoetz-chatgpt-native-job";

import {
  readPicker,
  normalizeText,
  textOf,
  foldedModelText,
  foldedFamilyLabel,
  optionLabel,
  isChatProEffortLabel,
  familyIsSol,
  familyIsLatest,
  modelPickerTriggerIsOpen,
  pickerSurfaceIsOpen,
  visibleMenus,
  familyMenuRadios,
  disabledProEffortOption,
  isSelectModelViewToggle,
  activeFamilyView as activeFamilyViewPure,
  findFamilySubmenu,
  sliderEffortSnapshot,
  structurallyOpenControlledSurfaceForTrigger,
  pickerStateIsReady,
  findPickerState as findPickerStatePure,
  isSupportedPickerShape,
  effortIsChatProTier,
  advancedViewRows,
  sliderEffortDiagnostics,
  effortControlDiagnostics,
  effortDiagnostics
} from "./chatgpt-picker-reader.js";

// Re-export the helpers that moved to the reader so existing callers
// (tests, sites/chatgpt.js `export *`) keep resolving them from here.
export {
  normalizeText,
  readPicker
};
const DEFAULT_WAIT_TIMEOUT_MS = 15000;
const DEFAULT_WAIT_INTERVAL_MS = 250;
const DEFAULT_SEND_MIN_TIMEOUT_MS = 120000;
const MIN_IMPLICIT_SURFACE_ABSENCE_MS = 1500;
const CHAT_SURFACE_MAX_CLICKS = 3;
// Polls between Chat clicks: about 2 s at the default 250 ms interval.
const CHAT_SURFACE_RECLICK_ATTEMPTS = 8;
// Live probe 2026-09-05 (yz-a8c.1): Chat family radio "Latest" checked at Pro
// effort ("6 Pro" pill); GPT-5.6 Sol / GPT-5.5 mounted unchecked. The pin
// targets Latest and never Sol.
const CHATGPT_LATEST_CHAT_PRO_MODEL = "gpt-6-pro-chat";

// findPickerState / activeFamilyView wrappers: the driver calls these with the
// pre-Wave-1 signature (root only). They locate the layout-dependent pill
// and leftover composer triggers (which stay in this module) and pass them
// into the pure reader so the reader never locates anything itself.
function findPickerState(root) {
  return findPickerStatePure(root, {
    pill: findModelButton(root),
    leftoverTriggers: openComposerPickerLeftovers(root).map((entry) => entry.trigger)
  });
}

function activeFamilyView(root, mainMenu, trigger) {
  return activeFamilyViewPure(root, mainMenu, trigger, findModelButton(root),
    openComposerPickerLeftovers(root).map((entry) => entry.trigger));
}

// read / waitForRead: the driver's value-based entry points (Wave 2). read
// composes readPicker with the layout-dependent locators that stay in this
// module (the pill and leftover composer triggers). waitForRead polls until
// the reader reports the surface is ready, mirroring waitForPickerState's
// budget. Both are sync-read + async-poll; the reader itself stays pure.
function read(root, { familySurface = null } = {}) {
  return readPicker(root, {
    pill: findModelButton(root),
    leftoverTriggers: openComposerPickerLeftovers(root).map((entry) => entry.trigger),
    familySurface
  });
}

function readPickerStateToRead(root) {
  const value = read(root);
  return value.shape ? value : null;
}

async function waitForRead(root, options = {}) {
  const timeoutMs = Number(options.pickerTimeoutMs ?? 3000);
  const intervalMs = Number(options.intervalMs ?? 100);
  const startedAt = Date.now();
  let last = read(root);
  while (Date.now() - startedAt < timeoutMs) {
    if (last.ready) return last;
    await sleep(intervalMs);
    last = read(root);
  }
  return last;
}
// yz-c1l: 2026-09-28 drift replaced the "Select chat surface" radiogroup with
// a "Composer mode" group of plain buttons selected via aria-pressed.
const CHAT_SURFACE_GROUP_SELECTOR = '[role="radiogroup"][aria-label="Select chat surface"], [role="group"][aria-label="Composer mode"]';
const CHAT_SURFACE_CHAT_SELECTOR = '[role="radio"][data-tpp-toggle-value="chatgpt"]';
const CHAT_SURFACE_WORK_SELECTOR = '[role="radio"][data-tpp-toggle-value="work"]';
// The 2026-09-28 composer pill dropped the __composer-pill class; the trigger
// is the composer menu button with this static aria-label (its
// data-codex-intelligence-trigger="true" attribute is the secondary hook).
const MODEL_TRIGGER_ARIA_LABEL = "Select ChatGPT model";
const MANUAL_HANDOFF_SHELL_SELECTORS = Object.freeze([
  "nav",
  "aside",
  "header",
  "footer",
  '[role="navigation"]',
  '[role="complementary"]',
  '[data-testid*="sidebar"]',
  '[aria-label*="sidebar"]',
  '[class~="sidebar"]',
  '[class~="side-panel"]'
]);

export function ownedWindowName(job) {
  const base = `${YOETZ_WINDOW_PREFIX}${job.run_id}:${job.job_id}`;
  const workspaceId = String(job?.workspace_id ?? "");
  const ownershipNonce = String(job?.ownership_nonce ?? "");
  return workspaceId || ownershipNonce
    ? `${base}|${encodeURIComponent(workspaceId)}|${encodeURIComponent(ownershipNonce)}`
    : base;
}

export function parseOwnedWindowName(value) {
  if (typeof value !== "string" || !value.startsWith(YOETZ_WINDOW_PREFIX)) {
    return null;
  }
  const [identity, workspaceId, ownershipNonce] = value
    .slice(YOETZ_WINDOW_PREFIX.length)
    .split("|");
  const separator = identity.lastIndexOf(":");
  if (separator <= 0 || separator === identity.length - 1) {
    return null;
  }
  const parsed = {
    run_id: identity.slice(0, separator),
    job_id: identity.slice(separator + 1)
  };
  if (workspaceId) {
    parsed.workspace_id = decodeMarkerField(workspaceId);
  }
  if (ownershipNonce) {
    parsed.ownership_nonce = decodeMarkerField(ownershipNonce);
  }
  return parsed.workspace_id === null || parsed.ownership_nonce === null ? null : parsed;
}

function decodeMarkerField(value) {
  try {
    return decodeURIComponent(value);
  } catch {
    return null;
  }
}

export function chatgptJobUrl(runId) {
  const url = new URL("https://chatgpt.com/");
  url.searchParams.set("_yoetz", runId);
  return url.toString();
}

export function chatgptConversationJobUrl(conversationId, runId) {
  const url = new URL(`https://chatgpt.com/c/${encodeURIComponent(conversationId)}`);
  url.searchParams.set("_yoetz", runId);
  return url.toString();
}

export function classifyManualHandoff({ url = "", title = "", text = "" } = {}) {
  const pathname = manualHandoffPathname(url);
  const conversationRoute = /^\/c\/[^/]+$/.test(pathname);
  const normalizedTitle = conversationRoute ? "" : normalizeText(title).toLowerCase();
  const normalizedText = normalizeText(text).toLowerCase();
  // Usage-limit wall (Enterprise/Team monthly cap): the page is authenticated
  // but the model selector is suppressed by an "Usage limit reached" overlay.
  // Check this before challenge/login so a nav item like "security check"
  // does not false-positive into challenge_required.
  //
  // Trigger ONLY on the wall-up signals — the overlay sentence "Usage limit
  // reached" and "0% remaining" — NOT on the healthy-page usage widget
  // ("Monthly usage limit / 43% remaining / Increase monthly limit"), which
  // every Enterprise account carries while perfectly usable. The remaining-
  // percent text is extracted for the message but does not itself trigger.
  const usageLimitTitle = /^usage limit(?:\s+reached)?(?:\s*(?:\||[-—])\s*(?:chatgpt|openai))?$/.test(normalizedTitle);
  const remainingPercent = (/\b(0\s*%\s*remaining)\b/.exec(normalizedText) || [])[1];
  if (usageLimitTitle
      || /\busage limit reached\b/.test(normalizedText)
      || /\b0\s*%\s*remaining\b/.test(normalizedText)) {
    return {
      state: "usage_limit_reached",
      message: remainingPercent
        ? `ChatGPT workspace usage limit reached (${remainingPercent})`
        : "ChatGPT workspace usage limit reached"
    };
  }
  const challengeRoute = /^\/cdn-cgi\/challenge-platform(?:\/|$)/.test(pathname);
  const challengeTitle = /^(?:just a moment(?:\.\.\.)?|checking your browser(?:\.\.\.)?)(?:\s*(?:\||[-—])\s*(?:chatgpt|openai))?$/.test(normalizedTitle);
  if (challengeRoute
      || challengeTitle
      || /captcha|cloudflare|checking your browser|attention required|security check|just a moment|verify you are human|cf-chl/.test(normalizedText)) {
    return {
      state: "challenge_required",
      message: "ChatGPT requires manual challenge completion"
    };
  }
  const loginRoute = /^\/(?:auth\/(?:login|oauth)|login|oauth)(?:\/|$)/.test(pathname);
  const loginTitle = /^(?:log in|login|sign in)(?:\s*(?:\||[-—])\s*(?:chatgpt|openai))?$/.test(normalizedTitle);
  if (loginRoute
      || loginTitle
      || /\blog in\b|\blogin\b|\bsign in\b|\bsign up\b|continue with google/.test(normalizedText)) {
    return {
      state: "login_required",
      message: "ChatGPT login required in this Chrome profile"
    };
  }
  const rateLimitTitle = /^(?:rate limited|too many requests|try again later)(?:\s*(?:\||[-—])\s*(?:chatgpt|openai))?$/.test(normalizedTitle);
  if (rateLimitTitle || /\brate limits?\b|\btoo many requests\b|\btry again later\b/.test(normalizedText)) {
    return {
      state: "rate_limited",
      message: "ChatGPT is rate limited"
    };
  }
  return null;
}

export function classifyWaitManualHandoff({ url = "", title = "", text = "" } = {}) {
  return classifyManualHandoff({ url, title, text });
}

// A "Too many requests" modal can mount late — after the prepare-time
// classifyManualHandoff scan — and surface as a generic composer/surface/picker
// not-found. Re-check the manual-handoff context at every phase failure and
// fail closed with rate_limited when the modal is up. Returns the rate-limited
// handoff ({ state, message }) or null.
// yz-er5: Blocking-state classifier for the ChatGPT recipe. The content
// script's assertNoBlockingState guard calls classifyBlockingState?.(root,
// { forceScan }) at every phase boundary (prepare, model_selection, upload,
// send, wait_response). Without this export, dom.classifyBlockingState is
// undefined for the ChatGPT adapter (which imports from chatgpt-dom.js, not
// claude-dom.js), so the guard is a no-op and a rate-limit modal that mounts
// mid-phase is missed until the next extraction.
//
// Map rateLimitedHandoff to the shape assertNoBlockingState throws:
// { code, message, state } or null. forceScan is accepted but ignored —
// rateLimitedHandoff already scans surfaces + body with the right gates.
export function classifyBlockingState(root = document, { forceScan = false } = {}) {
  const handoff = rateLimitedHandoff(root);
  if (!handoff) {
    return null;
  }
  return {
    code: handoff.state ?? "rate_limited",
    message: handoff.message ?? handoff.text ?? "Too many requests",
    state: handoff.state ?? "rate_limited"
  };
}

export function rateLimitedHandoff(root = document) {
  // The composer short-circuit in manualHandoffContext returns empty text
  // whenever the composer is mounted, but a rate-limit overlay can leave the
  // composer visible while suppressing interaction. Scan the interstitial
  // surfaces plus document.body.innerText directly, without the short-circuit,
  // so a portal-div modal (not [role=alert]/[role=dialog]/[aria-live]) still
  // surfaces its message.
  //
  // Concatenate surfaces + body (an unrelated [role=alert] toast with text
  // must not shadow the body modal), and gate the body scan on !hasTranscript:
  // a yoetz prompt or transcript that contains the words "Too many requests"
  // (we send logs) would relabel a real composer failure as rate_limited.
  // Surfaces + title still catch the modal when a transcript is present.
  //
  // Return whichever terminal manual handoff matches: a rate-limit modal with
  // a "Log in" CTA classifies as login_required, and all three terminal states
  // (challenge / login / rate_limited) must surface instead of the generic
  // not-found error.
  const win = root?.defaultView ?? globalThis;
  const hasTranscript = hasConversationResidue(root);
  const surfaces = manualHandoffSurfaces(root, { hasTranscript });
  const chunks = [];
  for (const surface of surfaces) {
    collectManualHandoffSurfaceText(surface, chunks);
  }
  const surfaceText = normalizeText(chunks.join("\n"));
  // yz-2fz: The no-transcript body fallback exists for portal-div modals that
  // are not [role=dialog]/[role=alert]/[aria-live]. Raw body.innerText carried
  // the whole page shell, so a sidebar conversation title containing "rate
  // limit" classified a healthy page as rate_limited with no wall present.
  // The fallback must never read navigation/history regions, so it goes
  // through the shell-skipping collector (nav/aside/header/footer/sidebar,
  // conversation turns, and editable nodes are excluded) while portal modals
  // appended to body still surface their text.
  const bodyChunks = [];
  if (!hasTranscript) collectManualHandoffSurfaceText(root?.body, bodyChunks);
  const bodyText = normalizeText(bodyChunks.join("\n"));
  const text = normalizeText(`${surfaceText}\n${bodyText}`);
  const handoff = classifyManualHandoff({
    url: String(win.location?.href ?? ""),
    title: String(root?.title ?? ""),
    text
  });
  return handoff ?? null;
}

// yz-83b: Dismiss the 'Too many requests' modal by clicking its 'Got it'
// button. The modal is [role=dialog][data-state=open] containing the rate-limit
// text and a 'Got it' control. Dismissing removes the overlay and the inert
// attribute on the conversation container, making the already-rendered answer
// readable. This does NOT lift the server-side throttle.
//
// Fail-closed: returns null if no open dialog is found, if the dialog does not
// contain a 'Got it' control, or if the click does not dismiss the dialog.
// The caller must re-read [role=dialog] state after the gesture — the click is
// never proof.
// yz-83b: Find the rate-limit modal dialog specifically — not just any open
// dialog. The rate-limit modal contains 'Too many requests' wording. If another
// dialog is open (share sheet, upload dialog, survey), we must not click inside
// it. Both dismissRateLimitModal and rateLimitModalOpen use this helper.
function findRateLimitDialog(root = document) {
  const openDialogs = Array.from(
    root?.querySelectorAll?.('[role="dialog"][data-state="open"]') ?? []
  );
  return openDialogs.find((dialog) => {
    const text = normalizeText(dialog.innerText ?? dialog.textContent ?? '').toLowerCase();
    return /too many requests/.test(text);
  }) ?? null;
}

export function dismissRateLimitModal(root = document) {
  const dialog = findRateLimitDialog(root);
  if (!dialog) {
    return null;
  }
  // Find the 'Got it' control inside the dialog. Try button/[role=button]
  // first (the common case). If that finds nothing, fall back to the DEEPEST
  // element whose own text is exactly 'got it' — not the first, because
  // querySelectorAll('*') returns in document order and every ancestor wrapper
  // whose textContent is 'Got it' would match first.
  //
  // Live observation (2026-09-13, ext_937d, run 20260913T160202Z_45bf2d):
  // The picker reader reported dialog buttons=[] but the dialog text included
  // 'Got it'. The actual tag/attributes were not captured because the picker
  // reader doesn't enumerate dialog children. The fallback below handles this
  // case.
  const buttonCandidates = Array.from(
    dialog.querySelectorAll?.('button, [role="button"]') ?? []
  );
  let gotIt = buttonCandidates.find((btn) => {
    const text = normalizeText(btn.innerText ?? btn.textContent ?? '').toLowerCase();
    return text === 'got it' || text.startsWith('got it');
  });
  if (!gotIt) {
    // Fallback: scan all elements, pick the DEEPEST (last in document order)
    // whose own text is exactly 'got it'. This avoids clicking an outer
    // wrapper when the actual control is a leaf element inside it.
    const allElements = Array.from(dialog.querySelectorAll?.('*') ?? []);
    const matches = allElements.filter((el) => {
      const ownText = normalizeText(el.innerText ?? el.textContent ?? '').toLowerCase().trim();
      return ownText === 'got it';
    });
    gotIt = matches.length > 0 ? matches[matches.length - 1] : null;
  }
  if (!gotIt) {
    return null;
  }
  // Gesture only — do NOT re-read dialog state in the same tick. ChatGPT's
  // dialog is Radix: click schedules a React state update; data-state flips
  // to 'closed' on the next commit, and the node unmounts later still
  // (Presence waits for the exit animation — in a background tab that
  // transition never runs). A synchronous re-read always sees the dialog
  // still open and returns null, making the dismiss a no-op live.
  // The caller polls rateLimitModalOpen() with a bounded window after this.
  try {
    gotIt.click?.();
  } catch {
    return null;
  }
  return {
    clicked: true,
    control_text: normalizeText(gotIt.innerText ?? gotIt.textContent ?? '')
  };
}

// yz-83b: Read-only check whether the rate-limit modal dialog is still open.
// The SW polls this after dismissRateLimitModal with a bounded window until
// open===false before re-extracting.
export function rateLimitModalOpen(root = document) {
  const dialog = findRateLimitDialog(root);
  return Boolean(dialog);
}

// yz-uv4: the one-time "Pro consumes usage faster" notice. It is a
// [role=dialog][data-state=open] whose title text is "Pro consumes usage
// faster", with "Adjust effort" / "Got it" / "Close dialog" controls. It
// mounts right after the picker sets Pro and blocks the send click, leaving
// the prompt in the composer with no turn (live run 20261215T120915Z_2f28aa).
// Match the SCOPED dialog text only (never body.innerText — the sidebar can
// carry the same words), and require the exact title so a different dialog
// (share sheet, survey, rate limit) is never touched.
function findProUsageNoticeDialog(root = document) {
  const openDialogs = Array.from(
    root?.querySelectorAll?.('[role="dialog"][data-state="open"]') ?? []
  );
  return openDialogs.find((dialog) => {
    const text = normalizeText(dialog.innerText ?? dialog.textContent ?? '').toLowerCase();
    return /pro consumes usage faster/.test(text);
  }) ?? null;
}

// Read-only: is the Pro usage notice still open? Polled after the dismiss
// gesture (Radix flips data-state on the next commit, never synchronously).
export function proUsageNoticeOpen(root = document) {
  return Boolean(findProUsageNoticeDialog(root));
}

// Dismiss the Pro usage notice with its "Got it" control. NEVER click
// "Adjust effort" (that would change the just-verified Pro effort). Reuses
// the yz-83b Got-it location strategy: button/[role=button] first, then the
// deepest element whose own text is exactly "got it". Fail-closed: returns
// null when there is no notice, no Got-it control, or the click throws; the
// caller re-reads proUsageNoticeOpen() to confirm dismissal (the click is
// never proof).
export function dismissProUsageNotice(root = document) {
  const dialog = findProUsageNoticeDialog(root);
  if (!dialog) return null;
  const buttonCandidates = Array.from(
    dialog.querySelectorAll?.('button, [role="button"]') ?? []
  );
  let gotIt = buttonCandidates.find((btn) => {
    const text = normalizeText(btn.innerText ?? btn.textContent ?? '').toLowerCase();
    return text === 'got it' || text.startsWith('got it');
  });
  if (!gotIt) {
    const allElements = Array.from(dialog.querySelectorAll?.('*') ?? []);
    const matches = allElements.filter((el) => {
      const ownText = normalizeText(el.innerText ?? el.textContent ?? '').toLowerCase().trim();
      return ownText === 'got it';
    });
    gotIt = matches.length > 0 ? matches[matches.length - 1] : null;
  }
  if (!gotIt) return null;
  try {
    gotIt.click?.();
  } catch {
    return null;
  }
  return {
    clicked: true,
    control_text: normalizeText(gotIt.innerText ?? gotIt.textContent ?? '')
  };
}

export function findComposer(root = document) {
  return firstVisible(root, [
    "#prompt-textarea",
    'div[contenteditable="true"][role="textbox"]',
    'textarea[placeholder*="Message"]',
    'textarea[data-testid*="composer"]',
    'textarea',
    'div[contenteditable="true"][data-testid*="composer"]',
    'div[contenteditable="true"]'
  ]);
}

export function findAuthenticatedComposer(root = document) {
  return firstVisible(root, [
    "#prompt-textarea",
    // yz-c1l: 2026-09-28 drift dropped the #prompt-textarea id; the composer is
    // now the ProseMirror contenteditable textbox. The class qualifier keeps
    // the match ChatGPT-specific (generic editor textboxes stay rejected).
    'div[contenteditable="true"][role="textbox"].ProseMirror',
    'textarea[data-testid*="composer"]',
    'div[contenteditable="true"][data-testid*="composer"]'
  ]);
}

export function findFileInput(root = document) {
  return findFileInputControl(root, { allowHidden: true });
}

function findFileInputControl(root = document, options = {}) {
  return firstInComposerScopes(root, [
    'input[type="file"][accept*="text"]',
    'input[type="file"]'
  ], options);
}

export function findSendButton(root = document) {
  return findSendButtonControl(root, { requireEnabled: true });
}

export function findModelButton(root = document) {
  const scopes = modelControlScopes(root);
  for (const scope of scopes) {
    const buttons = Array.from(scope.querySelectorAll('button[aria-haspopup="menu"]'))
      .filter((node) => isVisible(node, { allowDisabled: true }) && !isTranscriptModelControl(node));
    const labeledTrigger = buttons.find((node) => node.getAttribute?.("aria-label") === MODEL_TRIGGER_ARIA_LABEL)
      ?? buttons.find((node) => node.getAttribute?.("data-codex-intelligence-trigger") === "true");
    if (labeledTrigger) {
      return labeledTrigger;
    }
    const composerPills = buttons.filter((node) => classTokens(node).includes("__composer-pill"));
    const grammarPill = composerPills.find((node) => modelPillSummaryMatches(modelControlLabel(node)))
      ?? buttons.find((node) => modelPillSummaryMatches(modelControlLabel(node)));
    if (grammarPill) {
      return grammarPill;
    }
    const familyTokenPill = composerPills.find((node) => pillHasModelFamilyToken(modelControlLabel(node)));
    if (familyTokenPill) {
      return familyTokenPill;
    }
    if (composerPills[0]) {
      return composerPills[0];
    }
  }
  return null;
}

export function getPageText(root = document) {
  return String(root.body?.innerText ?? root.documentElement?.innerText ?? "");
}

export function manualHandoffContext(root = document) {
  if (findAuthenticatedComposer(root)) {
    return {
      authenticated: true,
      title: "",
      text: ""
    };
  }

  const hasTranscript = hasConversationResidue(root);
  const surfaces = manualHandoffSurfaces(root, { hasTranscript });
  const chunks = [];
  for (const surface of surfaces) {
    collectManualHandoffSurfaceText(surface, chunks);
  }
  const hasShell = hasManualHandoffShell(root);
  if (surfaces.length > 0 || hasShell || hasTranscript) {
    return {
      authenticated: false,
      title: "",
      text: normalizeText(chunks.join("\n"))
    };
  }
  return {
    authenticated: false,
    title: String(root.title ?? ""),
    text: getPageText(root)
  };
}

export function markOwnership(root, job) {
  const target = root.documentElement ?? root.body;
  if (!target) {
    return false;
  }
  target.setAttribute(OWNERSHIP_ATTR, job.job_id);
  target.setAttribute("data-yoetz-run-id", job.run_id);
  if (job.workspace_id) {
    target.setAttribute("data-yoetz-workspace-id", job.workspace_id);
  }
  if (job.ownership_nonce) {
    target.setAttribute("data-yoetz-ownership-nonce", job.ownership_nonce);
  }
  return true;
}

export function assertOwnedPage(win, job) {
  const parsed = parseOwnedWindowName(win.name);
  return ownershipMatchesJob(parsed, job);
}

function ownershipMatchesJob(parsed, job) {
  return parsed?.job_id === job?.job_id
    && parsed?.run_id === job?.run_id
    && (job?.workspace_id == null || parsed?.workspace_id === job.workspace_id)
    && (job?.ownership_nonce == null || parsed?.ownership_nonce === job.ownership_nonce);
}

export async function insertPrompt(root, prompt, options = {}) {
  let composer;
  try {
    composer = await waitForElement(root, findComposer, "ChatGPT composer", options);
  } catch (error) {
    // A late "Too many requests" modal suppresses the composer; re-check the
    // manual-handoff context and fail closed with rate_limited when it is up.
    const rateLimited = rateLimitedCommandError(root, { phase: "send", side_effect_started: true });
    if (rateLimited) {
      throw rateLimited;
    }
    throw error;
  }
  composer.focus();
  if ("value" in composer) {
    setInputValue(composer, prompt);
    dispatchTextInput(composer, "input", prompt);
    composer.dispatchEvent(new Event("change", { bubbles: true }));
  } else {
    insertContenteditableText(root, composer, prompt);
  }
  await waitForCondition(
    () => composerContainsPrompt(findComposer(root), prompt),
    `ChatGPT composer did not accept prompt text (${sendReadinessDiagnostics(root)})`,
    {
      timeoutMs: Number(options.timeoutMs ?? DEFAULT_WAIT_TIMEOUT_MS),
      intervalMs: Number(options.intervalMs ?? DEFAULT_WAIT_INTERVAL_MS)
    }
  );
  return true;
}

export async function uploadFile(root, file, options = {}) {
  let input = findFileInputControl(root, { allowHidden: true });
  if (!input) {
    await openAttachmentUi(root, options);
    input = await waitForElement(
      root,
      (scope) => findFileInputControl(scope, { allowHidden: true }),
      "ChatGPT file input",
      options
    );
  }
  const baselineAttachments = attachmentNodeKeys(findAttachmentCandidates(root));
  const dataTransfer = new DataTransfer();
  dataTransfer.items.add(file);
  input.files = dataTransfer.files;
  input.dispatchEvent(new Event("input", { bubbles: true }));
  input.dispatchEvent(new Event("change", { bubbles: true }));
  return waitForUploadComplete(root, file, { ...options, baselineAttachments });
}

export async function ensureFreshChat(root = document, job = {}, options = {}) {
  const win = options.window ?? root.defaultView ?? globalThis;
  if (String(win.location?.pathname ?? "").startsWith("/c/")) {
    const newChat = await waitForElement(root, findNewChatControl, "ChatGPT new chat control", {
      timeoutMs: Number(options.timeoutMs ?? 10000),
      intervalMs: Number(options.intervalMs ?? DEFAULT_WAIT_INTERVAL_MS)
    });
    newChat.click();
    await waitForCondition(
      () => !String(win.location?.pathname ?? "").startsWith("/c/"),
      "ChatGPT did not leave an existing conversation after New Chat",
      options
    );
  }
  await waitForCondition(
    () => !hasConversationResidue(root),
    "ChatGPT old conversation transcript did not clear before starting a fresh chat",
    {
      timeoutMs: Number(options.timeoutMs ?? 10000),
      intervalMs: Number(options.intervalMs ?? DEFAULT_WAIT_INTERVAL_MS)
    }
  );

  let composer;
  try {
    composer = await waitForElement(root, findComposer, "ChatGPT composer", options);
  } catch (error) {
    const rateLimited = rateLimitedCommandError(root, { phase: "upload", side_effect_started: false });
    if (rateLimited) {
      throw rateLimited;
    }
    throw error;
  }
  const draftChars = editableText(composer).length;
  const attachments = findAttachmentTiles(root, { composerOnly: true });
  const residue = conversationResidue(root);
  const notFresh = (composerTextChars) => new Error(`ChatGPT tab is not a clean fresh chat (${JSON.stringify({
    pathname: String(win.location?.pathname ?? ""),
    run_id: job.run_id ?? null,
    composer_text_chars: composerTextChars,
    attachment_count: attachments.length,
    ...residue
  })})`);
  if (attachments.length > 0 || residue.user_count > 0 || residue.assistant_count > 0 || residue.copy_button_count > 0) {
    throw notFresh(draftChars);
  }
  // ChatGPT restores an unsent new-chat draft, for example the prompt of an
  // earlier run that failed before Send. A new chat has nothing else to lose,
  // so the draft is cleared rather than refused.
  if (draftChars > 0) {
    clearComposerText(root, composer);
    try {
      await waitForCondition(
        () => editableText(findComposer(root)).length === 0,
        "ChatGPT composer kept its old draft",
        {
          timeoutMs: Number(options.timeoutMs ?? 10000),
          intervalMs: Number(options.intervalMs ?? DEFAULT_WAIT_INTERVAL_MS)
        }
      );
    } catch {
      throw notFresh(editableText(findComposer(root)).length);
    }
  }
  return {
    status: "fresh",
    pathname: String(win.location?.pathname ?? ""),
    composer_text_chars: 0,
    cleared_draft_chars: draftChars,
    attachment_count: 0,
    ...residue
  };
}

export async function ensureConversationLoaded(root = document, conversationId, options = {}) {
  const win = options.window ?? root.defaultView ?? globalThis;
  const pathname = String(win.location?.pathname ?? "");
  const loadedConversationId = conversationIdFromPathname(pathname);
  if (loadedConversationId !== conversationId) {
    const code = loadedConversationId ? "conversation_not_loaded" : "conversation_unavailable";
    throw chatgptCommandError(
      code,
      code === "conversation_unavailable"
        ? `ChatGPT conversation ${conversationId} is unavailable; current URL is ${currentLocationForError(win)}`
        : `ChatGPT conversation ${conversationId} did not load; current URL is ${currentLocationForError(win)}`,
      {
        phase: "upload",
        side_effect_started: false,
        requested_conversation_id: conversationId,
        current_conversation_id: loadedConversationId,
        current_url: currentLocationForError(win),
        current_pathname: pathname
      }
    );
  }
  const unavailable = conversationUnavailableState(root, win);
  if (unavailable) {
    throw conversationUnavailableError(conversationId, loadedConversationId, win, pathname, unavailable);
  }
  try {
    await waitForElement(root, findComposer, "ChatGPT composer", options);
  } catch (error) {
    const rateLimited = rateLimitedCommandError(root, { phase: "upload", side_effect_started: false });
    if (rateLimited) {
      throw rateLimited;
    }
    throw chatgptCommandError(
      "conversation_unavailable",
      `ChatGPT conversation ${conversationId} is unavailable; composer did not load at ${currentLocationForError(win)}: ${String(error?.message ?? error)}`,
      {
        phase: "upload",
        side_effect_started: false,
        requested_conversation_id: conversationId,
        current_conversation_id: loadedConversationId,
        current_url: currentLocationForError(win),
        current_pathname: pathname
      }
    );
  }
  const currentPathname = String(win.location?.pathname ?? "");
  const currentConversationId = conversationIdFromPathname(currentPathname);
  if (currentConversationId !== conversationId) {
    const code = currentConversationId ? "conversation_not_loaded" : "conversation_unavailable";
    throw chatgptCommandError(
      code,
      code === "conversation_unavailable"
        ? `ChatGPT conversation ${conversationId} is unavailable; current URL is ${currentLocationForError(win)}`
        : `ChatGPT conversation ${conversationId} did not load; current URL is ${currentLocationForError(win)}`,
      {
        phase: "upload",
        side_effect_started: false,
        requested_conversation_id: conversationId,
        current_conversation_id: currentConversationId,
        current_url: currentLocationForError(win),
        current_pathname: currentPathname
      }
    );
  }
  const postComposerUnavailable = conversationUnavailableState(root, win);
  if (postComposerUnavailable) {
    throw conversationUnavailableError(conversationId, currentConversationId, win, currentPathname, postComposerUnavailable);
  }
  return {
    status: "loaded",
    conversation_id: conversationId,
    pathname: currentPathname
  };
}

function conversationUnavailableError(conversationId, currentConversationId, win, pathname, unavailable) {
  return chatgptCommandError(
    "conversation_unavailable",
    `ChatGPT conversation ${conversationId} is unavailable at ${currentLocationForError(win)}${unavailable.reason ? `: ${unavailable.reason}` : ""}`,
    {
      phase: "upload",
      side_effect_started: false,
      requested_conversation_id: conversationId,
      current_conversation_id: currentConversationId,
      current_url: currentLocationForError(win),
      current_pathname: pathname,
      unavailable_reason: unavailable.reason
    }
  );
}

// Hidden tabs hydrate late (tens of seconds), and interacting with the page
// before hydration completes can wedge it permanently: the composer pill
// opens an empty menu whose items and handlers never attach. In a genuinely
// hidden tab, hold off until the composer pill node has been stable for a
// few seconds. The MAIN-world visibility shim does not reach this isolated
// world, so document.hidden here reflects the tab's real visibility.
async function waitForHiddenTabHydration(root, options = {}) {
  const doc = typeof root?.hidden === "boolean" ? root : root?.ownerDocument;
  if (doc?.hidden !== true) return "visible";
  const totalMs = Number(options.hydrationTimeoutMs ?? 30000);
  const stabilityMs = Number(options.hydrationStabilityMs ?? 3000);
  const deadline = Date.now() + totalMs;
  const attr = (name) => doc.documentElement?.getAttribute?.(name) === "1";
  const shimPresent = attr("data-yoetz-shim");
  // With the MAIN-world shim present it stamps data-yoetz-hydrated once the
  // composer pill carries a React fiber; the server-rendered skeleton is
  // stable but handler-less, so node stability must not short-circuit the
  // flag wait. A short stability window is reserved at the END of the same
  // total budget as a secondary gate for a shim whose pill probe never
  // matched; the whole gate never exceeds hydrationTimeoutMs.
  const reservedMs = shimPresent ? Math.min(Math.max(stabilityMs * 2, stabilityMs + 1000), totalMs / 2) : 0;
  if (shimPresent) {
    const flagDeadline = deadline - reservedMs;
    while (Date.now() < flagDeadline) {
      if (attr("data-yoetz-hydrated")) return "flag";
      await sleep(500);
    }
  }
  let last = findModelButton(root);
  let stableSince = Date.now();
  while (Date.now() < deadline) {
    await sleep(500);
    if (shimPresent && attr("data-yoetz-hydrated")) return "flag";
    const current = findModelButton(root);
    if (!current || current !== last) {
      last = current;
      stableSince = Date.now();
      continue;
    }
    if (Date.now() - stableSince >= stabilityMs) {
      return shimPresent ? "flag_timeout_node_stability" : "node_stability";
    }
  }
  return "timeout";
}

export async function configureModelState(root, job = {}) {
  const hydrationSignal = await waitForHiddenTabHydration(root, modelSelectionOptionsForJob(job));
  const surface = await ensureChatSurface(root, modelSelectionOptionsForJob(job));
  if (!surface.ok) {
    // A late "Too many requests" modal suppresses the Chat surface toggle;
    // re-check the manual-handoff context and fail closed with rate_limited.
    const rateLimited = rateLimitedCommandError(root, { phase: "model_selection", side_effect_started: false });
    if (rateLimited) {
      throw rateLimited;
    }
    return {
      hydration_signal: hydrationSignal,
      status: "unavailable",
      model_used: null,
      requested_model: modelSelectionStrategyForJob(job) === "current"
        ? "current"
        : CHATGPT_LATEST_CHAT_PRO_MODEL,
      available_options: [],
      available_families: [],
      family_status: "unverified",
      effort_status: "unverified",
      picker_family_status: "unverified",
      picker_effort_status: "unverified",
      closed_pill_family_status: "skipped",
      closed_pill_effort_status: "skipped",
      closed_pill_text: null,
      failure_reason: surface.failure_reason,
      warning: surface.warning,
      warnings: [],
      ...surfaceResultFields(surface)
    };
  }

  if (modelSelectionStrategyForJob(job) === "current") {
    const modelButton = await waitForModelButton(root, { timeoutMs: 1500, intervalMs: 250 });
    const pillText = modelControlLabel(modelButton);
    if (!modelButton || !pillText) {
      return {
        hydration_signal: hydrationSignal,
        status: "unavailable",
        model_used: null,
        requested_model: "current",
        family_status: "skipped",
        effort_status: "skipped",
        failure_reason: "current_model_pill_not_found",
        warning: "ChatGPT current model pill was not visible",
        ...surfaceResultFields(surface)
      };
    }
    return {
      hydration_signal: hydrationSignal,
      status: "current",
      model_used: pillText ?? "",
      requested_model: "current",
      available_options: [],
      available_families: [],
      family_status: "skipped",
      effort_status: "skipped",
      picker_family_status: "skipped",
      picker_effort_status: "skipped",
      closed_pill_family_status: "skipped",
      closed_pill_effort_status: "skipped",
      closed_pill_text: pillText ?? "",
      failure_reason: null,
      picker_shape: null,
      surface_trust: null,
      surface_descendants: [],
      effort_ceiling_label: null,
      advanced_rows: [],
      checkbox_probe: null,
      family_menu_probe: null,
      effort_control: null,
      effort_move_method: null,
      pill_text: pillText ?? "",
      family_label: null,
      family_label_candidates: [],
      family_label_source: null,
      picker_close_method: null,
      picker_close_verification: null,
      effort_options: [],
      warning: "model pinning bypassed — answer may come from any model",
      warnings: [],
      ...surfaceResultFields(surface)
    };
  }

  const selection = await selectLatestChatProModel(root, modelSelectionOptionsForJob(job));
  const warnings = selection.warning ? [selection.warning] : [];
  return {
    hydration_signal: hydrationSignal,
    status: selection.status,
    model_used: selection.model_used,
    requested_model: CHATGPT_LATEST_CHAT_PRO_MODEL,
    available_options: selection.available_options ?? [],
    available_families: selection.available_families ?? [],
    family_status: selection.family_status ?? "unverified",
    effort_status: selection.effort_status ?? "unverified",
    picker_family_status: selection.picker_family_status ?? "unverified",
    picker_effort_status: selection.picker_effort_status ?? "unverified",
    verified_effort_label: selection.verified_effort_label ?? null,
    closed_pill_family_status: selection.closed_pill_family_status ?? "skipped",
    closed_pill_effort_status: selection.closed_pill_effort_status ?? "skipped",
    closed_pill_text: selection.closed_pill_text ?? selection.pill_text ?? null,
    post_close_family_status: selection.post_close_family_status ?? "skipped",
    post_close_effort_status: selection.post_close_effort_status ?? "skipped",
    post_close_picker_shape: selection.post_close_picker_shape ?? null,
    post_close_picker_close_verification: selection.post_close_picker_close_verification ?? null,
    post_close_closed_pill_family_status: selection.post_close_closed_pill_family_status ?? null,
    post_close_closed_pill_effort_status: selection.post_close_closed_pill_effort_status ?? null,
    post_close_closed_pill_text: selection.post_close_closed_pill_text ?? null,
    post_close_failure_reason: selection.post_close_failure_reason ?? null,
    post_close_disabled_reason: selection.post_close_disabled_reason ?? null,
    failure_reason: selection.failure_reason ?? null,
    picker_shape: selection.picker_shape ?? null,
    surface_trust: selection.surface_trust ?? null,
    surface_descendants: selection.surface_descendants ?? [],
    effort_ceiling_label: selection.effort_ceiling_label ?? null,
    advanced_rows: selection.advanced_rows ?? [],
    checkbox_probe: selection.checkbox_probe ?? null,
    family_menu_probe: selection.family_menu_probe ?? null,
    effort_control: selection.effort_control ?? null,
    effort_move_method: selection.effort_move_method ?? null,
    pill_text: selection.pill_text ?? null,
    family_label: selection.family_label ?? null,
    family_label_candidates: selection.family_label_candidates ?? [],
    family_label_source: selection.family_label_source ?? null,
    picker_close_method: selection.picker_close_method ?? null,
    picker_close_verification: selection.picker_close_verification ?? null,
    effort_options: selection.effort_options ?? [],
    warning: warnings[0] ?? null,
    warnings,
    ...surfaceResultFields(surface)
  };
}

function openDialogTitle(dialog) {
  const heading = dialog?.querySelector?.("h2");
  return normalizeText(heading?.innerText ?? heading?.textContent ?? "");
}

function openDialogs(root) {
  return Array.from(root?.querySelectorAll?.('[role="dialog"][data-state="open"]') ?? []);
}

// Live 2026-12-16 (run 20261216T111235Z_af3d6f): this one-time notice opens on
// a fresh chat and hides the composer (aria-hidden) until it is closed. Only
// this exact title is closed; any other dialog is left alone.
function closeChatWorkMergeNotice(root) {
  const dialog = openDialogs(root)
    .find((node) => openDialogTitle(node) === "Chat and Work, all in one place");
  const close = Array.from(dialog?.querySelectorAll?.("button") ?? [])
    .find((node) => normalizeText(node.innerText ?? node.textContent ?? "") === "Close dialog");
  close?.click?.();
}

export async function ensureChatSurface(root, options = {}) {
  const timing = surfaceTiming(options);
  const startedAt = Date.now();
  let attempts = 0;
  let observedValues = [];
  let state = surfaceSelectionState(null);
  let clicks = 0;
  let lastClickAttempt = 0;
  let stableProof = null;
  let stableObservations = 0;
  let surfaceEvidenceSeen = options.surfaceEvidenceSeen === true;
  while (Date.now() - startedAt < timing.timeoutMs) {
    attempts += 1;
    closeChatWorkMergeNotice(root);
    const controls = findChatSurfaceControls(root);
    observedValues = observedSurfaceToggleValues(root);
    const visibleSurfaceToggleCount = visibleSurfaceToggleNodes(root).length;
    surfaceEvidenceSeen = surfaceEvidenceSeen || surfaceEvidencePresent(root);
    state = surfaceSelectionState(controls?.chat);
    const implicitProofReady = Date.now() - startedAt >= MIN_IMPLICIT_SURFACE_ABSENCE_MS;
    const proof = controls && surfaceSelectionIsChat(controls)
      && visibleSurfaceToggleCount === 2
      ? "controls"
      : !controls && !surfaceEvidenceSeen && implicitProofReady && implicitChatSurfaceProof(root, observedValues)
        ? "composer_aria"
        : null;
    if (proof === stableProof) {
      stableObservations += 1;
    } else {
      stableProof = proof;
      stableObservations = proof ? 1 : 0;
    }
    if (proof && stableObservations >= 2) {
      return {
        ok: true,
        elapsed_ms: Math.max(0, Date.now() - startedAt),
        attempts,
        timeout_ms: timing.timeoutMs,
        interval_ms: timing.intervalMs,
        verification_attempts: Math.max(0, attempts - 1),
        clicks,
        state,
        observed_values: observedValues,
        surface_evidence_seen: surfaceEvidenceSeen
      };
    }
    if (options.selectChat === false && surfaceEvidenceSeen && !proof) {
      return {
        ok: false,
        failure_reason: "chat_surface_selection_mismatch",
        warning: "ChatGPT Chat surface was not selected before send",
        elapsed_ms: Math.max(0, Date.now() - startedAt),
        attempts,
        timeout_ms: timing.timeoutMs,
        interval_ms: timing.intervalMs,
        verification_attempts: Math.max(0, attempts - 1),
        clicks,
        state,
        observed_values: observedValues,
        surface_evidence_seen: surfaceEvidenceSeen
      };
    }
    // A click can land before the toggle is live (live 2026-10-17): click the
    // freshly found Chat again while Work stays pressed. Clicking an
    // already-pressed Chat is a no-op.
    if (controls && !surfaceSelectionIsChat(controls)
      && clicks < CHAT_SURFACE_MAX_CLICKS
      && (clicks === 0 || attempts - lastClickAttempt >= CHAT_SURFACE_RECLICK_ATTEMPTS)) {
      realClick(controls.chat);
      clicks += 1;
      lastClickAttempt = attempts;
      stableProof = null;
      stableObservations = 0;
    }
    const remainingMs = timing.timeoutMs - (Date.now() - startedAt);
    if (remainingMs <= 0) break;
    await sleep(Math.min(timing.intervalMs, remainingMs));
  }
  const blockingTitle = openDialogs(root).map(openDialogTitle).find(Boolean)?.slice(0, 80);
  return {
    ok: false,
    failure_reason: clicks > 0 ? "chat_surface_selection_mismatch" : "chat_surface_control_not_found",
    warning: blockingTitle
      ? `A ChatGPT dialog blocks the page: "${blockingTitle}". Close it in Chrome, then run again`
      : clicks > 0
        ? "ChatGPT Chat surface could not be verified after selection"
        : 'ChatGPT Chat surface toggle not found or could not be read',
    elapsed_ms: Math.max(0, Date.now() - startedAt),
    attempts,
    timeout_ms: timing.timeoutMs,
    interval_ms: timing.intervalMs,
    verification_attempts: Math.max(0, attempts - 1),
    clicks,
    state,
    observed_values: observedValues,
    surface_evidence_seen: surfaceEvidenceSeen
  };
}

export async function resetModelSelectionState(root) {
  const leftovers = openComposerPickerLeftovers(root);
  if (!findPickerState(root) && leftovers.length === 0) {
    return { reset: true, picker_was_open: false };
  }
  for (const leftover of leftovers) {
    const closed = await closeModelPickerResult(root, leftover.trigger, null, {
      owningTrigger: leftover.trigger
    });
    if (!closed.ok && leftoverSurfaceIsOpen(root, leftover.trigger)) {
      throw chatgptCommandError(
        "model_picker_close_failed",
        "ChatGPT model picker remained open while resetting a restored model selection",
        { phase: "model_selection", side_effect_started: false }
      );
    }
  }
  if (findPickerState(root) || openComposerPickerLeftovers(root).length > 0) {
    const modelButton = findModelButton(root) ?? root.activeElement ?? root.body;
    if (!await closeModelPicker(root, modelButton)) {
      throw chatgptCommandError(
        "model_picker_close_failed",
        "ChatGPT model picker remained open while resetting a restored model selection",
        { phase: "model_selection", side_effect_started: false }
      );
    }
  }
  if (openComposerPickerLeftovers(root).length > 0) {
    throw chatgptCommandError(
      "model_picker_close_failed",
      "ChatGPT model picker remained open while resetting a restored model selection",
      { phase: "model_selection", side_effect_started: false }
    );
  }
  return { reset: true, picker_was_open: true };
}

function modelSelectionOptionsForJob(job = {}) {
  const options = {};
  if (job?.surface_evidence_seen === true) {
    options.surfaceEvidenceSeen = true;
  }
  if (job?.verified_six_pro === true) {
    options.verifiedSixPro = true;
  }
  const timeoutMs = Number(job?.model_selection_timeout_ms);
  if (Number.isFinite(timeoutMs) && timeoutMs > 0) {
    options.timeoutMs = timeoutMs;
  }
  const intervalMs = Number(job?.model_selection_interval_ms);
  if (Number.isFinite(intervalMs) && intervalMs > 0) {
    options.intervalMs = intervalMs;
  }
  const hydrationTimeoutMs = Number(job?.hydration_timeout_ms);
  if (Number.isFinite(hydrationTimeoutMs) && hydrationTimeoutMs > 0) {
    options.hydrationTimeoutMs = hydrationTimeoutMs;
  }
  const hydrationStabilityMs = Number(job?.hydration_stability_ms);
  if (Number.isFinite(hydrationStabilityMs) && hydrationStabilityMs > 0) {
    options.hydrationStabilityMs = hydrationStabilityMs;
  }
  // Thread the picker-open tuning options through the same way. Without this
  // the pickerTimeoutMs / settleMs / openAttempts a caller passes to
  // configureModelState were silently dropped on the floor — every picker-open
  // loop ran its full default budget (8 attempts x ~3s of real settles), which
  // is what made the fail-closed picker tests take ~29s each in CI.
  const pickerTimeoutMs = Number(job?.picker_timeout_ms ?? job?.pickerTimeoutMs);
  if (Number.isFinite(pickerTimeoutMs) && pickerTimeoutMs > 0) {
    options.pickerTimeoutMs = pickerTimeoutMs;
  }
  const settleMs = Number(job?.picker_settle_ms ?? job?.settleMs);
  if (Number.isFinite(settleMs) && settleMs > 0) {
    options.settleMs = settleMs;
  }
  const openAttempts = Number(job?.picker_open_attempts ?? job?.openAttempts);
  if (Number.isFinite(openAttempts) && openAttempts > 0) {
    options.openAttempts = openAttempts;
  }
  return options;
}

function surfaceTiming(options = {}) {
  return {
    timeoutMs: positiveMs(options.timeoutMs, 30000),
    intervalMs: positiveMs(options.intervalMs, 250)
  };
}

function positiveMs(value, fallback) {
  const number = Number(value);
  return Number.isFinite(number) && number > 0 ? number : fallback;
}

function findChatSurfaceControls(root) {
  const candidates = [];
  for (const group of visibleSurfaceGroups(root)) {
    // The 2026-09-28 "Composer mode" group carries plain buttons matched by
    // exact label; the pre-drift radiogroup stays hook-only so unexpected
    // data-tpp-toggle-value values keep failing closed.
    const textLabels = group.getAttribute?.("role") === "group";
    const chats = surfaceToggleNodes(group, CHAT_SURFACE_CHAT_SELECTOR, textLabels ? "Chat" : null);
    const works = surfaceToggleNodes(group, CHAT_SURFACE_WORK_SELECTOR, textLabels ? "Work" : null);
    if (chats.length !== 1 || works.length !== 1) {
      return null;
    }
    // Fail closed if the mode group grows a third pressed control the Chat/Work
    // pair would otherwise ignore (ChatGPT Pro review of PR #562).
    if (textLabels && modeGroupHasForeignPressedControl(group, chats[0], works[0])) {
      return null;
    }
    candidates.push({
      group,
      chat: chats[0],
      work: works[0],
      shape: textLabels ? "composer_mode" : "radiogroup"
    });
  }
  return candidates.length === 1 ? candidates[0] : null;
}

function modeGroupHasForeignPressedControl(group, chat, work) {
  return Array.from(group.querySelectorAll("button"))
    .some((node) => node !== chat
      && node !== work
      && node.getAttribute?.("aria-pressed") === "true");
}

function surfaceToggleNodes(group, hookSelector, textLabel) {
  const byHook = Array.from(group.querySelectorAll(hookSelector))
    .filter((node) => isVisibleSurfaceRadio(node));
  if (byHook.length > 0 || !textLabel) {
    return byHook;
  }
  return Array.from(group.querySelectorAll("button"))
    .filter((node) => textOf(node) === textLabel)
    .filter((node) => isVisibleSurfaceRadio(node));
}

function visibleSurfaceGroups(root) {
  return Array.from(root?.querySelectorAll?.(CHAT_SURFACE_GROUP_SELECTOR) ?? [])
    .filter((group) => isVisible(group, { allowDisabled: true, allowNoLayout: true }));
}

function surfaceEvidencePresent(root) {
  return (root?.querySelectorAll?.(CHAT_SURFACE_GROUP_SELECTOR)?.length ?? 0) > 0
    || (root?.querySelectorAll?.('[role="radio"][data-tpp-toggle-value]')?.length ?? 0) > 0;
}

function visibleSurfaceToggleNodes(root) {
  const radios = Array.from(root?.querySelectorAll?.('[role="radio"][data-tpp-toggle-value]') ?? []);
  const modeButtons = visibleSurfaceGroups(root)
    .filter((group) => group.getAttribute?.("role") === "group")
    .flatMap((group) => Array.from(group.querySelectorAll("button")))
    .filter((node) => textOf(node) === "Chat" || textOf(node) === "Work");
  return [...radios, ...modeButtons].filter((node) => isVisibleSurfaceRadio(node));
}

function observedSurfaceToggleValues(root) {
  return visibleSurfaceToggleNodes(root)
    .map((node) => node?.getAttribute?.("data-tpp-toggle-value"))
    .filter(Boolean)
    .filter((value, index, values) => values.indexOf(value) === index)
    .slice(0, 10);
}

// Implicit Chat-surface proof (no Chat/Work toggle) rests on the composer
// label. "Chat with ChatGPT" is the pre-drift label. "Ask ChatGPT" proves
// Chat on a conversation page and, since the GPT-6.3 Astra drift, on a fresh
// page too: live 2026-12-15 a fresh chat renders NO Chat/Work toggle and its
// composer reads "Ask ChatGPT" (run 20261215T110359Z_eb5134, yz-89b). The
// fresh-page proof still goes only through this implicit path: no surface
// evidence for MIN_IMPLICIT_SURFACE_ABSENCE_MS and 2 stable observations.
// "Work with ChatGPT" still fails. If a toggle is present, the controls path
// stays the only proof. The receipt validators accept both labels.
const CHAT_SURFACE_COMPOSER_ARIA_LABELS = new Set(["Chat with ChatGPT"]);
const CHAT_CONVERSATION_COMPOSER_ARIA_LABEL = "Ask ChatGPT";

function isChatSurfaceComposerAria(root, composer) {
  const label = composer?.getAttribute?.("aria-label");
  return CHAT_SURFACE_COMPOSER_ARIA_LABELS.has(label)
    || label === CHAT_CONVERSATION_COMPOSER_ARIA_LABEL;
}

function implicitChatSurfaceProof(root, observedValues) {
  if (observedValues.length > 0
    || surfaceEvidencePresent(root)) {
    return false;
  }
  return isChatSurfaceComposerAria(root, findComposer(root));
}

function hasPositiveLayout(element) {
  const rect = element?.getBoundingClientRect?.();
  return Number(rect?.width) > 0 && Number(rect?.height) > 0;
}

function isVisibleSurfaceRadio(element) {
  return isVisible(element, { allowDisabled: true, allowNoLayout: true })
    && hasPositiveLayout(element);
}

function surfaceSelectionState(node) {
  return {
    aria_checked: node?.getAttribute?.("aria-checked") ?? null,
    aria_pressed: node?.getAttribute?.("aria-pressed") ?? null,
    data_state: node?.getAttribute?.("data-state") ?? null
  };
}

function surfaceSelectionIsChat(controls) {
  const chat = surfaceSelectionState(controls?.chat);
  const work = surfaceSelectionState(controls?.work);
  if (chat.aria_checked !== null || work.aria_checked !== null) {
    return chat.aria_checked === "true" && work.aria_checked === "false";
  }
  return chat.aria_pressed === "true" && work.aria_pressed === "false";
}

function surfaceProofFields(controls, visibleSurfaceToggleCount, composer, proofKind) {
  const composerMode = proofKind === "explicit_composer_mode_buttons";
  return {
    surface_proof_kind: proofKind,
    surface_chat_state: controls ? surfaceSelectionState(controls.chat) : null,
    surface_work_state: controls ? surfaceSelectionState(controls.work) : null,
    surface_visible_toggle_count: visibleSurfaceToggleCount,
    surface_composer_aria: proofKind === "implicit_chat_composer_aria"
      ? composer?.getAttribute?.("aria-label") ?? null
      : null,
    surface_observed_labels: composerMode ? ["Chat", "Work"] : null,
    surface_foreign_pressed: composerMode ? false : null
  };
}

export function verifyChatSurface(root = document, options = {}) {
  const controls = findChatSurfaceControls(root);
  const observedValues = observedSurfaceToggleValues(root);
  const visibleSurfaceToggleCount = visibleSurfaceToggleNodes(root).length;
  const surfaceEvidenceSeen = options.surfaceEvidenceSeen === true
    || surfaceEvidencePresent(root);
  const controlsReady = Boolean(
    controls
    && visibleSurfaceToggleCount === 2
    && surfaceSelectionIsChat(controls)
  );
  const composer = findComposer(root);
  const implicitReady = !controls
    && !surfaceEvidenceSeen
    && visibleSurfaceGroups(root).length === 0
    && observedValues.length === 0
    && isChatSurfaceComposerAria(root, composer);
  const proofKind = controlsReady
    ? (controls.shape === "composer_mode"
      ? "explicit_composer_mode_buttons"
      : "explicit_chat_work_radios")
    : implicitReady
      ? "implicit_chat_composer_aria"
      : null;
  const proofFields = surfaceProofFields(controls, visibleSurfaceToggleCount, composer, proofKind);
  if (controlsReady || implicitReady) {
    return {
      ok: true,
      state: surfaceSelectionState(controls?.chat),
      observed_values: observedValues,
      surface_evidence_seen: surfaceEvidenceSeen,
      ...proofFields
    };
  }
  return {
    ok: false,
    failure_reason: controls ? "chat_surface_selection_mismatch" : "chat_surface_control_not_found",
    state: surfaceSelectionState(controls?.chat),
    observed_values: observedValues,
    surface_evidence_seen: surfaceEvidenceSeen,
    ...proofFields
  };
}

export function verifyChatgptModelSelectionBeforeSend(root = document, selection = {}) {
  const surface = verifyChatSurface(root, {
    surfaceEvidenceSeen: selection.surface_evidence_seen === true
  });
  const modelButton = findModelButton(root);
  const pillText = modelControlLabel(modelButton);
  const pickerOpen = Boolean(findPickerState(root))
    || openComposerPickerLeftovers(root).some((leftover) => leftoverSurfaceIsOpen(root, leftover.trigger));
  let currentFamilyStatus = closedPillFamilyStatus(
    pillText, selection.family_label, selection.family_label_candidates, pillSelectionSlug(modelButton)
  );
  if (selection.status === "selected" && currentFamilyStatus === "skipped"
    && !matchesVerifiedClosedPill(pillText, selection)) {
    currentFamilyStatus = "unverified";
  }
  const effortLabel = selection.status === "current" ? "Pro" : selection.verified_effort_label;
  const currentEffortStatus = pillConfirmsEffortLabel(pillText, effortLabel) ? "verified" : "unverified";
  const supportedShape = isSupportedPickerShape({ shape: selection.picker_shape });
  const familyCorroborated = selection.closed_pill_family_status === "verified"
    || selection.post_close_family_status === "verified";
  const closeVerification = selection.picker_close_verification;
  const selectedProofFieldsReady = selection.status === "selected"
    && selection.requested_model === CHATGPT_LATEST_CHAT_PRO_MODEL
    && selection.model_used === "Latest Pro"
    && selection.family_status === "verified"
    && selection.effort_status === "verified"
    && selection.picker_family_status === "verified"
    && selection.picker_effort_status === "verified"
    && supportedShape
    && familyCorroborated
    && selection.closed_pill_effort_status === "verified"
    && selection.post_close_family_status !== "unverified"
    && selection.post_close_effort_status !== "unverified"
    && closeVerification?.picker_surface_closed === true
    && closeVerification?.model_trigger_closed === true
    && closeVerification?.family_trigger_closed === true
    && closeVerification?.closed_pill_pro === true;
  const currentProofFieldsReady = selection.status === "current"
    && selection.requested_model === "current"
    && selection.family_status === "skipped"
    && selection.effort_status === "skipped"
    && Boolean(pillText);
  const currentStrategy = currentProofFieldsReady;
  const proofFieldsReady = selectedProofFieldsReady || currentProofFieldsReady;
  const ok = surface.ok
    && proofFieldsReady
    && !pickerOpen
    && (currentStrategy || currentFamilyStatus !== "unverified")
    && (currentStrategy || currentEffortStatus === "verified");
  return {
    ok,
    failure_reason: ok
      ? null
      : !surface.ok
        ? "chat_surface_selection_mismatch"
        : pickerOpen
          ? "model_picker_open"
          : currentEffortStatus !== "verified"
            ? "effort_composer_pill_unverified"
            : !currentStrategy && currentFamilyStatus === "unverified"
              ? "family_composer_pill_unverified"
              : "model_selection_proof_incomplete",
    surface_evidence_seen: selection.surface_evidence_seen === true || surface.surface_evidence_seen === true,
    surface_state: surface.state ?? selection.surface_state ?? null,
    surface_observed_values: surface.observed_values ?? selection.surface_observed_values ?? [],
    surface_proof_kind: surface.surface_proof_kind ?? selection.surface_proof_kind ?? null,
    surface_chat_state: surface.surface_chat_state ?? selection.surface_chat_state ?? null,
    surface_work_state: surface.surface_work_state ?? selection.surface_work_state ?? null,
    surface_visible_toggle_count: surface.surface_visible_toggle_count ?? selection.surface_visible_toggle_count ?? 0,
    surface_composer_aria: surface.surface_composer_aria ?? selection.surface_composer_aria ?? null,
    surface_observed_labels: surface.surface_observed_labels ?? selection.surface_observed_labels ?? null,
    surface_foreign_pressed: surface.surface_foreign_pressed ?? selection.surface_foreign_pressed ?? null,
    picker_shape: selection.picker_shape ?? null,
    current_closed_pill_text: pillText || null,
    current_closed_pill_family_status: currentFamilyStatus,
    current_closed_pill_effort_status: currentEffortStatus,
    picker_open: pickerOpen
  };
}

function surfaceResultFields(surface) {
  return {
    surface_elapsed_ms: surface?.elapsed_ms ?? null,
    surface_attempts: surface?.attempts ?? 0,
    surface_verification_attempts: surface?.verification_attempts ?? 0,
    surface_clicks: surface?.clicks ?? 0,
    surface_state: surface?.state ?? surfaceSelectionState(null),
    surface_observed_values: surface?.observed_values ?? [],
    surface_evidence_seen: surface?.surface_evidence_seen === true,
    surface_proof_kind: surface?.surface_proof_kind ?? null,
    surface_chat_state: surface?.surface_chat_state ?? null,
    surface_work_state: surface?.surface_work_state ?? null,
    surface_visible_toggle_count: surface?.surface_visible_toggle_count ?? 0,
    surface_composer_aria: surface?.surface_composer_aria ?? null,
    surface_observed_labels: surface?.surface_observed_labels ?? null,
    surface_foreign_pressed: surface?.surface_foreign_pressed ?? null
  };
}

function modelSelectionStrategyForJob(job = {}) {
  return String(job?.model_strategy ?? "select").trim().toLowerCase() === "current"
    ? "current"
    : "select";
}

function modelControlScopes(root) {
  const composer = findComposer(root);
  const scopes = [];
  const add = (scope) => {
    if (scope && !scopes.includes(scope)) {
      scopes.push(scope);
    }
  };
  add(composer?.closest("form"));
  add(composer?.closest('[data-testid*="composer"], [class*="composer"]'));
  const parent = composer?.parentElement;
  if (isLocalComposerScope(parent)) {
    add(parent);
  }
  for (const scope of [...scopes]) {
    addAdjacentComposerControlScopes(scope, add);
  }
  return scopes;
}

function addAdjacentComposerControlScopes(scope, add) {
  const parent = scope?.parentElement;
  if (!parent) {
    return;
  }
  for (const sibling of Array.from(parent.children ?? [])) {
    if (sibling !== scope && looksLikeComposerControlScope(sibling)) {
      add(sibling);
    }
  }
}

function isLocalComposerScope(node) {
  if (!node) {
    return false;
  }
  const tag = String(node.tagName ?? "").toLowerCase();
  const role = String(node.getAttribute?.("role") ?? "").toLowerCase();
  return !["html", "body", "main"].includes(tag) && role !== "main";
}

function looksLikeComposerControlScope(node) {
  const marker = normalizeText([
    node?.getAttribute?.("data-testid"),
    node?.getAttribute?.("class"),
    node?.getAttribute?.("aria-label"),
    node?.getAttribute?.("role")
  ].filter(Boolean).join(" ")).toLowerCase();
  return /\b(composer|model|switcher|toolbar|controls|pill)\b/.test(marker)
    && !/\b(conversation|transcript|message|turn|assistant|user)\b/.test(marker);
}

function composerMenuTriggers(root) {
  const triggers = [];
  for (const scope of modelControlScopes(root)) {
    for (const node of Array.from(scope.querySelectorAll?.('button[aria-haspopup="menu"]') ?? [])) {
      if (!isTranscriptModelControl(node)) {
        triggers.push(node);
      }
    }
  }
  return uniqueElements(triggers);
}

function openComposerPickerLeftovers(root) {
  const leftovers = [];
  for (const trigger of composerMenuTriggers(root)) {
    if (!modelPickerTriggerIsOpen(trigger)) continue;
    const surface = structurallyOpenControlledSurfaceForTrigger(root, trigger);
    leftovers.push({ trigger, surface });
  }
  return leftovers;
}

function leftoverSurfaceIsOpen(root, trigger) {
  if (!isMountedInRoot(root, trigger)) return false;
  if (modelPickerTriggerIsOpen(trigger)) return true;
  const surface = structurallyOpenControlledSurfaceForTrigger(root, trigger);
  return Boolean(surface);
}

function modelControlLabel(node) {
  const ariaLabel = node?.getAttribute?.("aria-label");
  return normalizeText([
    textOf(node),
    // The 2026-09-28 trigger's aria-label is a static control description, not
    // the selected value; including it would defeat pill-grammar corroboration.
    ariaLabel === MODEL_TRIGGER_ARIA_LABEL ? null : ariaLabel,
    node?.getAttribute?.("title")
  ].filter(Boolean).join(" "));
}

// revealFamily: the driver's family-reveal helper (Wave 2 F1). The reader is
// pure and cannot click; when family radios live in a Radix submenu that only
// mounts after hovering the family trigger, the driver reveals the submenu
// here and returns the element for readPicker to read via { familySurface }.
// No reading in here — pure gesture sequence (hover → pointer → Enter → Space).
async function revealFamily(root, r, options = {}) {
  if (r.family.options.length > 0) return null;
  if (!r.nav.familyTrigger) return null;
  const mainMenu = r.surface;
  return openFamilyPicker(root, mainMenu, r.nav.familyTrigger, options);
}

// yz-3wi: a ChatGPT Enterprise fresh chat can open with Latest CHECKED but no
// effort control — no [role=slider], no Power row, no Pro tier row
// (data-max-power-selection="false"). Latest resolves to a model with no
// effort choice, so yoetz cannot select Pro. The driver must NOT click another
// model row here; it fails closed with a clearer, actionable refusal.
//
// Positive signature (not merely "nothing found"): the effort view carries a
// header with data-effort-header="false" and none with "true", there is no
// [role=slider] in the surface, and the reader found no effort control/rows.
// Only this state has that marker; if ChatGPT renames the attribute the code
// falls back to the old effort_control_not_found, the safe direction. A hybrid
// simple-view picker whose only slider is degenerate keeps that older refusal.
// Pro selection on this account state is NOT solved; yz-3wi stays open.
function isEnterpriseNoEffortControlState(r) {
  if (r?.shape !== "slider") return false;
  if (!familyIsLatest(r?.family?.label, r?.family?.options) || r?.family?.checkedCount !== 1) return false;
  if (r?.effort?.disabled) return false;
  if (r?.effort?.control) return false;
  if ((r?.effort?.options ?? []).length > 0) return false;
  if ((r?.effort?.items ?? []).length > 0) return false;
  const surface = r?.surface;
  if (!surface) return false;
  if ((surface.querySelectorAll?.('[role="slider"]') ?? []).length > 0) return false;
  const headers = Array.from(surface.querySelectorAll?.("[data-effort-header]") ?? []);
  const hasFalseHeader = headers.some((node) => node.getAttribute?.("data-effort-header") === "false");
  const hasTrueHeader = headers.some((node) => node.getAttribute?.("data-effort-header") === "true");
  return hasFalseHeader && !hasTrueHeader;
}

async function selectLatestChatProModel(root, options = {}) {
  const base = {
    status: "unavailable",
    model_used: null,
    failure_reason: null,
    family_status: "unverified",
    effort_status: "unverified",
    picker_family_status: "unverified",
    picker_effort_status: "unverified",
    closed_pill_family_status: "skipped",
    closed_pill_effort_status: "skipped",
    closed_pill_text: null,
    post_close_family_status: "skipped",
    post_close_effort_status: "skipped",
    post_close_picker_shape: null,
    post_close_picker_close_verification: null,
    picker_shape: null,
    effort_control: null,
    effort_move_method: null,
    available_options: [],
    available_families: [],
    effort_options: []
  };
  const legacyMarkers = visibleLegacyPickerMarkers(root);
  if (legacyMarkers.length > 0) {
    return {
      ...base,
      failure_reason: "legacy_picker_detected",
      warning: "legacy ChatGPT picker detected; this yoetz version requires the composer-pill picker UI",
      legacy_picker: legacyMarkers.slice(0, 10)
    };
  }

  let modelButton = await waitForModelButton(root, options);
  if (!modelButton) {
    const lateLegacyMarkers = visibleLegacyPickerMarkers(root);
    if (lateLegacyMarkers.length > 0) {
      return {
        ...base,
        failure_reason: "legacy_picker_detected",
        warning: "legacy ChatGPT picker detected; this yoetz version requires the composer-pill picker UI",
        legacy_picker: lateLegacyMarkers.slice(0, 10)
      };
    }
    // A late "Too many requests" modal can suppress the composer model pill;
    // re-check the manual-handoff context and fail closed with rate_limited.
    const rateLimited = rateLimitedCommandError(root, { phase: "model_selection", side_effect_started: false });
    if (rateLimited) {
      throw rateLimited;
    }
    return {
      ...base,
      failure_reason: "model_control_not_found",
      warning: "ChatGPT composer model pill not found"
    };
  }

  // Open the picker and poll the reader until the surface is ready (or the
  // budget expires). read(root) composes readPicker with the layout-dependent
  // pill/leftover locators that stay in this module.
  if (!await openModelPicker(root, modelButton, options)) {
    const rateLimited = rateLimitedCommandError(root, { phase: "model_selection", side_effect_started: false });
    if (rateLimited) {
      throw rateLimited;
    }
    return {
      ...base,
      failure_reason: "model_picker_open_failed",
      pill_text: modelControlLabel(modelButton),
      warning: "ChatGPT model picker did not open"
    };
  }
  let r = await waitForRead(root, options);
  let availableFamilies = r.family.options;
  if (!r.shape) {
    await closeModelPicker(root, modelButton);
    return selectionFailure(
      base, modelButton, r, availableFamilies,
      "ChatGPT model picker exposed an unsupported shape; refusing unverified model selection",
      "model_picker_shape_unsupported"
    );
  }

  // Family: ensure the family view is visible and Latest is checked (never
  // Sol). The reader reads inline family radios; when the family is in a
  // separate submenu the driver reveals it (revealFamily, clicks only) and
  // re-reads with familySurface so the reader sees the radios there.
  if (!r.family.checked && r.nav.viewToggle && !r.nav.expanded) {
    // The December Enterprise Instant view has no effort label yet. Its view
    // control mounts before its switch handler is interactive; the capture
    // path's 900 ms wait succeeds where the original 250 ms click closes it.
    await sleep(Number(options.actionSettleMs ?? (r.effort.label ? 250 : 900)));
    realClick(r.nav.viewToggle);
    await sleep(Number(options.actionSettleMs ?? 250));
    r = await waitForRead(root, options);
    availableFamilies = r.family.options.length > 0 ? r.family.options : availableFamilies;
  }
  let observedEffortLabel = r.effort.label;
  let familySubmenu = await revealFamily(root, r, options);
  r = read(root, { familySurface: familySubmenu });
  availableFamilies = r.family.options.length > 0 ? r.family.options : availableFamilies;
  // Keep ChatGPT's automatic family. Moving effort to Pro is sufficient;
  // ChatGPT resolves that effort to a model which supports it.
  const targetOption = (family) => family.latestOption;
  const familyIsTarget = (family) => family.checkedCount === 1 && familyIsLatest(family.label, family.options)
    && (!targetOption(family) || familyOptionName(family.label) === familyOptionName(textOf(targetOption(family))));
  const familyOk = familyIsTarget(r.family);
  if (!familyOk) {
    if (r.family.checkedCount !== 1 || !targetOption(r.family)) {
      await closeModelPicker(root, modelButton);
      // A Sol-only menu fails closed here: Latest is absent so there is
      // nothing to click, and the warning names the refused Sol fallback.
      const checkedLabel = r.family.checkedCount === 1 ? normalizeText(r.family.label) : "";
      return selectionFailure(
        base, modelButton, r, availableFamilies,
        r.family.checkedCount === 1
          ? (familyIsSol(checkedLabel)
            ? `Latest was not visible in the family submenu (checked: ${checkedLabel}); refusing to fall back to Sol`
            : "Latest was not visible in the family submenu")
          : "Latest family menu did not expose one checked model",
        r.family.checkedCount === 1 ? "model_family_not_found" : "model_family_menu_unverified"
      );
    }
    realClick(targetOption(r.family));
    await sleep(Number(options.actionSettleMs ?? 250));
    if (!await closeModelPicker(root, modelButton)) {
      return selectionFailure(base, modelButton, r, availableFamilies, "ChatGPT model picker did not close after selecting Latest", "model_picker_close_failed");
    }
    modelButton = await waitForModelButton(root, options);
    if (!modelButton) {
      return selectionFailure(base, null, null, availableFamilies, "ChatGPT composer model pill did not remount after selecting Latest", "model_family_remount_failed");
    }
    if (!await openModelPicker(root, modelButton, options)) {
      return selectionFailure(base, modelButton, null, availableFamilies, "ChatGPT picker did not reopen after selecting Latest", "model_picker_reopen_failed");
    }
    r = await waitForRead(root, options);
    availableFamilies = r.family.options.length > 0 ? r.family.options : availableFamilies;
    if (!r.shape) {
      await closeModelPicker(root, modelButton);
      return selectionFailure(base, modelButton, r, availableFamilies, "ChatGPT model picker exposed an unsupported shape after selecting Latest; refusing unverified model selection", "model_picker_shape_unsupported");
    }
    observedEffortLabel = r.effort.label;
    familySubmenu = await revealFamily(root, r, options);
    r = read(root, { familySurface: familySubmenu });
    availableFamilies = r.family.options.length > 0 ? r.family.options : availableFamilies;
    const familyOkAfterSelect = familyIsTarget(r.family);
    if (!familyOkAfterSelect) {
      await closeModelPicker(root, modelButton);
      return selectionFailure(base, modelButton, r, availableFamilies, "Latest family menu selection could not be verified", "model_family_selection_unverified");
    }
  }

  // yz-3wi: Enterprise fresh chat with Latest checked but no effort control
  // (state A). Fail closed with an actionable refusal; do NOT click any family
  // row. Latest stays checked. Pro selection on this account state is not
  // solved. This replaces effort_control_not_found for this state only.
  if (isEnterpriseNoEffortControlState(r)) {
    await closeModelPicker(root, modelButton);
    return selectionFailure(
      base, modelButton, r, availableFamilies,
      "Latest resolves to a model with no effort control on this account, so yoetz cannot select Pro (it does not choose another model row); set a Pro model by hand in ChatGPT and run again, or use another account",
      "effort_control_absent"
    );
  }

  if (r.effort.disabled) {
    await closeModelPicker(root, modelButton);
    return selectionFailure(
      base, modelButton, r, availableFamilies,
      r.effort.disabledReason
        ? `ChatGPT Pro effort is disabled: ${r.effort.disabledReason}`
        : "ChatGPT Pro effort is disabled (account limit reached or rollout lock); refusing unverified selection",
      "effort_options_disabled"
    );
  }
  let effortMoveMethod = null;
  // A picker redraw can summarize a versioned tier as generic Pro.
  observedEffortLabel = strongestProEffortLabel(
    options.verifiedSixPro ? "6 Pro" : observedEffortLabel, r.effort.label
  );
  // Effort: prove Pro, dispatching on the effort kind.
  if (!isChatProEffortLabel(r.effort.label)) {
    if (r.effort.kind === "row") {
      const selected = await selectPersonalChatProEffort(root, r, options);
      effortMoveMethod = selected.method;
      r = selected.read ?? read(root);
      if (!selected.ok) {
        await closeModelPicker(root, modelButton);
        return selectionFailure(base, modelButton, r, availableFamilies, "Latest Pro effort was not visible in the personal picker", "effort_control_not_found", { effortMoveMethod });
      }
      observedEffortLabel = strongestProEffortLabel(observedEffortLabel, selected.clickedEffortLabel);
    } else if (r.effort.kind === "slider") {
      if (!r.effort.control) {
        await closeModelPicker(root, modelButton);
        return selectionFailure(base, modelButton, r, availableFamilies, "Latest effort slider was not found in the Advanced picker", "effort_control_not_found");
      }
      // yz-c1l: the 2026-09-28 split-view picker keeps the slider mounted but
      // inert while the family view is active (the family leg toggled to it),
      // and the view toggle is inert inside the family view.
      // 2026-10-09 (enterprise field runs): the picker now reopens into the
      // last active view, so close + reopen stays in the family view. Clicking
      // the already-checked target family radio returns to the effort view
      // with the menu still open; close + reopen stays as the fallback, and
      // also covers a picker that closes on the radio click.
      if (effortControlIsInert(r.effort.control) && r.family.checked
        && familyIsTarget(r.family) && targetOption(r.family)) {
        realClick(targetOption(r.family));
        r = await waitForLiveEffortSlider(root, options);
      }
      if (!r.shape || (effortControlIsInert(r.effort.control) && r.nav.viewToggle)) {
        if (!await closeModelPicker(root, modelButton)) {
          return selectionFailure(base, modelButton, r, availableFamilies, "ChatGPT model picker did not close before returning to the effort view", "model_picker_close_failed", { effortMoveMethod });
        }
        modelButton = await waitForModelButton(root, options);
        if (!modelButton) {
          return selectionFailure(base, null, null, availableFamilies, "ChatGPT composer model pill did not remount before the effort move", "effort_control_remount_failed", { effortMoveMethod });
        }
        if (!await openModelPicker(root, modelButton, options)) {
          return selectionFailure(base, modelButton, null, availableFamilies, "ChatGPT picker did not reopen into the effort view", "model_picker_reopen_failed", { effortMoveMethod });
        }
        r = await waitForRead(root, options);
        if (!r.shape) {
          await closeModelPicker(root, modelButton);
          return selectionFailure(base, modelButton, r, availableFamilies, "ChatGPT model picker exposed an unsupported shape on returning to the effort view; refusing unverified model selection", "model_picker_shape_unsupported", { effortMoveMethod });
        }
      }
      // The reopen above can land on an already-Pro effort (a family click
      // resets effort to the family default); only move when still needed.
      if (!isChatProEffortLabel(r.effort.label)) {
        if (r.effort.kind !== "slider" || !r.effort.control || effortControlIsInert(r.effort.control)) {
          await closeModelPicker(root, modelButton);
          return selectionFailure(base, modelButton, r, availableFamilies, "Latest effort slider was not live in the effort view", "effort_control_not_found", { effortMoveMethod });
        }
        const moved = await moveEffortSliderToPro(root, r, options);
        effortMoveMethod = moved.method;
        r = moved.read;
        if (!moved.ok) {
          await closeModelPicker(root, modelButton);
          return selectionFailure(base, modelButton, r, availableFamilies, "Latest effort slider did not move to verified Pro", "effort_slider_move_failed", { effortMoveMethod });
        }
      }
    } else {
      // rows: click the Pro tier row (found via the reader-exported helpers,
      // not a raw querySelectorAll in the driver).
      const proOptions = r.effort.items.filter((item) => isChatProEffortLabel(optionLabel(item)));
      if (proOptions.length !== 1) {
        await closeModelPicker(root, modelButton);
        return selectionFailure(base, modelButton, r, availableFamilies, "Latest Pro effort was not visible in the effort menu", "effort_control_not_found");
      }
      observedEffortLabel = strongestProEffortLabel(observedEffortLabel, optionLabel(proOptions[0]));
      realClick(proOptions[0]);
      await sleep(Number(options.actionSettleMs ?? 250));
      modelButton = await waitForModelButton(root, options);
      if (!modelButton) {
        return selectionFailure(base, null, null, availableFamilies, "ChatGPT composer model pill did not remount after selecting Pro effort", "effort_control_remount_failed");
      }
      if (!await openModelPicker(root, modelButton, options)) {
        return selectionFailure(base, modelButton, null, availableFamilies, "ChatGPT picker did not reopen after selecting Pro effort", "model_picker_reopen_failed");
      }
      r = await waitForRead(root, options);
      if (!r.shape) {
        await closeModelPicker(root, modelButton);
        return selectionFailure(base, modelButton, r, availableFamilies, "ChatGPT model picker exposed an unsupported shape after selecting Pro effort; refusing unverified model selection", "model_picker_shape_unsupported");
      }
    }
  }

  // Re-verify family + effort after the effort move. A slider reopen can land
  // on the collapsed effort view, whose label (for example "6 Pro") is not
  // family proof. Expand the split view again before accepting the checked radio.
  if (!r.family.checked && r.nav.viewToggle && !r.nav.expanded) {
    await sleep(Number(options.actionSettleMs ?? 250));
    realClick(r.nav.viewToggle);
    await sleep(Number(options.actionSettleMs ?? 250));
    r = await waitForRead(root, options);
    availableFamilies = r.family.options.length > 0 ? r.family.options : availableFamilies;
  }
  // Then re-reveal a separate family submenu, if this picker uses one.
  observedEffortLabel = strongestProEffortLabel(observedEffortLabel, r.effort.label);
  const reverifySubmenu = await revealFamily(root, r, options);
  if (reverifySubmenu) {
    familySubmenu = reverifySubmenu;
    r = read(root, { familySurface: familySubmenu });
    availableFamilies = r.family.options.length > 0 ? r.family.options : availableFamilies;
  }
  const familyVerified = familyIsTarget(r.family);
  const effortVerified = !r.effort.disabled && isChatProEffortLabel(r.effort.label);
  if (!familyVerified || !effortVerified) {
    await closeModelPicker(root, modelButton);
    return selectionFailure(base, modelButton, r, availableFamilies, "Latest at verified Pro effort could not be confirmed in one picker pass", "model_selection_verification_failed");
  }
  const verifiedEffortLabel = strongestProEffortLabel(observedEffortLabel, r.effort.label);
  const closeResult = await closeModelPickerResult(root, modelButton, r, { requireProPill: true });
  const closeEvidence = {
    closedPill: true,
    verifiedEffortLabel,
    pickerCloseMethod: closeResult.method,
    pickerCloseVerification: closeResult.verification,
    effortMoveMethod
  };
  if (!closeResult.ok) {
    if (closeResult.verification?.picker_surface_closed
      && closeResult.verification?.model_trigger_closed
      && closeResult.verification?.family_trigger_closed
      && closeResult.verification?.closed_pill_pro === false) {
      return selectionFailure(base, modelButton, r, availableFamilies, "ChatGPT composer model pill did not confirm verified Pro effort", "effort_composer_pill_unverified", closeEvidence);
    }
    return selectionFailure(base, modelButton, r, availableFamilies, "ChatGPT model picker remained open or closed composer model pill failed verification", "model_picker_close_failed", { pickerCloseMethod: closeResult.method, pickerCloseVerification: closeResult.verification, effortMoveMethod });
  }
  modelButton = await waitForModelButton(root, options);
  const pillText = modelControlLabel(modelButton);
  const closedPill = closedPillDiagnostics(pillText, r, verifiedEffortLabel, pillSelectionSlug(modelButton));
  if (closedPill.closed_pill_family_status === "unverified") {
    return selectionFailure(base, modelButton, r, availableFamilies, "ChatGPT composer model pill reported another model family after closing the picker", "family_composer_pill_unverified", closeEvidence);
  }
  if (closedPill.closed_pill_effort_status !== "verified") {
    return selectionFailure(base, modelButton, r, availableFamilies, "ChatGPT composer model pill did not confirm verified Pro effort", "effort_composer_pill_unverified", closeEvidence);
  }
  let postClose = {
    post_close_family_status: "skipped",
    post_close_effort_status: "skipped",
    post_close_picker_shape: null,
    post_close_picker_close_verification: null
  };
  if (closedPill.closed_pill_family_status === "skipped") {
    postClose = await reverifyModelSelectionAfterClose(
      root, modelButton, verifiedEffortLabel, familyOptionName(r.family.label), options
    );
    if (!postClose.ok) {
      const quotaLocked = postClose.post_close_failure_reason === "effort_options_disabled";
      return selectionFailure(
        base, modelButton, r, availableFamilies,
        quotaLocked
          ? (postClose.post_close_disabled_reason
            ? `ChatGPT Pro effort is disabled: ${postClose.post_close_disabled_reason}`
            : "ChatGPT Pro effort is disabled (account limit reached or rollout lock); refusing unverified selection")
          : "ChatGPT model family was not independently re-read after the closed composer pill omitted it",
        quotaLocked ? "effort_options_disabled" : "post_close_model_reverification_failed",
        { ...closeEvidence, postClose }
      );
    }
  }
  const pickerFamilyStatus = familyVerified ? "verified" : "unverified";
  const pickerEffortStatus = effortVerified ? "verified" : "unverified";
  const familyStatus = closedPill.closed_pill_family_status === "skipped"
    ? combinedVerificationStatus(pickerFamilyStatus, postClose.post_close_family_status)
    : combinedVerificationStatus(pickerFamilyStatus, closedPill.closed_pill_family_status);
  const warnings = [];
  // Only the automatic-Pro slug rule in closedPillFamilyStatus lets such a pill through.
  if (closedPill.closed_pill_family_status === "skipped" && pillNamesOtherListedFamily(pillText, r.family.options)) {
    warnings.push(`ChatGPT automatic model at Pro resolves to ${closedPill.closed_pill_selection_slug}`);
  }

  return {
    status: "selected",
    // Keep the receipt contract stable; family_label, effort evidence, and
    // the closed pill carry the labels read from the provider.
    model_used: "Latest Pro",
    failure_reason: null,
    family_status: familyStatus,
    effort_status: combinedVerificationStatus(pickerEffortStatus, closedPill.closed_pill_effort_status),
    picker_family_status: pickerFamilyStatus,
    picker_effort_status: pickerEffortStatus,
    ...closedPill,
    ...postClose,
    verified_effort_label: postClose.verified_effort_label ?? verifiedEffortLabel,
    picker_shape: r.shape,
    surface_trust: r.trust,
    effort_control: r.diagnostics.effort_control ?? null,
    effort_move_method: effortMoveMethod,
    pill_text: pillText,
    family_label: r.family.label,
    family_label_candidates: r.family.options,
    family_label_source: r.diagnostics.family_menu_probe ? "family_menu_checked" : (r.family.checked ? "inline_family_radio" : null),
    picker_close_method: closeResult.method,
    picker_close_verification: closeResult.verification,
    available_options: r.effort.items.map((item) => textOf(item)).filter(Boolean),
    available_families: availableFamilies,
    effort_options: effortDiagnostics(r.effort.items),
    warning: warnings[0] ?? null,
    warnings
  };
}

async function waitForModelButton(root, options = {}) {
  const timeoutMs = Number(options.timeoutMs ?? 30000);
  const intervalMs = Number(options.intervalMs ?? 250);
  const startedAt = Date.now();
  let modelButton = findModelButton(root);
  while (Date.now() - startedAt < timeoutMs) {
    modelButton = findModelButton(root);
    if (modelButton) {
      return modelButton;
    }
    await sleep(intervalMs);
  }
  return modelButton;
}

async function openModelPicker(root, modelButton, options = {}) {
  const settleMs = Number(options.settleMs ?? 150);
  // Hidden-tab hydration can take ~20s before the pill accepts activation;
  // each attempt costs roughly five seconds, so eight keeps the budget
  // bounded near forty.
  const attempts = Number(options.openAttempts ?? 8);
  const opened = () => Boolean(findPickerState(root));
  // Abort the activation gesture as soon as a picker surface is mounted-open
  // (readable by the reader), even if it is not yet classifiable — otherwise
  // the gesture's trailing click lands on the open trigger and toggles the
  // menu closed. read(root).surface replaces the old pickerMenuMounted probe.
  const openSignal = () => Boolean(read(root).surface);
  let button = modelButton;
  for (let attempt = 0; attempt < attempts; attempt += 1) {
    // A hydrating page can replace the composer pill after it was first
    // resolved; events dispatched at the detached node do nothing, so
    // re-resolve the live pill on every attempt.
    if (!isMountedInRoot(root, button)) {
      button = await waitForModelButton(root, options) ?? button;
    }
    if (opened()) return true;
    const currentButton = button;
    const openedOrTriggered = () => openSignal() || modelPickerTriggerIsOpen(currentButton);
    // Radix opens on pointerdown, which always goes out before the abort
    // check, so a pre-existing mounted menu can delay but never suppress
    // activation; it only stops the trailing phases.
    if (!modelPickerTriggerIsOpen(currentButton)) {
      for (const activate of [openWithPointerEvents, pressEnter, pressSpace]) {
        try {
          // A trigger can report open on pointerdown before its menu mounts.
          // Only a mounted surface may abort the pointer sequence; a trailing
          // click is still required by the December 2026 Enterprise picker.
          const activationSignal = activate === openWithPointerEvents ? openSignal : openedOrTriggered;
          if (await activate(currentButton, activationSignal, { settleMs })) break;
          if (openedOrTriggered()) break;
        } catch {
          recordModelPickerActivationException(root);
          // Try the next activation path; ChatGPT changes this control frequently.
        }
      }
    }
    // Throttled background tabs can commit the menu open (or mount a
    // classifiable surface) well after the dispatched events; wait bounded
    // before retrying with a freshly resolved pill.
    if (await waitForPickerState(root, options)) return true;
    // Only a wedged EMPTY menu (mounted but with no picker hallmarks) should
    // be closed for a fresh reopen; never Escape a menu that mounted open
    // with real content but merely failed to classify this tick.
    if (modelPickerTriggerIsOpen(currentButton) && read(root).shape === null && read(root).surface === null) {
      pressActivationKey(currentButton, "Escape");
      await sleep(settleMs);
    }
  }
  // Final settle: a menu can mount-open but classify only after the advanced
  // view sheds inert on a later frame.
  return Boolean(await waitForPickerState(root, options));
}
async function openFamilyPicker(root, mainMenu, trigger, options = {}) {
  if (!trigger) {
    return null;
  }
  // findFamilySubmenu locates the Latest submenu; when Latest is absent (e.g. a
  // Sol-only account) fall back to any mounted family submenu so the
  // fail-closed evidence names what IS there. The fallback never drives a
  // click: the driver only clicks r.family.latestOption, null on that path.
  const opened = () => findFamilySubmenu(root, mainMenu)
    ?? activeFamilyView(root, mainMenu, trigger)
    ?? (isSelectModelViewToggle(trigger) ? null : structurallyOpenControlledSurfaceForTrigger(root, trigger))
    ?? fallbackFamilySubmenu(root, mainMenu);
  const settleMs = Number(options.settleMs ?? 150);
  for (const activate of [openWithHoverEvents, openWithPointerEvents, pressEnter, pressSpace]) {
    try {
      if (await activate(trigger, opened, { settleMs })) {
        return waitForFamilyMenu(root, mainMenu, trigger, options);
      }
    } catch {
      // Try the next Radix activation path.
    }
  }
  return null;
}

function fallbackFamilySubmenu(root, mainMenu) {
  return visibleMenus(root).find((menu) => menu !== mainMenu && familyMenuRadios(menu, true).length > 0) ?? null;
}
async function openWithHoverEvents(element, isOpen, options = {}) {
  const settleMs = Number(options.settleMs ?? 150);
  const phases = [
    ["pointerenter", "PointerEvent", { pointerId: 1, pointerType: "mouse", isPrimary: true }],
    ["mouseenter", "MouseEvent", {}],
    ["pointermove", "PointerEvent", { pointerId: 1, pointerType: "mouse", isPrimary: true }],
    ["mousemove", "MouseEvent", {}]
  ];
  return dispatchActivationPhases(element, isOpen, phases, settleMs);
}

async function openWithPointerEvents(element, isOpen, options = {}) {
  element?.focus?.();
  const settleMs = Number(options.settleMs ?? 150);
  const phases = [
    ["pointerdown", "PointerEvent", {
      button: 0,
      buttons: 1,
      pointerId: 1,
      pointerType: "mouse",
      isPrimary: true
    }],
    ["mousedown", "MouseEvent", { button: 0, buttons: 1 }],
    ["pointerup", "PointerEvent", {
      button: 0,
      buttons: 0,
      pointerId: 1,
      pointerType: "mouse",
      isPrimary: true
    }],
    ["mouseup", "MouseEvent", { button: 0, buttons: 0 }],
    ["click", "MouseEvent", { button: 0, buttons: 0, detail: 1 }]
  ];
  return dispatchActivationPhases(element, isOpen, phases, settleMs);
}

async function dispatchActivationPhases(element, isOpen, phases, settleMs) {
  for (const [type, constructorName, init] of phases) {
    dispatchSyntheticEvent(element, type, constructorName, init);
    // Deliberately abort the synthetic sequence as soon as Radix reports open:
    // a trailing click on an already-open trigger can toggle it closed again.
    if (isOpen()) return true;
    await sleep(settleMs);
    if (isOpen()) return true;
  }
  return false;
}

async function pressEnter(element, isOpen, options = {}) {
  pressActivationKey(element, "Enter");
  await sleep(Number(options.settleMs ?? 150));
  return Boolean(isOpen());
}

async function pressSpace(element, isOpen, options = {}) {
  pressActivationKey(element, " ");
  await sleep(Number(options.settleMs ?? 150));
  return Boolean(isOpen());
}

function realClick(element) {
  element?.focus?.();
  dispatchSyntheticEvent(element, "pointerdown", "PointerEvent", {
    button: 0,
    buttons: 1,
    pointerId: 1,
    pointerType: "mouse",
    isPrimary: true
  });
  dispatchSyntheticEvent(element, "mousedown", "MouseEvent", {
    button: 0,
    buttons: 1
  });
  dispatchSyntheticEvent(element, "pointerup", "PointerEvent", {
    button: 0,
    buttons: 0,
    pointerId: 1,
    pointerType: "mouse",
    isPrimary: true
  });
  dispatchSyntheticEvent(element, "mouseup", "MouseEvent", {
    button: 0,
    buttons: 0
  });
  dispatchSyntheticEvent(element, "click", "MouseEvent", {
    button: 0,
    buttons: 0,
    detail: 1
  });
}

function pressActivationKey(element, key) {
  const code = key === " " ? "Space" : key;
  element?.focus?.();
  dispatchSyntheticEvent(element, "keydown", "KeyboardEvent", { key, code });
  dispatchSyntheticEvent(element, "keyup", "KeyboardEvent", { key, code });
}

async function closeModelPicker(root, modelButton) {
  return (await closeModelPickerResult(root, modelButton)).ok;
}

async function closeModelPickerResult(root, modelButton, state = null, options = {}) {
  const methods = [];
  let verification = pickerCloseVerification(root, modelButton, state, options);
  const tryMethod = async (method, action) => {
    methods.push(method);
    try {
      await action();
    } catch {
      // Continue to the next bounded close path and fail closed if needed.
    }
    verification = await waitForPickerClose(root, modelButton, state, options);
    return verification;
  };

  if (!verification.ok) {
    const currentButton = options.owningTrigger ?? findModelButton(root) ?? modelButton;
    verification = await tryMethod("escape", () => pressActivationKey(currentButton, "Escape"));
  }

  if (!verification.ok && !verification.picker_surface_closed) {
    const familyTrigger = locateFamilyTrigger(root, state);
    if (familyTrigger) {
      const neutral = neutralComposerArea(root, modelButton);
      verification = await tryMethod("hover_leave", () => dispatchHoverLeaveEvents(familyTrigger, neutral));
      if (!verification.ok && !verification.picker_surface_closed) {
        verification = await tryMethod("trigger_escape", () => pressActivationKey(familyTrigger, "Escape"));
      }
    }
  }

  if (!verification.ok && !verification.picker_surface_closed) {
    const neutral = neutralComposerArea(root, modelButton);
    if (neutral) {
      verification = await tryMethod("neutral_click", () => realClick(neutral));
    }
  }

  return {
    ok: verification.ok,
    method: methods.join("+") || "already_closed",
    verification
  };
}

async function reverifyModelSelectionAfterClose(root, modelButton, initialEffortLabel, establishedFamily, options = {}) {
  const reopenedButton = await waitForModelButton(root, options);
  if (!reopenedButton) {
    return {
      ok: false,
      post_close_family_status: "unverified",
      post_close_effort_status: "unverified",
      post_close_picker_shape: null,
      post_close_picker_close_verification: null,
      post_close_failure_reason: "model_control_not_found"
    };
  }
  if (!await openModelPicker(root, reopenedButton, options)) {
    return {
      ok: false,
      post_close_family_status: "unverified",
      post_close_effort_status: "unverified",
      post_close_picker_shape: null,
      post_close_picker_close_verification: null,
      post_close_failure_reason: "model_picker_reopen_failed"
    };
  }
  let r = await waitForRead(root, options);
  if (!r.shape) {
    await closeModelPicker(root, reopenedButton);
    return {
      ok: false,
      post_close_family_status: "unverified",
      post_close_effort_status: "unverified",
      post_close_picker_shape: r.shape,
      post_close_picker_close_verification: null,
      post_close_failure_reason: "model_picker_shape_unsupported"
    };
  }
  const observedEffortLabel = strongestProEffortLabel(initialEffortLabel, r.effort.label);
  const familySubmenu = await revealFamily(root, r, options);
  r = read(root, { familySurface: familySubmenu });
  const familyStatus = r.family.checkedCount === 1
    && familyIsLatest(r.family.label, r.family.options)
    && familyOptionName(r.family.label) === establishedFamily
    ? "verified"
    : "unverified";
  const effortStatus = !r.effort.disabled && isChatProEffortLabel(r.effort.label) ? "verified" : "unverified";
  const disabledPro = effortStatus === "unverified" ? r.effort.disabled ? { reason: r.effort.disabledReason } : null : null;
  const close = await closeModelPickerResult(root, reopenedButton, r, { requireProPill: true });
  const closedButton = await waitForModelButton(root, options);
  const effortLabel = effortStatus === "verified"
    ? strongestProEffortLabel(observedEffortLabel, r.effort.label)
    : r.effort.label;
  const closedPill = closedPillDiagnostics(modelControlLabel(closedButton), r, effortLabel, pillSelectionSlug(closedButton));
  return {
    ok: familyStatus === "verified"
      && effortStatus === "verified"
      && close.ok
      && closedPill.closed_pill_effort_status === "verified"
      && closedPill.closed_pill_family_status !== "unverified",
    post_close_family_status: familyStatus,
    post_close_effort_status: effortStatus,
    verified_effort_label: effortLabel,
    post_close_picker_shape: r.shape,
    post_close_picker_close_verification: close.verification,
    post_close_closed_pill_family_status: closedPill.closed_pill_family_status,
    post_close_closed_pill_effort_status: closedPill.closed_pill_effort_status,
    post_close_closed_pill_text: closedPill.closed_pill_text,
    post_close_failure_reason: disabledPro
      ? "effort_options_disabled"
      : familyStatus !== "verified"
        ? "post_close_family_unverified"
        : effortStatus !== "verified"
          ? "post_close_effort_unverified"
          : !close.ok
            ? "post_close_picker_close_failed"
            : closedPill.closed_pill_effort_status !== "verified"
              ? "post_close_closed_pill_effort_unverified"
              : closedPill.closed_pill_family_status === "unverified"
                ? "post_close_closed_pill_family_unverified"
                : null,
    post_close_disabled_reason: disabledPro?.reason ?? null
  };
}

async function waitForPickerClose(root, modelButton, state, options) {
  let verification = pickerCloseVerification(root, modelButton, state, options);
  const settleMs = Number(options.closeSettleMs ?? 50);
  for (let attempt = 0; attempt < 3 && !verification.ok; attempt += 1) {
    await sleep(settleMs);
    verification = pickerCloseVerification(root, modelButton, state, options);
  }
  return verification;
}

function pickerCloseVerification(root, modelButton, readValue, options = {}) {
  const currentButton = options.owningTrigger
    ?? findModelButton(root)
    ?? (isMountedInRoot(root, modelButton) ? modelButton : null);
  // The surface-open check must be fresh: the passed-in read is a snapshot
  // from before the close attempts, so its surface stays non-null even after
  // the picker actually closed (findPickerState was fresh for this check
  // before the split).
  const freshRead = readPickerStateToRead(root);
  // Family trigger: fresh read's nav value first (the passed read is a
  // pre-close snapshot; a React remount leaves its element detached, and the
  // deleted familyTriggerForPicker looked at the live surface first).
  const familyTrigger = locateFamilyTrigger(root, readValue, freshRead);
  const familySurface = familySurfaceForPicker(root, familyTrigger, freshRead ?? readValue);
  const leftovers = openComposerPickerLeftovers(root);
  const leftoverOpen = leftovers.some((leftover) => leftoverSurfaceIsOpen(root, leftover.trigger));
  // A retained closed menu keeps its "Select model" toggle mounted with a
  // stale aria-expanded="true"; the toggle only counts as open inside an
  // open surface.
  const familyTriggerOpen = isMountedInRoot(root, familyTrigger)
    && pickerSurfaceIsOpen(familyTrigger)
    && (familyTrigger.getAttribute?.("aria-expanded") === "true"
      || familyTrigger.getAttribute?.("data-state") === "open");
  const modelTriggerOpen = isMountedInRoot(root, currentButton) && modelPickerTriggerIsOpen(currentButton);
  const pickerSurfaceOpen = Boolean(freshRead?.surface) || Boolean(familySurface) || leftoverOpen;
  const pillText = modelControlLabel(currentButton);
  const closedPillPro = options.requireProPill !== true || pillConfirmsEffortLabel(pillText, "Pro");
  return {
    family_trigger_closed: !familyTriggerOpen,
    picker_surface_closed: !pickerSurfaceOpen,
    model_trigger_closed: !modelTriggerOpen,
    closed_pill_pro: closedPillPro,
    closed_pill_text: pillText || null,
    ok: !familyTriggerOpen && !pickerSurfaceOpen && !modelTriggerOpen && !leftoverOpen && closedPillPro
  };
}

// locateFamilyTrigger: the family trigger behind the picker, per the deleted
// familyTriggerForPicker's live-first order — the fresh read's nav value
// first (a passed snapshot's element can be detached after a React remount),
// then the passed read's nav value, then a re-location inside the freshest
// available surface.
function locateFamilyTrigger(root, readValue = null, freshRead = null) {
  const live = freshRead ?? readPickerStateToRead(root);
  if (live?.nav?.familyTrigger) return live.nav.familyTrigger;
  if (readValue?.nav?.familyTrigger) return readValue.nav.familyTrigger;
  const locatedSurface = live?.surface ?? readValue?.surface ?? null;
  return Array.from(locatedSurface?.querySelectorAll?.('[role="menuitem"], button') ?? [])
    .find((item) => item.getAttribute?.("aria-haspopup") === "menu"
      && (/\bModel\b/i.test(textOf(item)) || /^(?:gpt|o\d)\b/i.test(normalizeText(textOf(item)))))
    ?? null;
}

function familySurfaceForPicker(root, familyTrigger, readValue = null) {
  const surface = findFamilySubmenu(root, readValue?.surface ?? null)
    ?? structurallyOpenControlledSurfaceForTrigger(root, familyTrigger);
  return isMountedInRoot(root, surface) ? surface : null;
}

function neutralComposerArea(root, modelButton) {
  const composer = findComposer(root);
  if (composer && composer !== modelButton) return composer;
  return root.querySelector?.('[data-testid="composer"], form') ?? null;
}

function dispatchHoverLeaveEvents(element, relatedTarget) {
  const rect = relatedTarget?.getBoundingClientRect?.() ?? { left: 0, top: 0, width: 1, height: 1 };
  const clientX = Number(rect.left ?? 0) + Math.max(1, Number(rect.width ?? 1) / 2);
  const clientY = Number(rect.top ?? 0) + Math.max(1, Number(rect.height ?? 1) / 2);
  for (const [type, constructorName, init] of [
    ["pointerleave", "PointerEvent", { pointerId: 1, pointerType: "mouse", isPrimary: true, relatedTarget, clientX, clientY }],
    ["mouseleave", "MouseEvent", { relatedTarget, clientX, clientY }],
    ["pointermove", "PointerEvent", { pointerId: 1, pointerType: "mouse", isPrimary: true, relatedTarget, clientX, clientY }],
    ["mousemove", "MouseEvent", { relatedTarget, clientX, clientY }]
  ]) {
    dispatchSyntheticEvent(element, type, constructorName, init);
  }
}

function isMountedInRoot(root, node) {
  if (!node) return false;
  if (node === root || node === root.body || node === root.documentElement) return true;
  for (let ancestor = node.parentElement; ancestor; ancestor = ancestor.parentElement) {
    if (ancestor === root || ancestor === root.body || ancestor === root.documentElement) return true;
  }
  return false;
}

async function waitForPickerState(root, options = {}) {
  const timeoutMs = Number(options.pickerTimeoutMs ?? 3000);
  const intervalMs = Number(options.intervalMs ?? 100);
  const startedAt = Date.now();
  let lastState = null;
  while (Date.now() - startedAt < timeoutMs) {
    const state = findPickerState(root);
    if (state) lastState = state;
    if (state && pickerStateIsReady(state)) return state;
    await sleep(intervalMs);
  }
  return lastState;
}
async function selectPersonalChatProEffort(root, initialRead, options = {}) {
  const settleMs = Number(options.actionSettleMs ?? 250);
  // The PickerRead carries the effort row as effort.control (kind "row").
  const effortRow = initialRead?.effort?.kind === "row" ? initialRead.effort.control : null;
  if (!effortRow) return { ok: false, read: initialRead, method: null };
  realClick(effortRow);
  await sleep(settleMs);
  let read = readPickerStateToRead(root) ?? initialRead;
  const effortMenu = personalEffortMenu(root, initialRead);
  const submenuItems = Array.from(effortMenu?.querySelectorAll?.('[role="menuitemradio"], [role="menuitem"]') ?? [])
    .filter((item) => isVisible(item));
  const proOptions = submenuItems.filter((item) => isChatProEffortLabel(optionLabel(item)));
  if (proOptions.length !== 1) return { ok: false, read, method: null };
  const clickedEffortLabel = optionLabel(proOptions[0]);
  realClick(proOptions[0]);
  await sleep(settleMs);
  read = readPickerStateToRead(root) ?? read;
  return { ok: isChatProEffortLabel(read.effort?.label), read, method: "effort_row_select", clickedEffortLabel };
}

function personalEffortMenu(root, readValue) {
  const personalSurface = readValue?.surface ?? null;
  const candidates = Array.from(root?.querySelectorAll?.('[role="menu"], [role="dialog"]') ?? [])
    .filter((surface) => surface !== personalSurface
      && pickerSurfaceIsOpen(surface)
      && isVisible(surface, { allowDisabled: true })
      && Array.from(surface.querySelectorAll?.('[role="menuitemradio"], [role="menuitem"]') ?? [])
        .some((item) => isVisible(item) && isChatProEffortLabel(optionLabel(item))));
  return candidates.length === 1 ? candidates[0] : null;
}

async function waitForFamilyMenu(root, mainMenu, trigger, options = {}) {
  const timeoutMs = Number(options.pickerTimeoutMs ?? 3000);
  const intervalMs = Number(options.intervalMs ?? 100);
  const startedAt = Date.now();
  while (Date.now() - startedAt < timeoutMs) {
    const menu = findFamilySubmenu(root, mainMenu)
      ?? activeFamilyView(root, mainMenu, trigger)
      ?? (isSelectModelViewToggle(trigger) ? null : structurallyOpenControlledSurfaceForTrigger(root, trigger))
      ?? fallbackFamilySubmenu(root, mainMenu);
    if (menu) return menu;
    await sleep(intervalMs);
  }
  return null;
}
function foldedPillLabel(value) {
  return foldedModelText(value).replace(/\s+/g, " ");
}

function strongestProEffortLabel(earlier, settled) {
  return foldedPillLabel(earlier) === "6 pro" || foldedPillLabel(settled) === "6 pro" ? "6 Pro" : settled;
}

function pillConfirmsEffortLabel(pillText, effortLabel) {
  const pill = foldedPillLabel(pillText);
  const effort = foldedPillLabel(effortLabel);
  // A checked "6 Pro" row identifies the version as well as the effort.
  if (effort === "6 pro") return /^(?:(?:latest|gpt[- ]?6) )?(?:6 )?pro$/.test(pill);
  return effort === "pro" && (pill === "pro" || pill.endsWith(" pro"));
}

function matchesVerifiedClosedPill(pillText, selection) {
  const pill = foldedPillLabel(pillText);
  return Boolean(pill) && (
    (selection.closed_pill_effort_status === "verified"
      && foldedPillLabel(selection.closed_pill_text) === pill)
    || (selection.post_close_family_status === "verified"
      && selection.post_close_effort_status === "verified"
      && selection.post_close_closed_pill_family_status !== "unverified"
      && selection.post_close_closed_pill_effort_status === "verified"
      && foldedPillLabel(selection.post_close_closed_pill_text) === pill)
  );
}

function pillConfirmsFamilyLabel(pillText, familyLabel) {
  const foldedFamily = foldedFamilyLabel(familyLabel);
  if (!foldedFamily) return false;
  const lines = normalizeText(pillText).split("\n").map((line) => normalizeText(line)).filter(Boolean);
  const candidates = lines.length > 0 ? lines : [normalizeText(pillText)];
  return candidates.some((line) => {
    const foldedLine = foldedFamilyLabel(line);
    return foldedLine === foldedFamily || foldedLine.startsWith(`${foldedFamily} `);
  });
}

function pillHasModelFamilyToken(pillText) {
  const foldedPill = foldedModelText(pillText).replace(/\s+/g, " ");
  return /\bgpt[\s.-]*\d/.test(foldedPill)
    || /\bo\d(?:[\s.-]*\d)?\b/.test(foldedPill)
    || /\b\d+(?:\.\d+)+\b/.test(foldedPill);
}

// The closed pill names the version-less "Latest" by generation: "6 Pro", or
// "5.6 Pro" on a ChatGPT Enterprise workspace (live 2026-10-17). For Latest a
// version contradicts the family only when it names another listed family
// ("5.6 Sol Pro", "5.5 Pro"); otherwise the post-close picker re-read proves it.
// Automatic Pro (live 2026-12-07, Enterprise): Latest at Pro resolves to
// GPT-5.6 Pro while the list also carries a "GPT-5.6 / Leaving on December 23"
// row, so "5.6 Pro" names a listed family. The driver keeps Latest and changes
// only effort; ChatGPT resolves Pro to a model which supports it.
// When the pill's own selection slug is the plain Pro model of that same
// version (gpt-5-6-pro, never a Sol or other variant), the pill is ambiguous
// rather than contradictory: it stays "skipped" and the post-close re-read
// must prove Latest is the checked radio.
function closedPillFamilyStatus(pillText, familyLabel, familyOptions, selectionSlug = null) {
  if (pillConfirmsFamilyLabel(pillText, familyLabel)) return "verified";
  if (!pillHasModelFamilyToken(pillText)) return "skipped";
  const otherFamilies = (familyOptions ?? []).filter((option) => !familyIsLatest(option, familyOptions));
  // Literal "Latest" only: a versioned target ("GPT-6") contradicts any other version.
  if (foldedModelText(familyLabel) !== "latest" || otherFamilies.length === 0) return "unverified";
  if (!pillNamesOtherListedFamily(pillText, familyOptions)) return "skipped";
  return pillSlugIsPlainProOf(pillText, selectionSlug) ? "skipped" : "unverified";
}

function pillNamesOtherListedFamily(pillText, familyOptions) {
  return (familyOptions ?? []).some((option) => !familyIsLatest(option, familyOptions)
    && pillConfirmsFamilyLabel(pillText, familyOptionName(option)));
}

// The composer pill's own model slug: <span data-model-selection-label="gpt-5-6-pro">5.6</span> Pro.
function pillSelectionSlug(node) {
  const slug = node?.getAttribute?.("data-model-selection-label")
    ?? node?.querySelector?.("[data-model-selection-label]")?.getAttribute?.("data-model-selection-label");
  return foldedModelText(slug ?? "") || null;
}

// True only for a plain Pro slug (gpt-<version>-pro) whose version is the pill's version.
function pillSlugIsPlainProOf(pillText, selectionSlug) {
  const slugVersion = /^gpt-(\d+(?:-\d+)*)-pro$/.exec(selectionSlug ?? "")?.[1]?.replace(/-/g, ".");
  const pillVersion = /\b(\d+(?:\.\d+)*)\b/.exec(normalizeText(pillText))?.[1];
  return Boolean(slugVersion) && slugVersion === pillVersion;
}

// A family row can carry a note in a sibling span ("GPT-5.5" + "Leaving on
// October 14"); its text reads back on a second line or glued to the version.
function familyOptionName(option) {
  return normalizeText(option).split("\n")[0].replace(/(\d)(?=[A-Z])[\s\S]*$/, "$1");
}

// The effort label comes from the checked row, slider, or personal picker.
function closedPillDiagnostics(pillText, readValue, effortLabel = readValue?.effort?.label, selectionSlug = null) {
  const text = pillText ?? "";
  const familyLabel = readValue?.family?.label ?? null;
  const familyStatus = text && familyLabel
    ? closedPillFamilyStatus(text, familyLabel, readValue?.family?.options, selectionSlug)
    : "skipped";
  const verificationStatus = (ok) => (ok ? "verified" : "unverified");
  return {
    closed_pill_text: text || null,
    closed_pill_selection_slug: selectionSlug,
    closed_pill_family_status: familyStatus,
    closed_pill_effort_status: text && effortLabel
      ? verificationStatus(pillConfirmsEffortLabel(text, effortLabel))
      : "skipped"
  };
}

function combinedVerificationStatus(pickerStatus, closedStatus) {
  if (pickerStatus === "unverified" || closedStatus === "unverified") return "unverified";
  if (pickerStatus === "verified") return "verified";
  return pickerStatus ?? "unverified";
}
// moveEffortSliderToPro: the driver's slider move, consuming and returning
// PickerRead values. The control comes from read.effort.control; verification
// re-reads the fresh value and succeeds only when the settled read still
// carries the Pro label on a slider control.
// yz-c1l: structural inert check (never opacity) — the 2026-09-28 split-view
// picker keeps the effort slider mounted but inert while the family view is
// active, and an inert slider ignores the keyboard moves below.
function effortControlIsInert(control) {
  let node = control;
  while (node) {
    if (node.getAttribute?.("inert") != null) return true;
    node = node.parentElement;
  }
  return false;
}

// Polls until the effort slider is live (the view swap is not synchronous
// with the click), the picker closed, or the picker budget runs out; returns
// the last read.
async function waitForLiveEffortSlider(root, options = {}) {
  const timeoutMs = Number(options.pickerTimeoutMs ?? 3000);
  const intervalMs = Number(options.intervalMs ?? 100);
  const startedAt = Date.now();
  let last = read(root);
  while (Date.now() - startedAt < timeoutMs) {
    if (!last.shape || (last.effort.kind === "slider" && last.effort.control
      && !effortControlIsInert(last.effort.control))) {
      return last;
    }
    await sleep(intervalMs);
    last = read(root);
  }
  return last;
}

async function moveEffortSliderToPro(root, initialRead, options = {}) {
  const settleMs = Number(options.actionSettleMs ?? 250);
  let r = initialRead;
  const slider = initialRead?.effort?.control ?? null;
  if (effortControlIsInert(slider)) {
    return { ok: false, read: r, method: null };
  }
  const originalSnapshot = sliderEffortSnapshot(slider, initialRead?.surface);
  const attemptKey = async (key, method) => {
    if (r?.effort?.kind !== "slider" || !r.effort.control) return null;
    pressActivationKey(r.effort.control, key);
    await sleep(settleMs);
    // The reader can transiently return a null or non-slider value when the
    // picker re-renders during settle; keep the last known read so the loop
    // does not collapse on a stale snapshot. The final fresh re-check below
    // is the authoritative verification.
    r = readPickerStateToRead(root) ?? r;
    return foldedModelText(r.effort?.label) === "pro" && Boolean(r.effort.control) && r.effort.kind === "slider"
      ? { ok: true, read: r, method }
      : null;
  };

  let result = await attemptKey("End", "keyboard_end");
  if (result) return result;

  const snapshot = sliderEffortSnapshot(r?.effort?.control, r?.surface) ?? originalSnapshot;
  const arrowAttempts = Math.min(10, Math.max(1, Math.ceil((snapshot?.max ?? 5) - (snapshot?.min ?? 1)) + 1));
  for (let attempt = 0; attempt < arrowAttempts; attempt += 1) {
    result = await attemptKey("ArrowRight", "keyboard_arrow_right");
    if (result) return result;
    if (r?.effort?.kind !== "slider" || !r.effort.control) break;
  }

  if (r?.effort?.kind === "slider" && r.effort.control) {
    clickSliderTrackMax(r.effort.control);
    await sleep(settleMs);
    r = readPickerStateToRead(root) ?? r;
    if (foldedModelText(r.effort?.label) === "pro" && r.effort.kind === "slider") {
      return { ok: true, read: r, method: "pointer_pro" };
    }
  }
  const finalRead = readPickerStateToRead(root) ?? r;
  r = finalRead;
  if (foldedModelText(finalRead?.effort?.label) === "pro" && finalRead.effort?.kind === "slider" && Boolean(finalRead.effort?.control)) {
    return { ok: true, read: finalRead, method: "final_fresh_recheck" };
  }
  return { ok: false, read: finalRead, method: null };
}

function clickSliderTrackMax(slider) {
  const rect = slider?.getBoundingClientRect?.();
  if (!rect || !Number.isFinite(rect.left) || !Number.isFinite(rect.top)
    || !Number.isFinite(rect.width) || !Number.isFinite(rect.height)
    || rect.width <= 0 || rect.height <= 0) {
    return false;
  }
  const clientX = rect.left + rect.width - 1;
  const clientY = rect.top + (rect.height / 2);
  for (const [type, constructorName, init] of [
    ["pointerdown", "PointerEvent", { button: 0, buttons: 1, pointerId: 1, pointerType: "mouse", isPrimary: true }],
    ["mousedown", "MouseEvent", { button: 0, buttons: 1 }],
    ["pointerup", "PointerEvent", { button: 0, buttons: 0, pointerId: 1, pointerType: "mouse", isPrimary: true }],
    ["mouseup", "MouseEvent", { button: 0, buttons: 0 }],
    ["click", "MouseEvent", { button: 0, buttons: 0, detail: 1 }]
  ]) {
    dispatchSyntheticEvent(slider, type, constructorName, { ...init, clientX, clientY });
  }
  return true;
}
// selectionFailure and its pill/close-verification helpers consume the
// PickerRead value directly (Wave 3): every output key is derived from
// read.* — picker_shape ← read.shape, surface_trust ← read.trust,
// family_label ← read.family.label, family_label_candidates ←
// read.family.options, advanced_rows/effort_control/family_menu_probe ←
// read.diagnostics.*, effort_options ← read.effort.items (the same elements
// the reader filtered), picker_family_status ← familyIsLatest(read.family.label),
// picker_effort_status ← isChatProEffortLabel(read.effort.label).
function selectionFailure(base, modelButton, readValue, availableFamilies, warning, failureReason, options = {}) {
  const shape = readValue?.shape ?? null;
  const pickerFamily = Boolean(shape) && familyIsLatest(readValue?.family?.label, readValue?.family?.options) ? "verified" : "unverified";
  const pickerEffort = Boolean(shape) && !readValue?.effort?.disabled && isChatProEffortLabel(readValue?.effort?.label) ? "verified" : "unverified";
  const pillText = modelControlLabel(modelButton);
  const closedPill = options.closedPill
    ? closedPillDiagnostics(pillText, readValue, options.verifiedEffortLabel, pillSelectionSlug(modelButton))
    : {
        closed_pill_text: null,
        closed_pill_family_status: "skipped",
        closed_pill_effort_status: "skipped"
      };
  return {
    ...base,
    failure_reason: failureReason,
    picker_family_status: pickerFamily,
    picker_effort_status: pickerEffort,
    family_status: combinedVerificationStatus(pickerFamily, closedPill.closed_pill_family_status),
    effort_status: combinedVerificationStatus(pickerEffort, closedPill.closed_pill_effort_status),
    ...closedPill,
    ...(options.postClose ?? {}),
    picker_shape: shape,
    surface_trust: readValue?.trust ?? null,
    surface_descendants: readValue?.trust === "aria_controls_structural"
      ? structuralSurfaceDescendants(readValue.surface)
      : [],
    effort_ceiling_label: null,
    advanced_rows: readValue?.diagnostics?.advanced_rows ?? [],
    checkbox_probe: null,
    family_menu_probe: readValue?.diagnostics?.family_menu_probe ?? null,
    effort_control: readValue?.diagnostics?.effort_control ?? null,
    effort_move_method: options.effortMoveMethod ?? null,
    picker_close_method: options.pickerCloseMethod ?? null,
    picker_close_verification: options.pickerCloseVerification ?? null,
    pill_text: pillText,
    family_label: readValue?.family?.label ?? null,
    family_label_candidates: readValue?.family?.options ?? [],
    family_label_source: null,
    available_options: (readValue?.effort?.items ?? []).map((item) => textOf(item)).filter(Boolean),
    available_families: availableFamilies,
    effort_options: effortDiagnostics(readValue?.effort?.items ?? []),
    warning
  };
}
function structuralSurfaceDescendants(surface) {
  return Array.from(surface?.querySelectorAll?.("*") ?? []).slice(0, 40).map((node) => ({
    tag: node.tagName?.toLowerCase?.() ?? "element",
    role: node.getAttribute?.("role") ?? null,
    type: node.getAttribute?.("type") ?? null,
    tabindex: node.getAttribute?.("tabindex") ?? null,
    aria_haspopup: node.getAttribute?.("aria-haspopup") ?? null,
    aria_expanded: node.getAttribute?.("aria-expanded") ?? null,
    aria_controls: node.getAttribute?.("aria-controls") ?? null,
    aria_checked: node.getAttribute?.("aria-checked") ?? null,
    aria_valuetext: node.getAttribute?.("aria-valuetext") ?? null,
    aria_valuenow: node.getAttribute?.("aria-valuenow") ?? null,
    aria_valuemin: node.getAttribute?.("aria-valuemin") ?? null,
    aria_valuemax: node.getAttribute?.("aria-valuemax") ?? null,
    data_state: node.getAttribute?.("data-state") ?? null,
    data_testid: node.getAttribute?.("data-testid") ?? null,
    text: textOf(node).slice(0, 80)
  }));
}

function visibleLegacyPickerMarkers(root) {
  return Array.from(root.querySelectorAll([
    '[data-testid="model-switcher-dropdown-button"]',
    '[data-testid="model-switcher-selected-model"]',
    '[data-testid^="model-switcher-"]'
  ].join(",")))
    .filter((node) => isVisible(node, { allowDisabled: true }))
    .map((node) => String(node.getAttribute?.("data-testid") ?? ""))
    .filter(Boolean);
}

function classTokens(node) {
  return String(node?.getAttribute?.("class") ?? "").split(/\s+/).filter(Boolean);
}

function modelPillSummaryMatches(value) {
  const folded = foldedModelText(value).replace(/\s+/g, " ");
  const effort = "instant|medium|high|extra high|pro|max|light";
  return new RegExp(`^(?:${effort})$`).test(folded)
    // "6 Pro" (GPT-6 generation pill, live probe 2026-09-05) alongside the
    // older dotted "5.6 Sol Pro" form. A bare generation number corroborates
    // effort only — never family (see closedPillDiagnostics).
    || new RegExp(`^\\d+(?:\\.\\d+)?(?: sol)? (?:${effort})$`).test(folded)
    || /\bgpt[\s.-]*\d/.test(folded);
}
function dispatchSyntheticEvent(element, type, constructorName, init = {}) {
  const win = element?.ownerDocument?.defaultView ?? globalThis;
  const EventConstructor = win?.[constructorName] ?? globalThis[constructorName] ?? win?.Event ?? globalThis.Event;
  if (typeof EventConstructor !== "function") {
    return false;
  }
  const eventInit = {
    bubbles: true,
    cancelable: true,
    composed: true,
    view: win,
    ...init
  };
  let event = null;
  try {
    event = new EventConstructor(type, eventInit);
  } catch {
    event = new Event(type, eventInit);
  }
  return element.dispatchEvent?.(event) ?? false;
}

// yz-uv4: if the Pro usage notice is open before the send click, dismiss it
// with Got it and poll (bounded) until it is gone. No-op when no notice is
// present. Fails closed with a typed error if the notice stays open, so the
// click never lands behind a modal. Effort is untouched (we never click
// Adjust effort); the picker already verified Pro.
// yz-uv4 post-click recovery: in run 2f28aa the send confirmation also
// reported composer:null, so we cannot prove the notice mounted BEFORE the
// click versus BECAUSE of it. If the click itself triggers the notice, the
// pre-click dismissal is not enough. Call this only after a failed send
// confirmation. It retries the send AT MOST ONCE, and only when ALL hold:
// the notice is open, no NEW user turn was accepted (the count is unchanged
// from the pre-click baseline), and the composer still holds a non-empty draft
// (the prompt never submitted). In every other case it returns null and the
// caller keeps its typed failure.
export async function retrySendAfterProUsageNotice(root, options = {}, baseline = null) {
  // The notice is a Radix modal portal: while it is open it sets
  // aria-hidden="true" on the app root, so isVisible() rejects the composer
  // and the user turns (findComposer returns null, findUserTurns returns []),
  // even though they are present. Read NOTHING through the visible lookups
  // until the notice is dismissed and aria-hidden is gone.
  //
  // Poll briefly for the notice to appear (it mounts because of the click),
  // then go to recovery at once instead of waiting the full send timeout.
  // Leave the poll as soon as the send is accepted (a new user turn) or the
  // response starts generating, so a normal send is not delayed by the full 3 s.
  const baselineUserCount = baseline && Number.isFinite(baseline.user_count)
    ? baseline.user_count
    : 0;
  const baselineGenerating = baseline?.is_generating === true;
  const appearDeadline = Date.now() + 3000;
  while (!proUsageNoticeOpen(root) && Date.now() < appearDeadline) {
    if (findUserTurns(root).length > baselineUserCount) return null;
    if (!baselineGenerating && isResponseGenerating(root)) return null;
    await sleep(100);
  }
  if (!proUsageNoticeOpen(root)) return null;

  // a) Dismiss with Got it and poll until the notice is closed (aria-hidden
  //    removed). A click has already happened by this point, so a persistent
  //    notice fails closed with send_committed:true ("do not rerun" guidance).
  try {
    await dismissProUsageNoticeBeforeSend(root);
  } catch (error) {
    if (error && typeof error === "object") {
      error.send_committed = true;
      error.side_effect_started = true;
    }
    throw error;
  }

  // b) Now that the modal is gone, read user_count and the draft with the
  //    normal visible lookups. Re-send only if NO NEW user turn was accepted
  //    (the count is unchanged from the pre-click baseline, so a resumed
  //    conversation's earlier turns do not block the retry) and the composer
  //    still holds the prompt.
  const userCount = findUserTurns(root).length;
  const draftChars = editableText(findComposer(root)).length;
  if (userCount !== baselineUserCount || draftChars === 0) {
    // A new turn was accepted, or the composer is empty (submitted) — do NOT
    // re-click (duplicate-submission risk).
    return null;
  }

  // c) Re-send at most once, re-proving Pro and the Chat surface via
  //    clickOptions.verifyBeforeClick.
  await clickSend(root, options);
  return { retried: true };
}

async function dismissProUsageNoticeBeforeSend(root) {
  if (!proUsageNoticeOpen(root)) return;
  dismissProUsageNotice(root);
  const deadline = Date.now() + 5000;
  while (Date.now() < deadline) {
    if (!proUsageNoticeOpen(root)) return;
    await sleep(100);
  }
  throw chatgptCommandError(
    "pro_usage_notice_not_dismissed",
    "ChatGPT 'Pro consumes usage faster' notice stayed open after the Got it click",
    { phase: "send", side_effect_started: true, send_committed: false }
  );
}

export async function clickSend(root, options = {}) {
  const requestedTimeoutMs = Number(options.timeoutMs ?? DEFAULT_WAIT_TIMEOUT_MS);
  const minTimeoutMs = Number(options.minTimeoutMs ?? DEFAULT_SEND_MIN_TIMEOUT_MS);
  const timeoutMs = Math.max(requestedTimeoutMs, minTimeoutMs);
  const intervalMs = Number(options.intervalMs ?? DEFAULT_WAIT_INTERVAL_MS);
  const requiredStableTicks = Math.max(1, Number(options.requiredStableTicks ?? 2));
  const startedAt = Date.now();
  let lastCandidate = null;
  let enabledTicks = 0;

  while (Date.now() - startedAt < timeoutMs) {
    // yz-mrn: a failed upload keeps Send disabled, so verifyBeforeClick (which
    // runs only once Send is enabled) never sees the error. Check the upload
    // error in the wait loop itself and stop with the typed failure instead of
    // waiting out the send timeout and blaming the Send button. Never click
    // the tile's Retry button: the run must fail, not re-upload.
    const uploadError = uploadErrorText(root);
    if (uploadError) {
      throw chatgptCommandError(
        "upload_failed_before_send",
        `ChatGPT reported an upload failure before send: ${uploadError}`,
        {
          phase: "send",
          side_effect_started: true,
          send_committed: false,
          upload_error_text: uploadError
        }
      );
    }
    const button = findSendButtonControl(root, { requireEnabled: true });
    if (button) {
      enabledTicks += 1;
      if (enabledTicks >= requiredStableTicks) {
        assertExpectedConversationBeforeSendClick(root, options.expectedConversationId);
        await options.beforeClick?.();
        options.verifyBeforeClick?.();
        // yz-uv4: the one-time "Pro consumes usage faster" notice mounts right
        // after the picker sets Pro and would otherwise eat the send click.
        // Dismiss it (Got it, never Adjust effort) after model configuration,
        // before the irreversible click; fail closed if it stays open.
        await dismissProUsageNoticeBeforeSend(root);
        assertExpectedConversationBeforeSendClick(root, options.expectedConversationId);
        const verifiedButton = findSendButtonControl(root, { requireEnabled: true });
        if (!verifiedButton) {
          enabledTicks = 0;
          continue;
        }
        // yz-gcd (B7): recheck the deadline immediately before the
        // irreversible click. beforeClick (model reconfiguration) and
        // verifyBeforeClick can consume the remaining budget; without this
        // check the click fires after the caller's deadline has passed.
        if (Date.now() - startedAt >= timeoutMs) {
          throw chatgptCommandError(
            "send_deadline_exceeded",
            "ChatGPT send deadline expired before the click",
            { phase: "send", side_effect_started: true, send_committed: false }
          );
        }
        verifiedButton.click();
        return true;
      }
    } else {
      enabledTicks = 0;
    }
    lastCandidate = findSendButtonControl(root, { requireEnabled: false }) ?? lastCandidate;
    await sleep(intervalMs);
  }

  const uploadErrorAtTimeout = uploadErrorText(root);
  if (uploadErrorAtTimeout) {
    throw chatgptCommandError(
      "upload_failed_before_send",
      `ChatGPT reported an upload failure before send: ${uploadErrorAtTimeout}`,
      {
        phase: "send",
        side_effect_started: true,
        send_committed: false,
        upload_error_text: uploadErrorAtTimeout
      }
    );
  }
  if (lastCandidate) {
    throw new Error(`ChatGPT send button remained disabled (${describeElement(lastCandidate)}; ${sendReadinessDiagnostics(root)})`);
  }
  throw new Error(`ChatGPT send button not found (${sendReadinessDiagnostics(root)})`);
}

function assertExpectedConversationBeforeSendClick(root, expectedConversationId) {
  const expected = String(expectedConversationId ?? "").trim();
  if (!expected) {
    return;
  }
  const win = root.defaultView ?? globalThis;
  const pathname = String(win.location?.pathname ?? "");
  const currentConversationId = conversationIdFromPathname(pathname);
  if (currentConversationId === expected) {
    return;
  }
  const code = currentConversationId ? "conversation_changed" : "conversation_not_loaded";
  throw chatgptCommandError(
    code,
    `ChatGPT conversation changed before send click; expected ${expected}, current ${currentConversationId ?? "(none)"}`,
    {
      phase: "send",
      side_effect_started: true,
      requested_conversation_id: expected,
      current_conversation_id: currentConversationId,
      current_url: currentLocationForError(win),
      current_pathname: pathname
    }
  );
}

export function sendAcceptanceBaseline(root = document) {
  const composer = findComposer(root);
  return {
    user_count: findUserTurns(root).length,
    assistant_count: findAssistantTurns(root).length,
    is_generating: isResponseGenerating(root),
    composer_text_chars: editableText(composer).length
  };
}

export async function waitForSendAccepted(root, baseline = {}, options = {}) {
  const timeoutMs = Number(options.timeoutMs ?? DEFAULT_WAIT_TIMEOUT_MS);
  const intervalMs = Number(options.intervalMs ?? DEFAULT_WAIT_INTERVAL_MS);
  const startedAt = Date.now();
  while (Date.now() - startedAt < timeoutMs) {
    const current = sendAcceptanceBaseline(root);
    if (current.user_count > Number(baseline.user_count ?? 0)) {
      return { send_acceptance_signal: "user_turn" };
    }
    if (current.assistant_count > Number(baseline.assistant_count ?? 0)) {
      return { send_acceptance_signal: "assistant_turn" };
    }
    if (!baseline.is_generating && current.is_generating) {
      return { send_acceptance_signal: "stop_control" };
    }
    await sleep(intervalMs);
  }
  throw new Error(`ChatGPT did not accept the prompt after send click (${sendReadinessDiagnostics(root)})`);
}

// yz-5bc: Detect ChatGPT's 'This content may violate our usage policies' terminal
// outcome. This is a server-side terminal state: ChatGPT will not produce an
// answer in this turn. The wait loop must fail fast instead of waiting to the
// deadline. Returns true when the node's text matches the policy-flag phrase.
export function isContentPolicyFlagged(node) {
  if (!node) return false;
  const text = normalizeText(textOf(node));
  return /may violate our usage policies/i.test(text);
}

export function extractResponse(root = document) {
  const userTurns = findUserTurns(root);
  const assistantTurns = findAssistantTurns(root);
  const copyButtons = Array.from(root.querySelectorAll('button[aria-label*="Copy"], button[data-testid*="copy"]'));
  const assistantCopyButtons = copyButtons.filter((button) => isCopyControl(button) && assistantTurnForNode(button));
  const copyButtonCount = assistantCopyButtons.length;
  const latestTextEntry = latestTextBearingAssistantTurn(assistantTurns);
  const latestAssistant = latestTextEntry?.turn ?? assistantTurns.at(-1);
  const turnIndex = latestTextEntry?.index ?? (latestAssistant ? assistantTurns.length - 1 : -1);
  const latestUser = userTurns.at(-1);
  // yz-5bc: Detect ChatGPT's 'This content may violate our usage policies' terminal
  // outcome. The flagged turn appears as an agent-turn with the policy text but
  // no assistant role marker, no streaming marker, and no stop control. Check
  // the latest agent-turn (or the latest assistant turn if one exists).
  // Use the structural error-banner marker (text-token-text-error) as the
  // primary signal to avoid false positives from a user prompt that quotes the
  // policy phrase. Exclude user turns.
  const latestAgentTurn = Array.from(root.querySelectorAll('[class*="agent-turn"]')).filter((n) => !isInsideUserTurn(n)).at(-1);
  const contentPolicyFlagged = Boolean(
    !latestAssistant
    && latestAgentTurn
    && !isInsideUserTurn(latestAgentTurn)
    && (isContentPolicyFlagged(latestAgentTurn)
      || Boolean(latestAgentTurn.querySelector?.('[class*="text-token-text-error"]')))
  );
  const latestTextConversation = latestTextEntry?.node ? responseConversationScope(latestTextEntry.node, latestUser) : null;
  const latestTextHasCopyButton = latestTextEntry?.node
    ? Boolean(
        latestTextConversation
          && copyButtons.some((button) => isScopedResponseCopyButton(root, button, latestUser, latestTextConversation, {
            responseNode: latestTextEntry.node,
            responseTurn: latestAssistant
          }))
      )
    : false;
  const latestTurnHasCopyButton = latestTextHasCopyButton
    || assistantCopyButtons.some((button) => sameAssistantTurn(assistantTurnForNode(button), latestAssistant));
  const diagnostics = extractionDiagnostics(root, assistantTurns, copyButtons);
  const scopedText = latestTextEntry?.text ?? assistantMessageText(latestAssistant);
  if (scopedText) {
    return {
      method: latestTurnHasCopyButton ? "copy_scope_dom_fallback" : "assistant_dom_fallback",
      text: scopedText,
      is_generating: isResponseGenerating(root),
      assistant_count: assistantTurns.length,
      user_count: userTurns.length,
      preceding_user_count: precedingTurnCount(root, latestAssistant, userTurns),
      copy_button_count: Math.max(copyButtonCount, latestTurnHasCopyButton ? 1 : 0),
      has_copy_button: latestTurnHasCopyButton,
      turn_index: turnIndex,
      model_slug: messageModelSlug(latestAssistant ?? latestTextEntry?.node),
      content_policy_flagged: contentPolicyFlagged,
      diagnostics
    };
  }

  const standalone = latestStandaloneAssistantMarkdown(root, userTurns, copyButtons);
  if (standalone) {
    const assistantCount = Math.max(assistantTurns.length, 1);
    return {
      method: standalone.hasCopyButton ? "copy_scope_dom_fallback" : "assistant_dom_fallback",
      text: standalone.text,
      is_generating: isResponseGenerating(root),
      assistant_count: assistantCount,
      user_count: userTurns.length,
      preceding_user_count: precedingTurnCount(root, standalone.node, userTurns),
      copy_button_count: Math.max(copyButtonCount, standalone.hasCopyButton ? 1 : 0),
      has_copy_button: standalone.hasCopyButton,
      turn_index: assistantCount - 1,
      model_slug: messageModelSlug(standalone.node),
      content_policy_flagged: contentPolicyFlagged,
      diagnostics
    };
  }

  const copyScopedStandalone = latestCopyScopedStandaloneMarkdown(root, userTurns, assistantTurns, copyButtons);
  if (copyScopedStandalone) {
    const assistantCount = Math.max(assistantTurns.length, 1);
    return {
      method: "copy_scope_dom_fallback",
      text: copyScopedStandalone.text,
      is_generating: isResponseGenerating(root),
      assistant_count: assistantCount,
      user_count: userTurns.length,
      preceding_user_count: precedingTurnCount(root, copyScopedStandalone.node, userTurns),
      copy_button_count: Math.max(copyButtonCount, 1),
      has_copy_button: true,
      turn_index: assistantCount - 1,
      model_slug: messageModelSlug(copyScopedStandalone.node),
      content_policy_flagged: contentPolicyFlagged,
      diagnostics
    };
  }

  return {
    method: "page_text_fallback",
    text: normalizeText(getPageText(root)),
    is_generating: isResponseGenerating(root),
    assistant_count: assistantTurns.length,
    user_count: userTurns.length,
    preceding_user_count: -1,
    copy_button_count: copyButtonCount,
    has_copy_button: copyButtonCount > 0,
    turn_index: -1,
    model_slug: messageModelSlug(latestAssistant),
    content_policy_flagged: contentPolicyFlagged,
    diagnostics
  };
}

function latestCopyScopedStandaloneMarkdown(root, userTurns, assistantTurns, copyButtons) {
  if (assistantTurns.length === 0) return null;
  const latestUser = userTurns.at(-1);
  if (!latestUser) return null;
  const conversation = conversationScope(latestUser);
  if (!conversation) return null;
  const ordered = flattenTree(root.documentElement ?? root.body ?? root);
  const userIndex = ordered.indexOf(latestUser);
  if (userIndex < 0) return null;
  for (const copy of [...copyButtons].reverse()) {
    if (!isCopyControl(copy) || !containsNode(conversation, copy) || isInsideUserTurn(copy)) continue;
    const copyIndex = ordered.indexOf(copy);
    if (copyIndex <= userIndex) continue;
    const markdown = leafNodes(Array.from(conversation.querySelectorAll?.('[class*="markdown"]') ?? []))
      .filter((node) => {
        const nodeIndex = ordered.indexOf(node);
        return nodeIndex > userIndex && nodeIndex < copyIndex
          && isVisible(node, { allowDisabled: true, allowNoLayout: true })
          && !isInsideUserTurn(node) && !isNonConversationChrome(node)
          && !isCitationSourceAffordance(node);
      })
      .at(-1);
    if (!markdown) continue;
    const text = cleanAssistantText(markdown, { preserveContentStatusText: true });
    if (text) return { node: markdown, text };
  }
  return null;
}

function latestTextBearingAssistantTurn(assistantTurns) {
  for (let index = assistantTurns.length - 1; index >= 0; index -= 1) {
    const turn = assistantTurns[index];
    const entry = assistantMessageTextEntry(turn);
    if (entry.text) {
      return { turn, index, ...entry };
    }
  }
  return null;
}

function latestStandaloneAssistantMarkdown(root, userTurns, copyButtons) {
  const latestUser = userTurns.at(-1);
  if (!latestUser) {
    return null;
  }
  const conversation = conversationScope(latestUser);
  if (!conversation) {
    return null;
  }
  const ordered = flattenTree(root.documentElement ?? root.body ?? root);
  const latestUserIndex = ordered.indexOf(latestUser);
  if (latestUserIndex < 0) {
    return null;
  }
  for (let index = ordered.length - 1; index > latestUserIndex; index -= 1) {
    const marker = ordered[index];
    if (marker?.getAttribute?.("data-message-author-role") !== "assistant"
      || !containsNode(conversation, marker)
      || isInsideUserTurn(marker)
      || isNonConversationChrome(marker)) {
      continue;
    }
    const segment = standaloneAssistantSegment(root, conversation, ordered, marker, latestUser, copyButtons);
    if (segment) {
      return segment;
    }
  }
  return null;
}

function standaloneAssistantSegment(root, conversation, ordered, marker, latestUser, copyButtons) {
  const markerIndex = ordered.indexOf(marker);
  if (markerIndex < 0) {
    return null;
  }
  const nextBoundaryIndex = nextRoleBoundaryIndex(ordered, markerIndex);
  const markdownNodes = leafNodes(Array.from(conversation.querySelectorAll('[class*="markdown"]')))
    .filter((node) => {
      const nodeIndex = ordered.indexOf(node);
      return nodeIndex > markerIndex
        && (nextBoundaryIndex < 0 || nodeIndex < nextBoundaryIndex)
        && nodePrecedes(root, latestUser, node)
        && isVisible(node, { allowDisabled: true })
        && !isInsideUserTurn(node)
        && !isCitationSourceAffordance(node)
        && !isNonConversationChrome(node);
    });
  const textEntries = markdownNodes
    .map((node) => ({ node, text: cleanAssistantText(node, { preserveContentStatusText: true }) }))
    .filter((entry) => entry.text);
  if (textEntries.length === 0) {
    return null;
  }
  const hasCopyButton = copyButtons.some((button) => isScopedResponseCopyButton(root, button, latestUser, conversation, {
    ordered,
    startIndex: markerIndex,
    nextBoundaryIndex
  }));
  return {
    node: textEntries.at(-1).node,
    text: normalizeText(textEntries.map((entry) => entry.text).join("\n\n")),
    hasCopyButton
  };
}

function nextRoleBoundaryIndex(ordered, startIndex) {
  for (let index = startIndex + 1; index < ordered.length; index += 1) {
    const role = ordered[index]?.getAttribute?.("data-message-author-role");
    if (role === "user" || role === "assistant") {
      return index;
    }
  }
  return -1;
}

function isScopedResponseCopyButton(root, button, latestUser, conversation, scope = {}) {
  if (!isCopyControl(button) || !isVisible(button, { allowDisabled: true, allowTransparent: true, allowPointerEventsNone: true, allowNoLayout: true })) {
    return false;
  }
  if (!containsNode(conversation, button) || isNonConversationChrome(button) || isInsideUserTurn(button)) {
    return false;
  }
  if (latestUser && !nodePrecedes(root, latestUser, button)) {
    return false;
  }
  if (scope.responseNode && sameResponseFrame(button, scope.responseNode)) {
    return true;
  }
  if (scope.responseTurn && sameAssistantTurn(assistantTurnForNode(button), scope.responseTurn)) {
    return true;
  }
  const ordered = scope.ordered ?? flattenTree(root.documentElement ?? root.body ?? root);
  const buttonIndex = ordered.indexOf(button);
  if (buttonIndex < 0) {
    return false;
  }
  if (Number.isInteger(scope.startIndex)) {
    return buttonIndex > scope.startIndex
      && (scope.nextBoundaryIndex < 0 || buttonIndex < scope.nextBoundaryIndex);
  }
  if (!scope.responseNode) {
    return false;
  }
  const responseIndex = ordered.indexOf(scope.responseNode);
  if (responseIndex < 0) {
    return false;
  }
  if (buttonIndex > responseIndex) {
    return !hasResponseBoundaryBetween(ordered, responseIndex, buttonIndex);
  }
  return !hasResponseBoundaryBetween(ordered, buttonIndex, responseIndex);
}

function hasResponseBoundaryBetween(ordered, startIndex, endIndex) {
  const start = ordered[startIndex];
  for (let index = startIndex + 1; index < endIndex; index += 1) {
    const node = ordered[index];
    // yz-wf0: a node inside the start node is part of that response, never a
    // boundary. 2026-10-07 inline code renders as InlineMarkdownIsolate-* spans
    // that match isMarkdownNode and orphaned the answer's own Copy button.
    if (containsNode(start, node)) {
      continue;
    }
    // 2026-10-08: the Pro long-think interstitial ("Our systems are thinking a
    // bit more...") stays mounted as a MarkdownRoot inside a role="status"
    // live region after the answer completes. Status text is never a response.
    if (node?.closest?.('[role="status"]')) {
      continue;
    }
    const role = node?.getAttribute?.("data-message-author-role");
    if (role === "user" || role === "assistant") {
      return true;
    }
    if (isMarkdownNode(node) && cleanAssistantText(node, { preserveContentStatusText: true })) {
      return true;
    }
  }
  return false;
}

function sameResponseFrame(left, right) {
  const leftFrame = responseFrame(left);
  return Boolean(leftFrame && leftFrame === responseFrame(right));
}

function responseFrame(node) {
  return node?.closest?.('[data-testid*="conversation-turn"], article') ?? null;
}

function isInsideUserTurn(node) {
  if (!node) {
    return false;
  }
  if (node.closest?.([
    '[data-message-author-role="user"]',
    '[class*="user-turn"]',
    '[class*="user-message"]',
    '[data-user-message-bubble="true"]',
    '[data-conversation-role="user"]'
  ].join(", "))) {
    return true;
  }
  for (let current = node; current; current = current.parentElement) {
    if (isUserUnitContainer(current)) {
      return true;
    }
  }
  return false;
}

function responseConversationScope(node, latestUser) {
  const userScope = latestUser ? conversationScope(latestUser) : null;
  if (userScope && containsNode(userScope, node)) {
    return userScope;
  }
  return conversationScope(node);
}

function conversationScope(node) {
  for (let current = node; current; current = current.parentElement) {
    // A turn can be labelled like a conversation; walk past it to the transcript root.
    if (isTurnLikeScope(current)) {
      continue;
    }
    if (isConversationContainer(current)) {
      return current;
    }
  }
  return null;
}

function isConversationContainer(node) {
  const marker = nodeMarker(node, ["tag", "role", "data-testid", "class"]);
  return /\bmain\b/i.test(marker)
    || /\bconversation\b/i.test(marker);
}

function isTurnLikeScope(node) {
  const marker = nodeMarker(node, ["data-message-author-role", "data-testid", "class"]);
  return /\b(user|assistant|conversation-turn|turn-messages|user-turn|agent-turn)\b/i.test(marker);
}

const CHROME_KEYWORD = /^(aside|nav|header|footer|complementary|navigation|dialog|sidebar|side-panel|popover|modal)$/i;

function isNonConversationChrome(node) {
  for (let current = node; current; current = current.parentElement) {
    // tag / role / data-testid / aria-label are semantic identifiers — match chrome keywords
    // as whole words there. The class attribute is NOT semantic: ChatGPT uses Tailwind utility
    // tokens that embed arbitrary CSS expressions (e.g. scroll-mt-[calc(var(--header-height)+...)]
    // on the conversation-turn <section>), so a substring \bheader\b inside var(--header-height)
    // would mis-flag a real answer turn as chrome and drop it to page_text_fallback. Match class
    // chrome keywords only as whole space-separated tokens so genuine chrome classes still match
    // while CSS-expression substrings do not.
    const semanticMarker = nodeMarker(current, ["tag", "role", "data-testid", "aria-label"]);
    if (/\b(aside|nav|header|footer|complementary|navigation|dialog|sidebar|side-panel|popover|modal)\b/i.test(semanticMarker)) {
      return true;
    }
    if (classTokensSignalChrome(current)) {
      return true;
    }
  }
  return false;
}

function classTokensSignalChrome(node) {
  const className = node?.getAttribute?.("class");
  if (!className) {
    return false;
  }
  // Match a chrome keyword only as a WHOLE space-separated class token (e.g. "popover", "modal",
  // "sidebar", "side-panel"). A Tailwind utility such as scroll-mt-[calc(var(--header-height)+...)]
  // is a single token that is not equal to any chrome keyword, so it no longer false-positives.
  return String(className)
    .split(/\s+/)
    .some((token) => CHROME_KEYWORD.test(token));
}

function nodeMarker(node, fields) {
  return fields
    .map((field) => field === "tag" ? node?.tagName?.toLowerCase?.() : node?.getAttribute?.(field))
    .filter(Boolean)
    .join(" ");
}

function assistantMessageText(turn) {
  return assistantMessageTextEntry(turn).text;
}

function assistantMessageTextEntry(turn) {
  if (!turn) {
    return { node: null, text: "" };
  }
  const contentNodes = [];
  const addContentNode = (node) => {
    if (node && !contentNodes.includes(node)) {
      contentNodes.push(node);
    }
  };
  if (isAssistantContentNode(turn, turn)) {
    addContentNode(turn);
  }
  for (const selector of [
    '[data-message-author-role="assistant"]',
    '[data-conversation-role="assistant"]',
    '[data-markdown-text-style="assistant-message"]',
    '[data-testid*="assistant-message"]',
    '[data-testid*="assistant-response"]',
    '[data-message-author-role="assistant"] [class*="markdown"]',
    '[class*="markdown"]'
  ]) {
    for (const node of Array.from(turn.querySelectorAll?.(selector) ?? [])) {
      if (!looksLikeUserTurn(node)
          && !isCitationSourceAffordance(node, turn)
          && isAssistantContentNode(node, turn)) {
        addContentNode(node);
      }
    }
  }
  const leafContentNodes = leafNodes(contentNodes);
  const textEntries = [];
  for (const node of leafContentNodes) {
    const text = cleanAssistantText(node, {
      preserveContentStatusText: node !== turn,
      assistantTurn: turn
    });
    if (text) {
      textEntries.push({ node, text });
    }
  }
  if (textEntries.length > 0) {
    return {
      node: textEntries.at(-1).node,
      text: normalizeText(textEntries.map((entry) => entry.text).join("\n\n"))
    };
  }
  // A copy control can infer a split action <div> as an assistant "turn" even when
  // that row contains no model-authored content. For inferred non-article turns,
  // accept only text structurally outside interactive controls; this rejects a
  // response-action Sources row without dropping legitimate unwrapped div text.
  const inferredText = !isAssistantMarkerNode(turn) && turn.tagName !== "ARTICLE"
    ? textContentOutsideActionControls(turn)
    : null;
  if (inferredText !== null && !normalizeText(inferredText)) {
    return { node: null, text: "" };
  }
  const fallback = inferredText === null
    ? cleanAssistantText(turn, { assistantTurn: turn })
    : cleanAssistantSourceText(inferredText, { assistantTurn: turn });
  return { node: turn, text: isModelStatusText(fallback) ? "" : fallback };
}

function isAssistantContentNode(node, turn = null) {
  if (!node || looksLikeUserTurn(node) || isInsideUserTurn(node) || isNonConversationChrome(node)) {
    return false;
  }
  const role = node.getAttribute?.("data-message-author-role");
  if (role === "assistant") {
    return true;
  }
  if (role === "user") {
    return false;
  }
  if (node.getAttribute?.("data-conversation-role") === "assistant"
      || node.getAttribute?.("data-markdown-text-style") === "assistant-message") {
    // <h4 class="sr-only" data-conversation-role="assistant">ChatGPT said:</h4> is a
    // marker, not answer text — keep finding turns via it, but do not extract its label.
    if (node.getAttribute?.("data-conversation-role") === "assistant"
        && (/^h[1-6]$/i.test(String(node.tagName ?? ""))
          || /\bsr-only\b/i.test(String(node.getAttribute?.("class") ?? ""))
          || /^(chatgpt|you)\s+said:$/i.test(normalizeText(textOf(node))))) {
      return false;
    }
    return true;
  }
  const testId = String(node.getAttribute?.("data-testid") ?? "");
  if (/assistant-(message|response)/i.test(testId)) {
    return true;
  }
  if (isMarkdownNode(node)) {
    return isAssistantMarkdownInTurn(node, turn ?? assistantTurnForNode(node));
  }
  return false;
}

function leafNodes(nodes) {
  return nodes.filter((node) => !nodes.some((other) => other !== node && containsNode(node, other)));
}

function isCitationSourceAffordance(node, turn = null) {
  for (let current = node; current; current = current.parentElement) {
    if (current === turn) {
      return false;
    }
    const testId = String(current.getAttribute?.("data-testid") ?? "");
    if (testId === "citations-button" || classTokens(current).includes("group/footnote")) {
      return true;
    }
  }
  return false;
}

function assistantBodyTextOf(node, turn = node) {
  const hasCitationAffordance = flattenTree(node)
    .some((candidate) => candidate !== node && isCitationSourceAffordance(candidate, turn));
  if (!hasCitationAffordance) {
    return bodyTextOf(node);
  }
  return normalizeText(textContentWithoutCitationAffordances(node, turn));
}

function textContentWithoutCitationAffordances(node, turn) {
  if (node !== turn && isCitationSourceAffordance(node, turn)) {
    return "";
  }
  const childNodes = Array.from(node?.childNodes ?? []);
  if (childNodes.length > 0) {
    return childNodes
      .map((child) => child?.nodeType === 3
        ? String(child.textContent ?? "")
        : textContentWithoutCitationAffordances(child, turn))
      .join("");
  }
  const children = Array.from(node?.children ?? []);
  if (children.length > 0) {
    return children
      .map((child) => textContentWithoutCitationAffordances(child, turn))
      .join("");
  }
  return String(node?.textContent ?? "");
}

function cleanAssistantText(node, options = {}) {
  // Body text MUST come from textContent, not innerText: a virtualized/clipped long answer node
  // returns only its rendered head via innerText (observed live as a single "I"). textContent
  // returns the full DOM text regardless of layout. Per-line control/status stripping below then
  // removes any code-block "Copy code", sr-only, thought/status, and control lines that
  // textContent may surface. Fall back to innerText only if textContent is empty (defensive).
  const source = assistantBodyTextOf(node, options.assistantTurn ?? node) || textOf(node);
  return cleanAssistantSourceText(source, options);
}

function cleanAssistantSourceText(source, options = {}) {
  const lines = source
    .split(/\n+/)
    .map((line) => normalizeText(line))
    .filter((line) => line && !isAssistantControlLine(line, options));
  return normalizeText(lines.join("\n"));
}

function textContentOutsideActionControls(node) {
  if (!node || node.tagName === "BUTTON" || node.getAttribute?.("role") === "button") {
    return "";
  }
  const childNodes = Array.from(node.childNodes ?? []);
  if (childNodes.length > 0) {
    return childNodes
      .map((child) => child?.nodeType === 3
        ? String(child.textContent ?? "")
        : textContentOutsideActionControls(child))
      .join("");
  }
  const children = Array.from(node.children ?? []);
  if (children.length > 0) {
    const aggregate = normalizeText(node.textContent ?? "");
    const childAggregate = normalizeText(children.map((child) => child.textContent ?? "").join(" "));
    if (aggregate === childAggregate) {
      return children.map((child) => textContentOutsideActionControls(child)).join("");
    }
  }
  return String(node.textContent ?? "");
}

function isAssistantControlLine(line, options = {}) {
  const value = normalizeText(line);
  return /^(copy|copied|read aloud|share|regenerate|retry|edit|like|dislike)$/i.test(value)
    // Code-block affordances: textContent (unlike innerText) surfaces the code-block toolbar
    // button labels, which ChatGPT renders as "Copy code"/"Copy"/"Edit"/"Copy code button text".
    // Strip them as standalone lines so a fenced code block in the answer doesn't leak its
    // toolbar text. Anchored to a standalone line so it never eats real answer prose.
    || /^copy code$/i.test(value)
    // yz-c1l: 2026-09-28 sr-only role labels leak into unit-scoped textContent.
    || /^(chatgpt|you)\s+said:$/i.test(value)
    || /^(thought|reasoned)\s+for\s+\S.*$/i.test(value)
    || /^show\s+(more|reasoning)$/i.test(value)
    || (!options.preserveContentStatusText && (isThoughtStatusLine(line) || isModelStatusText(line)));
}

function isModelStatusText(text) {
  const value = normalizeText(text);
  const effort = "instant|medium|high|extra high|pro";
  // "Latest" is the GPT-6 Chat family radio and "6 Pro" its closed pill
  // (live probe 2026-09-05): both are status chrome, never answer content.
  return new RegExp(`^(sol|latest|${effort}|pro thinking|thinking)$`, "i").test(value)
    || new RegExp(`^\\d+(?:\\.\\d+)?(?:\\s+sol)?\\s+(?:${effort})$`, "i").test(value)
    || new RegExp(`^gpt[\\s.-]*\\d+(?:[\\s.-]*\\d+)*(?:\\s+sol)?(?:\\s+(?:${effort}|thinking))?$`, "i").test(value);
}

function isMarkdownNode(node) {
  // yz-c1l: 2026-09-28 renders MarkdownRoot-* (no lowercase "markdown" token) plus
  // data-markdown-text-style="assistant-message".
  if (node?.getAttribute?.("data-markdown-text-style")) {
    return true;
  }
  return /markdown/i.test(String(node?.getAttribute?.("class") ?? ""));
}

function isThoughtStatusLine(line) {
  const value = normalizeText(line);
  return /^(thought|reasoned)\s+for\s+\S.*$/i.test(value)
    || /^(analyzing|thinking|working|searching)[.…]*$/i.test(value)
    || /^show\s+(more|reasoning)$/i.test(value);
}

// yz-91m: Shared selector list for stop controls. isResponseGenerating and
// extractionDiagnostics both use this so the count and the boolean stay in sync.
const STOP_CONTROL_SELECTORS = [
  'button[data-testid*="stop"]',
  'button[aria-label*="Stop generating" i]',
  'button[aria-label*="Stop streaming" i]',
  // yz-91m: ChatGPT Pro's Stop button uses aria-label="Stop answering".
  'button[aria-label*="Stop answering" i]',
  // yz-c1l: 2026-09-28 composer submit stop control is aria-label="Stop"
  // with no data-testid (live run 20260929T065120Z_ec641a).
  'button[aria-label="Stop" i]'
];

export function isResponseGenerating(root = document) {
  if (firstVisible(root, STOP_CONTROL_SELECTORS)) {
    return true;
  }

  // ChatGPT Pro can disable its composer Stop button while continuing a
  // same-turn reasoning pass. During that transition the assistant turn keeps
  // an exact "Answer now" control visible; treating the disabled Stop button as
  // idle otherwise lets the waiter return the preceding interim markdown.
  const latestAssistantTurn = findAssistantTurns(root).at(-1);
  if (latestAssistantTurn) {
    if (Array.from(latestAssistantTurn.querySelectorAll("button"))
      .some((button) => normalizeText(textOf(button)) === "Answer now"
        && isVisible(button, { allowDisabled: true, allowNoLayout: true }))) {
      return true;
    }
    // yz-91m: ChatGPT Pro long-think renders a [data-streaming-response-status]
    // interstitial inside the latest agent-turn while still generating, even
    // when the composer Stop button is not visible or is in a transitional
    // state. This is a positive "still streaming" signal independent of the
    // composer button.
    if (latestAssistantTurn.querySelector?.("[data-streaming-response-status]")) {
      return true;
    }
  }
  return false;
}

// Best-effort: click ChatGPT's visible stop-streaming/stop-generating control if
// one is rendered. Mirrors isResponseGenerating's selector list so we click the
// same affordance we use to detect ongoing generation. Returns true if a stop
// control was found and clicked, false if generation was already idle.
// Page teardown remains best-effort; an explicit beforeStopClick authorization
// failure propagates so the caller can report that ownership was unverified.
function findStopGenerating(root = document) {
  return firstVisible(root, STOP_CONTROL_SELECTORS);
}

export function clickStopGenerating(root = document) {
  const button = findStopGenerating(root);
  if (!button) {
    return false;
  }
  try {
    button.click();
    return true;
  } catch {
    return false;
  }
}

async function clickStopGeneratingAuthorized(root, beforeStopClick) {
  const button = findStopGenerating(root);
  if (!button) {
    return false;
  }
  await beforeStopClick();
  try {
    button.click();
    return true;
  } catch {
    return false;
  }
}

// Click stop, then WAIT for ChatGPT to actually go idle before reporting back.
// A bare clickStopGenerating only *initiates* ChatGPT's client-side abort to
// OpenAI; the service worker tearing the tab down microseconds later races that
// request and frequently never stops server-side generation. Polling
// isResponseGenerating until it clears both proves the abort registered in the
// UI and gives the abort request time to flush before the tab is removed.
//
// Bounded loop (default ≤5s, 250ms interval) with ONE extra re-click if the
// stop control is still present after the first interval (covers a click that
// landed on a stale/transitional button). Returns { stopped, confirmed_idle,
// waited_ms }. Page teardown is best-effort, but beforeStopClick authorization
// failures propagate so a stale owner cannot click a reused Stop control.
export async function confirmGenerationStopped(root = document, options = {}) {
  const timeoutMs = Number(options.timeoutMs ?? 5000);
  const intervalMs = Number(options.intervalMs ?? 250);
  const beforeStopClick = typeof options.beforeStopClick === "function"
    ? options.beforeStopClick
    : null;
  const startedAt = Date.now();
  let stopped = false;
  let reclicked = false;
  try {
    // Already idle (no stop control) → confirmed_idle without waiting.
    if (!isResponseGenerating(root)) {
      return { stopped: false, confirmed_idle: true, waited_ms: 0 };
    }
    stopped = beforeStopClick
      ? await clickStopGeneratingAuthorized(root, beforeStopClick)
      : clickStopGenerating(root);
    while (Date.now() - startedAt < timeoutMs) {
      await sleep(intervalMs);
      if (!isResponseGenerating(root)) {
        return { stopped, confirmed_idle: true, waited_ms: Date.now() - startedAt };
      }
      // Still generating after the first interval: re-click once in case the
      // first click hit a transitional control, then keep polling.
      if (!reclicked) {
        reclicked = true;
        const clicked = beforeStopClick
          ? await clickStopGeneratingAuthorized(root, beforeStopClick)
          : clickStopGenerating(root);
        if (clicked) {
          stopped = true;
        }
      }
    }
    // Timed out still generating: report not-idle so the caller can warn the
    // user the run may still be live server-side.
    return { stopped, confirmed_idle: false, waited_ms: Date.now() - startedAt };
  } catch (error) {
    if (error?.code === "ownership_unverified") {
      throw error;
    }
    // Page torn down / navigated mid-poll. Treat as best-effort: we clicked
    // (maybe), we cannot confirm idle.
    return { stopped, confirmed_idle: false, waited_ms: Date.now() - startedAt };
  }
}
function firstVisible(root, selectors) {
  return firstMatching(root, selectors, { allowHidden: false });
}

function isTranscriptModelControl(node) {
  return Boolean(node?.closest?.([
    "[data-message-author-role]",
    "article",
    '[data-testid*="conversation-turn"]',
    '[class*="turn-messages"]',
    '[class*="agent-turn"]',
    '[class*="user-turn"]'
  ].join(",")));
}

function firstMatching(root, selectors, options = {}) {
  for (const selector of selectors) {
    const nodes = Array.from(root.querySelectorAll(selector));
    const visible = nodes.find((node) => options.allowHidden
      ? isEnabled(node)
      : isVisible(node, options));
    if (visible) {
      return visible;
    }
  }
  return null;
}

function firstVisibleInComposerScopes(root, selectors) {
  return firstInComposerScopes(root, selectors, { allowHidden: false });
}

function firstInComposerScopes(root, selectors, options = {}) {
  for (const scope of composerScopes(root, { includeRoot: Boolean(options.includeRoot) })) {
    const visible = firstMatching(scope, selectors, options);
    if (visible) {
      return visible;
    }
  }
  return null;
}

function composerScopes(root, options = {}) {
  const composer = findComposer(root);
  const scopes = [];
  const add = (scope) => {
    if (scope && !scopes.includes(scope)) {
      scopes.push(scope);
    }
  };
  add(composer?.closest("form"));
  add(composer?.closest('[data-testid*="composer"], [class*="composer"], main, [role="main"]'));
  add(composer?.parentElement);
  if (options.includeRoot) {
    add(root);
  }
  return scopes;
}

function findSendButtonControl(root, { requireEnabled } = {}) {
  const selectors = [
    'button[data-testid="send-button"]',
    'button[data-testid="fruitjuice-send-button"]',
    'button[aria-label*="Send" i]',
    'button[title*="Send" i]',
    'form button[type="submit"]:last-of-type',
    'button[type="submit"]'
  ];
  for (const scope of composerScopes(root, { includeRoot: false })) {
    for (const selector of selectors) {
      const candidate = Array.from(scope.querySelectorAll(selector))
        .find((node) => isSendButtonCandidate(node, { requireEnabled }));
      if (candidate) {
        return candidate;
      }
    }

    const fallback = Array.from(scope.querySelectorAll("button"))
      .find((node) => isSendButtonCandidate(node, { requireEnabled }));
    if (fallback) {
      return fallback;
    }
  }
  return null;
}

function isSendButtonCandidate(node, { requireEnabled } = {}) {
  if (!isVisible(node, { allowDisabled: true })) {
    return false;
  }
  if (requireEnabled && !isEnabled(node)) {
    return false;
  }
  const text = [
    node.getAttribute?.("data-testid"),
    node.getAttribute?.("aria-label"),
    node.getAttribute?.("title"),
    node.getAttribute?.("type"),
    textOf(node)
  ].filter(Boolean).join(" ").toLowerCase();
  if (!text) {
    return false;
  }
  if (/\b(stop|cancel|voice|microphone|dictate|attach|upload|file|model|menu)\b/.test(text)) {
    return false;
  }
  return /\bsend\b|submit/.test(text);
}

async function waitForElement(root, finder, description, options = {}) {
  const timeoutMs = Number(options.timeoutMs ?? DEFAULT_WAIT_TIMEOUT_MS);
  const intervalMs = Number(options.intervalMs ?? DEFAULT_WAIT_INTERVAL_MS);
  const startedAt = Date.now();
  let element = finder(root);
  while (!element && Date.now() - startedAt < timeoutMs) {
    await sleep(intervalMs);
    element = finder(root);
  }
  if (!element) {
    throw new Error(`${description} not found`);
  }
  return element;
}

async function waitForCondition(predicate, description, options = {}) {
  const timeoutMs = Number(options.timeoutMs ?? DEFAULT_WAIT_TIMEOUT_MS);
  const intervalMs = Number(options.intervalMs ?? DEFAULT_WAIT_INTERVAL_MS);
  const startedAt = Date.now();
  while (Date.now() - startedAt < timeoutMs) {
    if (predicate()) {
      return true;
    }
    await sleep(intervalMs);
  }
  throw new Error(description);
}

async function waitForUploadComplete(root, file, options = {}) {
  const timeoutMs = Number(options.timeoutMs ?? DEFAULT_WAIT_TIMEOUT_MS);
  const intervalMs = Number(options.intervalMs ?? DEFAULT_WAIT_INTERVAL_MS);
  const baselineAttachments = options.baselineAttachments ?? new Set();
  const requiredStableTicks = Math.max(1, Number(options.requiredStableTicks ?? 2));
  const emptyComposerVariantStableTicks = Math.max(
    1,
    Number(options.emptyComposerVariantStableTicks ?? 8)
  );
  const startedAt = Date.now();
  let lastState = "";
  let enabledTicks = 0;
  let emptyComposerVariantTicks = 0;
  while (Date.now() - startedAt < timeoutMs) {
    const error = uploadErrorText(root);
    if (error) {
      throw new Error(`ChatGPT file upload failed: ${error}`);
    }
    const attached = hasAttachmentNamed(root, file.name, baselineAttachments);
    const pending = hasUploadPending(root);
    const sendControl = findSendButtonControl(root, { requireEnabled: false });
    const sendEnabled = Boolean(sendControl && isEnabled(sendControl));
    const legacyCommitSignal = uploadCommitted(root);
    const emptyComposerVariant = Boolean(
      sendControl
      && !sendEnabled
      && !editableText(findComposer(root))
    );
    lastState = `attached=${attached}, pending=${pending}, send_enabled=${sendEnabled}, empty_composer_variant=${emptyComposerVariant}, diagnostics=${sendReadinessDiagnostics(root)}`;
    if (attached && !pending) {
      // Older ChatGPT variants enable Send once the attachment is committed,
      // even with an empty composer. Keep that stronger signal as the fast path.
      if (legacyCommitSignal) {
        enabledTicks += 1;
        emptyComposerVariantTicks = 0;
        if (enabledTicks >= requiredStableTicks) {
          return { upload_commit_signal: "send_enabled" };
        }
      } else if (emptyComposerVariant) {
        // Newer variants keep Send disabled until prompt text exists. A bounded
        // run of a committed chip, no pending marker, a present disabled Send,
        // and an empty composer distinguishes that UI from a transient upload.
        enabledTicks = 0;
        emptyComposerVariantTicks += 1;
        if (emptyComposerVariantTicks >= emptyComposerVariantStableTicks) {
          return { upload_commit_signal: "empty_composer_variant" };
        }
      } else {
        enabledTicks = 0;
        emptyComposerVariantTicks = 0;
      }
    } else {
      enabledTicks = 0;
      emptyComposerVariantTicks = 0;
    }
    await sleep(intervalMs);
  }
  throw new Error(`ChatGPT file upload did not complete for ${file.name} (${lastState})`);
}

// Before prompt insertion, older ChatGPT variants expose upload commitment by
// enabling Send. If a minimal DOM has no Send control, preserve the historical
// chip-only fallback instead of blocking the upload step indefinitely.
function uploadCommitted(root) {
  const present = findSendButtonControl(root, { requireEnabled: false });
  if (!present) {
    return true;
  }
  return Boolean(findSendButtonControl(root, { requireEnabled: true }));
}

async function openAttachmentUi(root, options = {}) {
  const button = findAttachmentButton(root);
  if (button) {
    button.click();
    await sleep(Number(options.attachmentMenuDelayMs ?? 250));
    const uploadItem = findUploadMenuItem(root);
    if (uploadItem) {
      uploadItem.click();
      await sleep(Number(options.attachmentMenuDelayMs ?? 250));
    }
  }
}

function findAttachmentButton(root) {
  for (const scope of composerScopes(root, { includeRoot: false })) {
    const candidate = firstVisible(scope, [
      'button[data-testid*="attach"]',
      'button[aria-label*="Attach" i]',
      'button[aria-label*="Upload" i]',
      'button[title*="Attach" i]',
      'button[title*="Upload" i]'
    ]);
    if (candidate) {
      return candidate;
    }
    const fallback = Array.from(scope.querySelectorAll("button"))
      .find((node) => isVisible(node) && /\b(attach|upload|file)\b/i.test(textOf(node)));
    if (fallback) {
      return fallback;
    }
  }
  return null;
}

function findUploadMenuItem(root) {
  const candidates = Array.from(root.querySelectorAll('[role="menuitem"], [role="option"], button'));
  return candidates.find((node) => isVisible(node)
    && /\b(upload|attach|file|computer)\b/i.test([
      textOf(node),
      node.getAttribute?.("aria-label"),
      node.getAttribute?.("title")
    ].filter(Boolean).join(" ")));
}

function findNewChatControl(root) {
  return firstVisible(root, [
    'a[href="/"]',
    'button[data-testid="create-new-chat-button"]',
    'button[aria-label*="New chat" i]',
    'a[aria-label*="New chat" i]'
  ]);
}

function findAttachmentTiles(root, options = {}) {
  const scopes = options.composerOnly ? composerScopes(root, { includeRoot: false }) : [root];
  // 2026-10-08: tiles render as span.group/composer-attachment.
  return uniqueElements(scopes.flatMap((scope) => Array.from(scope.querySelectorAll('[class*="file-tile"], [data-testid*="attachment"], [class*="group/composer-attachment"]'))))
    .filter((node) => isVisible(node, { allowDisabled: true }));
}

function hasAttachmentNamed(root, filename, baselineAttachments = new Set()) {
  const needle = normalizedAttachmentText(filename);
  if (!needle) {
    return false;
  }
  const candidates = findAttachmentCandidates(root);
  const nameMatched = candidates.some((node) => {
    if (baselineAttachments.has(attachmentNodeKey(node))) {
      return false;
    }
    const text = [
      textOf(node),
      node.getAttribute?.("aria-label"),
      node.getAttribute?.("title")
    ].filter(Boolean).join(" ");
    return attachmentTextMatchesFilename(text, needle);
  });
  if (nameMatched) {
    return true;
  }

  const newTiles = findAttachmentTiles(root, { composerOnly: true })
    .filter((node) => !baselineAttachments.has(attachmentNodeKey(node)));
  return newTiles.length === 1;
}

function attachmentTextMatchesFilename(text, filename) {
  const haystack = normalizedAttachmentText(text);
  if (!haystack || !filename) {
    return false;
  }
  if (haystack.includes(filename)) {
    return true;
  }

  const lastDot = filename.lastIndexOf(".");
  const stem = lastDot > 0 ? filename.slice(0, lastDot) : filename;
  const extension = lastDot > 0 ? filename.slice(lastDot) : "";
  if (!stem) {
    return false;
  }

  const boundary = "[^\\p{L}\\p{N}._-]";
  // Dedupe suffixes: "bundle(13).md" and, since 2026-10-08, a timestamp
  // "bundle(20261008-080525).md".
  const pattern = new RegExp(
    `(^|${boundary})${escapeRegExp(stem)}\\s*\\(\\d+(?:-\\d+)?\\)${escapeRegExp(extension)}($|${boundary})`,
    "iu"
  );
  return pattern.test(haystack);
}

function normalizedAttachmentText(value) {
  return normalizeText(value).replace(/\s+/g, " ").toLowerCase();
}

function escapeRegExp(value) {
  return String(value).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

// Broad candidate selector shared by upload baseline capture and the
// post-upload `hasAttachmentNamed` check. Keeping these in sync ensures any
// pre-existing composer-scoped node whose text contains the filename is
// recorded in the baseline and excluded from the per-tick match — otherwise a
// stale span/div bearing the bundle filename would falsely satisfy
// hasAttachmentNamed before the real upload tile appears.
function findAttachmentCandidates(root) {
  return uniqueElements(composerScopes(root, { includeRoot: false }).flatMap((scope) => Array.from(scope.querySelectorAll([
    '[class*="file-tile"]',
    '[data-testid*="attachment"]',
    '[aria-label]',
    '[title]',
    'span',
    'div'
  ].join(",")))));
}

function attachmentNodeKeys(nodes) {
  return new Set(nodes.map(attachmentNodeKey));
}

function attachmentNodeKey(node) {
  return [
    node.getAttribute?.("data-testid"),
    node.getAttribute?.("aria-label"),
    node.getAttribute?.("title"),
    textOf(node)
  ].filter(Boolean).join("|");
}

// Unambiguous wherever they render: a node that declares itself an upload or
// attachment in a loading state is about an upload no matter where ChatGPT
// mounts it. A read-only probe of a live tab found upload inputs and file
// tiles OUTSIDE the composer form, so these stay document-wide; scoping them
// would risk a false NEGATIVE, which is worse than the false positive this
// bead fixes because it would send the prompt before the attachment commits.
const UPLOAD_SPECIFIC_MARKERS = [
  '[data-testid*="upload"][data-state*="loading"]',
  '[data-testid*="attachment"][data-state*="loading"]'
];
// Generic busy markers say nothing about uploads on their own -- a loading
// sidebar or a modal carries them too -- so they are trusted only inside the
// composer.
const GENERIC_BUSY_MARKERS = [
  '[role="progressbar"]',
  '[aria-busy="true"]'
];
// A node's own text: its direct text-node children only, excluding any text
// contributed by descendant elements.
function ownText(node) {
  const kids = node?.childNodes;
  if (!kids) {
    // A node that exposes no childNodes cannot be carrying descendant text
    // through them, so its textContent is already its own text.
    return String(node?.textContent ?? "");
  }
  let out = "";
  for (const child of Array.from(kids)) {
    if (child?.nodeType === 3) out += child.nodeValue ?? "";
  }
  return out;
}
const UPLOAD_PROGRESS_TEXT = /\b(uploading|attaching|processing|scanning)\b/i;

// yz-dl0: whether THIS composer still has an upload in flight.
//
// This used to scan the whole document -- root is document -- for four English
// words, using subtree text (textOf returns innerText) with div in the
// candidate set. So one occurrence of "uploading", "attaching", "processing"
// or "scanning" anywhere visible on the page made every ancestor div match and
// pinned pending true forever: a sidebar conversation title, a rendered answer
// that merely discusses uploads, the user's own prompt. A live probe counted
// 1078 visible candidates under that selector on an ordinary conversation.
//
// The observed field failure had exactly that shape -- attached=true,
// pending=true, send_enabled=true repeating until the deadline, with the file
// genuinely attached and Send genuinely enabled.
//
// The invariant we actually want is narrow: this composer's own attachment
// chrome is not showing an in-progress state. So scope to the composer and,
// for the text fallback, match only LEAF nodes -- an ancestor's subtree text
// is not evidence that the ancestor is a progress indicator.
function hasUploadPending(root) {
  if (firstVisible(root, UPLOAD_SPECIFIC_MARKERS)) {
    return true;
  }
  const scopes = composerScopes(root, { includeRoot: false });
  if (scopes.length === 0) {
    // No composer: nothing to judge. hasAttachmentNamed is scoped the same
    // way and will also be false, so the caller keeps waiting rather than
    // treating this as a committed upload.
    return false;
  }
  if (scopes.some((scope) => firstVisible(scope, GENERIC_BUSY_MARKERS))) {
    return true;
  }
  // Match a node's OWN text, not its subtree text and not leaf-ness. Subtree
  // text was the original bug: an ancestor div inherited a descendant's word.
  // Leaf-only over-corrects -- <span>Uploading<span>...</span></span> has
  // children on the outer span, and the inner leaf reads "...", so a real
  // progress label would be missed purely because of markup nesting. An
  // ancestor's own text is whitespace, so own-text keeps the false positive
  // fixed while catching a label that contains an inline child.
  return scopes.some((scope) => Array.from(
    scope.querySelectorAll("[aria-label], [role], [data-testid], button, span, div")
  ).some((node) => isVisible(node) && UPLOAD_PROGRESS_TEXT.test(ownText(node))));
}

function uploadErrorText(root) {
  const candidates = Array.from(root.querySelectorAll('[role="alert"], [data-testid*="error"], [aria-live="assertive"]'));
  const error = candidates.find((node) => isVisible(node) && /\b(upload|attach|file|failed|error)\b/i.test(textOf(node)));
  return error ? textOf(error) : "";
}
export { uploadErrorText };

function clearComposerText(root, composer) {
  composer.focus();
  if ("value" in composer) {
    setInputValue(composer, "");
    composer.dispatchEvent(new Event("input", { bubbles: true }));
    return;
  }
  // Delete through the editor's own command so ProseMirror updates its state.
  const selection = root.defaultView?.getSelection?.();
  const range = root.createRange?.();
  if (selection && range) {
    range.selectNodeContents(composer);
    selection.removeAllRanges();
    selection.addRange(range);
  }
  if (!root.execCommand?.("delete", false)) {
    composer.textContent = "";
    composer.dispatchEvent(new Event("input", { bubbles: true }));
  }
}

function insertContenteditableText(root, composer, prompt) {
  const selection = root.defaultView?.getSelection?.();
  const range = root.createRange?.();
  if (selection && range) {
    range.selectNodeContents(composer);
    range.deleteContents();
    selection.removeAllRanges();
    selection.addRange(range);
  } else {
    composer.textContent = "";
  }
  if (!root.execCommand?.("insertText", false, prompt)) {
    composer.textContent = prompt;
  }
  dispatchTextInput(composer, "input", prompt);
}

function setInputValue(element, value) {
  const win = element.ownerDocument?.defaultView ?? globalThis;
  const prototypeName = element.tagName === "TEXTAREA"
    ? "HTMLTextAreaElement"
    : element.tagName === "INPUT"
      ? "HTMLInputElement"
      : null;
  const prototype = prototypeName ? win?.[prototypeName]?.prototype : null;
  const descriptor = prototype ? Object.getOwnPropertyDescriptor(prototype, "value") : null;
  if (descriptor?.set) {
    descriptor.set.call(element, value);
  } else {
    element.value = value;
  }
}

function dispatchTextInput(element, type, text) {
  let event;
  try {
    event = new InputEvent(type, {
      bubbles: true,
      inputType: "insertText",
      data: text
    });
  } catch {
    event = new Event(type, { bubbles: true });
  }
  element.dispatchEvent(event);
}

function composerContainsPrompt(composer, prompt) {
  const expected = normalizeText(prompt);
  if (!expected) {
    return true;
  }
  const actual = editableText(composer);
  return actual === expected;
}

function findUserTurns(root) {
  const explicitUserTurns = Array.from(root.querySelectorAll('[data-message-author-role="user"]'))
    .map((node) => node.closest?.('article, [data-testid*="conversation-turn"], [class*="user-turn"], [class*="turn-messages"]') ?? node);
  // yz-c1l: 2026-09-28 conversation turns dropped data-message-author-role;
  // the user bubble is marked data-user-message-bubble instead.
  const bubbleUserTurns = Array.from(root.querySelectorAll('[data-user-message-bubble="true"]'))
    .map((node) => node.closest?.('[data-turn-key], [data-content-search-turn-key], article, [data-testid*="conversation-turn"]') ?? node);
  return uniqueElements([...explicitUserTurns, ...bubbleUserTurns])
    .filter((node) => isVisible(node, { allowDisabled: true, allowNoLayout: true }));
}

function findAssistantTurns(root) {
  const explicitAssistantTurns = Array.from(root.querySelectorAll('[data-message-author-role="assistant"]'))
    .map((node) => assistantTurnForNode(node) ?? node);
  // yz-c1l: 2026-09-28 dropped data-message-author-role; assistant turns are marked via
  // data-conversation-role, data-markdown-text-style, and *:assistant unit keys.
  const conversationRoleTurns = Array.from(root.querySelectorAll('[data-conversation-role="assistant"]'))
    .map((node) => assistantTurnForNode(node) ?? node);
  const markdownStyleTurns = Array.from(root.querySelectorAll('[data-markdown-text-style="assistant-message"]'))
    .map((node) => assistantTurnForNode(node) ?? node);
  const unitKeyTurns = findAssistantUnitContainers(root)
    .map((node) => assistantTurnForNode(node) ?? node);
  const markdownAssistantTurns = Array.from(root.querySelectorAll([
    '[data-testid*="assistant-message"]',
    '[data-testid*="assistant-response"]',
    '[data-message-author-role="assistant"] [class*="markdown"]',
    '[data-testid*="conversation-turn"] [class*="markdown"]',
    '[class*="agent-turn"] [class*="markdown"]'
  ].join(",")))
    .map((node) => assistantTurnForNode(node) ?? (isAssistantMarkerNode(node) ? node : null));
  const copyScopedTurns = Array.from(root.querySelectorAll('button[aria-label*="Copy"], button[data-testid*="copy"]'))
    .map((node) => assistantTurnForNode(node));
  return uniqueElements([
    ...explicitAssistantTurns,
    ...conversationRoleTurns,
    ...markdownStyleTurns,
    ...unitKeyTurns,
    ...markdownAssistantTurns,
    ...copyScopedTurns
  ])
    .filter((node) => isVisible(node, { allowDisabled: true, allowNoLayout: true }));
}

function findAssistantUnitContainers(root) {
  return Array.from(root.querySelectorAll("[data-content-search-unit-key], [data-chatgpt-search-unit-key]"))
    .filter((node) => isAssistantUnitContainer(node));
}

function unitKeyValues(node) {
  return [
    node?.getAttribute?.("data-content-search-unit-key"),
    node?.getAttribute?.("data-chatgpt-search-unit-key")
  ].filter(Boolean).map(String);
}

function isAssistantUnitContainer(node) {
  return unitKeyValues(node).some((key) => /:assistant$/i.test(key));
}

function isUserUnitContainer(node) {
  return unitKeyValues(node).some((key) => /:user$/i.test(key));
}

function assistantTurnForNode(node) {
  if (!node) {
    return null;
  }
  // Prefer the *:assistant search-unit wrapper over the combined data-turn-key that
  // also contains the user bubble (2026-09-28 ChatGPT transcript).
  for (let current = node; current; current = current.parentElement) {
    if (isUserUnitContainer(current) || looksLikeUserTurn(current)) {
      return null;
    }
    if (isAssistantUnitContainer(current)) {
      return current;
    }
  }
  const explicit = node.closest?.('[data-message-author-role="assistant"]');
  const conversationRole = node.closest?.('[data-conversation-role="assistant"]');
  const turn = node.closest?.([
    'article',
    '[data-testid*="conversation-turn"]',
    '[class*="agent-turn"]',
    '[class*="turn-messages"]',
    '[data-markdown-text-style="assistant-message"]'
  ].join(", "));
  if (explicit && turn && !looksLikeUserTurn(turn)) {
    if (!hasUserRoleDescendant(turn)) {
      return turn;
    }
  }
  if (explicit) {
    return explicit;
  }
  if (conversationRole && !isInsideUserTurn(conversationRole)) {
    return conversationRole.closest?.(
      '[data-content-search-unit-key], [data-chatgpt-search-unit-key], article, [data-testid*="conversation-turn"], [class*="agent-turn"]'
    ) ?? conversationRole;
  }
  if (!turn) {
    return isAssistantMarkerNode(node) ? node : null;
  }
  const turnRole = turn.getAttribute?.("data-message-author-role");
  if (turnRole === "user") {
    return null;
  }
  if (turnRole === "assistant") {
    return turn;
  }
  if (hasUserRoleDescendant(turn)) {
    return null;
  }
  const assistantDescendants = Array.from(turn.querySelectorAll?.('[data-message-author-role="assistant"]') ?? []);
  if (assistantDescendants.length > 0) {
    return turn;
  }
  if (looksLikeUserTurn(turn) || isInsideUserTurn(turn)) {
    return null;
  }
  return isCopyControl(node) || isAssistantMarkerNode(node) || isAssistantMarkdownInTurn(node, turn) ? turn : null;
}

function hasUserRoleDescendant(node) {
  if (!node) {
    return false;
  }
  const queried = Array.from(node.querySelectorAll?.('[data-message-author-role="user"]') ?? []);
  if (queried.length > 0) {
    return true;
  }
  for (const child of Array.from(node.children ?? [])) {
    if (child.getAttribute?.("data-message-author-role") === "user" || hasUserRoleDescendant(child)) {
      return true;
    }
  }
  return false;
}

function hasAssistantRoleDescendant(node) {
  if (!node) {
    return false;
  }
  const queried = Array.from(node.querySelectorAll?.('[data-message-author-role="assistant"]') ?? []);
  if (queried.length > 0) {
    return true;
  }
  for (const child of Array.from(node.children ?? [])) {
    if (child.getAttribute?.("data-message-author-role") === "assistant" || hasAssistantRoleDescendant(child)) {
      return true;
    }
  }
  return false;
}

function hasConversationResidue(root) {
  const residue = conversationResidue(root);
  return residue.user_count > 0 || residue.assistant_count > 0 || residue.copy_button_count > 0;
}

function conversationUnavailableState(root, win) {
  const text = normalizeText(`${String(win.document?.title ?? "")}\n${conversationUnavailableSurfaceText(root)}`).toLowerCase();
  if (!text) {
    return null;
  }
  const unavailablePatterns = [
    /\bconversation not found\b/,
    /\bchat not found\b/,
    /\bconversation (?:is )?unavailable\b/,
    /\byou (?:do not|don't) have access to (?:this )?(?:conversation|chat)\b/,
    /\b(?:cannot|can't|could not) access (?:this )?(?:conversation|chat)\b/,
    /\bthis (?:conversation|chat) (?:has been )?archived\b/,
    /\barchived (?:conversation|chat)\b/
  ];
  const matched = unavailablePatterns.find((pattern) => pattern.test(text));
  return matched ? { reason: matched.source } : null;
}

function conversationUnavailableSurfaceText(root) {
  // Prior transcript text can quote "conversation not found" / "no access" phrases.
  // When transcript residue exists, keep page-level banners and other non-turn UI
  // text, but drop message containers so quoted assistant/user content cannot
  // mask a valid resumed conversation or create a false unavailable state.
  if (!hasConversationResidue(root)) {
    return getPageText(root);
  }
  const start = root.body ?? root.documentElement ?? root;
  const chunks = [];
  collectConversationUnavailableSurfaceText(start, chunks);
  return chunks.join("\n");
}

function collectConversationUnavailableSurfaceText(node, chunks) {
  if (!node || isConversationTurnSurface(node)) {
    return;
  }
  const children = Array.from(node.children ?? []);
  if (children.length === 0) {
    if (isVisible(node, { allowDisabled: true })) {
      const text = textOf(node);
      if (text) {
        chunks.push(text);
      }
    }
    return;
  }
  for (const child of children) {
    collectConversationUnavailableSurfaceText(child, chunks);
  }
}

function isConversationTurnSurface(node) {
  return Boolean(node?.closest?.([
    "[data-message-author-role]",
    "article",
    '[data-testid*="conversation-turn"]',
    '[class*="turn-messages"]',
    '[class*="agent-turn"]',
    '[class*="user-turn"]'
  ].join(",")));
}

function manualHandoffPathname(url) {
  try {
    return new URL(String(url ?? ""), "https://chatgpt.com").pathname.toLowerCase();
  } catch {
    return "";
  }
}

function manualHandoffSurfaces(root, { hasTranscript = false } = {}) {
  const explicitInterstitialSelectors = [
    '[role="alert"]',
    '[role="dialog"]',
    '[aria-live="assertive"]'
  ];
  const selectors = hasTranscript
    ? explicitInterstitialSelectors
    : ["main", '[role="main"]', ...explicitInterstitialSelectors];
  const candidates = uniqueElements(
    selectors.flatMap((selector) => Array.from(root.querySelectorAll?.(selector) ?? []))
  )
    .filter((node) => isVisible(node, { allowDisabled: true }));
  return candidates.filter((candidate) => !candidates.some(
    (other) => other !== candidate && containsNode(other, candidate)
  ));
}

function hasManualHandoffShell(root) {
  return MANUAL_HANDOFF_SHELL_SELECTORS.some(
    (selector) => (root.querySelectorAll?.(selector)?.length ?? 0) > 0
  );
}

function collectManualHandoffSurfaceText(node, chunks) {
  if (!node
      || isConversationTurnSurface(node)
      || isManualHandoffShellNode(node)
      || isManualHandoffEditableNode(node)) {
    return;
  }
  const children = Array.from(node.children ?? []);
  if (children.length === 0) {
    if (isVisible(node, { allowDisabled: true })) {
      const text = textOf(node);
      if (text) {
        chunks.push(text);
      }
    }
    return;
  }
  for (const child of children) {
    collectManualHandoffSurfaceText(child, chunks);
  }
}

function isManualHandoffShellNode(node) {
  return Boolean(node?.closest?.(MANUAL_HANDOFF_SHELL_SELECTORS.join(",")));
}

function isManualHandoffEditableNode(node) {
  const tag = String(node?.tagName ?? "").toLowerCase();
  if (tag === "input"
      || tag === "textarea"
      || node?.getAttribute?.("contenteditable") === "true") {
    return true;
  }
  return Boolean(node?.closest?.('input, textarea, [contenteditable="true"]'));
}

function conversationResidue(root) {
  const copyButtons = Array.from(root.querySelectorAll('button[aria-label*="Copy"], button[data-testid*="copy"]'))
    .filter((node) => isCopyControl(node));
  return {
    user_count: findUserTurns(root).length,
    assistant_count: findAssistantTurns(root).length,
    copy_button_count: copyButtons.length
  };
}

function precedingTurnCount(root, turn, candidates) {
  if (!turn) {
    return -1;
  }
  return candidates.filter((candidate) => nodePrecedes(root, candidate, turn)).length;
}

function nodePrecedes(root, left, right) {
  if (!left || !right || left === right) {
    return false;
  }
  if (typeof left.compareDocumentPosition === "function") {
    const following = root.defaultView?.Node?.DOCUMENT_POSITION_FOLLOWING ?? 4;
    return Boolean(left.compareDocumentPosition(right) & following);
  }
  const ordered = flattenTree(root.documentElement ?? root.body ?? root);
  const leftIndex = ordered.indexOf(left);
  const rightIndex = ordered.indexOf(right);
  return leftIndex >= 0 && rightIndex >= 0 && leftIndex < rightIndex;
}

function flattenTree(node) {
  if (!node) {
    return [];
  }
  return [node, ...Array.from(node.children ?? []).flatMap(flattenTree)];
}

function sameAssistantTurn(left, right) {
  return Boolean(left && right && (
    left === right
    || containsNode(left, right)
    || containsNode(right, left)
  ));
}

function containsNode(parent, child) {
  if (!parent || !child) {
    return false;
  }
  if (typeof parent.contains === "function") {
    return parent.contains(child);
  }
  for (const node of Array.from(parent.children ?? [])) {
    if (node === child || containsNode(node, child)) {
      return true;
    }
  }
  return false;
}

function isCopyControl(node) {
  if (isCodeCopyControl(node)) {
    return false;
  }
  return /\bcopy\b/i.test([
    node?.getAttribute?.("aria-label"),
    node?.getAttribute?.("data-testid"),
    node?.getAttribute?.("title"),
    textOf(node)
  ].filter(Boolean).join(" "));
}

function isCodeCopyControl(node) {
  return Boolean(node?.closest?.('pre, code, [class*="code"], [data-testid*="code"]'));
}

function isAssistantMarkerNode(node) {
  const role = node?.getAttribute?.("data-message-author-role");
  if (role === "assistant") {
    return true;
  }
  if (node?.getAttribute?.("data-conversation-role") === "assistant"
      || node?.getAttribute?.("data-markdown-text-style") === "assistant-message"
      || isAssistantUnitContainer(node)) {
    return true;
  }
  const testId = String(node?.getAttribute?.("data-testid") ?? "");
  return /assistant-(message|response)/i.test(testId);
}

function isAssistantMarkdownInTurn(node, turn) {
  if (node?.getAttribute?.("data-markdown-text-style") === "assistant-message") {
    return true;
  }
  const marker = [
    node?.getAttribute?.("class"),
    turn?.getAttribute?.("class"),
    turn?.getAttribute?.("data-testid")
  ].filter(Boolean).join(" ");
  return /markdown/i.test(marker)
    && (
      /\bagent-turn\b/i.test(marker)
      || /\bassistant\b/i.test(marker)
      || /\bconversation-turn\b/i.test(marker)
      || turn?.getAttribute?.("data-message-author-role") === "assistant"
      || turn?.getAttribute?.("data-conversation-role") === "assistant"
      || isAssistantUnitContainer(turn)
      || hasAssistantRoleDescendant(turn)
    );
}

function looksLikeUserTurn(turn) {
  if (!turn) {
    return false;
  }
  if (turn.getAttribute?.("data-conversation-role") === "user"
      || turn.getAttribute?.("data-user-message-bubble") === "true"
      || isUserUnitContainer(turn)) {
    return true;
  }
  const marker = [
    turn?.getAttribute?.("data-message-author-role"),
    turn?.getAttribute?.("class"),
    turn?.getAttribute?.("data-testid")
  ].filter(Boolean).join(" ");
  return /\buser\b/i.test(marker);
}

function extractionDiagnostics(root, assistantTurns, copyButtons) {
  // Read without a visibility filter: the worker uses it to see a rendered
  // answer behind a modal that makes the conversation inert.
  const markdownNodes = Array.from(root.querySelectorAll('[class*="markdown"], [data-markdown-text-style="assistant-message"]'));
  const pageText = normalizeText(getPageText(root));
  // page_text_chars is innerText-derived (getPageText = body.innerText) and therefore
  // UNDER-reports when ChatGPT virtualizes/clips long turns. page_text_content_chars is the
  // textContent length, which is layout-independent. A large gap between the two on a completed
  // turn is the discriminator for the "extracted only a single char" failure mode: if
  // textContent >> innerText, the answer is present but innerText-truncated (extraction bug,
  // recovered by the textContent body reader); if both are tiny, the model genuinely produced
  // little text.
  const pageTextContentChars = normalizeText(root.body?.textContent ?? root.documentElement?.textContent ?? "").length;
  const stopControlSelector = STOP_CONTROL_SELECTORS.join(",");
  const generationState = generationStateForDiagnostics(root, assistantTurns);
  return {
    page_text_chars: pageText.length,
    page_text_content_chars: pageTextContentChars,
    body_text_tail: pageText.slice(-500),
    generation_state: generationState,
    counts: {
      articles: root.querySelectorAll("article").length,
      assistant_roles: root.querySelectorAll('[data-message-author-role="assistant"]').length,
      user_roles: root.querySelectorAll('[data-message-author-role="user"]').length,
      markdown: markdownNodes.length,
      conversation_turns: root.querySelectorAll('[data-testid*="conversation-turn"]').length,
      agent_turns: root.querySelectorAll('[class*="agent-turn"]').length,
      stop_controls: root.querySelectorAll(stopControlSelector).length,
      copy_buttons: copyButtons.length,
      assistant_turns: assistantTurns.length
    },
    assistant_turn_snippets: assistantTurns.slice(-3).map(elementSummary),
    article_snippets: Array.from(root.querySelectorAll("article")).slice(-5).map(elementSummary),
    markdown_snippets: markdownNodes.slice(-5).map(elementSummary),
    stop_control_snippets: Array.from(root.querySelectorAll(stopControlSelector)).slice(0, 5).map(elementSummary)
  };
}

// yz-91m: Classify the generation state for diagnostics. Returns one of:
// "idle" (no generation markers), "stop_button" (composer stop control visible),
// "long_think" (data-streaming-response-status interstitial in the latest agent-turn),
// "answer_now" (Pro reasoning transition control), or "streaming" (other streaming marker).
function generationStateForDiagnostics(root, assistantTurns) {
  if (firstVisible(root, STOP_CONTROL_SELECTORS)) {
    return "stop_button";
  }
  const latestAssistantTurn = (assistantTurns ?? findAssistantTurns(root)).at(-1);
  if (latestAssistantTurn) {
    if (latestAssistantTurn.querySelector?.("[data-streaming-response-status]")) {
      const interstitialText = normalizeText(textOf(latestAssistantTurn.querySelector("[data-streaming-response-status]")));
      if (/thinking a bit more about this request/i.test(interstitialText)) {
        return "long_think";
      }
      return "streaming";
    }
    if (Array.from(latestAssistantTurn.querySelectorAll("button"))
      .some((button) => normalizeText(textOf(button)) === "Answer now"
        && isVisible(button, { allowDisabled: true, allowNoLayout: true }))) {
      return "answer_now";
    }
  }
  return "idle";
}

function elementSummary(node) {
  return {
    tag: node?.tagName?.toLowerCase?.() ?? "element",
    role: String(node?.getAttribute?.("data-message-author-role") ?? ""),
    testid: String(node?.getAttribute?.("data-testid") ?? "").slice(0, 120),
    class: String(node?.getAttribute?.("class") ?? "").slice(0, 160),
    aria: String(node?.getAttribute?.("aria-label") ?? "").slice(0, 160),
    model_slug: messageModelSlug(node),
    text_chars: textOf(node).length,
    // text_content_chars exposes the layout-independent textContent length next to the
    // innerText-derived text_chars. On the truncation failure mode this node will show
    // text_chars=1 ("I") while text_content_chars holds the full answer length — a single
    // native inspect then settles whether "I" is an extraction artifact or genuine output.
    text_content_chars: bodyTextOf(node).length,
    text: textOf(node).slice(0, 240)
  };
}

function messageModelSlug(node) {
  const direct = String(node?.getAttribute?.("data-message-model-slug") ?? "").trim();
  if (direct) return direct;
  const owner = node?.closest?.("[data-message-model-slug]")
    ?? node?.querySelectorAll?.("[data-message-model-slug]")?.[0];
  return String(owner?.getAttribute?.("data-message-model-slug") ?? "").trim() || null;
}

function uniqueElements(nodes) {
  return nodes.filter((node, index) => node && nodes.indexOf(node) === index);
}

export function modelSelectionDiagnostics(root = document) {
  const modelButton = findModelButton(root);
  const state = findPickerState(root);
  const familyMenu = findFamilySubmenu(root, state?.menu ?? state?.surface);
  const controlledId = modelButton?.getAttribute?.("aria-controls") ?? null;
  const controlledNode = controlledId ? root.getElementById?.(controlledId) : null;
  return {
    requested_model: CHATGPT_LATEST_CHAT_PRO_MODEL,
    current_model_label: modelControlLabel(modelButton),
    current_matches_requested: Boolean(familyIsLatest(state?.family_label, state?.family_label_candidates) && effortIsChatProTier(state)),
    surface_groups: chatSurfaceDiagnostics(root),
    family_status: familyIsLatest(state?.family_label, state?.family_label_candidates) ? "verified" : "unverified",
    effort_status: effortIsChatProTier(state) ? "verified" : "unverified",
    family_label: state?.family_label ?? null,
    picker_shape: state?.shape ?? null,
    surface_trust: state?.surface_trust ?? null,
    effort_control: effortControlDiagnostics(state),
    model_button: modelButton ? elementSummary(modelButton) : null,
    model_button_wiring: modelButton ? {
      aria_expanded: modelButton.getAttribute?.("aria-expanded") ?? null,
      data_state: modelButton.getAttribute?.("data-state") ?? null,
      aria_haspopup: modelButton.getAttribute?.("aria-haspopup") ?? null,
      aria_controls: controlledId,
      controlled_node: controlledNode ? pickerNodeDiagnostics(controlledNode) : null
    } : null,
    picker_activation_exceptions: modelPickerActivationExceptions.get(root) ?? 0,
    advanced_picker_candidates: advancedPickerDiagnostics(root),
    mounted_picker_roles: {
      sliders: Array.from(root.querySelectorAll('[role="slider"]')).slice(0, 10).map(pickerNodeDiagnostics),
      menus: Array.from(root.querySelectorAll('[role="menu"]')).slice(0, 10).map(pickerNodeDiagnostics),
      dialogs: Array.from(root.querySelectorAll('[role="dialog"]')).slice(0, 10).map(pickerNodeDiagnostics)
    },
    visible_options: state?.effort_items?.map((item) => textOf(item)).filter(Boolean).slice(0, 20) ?? [],
    visible_families: familyMenuRadios(familyMenu).map((item) => textOf(item)).filter(Boolean).slice(0, 20),
    legacy_picker: visibleLegacyPickerMarkers(root).slice(0, 10),
    composer: elementSummary(findComposer(root)),
    model_control_scopes: modelControlScopes(root).slice(0, 5).map(elementSummary)
  };
}

function chatSurfaceDiagnostics(root) {
  return Array.from(root?.querySelectorAll?.(CHAT_SURFACE_GROUP_SELECTOR) ?? [])
    .slice(0, 10)
    .map((group) => ({
      group: surfaceVisibilityDiagnostics(group, { allowNoLayout: true }),
      chat: surfaceNodeDiagnostics(group, CHAT_SURFACE_CHAT_SELECTOR),
      work: surfaceNodeDiagnostics(group, CHAT_SURFACE_WORK_SELECTOR)
    }));
}

function surfaceNodeDiagnostics(group, selector) {
  return Array.from(group?.querySelectorAll?.(selector) ?? [])
    .slice(0, 10)
    .map((node) => surfaceVisibilityDiagnostics(node));
}

function surfaceVisibilityDiagnostics(node, options = {}) {
  const rect = node?.getBoundingClientRect?.();
  const style = node?.ownerDocument?.defaultView?.getComputedStyle?.(node);
  const ancestors = pickerAncestorDiagnostics(node);
  return {
    visible: isVisible(node, { allowDisabled: true, ...options }),
    positive_layout: hasPositiveLayout(node),
    hidden: Boolean(node?.hidden),
    aria_hidden: node?.getAttribute?.("aria-hidden") ?? null,
    inert: node?.getAttribute?.("inert") != null,
    aria_checked: node?.getAttribute?.("aria-checked") ?? null,
    data_state: node?.getAttribute?.("data-state") ?? null,
    width: Number(rect?.width) || 0,
    height: Number(rect?.height) || 0,
    display: style?.display ?? null,
    visibility: style?.visibility ?? null,
    opacity: style?.opacity ?? null,
    pointer_events: style?.pointerEvents ?? null,
    content_visibility: style?.contentVisibility ?? null,
    ancestor_chain: ancestors,
    first_non_rendered_ancestor: ancestors.find((ancestor) => ancestor.non_rendered) ?? null
  };
}

const modelPickerActivationExceptions = new WeakMap();

function recordModelPickerActivationException(root) {
  modelPickerActivationExceptions.set(root, (modelPickerActivationExceptions.get(root) ?? 0) + 1);
}

function advancedPickerDiagnostics(root) {
  const matches = Array.from(root.querySelectorAll('div, [role="dialog"]'))
    .filter((node) => /\bAdvanced\b/i.test(textOf(node)) && /\bEffort\b/i.test(textOf(node)));
  return matches
    .filter((node) => !matches.some((candidate) => candidate !== node && node.contains?.(candidate)))
    .slice(0, 10)
    .map((node) => ({
      ...pickerNodeDiagnostics(node),
      sliders: Array.from(node.querySelectorAll('[role="slider"]')).slice(0, 10).map(pickerNodeDiagnostics)
    }));
}

function pickerNodeDiagnostics(node) {
  const ancestors = pickerAncestorDiagnostics(node);
  const style = node?.ownerDocument?.defaultView?.getComputedStyle?.(node);
  let checkVisibility = null;
  try {
    checkVisibility = typeof node?.checkVisibility === "function"
      ? node.checkVisibility({ checkOpacity: true, checkVisibilityCSS: true, contentVisibilityAuto: true })
      : null;
  } catch {
    checkVisibility = "threw";
  }
  return {
    tag: node?.tagName?.toLowerCase?.() ?? "element",
    role: node?.getAttribute?.("role") ?? null,
    data_state: node?.getAttribute?.("data-state") ?? null,
    aria_hidden: node?.getAttribute?.("aria-hidden") ?? null,
    inert: node?.getAttribute?.("inert") != null,
    opacity: style?.opacity ?? null,
    pointer_events: style?.pointerEvents ?? null,
    content_visibility: style?.contentVisibility ?? null,
    check_visibility: checkVisibility,
    inner_text_chars: normalizeText(node?.innerText ?? "").length,
    text_content_chars: normalizeText(node?.textContent ?? "").length,
    text: textOf(node).slice(0, 240),
    ancestor_chain: ancestors,
    first_non_rendered_ancestor: ancestors.find((ancestor) => ancestor.non_rendered) ?? null
  };
}

function pickerAncestorDiagnostics(node) {
  const ancestors = [];
  let current = node?.parentElement;
  while (current) {
    const style = current.ownerDocument?.defaultView?.getComputedStyle?.(current);
    const display = style?.display ?? null;
    const visibility = style?.visibility ?? null;
    const contentVisibility = style?.contentVisibility ?? null;
    ancestors.push({
      tag: current.tagName?.toLowerCase?.() ?? "element",
      id: String(current.getAttribute?.("id") ?? "").slice(0, 120),
      class: String(current.getAttribute?.("class") ?? "").slice(0, 160),
      hidden: Boolean(current.hidden),
      aria_hidden: current.getAttribute?.("aria-hidden") ?? null,
      inert: current.getAttribute?.("inert") != null,
      display,
      visibility,
      content_visibility: contentVisibility,
      non_rendered: display === "none" || visibility === "hidden" || contentVisibility === "hidden"
    });
    if (current === current.ownerDocument?.body) break;
    current = current.parentElement;
  }
  return ancestors;
}
function bodyTextOf(node) {
  return normalizeText(node?.textContent ?? "");
}

function editableText(node) {
  if (!node) {
    return "";
  }
  if ("value" in node) {
    return normalizeText(node.value);
  }
  return textOf(node);
}

function sendReadinessDiagnostics(root) {
  const composer = findComposer(root);
  // yz-mrn: the 2026-12-23 attachment tile lives under
  // [data-composer-attachments]; neither [class*="file-tile"] nor
  // [data-testid*="attachment"] matched it, so attachment_tiles was always
  // empty in the disabled-Send diagnostics.
  const attachmentTiles = Array.from(root.querySelectorAll('[class*="file-tile"], [data-testid*="attachment"], [data-composer-attachments]'))
    .filter((node) => isVisible(node, { allowDisabled: true }))
    .slice(0, 3)
    .map((node) => ({
      text: textOf(node).slice(0, 120),
      ariaLabel: String(node.getAttribute?.("aria-label") ?? "").slice(0, 120),
      testId: String(node.getAttribute?.("data-testid") ?? "").slice(0, 80),
      busy: node.getAttribute?.("aria-busy") === "true"
        || /uploading|processing|attaching|scanning/i.test(textOf(node))
    }));
  const alerts = Array.from(root.querySelectorAll('[role="alert"], [aria-live], [data-testid*="error"]'))
    .filter((node) => isVisible(node, { allowDisabled: true }))
    .map((node) => textOf(node).slice(0, 160))
    .filter(Boolean)
    .slice(0, 3);
  return JSON.stringify({
    composer: composer ? describeElement(composer) : null,
    composer_text_chars: textOf(composer).length || String(composer?.value ?? "").length,
    attachment_tiles: attachmentTiles,
    alerts
  }).slice(0, 800);
}

function describeElement(node) {
  const attrs = ["data-testid", "aria-label", "title", "type", "aria-disabled", "disabled"]
    .map((name) => {
      const value = node.getAttribute?.(name);
      return value == null ? null : `${name}=${JSON.stringify(value)}`;
    })
    .filter(Boolean)
    .join(" ");
  return `${node.tagName?.toLowerCase?.() ?? "element"}${attrs ? ` ${attrs}` : ""}`;
}

function conversationIdFromPathname(pathname) {
  const match = String(pathname ?? "").match(/^\/c\/([^/?#]+)$/);
  if (!match) {
    return null;
  }
  try {
    return decodeURIComponent(match[1]);
  } catch {
    return null;
  }
}

function chatgptCommandError(code, message, detail = {}) {
  const error = new Error(message);
  error.code = code;
  if (detail.phase) {
    error.phase = detail.phase;
  }
  if (typeof detail.side_effect_started === "boolean") {
    error.side_effect_started = detail.side_effect_started;
  }
  for (const [key, value] of Object.entries(detail)) {
    if (!(key in error) && value !== undefined) {
      error[key] = value;
    }
  }
  return error;
}

// Build a terminal manual-handoff command error from a late modal detected
// at a phase failure. The phase/side_effect_started come from the failing
// phase so the worker's terminal detail reflects where the modal was
// observed. The code/state follow whatever classifyManualHandoff matched
// (rate_limited, login_required, or challenge_required) — all three are
// terminal manual handoffs and must surface instead of a generic not-found.
function rateLimitedCommandError(root, { phase, side_effect_started } = {}) {
  const handoff = rateLimitedHandoff(root);
  if (!handoff) {
    return null;
  }
  return chatgptCommandError(handoff.state, handoff.message, {
    phase,
    side_effect_started,
    state: handoff.state
  });
}

function currentLocationForError(win) {
  return String(win.location?.href ?? win.location?.pathname ?? "(unknown)") || "(unknown)";
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function isVisible(element, options = {}) {
  if (!element) {
    return false;
  }
  if (!options.allowDisabled && !isEnabled(element)) {
    return false;
  }
  const usesHiddenAffordanceException = options.allowTransparent || options.allowPointerEventsNone || options.allowNoLayout;
  if (!usesHiddenAffordanceException && typeof element.checkVisibility === "function") {
    try {
      if (!element.checkVisibility({
        checkOpacity: true,
        checkVisibilityCSS: true,
        contentVisibilityAuto: true
      })) {
        return false;
      }
    } catch {
      if (!element.checkVisibility()) {
        return false;
      }
    }
  }
  let current = element;
  while (current) {
    if (current.hidden
      || current.getAttribute?.("hidden") != null
      || current.getAttribute?.("aria-hidden") === "true"
      || current.getAttribute?.("inert") != null) {
      return false;
    }
    const style = current.ownerDocument?.defaultView?.getComputedStyle?.(current);
    if (style && (
      style.visibility === "hidden"
      || style.display === "none"
      || style.contentVisibility === "hidden"
      || (!options.allowTransparent && style.opacity === "0")
    )) {
      return false;
    }
    current = current.parentElement;
  }
  const elementStyle = element.ownerDocument?.defaultView?.getComputedStyle?.(element);
  if (!options.allowPointerEventsNone && elementStyle?.pointerEvents === "none") {
    return false;
  }
  if (!options.allowNoLayout && typeof element.getClientRects === "function" && element.getClientRects().length === 0) {
    return false;
  }
  return true;
}

function isEnabled(element) {
  return !element.disabled
    && element.getAttribute?.("disabled") == null
    && element.getAttribute?.("aria-disabled") !== "true";
}
