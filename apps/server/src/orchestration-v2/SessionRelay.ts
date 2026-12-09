import {
  isListedThreadLineage,
  type OrchestrationV2AppThread,
  type OrchestrationV2ThreadProjection,
  type RunId,
  type SessionRelaySettings,
  type ThreadId,
} from "@t3tools/contracts";
import { derivePendingBackgroundWork } from "@t3tools/shared/orchestrationV2PendingBackgroundWork";
import * as DateTime from "effect/DateTime";

import type { ThreadLaunchWorkspaceStrategy } from "./ThreadLaunchService.ts";

export type SessionRelayRecords = Pick<
  OrchestrationV2ThreadProjection,
  | "thread"
  | "runs"
  | "messages"
  | "providerThreads"
  | "providerTurns"
  | "runtimeRequests"
  | "turnItems"
  | "contextTransfers"
>;

export type SessionRelayTriggerReason = "compaction" | "percent_threshold" | "token_threshold";

export interface SessionRelayTriggerMatch {
  readonly reason: SessionRelayTriggerReason;
  readonly runId: RunId;
  readonly usedTokens: number;
  readonly maxTokens: number | null;
  readonly usagePercent: number | null;
}

export type SessionRelayPhase = "watching" | "requested" | "relaying" | "done";

export interface SessionRelayThreadState {
  readonly phase: SessionRelayPhase;
  readonly triggerRunId: RunId | null;
  readonly triggerReason: SessionRelayTriggerReason | null;
  readonly handoverMessageId: string | null;
  readonly handoverRunId: RunId | null;
  readonly requestedAtMs: number | null;
  readonly successorThreadId: ThreadId | null;
}

export const INITIAL_SESSION_RELAY_STATE: SessionRelayThreadState = {
  phase: "watching",
  triggerRunId: null,
  triggerReason: null,
  handoverMessageId: null,
  handoverRunId: null,
  requestedAtMs: null,
  successorThreadId: null,
};

export const SESSION_RELAY_HANDOVER_MARKER = "[T3 Session Relay Handover]";

function isSessionRelayHandoverText(text: string): boolean {
  return text.includes(SESSION_RELAY_HANDOVER_MARKER);
}

/**
 * Pure evaluation of whether a completed thread run should initiate a Session Relay
 * auto-handoff. Returns null whenever the thread is ineligible, busy, already in
 * handover, or below the configured threshold.
 */
export function evaluateSessionRelayTrigger(
  records: SessionRelayRecords,
  settings: SessionRelaySettings,
  state: SessionRelayThreadState,
  nowMs: number,
): SessionRelayTriggerMatch | null {
  if (!settings.enabled) return null;
  if (state.phase !== "watching") return null;

  const {
    thread,
    runs,
    messages,
    providerThreads,
    providerTurns,
    runtimeRequests,
    turnItems,
    contextTransfers,
  } = records;

  if (thread.deletedAt !== null || thread.archivedAt !== null) return null;
  if (thread.settledAt !== null || thread.settledOverride === "settled") return null;
  if (thread.snoozedUntil != null && DateTime.toEpochMillis(thread.snoozedUntil) > nowMs) {
    return null;
  }
  if (!isListedThreadLineage(thread.lineage)) return null;

  // Never relay a thread that already received a handover prompt (survives server restarts).
  if (messages.some((message) => isSessionRelayHandoverText(message.text))) {
    return null;
  }

  const latestRun = runs
    .filter((run) => run.status !== "cancelled" || run.startedAt !== null)
    .reduce<(typeof runs)[number] | null>(
      (latest, run) => (latest === null || run.ordinal > latest.ordinal ? run : latest),
      null,
    );
  if (latestRun?.status !== "completed" || latestRun.completedAt === null) return null;

  if (
    runtimeRequests.some((request) => request.status === "pending") ||
    contextTransfers.some(
      (transfer) =>
        transfer.type === "merge_back" &&
        transfer.targetThreadId === thread.id &&
        transfer.status === "pending",
    ) ||
    derivePendingBackgroundWork({
      latestRun,
      runs,
      providerThreads,
      turnItems: turnItems.filter(
        (item) => item.type !== "subagent" || item.origin !== "app_owned",
      ),
      activeProviderThreadId: thread.activeProviderThreadId,
    }).length > 0
  ) {
    return null;
  }

  const usages = providerTurns
    .filter(
      (turn) =>
        (thread.activeProviderThreadId === null ||
          turn.providerThreadId === thread.activeProviderThreadId) &&
        turn.tokenUsage !== undefined,
    )
    .map((turn) => turn.tokenUsage!)
    .toSorted((left, right) => Date.parse(right.updatedAt) - Date.parse(left.updatedAt));

  const latestUsage = usages[0];
  const usedTokens = latestUsage?.usedTokens ?? 0;
  const maxTokens =
    latestUsage?.maxTokens !== undefined &&
    latestUsage.maxTokens !== null &&
    latestUsage.maxTokens > 0
      ? latestUsage.maxTokens
      : null;
  const usagePercent = maxTokens !== null ? Math.round((usedTokens / maxTokens) * 1000) / 10 : null;

  if (settings.relayAfterCompaction) {
    const compactedInLatestRun = turnItems.some(
      (item) =>
        item.type === "compaction" && item.runId === latestRun.id && item.status === "completed",
    );
    if (compactedInLatestRun) {
      return {
        reason: "compaction",
        runId: latestRun.id,
        usedTokens,
        maxTokens,
        usagePercent,
      };
    }
  }

  if (settings.thresholdTokens !== null && usedTokens >= settings.thresholdTokens) {
    return {
      reason: "token_threshold",
      runId: latestRun.id,
      usedTokens,
      maxTokens,
      usagePercent,
    };
  }

  if (usagePercent !== null && usagePercent >= settings.thresholdPercent) {
    return {
      reason: "percent_threshold",
      runId: latestRun.id,
      usedTokens,
      maxTokens,
      usagePercent,
    };
  }

  return null;
}

