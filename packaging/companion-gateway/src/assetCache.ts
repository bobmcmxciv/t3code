import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import type { T3EnvironmentConfig } from "./config";
import { fetchEnvUpstream, hasNodeLink } from "./nodeLink";

const DATA_DIR = process.env.COMPANION_DATA_DIR || path.resolve(process.cwd(), "data");
const CACHE_DIR = path.join(DATA_DIR, "asset-cache");
const CDN_OSS_CONFIG_PATH =
  process.env.T3_CDN_OSS_CONFIG || path.resolve(process.cwd(), "cdn-oss.json");
const MAX_SINGLE_ASSET_BYTES = 200 * 1024 * 1024;
const MAX_TOTAL_CACHE_BYTES = 2 * 1024 * 1024 * 1024;
const PRUNE_TARGET_BYTES = 1536 * 1024 * 1024;
const MAX_VERIFIED_PATHS = 32;
const HEAD_TIMEOUT_MS = 10_000;
const OSS_UPLOAD_TIMEOUT_MS = 60_000;
const PRUNE_MIN_INTERVAL_MS = 60_000;

interface CdnOssConfig {
  enabled: boolean;
  ossBucket: string;
  ossEndpoint: string;
  ossAccessKeyId: string;
  ossAccessKeySecret: string;
  cdnBaseUrl: string;
  cdnAuthKey: string;
  cdnAuthTtlSec: number;
}

let cdnOssConfigLoaded = false;
let cachedCdnOssConfig: CdnOssConfig | null = null;

function getCdnOssConfig(): CdnOssConfig | null {
  if (cdnOssConfigLoaded) return cachedCdnOssConfig;
  cdnOssConfigLoaded = true;
  try {
    if (!fs.existsSync(CDN_OSS_CONFIG_PATH)) return null;
    const raw = JSON.parse(fs.readFileSync(CDN_OSS_CONFIG_PATH, "utf8")) as Partial<CdnOssConfig>;
    if (raw.enabled === false) return null;
    if (
      raw.ossBucket &&
      raw.ossEndpoint &&
      raw.ossAccessKeyId &&
      raw.ossAccessKeySecret &&
      raw.cdnBaseUrl &&
      raw.cdnAuthKey
    ) {
      cachedCdnOssConfig = {
        enabled: true,
        ossBucket: raw.ossBucket,
        ossEndpoint: raw.ossEndpoint.replace(/\/+$/, ""),
        ossAccessKeyId: raw.ossAccessKeyId,
        ossAccessKeySecret: raw.ossAccessKeySecret,
        cdnBaseUrl: raw.cdnBaseUrl.replace(/\/+$/, ""),
        cdnAuthKey: raw.cdnAuthKey,
        cdnAuthTtlSec: typeof raw.cdnAuthTtlSec === "number" && raw.cdnAuthTtlSec > 0 ? raw.cdnAuthTtlSec : 300,
      };
    }
  } catch (err) {
    console.warn(`[asset-cache] Failed to load ${CDN_OSS_CONFIG_PATH}:`, err);
  }
  return cachedCdnOssConfig;
}

export interface ParsedSignedAsset {
  canonicalId: string;
  diskKey: string;
  expiresAt: number;
  filename: string;
}

interface AssetDiskMeta {
  canonicalId: string;
  contentType: string;
  cacheControl: string;
  etag?: string;
  lastModified?: string;
  size: number;
  verifiedPaths: Record<string, number>;
  ossObjectPath?: string;
  updatedAt: number;
  lastAccessAt: number;
}

interface InFlightResult {
  ok: boolean;
  pathname: string;
  meta?: AssetDiskMeta;
}

const inFlight = new Map<string, Promise<InFlightResult>>();
let cacheDirReady = false;
let lastPruneAt = 0;
let pruneRunning = false;

function ensureCacheDir(): void {
  if (cacheDirReady) return;
  fs.mkdirSync(CACHE_DIR, { recursive: true });
  cacheDirReady = true;
}

export function isBulkAssetPath(pathname: string): boolean {
  return pathname.startsWith("/api/assets/") || pathname.startsWith("/api/attachments/upload/");
}

