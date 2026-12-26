use serde::Deserialize;
use std::collections::BTreeMap;

#[derive(Clone, Copy, Debug, Deserialize, Eq, PartialEq)]
#[serde(rename_all = "kebab-case")]
pub enum RecipeTransport {
    DevBrowser,
    AgentBrowser,
    ChromeDevtoolsMcp,
    ChromeExtensionNative,
    Manual,
}

#[derive(Clone, Debug, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Recipe {
    pub name: Option<String>,
    pub transports: Option<Vec<RecipeTransport>>,
    pub defaults: Option<BTreeMap<String, String>>,
    #[serde(deserialize_with = "deserialize_recipe_steps")]
    pub steps: Vec<RecipeStep>,
}

fn deserialize_recipe_steps<'de, D>(deserializer: D) -> Result<Vec<RecipeStep>, D::Error>
where
    D: serde::Deserializer<'de>,
{
    // Preserve the prior parser's null-as-empty behavior for steps, without
    // accepting an absent steps field or disabling validation of non-null values.
    Ok(
        Option::<Vec<Option<RecipeStep>>>::deserialize(deserializer)?
            .unwrap_or_default()
            .into_iter()
            .map(Option::unwrap_or_default)
            .collect(),
    )
}

/// Accepts a quoted number too, because recipes quote the numbers in `defaults`.
fn deserialize_number<'de, D>(deserializer: D) -> Result<Option<u64>, D::Error>
where
    D: serde::Deserializer<'de>,
{
    #[derive(Deserialize)]
    #[serde(untagged, expecting = "expected a whole number")]
    enum Number {
        Plain(u64),
        Quoted(String),
    }
    match Option::<Number>::deserialize(deserializer)? {
        Some(Number::Plain(number)) => Ok(Some(number)),
        Some(Number::Quoted(text)) => text
            .trim()
            .parse()
            .map(Some)
            .map_err(|_| serde::de::Error::custom("expected a whole number")),
        None => Ok(None),
    }
}

#[derive(Clone, Debug, Default, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct RecipeStep {
    pub action: Option<String>,
    pub args: Option<Vec<String>>,
    #[serde(default, deserialize_with = "deserialize_number")]
    pub sleep_ms: Option<u64>,
    #[serde(default, deserialize_with = "deserialize_number")]
    pub timeout_ms: Option<u64>,
    /// JS expression evaluated in the page context. If it returns a truthy
    /// value, the step (action + sleep) is skipped. Useful for conditional
    /// steps like "only upload if the bundle is large".
    pub skip_if: Option<String>,
}
