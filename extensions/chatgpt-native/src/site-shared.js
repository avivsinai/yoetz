// Code that does not depend on a site: the DOM drivers and the site adapters
// share it. A driver keeps its own function when its body differs.

// --- Ownership marker -------------------------------------------------------

function decodeMarkerField(value) {
  try {
    return decodeURIComponent(value);
  } catch {
    return null;
  }
}

// Each site passes its own prefix: a tab marked for one site must never parse
// as owned by another.
export function ownedWindowNames(windowPrefix) {
  function ownedWindowName(job) {
    const base = `${windowPrefix}${job.run_id}:${job.job_id}`;
    const workspaceId = String(job?.workspace_id ?? "");
    const ownershipNonce = String(job?.ownership_nonce ?? "");
    return workspaceId || ownershipNonce
      ? `${base}|${encodeURIComponent(workspaceId)}|${encodeURIComponent(ownershipNonce)}`
      : base;
  }

  function parseOwnedWindowName(value) {
    if (typeof value !== "string" || !value.startsWith(windowPrefix)) {
      return null;
    }
    const [identity, workspaceId, ownershipNonce] = value
      .slice(windowPrefix.length)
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

  return { ownedWindowName, parseOwnedWindowName };
}

export function ownedPageMarker(ownershipAttr, parseOwnedWindowName) {
  function markOwnership(root, job) {
    const target = root.documentElement;
    target?.setAttribute(ownershipAttr, `${job.run_id}:${job.job_id}`);
    if (job.workspace_id) {
      target?.setAttribute("data-yoetz-workspace-id", job.workspace_id);
    }
    if (job.ownership_nonce) {
      target?.setAttribute("data-yoetz-ownership-nonce", job.ownership_nonce);
    }
  }

  function assertOwnedPage(win, job) {
    const parsed = parseOwnedWindowName(win.name);
    if (parsed?.run_id !== job.run_id
        || parsed?.job_id !== job.job_id
        || (job.workspace_id != null && parsed?.workspace_id !== job.workspace_id)
        || (job.ownership_nonce != null && parsed?.ownership_nonce !== job.ownership_nonce)) {
      throw new Error(`tab ownership marker mismatch for job ${job.job_id}`);
    }
  }

  return { markOwnership, assertOwnedPage };
}

// --- Wait and stop ----------------------------------------------------------

export function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export function waiter(siteName) {
  return async function waitFor(read, timeoutMs) {
    const deadline = Date.now() + timeoutMs;
    let value = read();
    while (!value && Date.now() <= deadline) {
      await sleep(100);
      value = read();
    }
    if (!value) {
      const error = new Error(`${siteName} page did not reach the requested state within ${timeoutMs}ms`);
      error.isWaitTimeout = true;
      throw error;
    }
    return value;
  };
}

export function generationStopper({ findStopGenerating, isResponseGenerating }) {
  function clickStopGenerating(root = document) {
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

  async function confirmGenerationStopped(root = document, options = {}) {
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

  return { clickStopGenerating, confirmGenerationStopped };
}

// --- Text and errors --------------------------------------------------------

export function normalizeText(value) {
  return String(value ?? "").replace(/\s+/g, " ").trim();
}

export function getPageText(root = document) {
  return normalizeText(root.body?.innerText ?? root.body?.textContent ?? "");
}

export function textStartsWith(element, prefix) {
  return normalizeText(element.innerText || element.textContent).toLowerCase().startsWith(prefix);
}

export function commandError(code, message, detail = {}) {
  const error = new Error(message);
  error.code = code;
  Object.assign(error, detail);
  return error;
}

// --- Completion -------------------------------------------------------------

export function normalizedResponseText(value) {
  return String(value ?? "")
    .replace(/\r\n/g, "\n")
    .replace(/[ \t]+\n/g, "\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

export function completedExtraction(extraction, completionReason, stableForMs) {
  return {
    ...extraction,
    completion_reason: completionReason,
    stable_for_ms: stableForMs,
    assistant_turn_count: Number(extraction.assistant_count ?? 0),
    copy_button_count: Number(extraction.copy_button_count ?? 0)
  };
}

// The wait loop calls every completion hook. These answers fit a site without
// backend reads and without a render-freeze refresh; an adapter lists only what
// differs.
export const COMPLETION_DEFAULTS = Object.freeze({
  supportsBackendApiFallback: false,
  renderRefreshMode: "none",
  isFreshBackendApiExtraction: () => false,
  hasStableIdleUnscopedCopyAffordance: () => false,
  isRenderFreezeRefreshCandidate: () => false,
  canRefreshFrozenRender: () => false,
  sameRenderRefreshCandidate: () => false,
  completedExtraction,
  isBackendApiFallbackError: () => false
});
