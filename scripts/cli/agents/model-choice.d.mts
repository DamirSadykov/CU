export function validModelId(provider: string, model: unknown): model is string;
export function allowedModel(provider: string, model: string, models: string[], saved?: { provider: string; model: string }): boolean;
export type AgentModelCatalog = { source: "cli" | "bundled" | "fallback"; models: string[] };
export function isRunnableProvider(config: { tos_allows_cli?: boolean; has_engine?: boolean } | null | undefined): boolean;
export function fallbackCatalog(config: { models: string[]; aliases?: Record<string, string> }): AgentModelCatalog;
