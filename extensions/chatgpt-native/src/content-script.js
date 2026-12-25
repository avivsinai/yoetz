const activeJobs = new Map();
const siteAdapterPromises = new Map();
const siteAdapterModules = Object.freeze({
  chatgpt: "src/sites/chatgpt.js",
  claude: "src/sites/claude.js",
  gemini: "src/sites/gemini.js"
});
// This literal is stamped by the release script. A content script already injected into an open
// tab keeps its old source after an extension reload, so the live manifest version alone is not a
// reliable freshness check.
const CONTENT_SCRIPT_BUILD = "0.5.129";
const NATIVE_JOB_COMMANDS_CAPABILITY = "native_job_commands_v1";
const CHATGPT_CLICK_BOUND_SEND_RECEIPT_CAPABILITY = "chatgpt_click_bound_send_receipt_v1";
const CONTENT_SCRIPT_INSTANCE_ID = `cs_${cryptoRandomId()}`;
const SECURE_CONTENT_SCRIPT_COMMANDS = new Set([
  "yoetz_prepare_job",
  "yoetz_bind_job",
  "yoetz_upload_file",
  "yoetz_configure_model",
  "yoetz_send_prompt",
  "yoetz_extract_response",
  "yoetz_fetch_conversation",
  "yoetz_cancel_send",
  "yoetz_dismiss_rate_limit_modal",
  "yoetz_rate_limit_modal_state"
]);
const LIFECYCLE_RETRY_ATTEMPTS = 3;
const LIFECYCLE_RETRY_DELAY_MS = 250;

chrome.runtime.onMessage.addListener((message, _sender, sendResponse) => {
  handleMessage(message)
    .then((payload) => sendResponse({ ok: true, payload }))
    .catch((error) => sendResponse(errorResponse(error)));
  return true;
});

window.addEventListener("pagehide", (event) => {
  if (event.persisted) {
    void notifyPersistedLifecycle("pagehide");
  }
});

window.addEventListener("pageshow", (event) => {
  if (event.persisted) {
    void notifyPersistedLifecycle("pageshow");
  }
});

async function notifyPersistedLifecycle(event) {
  const jobIds = Array.from(activeJobs.keys());
  if (jobIds.length === 0) {
    return;
  }
  const message = {
    type: "yoetz_content_lifecycle",
    event,
    persisted: true,
    job_ids: jobIds
  };
  const attempts = event === "pageshow" ? LIFECYCLE_RETRY_ATTEMPTS : 1;
  for (let attempt = 1; attempt <= attempts; attempt += 1) {
    try {
      const response = await chrome.runtime.sendMessage(message);
      if (!response?.ok) {
        throw new Error(response?.error ?? "service worker rejected content lifecycle event");
      }
      return;
    } catch (error) {
      if (attempt === attempts) {
        console.warn(`Yoetz ${event} reconnect notification failed: ${String(error?.message ?? error)}`);
        return;
      }
      await new Promise((resolve) => setTimeout(resolve, LIFECYCLE_RETRY_DELAY_MS));
    }
  }
}

async function handleMessage(message) {
  if (message?.type === "yoetz_secure_command") {
    assertContentScriptContract(message);
    const payload = message.payload;
    message = { ...payload, type: message.command };
  }
  switch (message?.type) {
    case "yoetz_prepare_job":
      return prepareJob(message.job);
    case "yoetz_bind_job":
      return bindJob(message.job);
    case "yoetz_upload_file":
      return uploadJobFile(message.job, message.file);
    case "yoetz_configure_model":
      return configureModel(message.job, { reset: message.reset === true });
    case "yoetz_send_prompt":
      return sendPrompt(message.job, message.prompt);
    case "yoetz_extract_response":
      return extractJobResponse(message.job, message.blocking_context);
    case "yoetz_dismiss_rate_limit_modal":
      return dismissRateLimitModalForJob(message.job);
    case "yoetz_rate_limit_modal_state":
      return rateLimitModalStateForJob(message.job);
    case "yoetz_fetch_conversation":
      return fetchSiteConversationAnswer(message.job, message.conversation_id, message.operation_deadline_ms);
    case "yoetz_cancel_send":
      return cancelSend(message.job);
    case "yoetz_verify_job_ownership":
      return verifyJobOwnership(message.job);
    case "yoetz_inspect_page":
      return inspectPage(message.run_id, {
        job_id: message.job_id,
        workspace_id: message.workspace_id,
        ownership_nonce: message.ownership_nonce,
        include_page_text: Boolean(message.include_page_text),
        recipe: message.recipe
      });
    case "yoetz_dump_picker_html":
      return dumpPickerHtml(message.run_id, {
        job_id: message.job_id,
        workspace_id: message.workspace_id,
        ownership_nonce: message.ownership_nonce,
        recipe: message.recipe,
        allow_live_job: message.allow_live_job === true,
        tab_addressed: message.tab_addressed === true,
        select_model: message.select_model === true,
        job_terminal: message.job_terminal === true
      });
    case "yoetz_dump_conversation":
      return dumpConversation(message.run_id, {
        job_id: message.job_id,
        workspace_id: message.workspace_id,
        ownership_nonce: message.ownership_nonce,
        recipe: message.recipe,
        allow_live_job: message.allow_live_job === true,
        tab_addressed: message.tab_addressed === true,
        job_terminal: message.job_terminal === true
      });
    case "yoetz_auth_probe":
      return authProbe(message.recipe);
    case "yoetz_probe":
      return probe(message.recipe);
    default:
      throw new Error(`unknown content-script command ${message?.type}`);
  }
}

function assertContentScriptContract(message) {
  const command = message?.command;
  const payload = message?.payload;
  const contract = message?.content_script_contract;
  const job = payload?.job;
  const recipe = String(job?.recipe ?? "").trim();
  const required = Array.isArray(contract?.required_content_script_capabilities)
    ? contract.required_content_script_capabilities
    : [];
  const actual = contentScriptCapabilitiesForRecipe(recipe);
  const failures = [];
  if (!SECURE_CONTENT_SCRIPT_COMMANDS.has(command)) {
    failures.push(`unsupported command ${JSON.stringify(command)}`);
  }
  if (!payload || typeof payload !== "object" || Array.isArray(payload) || payload.type !== command) {
    failures.push("payload command mismatch");
  }
  if (contract?.content_script_instance_id !== CONTENT_SCRIPT_INSTANCE_ID) {
    failures.push("content-script instance mismatch");
  }
  if (contract?.content_script_build !== CONTENT_SCRIPT_BUILD) {
    failures.push("content-script build mismatch");
  }
  if (contract?.content_script_recipe !== recipe) {
    failures.push("content-script recipe mismatch");
  }
  if (required.length !== actual.length || actual.some((capability) => !required.includes(capability))) {
    failures.push("content-script capability mismatch");
  }
  if (failures.length === 0) {
    return;
  }
  throw commandError(
    "content_script_contract_mismatch",
    `refusing ${String(command ?? "unknown")} for ${failures.join(", ")}`,
    {
      phase: contentScriptCommandPhase(command, job),
      side_effect_started: contentScriptCommandHasSideEffect(command, job),
      content_script_instance_id: CONTENT_SCRIPT_INSTANCE_ID,
      expected_content_script_instance_id: contract?.content_script_instance_id ?? null,
      content_script_build: CONTENT_SCRIPT_BUILD,
      expected_content_script_build: contract?.content_script_build ?? null,
      content_script_recipe: recipe || null,
      expected_content_script_recipe: contract?.content_script_recipe ?? null,
      required_content_script_capabilities: required
    }
  );
}

function contentScriptCapabilitiesForRecipe(recipe) {
  return [
    NATIVE_JOB_COMMANDS_CAPABILITY,
    ...(recipe === "chatgpt" ? [CHATGPT_CLICK_BOUND_SEND_RECEIPT_CAPABILITY] : [])
  ];
}

