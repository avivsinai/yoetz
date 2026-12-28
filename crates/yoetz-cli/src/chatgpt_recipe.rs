//! ChatGPT recipe output types and terminal-fallback phase markers.

use anyhow::Error as AnyhowError;
use serde_json::{json, Value};
use std::path::PathBuf;

use crate::web_recipe::{self, BuiltinWebRecipe};

pub type ChatgptTransportPhase = web_recipe::WebRecipeTransportPhase;
pub type ChatgptModelStrategy = web_recipe::WebModelStrategy;
pub type ChatgptModelSelectionStatus = web_recipe::WebModelSelectionStatus;

pub const CHATGPT_LATEST_CHAT_PRO_MODEL: &str = "gpt-6-pro-chat";

pub(crate) trait AnyhowResultExt<T> {
    fn with_chatgpt_phase(self, phase: ChatgptTransportPhase) -> Result<T, AnyhowError>;
}

impl<T> AnyhowResultExt<T> for Result<T, AnyhowError> {
    fn with_chatgpt_phase(self, phase: ChatgptTransportPhase) -> Result<T, AnyhowError> {
        self.map_err(|err| mark_terminal_fallback_phase(err, phase))
    }
}

pub fn mark_terminal_fallback_phase(err: AnyhowError, phase: ChatgptTransportPhase) -> AnyhowError {
    web_recipe::mark_terminal_fallback_phase(err, BuiltinWebRecipe::Chatgpt, phase)
}

pub fn terminal_fallback_phase(err: &AnyhowError) -> Option<ChatgptTransportPhase> {
    if let Some((BuiltinWebRecipe::Chatgpt, phase)) = web_recipe::terminal_fallback_marker(err) {
        return Some(phase);
    }

    classify_terminal_fallback_phase_message(&format!("{err:#}"))
}

pub(crate) fn classify_terminal_fallback_phase_message(
    message: &str,
) -> Option<ChatgptTransportPhase> {
    let message = message.to_ascii_lowercase();
    // Refused before the run started; the rest quotes how an earlier run ended.
    if message.contains("automatic chrome reattach is disabled") {
        return None;
    }
    const PHASE_NEEDLES: &[(&[&str], ChatgptTransportPhase)] = &[
        (
            &["chatgpt_wait_response"],
            ChatgptTransportPhase::WaitResponse,
        ),
        (
            &["timed out waiting for chatgpt response"],
            ChatgptTransportPhase::WaitResponse,
        ),
        (
            &["chatgpt response timed out"],
            ChatgptTransportPhase::WaitResponse,
        ),
        (
            &["response timed out after", "chatgpt"],
            ChatgptTransportPhase::WaitResponse,
        ),
        (&["chatgpt_wait_upload"], ChatgptTransportPhase::Upload),
        (&["recipe step", "(upload)"], ChatgptTransportPhase::Upload),
        (&["attachment chip for `"], ChatgptTransportPhase::Upload),
        (
            &["file attachment did not finish uploading"],
            ChatgptTransportPhase::Upload,
        ),
        (
            &["could not set chatgpt upload input files"],
            ChatgptTransportPhase::Upload,
        ),
        (
            &["parse attachment upload probe"],
            ChatgptTransportPhase::Upload,
        ),
        (&["upload for `"], ChatgptTransportPhase::Upload),
        (&["chatgpt_send"], ChatgptTransportPhase::Send),
        (&["chatgpt send button"], ChatgptTransportPhase::Send),
        (&["chatgpt send click"], ChatgptTransportPhase::Send),
        (
            &["missing assistant baseline in chatgpt send payload"],
            ChatgptTransportPhase::Send,
        ),
        (
            &["unexpected chatgpt send status"],
            ChatgptTransportPhase::Send,
        ),
        // The text of `WebRecipeTerminalFallbackError`, for an error whose type
        // was lost: a live-attach daemon older than this CLI, or a CDP failure
        // that wraps the marked error.
        (
            &["chatgpt upload phase failed after browser side effects"],
            ChatgptTransportPhase::Upload,
        ),
        (
            &["chatgpt send phase failed after browser side effects"],
            ChatgptTransportPhase::Send,
        ),
        (
            &["chatgpt wait_response phase failed after browser side effects"],
            ChatgptTransportPhase::WaitResponse,
        ),
        (
            &["chatgpt post_completion phase failed after browser side effects"],
            ChatgptTransportPhase::PostCompletion,
        ),
    ];

    for (needles, phase) in PHASE_NEEDLES {
        if needles.iter().all(|needle| message.contains(needle)) {
            return Some(*phase);
        }
    }

    None
}

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum ChatgptDeliveryMode {
    FileUpload,
    Paste,
}

impl ChatgptDeliveryMode {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::FileUpload => "file_upload",
            Self::Paste => "paste",
        }
    }
}

