import { EnvironmentId, ProjectId, ThreadId } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import {
  matchComposerEnvironmentItems,
  matchComposerProjectItems,
  matchComposerThreadItems,
  parseComposerThreadQuery,
  type ComposerProjectCandidate,
  type ComposerThreadCandidate,
} from "./composerThreadItems.ts";

const environmentId = EnvironmentId.make("env-composer");

it("references projects by their host folder, leaving out other machines, archives and scratch", () => {
  const project: ComposerProjectCandidate = {
    id: ProjectId.make("common"),
    environmentId,
    title: "Common library",
    workspaceRoot: "/work/Shared code",
  };
  const projects = [
    project,
    { ...project, id: ProjectId.make("remote"), environmentId: EnvironmentId.make("other") },
    { ...project, id: ProjectId.make("archived"), archivedAt: "2026-10-01T00:00:00.000Z" },
    { ...project, id: ProjectId.make("scratch"), isScratch: true as const },
  ];
  const expected = [
    {
      id: "project:env-composer:common",
      type: "path",
      path: "/work/Shared code",
      label: "Common library",
      description: "/work/Shared code",
    },
  ];
  expect(matchComposerProjectItems({ projects, environmentId, query: " COMMON " })).toEqual(
    expected,
  );
  expect(matchComposerProjectItems({ projects, environmentId, query: "shared" })).toEqual(expected);
  expect(matchComposerProjectItems({ projects, environmentId, query: "" })).toEqual([]);
  expect(matchComposerProjectItems({ projects, environmentId, query: "missing" })).toEqual([]);
});

function shell(
  id: string,
  title: string,
  overrides: Partial<ComposerThreadCandidate> = {},
): ComposerThreadCandidate {
  return {
    environmentId,
    id: ThreadId.make(id),
    title,
    branch: null,
    createdAt: "2026-10-01T00:00:00.000Z",
    updatedAt: "2026-10-01T00:00:00.000Z",
    latestUserMessageAt: null,
    opens: null,
    archivedAt: null,
    lineage: { rootThreadId: ThreadId.make(id), parentThreadId: null, relationshipToParent: null },
    ...overrides,
  };
}

it("ranks thread mentions like the palette and leaves out subagent threads", () => {
  const items = matchComposerThreadItems({
    shells: [
      shell("newer-mid-word", "Remodel the settings page", {
        updatedAt: "2026-10-20T00:00:00.000Z",
      }),
      shell("word", "Fix model picker"),
      shell("subagent", "Model review", {
        lineage: {
          rootThreadId: ThreadId.make("word"),
          parentThreadId: ThreadId.make("word"),
          relationshipToParent: "subagent",
        },
      }),
      shell("other-environment", "Model docs", { environmentId: EnvironmentId.make("env-other") }),
    ],
    environmentId,
    linkedEnvironments: new Map(),
    excludeThreadId: null,
    query: "model",
    now: Date.parse("2026-10-23T00:00:00.000Z"),
  });
  expect(items.map((item) => item.thread.threadId)).toEqual(["word", "newer-mid-word"]);
});

it("offers the composer thread's own used side chats, but not other threads' side chats", () => {
  const sideChatOf = (parent: string) => ({
    rootThreadId: ThreadId.make(parent),
    parentThreadId: ThreadId.make(parent),
    relationshipToParent: "fork" as const,
    sideChat: true,
  });
  const latestUserMessageAt = "2026-10-22T00:00:00.000Z";
  const items = matchComposerThreadItems({
    shells: [
      shell("mine", "Why is the build slow?", { lineage: sideChatOf("main"), latestUserMessageAt }),
      shell("unused", "Slow side chat", { lineage: sideChatOf("main") }),
      shell("theirs", "Why is the test slow?", {
        lineage: sideChatOf("other"),
        latestUserMessageAt,
      }),
    ],
    environmentId,
    linkedEnvironments: new Map(),
    excludeThreadId: ThreadId.make("main"),
    query: "slow",
    now: Date.parse("2026-10-23T00:00:00.000Z"),
  });
  expect(items.map(({ thread, description }) => ({ id: thread.threadId, description }))).toEqual([
    { id: "mine", description: "Side chat" },
  ]);
});