function contentScriptCommandPhase(command, job) {
  if (command === "yoetz_configure_model") {
    return "model_selection";
  }
  if (command === "yoetz_send_prompt" || command === "yoetz_cancel_send") {
    return "send";
  }
  if (command === "yoetz_extract_response" || command === "yoetz_fetch_conversation") {
    return "wait_response";
  }
  if (command === "yoetz_bind_job" && job?.status === "waiting_response") {
    return "wait_response";
  }
  return "upload";
}

function contentScriptCommandHasSideEffect(command, job) {
  return [
    "yoetz_send_prompt",
    "yoetz_extract_response",
    "yoetz_fetch_conversation",
    "yoetz_cancel_send"
  ].includes(command)
    || (command === "yoetz_bind_job" && job?.status === "waiting_response");
}

// Best-effort cancel: click the site's stop control, then WAIT for generation to
// actually go idle before returning so the service worker does not remove the
// tab while the abort request to OpenAI is still in flight (closing the tab
// early lets the server keep generating). Returns confirmed_idle so the worker
// can report a truthful stop status to the CLI.
//
// Intentionally does NOT call assertJobOwnership — the cancel may arrive after
// the content script reloaded (in which case activeJobs is empty). Instead,
// verify the durable marker and current conversation immediately before each
// provider Stop click. The service worker also probes before sending this
// command and before removing the tab.
async function cancelSend(job) {
  const { confirmGenerationStopped } = await domHelpers(job);
  const beforeStopClick = async () => {
    await verifyJobOwnership(job);
  };
  const result = await confirmGenerationStopped(document, { beforeStopClick });
  return {
    stopped: Boolean(result?.stopped),
    confirmed_idle: Boolean(result?.confirmed_idle),
    waited_ms: Number(result?.waited_ms ?? 0)
  };
}

async function prepareJob(job) {
  const adapter = await siteAdapter(job);
  const {
    classifyBlockingState,
    classifyManualHandoff,
    ensureConversationLoaded,
    ensureFreshChat,
    manualHandoffContext,
    markOwnership,
    ownedWindowName,
    rateLimitedHandoff
  } = await domHelpers(job);
  activeJobs.delete(job.job_id);
  const handoffContext = manualHandoffContext(document);
  let handoff = classifyManualHandoff({
    url: location.href,
    title: handoffContext.title,
    text: handoffContext.text
  });
  // yz-83b: The rate-limit modal can mount on a freshly loaded tab before any
  // send. The composer short-circuit in manualHandoffContext can miss it. If
  // the regular classifier returns null, check for the modal explicitly so
  // prepareJob returns a typed rate_limited handoff instead of proceeding with
  // a blocked tab (which would fail at model_selection with an opaque error).
  if (!handoff && adapter.recipe === "chatgpt" && typeof rateLimitedHandoff === "function") {
    handoff = rateLimitedHandoff(document);
  }
  const conversationId = conversationIdForJob(job);
  if (!handoff && conversationId) {
    assertUrlRunMarker(job);
  }
  const conversation = !handoff && conversationId
    ? await ensureConversationLoaded(document, conversationId, conversationLoadOptionsForJob(job))
    : null;
  const freshChat = !handoff && !conversationId
    ? await ensureFreshChat(document, job)
    : null;
  if (!handoff) {
    assertNoBlockingState(classifyBlockingState, {
      phase: "upload",
      side_effect_started: false,
      send_committed: false
    });
    if (conversationId) {
      assertUrlRunMarker(job);
    }
    window.name = ownedWindowName(job);
    markOwnership(document, job);
    activeJobs.set(job.job_id, { ...job, prepare_complete: true });
  }
  return {
    url: location.href,
    title: document.title,
    window_name: window.name,
    conversation,
    fresh_chat: freshChat,
    manual_handoff: handoff
  };
}

async function uploadJobFile(job, filePayload) {
  const { parseOwnedWindowName, uploadFile } = await domHelpers(job);
  const adapter = await siteAdapter(job);
  assertJobOwnership(job, parseOwnedWindowName, ownershipOptionsForJob(job, "upload", adapter));
  const bytes = base64ToUint8Array(filePayload.bytes_base64);
  const file = new File([bytes], filePayload.filename || "yoetz-bundle.md", {
    type: filePayload.mime_type || "text/markdown"
  });
  const timeoutMs = Number(job.upload_timeout_ms) || 120000;
  const uploadOptions = { timeoutMs };
  if (adapter.recipe === "claude") {
    const stallTimeoutMs = Number(job.attachment_stall_timeout_ms);
    if (Number.isFinite(stallTimeoutMs) && stallTimeoutMs > timeoutMs) {
      uploadOptions.stallTimeoutMs = stallTimeoutMs;
    }
    uploadOptions.initialAttachmentTrace = job.attachment_trace;
  }
  const uploadResult = await uploadFile(document, file, uploadOptions);
  return {
    filename: file.name,
    size: file.size,
    ...(uploadResult?.upload_commit_signal
      ? { upload_commit_signal: uploadResult.upload_commit_signal }
      : {})
  };
}

async function configureModel(job, options = {}) {
  const phase = options.phase ?? "model_selection";
  const sideEffectStarted = options.side_effect_started === true;
  const sendCommitted = options.send_committed === true;
  const {
    classifyBlockingState,
    configureModelState,
    parseOwnedWindowName,
    resetModelSelectionState
  } = await domHelpers(job);
  const adapter = await siteAdapter(job);
  assertJobOwnership(job, parseOwnedWindowName, ownershipOptionsForJob(job, phase, adapter));
  assertNoBlockingState(classifyBlockingState, {
    phase,
    side_effect_started: sideEffectStarted,
    send_committed: sendCommitted
  });
  if (options.reset) {
    await resetModelSelectionState(document);
  }
  let selection;
  try {
    selection = await configureModelState(document, job);
  } catch (error) {
    // A late terminal manual-handoff modal (rate_limited, login_required,
    // challenge_required, or usage_limit_reached) detected inside
    // configureModelState is the real
    // cause; preserve its code instead of relabeling it as a send-time
    // model-selection failure. Re-stamp the caller's terminality context onto
    // the error: configureModelState hardcodes side_effect_started=false (it
    // cannot know whether the upload already committed), but a modal during
    // pre-click reselection runs with side_effect_started=true; the Rust job
    // classifier marks the run terminal only then, so a non-terminal result
    // cannot fall to CDP and re-submit an already-uploaded prompt.
    if (error?.code === "rate_limited"
        || error?.code === "login_required"
        || error?.code === "challenge_required"
        || error?.code === "usage_limit_reached") {
      error.phase = phase;
      error.side_effect_started = sideEffectStarted;
      error.send_committed = sendCommitted;
      throw error;
    }
    if (phase !== "send") {
      throw error;
    }
    throw commandError(
      "model_selection_not_verified_before_send",
      `ChatGPT Latest Pro was not verified immediately before send: ${String(error?.message ?? error)}`,
      {
        phase: "send",
        side_effect_started: true,
        send_committed: false,
        requested_model: job.model ?? "gpt-6-pro-chat",
        model_selection_error_code: error?.code ?? null
      }
    );
  }
  assertNoBlockingState(classifyBlockingState, {
    phase,
    side_effect_started: sideEffectStarted,
    send_committed: sendCommitted
  });
  if (adapter.recipe === "chatgpt" && selection?.surface_evidence_seen === true) {
    const activeJob = activeJobs.get(job.job_id);
    if (activeJob) {
      activeJob.surface_evidence_seen = true;
    }
  }
  return selection;
}

