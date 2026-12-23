import {
  isListedThreadLineage,
  type EnvironmentId,
  type EnvironmentMachineKind,
  type ProjectId,
  type ScopedThreadRef,
  type ThreadId,
} from "@t3tools/contracts";
import { foldSearchQuery, rankSearchItems, scoreThreadSearch } from "@t3tools/shared/paletteSearch";

import type { EnvironmentProject, EnvironmentThreadShell } from "./state/models.ts";
import { threadSearchSubject, type ThreadSearchShell } from "./state/threadSearch.ts";
import { mFallback, msg } from "gt-i18n";
import type { M } from "gt-i18n";

const COMPOSER_THREAD_RESULT_LIMIT = 5;
const EXPLICIT_COMPOSER_THREAD_RESULT_LIMIT = 8;
const HASH_COMPOSER_THREAD_RESULT_LIMIT = 12;
const EXPLICIT_THREAD_QUERY_PREFIX = /^(?:thread|threads|t|会话|对话):(.*)$/iu;

/**
 * Parses an `@` mention query for an explicit thread prefix (`@t:`, `@thread:`, `@会话:`).
 * When explicit, the picker lists recent threads even before extra search characters are typed
 * and suppresses unrelated workspace file/model noise.
 */
export function parseComposerThreadQuery(rawQuery: string): {
  readonly explicitThreadMode: boolean;
  readonly searchQuery: string;
} {
  const trimmed = rawQuery.trimStart();
  const match = EXPLICIT_THREAD_QUERY_PREFIX.exec(trimmed);
  if (!match) {
    return { explicitThreadMode: false, searchQuery: rawQuery };
  }
  return {
    explicitThreadMode: true,
    searchQuery: (match[1] ?? "").trim(),
  };
}

export type ComposerProjectCandidate = Pick<
  EnvironmentProject,
  "id" | "environmentId" | "title" | "workspaceRoot" | "archivedAt" | "isScratch"
>;

export function matchComposerProjectItems(input: {
  projects: ReadonlyArray<ComposerProjectCandidate>;
  environmentId: EnvironmentId;
  query: string;
}) {
  const query = foldSearchQuery(input.query);
  if (query.length === 0) return [];
  return input.projects
    .filter(
      (project) =>
        project.environmentId === input.environmentId &&
        !project.archivedAt &&
        !project.isScratch &&
        (foldSearchQuery(project.title).includes(query) ||
          foldSearchQuery(project.workspaceRoot).includes(query)),
    )
    .slice(0, 5)
    .map((project) => ({
      id: `project:${project.environmentId}:${project.id}`,
      type: "path" as const,
      path: project.workspaceRoot,
      label: project.title,
      description: project.workspaceRoot,
    }));
}

export type ComposerThreadProjectSummary = Pick<
  EnvironmentProject,
  "id" | "environmentId" | "title" | "workspaceRoot"
>;

export type ComposerThreadCandidate = ThreadSearchShell &
  Pick<EnvironmentThreadShell, "archivedAt" | "lineage"> & {
    readonly projectId?: ProjectId | undefined;
  };

export interface ComposerThreadItem {
  readonly id: string;
  readonly type: "thread";
  readonly thread: ScopedThreadRef;
  readonly label: string;
  readonly description: string;
  readonly isCurrentProject?: boolean;
  readonly projectTitle?: string | null;
}

/**
 * Threads to reference from the composer, matched and ranked like the command
 * palette, without subagent threads or other threads' side chats. The agent reads threads
 * on its own server and on the machines it links to, so candidates stay within those, and a
 * linked machine's threads say which machine they are on.
 */
