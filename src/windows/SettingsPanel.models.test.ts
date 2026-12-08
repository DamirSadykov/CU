import { beforeEach, describe, expect, it, vi } from "vitest";
import { createSSRApp, nextTick } from "vue";
import { renderToString } from "@vue/server-renderer";

const { invoke, store } = vi.hoisted(() => ({
  invoke: vi.fn(),
  store: { get: vi.fn(), set: vi.fn(), save: vi.fn(), delete: vi.fn(), reload: vi.fn() },
}));
vi.mock("@tauri-apps/api/core", () => ({ invoke }));
vi.mock("@tauri-apps/plugin-store", () => ({ load: async () => store }));
vi.mock("vue-i18n", () => ({ useI18n: () => ({ t: (key: string) => key }) }));
vi.mock("../kernel/updater", () => ({ useUpdater: () => ({}) }));
vi.mock("vue", async (original) => ({
  ...await original<typeof import("vue")>(), onMounted: vi.fn(), onUnmounted: vi.fn(), useSSRContext: () => ({}),
}));
import SettingsPanel from "./SettingsPanel.vue";
import { defaultSettings } from "../kernel/settingsStore";

describe("model choices in task settings", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    const values = new Map<string, unknown>([["version", 5], ["duties", { worker: { mode: "always", candidates: [
      { provider: "openai", model: "previous-model" }, { provider: "anthropic", model: "opus" },
    ] } }]]);
    store.get.mockImplementation(async (key: string) => values.get(key));
    store.set.mockImplementation(async (key: string, value: unknown) => values.set(key, value));
    invoke.mockImplementation(async (_cmd: string, { provider }: { provider: string }) => provider === "openai"
      ? { source: "cli", models: ["future-model"] } : { source: "cli", models: ["opus", "sonnet"] });
  });

  it("does not add another provider when reopening and saving a single-candidate v5 profile", async () => {
    const duties = Object.fromEntries(["critic", "architect", "worker", "review", "retro"].map(duty => [duty, {
      mode: duty === "worker" ? "always" : "agent", candidates: [{ provider: "openai", model: "future-model" }],
    }]));
    store.get.mockImplementation(async (key: string) => key === "version" ? 5 : key === "duties" ? duties : undefined);
    const panel = (SettingsPanel as unknown as { setup: Function }).setup({ ...defaultSettings(), suggestedBudget: null }, { emit: vi.fn(), expose: vi.fn() });
    await panel.loadAgentProfiles();
    expect(panel.agentProfiles.value.every((p: { candidates: unknown[] }) => p.candidates.length === 1)).toBe(true);
    await panel.saveAgentProfiles();
    expect(store.set).toHaveBeenCalledWith("duties", expect.objectContaining(Object.fromEntries(Object.entries(duties).map(([key, value]) => [key, expect.objectContaining(value)]))));
    expect(store.save).toHaveBeenCalledOnce();
  });

  it("offers only runnable duty providers and filters stored analytics-only candidates", async () => {
    store.get.mockImplementation(async (key: string) => key === "version" ? 5 : key === "duties" ? {
      worker: { mode: "always", candidates: [{ provider: "glm", model: "glm-5.1" }, { provider: "gemini", model: "gemini-3-pro" }] },
    } : undefined);
    const props = { ...defaultSettings(), suggestedBudget: null };
    const panel = (SettingsPanel as unknown as { setup: Function }).setup(props, { emit: vi.fn(), expose: vi.fn() });
    await panel.loadAgentProfiles();
    expect(panel.providerNames).toEqual(["anthropic", "openai", "gemini"]);
    const worker = panel.agentProfiles.value.find((p: { duty: string }) => p.duty === "worker");
    expect(worker.candidates.map((c: { provider: string }) => c.provider)).toEqual(["gemini"]);
    panel.tab.value = "tasks";
    panel.taskDetailsOpen.value = true;
    await nextTick();
    await Promise.resolve();
    const html = await renderToString(createSSRApp({ ...SettingsPanel, setup: () => panel }, props));
    expect(html).not.toContain('<option value="glm"');
    expect(html).toContain('<option value="gemini"');
    expect(html).toContain('<option value="anthropic"');
    expect(html).toContain('<option value="openai"');
    await panel.saveAgentProfiles();
    expect(store.save).toHaveBeenCalledOnce();
    store.save.mockClear();
    worker.candidates[0] = { provider: "glm", model: "glm-5.1", reasoning_effort: "" };
    await panel.saveAgentProfiles();
    expect(store.save).not.toHaveBeenCalled();
  });

  it("loads only when choices are shown and preserves the selected ID across a failed refresh and reload", async () => {
    const props = { ...defaultSettings(), suggestedBudget: null };
    const setup = () => (SettingsPanel as unknown as { setup: Function }).setup(props, { emit: vi.fn(), expose: vi.fn() });
    const panel = setup();
    await panel.loadAgentProfiles();
    expect(invoke).not.toHaveBeenCalled();
    panel.tab.value = "tasks";
    panel.taskDetailsOpen.value = true;
    await nextTick();
    await Promise.resolve();
    expect(invoke).toHaveBeenCalledWith("agent_model_catalog", { provider: "openai" });
    expect(invoke).toHaveBeenCalledWith("agent_model_catalog", { provider: "anthropic" });
    const html = await renderToString(createSSRApp({ ...SettingsPanel, setup: () => panel }, props));
    expect(html).toContain('value="future-model"');
    expect(html).toContain("previous-model · agentModelsSaved");
    const worker = panel.agentProfiles.value.find((p: { duty: string }) => p.duty === "worker");
    worker.candidates[0].model = "future-model";
    await panel.saveAgentProfiles();
    expect(store.save).toHaveBeenCalledOnce();
    invoke.mockRejectedValue(new Error("CLI unavailable"));
    await panel.loadModelCatalog("openai");
    expect(panel.catalogs.value.openai.source).toBe("fallback");
    await panel.saveAgentProfiles();
    expect(store.save).toHaveBeenCalledTimes(2);
    const reopened = setup();
    await reopened.loadAgentProfiles();
    const saved = reopened.agentProfiles.value.find((p: { duty: string }) => p.duty === "worker");
    expect(saved.candidates.map((c: { model: string }) => c.model)).toEqual(["future-model", "opus"]);
  });
});
