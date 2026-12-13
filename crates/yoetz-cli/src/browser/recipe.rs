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

#[derive(Clone, Debug, Default, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct RecipeStep {
    pub action: Option<String>,
    pub args: Option<Vec<String>>,
    pub sleep_ms: Option<u64>,
    pub timeout_ms: Option<u64>,
    /// JS expression evaluated in the page context. If it returns a truthy
    /// value, the step (action + sleep) is skipped. Useful for conditional
    /// steps like "only upload if the bundle is large".
    pub skip_if: Option<String>,
}