async function sendPrompt(job, prompt) {
  const adapter = await siteAdapter(job);
  const {
    classifyBlockingState,
    clickSend,
    insertPrompt,
    parseOwnedWindowName,
    sendAcceptanceBaseline,
    uploadErrorText,
    verifyChatgptModelSelectionBeforeSend,
    waitForSendAccepted,
    retrySendAfterProUsageNotice,
    proUsageNoticeOpen
  } = await domHelpers(job);
  assertJobOwnership(job, parseOwnedWindowName, ownershipOptionsForJob(job, "send", adapter));
  // side_effect_started tracks provider-visible job effects, not whether prompt
  // text was inserted. The worker reaches sendPrompt only after bundle upload
  // committed, so every failure from this point is post-side-effect even when
  // send_committed remains false.
  assertNoBlockingState(classifyBlockingState, {
    phase: "send",
    side_effect_started: true,
    send_committed: false
  });
  let finalModelSelection = null;
  let surfaceEvidenceSeen = job.surface_evidence_seen === true
    || activeJobs.get(job.job_id)?.surface_evidence_seen === true;
  job.surface_evidence_seen = surfaceEvidenceSeen;
  // yz-ad7: the baseline capture point moved into verifyBeforeClick (which
  // runs inside clickSend, immediately before the click). For chatgpt the
  // `let baseline` binding below is assigned by the verifyBeforeClick
  // closure; the pre-clickSend capture at the bottom of this function runs
  // only for adapters without a pre-click hook.
  let baseline;
  await insertPrompt(document, prompt, { timeoutMs: 20000 });
  assertJobOwnership(job, parseOwnedWindowName, ownershipOptionsForJob(job, "send", adapter));
  assertNoBlockingState(classifyBlockingState, {
    phase: "send",
    side_effect_started: true,
    send_committed: false
  });
  const clickOptions = {
    timeoutMs: Number(job.send_timeout_ms) || 120000,
    requiredStableTicks: 2
  };
  const expectedConversationId = expectedConversationIdForJob(job);
  if (expectedConversationId) {
    clickOptions.expectedConversationId = expectedConversationId;
  }
  if (adapter.recipe === "chatgpt") {
    clickOptions.beforeClick = async () => {
      job.surface_evidence_seen = surfaceEvidenceSeen
        || activeJobs.get(job.job_id)?.surface_evidence_seen === true;
      finalModelSelection = await configureModel(job, {
        phase: "send",
        side_effect_started: true,
        send_committed: false
      });
      if (!adapter.isAcceptableModelSelection(finalModelSelection)) {
        throw commandError(
          "model_selection_not_verified_before_send",
          `ChatGPT Latest Pro was not verified immediately before send: ${finalModelSelection?.failure_reason ?? finalModelSelection?.status ?? "unknown"}`,
          {
            phase: "send",
            side_effect_started: true,
            send_committed: false,
            requested_model: finalModelSelection?.requested_model ?? job.model ?? "gpt-6-pro-chat",
            model_selection_status: finalModelSelection?.status ?? "unknown",
            model_selection_failure_reason: finalModelSelection?.failure_reason ?? null
          }
        );
      }
      surfaceEvidenceSeen = Boolean(
        surfaceEvidenceSeen
        || finalModelSelection.surface_evidence_seen === true
        || activeJobs.get(job.job_id)?.surface_evidence_seen === true
      );
      job.surface_evidence_seen = surfaceEvidenceSeen;
      finalModelSelection = {
        ...finalModelSelection,
        surface_evidence_seen: surfaceEvidenceSeen
      };
      return finalModelSelection;
    };
    clickOptions.verifyBeforeClick = () => {
      // yz-ad7: a bundle whose upload failed AFTER the upload phase committed
      // must not go out as a text-only prompt. The upload loop consults
      // uploadErrorText only while it waits for commit; the error banner can
      // appear later (attachment dropped between commit and send). This is
      // the last hook before the irreversible click, so it is the last place
      // the residual hole can be closed.
      const uploadError = uploadErrorText(document);
      if (uploadError) {
        throw commandError(
          "upload_failed_before_send",
          `ChatGPT reported an upload failure immediately before send: ${uploadError}`,
          {
            phase: "send",
            side_effect_started: true,
            send_committed: false,
            upload_error_text: uploadError
          }
        );
      }
      const proof = verifyChatgptModelSelectionBeforeSend(document, finalModelSelection);
      surfaceEvidenceSeen = Boolean(surfaceEvidenceSeen || proof.surface_evidence_seen === true);
      job.surface_evidence_seen = surfaceEvidenceSeen;
      if (!proof.ok) {
        throw commandError(
          "model_selection_not_verified_before_send",
          `ChatGPT Latest Pro proof changed or was incomplete immediately before send: ${proof.failure_reason ?? "unknown"}`,
          {
            phase: "send",
            side_effect_started: true,
            send_committed: false,
            requested_model: finalModelSelection?.requested_model ?? job.model ?? "gpt-6-pro-chat",
            model_selection_status: finalModelSelection?.status ?? "unknown",
            model_selection_failure_reason: proof.failure_reason,
            surface_failure_reason: proof.failure_reason,
            surface_state: proof.surface_state,
            surface_observed_values: proof.surface_observed_values
          }
        );
      }
      finalModelSelection = {
        ...finalModelSelection,
        model_used: finalModelSelection?.requested_model === "current"
          ? proof.current_closed_pill_text
          : finalModelSelection?.model_used ?? null,
        surface_evidence_seen: surfaceEvidenceSeen,
        surface_state: proof.surface_state,
        surface_observed_values: proof.surface_observed_values,
        surface_proof_kind: proof.surface_proof_kind,
        surface_chat_state: proof.surface_chat_state,
        surface_work_state: proof.surface_work_state,
        surface_visible_toggle_count: proof.surface_visible_toggle_count,
        surface_composer_aria: proof.surface_composer_aria,
        surface_observed_labels: proof.surface_observed_labels,
        surface_foreign_pressed: proof.surface_foreign_pressed,
        click_bound: true,
        click_bound_closed_pill_text: proof.current_closed_pill_text,
        click_bound_closed_pill_family_status: proof.current_closed_pill_family_status,
        click_bound_closed_pill_effort_status: proof.current_closed_pill_effort_status
      };
      // yz-ad7: capture the baseline HERE — after beforeClick (model
      // reconfiguration, which is where a resumed conversation's older
      // history finishes loading) and immediately before the click that
      // clickSend performs right after this hook returns. The yz-kio capture
      // point (before clickSend was called) was a no-op for its own scenario
      // because both hooks execute inside the clickSend loop.
      baseline = sendAcceptanceBaseline(document);
      return proof;
    };
  } else {
    // Non-chatgpt adapters expose no verifyBeforeClick hook (claude's
    // clickSend runs no pre-click callbacks), so the best available capture
    // point stays immediately before clickSend; the capture below covers it.
  }
  // yz-ad7: for chatgpt the baseline is captured at the END of
  // verifyBeforeClick (which runs inside clickSend, after beforeClick and
  // immediately before the click). The pre-clickSend capture below runs only
  // for adapters without a pre-click hook. A resumed conversation that
  // finishes loading older history during beforeClick (model
  // reconfiguration) therefore lands in the baseline and cannot be mistaken
  // for a submission signal; the yz-kio capture point before insertPrompt
  // was a no-op for its own scenario.
  if (adapter.recipe !== "chatgpt") {
    baseline = sendAcceptanceBaseline(document);
  }
  await clickSend(document, clickOptions);
  let accepted;
  // At most ONE notice recovery per job, across the immediate post-click path
  // and the catch-path fallback (otherwise a notice that re-opens could drive
  // up to 3 clicks).
  let noticeRetried = false;
  // yz-uv4 post-click recovery, checked IMMEDIATELY after the click: the Pro
  // usage notice mounts because of the click and eats it. Poll up to ~3 s for
  // the notice (leaving early if the send is accepted or the response starts
  // generating) and recover at once (dismiss -> re-read -> re-send at most
  // once), then fall through to the normal confirmation below.
  if (typeof retrySendAfterProUsageNotice === "function") {
    const retried = await retrySendAfterProUsageNotice(document, clickOptions, baseline);
    if (retried) noticeRetried = true;
  }
  try {
    accepted = await waitForSendAccepted(document, baseline, {
      timeoutMs: Number(job.send_timeout_ms) || 120000
    });
  } catch (error) {
    if (error?.code === "usage_credits_exhausted") {
      throw error;
    }
    // A driver error that already carries a typed code AND a committed send is
    // authoritative (e.g. Gemini send_upload_unproven): pass it through
    // unchanged instead of masking it as send_acceptance_unknown.
    if (error?.code && error?.send_committed === true) {
      throw error;
    }
    // yz-uv4 post-click recovery: the Pro usage notice may mount because of
    // the click, not before it. Retry the send AT MOST ONCE, and only when
    // the notice is open, no user turn was accepted, and the composer still
    // holds the prompt. Otherwise keep the typed failure (with notice state).
    if (!noticeRetried && typeof retrySendAfterProUsageNotice === "function") {
      // Fallback (the immediate post-click check above is the primary path);
      // skipped when a recovery already ran, so at most one retry per job.
      // Pass the SAME clickOptions so verifyBeforeClick re-proves Pro and the
      // Chat surface at the moment of the retry click, and the pre-click
      // baseline so a resumed conversation's earlier turns do not block it.
      const retried = await retrySendAfterProUsageNotice(document, clickOptions, baseline);
      if (retried) {
        accepted = await waitForSendAccepted(document, baseline, {
          timeoutMs: Number(job.send_timeout_ms) || 120000
        });
      }
    }
    if (!accepted) {
      throw commandError(
        "send_acceptance_unknown",
        `${adapter.displayName} send click was committed, but Yoetz could not confirm ${adapter.displayName} accepted the prompt before timeout. If a response eventually appears, do not rerun automatically: ${String(error?.message ?? error)}`,
        {
          phase: "send",
          side_effect_started: true,
          send_committed: true,
          pro_usage_notice_open: typeof proUsageNoticeOpen === "function" ? proUsageNoticeOpen(document) : null
        }
      );
    }
  }
  const submitted = sendAcceptanceBaseline(document);
  return {
    sent: true,
    ...accepted,
    url: location.href,
    conversation_id: adapter.conversationIdFromUrl(location.href),
    submitted_user_count: submitted.user_count,
    submitted_assistant_count: submitted.assistant_count,
    ...(finalModelSelection
      ? {
        final_model_selection: {
          status: finalModelSelection.status ?? null,
          model_used: finalModelSelection.model_used ?? null,
          requested_model: finalModelSelection.requested_model ?? null,
          family_status: finalModelSelection.family_status ?? null,
          effort_status: finalModelSelection.effort_status ?? null,
          picker_family_status: finalModelSelection.picker_family_status ?? null,
          picker_effort_status: finalModelSelection.picker_effort_status ?? null,
          picker_shape: finalModelSelection.picker_shape ?? null,
          post_close_family_status: finalModelSelection.post_close_family_status ?? null,
          post_close_effort_status: finalModelSelection.post_close_effort_status ?? null,
          post_close_picker_shape: finalModelSelection.post_close_picker_shape ?? null,
          post_close_picker_close_verification: finalModelSelection.post_close_picker_close_verification ?? null,
          post_close_closed_pill_family_status: finalModelSelection.post_close_closed_pill_family_status ?? null,
          post_close_closed_pill_effort_status: finalModelSelection.post_close_closed_pill_effort_status ?? null,
          post_close_closed_pill_text: finalModelSelection.post_close_closed_pill_text ?? null,
          post_close_failure_reason: finalModelSelection.post_close_failure_reason ?? null,
          closed_pill_family_status: finalModelSelection.closed_pill_family_status ?? null,
          closed_pill_effort_status: finalModelSelection.closed_pill_effort_status ?? null,
          closed_pill_text: finalModelSelection.closed_pill_text ?? null,
          surface_evidence_seen: finalModelSelection.surface_evidence_seen === true,
          surface_state: finalModelSelection.surface_state ?? null,
          surface_observed_values: finalModelSelection.surface_observed_values ?? [],
          surface_proof_kind: finalModelSelection.surface_proof_kind ?? null,
          surface_chat_state: finalModelSelection.surface_chat_state ?? null,
          surface_work_state: finalModelSelection.surface_work_state ?? null,
          surface_visible_toggle_count: finalModelSelection.surface_visible_toggle_count ?? 0,
          surface_composer_aria: finalModelSelection.surface_composer_aria ?? null,
          surface_observed_labels: finalModelSelection.surface_observed_labels ?? null,
          surface_foreign_pressed: finalModelSelection.surface_foreign_pressed ?? null,
          picker_close_verification: finalModelSelection.picker_close_verification ?? null,
          click_bound: finalModelSelection.click_bound === true,
          click_bound_closed_pill_text: finalModelSelection.click_bound_closed_pill_text ?? null,
          click_bound_closed_pill_family_status: finalModelSelection.click_bound_closed_pill_family_status ?? null,
          click_bound_closed_pill_effort_status: finalModelSelection.click_bound_closed_pill_effort_status ?? null
        }
      }
      : {})
  };
}

