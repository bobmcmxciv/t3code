import type { T3EnvironmentConfig } from "./config";
import { fetchEnvUpstream, openEnvUpstreamWs, type UpstreamWsHandle } from "./nodeLink";

export interface T3EnvHealth {
  id: string;
  label: string;
  host: string;
  upstreamUrl: string;
  ownerRole: "admin" | "user";
  assignedUsername?: string;
  notes?: string;
  t3EnvironmentId?: string;
  online: boolean;
  authenticated: boolean;
  hasToken: boolean;
  latencyMs: number | null;
  error?: string;
}

export interface LiveT3Project {
  id: string;
  title: string;
  rawTitle?: string;
  workspaceRoot: string;
  pinnedAt: string | null;
  archivedAt: string | null;
  updatedAt: string;
  envId: string;
  envLabel: string;
  stale?: boolean;
  staleSince?: number;
}

export interface LiveT3Thread {
  id: string;
  projectId: string;
  title: string;
  rawTitle?: string;
  status: string;
  providerInstanceId: string | null;
  model: string | null;
  branch: string | null;
  worktreePath: string | null;
  pendingRuntimeRequest: unknown;
  settled: boolean;
  pinned: boolean;
  updatedAt: string;
  createdAt: string;
  envId: string;
  envLabel: string;
  t3EnvironmentId?: string;
  stale?: boolean;
  staleSince?: number;
}

/**
 * Clean up imported thread titles polluted by HAPI gateway XML wrappers
 * (e.g. `<hapi_user_context user="alice" ...>`) or temporary attachment paths
 * (e.g. `@/var/folders/.../hapi-blobs/...`).
 */
export function sanitizeThreadTitle(raw: string | null | undefined): string {
  if (!raw) return "(未命名线程)";
  let s = String(raw).trim();
  // Strip complete XML wrapper blocks if present
  s = s.replace(/<hapi_user_context\b[^>]*>[\s\S]*?<\/hapi_user_context>/gi, " ");
  s = s.replace(/<INSTRUCTIONS>[\s\S]*?<\/INSTRUCTIONS>/gi, " ");
  s = s.replace(/<environment_context>[\s\S]*?<\/environment_context>/gi, " ");
  s = s.replace(/<system-reminder>[\s\S]*?<\/system-reminder>/gi, " ");
  // Strip truncated/unclosed leading HAPI/XML tags
  s = s.replace(/^\s*<\/?(?:hapi_user_context|INSTRUCTIONS|environment_context|system-reminder|t3_code_instructions)\b[^>]*>?/gi, " ");
  // Strip leading temp attachment paths like @/var/folders/.../hapi-blobs/...
  s = s.replace(/(?:^|\s)@\/(?:var\/folders|tmp|private\/var\/folders)\/\S+/g, " ");
  s = s.replace(/\s+/g, " ").trim();
  if (!s || /^<hapi_user_context/i.test(s)) {
    return "(HAPI 导入会话)";
  }
  return s.length > 90 ? `${s.slice(0, 89)}…` : s;
}

export async function checkT3Health(env: T3EnvironmentConfig): Promise<T3EnvHealth> {
  const start = Date.now();
  const base: T3EnvHealth = {
    id: env.id,
    label: env.label,
    host: env.host,
    upstreamUrl: env.upstreamUrl,
    ownerRole: env.ownerRole,
    assignedUsername: env.assignedUsername,
    notes: env.notes,
    t3EnvironmentId: env.t3EnvironmentId,
    online: false,
    authenticated: false,
    hasToken: !!env.token,
    latencyMs: null,
  };
  try {
    const headers: Record<string, string> = {};
    if (env.token) headers["Authorization"] = `Bearer ${env.token}`;
    const res = await fetchEnvUpstream(env, "/api/auth/session", {
      headers,
      signal: AbortSignal.timeout(2500),
    });
    base.latencyMs = Date.now() - start;
    base.online = res.status < 500;
    if (res.ok) {
      const data = (await res.json()) as any;
      base.authenticated = !!data.authenticated;
      if (!env.t3EnvironmentId) {
        try {
          const wellKnown = await fetchEnvUpstream(env, "/.well-known/t3/environment", {
            headers,
            signal: AbortSignal.timeout(2000),
          });
          if (wellKnown.ok) {
            const meta = (await wellKnown.json()) as any;
            if (typeof meta?.environmentId === "string" && meta.environmentId) {
              env.t3EnvironmentId = meta.environmentId;
              base.t3EnvironmentId = meta.environmentId;
            }
          }
        } catch {}
      }
    } else {
      base.error = `HTTP ${res.status}`;
    }
  } catch (err: any) {
    base.latencyMs = Date.now() - start;
    base.error = err?.name === "TimeoutError" ? "timeout" : String(err?.message || "unreachable");
  }
  return base;
}