export function parseSignedAssetPath(envId: string, pathname: string): ParsedSignedAsset | null {
  const m = pathname.match(/^\/api\/assets\/([A-Za-z0-9_-]+)\.([A-Za-z0-9_-]+)\/(.+)$/);
  if (!m) return null;
  const payloadB64 = m[1]!;
  const filename = m[3]!;
  let payload: Record<string, unknown>;
  try {
    const jsonText = Buffer.from(payloadB64, "base64url").toString("utf8");
    payload = JSON.parse(jsonText) as Record<string, unknown>;
  } catch {
    return null;
  }
  const kind = typeof payload.kind === "string" ? payload.kind : "unknown";
  const expiresAt = typeof payload.expiresAt === "number" && Number.isFinite(payload.expiresAt) ? payload.expiresAt : 0;

  let canonicalId: string;
  if (kind === "attachment" && typeof payload.attachmentId === "string" && payload.attachmentId) {
    canonicalId = `attachment:${payload.attachmentId}`;
  } else if (kind === "media-file" || kind === "media-file-exact") {
    const p =
      (typeof payload.filePath === "string" && payload.filePath) ||
      (typeof payload.path === "string" && payload.path) ||
      (typeof payload.relativePath === "string" && payload.relativePath) ||
      filename;
    const inode = typeof payload.inode === "string" || typeof payload.inode === "number" ? `:${payload.inode}` : "";
    canonicalId = `media:${p}${inode}`;
  } else if (kind === "project-favicon") {
    const root = typeof payload.workspaceRoot === "string" ? payload.workspaceRoot : "";
    const rel = typeof payload.relativePath === "string" ? payload.relativePath : filename;
    canonicalId = `favicon:${root}:${rel}`;
  } else {
    canonicalId = `${kind}:${filename}`;
  }

  const diskKey = crypto.createHash("sha256").update(`${envId}:${canonicalId}`).digest("hex");
  return { canonicalId, diskKey, expiresAt, filename };
}

function assetPaths(diskKey: string): { binPath: string; metaPath: string } {
  return {
    binPath: path.join(CACHE_DIR, `${diskKey}.bin`),
    metaPath: path.join(CACHE_DIR, `${diskKey}.meta.json`),
  };
}

function readDiskMeta(diskKey: string): { binPath: string; meta: AssetDiskMeta } | null {
  const { binPath, metaPath } = assetPaths(diskKey);
  try {
    if (!fs.existsSync(binPath) || !fs.existsSync(metaPath)) return null;
    const raw = fs.readFileSync(metaPath, "utf8");
    const meta = JSON.parse(raw) as AssetDiskMeta;
    if (!meta || typeof meta.size !== "number" || meta.size < 0) return null;
    const st = fs.statSync(binPath);
    if (st.size !== meta.size) return null;
    return { binPath, meta };
  } catch {
    return null;
  }
}

function writeDiskMeta(diskKey: string, meta: AssetDiskMeta): void {
  ensureCacheDir();
  const { metaPath } = assetPaths(diskKey);
  const now = Date.now();
  // Prune expired verifiedPaths and cap size
  const entries = Object.entries(meta.verifiedPaths || {}).filter(([, exp]) => exp > now);
  entries.sort((a, b) => b[1] - a[1]);
  meta.verifiedPaths = Object.fromEntries(entries.slice(0, MAX_VERIFIED_PATHS));
  const tmpPath = `${metaPath}.tmp.${crypto.randomBytes(4).toString("hex")}`;
  fs.writeFileSync(tmpPath, JSON.stringify(meta), "utf8");
  fs.renameSync(tmpPath, metaPath);
}

