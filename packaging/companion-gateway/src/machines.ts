import type { T3EnvironmentConfig } from "./config";
import { fetchEnvUpstream } from "./nodeLink";

/** A machine as the unified T3 client sees it: the Companion env plus its T3 environment id. */
export interface CompanionMachine {
  envId: string;
  label: string;
  online: boolean;
  environmentId: string | null;
}

interface DescriptorProbe {
  online: boolean;
  environmentId: string | null;
  at: number;
}

const PROBE_TTL_MS = 20_000;
const PROBE_TIMEOUT_MS = 2_000;
const probes = new Map<string, DescriptorProbe>();
const probeInFlight = new Map<string, Promise<DescriptorProbe>>();

/** Keeps the descriptor probe cache warm from the shared background fleet poller. */
export function updateMachineProbeCache(envId: string, online: boolean, environmentId: string | null): void {
  const prev = probes.get(envId);
  probes.set(envId, {
    online,
    environmentId: environmentId || prev?.environmentId || null,
    at: Date.now(),
  });
}

async function probeDescriptor(env: T3EnvironmentConfig): Promise<DescriptorProbe> {
  const existing = probeInFlight.get(env.id);
  if (existing) return existing;
  const run = (async () => {
    let probe: DescriptorProbe;
    try {
      const res = await fetchEnvUpstream(env, "/.well-known/t3/environment", {
        signal: AbortSignal.timeout(PROBE_TIMEOUT_MS),
      });
      const body = res.ok ? ((await res.json()) as { environmentId?: unknown }) : null;
      probe = {
        online: res.ok,
        environmentId:
          typeof body?.environmentId === "string" ? body.environmentId : (env.t3EnvironmentId ?? null),
        at: Date.now(),
      };
    } catch {
      probe = { online: false, environmentId: env.t3EnvironmentId ?? null, at: Date.now() };
    }
    probes.set(env.id, probe);
    return probe;
  })().finally(() => {
    probeInFlight.delete(env.id);
  });
  probeInFlight.set(env.id, run);
  return run;
}

/**
 * The machines a unified client should pair: an admin's own machines plus user machines marked
 * `adminPairable`, or every machine assigned to a user. Machines without a gateway token cannot
 * mint pairing links and are left out.
 */
export function pairableEnvs(
  role: "admin" | "user",
  authorized: readonly T3EnvironmentConfig[],
): T3EnvironmentConfig[] {
  return authorized.filter(
    (env) => !!env.token && (role === "user" || env.ownerRole === "admin" || env.adminPairable === true),
  );
}

export async function listMachines(envs: readonly T3EnvironmentConfig[]): Promise<CompanionMachine[]> {
  const now = Date.now();
  return Promise.all(
    envs.map(async (env) => {
      const cached = probes.get(env.id);
      if (cached) {
        if (now - cached.at >= PROBE_TTL_MS) void probeDescriptor(env);
        return { envId: env.id, label: env.label, online: cached.online, environmentId: cached.environmentId };
      }
      const probe = await probeDescriptor(env);
      return { envId: env.id, label: env.label, online: probe.online, environmentId: probe.environmentId };
    }),
  );
}

export type PairingLink =
  | { ok: true; pairingUrl: string; pairPageUrl: string; code: string; host: string; expiresAt: string | null }
  | { ok: false; host: string; error: string };

/** A one-time pairing link for `env` on its own `<envId>.<publicHost>` subdomain. */
export async function mintPairingLink(
  env: T3EnvironmentConfig,
  publicHostname: string,
  clientLabel: string,
): Promise<PairingLink> {
  const host = `https://${env.id}.${publicHostname}`;
  if (!env.token) return { ok: false, host, error: "节点尚未接入，请先运行下方接入命令" };
  try {
    const res = await fetchEnvUpstream(env, "/api/auth/pairing-token", {
      method: "POST",
      headers: { Authorization: `Bearer ${env.token}`, "Content-Type": "application/json" },
      body: JSON.stringify({ label: clientLabel }),
      signal: AbortSignal.timeout(4_000),
    });
    if (!res.ok) return { ok: false, host, error: `HTTP ${res.status}` };
    const data = (await res.json()) as { credential?: unknown; expiresAt?: unknown };
    const code = typeof data.credential === "string" ? data.credential : "";
    if (!code) return { ok: false, host, error: "empty pairing credential" };
    const token = encodeURIComponent(code);
    return {
      ok: true,
      code,
      host,
      pairingUrl: `${host}#token=${token}`,
      pairPageUrl: `${host}/pair#token=${token}`,
      expiresAt: typeof data.expiresAt === "string" ? data.expiresAt : null,
    };
  } catch (err) {
    return { ok: false, host, error: err instanceof Error ? err.message : String(err) };
  }
}

/**
 * CORS for the machine endpoints, which the desktop app (`t3code://app`) calls with the gateway
 * cookie. Only the gateway's own hosts and the desktop app get credentialed access; Electron
 * strips `Origin`, so an origin-less request from Electron counts as the desktop app.
 * Returns null for a cross-site origin, which must be refused.
 */
export function machinesCorsHeaders(req: Request, publicHostname: string): Record<string, string> | null {
  const origin = req.headers.get("origin");
  const ua = req.headers.get("user-agent") || "";
  let allowOrigin: string | null = null;
  if (origin === null) {
    allowOrigin = /Electron|T3Code|HapiCode|Hapi Code/i.test(ua) ? "t3code://app" : "";
  } else if (/^(t3code|t3code-dev|app|file|capacitor):\/\//i.test(origin)) {
    allowOrigin = origin;
  } else {
    try {
      const parsed = new URL(origin);
      const host = parsed.hostname.toLowerCase();
      if (
        (parsed.protocol === "https:" && (host === publicHostname || host.endsWith(`.${publicHostname}`))) ||
        ((parsed.protocol === "http:" || parsed.protocol === "https:") && (host === "localhost" || host === "127.0.0.1"))
      ) {
        allowOrigin = origin;
      }
    } catch {}
  }
  if (allowOrigin === null) return null;
  if (allowOrigin === "") return { "cache-control": "no-store" };
  return {
    "cache-control": "no-store",
    "access-control-allow-origin": allowOrigin,
    "access-control-allow-credentials": "true",
    "access-control-allow-methods": "GET, POST, DELETE, OPTIONS",
    "access-control-allow-headers": "content-type, authorization",
    "access-control-expose-headers": "x-voice-id, x-voice-upstream, x-sample-rate",
    vary: "Origin, User-Agent",
  };
}
