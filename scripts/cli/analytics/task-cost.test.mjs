// Unit tests for the attribution parser (`cli.mjs task-cost`, t#87).
//
// parseSessionEvidence(raw) reads a session's JSONL transcript and returns
// { moves, touched, mentions }: the tasks the session MOVED into a worked
// status (with bracketing timestamps), the tasks it worked without a move
// (comment add / handoff), and corroboration-only mentions (user text, triage
// CLI verbs). The join (Rust) attributes tokens only when the evidence names
// exactly one task — so what matters here is that the parser neither invents
// evidence (echoes, non-CLI commands, triage re-shelving, hook/system
// injections, board dumps in tool_results) nor drops it (multiple moves in one
// command, '#'-prefixed refs).

import { describe, it, expect, afterEach, vi } from "vitest";
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from "node:fs";
import path from "node:path";
import { parseCodexUsage, parseSessionEvidence, parseSessionMoves, parseCodexEvidence,
  parseGlmEvidence, parseGeminiEvidence, resolveCodexRollouts, resolveProviderTranscripts, analyze, run } from "./task-cost.mjs";

// One transcript line: a Bash tool_use running `cmd` at `ts`.
const bashLine = (cmd, ts = "2026-07-16T10:00:00Z") =>
  JSON.stringify({
    timestamp: ts,
    message: {
      content: [{ type: "tool_use", name: "Bash", input: { command: cmd } }],
    },
  });

// One transcript line: what the human typed (content is a plain string).
const userLine = (text, extra = {}) =>
  JSON.stringify({ type: "user", message: { content: text }, ...extra });

const CLI = 'node "D:\\\\app\\\\scripts\\\\cli.mjs"';

describe("parseCodexUsage", () => {
  it("prices suffixed Codex models with the shared window rule", () => {
    const raw = [
      JSON.stringify({ type: "session_meta", payload: { id: "codex-1", cwd: "D:\\\\work\\\\app" } }),
      JSON.stringify({ type: "turn_context", payload: { model: "gpt-5.6-sol-preview" } }),
      JSON.stringify({
        type: "event_msg",
        timestamp: "2026-10-19T10:00:00Z",
        payload: {
          type: "token_count",
          info: {
            total_token_usage: { input_tokens: 100, cached_input_tokens: 40, output_tokens: 10 },
            last_token_usage: { input_tokens: 100, cached_input_tokens: 40, output_tokens: 10 },
          },
        },
      }),
    ].join("\n");
    expect(parseCodexUsage(raw)).toMatchObject({
      session: "codex-1",
      project: "app",
      model: "gpt-5.6-sol-preview",
      cost_usd: (60 * 4 + 40 * 0.4 + 10 * 20) / 1_000_000,
    });
  });
});

