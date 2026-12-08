// `cli.mjs task-cost` — the ATTRIBUTION half of "tokens per task" (t#87).
//
// The tracker already knows what every SESSION cost (cc_usage in SQLite, keyed
// by session_id) and the board knows every task. What's missing is the bridge:
// WHICH task was a session working on? This module derives that bridge from the
// transcripts and publishes it as a sink file; the app joins it with the token
// aggregates (src-tauri/src/task_cost.rs) — the same split as the corrections
// metric (t#101): Node owns transcript parsing, Rust owns the SQLite join.
//
// Attribution signals, strongest first (the join in task_cost.rs consumes them
// in this order — deliberately conservative: tokens land on a task only when
// the evidence names exactly ONE, ambiguity is REPORTED, never smeared):
//   moves    — `set status <ref> in_progress|review|done` the session itself
//              ran (same transcript-derived evidence as the Stop-hook guard,
//              #219). Moving a task into a worked status = worked on it.
//   touched  — `comment add <ref>` / `handoff [set] <ref>`: a session that
//              records findings or reads/writes a handoff worked the task too —
//              this is what a post-/clear continuation typically leaves behind
//              when it never re-runs the status move.
//   mentions — corroboration only, NEVER attributes by itself: task refs the
//              session named in USER text (`t#87` / `#87`; bare numbers are
//              too noisy) or in other tracker-CLI commands (set priority,
//              dep/ref edges). The interval fallback in the join requires a
//              mention, so an unrelated same-project session that merely
//              overlaps a task's in_progress window no longer inherits its
//              cost. Hook/system injections (`<system-reminder>` blocks,
//              isMeta hook feedback, tool_result echoes of the board) are
//              excluded — otherwise every session "mentions" every task —
//              and so is assistant free text (an assistant summarising the
//              board would corroborate tasks the session never worked).
//
// Commands:
//   scan    [--project <name>|--all] [--json]   per-session moves, stdout only
//   publish [--project <name>|--all]            write task-attribution.json
//
// The sink lives next to todos.json; schema mirrored by src-tauri/src/task_cost.rs.

