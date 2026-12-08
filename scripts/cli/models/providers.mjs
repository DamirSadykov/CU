import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { CLAUDE_CODE_ENGINE } from "./claude-code.mjs";
import { AGY_ENGINE } from "./agy.mjs";
import { CODEX_ENGINE } from "./codex.mjs";

// Shared with src-tauri/src/analytics/codex.rs. Keeping the model-family
// matching and rates in data prevents the CLI and analytics window from
// silently assigning different prices to the same rollout model.
export const OPENAI_PRICES = Object.freeze(JSON.parse(readFileSync(
  fileURLToPath(new URL("./openai-prices.json", import.meta.url)),
  "utf8",
)));

function openAiRates(model) {
  const candidate = String(model || "").toLowerCase();
  const rule = OPENAI_PRICES.find(({ match, models }) =>
    models.some((name) => match === "exact" ? candidate === name : candidate.includes(name)),
  );
  return rule ? [rule.input, rule.cached_input, rule.output] : null;
}

export function openAiCost(model, usage, profile = {}) {
  if (!usage) return null;
  const configured = [profile.input_cost_per_million, profile.cached_input_cost_per_million, profile.output_cost_per_million];
  const rates = configured.every((n) => typeof n === "number") ? configured : openAiRates(model);
  if (!rates) return null;
  const input = Number(usage.input_tokens ?? usage.input ?? 0), cached = Number(usage.cached_input_tokens ?? usage.cached_input ?? 0);
  const cacheWrite = Number(usage.cache_write_input_tokens ?? usage.cache_write_input ?? 0), output = Number(usage.output_tokens ?? usage.output ?? 0);
  return (Math.max(0, input - cached - cacheWrite) * rates[0] + cached * rates[1] + cacheWrite * rates[0] * 1.25 + output * rates[2]) / 1_000_000;
}

export function geminiCost(model, usage) {
  if (!usage || !String(model || "").toLowerCase().includes("gemini")) return null;
  const m = model.toLowerCase();
  const rates = /carbon|argon/.test(m) ? [4, 0.2, 20] : m.includes("neon") ? [3, 0.15, 15]
    : m.includes("hydrogen") ? [1.5, 0.075, 7.5] : /3\.8|3\.6/.test(m) ? [0.75, 0.075, 3.75]
    : m.includes("3.5") && /flash[-_]lite/.test(m) ? [0.3, 0.03, 2.5]
    : /flash[-_]lite/.test(m) ? [0.1, 0.025, 0.4] : m.includes("flash") ? [0.3, 0.075, 2.5] : [1.25, 0.3125, 10];
  return (Number(usage.input_tokens ?? 0) * rates[0] + Number(usage.cache_read_tokens ?? 0) * rates[1]
    + Number(usage.output_tokens ?? 0) * rates[2]) / 1_000_000;
}

export class Provider {
  constructor(definition) { Object.assign(this, definition); Object.freeze(this); }
}

export const PROVIDERS = Object.freeze({
  anthropic: new Provider({ id: "anthropic", label: "Anthropic", engine: CLAUDE_CODE_ENGINE, cost: (_m, _u, parsed) => parsed?.costUsd ?? null }),
  gemini: new Provider({ id: "gemini", label: "Gemini (Antigravity)", engine: AGY_ENGINE, cost: geminiCost }),
  openai: new Provider({ id: "openai", label: "OpenAI", engine: CODEX_ENGINE, cost: openAiCost }),
});

export function getProvider(value) {
  const id = typeof value === "string" ? value.toLowerCase() : String(value?.provider || value?.id || "").toLowerCase();
  if (!PROVIDERS[id]) throw new Error(`unknown provider "${id}"`);
  return PROVIDERS[id];
}

export function providerCost(provider, model, usage, profile = {}, parsed = null) {
  const p = getProvider(provider);
  return p.id === "anthropic" ? p.cost(model, usage, parsed) : p.cost(model, usage, profile);
}
