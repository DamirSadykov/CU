// The EXECUTOR half of the process-DSL runner (t#305): one step, start to
// finish. The scheduler half (frontier, retries, budget, parking — DSL §14)
// lives in run.mjs and drives this module one node at a time.
//
// Three things happen here and nothing else:
//   buildStepPrompt   what the step is told (DSL §14.2 — the SEAM)
//   executeStep       the headless session that does the work (§14.3)
//   runVerify         the declared check that decides ok | issue (§7, §14.4)
//
// Why a seam at all (§13): the median cost of a message triples with session
// length ($0.052 at 10-30 messages vs $0.151 at 120-400), so an autonomous run
// carried by ONE long session is several times more expensive than the same run
// as short per-step sessions. The price of the seam is that a step remembers
// nothing — which is exactly why the baton (`handoff` of the DIRECT
// prerequisites) is what crosses it, and the message history never does.
//
// The step gets no Bash. That is not caution, it is a measured constraint:
// `claude -p --allowedTools "Bash(node *)"` does NOT match node commands, so a
// step told to run the tracker CLI from inside the session silently loses the
// permission and stalls on a prompt. Every command of the run — the binding,
// the baton read, the check — is therefore issued by the HOST (this module and
// its caller), and the session is left with the file tools it needs to work.

import { spawn, execFileSync } from "node:child_process";
import path from "node:path";
import { homedir } from "node:os";
import { existsSync, readFileSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { fileURLToPath } from "node:url";

import {
  formatDeclarations,
  appendTaskSessionEvent,
  envWithoutSession,
  changeRootsFor,
  formatChangeVision,
  isChangeRoot,
  readTaskSessionEvents,
} from "../board/todos.mjs";
import { resolveDuty } from "../agents/agents.mjs";
import { specsEnabled } from "../kernel/settings.mjs";
import {
  READ_ONLY_TOOLS,
  resolveSpawn,
  parseClaudeResult,
  parseCodexResult,
} from "../agents/providers.mjs";
import { openAiCost } from "../models/providers.mjs";
import { createCandidate } from "../models/candidate.mjs";
import { snapshotTree } from "./red-gate.mjs";
import { codexRolloutFiles } from "../kernel/codex-rollout.mjs";
import { FILE_ANCHOR, parseFindings, priorFindingsBlock, readReviewBar, reviewBarText, verdictInstruction } from "./review-core.mjs";

// Re-exported: the parsers moved to the provider seam, their callers and
// tests did not.
export { parseClaudeResult, parseCodexResult };

function brainSessionEnv(env, execution, fallbackRole) {
  return {
    ...envWithoutSession(env || process.env),
    TRACKER_DUTY: execution?.role || execution?.duty || fallbackRole,
    TRACKER_SESSION_KIND: "runner",
  };
}

// A step is a whole unit of work, not a question — it gets minutes, not
// seconds. A check is bounded by what it runs (`npm test` on this repo is ~5s;
// a cargo build is minutes), so it gets half as long. Both are overridable per
// call; neither is optional, because a headless session that hangs on a
// permission prompt never exits on its own.
export const DEFAULT_STEP_TIMEOUT_MS = 20 * 60 * 1000;
export const DEFAULT_VERIFY_TIMEOUT_MS = 10 * 60 * 1000;

// Reading the baton is a local CLI call; if it takes longer than this the
// tracker is wedged and the step should say so rather than wait.
const HANDOFF_TIMEOUT_MS = 20 * 1000;

// Captured per stream. `verify` output is read by a model and by a human, and
// both stop reading long before this; the cap exists so a runaway loop printing
// to stdout cannot exhaust the runner's memory.
export const MAX_CAPTURE_CHARS = 16 * 1024;

// The step's own stdout must survive intact — the session id is parsed out of
// it — so it gets a far larger, purely defensive ceiling.
const MAX_STEP_CAPTURE_CHARS = 4 * 1024 * 1024;

// Tools a step needs to do work whose result the host can check: read the
// codebase, write to it, keep its own scratch list. Bash is deliberately absent
// (see the header). Callers that know better pass their own list.
export const DEFAULT_ALLOWED_TOOLS = [
  "Read",
  "Write",
  "Edit",
  "MultiEdit",
  "NotebookEdit",
  "Glob",
  "Grep",
  "TodoWrite",
];

const cliEntry = () =>
  path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..", "cli.mjs");

// Keep the head AND the tail: a failing check puts its verdict at the end and
// its context at the start, and dropping either half is what makes a truncated
// log useless.
export function clampOutput(text, max = MAX_CAPTURE_CHARS) {
  const s = String(text ?? "");
  if (s.length <= max) return s;
  const head = Math.floor(max * 0.6);
  const tail = max - head;
  return (
    s.slice(0, head) +
    `\n… [${s.length - max} chars elided] …\n` +
    s.slice(s.length - tail)
  );
}

// The same head/tail policy applied as the bytes ARRIVE, so a runaway process
// never puts more than the cap in memory in the first place. Buffering the
// whole stream and trimming afterwards defeats the point of having a cap.
function makeSink(max) {
  const headMax = Math.max(1, Math.floor(max * 0.6));
  const tailMax = Math.max(1, max - headMax);
  let head = "";
  let tail = "";
  let total = 0;
  return {
    push(chunk) {
      const s = String(chunk);
      total += s.length;
      if (head.length < headMax) {
        const room = headMax - head.length;
        head += s.slice(0, room);
        tail += s.slice(room);
      } else {
        tail += s;
      }
      if (tail.length > tailMax) tail = tail.slice(-tailMax);
    },
    value() {
      const dropped = total - head.length - tail.length;
      return dropped > 0
        ? head + `\n… [${dropped} chars elided] …\n` + tail
        : head + tail;
    },
  };
}

// A headless session spawns children (its own tools, a language server); killing
// only the parent on timeout leaves them holding the cwd and the console. Kill
// the tree: `taskkill /T` on Windows, the process group elsewhere (which is why
// the child is detached there).
function killTree(child) {
  if (!child || child.exitCode !== null || child.killed) return;
  try {
    if (process.platform === "win32") {
      const killer = spawn("taskkill", ["/pid", String(child.pid), "/T", "/F"], {
        stdio: "ignore",
        windowsHide: true,
      });
      const fallback = setTimeout(() => {
        if (child.exitCode === null && !child.killed) {
          try { child.kill("SIGKILL"); } catch {}
        }
      }, 250);
      killer.on("error", () => {
        clearTimeout(fallback);
        try { child.kill("SIGKILL"); } catch {}
      });
    } else {
      process.kill(-child.pid, "SIGKILL");
    }
  } catch {
    try {
      child.kill("SIGKILL");
    } catch {}
  }
}

// One captured run with a hard deadline. Resolves — never rejects: a step that
// could not be started is an `issue` for the runner to route (§12), not an
// exception that unwinds the whole run.
function spawnCaptured(
  file,
  args,
  { cwd, timeoutMs, input = null, maxChars = MAX_CAPTURE_CHARS, env, spawnOpts, onStdout, onOutput } = {},
) {
  return new Promise((resolve) => {
    const target = resolveSpawn(file, args);
    let child;
    try {
      child = spawn(target.file, target.args, {
        cwd: cwd || process.cwd(),
        env: env || process.env,
        detached: process.platform !== "win32",
        stdio: ["pipe", "pipe", "pipe"],
        windowsHide: true,
        ...target.opts,
        ...(spawnOpts || {}),
      });
    } catch (e) {
      resolve({
        code: null,
        stdout: "",
        stderr: "",
        timedOut: false,
        error: `cannot start ${file}: ${e && e.message ? e.message : e}`,
      });
      return;
    }

    const out = makeSink(maxChars);
    const err = makeSink(maxChars);
    let timedOut = false;
    let spawnError = "";
    let settled = false;

    child.stdout.on("data", (c) => {
      out.push(c);
      try { onStdout?.(String(c)); } catch {}
      try { onOutput?.(c); } catch {}
    });
    child.stderr.on("data", (c) => {
      err.push(c);
      try { onOutput?.(c); } catch {}
    });

    const timer = setTimeout(() => {
      timedOut = true;
      killTree(child);
    }, Math.max(1, timeoutMs));

    const finish = (code) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve({
        code: timedOut ? null : code,
        stdout: out.value(),
        stderr: err.value(),
        timedOut,
        error: timedOut
          ? `timed out after ${timeoutMs}ms — process tree killed`
          : spawnError || "",
      });
    };

    child.on("error", (e) => {
      spawnError = `cannot start ${file}: ${e && e.message ? e.message : e}`;
      finish(null);
    });
    child.on("close", (code) => finish(code));

    if (input !== null) {
      child.stdin.on("error", () => {});
      child.stdin.end(String(input));
    } else {
      try {
        child.stdin.end();
      } catch {}
    }
  });
}