describe("parseSessionMoves", () => {
  // The command was `set-status` until t#310 renamed it to `set status`; both
  // spellings must be read, or every transcript older than the rename stops
  // attributing.
  it("reads both spellings of the status move", () => {
    for (const cmd of ["set status 42 in_progress", "set-status 42 in_progress"]) {
      const moves = parseSessionMoves(bashLine(`${CLI} todos ${cmd}`));
      expect(moves).toHaveLength(1);
      expect(moves[0]).toMatchObject({ ref: "42", statuses: ["in_progress"] });
    }
  });

  it("records a worked move with its ref, status and timestamp", () => {
    const raw = bashLine(`${CLI} todos set-status 42 in_progress`);
    expect(parseSessionMoves(raw)).toEqual([
      {
        ref: "42",
        statuses: ["in_progress"],
        first_ts: "2026-07-16T10:00:00Z",
        last_ts: "2026-07-16T10:00:00Z",
      },
    ]);
  });

  it("merges repeated moves of one task and brackets the timestamps", () => {
    const raw = [
      bashLine(`${CLI} todos set-status 42 in_progress`, "2026-07-16T10:00:00Z"),
      bashLine(`${CLI} todos set-status #42 done`, "2026-07-16T12:00:00Z"),
    ].join("\n");
    const moves = parseSessionMoves(raw);
    expect(moves).toHaveLength(1);
    expect(moves[0].statuses).toEqual(["in_progress", "done"]);
    expect(moves[0].first_ts).toBe("2026-07-16T10:00:00Z");
    expect(moves[0].last_ts).toBe("2026-07-16T12:00:00Z");
  });

  it("keeps distinct tasks separate, including uuid refs and && chains", () => {
    const raw = bashLine(
      `${CLI} todos set-status 7 done && ${CLI} todos set-status aa0d4a5e-d69a review`,
    );
    const refs = parseSessionMoves(raw).map((m) => m.ref);
    expect(refs.sort()).toEqual(["7", "aa0d4a5e-d69a"]);
  });

  it("ignores triage moves (backlog/queue) — re-shelving is not work", () => {
    const raw = [
      bashLine(`${CLI} todos set-status 5 backlog`),
      bashLine(`${CLI} todos set-status 6 queue`),
    ].join("\n");
    expect(parseSessionMoves(raw)).toEqual([]);
  });

  it("requires a real CLI invocation — an echo of the string is not a move", () => {
    const raw = bashLine(`echo "todos set-status 42 done"`);
    expect(parseSessionMoves(raw)).toEqual([]);
  });

  it("ignores non-Bash tool_use, malformed lines and prose mentions", () => {
    const raw = [
      "not json at all set-status",
      JSON.stringify({
        timestamp: "2026-07-16T10:00:00Z",
        message: { content: [{ type: "text", text: "run set-status 42 done" }] },
      }),
      JSON.stringify({
        message: {
          content: [
            { type: "tool_use", name: "Edit", input: { command: `${CLI} todos set-status 42 done` } },
          ],
        },
      }),
    ].join("\n");
    expect(parseSessionMoves(raw)).toEqual([]);
  });

  it("survives a line without a timestamp", () => {
    const raw = JSON.stringify({
      message: {
        content: [
          { type: "tool_use", name: "Bash", input: { command: `${CLI} todos set-status 42 done` } },
        ],
      },
    });
    expect(parseSessionMoves(raw)).toEqual([
      { ref: "42", statuses: ["done"], first_ts: null, last_ts: null },
    ]);
  });
});

describe("parseSessionEvidence — touched", () => {
  it("collects comment add and handoff targets, id and number alike", () => {
    const raw = [
      bashLine(`${CLI} todos comment add 87 --text "нашёл причину"`),
      bashLine(`${CLI} todos handoff set aa0d4a5e-d69a --text "baton"`),
      bashLine(`${CLI} todos handoff #91`),
    ].join("\n");
    const ev = parseSessionEvidence(raw);
    expect(ev.touched).toEqual(["87", "91", "aa0d4a5e-d69a"]);
    expect(ev.moves).toEqual([]);
  });

  it("does not let `handoff set` swallow the word `set` as a ref", () => {
    const raw = bashLine(`${CLI} todos handoff set 87 --text "x"`);
    expect(parseSessionEvidence(raw).touched).toEqual(["87"]);
  });

  it("requires a real CLI invocation for touches too", () => {
    const raw = bashLine(`echo "comment add 42"`);
    expect(parseSessionEvidence(raw).touched).toEqual([]);
  });
});

