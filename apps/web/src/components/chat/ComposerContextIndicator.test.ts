import type { ContextWindowSnapshot } from "@t3tools/client-runtime/state/context-window";
import { describe, expect, it } from "vite-plus/test";

import { deriveComposerContextPresentation } from "./ComposerContextIndicator";

function snapshot(
  overrides: {
    usedTokens?: number;
    maxTokens?: number | null;
    usedPercentage?: number | null;
    autoCompactThreshold?: number | null;
  } = {},
): ContextWindowSnapshot {
  const usedTokens = overrides.usedTokens ?? 68_000;
  const maxTokens = overrides.maxTokens !== undefined ? overrides.maxTokens : 200_000;
  const usedPercentage = overrides.usedPercentage !== undefined ? overrides.usedPercentage : 34;
  return {
    usedTokens,
    maxTokens,
    remainingTokens: maxTokens !== null ? Math.max(0, maxTokens - usedTokens) : null,
    usedPercentage,
    remainingPercentage: usedPercentage !== null ? Math.max(0, 100 - usedPercentage) : null,
    autoCompactThreshold:
      overrides.autoCompactThreshold !== undefined ? overrides.autoCompactThreshold : 160_000,
    updatedAt: "2026-11-28T00:00:00.000Z",
  };
}

describe("deriveComposerContextPresentation", () => {
  it("formats percentage and normal tone below 80%", () => {
    const res = deriveComposerContextPresentation(snapshot({ usedPercentage: 34.4 }));
    expect(res.percent).toBe(34);
    expect(res.label).toBe("34%");
    expect(res.tone).toBe("normal");
    expect(res.usedTokensLabel).toBe("68k");
    expect(res.maxTokensLabel).toBe("200k");
  });

  it("switches to warning at 80% and error at 90%", () => {
    expect(deriveComposerContextPresentation(snapshot({ usedPercentage: 79.4 })).tone).toBe(
      "normal",
    );
    expect(deriveComposerContextPresentation(snapshot({ usedPercentage: 80 })).tone).toBe(
      "warning",
    );
    expect(deriveComposerContextPresentation(snapshot({ usedPercentage: 89.4 })).tone).toBe(
      "warning",
    );
    expect(deriveComposerContextPresentation(snapshot({ usedPercentage: 90 })).tone).toBe("error");
  });

  it("clamps out-of-range percentages and computes ratio when usedPercentage is null", () => {
    expect(deriveComposerContextPresentation(snapshot({ usedPercentage: 142 })).percent).toBe(100);
    expect(deriveComposerContextPresentation(snapshot({ usedPercentage: -5 })).percent).toBe(0);
    const derived = deriveComposerContextPresentation(
      snapshot({ usedTokens: 170_000, maxTokens: 200_000, usedPercentage: null }),
    );
    expect(derived.percent).toBe(85);
    expect(derived.tone).toBe("warning");
  });

  it("falls back to formatted token count when maxTokens is unavailable", () => {
    const res = deriveComposerContextPresentation(
      snapshot({ usedTokens: 12_400, maxTokens: null, usedPercentage: null }),
    );
    expect(res.percent).toBeNull();
    expect(res.label).toBe("12k");
    expect(res.tone).toBe("normal");
    expect(res.maxTokensLabel).toBeNull();
  });
});
