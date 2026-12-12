// Gemini web (gemini.google.com) DOM driver, adapted from claude-dom.js.
// Selector facts are pinned to the sanitized fixtures under
// tests/fixtures/gemini-{picker,conversation,attachment}/ captured 2026-12-11
// (yz-f5i). Selector preference: custom elements + data-test-id, then
// data-mat-icon-name, then aria-label; never _ngcontent/_nghost/jslog/data-ved.
//
// Reader functions (readPickerState, readResponseFinality, extractResponseText)
// are pure and jsdom-safe: no location, no gestures, no Node/globalThis reads.
// Driver functions own location/gestures and re-read after every mutation. A
// click is never proof; each mutation is followed by a structural re-read.
// No document-wide text scans: handoff classification uses title + URL only
// when the composer is present, and a bounded excerpt otherwise.

export const YOETZ_WINDOW_PREFIX = "yoetz-gemini-native:";
export const OWNERSHIP_ATTR = "data-yoetz-gemini-native-job";

const GEMINI_ORIGIN = "https://gemini.google.com";

// --- Picker -----------------------------------------------------------------
const PICKER_TRIGGER_SELECTOR = "button[data-test-id='bard-mode-menu-button']";
// Model rows carry data-mode-id; thinking-level rows (Low/Medium/High) do not.
const MODEL_ROW_SELECTOR = "gem-menu-item[role='menuitemradio'][data-mode-id]";
// The mode-menu item that opens the thinking submenu (aria-haspopup="true").
const THINKING_TRIGGER_SELECTOR = "gem-menu-item[role='menuitem'][aria-haspopup='true']";
// The model the design pins: sublabel exactly "4 Neon" + thinking High.
const TARGET_MODEL_SUBLABEL = "4 neon";
const TARGET_THINKING = "high";
const THINKING_ROW_COUNT = 3;

// --- Composer / send --------------------------------------------------------
const COMPOSER_SELECTOR = "rich-textarea div.ql-editor[contenteditable='true'][role='textbox']";
const SEND_CONTAINER_SELECTOR = "[data-test-id='send-button-container']";
const SEND_BUTTON_SELECTOR = `${SEND_CONTAINER_SELECTOR} button[aria-label='Send message']`;
const STOP_BUTTON_SELECTOR = "button[aria-label='Stop response']";

// --- Upload -----------------------------------------------------------------
// Only the file input under the advanced uploader button. No [accept] fallback:
// the page holds several file inputs (including an image input) and a fallback
// would attach to the wrong one.
const FILE_INPUT_SELECTOR = "[data-test-id='uploader-images-files-button-advanced'] input[type='file']";
const ATTACHMENT_CHIP_SELECTOR = "uploader-file-preview";
const ATTACHMENT_SPINNER_SELECTOR = "mat-spinner";
const UPLOADED_FILE_IN_TURN_SELECTOR = "[data-test-id='uploaded-file']";

// --- Response / finality ----------------------------------------------------
const USER_QUERY_SELECTOR = "user-query";
const MODEL_RESPONSE_SELECTOR = "model-response";
const MESSAGE_CONTENT_SELECTOR = "message-content .markdown";
const RESPONSE_FOOTER_SELECTOR = ".response-footer";
const MESSAGE_ACTIONS_SELECTOR = "message-actions";

// Bounded wait before a no-Stop, not-final turn is declared an error turn.
// Measured on s7: a stuck error turn keeps aria-busy="true" and never reaches
// finality, so without this bound the run would wait the whole recipe timeout.
const ERROR_TURN_WAIT_MS = 45000;
// Bounded wait after the user turn appears for its per-file uploaded-file
// chips. g2-generating shows the uploaded-file node arrives with the user turn
// (composer chips already gone), so this only covers render lag.
const UPLOADED_CHIP_WAIT_MS = 10000;

// Error rule (a): a no-Stop, not-final response turn is an error once that
// state has held for ERROR_TURN_WAIT_MS. The clock lives here, keyed by the
// latest model-response element; it clears whenever Stop is present or the turn
// is final. A content-script reload restarts the clock (acceptable).
const errorTurnClock = new WeakMap();
// Whole-answer equality error sentences (claude's one allowed text match:
// structure cannot tell a structurally-final error turn from a good answer —
// see fixture s8-three-failed-turns turn 0). Matched on the WHOLE trimmed
// extracted answer of the latest model-response only, never a contains match.
const ERROR_ANSWER_SENTENCES = new Set([
  "I encountered an error doing what you asked. Could you try again?",
  "I'm having a hard time fulfilling your request. Can I help you with something else instead?"
]);

const MODEL_MENU_SETTLE_MS = 300;
const SUBMENU_HOVER_MS = 500;
const CONTENT_SCRIPT_INSTANCE_ID = globalThis.crypto?.randomUUID?.()
  ?? `${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}`;
const responseIdentityCache = new WeakMap();
let nextResponseIdentity = 0;

// ============================================================================
// Ownership
// ============================================================================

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

export function geminiJobUrl(runId) {
  const url = new URL("/app", GEMINI_ORIGIN);
  url.searchParams.set("_yoetz", runId);
  return url.toString();
}

export function geminiConversationJobUrl(conversationId, runId) {
  const url = new URL(`/app/${encodeURIComponent(conversationId)}`, GEMINI_ORIGIN);
  url.searchParams.set("_yoetz", runId);
  return url.toString();
}

export function markOwnership(root, job) {
  const target = root.documentElement;
  target?.setAttribute(OWNERSHIP_ATTR, `${job.run_id}:${job.job_id}`);
  if (job.workspace_id) {
    target?.setAttribute("data-yoetz-workspace-id", job.workspace_id);
  }
  if (job.ownership_nonce) {
    target?.setAttribute("data-yoetz-ownership-nonce", job.ownership_nonce);
  }
}

