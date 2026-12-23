import type { ProviderDriverKind, ServerProviderSubProvider } from "@t3tools/contracts";

export interface SubProviderGroup<Model> {
  readonly subProvider: ServerProviderSubProvider;
  readonly models: ReadonlyArray<Model>;
}

const SUB_PROVIDER_DISPLAY_NAMES: Readonly<Record<string, string>> = {
  "opencode-go": "OpenCode Go",
  anthropic: "Anthropic",
  "openai-codex": "OpenAI Codex",
  openai: "OpenAI",
  "cx2cc-ecs": "CX2CC",
  cx2cc: "CX2CC",
  "zhipu-coding-plan": "Zhipu GLM",
  glm: "Zhipu GLM",
  deepseek: "DeepSeek",
  "kimi-code": "Kimi Coding",
  kimi: "Kimi",
  "alibaba-token-plan": "Qwen",
  "alibaba-coding-plan": "Qwen",
  qwen: "Qwen",
  "xai-oauth": "SuperGrok · xAI",
  xai: "xAI",
  devin: "Devin",
  "google-antigravity": "Antigravity",
  "google-gemini-cli": "Gemini CLI",
};

const SUB_PROVIDER_PRIORITY: Readonly<Record<string, number>> = {
  "opencode-go": 1,
  anthropic: 2,
  "openai-codex": 3,
  openai: 3,
  "cx2cc-ecs": 4,
  cx2cc: 4,
  "zhipu-coding-plan": 5,
  glm: 5,
  deepseek: 6,
  "kimi-code": 7,
  kimi: 7,
  "alibaba-token-plan": 8,
  "alibaba-coding-plan": 8,
  qwen: 8,
  "xai-oauth": 9,
  xai: 9,
  devin: 10,
};

export function formatSubProviderDisplayName(name: string): string {
  const key = name.trim().toLowerCase();
  return SUB_PROVIDER_DISPLAY_NAMES[key] ?? name;
}

/**
 * Resolves the collapsible sub-provider headings for a provider instance.
 * Preserves any explicit server-reported `subProviders` (such as `fx`); for
 * multi-channel `pi` (`OMP`) instances whose server snapshot omits `subProviders`,
 * derives ordered sub-provider headings from the models' `subProvider` tags.
 */
export function resolveEffectiveSubProviders<Model>(params: {
  readonly driverKind: ProviderDriverKind;
  readonly explicitSubProviders: ReadonlyArray<ServerProviderSubProvider> | undefined;
  readonly models: ReadonlyArray<Model>;
  readonly subProviderOf: (model: Model) => string | undefined;
}): ReadonlyArray<ServerProviderSubProvider> | undefined {
  if (params.explicitSubProviders && params.explicitSubProviders.length > 0) {
    return params.explicitSubProviders;
  }
  if (params.driverKind !== "pi") {
    return undefined;
  }
  const firstSeenOrder = new Map<string, number>();
  for (const model of params.models) {
    const raw = params.subProviderOf(model)?.trim();
    if (!raw || raw.toLowerCase() === "default") continue;
    if (!firstSeenOrder.has(raw)) {
      firstSeenOrder.set(raw, firstSeenOrder.size);
    }
  }
  if (firstSeenOrder.size < 2) {
    return undefined;
  }
  const sortedNames = [...firstSeenOrder.keys()].sort((a, b) => {
    const pa = SUB_PROVIDER_PRIORITY[a.toLowerCase()] ?? 100;
    const pb = SUB_PROVIDER_PRIORITY[b.toLowerCase()] ?? 100;
    if (pa !== pb) return pa - pb;
    return (firstSeenOrder.get(a) ?? 0) - (firstSeenOrder.get(b) ?? 0);
  });
  return sortedNames.map((name) => ({ name }));
}

/**
 * Splits a provider's models into the ones outside any sub-provider, such as
 * "Default", and one group per sub-provider in the provider's order. A
 * signed-out sub-provider keeps its group, with no models.
 */
export function groupModelsBySubProvider<Model>(
  models: ReadonlyArray<Model>,
  subProviders: ReadonlyArray<ServerProviderSubProvider>,
  subProviderOf: (model: Model) => string | undefined,
): {
  readonly ungrouped: ReadonlyArray<Model>;
  readonly groups: ReadonlyArray<SubProviderGroup<Model>>;
} {
  const names = new Set(subProviders.map((subProvider) => subProvider.name));
  return {
    ungrouped: models.filter((model) => !names.has(subProviderOf(model) ?? "")),
    groups: subProviders.map((subProvider) => ({
      subProvider,
      models: models.filter((model) => subProviderOf(model) === subProvider.name),
    })),
  };
}