// ── the prompt ──────────────────────────────────────────────────────────────

const line = (label, body) => `${label}\n${String(body).trim()}\n`;

// The baton, read through the CLI that owns it. `todos handoff <task>` is the
// single assembler of the inherited-handoff block (todos.mjs::
// formatInheritedHandoff, shared with the in_progress anchor), and it is not
// exported — so it is reused as a process rather than reimplemented, because a
// second assembler would drift from the one the interactive path prints.
// Failure yields an empty string, never a reconstruction: a baton invented by
// the runner is a value out of thin air (§15).
function inheritedBaton(task, { cwd } = {}) {
  const ref = task && task.number != null ? `#${task.number}` : String(task?.id ?? "");
  if (!ref) return "";
  try {
    return String(
      execFileSync(process.execPath, [cliEntry(), "todos", "handoff", ref], {
        cwd: cwd || process.cwd(),
        encoding: "utf8",
        timeout: HANDOFF_TIMEOUT_MS,
        stdio: ["ignore", "pipe", "pipe"],
      }),
    ).trim();
  } catch {
    return "";
  }
}

// Where a finished step's own transcript sits on disk. Claude Code files a
// session under a directory named after the cwd it ran in, with every separator
// flattened to a dash — the step ran in the same cwd as this one, so the name is
// derivable rather than searched for.
export function transcriptDirFor(cwd) {
  const slug = String(cwd || "").replace(/[\\/:]/g, "-");
  return path.join(homedir(), ".claude", "projects", slug);
}

export function transcriptPathFor(session, cwd) {
  if (!session) return "";
  const p = path.join(transcriptDirFor(cwd), `${session}.jsonl`);
  return existsSync(p) ? p : "";
}

export function claudeTranscriptPath(session, cwd) {
  return session ? path.join(transcriptDirFor(cwd), `${session}.jsonl`) : "";
}

export function codexRolloutPath(threadId) {
  if (!threadId) return "";
  const files = codexRolloutFiles(threadId);
  return files && files.length ? path.resolve(files[0]) : "";
}

function sessionAnnouncer(onSession, cwd) {
  const announced = new Set();
  return (engine, session, transcript) => {
    if (typeof onSession !== "function" || !session || !transcript || announced.has(session)) return false;
    announced.add(session);
    try {
      onSession({ engine, session, cwd: path.resolve(cwd || "."), transcript });
    } catch {}
    return true;
  };
}

export function editedPathsOf(threadId, cwd) {
  if (!threadId || !cwd) return null;
  const files = codexRolloutFiles(threadId);
  if (!files || !files.length) return null;
  const root = path.resolve(cwd);
  const paths = new Set();
  try {
    for (const file of files) {
      for (const raw of readFileSync(file, "utf8").split(/\r?\n/)) {
        if (!raw.trim()) continue;
        let event;
        try { event = JSON.parse(raw); } catch { continue; }
        const changes = event?.type === "event_msg" && event.payload?.type === "item_completed" &&
          event.payload.item?.type === "FileChange" ? event.payload.item.changes : null;
        if (!changes || typeof changes !== "object") continue;
        for (const changed of Object.keys(changes)) {
          const relative = path.relative(root, changed);
          if (!relative || relative === ".." || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)) continue;
          paths.add(relative.split(path.sep).join("/"));
        }
      }
    }
  } catch {
    return null;
  }
  return [...paths];
}

// The RECORD block (t#562): where the prerequisites' own transcripts are, so
// this step can go and look instead of being handed their context.
//
// The baton above is what the previous step SAID it did — prose it wrote about
// itself, and prose can carry a mistake forward as a fact (t#556: a step
// declared a 16-character word to be 17, and the step after it inherited the
// claim and repeated it while holding the file open). The transcript is what
// the step actually DID: the tool calls, their results, the exit codes. One is
// testimony, the other is record, and a step that cannot tell them apart has no
// way to check the first against the second.
//
// Nothing is injected here but paths — the point is precisely NOT to pour the
// ancestor's context into this window (that is `--inherit`, and it is what
// carried the mistake). Read/Grep are already in the step's tool list.
function lastSessionByTask() {
  const map = new Map();
  let events = [];
  try {
    events = readTaskSessionEvents();
  } catch {
    return map;
  }
  for (const e of events) {
    if (!e || !e.task || !e.session) continue;
    map.set(String(e.task), String(e.session));
  }
  return map;
}

export function ancestorRecords(task, all, cwd) {
  const byId = new Map((all || []).map((t) => [t.id, t]));
  const sessions = lastSessionByTask();
  const out = [];
  for (const id of Array.isArray(task?.depends_on) ? task.depends_on : []) {
    const p = byId.get(id);
    if (!p) continue;
    const session = sessions.get(String(p.id)) || "";
    const file = transcriptPathFor(session, cwd);
    if (!file) continue;
    out.push({ task: p, session, file });
  }
  return out;
}

export function formatRecords(records) {
  if (!records.length)
    return "(no prerequisite transcript on disk — the baton above is all there is)\n";
  const out = records.map(
    (r) => `  t#${r.task.number} "${r.task.subject}"\n    ${r.file}\n`,
  );
  out.push(
    "The baton is what that task SAID; this file is what it DID — its tool calls,\n" +
      "their results, their exit codes. Read or grep it when the baton makes a claim\n" +
      "your work depends on: a number, a name, a path, a command that supposedly\n" +
      "passed. Prefer the record over the claim where they disagree, and say so in\n" +
      "your handoff. Do not read it out of curiosity — it costs tokens you are\n" +
      "spending on this node.\n",
  );
  return out.join("");
}