export interface LiveT3ProviderSummary {
  instanceId: string;
  driver: string;
  displayName: string;
  enabled: boolean;
  status: string;
  authStatus: string;
  modelCount: number;
  subProviders: string[];
  usageWindows: number;
  usageUnavailableReason: string | null;
  message: string | null;
}

const providerCache = new Map<string, { ts: number; providers: LiveT3ProviderSummary[] }>();
const providerInFlight = new Map<string, Promise<LiveT3ProviderSummary[]>>();
const PROVIDER_CACHE_TTL_MS = 90_000;

export function getCachedT3Providers(envId: string): LiveT3ProviderSummary[] {
  return providerCache.get(envId)?.providers || [];
}

export function refreshT3ProvidersBackground(env: T3EnvironmentConfig): void {
  if (!env.token) return;
  const cached = providerCache.get(env.id);
  if (cached && Date.now() - cached.ts < PROVIDER_CACHE_TTL_MS) return;
  if (providerInFlight.has(env.id)) return;
  const p = fetchT3Providers(env).finally(() => {
    providerInFlight.delete(env.id);
  });
  providerInFlight.set(env.id, p);
  void p.catch(() => {});
}

export async function fetchT3Providers(
  env: T3EnvironmentConfig,
  opts?: { force?: boolean; refresh?: boolean }
): Promise<LiveT3ProviderSummary[]> {
  if (!env.token) return [];
  const cached = providerCache.get(env.id);
  if (!opts?.force && !opts?.refresh && cached && Date.now() - cached.ts < PROVIDER_CACHE_TTL_MS) {
    return cached.providers;
  }
  const wsUrl = new URL("/ws?orchestrationProtocol=2", env.upstreamUrl);
  wsUrl.protocol = wsUrl.protocol === "https:" ? "wss:" : "ws:";
  const tag = opts?.refresh ? "server.refreshProviders" : "server.getConfig";
  const payload = opts?.refresh ? { fresh: true } : {};

  const rawProviders: any[] = await new Promise((resolve) => {
    let settled = false;
    let ws: UpstreamWsHandle | null = null;
    const done = (val: any[]) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      try { ws?.close(); } catch {}
      resolve(val);
    };
    const timer = setTimeout(() => done(cached?.providers || []), opts?.refresh ? 25_000 : 4_000);
    try {
      ws = openEnvUpstreamWs(env, "/ws?orchestrationProtocol=2", {
        headers: {
          Authorization: `Bearer ${env.token}`,
          "x-t3-orchestration-protocol": "2",
        },
      });
    } catch {
      done(cached?.providers || []);
      return;
    }
    ws.onopen = () => {
      ws?.send(JSON.stringify({ _tag: "Request", id: "prov-1", tag, payload, headers: [] }));
    };
    ws.onmessage = (data) => {
      try {
        const txt = typeof data === "string" ? data : new TextDecoder().decode(data);
        const msg = JSON.parse(txt);
        if (msg._tag === "Exit" && String(msg.requestId) === "prov-1") {
          const list = msg.exit?._tag === "Success" ? msg.exit.value?.providers : null;
          done(Array.isArray(list) ? list : []);
        }
      } catch {}
    };
    ws.onerror = () => done(cached?.providers || []);
    ws.onclose = () => done(cached?.providers || []);
  });

  if (rawProviders.length === 0 && cached && !opts?.refresh) {
    return cached.providers;
  }

  const summaries: LiveT3ProviderSummary[] = rawProviders.map((p: any) => {
    const models: any[] = Array.isArray(p.models) ? p.models : [];
    const subSet = new Set<string>();
    for (const m of models) {
      if (typeof m?.subProvider === "string" && m.subProvider) subSet.add(m.subProvider);
      else if (typeof m?.slug === "string" && m.slug.includes("/")) subSet.add(m.slug.split("/")[0]!);
    }
    return {
      instanceId: String(p.instanceId || p.provider || ""),
      driver: String(p.driver || p.provider || ""),
      displayName: String(p.displayName || p.instanceId || p.provider || ""),
      enabled: Boolean(p.enabled),
      status: String(p.status || "unknown"),
      authStatus: String(p.auth?.status || "unknown"),
      modelCount: models.length,
      subProviders: Array.from(subSet).sort(),
      usageWindows: Array.isArray(p.usageLimits?.windows) ? p.usageLimits.windows.length : 0,
      usageUnavailableReason: p.usageLimits?.unavailable?.reason ? String(p.usageLimits.unavailable.reason) : null,
      message: p.message ? String(p.message) : null,
    };
  });
  providerCache.set(env.id, { ts: Date.now(), providers: summaries });
  return summaries;
}

