// @effect-diagnostics nodeBuiltinImport:off
import * as NodeCrypto from "node:crypto";
import * as NodeZlib from "node:zlib";

import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";

export type StaticCompressionEncoding = "br" | "gzip" | "identity";

export const STATIC_ASSET_CACHE_MAX_BYTES = 64 * 1024 * 1024;
export const STATIC_ASSET_CACHE_MAX_ENTRY_BYTES = 4 * 1024 * 1024;
export const STATIC_ASSET_CACHE_MIN_COMPRESS_BYTES = 1024;
export const STATIC_BROTLI_QUALITY = 5;
export const STATIC_GZIP_LEVEL = 6;

const MANIFEST_RECHECK_INTERVAL_MS = 2_000;
const VITE_HASHED_ASSET_PATTERN = /^assets\/.+-[A-Za-z0-9_-]{8}\.[^/]+$/;
const VERSIONED_PDFJS_ASSET_PATTERN = /^assets\/pdfjs-[\w.-]+\/[^/]+$/;

const COMPRESSIBLE_MIME_PREFIXES = ["text/"];
const COMPRESSIBLE_MIME_TYPES = new Set([
  "application/javascript",
  "application/ecmascript",
  "application/json",
  "application/manifest+json",
  "application/wasm",
  "application/xml",
  "image/svg+xml",
]);

export function isCompressibleStaticMime(contentType: string): boolean {
  const normalized = contentType.split(";", 1)[0]?.trim().toLowerCase() ?? "";
  if (normalized.length === 0) return false;
  if (COMPRESSIBLE_MIME_TYPES.has(normalized)) return true;
  if (COMPRESSIBLE_MIME_PREFIXES.some((prefix) => normalized.startsWith(prefix))) return true;
  return normalized.endsWith("+json") || normalized.endsWith("+xml");
}

function parseAcceptEncodingQValue(acceptEncoding: string, target: "br" | "gzip"): number {
  let matched: number | undefined;
  let wildcard: number | undefined;
  for (const rawPart of acceptEncoding.split(",")) {
    const part = rawPart.trim();
    if (!part) continue;
    const [rawCoding = "", ...params] = part.split(";");
    const coding = rawCoding.trim().toLowerCase();
    let q = 1;
    for (const param of params) {
      const [key, value] = param.split("=");
      if (key?.trim().toLowerCase() === "q" && value !== undefined) {
        const parsed = Number.parseFloat(value.trim());
        q = Number.isFinite(parsed) ? Math.max(0, Math.min(1, parsed)) : 0;
      }
    }
    if (coding === target) matched = q;
    else if (coding === "*") wildcard = q;
  }
  return matched ?? wildcard ?? 0;
}

export function selectStaticEncoding(
  acceptEncoding: string | undefined,
  contentType: string,
  rawByteLength: number,
): StaticCompressionEncoding {
  if (
    !acceptEncoding ||
    rawByteLength < STATIC_ASSET_CACHE_MIN_COMPRESS_BYTES ||
    !isCompressibleStaticMime(contentType)
  ) {
    return "identity";
  }
  const brQ = parseAcceptEncodingQValue(acceptEncoding, "br");
  const gzipQ = parseAcceptEncodingQValue(acceptEncoding, "gzip");
  if (brQ <= 0 && gzipQ <= 0) return "identity";
  return brQ >= gzipQ ? "br" : "gzip";
}

function compressBytes(
  raw: Uint8Array,
  encoding: StaticCompressionEncoding,
): Promise<Uint8Array> {
  if (encoding === "identity") {
    return Promise.resolve(raw);
  }
  return new Promise<Uint8Array>((resolve, reject) => {
    if (encoding === "br") {
      NodeZlib.brotliCompress(
        raw,
        {
          params: {
            [NodeZlib.constants.BROTLI_PARAM_QUALITY]: STATIC_BROTLI_QUALITY,
            [NodeZlib.constants.BROTLI_PARAM_SIZE_HINT]: raw.byteLength,
          },
        },
        (error, result) => {
          if (error) reject(error);
          else resolve(new Uint8Array(result.buffer, result.byteOffset, result.byteLength));
        },
      );
      return;
    }
    NodeZlib.gzip(raw, { level: STATIC_GZIP_LEVEL }, (error, result) => {
      if (error) reject(error);
      else resolve(new Uint8Array(result.buffer, result.byteOffset, result.byteLength));
    });
  });
}

export interface StaticAssetCacheEntry {
  readonly bytes: Uint8Array;
  readonly encoding: StaticCompressionEncoding;
  readonly rawSize: number;
  readonly contentType: string;
  readonly etag?: string | undefined;
  readonly lastModified?: string | undefined;
  readonly immutable: boolean;
}

