import {
  type EnvironmentId,
  type ScheduledTask,
  ThreadTag,
} from "@t3tools/contracts";

import { scopeThreadRef, scopedThreadKey } from "../environment/index.ts";
import type { EnvironmentThreadShell } from "./models.ts";
import {
  resolveThreadActivityTimestamp,
  toSortableTimestamp,
  type ThreadSortInput,
} from "./threadSort.ts";

export const LONG_TASK_INCLUDE_TAG = ThreadTag.make("t3:long-task");
export const LONG_TASK_EXCLUDE_TAG = ThreadTag.make("t3:long-task:dismissed");

/** Unsettled residency or active conversation span (24 hours) above which a thread auto-classifies as long-running. */
export const DEFAULT_LONG_RUNNING_SPAN_MS = 24 * 60 * 60 * 1000;

export type LongRunningClassificationReason = "manual" | "scheduled" | "multi-day";

export interface LongRunningThreadClassification {
  readonly isLongOrScheduled: boolean;
  readonly reason: LongRunningClassificationReason | null;
  readonly autoReason: "scheduled" | "multi-day" | null;
  readonly manuallyIncluded: boolean;
  readonly manuallyExcluded: boolean;
  readonly boundScheduledTasks: ReadonlyArray<ScheduledTask>;
}

export type ThreadLongRunningSubject = ThreadSortInput &
  Pick<
    EnvironmentThreadShell,
    "id" | "environmentId" | "createdAt" | "updatedAt" | "latestUserMessageAt" | "latestRun"
  > & {
    readonly settledOverride?: "active" | "settled" | null | undefined;
    readonly creationSource?: string | null | undefined;
    readonly source?: { readonly tags?: ReadonlyArray<string> | undefined } | undefined;
    readonly tags?: ReadonlyArray<string> | undefined;
  };

export function isLongOrRecurringScheduledTask(
  task: Pick<ScheduledTask, "enabled" | "schedule">,
): boolean {
  return task.enabled || task.schedule.type !== "once";
}

export function buildScheduledTasksByScopedThreadMap(
  entries: ReadonlyArray<{
    readonly environmentId: EnvironmentId;
    readonly tasks: ReadonlyArray<ScheduledTask>;
  }>,
): ReadonlyMap<string, ReadonlyArray<ScheduledTask>> {
  const map = new Map<string, ScheduledTask[]>();
  for (const entry of entries) {
    for (const task of entry.tasks) {
      if (task.threadId === null || !isLongOrRecurringScheduledTask(task)) continue;
      const key = scopedThreadKey(scopeThreadRef(entry.environmentId, task.threadId));
      const list = map.get(key);
      if (list !== undefined) {
        list.push(task);
      } else {
        map.set(key, [task]);
      }
    }
  }
  return map;
}

export function readThreadTags(
  thread: Pick<ThreadLongRunningSubject, "source" | "tags">,
): ReadonlyArray<string> {
  return thread.source?.tags ?? thread.tags ?? [];
}

export function classifyLongRunningThread(
  thread: ThreadLongRunningSubject,
  options?: {
    readonly scheduledTasksByScopedThread?:
      | ReadonlyMap<string, ReadonlyArray<ScheduledTask>>
      | undefined;
    readonly minSpanMs?: number | undefined;
    readonly nowMs?: number | undefined;
    readonly isSettled?: boolean | undefined;
  },
): LongRunningThreadClassification {
  const tags = readThreadTags(thread);
  const key = scopedThreadKey(scopeThreadRef(thread.environmentId, thread.id));
  const boundScheduledTasks =
    options?.scheduledTasksByScopedThread?.get(key)?.filter(isLongOrRecurringScheduledTask) ?? [];
  const isScheduled = boundScheduledTasks.length > 0 || thread.creationSource === "scheduled";

  const minSpanMs = options?.minSpanMs ?? DEFAULT_LONG_RUNNING_SPAN_MS;
  const settled = options?.isSettled ?? thread.settledOverride === "settled";
  const createdAtMs = toSortableTimestamp(thread.createdAt);
  const activityIso = resolveThreadActivityTimestamp(thread);
  const activityMs = activityIso === null ? null : toSortableTimestamp(activityIso);
  const hasConversationActivity = thread.latestUserMessageAt !== null || thread.latestRun !== null;
  const nowMs = options?.nowMs;
  const hasMultiDaySpan =
    !settled &&
    createdAtMs !== null &&
    activityMs !== null &&
    activityMs - createdAtMs >= minSpanMs;
  const hasMultiDayUnsettledResidency =
    !settled &&
    createdAtMs !== null &&
    hasConversationActivity &&
    nowMs !== undefined &&
    Number.isFinite(nowMs) &&
    nowMs - createdAtMs >= minSpanMs;
  const isMultiDay = hasMultiDaySpan || hasMultiDayUnsettledResidency;

  const autoReason: "scheduled" | "multi-day" | null = isScheduled
    ? "scheduled"
    : isMultiDay
      ? "multi-day"
      : null;

  if (tags.includes(LONG_TASK_EXCLUDE_TAG)) {
    return {
      isLongOrScheduled: false,
      reason: null,
      autoReason,
      manuallyIncluded: false,
      manuallyExcluded: true,
      boundScheduledTasks,
    };
  }

  if (tags.includes(LONG_TASK_INCLUDE_TAG)) {
    return {
      isLongOrScheduled: true,
      reason: "manual",
      autoReason,
      manuallyIncluded: true,
      manuallyExcluded: false,
      boundScheduledTasks,
    };
  }

  if (autoReason !== null) {
    return {
      isLongOrScheduled: true,
      reason: autoReason,
      autoReason,
      manuallyIncluded: false,
      manuallyExcluded: false,
      boundScheduledTasks,
    };
  }

  return {
    isLongOrScheduled: false,
    reason: null,
    autoReason: null,
    manuallyIncluded: false,
    manuallyExcluded: false,
    boundScheduledTasks,
  };
}

export interface ThreadTagMutationPlanItem {
  readonly tag: ThreadTag;
  readonly tagged: boolean;
}

export function planLongTaskTagMutations(input: {
  readonly currentTags: ReadonlyArray<string>;
  readonly targetIncluded: boolean;
  readonly autoClassified: boolean;
}): ReadonlyArray<ThreadTagMutationPlanItem> {
  const mutations: ThreadTagMutationPlanItem[] = [];
  const hasInclude = input.currentTags.includes(LONG_TASK_INCLUDE_TAG);
  const hasExclude = input.currentTags.includes(LONG_TASK_EXCLUDE_TAG);

  if (input.targetIncluded) {
    if (hasExclude) {
      mutations.push({ tag: LONG_TASK_EXCLUDE_TAG, tagged: false });
    }
    if (!hasInclude) {
      mutations.push({ tag: LONG_TASK_INCLUDE_TAG, tagged: true });
    }
    return mutations;
  }

  if (hasInclude) {
    mutations.push({ tag: LONG_TASK_INCLUDE_TAG, tagged: false });
  }
  if (input.autoClassified) {
    if (!hasExclude) {
      mutations.push({ tag: LONG_TASK_EXCLUDE_TAG, tagged: true });
    }
  } else if (hasExclude) {
    mutations.push({ tag: LONG_TASK_EXCLUDE_TAG, tagged: false });
  }
  return mutations;
}
