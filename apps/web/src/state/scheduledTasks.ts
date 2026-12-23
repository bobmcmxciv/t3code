import { useAtomValue } from "@effect/atom-react";
import { buildScheduledTasksByScopedThreadMap } from "@t3tools/client-runtime/state/thread-long-running";
import type { ScheduledTask } from "@t3tools/contracts";
import { AsyncResult, Atom } from "effect/reactivity";

import { appAtomRegistry } from "../rpc/atomRegistry";
import { environmentSummaries } from "./presentation";
import { serverEnvironment } from "./server";

const EMPTY_SCHEDULED_TASKS: ReadonlyArray<ScheduledTask> = [];

export const scheduledTasksByScopedThreadAtom = Atom.make((get) => {
  const environmentIds = get(environmentSummaries.connectedEnvironmentIdsAtom);
  return buildScheduledTasksByScopedThreadMap(
    environmentIds.map((environmentId) => {
      const result = get(serverEnvironment.scheduledTasksLive({ environmentId, input: {} }));
      const tasks = AsyncResult.isSuccess(result) ? result.value.tasks : EMPTY_SCHEDULED_TASKS;
      return { environmentId, tasks };
    }),
  );
}).pipe(Atom.withLabel("web-scheduled-tasks-by-scoped-thread"));

export function useScheduledTasksByScopedThread(): ReadonlyMap<
  string,
  ReadonlyArray<ScheduledTask>
> {
  return useAtomValue(scheduledTasksByScopedThreadAtom);
}

export function readScheduledTasksByScopedThread(): ReadonlyMap<
  string,
  ReadonlyArray<ScheduledTask>
> {
  return appAtomRegistry.get(scheduledTasksByScopedThreadAtom);
}
