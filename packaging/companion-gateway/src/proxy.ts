import type { ServerWebSocket } from "bun";
import type { T3EnvironmentConfig } from "./config";
import { fetchEnvUpstream, openEnvUpstreamWs, type UpstreamWsHandle } from "./nodeLink";
import { fetchBulkUpstream, isBulkAssetPath, proxySignedAsset } from "./assetCache";
import {
  buildStaticEdgeCacheKey,
  defaultStaticEdgeCache,
  isContentAddressedSpaAsset,
} from "./staticEdgeCache";

export interface WsRelayData {
  env?: T3EnvironmentConfig;
  pathAndQuery?: string;
  upstreamUrl: string;
  token?: string;
  rawAuthorization?: string;
  dpop?: string;
  preserveHost?: string;
  origin?: string;
  extraHeaders?: Record<string, string>;
  protocols?: string[];
  upstream?: UpstreamWsHandle;
  pending: Array<string | Uint8Array>;
}

const HOP_BY_HOP = new Set([
  "connection",
  "keep-alive",
  "proxy-authenticate",
  "proxy-authorization",
  "te",
  "trailers",
  "transfer-encoding",
  "upgrade",
  "host",
  "content-length",
]);

const OVERLAY_SNIPPET = `<script defer src="/_portal/overlay.js"></script>`;
const COMPANION_PUBLIC_HOST = (() => {
  try {
    return new URL(process.env.COMPANION_PUBLIC_URL || "https://t3.example.com").hostname.toLowerCase();
  } catch {
    return "t3.example.com";
  }
})();
const COMPANION_FRAME_ANCESTORS =
  `frame-ancestors 'self' t3code: t3code-dev: app: file: capacitor: http://localhost:* http://127.0.0.1:* https://${COMPANION_PUBLIC_HOST} https://*.${COMPANION_PUBLIC_HOST}`;

function rewriteFrameAncestorsCsp(csp: string): string {
  const parts = csp
    .split(";")
    .map((s) => s.trim())
    .filter((s) => s.length > 0 && !/^frame-ancestors\b/i.test(s));
  parts.push(COMPANION_FRAME_ANCESTORS);
  return parts.join("; ");
}

