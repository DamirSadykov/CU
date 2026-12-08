export function isRunnableProvider(config) {
  return Boolean(config?.tos_allows_cli && config?.has_engine);
}

export function fallbackCatalog(config) {
  return { source: "fallback", models: [...config.models, ...Object.keys(config.aliases ?? {})] };
}

export function validModelId(provider, model) {
  if (!["anthropic", "openai", "glm", "gemini"].includes(provider)) return false;
  if (typeof model !== "string" || !/^[a-zA-Z0-9][a-zA-Z0-9._:/+-]*(?:\[[a-zA-Z0-9]+\])?$/.test(model)) return false;
  if (provider === "glm" || provider === "gemini") return model.toLowerCase().startsWith(`${provider}-`);
  return provider === "openai" ? !/^claude-/i.test(model) : !/^gpt-/i.test(model);
}

export function allowedModel(provider, model, models, saved) {
  return validModelId(provider, model) && (models.includes(model) || (saved?.provider === provider && saved.model === model));
}
