import { describe, expect, it } from "vite-plus/test";
import {
  formatSubProviderDisplayName,
  groupModelsBySubProvider,
  resolveEffectiveSubProviders,
} from "./providerSubProviders.ts";

describe("providerSubProviders", () => {
  it("formats known sub-provider slugs into human-readable brand labels", () => {
    expect(formatSubProviderDisplayName("opencode-go")).toBe("OpenCode Go");
    expect(formatSubProviderDisplayName("zhipu-coding-plan")).toBe("Zhipu GLM");
    expect(formatSubProviderDisplayName("alibaba-token-plan")).toBe("Qwen");
    expect(formatSubProviderDisplayName("Codex subscription")).toBe("Codex subscription");
  });

  it("derives ordered sub-provider headings for multi-channel pi instances while keeping Default ungrouped", () => {
    const models = [
      { slug: "default", name: "Default" },
      { slug: "deepseek/deepseek-v4", name: "DeepSeek V4", subProvider: "deepseek" },
      { slug: "opencode-go/qwen3.8-flash", name: "Qwen3.8 Flash", subProvider: "opencode-go" },
      { slug: "opencode-go/glm-5.1", name: "GLM-5.1", subProvider: "opencode-go" },
      { slug: "anthropic/claude-opus-4-7", name: "Claude Opus 4.7", subProvider: "anthropic" },
    ];
    const subProviders = resolveEffectiveSubProviders({
      driverKind: "pi",
      explicitSubProviders: undefined,
      models,
      subProviderOf: (m) => m.subProvider,
    });
    expect(subProviders).toEqual([
      { name: "opencode-go" },
      { name: "anthropic" },
      { name: "deepseek" },
    ]);

    const grouped = groupModelsBySubProvider(models, subProviders ?? [], (m) => m.subProvider);
    expect(grouped.ungrouped.map((m) => m.slug)).toEqual(["default"]);
    expect(grouped.groups.map((g) => [g.subProvider.name, g.models.length])).toEqual([
      ["opencode-go", 2],
      ["anthropic", 1],
      ["deepseek", 1],
    ]);
  });

  it("leaves non-pi providers without explicit subProviders flat and preserves explicit subProviders", () => {
    const models = [
      { slug: "anthropic/a", subProvider: "Anthropic" },
      { slug: "opencode/b", subProvider: "OpenCode Zen" },
    ];
    expect(
      resolveEffectiveSubProviders({
        driverKind: "opencode",
        explicitSubProviders: undefined,
        models,
        subProviderOf: (m) => m.subProvider,
      }),
    ).toBeUndefined();

    const explicit = [{ name: "Codex subscription" }, { name: "Grok subscription", unavailableReason: "Signed out." }];
    expect(
      resolveEffectiveSubProviders({
        driverKind: "fx",
        explicitSubProviders: explicit,
        models: [],
        subProviderOf: (m) => m.subProvider,
      }),
    ).toBe(explicit);
  });
});