function maybePruneDiskCache(): void {
  const now = Date.now();
  if (pruneRunning || now - lastPruneAt < PRUNE_MIN_INTERVAL_MS) return;
  pruneRunning = true;
  lastPruneAt = now;
  queueMicrotask(() => {
    try {
      ensureCacheDir();
      const files = fs.readdirSync(CACHE_DIR).filter((f) => f.endsWith(".bin"));
      const items: Array<{ key: string; size: number; atime: number }> = [];
      let total = 0;
      for (const f of files) {
        const key = f.slice(0, -4);
        const { binPath, metaPath } = assetPaths(key);
        try {
          const st = fs.statSync(binPath);
          let atime = st.mtimeMs;
          try {
            const m = JSON.parse(fs.readFileSync(metaPath, "utf8")) as Partial<AssetDiskMeta>;
            if (typeof m.lastAccessAt === "number") atime = m.lastAccessAt;
          } catch {}
          items.push({ key, size: st.size, atime });
          total += st.size;
        } catch {}
      }
      if (total > MAX_TOTAL_CACHE_BYTES) {
        items.sort((a, b) => a.atime - b.atime);
        for (const item of items) {
          if (total <= PRUNE_TARGET_BYTES) break;
          const { binPath, metaPath } = assetPaths(item.key);
          try { fs.unlinkSync(binPath); } catch {}
          try { fs.unlinkSync(metaPath); } catch {}
          total -= item.size;
        }
      }
    } catch {
      // ignore prune failures
    } finally {
      pruneRunning = false;
    }
  });
}

/**
 * Fetches from the dedicated bulk data-plane upstream (`env.assetUpstreamUrl`) when configured
 * and not using node-link; falls back to `env.upstreamUrl` only on transport/connection failure.
 */
export async function fetchBulkUpstream(
  env: T3EnvironmentConfig,
  pathAndQuery: string,
  init: {
    method?: string;
    headers?: HeadersInit;
    body?: BodyInit | null;
    signal?: AbortSignal;
    redirect?: RequestRedirect;
  },
): Promise<Response> {
  const normalizedPath = pathAndQuery.startsWith("/") ? pathAndQuery : `/${pathAndQuery}`;
  if (env.assetUpstreamUrl && !hasNodeLink(env.id)) {
    const targetUrl = new URL(normalizedPath, env.assetUpstreamUrl).toString();
    try {
      return await fetch(targetUrl, {
        method: init.method,
        headers: init.headers,
        body: init.body,
        signal: init.signal,
        redirect: init.redirect ?? "manual",
      });
    } catch (err) {
      // Do not fall back if caller aborted or if a streaming body was already consumed
      if (init.signal?.aborted || (init.body && typeof (init.body as ReadableStream).getReader === "function")) {
        throw err;
      }
      console.warn(
        `[asset-cache] ${env.id} bulk upstream ${env.assetUpstreamUrl} failed (${err instanceof Error ? err.message : err}), falling back to ${env.upstreamUrl}`,
      );
    }
  }
  return fetchEnvUpstream(env, normalizedPath, init);
}

function parseSingleRange(rangeHeader: string, totalSize: number): { start: number; end: number } | "invalid" {
  const m = rangeHeader.trim().match(/^bytes=(\d*)-(\d*)$/i);
  if (!m) return "invalid";
  const startStr = m[1]!;
  const endStr = m[2]!;
  if (!startStr && !endStr) return "invalid";
  if (!startStr) {
    const suffix = Number(endStr);
    if (!Number.isFinite(suffix) || suffix <= 0) return "invalid";
    const start = Math.max(0, totalSize - suffix);
    return { start, end: totalSize - 1 };
  }
  const start = Number(startStr);
  const end = endStr ? Math.min(Number(endStr), totalSize - 1) : totalSize - 1;
  if (!Number.isFinite(start) || !Number.isFinite(end) || start < 0 || start >= totalSize || end < start) {
    return "invalid";
  }
  return { start, end };
}

function sanitizeObjectFilename(rawFilename: string): string {
  const base = path.basename(rawFilename || "asset.bin");
  const cleaned = base.replace(/[^A-Za-z0-9._-]/g, "_").replace(/^_+/, "").slice(0, 100);
  return cleaned || "asset.bin";
}

function buildOssObjectPath(diskKey: string, meta: AssetDiskMeta, filename: string): string {
  const verSeed = `${meta.etag || ""}:${meta.size}`;
  const ver = crypto.createHash("sha256").update(verSeed).digest("hex").slice(0, 10);
  const safeName = sanitizeObjectFilename(filename);
  return `/obj/${diskKey}/${ver}/${safeName}`;
}

