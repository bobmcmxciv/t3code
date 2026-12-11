import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { loadConfig, type T3EnvironmentConfig } from "./config";
import {
  ENV_COOKIE_NAME,
  GatewayAuthStore,
  hashScryptPassword,
  parseCookies,
  SESSION_COOKIE_NAME,
  sha256Hex,
  signSessionToken,
  verifySessionToken,
  type SessionClaims,
} from "./auth";
import { CompanionStore, isAntigravityProviderId, type CompanionSubscriptionRow, type UsageIngestRow } from "./store";
import { HapiLegacyReader } from "./hapiLegacy";
import {
  checkT3Health,
  fetchT3Providers,
  fetchT3Shell,
  getCachedT3Providers,
  refreshT3ProvidersBackground,
  sanitizeThreadTitle,
  type LiveT3Project,
  type LiveT3Thread,
} from "./t3Client";
import { attachUpstreamWebSocket, proxyHttpToT3, type WsRelayData } from "./proxy";
import { getPortalStaticAssets, renderLoginPage, renderOverlayScript, renderPortalApp } from "./portalUi";
import {
  answerVoiceQuestion,
  assistVoiceSession,
  attachQwenRealtimeWebSocket,
  createLiveVoiceTurnEventStream,
  createSummarizeSpeechEventStream,
  createVoiceOpeningEventStream,
  enrollSpeakerVoiceprint,
  getVoiceCatalog,
  openVoiceGreetingPcmStream,
  openVoicePcmStream,
  summarizeMessageForSpeech,
  synthesizeVoiceWav,
  transcribeAudioPcm,
} from "./voice";
import { fetchCx2ccUsage, generateAiBriefing, generateProjectDigest } from "./briefing";
import { CompanionPushService, renderServiceWorkerJs } from "./push";
import { handleSelfHostedT3ServiceRequest } from "./t3Services";
import { listMachines, machinesCorsHeaders, mintPairingLink, pairableEnvs, updateMachineProbeCache } from "./machines";
import { serveWebClient, webClientInstalled } from "./webClient";
import {
  fetchEnvUpstream,
  getNodeLinkStats,
  handleNodeLinkClose,
  handleNodeLinkMessage,
  hasNodeLink,
  registerNodeLink,
  setNodeLinkStateListener,
} from "./nodeLink";

const config = loadConfig();
const store = new CompanionStore(config.dataDir);
store.seedFromEnvironments(config.environments, config.primaryHostName);
const authStore = new GatewayAuthStore(config.hapiDataDir, store);
const hapiLegacy = new HapiLegacyReader(config.hapiDataDir);
const pushService = new CompanionPushService(config);
/** The unified multi-machine T3 web client build served at `/` in unified UI mode. */
const WEB_CLIENT_DIR = path.resolve(config.dataDir, "web-client", "current");
/** Legacy beta subdomain redirected cleanly to the unified primary web client. */
const LEGACY_BETA_SUBDOMAIN = "bobuddy";

function unifiedClientFor(claims: SessionClaims | null): boolean {
  return claims !== null && resolveUiMode(claims) === "unified";
}

/** The mode `/` serves for this user; unified needs the client build to be installed. */
export function resolveUiMode(claims: SessionClaims): "unified" | "classic" {
  if (!webClientInstalled(WEB_CLIENT_DIR)) return "classic";
  const override = store.getSetting(`ui.mode.${claims.username.trim().toLowerCase()}`);
  return override === "unified" || override === "classic" ? override : "unified";
}

function json(data: unknown, status = 200, extraHeaders?: Record<string, string>): Response {
  return new Response(JSON.stringify(data), {
    status,
    headers: { "content-type": "application/json; charset=utf-8", ...(extraHeaders || {}) },
  });
}

function getEnvById(id: string): T3EnvironmentConfig | undefined {
  return config.environments.find((e) => e.id === id);
}

const lastGoodShells = new Map<string, { at: number; projects: LiveT3Project[]; threads: LiveT3Thread[] }>();
const environmentIds = new Map<string, string>();

function getAuthorizedEnvs(claims: SessionClaims): T3EnvironmentConfig[] {
  if (claims.role === "admin") return config.environments;
  const uname = claims.username.toLowerCase();
  const binding = store.getUserBinding(claims.username);
  return config.environments.filter(
    (e) =>
      e.ownerRole === "user" &&
      (e.assignedUsername?.toLowerCase() === uname || (binding && e.id === binding.envId))
  );
}

function resolveAuthorizedEnv(claims: SessionClaims, requestedEnvId?: string): T3EnvironmentConfig | null {
  const allowed = getAuthorizedEnvs(claims);
  const requested = allowed.find((env) => env.id === requestedEnvId);
  if (requested) return requested;
  const withActivity = allowed
    .map((env) => ({ env, updatedAt: lastGoodShells.get(env.id)?.threads[0]?.updatedAt || "" }))
    .filter((entry) => entry.updatedAt)
    .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))[0];
  if (withActivity) return withActivity.env;
  return allowed.find((env) => prevEnvOnline.get(env.id) === true) || allowed[0] || null;
}

function normalizePathKey(p: string): string {
  return p.replace(/\\/g, "/").replace(/\/+$/, "").toLowerCase();
}

function basenameOf(p: string): string {
  const norm = normalizePathKey(p);
  const segs = norm.split("/").filter(Boolean);
  return segs[segs.length - 1] || norm;
}

function authenticateRequest(req: Request): { claims: SessionClaims | null; activeEnvCookie?: string } {
  const cookies = parseCookies(req.headers.get("cookie"));
  const claims = verifySessionToken(cookies[SESSION_COOKIE_NAME], config.jwtSecret);
  if (claims) {
    return { claims, activeEnvCookie: cookies[ENV_COOKIE_NAME] };
  }
  const auth = req.headers.get("authorization") || "";
  if (auth.startsWith("Bearer ")) {
    const raw = auth.slice(7).trim();
    if (raw) {
      const user = authStore.authenticateApiToken(raw);
      if (user) {
        return {
          claims: { uid: user.id, username: user.username, role: user.role, exp: Math.floor(Date.now() / 1000) + 300 },
        };
      }
    }
  }
  return { claims: null };
}

function isDirectT3ClientAuth(req: Request): boolean {
  const auth = req.headers.get("authorization") || "";
  const dpop = req.headers.get("dpop");
  if (dpop) return true;
  if (auth.startsWith("DPoP ")) return true;
  if (auth.startsWith("Bearer ")) {
    const raw = auth.slice(7).trim();
    if (!raw || raw.startsWith("hapi_mu_") || raw.startsWith("t3c_")) return false;
    if (authStore.authenticateApiToken(raw)) return false;
    return true;
  }
  return false;
}

function isPublicStaticAsset(pathname: string): boolean {
  if (pathname.includes("..")) return false;
  if (pathname.startsWith("/assets/")) return true;
  return (
    pathname === "/favicon.ico" ||
    pathname === "/apple-touch-icon.png" ||
    pathname === "/manifest.webmanifest" ||
    pathname === "/robots.txt"
  );
}

function listAvailableDownloads(): Array<{ name: string; sizeBytes: number; mtimeMs: number; url: string }> {
  if (!fs.existsSync(config.downloadsDir)) return [];
  try {
    return fs
      .readdirSync(config.downloadsDir)
      .filter((f) => /\.(?:apk|dmg|ipa|pkg)$/i.test(f))
      .map((name) => {
        const st = fs.statSync(path.join(config.downloadsDir, name));
        return {
          name,
          sizeBytes: st.size,
          mtimeMs: st.mtimeMs,
          url: `/_portal/downloads/${encodeURIComponent(name)}`,
        };
      })
      .sort((a, b) => b.mtimeMs - a.mtimeMs);
  } catch {
    return [];
  }
}

async function dispatchNotifications(payload: {
  event: string;
  title: string;
  detail: string;
  envId: string;
  threadId?: string | null;
}) {
  // 1. Browser / Mobile Web Push (VAPID) — strictly scoped so non-admin users never receive admin node alerts
  const url = payload.threadId
    ? `/_portal/open-thread?envId=${encodeURIComponent(payload.envId)}&threadId=${encodeURIComponent(payload.threadId)}`
    : `/_portal/`;
  const env = getEnvById(payload.envId);
  const pushTargets =
    env?.ownerRole === "user" && env.assignedUsername
      ? Array.from(new Set(env.adminPairable ? [env.assignedUsername, "admin"] : [env.assignedUsername]))
      : ["admin"];
  for (const pushTargetUser of pushTargets) {
    void pushService
      .sendToAll(store, { title: payload.title, body: payload.detail, tag: payload.event, url }, pushTargetUser)
      .catch(() => {});
  }

  // 2. Optional external Webhook (admin-configured)
  const webhookUrl = store.getSetting("notify.webhookUrl");
  if (!webhookUrl || !/^https?:\/\//i.test(webhookUrl)) return;
  try {
    await fetch(webhookUrl, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        source: "t3-companion",
        publicUrl: config.publicUrl,
        timestamp: new Date().toISOString(),
        ...payload,
        msg_type: "text",
        content: { text: `[T3 Companion] ${payload.title}\n${payload.detail}` },
        text: `[T3 Companion] ${payload.title} — ${payload.detail}`,
      }),
      signal: AbortSignal.timeout(5000),
    });
  } catch {}
}

// --- Unified Hot Snapshot Cache & Background Fleet Watcher (15s SWR + offline backoff) ---
interface EnvLiveSnapshot {
  online: boolean;
  authenticated: boolean;
  latencyMs: number | null;
  error?: string;
  projects: LiveT3Project[];
  threads: LiveT3Thread[];
  updatedAt: number;
  consecutiveFailures: number;
  nextRetryAt: number;
}

const envSnapshots = new Map<string, EnvLiveSnapshot>();
const envRefreshInFlight = new Map<string, Promise<void>>();
const ENV_STALE_MS = 15_000;
const prevEnvOnline = new Map<string, boolean>();
const prevThreadState = new Map<string, { status: string; pending: boolean }>();
let watcherInitialized = false;

let cachedCx2cc: { at: number; data: any } = { at: 0, data: null };
let cx2ccInFlight: Promise<void> | null = null;
let cachedVoiceSummary: { at: number; data: any } = { at: 0, data: null };
let voiceSummaryInFlight: Promise<void> | null = null;
const ADMIN_AUX_TTL_MS = 90_000;

function refreshAdminAuxCaches(force = false): Promise<void> {
  const now = Date.now();
  const tasks: Promise<void>[] = [];
  if (force || now - cachedCx2cc.at >= ADMIN_AUX_TTL_MS) {
    if (!cx2ccInFlight) {
      cx2ccInFlight = fetchCx2ccUsage(config)
        .then((res) => {
          cachedCx2cc = { at: Date.now(), data: res.ok ? res.data : cachedCx2cc.data };
        })
        .catch(() => {})
        .finally(() => {
          cx2ccInFlight = null;
        });
    }
    tasks.push(cx2ccInFlight);
  }
  if (force || now - cachedVoiceSummary.at >= ADMIN_AUX_TTL_MS) {
    if (!voiceSummaryInFlight) {
      voiceSummaryInFlight = getVoiceCatalog(config, store, "admin")
        .then((vc) => {
          cachedVoiceSummary = {
            at: Date.now(),
            data: {
              online: vc.online,
              status: vc.status,
              latencyMs: vc.latencyMs,
              upstreamHost: vc.upstreamHost,
              engine: vc.engine,
              speaker: vc.speaker,
              device: vc.device,
              defaultVoice: vc.defaultVoice,
              voiceCount: vc.voices.length,
              voiceprintCount: vc.voiceprintCount,
              ownVoiceprintCount: vc.ownVoiceprintCount,
              qwenRealtimeReady: vc.qwenRealtimeReady,
              voiceQaReady: vc.voiceQaReady,
              lanUrl: vc.lanAccess?.url || null,
            },
          };
        })
        .catch(() => {})
        .finally(() => {
          voiceSummaryInFlight = null;
        });
    }
    tasks.push(voiceSummaryInFlight);
  }
  return Promise.all(tasks).then(() => {});
}