import { readFileSync, readdirSync, existsSync, statSync, openSync, readSync, closeSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { writeJsonAtomic } from "../kernel/appdata.mjs";
import { withDataDir } from "../kernel/board-lock.mjs";
import { readTaskSessionEvents } from "../board/todos.mjs";
import { openAiCost } from "../agents/providers.mjs";

// ── transcript location (mirrors corrections.mjs) ────────────────────────────
function claudeProjectsDir() {
  const home = process.env.USERPROFILE || process.env.HOME || os.homedir();
  if (!home) return null;
  return path.join(home, ".claude", "projects");
}

// Claude Code replaces `:` `\` `/` `.` with `-` when naming the project dir.
function encodeCwd(cwd) {
  return String(cwd).replace(/[:\\/.]/g, "-");
}

function listProjectDirs(root) {
  return readdirSync(root, { withFileTypes: true })
    .filter((e) => e.isDirectory())
    .map((e) => path.join(root, e.name));
}

function fail(msg) {
  process.stderr.write(msg + "\n");
  process.exit(1);
}

// Scope resolution: default = current project, --project <name>, --all.
// Skips `agent-*.jsonl` (subagent transcripts run no status move of their own
// worth attributing separately — their tokens roll up under the parent session).
function resolveTranscripts({ project, all }) {
  const root = claudeProjectsDir();
  if (!root || !existsSync(root)) return [];
  let dirs;
  if (all) {
    dirs = listProjectDirs(root);
  } else if (project) {
    dirs = listProjectDirs(root).filter(
      (d) =>
        path.basename(d).endsWith(encodeCwd(project)) ||
        path.basename(d).endsWith(project),
    );
    if (!dirs.length) dirs = [];
  } else {
    const here = path.join(root, encodeCwd(process.cwd()));
    dirs = existsSync(here) ? [here] : [];
  }
  const out = [];
  for (const dir of dirs) {
    for (const f of readdirSync(dir)) {
      if (!f.endsWith(".jsonl") || f.startsWith("agent-")) continue;
      out.push({
        session: f.replace(/\.jsonl$/, ""),
        file: path.join(dir, f),
        projectDir: path.basename(dir),
      });
    }
  }
  out.sort((a, b) => a.session.localeCompare(b.session));
  return out;
}

function scopeProjectName(project) {
  const value = String(project || process.cwd()).replace(/[\\/]+$/, "");
  return value.split(/[\\/]/).pop() || value;
}

function homeDir() {
  return process.env.USERPROFILE || process.env.HOME || os.homedir();
}

function walkFiles(root, accept) {
  const out = [];
  const visit = (dir) => {
    let entries;
    try { entries = readdirSync(dir, { withFileTypes: true }); } catch { return; }
    for (const entry of entries) {
      const file = path.join(dir, entry.name);
      if (entry.isDirectory()) visit(file);
      else if (entry.isFile() && accept(entry.name)) out.push(file);
    }
  };
  visit(root);
  return out.sort();
}

function codexMetadata(file) {
  let fd;
  try {
    fd = openSync(file, "r");
    const chunk = Buffer.alloc(16384);
    const parts = [];
    let bytes = 0;
    while (bytes < 1048576) {
      const size = readSync(fd, chunk, 0, chunk.length, null);
      if (!size) break;
      parts.push(Buffer.from(chunk.subarray(0, size)));
      bytes += size;
      if (chunk.subarray(0, size).includes(10)) break;
    }
    const rec = JSON.parse(Buffer.concat(parts).toString("utf8").split("\n", 1)[0]);
    return rec.type === "session_meta" ? rec.payload : null;
  } catch { return null; }
  finally { if (fd !== undefined) closeSync(fd); }
}

export function resolveCodexRollouts({ project, all } = {}, events = readTaskSessionEvents()) {
  const wantedProject = all ? null : scopeProjectName(project);
  const journal = new Map();
  for (const event of events) {
    if (event?.session && event.project) journal.set(String(event.session), scopeProjectName(event.project));
  }
  const files = walkFiles(
    path.join(process.env.CODEX_HOME || path.join(homeDir(), ".codex"), "sessions"),
    (name) => name.startsWith("rollout-") && name.endsWith(".jsonl"),
  );
  const out = [];
  for (const file of files) {
    const meta = codexMetadata(file);
    if (typeof meta?.id !== "string" || !meta.id) continue;
    const proj = typeof meta.cwd === "string" && meta.cwd ? scopeProjectName(meta.cwd) : journal.get(meta.id);
    if (wantedProject && proj !== wantedProject) continue;
    out.push({ session: meta.id, file, project: proj || null, projectDir: null, provider: "openai", wantedProject });
  }
  return out;
}

// ── the parser ────────────────────────────────────────────────────────────────
// A status move inside a command that really invokes the tracker CLI. BOTH
// spellings: `todos set status <ref> <status>` since t#310, and the `set-status`
// it replaced, which older transcripts are full of. Keep the pattern in lockstep
// with stop-hook.mjs::SET_STATUS_RE (not imported: pulling stop-hook would drag
// its settings imports along).
const SET_STATUS_RE =
  /\bset[- ]status\s+#?([\w-]+)\s+(backlog|queue|in_progress|review|done)\b/g;

// Statuses that mean the session WORKED the task. backlog/queue moves are
// triage — re-shelving someone else's work carries no cost worth attributing.
const WORKED = new Set(["in_progress", "review", "done"]);

// A ref as the CLI accepts it: a task number or an id (uuid-shaped, so it can't
// swallow subcommand words like `set` — those aren't hex). Tighter than
// SET_STATUS_RE's [\w-]+ because these patterns have no status keyword anchor.
const REF = "#?(\\d+|[0-9a-f][0-9a-f-]{5,})";

// touched: commands that mean the session WORKED the task without moving it —
// recorded a finding or read/wrote its handoff.
const TOUCH_RES = [
  new RegExp(`\\bcomment\\s+add\\s+${REF}\\b`, "g"),
  new RegExp(`\\bhandoff\\s+(?:set\\s+)?${REF}\\b`, "g"),
];

// mentions from CLI commands: the session at least NAMED the task. Triage-only
// verbs (priority, graph edges, comment list) — deliberately not `set status
// backlog|queue` refs: re-shelving stays invisible, as for moves. Two capture
// slots because dep/ref commands name two tasks.
const CLI_MENTION_RES = [
  new RegExp(`\\bset[- ]priority\\s+${REF}\\b`, "g"),
  new RegExp(`\\b(?:dep|ref)\\s+(?:add|rm|list)\\s+${REF}\\b(?:\\s+${REF}\\b)?`, "g"),
  new RegExp(`\\bcomment\\s+list\\s+${REF}\\b`, "g"),
];

// mentions from USER text: `t#87` (the board's own convention) and `#87`. Bare
// numbers are NOT matched — "вариант 2", line numbers and years would
// corroborate almost anything. `#N` does collide with GitHub PR numbers; the
// join tolerates that because a mention alone never attributes.
const TEXT_MENTION_RE = /(?:\bt)?#(\d{1,4})\b/g;

// Cheap line prefilter: user entries (text mentions + failed tool_results) or
// any line that could contain a tracker verb. Everything else is skipped
// without a JSON.parse.
const LINE_PREFILTER =
  /"type":"user"|"is_error":true|set[- ]status|set[- ]priority|comment\s+add|comment\s+list|handoff|\b(?:dep|ref)\s+(?:add|rm|list)/;

const collect = (res, text, into) => {
  for (const re of res) {
    re.lastIndex = 0;
    let m;
    while ((m = re.exec(text))) {
      for (const g of m.slice(1)) if (g) into.add(g);
    }
  }
};

// Pure parser over the raw JSONL transcript text — exported for the unit tests.
// Returns { moves, touched, mentions }:
//   moves    [{ ref, statuses: [..], first_ts, last_ts }] — worked status
//            runs; `ref` is the id or number the command named ('#' stripped;
//            resolution against the board happens in the Rust join, which owns
//            todos.json), timestamps bracket the moves (null when absent);
//   touched  [ref] — comment add / handoff [set] targets;
//   mentions [ref] — corroboration refs from user text and triage CLI verbs.
export function parseSessionEvidence(raw) {
  // CLI evidence is buffered per tool_use id and committed only if the command
  // did not FAIL: a rejected permission, a CLI error (`set status 99999`, a
  // bogus status) or any non-zero exit comes back as a tool_result with
  // is_error — counting those would credit moves that never happened (a real
  // case: negative tests run while developing the tracker itself). A command
  // whose result never made it into the transcript (truncated tail) keeps the
  // benefit of the doubt.
  const pending = new Map(); // tool_use id → { moves, touched, mentions }
  const errored = new Set(); // tool_use ids whose result was an error
  const byRef = new Map();
  const touched = new Set();
  const mentions = new Set();
  for (const line of String(raw || "").split("\n")) {
    if (!LINE_PREFILTER.test(line)) continue;
    let rec;
    try {
      rec = JSON.parse(line);
    } catch {
      continue; // header / truncated tail line
    }
    const content = rec && rec.message && rec.message.content;
    const ts = typeof rec.timestamp === "string" ? rec.timestamp : null;

    // USER entries. Text → mentions: isMeta = hook feedback, isSidechain =
    // subagent prompt — neither is the human; tool_result items carry board
    // echoes and are never scanned for refs, but their is_error flag is what
    // voids the matching command's buffered evidence; <system-reminder> blocks
    // inside real prompts are hook injections, stripped before matching.
    if (rec && rec.type === "user") {
      if (Array.isArray(content)) {
        for (const item of content) {
          if (item && item.type === "tool_result" && item.is_error && item.tool_use_id) {
            errored.add(item.tool_use_id);
          }
        }
      }
      if (!rec.isMeta && !rec.isSidechain) {
        const texts =
          typeof content === "string"
            ? [content]
            : Array.isArray(content)
              ? content.filter((i) => i && i.type === "text").map((i) => i.text || "")
              : [];
        for (const t of texts) {
          const clean = t.replace(/<system-reminder>[\s\S]*?<\/system-reminder>/g, "");
          collect([TEXT_MENTION_RE], clean, mentions);
        }
      }
      continue; // user entries carry no tool_use
    }

    if (!Array.isArray(content)) continue;
    for (const item of content) {
      if (!item || item.type !== "tool_use" || item.name !== "Bash") continue;
      const cmd = item.input && item.input.command;
      // Require a real CLI invocation, so an echo of the command can't count.
      if (typeof cmd !== "string" || !/cli\.mjs|cc-todos/.test(cmd)) continue;
      const buf = { moves: new Map(), touched: new Set(), mentions: new Set() };
      SET_STATUS_RE.lastIndex = 0;
      let m;
      while ((m = SET_STATUS_RE.exec(cmd))) {
        const [, ref, status] = m;
        if (!WORKED.has(status)) continue;
        let mv = buf.moves.get(ref);
        if (!mv) buf.moves.set(ref, (mv = { ref, statuses: [], ts }));
        if (!mv.statuses.includes(status)) mv.statuses.push(status);
      }
      collect(TOUCH_RES, cmd, buf.touched);
      collect(CLI_MENTION_RES, cmd, buf.mentions);
      if (!buf.moves.size && !buf.touched.size && !buf.mentions.size) continue;
      // No id → nothing to match a result against (shouldn't happen in real
      // transcripts) — commit unconditionally via the shared pending pass.
      pending.set(typeof item.id === "string" ? item.id : `no-id-${pending.size}`, buf);
    }
  }

  for (const [id, buf] of pending) {
    if (errored.has(id)) continue;
    for (const { ref, statuses, ts } of buf.moves.values()) {
      let mv = byRef.get(ref);
      if (!mv) byRef.set(ref, (mv = { ref, statuses: [], first_ts: ts, last_ts: ts }));
      for (const s of statuses) if (!mv.statuses.includes(s)) mv.statuses.push(s);
      if (ts) {
        if (!mv.first_ts || ts < mv.first_ts) mv.first_ts = ts;
        if (!mv.last_ts || ts > mv.last_ts) mv.last_ts = ts;
      }
    }
    for (const r of buf.touched) touched.add(r);
    for (const r of buf.mentions) mentions.add(r);
  }
  return {
    moves: [...byRef.values()],
    touched: [...touched].sort(),
    mentions: [...mentions].sort(),
  };
}

// Back-compat shim for the original single-signal API (unit tests use both).
export function parseSessionMoves(raw) {
  return parseSessionEvidence(raw).moves;
}

// The real project name, from the `cwd` a transcript entry carries (the encoded
// dir name is lossy). Same derivation as cc.rs::project_name / corrections.mjs.
function projectFromRaw(raw) {
  for (const line of String(raw || "").split("\n")) {
    if (!line.includes('"cwd"')) continue;
    try {
      const cwd = JSON.parse(line).cwd;
      if (typeof cwd === "string" && cwd.trim()) {
        const name = cwd.replace(/[\\/]+$/, "").split(/[\\/]/).pop();
        if (name) return name;
      }
    } catch {
      // keep scanning
    }
  }
  return null;
}

// Codex emits one token_count record per turn, but may repeat the same
// last-turn snapshot when only rate-limit data changes. This mirrors the
// window's ingest identity and pricing semantics: total counters identify a
// snapshot when present; otherwise timestamp + token buckets do.
export function parseCodexUsage(raw) {
  let model = "codex-unknown";
  let project = null;
  let session = null;
  let lastTs = null;
  let cost = 0;
  const usage = {
    input_tokens: 0,
    cached_input_tokens: 0,
    cache_write_input_tokens: 0,
    output_tokens: 0,
  };
  const seen = new Set();
  for (const line of String(raw || "").split("\n")) {
    let rec;
    try { rec = JSON.parse(line); } catch { continue; }
    const payload = rec?.payload;
    if (rec?.type === "session_meta") {
      if (typeof payload?.id === "string") session = payload.id;
      if (typeof payload?.cwd === "string") project = scopeProjectName(payload.cwd);
      continue;
    }
    if (rec?.type === "turn_context") {
      if (typeof payload?.model === "string") model = payload.model;
      if (typeof payload?.cwd === "string") project = scopeProjectName(payload.cwd);
      continue;
    }
    if (rec?.type !== "event_msg" || payload?.type !== "token_count") continue;
    const turn = payload?.info?.last_token_usage;
    if (!turn) continue;
    const values = {
      input_tokens: Number(turn.input_tokens || 0),
      cached_input_tokens: Number(turn.cached_input_tokens || 0),
      cache_write_input_tokens: Number(turn.cache_write_input_tokens || 0),
      output_tokens: Number(turn.output_tokens || 0),
    };
    if (!Object.values(values).some((n) => Number.isFinite(n) && n !== 0)) continue;
    const total = payload.info.total_token_usage;
    const key = total
      ? `total:${Number(total.input_tokens || 0)}:${Number(total.cached_input_tokens || 0)}:${Number(total.cache_write_input_tokens || 0)}:${Number(total.output_tokens || 0)}`
      : `at:${rec.timestamp || ""}:${values.input_tokens}:${values.cached_input_tokens}:${values.cache_write_input_tokens}:${values.output_tokens}`;
    if (seen.has(key)) continue;
    seen.add(key);
    for (const name of Object.keys(usage)) usage[name] += values[name];
    const turnCost = openAiCost(model, values);
    if (typeof turnCost === "number") cost += turnCost;
    if (typeof rec.timestamp === "string" && (!lastTs || rec.timestamp > lastTs)) lastTs = rec.timestamp;
  }
  return { session, project, model, usage, cost_usd: cost, last_ts: lastTs };
}

function jsonLines(raw) {
  const records = [];
  for (const line of String(raw || "").split("\n")) {
    try { const rec = JSON.parse(line); if (rec && typeof rec === "object") records.push(rec); } catch {}
  }
  return records;
}

function decoded(value) {
  if (typeof value !== "string") return value;
  try { return JSON.parse(value); } catch { return value; }
}

function failedResult(value) {
  const v = decoded(value);
  if (Array.isArray(v)) return v.some(failedResult);
  if (v && typeof v === "object") {
    if (v.is_error === true || v.isError === true || v.isError === "true" || v.error ||
        (typeof v.exit_code === "number" && v.exit_code !== 0)) return true;
    return [v.output, v.content, v.text, v.result].some((x) => x != null && failedResult(x));
  }
  return typeof v === "string" && /(?:Process exited with code|Command exited with code|exit code[:=]?)\s+-?[1-9]\d*|(?:permission|approval) denied|rejected by user|tool (?:call )?(?:failed|error)/i.test(v);
}

function evidenceAdapter() {
  const lines = [];
  let nextId = 0;
  const seen = new Set();
  return {
    user(text, extra = {}) {
      lines.push(JSON.stringify({ type: "user", message: { content: text }, ...extra }));
    },
    call(call, ts) {
      const name = String(call.name || call.toolName || "");
      if (!/(?:^|[._])(?:exec_command|exec|shell|shell_command|Bash|bash|run_command|execute_command|write_stdin)$/.test(name)) return null;
      const args = decoded(call.arguments ?? call.input ?? call.args);
      const cmd = typeof args === "string" ? args : args?.cmd ?? args?.command ?? args?.CommandLine ?? args?.code;
      if (typeof cmd !== "string") return null;
      const id = call.call_id || call.id || `generated-${nextId++}`;
      if (seen.has(id)) return id;
      seen.add(id);
      lines.push(JSON.stringify({ timestamp: ts, message: { content: [
        { type: "tool_use", name: "Bash", id, input: { command: cmd } },
      ] } }));
      return id;
    },
    result(id, output, error = false) {
      if (!id) return;
      lines.push(JSON.stringify({ type: "user", message: { content: [
        { type: "tool_result", tool_use_id: id, is_error: error || failedResult(output) },
      ] } }));
    },
    finish() { return parseSessionEvidence(lines.join("\n")); },
  };
}

export function parseCodexEvidence(raw) {
  const adapter = evidenceAdapter();
  const running = new Map();
  const cells = new Map();
  const polls = new Map();
  for (const rec of jsonLines(raw)) {
    const p = rec.payload;
    if (!p) continue;
    if (rec.type === "event_msg" && p.type === "user_message") {
      adapter.user(p.message || "", { isMeta: rec.isMeta || p.isMeta, isSidechain: rec.isSidechain || p.isSidechain });
    }
    if (rec.type !== "response_item") continue;
    if (p.type === "message" && p.role === "user") {
      const text = typeof p.content === "string" ? p.content : (Array.isArray(p.content) ? p.content : [])
        .filter((v) => v?.type === "input_text" || v?.type === "text").map((v) => v.text || "").join("\n");
      adapter.user(text, { isMeta: rec.isMeta || p.isMeta, isSidechain: rec.isSidechain || p.isSidechain });
    } else if (p.type === "function_call" || p.type === "custom_tool_call") {
      const args = decoded(p.type === "custom_tool_call" ? p.input : p.arguments);
      if (String(p.name).endsWith("write_stdin") && args?.session_id != null) polls.set(p.call_id, running.get(String(args.session_id)));
      if (String(p.name).endsWith("wait") && args?.cell_id != null) polls.set(p.call_id, cells.get(String(args.cell_id)));
      adapter.call({ ...p, arguments: args }, rec.timestamp);
    } else if (p.type === "function_call_output" || p.type === "custom_tool_call_output") {
      const id = polls.get(p.call_id) || p.call_id;
      adapter.result(id, p.output, p.is_error === true);
      const output = decoded(p.output);
      const sessionId = output?.session_id ?? (typeof output === "string" ? output.match(/Process running with session ID (\d+)/i)?.[1] : null);
      if (sessionId != null) running.set(String(sessionId), id);
      const cellId = output?.cell_id ?? (typeof output === "string" ? output.match(/Script running with cell ID (\S+)/i)?.[1] : null);
      if (cellId != null) cells.set(String(cellId), id);
    }
  }
  return adapter.finish();
}

export function parseGlmEvidence(raw, onlySessionId = null) {
  const adapter = evidenceAdapter();
  for (const rec of jsonLines(raw)) {
    if (onlySessionId && rec.sessionId !== onlySessionId) continue;
    const ts = rec.startedAt || rec.completedAt;
    for (const msg of rec.request?.messages || []) {
      if (msg.role === "user") adapter.user(msg.content || "", { isMeta: msg.isMeta, isSidechain: msg.isSidechain });
      if (msg.role === "assistant") {
        for (const call of msg.toolCalls || []) adapter.call(call, ts);
        for (const item of Array.isArray(msg.content) ? msg.content : []) {
          if (item.type === "tool_use") adapter.call(item, ts);
        }
      }
      if (msg.role === "tool") adapter.result(msg.toolCallId, msg.content, msg.isError === true);
      for (const item of Array.isArray(msg.content) ? msg.content : []) {
        if (item.type === "tool_result") adapter.result(item.tool_use_id, item.content, item.is_error === true);
      }
    }
    for (const call of rec.response?.toolCalls || []) adapter.call(call, ts);
  }
  return adapter.finish();
}

export function parseGeminiEvidence(raw) {
  const adapter = evidenceAdapter();
  let pending = [];
  for (const rec of jsonLines(raw)) {
    if (rec.type === "USER_INPUT" && rec.source === "USER_EXPLICIT") adapter.user(rec.content || "");
    if (rec.type === "PLANNER_RESPONSE") {
      pending = (rec.tool_calls || []).map((call) => adapter.call(call, rec.created_at));
    } else if (rec.type === "GENERIC" && pending.length) {
      adapter.result(pending.shift(), rec.content, rec.status === "ERROR" || rec.status === "FAILED");
    }
  }
  return adapter.finish();
}

function externalProject(raw, provider) {
  for (const rec of jsonLines(raw)) {
    if (provider === "glm") {
      const cwd = rec.cwd || rec.directory;
      if (typeof cwd === "string" && cwd) return scopeProjectName(cwd);
      for (const msg of [...(rec.request?.messages || []), ...(rec.request?.body?.system || [])]) {
        if (msg.role && msg.role !== "system") continue;
        const text = typeof msg.content === "string" ? msg.content : msg.text || "";
        const cwd = text.match(/Primary working directory:\s*([^\r\n]+)/i)?.[1];
        if (cwd) return scopeProjectName(cwd.trim());
      }
    } else if (rec.type === "PLANNER_RESPONSE") {
      for (const call of rec.tool_calls || []) {
        const args = decoded(call.args);
        for (const key of ["Path", "Cwd", "path", "cwd"]) {
          let value = decoded(args?.[key]);
          if (typeof value !== "string" || !path.isAbsolute(value) || /[\\/]\.gemini[\\/]|[\\/]appdata[\\/]/i.test(value)) continue;
          while (true) {
            if (existsSync(path.join(value, ".git"))) return scopeProjectName(value);
            const parent = path.dirname(value);
            if (parent === value) break;
            value = parent;
          }
        }
      }
    }
  }
  return null;
}

export function resolveProviderTranscripts({ project, all } = {}) {
  const wanted = all ? null : scopeProjectName(project);
  const targets = [];
  const glmRoot = path.join(process.env.ZCODE_DIR || path.join(homeDir(), ".zcode"), "cli", "rollout");
  const geminiRoot = path.join(process.env.ANTIGRAVITY_CLI_DIR || path.join(homeDir(), ".gemini", "antigravity-cli"), "brain");
  for (const [provider, files] of [
    ["glm", walkFiles(glmRoot, (name) => name.endsWith(".jsonl"))],
    ["gemini", walkFiles(geminiRoot, (name) => name === "transcript.jsonl")
      .filter((file) => file.endsWith(path.join(".system_generated", "logs", "transcript.jsonl")))],
  ]) {
    for (const file of files) {
      let raw;
      try { raw = readFileSync(file, "utf8"); } catch { continue; }
      if (provider === "gemini") {
        const proj = externalProject(raw, provider);
        if (wanted && proj !== wanted) continue;
        const id = path.basename(path.dirname(path.dirname(path.dirname(file))));
        targets.push({ session: `agy:${id}`, file, project: proj, projectDir: null, provider });
      } else {
        const seen = new Map(); // sessionId -> project | null
        for (const rec of jsonLines(raw)) {
          if (typeof rec.sessionId !== "string" || !rec.sessionId) continue;
          if (!seen.has(rec.sessionId)) seen.set(rec.sessionId, null);
          if (!seen.get(rec.sessionId)) {
            const cwd = rec.cwd || rec.directory;
            if (typeof cwd === "string" && cwd) {
              seen.set(rec.sessionId, scopeProjectName(cwd));
            } else {
              for (const msg of [...(rec.request?.messages || []), ...(rec.request?.body?.system || [])]) {
                if (msg.role && msg.role !== "system") continue;
                const text = typeof msg.content === "string" ? msg.content : msg.text || "";
                const m = text.match(/Primary working directory:\s*([^\r\n]+)/i)?.[1];
                if (m) {
                  seen.set(rec.sessionId, scopeProjectName(m.trim()));
                  break;
                }
              }
            }
          }
        }
        for (const [id, proj] of seen) {
          targets.push({ session: `zcode:${id}`, sessionId: id, file, project: proj, projectDir: null, provider });
        }
      }
    }
  }
  const projects = new Map(targets.filter((t) => t.project).map((t) => [t.session, t.project]));
  return targets.map((t) => ({ ...t, project: t.project || projects.get(t.session) || null }))
    .filter((t) => !wanted || t.project === wanted);
}

export function analyze(targets) {
  const grouped = new Map();
  for (const t of targets) {
    let modifiedAt = null;
    try { modifiedAt = statSync(t.file).mtime.toISOString(); } catch {}
    let session = t.session;
    if (!session && t.provider === "openai" && t.file) {
      session = codexMetadata(t.file)?.id || null;
    }
    const key = `${t.provider || "claude"}:${session || t.file}`;
    const prev = grouped.get(key);
    if (!prev) {
      grouped.set(key, {
        ...t,
        session,
        items: [t],
        modifiedAt,
      });
    } else {
      prev.items.push(t);
      prev.project ||= t.project;
      prev.modifiedAt = [prev.modifiedAt, modifiedAt].filter(Boolean).sort().at(-1) || null;
    }
  }
  const sessions = [];
  for (const t of grouped.values()) {
    const chunks = [];
    for (const item of t.items) {
      try { chunks.push(item.raw ?? readFileSync(item.file, "utf8")); } catch { continue; }
    }
    if (!chunks.length) continue;
    const raw = chunks.length === 1 ? chunks[0] : chunks.join("\n");
    if (t.provider === "openai") {
      const parsed = parseCodexUsage(raw);
      if (t.wantedProject && parsed.project && parsed.project !== t.wantedProject) continue;
      sessions.push({
        session: parsed.session || t.session,
        provider: "openai",
        project_dir: null,
        project: parsed.project || t.project,
        modified_at: t.modifiedAt,
        model: parsed.model,
        usage: parsed.usage,
        cost_usd: parsed.cost_usd,
        ...parseCodexEvidence(raw),
      });
      continue;
    }
    const ev =
      t.provider === "glm"
        ? parseGlmEvidence(raw, t.sessionId || null)
        : t.provider === "gemini"
          ? parseGeminiEvidence(raw)
          : parseSessionEvidence(raw);
    // Mention-only sessions ARE published: the join's interval fallback fires
    // only for sessions whose mentions corroborate the candidate task.
    if (!ev.moves.length && !ev.touched.length && !ev.mentions.length) continue;
    sessions.push({
      session: t.session,
      project_dir: t.projectDir,
      project: t.project ?? projectFromRaw(raw),
      ...(t.provider ? { provider: t.provider } : {}),
      modified_at: t.modifiedAt,
      moves: ev.moves,
      touched: ev.touched,
      mentions: ev.mentions,
    });
  }
  sessions.sort((a, b) =>
    String(b.modified_at || "").localeCompare(String(a.modified_at || "")),
  );
  return sessions;
}

// ── flags / sink ─────────────────────────────────────────────────────────────
function parseFlags(args) {
  const f = {};
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a === "--all") f.all = true;
    else if (a === "--json") f.json = true;
    else if (a === "--project") f.project = args[++i];
  }
  return f;
}