export function assertOwnedPage(win, job) {
  const parsed = parseOwnedWindowName(win.name);
  if (parsed?.run_id !== job.run_id
      || parsed?.job_id !== job.job_id
      || (job.workspace_id != null && parsed?.workspace_id !== job.workspace_id)
      || (job.ownership_nonce != null && parsed?.ownership_nonce !== job.ownership_nonce)) {
    throw new Error(`tab ownership marker mismatch for job ${job.job_id}`);
  }
}

// ============================================================================
// Manual handoff (login / challenge / rate-limit)
// ============================================================================
// No document-wide text scan (yz-2fz): the sidebar holds the user's chat titles
// and the page holds answers, so body text would false-positive on a chat named
// e.g. "rate limit design". classifyManualHandoff therefore matches on title +
// URL only; callers pass an empty text when the composer is present.

export function classifyManualHandoff({ url = "", title = "", text = "" } = {}) {
  const haystack = normalizeText(`${title} ${text} ${url}`).toLowerCase();
  if (/unusual traffic|not a robot|recaptcha|\/sorry\/|checking your browser|verify you are human/.test(haystack)) {
    return {
      state: "challenge_required",
      message: "Gemini / Google verification is required in this Chrome profile"
    };
  }
  if (/too many requests|rate limit|try again later/.test(haystack)) {
    return {
      state: "rate_limited",
      message: "Gemini rate-limited this profile; wait and rerun. Do not retry in a loop"
    };
  }
  if (/\bsign in\b|\blog in\b|accounts\.google\.com|\/signin|continue to gemini/.test(haystack)) {
    return {
      state: "login_required",
      message: "Google / Gemini sign-in is required in this Chrome profile"
    };
  }
  return null;
}

export function classifyWaitManualHandoff({ url = "", title = "" } = {}) {
  return classifyManualHandoff({ url, title, text: "" });
}

// When the composer is present the page is authenticated: return empty title/
// text so no page text is scanned. Without a composer, title + URL + a bounded
// excerpt (at most 500 chars), matching chatgpt-dom.js.
export function manualHandoffContext(root = document) {
  if (findComposer(root)) {
    return { authenticated: true, title: "", text: "" };
  }
  return {
    authenticated: false,
    title: String(root.title ?? ""),
    text: getPageText(root).slice(0, 500)
  };
}

export function classifyBlockingState() {
  // First PR: no Gemini-specific blocking banner is captured. Rate-limit and
  // sign-out pages are explicitly out of scope (design pt12); a missing
  // composer fails typed via ensureFreshChat / waitForReadyComposer.
  return null;
}

// ============================================================================
// Pure readers (jsdom-safe)
// ============================================================================

export function findComposer(root = document) {
  return root.querySelector(COMPOSER_SELECTOR);
}

export function findFileInput(root = document) {
  return root.querySelector(FILE_INPUT_SELECTOR);
}

export function findSendButton(root = document) {
  return root.querySelector(SEND_BUTTON_SELECTOR);
}

export function getPageText(root = document) {
  return normalizeText(root.body?.innerText ?? root.body?.textContent ?? "");
}

// The thinking submenu: the gem-menu reached from the mode-menu item with
// aria-haspopup="true". In the captures the three thinking rows also appear
// inline in the mode-menu; the canonical set is the submenu that holds ONLY
// thinking rows (no data-mode-id model rows). Returns null when absent.
function findThinkingSubmenu(root) {
  const menus = Array.from(root.querySelectorAll?.("gem-menu") ?? []);
  for (const menu of menus) {
    const hasModelRow = Boolean(menu.querySelector(MODEL_ROW_SELECTOR));
    if (hasModelRow) continue;
    const rows = Array.from(menu.querySelectorAll("gem-menu-item[role='menuitemradio']"));
    if (rows.length === THINKING_ROW_COUNT) return { menu, rows };
  }
  return null;
}

// Pure: read the mode picker state from a root. No gestures, no location.
export function readPickerState(root) {
  const modelRows = Array.from(root.querySelectorAll?.(MODEL_ROW_SELECTOR) ?? []);
  const describe = (el) => ({
    mode_id: el.getAttribute("data-mode-id") ?? null,
    title: normalizeText(el.querySelector?.(".label")?.textContent || el.textContent).slice(0, 120),
    sublabel: normalizeText(el.querySelector?.(".sublabel")?.textContent || ""),
    checked: el.getAttribute("aria-checked") === "true"
  });
  const checkedModel = modelRows.find((el) => el.getAttribute("aria-checked") === "true") ?? null;

  // Thinking rows come from the scoped submenu only. Shape check: exactly 3
  // rows, exactly one checked; any other shape fails closed (empty thinking).
  const submenu = findThinkingSubmenu(root);
  const thinkingRows = submenu ? submenu.rows : [];
  const checkedThinking = thinkingRows.filter((el) => el.getAttribute("aria-checked") === "true");
  const thinkingShapeValid = thinkingRows.length === THINKING_ROW_COUNT && checkedThinking.length === 1;

  return {
    models: modelRows.map(describe),
    thinking: thinkingRows.map(describe),
    thinking_shape_valid: thinkingShapeValid,
    checked_model: checkedModel ? describe(checkedModel) : null,
    checked_thinking: thinkingShapeValid ? describe(checkedThinking[0]) : null
  };
}

// Pure: is this model row the Neon thinking-capable family? Match the sublabel
// only, exact "4 Neon" after whitespace collapse; no title match, no includes.
export function isNeonModelRow(row) {
  if (!row) return false;
  const sublabel = normalizeText(row.querySelector?.(".sublabel")?.textContent || "").toLowerCase();
  return sublabel === TARGET_MODEL_SUBLABEL;
}

