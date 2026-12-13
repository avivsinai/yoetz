//! Gemini recipe contract and preflight policy.
//!
//! The Gemini web recipe is native-extension-first: when the connected
//! extension advertises `gemini`, the DOM driver
//! (`extensions/chatgpt-native/src/gemini-dom.js`, site adapter
//! `src/sites/gemini.js`) runs and fails closed on proofs. Without it, the
//! legacy agent-browser sequence in `recipes/gemini.yaml` runs as on main;
//! Gemini has no CDP driver. `conversation=` and `--followup` are native-only.
//! This module owns the spec, output shape and the model policy string shared
//! with the extension payload.

use serde_json::{json, Value};
use std::path::PathBuf;

use crate::web_recipe::WebModelSelectionStatus;

/// The only model the Gemini recipe targets: the "Deeper analysis" row (4 Neon)
/// with thinking level High. Matches `DEFAULT_MODEL` in `src/sites/gemini.js`.
pub const GEMINI_MODEL: &str = "neon-high";
/// The model-used string surfaced when the picker re-read proves Neon+High.
pub const GEMINI_REPORTED_MODEL: &str = "Neon High";

#[derive(Clone, Debug, Eq, PartialEq)]
pub struct GeminiRecipeSpec {
    pub bundle_path: Option<PathBuf>,
    /// Extra files uploaded after `bundle_path`, in order (`--attach`).
    pub attach_paths: Vec<PathBuf>,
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
    pub attachment_stall_timeout_ms: u64,
    pub send_timeout_ms: u64,
    pub close_tab_on_complete: bool,
    pub warnings: Vec<String>,
}

#[derive(Clone, Debug, Eq, PartialEq)]
pub struct GeminiRecipeOutput {
    pub transport: String,
    pub backend: String,
    pub response: String,
    pub model_used: Option<String>,
    pub model_selection_status: WebModelSelectionStatus,
    pub warnings: Vec<String>,
    pub warning_details: Vec<Value>,
    pub fallback_used: bool,
    pub conversation_id: Option<String>,
    pub conversation_url: Option<String>,
    pub run_id: String,
    pub elapsed_ms: u64,
}

impl GeminiRecipeOutput {
    pub fn to_value(&self) -> Value {
        let warnings = self
            .warnings
            .iter()
            .cloned()
            .map(Value::String)
            .chain(self.warning_details.iter().cloned())
            .collect::<Vec<_>>();
        json!({
            "status": "ok",
            "transport": self.transport,
            "backend": self.backend,
            "response": self.response,
            "model_strategy": "select",
            "model_used": self.model_used,
            "model_selection_status": self.model_selection_status,
            "warnings": warnings,
            "fallback_used": self.fallback_used,
            "delivery_mode": "file_upload",
            "auto_paste_fallback": false,
            "conversation_id": self.conversation_id,
            "conversation_url": self.conversation_url,
            "run_id": self.run_id,
            "elapsed_ms": self.elapsed_ms,
        })
    }

    pub fn to_recipe_complete_event(&self) -> Value {
        let mut value = self.to_value();
        value["type"] = Value::String("recipe_complete".to_string());
        value
            .as_object_mut()
            .expect("output is an object")
            .remove("status");
        value
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn gemini_recipe_output_keeps_conversation_url_at_top_level() {
        let output = GeminiRecipeOutput {
            transport: "chrome-extension-native".to_string(),
            backend: "chrome-extension-native".to_string(),
            response: "done".to_string(),
            model_used: Some(GEMINI_REPORTED_MODEL.to_string()),
            model_selection_status: WebModelSelectionStatus::Selected,
            warnings: Vec::new(),
            warning_details: Vec::new(),
            fallback_used: false,
            conversation_id: Some("0123456789abcdef".to_string()),
            conversation_url: Some("https://gemini.google.com/app/0123456789abcdef".to_string()),
            run_id: "run-gemini".to_string(),
            elapsed_ms: 42,
        };

        let payload = output.to_value();

        assert_eq!(
            payload["conversation_url"],
            "https://gemini.google.com/app/0123456789abcdef"
        );
        assert_eq!(payload["model_used"], GEMINI_REPORTED_MODEL);
    }
}
