import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import zlib from "node:zlib";
import { afterAll, describe, expect, it } from "bun:test";
import {
  buildStaticEdgeCacheKey,
  isContentAddressedSpaAsset,
  StaticEdgeCache,
} from "./staticEdgeCache";
import { serveWebClient } from "./webClient";

const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "t3-companion-edge-cache-"));

afterAll(() => {
  fs.rmSync(tmpRoot, { recursive: true, force: true });
});

describe("StaticEdgeCache", () => {
  it("shares cache keys across nodes for Vite hashed and pdfjs versioned assets", () => {
    expect(isContentAddressedSpaAsset("/assets/main-DUVdWqJu.js")).toBe(true);
    expect(isContentAddressedSpaAsset("/assets/pdfjs-6.4.299/openjpeg.wasm")).toBe(true);
    expect(isContentAddressedSpaAsset("/assets/custom.js")).toBe(false);

    expect(buildStaticEdgeCacheKey("vircs", "/assets/main-DUVdWqJu.js")).toBe(
      buildStaticEdgeCacheKey("ht3", "/assets/main-DUVdWqJu.js"),
    );
    expect(buildStaticEdgeCacheKey("vircs", "/assets/custom.js")).not.toBe(
      buildStaticEdgeCacheKey("ht3", "/assets/custom.js"),
    );
  });

  it("coalesces concurrent fetches, persists to disk, compresses br/gzip, and serves 304", async () => {
    const cacheDir = path.join(tmpRoot, "disk-cache");
    const cache = new StaticEdgeCache(cacheDir, 1024 * 1024, 64);
    const bodyText = "export const edgeCached = 'fast';\n".repeat(200);
    const raw = new TextEncoder().encode(bodyText);
    const key = buildStaticEdgeCacheKey("vircs", "/assets/main-DUVdWqJu.js");

    let upstreamCalls = 0;
    const results = await Promise.all(
      Array.from({ length: 6 }, () =>
        cache.getOrFetch(key, true, async () => {
          upstreamCalls += 1;
          await new Promise((r) => setTimeout(r, 15));
          return {
            raw,
            contentType: "text/javascript; charset=utf-8",
            cacheControl: "public, max-age=31536000, immutable",
          };
        }),
      ),
    );
    expect(upstreamCalls).toBe(1);
    const firstEntry = results[0]!.entry;

    // Brotli response
    const brReq = new Request("https://t3.example/assets/main-DUVdWqJu.js", {
      headers: { "accept-encoding": "gzip, br" },
    });
    const brRes = cache.buildResponse(brReq, firstEntry, "MISS");
    expect(brRes.status).toBe(200);
    expect(brRes.headers.get("content-encoding")).toBe("br");
    expect(brRes.headers.get("cache-control")).toBe("public, max-age=31536000, immutable");
    const brBuf = new Uint8Array(await brRes.arrayBuffer());
    expect(brBuf.byteLength).toBeLessThan(raw.byteLength);
    expect(zlib.brotliDecompressSync(brBuf).toString("utf8")).toBe(bodyText);

    // 304 Not Modified via ETag
    const etag = brRes.headers.get("etag")!;
    expect(etag).toBeTruthy();
    const revalReq = new Request("https://t3.example/assets/main-DUVdWqJu.js", {
      headers: { "if-none-match": etag },
    });
    const revalRes = cache.buildResponse(revalReq, firstEntry, "HIT-MEM");
    expect(revalRes.status).toBe(304);

    // Simulate restart by clearing memory LRU -> must hit L2 disk cache
    cache.clearMemory();
    const diskHit = cache.get(key);
    expect(diskHit?.source).toBe("HIT-DISK");
    expect(diskHit?.entry.rawSize).toBe(raw.byteLength);

    // Next read hits L1 memory LRU
    const memHit = cache.get(key);
    expect(memHit?.source).toBe("HIT-MEM");
  });
});

describe("serveWebClient", () => {
  it("compresses /assets/* with ETag + 304 and returns 404 for missing hashed assets", async () => {
    const clientDir = path.join(tmpRoot, "web-client");
    fs.mkdirSync(path.join(clientDir, "assets"), { recursive: true });
    const js = "export const unified = 'companion-client';\n".repeat(150);
    fs.writeFileSync(path.join(clientDir, "index.html"), "<!doctype html><html></html>");
    fs.writeFileSync(path.join(clientDir, "assets", "app-Ab12Cd34.js"), js);

    const res1 = serveWebClient(
      new Request("https://t3.example/assets/app-Ab12Cd34.js", {
        headers: { "accept-encoding": "gzip" },
      }),
      "/assets/app-Ab12Cd34.js",
      clientDir,
    )!;
    expect(res1.status).toBe(200);
    expect(res1.headers.get("content-encoding")).toBe("gzip");
    expect(res1.headers.get("cache-control")).toBe("public, max-age=31536000, immutable");
    const gzBytes = new Uint8Array(await res1.arrayBuffer());
    expect(zlib.gunzipSync(gzBytes).toString("utf8")).toBe(js);

    const etag = res1.headers.get("etag")!;
    const res304 = serveWebClient(
      new Request("https://t3.example/assets/app-Ab12Cd34.js", {
        headers: { "if-none-match": etag },
      }),
      "/assets/app-Ab12Cd34.js",
      clientDir,
    )!;
    expect(res304.status).toBe(304);
    expect(res304.headers.get("x-t3-companion-cache")).toBe("HIT-MEM");

    const missing = serveWebClient(
      new Request("https://t3.example/assets/stale-00000000.js"),
      "/assets/stale-00000000.js",
      clientDir,
    )!;
    expect(missing.status).toBe(404);
  });
});
