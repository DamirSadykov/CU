import { assertSandbox, checkBinary, classifyFailure, createEngine, splitBin } from "./engine.mjs";

export function agyArgv(profile = {}, { bin = process.env.AGY_BIN || "agy", sandbox = "read-only", inherit = "", addDirs = [] } = {}) {
  assertSandbox(sandbox);
  if (inherit) throw new Error("agy does not support forking a conversation; start a fresh session");
  const { file, prefix } = splitBin(bin);
  const args = [...prefix, "--input-format", "stream-json", "--output-format", "stream-json",
    "--mode", sandbox === "read-only" ? "plan" : "accept-edits", "--sandbox", "--disable-slash-commands"];
  const model = String(profile.model || "").trim();
  if (model) args.push("--model", model);
  if (profile.reasoning_effort) args.push("--effort", profile.reasoning_effort);
  for (const dir of new Set((Array.isArray(addDirs) ? addDirs : [addDirs]).filter(Boolean))) args.push("--add-dir", dir);
  args.push("-p", "");
  return { file, args };
}

export function agyInput(prompt) {
  return JSON.stringify({ event: "user", message: { role: "user", content: String(prompt ?? "") } }) + "\n";
}

export function parseAgyResult(stdout) {
  const source = String(stdout ?? "").trim();
  if (!source) return null;
  let records;
  try { records = [JSON.parse(source)]; }
  catch { records = source.split(/\r?\n/).flatMap(line => { try { return [JSON.parse(line)]; } catch { return []; } }); }
  let raw = null;
  for (const record of records) {
    const result = record?.event === "result" ? record.result : record;
    if (result && typeof result === "object" && ["SUCCESS", "ERROR"].includes(result.status)) raw = result;
  }
  if (!raw) return null;
  return {
    sessionId: typeof raw.conversation_id === "string" && raw.conversation_id.trim() ? `agy:${raw.conversation_id.trim()}` : "",
    answer: typeof raw.response === "string" ? raw.response : "",
    usage: raw.usage && typeof raw.usage === "object" ? raw.usage : null,
    error: raw.error ? String(raw.error) : raw.status === "ERROR" ? "agy reported an error" : "",
    costUsd: null,
    raw,
  };
}

export function observeAgyConversation(onSession) {
  let pending = "";
  return chunk => {
    pending += String(chunk ?? "");
    const lines = pending.split("\n");
    pending = lines.pop() || "";
    for (const line of lines) {
      let rec;
      try { rec = JSON.parse(line); } catch { continue; }
      if (rec?.event === "init" && typeof rec.conversation_id === "string" && rec.conversation_id.trim()) onSession(`agy:${rec.conversation_id.trim()}`);
    }
  };
}

export const AGY_ENGINE = createEngine({
  id: "agy",
  binary: "agy",
  argv: agyArgv,
  input: agyInput,
  parse: parseAgyResult,
  observe: observeAgyConversation,
  classifyFailure: (failure = {}) => {
    const reason = classifyFailure(failure);
    const message = [failure.error?.message || failure.error, failure.stderr, failure.stdout].join("\n");
    return reason === "model" && /please sign in|sign.in required/i.test(message) ? "auth" : reason;
  },
  available: (options = {}) => checkBinary(options.bin || process.env.AGY_BIN || "agy", options),
});

export default AGY_ENGINE;
