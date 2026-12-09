import * as DateTime from "effect/DateTime";
import type {
  OrchestrationV2ProjectedTurnItem,
  OrchestrationV2ThreadProjection,
  OrchestrationV2TurnItem,
} from "@t3tools/contracts";

export type ThreadExportFormat = "markdown" | "json";

export interface ThreadExportOptions {
  readonly includeReasoning?: boolean;
  readonly includeToolCalls?: boolean;
  readonly includeTimestamps?: boolean;
  readonly projectTitle?: string | null;
  readonly environmentLabel?: string | null;
  readonly exportedAt?: string;
}

export interface ThreadExportStats {
  readonly messageCount: number;
  readonly userMessageCount: number;
  readonly assistantMessageCount: number;
  readonly reasoningCount: number;
  readonly toolCallCount: number;
  readonly totalItems: number;
}

const TOOL_ITEM_TYPES: ReadonlySet<string> = new Set([
  "command_execution",
  "file_change",
  "file_search",
  "web_search",
  "mcp_tool_call",
  "tool_call",
  "subagent",
  "checkpoint",
]);

function orderedExportItems(
  projection: Pick<OrchestrationV2ThreadProjection, "visibleTurnItems" | "turnItems">,
): ReadonlyArray<OrchestrationV2TurnItem> {
  if (projection.visibleTurnItems.length > 0) {
    return projection.visibleTurnItems.map((entry: OrchestrationV2ProjectedTurnItem) => entry.item);
  }
  return [...projection.turnItems].sort((a, b) => a.ordinal - b.ordinal);
}

function isToolItem(item: OrchestrationV2TurnItem): boolean {
  return TOOL_ITEM_TYPES.has(item.type);
}

function resolveMessageText(
  projection: Pick<OrchestrationV2ThreadProjection, "messages">,
  item: Extract<OrchestrationV2TurnItem, { type: "user_message" | "assistant_message" }>,
): string {
  if (item.text.length > 0) return item.text;
  const fallback = projection.messages.find((msg) => msg.id === item.messageId);
  return fallback?.text ?? item.text;
}

function formatTimestamp(iso: string | null | undefined): string {
  if (!iso) return "";
  const parsed = DateTime.make(iso);
  if (parsed._tag === "None") return iso;
  return DateTime.formatIso(parsed.value)
    .replace("T", " ")
    .replace(/\.\d{3}Z$/, " UTC");
}

function nowIsoUtc(): string {
  return DateTime.formatIso(DateTime.nowUnsafe());
}

function escapeFence(text: string): string {
  return text.includes("```") ? "````" : "```";
}