function refreshSingleEnv(env: T3EnvironmentConfig, opts?: { force?: boolean; timeoutMs?: number }): Promise<void> {
  const now = Date.now();
  const prev = envSnapshots.get(env.id);
  if (!opts?.force && prev) {
    if (now - prev.updatedAt < ENV_STALE_MS) return Promise.resolve();
    if (!prev.online && prev.nextRetryAt > now) return Promise.resolve();
  }
  const existing = envRefreshInFlight.get(env.id);
  if (existing) return existing;

  const task = (async () => {
    const res = env.token
      ? await fetchT3Shell(env, { timeoutMs: opts?.timeoutMs ?? 5000 })
      : { online: false, authenticated: false, latencyMs: 0, projects: [] as LiveT3Project[], threads: [] as LiveT3Thread[], error: "no_token" };

    const doneAt = Date.now();
    const prevSnap = envSnapshots.get(env.id);
    const consecutiveFailures = res.online ? 0 : (prevSnap?.consecutiveFailures || 0) + 1;
    // Fast-fail ECONNREFUSED can recheck in 20s; stalled/timeout hosts back off up to 60s.
    const isSlowFail = !res.online && res.latencyMs >= 800;
    const backoffMs = res.online ? 0 : isSlowFail ? Math.min(60_000, 20_000 * consecutiveFailures) : 20_000;

    envSnapshots.set(env.id, {
      online: res.online,
      authenticated: res.authenticated,
      latencyMs: res.latencyMs,
      error: res.error,
      projects: res.projects,
      threads: res.threads,
      updatedAt: doneAt,
      consecutiveFailures,
      nextRetryAt: res.online ? 0 : doneAt + backoffMs,
    });

    if (res.online) {
      lastGoodShells.set(env.id, { at: doneAt, projects: res.projects, threads: res.threads });
      if (env.t3EnvironmentId) environmentIds.set(env.id, env.t3EnvironmentId);
      refreshT3ProvidersBackground(env);
    }
    updateMachineProbeCache(env.id, res.online, env.t3EnvironmentId || environmentIds.get(env.id) || null);

    if (env.token) {
      const wasOnline = prevEnvOnline.get(env.id);
      if (watcherInitialized && wasOnline !== undefined && wasOnline !== res.online) {
        const title = res.online ? `节点 ${env.id.toUpperCase()} 已上线` : `节点 ${env.id.toUpperCase()} 离线`;
        const detail = res.online ? `${res.projects.length} 项目 / ${res.threads.length} 线程` : res.error || "连接中断";
        store.addEvent({ kind: res.online ? "node_online" : "node_offline", envId: env.id, title, detail });
        void dispatchNotifications({ event: res.online ? "node_online" : "node_offline", title, detail, envId: env.id });
      }
      prevEnvOnline.set(env.id, res.online);

      if (res.online) {
        for (const t of res.threads.slice(0, 60)) {
          const key = `${env.id}:${t.id}`;
          const curPending = !!t.pendingRuntimeRequest;
          const prevT = prevThreadState.get(key);
          if (watcherInitialized && prevT) {
            if (!prevT.pending && curPending) {
              const title = `待审批：${t.title}`;
              const detail = `${env.id.toUpperCase()} · ${t.providerInstanceId || "agent"} 正在等待人工确认`;
              store.addEvent({ kind: "pending_approval", envId: env.id, threadId: t.id, title, detail });
              void dispatchNotifications({ event: "pending_approval", title, detail, envId: env.id, threadId: t.id });
            } else if (
              (prevT.status === "running" || prevT.status === "waiting") &&
              (t.status === "completed" || t.status === "idle")
            ) {
              const title = `线程完成：${t.title}`;
              const detail = `${env.id.toUpperCase()} · ${prevT.status} → ${t.status}`;
              store.addEvent({ kind: "thread_finished", envId: env.id, threadId: t.id, title, detail });
              void dispatchNotifications({ event: "thread_finished", title, detail, envId: env.id, threadId: t.id });
            }
          }
          prevThreadState.set(key, { status: t.status, pending: curPending });
        }
      }
    }
  })()
    .catch(() => {})
    .finally(() => {
      envRefreshInFlight.delete(env.id);
    });

  envRefreshInFlight.set(env.id, task);
  return task;
}

function triggerEnvsRefresh(envs: readonly T3EnvironmentConfig[], opts?: { force?: boolean; timeoutMs?: number }): Promise<void> {
  return Promise.all(envs.map((env) => refreshSingleEnv(env, opts))).then(() => {});
}

async function refreshEnvsBounded(
  envs: readonly T3EnvironmentConfig[],
  opts: { force?: boolean; maxWaitMs: number; timeoutMs?: number }
): Promise<void> {
  const work = triggerEnvsRefresh(envs, { force: opts.force, timeoutMs: opts.timeoutMs });
  await Promise.race([
    work,
    new Promise<void>((resolve) => setTimeout(resolve, opts.maxWaitMs)),
  ]);
}

async function pollFleetWatcher() {
  try {
    await triggerEnvsRefresh(config.environments, { timeoutMs: 5000 });
    watcherInitialized = true;
    void refreshAdminAuxCaches(false);
  } catch {}
}

setInterval(() => void pollFleetWatcher(), 15_000);
setTimeout(() => void pollFleetWatcher(), 100);

type MergedSubscriptionCard = CompanionSubscriptionRow & { machines: string[]; polledBy: string };

function buildMergedSubscriptions(): MergedSubscriptionCard[] {
  const normSubProvider = (raw: string): string => {
    const p = String(raw || "").trim().toLowerCase();
    if (p === "claude") return "anthropic";
    if (p === "codex") return "openai-codex";
    if (p === "zhipu-coding-plan" || p === "zai" || p === "zhipu") return "glm";
    if (p === "grok" || p === "xai") return "xai-oauth";
    if (p === "kimi-code" || p === "moonshot") return "kimi";
    if (p === "alibaba-token-plan" || p === "alibaba-coding-plan" || p === "dashscope") return "qwen";
    if (p === "antigravity-acp" || p === "google-antigravity") return "antigravity";
    return p;
  };
  const normSubWindows = (raw: unknown): any[] => {
    if (!Array.isArray(raw)) return [];
    return raw
      .map((w: any) => {
        if (!w || typeof w !== "object") return null;
        const usedPct = Number(w.usedPercent ?? w.used_percent ?? w.utilization);
        return {
          key: String(w.key || w.label || "window"),
          label: String(w.label || w.key || "周期"),
          usedPercent: Number.isFinite(usedPct) ? Math.round(usedPct * 10) / 10 : null,
          resetsAt: Number.isFinite(Number(w.resetsAt ?? w.reset_at)) ? Number(w.resetsAt ?? w.reset_at) : null,
          status: String(w.status || w.severity || "ok"),
        };
      })
      .filter(Boolean);
  };
  const mergedSubMap = new Map<string, MergedSubscriptionCard>();
  const allRawSubs: Array<CompanionSubscriptionRow & { _src: "hapi" | "central" }> = [
    ...hapiLegacy.readSubscriptions().map((s) => ({ ...s, _src: "hapi" as const })),
    ...store.listStandaloneSubscriptions().map((s) => ({ ...s, _src: "central" as const })),
  ];
  for (const s of allRawSubs) {
    const provider = normSubProvider(s.provider);
    // Drop only stale HAPI legacy antigravity rows; accept fresh VIRCS-polled central agy usage snapshots.
    if (isAntigravityProviderId(provider) && s._src === "hapi") continue;
    const rawAcct = String(s.accountKey || "default").trim();
    const normAcct = rawAcct.toLowerCase();
    const isSingleAcctGeneric = normAcct === "default" || normAcct.startsWith("api_key|secret:");
    const isStaleHapi = s._src === "hapi" && Date.now() - (s.reportedAt || 0) > 12 * 3600_000;
    let dedupeKey = `${provider}::${normAcct}`;
    if (isSingleAcctGeneric || isStaleHapi) {
      const existingSameProv = Array.from(mergedSubMap.entries()).find(
        ([k, v]) => k.startsWith(`${provider}::`) && (isSingleAcctGeneric || v.polledBy !== "HAPI 继承")
      );
      if (existingSameProv) dedupeKey = existingSameProv[0];
    } else {
      const genericOrStaleEntry = Array.from(mergedSubMap.entries()).find(
        ([k, v]) =>
          k === `${provider}::default` ||
          k.startsWith(`${provider}::api_key|secret:`) ||
          (s._src === "central" && k.startsWith(`${provider}::`) && v.polledBy === "HAPI 继承" && Date.now() - (v.reportedAt || 0) > 12 * 3600_000)
      );
      if (genericOrStaleEntry && genericOrStaleEntry[0] !== dedupeKey) {
        const old = genericOrStaleEntry[1];
        mergedSubMap.delete(genericOrStaleEntry[0]);
        mergedSubMap.set(dedupeKey, old);
      }
    }
    const machineName = String(s.machine || "").trim();
    const normRow: MergedSubscriptionCard = {
      ...s,
      provider,
      accountKey: rawAcct || "default",
      windows: normSubWindows(s.windows),
      machines: machineName ? [machineName] : [],
      polledBy: s._src === "central" ? machineName || "VIRCS" : "HAPI 继承",
    };
    const prev = mergedSubMap.get(dedupeKey);
    if (!prev) {
      mergedSubMap.set(dedupeKey, normRow);
    } else {
      const machines = [...prev.machines];
      if (machineName && !machines.includes(machineName)) machines.push(machineName);
      const prevHasData = (Array.isArray(prev.windows) && prev.windows.length > 0) || prev.balance != null;
      const nextHasData = (Array.isArray(normRow.windows) && normRow.windows.length > 0) || normRow.balance != null;
      const prevIsCentral = prev.polledBy !== "HAPI 继承";
      const nextIsCentral = normRow.polledBy !== "HAPI 继承";
      const preferNext =
        (nextIsCentral && !prevIsCentral && (nextHasData || !prevHasData)) ||
        (!normRow.error && !!prev.error && nextHasData) ||
        (nextHasData && !prevHasData) ||
        (nextIsCentral === prevIsCentral && (normRow.reportedAt || 0) > (prev.reportedAt || 0) && (nextHasData || !prevHasData));
      if (preferNext) {
        mergedSubMap.set(dedupeKey, {
          ...normRow,
          accountKey: normRow.accountKey !== "default" && !normRow.accountKey.startsWith("api_key|secret:") ? normRow.accountKey : prev.accountKey,
          planName: normRow.planName || prev.planName,
          machines,
        });
      } else {
        prev.machines = machines;
      }
    }
  }
  const SUB_PROVIDER_ORDER: Record<string, number> = {
    anthropic: 1,
    "openai-codex": 2,
    "xai-oauth": 3,
    antigravity: 4,
    glm: 5,
    deepseek: 6,
    kimi: 7,
    qwen: 8,
    devin: 9,
    cx2cc: 10,
  };
  const codexEmails = new Set(
    Array.from(mergedSubMap.values())
      .filter((x) => x.provider === "openai-codex")
      .map((x) => x.accountKey.toLowerCase())
  );
  return Array.from(mergedSubMap.values())
    .filter((x) => !(x.provider === "cx2cc" && codexEmails.has(x.accountKey.toLowerCase())))
    .sort(
      (a, b) => (SUB_PROVIDER_ORDER[a.provider] ?? 50) - (SUB_PROVIDER_ORDER[b.provider] ?? 50) || (b.reportedAt || 0) - (a.reportedAt || 0)
    );
}

let cachedUsageBrief: { at: number; totals: any; hostCount: number } | null = null;
function getCachedUsageBrief(): { totals: any; hostCount: number } {
  const now = Date.now();
  if (cachedUsageBrief && now - cachedUsageBrief.at < 30_000) {
    return { totals: cachedUsageBrief.totals, hostCount: cachedUsageBrief.hostCount };
  }
  const summary = store.getUsageSummary("all");
  cachedUsageBrief = { at: now, totals: summary.totals, hostCount: summary.byHost?.length || 0 };
  return { totals: cachedUsageBrief.totals, hostCount: cachedUsageBrief.hostCount };
}

function collectCachedEnvsData(visibleEnvs: readonly T3EnvironmentConfig[]) {
  const telemetryMap = store.listNodeTelemetry();
  const allProjects: LiveT3Project[] = [];
  const allThreads: LiveT3Thread[] = [];
  const envStats = visibleEnvs.map((env) => {
    const snap = envSnapshots.get(env.id);
    const online = snap?.online ?? false;
    let projects: LiveT3Project[] = snap?.projects || [];
    let threads: LiveT3Thread[] = snap?.threads || [];
    let stale = false;
    let staleSince: number | undefined;
    if (!online) {
      const cached = lastGoodShells.get(env.id);
      if (cached) {
        stale = true;
        staleSince = cached.at;
        projects = cached.projects.map((project) => ({ ...project, stale: true, staleSince: cached.at }));
        threads = cached.threads.map((thread) => ({ ...thread, stale: true, staleSince: cached.at }));
      }
    }
    allProjects.push(...projects);
    allThreads.push(...threads);
    const provs = getCachedT3Providers(env.id);
    return {
      id: env.id,
      label: env.label,
      host: env.host,
      upstreamUrl: env.upstreamUrl,
      ownerRole: env.ownerRole,
      assignedUsername: env.assignedUsername,
      notes: env.notes,
      t3EnvironmentId: env.t3EnvironmentId || environmentIds.get(env.id) || undefined,
      transport: hasNodeLink(env.id) ? "wss" : "tunnel",
      online,
      authenticated: snap?.authenticated ?? false,
      hasToken: !!env.token,
      latencyMs: snap?.latencyMs ?? null,
      error: snap?.error,
      stale,
      staleSince,
      projectCount: projects.length,
      threadCount: threads.length,
      providers: provs.filter((p) => p.enabled),
      telemetry: telemetryMap[env.id] || null,
    };
  });
  allThreads.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
  return { envStats, allProjects, allThreads };
}

function buildProjectAndThreadMeta(claims: SessionClaims, allProjects: LiveT3Project[], allThreads: LiveT3Thread[]) {
  const legacyWork =
    claims.role === "admin"
      ? hapiLegacy.readWorkOverview(1)
      : { lines: [], folders: [], dismissedCount: 0, briefing: null };

  const lineMap = new Map<string, any>();
  for (const l of legacyWork.lines) lineMap.set(l.id, l);
  if (claims.role === "admin") {
    for (const cl of store.listCustomWorkLines()) lineMap.set(cl.id, cl);
  }
  const mergedLines = Array.from(lineMap.values()).sort((a, b) => (a.sort ?? 100) - (b.sort ?? 100));
  const overrides = store.listProjectOverrides();
  const folderLineByBase = new Map<string, string>();
  for (const f of legacyWork.folders) {
    if (!f.lineId) continue;
    const pathPart = f.projectKey.includes(":") ? f.projectKey.split(":").slice(1).join(":") : f.projectKey;
    folderLineByBase.set(normalizePathKey(pathPart), f.lineId);
    folderLineByBase.set(basenameOf(pathPart), f.lineId);
  }
  const lineNameById = new Map(mergedLines.map((l) => [l.id, l.name]));
  const threadsByProj = new Map<string, LiveT3Thread[]>();
  for (const t of allThreads) {
    const key = `${t.envId}:${t.projectId}`;
    const arr = threadsByProj.get(key) || [];
    arr.push(t);
    threadsByProj.set(key, arr);
  }
  const projMetaByEnvProjId = new Map<
    string,
    { title: string; projectKey: string; lineId: string | null; lineName: string | null }
  >();
  for (const p of allProjects) {
    const projectTitleForKey = p.workspaceRoot || p.rawTitle || p.title;
    const projectKey = `${p.envId}:${normalizePathKey(projectTitleForKey)}`;
    const ov = overrides[projectKey];
    const base = basenameOf(projectTitleForKey);
    const lineId = ov
      ? ov.lineId || null
      : folderLineByBase.get(normalizePathKey(p.workspaceRoot)) || folderLineByBase.get(base) || null;
    const lineName = lineId ? lineNameById.get(lineId) || null : null;
    projMetaByEnvProjId.set(`${p.envId}:${p.id}`, { title: p.title, projectKey, lineId, lineName });
  }
  return { legacyWork, mergedLines, overrides, folderLineByBase, lineNameById, threadsByProj, projMetaByEnvProjId };
}