export class StaticAssetCache {
  private readonly entries = new Map<string, StaticAssetCacheEntry>();
  private readonly immutableIndex = new Map<string, string>();
  private readonly inFlight = new Map<string, Promise<StaticAssetCacheEntry>>();
  private readonly maxBytes: number;
  private readonly maxEntryBytes: number;
  private totalBytes = 0;

  constructor(
    maxBytes = STATIC_ASSET_CACHE_MAX_BYTES,
    maxEntryBytes = STATIC_ASSET_CACHE_MAX_ENTRY_BYTES,
  ) {
    this.maxBytes = maxBytes;
    this.maxEntryBytes = maxEntryBytes;
  }

  get byteLength(): number {
    return this.totalBytes;
  }

  get size(): number {
    return this.entries.size;
  }

  clear(): void {
    this.entries.clear();
    this.immutableIndex.clear();
    this.inFlight.clear();
    this.totalBytes = 0;
  }

  get(key: string): StaticAssetCacheEntry | undefined {
    const existing = this.entries.get(key);
    if (!existing) return undefined;
    this.entries.delete(key);
    this.entries.set(key, existing);
    return existing;
  }

  getImmutable(
    filePath: string,
    acceptEncoding: string | undefined,
  ): StaticAssetCacheEntry | undefined {
    // Check preferred encoding first so br/gzip/identity variants stay independent.
    const candidates: StaticCompressionEncoding[] = [];
    if (acceptEncoding) {
      const brQ = parseAcceptEncodingQValue(acceptEncoding, "br");
      const gzipQ = parseAcceptEncodingQValue(acceptEncoding, "gzip");
      if (brQ > 0 && brQ >= gzipQ) {
        candidates.push("br");
        if (gzipQ > 0) candidates.push("gzip");
      } else if (gzipQ > 0) {
        candidates.push("gzip");
        if (brQ > 0) candidates.push("br");
      }
    }
    candidates.push("identity");

    for (const encoding of candidates) {
      const cacheKey = this.immutableIndex.get(`${filePath}\0${encoding}`);
      if (!cacheKey) continue;
      const entry = this.get(cacheKey);
      if (entry) {
        // Ensure a compressible asset only returns identity if the client actually wanted identity
        // or the file itself wasn't eligible for compression.
        if (
          encoding === "identity" &&
          selectStaticEncoding(acceptEncoding, entry.contentType, entry.rawSize) !== "identity"
        ) {
          return undefined;
        }
        return entry;
      }
      this.immutableIndex.delete(`${filePath}\0${encoding}`);
    }
    return undefined;
  }

  set(key: string, entry: StaticAssetCacheEntry, immutableFilePath?: string): void {
    const entrySize = entry.bytes.byteLength;
    if (entrySize > this.maxEntryBytes || entrySize > this.maxBytes) {
      return;
    }
    const previous = this.entries.get(key);
    if (previous) {
      this.totalBytes -= previous.bytes.byteLength;
      this.entries.delete(key);
    }
    while (this.totalBytes + entrySize > this.maxBytes && this.entries.size > 0) {
      const oldestKey = this.entries.keys().next().value;
      if (oldestKey === undefined) break;
      const oldest = this.entries.get(oldestKey);
      this.entries.delete(oldestKey);
      if (oldest) {
        this.totalBytes -= oldest.bytes.byteLength;
      }
    }
    this.entries.set(key, entry);
    this.totalBytes += entrySize;
    if (entry.immutable && immutableFilePath) {
      this.immutableIndex.set(`${immutableFilePath}\0${entry.encoding}`, key);
    }
  }

  getOrCompress(input: {
    readonly key: string;
    readonly encoding: StaticCompressionEncoding;
    readonly contentType: string;
    readonly rawSize: number;
    readonly etag?: string | undefined;
    readonly lastModified?: string | undefined;
    readonly immutable: boolean;
    readonly immutableFilePath?: string | undefined;
    readonly loadRaw: () => Promise<Uint8Array>;
  }): Promise<StaticAssetCacheEntry> {
    const cached = this.get(input.key);
    if (cached) return Promise.resolve(cached);

    const existingPromise = this.inFlight.get(input.key);
    if (existingPromise) return existingPromise;

    const work = (async () => {
      const raw = await input.loadRaw();
      const effectiveEncoding = selectStaticEncoding(
        input.encoding === "identity" ? undefined : input.encoding,
        input.contentType,
        raw.byteLength,
      );
      const compressed = await compressBytes(raw, effectiveEncoding);
      // Never serve a compressed payload larger than the raw input.
      const useCompressed =
        effectiveEncoding !== "identity" && compressed.byteLength < raw.byteLength;
      const entry: StaticAssetCacheEntry = {
        bytes: useCompressed ? compressed : raw,
        encoding: useCompressed ? effectiveEncoding : "identity",
        rawSize: raw.byteLength,
        contentType: input.contentType,
        etag: input.etag,
        lastModified: input.lastModified,
        immutable: input.immutable,
      };
      this.set(input.key, entry, input.immutableFilePath);
      return entry;
    })();

    this.inFlight.set(input.key, work);
    void work.finally(() => {
      if (this.inFlight.get(input.key) === work) {
        this.inFlight.delete(input.key);
      }
    });
    return work;
  }
}

