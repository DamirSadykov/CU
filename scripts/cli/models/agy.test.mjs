import { describe, expect, it, vi } from "vitest";
import { AGY_ENGINE, agyArgv, agyInput, parseAgyResult, observeAgyConversation } from "./agy.mjs";
import { createCandidate } from "./candidate.mjs";
import { getProvider, geminiCost, providerCost } from "./providers.mjs";

const result = { conversation_id: "conversation-1", status: "SUCCESS", response: "OK\n",
  usage: { input_tokens: 11349, output_tokens: 34, thinking_tokens: 32, cache_read_tokens: 800, total_tokens: 12183 } };
const stream = [JSON.stringify({ event: "init", conversation_id: "conversation-1" }),
  JSON.stringify({ event: "step_update", step_update: { text_delta: "ignored intermediate text" } }),
  JSON.stringify({ event: "result", result })].join("\r\n") + "\r\n";

describe("official agy engine", () => {
  it("registers Gemini without enabling GLM", () => {
    expect(getProvider("gemini").engine).toBe(AGY_ENGINE);
    expect(() => getProvider("glm")).toThrow("unknown provider");
    expect(AGY_ENGINE.guard().active).toBe(false);
  });

  it.each(["read-only", "workspace-write"])("uses official flags for %s without auto-approval", sandbox => {
    const argv = agyArgv({ model: "gemini-4-neon-low", reasoning_effort: "high" },
      { bin: ["C:/Program Files/agy.exe", "prefix"], sandbox, addDirs: ["D:/one", "D:/one", "D:/two"] });
    expect(argv.file).toBe("C:/Program Files/agy.exe");
    expect(argv.args).toEqual(["prefix", "--input-format", "stream-json", "--output-format", "stream-json",
      "--mode", sandbox === "read-only" ? "plan" : "accept-edits", "--sandbox", "--disable-slash-commands",
      "--model", "gemini-4-neon-low", "--effort", "high", "--add-dir", "D:/one", "--add-dir", "D:/two", "-p", ""]);
    expect(argv.args).not.toContain("--dangerously-skip-permissions");
  });

  it("honors AGY_BIN for execution and availability", () => {
    vi.stubEnv("AGY_BIN", "D:/official/agy.exe");
    try {
      expect(agyArgv().file).toBe("D:/official/agy.exe");
      const run = vi.fn(() => ({ status: 0 }));
      expect(AGY_ENGINE.available({ run }).available).toBe(true);
      expect(run).toHaveBeenCalledWith("D:/official/agy.exe", ["--version"], expect.objectContaining({ windowsHide: true }));
    } finally { vi.unstubAllEnvs(); }
  });

  it("does not silently resume a parent or accept an invalid sandbox", () => {
    expect(() => agyArgv({}, { inherit: "parent" })).toThrow("forking");
    expect(() => agyArgv({}, { sandbox: "unsafe" })).toThrow("unknown sandbox");
    expect(agyArgv().args).not.toContain("--model");
  });

  it("encodes multiline prompts as one official user event", () => {
    const prompt = 'quotes " & %PATH%\nПривет\n/command';
    expect(JSON.parse(agyInput(prompt))).toEqual({ event: "user", message: { role: "user", content: prompt } });
    expect(agyInput(prompt).split("\n")).toHaveLength(2);
  });

  it.each([JSON.stringify(result), "log noise\n" + stream])("normalizes JSON and official NDJSON final results", stdout => {
    expect(parseAgyResult(stdout)).toEqual({ sessionId: "agy:conversation-1", answer: "OK\n", usage: result.usage,
      error: "", costUsd: null, raw: result });
  });

  it.each(["", "invalid", "{}", "null", '[]', '{"event":"init","conversation_id":"unfinished"}',
    '{"event":"result","result":null}'])("requires a completed result: %s", stdout => {
    expect(parseAgyResult(stdout)).toBeNull();
  });

  it("extracts structured errors, including an error without a message", () => {
    expect(parseAgyResult(JSON.stringify({ ...result, status: "ERROR", error: "quota exceeded" })).error).toBe("quota exceeded");
    expect(parseAgyResult(JSON.stringify({ status: "ERROR" })).error).toBe("agy reported an error");
  });

  it("observes a conversation across chunk boundaries without using step IDs", () => {
    const onSession = vi.fn();
    const observe = observeAgyConversation(onSession);
    observe(stream.slice(0, 20));
    expect(onSession).not.toHaveBeenCalled();
    observe(stream.slice(20));
    expect(onSession).toHaveBeenCalledExactlyOnceWith("agy:conversation-1");
  });

  it.each([
    [{ error: { code: "ENOENT" } }, "missing"],
    [{ stderr: "Please sign in to view available models.", code: 1 }, "auth"],
    [{ stderr: "You are not logged into Antigravity", code: 1 }, "auth"],
    [{ stderr: "quota exhausted", code: 1 }, "limit"],
    [{ stderr: "model unavailable", code: 1 }, "model"],
    [{ timedOut: true, stderr: "Please sign in", code: 1 }, "timeout"],
  ])("classifies CLI failures", (failure, reason) => expect(AGY_ENGINE.classifyFailure(failure)).toBe(reason));

  it("runs through Candidate with encoded stdin, usage, cost and observed session", async () => {
    const onSession = vi.fn();
    const spawn = vi.fn(async (_file, _args, options) => {
      options.onStdout(stream);
      return { code: 0, stdout: stream, stderr: "diagnostic only" };
    });
    const run = await createCandidate({ provider: "gemini", model: "gemini-4-neon-low" }).run({ spawn, prompt: "work", onSession });
    expect(spawn.mock.calls[0][2].input).toBe(agyInput("work"));
    expect(onSession).toHaveBeenCalledWith("agy:conversation-1");
    expect(run).toMatchObject({ ok: true, engine: "agy", sessionId: "agy:conversation-1", answer: "OK\n", usage: result.usage, guard: "absent" });
    expect(run.costUsd).toBe(geminiCost("gemini-4-neon-low", result.usage));
  });

  it.each([
    [{ code: 0, stdout: JSON.stringify({ status: "ERROR", error: "quota exceeded" }) }, "limit"],
    [{ code: 1, stdout: "", stderr: "Please sign in" }, "auth"],
    [{ code: 0, stdout: "not JSON" }, "model"],
    [{ code: null, error: { code: "ENOENT", message: "missing" } }, "missing"],
  ])("returns failed attempts rather than accepting malformed output", async (reply, reason) => {
    const run = await createCandidate({ provider: "gemini", model: "gemini-4-neon-low" }).run({ spawn: async () => reply });
    expect(run).toMatchObject({ ok: false, reason });
  });
});