export function buildCdnSignedUrl(cfg: CdnOssConfig, objectPath: string, nowSec = Math.floor(Date.now() / 1000)): string {
  const normalizedPath = objectPath.startsWith("/") ? objectPath : `/${objectPath}`;
  const rand = crypto.randomBytes(6).toString("hex");
  const uid = "0";
  const signInput = `${normalizedPath}-${nowSec}-${rand}-${uid}-${cfg.cdnAuthKey}`;
  const md5 = crypto.createHash("md5").update(signInput).digest("hex");
  return `${cfg.cdnBaseUrl}${normalizedPath}?auth_key=${nowSec}-${rand}-${uid}-${md5}`;
}

const ossUploadsInFlight = new Map<string, Promise<string | null>>();

async function ensureUploadedToOss(
  diskKey: string,
  binPath: string,
  meta: AssetDiskMeta,
  filename: string,
): Promise<string | null> {
  const cfg = getCdnOssConfig();
  if (!cfg) return null;
  if (meta.ossObjectPath) return meta.ossObjectPath;

  const objectPath = buildOssObjectPath(diskKey, meta, filename);
  const existingFlight = ossUploadsInFlight.get(objectPath);
  if (existingFlight) return existingFlight;

  const task = (async (): Promise<string | null> => {
    try {
      const contentType = meta.contentType || "application/octet-stream";
      const dateStr = new Date().toUTCString();
      const canonicalResource = `/${cfg.ossBucket}${objectPath}`;
      const stringToSign = `PUT\n\n${contentType}\n${dateStr}\n${canonicalResource}`;
      const signature = crypto
        .createHmac("sha1", cfg.ossAccessKeySecret)
        .update(stringToSign)
        .digest("base64");

      const fileBody = Bun.file(binPath);
      const putUrl = `${cfg.ossEndpoint}${objectPath}`;
      const res = await fetch(putUrl, {
        method: "PUT",
        headers: {
          Date: dateStr,
          "Content-Type": contentType,
          "Content-Length": String(fileBody.size),
          "Cache-Control": "public, max-age=31536000, immutable",
          Authorization: `OSS ${cfg.ossAccessKeyId}:${signature}`,
        },
        body: fileBody,
        signal: AbortSignal.timeout(OSS_UPLOAD_TIMEOUT_MS),
      });
      if (!res.ok) {
        const errText = await res.text().catch(() => "");
        console.warn(`[asset-cache] OSS PUT ${objectPath} failed HTTP ${res.status}: ${errText.slice(0, 200)}`);
        return null;
      }
      meta.ossObjectPath = objectPath;
      try {
        writeDiskMeta(diskKey, meta);
      } catch {}
      return objectPath;
    } catch (err) {
      console.warn(
        `[asset-cache] OSS PUT ${objectPath} error: ${err instanceof Error ? err.message : String(err)}`,
      );
      return null;
    } finally {
      ossUploadsInFlight.delete(objectPath);
    }
  })();

  ossUploadsInFlight.set(objectPath, task);
  return task;
}

async function serveCachedOrRedirect(
  req: Request,
  diskKey: string,
  binPath: string,
  meta: AssetDiskMeta,
  filename: string,
  cacheHeader: string,
): Promise<Response> {
  const cfg = getCdnOssConfig();
  const bypassCdn = req.headers.get("x-t3-bypass-cdn") === "1";
  // Redirect GET requests (when CDN+OSS is configured and not bypassed) to short-lived signed CDN URL
  if (cfg && req.method === "GET" && !bypassCdn) {
    const objectPath = await ensureUploadedToOss(diskKey, binPath, meta, filename);
    if (objectPath) {
      const signedUrl = buildCdnSignedUrl(cfg, objectPath);
      return new Response(null, {
        status: 302,
        headers: {
          location: signedUrl,
          "cache-control": "private, no-store",
          "access-control-allow-origin": "*",
          "access-control-expose-headers": "Location, X-T3-Asset-Cache",
          "x-t3-asset-cache": `CDN-${cacheHeader}`,
        },
      });
    }
  }
  return serveFromDisk(req, binPath, meta, cacheHeader);
}

