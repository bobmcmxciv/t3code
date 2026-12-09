import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/models";
import { EnvironmentId, ProjectId, ThreadId } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import type { SidebarProjectSnapshot } from "../../sidebarProjectGrouping";
import {
  buildCompactRecentSlice,
  groupAllThreadsIntoCompactGroups,
  RECENT_THREADS_DEFAULT_LIMIT,
  RECENT_THREADS_MAX_LIMIT,
  resolveMinimalSidebarIndicator,
  selectThreadsInProjectGroup,
} from "./compactGroupsSidebar.logic";

function makeThread(
  id: string,
  projectId: string,
  updatedAt: string,
  environmentId = "env-1",
): EnvironmentThreadShell {
  return {
    id: ThreadId.make(id),
    environmentId: EnvironmentId.make(environmentId),
    projectId: ProjectId.make(projectId),
    title: `Thread ${id}`,
    createdAt: updatedAt,
    updatedAt,
    archivedAt: null,
    deletedAt: null,
    settledAt: null,
    unsettledAt: null,
    settledOverride: null,
    pinnedAt: null,
    snoozedUntil: null,
    snoozedAt: null,
    lastVisitedAt: null,
    branch: null,
    worktreePath: null,
    pullRequests: [],
    latestRun: null,
    providerInstanceId: null,
    modelSelection: null,
    lineage: { parentThreadId: null, relationshipToParent: null, rootThreadId: ThreadId.make(id) },
  } as unknown as EnvironmentThreadShell;
}

function makeGroup(
  projectId: string,
  displayName: string,
  environmentId = "env-1",
): SidebarProjectSnapshot {
  const member = {
    id: ProjectId.make(projectId),
    environmentId: EnvironmentId.make(environmentId),
    title: displayName,
    workspaceRoot: `/work/${projectId}`,
    environmentLabel: environmentId,
  };
  return {
    projectKey: `${environmentId}:${projectId}`,
    displayName,
    workspaceRoot: member.workspaceRoot,
    id: member.id,
    environmentId: member.environmentId,
    pinned: false,
    archived: false,
    memberProjects: [member],
    memberProjectRefs: [{ environmentId: member.environmentId, projectId: member.id }],
  } as unknown as SidebarProjectSnapshot;
}

