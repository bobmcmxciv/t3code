import {
  DEFAULT_SESSION_RELAY_SETTINGS,
  MessageId,
  ProjectId,
  ProviderInstanceId,
  ProviderThreadId,
  ProviderTurnId,
  RunId,
  ThreadId,
  TurnItemId,
  type SessionRelaySettings,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import { describe, expect, it } from "vite-plus/test";

import {
  buildSessionRelayHandoverPrompt,
  buildSessionRelaySuccessorPrompt,
  buildSessionRelaySuccessorTitle,
  evaluateSessionRelayTrigger,
  INITIAL_SESSION_RELAY_STATE,
  markRelayDone,
  markRelayRequested,
  markRelaySpawning,
  resolveSessionRelayWorkspaceStrategy,
  SESSION_RELAY_HANDOVER_MARKER,
  type SessionRelayRecords,
} from "./SessionRelay.ts";

const NOW = DateTime.makeUnsafe("2026-12-09T12:00:00Z");
const NOW_MS = DateTime.toEpochMillis(NOW);

function makeRecords(overrides?: {
  readonly usedTokens?: number;
  readonly maxTokens?: number | null;
  readonly compacted?: boolean;
  readonly hasHandoverMessage?: boolean;
  readonly archived?: boolean;
  readonly runStatus?: "completed" | "running";
  readonly worktreePath?: string | null;
  readonly branch?: string | null;
}): SessionRelayRecords {
  const threadId = ThreadId.make("thread-1");
  const runId = RunId.make("run-1");
  const providerThreadId = ProviderThreadId.make("pt-1");
  const userMessageId = MessageId.make("msg-1");
  const instanceId = ProviderInstanceId.make("claudeAgent");

  return {
    thread: {
      id: threadId,
      projectId: ProjectId.make("project-1"),
      title: "Refactor checkout flow",
      providerInstanceId: instanceId,
      modelSelection: { instanceId, model: "claude-sonnet-4-6" },
      runtimeMode: "full-access",
      interactionMode: "default",
      branch: (overrides?.branch ?? "feat/checkout") as SessionRelayRecords["thread"]["branch"],
      worktreePath: (overrides?.worktreePath ??
        null) as SessionRelayRecords["thread"]["worktreePath"],
      activeProviderThreadId: providerThreadId,
      lineage: { kind: "root" },
      forkedFrom: null,
      createdAt: NOW,
      updatedAt: NOW,
      archivedAt: overrides?.archived ? NOW : null,
      settledOverride: null,
      settledAt: null,
      deletedAt: null,
      createdBy: "user",
      creationSource: "web",
    } as unknown as SessionRelayRecords["thread"],
    runs: [
      {
        id: runId,
        threadId,
        ordinal: 1,
        status: overrides?.runStatus ?? "completed",
        userMessageId,
        providerThreadId,
        providerInstanceId: instanceId,
        startedAt: NOW,
        completedAt: (overrides?.runStatus ?? "completed") === "completed" ? NOW : null,
      },
    ] as unknown as SessionRelayRecords["runs"],
    messages: [
      {
        id: userMessageId,
        threadId,
        runId,
        role: "user",
        text: overrides?.hasHandoverMessage
          ? `${SESSION_RELAY_HANDOVER_MARKER}\nWrite handover`
          : "Implement the checkout refactor",
      },
    ] as unknown as SessionRelayRecords["messages"],
    providerThreads: [
      {
        id: providerThreadId,
        driver: "claudeAgent",
        providerInstanceId: instanceId,
      },
    ] as unknown as SessionRelayRecords["providerThreads"],
    providerTurns: [
      {
        id: ProviderTurnId.make("turn-1"),
        providerThreadId,
        tokenUsage: {
          usedTokens: overrides?.usedTokens ?? 100_000,
          maxTokens: overrides?.maxTokens === undefined ? 200_000 : overrides.maxTokens,
          updatedAt: "2026-12-09T11:59:00Z",
        },
      },
    ] as unknown as SessionRelayRecords["providerTurns"],
    runtimeRequests: [],
    turnItems: overrides?.compacted
      ? ([
          {
            id: TurnItemId.make("item-compact-1"),
            threadId,
            runId,
            type: "compaction",
            status: "completed",
          },
        ] as unknown as SessionRelayRecords["turnItems"])
      : [],
    contextTransfers: [],
  };
}

const ENABLED_SETTINGS: SessionRelaySettings = {
  ...DEFAULT_SESSION_RELAY_SETTINGS,
  enabled: true,
};

describe("SessionRelay", () => {
  it("stays idle when disabled or below context threshold", () => {
    const records = makeRecords({ usedTokens: 175_000, maxTokens: 200_000 });
    expect(
      evaluateSessionRelayTrigger(
        records,
        DEFAULT_SESSION_RELAY_SETTINGS,
        INITIAL_SESSION_RELAY_STATE,
        NOW_MS,
      ),
    ).toBeNull();

    const belowThreshold = makeRecords({ usedTokens: 120_000, maxTokens: 200_000 });
    expect(
      evaluateSessionRelayTrigger(
        belowThreshold,
        ENABLED_SETTINGS,
        INITIAL_SESSION_RELAY_STATE,
        NOW_MS,
      ),
    ).toBeNull();
  });

  it("triggers on percent threshold, token threshold, and post-compaction", () => {
    const percentHit = evaluateSessionRelayTrigger(
      makeRecords({ usedTokens: 170_000, maxTokens: 200_000 }),
      ENABLED_SETTINGS,
      INITIAL_SESSION_RELAY_STATE,
      NOW_MS,
    );
    expect(percentHit?.reason).toBe("percent_threshold");
    expect(percentHit?.usagePercent).toBe(85);

    const tokenHit = evaluateSessionRelayTrigger(
      makeRecords({ usedTokens: 150_000, maxTokens: null }),
      { ...ENABLED_SETTINGS, thresholdTokens: 140_000 },
      INITIAL_SESSION_RELAY_STATE,
      NOW_MS,
    );
    expect(tokenHit?.reason).toBe("token_threshold");

    const compactionHit = evaluateSessionRelayTrigger(
      makeRecords({ usedTokens: 40_000, maxTokens: 200_000, compacted: true }),
      ENABLED_SETTINGS,
      INITIAL_SESSION_RELAY_STATE,
      NOW_MS,
    );
    expect(compactionHit?.reason).toBe("compaction");
  });

  it("enforces single-successor idempotency across state transitions and restart marker", () => {
    const runId = RunId.make("run-1");
    const requested = markRelayRequested(INITIAL_SESSION_RELAY_STATE, {
      triggerRunId: runId,
      triggerReason: "percent_threshold",
      handoverMessageId: "relay-handover:thread-1:run-1",
      requestedAtMs: NOW_MS,
    });
    expect(requested.phase).toBe("requested");
    expect(
      evaluateSessionRelayTrigger(
        makeRecords({ usedTokens: 190_000, maxTokens: 200_000 }),
        ENABLED_SETTINGS,
        requested,
        NOW_MS,
      ),
    ).toBeNull();

    const relaying = markRelaySpawning(requested, RunId.make("run-2"));
    expect(relaying.phase).toBe("relaying");

    const done = markRelayDone(relaying, ThreadId.make("thread-2"));
    expect(done.phase).toBe("done");
    expect(done.successorThreadId).toBe(ThreadId.make("thread-2"));
    // Calling markRelayDone again cannot overwrite the successor thread.
    expect(markRelayDone(done, ThreadId.make("thread-3")).successorThreadId).toBe(
      ThreadId.make("thread-2"),
    );

    // Even with a fresh in-memory state (after server restart), handover marker prevents re-triggering.
    expect(
      evaluateSessionRelayTrigger(
        makeRecords({ usedTokens: 190_000, maxTokens: 200_000, hasHandoverMessage: true }),
        ENABLED_SETTINGS,
        INITIAL_SESSION_RELAY_STATE,
        NOW_MS,
      ),
    ).toBeNull();
  });

  it("formats relay titles, prompts, and preserves existing worktree strategy", () => {
    expect(buildSessionRelaySuccessorTitle("Refactor checkout")).toBe(
      "Refactor checkout (Relay 2)",
    );
    expect(buildSessionRelaySuccessorTitle("Refactor checkout (Relay 2)")).toBe(
      "Refactor checkout (Relay 3)",
    );

    const handoverPrompt = buildSessionRelayHandoverPrompt({
      handoffFileName: ".t3-handoff.md",
      reason: "percent_threshold",
      usedTokens: 172_000,
      usagePercent: 86,
    });
    expect(handoverPrompt).toContain(SESSION_RELAY_HANDOVER_MARKER);
    expect(handoverPrompt).toContain(".t3-handoff.md");
    expect(handoverPrompt).toContain("86%");

    const successorPrompt = buildSessionRelaySuccessorPrompt({
      sourceThreadTitle: "Refactor checkout",
      handoffFileName: ".t3-handoff.md",
    });
    expect(successorPrompt).toContain("Refactor checkout");
    expect(successorPrompt).toContain(".t3-handoff.md");

    expect(
      resolveSessionRelayWorkspaceStrategy({
        worktreePath: "/tmp/wt-1",
        branch: "feat/checkout",
      }),
    ).toEqual({
      type: "existing_worktree",
      worktreePath: "/tmp/wt-1",
      branch: "feat/checkout",
    });

    expect(
      resolveSessionRelayWorkspaceStrategy({
        worktreePath: null,
        branch: "main",
      }),
    ).toEqual({
      type: "root",
      branch: "main",
    });
  });
});