export async function fetchT3Shell(
  env: T3EnvironmentConfig,
  opts?: { timeoutMs?: number }
): Promise<{
  online: boolean;
  authenticated: boolean;
  latencyMs: number;
  projects: LiveT3Project[];
  threads: LiveT3Thread[];
  error?: string;
}> {
  const start = Date.now();
  if (!env.token) {
    return { online: false, authenticated: false, latencyMs: 0, projects: [], threads: [], error: "no_token" };
  }
  const timeoutMs = opts?.timeoutMs ?? 5000;
  try {
    const headers = {
      Authorization: `Bearer ${env.token}`,
      "x-t3-orchestration-protocol": "2",
    };
    const [shellSettled, wellKnownSettled] = await Promise.allSettled([
      fetchEnvUpstream(env, "/api/orchestration/shell", {
        headers,
        signal: AbortSignal.timeout(timeoutMs),
      }),
      env.t3EnvironmentId
        ? Promise.resolve(null)
        : fetchEnvUpstream(env, "/.well-known/t3/environment", {
            headers: { Authorization: `Bearer ${env.token}` },
            signal: AbortSignal.timeout(Math.min(timeoutMs, 3000)),
          }),
    ]);

    const shellRes = shellSettled.status === "fulfilled" ? shellSettled.value : null;
    const wellKnownRes = wellKnownSettled.status === "fulfilled" ? wellKnownSettled.value : null;
    if (!env.t3EnvironmentId && wellKnownRes?.ok) {
      try {
        const meta = (await wellKnownRes.json()) as any;
        if (typeof meta?.environmentId === "string" && meta.environmentId) {
          env.t3EnvironmentId = meta.environmentId;
        }
      } catch {}
    }

    const shell = shellRes?.ok ? ((await shellRes.json()) as any) : null;
    let rawProjects: any[] | null = Array.isArray(shell?.projects) ? shell.projects : null;

    // Only call /api/projects as fallback when /api/orchestration/shell did not include projects.
    let projRes: Response | null = null;
    if (rawProjects === null) {
      try {
        projRes = await fetchEnvUpstream(env, "/api/projects", {
          headers: { Authorization: `Bearer ${env.token}` },
          signal: AbortSignal.timeout(Math.min(timeoutMs, 4000)),
        });
        if (projRes.ok) {
          const projJson = (await projRes.json()) as any;
          if (Array.isArray(projJson?.projects)) rawProjects = projJson.projects;
        }
      } catch {}
    }

    const latencyMs = Date.now() - start;
    if (!shellRes?.ok && !projRes?.ok) {
      const reason = shellRes
        ? `shell HTTP ${shellRes.status}`
        : String(shellSettled.status === "rejected" ? shellSettled.reason : "unreachable");
      return { online: false, authenticated: false, latencyMs, projects: [], threads: [], error: reason };
    }
    const rawThreads: any[] = shell?.threads || [];

    const projects: LiveT3Project[] = (rawProjects || [])
      .filter((p) => !p.deletedAt)
      .map((p) => ({
        id: p.id,
        title: sanitizeThreadTitle(p.title || p.workspaceRoot || p.id),
        rawTitle: p.title || p.workspaceRoot || p.id,
        workspaceRoot: p.workspaceRoot || "",
        pinnedAt: p.pinnedAt ?? null,
        archivedAt: p.archivedAt ?? null,
        updatedAt: p.updatedAt || p.createdAt || "",
        envId: env.id,
        envLabel: env.label,
      }));

    const threads: LiveT3Thread[] = rawThreads
      .filter((t) => !t.deletedAt && !t.archivedAt)
      .map((t) => ({
        id: t.id,
        projectId: t.projectId,
        title: sanitizeThreadTitle(t.title),
        rawTitle: t.title,
        status: t.status || "idle",
        providerInstanceId: t.providerInstanceId ?? null,
        model: t.modelSelection?.model ?? null,
        branch: t.branch ?? null,
        worktreePath: t.worktreePath ?? null,
        pendingRuntimeRequest: t.pendingRuntimeRequest ?? null,
        settled: t.settledOverride === "settled" || (!!t.settledAt && !t.unsettledAt),
        pinned: !!t.pinnedAt,
        updatedAt: t.updatedAt || t.createdAt || "",
        createdAt: t.createdAt || "",
        envId: env.id,
        envLabel: env.label,
        t3EnvironmentId: env.t3EnvironmentId,
      }))
      .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));

    return { online: true, authenticated: true, latencyMs, projects, threads };
  } catch (err: any) {
    return {
      online: false,
      authenticated: false,
      latencyMs: Date.now() - start,
      projects: [],
      threads: [],
      error: String(err?.message || err),
    };
  }
}
