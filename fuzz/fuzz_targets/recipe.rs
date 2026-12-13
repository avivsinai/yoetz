#![no_main]
use libfuzzer_sys::fuzz_target;

#[path = "../../crates/yoetz-cli/src/browser/recipe.rs"]
mod recipe;
use recipe::{Recipe, RecipeTransport};

// Start with browser.rs::recipe_yaml_parses_transport_order. Generate YAML
// string scalars via JSON quoting so punctuation and newlines remain data.
fuzz_target!(|data: &[u8]| {
    let data = &data[..data.len().min(256)];
    let arg: String = data
        .iter()
        .map(|&b| match b {
            32..=126 => char::from(b),
            0..=15 => '\n',
            16..=31 => '\t',
            _ => 'λ',
        })
        .collect();
    let delay = u64::from(data.first().copied().unwrap_or_default());
    let nulls = data.len() % 5;
    let quoted = serde_json::to_string(&arg).unwrap();
    let mut yaml = include_str!("../corpus/recipe/transport.yaml").to_owned();
    yaml.push_str(&"  - null\n".repeat(nulls));
    yaml.push_str(&format!("  - action: fill\n    args: [{quoted}]\n    sleep_ms: {delay}\n    timeout_ms: 3000\n    skip_if: 'false'\n"));
    let parsed: Recipe = serde_saphyr::from_str(&yaml).unwrap();
    assert_eq!(parsed.name.as_deref(), Some("chatgpt"));
    assert!(parsed.defaults.is_none());
    assert_eq!(
        parsed.transports.unwrap().last(),
        Some(&RecipeTransport::Manual)
    );
    assert_eq!(parsed.steps.len(), nulls + 2);
    assert_eq!(parsed.steps[0].action.as_deref(), Some("open"));
    assert!(parsed.steps[1..=nulls].iter().all(|s| s.action.is_none()));
    let step = parsed.steps.last().unwrap();
    assert_eq!(step.action.as_deref(), Some("fill"));
    assert_eq!(step.args.as_ref().unwrap(), &[arg]);
    assert_eq!(step.sleep_ms, Some(delay));
    assert_eq!(step.timeout_ms, Some(3000));
    assert_eq!(step.skip_if.as_deref(), Some("false"));
});