export function sanitizeExportFilename(
  title: string | null | undefined,
  format: ThreadExportFormat,
  threadId?: string,
): string {
  const ext = format === "json" ? "json" : "md";
  const cleaned = (title ?? "")
    .replace(/[\\/:*?"<>|\u0000-\u001f]/g, " ")
    .replace(/\s+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 80);
  const base =
    cleaned.length > 0
      ? cleaned
      : `thread-${(threadId ?? "export").replace(/[^a-zA-Z0-9_-]/g, "").slice(0, 12) || "export"}`;
  return `${base}.${ext}`;
}

export function computeThreadExportStats(
  projection: Pick<OrchestrationV2ThreadProjection, "visibleTurnItems" | "turnItems">,
): ThreadExportStats {
  const items = orderedExportItems(projection);
  let userMessageCount = 0;
  let assistantMessageCount = 0;
  let reasoningCount = 0;
  let toolCallCount = 0;

  for (const item of items) {
    if (item.type === "user_message") userMessageCount += 1;
    else if (item.type === "assistant_message") assistantMessageCount += 1;
    else if (item.type === "reasoning") reasoningCount += 1;
    else if (isToolItem(item)) toolCallCount += 1;
  }

  return {
    messageCount: userMessageCount + assistantMessageCount,
    userMessageCount,
    assistantMessageCount,
    reasoningCount,
    toolCallCount,
    totalItems: items.length,
  };
}

function formatToolItemMarkdown(item: OrchestrationV2TurnItem): string | null {
  switch (item.type) {
    case "command_execution": {
      const fence = escapeFence(item.output ?? "");
      const statusSuffix =
        item.exitCode !== undefined ? ` (exit ${item.exitCode})` : ` (${item.status})`;
      const lines = [
        `<details>`,
        `<summary>Command: <code>${item.input.replace(/</g, "&lt;").replace(/>/g, "&gt;").slice(0, 140)}</code>${statusSuffix}</summary>`,
        "",
        `${fence}sh`,
        item.input,
        fence,
      ];
      if (item.output && item.output.trim().length > 0) {
        const outFence = escapeFence(item.output);
        lines.push("", `${outFence}text`, item.output.trimEnd(), outFence);
      }
      lines.push("", "</details>");
      return lines.join("\n");
    }
    case "file_change": {
      const stats =
        item.additions !== undefined || item.deletions !== undefined
          ? ` (+${item.additions ?? 0} / -${item.deletions ?? 0})`
          : "";
      const lines = [`- **File change**: \`${item.fileName}\`${stats}`];
      if (item.diffStr && item.diffStr.trim().length > 0) {
        const fence = escapeFence(item.diffStr);
        lines.push(
          "",
          "<details>",
          `<summary>Diff for ${item.fileName}</summary>`,
          "",
          `${fence}diff`,
          item.diffStr.trimEnd(),
          fence,
          "",
          "</details>",
        );
      }
      return lines.join("\n");
    }
    case "file_search": {
      const pattern = item.pattern ? ` \`${item.pattern}\`` : "";
      const count = item.results?.length ?? 0;
      return `- **File search**:${pattern} (${count} matches)`;
    }
    case "web_search": {
      const queries = item.patterns?.join(", ") ?? "";
      return `- **Web search**: ${queries || "(query)"}`;
    }
    case "checkpoint": {
      const count = item.filesTotal?.count ?? item.files.length;
      return `- **Checkpoint**: ${count} file(s) captured`;
    }
    default: {
      const title =
        "title" in item && typeof item.title === "string" && item.title.trim().length > 0
          ? item.title
          : item.type;
      const detail =
        "detail" in item && typeof item.detail === "string" && item.detail.trim().length > 0
          ? `: ${item.detail.slice(0, 300)}`
          : "";
      return `- **Tool (${title})**${detail}`;
    }
  }
}

export function formatThreadExportMarkdown(
  projection: Pick<
    OrchestrationV2ThreadProjection,
    "thread" | "messages" | "visibleTurnItems" | "turnItems"
  >,
  options: ThreadExportOptions = {},
): string {
  const includeReasoning = options.includeReasoning ?? false;
  const includeToolCalls = options.includeToolCalls ?? true;
  const includeTimestamps = options.includeTimestamps ?? true;
  const exportedAt = options.exportedAt ?? nowIsoUtc();

  const { thread } = projection;
  const lines: string[] = [];

  lines.push(`# ${thread.title || "Untitled Thread"}`, "");
  lines.push(`- **Thread ID**: \`${thread.id}\``);
  if (options.projectTitle) lines.push(`- **Project**: ${options.projectTitle}`);
  if (options.environmentLabel) lines.push(`- **Machine**: ${options.environmentLabel}`);
  if (thread.branch) lines.push(`- **Branch**: \`${thread.branch}\``);
  if (thread.modelSelection?.model) {
    lines.push(
      `- **Model**: \`${thread.modelSelection.instanceId}/${thread.modelSelection.model}\``,
    );
  }
  lines.push(`- **Exported**: ${formatTimestamp(exportedAt)}`, "", "---", "");

  const items = orderedExportItems(projection);
  for (const item of items) {
    const itemTimestamp =
      "createdAt" in item && item.createdAt !== undefined && item.createdAt !== null
        ? String(item.createdAt)
        : "updatedAt" in item && item.updatedAt !== undefined && item.updatedAt !== null
          ? String(item.updatedAt)
          : undefined;
    const ts = includeTimestamps && itemTimestamp ? ` (${formatTimestamp(itemTimestamp)})` : "";

    if (item.type === "user_message") {
      const body = resolveMessageText(projection, item).trim();
      lines.push(`## User${ts}`, "");
      if (body.length > 0) lines.push(body, "");
      if (item.attachments.length > 0) {
        lines.push(
          `**Attachments**: ${item.attachments.map((att) => `\`${att.name}\``).join(", ")}`,
          "",
        );
      }
      continue;
    }

    if (item.type === "assistant_message") {
      const body = resolveMessageText(projection, item).trim();
      if (body.length === 0 && (!item.attachments || item.attachments.length === 0)) continue;
      lines.push(`## Assistant${ts}`, "");
      if (body.length > 0) lines.push(body, "");
      if (item.attachments && item.attachments.length > 0) {
        lines.push(
          `**Attachments**: ${item.attachments.map((att) => `\`${att.name}\``).join(", ")}`,
          "",
        );
      }
      continue;
    }

    if (item.type === "reasoning") {
      if (!includeReasoning || item.text.trim().length === 0) continue;
      lines.push(
        "<details>",
        `<summary>Reasoning${ts}</summary>`,
        "",
        item.text.trim(),
        "",
        "</details>",
        "",
      );
      continue;
    }

    if (item.type === "proposed_plan") {
      lines.push(`### Proposed Plan${ts}`, "", item.markdown.trim(), "");
      continue;
    }

    if (item.type === "todo_list") {
      if (item.steps.length === 0) continue;
      lines.push(`### Tasks${ts}`, "");
      for (const step of item.steps) {
        const mark = step.status === "completed" ? "x" : " ";
        lines.push(`- [${mark}] ${step.text}`);
      }
      lines.push("");
      continue;
    }

    if (item.type === "compaction") {
      const tokenNote =
        item.beforeTokenCount !== undefined && item.afterTokenCount !== undefined
          ? ` (${item.beforeTokenCount} -> ${item.afterTokenCount} tokens)`
          : "";
      lines.push(`> Context compacted${tokenNote}${item.summary ? `: ${item.summary}` : ""}`, "");
      continue;
    }

    if (item.type === "handoff") {
      lines.push(
        `> Context handoff (${item.strategy})${item.summary ? `: ${item.summary}` : ""}`,
        "",
      );
      continue;
    }

    if (item.type === "error") {
      lines.push(`> Error: ${item.failure.message}`, "");
      continue;
    }

    if (isToolItem(item)) {
      if (!includeToolCalls) continue;
      const rendered = formatToolItemMarkdown(item);
      if (rendered) lines.push(rendered, "");
    }
  }

  return `${lines.join("\n").trimEnd()}\n`;
}

export function formatThreadExportJson(
  projection: Pick<
    OrchestrationV2ThreadProjection,
    "thread" | "messages" | "visibleTurnItems" | "turnItems"
  >,
  options: ThreadExportOptions = {},
): string {
  const includeReasoning = options.includeReasoning ?? false;
  const includeToolCalls = options.includeToolCalls ?? true;
  const exportedAt = options.exportedAt ?? nowIsoUtc();

  const allItems = orderedExportItems(projection);
  const filteredItems = allItems
    .filter((item) => {
      if (item.type === "reasoning" && !includeReasoning) return false;
      if (isToolItem(item) && !includeToolCalls) return false;
      return true;
    })
    .map((item) => {
      if (item.type === "user_message" || item.type === "assistant_message") {
        return {
          ...item,
          text: resolveMessageText(projection, item),
        };
      }
      return item;
    });

  const payload = {
    schemaVersion: 1,
    exportedAt,
    thread: {
      id: projection.thread.id,
      title: projection.thread.title,
      projectId: projection.thread.projectId,
      projectTitle: options.projectTitle ?? null,
      environmentLabel: options.environmentLabel ?? null,
      branch: projection.thread.branch ?? null,
      worktreePath: projection.thread.worktreePath ?? null,
      modelSelection: projection.thread.modelSelection ?? null,
      runtimeMode: projection.thread.runtimeMode,
      interactionMode: projection.thread.interactionMode,
      createdAt: projection.thread.createdAt,
      updatedAt: projection.thread.updatedAt,
    },
    options: {
      includeReasoning,
      includeToolCalls,
    },
    stats: computeThreadExportStats(projection),
    items: filteredItems,
  };

  return `${JSON.stringify(payload, null, 2)}\n`;
}
