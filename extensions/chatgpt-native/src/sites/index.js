import { chatgptSiteAdapter } from "./chatgpt.js";
import { claudeSiteAdapter } from "./claude.js";
import { geminiSiteAdapter } from "./gemini.js";

const adapters = new Map([
  [chatgptSiteAdapter.recipe, chatgptSiteAdapter],
  [claudeSiteAdapter.recipe, claudeSiteAdapter],
  [geminiSiteAdapter.recipe, geminiSiteAdapter]
]);

export function advertisedRecipes() {
  return [...adapters.keys()];
}

export function siteAdapterForRecipe(value) {
  const recipe = value == null ? "chatgpt" : value;
  const adapter = typeof recipe === "string" ? adapters.get(recipe) : null;
  if (adapter) {
    return adapter;
  }
  const error = new Error(`recipe ${JSON.stringify(recipe)} is not available in this extension build; rejected before side effects`);
  error.code = "unsupported_recipe";
  throw error;
}
