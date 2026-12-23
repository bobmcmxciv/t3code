import { EnvironmentId, ProjectId, ScheduledTaskId, ThreadId } from "@t3tools/contracts";
import type { ScheduledTask } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import type { EnvironmentThreadShell } from "./models.ts";
import {
  buildScheduledTasksByScopedThreadMap,
  classifyLongRunningThread,
  DEFAULT_LONG_RUNNING_SPAN_MS,
  LONG_TASK_EXCLUDE_TAG,
  LONG_TASK_INCLUDE_TAG,
  planLongTaskTagMutations,
} from "./threadLongRunning.ts";

function makeShellThread(overrides: {
  id?: string;
  environmentId?: string;
  createdAt: string;
  updatedAt?: string;
  latestUserMessageAt?: string | null;
  latestRunCompletedAt?: string | null;
  tags?: readonly string[];
}): EnvironmentThreadShell {
  const id = ThreadId.make(overrides.id ?? "thread-1");
  const environmentId = EnvironmentId.make(overrides.environmentId ?? "env-1");
  const updatedAt = overrides.updatedAt ?? overrides.createdAt;
  return {
    id,
    environmentId,
    projectId: ProjectId.make("proj-1"),
    title: `Thread ${id}`,
    createdAt: overrides.createdAt,
    updatedAt,
    archivedAt: null,
    settledAt: null,
    unsettledAt: null,
    settledOverride: null,
    pinnedAt: null,
    snoozedUntil: null,
    snoozedAt: null,
    latestUserMessageAt: overrides.latestUserMessageAt ?? null,
    latestRun: overrides.latestRunCompletedAt
      ? {
          id: "run-1",
          status: "completed",
          requestedAt: overrides.createdAt,
          startedAt: overrides.createdAt,
          completedAt: overrides.latestRunCompletedAt,
        }
      : null,
    source: {
      tags: overrides.tags ? [...overrides.tags] : undefined,
    },
    lineage: {
      parentThreadId: null,
      relationshipToParent: null,
      rootThreadId: id,
    },
  } as unknown as EnvironmentThreadShell;
}

function makeScheduledTask(overrides: {
  id?: string;
  threadId: string | null;
  enabled: boolean;
  schedule: ScheduledTask["schedule"];
}): ScheduledTask {
  return {
    id: ScheduledTaskId.make(overrides.id ?? "scheduled-task:1"),
    title: "Periodic check",
    prompt: "Check status",
    enabled: overrides.enabled,
    schedule: overrides.schedule,
    projectId: ProjectId.make("proj-1"),
    threadId: overrides.threadId ? ThreadId.make(overrides.threadId) : null,
    runtimeMode: "full-access",
    interactionMode: "default",
    createdBy: "user",
    creationSource: "web",
    createdAt: "2026-12-10T00:00:00.000Z",
    updatedAt: "2026-12-12T00:00:00.000Z",
    nextRunAt: "2026-12-13T00:00:00.000Z",
    lastRunAt: "2026-12-12T18:00:00.000Z",
    lastRunStatus: "succeeded",
    lastRunError: null,
    runCount: 7,
  } as unknown as ScheduledTask;
}