// yz-83b: Dismiss the 'Too many requests' modal by clicking its 'Got it'
// button. The modal has hidden an already-rendered answer; dismissing it
// once makes the answer readable. Fail-closed: returns null if no open dialog
// is found or the click does not dismiss it. The service worker re-extracts
// after this returns and treats the result as proof, not the click itself.
async function dismissRateLimitModalForJob(job) {
  const { dismissRateLimitModal } = await domHelpers(job);
  if (typeof dismissRateLimitModal !== "function") {
    return null;
  }
  return dismissRateLimitModal(document);
}

// yz-83b: Read-only check whether the rate-limit modal is still open. The SW
// polls this after the dismiss gesture with a bounded window before re-extracting.
async function rateLimitModalStateForJob(job) {
  const { rateLimitModalOpen } = await domHelpers(job);
  if (typeof rateLimitModalOpen !== "function") {
    return { open: false };
  }
  return { open: rateLimitModalOpen(document) };
}

async function extractJobResponse(job, blockingContext = null) {
  const adapter = await siteAdapter(job);
  const {
    classifyBlockingState,
    classifyWaitManualHandoff,
    extractResponse,
    manualHandoffContext,
    parseOwnedWindowName,
    rateLimitedHandoff
  } = await domHelpers(job);
  assertJobOwnership(job, parseOwnedWindowName, { adapter });
  const blockingDetail = blockingContext === "pre_send_baseline"
    ? { phase: "send", side_effect_started: true, send_committed: false }
    : { phase: "wait_response", side_effect_started: true, send_committed: true };
  // After the send, a rate-limit modal can cover a finished answer. It is
  // returned as manual_handoff below, not thrown, so the worker can dismiss it.
  const classifyThrownState = blockingContext === "pre_send_baseline"
    ? classifyBlockingState
    : (root, options) => {
      const blockingState = classifyBlockingState?.(root, options);
      return blockingState?.state === "rate_limited" ? null : blockingState;
    };
  assertNoBlockingState(classifyThrownState, blockingDetail);
  const conversationId = adapter.conversationIdFromUrl(location.href);
  const expectedConversationId = expectedConversationIdForJob(job);
  if (expectedConversationId
      && conversationId !== expectedConversationId
      && !isExpectedConversationIdAssignment(job, adapter, expectedConversationId, conversationId)) {
    throw commandError(
      "conversation_changed",
      `tab moved from ${adapter.displayName} conversation ${expectedConversationId} to ${conversationId ?? "(none)"}`,
      {
        phase: "wait_response",
        side_effect_started: true,
        requested_conversation_id: expectedConversationId,
        current_conversation_id: conversationId
      }
    );
  }
  const extraction = extractResponse(document);
  assertNoBlockingState(classifyThrownState, blockingDetail);
  // During response wait, extraction text includes the user prompt and model output.
  // Handoff classification stays on route metadata and the adapter's transcript-free context.
  const handoffContext = manualHandoffContext(document);
  const handoff = classifyWaitManualHandoff({
    url: location.href,
    title: handoffContext.title,
    text: handoffContext.text,
    extraction
  });
  // A "Too many requests" modal can mount during wait_response AFTER the
  // answer is rendered. The composer short-circuit in manualHandoffContext can
  // miss the modal when a transcript is present, so re-check with
  // rateLimitedHandoff which scans surfaces + body without the short-circuit.
  // This is a ChatGPT-specific function; guard availability so Claude and any
  // other recipe without it are unaffected. Surface the typed rate_limited
  // handoff so the run cannot wait forever; preserve the extraction (partial
  // answer) as non-final diagnostics. Do NOT downgrade pending backend anchors
  // or accept diagnostic snippets as final (yz-5bd).
  let waitHandoff = handoff;
  if (!waitHandoff && adapter.recipe === "chatgpt" && typeof rateLimitedHandoff === "function") {
    waitHandoff = rateLimitedHandoff(document);
  }
  return {
    ...extraction,
    manual_handoff: waitHandoff,
    url: location.href,
    conversation_id: conversationId
  };
}