export function matchComposerThreadItems(
  input: {
    shells: ReadonlyArray<ComposerThreadCandidate>;
    environmentId: EnvironmentId;
    /** The machines the composer's environment links to, by name. */
    linkedEnvironments: ReadonlyMap<EnvironmentId, string>;
    excludeThreadId: ThreadId | null;
    /** When supplied, threads belonging to the current project sort ahead of other projects. */
    currentProjectId?: ProjectId | null | undefined;
    projects?: ReadonlyArray<ComposerThreadProjectSummary> | undefined;
    /** True for `#` trigger so bare `#` immediately lists candidate threads. */
    allowEmptyQuery?: boolean | undefined;
    limit?: number | undefined;
    query: string;
    /** Recency is measured against this time. */
    now: number;
  },
  resolve: M = mFallback,
): ComposerThreadItem[] {
  const { explicitThreadMode, searchQuery } = parseComposerThreadQuery(input.query);
  const query = foldSearchQuery(searchQuery);
  if (!explicitThreadMode && !input.allowEmptyQuery && query.length === 0) return [];
  const projectByKey =
    input.projects && input.projects.length > 0
      ? new Map(
          input.projects.map((project) => [`${project.environmentId}:${project.id}`, project]),
        )
      : null;
  const currentProject =
    projectByKey !== null && input.currentProjectId != null
      ? projectByKey.get(`${input.environmentId}:${input.currentProjectId}`)
      : undefined;
  const foldedCurrentProjectTitle =
    currentProject && currentProject.title.trim().length > 0
      ? foldSearchQuery(currentProject.title)
      : "";
  const resolveProjectTitle = (shell: ComposerThreadCandidate): string | null => {
    if (projectByKey === null || shell.projectId === undefined) return null;
    const title = projectByKey.get(`${shell.environmentId}:${shell.projectId}`)?.title?.trim();
    return title && title.length > 0 ? title : null;
  };
  const projectPriorityTier = (shell: ComposerThreadCandidate): 0 | 1 | 2 => {
    if (input.currentProjectId == null || shell.projectId === undefined) return 2;
    if (
      shell.environmentId === input.environmentId &&
      shell.projectId === input.currentProjectId
    ) {
      return 0;
    }
    if (foldedCurrentProjectTitle.length > 0) {
      const candidateTitle = resolveProjectTitle(shell);
      if (candidateTitle !== null && foldSearchQuery(candidateTitle) === foldedCurrentProjectTitle) {
        return 1;
      }
    }
    return 2;
  };

  // Closing an unused side chat deletes it, so only one with a message is offered.
  const isOwnSideChat = (shell: ComposerThreadCandidate) =>
    shell.lineage.sideChat === true &&
    shell.environmentId === input.environmentId &&
    shell.lineage.parentThreadId === input.excludeThreadId &&
    shell.latestUserMessageAt !== null;
  const candidates = input.shells.filter(
    (shell) =>
      (shell.environmentId === input.environmentId ||
        input.linkedEnvironments.has(shell.environmentId)) &&
      !(shell.environmentId === input.environmentId && shell.id === input.excludeThreadId) &&
      shell.archivedAt === null &&
      (isListedThreadLineage(shell.lineage) || isOwnSideChat(shell)),
  );
  const limit =
    input.limit ??
    (input.allowEmptyQuery
      ? HASH_COMPOSER_THREAD_RESULT_LIMIT
      : explicitThreadMode
        ? EXPLICIT_COMPOSER_THREAD_RESULT_LIMIT
        : COMPOSER_THREAD_RESULT_LIMIT);
  const matchedShells = (() => {
    if (query.length === 0) {
      return [...candidates]
        .sort((a, b) => {
          const tierDiff = projectPriorityTier(a) - projectPriorityTier(b);
          if (tierDiff !== 0) return tierDiff;
          return (
            Date.parse(b.updatedAt || b.createdAt || "") -
            Date.parse(a.updatedAt || a.createdAt || "")
          );
        })
        .slice(0, limit);
    }
    const ranked = rankSearchItems(candidates, (shell, options) =>
      scoreThreadSearch(query, threadSearchSubject(shell, resolveProjectTitle(shell)), input.now, {
        ...options,
        picks: false,
      }),
    ).map(({ item }) => item);
    if (input.currentProjectId == null) {
      return ranked.slice(0, limit);
    }
    const tier0: ComposerThreadCandidate[] = [];
    const tier1: ComposerThreadCandidate[] = [];
    const tier2: ComposerThreadCandidate[] = [];
    for (const item of ranked) {
      const tier = projectPriorityTier(item);
      if (tier === 0) tier0.push(item);
      else if (tier === 1) tier1.push(item);
      else tier2.push(item);
    }
    return [...tier0, ...tier1, ...tier2].slice(0, limit);
  })();

  return matchedShells.map((shell) => {
    const machine =
      shell.environmentId === input.environmentId
        ? undefined
        : input.linkedEnvironments.get(shell.environmentId);
    const projectTitle = resolveProjectTitle(shell);
    const tier = projectPriorityTier(shell);
    const hasProjectContext = input.currentProjectId !== undefined || projectByKey !== null;
    const description = isOwnSideChat(shell)
      ? resolve(msg("Side chat"))
      : projectTitle !== null
        ? machine === undefined
          ? projectTitle
          : `${projectTitle} · ${machine}`
        : machine === undefined
          ? resolve(msg({ context: "noun, search result type" })`Thread`)
          : resolve(msg`Thread on ${{ machine }}`);
    return {
      id: `thread:${shell.environmentId}:${shell.id}`,
      type: "thread",
      thread: { environmentId: shell.environmentId, threadId: shell.id },
      label: shell.title,
      description,
      ...(hasProjectContext
        ? {
            isCurrentProject: tier === 0 || tier === 1,
            projectTitle,
          }
        : {}),
    };
  });
}

export interface ComposerEnvironmentCandidate {
  readonly environmentId: EnvironmentId;
  readonly label: string;
  readonly machine: EnvironmentMachineKind;
}

export interface ComposerEnvironmentItem {
  readonly id: string;
  readonly type: "environment";
  readonly environmentId: EnvironmentId;
  readonly machine: EnvironmentMachineKind;
  readonly label: string;
  readonly description: string;
}

/**
 * The machines the `@` picker offers, so the agent can link or work there: the client's paired
 * machines and those the composer's environment links to. The composer's own environment is
 * left out. Like threads, they need a query: bare `@` stays a file picker.
 */
export function matchComposerEnvironmentItems(
  input: {
    environments: ReadonlyArray<ComposerEnvironmentCandidate>;
    /** The machines the composer's environment links to, by name. */
    linkedEnvironments: ReadonlyMap<EnvironmentId, string>;
    environmentId: EnvironmentId;
    query: string;
  },
  resolve: M = mFallback,
): ComposerEnvironmentItem[] {
  const query = input.query.trim().toLowerCase();
  if (query.length === 0) return [];
  const paired = new Set(input.environments.map((environment) => environment.environmentId));
  const linkedOnly = Array.from(input.linkedEnvironments, ([environmentId, label]) => ({
    environmentId,
    label,
    machine: "server" as const,
  })).filter((environment) => !paired.has(environment.environmentId));
  return [...input.environments, ...linkedOnly]
    .filter(
      (environment) =>
        environment.environmentId !== input.environmentId &&
        environment.label.toLowerCase().includes(query),
    )
    .map((environment) => ({
      id: `environment:${environment.environmentId}`,
      type: "environment",
      environmentId: environment.environmentId,
      machine: environment.machine,
      label: environment.label,
      description: resolve(msg({ context: "noun, search result type" })`Machine`),
    }));
}
