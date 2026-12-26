use anyhow::{anyhow, Result};
use std::collections::HashMap;

use crate::{fuzzy, providers};
use crate::{
    maybe_write_output, registry, AppContext, ModelsArgs, ModelsCommand, ModelsFrontierArgs,
    ModelsListArgs, ModelsResolveArgs,
};
use yoetz_core::output::{write_json, write_jsonl, OutputFormat};
use yoetz_core::registry::ModelRegistry;

pub(crate) async fn handle_models(
    ctx: &AppContext,
    args: ModelsArgs,
    format: OutputFormat,
) -> Result<()> {
    match args.command {
        ModelsCommand::List(list_args) => {
            if list_args
                .provider
                .as_deref()
                .is_some_and(|provider| provider.eq_ignore_ascii_case("claude"))
            {
                return Err(anyhow!(
                    "Claude Code CLI has no model listing; pass --model <model>[:<effort>]"
                ));
            }
            let local_cli_provider = list_args.provider.as_deref().and_then(|provider| {
                if provider.eq_ignore_ascii_case("cursor") {
                    Some("cursor")
                } else if provider.eq_ignore_ascii_case("agy") {
                    Some("agy")
                } else if provider.eq_ignore_ascii_case("codex") {
                    Some("codex")
                } else {
                    None
                }
            });
            let registry = if let Some(provider) = local_cli_provider {
                local_cli_registry(ctx, provider).await?
            } else {
                registry::load_registry_with_auto_sync(&ctx.client, &ctx.config)
                    .await?
                    .unwrap_or_default()
                    .with_inferred_tiers()
            };
            let filtered = if local_cli_provider.is_some() {
                filter_local_cli_registry(&registry, &list_args)
            } else {
                filter_registry(&registry, &list_args)
            };
            maybe_write_output(ctx, &filtered)?;
            match format {
                OutputFormat::Json => write_json(&filtered),
                OutputFormat::Jsonl => write_jsonl("models_list", &filtered),
                OutputFormat::Text | OutputFormat::Markdown => {
                    for model in &filtered.models {
                        let provider = model.provider.as_deref().unwrap_or("-");
                        let tier_str = model.tier.map(|t| t.to_string()).unwrap_or_default();
                        if tier_str.is_empty() {
                            println!("{:<14}{}", provider, model.id);
                        } else {
                            println!("{:<14}{:<43}{}", provider, model.id, tier_str);
                        }
                    }
                    Ok(())
                }
            }
        }
        ModelsCommand::Sync => {
            // A corrupt cache has no rows to keep; the sync replaces it.
            let cached = registry::load_registry_cache().ok().flatten();
            let fetch =
                registry::fetch_registry(&ctx.client, &ctx.config, cached.as_ref(), None).await?;
            let path = registry::save_registry_cache(&fetch.registry)?;
            let payload = serde_json::json!({
                "saved_to": path,
                "model_count": fetch.registry.models.len(),
                "warnings": fetch.warnings,
            });
            maybe_write_output(ctx, &payload)?;
            match format {
                OutputFormat::Json => write_json(&payload),
                OutputFormat::Jsonl => write_jsonl("models_sync", &payload),
                OutputFormat::Text | OutputFormat::Markdown => {
                    println!(
                        "Saved {} models to {}",
                        fetch.registry.models.len(),
                        path.display()
                    );
                    if !fetch.warnings.is_empty() {
                        eprintln!("Warnings:");
                        for warning in &fetch.warnings {
                            eprintln!("- {warning}");
                        }
                    }
                    Ok(())
                }
            }?;
            if fetch.all_failed {
                return Err(anyhow!(
                    "no model source could be read, so the registry has no new models: {}",
                    fetch.warnings.join("; ")
                ));
            }
            Ok(())
        }
        ModelsCommand::Resolve(resolve_args) => handle_resolve(ctx, resolve_args, format).await,
        ModelsCommand::Frontier(frontier_args) => handle_frontier(ctx, frontier_args, format).await,
    }
}

fn filter_local_cli_registry(registry: &ModelRegistry, args: &ModelsListArgs) -> ModelRegistry {
    let Some(search) = args.search.as_deref() else {
        return registry.clone();
    };
    let needle = normalize_local_cli_search(search);
    let mut filtered = ModelRegistry::default();
    filtered.models = registry
        .models
        .iter()
        .filter(|model| normalize_local_cli_search(&model.id).contains(&needle))
        .cloned()
        .collect();
    filtered.rebuild_index();
    filtered
}

fn normalize_local_cli_search(value: &str) -> String {
    value
        .chars()
        .filter(|character| character.is_ascii_alphanumeric())
        .flat_map(char::to_lowercase)
        .collect()
}