describe("compactGroupsSidebar.logic", () => {
  it("sorts all threads by last conversation time descending, collapses to 5, and caps expanded recent at 20", () => {
    const active = Array.from({ length: 15 }, (_, i) =>
      makeThread(`a${i + 1}`, "p1", `2026-11-28T${String(i).padStart(2, "0")}:00:00.000Z`),
    );
    const settled = Array.from({ length: 12 }, (_, i) =>
      makeThread(`s${i + 1}`, "p2", `2026-11-28T${String(i + 10).padStart(2, "0")}:30:00.000Z`),
    );
    const collapsed = buildCompactRecentSlice({
      pinnedThreads: [],
      activeThreads: active,
      settledThreads: settled,
      expanded: false,
    });
    expect(RECENT_THREADS_DEFAULT_LIMIT).toBe(5);
    expect(RECENT_THREADS_MAX_LIMIT).toBe(20);
    expect(collapsed.totalCount).toBe(20);
    expect(collapsed.visibleThreads).toHaveLength(5);
    // Newest settled threads (21:30, 20:30, ...) appear at the top without being excluded.
    expect(collapsed.visibleThreads.map((t) => t.id)).toEqual(["s12", "s11", "s10", "s9", "s8"]);
    expect(collapsed.hiddenCount).toBe(15);
    expect(collapsed.canToggle).toBe(true);

    const expanded = buildCompactRecentSlice({
      pinnedThreads: [],
      activeThreads: active,
      settledThreads: settled,
      expanded: true,
    });
    expect(expanded.visibleThreads).toHaveLength(20);
    expect(expanded.totalCount).toBe(20);
    expect(expanded.hiddenCount).toBe(0);
    expect(expanded.canToggle).toBe(true);
  });

  it("merges pinned, active, working, snoozed, and settled threads sorted strictly by last conversation time and deduplicates", () => {
    const t1 = makeThread("t1", "p1", "2026-11-28T05:00:00.000Z");
    const w1 = makeThread("w1", "p1", "2026-11-28T06:00:00.000Z");
    const s1 = makeThread("s1", "p1", "2026-11-28T03:00:00.000Z");
    const s2 = makeThread("s2", "p2", "2026-11-28T04:00:00.000Z");
    const res = buildCompactRecentSlice({
      pinnedThreads: [t1],
      activeThreads: [t1],
      workingThreads: [w1],
      settledThreads: [s1, s2],
      expanded: false,
    });
    expect(res.visibleThreads.map((t) => t.id)).toEqual(["w1", "t1", "s2", "s1"]);
    expect(res.canToggle).toBe(false);
    expect(res.hiddenCount).toBe(0);
  });

  it("groups active and settled threads into their corresponding project groups sorted by recency", () => {
    const g1 = makeGroup("p1", "Alpha");
    const g2 = makeGroup("p2", "Beta");
    const older = makeThread("a1", "p1", "2026-11-26T01:00:00.000Z");
    const newer = makeThread("a2", "p1", "2026-11-28T02:00:00.000Z");
    const buckets = groupAllThreadsIntoCompactGroups([g1, g2], [older, newer, older]);
    expect(buckets[0]?.threads.map((t) => t.id)).toEqual(["a2", "a1"]);
    expect(buckets[1]?.threads).toEqual([]);
  });

  it("distinguishes running, attention, unread-done, unsettled, snoozed, and settled rows in minimal mode", () => {
    expect(
      resolveMinimalSidebarIndicator({
        status: "working",
        isUnread: false,
        isWoke: false,
        variantAction: "settle",
      }),
    ).toBe("working");
    expect(
      resolveMinimalSidebarIndicator({
        status: "preparing",
        isUnread: false,
        isWoke: false,
        variantAction: "unsettle",
      }),
    ).toBe("working");
    expect(
      resolveMinimalSidebarIndicator({
        status: "approval",
        isUnread: false,
        isWoke: false,
        variantAction: "settle",
      }),
    ).toBe("approval");
    expect(
      resolveMinimalSidebarIndicator({
        status: "input",
        isUnread: false,
        isWoke: false,
        variantAction: "settle",
      }),
    ).toBe("input");
    expect(
      resolveMinimalSidebarIndicator({
        status: "failed",
        isUnread: false,
        isWoke: false,
        variantAction: "settle",
      }),
    ).toBe("failed");
    expect(
      resolveMinimalSidebarIndicator({
        status: "waiting",
        isUnread: false,
        isWoke: false,
        variantAction: "settle",
      }),
    ).toBe("waiting");
    expect(
      resolveMinimalSidebarIndicator({
        status: "ready",
        isUnread: true,
        isWoke: false,
        variantAction: "settle",
      }),
    ).toBe("done");
    expect(
      resolveMinimalSidebarIndicator({
        status: "ready",
        isUnread: false,
        isWoke: true,
        variantAction: "settle",
      }),
    ).toBe("woke");
    expect(
      resolveMinimalSidebarIndicator({
        status: "ready",
        isUnread: false,
        isWoke: false,
        variantAction: "settle",
      }),
    ).toBe("unsettled");
    expect(
      resolveMinimalSidebarIndicator({
        status: "ready",
        isUnread: false,
        isWoke: false,
        variantAction: "unsnooze",
      }),
    ).toBe("snoozed");
    expect(
      resolveMinimalSidebarIndicator({
        status: "ready",
        isUnread: true,
        isWoke: false,
        variantAction: "unsettle",
      }),
    ).toBe("settled");
  });

  it("selects unique threads belonging to a project group for batch archiving", () => {
    const g1 = makeGroup("p1", "Alpha");
    const t1 = makeThread("a1", "p1", "2026-11-28T01:00:00.000Z");
    const t2 = makeThread("b1", "p2", "2026-11-28T01:00:00.000Z");
    const selected = selectThreadsInProjectGroup(g1, [t1, t2, t1]);
    expect(selected.map((t) => t.id)).toEqual(["a1"]);
  });
});