// Ask the selected adapter for a backend answer when its finality strategy supports one.
// The worker owns when to call this fallback; the adapter owns site-specific API semantics.
async function fetchSiteConversationAnswer(job, requestedConversationId, operationDeadlineMs) {
  const adapter = await siteAdapter(job);
  const { parseOwnedWindowName } = adapter.dom;
  // ONE AbortController for the whole auth+conversation operation. Its signal
  // is passed to BOTH fetches and stays active through both response-body
  // reads; it aborts at the operation deadline so the underlying HTTP cannot
  // outlive the service-worker lease (yz-5bd).
  const abortController = new AbortController();
  let abortTimer = null;
  if (Number.isFinite(Number(operationDeadlineMs))) {
    const timeoutMs = Math.max(0, Number(operationDeadlineMs) - Date.now());
    if (timeoutMs > 0) {
      abortTimer = setTimeout(() => abortController.abort(), timeoutMs);
    } else {
      abortController.abort();
    }
  }
  try {
    return await adapter.fetchConversationAnswer({
      job,
      requestedConversationId,
      parseOwnedWindowName,
      assertJobOwnership,
      expectedConversationId: expectedConversationIdForJob(job),
      locationHref: location.href,
      commandError,
      signal: abortController.signal
    });
  } finally {
    if (abortTimer) {
      clearTimeout(abortTimer);
    }
  }
}

async function inspectPage(runId, options = {}) {
  const adapter = await siteAdapter(options.recipe);
  const { extractResponse, getPageText, modelSelectionDiagnostics, parseOwnedWindowName } = await domHelpers(options.recipe);
  const parsed = parseOwnedWindowName(window.name);
  const conversationId = adapter.conversationIdFromUrl(location.href);
  const jobId = String(options.job_id ?? "").trim();
  const workspaceId = String(options.workspace_id ?? "").trim();
  const ownershipNonce = String(options.ownership_nonce ?? "").trim();
  const jobMatches = Boolean(jobId && parsed?.job_id === jobId);
  const runMatches = Boolean(runId && parsed?.run_id === runId);
  const workspaceMatches = Boolean(workspaceId && parsed?.workspace_id === workspaceId);
  const nonceMatches = Boolean(ownershipNonce && parsed?.ownership_nonce === ownershipNonce);
  if (!jobMatches || !runMatches || !workspaceMatches || !nonceMatches) {
    throw commandError("run_mismatch", `tab is not owned by Yoetz job ${jobId || "(unknown)"}, run ${runId}, workspace ${workspaceId || "(unknown)"}`);
  }
  const extraction = extractResponse(document);
  const pageText = getPageText(document);
  const result = {
    url: location.href,
    title: document.title,
    conversation_id: conversationId,
    window_name: window.name,
    ownership: parsed,
    active_job_ids: Array.from(activeJobs.keys()),
    extraction,
    current_model_chip_state: modelSelectionDiagnostics(document),
    // Runtime build marker for the CONTENT SCRIPT specifically. Content scripts already injected
    // into open tabs do NOT refresh when the extension is reloaded (only the service worker
    // does), so a stale content script can emit old diagnostics (e.g. snippets without
    // text_content_chars) even when the SW build is current. Surfacing the content-script
    // manifest version here lets an operator detect that stale-injected-script case directly.
    content_script_build: contentScriptBuild(),
    content_script_instance_id: CONTENT_SCRIPT_INSTANCE_ID,
    page_text_chars: pageText.length
  };
  if (options.include_page_text) {
    result.page_text_tail = pageText.slice(-500);
  }
  return result;
}

// dump-conversation (yz-7iu): read-only recovery capture, sibling of
// dump_picker_html. Serializes the main conversation container (turns,
// markdown, action bars) with the same baked-hidden-state treatment
// picker-serializer.js applies, and reports the extractor's view next to the
// raw innerText length so the two can be compared. Never mutates the page:
// no clicks, no typing, no navigation (the picker command opens/closes the
// menu; this one only reads).
async function dumpConversation(runId, options = {}) {
  const adapter = await siteAdapter(options.recipe);
  const { parseOwnedWindowName } = await domHelpers(options.recipe);
  const parsed = parseOwnedWindowName(window.name);
  const jobId = String(options.job_id ?? "").trim();
  const workspaceId = String(options.workspace_id ?? "").trim();
  const ownershipNonce = String(options.ownership_nonce ?? "").trim();
  // yz-bwi part (b): tab-addressed mode. The operator addressed the tab by
  // --tab-id; the tab's own window.name IS the ownership evidence. The URL's
  // _yoetz=<run> marker must agree with the window-name run (both were
  // stamped by the same job and the marker outlives the job record); job_id
  // and nonce are taken from the verified window-name, never from the wire.
  if (options.tab_addressed === true) {
    const markerRunId = (() => {
      try {
        return new URL(location.href).searchParams.get("_yoetz");
      } catch {
        return null;
      }
    })();
    if (!parsed || !markerRunId || parsed.run_id !== markerRunId) {
      throw commandError("run_mismatch", `tab is no longer owned by the Yoetz run stamped in its URL (window.name=${parsed ? parsed.run_id : "(unowned)"}, marker=${markerRunId ?? "(none)"})`);
    }
    if (adapter.recipe !== "chatgpt") {
      throw commandError("unsupported_recipe", `dump_conversation is ChatGPT-only; recipe ${JSON.stringify(adapter.recipe)} rejected before side effects`, {
        phase: "profile",
        side_effect_started: false
      });
    }
    if (jobIsLiveInTab(parsed.job_id, options) && !options.allow_live_job) {
      throw commandError("live_job_conflict", `dump_conversation refused on a live job ${parsed.job_id}; pass --allow-live-job to opt in`, {
        phase: "profile",
        side_effect_started: false
      });
    }
    return captureConversation(adapter, { jobId: parsed.job_id, runId: parsed.run_id });
  }
  const jobMatches = Boolean(jobId && parsed?.job_id === jobId);
  const runMatches = Boolean(runId && parsed?.run_id === runId);
  const workspaceMatches = Boolean(workspaceId && parsed?.workspace_id === workspaceId);
  const nonceMatches = Boolean(ownershipNonce && parsed?.ownership_nonce === ownershipNonce);
  if (!jobMatches || !runMatches || !workspaceMatches || !nonceMatches) {
    throw commandError("run_mismatch", `tab is not owned by Yoetz job ${jobId || "(unknown)"}, run ${runId}, workspace ${workspaceId || "(unknown)"}`);
  }
  if (adapter.recipe !== "chatgpt") {
    throw commandError("unsupported_recipe", `dump_conversation is ChatGPT-only; recipe ${JSON.stringify(adapter.recipe)} rejected before side effects`, {
      phase: "profile",
      side_effect_started: false
    });
  }
  // Same live-job gate as dump_picker_html: a capture must not interfere with
  // a recipe mid model_selection. Refuse unless the caller opted in.
  if (jobIsLiveInTab(jobId, options) && !options.allow_live_job) {
    throw commandError("live_job_conflict", `dump_conversation refused on a live job ${jobId}; pass --allow-live-job to opt in`, {
      phase: "profile",
      side_effect_started: false
    });
  }
  return captureConversation(adapter, { jobId, runId });
}

