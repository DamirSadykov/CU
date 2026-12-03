import { describe, expect, it, vi } from "vitest";
import { modelCatalog } from "./model-catalog.mjs";
import { allowedModel } from "./model-choice.mjs";
import { createCandidate } from "../models/candidate.mjs";

const bin = process.execPath;
const codexReply = { status: 0, stdout: JSON.stringify({ models: [
  { slug: "future-model", visibility: "list" }, { slug: "future-model", visibility: "list" },
  { slug: "private-preview", visibility: "hide" }, { slug: "claude-other", visibility: "list" },
  { slug: "--invalid", visibility: "list" },
] }) };

describe("agent model discovery", () => {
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
    const glm = modelCatalog("glm");
    expect(glm.source).toBe("fallback");
    expect(glm.models).toContain("glm-5.1");
    expect(allowedModel("glm", "glm-5.1", glm.models)).toBe(true);
    expect(allowedModel("glm", "claude-opus-5-5", glm.models)).toBe(false);

    const gemini = modelCatalog("gemini");
    expect(gemini.source).toBe("fallback");
    expect(gemini.models).toContain("gemini-3-pro");
    expect(allowedModel("gemini", "gemini-3-pro", gemini.models)).toBe(true);
    expect(allowedModel("gemini", "gpt-5.6-sol", gemini.models)).toBe(false);
  });
});
