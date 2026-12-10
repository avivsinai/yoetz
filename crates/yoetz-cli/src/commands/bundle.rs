use anyhow::{bail, Result};
use time::{format_description::FormatItem, macros::format_description, OffsetDateTime};

use crate::{
    maybe_write_output, render_bundle_within_agy_cap, resolve_prompt, AppContext, BundleArgs,
};
use yoetz_core::bundle::{build_bundle, BundleOptions};
use yoetz_core::output::{write_json, write_jsonl, OutputFormat};
use yoetz_core::session::{create_session_dir, write_json as write_json_file, write_text};
use yoetz_core::types::{ArtifactPaths, Bundle, BundleFile, BundleResult};

pub(crate) fn handle_bundle(
    ctx: &AppContext,
    args: BundleArgs,
    format: OutputFormat,
) -> Result<()> {
    let prompt = resolve_prompt(args.prompt, args.prompt_file)?;
    let options = BundleOptions {
        include: args.files,
        exclude: args.exclude,
        max_file_bytes: args.max_file_bytes,
        max_total_bytes: args.max_total_bytes,
        include_all: args.all,
        include_hidden: args.include_hidden || args.all,
        ..Default::default()
    };

    let bundle = build_bundle(&prompt, options)?;
    warn_bundle_file_loss(&bundle);
    let session = create_session_dir()?;

    let bundle_json = session.path.join("bundle.json");
    let bundle_md = session
        .path
        .join(bundle_file_name(args.name.as_deref(), &prompt)?);

    write_json_file(&bundle_json, &bundle)?;
    let (markdown, plain) = render_bundle_within_agy_cap(&bundle);
    if plain {
        eprintln!(
            "note: saved the bundle without the manifest, fence languages and path escapes, so it fits the 288 KiB agy prompt cap"
        );
    }
    write_text(&bundle_md, &markdown)?;

    let omitted_binary = omitted_binary_paths(&bundle);
    if !omitted_binary.is_empty() {
        eprintln!(
            "warning: left out {} binary file(s) the bundle cannot inline: {}. To send binary evidence to a browser recipe, pass the file (a ZIP for several) as `yoetz browser recipe --bundle <file>`.",
            omitted_binary.len(),
            omitted_binary.join(", ")
        );
    }
    let omitted_by_limit = omitted_by_limit_paths(&bundle);
    let result = BundleResult {
        id: session.id,
        bundle,
        omitted_binary,
        omitted_by_limit,
        artifacts: ArtifactPaths {
            session_dir: session.path.to_string_lossy().to_string(),
            bundle_json: Some(bundle_json.to_string_lossy().to_string()),
            bundle_md: Some(bundle_md.to_string_lossy().to_string()),
            response_json: None,
            media_dir: None,
        },
    };

    maybe_write_output(ctx, &result)?;

    match format {
        OutputFormat::Json => write_json(&result),
        OutputFormat::Jsonl => write_jsonl("bundle", &result),
        OutputFormat::Text => {
            println!("Bundle created at {}", result.artifacts.session_dir);
            Ok(())
        }
        OutputFormat::Markdown => {
            println!("Bundle created at `{}`", result.artifacts.session_dir);
            Ok(())
        }
    }
}

fn omitted_binary_paths(bundle: &Bundle) -> Vec<String> {
    bundle
        .files
        .iter()
        .filter(|file| file.is_binary && file.content.is_none())
        .map(|file| file.path.clone())
        .collect()
}

fn is_omitted_by_limit(file: &BundleFile) -> bool {
    file.truncated && !file.is_binary && file.content.is_none()
}

fn omitted_by_limit_paths(bundle: &Bundle) -> Vec<String> {
    bundle
        .files
        .iter()
        .filter(|file| is_omitted_by_limit(file))
        .map(|file| file.path.clone())
        .collect()
}

pub(crate) fn warn_bundle_file_loss(bundle: &Bundle) {
    if bundle.skipped_generated > 0 {
        eprintln!(
            "note: --all skipped {} generated file(s) (lock and minified files); name one with -f to include it",
            bundle.skipped_generated
        );
    }

    let omitted_by_limit = omitted_by_limit_paths(bundle);
    if !omitted_by_limit.is_empty() {
        eprintln!(
            "warning: omitted {} file(s) at --max-total-bytes: {}",
            omitted_by_limit.len(),
            omitted_by_limit.join(", ")
        );
    }

    let truncated: Vec<&str> = bundle
        .files
        .iter()
        .filter(|file| file.truncated && file.content.is_some())
        .map(|file| file.path.as_str())
        .collect();
    if !truncated.is_empty() {
        eprintln!(
            "warning: truncated {} file(s) at --max-file-bytes: {}",
            truncated.len(),
            truncated.join(", ")
        );
    }
}

const BUNDLE_TIMESTAMP_FORMAT: &[FormatItem<'static>] =
    format_description!("[year][month][day]-[hour][minute][second]Z");

fn bundle_file_name(requested_name: Option<&str>, prompt: &str) -> Result<String> {
    let source = requested_name
        .map(str::trim)
        .filter(|value| !value.is_empty())
        .unwrap_or_else(|| prompt.trim());
    let source = source.strip_suffix(".md").unwrap_or(source);
    let stem = slugify_bundle_name(source);
    if stem.is_empty() {
        bail!("bundle name is empty; pass --name with a descriptive name");
    }
    let timestamp = OffsetDateTime::now_utc().format(BUNDLE_TIMESTAMP_FORMAT)?;
    Ok(format!("{stem}_{timestamp}.md"))
}

fn slugify_bundle_name(value: &str) -> String {
    let mut slug = String::new();
    let mut pending_separator = false;
    for ch in value.chars() {
        if ch.is_alphanumeric() {
            if pending_separator && !slug.is_empty() {
                slug.push('-');
            }
            pending_separator = false;
            slug.extend(ch.to_lowercase());
        } else {
            pending_separator = true;
        }
        if slug.chars().count() >= 80 {
            break;
        }
    }
    slug.trim_end_matches('-').to_string()
}

#[cfg(test)]
mod tests {
    use super::{bundle_file_name, omitted_binary_paths};
    use yoetz_core::types::{Bundle, BundleFile, BundleStats};

    #[test]
    fn omitted_binary_lists_binary_files_the_bundle_left_out() {
        let file = |path: &str, is_binary: bool, content: Option<&str>| BundleFile {
            path: path.to_string(),
            bytes: 4,
            sha256: String::new(),
            truncated: false,
            is_binary,
            content: content.map(str::to_string),
            tail: None,
        };
        let bundle = Bundle {
            prompt: String::new(),
            files: vec![
                file("README.md", false, Some("text")),
                file("packet.zip", true, None),
            ],
            stats: BundleStats::default(),
            unmatched_patterns: Vec::new(),
            skipped_generated: 0,
        };

        assert_eq!(omitted_binary_paths(&bundle), vec!["packet.zip"]);
    }

    #[test]
    fn bundle_file_name_uses_agent_name_and_timestamp() {
        let name = bundle_file_name(Some("TASE market thesis"), "ignored").unwrap();
        assert!(name.starts_with("tase-market-thesis_"));
        assert!(name.ends_with("Z.md"));
    }

    #[test]
    fn bundle_file_name_derives_a_name_from_prompt() {
        let name = bundle_file_name(None, "Review quarterly bank earnings").unwrap();
        assert!(name.starts_with("review-quarterly-bank-earnings_"));
    }
}