// The service worker is the job authority. activeJobs keeps a job from
// prepare until the content script is replaced, so on a kept tab a finished
// job would stay "live"; job_terminal from the worker retires that entry.
function jobIsLiveInTab(jobId, options) {
  if (!jobId || !activeJobs.has(jobId)) {
    return false;
  }
  if (options.job_terminal === true) {
    activeJobs.delete(jobId);
    return false;
  }
  return true;
}

// Shared read-only capture body for both addressing modes (run-id and
// tab-id). No clicks, no typing, no navigation; the serializer redacts
// secrets (JWT shapes); lastRedactions reports how many.
async function captureConversation(adapter, { jobId, runId }) {
  const { extractResponse } = await import(chrome.runtime.getURL("src/chatgpt-dom.js"));
  const { serializeConversation } = await import(chrome.runtime.getURL("src/conversation-serializer.js"));

  // Read-only: serialize the conversation container and run the extractor on
  // the live DOM. No clicks, no typing, no navigation. The serializer
  // redacts secrets (JWT shapes); lastRedactions reports how many.
  // yz-d8i: the extracted TEXT itself never goes on the wire — the extractor
  // output is unredacted prose, unlike the serialized HTML — so only its
  // length and method travel; the Rust finalize reads counts, never text.
  const html = serializeConversation(document);
  const extraction = extractResponse(document);
  const rawText = document.body?.innerText ?? "";
  return {
    html,
    bytes: new TextEncoder().encode(html).length,
    redactions: serializeConversation.lastRedactions ?? 0,
    conversation_id: adapter.conversationIdFromUrl(location.href) ?? null,

    extraction_method: extraction.method ?? null,
    extracted_chars: (extraction.text ?? "").length,
    raw_inner_text_chars: rawText.length
  };
}

async function dumpPickerHtml(runId, options = {}) {
  const adapter = await siteAdapter(options.recipe);
  const { parseOwnedWindowName } = await domHelpers(options.recipe);
  const parsed = parseOwnedWindowName(window.name);
  let jobId = String(options.job_id ?? "").trim();
  if (options.tab_addressed === true) {
    // Tab-addressed mode, same ownership rule as dumpConversation: the tab's
    // own window.name is the evidence and must agree with its _yoetz marker.
    const markerRunId = runIdFromUrl(location.href);
    if (!parsed || !markerRunId || parsed.run_id !== markerRunId) {
      throw commandError("run_mismatch", `tab is no longer owned by the Yoetz run stamped in its URL (window.name=${parsed ? parsed.run_id : "(unowned)"}, marker=${markerRunId ?? "(none)"})`);
    }
    jobId = parsed.job_id ?? "";
  } else {
    const workspaceId = String(options.workspace_id ?? "").trim();
    const ownershipNonce = String(options.ownership_nonce ?? "").trim();
    const jobMatches = Boolean(jobId && parsed?.job_id === jobId);
    const runMatches = Boolean(runId && parsed?.run_id === runId);
    const workspaceMatches = Boolean(workspaceId && parsed?.workspace_id === workspaceId);
    const nonceMatches = Boolean(ownershipNonce && parsed?.ownership_nonce === ownershipNonce);
    if (!jobMatches || !runMatches || !workspaceMatches || !nonceMatches) {
      throw commandError("run_mismatch", `tab is not owned by Yoetz job ${jobId || "(unknown)"}, run ${runId}, workspace ${workspaceId || "(unknown)"}`);
    }
  }
  if (adapter.recipe !== "chatgpt") {
    throw commandError("unsupported_recipe", `dump_picker_html is ChatGPT-only; recipe ${JSON.stringify(adapter.recipe)} rejected before side effects`, {
      phase: "profile",
      side_effect_started: false
    });
  }
  // Do not write into a live job's tab: a recipe mid model_selection would
  // have its fail-closed reverification aborted by the dump's pointerdown on
  // the pill + Escape. Accept only acknowledged tombstone jobs (not in
  // activeJobs), or an explicit opt-in flag for a live job.
  if (jobIsLiveInTab(jobId, options) && !options.allow_live_job) {
    throw commandError("live_job_conflict", `dump_picker_html refused on a live job ${jobId}; pass --allow-live-job to opt in`, {
      phase: "profile",
      side_effect_started: false
    });
  }
  // --select-model changes the model, so it never runs on a live job's tab,
  // whatever --allow-live-job says.
  if (options.select_model === true && jobIsLiveInTab(jobId, options)) {
    throw commandError("live_job_conflict", `dump_picker_html --select-model refused on a live job ${jobId}`, {
      phase: "profile",
      side_effect_started: false
    });
  }
  const { findModelButton } = await import(chrome.runtime.getURL("src/chatgpt-dom.js"));
  const { serializePickerMenu } = await import(chrome.runtime.getURL("src/picker-serializer.js"));
  const { manualHandoffContext, classifyManualHandoff, configureModelState } = await domHelpers(options.recipe);
  // --select-model: run the recipe's own model selection (no upload, no
  // send) before the capture, so a picker fix is verified on an account where
  // a full recipe run must not send.
  const selection = options.select_model === true
    ? await configureModelState(document, {})
    : null;

  // Classify the page state so a picker-not-mounted failure names the real
  // cause (challenge / login / rate_limited) instead of a misleading
  // run_not_found. Falls back to "picker control not found" when the page is
  // an authenticated composer with no picker mounted.
  const pageState = () => {
    const context = manualHandoffContext(document);
    const handoff = classifyManualHandoff({
      url: location.href,
      title: context.title,
      text: context.text
    });
    return handoff?.state ?? "composer_ready";
  };

  let openedByUs = false;
  let html = "";
  // menuOpen uses the root's data-state (a retained closed menu keeps a
  // [role='menu'] mounted with data-state="closed"); falling back to any
  // [role='menu'] would serialize the wrong surface and report
  // opened_by_us=false.
  const menuOpen = () => Boolean(
    document.querySelector('[role="menu"][data-state="open"]')
    || document.querySelector('[data-testid="composer-model-picker-slider-advanced-view"][data-state="open"]')
  );
  try {
    if (!menuOpen()) {
      openedByUs = true;
      await openPickerMenu(findModelButton);
      // The serializer falls back to any [role='menu'], so a retained closed
      // menu could be captured silently. Assert the surface is actually open
      // after we opened it; otherwise fail with picker_not_open.
      if (!menuOpen()) {
        throw commandError(
          "picker_not_open",
          `dump_picker_html opened the model pill but the picker surface did not reach data-state=open (page_state=${pageState()})`,
          {
            phase: "profile",
            side_effect_started: false,
            page_state: pageState()
          }
        );
      }
    }
    html = serializePickerMenu(document);
  } catch (error) {
    if (error?.code === "picker_not_open") {
      throw error;
    }
    throw commandError(
      "picker_not_mounted",
      `dump_picker_html found no open ChatGPT model picker on this tab (page_state=${pageState()}): ${error?.message ?? error}`,
      {
        phase: "profile",
        side_effect_started: false,
        page_state: pageState()
      }
    );
  }
  let closedAfterDump = null;
  if (openedByUs) {
    // Escape does not always close the picker (field run 20260906T124313Z
    // failed model_picker_close_failed with picker_surface_closed=false);
    // re-read the surface after Escape and report the result so the CLI
    // can surface a stale-open capture.
    document.body?.dispatchEvent?.(new KeyboardEvent("keydown", {
      key: "Escape",
      code: "Escape",
      bubbles: true
    }));
    document.body?.dispatchEvent?.(new KeyboardEvent("keyup", {
      key: "Escape",
      code: "Escape",
      bubbles: true
    }));
    await new Promise((resolve) => setTimeout(resolve, 250));
    closedAfterDump = !menuOpen();
  }
  return {
    html,
    bytes: new TextEncoder().encode(html).length,
    opened_by_us: openedByUs,
    closed_after_dump: closedAfterDump,
    selection
  };
}