#[derive(Clone, Debug, Eq, PartialEq)]
pub struct ChatgptRecipeSpec {
    pub bundle_path: Option<PathBuf>,
    /// Extra files uploaded after `bundle_path`, in order (`--attach`).
    pub attach_paths: Vec<PathBuf>,
    pub model: String,
    pub model_strategy: ChatgptModelStrategy,
    pub prompt: String,
    pub browser_context_id: Option<String>,
    pub profile_email: Option<String>,
    pub extension_instance_id: Option<String>,
    pub extension_profile_id: Option<String>,
    pub conversation_id: Option<String>,
    pub run_id: String,
    pub wait_timeout_ms: u64,
    pub wait_interval_ms: u64,
    pub upload_timeout_ms: u64,
    pub send_timeout_ms: u64,
    pub close_tab_on_complete: bool,
}

#[derive(Clone, Debug, Default, Eq, PartialEq)]
pub struct ChatgptRecipeDiagnostics {
    pub extraction_method: Option<String>,
    pub completion_reason: Option<String>,
    pub finality_anchor: Option<String>,
    pub stable_for_ms: Option<u64>,
    pub assistant_turn_count: Option<u64>,
    pub copy_button_count: Option<u64>,
    /// Backend `data-message-model-slug` from the assistant turn (e.g.
    /// `gpt-5.6-sol-wm`). Captured for observability; it must NOT overwrite the
    /// picker-proven `model_used` label (see service-worker.js completeJobWithExtraction).
    pub model_slug: Option<String>,
    /// yz-yri: backend conversation-API metadata receipt from the assistant
    /// turn: sorted metadata key names plus short scalar values of model/effort
    /// keys. Observability only; never changes model_used or selection.
    pub model_metadata: Option<Value>,
}

#[derive(Clone, Debug, Eq, PartialEq)]
pub struct ChatgptRecipeOutput {
    pub transport: String,
    pub backend: String,
    pub response: String,
    pub model_strategy: ChatgptModelStrategy,
    pub model_used: Option<String>,
    pub model_selection_status: ChatgptModelSelectionStatus,
    pub final_model_selection: Option<Value>,
    pub warnings: Vec<String>,
    pub fallback_used: bool,
    pub delivery_mode: ChatgptDeliveryMode,
    pub auto_paste_fallback: bool,
    pub conversation_id: Option<String>,
    pub conversation_url: Option<String>,
    pub diagnostics: ChatgptRecipeDiagnostics,
}

impl ChatgptRecipeDiagnostics {
    fn thinking_effort(&self) -> Option<&str> {
        self.model_metadata
            .as_ref()?
            .pointer("/values/thinking_effort")?
            .as_str()
    }
}

impl ChatgptRecipeOutput {
    pub fn to_value(&self) -> Value {
        json!({
            "status": "ok",
            "transport": self.transport,
            "backend": self.backend,
            "response": self.response,
            "model_strategy": self.model_strategy,
            "model_used": self.model_used,
            "model_selection_status": self.model_selection_status,
            "final_model_selection": self.final_model_selection,
            "warnings": self.warnings,
            "fallback_used": self.fallback_used,
            "delivery_mode": self.delivery_mode.as_str(),
            "auto_paste_fallback": self.auto_paste_fallback,
            "conversation_id": self.conversation_id,
            "conversation_url": self.conversation_url,
            "extraction_method": self.diagnostics.extraction_method,
            "completion_reason": self.diagnostics.completion_reason,
            "finality_anchor": self.diagnostics.finality_anchor,
            "stable_for_ms": self.diagnostics.stable_for_ms,
            "assistant_turn_count": self.diagnostics.assistant_turn_count,
            "copy_button_count": self.diagnostics.copy_button_count,
            "model_slug": self.diagnostics.model_slug,
            "thinking_effort": self.diagnostics.thinking_effort(),
            "model_metadata": self.diagnostics.model_metadata,
        })
    }