export async function proxyHttpToT3(
  req: Request,
  env: T3EnvironmentConfig,
  opts: {
    passthroughAuth?: boolean;
    injectOverlay?: boolean;
    cacheStaticAsset?: boolean;
    preserveHost?: boolean;
    /** Names the machine in its environment descriptor, so paired clients show the Companion label. */
    descriptorLabel?: string;
  } = {}
): Promise<Response> {
  // Answer browser CORS preflights locally on ECS so flaky cross-Pacific links
  // never stall OPTIONS handshakes and trigger client-side reconnect backoff.
  if (req.method === "OPTIONS" && req.headers.get("access-control-request-method")) {
    const baseHeaders = [
      "authorization",
      "b3",
      "traceparent",
      "content-type",
      "dpop",
      "x-t3-orchestration-protocol",
    ];
    const requested = (req.headers.get("access-control-request-headers") || "")
      .split(",")
      .map((s) => s.trim().toLowerCase())
      .filter((s) => /^[a-z0-9-]+$/.test(s));
    const allowHeaders = Array.from(new Set([...baseHeaders, ...requested])).join(",");
    return new Response(null, {
      status: 204,
      headers: {
        "access-control-allow-origin": "*",
        "access-control-allow-methods": "GET, POST, PUT, PATCH, DELETE, HEAD, OPTIONS",
        "access-control-allow-headers": allowHeaders,
        "access-control-max-age": "600",
        "x-t3-companion-preflight": "local",
      },
    });
  }

  const url = new URL(req.url);
  const cacheKey = buildStaticEdgeCacheKey(env.id, url.pathname);
  const persistDisk = isContentAddressedSpaAsset(url.pathname);

  if (opts.cacheStaticAsset && (req.method === "GET" || req.method === "HEAD")) {
    const hit = defaultStaticEdgeCache.get(cacheKey);
    if (hit) {
      return defaultStaticEdgeCache.buildResponse(req, hit.entry, hit.source);
    }
  }

  const upstream = new URL(url.pathname + url.search, env.upstreamUrl);
  const incomingHost = (req.headers.get("x-forwarded-host") || req.headers.get("host") || "").split(",")[0]?.trim();
  const incomingProto = (req.headers.get("x-forwarded-proto") || "").split(",")[0]?.trim() || "https";

  const headers = new Headers();
  for (const [k, v] of req.headers.entries()) {
    const lk = k.toLowerCase();
    if (HOP_BY_HOP.has(lk)) continue;
    // Strip our gateway cookies from upstream T3, keep T3's own cookies if any
    if (lk === "cookie") {
      const filtered = v
        .split(";")
        .map((s) => s.trim())
        .filter((s) => !s.startsWith("t3_gw_session=") && !s.startsWith("t3_gw_env="))
        .join("; ");
      if (filtered) headers.set("cookie", filtered);
      continue;
    }
    if (lk === "origin") {
      headers.set("origin", opts.preserveHost ? v : upstream.origin);
      continue;
    }
    if (lk === "referer") {
      if (opts.preserveHost) {
        headers.set("referer", v);
      } else {
        try {
          const ref = new URL(v);
          headers.set("referer", new URL(ref.pathname + ref.search, upstream.origin).toString());
        } catch {
          // drop invalid referer
        }
      }
      continue;
    }
    if (lk === "accept-encoding") {
      headers.set(k, v);
      continue;
    }
    headers.set(k, v);
  }

  if (opts.preserveHost && incomingHost) {
    headers.set("host", incomingHost);
    headers.set("x-forwarded-host", incomingHost);
    headers.set("x-forwarded-proto", incomingProto);
  } else {
    headers.set("host", upstream.host);
  }
  if (!opts.passthroughAuth && env.token) {
    headers.set("authorization", `Bearer ${env.token}`);
  }

  // Signed T3 assets (/api/assets/<token>/<name>): dedicated bulk tunnel + ECS disk-backed revalidating cache
  if (url.pathname.startsWith("/api/assets/") && (req.method === "GET" || req.method === "HEAD")) {
    try {
      const cachedOrProxied = await proxySignedAsset(req, env, headers);
      if (cachedOrProxied) return cachedOrProxied;
    } catch (err: any) {
      return new Response(
        renderOfflineHtml(env, String(err?.message || err)),
        { status: 502, headers: { "content-type": "text/html; charset=utf-8" } }
      );
    }
  }

  if (opts.cacheStaticAsset && (req.method === "GET" || req.method === "HEAD")) {
    // Coalesce concurrent cold fetches for the same static asset so tunnel hops happen once.
    let missStatus: number | undefined;
    let missResponse: Response | null = null;
    try {
      const resolved = await defaultStaticEdgeCache.getOrFetch(cacheKey, persistDisk, async () => {
        const res = await fetchEnvUpstream(env, url.pathname + url.search, {
          method: "GET",
          headers,
          redirect: "manual",
        });
        const upstreamCt = res.headers.get("content-type") || "application/octet-stream";
        // Never cache an SPA index.html fallback under a non-HTML /assets/* key (e.g. when a node
        // runs a different build hash and falls back to index.html with 200 text/html).
        if (
          res.status !== 200 ||
          (upstreamCt.toLowerCase().includes("text/html") && !url.pathname.toLowerCase().endsWith(".html"))
        ) {
          missStatus = res.status;
          missResponse = res;
          return null;
        }
        const raw = new Uint8Array(await res.arrayBuffer());
        return {
          raw,
          contentType: upstreamCt,
          cacheControl: "public, max-age=31536000, immutable",
          etag: res.headers.get("etag") || undefined,
        };
      });
      if (resolved) {
        return defaultStaticEdgeCache.buildResponse(req, resolved.entry, resolved.source);
      }
      if (missResponse && missStatus !== undefined) {
        const passthroughHeaders = new Headers();
        for (const [k, v] of (missResponse as Response).headers.entries()) {
          const lk = k.toLowerCase();
          if (
            lk === "transfer-encoding" ||
            lk === "connection" ||
            lk === "keep-alive" ||
            lk === "content-encoding" ||
            lk === "content-length" ||
            lk === "set-cookie"
          ) {
            continue;
          }
          passthroughHeaders.append(k, v);
        }
        return new Response(req.method === "HEAD" ? null : (missResponse as Response).body, {
          status: missStatus,
          headers: passthroughHeaders,
        });
      }
    } catch (err: any) {
      return new Response(
        renderOfflineHtml(env, String(err?.message || err)),
        { status: 502, headers: { "content-type": "text/html; charset=utf-8" } }
      );
    }
  }

  let upstreamRes: Response;
  try {
    const hasBody = req.method !== "GET" && req.method !== "HEAD";
    const fetcher = isBulkAssetPath(url.pathname) ? fetchBulkUpstream : fetchEnvUpstream;
    upstreamRes = await fetcher(env, url.pathname + url.search, {
      method: req.method,
      headers,
      body: hasBody ? req.body : undefined,
      redirect: "manual",
    });
  } catch (err: any) {
    return new Response(
      renderOfflineHtml(env, String(err?.message || err)),
      { status: 502, headers: { "content-type": "text/html; charset=utf-8" } }
    );
  }

  const resHeaders = new Headers();
  for (const [k, v] of upstreamRes.headers.entries()) {
    const lk = k.toLowerCase();
    // Bun fetch transparently decompresses response bodies, so upstream content-encoding
    // and compressed content-length no longer match the body stream.
    if (
      lk === "transfer-encoding" ||
      lk === "connection" ||
      lk === "keep-alive" ||
      lk === "content-encoding" ||
      lk === "content-length" ||
      lk === "set-cookie" ||
      (opts.injectOverlay && lk === "x-frame-options")
    ) {
      continue;
    }
    if (opts.injectOverlay && lk === "content-security-policy") {
      resHeaders.append(k, rewriteFrameAncestorsCsp(v));
      continue;
    }
    resHeaders.append(k, v);
  }
  const setCookies =
    typeof upstreamRes.headers.getSetCookie === "function"
      ? upstreamRes.headers.getSetCookie()
      : [];
  for (const sc of setCookies) {
    resHeaders.append("set-cookie", sc);
  }

  const contentType = upstreamRes.headers.get("content-type") || "";
  if (opts.injectOverlay && contentType.includes("text/html") && upstreamRes.status === 200) {
    const html = await upstreamRes.text();
    const patched = html.includes("</body>")
      ? html.replace("</body>", `${OVERLAY_SNIPPET}</body>`)
      : html + OVERLAY_SNIPPET;
    resHeaders.delete("content-length");
    resHeaders.delete("content-encoding");
    resHeaders.set("cache-control", "no-store");
    return new Response(patched, { status: upstreamRes.status, headers: resHeaders });
  }

  if (
    opts.descriptorLabel &&
    url.pathname === "/.well-known/t3/environment" &&
    upstreamRes.status === 200 &&
    contentType.includes("application/json")
  ) {
    const descriptor = (await upstreamRes.json()) as Record<string, unknown>;
    resHeaders.delete("content-length");
    resHeaders.delete("etag");
    return Response.json({ ...descriptor, label: opts.descriptorLabel }, { status: 200, headers: resHeaders });
  }

  return new Response(upstreamRes.body, {
    status: upstreamRes.status,
    headers: resHeaders,
  });
}

