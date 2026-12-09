import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/models";
import { scopeThreadRef, scopedThreadKey } from "@t3tools/client-runtime/environment";
import { getThreadSortTimestamp } from "@t3tools/client-runtime/state/thread-sort";

import type { SidebarProjectSnapshot } from "../../sidebarProjectGrouping";
import type { SidebarThreadStatus } from "../Sidebar.logic";

export type MinimalSidebarIndicatorKind =
  | "working"
  | "waiting"
  | "approval"
  | "input"
  | "request"
  | "limited"
  | "failed"
  | "woke"
  | "done"
  | "unsettled"
  | "snoozed"
  | "settled";

export function resolveMinimalSidebarIndicator(input: {
  readonly status: SidebarThreadStatus;
  readonly isUnread: boolean;
  readonly isWoke: boolean;
  readonly variantAction: "settle" | "unsettle" | "unsnooze";
}): MinimalSidebarIndicatorKind {
  if (input.status === "preparing" || input.status === "working") return "working";
  if (input.status === "approval") return "approval";
  if (input.status === "input") return "input";
  if (input.status === "request") return "request";
  if (input.status === "limited") return "limited";
  if (input.status === "failed") return "failed";
  if (input.status === "waiting") return "waiting";
  if (input.variantAction === "unsettle") return "settled";
  if (input.variantAction === "unsnooze") return "snoozed";
  if (input.isWoke) return "woke";
  if (input.isUnread) return "done";
  return "unsettled";
}

export const RECENT_THREADS_DEFAULT_LIMIT = 5;
export const RECENT_THREADS_MAX_LIMIT = 20;

export interface CompactRecentSlice<T extends EnvironmentThreadShell> {
  readonly visibleThreads: readonly T[];
  readonly totalCount: number;
  readonly hiddenCount: number;
  readonly canToggle: boolean;
}

/**
 * Slices recent threads for the compact "最近" section:
 * includes ALL unarchived threads regardless of settled/unsettled status,
 * sorted strictly by last conversation time descending,
 * capped at `maxLimit` (default 20) even when expanded, showing `limit` (default 5) when collapsed.
 */
export function buildCompactRecentSlice<T extends EnvironmentThreadShell>(input: {
  readonly pinnedThreads: readonly T[];
  readonly activeThreads: readonly T[];
  readonly workingThreads?: readonly T[];
  readonly snoozedThreads?: readonly T[];
  readonly settledThreads: readonly T[];
  readonly expanded: boolean;
  readonly limit?: number;
  readonly maxLimit?: number;
}): CompactRecentSlice<T> {
  const limit = input.limit ?? RECENT_THREADS_DEFAULT_LIMIT;
  const maxLimit = Math.max(limit, input.maxLimit ?? RECENT_THREADS_MAX_LIMIT);
  const seen = new Set<string>();
  const combined: T[] = [];

  const pushUnique = (list: readonly T[] | undefined) => {
    if (!list) return;
    for (const thread of list) {
      const key = scopedThreadKey(scopeThreadRef(thread.environmentId, thread.id));
      if (seen.has(key)) continue;
      seen.add(key);
      combined.push(thread);
    }
  };

  pushUnique(input.pinnedThreads);
  pushUnique(input.activeThreads);
  pushUnique(input.workingThreads);
  pushUnique(input.snoozedThreads);
  pushUnique(input.settledThreads);

  combined.sort(
    (a, b) => getThreadSortTimestamp(b, "updated_at") - getThreadSortTimestamp(a, "updated_at"),
  );

  const capped = combined.slice(0, maxLimit);
  const totalCount = capped.length;
  const canToggle = totalCount > limit;
  const visibleThreads = input.expanded || !canToggle ? capped : capped.slice(0, limit);
  const hiddenCount = Math.max(0, totalCount - visibleThreads.length);

  return {
    visibleThreads,
    totalCount,
    hiddenCount,
    canToggle,
  };
}

export interface CompactGroupBucket<T extends EnvironmentThreadShell> {
  readonly group: SidebarProjectSnapshot;
  readonly threads: readonly T[];
}

/**
 * Collects all non-archived threads (pinned + active + working + snoozed + settled)
 * into their matching project group, sorted by latest activity descending.
 */
export function groupAllThreadsIntoCompactGroups<T extends EnvironmentThreadShell>(
  groups: readonly SidebarProjectSnapshot[],
  allThreads: readonly T[],
): readonly CompactGroupBucket<T>[] {
  const groupKeyByMemberKey = new Map<string, string>();
  for (const group of groups) {
    for (const member of group.memberProjects) {
      groupKeyByMemberKey.set(`${member.environmentId}:${member.id}`, group.projectKey);
    }
  }

  const buckets = new Map<string, T[]>();
  const seenPerGroup = new Map<string, Set<string>>();
  for (const group of groups) {
    buckets.set(group.projectKey, []);
    seenPerGroup.set(group.projectKey, new Set());
  }

  for (const thread of allThreads) {
    const groupKey = groupKeyByMemberKey.get(`${thread.environmentId}:${thread.projectId}`);
    if (!groupKey) continue;
    const tKey = scopedThreadKey(scopeThreadRef(thread.environmentId, thread.id));
    const seen = seenPerGroup.get(groupKey)!;
    if (seen.has(tKey)) continue;
    seen.add(tKey);
    buckets.get(groupKey)!.push(thread);
  }

  return groups.map((group) => {
    const threads = buckets.get(group.projectKey) ?? [];
    threads.sort(
      (a, b) => getThreadSortTimestamp(b, "updated_at") - getThreadSortTimestamp(a, "updated_at"),
    );
    return { group, threads };
  });
}

/**
 * Returns all unarchived threads belonging to a project group that should be archived
 * by the "Close all threads in group" action.
 */
export function selectThreadsInProjectGroup<T extends EnvironmentThreadShell>(
  group: SidebarProjectSnapshot,
  allThreads: readonly T[],
): readonly T[] {
  const memberKeys = new Set(
    group.memberProjects.map((member) => `${member.environmentId}:${member.id}`),
  );
  const seen = new Set<string>();
  const matched: T[] = [];
  for (const thread of allThreads) {
    if (!memberKeys.has(`${thread.environmentId}:${thread.projectId}`)) continue;
    const key = scopedThreadKey(scopeThreadRef(thread.environmentId, thread.id));
    if (seen.has(key)) continue;
    seen.add(key);
    matched.push(thread);
  }
  return matched;
}
