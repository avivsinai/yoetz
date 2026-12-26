use serde::{Deserialize, Serialize};
use std::path::PathBuf;

use crate::media::MediaOutput;

/// A collection of files bundled with a prompt for LLM context.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct Bundle {
    pub prompt: String,
    pub files: Vec<BundleFile>,
    pub stats: BundleStats,
    /// Include glob patterns that matched no files.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub unmatched_patterns: Vec<String>,
    /// Generated files skipped by `--all`.
    #[serde(default, skip_serializing_if = "is_zero")]
    pub skipped_generated: usize,
}

fn is_zero(value: &usize) -> bool {
    *value == 0
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct BundleFile {
    pub path: String,
    pub bytes: usize,
    pub sha256: String,
    pub truncated: bool,
    pub is_binary: bool,
    pub content: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub tail: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
pub struct BundleStats {
    pub file_count: usize,
    pub total_bytes: usize,
    pub total_chars: usize,
    pub estimated_tokens: usize,
}

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
pub struct PricingEstimate {
    pub estimate_usd: Option<f64>,
    pub input_tokens: Option<usize>,
    pub output_tokens: Option<usize>,
    pub pricing_source: Option<String>,
    pub warnings: Vec<String>,
}

/// Token usage statistics from an LLM call.
///
/// Uses `u64` for token counts to match API response types and avoid
/// truncation issues across different platforms.
#[derive(Debug, Clone, Serialize, Deserialize, Default)]
pub struct Usage {
    pub input_tokens: Option<u64>,
    pub output_tokens: Option<u64>,
    pub thoughts_tokens: Option<u64>,
    pub total_tokens: Option<u64>,
    pub cost_usd: Option<f64>,
}

impl Usage {
    /// Create a new Usage with all fields set to None.
    pub fn new() -> Self {
        Self::default()
    }

    /// Add another Usage to this one, summing all token counts and costs.
    pub fn add(&mut self, other: &Usage) {
        if let Some(input) = other.input_tokens {
            self.input_tokens = Some(self.input_tokens.unwrap_or(0) + input);
        }
        if let Some(output) = other.output_tokens {
            self.output_tokens = Some(self.output_tokens.unwrap_or(0) + output);
        }
        if let Some(thoughts) = other.thoughts_tokens {
            self.thoughts_tokens = Some(self.thoughts_tokens.unwrap_or(0) + thoughts);
        }
        if let Some(total) = other.total_tokens {
            self.total_tokens = Some(self.total_tokens.unwrap_or(0) + total);
        }
        if let Some(cost) = other.cost_usd {
            self.cost_usd = Some(self.cost_usd.unwrap_or(0.0) + cost);
        }
    }
}

/// Why the text of an answer is not the whole answer.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum Incomplete {
    Truncated,
    Refused,
}

impl std::fmt::Display for Incomplete {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str(match self {
            Self::Truncated => "the answer is cut off: it reached a token limit",
            Self::Refused => "the provider refused or filtered the answer",
        })
    }
}

/// Result of a single LLM run (ask, council member, review).
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct RunResult {
    pub id: String,
    pub model: Option<String>,
    pub provider: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub bundle: Option<Bundle>,
    pub pricing: PricingEstimate,
    pub usage: Usage,
    pub content: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub incomplete: Option<Incomplete>,
    pub artifacts: ArtifactPaths,
}

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
pub struct ArtifactPaths {
    pub session_dir: String,
    pub bundle_json: Option<String>,
    pub bundle_md: Option<String>,
    pub response_json: Option<String>,
    pub media_dir: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct MediaGenerationResult {
    pub id: String,
    pub provider: Option<String>,
    pub model: Option<String>,
    pub prompt: String,
    pub usage: Usage,
    pub artifacts: ArtifactPaths,
    pub outputs: Vec<MediaOutput>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct BundleResult {
    pub id: String,
    pub bundle: Bundle,
    pub artifacts: ArtifactPaths,
    /// Binary files the bundle names but does not inline. Send them as a
    /// browser recipe `--bundle` attachment (a ZIP for several files).
    #[serde(default)]
    pub omitted_binary: Vec<String>,
    /// Files whose contents were omitted at `--max-total-bytes`.
    #[serde(default)]
    pub omitted_by_limit: Vec<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct SessionInfo {
    pub id: String,
    pub path: PathBuf,
    /// Held for the lifetime of a session writer so retention cannot remove
    /// the directory while artifacts are still being produced.
    #[serde(skip)]
    pub(crate) _lease: Option<std::sync::Arc<crate::session::SessionLease>>,
}
