import {
  AuthProvidersManageScope,
  EnvironmentHttpCommonError,
  ProviderInstanceId,
  ServerRestartProviderResult,
} from "@t3tools/contracts";
import * as Console from "effect/Console";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as References from "effect/References";
import * as Schema from "effect/Schema";
import * as Argument from "effect/cli/Argument";
import * as CliError from "effect/cli/CliError";
import * as Command from "effect/cli/Command";
import * as Flag from "effect/cli/Flag";
import * as GlobalFlag from "effect/cli/GlobalFlag";

import * as EnvironmentAuth from "../auth/EnvironmentAuth.ts";
import * as ServerConfig from "../config.ts";
import { readLiveServerRuntimeState } from "../serverRuntimeState.ts";
import { authLocationFlags, type CliAuthLocationFlags, resolveCliAuthConfig } from "./config.ts";
import * as RunningServer from "./runningServer.ts";

const REQUEST_TIMEOUT = Duration.seconds(30);
const isEnvironmentHttpCommonError = Schema.is(EnvironmentHttpCommonError);
const encodeRestartResultJson = Schema.encodeEffect(
  Schema.fromJsonString(ServerRestartProviderResult),
);

const jsonFlag = Flag.Boolean("json").pipe(
  Flag.withDescription("Emit JSON instead of human-readable output."),
  Flag.withDefault(false),
);

const forceFlag = Flag.Boolean("force").pipe(
  Flag.withDescription(
    "Force immediate restart even if active turns are running on this provider.",
  ),
  Flag.withDefault(false),
);

const noRefreshFlag = Flag.Boolean("no-refresh").pipe(
  Flag.withDescription("Skip refreshing provider status and models after restarting."),
  Flag.withDefault(false),
);

function formatRestartResult(result: ServerRestartProviderResult): string {
  switch (result.status) {
    case "restarted":
      return `Restarted ${result.instanceId} runtime (released ${result.releasedCount} session${result.releasedCount === 1 ? "" : "s"}${result.refreshed ? ", refreshed" : ""}).`;
    case "scheduled_after_idle":
      return `Scheduled ${result.instanceId} runtime restart after active turn(s) finish (${result.busyThreadIds.length} busy thread${result.busyThreadIds.length === 1 ? "" : "s"}${result.releasedCount > 0 ? `, released ${result.releasedCount} idle session(s)` : ""}${result.refreshed ? ", refreshed" : ""}).`;
    case "not_running":
      return `${result.instanceId} runtime is not currently running${result.refreshed ? " (provider status refreshed)" : ""}.`;
  }
}

const runRestartProvider = Effect.fn("cli.provider.restart")(function* (input: {
  readonly flags: CliAuthLocationFlags;
  readonly instanceId: ProviderInstanceId;
  readonly force: boolean;
  readonly noRefresh: boolean;
  readonly json: boolean;
}) {
  const logLevel = yield* GlobalFlag.LogLevel;
  const config = yield* resolveCliAuthConfig(input.flags, logLevel, { quietLogs: input.json });
  const result = yield* Effect.gen(function* () {
    const { serverRuntimeStatePath } = yield* ServerConfig.ServerConfig;
    const running = yield* readLiveServerRuntimeState(serverRuntimeStatePath);
    if (Option.isNone(running)) {
      return yield* new CliError.UserError({
        cause: "server_not_running",
        userMessage:
          "No running T3 Code server found for this T3 home. Start T3 Code before restarting a provider runtime.",
      });
    }
    const { origin } = running.value;
    return yield* RunningServer.serverClient(origin, [AuthProvidersManageScope]).pipe(
      Effect.flatMap((client) =>
        client.providers.restart({
          headers: {},
          payload: {
            instanceId: input.instanceId,
            mode: input.force ? "force" : "when_idle",
            refresh: !input.noRefresh,
          },
        }),
      ),
      Effect.timeout(REQUEST_TIMEOUT),
      Effect.scoped,
      Effect.catchIf(isEnvironmentHttpCommonError, (error) =>
        Effect.fail(new CliError.UserError({ cause: error, userMessage: error.message })),
      ),
    );
  }).pipe(
    Effect.provide(
      EnvironmentAuth.layerRuntime.pipe(
        Layer.provideMerge(ServerConfig.layer(config)),
        Layer.provide(
          Layer.succeed(References.MinimumLogLevel, input.json ? "Error" : config.logLevel),
        ),
      ),
    ),
  );

  if (input.json) {
    yield* Console.log(yield* encodeRestartResultJson(result));
  } else {
    yield* Console.log(formatRestartResult(result));
  }
});

const restartProviderCommand = Command.make("restart", {
  ...authLocationFlags,
  instanceId: Argument.String("instance-id").pipe(
    Argument.withDescription("Provider instance id to restart (for example: codex, claudeAgent)."),
  ),
  force: forceFlag,
  noRefresh: noRefreshFlag,
  json: jsonFlag,
}).pipe(
  Command.withDescription(
    "Restart a provider instance's shared runtime process without restarting T3 Code.",
  ),
  Command.withHandler(({ instanceId, force, noRefresh, json, ...flags }) =>
    runRestartProvider({
      flags,
      instanceId: ProviderInstanceId.make(instanceId.trim()),
      force,
      noRefresh,
      json,
    }),
  ),
);

export const providerCommand = Command.make("provider").pipe(
  Command.withDescription("Manage running provider runtimes on this T3 Code server."),
  Command.withSubcommands([restartProviderCommand]),
);
