//! Shared gemini.google.com contracts for the native-extension Gemini recipe.
//!
//! The Gemini web recipe is native-extension-first (design point 2, revised):
//! when the shared extension is connected and advertises the `gemini` recipe
//! capability, the run is driven by the native DOM driver and fails closed on
//! model/upload/finality proofs. Without the extension (or with an explicit
//! fallback) the legacy agent-browser sequence in `recipes/gemini.yaml` runs as
//! it does on main. This module therefore carries no CDP/devtools DOM-script
//! builders; `ensure_native_transport` is used only where Gemini has no other
//! implementation (the `--gemini` browser auth check), and the rest is the URL /
//! conversation-id / run-id contract shared with the extension payload and
//! `browser_extension_native`. `conversation=` and `--followup` are
//! native-extension-only and refuse with a typed error on other transports, as
//! for Claude.

use anyhow::{anyhow, bail, Result};

use crate::web_recipe::WebConversation;

pub const GEMINI_URL: &str = "https://gemini.google.com/app";

/// Gemini conversation ids are 16 lowercase hex characters, taken from the
/// `/app/<id>` URL segment (captured in the sanitized conversation fixtures).
pub fn conversation_id_from_url(raw: &str) -> Result<String> {
    let raw = raw.trim();
    let prefix = "https://gemini.google.com/app/";
    if !raw.starts_with(prefix) {
        bail!("Gemini conversation URL must use https://gemini.google.com/app/<id>");
    }
    let id = &raw[prefix.len()..];
    if id.contains(['?', '#', '/']) {
        bail!("Gemini conversation URL must not contain a query or fragment");
    }
    Ok(id.to_string())
}

pub fn validate_conversation_id(id: &str) -> Result<()> {
    let valid = id.len() == 16 && id.bytes().all(|b| b.is_ascii_hexdigit());
    if !valid {
        bail!("Gemini conversation id must be 16 hex characters");
    }
    Ok(())
}

pub fn conversation_url(conversation_id: &str) -> String {
    format!("https://gemini.google.com/app/{conversation_id}")
}

pub fn normalize_conversation(raw: &str) -> Result<WebConversation> {
    let raw = raw.trim();
    if raw.is_empty() {
        bail!("Gemini conversation must not be empty");
    }
    let id = if raw.contains("://") {
        conversation_id_from_url(raw)?
    } else {
        raw.to_string()
    };
    validate_conversation_id(&id)?;
    Ok(WebConversation {
        url: conversation_url(&id),
        id,
    })
}

/// `browser check --gemini` runs only on `chrome-extension-native`: Gemini has
/// no CDP auth-check driver, so a CDP transport fails closed with a typed
/// refusal and update instructions. This is the browser auth check only — a
/// fresh `yoetz browser recipe --recipe gemini` run without the extension uses
/// the legacy agent-browser sequence.
pub fn ensure_native_transport(transport: &str) -> Result<()> {
    if transport == "chrome-extension-native" {
        return Ok(());
    }
    Err(anyhow!(GeminiTransportUnsupported {
        transport: transport.to_string(),
    }))
}

#[derive(Debug, thiserror::Error)]
#[error(
    "`browser check --gemini` requires the chrome-extension-native transport, not `{transport}`; \
     Gemini has no CDP auth-check driver. Run `yoetz browser extension update --gemini` so the \
     connected instance advertises Gemini support, then re-run the check."
)]
pub struct GeminiTransportUnsupported {
    transport: String,
}

pub fn generate_run_id() -> String {
    crate::chatgpt_web::generate_run_id()
}

pub fn mark_gemini_url(run_id: &str) -> Result<String> {
    crate::chatgpt_web::validate_run_id(run_id)
        .map_err(|_| anyhow!("invalid Gemini run id `{run_id}`"))?;
    Ok(format!("{GEMINI_URL}?_yoetz={run_id}"))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn normalizes_16_hex_id_and_exact_app_url() {
        let id = "0123456789abcdef";
        for raw in [id, &format!("https://gemini.google.com/app/{id}")] {
            assert_eq!(normalize_conversation(raw).unwrap().id, id);
        }
    }

    #[test]
    fn marker_url_is_run_scoped() {
        let run = "20260718T102228Z_ab12cd";
        assert_eq!(
            mark_gemini_url(run).unwrap(),
            format!("https://gemini.google.com/app?_yoetz={run}")
        );
    }
}
