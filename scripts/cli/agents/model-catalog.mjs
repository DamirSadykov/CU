import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { resolveSpawn, splitBin } from "../models/engine.mjs";
import { fallbackCatalog, isRunnableProvider, validModelId } from "./model-choice.mjs";

const { providers } = JSON.parse(readFileSync(new URL("./agent-providers.json", import.meta.url), "utf8"));
const initialize = { type: "control_request", request_id: "cu-model-catalog", request: { subtype: "initialize" } };

function claudeModels(output) {
  for (const line of output.split(/\r?\n/)) {
    if (!line.trim()) continue;
    const message = JSON.parse(line);
    if (message.type === "control_response" && message.response?.request_id === initialize.request_id
      && message.response.subtype === "success") return message.response.response.models.map((m) => m?.value);
  }
  return [];
}

export function modelCatalog(provider, { bin, run = spawnSync } = {}) {
  if (!Object.hasOwn(providers, provider)) throw new Error(`expected provider: ${Object.keys(providers).join(", ")}`);
  if (!isRunnableProvider(providers[provider])) return fallbackCatalog(providers[provider]);
  const codex = provider === "openai";
  const agy = provider === "gemini";
  const { file, prefix } = splitBin(bin ?? (agy ? process.env.AGY_BIN || "agy" : codex ? process.env.CODEX_BIN || "codex" : process.env.CLAUDE_BIN || "claude"));
  const args = agy ? ["models"] : codex ? ["debug", "models"] : ["-p", "--bare", "--no-session-persistence", "--strict-mcp-config",
    "--input-format", "stream-json", "--output-format", "stream-json", "--verbose"];
  for (const source of codex ? ["cli", "bundled"] : ["cli"]) {
    const target = resolveSpawn(file, [...prefix, ...args, ...(source === "bundled" ? ["--bundled"] : [])]);
    try {
      const result = run(target.file, target.args, { ...target.opts, windowsHide: true, encoding: "utf8",
        input: codex || agy ? "" : JSON.stringify(initialize) + "\n", timeout: 12000, maxBuffer: 16 * 1024 * 1024 });
      if (result.error || result.status !== 0) continue;
      const ids = agy ? result.stdout.split(/\r?\n/).filter(line => line.includes("\t")).map(line => line.split("\t")[0].trim()) : codex ? JSON.parse(result.stdout).models.filter((m) => m?.visibility === "list").map((m) => m.slug)
        : claudeModels(result.stdout);
      const models = [...new Set(ids.filter((id) => validModelId(provider, id)))];
      if (models.length) return { source, models };
    } catch { continue; }
  }
  return fallbackCatalog(providers[provider]);
}