describe("parseSessionEvidence — mentions", () => {
  it("collects t#N and #N from user text, but never bare numbers", () => {
    const raw = userLine("продолжай t#87, потом глянь #92 и вариант 3");
    expect(parseSessionEvidence(raw).mentions).toEqual(["87", "92"]);
  });

  it("collects refs from triage CLI verbs, including both dep args", () => {
    const raw = [
      bashLine(`${CLI} todos set-priority 5 high`),
      bashLine(`${CLI} todos dep add 7 #9`),
    ].join("\n");
    expect(parseSessionEvidence(raw).mentions).toEqual(["5", "7", "9"]);
  });

  it("ignores hook and system injections: system-reminder, isMeta, sidechain", () => {
    const raw = [
      userLine("привет <system-reminder>задачи: #86 [in_progress] t#87</system-reminder> как дела"),
      userLine("Stop hook feedback: task #63 needs a handoff", { isMeta: true }),
      userLine("работай над t#99", { isSidechain: true }),
    ].join("\n");
    expect(parseSessionEvidence(raw).mentions).toEqual([]);
  });

  it("ignores tool_result echoes of the board and assistant free text", () => {
    const raw = [
      JSON.stringify({
        type: "user",
        message: {
          content: [{ type: "tool_result", content: "#86 [in_progress] t#87 доска" }],
        },
      }),
      JSON.stringify({
        type: "assistant",
        message: { content: [{ type: "text", text: "на доске t#86, t#87 и t#88" }] },
      }),
    ].join("\n");
    expect(parseSessionEvidence(raw).mentions).toEqual([]);
  });

  it("drops evidence from a command whose tool_result is an error", () => {
    // A rejected permission or a failing CLI run (`set-status 99999`, bogus
    // status) must not credit a move that never happened.
    const use = (id, cmd) =>
      JSON.stringify({
        timestamp: "2026-07-16T10:00:00Z",
        message: { content: [{ type: "tool_use", id, name: "Bash", input: { command: cmd } }] },
      });
    const result = (id, is_error) =>
      JSON.stringify({
        type: "user",
        message: { content: [{ type: "tool_result", tool_use_id: id, is_error, content: "x" }] },
      });
    const raw = [
      use("t1", `${CLI} todos set-status 99999 done`),
      result("t1", true),
      use("t2", `${CLI} todos comment add 7 --text "y"`),
      result("t2", true),
      use("t3", `${CLI} todos set-status 42 done`),
      result("t3", false),
    ].join("\n");
    const ev = parseSessionEvidence(raw);
    expect(ev.moves.map((m) => m.ref)).toEqual(["42"]);
    expect(ev.touched).toEqual([]);
  });

  it("keeps evidence when the command's result never reached the transcript", () => {
    // Truncated tail: no tool_result at all → benefit of the doubt.
    const raw = JSON.stringify({
      timestamp: "2026-07-16T10:00:00Z",
      message: {
        content: [
          { type: "tool_use", id: "t9", name: "Bash", input: { command: `${CLI} todos set-status 42 done` } },
        ],
      },
    });
    expect(parseSessionEvidence(raw).moves.map((m) => m.ref)).toEqual(["42"]);
  });

  it("does not read a --scheduled date or triage set-status as a mention", () => {
    const raw = [
      bashLine(`${CLI} todos add "x" --scheduled 2026-07-19`),
      bashLine(`${CLI} todos set-status 5 backlog`),
    ].join("\n");
    const ev = parseSessionEvidence(raw);
    expect(ev.mentions).toEqual([]);
    expect(ev.moves).toEqual([]);
  });
});


const jsonl = (...records) => records.map((rec) => JSON.stringify(rec)).join("\n");
const codexCall = (id, cmd, extra = {}) => ({
  type: "response_item", timestamp: "2026-12-03T10:00:00Z",
  payload: { type: "function_call", name: "functions.exec_command", call_id: id, arguments: JSON.stringify({ cmd }), ...extra },
});
const codexResult = (id, output, extra = {}) => ({
  type: "response_item", payload: { type: "function_call_output", call_id: id, output, ...extra },
});

