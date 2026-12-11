import * as dom from "../gemini-dom.js";
export * from "../gemini-dom.js";

const GEMINI_MODEL = "neon-high";
const GEMINI_ORIGIN = "https://gemini.google.com";
// Gemini conversation ids are 16 lowercase hex chars (the last path segment of
// /app/<id>). Sanitized fixtures replace them with placeholders; the live
// driver only ever sees the real 16-hex form.
const CONVERSATION_ID = /^[0-9a-f]{16}$/i;

function conversationIdFromUrl(value) {
  try {
    const pathname = new URL(String(value ?? ""), GEMINI_ORIGIN).pathname;
    const match = pathname.match(/^\/app\/([^/?#]+)$/);
    const id = match ? decodeURIComponent(match[1]) : null;
    return id && CONVERSATION_ID.test(id) ? id : null;
  } catch {
    return null;
  }
}

function conversationUrl(conversationId) {
  return conversationId ? `${GEMINI_ORIGIN}/app/${encodeURIComponent(conversationId)}` : null;
}

function normalizeConversationId(value) {
  if (value == null) return { ok: true, id: null };
  if (typeof value !== "string") {
    return { ok: false, message: "invalid `conversation_id`: expected a Gemini conversation id (16 hex)" };
  }
  const id = conversationIdFromUrl(value.trim()) ?? value.trim();
  return CONVERSATION_ID.test(id)
    ? { ok: true, id }
    : { ok: false, message: "invalid `conversation_id`: expected a Gemini conversation id (16 hex)" };
}

function isAcceptableModelSelection(selection) {
  return selection?.status === "selected"
    && selection?.model_proof_kind === null
    && selection?.requested_model === GEMINI_MODEL
    && selection?.model_used === "Neon High"
    && selection?.neonVerified === true
    && selection?.highVerified === true
    && selection?.menuClosed === true;
}

function normalizedResponseText(value) {
  return String(value ?? "")
    .replace(/\r\n/g, "\n")
    .replace(/[ \t]+\n/g, "\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

// A response is final only when the pure reader proves it: no Stop control,
// markdown aria-busy="false", footer complete, message-actions present, not
// pending, and not a whole-answer error sentence. Error turns that stay busy /
// pending never complete (bounded wait -> typed failure); a structurally-final
// error turn is rejected by the error_answer flag in the driver extraction.
function hasFinalAssistantAffordance(extraction) {
  return Boolean(
    extraction?.final === true
    && !extraction?.is_generating
    && extraction?.method === "response_dom"
    && normalizedResponseText(extraction?.text)
  );
}

function selectFinalAffordanceCandidate(candidate, extraction) {
  if (!extraction) return { candidate, resetTimer: false };
  const candidateText = normalizedResponseText(candidate?.text);
  const nextText = normalizedResponseText(extraction?.text);
  if (!candidate) return { candidate: extraction, resetTimer: true };
  if (extraction.response_identity === candidate.response_identity
      && nextText === candidateText) {
    return { candidate: extraction, resetTimer: false };
  }
  return { candidate: extraction, resetTimer: true };
}

function completedExtraction(extraction, completionReason, stableForMs) {
  return {
    ...extraction,
    completion_reason: completionReason,
    stable_for_ms: stableForMs,
    response_turn_count: Number(extraction.response_count ?? 0)
  };
}

export const geminiSiteAdapter = Object.freeze({
  recipe: "gemini",
  displayName: "Gemini",
  homeUrl: `${GEMINI_ORIGIN}/app`,
  tabQueryPattern: `${GEMINI_ORIGIN}/*`,
  defaultModel: GEMINI_MODEL,
  inspectScope: "--gemini",
  dom,
  jobUrl: dom.geminiJobUrl,
  conversationJobUrl: dom.geminiConversationJobUrl,
  conversationUrl,
  conversationIdFromUrl,
  isConversationUrl: (url) => Boolean(conversationIdFromUrl(url)),
  normalizeConversationId,
  isAllowedTabUrl: (url) => String(url ?? "").startsWith(`${GEMINI_ORIGIN}/`),
  isAcceptableModelSelection,
  tabActivation: Object.freeze({
    activateOnCreate: false,
    restorePreviousAfter: null
  }),
  auth: Object.freeze({
    noTabStatus: "no_gemini_tab",
    selection(candidate) {
      if (candidate.tab.active && !candidate.yoetzOwned) return "active_non_yoetz_gemini_tab";
      if (!candidate.yoetzOwned) return "non_yoetz_gemini_tab";
      if (candidate.tab.active) return "active_yoetz_job_tab";
      return "yoetz_job_tab";
    }
  }),
  completion: Object.freeze({
    supportsBackendApiFallback: false,
    renderRefreshMode: "none",
    finalAffordanceRequiresStableIdle: true,
    emptyResponseWarning: "empty Gemini response extracted",
    extractionWarnings: () => [],
    // Error rules (a) and (b): a stuck error turn (no Stop, not final for
    // ERROR_TURN_WAIT_MS) or a structurally-final answer that exactly equals a
    // captured Gemini error sentence fails the job typed instead of completing.
    terminalExtractionFailure(extraction) {
      if (extraction?.error_turn) {
        return {
          code: "assistant_error_turn",
          message: "Gemini stopped responding mid-turn (no Stop control and the turn never completed). Do not rerun automatically; inspect the owned tab first."
        };
      }
      if (extraction?.error_answer) {
        return {
          code: "assistant_error_turn",
          message: `Gemini returned an error message instead of an answer: ${String(extraction?.text ?? "").slice(0, 200)}`
        };
      }
      return null;
    },
    isFreshBackendApiExtraction: () => false,
    hasFinalAssistantAffordance,
    hasStableIdleUnscopedCopyAffordance: () => false,
    isRenderFreezeRefreshCandidate: () => false,
    canRefreshFrozenRender: () => false,
    sameRenderRefreshCandidate: () => false,
    selectFinalAffordanceCandidate,
    finalAffordanceExtractionFailureMessage(_job, extraction, stableForMs, inspectCommand) {
      return `Gemini rendered a final response but Yoetz could not extract response text (method=${extraction?.method ?? "none"}, response_count=${extraction?.response_count ?? 0}, final=${extraction?.final ?? false}, stable_for_ms=${stableForMs}). Inspect the owned tab with \`${inspectCommand}\` before rerunning.`;
    },
    completedExtraction,
    isBackendApiFallbackError: () => false
  })
});

export { geminiSiteAdapter as siteAdapter };