function serveFromDisk(
  req: Request,
  binPath: string,
  meta: AssetDiskMeta,
  cacheHeader: string,
): Response {
  const headers = new Headers({
    "content-type": meta.contentType || "application/octet-stream",
    "cache-control": meta.cacheControl || "private, max-age=3600",
    "accept-ranges": "bytes",
    "x-content-type-options": "nosniff",
    "access-control-allow-origin": "*",
    "x-t3-asset-cache": cacheHeader,
  });
  if (meta.etag) headers.set("etag", meta.etag);
  if (meta.lastModified) headers.set("last-modified", meta.lastModified);

  const ifNoneMatch = req.headers.get("if-none-match")?.trim();
  if (meta.etag && ifNoneMatch && (ifNoneMatch === meta.etag || ifNoneMatch === "*")) {
    return new Response(null, { status: 304, headers });
  }

  if (req.method === "HEAD") {
    headers.set("content-length", String(meta.size));
    return new Response(null, { status: 200, headers });
  }

  const rangeHeader = req.headers.get("range");
  if (rangeHeader && meta.size > 0) {
    const parsedRange = parseSingleRange(rangeHeader, meta.size);
    if (parsedRange === "invalid") {
      headers.set("content-range", `bytes */${meta.size}`);
      return new Response(null, { status: 416, headers });
    }
    const { start, end } = parsedRange;
    headers.set("content-range", `bytes ${start}-${end}/${meta.size}`);
    headers.set("content-length", String(end - start + 1));
    return new Response(Bun.file(binPath).slice(start, end + 1), { status: 206, headers });
  }

  headers.set("content-length", String(meta.size));
  return new Response(Bun.file(binPath), { status: 200, headers });
}

function buildPassthroughHeaders(upstreamRes: Response, cacheTag?: string): Headers {
  const out = new Headers();
  for (const [k, v] of upstreamRes.headers.entries()) {
    const lk = k.toLowerCase();
    if (
      lk === "transfer-encoding" ||
      lk === "connection" ||
      lk === "keep-alive" ||
      lk === "content-encoding" ||
      lk === "content-length"
    ) {
      continue;
    }
    out.append(k, v);
  }
  if (cacheTag) out.set("x-t3-asset-cache", cacheTag);
  return out;
}

async function revalidateWithHead(
  env: T3EnvironmentConfig,
  pathAndQuery: string,
  upstreamHeaders: Headers,
): Promise<Response> {
  const headHeaders = new Headers(upstreamHeaders);
  headHeaders.delete("range");
  headHeaders.delete("if-none-match");
  headHeaders.delete("if-modified-since");
  return fetchBulkUpstream(env, pathAndQuery, {
    method: "HEAD",
    headers: headHeaders,
    signal: AbortSignal.timeout(HEAD_TIMEOUT_MS),
    redirect: "manual",
  });
}