// Pure: response finality (four conditions + no Stop). A response is final only
// when: no Stop control, the markdown message-content is aria-busy="false", its
// response-footer carries the complete class, message-actions is present in the
// latest model-response, and no .pending. Error turns that stay busy/pending
// never complete (the bounded wait returns a typed failure); a structurally
// final error turn is caught separately by whole-answer equality.
export function readResponseFinality(root) {
  const responses = Array.from(root.querySelectorAll?.(MODEL_RESPONSE_SELECTOR) ?? []);
  const last = responses.at(-1) ?? null;
  const stopPresent = Boolean(root.querySelector?.(STOP_BUTTON_SELECTOR));
  const content = last?.querySelector?.(MESSAGE_CONTENT_SELECTOR) ?? null;
  const ariaBusy = content?.getAttribute?.("aria-busy") ?? null;
  const footer = last?.querySelector?.(RESPONSE_FOOTER_SELECTOR) ?? null;
  const footerComplete = footer ? footer.classList.contains("complete") : false;
  const actionsPresent = Boolean(last?.querySelector?.(MESSAGE_ACTIONS_SELECTOR));
  const pending = Boolean(last?.querySelector?.(".pending"));
  const final = !stopPresent
    && Boolean(last)
    && ariaBusy === "false"
    && footerComplete
    && actionsPresent
    && !pending;
  return {
    response_count: responses.length,
    has_response: Boolean(last),
    stop_present: stopPresent,
    aria_busy: ariaBusy,
    footer_complete: footerComplete,
    actions_present: actionsPresent,
    pending,
    final
  };
}

// Pure: extract the assistant answer as markdown. Code blocks become fenced
// blocks with the language from the header; lists/tables become markdown;
// inline code becomes backticks; strong/b becomes **…**. Removes sources and
// action buttons (the only removals the fixtures show inside message-content).
export function extractResponseText(root) {
  const responses = Array.from(root.querySelectorAll?.(MODEL_RESPONSE_SELECTOR) ?? []);
  const last = responses.at(-1) ?? null;
  const content = last?.querySelector?.(MESSAGE_CONTENT_SELECTOR) ?? null;
  if (!content) return "";
  const sanitized = content.cloneNode?.(true);
  if (!sanitized) return normalizeResponseText(content.innerText || content.textContent || "");
  // Drop only what the fixtures show inside message-content: source footnotes,
  // inline source carousels/chips and their containers, and all buttons
  // (code-block copy/download, follow-up Yes). Keep the follow-up prompt text.
  for (const sel of [
    "source-footnote",
    "sources-carousel-inline",
    "source-inline-chip",
    ".source-inline-chip-container",
    "message-actions",
    "button"
  ]) {
    for (const node of sanitized.querySelectorAll?.(sel) ?? []) node.remove();
  }
  return normalizeResponseText(nodesToMarkdown(sanitized));
}

function nodesToMarkdown(rootNode) {
  const out = [];
  const walk = (node) => {
    if (node.nodeType === 3) {
      out.push(node.textContent);
      return;
    }
    if (node.nodeType !== 1) return;
    const tag = node.tagName.toLowerCase();
    if (tag === "code-block") {
      const lang = normalizeText(node.querySelector?.(".code-block-decoration span")?.textContent).toLowerCase();
      const code = node.querySelector?.("pre > code")?.textContent ?? node.querySelector?.("code")?.textContent ?? "";
      out.push(`\n\n\`\`\`${lang || ""}\n${code.replace(/\n$/, "")}\n\`\`\`\n\n`);
      return;
    }
    if (tag === "pre" && node.closest("code-block")) return; // handled above
    if (tag === "br") {
      out.push("\n");
      return;
    }
    if (tag === "li") {
      // Ordered vs unordered from the parent list; join the item's own <p>.
      const ordered = node.parentElement?.tagName.toLowerCase() === "ol";
      const index = ordered
        ? Array.from(node.parentElement.children).filter((c) => c.tagName.toLowerCase() === "li").indexOf(node) + 1
        : 0;
      out.push(`\n${ordered ? `${index}. ` : "- "}`);
      for (const child of node.childNodes) {
        // A list item's own <p> is inline content: walk it without the block
        // trailing newline so consecutive items stay on adjacent lines.
        if (child.nodeType === 1 && child.tagName.toLowerCase() === "p") {
          for (const grand of child.childNodes) walk(grand);
        } else {
          walk(child);
        }
      }
      return;
    }
    if (tag === "table") {
      out.push("\n\n");
      const headRow = node.querySelector?.("thead tr");
      const bodyRows = Array.from(node.querySelectorAll?.("tbody tr") ?? []);
      if (headRow) {
        writeRow(headRow);
        const cols = headRow.querySelectorAll?.("th, td")?.length ?? 0;
        out.push(`| ${Array.from({ length: cols }, () => "---").join(" | ")} |\n`);
      }
      for (const row of bodyRows) writeRow(row);
      out.push("\n");
      return;
    }
    if (tag === "code" && !node.closest("code-block") && !node.closest("pre")) {
      out.push(`\`${node.textContent ?? ""}\``);
      return;
    }
    if (tag === "strong" || tag === "b") {
      out.push("**");
      for (const child of node.childNodes) walk(child);
      out.push("**");
      return;
    }
    if (["h1", "h2", "h3", "h4"].includes(tag)) {
      out.push(`\n${"#".repeat(Number(tag[1]))} `);
      for (const child of node.childNodes) walk(child);
      out.push("\n");
      return;
    }
    if (["p", "div", "ul", "ol", "section", "response-element", "follow-up"].includes(tag)) {
      // Block-level: a single leading newline keeps paragraphs/list items
      // joined to their text without splitting a bullet from its content.
      for (const child of node.childNodes) walk(child);
      if (tag === "p") out.push("\n");
      return;
    }
    for (const child of node.childNodes) walk(child);
  };
  const writeRow = (row) => {
    const cells = Array.from(row.querySelectorAll?.("th, td") ?? [])
      .map((c) => normalizeText(cellText(c)));
    out.push(`| ${cells.join(" | ")} |\n`);
  };
  // Cell text as inline markdown (inline code -> backticks), sources removed.
  const cellText = (cell) => {
    const parts = [];
    const w = (n) => {
      if (n.nodeType === 3) { parts.push(n.textContent); return; }
      if (n.nodeType !== 1) return;
      // Inline code inside a table cell renders as plain text (no backticks).
      for (const c of n.childNodes) w(c);
    };
    for (const c of cell.childNodes) w(c);
    return parts.join("");
  };
  for (const child of rootNode.childNodes) walk(child);
  return out.join("");
}