export function attachUpstreamWebSocket(clientWs: ServerWebSocket<WsRelayData>): void {
  const { upstreamUrl, token, rawAuthorization, dpop, preserveHost, origin, extraHeaders, protocols } = clientWs.data;
  const wsHeaders: Record<string, string> = {};
  if (extraHeaders) {
    for (const [k, v] of Object.entries(extraHeaders)) {
      if (v) wsHeaders[k] = v;
    }
  }
  if (preserveHost) {
    wsHeaders["Host"] = preserveHost;
    wsHeaders["X-Forwarded-Host"] = preserveHost;
    wsHeaders["X-Forwarded-Proto"] = "https";
    wsHeaders["Origin"] = origin || `https://${preserveHost}`;
  } else {
    try {
      const u = new URL(upstreamUrl);
      wsHeaders["Origin"] = `${u.protocol === "wss:" ? "https:" : "http:"}//${u.host}`;
      wsHeaders["Host"] = u.host;
    } catch {}
  }
  if (rawAuthorization) {
    wsHeaders["Authorization"] = rawAuthorization;
  } else if (token) {
    wsHeaders["Authorization"] = `Bearer ${token}`;
  }
  if (dpop) {
    wsHeaders["DPoP"] = dpop;
  }

  const upstream = clientWs.data.env
    ? openEnvUpstreamWs(clientWs.data.env, clientWs.data.pathAndQuery || "/", {
        headers: wsHeaders,
        protocols,
      })
    : (() => {
        const ws = new WebSocket(upstreamUrl, {
          headers: wsHeaders,
          ...(protocols && protocols.length > 0 ? { protocols } : {}),
        } as any);
        ws.binaryType = "arraybuffer";
        const handle: UpstreamWsHandle = {
          get readyState() { return ws.readyState; },
          send(d) { ws.send(d); },
          close(c, r) { ws.close(c, r); },
          onopen: null,
          onmessage: null,
          onclose: null,
          onerror: null,
        };
        ws.addEventListener("open", () => handle.onopen?.());
        ws.addEventListener("message", (ev) => {
          if (typeof ev.data === "string") handle.onmessage?.(ev.data);
          else if (ev.data instanceof ArrayBuffer) handle.onmessage?.(new Uint8Array(ev.data));
          else handle.onmessage?.(String(ev.data));
        });
        ws.addEventListener("close", (ev) => handle.onclose?.(ev.code, ev.reason || ""));
        ws.addEventListener("error", () => handle.onerror?.("upstream websocket error"));
        return handle;
      })();
  clientWs.data.upstream = upstream;

  upstream.onopen = () => {
    for (const msg of clientWs.data.pending) {
      try {
        upstream.send(msg);
      } catch {}
    }
    clientWs.data.pending = [];
  };

  upstream.onmessage = (data) => {
    try {
      clientWs.send(data);
    } catch {}
  };

  upstream.onclose = (evCode, evReason) => {
    try {
      const code = evCode >= 1000 && evCode <= 4999 && evCode !== 1005 && evCode !== 1006 ? evCode : 1000;
      clientWs.close(code, evReason || "");
    } catch {}
  };

  upstream.onerror = () => {
    try {
      clientWs.close(1011, "upstream websocket error");
    } catch {}
  };
}