function buildDoc(f, sessions) {
  return {
    version: 2, // on-disk schema (mirrored by src-tauri/src/task_cost.rs); v2 added touched/mentions
    kind: "task.attribution",
    generated_at: new Date().toISOString(),
    scope: f.all ? "all" : "project",
    sessions,
  };
}

function cmdScan(args) {
  const f = parseFlags(args);
  const sessions = analyze([...resolveTranscripts(f), ...resolveCodexRollouts(f), ...resolveProviderTranscripts(f)]);
  if (f.json) {
    process.stdout.write(JSON.stringify(buildDoc(f, sessions), null, 2) + "\n");
    return;
  }
  for (const s of sessions) {
    const provider = s.provider ? ` [${s.provider}]` : "";
    const cost = typeof s.cost_usd === "number" ? ` $${s.cost_usd.toFixed(6)}` : "";
    process.stdout.write(`${s.session}${provider}  (${s.project || s.project_dir || "unknown"})${cost}\n`);
    for (const m of s.moves) {
      process.stdout.write(`    ${m.ref} -> ${m.statuses.join(",")}\n`);
    }
    if (s.touched.length) process.stdout.write(`    touched: ${s.touched.join(", ")}\n`);
    if (s.mentions.length) process.stdout.write(`    mentions: ${s.mentions.join(", ")}\n`);
  }
  process.stdout.write(`${sessions.length} session(s)\n`);
}

