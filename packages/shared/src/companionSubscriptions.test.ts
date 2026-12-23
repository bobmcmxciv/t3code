import { describe, expect, it } from "vite-plus/test";

import {
  companionBrandFor,
  companionRemainingPercent,
  DEFAULT_COMPANION_PUBLIC_ORIGIN,
  filterCompanionSubscriptionsForOfficialUsage,
  formatCompanionResetCountdown,
  resolveCompanionPortalUrl,
  resolveCompanionSubscriptionsUrl,
  summarizePiSubProviderUsage,
  type CompanionSubscriptionCard,
} from "./companionSubscriptions.ts";

function card(
  provider: string,
  accountKey = "acc-1",
  overrides: Partial<CompanionSubscriptionCard> = {},
): CompanionSubscriptionCard {
  return {
    provider,
    accountKey,
    planName: null,
    balance: null,
    currency: null,
    windows: [],
    error: null,
    machines: ["host-1"],
    polledBy: "host-1",
    reportedAt: 1_795_540_000_000,
    ...overrides,
  };
}

describe("companionSubscriptions", () => {
  it("deduplicates providers already rendered natively by T3 official pools", () => {
    const cards = [
      card("anthropic", "user-a@example.com", { planName: "Claude Pro" }),
      card("openai-codex", "user-b@example.com", { planName: "ChatGPT Pro" }),
      card("xai-oauth", "user-c@example.com", { planName: "SuperGrok" }),
      card("antigravity", "default"),
      card("glm", "glm-acct-1", { planName: "max" }),
      card("deepseek", "ds-acct-1", { balance: -0.77, currency: "CNY" }),
      card("kimi", "kimi-acct-1", { error: "HTTP 401" }),
      card("devin", "user-d@example.com", { planName: "Devin Pro" }),
    ];

    const filtered = filterCompanionSubscriptionsForOfficialUsage(
      cards,
      new Set(["codex", "antigravity"]),
    );

    expect(filtered.map((item) => item.provider)).toEqual([
      "anthropic",
      "xai-oauth",
      "glm",
      "deepseek",
      "kimi",
      "devin",
    ]);
  });

  it("excludes antigravity from Companion subscriptions even when native T3 pools have none", () => {
    const filtered = filterCompanionSubscriptionsForOfficialUsage(
      [
        card("openai-codex"),
        card("antigravity"),
        card("antigravity-acp"),
        card("google-antigravity"),
        card("glm"),
      ],
      new Set(),
    );
    expect(filtered.map((item) => item.provider)).toEqual(["openai-codex", "glm"]);
  });

  it("resolves same-origin URL on configured companion subdomains and falls back cleanly", () => {
    const configured = "https://t3.example.com";
    expect(resolveCompanionSubscriptionsUrl("https://node1.t3.example.com", configured)).toBe(
      "https://node1.t3.example.com/_portal/api/subscriptions",
    );
    expect(resolveCompanionSubscriptionsUrl("https://t3.example.com", configured)).toBe(
      "https://t3.example.com/_portal/api/subscriptions",
    );
    expect(resolveCompanionSubscriptionsUrl("http://127.0.0.1:3773", configured)).toBe(
      "https://t3.example.com/_portal/api/subscriptions",
    );
    expect(resolveCompanionSubscriptionsUrl(null, configured)).toBe(
      "https://t3.example.com/_portal/api/subscriptions",
    );
    expect(resolveCompanionSubscriptionsUrl("https://node1.t3.example.com", "")).toBe(
      "https://node1.t3.example.com/_portal/api/subscriptions",
    );
    expect(resolveCompanionSubscriptionsUrl("http://127.0.0.1:3773", "")).toBeNull();
    expect(resolveCompanionSubscriptionsUrl(null, "")).toBeNull();

    expect(resolveCompanionPortalUrl("t3code://app", configured)).toBe(
      "https://t3.example.com/_portal/",
    );
    expect(resolveCompanionPortalUrl("https://node1.t3.example.com", configured)).toBe(
      "https://node1.t3.example.com/_portal/",
    );
    expect(resolveCompanionPortalUrl("t3code://app", "")).toBeNull();
    expect(resolveCompanionPortalUrl(null, null)).toBe(
      `${DEFAULT_COMPANION_PUBLIC_ORIGIN}/_portal/`,
    );
    expect(resolveCompanionSubscriptionsUrl(null, undefined)).toBe(
      `${DEFAULT_COMPANION_PUBLIC_ORIGIN}/_portal/api/subscriptions`,
    );
  });

  it("computes remaining percent and countdown labels cleanly", () => {
    expect(companionRemainingPercent(59)).toBe(41);
    expect(companionRemainingPercent(0)).toBe(100);
    expect(companionRemainingPercent(115)).toBe(0);
    expect(companionRemainingPercent(null)).toBeNull();

    const now = 1_795_540_000_000;
    expect(formatCompanionResetCountdown(now + 45 * 60_000, now)).toBe("45m");
    expect(formatCompanionResetCountdown(now + (3 * 60 + 20) * 60_000, now)).toBe("3h 20m");
    expect(formatCompanionResetCountdown(now + (2 * 24 + 5) * 3600_000, now)).toBe("2d 5h");
    expect(formatCompanionResetCountdown(now - 1000, now)).toBeNull();
  });

  it("brands opencode-go and rolls up pi sub-provider totals with OpenCode Go surfaced first", () => {
    expect(companionBrandFor("opencode-go")).toEqual({
      label: "OpenCode Go",
      color: "#06B6D4",
      shortCode: "OG",
    });

    const filtered = filterCompanionSubscriptionsForOfficialUsage(
      [
        card("opencode-go", "…12345678", {
          planName: "OpenCode Go",
          machines: ["WIN-R61I9AMR9MK", "DESKTOP-HT3P09U", "Mac173Index"],
          usageTotals: {
            turns: 18,
            totalTokens: 245_000,
            inputTokens: 200_000,
            outputTokens: 45_000,
            hostCount: 3,
          },
        }),
      ],
      new Set(["codex", "antigravity"]),
    );
    expect(filtered).toHaveLength(1);
    expect(filtered[0]?.usageTotals?.totalTokens).toBe(245_000);

    const rollups = summarizePiSubProviderUsage([
      {
        provider: "pi",
        model: "zhipu-coding-plan/glm-5.4",
        totalTokens: 500_000,
        costUsd: 1.2,
        records: 10,
      },
      {
        provider: "pi",
        model: "opencode-go/qwen3.8-flash",
        totalTokens: 120_000,
        costUsd: 0.15,
        records: 6,
      },
      {
        provider: "pi",
        model: "opencode-go/glm-5.1",
        totalTokens: 80_000,
        costUsd: 0.25,
        records: 4,
      },
      {
        provider: "codex",
        model: "gpt-5.5",
        totalTokens: 900_000,
        costUsd: 4.5,
        records: 20,
      },
    ]);

    expect(rollups).toEqual([
      {
        subProvider: "opencode-go",
        label: "OpenCode Go",
        color: "#06B6D4",
        totalTokens: 200_000,
        costUsd: 0.4,
        records: 10,
        modelCount: 2,
      },
      {
        subProvider: "glm",
        label: "智谱 GLM",
        color: "#6366F1",
        totalTokens: 500_000,
        costUsd: 1.2,
        records: 10,
        modelCount: 1,
      },
    ]);
  });
});
