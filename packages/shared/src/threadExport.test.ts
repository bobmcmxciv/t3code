import { describe, expect, it } from "vite-plus/test";
import {
  computeThreadExportStats,
  formatThreadExportJson,
  formatThreadExportMarkdown,
  sanitizeExportFilename,
} from "./threadExport.ts";

function makeProjection() {
  const thread = {
    id: "thread-abc-123",
    title: "修复导出 / 测试：中文标题?",
    projectId: "proj-1",
    branch: "main",
    worktreePath: null,
    modelSelection: {
      instanceId: "antigravity",
      model: "gemini-4-neon",
    },
    runtimeMode: "full-access",
    interactionMode: "default",
    createdAt: "2026-12-09T10:00:00.000Z",
    updatedAt: "2026-12-09T10:05:00.000Z",
  };
  const visibleTurnItems = [
    {
      position: 0,
      sourceThreadId: "thread-abc-123",
      sourceItemId: "item-1",
      visibility: "local",
      item: {
        id: "item-1",
        ordinal: 1,
        type: "user_message",
        messageId: "msg-1",
        text: "请帮我检查导出功能",
        attachments: [
          { id: "att-1", type: "file", name: "spec.md", mimeType: "text/markdown", sizeBytes: 120 },
        ],
        createdAt: "2026-12-09T10:00:01.000Z",
        updatedAt: "2026-12-09T10:00:01.000Z",
        status: "completed",
      },
    },
    {
      position: 1,
      sourceThreadId: "thread-abc-123",
      sourceItemId: "item-2",
      visibility: "local",
      item: {
        id: "item-2",
        ordinal: 2,
        type: "reasoning",
        text: "Need to verify markdown and JSON formatting.",
        streaming: false,
        createdAt: "2026-12-09T10:00:02.000Z",
        updatedAt: "2026-12-09T10:00:02.000Z",
        status: "completed",
      },
    },
    {
      position: 2,
      sourceThreadId: "thread-abc-123",
      sourceItemId: "item-3",
      visibility: "local",
      item: {
        id: "item-3",
        ordinal: 3,
        type: "command_execution",
        input: "pnpm test",
        output: "All 3 tests passed",
        exitCode: 0,
        createdAt: "2026-12-09T10:00:03.000Z",
        updatedAt: "2026-12-09T10:00:04.000Z",
        status: "completed",
      },
    },
    {
      position: 3,
      sourceThreadId: "thread-abc-123",
      sourceItemId: "item-4",
      visibility: "local",
      item: {
        id: "item-4",
        ordinal: 4,
        type: "assistant_message",
        messageId: "msg-2",
        text: "",
        streaming: false,
        createdAt: "2026-12-09T10:00:05.000Z",
        updatedAt: "2026-12-09T10:00:05.000Z",
        status: "completed",
      },
    },
  ];
  const messages = [
    { id: "msg-1", text: "请帮我检查导出功能" },
    { id: "msg-2", text: "导出功能已就绪，支持 Markdown 与 JSON。" },
  ];
  return {
    thread,
    messages,
    visibleTurnItems,
    turnItems: [],
  } as any;
}

describe("threadExport", () => {
  it("sanitizes filenames while preserving CJK characters and extension", () => {
    expect(sanitizeExportFilename("修复导出 / 测试：中文标题?", "markdown", "thread-abc-123")).toBe(
      "修复导出-测试：中文标题.md",
    );
    expect(sanitizeExportFilename("   ", "json", "thread-abc-123")).toBe(
      "thread-thread-abc-1.json",
    );
  });

  it("computes accurate item stats", () => {
    const stats = computeThreadExportStats(makeProjection());
    expect(stats).toEqual({
      messageCount: 2,
      userMessageCount: 1,
      assistantMessageCount: 1,
      reasoningCount: 1,
      toolCallCount: 1,
      totalItems: 4,
    });
  });

  it("exports markdown with deduped message fallback and optional sections", () => {
    const projection = makeProjection();
    const withoutExtras = formatThreadExportMarkdown(projection, {
      includeReasoning: false,
      includeToolCalls: false,
      projectTitle: "T3 Code",
      environmentLabel: "VIRCS",
      exportedAt: "2026-12-09T10:10:00.000Z",
    });
    expect(withoutExtras).toContain("# 修复导出 / 测试：中文标题?");
    expect(withoutExtras).toContain("- **Project**: T3 Code");
    expect(withoutExtras).toContain("导出功能已就绪，支持 Markdown 与 JSON。");
    expect(withoutExtras).not.toContain("Need to verify markdown");
    expect(withoutExtras).not.toContain("pnpm test");

    const withAll = formatThreadExportMarkdown(projection, {
      includeReasoning: true,
      includeToolCalls: true,
      exportedAt: "2026-12-09T10:10:00.000Z",
    });
    expect(withAll).toContain("Need to verify markdown and JSON formatting.");
    expect(withAll).toContain("pnpm test");
    expect(withAll).toContain("All 3 tests passed");
  });

  it("exports structured JSON respecting reasoning and tool filters", () => {
    const projection = makeProjection();
    const raw = formatThreadExportJson(projection, {
      includeReasoning: false,
      includeToolCalls: true,
      projectTitle: "T3 Code",
      exportedAt: "2026-12-09T10:10:00.000Z",
    });
    const parsed = JSON.parse(raw);
    expect(parsed.schemaVersion).toBe(1);
    expect(parsed.thread.projectTitle).toBe("T3 Code");
    expect(parsed.items.map((item: any) => item.type)).toEqual([
      "user_message",
      "command_execution",
      "assistant_message",
    ]);
    expect(parsed.items[2].text).toBe("导出功能已就绪，支持 Markdown 与 JSON。");
  });
});
