use anyhow::{anyhow, Result};

use crate::commands::bundle::warn_bundle_file_loss;
use crate::notifications;
use crate::providers::{gemini, openai};
use crate::{
    apply_capability_warnings, call_model, maybe_write_output, normalize_model_name_with_aliases,
    parse_media_input, parse_media_inputs, printed_result, resolve_max_output_tokens_for_provider,
    resolve_prompt, resolve_registry_model_id, resolve_response_format, select_provider,
    validate_cursor_options, AppContext, AskArgs,
};
use crate::{budget, providers, registry};
use std::env;
use std::time::Instant;
use yoetz_core::bundle::{build_bundle, estimate_tokens, BundleOptions};
use yoetz_core::media::MediaType;
use yoetz_core::output::{write_json, write_jsonl, OutputFormat};
use yoetz_core::session::{create_session_dir, write_json as write_json_file, write_text};
use yoetz_core::types::{ArtifactPaths, Incomplete, PricingEstimate, RunResult, Usage};

fn enforce_multimodal_budget_support(
    has_images: bool,
    has_video: bool,
    max_cost_usd: Option<f64>,
    daily_budget_usd: Option<f64>,
    allow_uncosted: bool,
    pricing: &mut PricingEstimate,
) -> Result<()> {
    if !has_images && !has_video {
        return Ok(());
    }

    pricing.warnings.push(
        "multimodal input pricing is not estimated yet; preflight budget enforcement is unavailable"
            .to_string(),
    );

    if max_cost_usd.is_none() && daily_budget_usd.is_none() {
        return Ok(());
    }

    if allow_uncosted {
        pricing.warnings.push(
            "--allow-uncosted set: skipping pre-call budget enforcement for multimodal input; only the provider-reported cost (if any) is recorded post-call"
                .to_string(),
        );
        return Ok(());
    }

    Err(anyhow!(
        "--max-cost-usd and --daily-budget-usd are not supported with image/video inputs yet because yoetz cannot estimate multimodal input cost accurately before the provider call; pass --allow-uncosted to run anyway (budget becomes best-effort/post-call)"
    ))
}