// The change's vision, read UP the dep edges the way the interactive path
// reads it on `-> in_progress` (todos.mjs::formatChangeVision). It is
// assembled in process rather than through the CLI because both halves are
// exported — and because it is the one block that must not go missing on a
// slow board: a step without it works on a node whose frame (what must NOT be
// touched, what the change deliberately keeps) exists only in the plan.
function changeVision(task, all, changes = []) {
  if (!all.length) return "";
  try {
    const roots = changeRootsFor({ todos: all, changes }, task);
    if (!roots.length) return "";
    return formatChangeVision(task, roots).trim();
  } catch {
    return "";
  }
}

// The graph read FORWARD: nodes that unblock when this one closes. A change
// root is left out — it depends on every member and names no work of its own.
function awaitingNodes(task, all) {
  return all.filter(
    (t) =>
      t &&
      !isChangeRoot(t) &&
      t.id !== task.id &&
      Array.isArray(t.depends_on) &&
      t.depends_on.includes(task.id),
  );
}

function formatAwaiting(nodes) {
  if (!nodes.length)
    return "(nothing on the board depends on this node — it hands off to no one)\n";
  let out = "";
  for (const t of nodes) {
    const promised = (Array.isArray(t.produces) ? t.produces : []).filter(Boolean);
    out +=
      `t#${t.number} ${t.subject}` +
      (promised.length ? ` — its own promise: ${promised.join(", ")}` : "") +
      "\n";
  }
  return out;
}

function isIssueComment(c) {
  return !!c && c.author === "review" && /^ISSUE attempt/.test(String(c.body || ""));
}

function previousIssueComments(task) {
  return (Array.isArray(task?.comments) ? task.comments : [])
    .filter(isIssueComment)
    .sort((a, b) => String(a.created_at).localeCompare(String(b.created_at)));
}

const NOTE_BODY_MAX = 1500;
const NOTES_LIMIT = 8;

function taskNotes(task) {
  return (Array.isArray(task?.comments) ? task.comments : [])
    .filter((c) => c && !isIssueComment(c))
    .sort((a, b) => String(a.created_at).localeCompare(String(b.created_at)));
}

function formatNotes(task) {
  const notes = taskNotes(task).slice(-NOTES_LIMIT);
  if (!notes.length) return "";
  const body = notes
    .map((c) => {
      const date = String(c.created_at || "").slice(0, 10);
      return `[${c.author} · ${date}] ${clampOutput(String(c.body || "").trim(), NOTE_BODY_MAX)}`;
    })
    .join("\n\n");
  return (
    "\n── NOTES ON THIS TASK ──\n" +
    "Notes recorded on this task by people and sessions — read them as part of the task.\n\n" +
    `${body}\n`
  );
}

function formatPreviousAttempt(task, attempt, limit) {
  const comments = previousIssueComments(task).slice(-3);
  const limitTxt = typeof limit === "number" ? `<=${limit}` : "(no declared limit)";
  const body = comments.length
    ? comments.map((c) => c.body.trim()).join("\n\n")
    : "(the previous attempt ended as issue, but no findings were recorded on the board — re-check the declarations above against the working tree)";
  return (
    `\n── PREVIOUS ATTEMPT — this is attempt ${attempt} of ${limitTxt} ──\n` +
    "The working tree still contains the previous attempt's changes. Fix them according to the\n" +
    "findings below — do not start over, and do not work around a finding (no weakening a test,\n" +
    "no raising a timeout to make it pass). These findings never override the rule against touching\n" +
    "changes that were already in the working tree before this node's first attempt — a finding\n" +
    "that reads that way is about someone else's task, not yours.\n\n" +
    `${body}\n`
  );
}

function formatPriorChanges(priorChanges) {
  if (!Array.isArray(priorChanges) || !priorChanges.length) return "";
  const paths = priorChanges.slice(0, 50).map((c) => `   - ${c.status} ${c.path}`).join("\n");
  const more = priorChanges.length > 50 ? `\n   … and ${priorChanges.length - 50} more` : "";
  return `   Already in the working tree when this task started:\n${paths}${more}\n`;
}

// Everything a step is told, and nothing more (§14.2): the WORK (this node's own
// subject / description / plan), the NOTES already recorded on its comment
// thread, the VISION of the change it serves, the BATON it inherits, the RECORD
// of where earlier steps left their own transcripts, the PREVIOUS ATTEMPT's
// findings when this node is retrying itself, the nodes WAITING on it, whatever
// runs ALONGSIDE it in the same wave, the DECLARATIONS it must satisfy, and the
// boundary rules of a headless step.
//
// What is deliberately NOT here: the history of OTHER nodes' attempts, or this
// node's own earlier transcript — only the ISSUE findings already written to
// the board cross the seam that way. Context otherwise crosses as the baton or
// not at all — that is the whole reason the seam exists (§13).
export function buildStepPrompt({ task, board, cwd, alongside = [], execution, attempt, limit, priorChanges } = {}) {
  if (!task) throw new Error("buildStepPrompt: task is required");
  const all = Array.isArray(board?.todos) ? board.todos : [];
  const index = new Map(all.map((t) => [t.id, t]));

  let out =
    "You are executing ONE task of an autonomous run over a plan graph.\n" +
    "Everything you need is below; there is no earlier conversation to recall.\n\n";

  if (execution?.role || execution?.instructions) {
    out += "── ROLE ──\n";
    if (execution.role) out += `You are the ${execution.role}.\n`;
    if (execution.instructions) out += String(execution.instructions).trim() + "\n";
    out += "This role changes how you approach the work, not the task boundary below.\n\n";
  }

  out += `── WORK ──\nt#${task.number} ${task.subject || "(no subject)"}\n`;
  if (task.description && task.description.trim())
    out += "\n" + line("Description:", task.description);
  if (task.plan && task.plan.trim()) out += "\n" + line("Plan:", task.plan);

  out += formatNotes(task);

  if (typeof attempt === "number" && attempt > 1) out += formatPreviousAttempt(task, attempt, limit);

  const vision = changeVision(task, all, Array.isArray(board?.changes) ? board.changes : []);
  out +=
    "\n── VISION — the plan this task serves ──\n" +
    (vision
      ? vision + "\n"
      : "(no plan above this task — there is no vision to inherit)\n");

  const baton = inheritedBaton(task, { cwd });
  out +=
    "\n── BATON — what the tasks before you left ──\n" +
    (baton
      ? baton + "\n"
      : "(the baton could not be read — proceed on the declarations alone, and do not invent what upstream did)\n");

  out +=
    "\n── RECORD — where the tasks before you left their own transcripts ──\n" +
    formatRecords(ancestorRecords(task, all, cwd));

  out +=
    "\n── WHAT WAITS ON YOU — nodes that unblock when this one closes ──\n" +
    formatAwaiting(awaitingNodes(task, all));

  const peers = (Array.isArray(alongside) ? alongside : []).filter(
    (t) => t && t.id !== task.id,
  );
  if (peers.length)
    out +=
      "\n── ALONGSIDE — tasks of the same wave working RIGHT NOW ──\n" +
      peers.map((t) => `t#${t.number} ${t.subject}`).join("\n") +
      "\nThey are editing files at the same time as you: stay inside your own promise.\n";

  out +=
    "\n── DECLARATIONS — the frame this node was given before it ran ──\n" +
    formatDeclarations(task, index);
  const produces = (Array.isArray(task.produces) ? task.produces : []).filter(Boolean);
  if (produces.length)
    out +=
      "You MUST produce all of: " +
      produces.join(", ") +
      " — the run reconciles what was promised against what was written.\n";
  if (task.verify && String(task.verify).trim())
    out +=
      "Your work will be checked by: " +
      String(task.verify).trim() +
      " — it is run by the harness after you stop, not by you. Exit 0 is the only pass.\n";
  if (typeof task.retry_limit === "number")
    out += `This node gets at most ${task.retry_limit} attempt(s); a failed check spends one.\n`;
  if (typeof task.budget_usd === "number")
    out += `Spend ceiling for this node: $${task.budget_usd}.\n`;

  const toolRule = ["openai", "gemini"].includes(execution?.provider)
    ? "1. Do the work in the files. You may use the shell inside the workspace, but the harness\n" +
      "   owns and runs the declared check after you stop; do not edit or bypass that check.\n"
    : "1. Do the work in the files. You have no shell: the harness runs every command,\n" +
      "   including the check above — do not ask for one and do not simulate it.\n";
  out +=
    "\n── RULES ──\n" +
    toolRule +
    "2. Do not touch the task board, the task status or the graph. The runner closes\n" +
    "   the node after the check passes; claiming it done yourself does not close it.\n" +
    "3. Stay inside this node. Work the next task is meant to do is not yours to start.\n" +
    "4. Finish with a `## HANDOFF` section: what you produced (paths), the gotcha the\n" +
    "   next task would otherwise hit, and where you stopped. That text is the baton\n" +
    "   the next task reads — it is the only thing that survives you.\n" +
    "5. Do not revert, rewrite or delete changes that were already in the working tree\n" +
    "   when this task started; they belong to earlier tasks.\n" +
    formatPriorChanges(priorChanges);

  return out;
}

