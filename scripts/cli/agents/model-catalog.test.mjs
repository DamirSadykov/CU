import { describe, expect, it, vi } from "vitest";
import { modelCatalog } from "./model-catalog.mjs";
import { allowedModel } from "./model-choice.mjs";
import { createCandidate } from "../models/candidate.mjs";
import { AGENT_PROVIDER_MANIFEST, PROVIDERS } from "./agents.mjs";

const bin = process.execPath;
const codexReply = { status: 0, stdout: JSON.stringify({ models: [
  { slug: "future-model", visibility: "list" }, { slug: "future-model", visibility: "list" },
  { slug: "private-preview", visibility: "hide" }, { slug: "claude-other", visibility: "list" },
  { slug: "--invalid", visibility: "list" },
] }) };

describe("agent model discovery", () => {
  it("reads official agy tab-separated models and keeps only Gemini IDs", () => {
    const run = vi.fn(() => ({ status: 0, stdout: "Fetching available models...\ngemini-4-neon-low\tGemini 4 Neon (Low)\r\ngemini-4-neon-low\tduplicate\nclaude-opus-5-5-low\tClaude\n--invalid\tbad\ngemini-4-carbon-high\tGemini 4 Carbon (High)\n" }));
    expect(modelCatalog("gemini", { bin, run })).toEqual({ source: "cli", models: ["gemini-4-neon-low", "gemini-4-carbon-high"] });
    expect(run).toHaveBeenCalledExactlyOnceWith(bin, ["models"], expect.objectContaining({ input: "", timeout: 12000, windowsHide: true }));
  });

  it.each([{ status: 1, stderr: "Please sign in" }, { status: 0, stdout: "no models" },
    { status: 0, stdout: "claude-opus-5-5-low\tClaude" }, { error: { code: "ENOENT" } }])("falls back when agy models is unavailable", reply => {
    expect(modelCatalog("gemini", { bin, run: () => reply })).toMatchObject({ source: "fallback", models: expect.arrayContaining(["gemini-3-pro"]) });
  });

  it("offers only visible, distinct model IDs from Codex, without a turn", () => {
    const run = vi.fn(() => codexReply);
    expect(modelCatalog("openai", { run, bin })).toEqual({ source: "cli", models: ["future-model"] });
    expect(run).toHaveBeenCalledExactlyOnceWith(bin, ["debug", "models"], expect.objectContaining({ input: "" }));
  });

  it("tries the CLI's bundled catalog before CU defaults", () => {
    const run = vi.fn().mockReturnValueOnce({ status: 1 }).mockReturnValueOnce(codexReply);
    expect(modelCatalog("openai", { run, bin })).toEqual({ source: "bundled", models: ["future-model"] });
    expect(run.mock.calls[1][1]).toEqual(["debug", "models", "--bundled"]);
  });

  it("reads only the matching Claude initialization reply, preserving selection aliases", () => {
    const run = vi.fn((_file, args, { input }) => {
      const request = JSON.parse(input);
      expect(request.request).toEqual({ subtype: "initialize" });
      expect(args).toContain("--no-session-persistence");
      const reply = { type: "control_response", response: { request_id: request.request_id, subtype: "success",
        response: { models: [{ value: "default" }, { value: "opus" }, { value: "claude-future[1m]" }], account: { unused: true } } } };
      return { status: 0, stdout: [JSON.stringify({ type: "system" }), JSON.stringify(reply)].join("\n") };
    });
    const { models, source } = modelCatalog("anthropic", { run, bin });
    expect({ source, models }).toEqual({ source: "cli", models: ["default", "opus", "claude-future[1m]"] });
    expect(createCandidate({ provider: "anthropic", model: models[0] }).argv().args).not.toContain("--model");
    expect(createCandidate({ provider: "anthropic", model: models[1] }).argv().args).toContain("opus");
  });

  it.each([{ status: null, error: new Error("offline") }, { status: 0, stdout: "{}" },
    { status: 0, stdout: '{"models":[]}' }, { status: 0, stdout: "invalid" }])("uses a labelled fallback on unavailable data", result => {
    const saved = { provider: "openai", model: "future-model" };
    const catalog = modelCatalog("openai", { bin, run: () => result });
    expect(catalog.source).toBe("fallback");
    expect(allowedModel("openai", saved.model, catalog.models, saved)).toBe(true);
    expect(allowedModel("openai", saved.model, catalog.models)).toBe(false);
    expect(allowedModel("anthropic", saved.model, [], saved)).toBe(false);
  });

  it("returns fallback catalogs and validates model prefixes for glm and gemini", () => {
    expect(PROVIDERS).toEqual(["anthropic", "openai", "gemini"]);
    expect(Object.keys(AGENT_PROVIDER_MANIFEST.providers)).toEqual(["anthropic", "openai", "glm", "gemini"]);
    const run = vi.fn();
    const glm = modelCatalog("glm", { run });
    expect(glm.source).toBe("fallback");
    expect(glm.models).toContain("glm-5.1");
    expect(allowedModel("glm", "glm-5.1", glm.models)).toBe(true);
    expect(allowedModel("glm", "claude-opus-5-5", glm.models)).toBe(false);

    const gemini = modelCatalog("gemini", { run });
    expect(gemini.source).toBe("fallback");
    expect(gemini.models).toContain("gemini-3-pro");
    expect(allowedModel("gemini", "gemini-3-pro", gemini.models)).toBe(true);
    expect(allowedModel("gemini", "gpt-5.6-sol", gemini.models)).toBe(false);
    expect(run).toHaveBeenCalledOnce();
  });
});