pub(crate) async fn handle_ask(
    ctx: &AppContext,
    args: AskArgs,
    format: OutputFormat,
) -> Result<()> {
    let started_at = Instant::now();
    let prompt = resolve_prompt(args.prompt.clone(), args.prompt_file.clone())?;
    let config = &ctx.config;
    let response_format = resolve_response_format(
        args.response_format.clone(),
        args.response_schema.clone(),
        args.response_schema_name.clone(),
    )?;

    let image_inputs = parse_media_inputs(&args.image, &args.image_mime, MediaType::Image)?;
    if args.video.is_none() && args.video_mime.is_some() {
        return Err(anyhow!("--video-mime requires --video"));
    }
    let video_input = match args.video.as_deref() {
        Some(value) => Some(parse_media_input(
            value,
            args.video_mime.as_deref(),
            MediaType::Video,
        )?),
        None => None,
    };

    let include_files = args.files.clone();
    let exclude_files = args.exclude.clone();

    let bundle = if include_files.is_empty() {
        None
    } else {
        let options = BundleOptions {
            include: include_files,
            exclude: exclude_files,
            max_file_bytes: args.max_file_bytes,
            max_total_bytes: args.max_total_bytes,
            ..Default::default()
        };
        Some(build_bundle(&prompt, options)?)
    };
    if let Some(bundle) = &bundle {
        warn_bundle_file_loss(bundle);
    }

    // --no-session (or `[sessions] no_session = true` from trusted config)
    // skips the session directory and every artifact write; stdout output is
    // unchanged apart from the empty artifact paths.
    let no_session = args.no_session || config.sessions.no_session.unwrap_or(false);
    let session = if no_session {
        None
    } else {
        Some(create_session_dir()?)
    };
    let run_id = session
        .as_ref()
        .map(|s| s.id.clone())
        .unwrap_or_else(yoetz_core::session::new_session_id);
    let mut artifacts = ArtifactPaths {
        session_dir: session
            .as_ref()
            .map(|s| s.path.to_string_lossy().to_string())
            .unwrap_or_default(),
        ..Default::default()
    };

    if let (Some(session), Some(bundle_ref)) = (&session, &bundle) {
        let bundle_json = session.path.join("bundle.json");
        let bundle_md = session.path.join("bundle.md");
        write_json_file(&bundle_json, bundle_ref)?;
        write_text(&bundle_md, &crate::render_bundle_md(bundle_ref))?;
        artifacts.bundle_json = Some(bundle_json.to_string_lossy().to_string());
        artifacts.bundle_md = Some(bundle_md.to_string_lossy().to_string());
    }

    let model_id = args
        .model
        .clone()
        .or(config.defaults.model.clone())
        .map(|m| normalize_model_name_with_aliases(&m, &config.aliases));
    let registry_cache = registry::load_registry_with_auto_sync(&ctx.client, &ctx.config)
        .await
        .ok()
        .flatten();
    // Auto-resolve provider from registry (e.g. x-ai/grok-4 → openrouter)
    let provider_id = select_provider(
        args.provider.as_deref(),
        config.defaults.provider.as_deref(),
        model_id.as_deref(),
        registry_cache.as_ref(),
    )?;
    let registry_model_id = resolve_registry_model_id(
        provider_id.as_deref(),
        model_id.as_deref(),
        registry_cache.as_ref(),
    );
    if let Some(ref reg_id) = registry_model_id {
        crate::warn_unknown_model(reg_id, registry_cache.as_ref(), ctx.allow_unknown);
    }
    let max_output_tokens = resolve_max_output_tokens_for_provider(
        provider_id.as_deref(),
        args.max_output_tokens,
        config,
        registry_cache.as_ref(),
        registry_model_id.as_deref(),
    );
    validate_cursor_options(
        provider_id.as_deref(),
        max_output_tokens,
        response_format.as_ref(),
        !image_inputs.is_empty() || video_input.is_some(),
        args.temperature,
        args.max_cost_usd,
        args.daily_budget_usd,
    )?;
    let input_tokens = bundle
        .as_ref()
        .map(|b| b.stats.estimated_tokens)
        .unwrap_or_else(|| estimate_tokens(prompt.len()));
    let output_tokens = max_output_tokens.unwrap_or(4096);
    let mut pricing = if let Some(model_id) = registry_model_id.as_deref() {
        registry::estimate_pricing(
            registry_cache.as_ref(),
            model_id,
            input_tokens,
            output_tokens,
        )?
    } else {
        PricingEstimate::default()
    };

    apply_capability_warnings(
        registry_cache.as_ref(),
        registry_model_id.as_deref(),
        !image_inputs.is_empty(),
        video_input.is_some(),
        &mut pricing,
    )?;
    enforce_multimodal_budget_support(
        !image_inputs.is_empty(),
        video_input.is_some(),
        args.max_cost_usd,
        args.daily_budget_usd,
        args.allow_uncosted,
        &mut pricing,
    )?;

    let budget_enabled = args.max_cost_usd.is_some() || args.daily_budget_usd.is_some();
    // Media inputs have no pre-call cost estimate. When the caller opted in with
    // --allow-uncosted we skip the pre-call reservation entirely (ensure_budget
    // requires an estimate) and rely on recording the real provider cost later.
    let uncosted_media = (!image_inputs.is_empty() || video_input.is_some()) && args.allow_uncosted;
    let budget_reservation = if budget_enabled && !uncosted_media {
        budget::ensure_budget(
            pricing.estimate_usd,
            args.max_cost_usd,
            args.daily_budget_usd,
        )?
    } else {
        None
    };

    let model_prompt = if let Some(bundle_ref) = &bundle {
        crate::render_bundle_prompt(bundle_ref, provider_id.as_deref())
    } else {
        prompt.clone()
    };

    let (content, mut usage, response_id, header_cost, incomplete) = if args.dry_run {
        (
            "(dry-run) no provider call executed".to_string(),
            Usage::default(),
            None,
            None,
            None,
        )
    } else if !image_inputs.is_empty() || video_input.is_some() {
        let provider = provider_id
            .as_deref()
            .ok_or_else(|| anyhow!("provider is required"))?;
        let model = model_id
            .as_deref()
            .ok_or_else(|| anyhow!("model is required"))?;
        let (direct_model, effort) = crate::split_http_effort(model);
        if video_input.is_some() && provider != "gemini" {
            return Err(anyhow!(
                "video inputs are only supported for provider gemini"
            ));
        }
        match provider {
            "openai" => {
                if video_input.is_some() {
                    return Err(anyhow!("openai provider does not support video inputs"));
                }
                let auth = providers::resolve_provider_auth(config, provider)?;
                let result = openai::call_responses_vision(
                    &ctx.client,
                    &auth,
                    &model_prompt,
                    direct_model,
                    &image_inputs,
                    response_format.clone(),
                    args.temperature,
                    effort,
                    max_output_tokens,
                )
                .await?;
                (
                    result.content,
                    result.usage,
                    result.response_id,
                    None,
                    result.incomplete,
                )
            }
            "gemini" => {
                let auth = providers::resolve_provider_auth(config, provider)?;
                let result = gemini::generate_content(
                    &ctx.gemini_client,
                    &auth,
                    &model_prompt,
                    direct_model,
                    &image_inputs,
                    video_input.as_ref(),
                    args.temperature,
                    effort,
                    max_output_tokens,
                )
                .await?;
                if ctx.debug || env::var("YOETZ_GEMINI_DEBUG").ok().as_deref() == Some("1") {
                    if let Some(session) = &session {
                        let raw_path = session.path.join("gemini_response.json");
                        let _ = write_json_file(&raw_path, &result.raw);
                    }
                }
                (result.content, result.usage, None, None, result.incomplete)
            }
            _ => {
                let call = call_model(
                    &ctx.config,
                    &ctx.litellm,
                    &ctx.gemini_litellm,
                    ctx.timeout_duration,
                    &ctx.cursor_discovery,
                    &ctx.agy_discovery,
                    Some(provider),
                    model,
                    &model_prompt,
                    args.temperature,
                    max_output_tokens,
                    response_format.clone(),
                    &image_inputs,
                    video_input.as_ref(),
                )
                .await?;
                (
                    call.content,
                    call.usage,
                    call.response_id,
                    call.header_cost,
                    call.incomplete,
                )
            }
        }
    } else {
        let provider = provider_id
            .as_deref()
            .ok_or_else(|| anyhow!("provider is required"))?;
        let model = model_id
            .as_deref()
            .ok_or_else(|| anyhow!("model is required"))?;
        let result = call_model(
            &ctx.config,
            &ctx.litellm,
            &ctx.gemini_litellm,
            ctx.timeout_duration,
            &ctx.cursor_discovery,
            &ctx.agy_discovery,
            Some(provider),
            model,
            &model_prompt,
            args.temperature,
            max_output_tokens,
            response_format.clone(),
            &[],
            None,
        )
        .await?;
        (
            result.content,
            result.usage,
            result.response_id,
            result.header_cost,
            result.incomplete,
        )
    };

    if usage.cost_usd.is_none() {
        usage.cost_usd = header_cost;
    }

    if usage.cost_usd.is_none() {
        if let Some(provider) = provider_id.as_deref() {
            if provider == "openrouter" {
                if let Some(id) = response_id.as_deref() {
                    if let Ok(cost) = crate::fetch_openrouter_cost(&ctx.client, config, id).await {
                        usage.cost_usd = cost;
                    }
                }
            }
        }
    }

    if provider_id.as_deref() == Some("gemini") && content.trim().is_empty() {
        if let Some(thoughts) = usage.thoughts_tokens.filter(|t| *t > 0) {
            let model_max = registry_model_id
                .as_deref()
                .and_then(|id| registry_cache.as_ref()?.find(id))
                .and_then(|e| e.max_output_tokens);
            // More tokens help only an answer that the limit cut, below the model's own maximum.
            let at_model_max = max_output_tokens
                .zip(model_max)
                .is_some_and(|(current, max)| current >= max);
            let hint = if incomplete == Some(Incomplete::Truncated) && !at_model_max {
                let current = max_output_tokens
                    .map(|v| v.to_string())
                    .unwrap_or_else(|| "default".to_string());
                let supported = model_max
                    .map(|m| format!(" (model supports up to {m})"))
                    .unwrap_or_default();
                format!("; try increasing --max-output-tokens (current: {current}){supported}")
            } else {
                String::new()
            };
            eprintln!(
                "warning: gemini returned empty content but used {thoughts} thought tokens{hint}"
            );
        }
    }

    if budget_enabled && !args.dry_run {
        // For opted-in uncosted media, only record a real provider-reported cost;
        // never fall back to the text-only estimate, which undercounts media and
        // would write a misleading number into the persistent daily ledger.
        let spend = if uncosted_media {
            usage.cost_usd
        } else {
            usage.cost_usd.or(pricing.estimate_usd)
        };
        if let Some(spend) = spend {
            if let Some(reservation) = budget_reservation {
                if let Err(e) = reservation.commit(spend) {
                    eprintln!("warning: budget commit failed: {e}");
                }
            } else if let Err(e) = budget::record_spend_standalone(spend) {
                eprintln!("warning: budget commit failed: {e}");
            }
        }
    }

    let mut result = RunResult {
        id: run_id,
        model: model_id,
        provider: provider_id,
        bundle,
        pricing,
        usage,
        content,
        incomplete,
        artifacts,
    };

    // A failed save or schema check must not hide the paid answer: report it last.
    let mut saved = Ok(());
    if let Some(session) = &session {
        let response_json = session.path.join("response.json");
        result.artifacts.response_json = Some(response_json.to_string_lossy().to_string());
        saved = write_json_file(&response_json, &result);
    }
    let saved = saved.and(maybe_write_output(ctx, &result));
    notifications::maybe_notify_completion(
        &ctx.config,
        args.no_notify,
        "ask",
        result.model.as_deref().unwrap_or("model"),
        &result.content,
        started_at.elapsed().as_millis().min(u128::from(u64::MAX)) as u64,
        result.usage.cost_usd,
        ctx.debug,
    );

    // Omit bundle from stdout to keep JSON output compact (full result is in session file)
    result.bundle = None;

    match format {
        OutputFormat::Json => write_json(&result),
        OutputFormat::Jsonl => write_jsonl("ask", &result),
        OutputFormat::Text => {
            println!("{}", result.content);
            Ok(())
        }
        OutputFormat::Markdown => {
            println!("{}", result.content);
            Ok(())
        }
    }?;
    printed_result(saved, result.incomplete)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn multimodal_budget_support_warns_without_budget_flags() {
        let mut pricing = PricingEstimate::default();
        enforce_multimodal_budget_support(true, false, None, None, false, &mut pricing).unwrap();
        assert_eq!(pricing.warnings.len(), 1);
        assert!(pricing.warnings[0].contains("preflight budget enforcement"));
    }

    #[test]
    fn multimodal_budget_support_rejects_budget_flags() {
        let mut pricing = PricingEstimate::default();
        let err =
            enforce_multimodal_budget_support(true, false, Some(1.0), None, false, &mut pricing)
                .unwrap_err();
        assert!(err
            .to_string()
            .contains("--max-cost-usd and --daily-budget-usd are not supported"));
        assert!(err.to_string().contains("--allow-uncosted"));
        assert_eq!(pricing.warnings.len(), 1);
    }

    #[test]
    fn multimodal_budget_support_allows_uncosted_opt_in() {
        let mut pricing = PricingEstimate::default();
        // media + budget flag + --allow-uncosted: downgrade hard fail to warning.
        enforce_multimodal_budget_support(false, true, Some(1.0), Some(5.0), true, &mut pricing)
            .unwrap();
        assert!(pricing
            .warnings
            .iter()
            .any(|w| w.contains("--allow-uncosted set")));
    }

    #[test]
    fn multimodal_budget_support_allow_uncosted_is_noop_without_media() {
        // No media -> flag has no effect, no warnings, Ok (byte-identical default).
        let mut pricing = PricingEstimate::default();
        enforce_multimodal_budget_support(false, false, Some(1.0), None, true, &mut pricing)
            .unwrap();
        assert!(pricing.warnings.is_empty());
    }
}