// The `## HANDOFF` section the RULES ask for, cut out of the step's answer. It
// is the whole baton and nothing else: the prose above it is the step narrating
// itself to no one, and passing that on as a baton would hand the next step a
// transcript instead of what it is owed. A missing section yields "" — a baton
// assembled out of whatever the step happened to say last is a value out of thin
// air (§15), and the run reports the absence instead.
export function extractHandoff(text) {
  const s = String(text ?? "").replace(/\r\n?/g, "\n");
  const m = s.match(/^[ \t]*#{1,6}[ \t]*HANDOFF[ \t]*:?[ \t]*$/im);
  if (!m) return "";
  const body = s.slice(m.index + m[0].length).trim();
  return body;
}

// ── binding ─────────────────────────────────────────────────────────────────
//
// The seam's other cost: the session that does the work is NOT the session that
// launched it, so `todos take` — which binds whatever session it is running in —
// would bind the runner instead of the step. Two facts make the foreign binding
// writable without a CLI change:
//
//   * `take` already takes the session as an argument (`--session <id>`,
//     todos.mjs::currentSessionId prefers the flag over the environment); its
//     own usage text calls it "pass one explicitly if you really know it".
//   * `appendTaskSessionEvent` is exported, and is the exact primitive `take`
//     itself writes with.
//
// The in-process primitive is used here so the binding lands BEFORE the session
// starts. That ordering is the point: a block is `[start, next event]`
// (task_sessions.rs), so a binding written after the work would open a block
// with none of the work inside it, and the step would measure as $0 — which is
// precisely how the t#294 run lost t#296's spend (§10).
//
// `source` is the runner's own wire value, and it has to be in
// task_sessions.rs::EXPLICIT_SOURCES — that allowlist is what separates a stated
// binding from a guessed one, and a block outside it is downgraded to a guess.
// It is listed there since t#312; until then this wrote "take", the only value
// that counted as explicit, which left the journal unable to tell a human's
// `todos take` from a step the runner started.
//
// This is the ONLY binding an attempt at a node produces. The `in_progress` move
// the runner makes just before would write a second one, under the session the
// RUNNER was started in — run.mjs keeps that id out of the CLI children it
// spawns for exactly this reason (t#312).
export function bindSession({ session, task, event = "start", ts, execution }) {
  return appendTaskSessionEvent({
    session,
    task: task && task.id,
    event,
    source: "run-step",
    project: (task && task.project) || null,
    ts,
    provider: execution?.provider,
    agent: execution?.name,
    model: execution?.model,
  });
}

const CHANGES_RULE =
  "Changes already present in the working tree when this task started belong to earlier tasks of the run. " +
  "They are not findings of this task — never ask to revert or remove them.";

function formatChangesOfThisStep(ownChanges) {
  if (!Array.isArray(ownChanges)) {
    return (
      "CHANGES OF THIS STEP:\n" +
      "(unknown — no task base was recorded for this task)\n" +
      "Some of what is in the working tree may already have been there when this task started, left by " +
      `an earlier task of the run. ${CHANGES_RULE}`
    );
  }
  const lines = ownChanges.slice(0, 100).map((c) => `${c.status} ${c.path}`);
  const more = ownChanges.length > 100 ? [`… and ${ownChanges.length - 100} more`] : [];
  return [
    "CHANGES OF THIS STEP:",
    lines.length ? lines.join("\n") : "(no files changed)",
    ...more,
    CHANGES_RULE,
  ].join("\n");
}

function formatOutsideChanges(outsideChanges) {
  if (!Array.isArray(outsideChanges) || !outsideChanges.length) return "";
  return [
    "CHANGES OUTSIDE THIS STEP:",
    ...outsideChanges.slice(0, 100).map((change) => `${change.status} ${change.path}`),
    outsideChanges.length > 100 ? `… and ${outsideChanges.length - 100} more` : "",
    "These files changed in the tree during this task, but not by this task's executor. Do not evaluate them as this task's work.",
  ].filter(Boolean).join("\n");
}

function formatRetryReviewContext(context) {
  if (!context?.previousAttempt) return "";
  const findings = Array.isArray(context.previousAttempt.findings) ? context.previousAttempt.findings : [];
  const changed = typeof context.attemptPatch === "string" && context.attemptPatch.trim()
    ? context.attemptPatch.trim()
    : Array.isArray(context.attemptDiff) && context.attemptDiff.length
    ? context.attemptDiff.map((c) => `${c.status} ${c.path}`).join("\n")
    : "(no file changes between the preceding snapshot and this review)";
  const outside = Array.isArray(context.outsideFindings) && context.outsideFindings.length
    ? context.outsideFindings.map((c) => `${c.status || "M"} ${c.path}`).join("\n")
    : "(none)";
  const neighbours = Array.isArray(context.neighbours) && context.neighbours.length
    ? context.neighbours.map((t) => `- t#${t.number} ${t.subject || ""} — produces: ${(t.produces || []).join(", ") || "(none)"}`).join("\n")
    : "(no other tasks in this plan)";
  return [
    "── RETRY REVIEW CONTEXT ──",
    priorFindingsBlock(findings, { anchor: FILE_ANCHOR }),
    "DIFF OF THIS ATTEMPT (preceding snapshot → current tree):",
    changed,
    "CHANGES OUTSIDE PRECEDING FINDINGS:",
    outside,
    "These are not automatically wrong, but inspect and call them out if they are unrelated to the repair.",
    "NEIGHBOURING TASKS IN THIS PLAN:",
    neighbours,
    "Do not require work promised by a neighbouring task from this task.",
  ].join("\n");
}

function mutationReviewBlock(mutation) {
  if (!mutation || typeof mutation !== "object") return "MUTATION CHECK: (not run)";
  const fact = (mutant) => {
    const location = [mutant?.file, mutant?.line, mutant?.column].filter((value) => value != null).join(":") || "unknown location";
    const details = [
      mutant?.mutator ? `mutator=${mutant.mutator}` : "",
      mutant?.replacement != null ? `replacement=${JSON.stringify(mutant.replacement)}` : "",
      mutant?.selector ? `selector=${mutant.selector}` : "",
    ].filter(Boolean).join("; ");
    return `- ${location}${details ? `; ${details}` : ""}`;
  };
  const survived = Array.isArray(mutation.survived) ? mutation.survived : [];
  const noCoverage = Array.isArray(mutation.noCoverage) ? mutation.noCoverage : [];
  return [
    "MUTATION CHECK (non-blocking facts; inspect these weaknesses instead of guessing test gaps):",
    `status: ${mutation.status || "unknown"}${mutation.reason ? `; reason: ${mutation.reason}` : ""}`,
    `levels: ${Array.isArray(mutation.levels) && mutation.levels.length ? mutation.levels.join(", ") : "(none)"}; killed: ${Number.isInteger(mutation.killed) ? mutation.killed : 0}`,
    "SURVIVED MUTANTS:",
    survived.length ? survived.map(fact).join("\n") : "(none)",
    "NO-COVERAGE MUTANTS:",
    noCoverage.length ? noCoverage.map(fact).join("\n") : "(none)",
  ].join("\n");
}

export function buildReviewPrompt({ task, workerResult = "", execution, appData, cwd, ownChanges, outsideChanges, retryContext, mutation } = {}) {
  const parts = [
    `produces: ${(Array.isArray(task?.produces) ? task.produces : []).join(", ") || "(none)"}`,
    `verify: ${task?.verify || "(none — human gate)"}`,
  ];
  if (specsEnabled(appData))
    parts.push(`spec: ${(Array.isArray(task?.spec) ? task.spec : []).join(", ") || "(none)"}`);
  const declarations = parts.join("\n");
  return [
    "You are the review stage of an autonomous task lifecycle.",
    execution?.instructions || "Review correctness, scope, regressions and the declared obligations.",
    "Inspect the workspace read-only. Do not edit files and do not change the task board.",
    "The deterministic verify command is run by the harness after you, on the host. It is not yours",
    "to run and not the worker's: do not run tests, do not demand test output in the worker report,",
    "and never mark an issue for missing test evidence. Judge the diff itself — correctness, scope,",
    "regressions, and whether each declared obligation is met in the files.",
    "",
    `TASK: t#${task?.number ?? "?"} ${task?.subject || ""}`,
    task?.description ? `DESCRIPTION: ${task.description}` : "",
    task?.plan ? `PLAN: ${task.plan}` : "",
    formatNotes(task).trim(),
    "OBLIGATIONS:",
    declarations,
    formatChangesOfThisStep(ownChanges),
    formatOutsideChanges(outsideChanges),
    formatRetryReviewContext(retryContext),
    mutationReviewBlock(mutation),
    workerResult ? `WORKER REPORT:\n${clampOutput(workerResult, 8000)}` : "WORKER REPORT: (none)",
    "",
    reviewBarText({ subject: "code", anchor: FILE_ANCHOR, bar: readReviewBar(cwd) }),
    "An obligation absent from the files is an issue.",
    verdictInstruction(FILE_ANCHOR),
    "Report out-of-scope defects too, but do not use them to reject this task: the runner classifies each finding by produces and this attempt's diff and files out-of-scope findings separately.",
  ].filter(Boolean).join("\n");
}

export function parseReviewVerdict(text) {
  return parseFindings(text, FILE_ANCHOR);
}

// ── the step ────────────────────────────────────────────────────────────────

export { openAiCost };

// Run one step: bind, work, unbind. Resolves `{ sessionId, ok, error }` (plus
// the material the caller needs to route the outcome) and never rejects.
//
// The session id is CHOSEN, not discovered: the runner mints a UUID and passes
// it as `--session-id`. Three properties come from that, and no post-hoc method
// has all three — scraping stdout only tells you afterwards, and picking "the
// newest transcript in ~/.claude/projects" is a race the moment two steps run
// in parallel (§10), which is exactly the case the runner is built for.
//   * the binding can be written BEFORE the work, so the block covers it;
//   * a parallel step's id is unambiguous, with no directory to guess at;
//   * the transcript file is named by it, so the reconciliation (t#304) finds it.
// The id reported back by `--output-format json` is still checked, and if the
// binary ever disagrees (an ignored flag, a fork) the REPORTED id is trusted and
// the binding is rewritten to it — a binding pointing at a session that does not
// exist is worse than a late one.
async function executeStepCandidate({
  task,
  board,
  cwd,
  timeoutMs = DEFAULT_STEP_TIMEOUT_MS,
  claudeBin = process.env.CLAUDE_BIN || "claude",
  codexBin = process.env.CODEX_BIN || "codex",
  agyBin = process.env.AGY_BIN || "agy",
  allowedTools = DEFAULT_ALLOWED_TOOLS,
  permissionMode = "acceptEdits",
  env,
  bind = true,
  alongside = [],
  // The session id of a finished step whose context this one should inherit,
  // or "" for a cold start. The DECISION belongs to whoever spawns the step —
  // this function only carries it out (t#543).
  inherit = "",
  attempt,
  limit,
  priorChanges,
  onSession,
  executionOverride,
} = {}) {
  if (!task) return { sessionId: "", ok: false, error: "executeStep: task is required" };
  const announce = sessionAnnouncer(onSession, cwd);

  let execution = executionOverride;
  try {
    execution ||= resolveDuty("worker", undefined, { risk: task.risk });
  } catch (e) {
    return { sessionId: "", ok: false, error: `routing: ${e && e.message ? e.message : e}` };
  }
  let prompt;
  try {
    prompt = buildStepPrompt({ task, board, cwd, alongside, execution, attempt, limit, priorChanges });
  } catch (e) {
    return { sessionId: "", ok: false, error: `prompt: ${e && e.message ? e.message : e}` };
  }

  if (execution.provider === "gemini") {
    const startedAt = new Date().toISOString();
    let observedSession = "";
    const run = await createCandidate(execution).run({
      bin: agyBin, sandbox: "workspace-write", cwd, timeoutMs, prompt, role: "worker",
      env: brainSessionEnv(env, execution, "worker"),
      spawn: (file, args, options) => spawnCaptured(file, args, { ...options, maxChars: MAX_STEP_CAPTURE_CHARS }),
      onSession: session => {
        if (bind && !observedSession) bindSession({ session, task, event: "start", ts: startedAt, execution });
        observedSession = session;
        const base = process.env.ANTIGRAVITY_CLI_DIR || path.join(homedir(), ".gemini", "antigravity-cli");
        announce("agy", session, path.join(base, "brain", session.slice(4), ".system_generated", "logs", "transcript.jsonl"));
      },
    });
    const actual = run.sessionId || observedSession;
    if (bind && actual) {
      if (actual !== observedSession) bindSession({ session: actual, task, event: "start", ts: startedAt, execution });
      bindSession({ session: actual, task, event: "end", execution });
    }
    const error = run.error || (!actual ? "agy did not report a conversation id" : "");
    return { provider: "gemini", agent: execution.name, model: execution.model, route: execution.route || null,
      sessionId: actual, requestedMode: "fresh", startMode: actual ? "fresh" : "unknown", parentSession: null,
      ok: !error, error, timedOut: run.timedOut, code: run.code, result: run.answer,
      handoff: extractHandoff(run.answer), costUsd: run.costUsd, usage: run.usage, editedPaths: null,
      stderr: clampOutput(run.stderr, MAX_CAPTURE_CHARS), prompt, failureReason: run.reason, guard: run.guard };
  }

  if (execution.provider === "openai") {
    const requestedMode = inherit ? "fork" : "fresh";
    const startedAt = new Date().toISOString();
    let boundSession = "";
    const candidate = createCandidate(execution);
    const run = await candidate.run({
      bin: codexBin,
      inherit,
      sandbox: "workspace-write",
      cwd,
      timeoutMs,
      prompt,
      role: "worker",
      env: brainSessionEnv(env, execution, "worker"),
      spawn: (file, args, options) => spawnCaptured(file, args, {
        ...options,
        maxChars: MAX_STEP_CAPTURE_CHARS,
      }),
      onSession: (session) => {
      if (bind && !boundSession && session !== inherit) {
        boundSession = session;
        bindSession({ session, task, event: "start", ts: startedAt, execution });
      }
      if (session !== inherit) announce("codex", session, codexRolloutPath(session));
      },
    });
    const endedAt = new Date().toISOString();
    const actual = run.sessionId || "";
    const distinctSession = !!actual && actual !== inherit;
    if (distinctSession) announce("codex", actual, codexRolloutPath(actual));
    if (bind && distinctSession) {
      if (boundSession !== actual)
        bindSession({ session: actual, task, event: "start", ts: startedAt, execution });
      bindSession({ session: actual, task, event: "end", ts: endedAt, execution });
    }
    let error = run.error || "";
    if (run.code !== 0 && !run.timedOut)
      error = `codex exited ${run.code}${run.stderr.trim() ? `: ${clampOutput(run.stderr.trim(), 2000)}` : ""}`;
    if (!run.raw && run.code === 0) error = "codex produced no parseable JSONL result — cannot confirm the task ran";
    if (!error && !actual) error = "codex did not report a thread id — usage cannot be attributed to the task";
    if (!error && inherit && actual === inherit)
      error = "codex fork reported the parent thread id — child usage cannot be attributed safely";
    const answer = run.answer || "";
    return {
      provider: "openai",
      agent: execution.name,
      model: execution.model,
      route: execution.route || null,
      sessionId: distinctSession ? actual : "",
      requestedMode,
      startMode: distinctSession ? requestedMode : "unknown",
      parentSession: inherit || null,
      ok: !error,
      error,
      timedOut: !!run.timedOut,
      code: run.code,
      result: answer,
      handoff: extractHandoff(answer),
      costUsd: run.costUsd,
      usage: run.usage,
      editedPaths: distinctSession ? editedPathsOf(actual, cwd) : null,
      stderr: clampOutput(run.stderr, MAX_CAPTURE_CHARS),
      prompt,
      failureReason: run.reason,
      guard: run.guard,
    };
  }

  const sessionId = randomUUID();
  const candidate = createCandidate(execution);
  const runCandidate = () => candidate.run({
    bin: claudeBin,
    session: sessionId,
    inherit,
    sandbox: "workspace-write",
    permissionMode,
    allowedTools,
    cwd,
    timeoutMs,
    prompt,
    role: "worker",
    env: brainSessionEnv(env, execution, "worker"),
    spawn: (file, args, options) => spawnCaptured(file, args, {
      ...options,
      maxChars: MAX_STEP_CAPTURE_CHARS,
    }),
  });

  // A fork's id is minted by the CLI, so there is nothing honest to bind until
  // it reports one; the binding below, off the REPORTED id, is the only one.
  if (bind && !inherit) bindSession({ session: sessionId, task, event: "start", execution });
  if (!inherit) announce("claude", sessionId, claudeTranscriptPath(sessionId, cwd));

  // The step is its own session (`--session-id` above), so it must not carry the
  // id of the session that launched the runner: whatever inside it reads
  // CLAUDE_CODE_SESSION_ID — the project's own SessionStart hook among them —
  // would write a binding under a session that is elsewhere (t#312).
  const run = await runCandidate();
  const parsed = run.raw;
  const reported =
    parsed && typeof parsed.session_id === "string" ? parsed.session_id.trim() : "";
  const actual = reported || sessionId;
  if (reported && (inherit || reported !== sessionId)) announce("claude", reported, claudeTranscriptPath(reported, cwd));
  if (bind && reported && (inherit || reported !== sessionId))
    bindSession({ session: reported, task, event: "start", execution });
  // The block closes either way. A step that timed out or crashed still spent
  // what it spent, and §15 forbids rewriting that after the fact — an unclosed
  // block would silently swallow the next step's messages instead.
  if (bind) bindSession({ session: actual, task, event: "end", execution });

  let error = "";
  if (run.timedOut || (run.error && run.code == null)) error = run.error;
  else if (run.code !== 0)
    error =
      `claude exited ${run.code}` +
      (run.stderr.trim() ? `: ${clampOutput(run.stderr.trim(), 2000)}` : "");
  else if (!parsed)
    error = "claude produced no parseable JSON result — cannot confirm the task ran";
  else if (parsed.is_error)
    error = `task reported an error: ${String(parsed.result ?? parsed.subtype ?? "").slice(0, 2000)}`;

  const answer = parsed && typeof parsed.result === "string" ? parsed.result : "";
  return {
    provider: "anthropic",
    agent: execution.name,
    model: execution.model,
    route: execution.route || null,
    sessionId: actual,
    ok: !error,
    error,
    timedOut: !!run.timedOut,
    code: run.code,
    result: answer,
    handoff: extractHandoff(answer),
    costUsd: run.costUsd,
    numTurns: parsed && typeof parsed.num_turns === "number" ? parsed.num_turns : null,
    editedPaths: null,
    stderr: clampOutput(run.stderr, MAX_CAPTURE_CHARS),
    prompt,
    failureReason: run.reason,
    guard: run.guard,
  };
}

const FALLBACK_REASONS = new Set(["missing", "auth", "limit"]);

function candidateExecution(execution, candidate) {
  return { ...execution, ...candidate.profile, candidates: execution.candidates };
}

function candidateBin(candidate, claudeBin, codexBin, agyBin = process.env.AGY_BIN || "agy") {
  if (candidate.provider.id === "gemini") return agyBin;
  return candidate.provider.engine.id === "codex" ? codexBin : claudeBin;
}

function candidateAvailable(candidate, bin, options) {
  // An argv tuple is an injected executable seam used by tests and embedders;
  // its first item is the already-resolved runtime, so probing the fixture with
  // `--version` would execute a model call before the real call.
  return Array.isArray(bin) ? { ok: true } : candidate.check({ ...options, bin });
}

function exhaustedResult(last, fallback, extra = {}) {
  const detail = fallback.map((item) => `${item.provider}/${item.model} (${item.reason})`).join(", ");
  return {
    ...(last || {}), ...extra, ok: false,
    error: `candidates_exhausted: ${detail || "no configured candidates"}`,
    failureReason: "candidates_exhausted", fallback,
  };
}

// One duty invocation walks its ordered candidates. A provider failure may be
// retried elsewhere only when this attempt demonstrably left the work tree
// untouched; Codex also has to report no FileChange items in its rollout.
export async function executeStep(options = {}) {
  if (!options.task) return { sessionId: "", ok: false, error: "executeStep: task is required" };
  let execution;
  try { execution = resolveDuty("worker", options.appData, { risk: options.task.risk }); }
  catch (e) { return { sessionId: "", ok: false, error: `routing: ${e?.message || e}` }; }
  const candidates = execution.candidates || [];
  const fallback = [];
  let last = null;
  let inherit = options.inherit || "";
  let priorEngine = null;
  let inheritDropped = false;
  let spent = 0;

  for (const candidate of candidates) {
    const bin = candidateBin(candidate, options.claudeBin || process.env.CLAUDE_BIN || "claude", options.codexBin || process.env.CODEX_BIN || "codex", options.agyBin || process.env.AGY_BIN || "agy");
    const check = candidateAvailable(candidate, bin, { sandbox: "workspace-write", allowedTools: options.allowedTools || DEFAULT_ALLOWED_TOOLS });
    if (!check.ok) {
      fallback.push({ provider: candidate.provider.id, model: candidate.model, reason: "missing" });
      priorEngine = candidate.provider.engine.id;
      continue;
    }
    if (inherit && candidate.provider.id === "gemini") {
      inherit = "";
      inheritDropped = true;
    }
    if (inherit && priorEngine && priorEngine !== candidate.provider.engine.id) {
      inherit = "";
      inheritDropped = true;
    }
    const before = snapshotTree(options.cwd || process.cwd(), { requireComplete: true });
    const current = candidateExecution(execution, candidate);
    last = await executeStepCandidate({ ...options, inherit, executionOverride: current });
    if (typeof last.costUsd === "number") spent += last.costUsd;
    if (last.ok) return { ...last, costUsd: spent || last.costUsd, fallback, inherit_dropped: inheritDropped };
    const reason = last.failureReason;
    if (!FALLBACK_REASONS.has(reason)) return { ...last, costUsd: spent || last.costUsd, fallback, inherit_dropped: inheritDropped };
    const after = snapshotTree(options.cwd || process.cwd(), { requireComplete: true });
    const treeUntouched = before.ok && after.ok && before.sha === after.sha;
    const codexUntouched = candidate.provider.engine.id !== "codex" || (Array.isArray(last.editedPaths) && last.editedPaths.length === 0);
    if (!treeUntouched || !codexUntouched)
      return { ...last, costUsd: spent || last.costUsd, fallback, inherit_dropped: inheritDropped };
    fallback.push({ provider: candidate.provider.id, model: candidate.model, reason });
    priorEngine = candidate.provider.engine.id;
  }
  return exhaustedResult(last, fallback, { costUsd: spent || last?.costUsd, inherit_dropped: inheritDropped });
}

// Model review is a lifecycle obligation, not a task setting. When the review
// hook is enabled, this runs the globally mapped reviewer in a read-only session
// after the worker and before the deterministic verify command.
async function executeReviewCandidate({
  task,
  workerResult = "",
  cwd,
  timeoutMs = DEFAULT_STEP_TIMEOUT_MS,
  claudeBin = process.env.CLAUDE_BIN || "claude",
  codexBin = process.env.CODEX_BIN || "codex",
  agyBin = process.env.AGY_BIN || "agy",
  env,
  bind = true,
  appData,
  ownChanges,
  outsideChanges,
  retryContext,
  mutation,
  executionOverride,
} = {}) {
  if (!task) return { approved: false, ok: false, error: "executeReview: task is required" };
  let execution = executionOverride;
  try { execution ||= resolveDuty("review", appData, { risk: task.risk }); }
  catch (e) { return { approved: false, ok: false, error: `routing: ${e?.message || e}` }; }
  if (!execution.enabled || !execution.model)
    return { approved: true, ok: true, skipped: true, duty: "review", costUsd: 0, route: execution.route || null };
  const prompt = buildReviewPrompt({ task, workerResult, execution, appData, cwd, ownChanges, outsideChanges, retryContext, mutation });
  const candidate = createCandidate(execution);

  if (execution.provider === "gemini") {
    const startedAt = new Date().toISOString();
    let observedSession = "";
    const run = await candidate.run({
      bin: agyBin, sandbox: "read-only", cwd, timeoutMs, prompt, role: "reviewer",
      env: brainSessionEnv(env, execution, "reviewer"),
      spawn: (file, args, options) => spawnCaptured(file, args, { ...options, maxChars: MAX_STEP_CAPTURE_CHARS }),
      onSession: session => {
        if (bind && !observedSession) bindSession({ session, task, event: "start", ts: startedAt, execution });
        observedSession = session;
      },
    });
    const session = run.sessionId || observedSession;
    if (bind && session) {
      if (session !== observedSession) bindSession({ session, task, event: "start", ts: startedAt, execution });
      bindSession({ session, task, event: "end", execution });
    }
    return { ...parseReviewVerdict(run.answer), ok: run.ok, error: run.error, result: run.answer,
      sessionId: session, duty: "review", provider: "gemini", model: execution.model,
      route: execution.route || null, costUsd: run.costUsd, failureReason: run.reason, guard: run.guard, editedPaths: null };
  }

  if (execution.provider === "openai") {
    const startedAt = new Date().toISOString();
    let boundSession = "";
    const run = await candidate.run({
      bin: codexBin,
      sandbox: "read-only",
      cwd,
      timeoutMs,
      prompt,
      role: "reviewer",
      env: brainSessionEnv(env, execution, "reviewer"),
      spawn: (file, args, options) => spawnCaptured(file, args, {
        ...options,
        maxChars: MAX_STEP_CAPTURE_CHARS,
      }),
      onSession: (session) => {
        if (bind && !boundSession) {
          boundSession = session;
          bindSession({ session, task, event: "start", ts: startedAt, execution });
        }
      },
    });
    const session = run.sessionId || "";
    if (bind && session) {
      if (boundSession !== session)
        bindSession({ session, task, event: "start", ts: startedAt, execution });
      bindSession({ session, task, event: "end", execution });
    }
    const answer = run.answer || "";
    const decision = parseReviewVerdict(answer);
    const error = run.code !== 0 && !run.timedOut ? `codex review exited ${run.code}` : run.error;
    return { ...decision, ok: !error, error, result: answer, sessionId: session,
      duty: "review", provider: "openai", model: execution.model, route: execution.route || null,
      costUsd: run.costUsd, failureReason: run.reason, guard: run.guard,
      editedPaths: session ? editedPathsOf(session, cwd) : null };
  }

  const session = randomUUID();
  const runCandidate = () => candidate.run({
    bin: claudeBin,
    session,
    sandbox: "read-only",
    allowedTools: READ_ONLY_TOOLS,
    cwd,
    timeoutMs,
    prompt,
    role: "reviewer",
    env: brainSessionEnv(env, execution, "reviewer"),
    spawn: (file, args, options) => spawnCaptured(file, args, {
      ...options,
      maxChars: MAX_STEP_CAPTURE_CHARS,
    }),
  });
  if (bind) bindSession({ session, task, event: "start", execution });
  const run = await runCandidate();
  const parsed = run.raw;
  const actual = typeof parsed?.session_id === "string" && parsed.session_id.trim() ? parsed.session_id.trim() : session;
  if (bind) bindSession({ session: actual, task, event: "end", execution });
  const answer = typeof parsed?.result === "string" ? parsed.result : "";
  const decision = parseReviewVerdict(answer);
  const error = run.error || (run.code !== 0 ? `claude review exited ${run.code}` : "") || (parsed?.is_error ? "review model reported an error" : "");
  return { ...decision, ok: !error, error, result: answer, sessionId: actual,
    duty: "review", provider: "anthropic", model: execution.model, route: execution.route || null,
    costUsd: run.costUsd, failureReason: run.reason, guard: run.guard, editedPaths: null };
}

export async function executeReview(options = {}) {
  if (!options.task) return { approved: false, ok: false, error: "executeReview: task is required" };
  let execution;
  try { execution = resolveDuty("review", options.appData, { risk: options.task.risk }); }
  catch (e) { return { approved: false, ok: false, error: `routing: ${e?.message || e}` }; }
  if (!execution.enabled || !execution.model)
    return { approved: true, ok: true, skipped: true, duty: "review", costUsd: 0, route: execution.route || null };
  const fallback = [];
  let last = null;
  let spent = 0;
  for (const candidate of execution.candidates || []) {
    const bin = candidateBin(candidate, options.claudeBin || process.env.CLAUDE_BIN || "claude", options.codexBin || process.env.CODEX_BIN || "codex", options.agyBin || process.env.AGY_BIN || "agy");
    const check = candidateAvailable(candidate, bin, { sandbox: "read-only", allowedTools: READ_ONLY_TOOLS });
    if (!check.ok) {
      fallback.push({ provider: candidate.provider.id, model: candidate.model, reason: "missing" });
      continue;
    }
    const before = snapshotTree(options.cwd || process.cwd(), { requireComplete: true });
    last = await executeReviewCandidate({ ...options, executionOverride: candidateExecution(execution, candidate) });
    if (typeof last.costUsd === "number") spent += last.costUsd;
    if (last.ok) return { ...last, costUsd: spent || last.costUsd, fallback };
    if (!FALLBACK_REASONS.has(last.failureReason)) return { ...last, costUsd: spent || last.costUsd, fallback };
    const after = snapshotTree(options.cwd || process.cwd(), { requireComplete: true });
    const treeUntouched = before.ok && after.ok && before.sha === after.sha;
    const codexUntouched = candidate.provider.engine.id !== "codex" || (Array.isArray(last.editedPaths) && last.editedPaths.length === 0);
    if (!treeUntouched || !codexUntouched) return { ...last, costUsd: spent || last.costUsd, fallback };
    fallback.push({ provider: candidate.provider.id, model: candidate.model, reason: last.failureReason });
  }
  return exhaustedResult(last, fallback, { approved: false, duty: "review", costUsd: spent || last?.costUsd });
}

// ── the check ───────────────────────────────────────────────────────────────

// The declared check (§7), run by the host after the step stops. Exit 0 is `ok`
// and everything else is `issue` — that is the whole predicate, and this
// function does not interpret the output beyond capturing it.
//
// `cmd` is the author's own string and is passed to the shell as ONE argument,
// never assembled from anything else: no task subject, path, session id or
// model output is ever concatenated into a command line. A caller that wants no
// shell at all passes an argv array instead, which is spawned directly.
export function verifyEnv(cwd, env) {
  const base = env || process.env;
  if (String(base.CARGO_TARGET_DIR || "").trim()) return base;
  return { ...base, CARGO_TARGET_DIR: path.join(cwd || process.cwd(), "src-tauri", "target-runner") };
}

export async function runVerify({
  cmd,
  cwd,
  timeoutMs = DEFAULT_VERIFY_TIMEOUT_MS,
  maxChars = MAX_CAPTURE_CHARS,
  env,
  onOutput,
} = {}) {
  env = verifyEnv(cwd, env);
  if (Array.isArray(cmd)) {
    const [file, ...args] = cmd.filter((x) => x != null).map(String);
    if (!file)
      return { code: null, stdout: "", stderr: "runVerify: empty command", timedOut: false, error: "runVerify: empty command" };
    return spawnCaptured(file, args, { cwd, timeoutMs, maxChars, env, onOutput });
  }

  const text = String(cmd ?? "").trim();
  if (!text)
    return {
      code: null,
      stdout: "",
      stderr: "runVerify: no command declared",
      timedOut: false,
      error: "runVerify: no command declared",
    };

  // `cmd /d /s /c "<text>"` with verbatim arguments is exactly what Node's own
  // `shell: true` builds — minus `shell: true` itself, which would let anything
  // ELSE handed to spawn be re-parsed too. `/s` strips the outer quotes and
  // leaves the author's line untouched, so embedded quotes survive.
  if (process.platform === "win32") {
    const comspec = process.env.ComSpec || "cmd.exe";
    return spawnCaptured(comspec, ["/d", "/s", "/c", `"${text}"`], {
      cwd,
      timeoutMs,
      maxChars,
      env,
      onOutput,
      spawnOpts: { windowsVerbatimArguments: true },
    });
  }
  return spawnCaptured("/bin/sh", ["-c", text], { cwd, timeoutMs, maxChars, env, onOutput });
}