describe("Gemini pricing matches analytics/gemini.rs", () => {
  it.each([
    ["gemini-4-carbon", 4, .2, 20], ["gemini-pro-orchestrator-argon", 4, .2, 20],
    ["gemini-4-neon-low", 3, .15, 15], ["gemini-4-hydrogen", 1.5, .075, 7.5],
    ["gemini-3.8-flash", .75, .075, 3.75], ["gemini-3.6-pro", .75, .075, 3.75],
    ["gemini-3.5-flash-lite", .3, .03, 2.5], ["gemini-2.5-flash-lite", .1, .025, .4],
    ["gemini-2.5-flash_lite", .1, .025, .4], ["gemini-2.5-flash", .3, .075, 2.5],
    ["GEMINI-2.5-PRO", 1.25, .3125, 10],
  ])("prices uncached input, separate cache reads and output for %s", (model, input, cache, output) => {
    expect(providerCost("gemini", model, { input_tokens: 1e6, output_tokens: 1e6, cache_read_tokens: 1e6, thinking_tokens: 500 })).toBeCloseTo(input + cache + output);
  });
  it("keeps missing usage and unknown models unpriced", () => {
    expect(geminiCost("gemini-pro", null)).toBeNull();
    expect(geminiCost("unknown", {})).toBeNull();
    expect(geminiCost("gemini-pro", {})).toBe(0);
  });
});
