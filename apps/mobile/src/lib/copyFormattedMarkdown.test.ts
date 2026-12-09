import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

const mocks = vi.hoisted(() => ({
  impactAsync: vi.fn(),
  selectionAsync: vi.fn(),
  setStringAsync: vi.fn(),
  writeHtmlClipboard: vi.fn(),
}));

vi.mock("expo-clipboard", () => ({
  setStringAsync: mocks.setStringAsync,
}));

vi.mock("expo-haptics", () => ({
  ImpactFeedbackStyle: {
    Light: "light",
  },
  impactAsync: mocks.impactAsync,
  selectionAsync: mocks.selectionAsync,
}));

vi.mock("./composerContextClipboard", () => ({
  writeHtmlClipboard: mocks.writeHtmlClipboard,
}));

import { tryCopyFormattedMarkdownWithHaptic } from "./copyFormattedMarkdown";

describe("tryCopyFormattedMarkdownWithHaptic", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.writeHtmlClipboard.mockResolvedValue(true);
    mocks.setStringAsync.mockResolvedValue(undefined);
    mocks.impactAsync.mockResolvedValue(undefined);
    mocks.selectionAsync.mockResolvedValue(undefined);
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("writes clean formatted plain text and inline-styled HTML to the native clipboard", async () => {
    const markdown =
      "- **运行目录与数据目录**：应用代码位于 ECS `/opt/eco-audit`（已安装 `pdfjs-dist@6.3.289`）。";

    await expect(tryCopyFormattedMarkdownWithHaptic(markdown)).resolves.toBe(true);

    expect(mocks.writeHtmlClipboard).toHaveBeenCalledOnce();
    const [plainText, html] = mocks.writeHtmlClipboard.mock.calls[0]!;
    expect(plainText).toBe(
      "• 运行目录与数据目录：应用代码位于 ECS /opt/eco-audit（已安装 pdfjs-dist@6.3.289）。",
    );
    expect(plainText).not.toContain("**");
    expect(plainText).not.toContain("`");
    expect(html).toContain('<strong style="font-weight:600">运行目录与数据目录</strong>');
    expect(html).toContain(">/opt/eco-audit</code>");
    expect(mocks.setStringAsync).not.toHaveBeenCalled();
    expect(mocks.impactAsync).toHaveBeenCalledWith("light");
  });

  it("falls back to plain formatted text when native HTML clipboard is unavailable", async () => {
    mocks.writeHtmlClipboard.mockResolvedValueOnce(false);
    const markdown = "- **状态**：已启用 `eco-audit.service`";

    await expect(tryCopyFormattedMarkdownWithHaptic(markdown)).resolves.toBe(true);

    expect(mocks.setStringAsync).toHaveBeenCalledWith("• 状态：已启用 eco-audit.service");
  });
});
