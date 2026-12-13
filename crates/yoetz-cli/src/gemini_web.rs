//! Shared gemini.google.com contracts for the native-extension Gemini recipe.
//!
//! Gemini checks and recipes require the native extension with Gemini support.

use anyhow::{anyhow, bail, Error as AnyhowError, Result};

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

pub fn ensure_native_transport(transport: &str) -> Result<()> {
    if transport == "chrome-extension-native" {
        return Ok(());
    }
    Err(GeminiTransportUnsupported(format!("requested `{transport}`")).into())
}

#[derive(Debug, thiserror::Error)]
#[error(
    "Gemini requires chrome-extension-native ({0}). Run `yoetz browser extension setup --gemini` \
     or `yoetz browser extension update --gemini` and connect a Gemini-capable instance."
)]
pub struct GeminiTransportUnsupported(pub String);

#[derive(Debug, thiserror::Error)]
#[error(
    "Gemini could not select one Chrome extension instance ({0}). Pass --var extension_instance_id=<id> to select the intended instance."
)]
pub struct GeminiInstanceSelection(pub String);

pub fn recipe_ready_error(error: AnyhowError) -> AnyhowError {
    let message = error.to_string();
    if message.contains("no connected extension instance matched")
        || message.contains("multiple connected extension profiles")
    {
        GeminiInstanceSelection(message).into()
    } else {
        GeminiTransportUnsupported(message).into()
    }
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
    fn selector_error_names_instance_variable_instead_of_setup() {
        let error = recipe_ready_error(anyhow!(
            "chrome-extension-native found multiple connected extension profiles; pass --profile-email=<chrome-profile-email> or --extension-instance-id=<id> (recipe callers can use --var profile_email=<chrome-profile-email> or --var extension_instance_id=<id>) so Yoetz can route the job safely. Connected instances: ext_work, ext_personal"
        ))
        .to_string();
        assert!(error.contains("--var extension_instance_id=<id>"));
        assert!(!error.contains("extension setup"));
    }

    #[test]
    fn duplicate_selected_instance_keeps_reload_advice() {
        let message = "chrome-extension-native found multiple connected extension instances for extension_instance_id=ext_work; reload duplicate extension profiles and retry";
        let error = recipe_ready_error(anyhow!(message)).to_string();
        assert!(error.contains("reload duplicate extension profiles and retry"));
        assert!(!error.contains("Pass --var extension_instance_id"));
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