// Open the model picker exactly as the driver does: activate the composer pill
// with the full pointer sequence, then — for the hybrid picker that keeps a
// collapsed "Select model" view toggle mounted — activate that toggle too.
async function openPickerMenu(findModelButton) {
  const dispatchActivation = (element) => {
    element?.focus?.();
    // Use the real constructors, not their names: `new "PointerEvent"(...)`
    // throws TypeError. The defaultView holds the page's constructors.
    const win = document.defaultView ?? globalThis;
    const constructors = {
      PointerEvent: win.PointerEvent ?? win.Event,
      MouseEvent: win.MouseEvent ?? win.Event
    };
    for (const [type, constructorName, init] of [
      ["pointerdown", "PointerEvent", { button: 0, buttons: 1, pointerId: 1, pointerType: "mouse", isPrimary: true }],
      ["mousedown", "MouseEvent", { button: 0, buttons: 1 }],
      ["pointerup", "PointerEvent", { button: 0, buttons: 0, pointerId: 1, pointerType: "mouse", isPrimary: true }],
      ["mouseup", "MouseEvent", { button: 0, buttons: 0 }],
      ["click", "MouseEvent", { button: 0, buttons: 0, detail: 1 }]
    ]) {
      const Constructor = constructors[constructorName] ?? win.Event;
      element?.dispatchEvent?.(new Constructor(type, { bubbles: true, cancelable: true, composed: true, ...init }));
    }
  };
  const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
  const pill = findModelButton(document);
  if (!pill) {
    throw commandError("model_pill_not_found", "no ChatGPT model composer pill found to open the picker", {
      phase: "profile",
      side_effect_started: true
    });
  }
  dispatchActivation(pill);
  await wait(900);
  const selectModelToggle = Array.from(document.querySelectorAll('[role="menuitem"]'))
    .find((node) => String(node.getAttribute?.("aria-label") ?? "").toLowerCase() === "select model");
  if (selectModelToggle && selectModelToggle.getAttribute("aria-expanded") !== "true") {
    dispatchActivation(selectModelToggle);
    await wait(900);
  }
}

async function authProbe(recipe) {
  const adapter = await siteAdapter(recipe);
  const {
    classifyManualHandoff,
    getPageText,
    manualHandoffContext
  } = await domHelpers(recipe);
  const text = getPageText(document);
  const handoffContext = manualHandoffContext(document);
  const handoff = classifyManualHandoff({
    url: location.href,
    title: handoffContext.title,
    text: handoffContext.text
  });
  const authenticated = !handoff && handoffContext.authenticated;
  const status = handoff?.state ?? (authenticated ? "authenticated" : "authentication_unknown");
  return {
    status,
    authenticated,
    manual_handoff: handoff,
    message: handoff?.message
      ?? (authenticated
        ? `${adapter.displayName} authenticated in this Chrome profile`
        : `${adapter.displayName} authentication could not be confirmed because its composer is not visible`),
    url: location.href,
    title: document.title,
    text_chars: text.length
  };
}

async function probe(recipe) {
  const adapter = await siteAdapter(recipe);
  const { getPageText } = adapter.dom;
  return {
    recipe: adapter.recipe,
    capabilities: [
      NATIVE_JOB_COMMANDS_CAPABILITY,
      ...(adapter.recipe === "chatgpt"
        ? [CHATGPT_CLICK_BOUND_SEND_RECEIPT_CAPABILITY]
        : [])
    ],
    content_script_build: contentScriptBuild(),
    content_script_instance_id: CONTENT_SCRIPT_INSTANCE_ID,
    url: location.href,
    title: document.title,
    text: getPageText(document).slice(0, 2000)
  };
}

async function bindJob(job) {
  const adapter = await siteAdapter(job);
  const { markOwnership, parseOwnedWindowName } = await domHelpers(job);
  const bindDetail = job.status === "waiting_for_file"
    ? { phase: "upload", side_effect_started: false }
    : { phase: "wait_response", side_effect_started: true };
  const parsed = parseOwnedWindowName(window.name);
  if (!ownershipMarkerMatchesJob(parsed, job)) {
    throw commandError(
      "ownership_lost",
      `tab ownership marker mismatch for job ${job.job_id}`,
      bindDetail
    );
  }
  const urlRunId = runIdFromUrl(location.href);
  if (urlRunId && urlRunId !== job.run_id) {
    throw commandError(
      "ownership_lost",
      `tab URL ownership marker mismatch for job ${job.job_id}`,
      bindDetail
    );
  }
  const conversationId = adapter.conversationIdFromUrl(location.href);
  const expectedConversationId = expectedConversationIdForJob(job);
  if (expectedConversationId
      && conversationId !== expectedConversationId
      && !isExpectedConversationIdAssignment(job, adapter, expectedConversationId, conversationId)) {
    throw commandError(
      "conversation_changed",
      `tab moved from ${adapter.displayName} conversation ${expectedConversationId} to ${conversationId ?? "(none)"}`,
      {
        ...bindDetail,
        requested_conversation_id: expectedConversationId,
        current_conversation_id: conversationId
      }
    );
  }
  markOwnership(document, job);
  activeJobs.set(job.job_id, { ...job, prepare_complete: true });
  return {
    rebound: true,
    url: location.href,
    title: document.title,
    window_name: window.name
  };
}

async function verifyJobOwnership(job) {
  const adapter = await siteAdapter(job);
  const { parseOwnedWindowName } = adapter.dom;
  const parsed = parseOwnedWindowName(window.name);
  const urlRunId = runIdFromUrl(location.href);
  const expectedOrigin = new URL(adapter.homeUrl).origin;
  const currentOrigin = new URL(location.href).origin;
  if (currentOrigin !== expectedOrigin || !adapter.isAllowedTabUrl(location.href)) {
    throw commandError(
      "ownership_unverified",
      "tab origin is not an allowed " + adapter.displayName + " page",
      {
        phase: "upload",
        side_effect_started: false,
        expected_origin: expectedOrigin,
        current_origin: currentOrigin,
        current_url: location.href
      }
    );
  }
  if (!ownershipMarkerMatchesJob(parsed, job)) {
    throw commandError(
      "ownership_unverified",
      "tab durable ownership marker does not match the requested job",
      {
        phase: "upload",
        side_effect_started: false,
        expected_job_id: job?.job_id ?? null,
        expected_run_id: job?.run_id ?? null,
        current_ownership: parsed,
        current_url: location.href
      }
    );
  }
  if (urlRunId && urlRunId !== job.run_id) {
    throw commandError(
      "ownership_unverified",
      "tab URL ownership marker does not match the requested run",
      {
        phase: "upload",
        side_effect_started: false,
        expected_run_id: job?.run_id ?? null,
        current_url_run_id: urlRunId,
        current_url: location.href
      }
    );
  }
  const expectedConversationId = expectedConversationIdForJob(job);
  const currentConversationId = adapter.conversationIdFromUrl(location.href);
  if (expectedConversationId
      && currentConversationId !== expectedConversationId
      && !isExpectedConversationIdAssignment(job, adapter, expectedConversationId, currentConversationId)) {
    throw commandError(
      "ownership_unverified",
      "tab conversation does not match the requested job conversation",
      {
        phase: "upload",
        side_effect_started: false,
        requested_conversation_id: expectedConversationId,
        current_conversation_id: currentConversationId,
        current_url: location.href
      }
    );
  }
  return {
    owned: true,
    job_id: job.job_id,
    run_id: job.run_id,
    ...(job.workspace_id != null ? { workspace_id: job.workspace_id } : {}),
    ...(job.ownership_nonce != null ? { ownership_nonce: job.ownership_nonce } : {}),
    origin: currentOrigin,
    window_name: window.name,
    url: location.href
  };
}

