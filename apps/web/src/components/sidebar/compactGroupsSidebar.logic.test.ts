import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/models";
import { EnvironmentId, ProjectId, ThreadId } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import { UNASSIGNED_GROUP_PROJECT_ID } from "../../lib/unassignedGroupDraft";
import type { SidebarProjectSnapshot } from "../../sidebarProjectGrouping";
import {
  buildCompactLongRunningSlice,
  buildCompactRecentSlice,
  groupAllThreadsIntoCompactGroups,
  RECENT_THREADS_DEFAULT_LIMIT,
  RECENT_THREADS_MAX_LIMIT,
  resolveCompactNewThreadTarget,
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

  it("excludes long-running and scheduled threads from Recent when separated into their own collapsible category", () => {
    const cron1 = makeThread("cron-1", "p1", "2026-12-12T20:00:00.000Z");
    const long1 = makeThread("long-1", "p1", "2026-12-12T19:00:00.000Z");
    const fresh1 = makeThread("fresh-1", "p1", "2026-12-12T18:00:00.000Z");
    const fresh2 = makeThread("fresh-2", "p2", "2026-12-12T17:00:00.000Z");

    const res = buildCompactRecentSlice({
      pinnedThreads: [],
      activeThreads: [cron1, long1, fresh1],
      settledThreads: [fresh2],
      excludedThreadKeys: new Set(["env-1:cron-1", "env-1:long-1"]),
      expanded: false,
    });
    expect(res.visibleThreads.map((t) => t.id)).toEqual(["fresh-1", "fresh-2"]);
    expect(res.totalCount).toBe(2);
  });

  it("builds a collapsible Long & Scheduled slice that preserves the active route thread when collapsed and rolls up attention badges", () => {
    const olderLong = makeThread("long-older", "p1", "2026-12-11T10:00:00.000Z");
    const newerCron = makeThread("cron-newer", "p1", "2026-12-12T19:00:00.000Z");
    const pinnedLong = {
      ...makeThread("pinned-long", "p2", "2026-12-10T09:00:00.000Z"),
      pinnedAt: "2026-12-10T09:05:00.000Z",
    } as EnvironmentThreadShell;

    const statusById: Record<string, "working" | "approval" | "ready"> = {
      "long-older": "ready",
      "cron-newer": "working",
      "pinned-long": "approval",
    };

    const collapsedIdle = buildCompactLongRunningSlice({
      threads: [olderLong, newerCron, pinnedLong],
      collapsed: true,
      activeRouteThreadKey: null,
      resolveStatus: (t) => statusById[t.id] ?? "ready",
    });
    expect(collapsedIdle.totalCount).toBe(3);
    expect(collapsedIdle.visibleThreads).toEqual([]);
    expect(collapsedIdle.workingCount).toBe(1);
    expect(collapsedIdle.attentionCount).toBe(1);

    const collapsedViewingCron = buildCompactLongRunningSlice({
      threads: [olderLong, newerCron, pinnedLong],
      collapsed: true,
      activeRouteThreadKey: "env-1:cron-newer",
      resolveStatus: (t) => statusById[t.id] ?? "ready",
    });
    expect(collapsedViewingCron.visibleThreads.map((t) => t.id)).toEqual(["cron-newer"]);

    const expanded = buildCompactLongRunningSlice({
      threads: [olderLong, newerCron, pinnedLong],
      collapsed: false,
      activeRouteThreadKey: null,
      resolveStatus: (t) => statusById[t.id] ?? "ready",
    });
    expect(expanded.visibleThreads.map((t) => t.id)).toEqual([
      "pinned-long",
      "cron-newer",
      "long-older",
    ]);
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

  it("selects unique threads belonging to a project group for batch archiving and excludes long-running keys from compact group buckets", () => {
    const g1 = makeGroup("p1", "Alpha");
    const t1 = makeThread("a1", "p1", "2026-11-28T01:00:00.000Z");
    const tLong = makeThread("long-1", "p1", "2026-11-29T01:00:00.000Z");
    const t2 = makeThread("b1", "p2", "2026-11-28T01:00:00.000Z");
    const selected = selectThreadsInProjectGroup(g1, [t1, tLong, t2, t1]);
    expect(selected.map((t) => t.id)).toEqual(["a1", "long-1"]);

    const buckets = groupAllThreadsIntoCompactGroups(
      [g1],
      [t1, tLong],
      new Set([`${tLong.environmentId}:${tLong.id}`]),
    );
    expect(buckets[0]?.threads.map((t) => t.id)).toEqual(["a1"]);
  });

  describe("resolveCompactNewThreadTarget", () => {
    const env1 = EnvironmentId.make("env-1");
    const env2 = EnvironmentId.make("env-2");
    const projectA = {
      environmentId: env1,
      id: ProjectId.make("proj-a"),
      workspaceRoot: "/work/a",
    };
    const projectAEnv2 = {
      environmentId: env2,
      id: ProjectId.make("proj-a-2"),
      workspaceRoot: "/work/a",
    };
    const projectB = {
      environmentId: env1,
      id: ProjectId.make("proj-b"),
      workspaceRoot: "/work/b",
    };
    const scratchProject = {
      environmentId: env1,
      id: ProjectId.make("scratch-1"),
      workspaceRoot: "/scratch",
    };
    const sharedGroupA = {
      memberProjectRefs: [
        { environmentId: env1, projectId: projectA.id },
        { environmentId: env2, projectId: projectAEnv2.id },
      ],
    };
    const groupB = {
      memberProjectRefs: [{ environmentId: env1, projectId: projectB.id }],
    };

    it("starts directly in the open thread's project even when a scratch root is available", () => {
      expect(
        resolveCompactNewThreadTarget({
          activeThread: { environmentId: env1, projectId: projectB.id },
          activeDraftThread: null,
          projects: [projectA, projectB, scratchProject],
          projectGroups: [sharedGroupA, groupB],
          environmentScopeId: null,
          preferredEnvironmentId: env1,
          scratchWorkspaceRootFor: () => "/scratch",
          fallbackScratchEnvironmentId: env1,
        }),
      ).toEqual({
        kind: "project",
        projectRef: { environmentId: env1, projectId: projectB.id },
      });
    });

    it("starts directly in the active draft's project when viewing a project-bound draft", () => {
      expect(
        resolveCompactNewThreadTarget({
          activeThread: null,
          activeDraftThread: { environmentId: env1, projectId: projectA.id },
          projects: [projectA, projectB],
          projectGroups: [sharedGroupA, groupB],
          environmentScopeId: env1,
          preferredEnvironmentId: env1,
          scratchWorkspaceRootFor: () => null,
          fallbackScratchEnvironmentId: null,
        }),
      ).toEqual({
        kind: "project",
        projectRef: { environmentId: env1, projectId: projectA.id },
      });
    });

    it("maps to the sibling checkout when scoped to another machine that has the same project group", () => {
      expect(
        resolveCompactNewThreadTarget({
          activeThread: { environmentId: env1, projectId: projectA.id },
          activeDraftThread: null,
          projects: [projectA, projectAEnv2, projectB],
          projectGroups: [sharedGroupA, groupB],
          environmentScopeId: env2,
          preferredEnvironmentId: env2,
          scratchWorkspaceRootFor: () => "/scratch",
          fallbackScratchEnvironmentId: env1,
        }),
      ).toEqual({
        kind: "project",
        projectRef: { environmentId: env2, projectId: projectAEnv2.id },
      });
    });

    it("falls back to the scoped machine when the open thread's project does not exist on that machine", () => {
      expect(
        resolveCompactNewThreadTarget({
          activeThread: { environmentId: env1, projectId: projectB.id },
          activeDraftThread: null,
          projects: [projectA, projectAEnv2, projectB],
          projectGroups: [sharedGroupA, groupB],
          environmentScopeId: env2,
          preferredEnvironmentId: env2,
          scratchWorkspaceRootFor: (envId) => (envId === env2 ? "/scratch-2" : "/scratch"),
          fallbackScratchEnvironmentId: env1,
        }),
      ).toEqual({
        kind: "scratch",
        environmentId: env2,
      });
    });

    it("falls back to scratch, unassigned, or picker when viewing a scratch/unassigned thread or no thread", () => {
      expect(
        resolveCompactNewThreadTarget({
          activeThread: { environmentId: env1, projectId: scratchProject.id },
          activeDraftThread: null,
          projects: [projectA, scratchProject],
          projectGroups: [sharedGroupA],
          environmentScopeId: null,
          preferredEnvironmentId: env1,
          scratchWorkspaceRootFor: () => "/scratch",
          fallbackScratchEnvironmentId: env1,
        }),
      ).toEqual({ kind: "scratch", environmentId: env1 });

      expect(
        resolveCompactNewThreadTarget({
          activeThread: null,
          activeDraftThread: { environmentId: env1, projectId: UNASSIGNED_GROUP_PROJECT_ID },
          projects: [projectA],
          projectGroups: [sharedGroupA],
          environmentScopeId: null,
          preferredEnvironmentId: env1,
          scratchWorkspaceRootFor: () => null,
          fallbackScratchEnvironmentId: null,
        }),
      ).toEqual({ kind: "unassigned", environmentId: env1 });

      expect(
        resolveCompactNewThreadTarget({
          activeThread: null,
          activeDraftThread: null,
          projects: [projectA],
          projectGroups: [sharedGroupA],
          environmentScopeId: null,
          preferredEnvironmentId: null,
          scratchWorkspaceRootFor: () => null,
          fallbackScratchEnvironmentId: null,
        }),
      ).toEqual({ kind: "picker" });
    });
  });
});
