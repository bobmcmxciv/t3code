import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import zlib from "node:zlib";

export type EdgeEncoding = "br" | "gzip" | "identity";

const DEFAULT_DATA_DIR = process.env.COMPANION_DATA_DIR || path.resolve(process.cwd(), "data");
const MAX_MEM_BYTES = 64 * 1024 * 1024;
const MAX_MEM_ENTRIES = 1024;
const MAX_SINGLE_ASSET_BYTES = 8 * 1024 * 1024;
const MAX_DISK_BYTES = 256 * 1024 * 1024;
const PRUNE_TARGET_DISK_BYTES = 192 * 1024 * 1024;
const MIN_COMPRESS_BYTES = 1024;
const PRUNE_MIN_INTERVAL_MS = 60_000;

const HASHED_ASSET_RE = /^\/assets\/.+-[A-Za-z0-9_-]{8}\.[^/]+$/;
const VERSIONED_PDFJS_RE = /^\/assets\/pdfjs-[\w.-]+\/[^/]+$/;

const COMPRESSIBLE_TYPES = new Set([
  "application/javascript",
  "application/ecmascript",
  "application/json",
  "application/manifest+json",
  "application/wasm",
  "application/xml",
  "image/svg+xml",
]);

export function isContentAddressedSpaAsset(pathname: string): boolean {
  return HASHED_ASSET_RE.test(pathname) || VERSIONED_PDFJS_RE.test(pathname);
}

export function buildStaticEdgeCacheKey(envId: string, pathname: string): string {
  // Content-hashed Vite/PDF.js assets are identical across nodes running the same build.
  if (isContentAddressedSpaAsset(pathname)) {
    return `shared:${pathname}`;
  }
  return `env:${envId}:${pathname}`;
}

export function isCompressibleEdgeMime(contentType: string): boolean {
  const base = contentType.split(";", 1)[0]?.trim().toLowerCase() ?? "";
  if (!base) return false;
  if (base.startsWith("text/")) return true;
  if (COMPRESSIBLE_TYPES.has(base)) return true;
  return base.endsWith("+json") || base.endsWith("+xml");
}

function parseQ(acceptEncoding: string, coding: "br" | "gzip"): number {
  let matched: number | undefined;
  let wildcard: number | undefined;
  for (const raw of acceptEncoding.split(",")) {
    const part = raw.trim();
    if (!part) continue;
    const [name = "", ...params] = part.split(";");
    const lower = name.trim().toLowerCase();
    let q = 1;
    for (const p of params) {
      const [k, v] = p.split("=");
      if (k?.trim().toLowerCase() === "q" && v !== undefined) {
        const parsed = Number.parseFloat(v.trim());
        q = Number.isFinite(parsed) ? Math.max(0, Math.min(1, parsed)) : 0;
      }
    }
    if (lower === coding) matched = q;
    else if (lower === "*") wildcard = q;
  }
  return matched ?? wildcard ?? 0;
}

export function negotiateEdgeEncoding(
  acceptEncoding: string | null | undefined,
  contentType: string,
  rawByteLength: number,
): EdgeEncoding {
  if (!acceptEncoding || rawByteLength < MIN_COMPRESS_BYTES || !isCompressibleEdgeMime(contentType)) {
    return "identity";
  }
  const brQ = parseQ(acceptEncoding, "br");
  const gzipQ = parseQ(acceptEncoding, "gzip");
  if (brQ <= 0 && gzipQ <= 0) return "identity";
  return brQ >= gzipQ ? "br" : "gzip";
}

function compressBuffer(raw: Uint8Array, encoding: EdgeEncoding): Uint8Array {
  if (encoding === "identity") return raw;
  if (encoding === "br") {
    const out = zlib.brotliCompressSync(raw, {
      params: {
        [zlib.constants.BROTLI_PARAM_QUALITY]: 5,
        [zlib.constants.BROTLI_PARAM_SIZE_HINT]: raw.byteLength,
      },
    });
    return new Uint8Array(out.buffer, out.byteOffset, out.byteLength);
  }
  const out = zlib.gzipSync(raw, { level: 6 });
  return new Uint8Array(out.buffer, out.byteOffset, out.byteLength);
}