async fn local_cli_registry(ctx: &AppContext, provider: &str) -> Result<ModelRegistry> {
    let ids: Vec<String> = match provider {
        "cursor" => providers::cursor::list_models(ctx.timeout_duration, &ctx.cursor_discovery)
            .await?
            .into_iter()
            .map(|model| model.id)
            .collect(),
        "agy" => providers::agy::list_models(ctx.timeout_duration, &ctx.agy_discovery)
            .await?
            .into_iter()
            .map(|model| model.id)
            .collect(),
        "codex" => providers::codex::list_models(ctx.timeout_duration).await?,
        _ => unreachable!("local CLI provider is validated by the caller"),
    };
    let mut registry = ModelRegistry::default();
    registry.models = ids
        .into_iter()
        .map(|id| yoetz_core::registry::ModelEntry {
            id,
            provider: Some(provider.to_string()),
            ..Default::default()
        })
        .collect();
    registry.rebuild_index();
    Ok(registry)
}

async fn handle_resolve(
    ctx: &AppContext,
    args: ModelsResolveArgs,
    format: OutputFormat,
) -> Result<()> {
    let registry = registry::load_registry_with_auto_sync(&ctx.client, &ctx.config)
        .await?
        .unwrap_or_default()
        .with_inferred_tiers();
    let results = fuzzy::fuzzy_search(&registry, &args.query, args.max_results);
    maybe_write_output(ctx, &results)?;
    match format {
        OutputFormat::Json => write_json(&results),
        OutputFormat::Jsonl => write_jsonl("models_resolve", &results),
        OutputFormat::Text | OutputFormat::Markdown => {
            if results.is_empty() {
                println!("No matches for '{}'", args.query);
            } else {
                for m in &results {
                    let provider = m.provider.as_deref().unwrap_or("-");
                    let tier_str = m.tier.map(|t| format!("  {t}")).unwrap_or_default();
                    println!(
                        "{:<14}{:<40} (score: {}){tier_str}",
                        provider, m.id, m.score,
                    );
                }
            }
            Ok(())
        }
    }
}

/// Major frontier lab families, in display order. Users can replace this list
/// with `[frontier].families` in their trusted config.
const MAJOR_FAMILIES: &[&str] = &[
    "openai",
    "anthropic",
    "google",
    "x-ai",
    "z-ai",
    "meta-llama",
    "deepseek",
    "mistralai",
    "qwen",
    "moonshotai",
];

const FAMILY_ALIASES: &[(&str, &str)] = &[
    ("xai", "x-ai"),
    ("meta", "meta-llama"),
    ("moonshot", "moonshotai"),
    ("mistral", "mistralai"),
    ("alibaba", "qwen"),
];

async fn handle_frontier(
    ctx: &AppContext,
    args: ModelsFrontierArgs,
    format: OutputFormat,
) -> Result<()> {
    let registry = registry::load_registry_with_auto_sync(&ctx.client, &ctx.config)
        .await?
        .unwrap_or_default();
    let all_entries = registry.frontier();

    let entries: Vec<_> = if let Some(ref family) = args.family {
        // --family bypasses the default filter.
        let family_lower = normalize_family_name(family);
        all_entries
            .into_iter()
            .filter(|e| e.family.eq_ignore_ascii_case(&family_lower))
            .collect()
    } else if args.all {
        all_entries
    } else {
        // Default: configured or built-in major labs in fixed order.
        frontier_families(&ctx.config)
            .iter()
            .filter_map(|fam| all_entries.iter().find(|e| e.family == *fam).cloned())
            .collect()
    };

    if entries.is_empty() {
        eprintln!(
            "No frontier models found. Only Google (Gemini, Vertex) models are built in; `yoetz \
             models sync` gets the others from OpenRouter (needs OPENROUTER_API_KEY) or a LiteLLM proxy. Without \
             these, pass --model with an ID from your provider's own model list."
        );
    }
    maybe_write_output(ctx, &entries)?;
    match format {
        OutputFormat::Json => write_json(&entries),
        OutputFormat::Jsonl => write_jsonl("models_frontier", &entries),
        OutputFormat::Text | OutputFormat::Markdown => {
            if !entries.is_empty() {
                println!("{:<13}{:<43}{:<9}$/1k-out", "FAMILY", "MODEL", "CTX");
                for e in &entries {
                    let ctx_str = e
                        .model
                        .context_length
                        .map(format_context_length)
                        .unwrap_or_else(|| "-".to_string());
                    let price_str = e
                        .model
                        .pricing
                        .completion_per_1k
                        .map(|p| format!("${:.3}", p))
                        .unwrap_or_else(|| "-".to_string());
                    let alias_note = e
                        .alias_disagreement
                        .as_deref()
                        .map(|alias| format!("  [alias disagreement: {alias}]"))
                        .unwrap_or_default();
                    println!(
                        "{:<13}{:<43}{:<9}{}{}",
                        e.family, e.model.id, ctx_str, price_str, alias_note
                    );
                }
            }
            Ok(())
        }
    }
}