async function fetchAndStoreOnDisk(
  env: T3EnvironmentConfig,
  parsed: ParsedSignedAsset,
  pathname: string,
  pathAndQuery: string,
  upstreamHeaders: Headers,
): Promise<{ cached?: { binPath: string; meta: AssetDiskMeta }; directResponse?: Response }> {
  const fetchHeaders = new Headers(upstreamHeaders);
  fetchHeaders.delete("range");
  fetchHeaders.delete("if-none-match");
  fetchHeaders.delete("if-modified-since");

  const upstreamRes = await fetchBulkUpstream(env, pathAndQuery, {
    method: "GET",
    headers: fetchHeaders,
    signal: AbortSignal.timeout(180_000),
    redirect: "manual",
  });

  if (upstreamRes.status !== 200 || !upstreamRes.body) {
    return {
      directResponse: new Response(upstreamRes.body, {
        status: upstreamRes.status,
        headers: buildPassthroughHeaders(upstreamRes, "BYPASS-STATUS"),
      }),
    };
  }

  const declaredLen = Number(upstreamRes.headers.get("content-length") || "0");
  if (declaredLen > MAX_SINGLE_ASSET_BYTES) {
    return {
      directResponse: new Response(upstreamRes.body, {
        status: 200,
        headers: buildPassthroughHeaders(upstreamRes, "BYPASS-SIZE"),
      }),
    };
  }

  ensureCacheDir();
  const { binPath } = assetPaths(parsed.diskKey);
  const tmpBin = `${binPath}.tmp.${crypto.randomBytes(4).toString("hex")}`;
  const writer = fs.createWriteStream(tmpBin);
  const reader = upstreamRes.body.getReader();
  let written = 0;

  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value || value.byteLength === 0) continue;
      written += value.byteLength;
      if (written > MAX_SINGLE_ASSET_BYTES) {
        await reader.cancel().catch(() => {});
        writer.destroy();
        try { fs.unlinkSync(tmpBin); } catch {}
        throw new Error("asset exceeded MAX_SINGLE_ASSET_BYTES while streaming");
      }
      if (!writer.write(value)) {
        await new Promise<void>((resolve, reject) => {
          writer.once("drain", resolve);
          writer.once("error", reject);
        });
      }
    }
    await new Promise<void>((resolve, reject) => {
      writer.end((err?: Error | null) => (err ? reject(err) : resolve()));
    });
  } catch (err) {
    writer.destroy();
    try { fs.unlinkSync(tmpBin); } catch {}
    throw err;
  } finally {
    reader.releaseLock();
  }

  fs.renameSync(tmpBin, binPath);

  const now = Date.now();
  const exp = parsed.expiresAt > now ? parsed.expiresAt : now + 3600_000;
  const existing = readDiskMeta(parsed.diskKey);
  const verifiedPaths: Record<string, number> = existing ? { ...existing.meta.verifiedPaths } : {};
  verifiedPaths[pathname] = exp;

  const meta: AssetDiskMeta = {
    canonicalId: parsed.canonicalId,
    contentType: upstreamRes.headers.get("content-type") || "application/octet-stream",
    cacheControl: upstreamRes.headers.get("cache-control") || "private, max-age=3600",
    etag: upstreamRes.headers.get("etag") || undefined,
    lastModified: upstreamRes.headers.get("last-modified") || undefined,
    size: written,
    verifiedPaths,
    updatedAt: now,
    lastAccessAt: now,
  };
  writeDiskMeta(parsed.diskKey, meta);
  maybePruneDiskCache();
  return { cached: { binPath, meta } };
}

/**
 * Serves `/api/assets/<signed-token>/<filename>` with:
 * 1. Dedicated bulk tunnel routing (`env.assetUpstreamUrl`), isolating control-plane tunnel.
 * 2. ECS disk-backed cache keyed by canonical asset identity (survives rotating `expiresAt` tokens).
 * 3. Mandatory upstream 0-byte `HEAD` signature + ETag revalidation when a new token arrives for a cached asset.
 * 4. In-flight singleflight deduplication so concurrent clients trigger only one upstream transfer.
 */