describe("parseCodexEvidence", () => {
  it("extracts worked moves, touches and triage refs without reading output or prose", () => {
    const raw = jsonl(
      { type: "event_msg", payload: { type: "user_message", message: "исправь t#42 и #43, вариант 7" } },
      codexCall("a", `${CLI} todos set status #42 in_progress`),
      codexResult("a", JSON.stringify({ exit_code: 0, output: "t#999" })),
      codexCall("b", `${CLI} todos comment add 42 --text 'x'; ${CLI} todos handoff set 44 --text 'y'`),
      codexCall("c", `${CLI} todos set priority 45 high; ${CLI} todos dep add 46 #47; ${CLI} todos ref list 48`),
      codexCall("d", `${CLI} todos set status 49 queue`),
      { type: "response_item", payload: { type: "message", role: "assistant", content: [{ type: "output_text", text: "t#998" }] } },
    );
    expect(parseCodexEvidence(raw)).toEqual({
      moves: [{ ref: "42", statuses: ["in_progress"], first_ts: "2026-12-03T10:00:00Z", last_ts: "2026-12-03T10:00:00Z" }],
      touched: ["42", "44"], mentions: ["42", "43", "45", "46", "47", "48"],
    });
  });

  it("handles custom calls and functions.exec JavaScript wrappers", () => {
    const raw = jsonl(
      codexCall("a", "", { type: "custom_tool_call", name: "functions.exec", input: `text(await tools.exec_command({cmd: '${CLI} todos set-status 42 done'}));` }),
      codexResult("a", { content: [{ type: "text", text: JSON.stringify({ exit_code: 0 }) }] }, { type: "custom_tool_call_output" }),
    );
    expect(parseCodexEvidence(raw).moves[0]).toMatchObject({ ref: "42", statuses: ["done"] });
  });

  it.each([
    { exit_code: 1 }, { is_error: true }, { isError: true }, { error: "permission denied" },
    "Process exited with code 2", "Command exited with code -1.", "approval denied",
    JSON.stringify({ content: [{ type: "text", text: JSON.stringify({ exit_code: 7 }) }] }),
  ])("discards all evidence from failed result %j", (output) => {
    const raw = jsonl(codexCall("a", `${CLI} todos set status 42 done; ${CLI} todos comment add 43; ${CLI} todos set priority 44 high`), codexResult("a", output));
    expect(parseCodexEvidence(raw)).toEqual({ moves: [], touched: [], mentions: [] });
  });

  it("keeps unrelated successful calls and truncated tails", () => {
    const raw = jsonl(
      codexResult("bad", { exit_code: 1 }),
      codexCall("bad", `${CLI} todos handoff 1`),
      codexCall("ok", `${CLI} todos handoff 2`), codexResult("ok", { exit_code: 0 }),
      codexCall("tail", `${CLI} todos handoff 3`),
    ) + "\n{broken";
    expect(parseCodexEvidence(raw).touched).toEqual(["2", "3"]);
  });

  it("discards a running command when its later poll reports failure", () => {
    const raw = jsonl(
      codexCall("a", `${CLI} todos set status 42 done`), codexResult("a", { session_id: 77, output: "" }),
      codexCall("poll", "", { name: "functions.write_stdin", arguments: JSON.stringify({ session_id: 77 }) }),
      codexResult("poll", { exit_code: 1 }),
    );
    expect(parseCodexEvidence(raw).moves).toEqual([]);
  });

  it.each(["Script running with cell ID cell-77", { cell_id: "cell-77" }])("links exec cells through repeated wait calls: %j", (pending) => {
    const raw = jsonl(
      codexCall("a", "", { type: "custom_tool_call", name: "functions.exec", input: `text(await tools.exec_command({cmd: '${CLI} todos set status 42 done'}));` }),
      codexResult("a", pending, { type: "custom_tool_call_output" }),
      codexCall("ok", `${CLI} todos set status 43 done`), codexResult("ok", { exit_code: 0 }),
      codexCall("poll1", "", { name: "functions.wait", arguments: JSON.stringify({ cell_id: "cell-77" }) }),
      codexResult("poll1", pending),
      codexCall("poll2", "", { name: "functions.wait", arguments: JSON.stringify({ cell_id: "cell-77" }) }),
      codexResult("poll2", JSON.stringify({ content: [{ type: "text", text: JSON.stringify({ exit_code: 1 }) }] })),
    );
    expect(parseCodexEvidence(raw).moves.map(move => move.ref)).toEqual(["43"]);
  });

  it("supports response user messages and excludes injected and meta text", () => {
    const raw = jsonl(
      { type: "response_item", payload: { type: "message", role: "user", content: [{ type: "input_text", text: "t#42 <system-reminder>#99</system-reminder>" }] } },
      { type: "event_msg", payload: { type: "user_message", message: "t#98", isMeta: true } },
      { type: "event_msg", payload: { type: "user_message", message: "t#97", isSidechain: true } },
      codexCall("read", `${CLI} todos set status 96 done`, { name: "read_file" }),
      codexCall("echo", "echo 'todos set status 95 done'"),
    );
    expect(parseCodexEvidence(raw)).toEqual({ moves: [], touched: [], mentions: ["42"] });
  });

  it("merges timestamps, UUID refs and statuses", () => {
    const later = codexCall("b", `${CLI} todos set-status aa0d4a5e-d69a review`);
    later.timestamp = "2026-12-03T12:00:00Z";
    expect(parseCodexEvidence(jsonl(later, codexCall("a", `${CLI} todos set status aa0d4a5e-d69a in_progress`))).moves).toEqual([
      { ref: "aa0d4a5e-d69a", statuses: ["review", "in_progress"], first_ts: "2026-12-03T10:00:00Z", last_ts: "2026-12-03T12:00:00Z" },
    ]);
  });
});