it("also offers threads on linked machines, naming the machine, but no other machine's", () => {
  const vps = EnvironmentId.make("env-vps");
  const items = matchComposerThreadItems({
    shells: [
      shell("here", "Deploy script"),
      shell("there", "Deploy script", { environmentId: vps }),
      shell("unlinked", "Deploy notes", { environmentId: EnvironmentId.make("env-unlinked") }),
    ],
    environmentId,
    linkedEnvironments: new Map([[vps, "Hetzner VPS"]]),
    excludeThreadId: null,
    query: "deploy",
    now: Date.parse("2026-10-23T00:00:00.000Z"),
  });
  expect(items.map(({ thread, label, description }) => ({ thread, label, description }))).toEqual([
    { thread: { environmentId, threadId: "here" }, label: "Deploy script", description: "Thread" },
    {
      thread: { environmentId: vps, threadId: "there" },
      label: "Deploy script",
      description: "Thread on Hetzner VPS",
    },
  ]);

  const sameIdItems = matchComposerThreadItems({
    shells: [
      shell("same", "Deploy script"),
      shell("same", "Deploy script", { environmentId: vps }),
    ],
    environmentId,
    linkedEnvironments: new Map([[vps, "Hetzner VPS"]]),
    excludeThreadId: ThreadId.make("same"),
    query: "deploy",
    now: Date.parse("2026-10-23T00:00:00.000Z"),
  });
  expect(sameIdItems.map(({ thread, description }) => ({ thread, description }))).toEqual([
    {
      thread: { environmentId: vps, threadId: "same" },
      description: "Thread on Hetzner VPS",
    },
  ]);
});

it("supports explicit @t:, @thread:, and @会话: prefixes including listing recent threads on empty query", () => {
  expect(parseComposerThreadQuery("t:")).toEqual({ explicitThreadMode: true, searchQuery: "" });
  expect(parseComposerThreadQuery("thread:迁移")).toEqual({
    explicitThreadMode: true,
    searchQuery: "迁移",
  });
  expect(parseComposerThreadQuery("会话:预算")).toEqual({
    explicitThreadMode: true,
    searchQuery: "预算",
  });
  expect(parseComposerThreadQuery("deploy")).toEqual({
    explicitThreadMode: false,
    searchQuery: "deploy",
  });

  const shells = [
    shell("older", "旧迁移讨论", { updatedAt: "2026-10-10T00:00:00.000Z" }),
    shell("newest", "最新部署计划", { updatedAt: "2026-10-22T00:00:00.000Z" }),
    shell("mid", "中间会话记录", { updatedAt: "2026-10-15T00:00:00.000Z" }),
  ];
  const recent = matchComposerThreadItems({
    shells,
    environmentId,
    linkedEnvironments: new Map(),
    excludeThreadId: null,
    query: "t:",
    now: Date.parse("2026-10-23T00:00:00.000Z"),
  });
  expect(recent.map((item) => item.thread.threadId)).toEqual(["newest", "mid", "older"]);

  const filtered = matchComposerThreadItems({
    shells,
    environmentId,
    linkedEnvironments: new Map(),
    excludeThreadId: null,
    query: "会话:迁移",
    now: Date.parse("2026-10-23T00:00:00.000Z"),
  });
  expect(filtered.map((item) => item.thread.threadId)).toEqual(["older"]);
});

