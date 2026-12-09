import {
  NonNegativeInt,
  TrimmedNonEmptyString,
  UsageDay,
  UsageProviderKind,
  UsageTokenTotals,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

export const IMPORTED_USAGE_HISTORY_FILE_NAME = "usage-imported-history.json";
export const IMPORTED_USAGE_HISTORY_PATH_ENV = "T3CODE_USAGE_IMPORTED_HISTORY_PATH";

export const ImportedUsageEntry = Schema.Struct({
  day: UsageDay,
  provider: UsageProviderKind,
  model: TrimmedNonEmptyString,
  requests: Schema.optional(NonNegativeInt),
  totals: UsageTokenTotals,
});
export type ImportedUsageEntry = typeof ImportedUsageEntry.Type;

export const ImportedUsageArchive = Schema.Struct({
  version: Schema.Literal(1),
  sourceId: TrimmedNonEmptyString,
  label: Schema.optional(TrimmedNonEmptyString),
  importedAt: Schema.optional(TrimmedNonEmptyString),
  excludeLiveBeforeMs: Schema.optional(Schema.Number),
  distinctSessionsByProvider: Schema.optional(Schema.Record(Schema.String, NonNegativeInt)),
  entries: Schema.Array(ImportedUsageEntry),
});
export type ImportedUsageArchive = typeof ImportedUsageArchive.Type;

const decodeImportedArchive = Schema.decodeUnknownOption(
  Schema.fromJsonString(ImportedUsageArchive),
);

export function importedDayToTimestampMs(day: string): number {
  // Noon UTC resolves to the identical calendar date in every major timezone (UTC-11..UTC+11).
  return Date.parse(`${day}T12:00:00Z`);
}

export function importedSourcePath(sourceId: string, provider: UsageProviderKind): string {
  return `imported:${sourceId}/${provider}`;
}

export function makeImportedHistoryLoader(fileSystem: FileSystem.FileSystem, filePath: string) {
  let cached: {
    readonly mtimeMs: number;
    readonly size: number;
    readonly archive: ImportedUsageArchive | null;
  } | null = null;

  return Effect.gen(function* () {
    const statResult = yield* fileSystem.stat(filePath).pipe(
      Effect.map((info) => ({
        mtimeMs: Option.match(info.mtime, {
          onNone: () => 0,
          onSome: (date) => date.getTime(),
        }),
        size: Number(info.size),
      })),
      Effect.catchIf(
        (error) => error.reason._tag === "NotFound",
        () => Effect.succeed(null),
      ),
      Effect.catchCause(() => Effect.succeed(null)),
    );
    if (statResult === null) {
      cached = null;
      return null;
    }
    if (
      cached !== null &&
      cached.mtimeMs === statResult.mtimeMs &&
      cached.size === statResult.size
    ) {
      return cached.archive;
    }
    const raw = yield* fileSystem
      .readFileString(filePath)
      .pipe(Effect.catchCause(() => Effect.succeed(null)));
    if (raw === null) {
      cached = { ...statResult, archive: null };
      return null;
    }
    const decoded = decodeImportedArchive(raw);
    const archive = Option.isSome(decoded) ? decoded.value : null;
    cached = { ...statResult, archive };
    return archive;
  });
}