    pub fn to_recipe_complete_event(&self) -> Value {
        json!({
            "type": "recipe_complete",
            "transport": self.transport,
            "backend": self.backend,
            "response": self.response,
            "model_strategy": self.model_strategy,
            "model_used": self.model_used,
            "model_selection_status": self.model_selection_status,
            "final_model_selection": self.final_model_selection,
            "warnings": self.warnings,
            "fallback_used": self.fallback_used,
            "delivery_mode": self.delivery_mode.as_str(),
            "auto_paste_fallback": self.auto_paste_fallback,
            "conversation_id": self.conversation_id,
            "conversation_url": self.conversation_url,
            "extraction_method": self.diagnostics.extraction_method,
            "completion_reason": self.diagnostics.completion_reason,
            "finality_anchor": self.diagnostics.finality_anchor,
            "stable_for_ms": self.diagnostics.stable_for_ms,
            "assistant_turn_count": self.diagnostics.assistant_turn_count,
            "copy_button_count": self.diagnostics.copy_button_count,
            "model_slug": self.diagnostics.model_slug,
            "thinking_effort": self.diagnostics.thinking_effort(),
            "model_metadata": self.diagnostics.model_metadata,
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use anyhow::anyhow;

    #[test]
    fn chatgpt_recipe_output_serializes_standard_contract() {
        let output = ChatgptRecipeOutput {
            transport: "dev-browser".to_string(),
            backend: "dev-browser".to_string(),
            response: "ok".to_string(),
            model_strategy: ChatgptModelStrategy::Select,
            model_used: Some("Latest Pro".to_string()),
            model_selection_status: ChatgptModelSelectionStatus::Selected,
            final_model_selection: None,
            warnings: vec!["fallback".to_string()],
            fallback_used: true,
            delivery_mode: ChatgptDeliveryMode::Paste,
            auto_paste_fallback: true,
            conversation_id: Some("conv-123".to_string()),
            conversation_url: Some("https://chatgpt.com/c/conv-123".to_string()),
            diagnostics: ChatgptRecipeDiagnostics {
                extraction_method: Some("copy_scope_dom_fallback".to_string()),
                completion_reason: Some("copy_button".to_string()),
                finality_anchor: Some("dom_only".to_string()),
                stable_for_ms: Some(5000),
                assistant_turn_count: Some(2),
                copy_button_count: Some(1),
                model_slug: Some("gpt-6.3-astra-wm".to_string()),
                model_metadata: Some(json!({
                    "keys": ["model_slug", "thinking_effort"],
                    "values": {"model_slug": "gpt-6.3-astra-wm", "thinking_effort": "ultra"}
                })),
            },
        };

        let payload = output.to_value();
        assert_eq!(payload["status"], "ok");
        assert_eq!(payload["thinking_effort"], "ultra");
        assert_eq!(payload["transport"], "dev-browser");
        assert_eq!(payload["backend"], "dev-browser");
        assert_eq!(payload["response"], "ok");
        assert_eq!(payload["model_strategy"], "select");
        assert_eq!(payload["model_used"], "Latest Pro");
        assert_eq!(payload["model_selection_status"], "selected");
        assert_eq!(payload["warnings"], json!(["fallback"]));
        assert_eq!(payload["fallback_used"], true);
        assert_eq!(payload["delivery_mode"], "paste");
        assert_eq!(payload["auto_paste_fallback"], true);
        assert_eq!(payload["conversation_id"], "conv-123");
        assert_eq!(
            payload["conversation_url"],
            "https://chatgpt.com/c/conv-123"
        );
        assert_eq!(payload["extraction_method"], "copy_scope_dom_fallback");
        assert_eq!(payload["completion_reason"], "copy_button");
        assert_eq!(payload["finality_anchor"], "dom_only");
        assert_eq!(payload["stable_for_ms"], 5000);
        assert_eq!(payload["assistant_turn_count"], 2);
        assert_eq!(payload["copy_button_count"], 1);

        let event = output.to_recipe_complete_event();
        assert_eq!(event["thinking_effort"], "ultra");
        assert_eq!(event["conversation_id"], "conv-123");
        assert_eq!(event["conversation_url"], "https://chatgpt.com/c/conv-123");
        assert_eq!(event["extraction_method"], "copy_scope_dom_fallback");
        assert_eq!(event["completion_reason"], "copy_button");
        assert_eq!(event["finality_anchor"], "dom_only");
        assert_eq!(event["stable_for_ms"], 5000);
        assert_eq!(event["assistant_turn_count"], 2);
        assert_eq!(event["copy_button_count"], 1);
    }

    #[test]
    fn terminal_fallback_phase_reads_typed_marker() {
        let err = mark_terminal_fallback_phase(anyhow!("send failed"), ChatgptTransportPhase::Send);

        assert_eq!(
            terminal_fallback_phase(&err),
            Some(ChatgptTransportPhase::Send)
        );
    }

    #[test]
    fn terminal_fallback_phase_classifies_upload_send_and_wait_messages() {
        let cases = [
            (
                anyhow!("recipe step 7 (upload) failed: agent-browser failed"),
                ChatgptTransportPhase::Upload,
            ),
            (
                anyhow!("recipe step 8 (chatgpt_send) failed: ChatGPT send button never became enabled after typing"),
                ChatgptTransportPhase::Send,
            ),
            (
                anyhow!("recipe step 9 (chatgpt_wait_response) failed: timed out waiting for ChatGPT response"),
                ChatgptTransportPhase::WaitResponse,
            ),
            // As a live-attach daemon older than the client sends it: text only.
            (
                anyhow!("ChatGPT wait_response phase failed after browser side effects; automatic transport fallback is disabled: ChatGPT response did not complete within 1000ms"),
                ChatgptTransportPhase::WaitResponse,
            ),
        ];

        for (err, expected) in cases {
            assert_eq!(terminal_fallback_phase(&err), Some(expected));
        }
    }

    #[test]
    fn terminal_fallback_phase_does_not_classify_pre_delivery_errors() {
        let err = anyhow!("recipe step 3 (chatgpt_select_model) failed: model selector not found");

        assert_eq!(terminal_fallback_phase(&err), None);

        // The daemon refuses a new run and quotes how the previous one ended.
        let err = anyhow!("automatic Chrome reattach is disabled for live-attach target `t` because endpoint `e` previously failed: ChatGPT wait_response phase failed after browser side effects; automatic transport fallback is disabled");

        assert_eq!(terminal_fallback_phase(&err), None);
    }
}