function renderOfflineHtml(env: T3EnvironmentConfig, reason: string): string {
  const esc = (s: string) => s.replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]!));
  return `<!doctype html>
<html lang="zh-CN"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1,viewport-fit=cover">
<title>${esc(env.label)} 暂未在线 · T3 Code</title>
<script>(()=>{try{const m=localStorage.getItem('t3code:theme-appearance-mode')||localStorage.getItem('t3code:theme')||'system';const d=m==='dark'||(m!=='light'&&matchMedia('(prefers-color-scheme:dark)').matches);document.documentElement.classList.toggle('dark',d);}catch{}})();</script>
<style>
  :root{--bg:#fafafa;--fg:#18181b;--mut:#71717a;--bd:#e4e4e7;--card:#ffffff;--btn-bg:#18181b;--btn-fg:#ffffff}
  html.dark{--bg:#000000;--fg:#f1f3f7;--mut:#a3a3a3;--bd:rgba(255,255,255,0.1);--card:#0a0a0a;--btn-bg:#f5f5f5;--btn-fg:#000000}
  *{box-sizing:border-box}
  body{margin:0;min-height:100vh;display:flex;justify-content:center;background:var(--bg);color:var(--fg);font:13px/20px -apple-system,BlinkMacSystemFont,"Inter Variable","Segoe UI",system-ui,sans-serif;padding:clamp(32px,18vh,180px) 24px 32px}
  .wrap{width:min(400px,100%)}
  h1{margin:0;font-size:15px;font-weight:600;line-height:22px}
  p{margin:6px 0 0;color:var(--mut)}
  pre{margin:16px 0 0;padding:10px 12px;border-radius:6px;border:1px solid var(--bd);background:var(--card);color:var(--mut);font:11.5px/16px ui-monospace,"SF Mono",Menlo,Consolas,monospace;white-space:pre-wrap;overflow-wrap:anywhere}
  .actions{display:flex;gap:8px;flex-wrap:wrap;margin-top:16px}
  a,button{height:32px;padding:0 14px;border-radius:6px;font:500 13px/32px inherit;text-decoration:none;cursor:pointer;display:inline-flex;align-items:center;border:1px solid var(--bd);background:transparent;color:var(--fg)}
  .pri{background:var(--btn-bg);color:var(--btn-fg);border-color:var(--btn-bg)}
  .pri:hover{opacity:.9}
</style></head><body><div class="wrap">
  <h1>执行机「${esc(env.label)}」暂未连上</h1>
  <p>该 T3 实例（<code>${esc(env.id)}</code>）的反向隧道当前未连通，或目标机器上的 <code>t3 serve</code> 尚未启动。</p>
  <pre>${esc(reason)}</pre>
  <div class="actions">
    <a class="pri" href="/_portal/">返回总控工作台</a>
    <button type="button" onclick="location.reload()">重试连接</button>
  </div>
</div></body></html>`;
}