function cmdPublish(args) {
  const f = parseFlags(args);
  const sessions = analyze([...resolveTranscripts(f), ...resolveCodexRollouts(f), ...resolveProviderTranscripts(f)]);
  const file = withDataDir((dir) => {
    const target = path.join(dir, "task-attribution.json");
    writeJsonAtomic(target, buildDoc(f, sessions));
    return target;
  });
  process.stdout.write(
    `ok: published attribution (${sessions.length} session(s)) -> ${file}\n`,
  );
}

function usage(code) {
  process.stdout.write(
    "cli task-cost - session->task attribution for tokens-per-task (t#87)\n\n" +
      "  scan    [--project <name>|--all] [--json]   per-session task moves (stdout)\n" +
      "  publish [--project <name>|--all]            write task-attribution.json\n" +
      "          (the sink the tracker joins with per-session token usage)\n",
  );
  process.exit(code);
}

export function run(args) {
  const [cmd, ...rest] = args;
  switch (cmd) {
    case "scan":
      cmdScan(rest);
      break;
    case "publish":
      cmdPublish(rest);
      break;
    case undefined:
    case "-h":
    case "--help":
    case "help":
      usage(0);
      break;
    default:
      process.stderr.write(`unknown command: ${cmd}\n`);
      usage(1);
  }
}