fn frontier_families(config: &yoetz_core::config::Config) -> Vec<String> {
    config.frontier.families.clone().unwrap_or_else(|| {
        MAJOR_FAMILIES
            .iter()
            .map(|family| (*family).to_string())
            .collect()
    })
}

fn normalize_family_name(family: &str) -> String {
    let family_lower = family.to_lowercase();
    FAMILY_ALIASES
        .iter()
        .find_map(|(alias, canonical)| (*alias == family_lower).then(|| (*canonical).to_string()))
        .unwrap_or(family_lower)
}

fn format_context_length(tokens: usize) -> String {
    if tokens >= 1_000_000 {
        format!("{}m", tokens / 1_000_000)
    } else {
        format!("{}k", tokens / 1000)
    }
}

fn filter_registry(registry: &ModelRegistry, args: &ModelsListArgs) -> ModelRegistry {
    let has_filter = args.search.is_some() || args.provider.is_some();
    if !has_filter {
        return registry.clone();
    }

    let provider_lower = args.provider.as_deref().map(|p| p.to_lowercase());

    // When search is provided, use fuzzy scoring for relevance-ordered results.
    // Score all models (no truncation before provider filtering).
    if let Some(ref search) = args.search {
        let score_map: HashMap<String, u32> = registry
            .models
            .iter()
            .filter_map(|entry| {
                let score = fuzzy::score_model(search, &entry.id);
                if score >= 50 {
                    Some((entry.id.clone(), score))
                } else {
                    None
                }
            })
            .collect();

        let mut models: Vec<_> = registry
            .models
            .iter()
            .filter(|m| {
                if !score_map.contains_key(&m.id) {
                    return false;
                }
                if let Some(ref prov) = provider_lower {
                    match m.provider.as_deref() {
                        Some(p) if p.to_lowercase() == *prov => {}
                        _ => return false,
                    }
                }
                true
            })
            .cloned()
            .collect();

        // Sort by fuzzy score (best first)
        models.sort_by(|a, b| {
            let sa = score_map.get(&a.id).copied().unwrap_or(0);
            let sb = score_map.get(&b.id).copied().unwrap_or(0);
            sb.cmp(&sa)
        });

        let mut filtered = ModelRegistry::default();
        filtered.version = registry.version;
        filtered.updated_at = registry.updated_at.clone();
        filtered.models = models;
        filtered.rebuild_index();
        return filtered;
    }

    // Provider-only filter (no search term)
    let models: Vec<_> = registry
        .models
        .iter()
        .filter(|m| {
            if let Some(ref prov) = provider_lower {
                match m.provider.as_deref() {
                    Some(p) if p.to_lowercase() == *prov => {}
                    _ => return false,
                }
            }
            true
        })
        .cloned()
        .collect();
    let mut filtered = ModelRegistry::default();
    filtered.version = registry.version;
    filtered.updated_at = registry.updated_at.clone();
    filtered.models = models;
    filtered.rebuild_index();
    filtered
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn frontier_families_include_zai_by_default_and_allow_override() {
        let defaults = frontier_families(&yoetz_core::config::Config::default());
        assert!(defaults.iter().any(|family| family == "z-ai"));

        let mut config = yoetz_core::config::Config::default();
        config.frontier.families = Some(vec!["openai".to_string(), "anthropic".to_string()]);
        assert_eq!(
            frontier_families(&config),
            vec!["openai".to_string(), "anthropic".to_string()]
        );
    }

    #[test]
    fn local_cli_search_is_predictable_substring_matching() {
        let mut registry = ModelRegistry::default();
        registry.models = ["cursor-grok-4.6-xhigh", "cursor-grok-4.5-high", "gpt-5.6"]
            .into_iter()
            .map(|id| yoetz_core::registry::ModelEntry {
                id: id.to_string(),
                provider: Some("cursor".to_string()),
                ..Default::default()
            })
            .collect();
        registry.rebuild_index();
        let args = ModelsListArgs {
            search: Some("grok 4.6".to_string()),
            provider: Some("cursor".to_string()),
        };

        let filtered = filter_local_cli_registry(&registry, &args);

        assert_eq!(filtered.models.len(), 1);
        assert_eq!(filtered.models[0].id, "cursor-grok-4.6-xhigh");
    }
}
