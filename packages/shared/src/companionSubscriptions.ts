export interface CompanionSubscriptionWindow {
  readonly key: string;
  readonly label: string;
  readonly usedPercent: number | null;
  readonly resetsAt: number | null;
  readonly status: string;
}

export interface CompanionSubscriptionUsageTotals {
  readonly turns: number;
  readonly totalTokens: number;
  readonly inputTokens: number;
  readonly outputTokens: number;
  readonly cacheReadTokens?: number;
  readonly costUsd?: number;
  readonly hostCount?: number;
}

export interface CompanionSubscriptionCard {
  readonly provider: string;
  readonly accountKey: string;
  readonly planName?: string | null;
  readonly balance?: number | null;
  readonly currency?: string | null;
  readonly windows: readonly CompanionSubscriptionWindow[];
  readonly error?: string | null;
  readonly machines: readonly string[];
  readonly polledBy: string;
  readonly reportedAt?: number | null;
  readonly usageTotals?: CompanionSubscriptionUsageTotals | null;
}

export interface CompanionBrandTheme {
  readonly label: string;
  readonly color: string;
  readonly shortCode: string;
  readonly nativeDriver?: string;
}

export const DEFAULT_COMPANION_PUBLIC_ORIGIN = "https://t3.bobmcmxciv.xin";

function normalizeOrigin(raw?: string | null): string | null {
  const trimmed = (raw ?? "").trim();
  if (!trimmed) return null;
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return null;
    return parsed.origin;
  } catch {
    return null;
  }
}

function isLoopbackHost(hostname: string): boolean {
  const lower = hostname.toLowerCase();
  return lower === "localhost" || lower === "127.0.0.1" || lower === "::1" || lower === "[::1]";
}

export const COMPANION_PROVIDER_BRANDS: Readonly<Record<string, CompanionBrandTheme>> = {
  anthropic: {
    label: "Claude",
    color: "#D97757",
    shortCode: "CL",
    nativeDriver: "claudeAgent",
  },
  "openai-codex": {
    label: "OpenAI Codex",
    color: "#10A37F",
    shortCode: "CX",
    nativeDriver: "codex",
  },
  "xai-oauth": {
    label: "SuperGrok",
    color: "#94A3B8",
    shortCode: "GK",
    nativeDriver: "grok",
  },
  "opencode-go": {
    label: "OpenCode Go",
    color: "#06B6D4",
    shortCode: "OG",
  },
  glm: {
    label: "智谱 GLM",
    color: "#6366F1",
    shortCode: "GL",
  },
  deepseek: {
    label: "DeepSeek",
    color: "#4D6BFE",
    shortCode: "DS",
  },
  kimi: {
    label: "Kimi Coding",
    color: "#0EA5E9",
    shortCode: "KM",
  },
  qwen: {
    label: "通义 Qwen",
    color: "#7C3AED",
    shortCode: "QW",
  },
  devin: {
    label: "Devin",
    color: "#14B8A6",
    shortCode: "DV",
  },
  cx2cc: {
    label: "CX2CC",
    color: "#F59E0B",
    shortCode: "C2",
  },
};

export function companionBrandFor(provider: string): CompanionBrandTheme {
  const key = provider.trim().toLowerCase();
  return (
    COMPANION_PROVIDER_BRANDS[key] ?? {
      label: provider,
      color: "#8B5CF6",
      shortCode: provider.slice(0, 2).toUpperCase() || "AI",
    }
  );
}

/**
 * Resolves the Companion subscriptions endpoint (`/_portal/api/subscriptions`).
 * Prefers same-origin on configured subdomains; returns `null` when unconfigured on loopback/native.
 */
export function resolveCompanionSubscriptionsUrl(
  currentOrigin?: string | null,
  configuredOrigin?: string | null,
): string | null {
  const baseOrigin = resolveCompanionOrigin(currentOrigin, configuredOrigin);
  return baseOrigin ? `${baseOrigin}/_portal/api/subscriptions` : null;
}

/**
 * Resolves the Companion Portal / Workbench root URL (`/_portal/`).
 * Returns `null` when no Companion origin is configured and the current origin is loopback or non-HTTP.
 */
export function resolveCompanionPortalUrl(
  currentOrigin?: string | null,
  configuredOrigin?: string | null,
): string | null {
  const baseOrigin = resolveCompanionOrigin(currentOrigin, configuredOrigin);
  return baseOrigin ? `${baseOrigin}/_portal/` : null;
}

/** The Companion gateway origin this client talks to, or `null` when none is configured. */
export function resolveCompanionOrigin(
  currentOrigin?: string | null,
  configuredOrigin?: string | null,
): string | null {
  const normalizedConfigured = normalizeOrigin(configuredOrigin ?? DEFAULT_COMPANION_PUBLIC_ORIGIN);
  const normalizedCurrent = normalizeOrigin(currentOrigin);

  if (normalizedCurrent && normalizedConfigured) {
    const currentHost = new URL(normalizedCurrent).hostname.toLowerCase();
    const configuredHost = new URL(normalizedConfigured).hostname.toLowerCase();
    if (currentHost === configuredHost || currentHost.endsWith(`.${configuredHost}`)) {
      return normalizedCurrent;
    }
  }

  if (normalizedConfigured) {
    return normalizedConfigured;
  }

  if (normalizedCurrent) {
    const currentHost = new URL(normalizedCurrent).hostname;
    if (!isLoopbackHost(currentHost)) {
      return normalizedCurrent;
    }
  }

  return null;
}