it("prioritizes current-project threads first for bare # (allowEmptyQuery) and #query while matching project titles", () => {
  const macEnv = EnvironmentId.make("env-mac");
  const projCurrent = ProjectId.make("proj-t3");
  const projCurrentMac = ProjectId.make("proj-t3-mac");
  const projOther = ProjectId.make("proj-metro");
  const projects = [
    { id: projCurrent, environmentId, title: "t3-code", workspaceRoot: "/work/t3-code" },
    { id: projCurrentMac, environmentId: macEnv, title: "t3-code", workspaceRoot: "/Users/dev/t3-code" },
    { id: projOther, environmentId, title: "shmetro-training", workspaceRoot: "/work/shmetro" },
  ];
  const shells = [
    shell("other-newest", "修复轨交公式渲染", {
      projectId: projOther,
      updatedAt: "2026-10-22T23:00:00.000Z",
    }),
    shell("cur-older", "修复会话分类折叠", {
      projectId: projCurrent,
      updatedAt: "2026-10-18T00:00:00.000Z",
    }),
    shell("cur-mac", "修复桌面端签名", {
      environmentId: macEnv,
      projectId: projCurrentMac,
      updatedAt: "2026-10-21T00:00:00.000Z",
    }),
    shell("cur-newer", "修复输入框 # 引用", {
      projectId: projCurrent,
      updatedAt: "2026-10-20T00:00:00.000Z",
    }),
  ];

  const bareHash = matchComposerThreadItems({
    shells,
    environmentId,
    linkedEnvironments: new Map([[macEnv, "Mac173Index"]]),
    excludeThreadId: null,
    currentProjectId: projCurrent,
    projects,
    allowEmptyQuery: true,
    query: "",
    now: Date.parse("2026-10-23T00:00:00.000Z"),
  });
  expect(
    bareHash.map((item) => ({
      id: item.thread.threadId,
      isCurrentProject: item.isCurrentProject,
      description: item.description,
    })),
  ).toEqual([
    { id: "cur-newer", isCurrentProject: true, description: "t3-code" },
    { id: "cur-older", isCurrentProject: true, description: "t3-code" },
    { id: "cur-mac", isCurrentProject: true, description: "t3-code · Mac173Index" },
    { id: "other-newest", isCurrentProject: false, description: "shmetro-training" },
  ]);

  const queryFix = matchComposerThreadItems({
    shells,
    environmentId,
    linkedEnvironments: new Map([[macEnv, "Mac173Index"]]),
    excludeThreadId: null,
    currentProjectId: projCurrent,
    projects,
    allowEmptyQuery: true,
    query: "修复",
    now: Date.parse("2026-10-23T00:00:00.000Z"),
  });
  expect(queryFix.map((item) => item.thread.threadId)).toEqual([
    "cur-newer",
    "cur-older",
    "cur-mac",
    "other-newest",
  ]);

  const queryProjectName = matchComposerThreadItems({
    shells,
    environmentId,
    linkedEnvironments: new Map([[macEnv, "Mac173Index"]]),
    excludeThreadId: null,
    currentProjectId: projCurrent,
    projects,
    allowEmptyQuery: true,
    query: "shmetro",
    now: Date.parse("2026-10-23T00:00:00.000Z"),
  });
  expect(queryProjectName.map((item) => item.thread.threadId)).toEqual(["other-newest"]);
});

describe("matchComposerEnvironmentItems", () => {
  const environments = [
    { environmentId: EnvironmentId.make("env-here"), label: "Laptop", machine: "laptop" },
    { environmentId: EnvironmentId.make("env-vps"), label: "Hetzner VPS", machine: "cloud" },
    { environmentId: EnvironmentId.make("env-mini"), label: "Mac mini", machine: "mac-mini" },
  ] as const;

  it("offers the other machines matching the query, never the composer's own", () => {
    expect(
      matchComposerEnvironmentItems({
        environments,
        linkedEnvironments: new Map(),
        environmentId: EnvironmentId.make("env-here"),
        query: "  vps ",
      }),
    ).toEqual([
      {
        id: "environment:env-vps",
        type: "environment",
        environmentId: "env-vps",
        machine: "cloud",
        label: "Hetzner VPS",
        description: "Machine",
      },
    ]);
    expect(
      matchComposerEnvironmentItems({
        environments,
        linkedEnvironments: new Map(),
        environmentId: EnvironmentId.make("env-here"),
        query: "lap",
      }),
    ).toEqual([]);
    expect(
      matchComposerEnvironmentItems({
        environments,
        linkedEnvironments: new Map(),
        environmentId: EnvironmentId.make("env-here"),
        query: "",
      }),
    ).toEqual([]);
  });

  it("offers machines the composer's environment links to that this client is not paired with", () => {
    expect(
      matchComposerEnvironmentItems({
        environments: [],
        linkedEnvironments: new Map([
          [EnvironmentId.make("env-here"), "Laptop"],
          [EnvironmentId.make("env-build"), "buildbox"],
        ]),
        environmentId: EnvironmentId.make("env-here"),
        query: "build",
      }),
    ).toEqual([
      {
        id: "environment:env-build",
        type: "environment",
        environmentId: "env-build",
        machine: "server",
        label: "buildbox",
        description: "Machine",
      },
    ]);
    expect(
      matchComposerEnvironmentItems({
        environments,
        linkedEnvironments: new Map([[EnvironmentId.make("env-vps"), "Hetzner VPS"]]),
        environmentId: EnvironmentId.make("env-here"),
        query: "vps",
      }).map((item) => item.machine),
    ).toEqual(["cloud"]);
  });
});