export async function proxySignedAsset(
  req: Request,
  env: T3EnvironmentConfig,
  upstreamHeaders: Headers,
): Promise<Response | null> {
  if (req.method !== "GET" && req.method !== "HEAD") return null;
  const url = new URL(req.url);
  const parsed = parseSignedAssetPath(env.id, url.pathname);
  if (!parsed) return null;

  const pathname = url.pathname;
  const pathAndQuery = url.pathname + url.search;
  const now = Date.now();

  // 1. Check disk cache
  const diskHit = readDiskMeta(parsed.diskKey);
  if (diskHit) {
    const { binPath, meta } = diskHit;
    const verifiedExp = meta.verifiedPaths?.[pathname];
    if (typeof verifiedExp === "number" && now < verifiedExp) {
      if (now - meta.lastAccessAt > 60_000) {
        meta.lastAccessAt = now;
        try { writeDiskMeta(parsed.diskKey, meta); } catch {}
      }
      return await serveCachedOrRedirect(req, parsed.diskKey, binPath, meta, parsed.filename, "HIT");
    }

    // New/rotated expiresAt token for an already-cached asset:
    // validate signature & freshness with a 0-byte HEAD over the dedicated bulk tunnel.
    const headRes = await revalidateWithHead(env, pathAndQuery, upstreamHeaders);
    if (headRes.status !== 200) {
      return new Response(null, {
        status: headRes.status,
        headers: buildPassthroughHeaders(headRes, "REVALIDATE-REJECT"),
      });
    }
    const headEtag = headRes.headers.get("etag") || undefined;
    const headLen = Number(headRes.headers.get("content-length") || "-1");
    const etagMatches = !headEtag || !meta.etag || headEtag === meta.etag;
    const sizeMatches = headLen < 0 || headLen === meta.size;
    if (etagMatches && sizeMatches) {
      const exp = parsed.expiresAt > now ? parsed.expiresAt : now + 3600_000;
      meta.verifiedPaths[pathname] = exp;
      meta.lastAccessAt = now;
      try { writeDiskMeta(parsed.diskKey, meta); } catch {}
      return await serveCachedOrRedirect(req, parsed.diskKey, binPath, meta, parsed.filename, "HIT-REVALIDATED");
    }
    // File changed on upstream; fall through to refresh disk cache.
  }

  // If this is a pure HEAD on a cache miss, just forward HEAD directly without downloading body.
  if (req.method === "HEAD") {
    const headRes = await revalidateWithHead(env, pathAndQuery, upstreamHeaders);
    return new Response(null, {
      status: headRes.status,
      headers: buildPassthroughHeaders(headRes, "MISS-HEAD"),
    });
  }

  // 2. Singleflight coalescing for concurrent misses on the same canonical asset
  const active = inFlight.get(parsed.diskKey);
  if (active) {
    const res = await active;
    if (res.ok) {
      const freshHit = readDiskMeta(parsed.diskKey);
      if (freshHit) {
        if (res.pathname === pathname) {
          return await serveCachedOrRedirect(
            req,
            parsed.diskKey,
            freshHit.binPath,
            freshHit.meta,
            parsed.filename,
            "HIT-COALESCED",
          );
        }
        // Different signed token coalesced onto same file: validate our own token via 0-byte HEAD
        const headRes = await revalidateWithHead(env, pathAndQuery, upstreamHeaders);
        if (headRes.status !== 200) {
          return new Response(null, {
            status: headRes.status,
            headers: buildPassthroughHeaders(headRes, "REVALIDATE-REJECT"),
          });
        }
        const exp = parsed.expiresAt > Date.now() ? parsed.expiresAt : Date.now() + 3600_000;
        freshHit.meta.verifiedPaths[pathname] = exp;
        try { writeDiskMeta(parsed.diskKey, freshHit.meta); } catch {}
        return await serveCachedOrRedirect(
          req,
          parsed.diskKey,
          freshHit.binPath,
          freshHit.meta,
          parsed.filename,
          "HIT-COALESCED-REVALIDATED",
        );
      }
    }
  }

  // 3. Leader fetch & store on disk
  let resolveFlight!: (v: InFlightResult) => void;
  const flightPromise = new Promise<InFlightResult>((resolve) => {
    resolveFlight = resolve;
  });
  inFlight.set(parsed.diskKey, flightPromise);

  try {
    const outcome = await fetchAndStoreOnDisk(env, parsed, pathname, pathAndQuery, upstreamHeaders);
    if (outcome.cached) {
      resolveFlight({ ok: true, pathname, meta: outcome.cached.meta });
      return await serveCachedOrRedirect(
        req,
        parsed.diskKey,
        outcome.cached.binPath,
        outcome.cached.meta,
        parsed.filename,
        "MISS",
      );
    }
    resolveFlight({ ok: false, pathname });
    return outcome.directResponse!;
  } catch (err) {
    resolveFlight({ ok: false, pathname });
    throw err;
  } finally {
    if (inFlight.get(parsed.diskKey) === flightPromise) {
      inFlight.delete(parsed.diskKey);
    }
  }
}