const EXCLUDED_COMPANION_SUBSCRIPTION_PROVIDERS = new Set([
  "antigravity",
  "antigravity-acp",
  "google-antigravity",
]);

/**
 * Filters Companion subscriptions to exclude providers already rendered by native pools or
 * excluded from the custom Companion panel (antigravity), deduplicating by provider + account.
 */
export function filterCompanionSubscriptionsForOfficialUsage(
  cards: ReadonlyArray<CompanionSubscriptionCard>,
  existingNativeDrivers: ReadonlySet<string>,
): CompanionSubscriptionCard[] {
  const seenKeys = new Set<string>();
  const result: CompanionSubscriptionCard[] = [];
  for (const card of cards) {
    const provider = card.provider.trim().toLowerCase();
    if (!provider || EXCLUDED_COMPANION_SUBSCRIPTION_PROVIDERS.has(provider)) continue;
    const brand = COMPANION_PROVIDER_BRANDS[provider];
    if (brand?.nativeDriver && existingNativeDrivers.has(brand.nativeDriver)) {
      continue;
    }
    const dedupeKey = `${provider}::${card.accountKey.trim().toLowerCase()}`;
    if (seenKeys.has(dedupeKey)) continue;
    seenKeys.add(dedupeKey);
    result.push(card);
  }
  return result;
}

export function companionRemainingPercent(usedPercent: number | null): number | null {
  if (usedPercent === null || !Number.isFinite(usedPercent)) return null;
  return Math.max(0, Math.min(100, Math.round(100 - usedPercent)));
}

export function formatCompanionResetCountdown(resetsAt: number | null, now: number): string | null {
  if (resetsAt === null || !Number.isFinite(resetsAt)) return null;
  const diffMs = resetsAt - now;
  if (diffMs <= 0) return null;
  const totalMins = Math.max(1, Math.round(diffMs / 60_000));
  if (totalMins < 60) return `${totalMins}m`;
  const hours = Math.floor(totalMins / 60);
  const mins = totalMins % 60;
  if (hours < 24) return mins > 0 ? `${hours}h ${mins}m` : `${hours}h`;
  const days = Math.floor(hours / 24);
  const remHours = hours % 24;
  return remHours > 0 ? `${days}d ${remHours}h` : `${days}d`;
}

export interface PiSubProviderUsageRollup {
  readonly subProvider: string;
  readonly label: string;
  readonly color: string;
  readonly totalTokens: number;
  readonly costUsd: number;
  readonly records: number;
  readonly modelCount: number;
}

function normalizePiSubProviderSlug(raw: string): string {
  const slug = raw.trim().toLowerCase();
  if (slug === "opencode_go" || slug === "opencodego") return "opencode-go";
  if (slug === "zhipu-coding-plan" || slug === "zai" || slug === "zhipu") return "glm";
  if (slug === "alibaba-token-plan" || slug === "alibaba-coding-plan" || slug === "dashscope") {
    return "qwen";
  }
  if (slug === "kimi-code" || slug === "moonshot") return "kimi";
  if (slug === "cx2cc-ecs") return "cx2cc";
  if (slug === "claude") return "anthropic";
  if (slug === "codex" || slug === "openai") return "openai-codex";
  if (slug === "grok" || slug === "xai") return "xai-oauth";
  return slug;
}

/**
 * Aggregates `<subProvider>/<model>` usage entries recorded under `provider === "pi"` (OMP)
 * so the Usage Tokens and Cost tabs show per-subscription total consumption (such as OpenCode Go)
 * across all selected environments.
 */
export function summarizePiSubProviderUsage(
  models: ReadonlyArray<{
    readonly provider: string;
    readonly model: string;
    readonly totalTokens: number;
    readonly costUsd: number;
    readonly records: number;
  }>,
  metric: "tokens" | "cost" = "tokens",
): PiSubProviderUsageRollup[] {
  const byKey = new Map<
    string,
    { totalTokens: number; costUsd: number; records: number; modelCount: number }
  >();
  for (const item of models) {
    if (item.provider !== "pi") continue;
    const slashIdx = item.model.indexOf("/");
    if (slashIdx <= 0) continue;
    const norm = normalizePiSubProviderSlug(item.model.slice(0, slashIdx));
    if (!norm) continue;
    const existing = byKey.get(norm) ?? { totalTokens: 0, costUsd: 0, records: 0, modelCount: 0 };
    existing.totalTokens += item.totalTokens;
    existing.costUsd += item.costUsd;
    existing.records += item.records;
    existing.modelCount += 1;
    byKey.set(norm, existing);
  }
  return [...byKey.entries()]
    .map(([subProvider, stats]) => {
      const brand = companionBrandFor(subProvider);
      return {
        subProvider,
        label: brand.label,
        color: brand.color,
        ...stats,
      };
    })
    .sort((a, b) => {
      if (a.subProvider === "opencode-go" && b.subProvider !== "opencode-go") return -1;
      if (b.subProvider === "opencode-go" && a.subProvider !== "opencode-go") return 1;
      return metric === "cost"
        ? b.costUsd - a.costUsd || b.totalTokens - a.totalTokens
        : b.totalTokens - a.totalTokens;
    });
}
