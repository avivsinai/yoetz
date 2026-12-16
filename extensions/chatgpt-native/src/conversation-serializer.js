// conversation-serializer.js — shared ChatGPT conversation-container
// serializer for the dump-conversation capture command (yz-7iu).
//
// Sibling of picker-serializer.js: clones the main conversation container,
// bakes computed inert/display:none/visibility:hidden state inline, and
// returns sanitized outerHTML. Read-only: it never mutates the live page
// (all edits happen on the clone).
//
// Sanitization lives in capture-sanitizer.js and is shared with the picker
// serializer: a conversation dump serializes <main> (or body on a degraded
// page) and can carry session secrets — hidden input values, template
// fragments, style blocks, data-* token attributes, JWT-shaped strings.
// The output is both an operator recovery artifact (a rendered answer on a
// preserved tab that the extractor under-reads) and an extractor-drift
// fixture: the same page is reported through the current extractor next to
// the raw innerText length so the two can be compared.
//
// yz-13m: ChatGPT renders blocking modals/popovers (e.g. the "Pro consumes
// usage faster" notice) as body-level portals OUTSIDE <main>, so a
// <main>-only capture missed the defect's cause. The capture now also
// serializes every open body-level portal ([role=dialog], [role=alertdialog],
// [role=menu], [data-radix-popper-content-wrapper]) — sanitized identically —
// and records the app root's aria-hidden/inert state, which a Radix modal
// sets on the app root while a dialog is open.

import { redactSecrets, sanitizeCaptureClone } from "./capture-sanitizer.js";

// Body-level portal selectors that carry the dialogs/popovers which block a
// run. These live under <body>, outside <main>, so the conversation container
// clone alone never sees them.
const BODY_PORTAL_SELECTOR = [
  "[role=dialog]",
  "[role=alertdialog]",
  "[role=menu]",
  "[data-radix-popper-content-wrapper]"
].join(", ");

export function serializeConversation(root = document) {
  // The conversation surface: ChatGPT renders the transcript inside <main>
  // (falling back to the article container, then body so a degraded page
  // still produces a capture instead of throwing).
  const live = root.querySelector("main")
    || root.querySelector("article")
    || root.body;
  if (!live) {
    throw new Error("no conversation container found in the page");
  }
  const clone = live.cloneNode(true);

  function effectivelyInert(el) {
    for (let node = el; node && node.nodeType === 1; node = node.parentElement) {
      if (node.hasAttribute && node.hasAttribute("inert")) return true;
    }
    return false;
  }

  function computedStyleFor(el) {
    const view = el?.ownerDocument?.defaultView;
    return view && typeof view.getComputedStyle === "function"
      ? view.getComputedStyle(el)
      : null;
  }

  // Walk live and clone in parallel (same tree order) to copy live state onto
  // the clone: computed inert as an attribute, data-state/aria-* verbatim, and
  // computed display/visibility written inline when none/hidden. Identical
  // treatment to picker-serializer.js so the two fixtures stay comparable.
  function sync(liveEl, cloneEl) {
    if (!liveEl || !cloneEl || cloneEl.nodeType !== 1) return;
    if (effectivelyInert(liveEl)) cloneEl.setAttribute("inert", "");
    else cloneEl.removeAttribute("inert");
    if (liveEl.hasAttribute("data-state")) {
      cloneEl.setAttribute("data-state", liveEl.getAttribute("data-state"));
    }
    const ariaNames = [];
    for (const attr of liveEl.attributes) {
      if (attr.name === "data-state" || attr.name.startsWith("aria-")) {
        ariaNames.push(attr.name);
      }
    }
    for (const name of ariaNames) {
      cloneEl.setAttribute(name, liveEl.getAttribute(name));
    }
    const computed = computedStyleFor(liveEl);
    if (computed) {
      if (computed.display === "none") cloneEl.style.setProperty("display", "none", "important");
      if (computed.visibility === "hidden") cloneEl.style.setProperty("visibility", "hidden", "important");
    }
    const liveKids = liveEl.children;
    const cloneKids = cloneEl.children;
    let cloneIndex = 0;
    for (let liveIndex = 0; liveIndex < liveKids.length && cloneIndex < cloneKids.length; liveIndex++) {
      sync(liveKids[liveIndex], cloneKids[cloneIndex]);
      cloneIndex++;
    }
  }
  sync(live, clone);

  // yz-13m: collect the open body-level portals (outside <main>) and the app
  // root's aria-hidden/inert state so a modal that blocks the run shows up in
  // the capture. Portals are serialized with the SAME sync/sanitize treatment
  // as the conversation container; the app-root state is recorded as data
  // attributes on a wrapper so a Radix-hidden app root is visible in the dump.
  const doc = live.ownerDocument;
  const appRoot = doc.querySelector("#root") || doc.querySelector("#__next") || null;

  // Only capture portals that are NOT already inside the conversation
  // container (a menu/dialog rendered inline within <main> is already in the
  // clone) and that are present in the DOM. Skip an element whose ancestor
  // outside <main> also matches the selector: every Radix menu is
  // [data-radix-popper-content-wrapper] > [role=menu], so without this the
  // menu would be captured twice (once per matching ancestor). Keeping only
  // the outermost match yields one section per portal.
  const portals = [];
  for (const el of doc.querySelectorAll(BODY_PORTAL_SELECTOR)) {
    if (live.contains(el)) continue;
    if (el.parentElement && el.parentElement.closest(BODY_PORTAL_SELECTOR)) continue;
    portals.push(el);
  }

  // Build the wrapper: data attributes carry the app-root state; the main
  // clone is the conversation; each portal is appended in its own section.
  const wrapper = doc.createElement("div");
  wrapper.setAttribute("data-yoetz-capture", "conversation");
  if (appRoot) {
    if (appRoot.hasAttribute("aria-hidden")) {
      wrapper.setAttribute("data-yoetz-app-root-aria-hidden", appRoot.getAttribute("aria-hidden"));
    }
    wrapper.setAttribute("data-yoetz-app-root-inert", appRoot.hasAttribute("inert") ? "true" : "false");
  }
  wrapper.appendChild(clone);

  for (const portal of portals) {
    const portalClone = portal.cloneNode(true);
    sync(portal, portalClone);
    const section = doc.createElement("div");
    section.setAttribute("data-yoetz-capture", "body-portal");
    const role = portal.getAttribute("role");
    if (role) section.setAttribute("data-yoetz-portal-role", role);
    section.appendChild(portalClone);
    wrapper.appendChild(section);
  }

  // Shared redaction pass (see capture-sanitizer.js): strip sensitive bodies,
  // secret-shaped attribute values, and form-control values, then replace any
  // surviving JWT-shaped string and report the count. The whole wrapper (main
  // + portals) is sanitized together so a secret in a portal is caught too.
  sanitizeCaptureClone(wrapper);
  const { html, redactions } = redactSecrets(wrapper.outerHTML);
  serializeConversation.lastRedactions = redactions;
  return html;
}
