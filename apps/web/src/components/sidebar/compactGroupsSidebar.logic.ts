import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/models";
import {
  scopeProjectRef,
  scopeThreadRef,
  scopedThreadKey,
} from "@t3tools/client-runtime/environment";
import { isScratchProject } from "@t3tools/client-runtime/state/projects";
import {
  getThreadSortTimestamp,
  sortPinnedThreadsByOrderKey,
} from "@t3tools/client-runtime/state/thread-sort";
import type { EnvironmentId, ProjectId, ScopedProjectRef } from "@t3tools/contracts";

import { isUnassignedGroupProjectId } from "../../lib/unassignedGroupDraft";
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
  readonly excludedThreadKeys?: ReadonlySet<string>;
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
      if (seen.has(key) || input.excludedThreadKeys?.has(key)) continue;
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

export interface CompactLongRunningSlice<T extends EnvironmentThreadShell> {
  readonly allThreads: readonly T[];
  readonly visibleThreads: readonly T[];
  readonly totalCount: number;
  readonly workingCount: number;
  readonly attentionCount: number;
  readonly failedCount: number;
}

/**
 * Builds the collapsible "长周期任务" (Long & Scheduled) section for compact sidebar mode.
 * Pinned long-running threads sort first (preserving pin order), followed by latest activity.
 * When collapsed, all rows fold away except the currently open route thread so active navigation stays anchored.
 */
export function buildCompactLongRunningSlice<T extends EnvironmentThreadShell>(input: {
  readonly threads: readonly T[];
  readonly collapsed: boolean;
  readonly activeRouteThreadKey: string | null;
  readonly resolveStatus?: (thread: T) => SidebarThreadStatus;
}): CompactLongRunningSlice<T> {
  const seen = new Set<string>();
  const pinned: T[] = [];
  const unpinned: T[] = [];

  for (const thread of input.threads) {
    const key = scopedThreadKey(scopeThreadRef(thread.environmentId, thread.id));
    if (seen.has(key)) continue;
    seen.add(key);
    if (thread.pinnedAt != null) {
      pinned.push(thread);
    } else {
      unpinned.push(thread);
    }
  }

  const sortedPinned = sortPinnedThreadsByOrderKey(pinned);
  unpinned.sort(
    (a, b) => getThreadSortTimestamp(b, "updated_at") - getThreadSortTimestamp(a, "updated_at"),
  );
  const allThreads = [...sortedPinned, ...unpinned];

  let workingCount = 0;
  let attentionCount = 0;
  let failedCount = 0;
  if (input.resolveStatus) {
    for (const thread of allThreads) {
      const status = input.resolveStatus(thread);
      if (status === "preparing" || status === "working") {
        workingCount += 1;
      } else if (status === "approval" || status === "input" || status === "request") {
        attentionCount += 1;
      } else if (status === "failed" || status === "limited") {
        failedCount += 1;
      }
    }
  }

  const visibleThreads = input.collapsed
    ? input.activeRouteThreadKey === null
      ? []
      : allThreads.filter(
          (thread) =>
            scopedThreadKey(scopeThreadRef(thread.environmentId, thread.id)) ===
            input.activeRouteThreadKey,
        )
    : allThreads;

  return {
    allThreads,
    visibleThreads,
    totalCount: allThreads.length,
    workingCount,
    attentionCount,
    failedCount,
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
  excludedThreadKeys?: ReadonlySet<string>,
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
    if (excludedThreadKeys?.has(tKey)) continue;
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

export type CompactNewThreadTarget =
  | { readonly kind: "project"; readonly projectRef: ScopedProjectRef }
  | { readonly kind: "scratch"; readonly environmentId: EnvironmentId }
  | { readonly kind: "unassigned"; readonly environmentId: EnvironmentId }
  | { readonly kind: "picker" };

interface CompactNewThreadProjectLike {
  readonly environmentId: EnvironmentId;
  readonly id: ProjectId;
  readonly workspaceRoot: string;
  readonly isScratch?: true;
}

interface CompactNewThreadViewedLike {
  readonly environmentId: EnvironmentId;
  readonly projectId: ProjectId;
}

/**
 * Resolves where the compact sidebar's "New thread" button should start a draft:
 * when viewing an open thread or draft in a real project, start directly in that
 * same project directory (or its sibling on `environmentScopeId` when scoped to
 * another machine). Otherwise fall back to a scratch/unassigned draft or picker.
 */
export function resolveCompactNewThreadTarget(input: {
  readonly activeThread: CompactNewThreadViewedLike | null | undefined;
  readonly activeDraftThread: CompactNewThreadViewedLike | null | undefined;
  readonly projects: readonly CompactNewThreadProjectLike[];
  readonly projectGroups: ReadonlyArray<Pick<SidebarProjectSnapshot, "memberProjectRefs">>;
  readonly environmentScopeId: EnvironmentId | null;
  readonly preferredEnvironmentId: EnvironmentId | null;
  readonly scratchWorkspaceRootFor: (environmentId: EnvironmentId) => string | null;
  readonly fallbackScratchEnvironmentId: EnvironmentId | null;
}): CompactNewThreadTarget {
  const isRealProject = (project: CompactNewThreadProjectLike): boolean =>
    !isUnassignedGroupProjectId(project.id) &&
    !isScratchProject(project, input.scratchWorkspaceRootFor(project.environmentId));

  const findProject = (environmentId: EnvironmentId, projectId: ProjectId) =>
    input.projects.find(
      (candidate) => candidate.environmentId === environmentId && candidate.id === projectId,
    );

  const viewed = input.activeThread ?? input.activeDraftThread ?? null;
  if (viewed !== null && !isUnassignedGroupProjectId(viewed.projectId)) {
    const viewedProject = findProject(viewed.environmentId, viewed.projectId);
    if (viewedProject !== undefined && isRealProject(viewedProject)) {
      if (
        input.environmentScopeId === null ||
        viewedProject.environmentId === input.environmentScopeId
      ) {
        return {
          kind: "project",
          projectRef: scopeProjectRef(viewedProject.environmentId, viewedProject.id),
        };
      }
      const viewedGroup = input.projectGroups.find((group) =>
        group.memberProjectRefs.some(
          (ref) =>
            ref.environmentId === viewedProject.environmentId && ref.projectId === viewedProject.id,
        ),
      );
      const scopedSibling = viewedGroup?.memberProjectRefs
        .filter((ref) => ref.environmentId === input.environmentScopeId)
        .map((ref) => findProject(ref.environmentId, ref.projectId))
        .find(
          (project): project is CompactNewThreadProjectLike =>
            project !== undefined && isRealProject(project),
        );
      if (scopedSibling !== undefined) {
        return {
          kind: "project",
          projectRef: scopeProjectRef(scopedSibling.environmentId, scopedSibling.id),
        };
      }
    }
  }

  if (input.preferredEnvironmentId !== null) {
    if (input.scratchWorkspaceRootFor(input.preferredEnvironmentId) !== null) {
      return { kind: "scratch", environmentId: input.preferredEnvironmentId };
    }
    return { kind: "unassigned", environmentId: input.preferredEnvironmentId };
  }
  if (input.fallbackScratchEnvironmentId !== null) {
    return { kind: "scratch", environmentId: input.fallbackScratchEnvironmentId };
  }
  return { kind: "picker" };
}
