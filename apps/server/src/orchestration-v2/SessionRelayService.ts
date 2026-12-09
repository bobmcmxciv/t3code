import { CommandId, MessageId, type RunId, type ThreadId } from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as FiberMap from "effect/FiberMap";
import * as Ref from "effect/Ref";
import * as Stream from "effect/Stream";

import { forkParked } from "../serverActivation.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as Orchestrator from "./Orchestrator.ts";
import * as ProjectionStore from "./ProjectionStore.ts";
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
  type SessionRelayThreadState,
} from "./SessionRelay.ts";
import * as ThreadLaunchService from "./ThreadLaunchService.ts";

/**
 * Watches completed runs and triggers single-successor Session Relay handoff
 * when context usage crosses the configured threshold or compaction finishes.
 */
export const make = Effect.gen(function* () {
  const orchestrator = yield* Orchestrator.OrchestratorV2;
  const projections = yield* ProjectionStore.ProjectionStoreV2;
  const settingsService = yield* ServerSettings.ServerSettingsService;
  const threadLaunch = yield* ThreadLaunchService.ThreadLaunchService;

  const statesRef = yield* Ref.make<ReadonlyMap<ThreadId, SessionRelayThreadState>>(new Map());
  const timeoutFibers = yield* FiberMap.make<ThreadId>();

  const getState = (threadId: ThreadId) =>
    Ref.get(statesRef).pipe(Effect.map((map) => map.get(threadId) ?? INITIAL_SESSION_RELAY_STATE));

  const updateState = (
    threadId: ThreadId,
    fn: (current: SessionRelayThreadState) => SessionRelayThreadState,
  ) =>
    Ref.modify(statesRef, (map) => {
      const prev = map.get(threadId) ?? INITIAL_SESSION_RELAY_STATE;
      const next = fn(prev);
      const updated = new Map(map);
      updated.set(threadId, next);
      return [next, updated] as const;
    });

  const spawnSuccessor = Effect.fn("SessionRelayService.spawnSuccessor")(
    function* (threadId: ThreadId, handoverRunId: RunId | null) {
      const transitioned = yield* Ref.modify(statesRef, (map) => {
        const current = map.get(threadId) ?? INITIAL_SESSION_RELAY_STATE;
        if (current.phase !== "requested") {
          return [null, map] as const;
        }
        const next = markRelaySpawning(current, handoverRunId);
        const updated = new Map(map);
        updated.set(threadId, next);
        return [next, updated] as const;
      });
      if (transitioned === null) return;

      yield* FiberMap.remove(timeoutFibers, threadId);

      const currentSettings = yield* settingsService.getSettings;
      const relaySettings = currentSettings.sessionRelay;
      const thread = yield* projections.getThread(threadId);
      if (thread.deletedAt !== null) return;

      const triggerRunKey = transitioned.triggerRunId ?? "relay";
      const successorTitle = buildSessionRelaySuccessorTitle(thread.title);
      const workspaceStrategy = resolveSessionRelayWorkspaceStrategy(thread);
      const kickoffText = buildSessionRelaySuccessorPrompt({
        sourceThreadTitle: thread.title,
        handoffFileName: relaySettings.handoffFileName,
      });

      const launched = yield* threadLaunch.launch({
        commandId: CommandId.make(`server:session-relay:launch:${threadId}:${triggerRunKey}`),
        projectId: thread.projectId,
        title: successorTitle,
        titleRenamed: true,
        modelSelection: thread.modelSelection,
        runtimeMode: thread.runtimeMode,
        interactionMode: thread.interactionMode,
        workspaceStrategy,
        initialMessage: {
          messageId: MessageId.make(`relay-kickoff:${threadId}:${triggerRunKey}`),
          senderThreadId: threadId,
          text: kickoffText,
          attachments: [],
        },
        createdBy: "agent",
        creationSource: "server",
      });

      yield* updateState(threadId, (current) => markRelayDone(current, launched.threadId));

      if (relaySettings.archiveSource && thread.archivedAt === null) {
        yield* orchestrator
          .dispatch({
            type: "thread.archive",
            commandId: CommandId.make(`server:session-relay:archive:${threadId}:${triggerRunKey}`),
            threadId,
          })
          .pipe(
            Effect.catch((cause) =>
              Effect.logWarning("session relay failed to archive source thread", {
                threadId,
                successorThreadId: launched.threadId,
                cause,
              }),
            ),
          );
      }

      yield* Effect.logInfo("session relay launched successor thread", {
        sourceThreadId: threadId,
        successorThreadId: launched.threadId,
        reason: transitioned.triggerReason,
      });
    },
    (effect, threadId) =>
      effect.pipe(
        Effect.catch((cause) =>
          Effect.logWarning("session relay successor launch failed", { threadId, cause }),
        ),
      ),
  );

  const onRunCompleted = Effect.fn("SessionRelayService.onRunCompleted")(
    function* (threadId: ThreadId, completedRunId: RunId) {
      const currentSettings = yield* settingsService.getSettings;
      const relaySettings = currentSettings.sessionRelay;
      const state = yield* getState(threadId);

      // If we already dispatched the handover prompt, complete the relay once the handover run finishes.
      if (state.phase === "requested" && state.handoverMessageId !== null) {
        const records = yield* projections.getThreadRecords(threadId, ["runs"], {
          includeLatestRun: true,
        });
        const completedRun = records.runs.find((run) => run.id === completedRunId);
        if (completedRun?.userMessageId === state.handoverMessageId) {
          yield* spawnSuccessor(threadId, completedRunId);
        }
        return;
      }

      if (!relaySettings.enabled || state.phase !== "watching") return;

      const thread = yield* projections.getThread(threadId);
      const activeProviderThreadIds =
        thread.activeProviderThreadId === null ? [] : [thread.activeProviderThreadId];
      const records = yield* projections.getThreadRecords(
        threadId,
        [
          "runs",
          "messages",
          "providerThreads",
          "providerTurns",
          "runtimeRequests",
          "turnItems",
          "contextTransfers",
        ],
        {
          includeLatestRun: true,
          runStatuses: ["preparing", "starting", "running", "rolled_back"],
          providerThreadIds: activeProviderThreadIds,
          providerTurnThreadIds: activeProviderThreadIds,
          latestProviderTurnUsageOnly: true,
          runtimeRequestStatuses: ["pending"],
          contextTransferStatuses: ["pending"],
        },
      );

      const nowMs = DateTime.toEpochMillis(yield* DateTime.now);
      const trigger = evaluateSessionRelayTrigger(records, relaySettings, state, nowMs);
      if (trigger === null || trigger.runId !== completedRunId) return;

      const handoverMessageId = MessageId.make(`relay-handover:${threadId}:${completedRunId}`);
      const nextState = yield* updateState(threadId, (current) =>
        markRelayRequested(current, {
          triggerRunId: completedRunId,
          triggerReason: trigger.reason,
          handoverMessageId,
          requestedAtMs: nowMs,
        }),
      );
      if (nextState.phase !== "requested" || nextState.handoverMessageId !== handoverMessageId) {
        return;
      }

      const handoverPrompt = buildSessionRelayHandoverPrompt({
        handoffFileName: relaySettings.handoffFileName,
        reason: trigger.reason,
        usedTokens: trigger.usedTokens,
        usagePercent: trigger.usagePercent,
      });

      yield* orchestrator.dispatch({
        type: "message.dispatch",
        commandId: CommandId.make(`server:session-relay:handover:${threadId}:${completedRunId}`),
        messageId: handoverMessageId,
        threadId,
        text: handoverPrompt,
        attachments: [],
        createdBy: "agent",
        creationSource: "server",
        dispatchMode: { type: "start_immediately" },
      });

      // Fallback timer so a stalled handover turn still launches the successor after maxWaitMinutes.
      yield* FiberMap.run(
        timeoutFibers,
        threadId,
        Effect.sleep(Duration.minutes(relaySettings.maxWaitMinutes)).pipe(
          Effect.andThen(spawnSuccessor(threadId, null)),
        ),
      );
    },
    (effect, threadId) =>
      effect.pipe(
        Effect.catch((cause) =>
          Effect.logWarning("session relay evaluation skipped", { threadId, cause }),
        ),
      ),
  );

  const start = Effect.fn("SessionRelayService.start")(function* () {
    const runners = yield* FiberMap.make<ThreadId>();
    yield* forkParked(
      Stream.runForEach(orchestrator.streamDomainEvents, (event) =>
        event.type === "run.updated" && event.payload.status === "completed"
          ? FiberMap.run(runners, event.threadId, onRunCompleted(event.threadId, event.payload.id))
          : Effect.void,
      ),
    );
  });

  return { start };
});
