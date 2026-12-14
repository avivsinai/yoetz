#![no_main]
//! Raw malformed-YAML fuzz target for the recipe parsing entry point
//! (`crates/yoetz-cli/src/browser/recipe.rs`, reached in production from
//! `browser.rs` via `serde_saphyr::from_str::<Recipe>`).
//!
//! Unlike `recipe.rs`, which builds a valid document and only varies scalars,
//! this target feeds the fuzz bytes directly as the YAML text: no valid
//! document is generated. Documented invariants, asserted on any outcome:
//!
//! - No panic and no hang: parsing any byte string (lossy-UTF-8, as a
//!   `fs::read_to_string` caller would see) must terminate. serde-saphyr's
//!   own alias-replay limits must keep anchor/merge amplification linear —
//!   the parsed step count may not exceed a fixed multiple of the input
//!   length (a billion-laughs-style expansion is a defect).
//! - Parsing is deterministic: the same input parsed twice yields the same
//!   `Recipe`.
//! - `RecipeTransport` is a closed enum: when `transports` parses, every
//!   entry is one of the five known variants (pinned by an exhaustive match).
//! - Error paths stay finite: a rendered parse error may embed an input
//!   snippet but may not amplify the input unboundedly.

use libfuzzer_sys::fuzz_target;

#[path = "../../crates/yoetz-cli/src/browser/recipe.rs"]
mod recipe;
use recipe::{Recipe, RecipeTransport};

const MAX_INPUT_BYTES: usize = 8 * 1024;

fuzz_target!(|data: &[u8]| {
    let raw = &data[..data.len().min(MAX_INPUT_BYTES)];
    // Lossy conversion mirrors a `fs::read_to_string` caller: invalid UTF-8 is
    // replaced, never a panic.
    let yaml = String::from_utf8_lossy(raw);

    let first = serde_saphyr::from_str::<Recipe>(&yaml);
    match first {
        Ok(parsed) => {
            // Determinism: a second parse of the same text must agree.
            let second = serde_saphyr::from_str::<Recipe>(&yaml).unwrap();
            assert!(
                parsed.transports == second.transports
                    && parsed.name == second.name
                    && parsed.defaults == second.defaults
                    && parsed.steps.len() == second.steps.len()
                    && parsed
                        .steps
                        .iter()
                        .zip(second.steps.iter())
                        .all(|(a, b)| a.action == b.action
                            && a.args == b.args
                            && a.sleep_ms == b.sleep_ms
                            && a.timeout_ms == b.timeout_ms
                            && a.skip_if == b.skip_if),
                "recipe parsing is not deterministic"
            );

            // Amplification bound: each parsed step must be backed by real
            // input bytes. Alias/merge replay limits keep this linear; a
            // billion-laughs-style expansion would blow past it.
            assert!(
                parsed.steps.len() <= (yaml.len() + 16) * 1000,
                "step count amplified beyond input: {} steps from {} bytes",
                parsed.steps.len(),
                yaml.len()
            );

            // Closed transport enum: exhaustive match pins the variant set.
            if let Some(transports) = &parsed.transports {
                for transport in transports {
                    match transport {
                        RecipeTransport::DevBrowser
                        | RecipeTransport::AgentBrowser
                        | RecipeTransport::ChromeDevtoolsMcp
                        | RecipeTransport::ChromeExtensionNative
                        | RecipeTransport::Manual => {}
                    }
                }
            }
        }
        Err(err) => {
            // Error rendering may embed an input snippet but must not amplify
            // the input unboundedly.
            let rendered = err.to_string();
            assert!(
                rendered.len() <= yaml.len() * 4 + 8192,
                "error rendering amplified input: {} bytes for {} bytes of YAML",
                rendered.len(),
                yaml.len()
            );
        }
    }
});