function buildPortalThreadsData(claims: SessionClaims, scopedEnvs: readonly T3EnvironmentConfig[]) {
  const { allProjects, allThreads } = collectCachedEnvsData(scopedEnvs);
  const { projMetaByEnvProjId } = buildProjectAndThreadMeta(claims, allProjects, allThreads);
  const enrichedThreads = allThreads.slice(0, 300).map((t) => {
    const pm = projMetaByEnvProjId.get(`${t.envId}:${t.projectId}`);
    return {
      ...t,
      projectTitle: pm?.title || "未关联项目",
      projectKey: pm?.projectKey || null,
      lineId: pm?.lineId || null,
      lineName: pm?.lineName || null,
    };
  });
  return {
    threads: enrichedThreads,
    totalThreadCount: allThreads.length,
    activeThreadCount: allThreads.filter((t) => !t.settled).length,
  };
}

function buildPortalOverviewData(
  claims: SessionClaims,
  activeEnv: T3EnvironmentConfig | null,
  opts: { full?: boolean } = {}
) {
  const full = opts.full === true;
  const visibleEnvs = getAuthorizedEnvs(claims);
  const { envStats, allProjects, allThreads } = collectCachedEnvsData(visibleEnvs);
  const { legacyWork, mergedLines, threadsByProj, projMetaByEnvProjId } = buildProjectAndThreadMeta(
    claims,
    allProjects,
    allThreads
  );

  const companionBriefing = claims.role === "admin" ? store.getLatestBriefing() : null;
  const legacyBriefingData = (legacyWork.briefing as any)?.data;
  const activeBriefing =
    companionBriefing ||
    (legacyBriefingData
      ? {
          summary: legacyBriefingData.summary || "",
          groups: legacyBriefingData.groups || [],
          model: legacyBriefingData.model || "hapi-legacy",
          generatedAt: (legacyWork.briefing as any)?.generatedAt || 0,
          source: "hapi",
        }
      : null);

  const digests =
    claims.role === "admin"
      ? hapiLegacy.readDigestsSummary()
      : { sessionDigestCount: 0, projectDigests: [], recentSessionDigests: [] };
  const companionProjDigests = claims.role === "admin" ? store.listCompanionProjectDigests() : {};
  const digestByBase = new Map<string, { overview: string; stage: string | null }>();
  for (const pd of digests.projectDigests) {
    if (pd.overview || pd.status || pd.stage) {
      digestByBase.set(basenameOf(pd.path), {
        overview: pd.overview || pd.status || "",
        stage: pd.stage || null,
      });
    }
  }

  const enrichedProjects = allProjects.map((p) => {
    const pm = projMetaByEnvProjId.get(`${p.envId}:${p.id}`)!;
    const base = basenameOf(p.workspaceRoot || p.rawTitle || p.title);
    const pThreads = threadsByProj.get(`${p.envId}:${p.id}`) || [];
    const runningThreads = pThreads.filter(
      (t) => t.status === "running" || t.status === "waiting" || !!t.pendingRuntimeRequest
    ).length;
    const cDigest = companionProjDigests[pm.projectKey];
    const hDigest = digestByBase.get(base);
    return {
      ...p,
      rawTitle: full ? p.rawTitle : undefined,
      projectKey: pm.projectKey,
      lineId: pm.lineId,
      lineName: pm.lineName,
      digestOverview: cDigest?.overview || hDigest?.overview || null,
      digestStage: cDigest?.stage || hDigest?.stage || null,
      digestTodos: cDigest?.todos || [],
      threadCount: pThreads.length,
      runningThreads,
      latestThread: pThreads[0]
        ? {
            id: pThreads[0].id,
            t3EnvironmentId: pThreads[0].t3EnvironmentId,
          }
        : null,
      recentThreads: pThreads.slice(0, 3).map((t) => ({
        id: t.id,
        title: t.title,
        rawTitle: full ? t.rawTitle : undefined,
        status: t.status,
        settled: t.settled,
        pending: !!t.pendingRuntimeRequest,
        updatedAt: t.updatedAt,
        envId: t.envId,
        t3EnvironmentId: t.t3EnvironmentId,
        stale: t.stale || undefined,
      })),
    };
  });

  const enrichThread = (t: LiveT3Thread) => {
    const pm = projMetaByEnvProjId.get(`${t.envId}:${t.projectId}`);
    return {
      ...t,
      projectTitle: pm?.title || "未关联项目",
      projectKey: pm?.projectKey || null,
      lineId: pm?.lineId || null,
      lineName: pm?.lineName || null,
    };
  };

  const attentionThreads = allThreads
    .filter((t) => t.pendingRuntimeRequest || t.status === "running" || t.status === "waiting")
    .slice(0, 30)
    .map(enrichThread);

  const enrichedThreads = full ? allThreads.slice(0, 300).map(enrichThread) : [];
  const subscriptions = claims.role === "admin" ? buildMergedSubscriptions() : [];
  const usageSummaryBrief = claims.role === "admin" ? getCachedUsageBrief() : null;

  const basePayload: Record<string, unknown> = {
    me: {
      uid: claims.uid,
      username: claims.username,
      role: claims.role,
      activeEnvId: activeEnv?.id || null,
      uiMode: resolveUiMode(claims),
    },
    environments: envStats,
    projects: enrichedProjects,
    threads: enrichedThreads,
    threadsDeferred: !full,
    attentionThreads,
    totalThreadCount: allThreads.length,
    activeThreadCount: allThreads.filter((t) => !t.settled).length,
    workOverview: {
      lines: mergedLines,
      folders: full ? legacyWork.folders : [],
      dismissedCount: legacyWork.dismissedCount,
      briefing: activeBriefing,
    },
    digests: { sessionDigestCount: digests.sessionDigestCount, projectDigestCount: digests.projectDigests.length },
    usageSummaryBrief,
    subscriptionCount: subscriptions.length,
    voice:
      claims.role === "admin"
        ? cachedVoiceSummary.data || { online: false, status: "检测中", latencyMs: 0, voiceCount: 0 }
        : null,
    downloads: listAvailableDownloads(),
    push: {
      vapidPublicKey: pushService.getPublicKey(),
      subscriptionCount: store.listPushSubscriptions(claims.role === "admin" ? undefined : claims.username).length,
    },
  };

  if (full) {
    const accounts =
      claims.role === "admin"
        ? authStore.listAccounts().map((a) => ({
            ...a,
            boundEnvId: store.getUserBinding(a.username)?.envId || (a.role === "admin" ? "vircs" : null),
          }))
        : [];
    const storedMem = store.getUserMemory(claims.username);
    const hapiMem = storedMem ? null : authStore.getHapiAccountMemory(claims.username);
    basePayload.subscriptions = subscriptions;
    basePayload.cx2ccUsage = cachedCx2cc.data;
    basePayload.usageLedger = claims.role === "admin" ? store.getUsageSummary("all") : null;
    basePayload.memory = {
      text: storedMem?.memory ?? hapiMem ?? "",
      source: storedMem ? "companion" : hapiMem ? "hapi-inherited" : "empty",
      updatedAt: storedMem?.updatedAt ?? null,
    };
    basePayload.events = claims.role === "admin" ? store.listRecentEvents(25) : [];
    basePayload.webhookConfigured = claims.role === "admin" ? Boolean(store.getSetting("notify.webhookUrl")) : false;
    basePayload.accounts = accounts;
    basePayload.cliGrants = claims.role === "admin" ? store.listCliGrants() : [];
  }

  return basePayload;
}

type ExtendedWsData = WsRelayData & {
  kind?: "t3" | "qwen" | "node-link";
  qwenModel?: string;
  envId?: string;
  agentInfo?: string;
};

setNodeLinkStateListener((envId, connected) => {
  const env = getEnvById(envId);
  if (!env) return;
  const prev = envSnapshots.get(envId);
  if (prev) {
    prev.nextRetryAt = 0;
    prev.consecutiveFailures = 0;
  }
  void refreshSingleEnv(env, { force: true, timeoutMs: connected ? 4500 : 2500 });
});

function timingSafeEqualStr(a: string, b: string): boolean {
  const ab = Buffer.from(a, "utf8");
  const bb = Buffer.from(b, "utf8");
  if (ab.length !== bb.length || ab.length === 0) return false;
  return crypto.timingSafeEqual(ab, bb);
}

