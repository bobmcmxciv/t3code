import fs from "node:fs";
import path from "node:path";
import { computeWeakEtag, StaticEdgeCache } from "./staticEdgeCache";

const MAX_BUFFERED_WEB_CLIENT_BYTES = 4 * 1024 * 1024;
const webClientCache = new StaticEdgeCache(null, 64 * 1024 * 1024, 1024);

/**
 * Serves the unified multi-machine T3 web client (a static build of the fork's `apps/web`) at the
 * gateway root. Built in hosted mode, the client pairs each machine on its own subdomain, so the
 * root never proxies one machine. Returns null for paths the static client does not own.
 */
export function serveWebClient(req: Request, pathname: string, clientDir: string): Response | null {
  if (req.method !== "GET" && req.method !== "HEAD") return null;
  if (
    pathname === "/api" ||
    pathname.startsWith("/api/") ||
    pathname === "/ws" ||
    pathname.startsWith("/ws/") ||
    pathname === "/oauth" ||
    pathname.startsWith("/oauth/") ||
    pathname === "/.well-known" ||
    pathname.startsWith("/.well-known/") ||
    pathname === "/mcp" ||
    pathname.startsWith("/mcp/") ||
    pathname.startsWith("/_portal") ||
    pathname.startsWith("/_admin")
  ) {
    return null;
  }
  let decoded: string;
  try {
    decoded = decodeURIComponent(pathname);
  } catch {
    return new Response("Bad Request", { status: 400 });
  }
  const filePath = path.join(clientDir, path.normalize(decoded));
  if (filePath.startsWith(clientDir + path.sep) && decoded !== "/") {
    const stat = statFile(filePath);
    if (stat) {
      const immutable = decoded.startsWith("/assets/");
      const cacheControl = immutable ? "public, max-age=31536000, immutable" : "no-cache";
      const contentType = Bun.file(filePath).type || "application/octet-stream";

      if (stat.size <= MAX_BUFFERED_WEB_CLIENT_BYTES) {
        const cacheKey = `${filePath}:${stat.size}:${stat.mtimeMs}`;
        let hit = webClientCache.get(cacheKey);
        if (!hit) {
          const raw = new Uint8Array(fs.readFileSync(filePath));
          const entry = {
            raw,
            contentType,
            cacheControl,
            etag: computeWeakEtag(raw),
            rawSize: raw.byteLength,
            encoded: {},
          };
          webClientCache.put(cacheKey, entry, false);
          return webClientCache.buildResponse(req, entry, "MISS");
        }
        return webClientCache.buildResponse(req, hit.entry, hit.source);
      }

      return new Response(req.method === "HEAD" ? null : Bun.file(filePath), {
        headers: {
          "content-type": contentType,
          "cache-control": cacheControl,
        },
      });
    }
  }
  // A missing hashed asset means a stale page asked for an old build; the SPA shell would only
  // be parsed as a script and fail opaquely.
  if (decoded.startsWith("/assets/")) return new Response("Not Found", { status: 404 });
  const indexPath = path.join(clientDir, "index.html");
  if (!statFile(indexPath)) return null;
  return new Response(req.method === "HEAD" ? null : Bun.file(indexPath), {
    headers: { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" },
  });
}

export function webClientInstalled(clientDir: string): boolean {
  return statFile(path.join(clientDir, "index.html")) !== null;
}

function statFile(filePath: string): fs.Stats | null {
  try {
    const st = fs.statSync(filePath);
    return st.isFile() ? st : null;
  } catch {
    return null;
  }
}