describe("GLM and Gemini evidence", () => {
  it("reads ZCode incremental request messages and response tools, excluding errors and system text", () => {
    const call = { id: "a", name: "Bash", input: { command: `${CLI} todos set status 42 in_progress` } };
    const raw = jsonl(
      { sessionId: "s", startedAt: "2026-12-03T10:00:00Z", request: { messages: [{ role: "system", content: "#99" }, { role: "user", content: "t#42" }] }, response: { toolCalls: [call] } },
      { sessionId: "s", startedAt: "2026-12-03T11:00:00Z", request: { messages: [
        { role: "assistant", toolCalls: [call] }, { role: "tool", toolCallId: "a", isError: true, content: "#98" },
      ] }, response: { toolCalls: [{ id: "b", name: "Bash", input: { command: `${CLI} todos comment add 43` } }] } },
    );
    expect(parseGlmEvidence(raw)).toEqual({ moves: [], touched: ["43"], mentions: ["42"] });
  });

  it("deduplicates ZCode repeated request history without changing the original timestamp", () => {
    const call = { id: "a", name: "Bash", input: { command: `${CLI} todos set status 42 done` } };
    const raw = jsonl(
      { startedAt: "2026-12-03T10:00:00Z", response: { toolCalls: [call] } },
      { startedAt: "2026-12-03T11:00:00Z", request: { messages: [{ role: "assistant", content: [{ type: "tool_use", ...call }] }] } },
    );
    expect(parseGlmEvidence(raw).moves).toEqual([{ ref: "42", statuses: ["done"], first_ts: "2026-12-03T10:00:00Z", last_ts: "2026-12-03T10:00:00Z" }]);
  });

  it("reads agy explicit input and command arguments, excludes generic echoes and failed commands", () => {
    const raw = jsonl(
      { type: "USER_INPUT", source: "USER_EXPLICIT", content: "t#42" },
      { type: "SYSTEM_MESSAGE", content: "#99" },
      { type: "USER_INPUT", source: "SYSTEM", content: "#98" },
      { type: "PLANNER_RESPONSE", created_at: "2026-12-03T10:00:00Z", tool_calls: [
        { name: "run_command", args: { CommandLine: `${CLI} todos set status 42 done` } },
        { name: "run_command", args: { CommandLine: `${CLI} todos handoff 43` } },
      ] },
      { type: "GENERIC", status: "DONE", content: "Command exited with code 1.\n#97" },
      { type: "GENERIC", status: "DONE", content: "Command exited with code 0.\n#96" },
    );
    expect(parseGeminiEvidence(raw)).toEqual({ moves: [], touched: ["43"], mentions: ["42"] });
  });
});

let tempRoot;
afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  if (tempRoot) rmSync(tempRoot, { recursive: true, force: true });
  tempRoot = null;
});

function fixtureFile(relative, raw) {
  const file = path.join(tempRoot, relative);
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(file, raw);
  return file;
}

function fixtureHome() {
  tempRoot = mkdtempSync(path.join(process.cwd(), ".tmp-task-cost-test-"));
  vi.stubEnv("USERPROFILE", tempRoot);
  vi.stubEnv("HOME", tempRoot);
  vi.stubEnv("CODEX_HOME", path.join(tempRoot, ".codex"));
  vi.stubEnv("ZCODE_DIR", path.join(tempRoot, ".zcode"));
  vi.stubEnv("ANTIGRAVITY_CLI_DIR", path.join(tempRoot, ".gemini", "antigravity-cli"));
}

