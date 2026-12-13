use anyhow::{anyhow, Context, Result};
use std::env;

use yoetz_core::config::Config;

pub mod agy;
pub mod claude;
pub mod codex;
pub mod cursor;
pub mod gemini;
pub mod openai;
pub mod process;

#[derive(Debug, Clone)]
pub struct ProviderAuth {
    pub base_url: String,
    pub api_key: String,
}

pub fn resolve_provider_auth(config: &Config, provider: &str) -> Result<ProviderAuth> {
    let provider_cfg = config.providers.get(provider);

    let base_url = provider_cfg
        .and_then(|p| p.base_url.clone())
        .or_else(|| default_base_url(provider))
        .ok_or_else(|| anyhow!("base_url not found for provider {provider}"))?;

    let api_key_env = provider_cfg
        .and_then(|p| p.api_key_env.clone())
        .or_else(|| default_api_key_env(provider))
        .ok_or_else(|| anyhow!("api_key_env not configured for provider {provider}"))?;

    let api_key =
        env::var(&api_key_env).with_context(|| format!("missing env var {api_key_env}"))?;

    Ok(ProviderAuth { base_url, api_key })
}

pub fn default_base_url(provider: &str) -> Option<String> {
    match provider {
        "openrouter" => Some("https://openrouter.ai/api/v1".to_string()),
        "openai" => Some("https://api.openai.com/v1".to_string()),
        "gemini" => Some("https://generativelanguage.googleapis.com/v1beta".to_string()),
        _ => None,
    }
}

pub fn default_api_key_env(provider: &str) -> Option<String> {
    match provider {
        "openrouter" => Some("OPENROUTER_API_KEY".to_string()),
        "openai" => Some("OPENAI_API_KEY".to_string()),
        "litellm" => Some("LITELLM_API_KEY".to_string()),
        "gemini" => Some("GEMINI_API_KEY".to_string()),
        _ => None,
    }
}

/// Split a local-CLI model id `<model>[:<effort>]` into its model and effort.
/// Only a suffix of lowercase letters is an effort, so an id with its own
/// colon, such as `provider.model-v1:0`, stays whole.
pub(crate) fn split_model_effort(model: &str) -> (&str, Option<&str>) {
    match model.rsplit_once(':') {
        Some((name, effort))
            if !name.is_empty()
                && !effort.is_empty()
                && effort.bytes().all(|byte| byte.is_ascii_lowercase()) =>
        {
            (name, Some(effort))
        }
        _ => (model, None),
    }
}

#[cfg(test)]
mod tests {
    use super::split_model_effort;

    #[test]
    fn split_model_effort_takes_only_a_lowercase_word_after_the_last_colon() {
        assert_eq!(split_model_effort("fable:max"), ("fable", Some("max")));
        assert_eq!(split_model_effort("fable"), ("fable", None));
        assert_eq!(split_model_effort("model-v1:0"), ("model-v1:0", None));
        assert_eq!(split_model_effort(":max"), (":max", None));
        assert_eq!(split_model_effort("fable:"), ("fable:", None));
    }
}
