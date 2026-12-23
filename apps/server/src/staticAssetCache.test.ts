// @effect-diagnostics nodeBuiltinImport:off
import * as NodeZlib from "node:zlib";

import { describe, expect, it } from "vite-plus/test";

import {
  isCompressibleStaticMime,
  selectStaticEncoding,
  StaticAssetCache,
} from "./staticAssetCache.ts";

describe("staticAssetCache", () => {
  it("selects encoding per RFC 9110 q-values and skips ineligible assets", () => {
    expect(isCompressibleStaticMime("text/javascript; charset=utf-8")).toBe(true);
    expect(isCompressibleStaticMime("application/wasm")).toBe(true);
    expect(isCompressibleStaticMime("font/woff2")).toBe(false);
    expect(isCompressibleStaticMime("image/png")).toBe(false);

    expect(selectStaticEncoding("gzip, deflate, br", "text/javascript", 4096)).toBe("br");
    expect(selectStaticEncoding("gzip;q=0.9, br;q=0.5", "text/javascript", 4096)).toBe("gzip");
    expect(selectStaticEncoding("br;q=0, gzip", "text/javascript", 4096)).toBe("gzip");
    expect(selectStaticEncoding("identity", "text/javascript", 4096)).toBe("identity");
    expect(selectStaticEncoding("br, gzip", "font/woff2", 4096)).toBe("identity");
    expect(selectStaticEncoding("br, gzip", "text/javascript", 512)).toBe("identity");
  });

  it("coalesces concurrent singleflight compressions and serves O(1) LRU hits", async () => {
    const cache = new StaticAssetCache(64 * 1024, 32 * 1024);
    const payload = new TextEncoder().encode("export const payload = 'hello world';\n".repeat(200));
    let loads = 0;

    const results = await Promise.all(
      Array.from({ length: 8 }, () =>
        cache.getOrCompress({
          key: "a|br",
          encoding: "br",
          contentType: "text/javascript",
          rawSize: payload.byteLength,
          etag: 'W/"1"',
          immutable: true,
          immutableFilePath: "/dist/assets/app-12345678.js",
          loadRaw: async () => {
            loads += 1;
            await Promise.resolve();
            return payload;
          },
        }),
      ),
    );

    expect(loads).toBe(1);
    const first = results[0]!;
    expect(first.encoding).toBe("br");
    expect(first.bytes.byteLength).toBeLessThan(payload.byteLength);
    expect(NodeZlib.brotliDecompressSync(first.bytes).toString("utf8")).toBe(
      new TextDecoder().decode(payload),
    );
    expect(cache.getImmutable("/dist/assets/app-12345678.js", "gzip, br")?.bytes).toBe(first.bytes);
    expect(cache.getImmutable("/dist/assets/app-12345678.js", "gzip")).toBeUndefined();
  });

  it("evicts least-recently-used entries when maxBytes is exceeded", () => {
    const cache = new StaticAssetCache(20, 16);
    const makeEntry = (size: number) => ({
      bytes: new Uint8Array(size),
      encoding: "identity" as const,
      rawSize: size,
      contentType: "application/octet-stream",
      immutable: false,
    });

    cache.set("k1", makeEntry(8));
    cache.set("k2", makeEntry(8));
    // Touch k1 so k2 becomes LRU
    expect(cache.get("k1")).toBeDefined();
    cache.set("k3", makeEntry(8));

    expect(cache.get("k2")).toBeUndefined();
    expect(cache.get("k1")).toBeDefined();
    expect(cache.get("k3")).toBeDefined();
    expect(cache.byteLength).toBe(16);
  });
});