describe("Codex rollout discovery and analysis", () => {
  it("discovers unbound rollouts recursively, scopes by project and deduplicates journal paths", () => {
    fixtureHome();
    const file = fixtureFile(".codex/sessions/2026/12/03/rollout-t-codex-1.jsonl", jsonl(
      { type: "session_meta", payload: { id: "codex-1", cwd: "D:/work/app" } },
      codexCall("a", `${CLI} todos set status 42 done`),
    ));
    fixtureFile(".codex/sessions/2026/12/02/rollout-t-codex-2.jsonl", jsonl({ type: "session_meta", payload: { id: "codex-2", cwd: "D:/work/other" } }));
    fixtureFile(".codex/sessions/2026/12/03/rollout-broken.jsonl", "broken");
    fixtureFile(".codex/sessions/2026/12/03/unrelated.jsonl", jsonl({ type: "session_meta", payload: { id: "ignored", cwd: "D:/work/app" } }));
    const events = [{ session: "codex-1", project: "app" }, { session: "codex-1", project: "app" }];
    expect(resolveCodexRollouts({ project: "app" }, events).map((t) => t.file)).toEqual([file]);
    expect(resolveCodexRollouts({ project: "D:\\work\\app" }, []).map((t) => t.session)).toEqual(["codex-1"]);
    expect(resolveCodexRollouts({ all: true }, events)).toHaveLength(2);
    expect(resolveCodexRollouts({ project: "missing" }, events)).toEqual([]);
    expect(analyze(resolveCodexRollouts({ project: "app" }, []))[0]).toMatchObject({ session: "codex-1", provider: "openai", project: "app", moves: [{ ref: "42" }] });
  });

  it("uses current working directory by default and tolerates absent sources", () => {
    fixtureHome();
    expect(resolveCodexRollouts({}, [])).toEqual([]);
    fixtureFile(".codex/sessions/rollout-t-here.jsonl", jsonl({ type: "session_meta", payload: { id: "here", cwd: process.cwd() } }));
    expect(resolveCodexRollouts({}, []).map((t) => t.session)).toEqual(["here"]);
  });

  it("merges multiple rollout files for the same session instead of losing evidence", () => {
    fixtureHome();
    const one = fixtureFile("one.jsonl", jsonl({ type: "session_meta", payload: { id: "same", cwd: "/app" } }, codexCall("a", `${CLI} todos handoff 42`)));
    const two = fixtureFile("two.jsonl", jsonl({ type: "session_meta", payload: { id: "same", cwd: "/app" } }, codexCall("b", `${CLI} todos handoff 43`)));
    expect(analyze([{ file: one, provider: "openai" }, { file: two, provider: "openai" }])).toMatchObject([{ session: "same", touched: ["42", "43"] }]);
  });
});

describe("GLM and Gemini discovery and attribution session keys", () => {
  it("matches cc_usage keys, scopes projects and merges ZCode session fragments", () => {
    fixtureHome();
    const repo = path.join(tempRoot, "app");
    mkdirSync(path.join(repo, ".git"), { recursive: true });
    const glmRecord = (id, cmd) => ({ sessionId: id, request: { messages: [{ role: "system", content: `Primary working directory: ${repo}` }, { role: "user", content: "t#42" }] }, response: { toolCalls: [{ id: cmd, name: "Bash", input: { command: `${CLI} todos ${cmd}` } }] } });
    fixtureFile(".zcode/cli/rollout/model-io-a.jsonl", jsonl(glmRecord("sess_a", "set status 42 done")));
    fixtureFile(".zcode/cli/rollout/model-io-b.jsonl", jsonl(glmRecord("sess_a", "comment add 42")));
    fixtureFile(".zcode/cli/rollout/model-io-unknown.jsonl", jsonl({ sessionId: "unknown", response: { toolCalls: [{ id: "u", name: "Bash", input: { command: `${CLI} todos handoff 99` } }] } }));
    fixtureFile(".gemini/antigravity-cli/brain/conv-a/.system_generated/logs/transcript.jsonl", jsonl(
      { type: "USER_INPUT", source: "USER_EXPLICIT", content: "#42" },
      { type: "PLANNER_RESPONSE", tool_calls: [{ name: "read_file", args: { Path: path.join(repo, "src/file.rs") } }, { name: "run_command", args: { CommandLine: `${CLI} todos handoff 42` } }] },
      { type: "GENERIC", content: "read success" }, { type: "GENERIC", content: "Command exited with code 0." },
    ));
    const sessions = analyze(resolveProviderTranscripts({ project: "app" }));
    expect(sessions).toHaveLength(2);
    expect(sessions.find((s) => s.session === "zcode:sess_a")).toMatchObject({ provider: "glm", project: "app", moves: [{ ref: "42" }], touched: ["42"], mentions: ["42"] });
    expect(sessions.find((s) => s.session === "agy:conv-a")).toMatchObject({ provider: "gemini", project: "app", touched: ["42"], mentions: ["42"] });
    expect(resolveProviderTranscripts({ project: "other" })).toEqual([]);
    expect(analyze(resolveProviderTranscripts({ all: true })).map((s) => s.session).sort()).toEqual(["agy:conv-a", "zcode:sess_a", "zcode:unknown"]);
  });

  it("tolerates absent installations, malformed JSON and records without session ids", () => {
    fixtureHome();
    expect(resolveProviderTranscripts({ all: true })).toEqual([]);
    fixtureFile(".zcode/cli/rollout/model-io-bad.jsonl", "bad\n{}\n");
    expect(resolveProviderTranscripts({ all: true })).toEqual([]);
  });
});