export function hashStaticContent(bytes: Uint8Array): string {
  return NodeCrypto.createHash("sha256").update(bytes).digest("base64url").slice(0, 16);
}

const decodeBuildManifest = Schema.decodeUnknownEffect(
  Schema.fromJsonString(
    Schema.Record(
      Schema.String,
      Schema.Struct({
        file: Schema.String,
        css: Schema.optional(Schema.Array(Schema.String)),
        assets: Schema.optional(Schema.Array(Schema.String)),
      }),
    ),
  ),
);

export interface BuildManifestSnapshot {
  readonly hasViteManifest: boolean;
  readonly listedAssets: ReadonlySet<string>;
  readonly isImmutable: (relativePath: string) => boolean;
}

const EMPTY_MANIFEST_SNAPSHOT: BuildManifestSnapshot = {
  hasViteManifest: false,
  listedAssets: new Set(),
  isImmutable: () => false,
};

function makeManifestSnapshot(listedAssets: ReadonlySet<string>): BuildManifestSnapshot {
  return {
    hasViteManifest: true,
    listedAssets,
    isImmutable: (relativePath: string) =>
      listedAssets.has(relativePath) ||
      VITE_HASHED_ASSET_PATTERN.test(relativePath) ||
      VERSIONED_PDFJS_ASSET_PATTERN.test(relativePath),
  };
}

interface CachedManifestRecord {
  mtimeMs: number | null;
  checkedAt: number;
  snapshot: BuildManifestSnapshot;
}

export class StaticBuildManifestCache {
  private readonly byRoot = new Map<string, CachedManifestRecord>();
  private readonly onManifestChanged?: (() => void) | undefined;

  constructor(onManifestChanged?: () => void) {
    this.onManifestChanged = onManifestChanged;
  }

  readonly getSnapshot = Effect.fn("StaticBuildManifestCache.getSnapshot")(function* (
    this: StaticBuildManifestCache,
    staticRoot: string,
  ) {
    const now = yield* Clock.currentTimeMillis;
    const cached = this.byRoot.get(staticRoot);
    if (cached && now - cached.checkedAt < MANIFEST_RECHECK_INTERVAL_MS) {
      return cached.snapshot;
    }

    const fileSystem = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const manifestPath = path.join(staticRoot, ".vite", "manifest.json");
    const info = yield* fileSystem.stat(manifestPath).pipe(Effect.orElseSucceed(() => null));
    const mtimeMs =
      info?.type === "File"
        ? Option.match(info.mtime, {
            onNone: () => 0,
            onSome: (date) => date.getTime(),
          })
        : null;

    if (cached && cached.mtimeMs === mtimeMs) {
      cached.checkedAt = now;
      return cached.snapshot;
    }

    if (cached) {
      this.onManifestChanged?.();
    }

    if (mtimeMs === null) {
      const record: CachedManifestRecord = {
        mtimeMs: null,
        checkedAt: now,
        snapshot: EMPTY_MANIFEST_SNAPSHOT,
      };
      this.byRoot.set(staticRoot, record);
      return EMPTY_MANIFEST_SNAPSHOT;
    }

    const snapshot = yield* fileSystem.readFileString(manifestPath).pipe(
      Effect.flatMap(decodeBuildManifest),
      Effect.map((manifest) =>
        makeManifestSnapshot(
          new Set(
            Object.values(manifest).flatMap((entry) => [
              entry.file,
              ...(entry.css ?? []),
              ...(entry.assets ?? []),
            ]),
          ),
        ),
      ),
      Effect.orElseSucceed(() => EMPTY_MANIFEST_SNAPSHOT),
    );
    this.byRoot.set(staticRoot, {
      mtimeMs,
      checkedAt: now,
      snapshot,
    });
    return snapshot;
  });
}