export interface StoredEdgeAsset {
  raw: Uint8Array;
  contentType: string;
  cacheControl: string;
  etag: string;
  rawSize: number;
  encoded: Partial<Record<Exclude<EdgeEncoding, "identity">, Uint8Array>>;
}

interface DiskMeta {
  contentType: string;
  cacheControl: string;
  etag: string;
  rawSize: number;
  updatedAt: number;
  lastAccessAt: number;
}

export function computeWeakEtag(bytes: Uint8Array): string {
  const hash = crypto.createHash("sha256").update(bytes).digest("base64url").slice(0, 16);
  return `W/"${bytes.byteLength.toString(16)}-${hash}"`;
}

export function etagMatchesIfNoneMatch(ifNoneMatch: string | null, etag: string): boolean {
  if (!ifNoneMatch) return false;
  const target = etag.replace(/^W\//i, "");
  return ifNoneMatch.split(",").some((part) => {
    const candidate = part.trim();
    return candidate === "*" || candidate.replace(/^W\//i, "") === target;
  });
}

export class StaticEdgeCache {
  private readonly mem = new Map<string, StoredEdgeAsset>();
  private readonly inFlight = new Map<string, Promise<StoredEdgeAsset | null>>();
  private memBytes = 0;
  private diskDirReady = false;
  private lastPruneAt = 0;
  private pruneRunning = false;

  constructor(
    private readonly diskDir: string | null = path.join(DEFAULT_DATA_DIR, "spa-edge-cache"),
    private readonly maxMemBytes = MAX_MEM_BYTES,
    private readonly maxMemEntries = MAX_MEM_ENTRIES,
  ) {}

  get memoryBytes(): number {
    return this.memBytes;
  }

  get memoryEntries(): number {
    return this.mem.size;
  }

  clearMemory(): void {
    this.mem.clear();
    this.memBytes = 0;
  }

  private diskKey(cacheKey: string): string {
    return crypto.createHash("sha256").update(cacheKey).digest("hex");
  }

  private ensureDiskDir(): boolean {
    if (!this.diskDir) return false;
    if (this.diskDirReady) return true;
    try {
      fs.mkdirSync(this.diskDir, { recursive: true });
      this.diskDirReady = true;
      return true;
    } catch {
      return false;
    }
  }

  private entryFootprint(entry: StoredEdgeAsset): number {
    let total = entry.raw.byteLength;
    if (entry.encoded.br) total += entry.encoded.br.byteLength;
    if (entry.encoded.gzip) total += entry.encoded.gzip.byteLength;
    return total;
  }

  private putMemory(cacheKey: string, entry: StoredEdgeAsset): void {
    const size = this.entryFootprint(entry);
    if (entry.rawSize > MAX_SINGLE_ASSET_BYTES || size > this.maxMemBytes) return;
    const prev = this.mem.get(cacheKey);
    if (prev) {
      this.memBytes -= this.entryFootprint(prev);
      this.mem.delete(cacheKey);
    }
    while (
      this.mem.size >= this.maxMemEntries ||
      (this.memBytes + size > this.maxMemBytes && this.mem.size > 0)
    ) {
      const oldestKey = this.mem.keys().next().value;
      if (!oldestKey) break;
      const oldest = this.mem.get(oldestKey);
      this.mem.delete(oldestKey);
      if (oldest) this.memBytes -= this.entryFootprint(oldest);
    }
    this.mem.set(cacheKey, entry);
    this.memBytes += size;
  }

  private readDisk(cacheKey: string): StoredEdgeAsset | null {
    if (!this.diskDir) return null;
    const dk = this.diskKey(cacheKey);
    const binPath = path.join(this.diskDir, `${dk}.bin`);
    const metaPath = path.join(this.diskDir, `${dk}.meta.json`);
    try {
      if (!fs.existsSync(binPath) || !fs.existsSync(metaPath)) return null;
      const meta = JSON.parse(fs.readFileSync(metaPath, "utf8")) as Partial<DiskMeta>;
      if (typeof meta.rawSize !== "number" || !meta.contentType || !meta.cacheControl || !meta.etag) {
        return null;
      }
      const raw = new Uint8Array(fs.readFileSync(binPath));
      if (raw.byteLength !== meta.rawSize) return null;
      const entry: StoredEdgeAsset = {
        raw,
        contentType: meta.contentType,
        cacheControl: meta.cacheControl,
        etag: meta.etag,
        rawSize: raw.byteLength,
        encoded: {},
      };
      this.putMemory(cacheKey, entry);
      return entry;
    } catch {
      return null;
    }
  }

  private writeDisk(cacheKey: string, entry: StoredEdgeAsset): void {
    if (!this.diskDir || entry.rawSize > MAX_SINGLE_ASSET_BYTES) return;
    if (!this.ensureDiskDir()) return;
    const dk = this.diskKey(cacheKey);
    const binPath = path.join(this.diskDir, `${dk}.bin`);
    const metaPath = path.join(this.diskDir, `${dk}.meta.json`);
    const nonce = crypto.randomBytes(4).toString("hex");
    const tmpBin = `${binPath}.tmp.${nonce}`;
    const tmpMeta = `${metaPath}.tmp.${nonce}`;
    try {
      fs.writeFileSync(tmpBin, entry.raw);
      fs.renameSync(tmpBin, binPath);
      const now = Date.now();
      const meta: DiskMeta = {
        contentType: entry.contentType,
        cacheControl: entry.cacheControl,
        etag: entry.etag,
        rawSize: entry.rawSize,
        updatedAt: now,
        lastAccessAt: now,
      };
      fs.writeFileSync(tmpMeta, JSON.stringify(meta), "utf8");
      fs.renameSync(tmpMeta, metaPath);
      this.maybePruneDisk();
    } catch {
      try { fs.unlinkSync(tmpBin); } catch {}
      try { fs.unlinkSync(tmpMeta); } catch {}
    }
  }

  private maybePruneDisk(): void {
    if (!this.diskDir) return;
    const now = Date.now();
    if (this.pruneRunning || now - this.lastPruneAt < PRUNE_MIN_INTERVAL_MS) return;
    this.pruneRunning = true;
    this.lastPruneAt = now;
    const dir = this.diskDir;
    queueMicrotask(() => {
      try {
        const files = fs.readdirSync(dir).filter((f) => f.endsWith(".bin"));
        let total = 0;
        const items: Array<{ dk: string; size: number; mtimeMs: number }> = [];
        for (const f of files) {
          const dk = f.slice(0, -4);
          try {
            const st = fs.statSync(path.join(dir, f));
            total += st.size;
            items.push({ dk, size: st.size, mtimeMs: st.mtimeMs });
          } catch {}
        }
        if (total > MAX_DISK_BYTES) {
          items.sort((a, b) => a.mtimeMs - b.mtimeMs);
          for (const item of items) {
            if (total <= PRUNE_TARGET_DISK_BYTES) break;
            try { fs.unlinkSync(path.join(dir, `${item.dk}.bin`)); } catch {}
            try { fs.unlinkSync(path.join(dir, `${item.dk}.meta.json`)); } catch {}
            total -= item.size;
          }
        }
      } catch {
        // ignore disk prune failures
      } finally {
        this.pruneRunning = false;
      }
    });
  }

  get(cacheKey: string): { entry: StoredEdgeAsset; source: "HIT-MEM" | "HIT-DISK" } | null {
    const memHit = this.mem.get(cacheKey);
    if (memHit) {
      this.mem.delete(cacheKey);
      this.mem.set(cacheKey, memHit);
      return { entry: memHit, source: "HIT-MEM" };
    }
    const diskHit = this.readDisk(cacheKey);
    if (diskHit) {
      return { entry: diskHit, source: "HIT-DISK" };
    }
    return null;
  }

  put(cacheKey: string, entry: StoredEdgeAsset, persistDisk: boolean): void {
    this.putMemory(cacheKey, entry);
    if (persistDisk) {
      this.writeDisk(cacheKey, entry);
    }
  }

  async getOrFetch(
    cacheKey: string,
    persistDisk: boolean,
    fetcher: () => Promise<{
      raw: Uint8Array;
      contentType: string;
      cacheControl: string;
      etag?: string;
    } | null>,
  ): Promise<{ entry: StoredEdgeAsset; source: "HIT-MEM" | "HIT-DISK" | "MISS" } | null> {
    const hit = this.get(cacheKey);
    if (hit) return hit;

    const existing = this.inFlight.get(cacheKey);
    if (existing) {
      const entry = await existing;
      return entry ? { entry, source: "HIT-MEM" } : null;
    }

    const work = (async (): Promise<StoredEdgeAsset | null> => {
      const fetched = await fetcher();
      if (!fetched) return null;
      const entry: StoredEdgeAsset = {
        raw: fetched.raw,
        contentType: fetched.contentType || "application/octet-stream",
        cacheControl: fetched.cacheControl,
        etag: fetched.etag || computeWeakEtag(fetched.raw),
        rawSize: fetched.raw.byteLength,
        encoded: {},
      };
      this.put(cacheKey, entry, persistDisk);
      return entry;
    })();

    this.inFlight.set(cacheKey, work);
    try {
      const entry = await work;
      return entry ? { entry, source: "MISS" } : null;
    } finally {
      if (this.inFlight.get(cacheKey) === work) {
        this.inFlight.delete(cacheKey);
      }
    }
  }

  buildResponse(
    req: Request,
    entry: StoredEdgeAsset,
    cacheHeaderValue: string,
    extraHeaders?: Record<string, string>,
  ): Response {
    const headers = new Headers(extraHeaders);
    headers.set("content-type", entry.contentType);
    headers.set("cache-control", entry.cacheControl);
    headers.set("etag", entry.etag);
    headers.set("vary", "Accept-Encoding");
    headers.set("x-t3-companion-cache", cacheHeaderValue);

    if (etagMatchesIfNoneMatch(req.headers.get("if-none-match"), entry.etag)) {
      return new Response(null, { status: 304, headers });
    }

    const encoding = negotiateEdgeEncoding(
      req.headers.get("accept-encoding"),
      entry.contentType,
      entry.rawSize,
    );
    let body: Uint8Array = entry.raw;
    let usedEncoding: EdgeEncoding = "identity";

    if (encoding !== "identity") {
      let cachedEncoded = entry.encoded[encoding];
      if (!cachedEncoded) {
        const compressed = compressBuffer(entry.raw, encoding);
        cachedEncoded = compressed.byteLength < entry.raw.byteLength ? compressed : entry.raw;
        if (cachedEncoded !== entry.raw) {
          entry.encoded[encoding] = cachedEncoded;
          this.memBytes += cachedEncoded.byteLength;
        }
      }
      if (cachedEncoded !== entry.raw) {
        body = cachedEncoded;
        usedEncoding = encoding;
      }
    }

    if (usedEncoding !== "identity") {
      headers.set("content-encoding", usedEncoding);
    }
    headers.set("content-length", String(body.byteLength));
    return new Response(req.method === "HEAD" ? null : body, { status: 200, headers });
  }
}

export const defaultStaticEdgeCache = new StaticEdgeCache();