describe("threadLongRunning", () => {
  it("classifies unsettled threads whose active span or unsettled residency reaches 24h, while keeping settled non-scheduled threads out", () => {
    expect(DEFAULT_LONG_RUNNING_SPAN_MS).toBe(24 * 60 * 60 * 1000);

    // 2-minute one-shot chat from 4 days ago (updatedAt bumped by metadata edit later) without nowMs or once settled: NOT a multi-day task
    const shortOldChat = makeShellThread({
      id: "short-old",
      createdAt: "2026-12-08T08:00:00.000Z",
      latestUserMessageAt: "2026-12-08T08:02:00.000Z",
      latestRunCompletedAt: "2026-12-08T08:03:00.000Z",
      updatedAt: "2026-12-12T12:00:00.000Z",
    });
    expect(classifyLongRunningThread(shortOldChat)).toEqual({
      isLongOrScheduled: false,
      reason: null,
      autoReason: null,
      manuallyIncluded: false,
      manuallyExcluded: false,
      boundScheduledTasks: [],
    });
    expect(
      classifyLongRunningThread(shortOldChat, {
        nowMs: Date.parse("2026-12-14T12:00:00.000Z"),
        isSettled: true,
      }).isLongOrScheduled,
    ).toBe(false);

    // Unsettled thread sitting open in the active list for 46h after a 9.7h work burst classifies as multi-day
    const unsettledSittingOpen = makeShellThread({
      id: "shmetro-open",
      createdAt: "2026-12-12T14:04:00.000Z",
      latestUserMessageAt: "2026-12-12T22:11:00.000Z",
      latestRunCompletedAt: "2026-12-12T23:50:00.000Z",
    });
    expect(
      classifyLongRunningThread(unsettledSittingOpen, {
        nowMs: Date.parse("2026-12-14T12:30:00.000Z"),
        isSettled: false,
      }),
    ).toMatchObject({
      isLongOrScheduled: true,
      reason: "multi-day",
      autoReason: "multi-day",
    });

    // Ongoing multi-day session spanning 40h of actual runs (>= 24h)
    const multiDaySession = makeShellThread({
      id: "multi-day",
      createdAt: "2026-12-12T20:11:00.000Z",
      latestUserMessageAt: "2026-12-14T12:22:00.000Z",
      latestRunCompletedAt: "2026-12-14T12:30:00.000Z",
    });
    expect(classifyLongRunningThread(multiDaySession)).toMatchObject({
      isLongOrScheduled: true,
      reason: "multi-day",
      autoReason: "multi-day",
      manuallyIncluded: false,
      manuallyExcluded: false,
    });
  });

  it("keeps scheduled tasks and manually tagged long tasks classified even when settled", () => {
    const settledScheduled = makeShellThread({
      id: "settled-cron",
      environmentId: "vircs",
      createdAt: "2026-12-10T00:00:00.000Z",
      latestRunCompletedAt: "2026-12-14T08:00:00.000Z",
    });
    const map = buildScheduledTasksByScopedThreadMap([
      {
        environmentId: EnvironmentId.make("vircs"),
        tasks: [
          makeScheduledTask({
            id: "scheduled-task:cron",
            threadId: "settled-cron",
            enabled: true,
            schedule: { type: "interval", everyMs: 21_600_000 },
          }),
        ],
      },
    ]);
    expect(
      classifyLongRunningThread(settledScheduled, {
        scheduledTasksByScopedThread: map,
        isSettled: true,
      }),
    ).toMatchObject({
      isLongOrScheduled: true,
      reason: "scheduled",
      autoReason: "scheduled",
    });

    const settledManual = makeShellThread({
      id: "settled-manual",
      createdAt: "2026-12-14T01:00:00.000Z",
      tags: [LONG_TASK_INCLUDE_TAG],
    });
    expect(classifyLongRunningThread(settledManual, { isSettled: true })).toMatchObject({
      isLongOrScheduled: true,
      reason: "manual",
      manuallyIncluded: true,
    });
  });

  it("classifies threads bound to recurring or enabled scheduled tasks even on day 1, while ignoring disabled one-shot tasks", () => {
    const freshScheduledThread = makeShellThread({
      id: "nas-cron",
      environmentId: "vircs",
      createdAt: "2026-12-12T10:00:00.000Z",
      latestRunCompletedAt: "2026-12-12T16:00:00.000Z",
    });
    const otherThread = makeShellThread({
      id: "once-done",
      environmentId: "vircs",
      createdAt: "2026-12-12T10:00:00.000Z",
      latestRunCompletedAt: "2026-12-12T10:05:00.000Z",
    });

    const intervalTask = makeScheduledTask({
      id: "scheduled-task:nas",
      threadId: "nas-cron",
      enabled: true,
      schedule: { type: "interval", everyMs: 21_600_000 },
    });
    const disabledOnceTask = makeScheduledTask({
      id: "scheduled-task:once",
      threadId: "once-done",
      enabled: false,
      schedule: { type: "once", runAt: "2026-12-12T10:05:00.000Z" },
    });

    const map = buildScheduledTasksByScopedThreadMap([
      {
        environmentId: EnvironmentId.make("vircs"),
        tasks: [intervalTask, disabledOnceTask],
      },
    ]);

    const resScheduled = classifyLongRunningThread(freshScheduledThread, {
      scheduledTasksByScopedThread: map,
    });
    expect(resScheduled.isLongOrScheduled).toBe(true);
    expect(resScheduled.reason).toBe("scheduled");
    expect(resScheduled.boundScheduledTasks).toHaveLength(1);

    const resDisabledOnce = classifyLongRunningThread(otherThread, {
      scheduledTasksByScopedThread: map,
    });
    expect(resDisabledOnce.isLongOrScheduled).toBe(false);
    expect(resDisabledOnce.reason).toBeNull();
  });

  it("honors manual include and manual dismiss tags over automatic heuristics and plans minimal tag mutations", () => {
    const brandNewManual = makeShellThread({
      id: "goal-overnight",
      createdAt: "2026-12-12T20:00:00.000Z",
      tags: [LONG_TASK_INCLUDE_TAG],
    });
    expect(classifyLongRunningThread(brandNewManual)).toMatchObject({
      isLongOrScheduled: true,
      reason: "manual",
      autoReason: null,
      manuallyIncluded: true,
      manuallyExcluded: false,
    });

    const dismissedMultiDay = makeShellThread({
      id: "dismissed-multi",
      createdAt: "2026-12-08T00:00:00.000Z",
      latestRunCompletedAt: "2026-12-12T00:00:00.000Z",
      tags: [LONG_TASK_EXCLUDE_TAG],
    });
    expect(classifyLongRunningThread(dismissedMultiDay)).toMatchObject({
      isLongOrScheduled: false,
      reason: null,
      autoReason: "multi-day",
      manuallyIncluded: false,
      manuallyExcluded: true,
    });

    // Removing an auto-classified thread adds the dismiss tag and strips include if present
    expect(
      planLongTaskTagMutations({
        currentTags: [LONG_TASK_INCLUDE_TAG, "custom"],
        targetIncluded: false,
        autoClassified: true,
      }),
    ).toEqual([
      { tag: LONG_TASK_INCLUDE_TAG, tagged: false },
      { tag: LONG_TASK_EXCLUDE_TAG, tagged: true },
    ]);

    // Removing a manually-included short thread simply removes LONG_TASK_INCLUDE_TAG without adding dismiss noise
    expect(
      planLongTaskTagMutations({
        currentTags: [LONG_TASK_INCLUDE_TAG],
        targetIncluded: false,
        autoClassified: false,
      }),
    ).toEqual([{ tag: LONG_TASK_INCLUDE_TAG, tagged: false }]);

    // Re-including a dismissed thread clears dismiss and sets include
    expect(
      planLongTaskTagMutations({
        currentTags: [LONG_TASK_EXCLUDE_TAG],
        targetIncluded: true,
        autoClassified: true,
      }),
    ).toEqual([
      { tag: LONG_TASK_EXCLUDE_TAG, tagged: false },
      { tag: LONG_TASK_INCLUDE_TAG, tagged: true },
    ]);
  });
});