export function markRelayRequested(
  state: SessionRelayThreadState,
  input: {
    readonly triggerRunId: RunId;
    readonly triggerReason: SessionRelayTriggerReason;
    readonly handoverMessageId: string;
    readonly requestedAtMs: number;
  },
): SessionRelayThreadState {
  if (state.phase !== "watching") return state;
  return {
    phase: "requested",
    triggerRunId: input.triggerRunId,
    triggerReason: input.triggerReason,
    handoverMessageId: input.handoverMessageId,
    handoverRunId: null,
    requestedAtMs: input.requestedAtMs,
    successorThreadId: null,
  };
}

export function markRelaySpawning(
  state: SessionRelayThreadState,
  handoverRunId: RunId | null,
): SessionRelayThreadState {
  if (state.phase !== "requested") return state;
  return {
    ...state,
    phase: "relaying",
    handoverRunId,
  };
}

export function markRelayDone(
  state: SessionRelayThreadState,
  successorThreadId: ThreadId,
): SessionRelayThreadState {
  if (state.phase === "done") return state;
  return {
    ...state,
    phase: "done",
    successorThreadId,
  };
}

export function buildSessionRelayHandoverPrompt(input: {
  readonly handoffFileName: string;
  readonly reason: SessionRelayTriggerReason;
  readonly usedTokens: number;
  readonly usagePercent: number | null;
}): string {
  const triggerLine =
    input.reason === "compaction"
      ? "Context compaction just occurred in this thread."
      : input.usagePercent !== null
        ? `Context usage reached ${input.usagePercent}% (${input.usedTokens.toLocaleString("en-US")} tokens).`
        : `Context usage reached ${input.usedTokens.toLocaleString("en-US")} tokens.`;

  return [
    SESSION_RELAY_HANDOVER_MARKER,
    `${triggerLine} T3 Code will automatically continue this work in a fresh successor thread.`,
    `Before stopping, write a concise, self-contained handover document to \`${input.handoffFileName}\` in the workspace root covering:`,
    "1. Current goal and acceptance criteria",
    "2. Completed work and modified files",
    "3. Pending steps, open decisions, and exact commands to resume verification",
    "4. Any blockers, environment notes, or constraints to preserve",
    "",
    "Write only the handover file and briefly confirm when ready. Do not start new tasks.",
  ].join("\n");
}

export function buildSessionRelaySuccessorPrompt(input: {
  readonly sourceThreadTitle: string;
  readonly handoffFileName: string;
}): string {
  return [
    `This thread is an automatic Session Relay continuation of "${input.sourceThreadTitle}".`,
    `Read \`${input.handoffFileName}\` from the workspace root first, then continue the remaining work seamlessly from where the previous thread left off.`,
    `Remove \`${input.handoffFileName}\` once you have verified everything is complete or no longer needed.`,
  ].join("\n");
}

export function buildSessionRelaySuccessorTitle(sourceTitle: string): string {
  const trimmed = sourceTitle.trim();
  const match = /^(.*?)\s*\(Relay (\d+)\)$/.exec(trimmed);
  if (match && match[1] && match[2]) {
    const nextIndex = Number.parseInt(match[2], 10) + 1;
    return `${match[1].trim()} (Relay ${nextIndex})`;
  }
  return `${trimmed} (Relay 2)`;
}

export function resolveSessionRelayWorkspaceStrategy(
  thread: Pick<OrchestrationV2AppThread, "worktreePath" | "branch">,
): ThreadLaunchWorkspaceStrategy {
  if (thread.worktreePath !== null) {
    return {
      type: "existing_worktree",
      worktreePath: thread.worktreePath,
      ...(thread.branch !== null ? { branch: thread.branch } : {}),
    };
  }
  return {
    type: "root",
    ...(thread.branch !== null ? { branch: thread.branch } : {}),
  };
}