function ownershipMarkerMatchesJob(parsed, job) {
  return parsed?.job_id === job?.job_id
    && parsed?.run_id === job?.run_id
    && (job?.workspace_id == null || parsed?.workspace_id === job.workspace_id)
    && (job?.ownership_nonce == null || parsed?.ownership_nonce === job.ownership_nonce);
}

function assertJobOwnership(job, parseOwnedWindowName, options = {}) {
  const phase = options.phase ?? "upload";
  const sideEffectStarted = options.side_effect_started === true;
  const parsed = parseOwnedWindowName(window.name);
  const active = activeJobs.get(job.job_id);
  if (!active?.prepare_complete) {
    throw new Error(`job ${job.job_id} is not active in this tab`);
  }
  if (!ownershipMarkerMatchesJob(parsed, job)) {
    throw new Error(`tab ownership marker mismatch for job ${job.job_id}`);
  }
  if (options.requireConversation) {
    const actualConversationId = options.adapter.conversationIdFromUrl(location.href);
    if (actualConversationId === options.requireConversation) {
      return;
    }
    const code = actualConversationId ? "conversation_changed" : "conversation_not_loaded";
    throw commandError(
      code,
      `job ${job.job_id} expected ${options.adapter.displayName} conversation ${options.requireConversation}, current conversation is ${actualConversationId ?? "(none)"}`,
      {
        phase,
        side_effect_started: sideEffectStarted,
        requested_conversation_id: options.requireConversation,
        current_conversation_id: actualConversationId
      }
    );
  }
  if (options.requireFresh && options.adapter.isConversationUrl(location.href)) {
    throw commandError("fresh_chat_lost", `job ${job.job_id} is no longer on a fresh ${options.adapter.displayName} page`, {
      phase,
      side_effect_started: sideEffectStarted
    });
  }
}

function ownershipOptionsForJob(job, phase, adapter) {
  const conversationId = conversationIdForJob(job);
  const sideEffectStarted = phase === "send" || phase === "wait_response";
  return conversationId
    ? { adapter, requireConversation: conversationId, phase, side_effect_started: sideEffectStarted }
    : { adapter, requireFresh: true, phase, side_effect_started: sideEffectStarted };
}

function assertUrlRunMarker(job) {
  const urlRunId = runIdFromUrl(location.href);
  if (urlRunId !== job.run_id) {
    throw commandError("run_mismatch", `tab is not owned by Yoetz run ${job.run_id}`, {
      phase: "upload",
      side_effect_started: false
    });
  }
}

function conversationIdForJob(job) {
  return String(job?.conversation_id ?? "").trim() || null;
}

function expectedConversationIdForJob(job) {
  return String(job?.expected_conversation_id ?? job?.submitted_conversation_id ?? job?.conversation_id ?? "").trim() || null;
}

function isExpectedConversationIdAssignment(job, adapter, expectedConversationId, currentConversationId) {
  return Boolean(adapter.isExpectedConversationIdAssignment?.(
    job,
    expectedConversationId,
    currentConversationId
  ));
}

function conversationLoadOptionsForJob(job) {
  const options = {};
  const timeoutMs = Number(job?.upload_timeout_ms);
  if (Number.isFinite(timeoutMs) && timeoutMs > 0) {
    options.timeoutMs = timeoutMs;
  }
  const intervalMs = Number(job?.upload_interval_ms);
  if (Number.isFinite(intervalMs) && intervalMs > 0) {
    options.intervalMs = intervalMs;
  }
  return options;
}

async function domHelpers(jobOrRecipe) {
  return (await siteAdapter(jobOrRecipe)).dom;
}

async function siteAdapter(jobOrRecipe) {
  const requested = typeof jobOrRecipe === "string"
    ? jobOrRecipe
    : jobOrRecipe?.recipe;
  const recipe = requested == null ? "chatgpt" : requested;
  const modulePath = typeof recipe === "string" ? siteAdapterModules[recipe] : null;
  if (!modulePath) {
    throw commandError(
      "unsupported_recipe",
      `recipe ${JSON.stringify(recipe)} is not available in this content-script build; rejected before side effects`,
      { phase: "profile", side_effect_started: false }
    );
  }
  if (!siteAdapterPromises.has(recipe)) {
    siteAdapterPromises.set(recipe, import(chrome.runtime.getURL(modulePath)));
  }
  const module = await siteAdapterPromises.get(recipe);
  if (!module?.siteAdapter) {
    throw commandError(
      "unsupported_recipe",
      `recipe ${JSON.stringify(recipe)} did not expose a site adapter; rejected before side effects`,
      { phase: "profile", side_effect_started: false }
    );
  }
  return module.siteAdapter;
}

function base64ToUint8Array(value) {
  const binary = atob(value);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i += 1) {
    bytes[i] = binary.charCodeAt(i);
  }
  return bytes;
}

function commandError(code, message, detail = {}) {
  const error = new Error(message);
  error.code = code;
  error.phase = detail.phase;
  error.side_effect_started = detail.side_effect_started;
  for (const [key, value] of Object.entries({
    ...conversationLocationDetail(code),
    ...detail
  })) {
    if (!(key in error) && value !== undefined) {
      error[key] = value;
    }
  }
  return error;
}

function assertNoBlockingState(classifyBlockingState, detail) {
  const blockingState = classifyBlockingState?.(document, { forceScan: true });
  if (!blockingState) {
    return;
  }
  throw commandError(blockingState.code, blockingState.message, {
    ...blockingState,
    ...detail
  });
}

function conversationLocationDetail(code) {
  if (!String(code ?? "").startsWith("conversation_")) {
    return {};
  }
  return {
    current_url: String(location.href ?? ""),
    current_pathname: String(location.pathname ?? "")
  };
}

function contentScriptBuild() {
  return CONTENT_SCRIPT_BUILD;
}

function cryptoRandomId() {
  const bytes = new Uint8Array(12);
  if (globalThis.crypto?.getRandomValues) {
    globalThis.crypto.getRandomValues(bytes);
  } else {
    for (let index = 0; index < bytes.length; index += 1) {
      bytes[index] = Math.floor(Math.random() * 256);
    }
  }
  return Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join("");
}

function runIdFromUrl(value) {
  try {
    return new URL(value).searchParams.get("_yoetz");
  } catch {
    return null;
  }
}

function errorResponse(error) {
  const response = {
    ok: false,
    error: String(error?.message ?? error)
  };
  if (error?.code) {
    response.code = error.code;
  }
  if (error?.phase) {
    response.phase = error.phase;
  }
  if (typeof error?.side_effect_started === "boolean") {
    response.side_effect_started = error.side_effect_started;
  }
  if (error?.attachment_trace !== undefined) {
    response.attachment_trace = error.attachment_trace;
  }
  for (const key of [
    "state",
    "page_state",
    "provider_message",
    "provider_dom",
    "requested_model",
    "model_selection_status",
    "model_selection_failure_reason",
    "model_selection_error_code",
    "send_committed",
    "content_script_instance_id",
    "expected_content_script_instance_id",
    "content_script_build",
    "expected_content_script_build",
    "content_script_recipe",
    "expected_content_script_recipe",
    "required_content_script_capabilities",
    "requested_conversation_id",
    "current_conversation_id",
    "current_url",
    "current_pathname",
    "surface_failure_reason",
    "surface_state",
    "surface_observed_values",
    "http_status",
    "endpoint_category",
    "retry_after_ms"
  ]) {
    if (error?.[key] !== undefined) {
      response[key] = error[key];
    }
  }
  return response;
}