// ============================================================================
// Fresh chat / conversation loaded
// ============================================================================

function conversationIdFromLocation() {
  const match = String(globalThis.location?.pathname ?? "").match(/^\/app\/([^/?#]+)$/);
  return match ? decodeURIComponent(match[1]) : null;
}

export async function ensureFreshChat(root = document, job = {}, options = {}) {
  await waitForReadyComposer(root, options.timeoutMs ?? 20000);
  const pathname = globalThis.location?.pathname ?? "";
  if (/^\/app\//.test(pathname)) {
    throw commandError(
      "fresh_chat_lost",
      `Gemini fresh job ${job.job_id ?? "(unknown)"} opened an existing conversation`,
      { phase: "upload", side_effect_started: false }
    );
  }
  // A fresh chat must hold no user turns yet.
  if (userTurnCount(root) !== 0) {
    throw commandError(
      "fresh_chat_lost",
      `Gemini fresh job ${job.job_id ?? "(unknown)"} shows ${userTurnCount(root)} existing user turn(s)`,
      { phase: "upload", side_effect_started: false }
    );
  }
  return { status: "fresh", pathname };
}

export async function ensureConversationLoaded(root = document, conversationId, options = {}) {
  const timeoutMs = options.timeoutMs ?? 120000;
  const deadline = Date.now() + timeoutMs;
  while (Date.now() <= deadline) {
    const currentId = conversationIdFromLocation();
    if (currentId && currentId !== conversationId) {
      throw commandError(
        "conversation_changed",
        `Gemini conversation changed from ${conversationId} to ${currentId}`,
        {
          phase: "upload",
          side_effect_started: false,
          requested_conversation_id: conversationId,
          current_conversation_id: currentId,
          current_url: globalThis.location?.href ?? ""
        }
      );
    }
    if (currentId === conversationId && findComposer(root)) {
      return { status: "loaded", conversation_id: conversationId, pathname: globalThis.location?.pathname ?? "" };
    }
    const handoff = classifyManualHandoff(manualHandoffContext(root));
    if (handoff) {
      throw commandError(handoff.state, handoff.message, {
        phase: "upload",
        side_effect_started: false,
        requested_conversation_id: conversationId,
        current_url: globalThis.location?.href ?? ""
      });
    }
    await sleep(options.intervalMs ?? 200);
  }
  throw commandError(
    "conversation_not_loaded",
    `Gemini conversation ${conversationId} did not load before timeout`,
    {
      phase: "upload",
      side_effect_started: false,
      requested_conversation_id: conversationId,
      current_conversation_id: conversationIdFromLocation(),
      current_url: globalThis.location?.href ?? ""
    }
  );
}

// ============================================================================
// Model selection (Neon + High thinking)
// ============================================================================

export async function configureModelState(root, job = {}) {
  const timeoutMs = Number(job.model_selection_timeout_ms) || 10000;
  const trigger = await waitForGeminiState(
    root,
    () => root.querySelector(PICKER_TRIGGER_SELECTOR),
    20000,
    { phase: "model_selection", side_effect_started: false, send_committed: false },
    "mode picker trigger"
  );

  await openPickerMenu(root, trigger, timeoutMs);

  // Read before any gesture. If Neon and High are both already checked, do no
  // hover and no click: close and report selected.
  let state = readPickerState(root);
  const neonCheckedEl = root.querySelector(`${MODEL_ROW_SELECTOR}[aria-checked='true']`);
  const alreadySelected = isNeonModelRow(neonCheckedEl)
    && state.thinking_shape_valid
    && (state.checked_thinking?.title ?? "").toLowerCase().startsWith(TARGET_THINKING);
  if (alreadySelected) {
    // Read the diagnostics BEFORE closing the menu: the closed menu is removed
    // from the DOM, so reading after closePickerMenu would find no checked
    // Neon/High rows and the adapter would refuse an already-selected profile.
    const diagnostics = modelSelectionDiagnostics(root);
    const menuClosed = await closePickerMenu(root, trigger);
    await sleep(MODEL_MENU_SETTLE_MS);
    return {
      status: menuClosed ? "selected" : "mismatch",
      requested_model: "neon-high",
      model_used: "Neon High",
      menuClosed,
      model_proof_kind: null,
      ...(menuClosed ? {} : { warning: "Gemini mode picker remained open after Escape; refusing to send" }),
      ...diagnostics
    };
  }

  // Model first: click the Neon row, reopen, re-read; Neon must be checked.
  const neonRow = Array.from(root.querySelectorAll(MODEL_ROW_SELECTOR)).find(isNeonModelRow) ?? null;
  if (!neonRow) {
    return unavailableModelSelection(root, trigger, "Gemini Deeper analysis (4 Neon) mode is unavailable in this picker");
  }
  if (!isNeonModelRow(neonCheckedEl)) {
    await selectRadio(root, trigger, neonRow, timeoutMs, "Neon model radio checked");
    await openPickerMenu(root, trigger, timeoutMs);
    state = readPickerState(root);
    if (!isNeonModelRow(root.querySelector(`${MODEL_ROW_SELECTOR}[aria-checked='true']`))) {
      return unavailableModelSelection(root, trigger, "Gemini Neon model radio did not read checked after selection");
    }
  }

  // Thinking: open the submenu, click High, reopen, re-read; High must be
  // checked. The final state comes from the re-read, never from the click.
  const thinkingSelected = await selectThinkingLevel(root, trigger, timeoutMs);
  if (!thinkingSelected) {
    return unavailableModelSelection(root, trigger, "Gemini High thinking level is unavailable for the Neon mode");
  }

  await openPickerMenu(root, trigger, timeoutMs);
  const diagnostics = modelSelectionDiagnostics(root);
  const menuClosed = await closePickerMenu(root, trigger);
  await sleep(MODEL_MENU_SETTLE_MS);
  const verified = diagnostics.neonVerified && diagnostics.highVerified;
  return {
    status: verified && menuClosed ? "selected" : "mismatch",
    requested_model: "neon-high",
    model_used: verified ? "Neon High" : diagnostics.modelChip || null,
    menuClosed,
    model_proof_kind: null,
    ...(menuClosed ? {} : { warning: "Gemini mode picker remained open after Escape; refusing to send" }),
    ...diagnostics
  };
}

async function selectThinkingLevel(root, trigger, timeoutMs) {
  // Open the thinking submenu via its trigger row (aria-haspopup, label
  // "Thinking level"). The checked level is readable without opening (the rows
  // are in the DOM), but a click needs the submenu open.
  const thinkingTrigger = await waitForGeminiOptional(root, () =>
    root.querySelector(THINKING_TRIGGER_SELECTOR) ?? null,
    Math.min(timeoutMs, 4000));
  if (!thinkingTrigger) {
    // No thinking submenu => Neon exposes no thinking control here.
    return false;
  }
  // Already High? Re-read the scoped submenu.
  if (currentHighChecked(root)) return true;
  // Open the submenu (hover then click fallback).
  dispatchHover(thinkingTrigger);
  let highRow = await waitForGeminiOptional(root, () => findThinkingRow(root, TARGET_THINKING), SUBMENU_HOVER_MS);
  if (!highRow) {
    await sleep(MODEL_MENU_SETTLE_MS);
    if (!findThinkingRow(root, TARGET_THINKING) && thinkingTrigger.getAttribute("aria-expanded") !== "true") {
      thinkingTrigger.click();
    }
    highRow = await waitForGeminiOptional(root, () => findThinkingRow(root, TARGET_THINKING), timeoutMs);
  }
  if (!highRow) return false;
  // selectRadio clicks, waits for the radio to read checked (or to be unmounted
  // by the re-render, which is the post-click proof), then closes the menu.
  // Reopen so the caller's final verification re-read sees the checked state.
  await selectRadio(root, trigger, highRow, timeoutMs, "High thinking radio checked");
  await openPickerMenu(root, trigger, timeoutMs);
  return currentHighChecked(root);
}

function currentHighChecked(root) {
  const state = readPickerState(root);
  return state.thinking_shape_valid
    && (state.checked_thinking?.title ?? "").toLowerCase().startsWith(TARGET_THINKING);
}

function findThinkingRow(root, label) {
  const submenu = findThinkingSubmenu(root);
  if (!submenu) return null;
  return submenu.rows.find((el) => textStartsWith(el, label)
      && el.getAttribute("aria-disabled") !== "true"
      && el.getAttribute("data-disabled") === null) ?? null;
}

export async function resetModelSelectionState(root) {
  const trigger = root.querySelector(PICKER_TRIGGER_SELECTOR);
  if (!trigger) {
    return { reset: true, picker_was_open: false };
  }
  const pickerWasOpen = pickerMountedOpen(root, trigger);
  if (pickerWasOpen && !await closePickerMenu(root, trigger)) {
    throw commandError(
      "model_picker_close_failed",
      "Gemini mode picker remained open while resetting a restored model selection",
      { phase: "model_selection", side_effect_started: false }
    );
  }
  return { reset: true, picker_was_open: pickerWasOpen };
}

export function modelSelectionDiagnostics(root = document) {
  const trigger = root.querySelector(PICKER_TRIGGER_SELECTOR);
  const modelChip = normalizeText(trigger?.innerText || trigger?.textContent);
  const state = readPickerState(root);
  const checkedModelEl = root.querySelector(`${MODEL_ROW_SELECTOR}[aria-checked='true']`);
  const neonVerified = isNeonModelRow(checkedModelEl);
  const highVerified = state.thinking_shape_valid
    && (state.checked_thinking?.title ?? "").toLowerCase().startsWith(TARGET_THINKING);
  return {
    neonVerified,
    highVerified,
    modelChip,
    checked_model: state.checked_model,
    checked_thinking: state.checked_thinking,
    thinking_shape_valid: state.thinking_shape_valid,
    options: [...state.models.map((m) => m.title), ...state.thinking.map((t) => t.title)].slice(0, 50)
  };
}

async function unavailableModelSelection(root, trigger, warning) {
  const diagnostics = modelSelectionDiagnostics(root);
  const menuClosed = await closePickerMenu(root, trigger);
  return {
    status: "unavailable",
    requested_model: "neon-high",
    model_used: diagnostics.modelChip || null,
    warning: `${warning}${menuClosed ? "" : "; mode picker remained open"}`,
    menuClosed,
    ...diagnostics
  };
}

async function openPickerMenu(root, trigger, timeoutMs) {
  if (pickerMountedOpen(root, trigger)) {
    await sleep(MODEL_MENU_SETTLE_MS);
    if (pickerMountedOpen(root, trigger)) return;
  }
  const attemptTimeoutMs = Math.max(100, Math.min(timeoutMs, 1000));
  for (let attempt = 0; attempt < 2; attempt += 1) {
    if (attempt > 0) {
      await sleep(MODEL_MENU_SETTLE_MS);
      if (pickerMountedOpen(root, trigger)) {
        await sleep(MODEL_MENU_SETTLE_MS);
        if (pickerMountedOpen(root, trigger)) return;
      }
    }
    trigger.click();
    const opened = await waitForGeminiOptional(root, () => pickerMountedOpen(root, trigger) ? true : null, attemptTimeoutMs);
    if (opened) {
      await sleep(MODEL_MENU_SETTLE_MS);
      if (pickerMountedOpen(root, trigger)) return;
    }
  }
  throw commandError(
    "model_picker_shape_unsupported",
    `Gemini mode picker did not open within ${timeoutMs}ms`,
    { phase: "model_selection", side_effect_started: false }
  );
}

function pickerMountedOpen(root, trigger) {
  if (trigger?.getAttribute?.("aria-expanded") === "true") return true;
  return Array.from(root.querySelectorAll?.(MODEL_ROW_SELECTOR) ?? []).length > 0;
}

async function selectRadio(root, trigger, radio, timeoutMs, target) {
  radio.click();
  await waitForGeminiState(
    root,
    () => radio.getAttribute("aria-checked") === "true" || radio.isConnected === false,
    timeoutMs,
    { phase: "model_selection", side_effect_started: false, send_committed: false },
    target
  );
  await closePickerMenu(root, trigger);
  await sleep(MODEL_MENU_SETTLE_MS);
}

async function closePickerMenu(root, trigger) {
  if (trigger.getAttribute("aria-expanded") !== "true") return true;
  const target = root.activeElement ?? trigger;
  const EventType = root.defaultView?.KeyboardEvent ?? globalThis.KeyboardEvent;
  if (typeof EventType !== "function") return false;
  target.dispatchEvent(new EventType("keydown", { key: "Escape", code: "Escape", bubbles: true, cancelable: true }));
  const escaped = await waitForGeminiOptional(root, () => trigger.getAttribute("aria-expanded") !== "true" ? true : null, 1000);
  if (escaped) return true;
  trigger.click();
  return Boolean(await waitForGeminiOptional(root, () => trigger.getAttribute("aria-expanded") !== "true" ? true : null, 2000));
}

// ============================================================================
// Prompt insert / send
// ============================================================================

export async function insertPrompt(root, prompt, options = {}) {
  const composer = await waitForGeminiState(
    root,
    () => findComposer(root),
    options.timeoutMs ?? 20000,
    { phase: "send", side_effect_started: true, send_committed: false },
    "composer"
  );
  composer.focus();
  const text = String(prompt ?? "");
  if (composer.isContentEditable || composer.getAttribute("contenteditable") === "true") {
    if (typeof root.execCommand !== "function") {
      throw new Error("Gemini Quill composer does not expose document.execCommand");
    }
    const selection = root.getSelection?.();
    const range = root.createRange?.();
    if (selection && range) {
      range.selectNodeContents(composer);
      selection.removeAllRanges();
      selection.addRange(range);
    }
    root.execCommand("insertText", false, text);
    // execCommand returning true is not proof: re-read the composer and require
    // its text to equal the prompt. Quill holds each line in its own <p>, so
    // textContent joins blocks with no separator ("a\nb" -> "ab") while the
    // prompt keeps its newline. Compare with ALL whitespace removed on both
    // sides so a multi-line prompt is not refused as prompt_insert_unverified.
    if (composer.textContent.replace(/\s+/g, "") !== text.replace(/\s+/g, "")) {
      throw commandError(
        "prompt_insert_unverified",
        "Gemini composer text did not match the prompt after insertText",
        { phase: "send", side_effect_started: true, send_committed: false }
      );
    }
  } else if ("value" in composer) {
    composer.value = text;
    composer.dispatchEvent(eventFor(root, "input"));
  } else {
    throw new Error("Gemini composer is neither contenteditable nor a value control");
  }
  composer.dispatchEvent(eventFor(root, "change"));
  return true;
}

export async function clickSend(root, options = {}) {
  const send = await waitForGeminiState(root, () => {
    const candidate = findSendButton(root);
    return candidate && !candidate.disabled && candidate.getAttribute("aria-disabled") !== "true"
      ? candidate
      : null;
  }, options.timeoutMs ?? 120000, {
    phase: "send",
    side_effect_started: true,
    send_committed: false
  }, "send button");
  send.click();
  return true;
}

export function sendAcceptanceBaseline(root = document) {
  return {
    user_count: userTurnCount(root),
    // Shared content-script reads `assistant_count` (Claude's field name);
    // Gemini's DOM concept is model-response turns. Expose both.
    assistant_count: responseRoots(root).length,
    response_count: responseRoots(root).length,
    // The number of uploader-file-preview chips in the composer at baseline
    // (the upload proof already passed, so this is the number of files sent).
    attachment_count: root.querySelectorAll(ATTACHMENT_CHIP_SELECTOR).length
  };
}

export async function waitForSendAccepted(root, baseline = {}, options = {}) {
  const timeoutMs = options.timeoutMs ?? 120000;
  const expectedUploads = Number(baseline.attachment_count ?? 0);
  const chipWaitMs = Number(options.uploadedChipWaitMs ?? UPLOADED_CHIP_WAIT_MS);
  let turnSeenAtMs = 0;
  return waitFor(() => {
    const userCount = userTurnCount(root);
    const responseCount = responseRoots(root).length;
    const generating = isResponseGenerating(root);
    const newUserTurn = userCount > Number(baseline.user_count ?? 0);
    const newTurn = newUserTurn
      || responseCount > Number(baseline.response_count ?? 0)
      || generating;
    if (!newTurn) return null;
    // Post-send upload proof (design pt5 / finding 13): when files were
    // uploaded, the NEW user-query must hold exactly that many
    // [data-test-id="uploaded-file"]. The chip arrives with the user turn
    // (g2-generating); allow a short bounded wait for render lag, then fail
    // typed with a committed send. On a follow-up the LAST user-query can
    // still be the OLD turn (generating alone, or a higher response count,
    // without a new user-query), so the proof requires a NEW user turn
    // (userCount > baseline.user_count); otherwise keep waiting on the bound.
    if (expectedUploads > 0) {
      const inTurn = newUserTurn ? uploadedFilesInLastUserTurn(root) : 0;
      if (newUserTurn && inTurn === expectedUploads) {
        return { accepted: true, user_count: userCount, assistant_count: responseCount, response_count: responseCount };
      }
      if (!turnSeenAtMs) turnSeenAtMs = Date.now();
      if (Date.now() - turnSeenAtMs >= chipWaitMs) {
        throw commandError(
          "send_upload_unproven",
          `Gemini new user turn shows ${inTurn} uploaded-file chip(s), expected ${expectedUploads}; send not proven`,
          { phase: "send", side_effect_started: true, send_committed: true }
        );
      }
      return null;
    }
    return { accepted: true, user_count: userCount, assistant_count: responseCount, response_count: responseCount };
  }, timeoutMs);
}

// ============================================================================
// Upload
// ============================================================================

export async function uploadFile(root, file, options = {}) {
  const timeoutMs = options.timeoutMs ?? 120000;
  const stallTimeoutMs = Math.max(timeoutMs, options.stallTimeoutMs ?? timeoutMs);
  const input = await waitFor(() => {
    const el = findFileInput(root);
    if (!el) {
      throw commandError(
        "file_input_not_found",
        "Gemini advanced uploader file input is absent; refusing an unproven upload",
        { phase: "upload", side_effect_started: false, send_committed: false }
      );
    }
    return el;
  }, Math.min(timeoutMs, 20000));
  // Baseline chip count BEFORE the upload so multi-file readiness is exact.
  const baselineChips = root.querySelectorAll(ATTACHMENT_CHIP_SELECTOR).length;
  const transfer = new DataTransfer();
  transfer.items.add(file);
  input.files = transfer.files;
  input.dispatchEvent(eventFor(root, "change"));
  // Upload proof (design pt5): chip count must be baseline+1 AND no chip holds a
  // spinner within a bounded wait. aria-disabled on Send is NOT an upload
  // signal. If the chip does not prove attached, fail typed BEFORE send.
  await waitForAttachmentReady(root, baselineChips + 1, stallTimeoutMs);
  return true;
}

function attachmentReady(root, expectedChips) {
  const chips = Array.from(root.querySelectorAll(ATTACHMENT_CHIP_SELECTOR));
  if (chips.length < expectedChips) return false;
  // No chip anywhere may still hold a spinner.
  return !chips.some((chip) => chip.querySelector(ATTACHMENT_SPINNER_SELECTOR));
}

async function waitForAttachmentReady(root, expectedChips, stallTimeoutMs) {
  const deadline = Date.now() + stallTimeoutMs;
  while (true) {
    if (attachmentReady(root, expectedChips)) return true;
    const now = Date.now();
    if (now >= deadline) {
      const chips = Array.from(root.querySelectorAll(ATTACHMENT_CHIP_SELECTOR));
      throw commandError(
        "attachment_stalled",
        `Gemini attachment did not prove attached within ${stallTimeoutMs}ms (chips: ${chips.length}/${expectedChips}, spinner present: ${chips.some((c) => c.querySelector(ATTACHMENT_SPINNER_SELECTOR))}); refusing to send an unproven upload`,
        { phase: "upload", side_effect_started: true, send_committed: false }
      );
    }
    await sleep(Math.min(100, Math.max(1, deadline - now)));
  }
}

// After send, count the file chips in the latest user turn.
export function uploadedFilesInLastUserTurn(root) {
  const users = Array.from(root.querySelectorAll?.(USER_QUERY_SELECTOR) ?? []);
  const last = users.at(-1);
  return last ? last.querySelectorAll(UPLOADED_FILE_IN_TURN_SELECTOR).length : 0;
}

// ============================================================================
// Generation state / finality / extraction (driver wrappers over pure readers)
// ============================================================================

export function isResponseGenerating(root = document) {
  if (root.querySelector(STOP_BUTTON_SELECTOR)) return true;
  const last = responseRoots(root).at(-1);
  const content = last?.querySelector?.(MESSAGE_CONTENT_SELECTOR);
  return content?.getAttribute?.("aria-busy") === "true";
}

// Error rule (b): a structurally-final turn whose WHOLE trimmed answer equals
// one of the two error sentences is an error turn, never status ok.
export function isErrorAnswer(text) {
  return ERROR_ANSWER_SENTENCES.has(String(text ?? "").trim());
}

export function extractResponse(root = document, options = {}) {
  const responses = responseRoots(root);
  const last = responses.at(-1) ?? null;
  const finality = readResponseFinality(root);
  const text = extractResponseText(root);
  const isGenerating = isResponseGenerating(root);
  const responseIdentity = last ? responseIdentityFor(last) : null;
  const errorAnswer = finality.final && isErrorAnswer(text);
  // Error rule (a): track how long the latest turn has been stuck (response
  // present, no Stop control, not final). Stop present or a final turn clears
  // the clock for that element.
  const nowMs = Number(options.nowMs ?? Date.now());
  const errorTurnWaitMs = Number(options.errorTurnWaitMs ?? ERROR_TURN_WAIT_MS);
  let errorTurn = false;
  if (last) {
    const stuck = !finality.stop_present && !finality.final;
    if (!stuck) {
      errorTurnClock.delete(last);
    } else {
      const since = errorTurnClock.get(last);
      if (since == null) {
        errorTurnClock.set(last, nowMs);
      } else if (nowMs - since >= errorTurnWaitMs) {
        errorTurn = true;
      }
    }
  }
  const diagnostics = {
    counts: {
      response_turns: responses.length,
      user_turns: userTurnCount(root),
      stop_controls: root.querySelectorAll(STOP_BUTTON_SELECTOR).length,
      uploaded_files_in_last_turn: uploadedFilesInLastUserTurn(root)
    },
    finality,
    error_answer: errorAnswer,
    error_turn: errorTurn
  };
  if (!last || !text) {
    return {
      method: "none",
      text: "",
      is_generating: isGenerating,
      response_count: responses.length,
      assistant_count: responses.length,
      response_identity: responseIdentity,
      turn_index: responses.length - 1,
      final: false,
      error_turn: errorTurn,
      diagnostics
    };
  }
  return {
    method: "response_dom",
    text,
    is_generating: isGenerating,
    response_count: responses.length,
    assistant_count: responses.length,
    response_identity: responseIdentity,
    turn_index: responses.length - 1,
    final: finality.final && !errorAnswer && !errorTurn,
    error_answer: errorAnswer,
    error_turn: errorTurn,
    diagnostics
  };
}

function findStopGenerating(root = document) {
  return root.querySelector(STOP_BUTTON_SELECTOR);
}

export function clickStopGenerating(root = document) {
  const stop = findStopGenerating(root);
  if (!stop) return false;
  stop.click();
  return true;
}

async function clickStopGeneratingAuthorized(root, beforeStopClick) {
  const stop = findStopGenerating(root);
  if (!stop) return false;
  await beforeStopClick();
  stop.click();
  return true;
}

export async function confirmGenerationStopped(root = document, options = {}) {
  const startedAt = Date.now();
  const stopped = typeof options.beforeStopClick === "function"
    ? await clickStopGeneratingAuthorized(root, options.beforeStopClick)
    : clickStopGenerating(root);
  const timeoutMs = options.timeoutMs ?? 5000;
  while (Date.now() - startedAt <= timeoutMs) {
    if (!isResponseGenerating(root)) {
      return { stopped, confirmed_idle: true, waited_ms: Date.now() - startedAt };
    }
    await sleep(100);
  }
  return { stopped, confirmed_idle: false, waited_ms: Date.now() - startedAt };
}

// ============================================================================
// Internal helpers
// ============================================================================

function responseRoots(root) {
  return Array.from(root.querySelectorAll(MODEL_RESPONSE_SELECTOR));
}

function userTurnCount(root) {
  return root.querySelectorAll(USER_QUERY_SELECTOR).length;
}

function responseIdentityFor(element) {
  const providerIdentity = [
    element.getAttribute?.("data-message-id"),
    element.getAttribute?.("data-turn-id"),
    element.getAttribute?.("id"),
    element.id
  ].find((value) => typeof value === "string" && value.trim());
  if (providerIdentity) {
    return `provider:${providerIdentity.trim()}`;
  }
  let identity = responseIdentityCache.get(element);
  if (!identity) {
    nextResponseIdentity += 1;
    identity = `dom:${CONTENT_SCRIPT_INSTANCE_ID}:${nextResponseIdentity}`;
    responseIdentityCache.set(element, identity);
  }
  return identity;
}

function textStartsWith(element, prefix) {
  return normalizeText(element.innerText || element.textContent).toLowerCase().startsWith(prefix);
}

function dispatchHover(element) {
  const view = element?.ownerDocument?.defaultView ?? globalThis.window ?? globalThis;
  const rect = element.getBoundingClientRect?.() ?? { left: 0, top: 0, width: 1, height: 1 };
  const clientX = Number(rect.left ?? 0) + Math.max(1, Number(rect.width ?? 1) / 2);
  const clientY = Number(rect.top ?? 0) + Math.max(1, Number(rect.height ?? 1) / 2);
  for (const type of ["pointerover", "pointerenter", "pointermove", "mouseover", "mouseenter", "mousemove"]) {
    const pointer = type.startsWith("pointer") && typeof view.PointerEvent !== "undefined";
    const EventType = (pointer ? view.PointerEvent : view.MouseEvent) ?? globalThis.MouseEvent;
    if (typeof EventType !== "function") continue;
    element.dispatchEvent(new EventType(type, {
      bubbles: true,
      cancelable: true,
      view,
      clientX,
      clientY,
      ...(pointer ? { pointerType: "mouse", pointerId: 1, isPrimary: true } : {})
    }));
  }
}

export function normalizeText(value) {
  return String(value ?? "").replace(/\s+/g, " ").trim();
}

function normalizeResponseText(value) {
  return String(value ?? "")
    .replace(/\r\n/g, "\n")
    .replace(/[ \t]+\n/g, "\n")
    .replace(/[ \t]{2,}/g, " ")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

async function waitForReadyComposer(root, timeoutMs) {
  try {
    return await waitForGeminiState(root, () => findComposer(root), timeoutMs, {
      phase: "upload",
      side_effect_started: false,
      send_committed: false
    }, "composer");
  } catch (error) {
    const handoff = classifyManualHandoff(manualHandoffContext(root));
    if (handoff) {
      throw commandError(handoff.state, handoff.message, {
        phase: "upload",
        side_effect_started: false
      });
    }
    throw error;
  }
}

async function waitFor(read, timeoutMs) {
  const deadline = Date.now() + timeoutMs;
  let value = read();
  while (!value && Date.now() <= deadline) {
    await sleep(100);
    value = read();
  }
  if (!value) {
    const error = new Error(`Gemini page did not reach the requested state within ${timeoutMs}ms`);
    error.isGeminiWaitTimeout = true;
    throw error;
  }
  return value;
}

async function waitForGeminiState(root, read, timeoutMs, detail, target) {
  try {
    return await waitFor(() => {
      // Use the composer's transcript-free handoff context: when a composer is
      // present the title is empty, so a conversation chat titled e.g. "Rate
      // limit design" is not misread as a rate-limit/sign-in wall (yz-2fz class).
      const handoff = classifyWaitManualHandoff({ url: globalThis.location?.href, title: manualHandoffContext(root).title });
      if (handoff) {
        throw commandError(handoff.state, handoff.message, detail);
      }
      return read();
    }, timeoutMs);
  } catch (error) {
    if (error?.isGeminiWaitTimeout && target) {
      error.message = `${error.message} (waiting for ${target})`;
    }
    throw error;
  }
}

async function waitForGeminiOptional(root, read, timeoutMs) {
  try {
    return await waitFor(read, timeoutMs);
  } catch {
    return null;
  }
}

function commandError(code, message, detail = {}) {
  const error = new Error(message);
  error.code = code;
  Object.assign(error, detail);
  return error;
}

// Construct a DOM Event from the document's own view so the event is a real
// Event in both the browser and jsdom (a bare `new Event` resolves to Node's
// global Event under jsdom, which dispatchEvent rejects).
function eventFor(root, type) {
  const EventCtor = root?.defaultView?.Event ?? globalThis.Event;
  return new EventCtor(type, { bubbles: true });
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export { ERROR_TURN_WAIT_MS };