const server = Bun.serve<ExtendedWsData>({
  hostname: config.listenHost,
  port: config.listenPort,
  idleTimeout: 120,
  maxRequestBodySize: 600 * 1024 * 1024,

  async fetch(req, srv) {
    const url = new URL(req.url);
    const pathname = url.pathname;

    // 0. Per-host native T3 subdomain routing: <envId>.<publicHostname>
    // Allows native T3 mobile & desktop clients to pair and talk DPoP/Bearer/WS directly with each host.
    const publicHostname = (() => {
      try {
        return new URL(config.publicUrl).hostname.toLowerCase();
      } catch {
        return "t3.example.com";
      }
    })();
    const escapedPublicHost = publicHostname.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    const publicOriginRe = new RegExp(`^https:\\/\\/([a-z0-9-]+\\.)?${escapedPublicHost}$`, "i");
    const incomingHost = (req.headers.get("x-forwarded-host") || req.headers.get("host") || "")
      .split(",")[0]!
      .trim()
      .toLowerCase()
      .replace(/:\d+$/, "");

    // Lightweight fast-path (<2ms SQLite) centralized subscriptions feed for T3 Official Usage UI
    // Works on both root publicHostname and any <envId>.<publicHostname> subdomain + Desktop/Mobile CORS.
    if (pathname === "/_portal/api/subscriptions") {
      const origin = req.headers.get("origin") || "";
      const ua = req.headers.get("user-agent") || "";
      const isAllowedExplicitOrigin =
        /^https?:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/i.test(origin) ||
        publicOriginRe.test(origin) ||
        /^(t3code|t3code-dev|app|file|capacitor):\/\//i.test(origin);
      // Electron's RemoteRequestHeaders strips Origin: t3code://app on outbound fetches;
      // reflect t3code://app when credentials:include is used so Chromium never sees ACAO:*.
      const allowOrigin = isAllowedExplicitOrigin
        ? origin
        : !origin && /Electron|T3Code|HapiCode|Hapi Code/i.test(ua)
          ? "t3code://app"
          : !origin
            ? "*"
            : "";
      const allowCreds = Boolean(allowOrigin && allowOrigin !== "*");
      const corsHeaders: Record<string, string> = {
        "cache-control": "no-store",
        ...(allowOrigin
          ? {
              "access-control-allow-origin": allowOrigin,
              "access-control-allow-methods": "GET, OPTIONS",
              "access-control-allow-headers": "content-type, authorization",
              ...(allowCreds ? { "access-control-allow-credentials": "true" } : {}),
              vary: "Origin, User-Agent",
            }
          : {}),
      };
      if (req.method === "OPTIONS") {
        return new Response(null, { status: 204, headers: corsHeaders });
      }
      if (req.method === "GET") {
        const { claims: authedClaims } = authenticateRequest(req);
        if (authedClaims?.role !== "admin") {
          return new Response(JSON.stringify({ subscriptions: [], generatedAt: Date.now() }), {
            status: 200,
            headers: { "content-type": "application/json; charset=utf-8", ...corsHeaders },
          });
        }
        const subs = buildMergedSubscriptions().map((s) => {
          const rawBal = s.balance as any;
          const normBalance =
            typeof rawBal === "number"
              ? rawBal
              : rawBal && typeof rawBal === "object" && typeof rawBal.amount === "number"
                ? rawBal.amount
                : null;
          const normCurrency =
            s.currency ??
            (rawBal && typeof rawBal === "object" && typeof rawBal.currency === "string"
              ? rawBal.currency
              : null);
          return {
            provider: s.provider,
            accountKey: s.accountKey,
            planName: s.planName ?? null,
            balance: normBalance,
            currency: normCurrency,
            windows: s.windows,
            error: s.error ?? null,
            machines: s.machines,
            polledBy: s.polledBy,
            reportedAt: s.reportedAt ?? null,
          };
        });
        return new Response(JSON.stringify({ subscriptions: subs, generatedAt: Date.now() }), {
          status: 200,
          headers: { "content-type": "application/json; charset=utf-8", ...corsHeaders },
        });
      }
    }

    // Machines the unified T3 client (web root or desktop app) pairs on their own subdomains.
    // Before subdomain routing: the desktop app calls these on the gateway host cross-origin.
    if (pathname === "/_portal/api/machines" || pathname === "/_portal/api/machines/pair") {
      const cors = machinesCorsHeaders(req, publicHostname);
      if (cors === null) return json({ error: "forbidden_origin" }, 403);
      if (req.method === "OPTIONS") return new Response(null, { status: 204, headers: cors });
      const { claims: machineClaims } = authenticateRequest(req);
      if (!machineClaims) return json({ error: "unauthorized" }, 401, cors);
      const pairable = pairableEnvs(machineClaims.role, getAuthorizedEnvs(machineClaims));
      if (pathname === "/_portal/api/machines" && req.method === "GET") {
        return json({ machines: await listMachines(pairable) }, 200, cors);
      }
      if (pathname === "/_portal/api/machines/pair" && req.method === "POST") {
        const body = (await req.json().catch(() => ({}))) as { envId?: unknown };
        const envId = String(body.envId ?? "").trim().toLowerCase();
        const target = pairable.find((env) => env.id === envId);
        if (!target) return json({ error: "forbidden" }, 403, cors);
        const link = await mintPairingLink(target, publicHostname, "T3 统一工作区");
        return link.ok
          ? json({ pairingUrl: link.pairingUrl, expiresAt: link.expiresAt }, 200, cors)
          : json({ error: link.error }, 502, cors);
      }
      return json({ error: "method_not_allowed" }, 405, cors);
    }

    // Open-source On-Device Offline Neural TTS Model Distribution (Sherpa-ONNX Kokoro v1.1 int8, Apache-2.0).
    // Public read-only endpoints so iOS URLSession & Android HttpURLConnection can download models directly with Range resume.
    if (pathname === "/_portal/api/voice/local-models" || pathname.startsWith("/_portal/api/voice/local-models/")) {
      const cors = machinesCorsHeaders(req, publicHostname);
      if (cors === null) return json({ error: "forbidden_origin" }, 403);
      if (req.method === "OPTIONS") return new Response(null, { status: 204, headers: cors });

      const modelsDir = path.join(config.downloadsDir, "voice-models");
      const allowedModels: Record<
        string,
        {
          id: string;
          name: string;
          description: string;
          engine: "kokoro";
          version: string;
          sampleRate: number;
          numSpeakers: number;
          defaultSpeakerId: number;
          speakers: Array<{ id: number; code: string; name: string; lang: "zh" | "en"; gender: "female" | "male" }>;
        }
      > = {
        "kokoro-int8-multi-lang-v1_1": {
          id: "kokoro-int8-multi-lang-v1_1",
          name: "Kokoro v1.1 中英双语（int8）",
          description: "本地离线神经语音（24kHz · 103声线 · 零网络依赖 · 首音约 150-350ms）",
          engine: "kokoro",
          version: "1.1-int8",
          sampleRate: 24000,
          numSpeakers: 103,
          defaultSpeakerId: 3,
          speakers: [
            { id: 3, code: "zf_001", name: "清岚女声 (zf_001)", lang: "zh", gender: "female" },
            { id: 4, code: "zf_002", name: "柔和女声 (zf_002)", lang: "zh", gender: "female" },
            { id: 5, code: "zf_003", name: "知性女声 (zf_003)", lang: "zh", gender: "female" },
            { id: 6, code: "zf_004", name: "轻快女声 (zf_004)", lang: "zh", gender: "female" },
            { id: 10, code: "zf_008", name: "温润女声 (zf_008)", lang: "zh", gender: "female" },
            { id: 58, code: "zm_009", name: "沉稳男声 (zm_009)", lang: "zh", gender: "male" },
            { id: 59, code: "zm_010", name: "清朗男声 (zm_010)", lang: "zh", gender: "male" },
            { id: 60, code: "zm_011", name: "自然男声 (zm_011)", lang: "zh", gender: "male" },
            { id: 0, code: "af_maple", name: "Maple (English Female)", lang: "en", gender: "female" },
            { id: 2, code: "bf_vale", name: "Vale (British Female)", lang: "en", gender: "female" },
          ],
        },
      };

      const readModelFileMeta = (modelId: string) => {
        const zipPath = path.join(modelsDir, `${modelId}.zip`);
        const shaPath = path.join(modelsDir, `${modelId}.zip.sha256`);
        if (!fs.existsSync(zipPath)) return null;
        const st = fs.statSync(zipPath);
        let sha256 = "";
        if (fs.existsSync(shaPath)) {
          sha256 = fs.readFileSync(shaPath, "utf-8").trim().split(/\s+/)[0] || "";
        }
        return { zipPath, sizeBytes: st.size, mtimeMs: st.mtimeMs, sha256 };
      };

      if (pathname === "/_portal/api/voice/local-models" && req.method === "GET") {
        const models = Object.values(allowedModels).map((meta) => {
          const fileMeta = readModelFileMeta(meta.id);
          return {
            ...meta,
            available: Boolean(fileMeta),
            sizeBytes: fileMeta?.sizeBytes ?? 0,
            sha256: fileMeta?.sha256 ?? "",
            downloadUrl: `/_portal/api/voice/local-models/${encodeURIComponent(meta.id)}/download`,
          };
        });
        return json({ ok: true, models }, 200, cors);
      }

      const dlMatch = pathname.match(/^\/_portal\/api\/voice\/local-models\/([a-zA-Z0-9._-]+)\/download$/);
      if (dlMatch && (req.method === "GET" || req.method === "HEAD")) {
        const modelId = dlMatch[1]!;
        if (!allowedModels[modelId]) return json({ error: "model_not_found" }, 404, cors);
        const fileMeta = readModelFileMeta(modelId);
        if (!fileMeta) return json({ error: "model_not_uploaded" }, 404, cors);
        const file = Bun.file(fileMeta.zipPath);
        const totalSize = file.size;
        const baseHeaders: Record<string, string> = {
          ...cors,
          "content-type": "application/zip",
          "content-disposition": `attachment; filename="${modelId}.zip"`,
          "accept-ranges": "bytes",
          "cache-control": "public, max-age=86400",
          ...(fileMeta.sha256 ? { "x-model-sha256": fileMeta.sha256 } : {}),
        };
        const rangeHeader = req.headers.get("range");
        if (rangeHeader && /^bytes=\d*-\d*$/i.test(rangeHeader)) {
          const [, rawStart, rawEnd] = rangeHeader.match(/^bytes=(\d*)-(\d*)$/) || [];
          let start = rawStart ? Number(rawStart) : 0;
          let end = rawEnd ? Number(rawEnd) : totalSize - 1;
          if (!rawStart && rawEnd) {
            start = Math.max(0, totalSize - Number(rawEnd));
            end = totalSize - 1;
          }
          if (start >= totalSize || end < start) {
            return new Response(null, { status: 416, headers: { ...cors, "content-range": `bytes */${totalSize}` } });
          }
          end = Math.min(end, totalSize - 1);
          return new Response(req.method === "HEAD" ? null : file.slice(start, end + 1), {
            status: 206,
            headers: {
              ...baseHeaders,
              "content-range": `bytes ${start}-${end}/${totalSize}`,
              "content-length": String(end - start + 1),
            },
          });
        }
        return new Response(req.method === "HEAD" ? null : file, {
          status: 200,
          headers: { ...baseHeaders, "content-length": String(totalSize) },
        });
      }
      return json({ error: "not_found" }, 404, cors);
    }

    // Voice Gateway HTTP APIs (Admin-only: G14 VoxCPM2 TTS + Summary + In-Session Voice Q&A/Command + CAM++).
    // Placed before subdomain routing with CORS so hosted Web, Electron Desktop, and Mobile RN can call directly.
    if (pathname.startsWith("/_portal/api/voice/") && pathname !== "/_portal/api/voice/qwen-ws") {
      const cors = machinesCorsHeaders(req, publicHostname);
      if (cors === null) return json({ error: "forbidden_origin" }, 403);
      if (req.method === "OPTIONS") return new Response(null, { status: 204, headers: cors });
      const { claims: voiceClaims } = authenticateRequest(req);
      if (!voiceClaims) return json({ error: "unauthorized" }, 401, cors);
      if (voiceClaims.role !== "admin") return json({ error: "forbidden" }, 403, cors);

      if (pathname === "/_portal/api/voice/catalog" && req.method === "GET") {
        const force = url.searchParams.get("refresh") === "1";
        return json(await getVoiceCatalog(config, store, voiceClaims.username, force), 200, cors);
      }

      if (pathname === "/_portal/api/voice/preferences" && req.method === "POST") {
        const body = (await req.json().catch(() => ({}))) as any;
        const defaultVoice = String(body.defaultVoice || "").trim();
        if (!defaultVoice || !/^[a-zA-Z0-9_-]{1,48}$/.test(defaultVoice)) {
          return json({ error: "invalid voice id" }, 400, cors);
        }
        store.setSetting("voice.default", defaultVoice);
        return json({ ok: true, defaultVoice }, 200, cors);
      }

      if (pathname === "/_portal/api/voice/tts-stream" && req.method === "POST") {
        const body = (await req.json().catch(() => ({}))) as any;
        const text = String(body.text || "").trim();
        const voice = String(body.voice || store.getSetting("voice.default") || "manbo").trim();
        if (!text) return json({ error: "missing text" }, 400, cors);
        try {
          const { stream, sampleRate, upstream } = await openVoicePcmStream(config, text, voice, req.signal);
          return new Response(stream, {
            status: 200,
            headers: {
              ...cors,
              "access-control-expose-headers": "x-sample-rate, x-voice-id, x-voice-upstream",
              "content-type": `audio/pcm; rate=${sampleRate}; channels=1; format=s16le`,
              "cache-control": "no-store",
              "x-accel-buffering": "no",
              "x-voice-id": voice,
              "x-voice-upstream": upstream,
              "x-sample-rate": String(sampleRate),
            },
          });
        } catch (err: any) {
          return json({ error: String(err?.message || err) }, 502, cors);
        }
      }

      if (pathname === "/_portal/api/voice/greeting" && req.method === "POST") {
        const body = (await req.json().catch(() => ({}))) as any;
        const voice = String(body.voice || store.getSetting("voice.default") || "manbo").trim();
        try {
          const { stream, sampleRate, text, cacheHit } = await openVoiceGreetingPcmStream(
            config,
            voice,
            req.signal
          );
          return new Response(stream, {
            status: 200,
            headers: {
              ...cors,
              "access-control-expose-headers": "x-sample-rate, x-voice-id, x-greeting-cache, x-greeting-text",
              "content-type": `audio/pcm; rate=${sampleRate}; channels=1; format=s16le`,
              "cache-control": "no-store",
              "x-accel-buffering": "no",
              "x-voice-id": voice,
              "x-sample-rate": String(sampleRate),
              "x-greeting-cache": cacheHit ? "hit" : "miss",
              "x-greeting-text": encodeURIComponent(text),
            },
          });
        } catch (err: any) {
          return json({ error: String(err?.message || err) }, 502, cors);
        }
      }

      if (pathname === "/_portal/api/voice/opening" && req.method === "POST") {
        const body = (await req.json().catch(() => ({}))) as any;
        const stream = createVoiceOpeningEventStream(
          config,
          {
            mode: body.mode === "brief" ? "brief" : "greet",
            voice: String(body.voice || store.getSetting("voice.default") || "manbo").trim(),
            threadTitle: body.threadTitle,
            projectTitle: body.projectTitle,
            pendingRequest: body.pendingRequest,
            messages: body.messages,
          },
          req.signal
        );
        return new Response(stream, {
          status: 200,
          headers: {
            ...cors,
            "content-type": "text/event-stream; charset=utf-8",
            "cache-control": "no-store",
            "x-accel-buffering": "no",
          },
        });
      }

      if (pathname === "/_portal/api/voice/transcribe" && req.method === "POST") {
        try {
          const rawBytes = new Uint8Array(await req.arrayBuffer());
          const res = await transcribeAudioPcm(config, rawBytes, req.signal);
          return json({ ok: true, ...res }, 200, cors);
        } catch (err: any) {
          return json({ error: String(err?.message || err) }, 502, cors);
        }
      }

      if (pathname === "/_portal/api/voice/live-turn" && req.method === "POST") {
        const body = (await req.json().catch(() => ({}))) as any;
        const stream = createLiveVoiceTurnEventStream(
          config,
          store,
          voiceClaims.username,
          {
            audioBase64: typeof body.audioBase64 === "string" ? body.audioBase64 : undefined,
            transcript: typeof body.transcript === "string" ? body.transcript : undefined,
            mode: body.mode,
            listenMode: body.listenMode,
            threadTitle: body.threadTitle,
            projectTitle: body.projectTitle,
            pendingRequest: body.pendingRequest,
            pendingInstruction: body.pendingInstruction,
            messages: body.messages,
            history: body.history,
          },
          req.signal
        );
        return new Response(stream, {
          status: 200,
          headers: {
            ...cors,
            "content-type": "text/event-stream; charset=utf-8",
            "cache-control": "no-store",
            "x-accel-buffering": "no",
          },
        });
      }

      if (pathname === "/_portal/api/voice/summarize-stream" && req.method === "POST") {
        const body = (await req.json().catch(() => ({}))) as any;
        const text = String(body.text || "").trim();
        const maxChars = typeof body.maxChars === "number" ? body.maxChars : 240;
        if (!text) return json({ error: "missing text" }, 400, cors);
        const stream = createSummarizeSpeechEventStream(config, text, maxChars, req.signal);
        return new Response(stream, {
          status: 200,
          headers: {
            ...cors,
            "content-type": "text/event-stream; charset=utf-8",
            "cache-control": "no-store",
            "x-accel-buffering": "no",
          },
        });
      }

      if (pathname === "/_portal/api/voice/tts" && req.method === "POST") {
        const body = (await req.json().catch(() => ({}))) as any;
        const text = String(body.text || "").trim();
        const voice = String(body.voice || store.getSetting("voice.default") || "manbo").trim();
        if (!text) return json({ error: "missing text" }, 400, cors);
        try {
          const { wav, sampleRate, upstream } = await synthesizeVoiceWav(config, text, voice);
          return new Response(wav, {
            status: 200,
            headers: {
              ...cors,
              "content-type": "audio/wav",
              "cache-control": "no-store",
              "x-voice-id": voice,
              "x-voice-upstream": upstream,
              "x-sample-rate": String(sampleRate),
            },
          });
        } catch (err: any) {
          return json({ error: String(err?.message || err) }, 502, cors);
        }
      }

      if (pathname === "/_portal/api/voice/summarize" && req.method === "POST") {
        const body = (await req.json().catch(() => ({}))) as any;
        const text = String(body.text || "").trim();
        const maxChars = typeof body.maxChars === "number" ? body.maxChars : 220;
        if (!text) return json({ error: "missing text" }, 400, cors);
        try {
          const res = await summarizeMessageForSpeech(config, text, maxChars);
          return json({ ok: true, ...res }, 200, cors);
        } catch (err: any) {
          return json({ error: String(err?.message || err) }, 502, cors);
        }
      }

      if (pathname === "/_portal/api/voice/session-assist" && req.method === "POST") {
        const body = (await req.json().catch(() => ({}))) as any;
        const transcript = String(body.transcript || "").trim();
        if (!transcript) return json({ error: "missing transcript" }, 400, cors);
        try {
          const res = await assistVoiceSession(config, {
            transcript,
            mode: body.mode,
            threadTitle: body.threadTitle,
            projectTitle: body.projectTitle,
            messages: body.messages,
            pendingRequest: body.pendingRequest,
          });
          return json({ ok: true, ...res }, 200, cors);
        } catch (err: any) {
          return json({ error: String(err?.message || err) }, 502, cors);
        }
      }

      if (pathname === "/_portal/api/voice/speaker/enroll" && req.method === "POST") {
        try {
          const pcm = new Uint8Array(await req.arrayBuffer());
          const res = await enrollSpeakerVoiceprint(config, store, voiceClaims.username, pcm);
          return json(res, 200, cors);
        } catch (err: any) {
          return json({ error: String(err?.message || err) }, 422, cors);
        }
      }

      if (pathname === "/_portal/api/voice/speaker" && req.method === "DELETE") {
        store.clearUserVoiceprint(voiceClaims.username);
        return json({ ok: true }, 200, cors);
      }

      if (pathname === "/_portal/api/voice/qa" && req.method === "POST") {
        const body = (await req.json().catch(() => ({}))) as any;
        const question = String(body.question || "").trim();
        if (!question) return json({ error: "missing question" }, 400, cors);
        try {
          const shells = await Promise.all(config.environments.filter((e) => !!e.token).map((e) => fetchT3Shell(e)));
          const projects = shells.flatMap((s) => s.projects);
          const threads = shells.flatMap((s) => s.threads).sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
          const res = await answerVoiceQuestion(config, question, projects, threads);
          return json({ ok: true, ...res }, 200, cors);
        } catch (err: any) {
          return json({ error: String(err?.message || err) }, 502, cors);
        }
      }

      return json({ error: "not_found" }, 404, cors);
    }

    if (incomingHost === `${LEGACY_BETA_SUBDOMAIN}.${publicHostname}`) {
      return new Response(null, {
        status: 302,
        headers: {
          Location: `https://${publicHostname}${pathname}${url.search}`,
          "cache-control": "no-store",
        },
      });
    }

    if (incomingHost && incomingHost.endsWith(`.${publicHostname}`)) {
      const subId = incomingHost.slice(0, -(publicHostname.length + 1));
      const subEnv = getEnvById(subId);
      if (!subEnv) {
        return json({ error: "unknown_environment", host: incomingHost }, 404);
      }
      if (req.headers.get("upgrade")?.toLowerCase() === "websocket") {
        const wsUpstream = new URL(pathname + url.search, subEnv.upstreamUrl);
        wsUpstream.protocol = wsUpstream.protocol === "https:" ? "wss:" : "ws:";
        const protoHeader = req.headers.get("sec-websocket-protocol");
        const protocols = protoHeader ? protoHeader.split(",").map((s) => s.trim()).filter(Boolean) : undefined;
        const extraHeaders: Record<string, string> = {};
        const orchProto = req.headers.get("x-t3-orchestration-protocol");
        if (orchProto) extraHeaders["x-t3-orchestration-protocol"] = orchProto;
        const cookie = req.headers.get("cookie");
        if (cookie) extraHeaders["cookie"] = cookie;
        const upgraded = srv.upgrade(req, {
          data: {
            kind: "t3",
            env: subEnv,
            pathAndQuery: pathname + url.search,
            upstreamUrl: wsUpstream.toString(),
            rawAuthorization: req.headers.get("authorization") || undefined,
            dpop: req.headers.get("dpop") || undefined,
            preserveHost: incomingHost,
            origin: req.headers.get("origin") || undefined,
            extraHeaders,
            protocols,
            pending: [],
          },
        });
        return upgraded ? undefined : new Response("WebSocket upgrade failed", { status: 400 });
      }
      if (webClientInstalled(WEB_CLIENT_DIR)) {
        const served = serveWebClient(req, pathname, WEB_CLIENT_DIR);
        if (served) return served;
      }
      return proxyHttpToT3(req, subEnv, {
        passthroughAuth: true,
        injectOverlay: false,
        preserveHost: true,
        descriptorLabel: subEnv.label,
      });
    }

    // 1. Health check & root Service Worker (/sw.js for Web Push)
    if (pathname === "/_portal/health") {
      return json({
        ok: true,
        service: "t3-companion-gateway",
        publicUrl: config.publicUrl,
        environmentsConfigured: config.environments.length,
        nodeLinks: getNodeLinkStats(),
        uptimeSec: Math.floor(process.uptime()),
      });
    }

    // 1.2 Plan A: Companion Native Outbound 443 WSS Node Link (multiplexed HTTP + WS reverse proxy)
    if (pathname === "/_portal/api/node-link") {
      if (req.headers.get("upgrade")?.toLowerCase() !== "websocket") {
        return json({ error: "websocket_upgrade_required" }, 426);
      }
      const envId = String(url.searchParams.get("envId") || "").trim().toLowerCase();
      const targetEnv = getEnvById(envId);
      if (!targetEnv) {
        return json({ error: "unknown_environment" }, 404);
      }
      const rawBearer =
        req.headers.get("authorization")?.match(/^Bearer\s+(.+)$/i)?.[1]?.trim() ||
        url.searchParams.get("token")?.trim() ||
        "";
      let authorized = false;
      const { claims: linkClaims } = authenticateRequest(req);
      if (linkClaims && getAuthorizedEnvs(linkClaims).some((e) => e.id === targetEnv.id)) {
        authorized = true;
      } else if (rawBearer && targetEnv.token && timingSafeEqualStr(rawBearer, targetEnv.token)) {
        authorized = true;
      } else if (rawBearer) {
        // Check standalone/HAPI gateway API token passed via ?token= fallback
        const fakeReq = new Request(req.url, { headers: { authorization: `Bearer ${rawBearer}` } });
        const { claims: qClaims } = authenticateRequest(fakeReq);
        if (qClaims && getAuthorizedEnvs(qClaims).some((e) => e.id === targetEnv.id)) {
          authorized = true;
        }
      }
      if (!authorized) {
        return json({ error: "unauthorized" }, 401);
      }
      const upgraded = srv.upgrade(req, {
        data: {
          kind: "node-link",
          envId: targetEnv.id,
          agentInfo: req.headers.get("x-t3-node-agent") || req.headers.get("user-agent") || "",
          upstreamUrl: "",
          pending: [],
        },
      });
      return upgraded ? undefined : new Response("WebSocket upgrade failed", { status: 400 });
    }

    if (pathname === "/sw.js" || pathname === "/_portal/sw.js") {
      return new Response(renderServiceWorkerJs(), {
        headers: {
          "content-type": "application/javascript; charset=utf-8",
          "cache-control": "no-cache",
          "service-worker-allowed": "/",
        },
      });
    }

    // 1.5 Self-hosted ECS T3 services (/t3/model-manifest.json, /t3/releases/*, /t3/install.*, /t3/schema/*, /t3/privacy-policy)
    if (pathname.startsWith("/t3/")) {
      const serviceResp = handleSelfHostedT3ServiceRequest(req, pathname, config.dataDir, config.publicUrl);
      if (serviceResp) return serviceResp;
    }

    // 2. Overlay script & immutable content-hashed Portal CSS/JS assets
    if (pathname === "/_portal/overlay.js") {
      return new Response(renderOverlayScript(), {
        headers: { "content-type": "application/javascript; charset=utf-8", "cache-control": "no-cache" },
      });
    }

    if (pathname.startsWith("/_portal/static/") && (req.method === "GET" || req.method === "HEAD")) {
      const assetName = path.basename(pathname.slice("/_portal/static/".length));
      const asset = getPortalStaticAssets().byName.get(assetName);
      if (!asset) return new Response("not found", { status: 404 });
      if (req.headers.get("if-none-match") === asset.etag) {
        return new Response(null, {
          status: 304,
          headers: {
            etag: asset.etag,
            "cache-control": "public, max-age=31536000, immutable",
          },
        });
      }
      return new Response(req.method === "HEAD" ? null : asset.content, {
        status: 200,
        headers: {
          "content-type": asset.contentType,
          etag: asset.etag,
          "cache-control": "public, max-age=31536000, immutable",
        },
      });
    }

    // 2.5 Public T3 static frontend bundles
    if ((req.method === "GET" || req.method === "HEAD") && isPublicStaticAsset(pathname)) {
      const { claims, activeEnvCookie } = authenticateRequest(req);
      if (unifiedClientFor(claims)) {
        const served = serveWebClient(req, pathname, WEB_CLIENT_DIR);
        if (served) return served;
      }
      const targetEnv = claims ? resolveAuthorizedEnv(claims, activeEnvCookie) : config.environments[0];
      if (!targetEnv) return new Response("No authorized T3 environment", { status: 503 });
      return proxyHttpToT3(req, targetEnv, {
        passthroughAuth: true,
        injectOverlay: false,
        cacheStaticAsset: pathname.startsWith("/assets/"),
      });
    }

    // 3. Login / Logout
    if (pathname === "/_portal/login") {
      if (req.method === "GET") {
        return new Response(renderLoginPage(undefined, publicHostname), {
          headers: { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" },
        });
      }
      if (req.method === "POST") {
        let username = "";
        let password = "";
        let accessToken = "";
        const ct = req.headers.get("content-type") || "";
        if (ct.includes("application/json")) {
          const body = (await req.json().catch(() => ({}))) as any;
          username = String(body.username || "");
          password = String(body.password || "");
          accessToken = String(body.accessToken || body.token || "");
        } else {
          const form = await req.formData().catch(() => null);
          username = String(form?.get("username") || "");
          password = String(form?.get("password") || "");
          accessToken = String(form?.get("accessToken") || form?.get("token") || "");
        }

        const user = accessToken.trim()
          ? authStore.authenticateApiToken(accessToken)
          : authStore.authenticatePassword(username, password);

        if (!user) {
          if (ct.includes("application/json")) return json({ error: "账号、密码或 Token 无效" }, 401);
          return new Response(renderLoginPage("账号、密码或 API Token 无效", publicHostname), {
            status: 401,
            headers: { "content-type": "text/html; charset=utf-8" },
          });
        }

        const jwt = signSessionToken(user, config.jwtSecret);
        const loginClaims = {
          uid: user.id,
          username: user.username,
          role: user.role,
          exp: Math.floor(Date.now() / 1000) + 7 * 86400,
        } satisfies SessionClaims;
        const targetEnv = resolveAuthorizedEnv(loginClaims);
        const cookieDomain = config.publicUrl.startsWith("https://") ? `; Domain=.${publicHostname}` : "";
        const cookieFlags = `Path=/${cookieDomain}; HttpOnly; ${config.publicUrl.startsWith("https://") ? "SameSite=None; Secure" : "SameSite=Lax"}; Max-Age=${7 * 86400}`;
        const headers = new Headers();
        headers.append("Set-Cookie", `${SESSION_COOKIE_NAME}=${encodeURIComponent(jwt)}; ${cookieFlags}`);
        if (targetEnv) headers.append("Set-Cookie", `${ENV_COOKIE_NAME}=${encodeURIComponent(targetEnv.id)}; ${cookieFlags}`);

        if (ct.includes("application/json")) {
          headers.set("content-type", "application/json; charset=utf-8");
          return new Response(
            JSON.stringify({ ok: true, user: { username: user.username, role: user.role }, envId: targetEnv?.id || null }),
            { status: 200, headers }
          );
        }
        headers.set("Location", webClientInstalled(WEB_CLIENT_DIR) ? "/" : "/_portal/");
        return new Response(null, { status: 302, headers });
      }
    }

    if (pathname === "/_portal/logout" && req.method === "POST") {
      const headers = new Headers({ Location: "/_portal/login" });
      headers.append("Set-Cookie", `${SESSION_COOKIE_NAME}=; Path=/; HttpOnly; Max-Age=0`);
      headers.append("Set-Cookie", `${ENV_COOKIE_NAME}=; Path=/; HttpOnly; Max-Age=0`);
      if (config.publicUrl.startsWith("https://")) {
        headers.append("Set-Cookie", `${SESSION_COOKIE_NAME}=; Path=/; Domain=.${publicHostname}; HttpOnly; Max-Age=0`);
        headers.append("Set-Cookie", `${ENV_COOKIE_NAME}=; Path=/; Domain=.${publicHostname}; HttpOnly; Max-Age=0`);
      }
      return new Response(null, { status: 302, headers });
    }

    // 4. Direct T3 mobile/native client Bearer/DPoP passthrough
    if (!pathname.startsWith("/_portal") && !pathname.startsWith("/_admin") && isDirectT3ClientAuth(req)) {
      const defaultEnv = config.environments[0]!;
      if (req.headers.get("upgrade")?.toLowerCase() === "websocket") {
        const wsUpstream = new URL(pathname + url.search, defaultEnv.upstreamUrl);
        wsUpstream.protocol = wsUpstream.protocol === "https:" ? "wss:" : "ws:";
        const rawAuth = req.headers.get("authorization");
        const protoHeader = req.headers.get("sec-websocket-protocol");
        const protocols = protoHeader ? protoHeader.split(",").map((s) => s.trim()).filter(Boolean) : undefined;
        const upgraded = srv.upgrade(req, {
          data: {
            kind: "t3",
            env: defaultEnv,
            pathAndQuery: pathname + url.search,
            upstreamUrl: wsUpstream.toString(),
            token: rawAuth?.startsWith("Bearer ") ? rawAuth.slice(7) : undefined,
            protocols,
            pending: [],
          },
        });
        return upgraded ? undefined : new Response("WebSocket upgrade failed", { status: 400 });
      }
      return proxyHttpToT3(req, defaultEnv, { passthroughAuth: true, injectOverlay: false });
    }

    // 5. Require Companion Gateway Session
    const { claims, activeEnvCookie } = authenticateRequest(req);
    if (!claims) {
      if (pathname.startsWith("/_portal/api/") || pathname.startsWith("/api/")) {
        return json({ error: "unauthorized" }, 401);
      }
      return new Response(null, { status: 302, headers: { Location: "/_portal/login" } });
    }

    const activeEnv = resolveAuthorizedEnv(claims, activeEnvCookie);

    if (pathname.startsWith("/_portal/api/admin/voice-models/") && req.method === "PUT") {
      if (claims.role !== "admin") return json({ error: "forbidden" }, 403);
      const modelId = path.basename(decodeURIComponent(pathname.slice("/_portal/api/admin/voice-models/".length)));
      if (!modelId || !/^[a-zA-Z0-9._-]{3,80}$/.test(modelId)) {
        return json({ error: "invalid model id" }, 400);
      }
      const modelsDir = path.join(config.downloadsDir, "voice-models");
      fs.mkdirSync(modelsDir, { recursive: true });
      const zipPath = path.join(modelsDir, `${modelId}.zip`);
      await Bun.write(zipPath, req);
      const st = fs.statSync(zipPath);
      const hasher = new Bun.CryptoHasher("sha256");
      const stream = Bun.file(zipPath).stream();
      for await (const chunk of stream) {
        hasher.update(chunk);
      }
      const sha256 = hasher.digest("hex");
      fs.writeFileSync(path.join(modelsDir, `${modelId}.zip.sha256`), `${sha256}\n`, "utf-8");
      return json({ ok: true, id: modelId, sizeBytes: st.size, sha256 });
    }

    // 5.5 Authenticated APK / client binary download (with HTTP Range / resume support)
    if (pathname.startsWith("/_portal/api/admin/downloads/") && req.method === "PUT") {
      if (claims.role !== "admin") return json({ error: "forbidden" }, 403);
      const fname = path.basename(decodeURIComponent(pathname.slice("/_portal/api/admin/downloads/".length)));
      if (!fname || fname.includes("..") || !/^[a-zA-Z0-9._-]+\.(?:apk|dmg|ipa|pkg|zip)$/i.test(fname)) {
        return json({ error: "invalid filename" }, 400);
      }
      fs.mkdirSync(config.downloadsDir, { recursive: true });
      const fullPath = path.join(config.downloadsDir, fname);
      await Bun.write(fullPath, req);
      const st = fs.statSync(fullPath);
      store.addEvent({
        kind: "artifact_uploaded",
        envId: "ecs",
        title: `已上传客户端安装包 ${fname}`,
        detail: `${(st.size / 1048576).toFixed(1)} MB`,
      });
      return json({ ok: true, name: fname, sizeBytes: st.size, url: `/_portal/downloads/${encodeURIComponent(fname)}` });
    }

    if (pathname.startsWith("/_portal/downloads/") && (req.method === "GET" || req.method === "HEAD")) {
      const fname = path.basename(decodeURIComponent(pathname.slice("/_portal/downloads/".length)));
      if (!fname || fname.includes("..")) return json({ error: "invalid file" }, 400);
      if (claims.role !== "admin") {
        const allowedForUser =
          /\.(?:apk|dmg|ipa|pkg|zip)$/i.test(fname) ||
          fname === "onboard-macos.sh" ||
          fname === "onboard-windows.ps1" ||
          fname === "install-node-link.ps1" ||
          fname === "node-link-agent.mjs" ||
          fname === "node-heartbeat.ts" ||
          /^chisel_[a-zA-Z0-9._-]+$/.test(fname);
        if (!allowedForUser) return json({ error: "forbidden" }, 403);
      }
      const fullPath = path.join(config.downloadsDir, fname);
      if (!fs.existsSync(fullPath)) return json({ error: "not_found" }, 404);
      const file = Bun.file(fullPath);
      const totalSize = file.size;
      const contentType = fname.endsWith(".apk")
        ? "application/vnd.android.package-archive"
        : fname.endsWith(".dmg")
          ? "application/x-apple-diskimage"
          : "application/octet-stream";
      const baseHeaders: Record<string, string> = {
        "content-type": contentType,
        "content-disposition": `attachment; filename="${fname}"`,
        "accept-ranges": "bytes",
      };
      const rangeHeader = req.headers.get("range");
      if (rangeHeader && /^bytes=\d*-\d*$/i.test(rangeHeader)) {
        const [, rawStart, rawEnd] = rangeHeader.match(/^bytes=(\d*)-(\d*)$/i) || [];
        let start = rawStart ? Number(rawStart) : 0;
        let end = rawEnd ? Number(rawEnd) : totalSize - 1;
        if (!rawStart && rawEnd) {
          start = Math.max(0, totalSize - Number(rawEnd));
          end = totalSize - 1;
        }
        if (start >= totalSize || end < start) {
          return new Response(null, {
            status: 416,
            headers: { "content-range": `bytes */${totalSize}` },
          });
        }
        end = Math.min(end, totalSize - 1);
        const chunkLen = end - start + 1;
        return new Response(req.method === "HEAD" ? null : file.slice(start, end + 1), {
          status: 206,
          headers: {
            ...baseHeaders,
            "content-range": `bytes ${start}-${end}/${totalSize}`,
            "content-length": String(chunkLen),
          },
        });
      }
      return new Response(req.method === "HEAD" ? null : file, {
        status: 200,
        headers: {
          ...baseHeaders,
          "content-length": String(totalSize),
        },
      });
    }

    // 5.6 Qwen Realtime Voice WebSocket proxy (server-side DASHSCOPE_API_KEY injection)
    if (pathname === "/_portal/api/voice/qwen-ws" && req.headers.get("upgrade")?.toLowerCase() === "websocket") {
      if (claims.role !== "admin") return json({ error: "forbidden" }, 403);
      if (!config.dashscopeApiKey) return json({ error: "DASHSCOPE_API_KEY not configured" }, 503);
      const model = url.searchParams.get("model") || "qwen-omni-turbo-realtime";
      const upgraded = srv.upgrade(req, {
        data: { kind: "qwen", upstreamUrl: config.qwenRealtimeWsUrl, qwenModel: model, pending: [] },
      });
      return upgraded ? undefined : new Response("WebSocket upgrade failed", { status: 400 });
    }

    if (pathname === "/_portal/open-thread" && req.method === "GET") {
      const envId = url.searchParams.get("envId") || "";
      const threadId = url.searchParams.get("threadId") || "";
      const target = getAuthorizedEnvs(claims).find((env) => env.id === envId);
      if (!target) return json({ error: "forbidden" }, 403);
      let t3EnvironmentId = target.t3EnvironmentId || environmentIds.get(target.id) || "";
      if (!t3EnvironmentId) {
        try {
          const response = await fetchEnvUpstream(target, "/.well-known/t3/environment", {
            headers: target.token ? { Authorization: `Bearer ${target.token}` } : {},
            signal: AbortSignal.timeout(2500),
          });
          if (response.ok) {
            const descriptor: unknown = await response.json();
            if (descriptor && typeof descriptor === "object" && "environmentId" in descriptor &&
                typeof descriptor.environmentId === "string") {
              t3EnvironmentId = descriptor.environmentId;
            }
          }
        } catch {}
        if (t3EnvironmentId) environmentIds.set(target.id, t3EnvironmentId);
      }
      if (!t3EnvironmentId) {
        return new Response('<!doctype html><meta charset="utf-8"><title>节点不可用</title><main><h1>执行机暂时不可用</h1><p>无法解析此执行机的 T3 环境。</p><a href="/_portal/">返回工作台</a></main>', {
          status: 503,
          headers: { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" },
        });
      }
      try {
        const health = await fetchEnvUpstream(target, "/api/auth/session", {
          headers: target.token ? { Authorization: `Bearer ${target.token}` } : {},
          signal: AbortSignal.timeout(2500),
        });
        if (health.status >= 500) throw new Error("offline");
      } catch {
        return new Response('<!doctype html><meta charset="utf-8"><title>节点不可用</title><main><h1>执行机暂时不可用</h1><p>此执行机当前离线，请稍后重试。</p><a href="/_portal/">返回工作台</a></main>', {
          status: 503,
          headers: { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" },
        });
      }
      const headers = new Headers({ Location: threadId ? `/${encodeURIComponent(t3EnvironmentId)}/${encodeURIComponent(threadId)}` : "/" });
      if (resolveUiMode(claims) === "classic") {
        const cookieFlags = `Path=/; HttpOnly; ${config.publicUrl.startsWith("https://") ? "SameSite=None; Secure" : "SameSite=Lax"}; Max-Age=${7 * 86400}`;
        headers.append("Set-Cookie", `${ENV_COOKIE_NAME}=${encodeURIComponent(target.id)}; ${cookieFlags}`);
      }
      return new Response(null, { status: 302, headers });
    }

    if (pathname === "/_portal/api/ui-mode" && req.method === "POST") {
      const body = (await req.json().catch(() => ({}))) as { mode?: unknown };
      if (body.mode !== "unified" && body.mode !== "classic") return json({ error: "invalid mode" }, 400);
      store.setSetting(`ui.mode.${claims.username.trim().toLowerCase()}`, body.mode);
      return json({ ok: true, uiMode: body.mode });
    }

    // 6. Portal UI (lean user/status panel) & decoupled Admin Operations Console (/_admin/)
    if (pathname === "/_admin" || pathname === "/_admin/") {
      if (claims.role !== "admin") {
        return new Response("403 Forbidden: Admin console requires admin role.", {
          status: 403,
          headers: { "content-type": "text/plain; charset=utf-8", "cache-control": "no-store" },
        });
      }
      const visibleEnvs = getAuthorizedEnvs(claims);
      const hasAnySnapshot = visibleEnvs.some((env) => envSnapshots.has(env.id));
      if (!hasAnySnapshot) {
        await refreshEnvsBounded(visibleEnvs, { maxWaitMs: 2000, timeoutMs: 2000 });
      } else {
        void triggerEnvsRefresh(visibleEnvs);
      }
      void refreshAdminAuxCaches(false);
      const bootstrapData = buildPortalOverviewData(claims, activeEnv, { full: false });
      return new Response(
        renderPortalApp(true, bootstrapData, "admin", {
          publicUrl: config.publicUrl,
          hapiPublicUrl: config.hapiPublicUrl,
        }),
        {
          headers: { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" },
        },
      );
    }

    if (pathname === "/_portal" || pathname === "/_portal/") {
      const visibleEnvs = getAuthorizedEnvs(claims);
      const hasAnySnapshot = visibleEnvs.some((env) => envSnapshots.has(env.id));
      if (!hasAnySnapshot) {
        await refreshEnvsBounded(visibleEnvs, { maxWaitMs: 2000, timeoutMs: 2000 });
      } else {
        void triggerEnvsRefresh(visibleEnvs);
      }
      const bootstrapData = buildPortalOverviewData(claims, activeEnv, { full: false });
      return new Response(
        renderPortalApp(claims.role === "admin", bootstrapData, "user", {
          publicUrl: config.publicUrl,
          hapiPublicUrl: config.hapiPublicUrl,
        }),
        {
          headers: { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" },
        },
      );
    }

    if (pathname === "/_portal/api/me") {
      const allowed = getAuthorizedEnvs(claims);
      return json({
        uid: claims.uid,
        username: claims.username,
        role: claims.role,
        activeEnvId: activeEnv?.id || null,
        activeEnvLabel: activeEnv?.label || null,
        uiMode: resolveUiMode(claims),
        environments: allowed.map((e) => ({ id: e.id, label: e.label })),
      });
    }

    if (pathname === "/_portal/api/switch-env" && req.method === "POST") {
      const body = (await req.json().catch(() => ({}))) as any;
      const requested = String(body.envId || "");
      const allowed = getAuthorizedEnvs(claims);
      if (claims.role !== "admin" && !allowed.some((e) => e.id === requested)) {
        return json({ error: "forbidden: account is not authorized for this environment" }, 403);
      }
      const target = resolveAuthorizedEnv(claims, requested);
      if (!target) return json({ error: "no environment assigned" }, 404);
      const cookieFlags = `Path=/; HttpOnly; ${config.publicUrl.startsWith("https://") ? "SameSite=None; Secure" : "SameSite=Lax"}; Max-Age=${7 * 86400}`;
      return json(
        { ok: true, envId: target.id },
        200,
        { "Set-Cookie": `${ENV_COOKIE_NAME}=${encodeURIComponent(target.id)}; ${cookieFlags}` }
      );
    }

    // --- Native Host Telemetry Ingest (CPU / RAM / Disk / Uptime) ---
    if (pathname === "/_portal/api/nodes/telemetry" && req.method === "POST") {
      const body = (await req.json().catch(() => ({}))) as any;
      const envId = String(body.envId || "").trim().toLowerCase();
      const allowed = getAuthorizedEnvs(claims);
      if (!envId || !allowed.some((e) => e.id === envId)) return json({ error: "forbidden or invalid envId" }, 403);
      store.upsertNodeTelemetry({
        envId,
        host: String(body.host || getEnvById(envId)?.host || envId),
        platform: body.platform ?? null,
        arch: body.arch ?? null,
        cpuCount: typeof body.cpuCount === "number" ? body.cpuCount : null,
        cpuPercent: typeof body.cpuPercent === "number" ? body.cpuPercent : null,
        memoryTotalGb: typeof body.memoryTotalGb === "number" ? body.memoryTotalGb : null,
        memoryUsedGb: typeof body.memoryUsedGb === "number" ? body.memoryUsedGb : null,
        memoryPercent: typeof body.memoryPercent === "number" ? body.memoryPercent : null,
        diskFreeGb: typeof body.diskFreeGb === "number" ? body.diskFreeGb : null,
        diskTotalGb: typeof body.diskTotalGb === "number" ? body.diskTotalGb : null,
        uptimeSeconds: typeof body.uptimeSeconds === "number" ? body.uptimeSeconds : null,
        t3Version: body.t3Version ?? null,
        reportedAt: Date.now(),
      });
      return json({ ok: true, envId });
    }

    // --- Node Bootstrap Info (returns per-node Chisel secret & port over HTTPS, never in chat logs) ---
    if (pathname === "/_portal/api/admin/node-bootstrap" && req.method === "GET") {
      const envId = String(url.searchParams.get("envId") || "").trim().toLowerCase();
      const target = getAuthorizedEnvs(claims).find((e) => e.id === envId);
      if (!target) return json({ error: "forbidden or invalid envId" }, 403);
      const portMatch = target.upstreamUrl.match(/:(\d+)$/);
      const port = portMatch ? Number(portMatch[1]) : 0;
      const chiselUsersPath = config.chiselUsersPath;
      let chiselAuth = "";
      if (chiselUsersPath && fs.existsSync(chiselUsersPath)) {
        try {
          const users = JSON.parse(fs.readFileSync(chiselUsersPath, "utf8")) as Record<string, string[]>;
          const prefix = `t3-${envId}:`;
          const found = Object.keys(users).find((k) => k.startsWith(prefix));
          if (found) chiselAuth = found;
        } catch {}
      }
      const sshKeyPath = path.join(config.dataDir, "ssh-keys", `${envId}.key`);
      let sshPrivateKey = "";
      if (fs.existsSync(sshKeyPath)) {
        try {
          sshPrivateKey = fs.readFileSync(sshKeyPath, "utf8");
        } catch {}
      }
      return json({
        envId,
        host: target.host,
        label: target.label,
        port,
        chiselAuth,
        chiselServer: config.chiselServer,
        chiselHostname: config.chiselHostname,
        sshUser: config.sshUser,
        sshHost: config.sshHost,
        sshPort: config.sshPort,
        sshPrivateKey,
        gatewayUrl: config.publicUrl,
      });
    }

    // --- Register/Rotate Node T3 Session Token (Hot Reload, Zero Restart, RBAC-scoped) ---
    if (pathname === "/_portal/api/admin/register-env-token" && req.method === "POST") {
      const body = (await req.json().catch(() => ({}))) as any;
      const envId = String(body.envId || "").trim().toLowerCase();
      const token = String(body.token || "").trim();
      let environmentId = body.environmentId ? String(body.environmentId).trim() : undefined;
      const target = getAuthorizedEnvs(claims).find((e) => e.id === envId);
      if (!target || !token) return json({ error: "forbidden or invalid envId/token" }, 403);
      if (!environmentId) {
        try {
          const wk = await fetchEnvUpstream(target, "/.well-known/t3/environment", {
            headers: { Authorization: `Bearer ${token}` },
            signal: AbortSignal.timeout(2500),
          });
          if (wk.ok) {
            const meta = (await wk.json()) as any;
            if (typeof meta?.environmentId === "string" && meta.environmentId) {
              environmentId = meta.environmentId;
            }
          }
        } catch {}
      }
      const tokenPath = path.join(config.dataDir, "env-tokens.json");
      let current: Record<string, any> = {};
      if (fs.existsSync(tokenPath)) {
        try {
          current = JSON.parse(fs.readFileSync(tokenPath, "utf8"));
        } catch {}
      }
      current[envId] = {
        ...(current[envId] || {}),
        token,
        ...(environmentId ? { environmentId } : {}),
        updatedAt: Date.now(),
      };
      fs.writeFileSync(tokenPath, JSON.stringify(current, null, 2), { mode: 0o600 });
      target.token = token;
      if (environmentId) target.t3EnvironmentId = environmentId;
      store.addEvent({
        kind: "node_token_registered",
        envId,
        title: `已登记节点 ${envId.toUpperCase()} T3 凭证`,
        detail: `${target.label} (${target.host})`,
      });
      return json({ ok: true, envId, host: target.host });
    }

    // --- Usage query endpoint (supports range=7d|30d|all & host=<host>) ---
    if (pathname === "/_portal/api/usage/summary" && req.method === "GET") {
      if (claims.role !== "admin") return json({ error: "forbidden" }, 403);
      const rawRange = url.searchParams.get("range");
      const range = rawRange === "7d" || rawRange === "30d" ? rawRange : "all";
      const host = url.searchParams.get("host") || "ALL";
      return json(store.getUsageSummary(range, host));
    }

    if (pathname === "/_portal/api/overview") {
      const visibleEnvs = getAuthorizedEnvs(claims);
      const fresh = url.searchParams.get("fresh") === "1";
      const full = url.searchParams.get("full") === "1";
      const hasAnySnapshot = visibleEnvs.some((env) => envSnapshots.has(env.id));
      if (fresh) {
        await refreshEnvsBounded(visibleEnvs, { force: true, maxWaitMs: 2500, timeoutMs: 2500 });
        if (claims.role === "admin" && full) {
          await Promise.race([refreshAdminAuxCaches(true), new Promise<void>((r) => setTimeout(r, 2500))]);
        }
      } else if (!hasAnySnapshot) {
        await refreshEnvsBounded(visibleEnvs, { maxWaitMs: 2000, timeoutMs: 2000 });
      } else {
        void triggerEnvsRefresh(visibleEnvs);
        if (claims.role === "admin") void refreshAdminAuxCaches(false);
      }
      return json(buildPortalOverviewData(claims, activeEnv, { full }));
    }

    // --- Lazy Tab Endpoints (P2 #5) ---
    if (pathname === "/_portal/api/threads" && req.method === "GET") {
      const visibleEnvs = getAuthorizedEnvs(claims);
      const fresh = url.searchParams.get("fresh") === "1";
      const filterEnvId = url.searchParams.get("envId")?.trim().toLowerCase() || "";
      const scopedEnvs = filterEnvId ? visibleEnvs.filter((e) => e.id === filterEnvId) : visibleEnvs;
      if (fresh) {
        await refreshEnvsBounded(scopedEnvs, { force: true, maxWaitMs: 2500, timeoutMs: 2500 });
      } else if (!scopedEnvs.some((e) => envSnapshots.has(e.id))) {
        await refreshEnvsBounded(scopedEnvs, { maxWaitMs: 2000, timeoutMs: 2000 });
      } else {
        void triggerEnvsRefresh(scopedEnvs);
      }
      return json(buildPortalThreadsData(claims, scopedEnvs));
    }

    if (pathname === "/_portal/api/portal-tab/usage" && req.method === "GET") {
      if (claims.role !== "admin") return json({ error: "forbidden" }, 403);
      const fresh = url.searchParams.get("fresh") === "1";
      if (fresh || cachedCx2cc.at === 0) {
        await Promise.race([refreshAdminAuxCaches(fresh), new Promise<void>((r) => setTimeout(r, 2500))]);
      } else {
        void refreshAdminAuxCaches(false);
      }
      return json({
        subscriptions: buildMergedSubscriptions(),
        cx2ccUsage: cachedCx2cc.data,
        usageLedger: store.getUsageSummary("all"),
      });
    }

    if (pathname === "/_portal/api/portal-tab/fleet" && req.method === "GET") {
      const storedMem = store.getUserMemory(claims.username);
      const hapiMem = storedMem ? null : authStore.getHapiAccountMemory(claims.username);
      const accounts =
        claims.role === "admin"
          ? authStore.listAccounts().map((a) => ({
              ...a,
              boundEnvId:
                store.getUserBinding(a.username)?.envId ||
                (a.role === "admin" ? config.environments.find((e) => e.ownerRole === "admin")?.id || null : null),
            }))
          : [];
      return json({
        memory: {
          text: storedMem?.memory ?? hapiMem ?? "",
          source: storedMem ? "companion" : hapiMem ? "hapi-inherited" : "empty",
          updatedAt: storedMem?.updatedAt ?? null,
        },
        downloads: listAvailableDownloads(),
        push: {
          vapidPublicKey: pushService.getPublicKey(),
          subscriptionCount: store.listPushSubscriptions(claims.role === "admin" ? undefined : claims.username).length,
        },
        accounts,
        cliGrants: claims.role === "admin" ? store.listCliGrants() : [],
        events: claims.role === "admin" ? store.listRecentEvents(25) : [],
        webhookConfigured: claims.role === "admin" ? Boolean(store.getSetting("notify.webhookUrl")) : false,
      });
    }

    // --- Admin CLI Subscription Delegation (Same-Host Shared Subscription vs Own Import) ---
    if (pathname === "/_portal/api/admin/cli-grants" && req.method === "GET") {
      if (claims.role !== "admin") return json({ error: "forbidden" }, 403);
      const envId = url.searchParams.get("envId") || undefined;
      return json({ grants: store.listCliGrants(envId) });
    }

    if (pathname === "/_portal/api/admin/cli-grants" && req.method === "POST") {
      if (claims.role !== "admin") return json({ error: "forbidden" }, 403);
      const body = (await req.json().catch(() => ({}))) as any;
      const envId = String(body.envId || "").trim().toLowerCase();
      const providerId = String(body.providerId || "").trim();
      const mode = body.mode === "own_import" ? "own_import" : "shared_from_admin";
      const enabled = body.enabled !== false;
      const defaultAdminEnvId = config.environments.find((e) => e.ownerRole === "admin")?.id || "primary";
      const sourceEnvId = String(body.sourceEnvId || defaultAdminEnvId).trim().toLowerCase();
      if (!envId || !getEnvById(envId) || !/^[a-zA-Z0-9_-]{2,32}$/.test(providerId)) {
        return json({ error: "invalid envId or providerId" }, 400);
      }
      store.upsertCliGrant({
        envId,
        providerId,
        mode,
        enabled,
        sourceEnvId,
        grantedBy: claims.username,
        note: typeof body.note === "string" ? body.note.slice(0, 240) : null,
      });
      store.addEvent({
        kind: "cli_grant_updated",
        envId,
        title: `更新 ${envId.toUpperCase()} 的 ${providerId} 订阅授权`,
        detail: `${enabled ? (mode === "shared_from_admin" ? "Admin 共享本机订阅" : "用户自行导入") : "已停用"}`,
      });
      return json({ ok: true, grants: store.listCliGrants(envId) });
    }

    if (pathname === "/_portal/api/node/cli-grants" && req.method === "GET") {
      const envId = String(url.searchParams.get("envId") || "").trim().toLowerCase();
      if (!envId) return json({ error: "missing envId" }, 400);
      if (claims.role !== "admin" && !getAuthorizedEnvs(claims).some((e) => e.id === envId)) {
        return json({ error: "forbidden" }, 403);
      }
      return json({ envId, grants: store.listCliGrants(envId) });
    }

    if (pathname === "/_portal/api/admin/refresh-providers" && req.method === "POST") {
      const body = (await req.json().catch(() => ({}))) as any;
      const reqEnvId = body.envId ? String(body.envId).trim().toLowerCase() : "";
      const allowed = getAuthorizedEnvs(claims);
      if (reqEnvId && !allowed.some((e) => e.id === reqEnvId)) {
        return json({ error: "forbidden" }, 403);
      }
      const targets = reqEnvId
        ? allowed.filter((e) => e.id === reqEnvId && !!e.token)
        : allowed.filter((e) => !!e.token);
      const results = await Promise.all(
        targets.map(async (e) => ({
          envId: e.id,
          providers: await fetchT3Providers(e, { refresh: true }),
        }))
      );
      return json({ ok: true, results });
    }

    // --- Web Push (VAPID) APIs ---
    if (pathname === "/_portal/api/push/vapid-public-key" && req.method === "GET") {
      return json({ publicKey: pushService.getPublicKey() });
    }

    if (pathname === "/_portal/api/push/subscribe" && req.method === "POST") {
      const body = (await req.json().catch(() => ({}))) as any;
      if (!body?.endpoint || !body?.keys?.p256dh || !body?.keys?.auth) {
        return json({ error: "invalid subscription" }, 400);
      }
      store.upsertPushSubscription({
        endpoint: String(body.endpoint),
        username: claims.username,
        p256dh: String(body.keys.p256dh),
        auth: String(body.keys.auth),
        userAgent: req.headers.get("user-agent") || null,
        createdAt: Date.now(),
      });
      return json({ ok: true });
    }

    if (pathname === "/_portal/api/push/subscribe" && req.method === "DELETE") {
      const body = (await req.json().catch(() => ({}))) as any;
      if (body?.endpoint) store.removePushSubscription(String(body.endpoint));
      return json({ ok: true });
    }

    if (pathname === "/_portal/api/push/test" && req.method === "POST") {
      const res = await pushService.sendToAll(
        store,
        {
          title: "T3 Companion 推送测试",
          body: `来自 ${config.publicUrl} 的锁屏通知测试（${claims.username}）`,
          tag: "t3-push-test",
          url: "/_portal/",
        },
        claims.role === "admin" ? undefined : claims.username
      );
      return json({ ok: true, ...res });
    }

    // --- Personal Cross-Session Memory APIs ---
    if (pathname === "/_portal/api/memory" && req.method === "GET") {
      const stored = store.getUserMemory(claims.username);
      const inherited = stored ? null : authStore.getHapiAccountMemory(claims.username);
      return json({
        memory: stored?.memory ?? inherited ?? "",
        source: stored ? "companion" : inherited ? "hapi-inherited" : "empty",
        updatedAt: stored?.updatedAt ?? null,
      });
    }

    if (pathname === "/_portal/api/memory" && (req.method === "PUT" || req.method === "POST")) {
      const body = (await req.json().catch(() => ({}))) as any;
      const text = String(body?.memory ?? "").slice(0, 8000);
      store.setUserMemory(claims.username, text);
      return json({ ok: true, length: text.length });
    }

    // --- AI Briefing, Per-Project Digests & Work-Line Management ---
    if (pathname === "/_portal/api/briefing/generate" && req.method === "POST") {
      if (claims.role !== "admin") return json({ error: "forbidden" }, 403);
      try {
        const shells = await Promise.all(config.environments.filter((e) => !!e.token).map((e) => fetchT3Shell(e)));
        const projects = shells.flatMap((s) => s.projects);
        const threads = shells.flatMap((s) => s.threads).sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
        const briefing = await generateAiBriefing(config, projects, threads);
        store.saveBriefing(briefing);
        store.addEvent({
          kind: "briefing_generated",
          envId: "ecs",
          title: `已生成 AI 工作简报 (${briefing.model})`,
          detail: briefing.summary.slice(0, 100),
        });
        return json({ ok: true, briefing });
      } catch (err: any) {
        return json({ error: String(err?.message || err) }, 502);
      }
    }

    if (pathname === "/_portal/api/digests/refresh-project" && req.method === "POST") {
      if (claims.role !== "admin") return json({ error: "forbidden" }, 403);
      const body = (await req.json().catch(() => ({}))) as any;
      const envId = String(body.envId || "");
      const projectId = String(body.projectId || "");
      const env = getEnvById(envId);
      if (!env) return json({ error: "invalid envId" }, 400);
      try {
        const shell = await fetchT3Shell(env);
        const proj = shell.projects.find((p) => p.id === projectId);
        if (!proj) return json({ error: "project not found" }, 404);
        const projectKey = `${proj.envId}:${normalizePathKey(proj.workspaceRoot || proj.title)}`;
        const pThreads = shell.threads.filter((t) => t.projectId === proj.id);
        const digest = await generateProjectDigest(config, { ...proj, projectKey }, pThreads);
        store.upsertProjectDigest(digest);
        return json({ ok: true, digest });
      } catch (err: any) {
        return json({ error: String(err?.message || err) }, 502);
      }
    }

    if (pathname === "/_portal/api/work-lines" && req.method === "POST") {
      if (claims.role !== "admin") return json({ error: "forbidden" }, 403);
      const body = (await req.json().catch(() => ({}))) as any;
      const name = String(body.name || "").trim();
      if (!name || name.length > 64) return json({ error: "invalid name" }, 400);
      const parentId = body.parentId ? String(body.parentId).trim() : null;
      const goal = body.goal ? String(body.goal).trim() : null;
      const id = String(body.id || `c_${Date.now().toString(36)}`).trim();
      store.upsertCustomWorkLine({ id, parentId, name, goal, sort: Number(body.sort || 100) });
      return json({ ok: true, id });
    }

    if (pathname === "/_portal/api/projects/assign-line" && req.method === "POST") {
      if (claims.role !== "admin") return json({ error: "forbidden" }, 403);
      const body = (await req.json().catch(() => ({}))) as any;
      if (!body.projectKey || typeof body.projectKey !== "string") {
        return json({ error: "missing projectKey" }, 400);
      }
      store.setProjectOverride(body.projectKey, String(body.lineId || ""), body.displayName ?? null);
      return json({ ok: true });
    }

    // --- Admin: Bindings, Standalone Accounts, Standalone API Tokens, Webhook ---
    if (pathname === "/_portal/api/admin/user-binding" && req.method === "POST") {
      if (claims.role !== "admin") return json({ error: "forbidden" }, 403);
      const body = (await req.json().catch(() => ({}))) as any;
      const username = String(body.username || "").trim();
      const envId = String(body.envId || "").trim();
      if (!username || !getEnvById(envId)) {
        return json({ error: "invalid username or envId" }, 400);
      }
      store.setUserBinding(username, envId, body.note ?? null);
      return json({ ok: true });
    }

    if (pathname === "/_portal/api/admin/users" && req.method === "POST") {
      if (claims.role !== "admin") return json({ error: "forbidden" }, 403);
      const body = (await req.json().catch(() => ({}))) as any;
      const username = String(body.username || "").trim().toLowerCase();
      const password = String(body.password || "");
      const role = body.role === "admin" ? "admin" : "user";
      const defaultEnvId =
        (role === "admin"
          ? config.environments.find((e) => e.ownerRole === "admin")?.id
          : config.environments.find((e) => e.ownerRole === "user")?.id) ||
        config.environments[0]?.id ||
        "primary";
      const envId = String(body.envId || defaultEnvId).trim();
      if (!/^[a-z0-9_-]{2,32}$/.test(username) || password.length < 6) {
        return json({ error: "用户名需 2-32 位字母数字，密码至少 6 位" }, 400);
      }
      if (!getEnvById(envId)) return json({ error: "invalid envId" }, 400);
      store.upsertStandaloneAccount(username, hashScryptPassword(password), role);
      store.setUserBinding(username, envId, `Companion 创建 (${role})`);
      store.addEvent({ kind: "user_created", envId, title: `创建/更新账号 ${username}`, detail: `角色 ${role} → ${envId}` });
      return json({ ok: true, username, role, envId });
    }

    if (pathname === "/_portal/api/admin/tokens" && req.method === "POST") {
      if (claims.role !== "admin") return json({ error: "forbidden" }, 403);
      const body = (await req.json().catch(() => ({}))) as any;
      const username = String(body.username || claims.username).trim().toLowerCase();
      const name = String(body.name || "companion-cli").trim();
      const rawToken = `t3c_${crypto.randomBytes(28).toString("base64url")}`;
      store.insertStandaloneApiToken(username, name, sha256Hex(rawToken));
      return json({ ok: true, username, name, token: rawToken });
    }

    if ((pathname === "/_portal/api/admin/mobile-pairing" || pathname === "/_portal/api/mobile-pairing") && req.method === "POST") {
      const body = (await req.json().catch(() => ({}))) as any;
      const reqEnvId = body.envId ? String(body.envId).trim().toLowerCase() : "";
      const label = String(body.label || "T3 Client").trim().slice(0, 64) || "T3 Client";
      const allowed = getAuthorizedEnvs(claims);
      if (reqEnvId && !allowed.some((e) => e.id === reqEnvId)) {
        return json({ error: "forbidden" }, 403);
      }
      const targets = reqEnvId
        ? allowed.filter((e) => e.id === reqEnvId)
        : claims.role === "admin"
          ? pairableEnvs("admin", allowed)
          : allowed;
      if (targets.length === 0) return json({ error: "no matching environments" }, 404);
      let qrLib: any = null;
      try {
        qrLib = await import("qrcode");
      } catch {}
      const items = await Promise.all(
        targets.map(async (env) => {
          const link = await mintPairingLink(env, publicHostname, label);
          if (!link.ok) {
            return { envId: env.id, label: env.label, host: link.host, online: false, error: link.error };
          }
          let qrSvg: string | null = null;
          if (qrLib?.toString) {
            try {
              qrSvg = await qrLib.toString(link.pairingUrl, { type: "svg", margin: 1, width: 180 });
            } catch {}
          }
          return {
            envId: env.id,
            label: env.label,
            machineHost: env.host,
            host: link.host,
            code: link.code,
            pairingUrl: link.pairingUrl,
            pairPageUrl: link.pairPageUrl,
            desktopAppLink: `t3code://pair?pairingUrl=${encodeURIComponent(link.pairPageUrl)}`,
            qrSvg,
            expiresAt: link.expiresAt,
            online: true,
          };
        })
      );
      return json({ ok: true, items });
    }

    if (pathname === "/_portal/api/settings/webhook" && req.method === "POST") {
      if (claims.role !== "admin") return json({ error: "forbidden" }, 403);
      const body = (await req.json().catch(() => ({}))) as any;
      const webhookUrl = String(body.webhookUrl || "").trim();
      if (webhookUrl && !/^https?:\/\//i.test(webhookUrl)) {
        return json({ error: "Webhook URL 必须以 http:// 或 https:// 开头" }, 400);
      }
      store.setSetting("notify.webhookUrl", webhookUrl);
      if (webhookUrl && body.test) {
        await dispatchNotifications({
          event: "webhook_test",
          title: "Webhook 连通性测试成功",
          detail: `来自 ${config.publicUrl} 的测试提醒`,
          envId: "ecs",
        });
      }
      return json({ ok: true, configured: Boolean(webhookUrl) });
    }

    if (pathname === "/_portal/api/events" && req.method === "GET") {
      if (claims.role !== "admin") return json({ error: "forbidden" }, 403);
      return json({ events: store.listRecentEvents(50) });
    }

    // --- Usage & Subscription Ingestion ---
    if (pathname === "/_portal/api/usage/ingest" && req.method === "POST") {
      if (claims.role !== "admin") return json({ error: "forbidden" }, 403);
      const body = (await req.json().catch(() => ({}))) as any;
      const rows: UsageIngestRow[] = Array.isArray(body.rows) ? body.rows : [];
      if (rows.length === 0) return json({ ok: true, inserted: 0 });
      const res = store.ingestUsage(rows);
      return json({ ok: true, ...res });
    }

    if (pathname === "/_portal/api/usage/omp-perf" && req.method === "POST") {
      if (claims.role !== "admin") return json({ error: "forbidden" }, 403);
      const body = (await req.json().catch(() => ({}))) as any;
      const rows = Array.isArray(body.rows) ? body.rows : [];
      const count = store.upsertOmpModelPerf(rows);
      return json({ ok: true, count });
    }

    if (pathname === "/_portal/api/subscriptions/ingest" && req.method === "POST") {
      if (claims.role !== "admin") return json({ error: "forbidden" }, 403);
      const body = (await req.json().catch(() => ({}))) as any;
      const rows: CompanionSubscriptionRow[] = Array.isArray(body.rows) ? body.rows : [];
      for (const r of rows) {
        if (r?.machine && r?.provider && r?.accountKey) {
          store.upsertSubscription(r);
        }
      }
      return json({ ok: true, count: rows.length });
    }

    if (pathname.startsWith("/_portal") || pathname.startsWith("/_admin")) {
      return json({ error: "not_found" }, 404);
    }

    // Unified mode: the root is the static multi-machine client, which reaches every machine on its
    // own subdomain. Root API and socket paths belong to no machine here, so they answer 404.
    if (unifiedClientFor(claims)) {
      return (
        serveWebClient(req, pathname, WEB_CLIENT_DIR) ??
        json({ error: "not_found", hint: "统一模式下各执行机经 <envId> 子域名直连" }, 404)
      );
    }

    if (!activeEnv) {
      return new Response("尚未分配执行机，请联系管理员。", {
        status: 503,
        headers: { "content-type": "text/plain; charset=utf-8" },
      });
    }

    // 7. WebSocket upgrade relay -> authorized T3 upstream
    if (req.headers.get("upgrade")?.toLowerCase() === "websocket") {
      const wsUpstream = new URL(pathname + url.search, activeEnv.upstreamUrl);
      wsUpstream.protocol = wsUpstream.protocol === "https:" ? "wss:" : "ws:";
      const protoHeader = req.headers.get("sec-websocket-protocol");
      const protocols = protoHeader ? protoHeader.split(",").map((s) => s.trim()).filter(Boolean) : undefined;
      const upgraded = srv.upgrade(req, {
        data: {
          kind: "t3",
          env: activeEnv,
          pathAndQuery: pathname + url.search,
          upstreamUrl: wsUpstream.toString(),
          token: activeEnv.token,
          protocols,
          pending: [],
        },
      });
      return upgraded ? undefined : new Response("WebSocket upgrade failed", { status: 400 });
    }

    // 8. HTTP reverse proxy -> authorized T3 upstream
    return proxyHttpToT3(req, activeEnv, { passthroughAuth: false, injectOverlay: true });
  },

  websocket: {
    maxPayloadLength: 32 * 1024 * 1024,
    backpressureLimit: 16 * 1024 * 1024,
    idleTimeout: 120,
    open(ws) {
      if (ws.data.kind === "node-link") {
        registerNodeLink(ws.data.envId || "", ws, ws.data.agentInfo || "");
      } else if (ws.data.kind === "qwen") {
        attachQwenRealtimeWebSocket(ws, config, ws.data.qwenModel);
      } else {
        attachUpstreamWebSocket(ws);
      }
    },
    message(ws, msg) {
      if (ws.data.kind === "node-link") {
        handleNodeLinkMessage(ws, msg);
        return;
      }
      const up = ws.data.upstream;
      const payload = typeof msg === "string" ? msg : new Uint8Array(msg);
      if (up && up.readyState === 1) {
        up.send(payload);
      } else {
        ws.data.pending.push(payload);
      }
    },
    close(ws, code, reason) {
      if (ws.data.kind === "node-link") {
        handleNodeLinkClose(ws, code, reason);
        return;
      }
      try {
        ws.data.upstream?.close(code >= 1000 && code <= 4999 && code !== 1005 && code !== 1006 ? code : 1000, reason);
      } catch {}
    },
  },
});

console.log(
  `[T3 Companion Gateway] listening on http://${server.hostname}:${server.port} (public: ${config.publicUrl}, envs: ${config.environments.map((e) => e.id).join(",")})`
);