describe("attribution scanner integration regressions", () => {
  it("uses journal project only as a fallback and never overrides known rollout cwd", () => {
    fixtureHome();
    fixtureFile(".codex/sessions/rollout-bound.jsonl", jsonl({ type: "session_meta", payload: { id: "bound" } }, codexCall("a", `${CLI} todos handoff 42`)));
    fixtureFile(".codex/sessions/rollout-other.jsonl", jsonl({ type: "session_meta", payload: { id: "other", cwd: "/other" } }));
    const targets = resolveCodexRollouts({ project: "app" }, [{ session: "bound", project: "app" }, { session: "other", project: "app" }]);
    expect(targets.map((t) => t.session)).toEqual(["bound"]);
    expect(analyze(targets)[0]).toMatchObject({ project: "app", touched: ["42"] });
  });

  it("invalidates Codex calls when failures are in another rollout fragment", () => {
    fixtureHome();
    const one = fixtureFile("a.jsonl", jsonl({ type: "session_meta", payload: { id: "same" } }, codexCall("a", `${CLI} todos handoff 42`)));
    const two = fixtureFile("b.jsonl", jsonl({ type: "session_meta", payload: { id: "same" } }, codexResult("a", { exit_code: 1 })));
    expect(analyze([{ file: one, provider: "openai" }, { file: two, provider: "openai" }])[0].touched).toEqual([]);
  });

  it("groups ZCode records by session before project filtering and failure checks", () => {
    fixtureHome();
    fixtureFile(".zcode/cli/rollout/model-io-mixed.jsonl", jsonl(
      { sessionId: "one", cwd: "/app", response: { toolCalls: [{ id: "a", name: "Bash", input: { command: `${CLI} todos handoff 42` } }] } },
      { sessionId: "two", cwd: "/other", request: { messages: [{ role: "user", content: "#99" }] } },
    ));
    fixtureFile(".zcode/cli/rollout/model-io-result.jsonl", jsonl({ sessionId: "one", request: { messages: [{ role: "tool", toolCallId: "a", isError: true, content: "denied" }] } }));
    const targets = resolveProviderTranscripts({ project: "app" });
    expect(targets).toHaveLength(2);
    expect(targets.every((t) => t.session === "zcode:one")).toBe(true);
    expect(analyze(targets)).toEqual([]);
  });

  it("wires all providers into the scan command without publishing", () => {
    fixtureHome();
    fixtureFile(".codex/sessions/rollout-t-c.jsonl", jsonl({ type: "session_meta", payload: { id: "c", cwd: "/app" } }, codexCall("a", `${CLI} todos handoff 42`)));
    fixtureFile(".zcode/cli/rollout/model-io-s.jsonl", jsonl({ sessionId: "s", request: { messages: [{ role: "user", content: "t#42" }] } }));
    fixtureFile(".gemini/antigravity-cli/brain/g/.system_generated/logs/transcript.jsonl", jsonl({ type: "USER_INPUT", source: "USER_EXPLICIT", content: "t#42" }));
    const output = vi.spyOn(process.stdout, "write").mockImplementation(() => true);
    run(["scan", "--all", "--json"]);
    const doc = JSON.parse(output.mock.calls.map(([text]) => text).join(""));
    expect(doc).toMatchObject({ version: 2, kind: "task.attribution", scope: "all" });
    expect(doc.sessions.map((row) => row.session).sort()).toEqual(["agy:g", "c", "zcode:s"]);
  });
});
