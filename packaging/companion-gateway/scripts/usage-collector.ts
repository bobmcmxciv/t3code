#!/usr/bin/env bun
/**
 * Incremental & Historical Token Usage + OMP Telemetry Collector -> ECS T3 Companion Gateway
 *
 * Reads:
 *  1) T3 Code local usage-scan-cache-v17.json (covers Claude, Codex, Grok, Pi/OMP)
 *  2) Any fresh OMP JSONL sessions under ~/.omp/agent/sessions NOT yet up-to-date in cache
 *  3) OMP ~/.omp/agent/agent.db:
 *     - model_perf (tokens/s & TTFT performance metrics -> /_portal/api/usage/omp-perf)
 *     - usage_history (latest live subscription quotas -> /_portal/api/subscriptions/ingest)
 *
 * Deduplicates strictly via canonical (host, nativeSessionId, turnKey) — zero double counting.
 */
import { Database } from "bun:sqlite";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

interface UsageRow {
  source: string;
  host: string;
  account?: string;
  nativeSessionId: string;
  turnKey: string;
  model: string;
  ts: number;
  inputTokens: number;
  outputTokens: number;
  cacheCreateTokens: number;
  cacheReadTokens: number;
  costUsd: number;
}

const TARGET_URL = (process.env.T3_COMPANION_URL || "https://t3.example.com").replace(/\/+$/, "");
const HOST_NAME = process.env.T3_USAGE_HOST || os.hostname();
const HOME = process.env.USERPROFILE || process.env.HOME || os.homedir() || "";

function findLatestScanCache(dir: string): string | null {
  if (!fs.existsSync(dir)) return null;
  let bestVer = -1;
  let bestPath: string | null = null;
  try {
    for (const name of fs.readdirSync(dir)) {
      const m = /^usage-scan-cache-v(\d+)\.json$/i.exec(name);
      if (!m) continue;
      const ver = Number(m[1]);
      if (Number.isFinite(ver) && ver > bestVer) {
        bestVer = ver;
        bestPath = path.join(dir, name);
      }
    }
  } catch {}
  return bestPath;
}

function resolveT3CachePath(): string {
  if (process.env.T3_USAGE_CACHE?.trim()) return process.env.T3_USAGE_CACHE.trim();
  const candidateDirs = [
    "C:\\services\\T3Code-0.1.11\\state\\userdata",
    path.join(HOME, "Library", "Application Support", "t3code-v2", "userdata"),
    path.join(HOME, ".t3-companion", "state", "userdata"),
    path.join(HOME, ".t3", "userdata"),
  ];
  for (const dir of candidateDirs) {
    const found = findLatestScanCache(dir);
    if (found) return found;
  }
  return path.join(candidateDirs[0]!, "usage-scan-cache-v18.json");
}

function resolveToken(): string {
  if (process.env.T3_COMPANION_TOKEN?.trim()) return process.env.T3_COMPANION_TOKEN.trim();
  const syncTokPaths = [
    process.env.T3_COMPANION_TOKEN_FILE || "",
    "C:\\services\\T3Code-0.1.11\\state\\companion-sync-token.txt",
    path.join(HOME, ".t3-companion", "companion-sync-token.txt"),
  ].filter(Boolean);
  for (const p of syncTokPaths) {
    if (fs.existsSync(p)) {
      const t = fs.readFileSync(p, "utf8").trim();
      if (t) return t;
    }
  }
  const hapiSettingsPath = path.join(HOME, ".hapi", "settings.json");
  if (fs.existsSync(hapiSettingsPath)) {
    const parsed = JSON.parse(fs.readFileSync(hapiSettingsPath, "utf8"));
    if (parsed?.cliApiToken) return String(parsed.cliApiToken).trim();
  }
  throw new Error("Missing T3_COMPANION_TOKEN and ~/.hapi/settings.json cliApiToken");
}

function normPath(p: string): string {
  return path.resolve(p).toLowerCase();
}

function extractCanonicalTurnKey(rawKey: unknown, fallback: string): string {
  if (typeof rawKey === "string") {
    try {
      const arr = JSON.parse(rawKey);
      if (Array.isArray(arr) && arr.length >= 2) {
        const kind = String(arr[0] || "").toLowerCase();
        // Codex scan cache key: ["codex", sessionId, responseId] -> arr[2] is the unique turn/response id
        if (kind === "codex" && arr.length >= 3 && arr[2]) {
          return String(arr[2]);
        }
        // Pi/OMP scan cache key: ["pi", entryId, timestamp, model] -> arr[1] matches omp-jsonl obj.id
        if (kind === "pi" && arr[1]) {
          return String(arr[1]);
        }
        // Claude scan cache key: ["claude", "msg_...:"] -> arr[1]
        if (kind === "claude" && arr[1]) {
          return String(arr[1]);
        }
        const rest = arr
          .slice(1)
          .filter((v) => v !== null && v !== undefined && String(v).trim() !== "");
        if (rest.length > 0) return rest.join(":");
      }
    } catch {}
    if (rawKey.trim()) return rawKey.trim();
  }
  return fallback;
}

function collectFromT3ScanCache(): { rows: UsageRow[]; coveredFiles: Map<string, number> } {
  const coveredFiles = new Map<string, number>();
  const cachePath = resolveT3CachePath();
  if (!fs.existsSync(cachePath)) return { rows: [], coveredFiles };
  const raw = JSON.parse(fs.readFileSync(cachePath, "utf8"));
  const models: string[] = Array.isArray(raw?.models) ? raw.models : [];
  const files: Record<string, any> = raw?.files || {};
  const rows: UsageRow[] = [];

  for (const [filePath, entry] of Object.entries(files)) {
    coveredFiles.set(normPath(filePath), Number(entry?.m || 0));
    const recs: any[] = Array.isArray(entry?.r) ? entry.r : [];
    if (recs.length === 0) continue;
    const provider = String(entry?.p || "unknown");
    const sessionId = String(entry?.cs?.sessionId || path.basename(filePath, ".jsonl"));
    for (let i = 0; i < recs.length; i++) {
      const r = recs[i];
      if (!Array.isArray(r) || r.length < 10) continue;
      const ts = Number(r[0] || 0);
      const modelIdx = Number(r[1] ?? -1);
      const inputTokens = Number(r[3] || 0);
      const cacheReadTokens = Number(r[4] || 0);
      const cacheCreateTokens = Number(r[5] || 0);
      const outputTokens = Number(r[6] || 0) + Number(r[7] || 0);
      const rawTurnKey = extractCanonicalTurnKey(r[8], `${ts}:${i}`);
      const costUsd = Number(r[9] || 0);
      let model = models[modelIdx] || "unknown";
      if (model === "<synthetic>") continue;
      if (inputTokens + outputTokens + cacheReadTokens + cacheCreateTokens <= 0) continue;
      if (model.includes("/")) model = model.split("/").slice(1).join("/");
      const isOmp = provider === "pi" || provider.includes("omp");
      rows.push({
        source: `t3-cache:${provider}`,
        host: HOST_NAME,
        account: "default",
        nativeSessionId: isOmp ? "omp-canonical" : sessionId,
        turnKey: isOmp ? `${rawTurnKey}|${ts}|${model}` : rawTurnKey,
        model,
        ts,
        inputTokens,
        outputTokens,
        cacheCreateTokens,
        cacheReadTokens,
        costUsd,
      });
    }
  }
  return { rows, coveredFiles };
}

function walkJsonl(dir: string): string[] {
  if (!fs.existsSync(dir)) return [];
  const out: string[] = [];
  for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, ent.name);
    if (ent.isDirectory()) out.push(...walkJsonl(full));
    else if (ent.name.endsWith(".jsonl")) out.push(full);
  }
  return out;
}

function parseExtraAccountDirs(envVar: string, subPath: string): Array<{ account: string; dir: string }> {
  // Format: "alice=C:\\services\\T3Code-alice,bob=C:\\services\\T3Code-bob"
  const raw = (process.env[envVar] || "").trim();
  if (!raw) return [];
  const out: Array<{ account: string; dir: string }> = [];
  for (const part of raw.split(",")) {
    const idx = part.indexOf("=");
    if (idx <= 0) continue;
    const account = part.slice(0, idx).trim();
    const base = part.slice(idx + 1).trim();
    if (account && base) out.push({ account, dir: path.join(base, subPath) });
  }
  return out;
}

function collectFreshOmpJsonl(coveredFiles: Map<string, number>): UsageRow[] {
  const roots: Array<{ account: string; dir: string }> = [
    { account: "default", dir: path.join(HOME, ".omp", "agent", "sessions") },
    ...parseExtraAccountDirs("T3_ISOLATED_INSTANCES", path.join("userdata", "omp-agent", "sessions")),
  ];
  const seenRoots = new Set<string>();
  const rows: UsageRow[] = [];
  for (const { account, dir } of roots) {
    if (!fs.existsSync(dir)) continue;
    const norm = normPath(dir);
    if (seenRoots.has(norm)) continue;
    seenRoots.add(norm);
    for (const f of walkJsonl(dir)) {
      const st = fs.statSync(f);
      const cachedMtime = coveredFiles.get(normPath(f));
      if (cachedMtime !== undefined && st.mtimeMs <= cachedMtime + 5000) continue;
      const lines = fs.readFileSync(f, "utf8").split(/\r?\n/);
      for (const line of lines) {
        if (!line || !line.includes('"usage"')) continue;
        try {
          const obj = JSON.parse(line);
          const msg = obj?.message;
          const u = msg?.usage;
          if (!u) continue;
          const inputTokens = Number(u.input || u.input_tokens || 0);
          const outputTokens = Number(u.output || u.output_tokens || 0);
          const cacheReadTokens = Number(u.cacheRead || u.cache_read_input_tokens || 0);
          const cacheCreateTokens = Number(u.cacheWrite || u.cache_creation_input_tokens || 0);
          if (inputTokens + outputTokens + cacheReadTokens + cacheCreateTokens <= 0) continue;
          let model = String(msg.model || "unknown");
          if (model === "<synthetic>") continue;
          if (model.includes("/")) model = model.split("/").slice(1).join("/");
          const ts = Date.parse(obj.timestamp || "") || st.mtimeMs;
          const rawTurnKey = String(obj.id || `${ts}:${inputTokens}:${outputTokens}`);
          const costUsd = Number(u?.cost?.total || 0);
          rows.push({
            source: "omp-jsonl",
            host: HOST_NAME,
            account,
            nativeSessionId: account === "default" ? "omp-canonical" : `omp-canonical:${account}`,
            turnKey: `${rawTurnKey}|${ts}|${model}`,
            model,
            ts,
            inputTokens,
            outputTokens,
            cacheCreateTokens,
            cacheReadTokens,
            costUsd,
          });
        } catch {}
      }
    }
  }
  return rows;
}

function walkAntigravityTranscripts(dir: string): string[] {
  if (!fs.existsSync(dir)) return [];
  const out: string[] = [];
  const collectBrainDir = (brainDir: string) => {
    if (!fs.existsSync(brainDir)) return;
    let convs: fs.Dirent[];
    try {
      convs = fs.readdirSync(brainDir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const conv of convs) {
      if (!conv.isDirectory()) continue;
      const cand = path.join(brainDir, conv.name, ".system_generated", "logs", "transcript.jsonl");
      if (fs.existsSync(cand)) out.push(cand);
    }
  };
  // Direct layout: <dir>/brain/<convId>/.system_generated/logs/transcript.jsonl
  collectBrainDir(path.join(dir, "brain"));
  // Profiled T3 layout: <dir>/<profileHash>/antigravity-acp/brain/<convId>/.system_generated/logs/transcript.jsonl
  try {
    for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
      if (!ent.isDirectory() || ent.name === "brain") continue;
      collectBrainDir(path.join(dir, ent.name, "antigravity-acp", "brain"));
    }
  } catch {}
  return out;
}

function collectAntigravityTranscripts(): UsageRow[] {
  const roots: Array<{ account: string; dir: string }> = [
    { account: "default", dir: "C:\\services\\T3Code-0.1.11\\state\\userdata\\providers\\antigravity" },
    ...parseExtraAccountDirs("T3_ISOLATED_INSTANCES", path.join("userdata", "providers", "antigravity")),
    { account: "default", dir: path.join(HOME, "Library", "Application Support", "t3code-v2", "userdata", "providers", "antigravity") },
    { account: "default", dir: path.join(HOME, ".t3-companion", "state", "userdata", "providers", "antigravity") },
    { account: "default", dir: path.join(HOME, ".t3", "userdata", "providers", "antigravity") },
    { account: "default", dir: path.join(HOME, ".gemini", "antigravity") },
  ];
  const seenRoots = new Set<string>();
  const rows: UsageRow[] = [];

  for (const { account, dir } of roots) {
    if (!fs.existsSync(dir)) continue;
    const norm = normPath(dir);
    if (seenRoots.has(norm)) continue;
    seenRoots.add(norm);
    for (const f of walkAntigravityTranscripts(dir)) {
      let st: fs.Stats;
      try {
        st = fs.statSync(f);
      } catch {
        continue;
      }
      const parts = f.split(path.sep);
      const sgIdx = parts.indexOf(".system_generated");
      const convId = sgIdx > 0 ? parts[sgIdx - 1]! : path.basename(path.dirname(f));
      const lines = fs.readFileSync(f, "utf8").split(/\r?\n/);
      let lineIdx = 0;
      for (const line of lines) {
        lineIdx++;
        if (!line || (!line.includes('"input_tokens"') && !line.includes('"output_tokens"'))) continue;
        try {
          const obj = JSON.parse(line);
          const inputTokens = Number(obj?.input_tokens || 0);
          const outputTokens = Number(obj?.output_tokens || 0);
          const cacheReadTokens = Number(obj?.cache_read_tokens || 0);
          const cacheCreateTokens = Number(obj?.cache_creation_tokens || obj?.cache_write_tokens || 0);
          if (inputTokens + outputTokens + cacheReadTokens + cacheCreateTokens <= 0) continue;
          let model = String(obj?.model || "antigravity-unknown");
          if (model === "<synthetic>") continue;
          if (model.includes("/")) model = model.split("/").slice(1).join("/");
          const ts = Date.parse(obj?.created_at || "") || st.mtimeMs;
          const stepKey = obj?.step_index !== undefined && obj?.step_index !== null
            ? `step:${obj.step_index}`
            : `line:${lineIdx}:${ts}`;
          rows.push({
            source: "antigravity-jsonl",
            host: HOST_NAME,
            account,
            nativeSessionId: convId,
            turnKey: stepKey,
            model,
            ts,
            inputTokens,
            outputTokens,
            cacheCreateTokens,
            cacheReadTokens,
            costUsd: 0,
          });
        } catch {}
      }
    }
  }
  return rows;
}

function apiKeySuffix(key: string): string {
  const s = key.trim();
  return s.length <= 8 ? s : `…${s.slice(-8)}`;
}

function toNum(v: unknown): number | null {
  if (typeof v === "number" && Number.isFinite(v)) return v;
  if (typeof v === "string" && v.trim()) {
    const n = Number(v);
    if (Number.isFinite(n)) return n;
  }
  return null;
}

function parseIsoMs(v: unknown): number | null {
  if (typeof v === "number" && Number.isFinite(v)) return v > 1e12 ? v : Math.round(v * 1000);
  if (typeof v === "string" && v.trim()) {
    const ms = Date.parse(v);
    if (Number.isFinite(ms)) return ms;
  }
  return null;
}

function statusFromPct(pct: number): string {
  return pct >= 95 ? "exhausted" : pct >= 75 ? "warning" : "ok";
}

function normalizeProviderId(raw: string): string {
  const p = raw.trim().toLowerCase();
  if (p === "claude") return "anthropic";
  if (p === "codex") return "openai-codex";
  if (p === "zhipu-coding-plan" || p === "zai" || p === "zhipu") return "glm";
  if (p === "grok" || p === "xai") return "xai-oauth";
  if (p === "kimi-code" || p === "moonshot") return "kimi";
  if (p === "alibaba-token-plan" || p === "alibaba-coding-plan" || p === "dashscope") return "qwen";
  if (p === "antigravity-acp" || p === "google-antigravity") return "antigravity";
  return p;
}

interface CentralCred {
  provider: string;
  credentialType: string;
  data: Record<string, any>;
}

function loadCentralCredentials(): CentralCred[] {
  const out: CentralCred[] = [];
  const seen = new Set<string>();
  const add = (provider: string, credentialType: string, data: Record<string, any>) => {
    const norm = normalizeProviderId(provider);
    const sig = `${norm}::${data.email || data.accountId || (data.key ? apiKeySuffix(String(data.key)) : data.access ? String(data.access).slice(-8) : "default")}`;
    if (seen.has(sig)) return;
    seen.add(sig);
    out.push({ provider: norm, credentialType, data });
  };

  // 1. Primary source: OMP ~/.omp/agent/agent.db auth_credentials
  const dbPath = path.join(HOME, ".omp", "agent", "agent.db");
  if (fs.existsSync(dbPath)) {
    let db: Database | null = null;
    try {
      db = new Database(dbPath, { readonly: true });
      const rows = db.query("SELECT provider, credential_type, data, disabled_cause FROM auth_credentials").all() as any[];
      for (const r of rows) {
        if (r.disabled_cause) continue;
        try {
          const parsed = JSON.parse(String(r.data || "{}"));
          add(String(r.provider || ""), String(r.credential_type || ""), parsed);
        } catch {}
      }
    } catch {} finally {
      try { db?.close(); } catch {}
    }
  }

  // 2. Fallback CLI credential files & env vars (if not already in agent.db)
  try {
    const claudeCred = path.join(HOME, ".claude", ".credentials.json");
    if (fs.existsSync(claudeCred)) {
      const p = JSON.parse(fs.readFileSync(claudeCred, "utf8"));
      if (p?.claudeAiOauth?.accessToken) add("anthropic", "oauth", { access: p.claudeAiOauth.accessToken });
    }
  } catch {}
  try {
    const codexCred = path.join(HOME, ".codex", "auth.json");
    if (fs.existsSync(codexCred)) {
      const p = JSON.parse(fs.readFileSync(codexCred, "utf8"));
      const tok = p?.tokens?.access_token;
      if (tok) add("openai-codex", "oauth", { access: tok, accountId: p?.tokens?.account_id });
    }
  } catch {}
  try {
    const kimiCred = path.join(HOME, ".kimi", "credentials.json");
    if (fs.existsSync(kimiCred)) {
      const p = JSON.parse(fs.readFileSync(kimiCred, "utf8"));
      const k = p?.api_key || p?.apiKey || p?.access_token;
      if (k) add("kimi", "api_key", { key: k });
    }
  } catch {}
  if (process.env.HAPI_SUB_KIMI_KEY || process.env.KIMI_API_KEY) {
    add("kimi", "api_key", { key: (process.env.HAPI_SUB_KIMI_KEY || process.env.KIMI_API_KEY)!.trim() });
  }
  if (process.env.HAPI_SUB_DEEPSEEK_KEY || process.env.DEEPSEEK_API_KEY) {
    add("deepseek", "api_key", { key: (process.env.HAPI_SUB_DEEPSEEK_KEY || process.env.DEEPSEEK_API_KEY)!.trim() });
  }
  if (process.env.HAPI_SUB_GLM_KEY || process.env.ZHIPU_API_KEY || process.env.GLM_API_KEY) {
    add("glm", "api_key", { key: (process.env.HAPI_SUB_GLM_KEY || process.env.ZHIPU_API_KEY || process.env.GLM_API_KEY)!.trim() });
  }
  try {
    const qwenSecret = path.join(HOME, ".omp", "agent", ".qwen-tokenplan.secret");
    if (fs.existsSync(qwenSecret)) {
      const k = fs.readFileSync(qwenSecret, "utf8").trim();
      if (k) add("qwen", "api_key", { key: k, baseUrl: "https://token-plan.cn-beijing.maas.aliyuncs.com/compatible-mode/v1" });
    }
  } catch {}
  return out;
}

async function fetchJsonSafe(url: string, headers: Record<string, string>): Promise<{ ok: true; body: any } | { ok: false; status?: number; message: string }> {
  try {
    const res = await fetch(url, { method: "GET", headers, signal: AbortSignal.timeout(15_000) });
    if (!res.ok) {
      const hint = res.status === 401 || res.status === 403 ? " (凭据过期或无效)" : res.status === 429 ? " (频控限流)" : "";
      return { ok: false, status: res.status, message: `HTTP ${res.status}${hint}` };
    }
    return { ok: true, body: await res.json() };
  } catch (err: any) {
    return { ok: false, message: String(err?.message || err) };
  }
}

async function pollSingleSubscription(cred: CentralCred): Promise<any | null> {
  const now = Date.now();
  const d = cred.data || {};
  if (cred.provider === "anthropic" && d.access) {
    const headers = {
      Authorization: `Bearer ${d.access}`,
      "anthropic-beta": "oauth-2025-04-20",
      Accept: "application/json",
    };
    const [usageRes, profRes] = await Promise.all([
      fetchJsonSafe("https://api.anthropic.com/api/oauth/usage", headers),
      fetchJsonSafe("https://api.anthropic.com/api/oauth/profile", headers),
    ]);
    const email = (profRes.ok ? profRes.body?.account?.email : null) || d.email || "default";
    const planName = profRes.ok
      ? (profRes.body?.account?.has_claude_max ? "Claude Max" : profRes.body?.account?.has_claude_pro ? "Claude Pro" : "Claude 订阅")
      : "Claude 订阅";
    if (!usageRes.ok) {
      return { machine: HOST_NAME, provider: "anthropic", accountKey: String(email).toLowerCase(), planName, windows: [], balance: null, error: usageRes.message, reportedAt: now };
    }
    const b = usageRes.body || {};
    const windows: any[] = [];
    if (Array.isArray(b.limits) && b.limits.length > 0) {
      for (const l of b.limits) {
        const pct = toNum(l?.percent);
        if (pct === null) continue;
        const kind = String(l.kind || "window");
        const modelName = l?.scope?.model?.display_name || null;
        const label = kind === "session" ? "5 小时窗口" : kind === "weekly_all" ? "7 天全模型" : (kind === "weekly_scoped" && modelName ? `${modelName} 周窗口` : kind);
        windows.push({ key: modelName ? `${kind}:${String(modelName).toLowerCase()}` : kind, label, usedPercent: Math.round(pct * 10) / 10, resetsAt: parseIsoMs(l.resets_at), status: l.severity || statusFromPct(pct) });
      }
    } else {
      const pairs: Array<[string, string, any]> = [
        ["5h", "5 小时窗口", b.five_hour],
        ["7d", "7 天全模型", b.seven_day],
        ["7d_opus", "Opus 周窗口", b.seven_day_opus],
        ["7d_sonnet", "Sonnet 周窗口", b.seven_day_sonnet],
      ];
      for (const [key, label, bucket] of pairs) {
        if (!bucket || typeof bucket !== "object") continue;
        const pct = toNum(bucket.utilization);
        if (pct === null) continue;
        windows.push({ key, label, usedPercent: Math.round(pct * 10) / 10, resetsAt: parseIsoMs(bucket.resets_at), status: statusFromPct(pct) });
      }
    }
    return { machine: HOST_NAME, provider: "anthropic", accountKey: String(email).toLowerCase(), planName, windows, balance: null, error: null, reportedAt: now };
  }

  if (cred.provider === "openai-codex" && d.access) {
    const headers: Record<string, string> = {
      Authorization: `Bearer ${d.access}`,
      Accept: "application/json",
      "User-Agent": "codex-cli",
    };
    if (d.accountId) headers["ChatGPT-Account-Id"] = String(d.accountId);
    const res = await fetchJsonSafe("https://chatgpt.com/backend-api/wham/usage", headers);
    const email = (res.ok ? res.body?.email : null) || d.email || "default";
    const planType = (res.ok ? res.body?.plan_type : null) || d.orgName || "pro";
    const planName = `ChatGPT ${String(planType).toUpperCase() === "PRO" ? "Pro" : planType}`;
    if (!res.ok) {
      return { machine: HOST_NAME, provider: "openai-codex", accountKey: String(email).toLowerCase(), planName, windows: [], balance: null, error: res.message, reportedAt: now };
    }
    const b = res.body || {};
    const windows: any[] = [];
    const pushWin = (key: string, w: any, fallbackLabel: string) => {
      if (!w || typeof w !== "object") return;
      const pct = toNum(w.used_percent);
      if (pct === null) return;
      const sec = toNum(w.limit_window_seconds);
      const label = sec && sec >= 500000 ? "7 天主窗口" : sec && sec >= 14400 ? `${Math.round(sec / 3600)} 小时窗口` : fallbackLabel;
      windows.push({ key, label, usedPercent: Math.round(pct * 10) / 10, resetsAt: parseIsoMs(w.reset_at), status: statusFromPct(pct) });
    };
    pushWin("primary", b.rate_limit?.primary_window, "主周期窗口");
    pushWin("secondary", b.rate_limit?.secondary_window, "次周期窗口");
    if (Array.isArray(b.additional_rate_limits)) {
      for (const extra of b.additional_rate_limits.slice(0, 2)) {
        if (extra?.rate_limit?.primary_window) {
          pushWin(`extra:${extra.metered_feature || extra.limit_name || "sub"}`, extra.rate_limit.primary_window, String(extra.limit_name || "扩展额度"));
        }
      }
    }
    return { machine: HOST_NAME, provider: "openai-codex", accountKey: String(email).toLowerCase(), planName, windows, balance: null, error: null, reportedAt: now };
  }

  if (cred.provider === "xai-oauth" && d.access) {
    const headers = { Authorization: `Bearer ${d.access}`, Accept: "application/json" };
    const email = d.email || d.accountId || "default";
    const res = await fetchJsonSafe("https://cli-chat-proxy.grok.com/v1/billing?format=credits", headers);
    if (!res.ok) {
      return { machine: HOST_NAME, provider: "xai-oauth", accountKey: String(email).toLowerCase(), planName: "SuperGrok", windows: [], balance: null, error: res.message, reportedAt: now };
    }
    const cfg = res.body?.config || {};
    const resetsAt = parseIsoMs(cfg.currentPeriod?.end ?? cfg.billingPeriodEnd);
    const windows: any[] = [];
    const mainPct = toNum(cfg.creditUsagePercent);
    if (mainPct !== null) {
      windows.push({ key: "credits:1w", label: "SuperGrok 周额度", usedPercent: Math.round(mainPct * 10) / 10, resetsAt, status: statusFromPct(mainPct) });
    } else if (cfg.isUnifiedBillingUser === true || cfg.currentPeriod?.type === "USAGE_PERIOD_TYPE_WEEKLY") {
      // Proto3 JSON omits 0% right after a weekly reset.
      windows.push({ key: "credits:1w", label: "SuperGrok 周额度", usedPercent: 0, resetsAt, status: "ok" });
    }
    if (Array.isArray(cfg.productUsage)) {
      for (const pu of cfg.productUsage) {
        const pct = toNum(pu?.usagePercent);
        if (pct === null) continue;
        const prod = String(pu.product || "product");
        const label = prod === "Api" ? "Grok API (周)" : prod === "GrokBuild" ? "Grok Build (周)" : `${prod} (周)`;
        windows.push({ key: `product:${prod.toLowerCase()}`, label, usedPercent: Math.round(pct * 10) / 10, resetsAt, status: statusFromPct(pct) });
      }
    }
    if (windows.length === 0) {
      const mRes = await fetchJsonSafe("https://cli-chat-proxy.grok.com/v1/billing", headers);
      const mCfg = mRes.ok ? mRes.body?.config : null;
      const used = toNum(mCfg?.used);
      const limit = toNum(mCfg?.limit ?? mCfg?.monthlyLimit);
      if (used !== null && limit !== null && limit > 0) {
        const pct = Math.min(100, Math.round((used / limit) * 1000) / 10);
        windows.push({ key: "included:1mo", label: "月度包含额度", usedPercent: pct, resetsAt: parseIsoMs(mCfg?.periodEnd), status: statusFromPct(pct) });
      }
    }
    return { machine: HOST_NAME, provider: "xai-oauth", accountKey: String(email).toLowerCase(), planName: "SuperGrok", windows, balance: null, error: null, reportedAt: now };
  }

  if (cred.provider === "glm" && d.key) {
    const keyStr = String(d.key);
    const accountKey = apiKeySuffix(keyStr);
    const res = await fetchJsonSafe("https://open.bigmodel.cn/api/monitor/usage/quota/limit", {
      Authorization: keyStr,
      "Content-Type": "application/json",
      "Accept-Language": "en-US,en",
    });
    if (!res.ok) {
      return { machine: HOST_NAME, provider: "glm", accountKey, planName: "Zhipu GLM", windows: [], balance: null, error: res.message, reportedAt: now };
    }
    const body = res.body || {};
    if (body.success === false || (typeof body.code === "number" && body.code !== 200)) {
      return { machine: HOST_NAME, provider: "glm", accountKey, planName: "Zhipu GLM", windows: [], balance: null, error: body.msg || `code=${body.code}`, reportedAt: now };
    }
    const windows: any[] = [];
    for (const item of Array.isArray(body.data?.limits) ? body.data.limits : []) {
      const pct = toNum(item?.percentage);
      if (pct === null) continue;
      const type = String(item.type || "");
      const unit = toNum(item.unit);
      const key = type === "TIME_LIMIT" ? "tool_calls" : unit === 3 ? "five_hour" : unit === 6 ? "weekly" : `unit_${unit ?? "x"}`;
      const label = type === "TIME_LIMIT" ? "工具调用额度" : unit === 3 ? "5 小时窗口" : unit === 6 ? "周窗口" : "配额窗口";
      windows.push({ key, label, usedPercent: Math.round(pct * 10) / 10, resetsAt: parseIsoMs(item.nextResetTime), status: statusFromPct(pct) });
    }
    const level = body.data?.level ? String(body.data.level) : null;
    return { machine: HOST_NAME, provider: "glm", accountKey, planName: level ? `Zhipu GLM · ${level}` : "Zhipu GLM", windows, balance: null, error: null, reportedAt: now };
  }

  if (cred.provider === "deepseek" && d.key) {
    const keyStr = String(d.key);
    const accountKey = apiKeySuffix(keyStr);
    const res = await fetchJsonSafe("https://api.deepseek.com/user/balance", {
      Authorization: `Bearer ${keyStr}`,
      Accept: "application/json",
    });
    if (!res.ok) {
      return { machine: HOST_NAME, provider: "deepseek", accountKey, planName: "DeepSeek API", windows: [], balance: null, error: res.message, reportedAt: now };
    }
    const info = res.body?.balance_infos?.[0];
    const amount = toNum(info?.total_balance);
    if (!info || amount === null) {
      return { machine: HOST_NAME, provider: "deepseek", accountKey, planName: "DeepSeek API", windows: [], balance: null, error: "响应缺少 balance_infos", reportedAt: now };
    }
    return {
      machine: HOST_NAME,
      provider: "deepseek",
      accountKey,
      planName: "DeepSeek API",
      windows: [],
      balance: {
        amount,
        currency: String(info.currency || "CNY"),
        granted: toNum(info.granted_balance),
        topped_up: toNum(info.topped_up_balance),
      },
      error: res.body?.is_available === false ? "余额不足 (is_available=false)" : null,
      reportedAt: now,
    };
  }

  if (cred.provider === "kimi" && (d.key || d.access)) {
    const keyStr = String(d.key || d.access);
    const fallbackKey = apiKeySuffix(keyStr);
    const res = await fetchJsonSafe("https://api.kimi.com/coding/v1/usages", {
      Authorization: `Bearer ${keyStr}`,
      Accept: "application/json",
    });
    if (!res.ok) {
      return { machine: HOST_NAME, provider: "kimi", accountKey: fallbackKey, planName: "Kimi Coding", windows: [], balance: null, error: res.message, reportedAt: now };
    }
    const b = res.body || {};
    const windows: any[] = [];
    const totalLimit = toNum(b.usage?.limit);
    const totalUsed = toNum(b.usage?.used);
    if (totalLimit !== null && totalLimit > 0 && totalUsed !== null) {
      const pct = Math.round((totalUsed / totalLimit) * 1000) / 10;
      windows.push({ key: "plan_total", label: "套餐总额度", usedPercent: pct, resetsAt: parseIsoMs(b.usage?.resetTime), status: statusFromPct(pct) });
    }
    for (const [idx, item] of (Array.isArray(b.limits) ? b.limits : []).entries()) {
      const limit = toNum(item?.detail?.limit);
      const remaining = toNum(item?.detail?.remaining);
      if (limit === null || limit <= 0 || remaining === null) continue;
      const pct = Math.round(((limit - remaining) / limit) * 1000) / 10;
      const dur = toNum(item?.window?.duration);
      const tu = String(item?.window?.timeUnit || "");
      const label = dur && tu === "TIME_UNIT_MINUTE" && dur % 60 === 0 ? `${dur / 60} 小时窗口` : dur ? `${dur} 窗口` : `子窗口 ${idx + 1}`;
      windows.push({ key: `limit_${idx}`, label, usedPercent: pct, resetsAt: parseIsoMs(item?.detail?.resetTime), status: statusFromPct(pct) });
    }
    const rawLevel = b.user?.membership?.level ? String(b.user.membership.level).replace(/^LEVEL_/i, "").toLowerCase() : null;
    return {
      machine: HOST_NAME,
      provider: "kimi",
      accountKey: String(b.user?.userId || fallbackKey),
      planName: rawLevel ? `Kimi Coding · ${rawLevel}` : "Kimi Coding",
      windows,
      balance: null,
      error: null,
      reportedAt: now,
    };
  }

  if (cred.provider === "qwen" && (d.key || d.access)) {
    let rawKey = String(d.key || d.access);
    let baseUrl = String(d.baseUrl || "https://token-plan.cn-beijing.maas.aliyuncs.com/compatible-mode/v1");
    if (rawKey.startsWith("{")) {
      try {
        const parsed = JSON.parse(rawKey);
        if (parsed?.token) rawKey = String(parsed.token);
        if (parsed?.baseUrl) baseUrl = String(parsed.baseUrl);
      } catch {}
    }
    const accountKey = apiKeySuffix(rawKey);
    const res = await fetchJsonSafe(`${baseUrl.replace(/\/+$/, "")}/models`, {
      Authorization: `Bearer ${rawKey}`,
      Accept: "application/json",
    });
    if (!res.ok) {
      return { machine: HOST_NAME, provider: "qwen", accountKey, planName: "Alibaba Token Plan (Qwen)", windows: [], balance: null, error: res.message, reportedAt: now };
    }
    const modelCount = Array.isArray(res.body?.data) ? res.body.data.length : 0;
    return {
      machine: HOST_NAME,
      provider: "qwen",
      accountKey,
      planName: `Alibaba Token Plan · ${modelCount} 模型可用`,
      windows: [],
      balance: null,
      error: null,
      reportedAt: now,
    };
  }

  return null;
}

async function pollAntigravityCliUsage(): Promise<any | null> {
  const now = Date.now();
  // 1. Resolve local agy binary on VIRCS (managed T3 runtime preferred, then AppData/PATH)
  let agyExe: string | null = null;
  try {
    const activePath = "C:\\services\\T3Code-0.1.11\\state\\tools\\antigravity-acp\\win32-x64\\active.json";
    if (fs.existsSync(activePath)) {
      const active = JSON.parse(fs.readFileSync(activePath, "utf8"));
      if (active?.releaseId) {
        const cand = path.join(
          "C:\\services\\T3Code-0.1.11\\state\\tools\\antigravity-acp\\win32-x64\\versions",
          String(active.releaseId),
          "agy.exe"
        );
        if (fs.existsSync(cand)) agyExe = cand;
      }
    }
  } catch {}
  if (!agyExe) {
    const appDataAgy = path.join(HOME, "AppData", "Local", "agy", "bin", "agy.exe");
    if (fs.existsSync(appDataAgy)) agyExe = appDataAgy;
  }
  if (!agyExe) return null;

  // 2. Locate OAuth token on VIRCS (T3 antigravity profile first, then ~/.gemini/antigravity-cli)
  let tokenSrc: string | null = null;
  const agyProvidersRoot = "C:\\services\\T3Code-0.1.11\\state\\userdata\\providers\\antigravity";
  try {
    if (fs.existsSync(agyProvidersRoot)) {
      for (const ent of fs.readdirSync(agyProvidersRoot, { withFileTypes: true })) {
        if (!ent.isDirectory()) continue;
        const cand = path.join(agyProvidersRoot, ent.name, "antigravity-acp", "antigravity-oauth-token");
        if (fs.existsSync(cand)) {
          tokenSrc = cand;
          break;
        }
      }
    }
  } catch {}
  if (!tokenSrc) {
    const fallbackTok = path.join(HOME, ".gemini", "antigravity-cli", "antigravity-oauth-token");
    if (fs.existsSync(fallbackTok)) tokenSrc = fallbackTok;
  }
  if (!tokenSrc) return null;

  const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), "t3-agy-usage-"));
  try {
    const dstDir = path.join(tmpHome, ".gemini", "antigravity-cli");
    fs.mkdirSync(dstDir, { recursive: true });
    fs.copyFileSync(tokenSrc, path.join(dstDir, "antigravity-oauth-token"));

    const proc = Bun.spawn([agyExe, "usage", "--json"], {
      cwd: tmpHome,
      // agyExe is T3's managed runtime; a self-update rewrites it in place and T3 then refuses it.
      env: { ...process.env, USERPROFILE: tmpHome, HOME: tmpHome, AGY_CLI_DISABLE_AUTO_UPDATE: "true" },
      stdout: "pipe",
      stderr: "pipe",
    });
    const timer = setTimeout(() => {
      try { proc.kill(); } catch {}
    }, 25_000);
    const [stdout, stderr, exitCode] = await Promise.all([
      new Response(proc.stdout).text(),
      new Response(proc.stderr).text(),
      proc.exited,
    ]);
    clearTimeout(timer);

    if (exitCode !== 0) {
      const errMsg = stderr.trim().split(/\r?\n/)[0] || `agy usage exit=${exitCode}`;
      return {
        machine: HOST_NAME,
        provider: "antigravity",
        accountKey: "vircs-oauth",
        planName: "Antigravity (agy)",
        windows: [],
        balance: null,
        error: errMsg,
        reportedAt: now,
      };
    }

    const parsed = JSON.parse(stdout.trim());
    if (parsed?.status !== "SUCCESS" || !Array.isArray(parsed?.command?.data?.groups)) {
      return {
        machine: HOST_NAME,
        provider: "antigravity",
        accountKey: "vircs-oauth",
        planName: "Antigravity (agy)",
        windows: [],
        balance: null,
        error: "agy usage 返回格式异常",
        reportedAt: now,
      };
    }

    const windows: any[] = [];
    for (const group of parsed.command.data.groups) {
      const rawGroup = String(group?.name || "Antigravity").trim();
      const shortGroup = /gemini/i.test(rawGroup)
        ? "Gemini"
        : /claude|gpt/i.test(rawGroup)
          ? "Claude / GPT"
          : rawGroup;
      for (const bucket of Array.isArray(group?.buckets) ? group.buckets : []) {
        const rem = toNum(bucket?.remaining_fraction);
        if (rem === null) continue;
        const usedPct = Math.round(Math.max(0, Math.min(100, (1 - rem) * 100)) * 10) / 10;
        const winKind = String(bucket?.window || "").toLowerCase();
        const winLabel = winKind === "5h" ? "5 小时窗口" : winKind === "weekly" ? "周窗口" : String(bucket?.name || "配额");
        const rawReset = parseIsoMs(bucket?.reset_time);
        const resetsAt = rawReset && rawReset > 0 ? rawReset : null;
        windows.push({
          key: String(bucket?.id || `${shortGroup.toLowerCase()}:${winKind || "quota"}`),
          label: `${shortGroup} ${winLabel}`,
          usedPercent: usedPct,
          resetsAt,
          status: statusFromPct(usedPct),
        });
      }
    }

    return {
      machine: HOST_NAME,
      provider: "antigravity",
      accountKey: "vircs-oauth",
      planName: "Antigravity (agy)",
      windows,
      balance: null,
      error: windows.length === 0 ? "agy usage 未返回配额窗口" : null,
      reportedAt: now,
    };
  } catch (err: any) {
    return {
      machine: HOST_NAME,
      provider: "antigravity",
      accountKey: "vircs-oauth",
      planName: "Antigravity (agy)",
      windows: [],
      balance: null,
      error: String(err?.message || err),
      reportedAt: now,
    };
  } finally {
    try { fs.rmSync(tmpHome, { recursive: true, force: true }); } catch {}
  }
}

async function collectCentralSubscriptions(historyFallback: any[]): Promise<any[]> {
  // Poll centrally only when explicitly enabled via T3_CENTRAL_SUBS=1 (or matching T3_CENTRAL_SUBS_HOST)
  const centralHost = (process.env.T3_CENTRAL_SUBS_HOST || "").trim().toUpperCase();
  const isCentralHost =
    process.env.T3_CENTRAL_SUBS === "1" ||
    (process.env.T3_CENTRAL_SUBS !== "0" && Boolean(centralHost) && HOST_NAME.toUpperCase() === centralHost);
  if (!isCentralHost) return [];

  const creds = loadCentralCredentials();
  const [polled, agyRow] = await Promise.all([
    Promise.allSettled(creds.map((c) => pollSingleSubscription(c))),
    pollAntigravityCliUsage().catch(() => null),
  ]);
  const liveByKey = new Map<string, any>();
  for (const r of polled) {
    if (r.status === "fulfilled" && r.value) {
      const row = r.value;
      liveByKey.set(`${row.provider}::${row.accountKey}`, row);
    }
  }
  if (agyRow) {
    liveByKey.set(`${agyRow.provider}::${agyRow.accountKey}`, agyRow);
  }

  // Merge history fallback only when live poll failed with 401/429 (keep windows) or provider wasn't polled.
  // Antigravity (agy) quota history is excluded because it is inaccurate and removed from the Companion panel.
  for (const fb of historyFallback) {
    const prov = normalizeProviderId(String(fb.provider || ""));
    if (prov === "antigravity" || prov === "antigravity-acp" || prov === "google-antigravity") continue;
    const acct = String(fb.accountKey || "default").toLowerCase();
    const match = Array.from(liveByKey.values()).find(
      (x) => x.provider === prov && (x.accountKey === acct || x.accountKey === "default" || acct === "default")
    );
    if (!match) {
      liveByKey.set(`${prov}::${acct}`, { ...fb, provider: prov, accountKey: acct });
    } else if ((!match.windows || match.windows.length === 0) && match.balance == null && Array.isArray(fb.windows) && fb.windows.length > 0) {
      match.windows = fb.windows;
      if (match.error) {
        match.error = `${match.error}（暂显示上次 OMP 缓存）`;
      }
    }
  }

  return Array.from(liveByKey.values());
}

function collectOmpAgentDb(): { perfRows: any[]; subRows: any[] } {
  const dbPath = path.join(HOME, ".omp", "agent", "agent.db");
  if (!fs.existsSync(dbPath)) return { perfRows: [], subRows: [] };
  const perfRows: any[] = [];
  const subRows: any[] = [];
  let db: Database | null = null;
  try {
    db = new Database(dbPath, { readonly: true });
    try {
      const rows = db
        .query("SELECT model_key, samples, output_tokens, gen_ms, ttft_samples, ttft_ms, updated_at FROM model_perf")
        .all() as any[];
      for (const r of rows) {
        if (!r?.model_key || Number(r.samples || 0) <= 0) continue;
        perfRows.push({
          host: HOST_NAME,
          modelKey: String(r.model_key),
          samples: Number(r.samples || 0),
          outputTokens: Number(r.output_tokens || 0),
          genMs: Number(r.gen_ms || 0),
          ttftSamples: Number(r.ttft_samples || 0),
          ttftMs: Number(r.ttft_ms || 0),
          reportedAt: Number(r.updated_at || Date.now()),
        });
      }
    } catch {}

    try {
      // Group latest OMP usage_history windows per (provider, account_key)
      const uhRows = db
        .query(
          `SELECT recorded_at, provider, account_key, email, label, window_label, used_fraction, status, resets_at
           FROM usage_history ORDER BY recorded_at DESC LIMIT 300`
        )
        .all() as any[];
      const grouped = new Map<string, { provider: string; accountKey: string; planName: string; reportedAt: number; windows: Map<string, any> }>();
      for (const r of uhRows) {
        const provider = String(r.provider || "").trim().toLowerCase();
        if (!provider || provider === "antigravity" || provider === "antigravity-acp" || provider === "google-antigravity") continue;
        const email = String(r.email || "").trim();
        const rawKey = String(r.account_key || "").trim();
        const normKey = email ? email.toLowerCase() : rawKey || "default";
        const gKey = `${provider}::${normKey}`;
        let entry = grouped.get(gKey);
        if (!entry) {
          entry = {
            provider,
            accountKey: normKey,
            planName: email ? `${email} (OMP)` : "OMP 实时额度",
            reportedAt: Number(r.recorded_at || Date.now()),
            windows: new Map(),
          };
          grouped.set(gKey, entry);
        }
        const winLabel = String(r.label || r.window_label || "default").trim();
        if (!entry.windows.has(winLabel)) {
          const usedPct = Math.max(0, Math.min(100, Math.round(Number(r.used_fraction || 0) * 100)));
          entry.windows.set(winLabel, {
            label: winLabel,
            usedPercent: usedPct,
            resetsAt: r.resets_at ? Number(r.resets_at) : null,
            status: String(r.status || "ok"),
          });
        }
      }
      for (const entry of grouped.values()) {
        subRows.push({
          machine: HOST_NAME,
          provider: entry.provider,
          accountKey: entry.accountKey,
          planName: entry.planName,
          windows: Array.from(entry.windows.values()).slice(0, 6),
          balance: null,
          error: null,
          reportedAt: entry.reportedAt,
        });
      }
    } catch {}
  } catch (err) {
    console.warn("[usage-collector] agent.db read skipped:", err);
  } finally {
    try {
      db?.close();
    } catch {}
  }
  return { perfRows, subRows };
}

function resolveWatermarkPath(): string {
  const candidates = [
    "C:\\services\\T3Code-0.1.11\\state",
    path.join(HOME, ".t3-companion"),
  ];
  for (const dir of candidates) {
    if (fs.existsSync(dir)) return path.join(dir, "usage-collector-watermark.json");
  }
  return path.join(os.tmpdir(), `t3-usage-watermark-${HOST_NAME}.json`);
}

function readWatermarkTs(filePath: string): number {
  if (process.env.T3_USAGE_FULL_SYNC === "1") return 0;
  try {
    if (!fs.existsSync(filePath)) return 0;
    const parsed = JSON.parse(fs.readFileSync(filePath, "utf8").replace(/^\uFEFF/, ""));
    const ts = Number(parsed?.maxTs || 0);
    return Number.isFinite(ts) && ts > 0 ? ts : 0;
  } catch {
    return 0;
  }
}

function writeWatermarkTs(filePath: string, maxTs: number): void {
  try {
    fs.writeFileSync(filePath, JSON.stringify({ host: HOST_NAME, maxTs, updatedAt: Date.now() }), "utf8");
  } catch {}
}

async function main() {
  const token = resolveToken();

  // 1. Always push central subscription quotas and OMP perf FIRST so turn-ledger volume never starves quotas.
  const { perfRows, subRows: historySubRows } = collectOmpAgentDb();
  const subRows = await collectCentralSubscriptions(historySubRows);
  if (subRows.length > 0) {
    const res = await fetch(`${TARGET_URL}/_portal/api/subscriptions/ingest`, {
      method: "POST",
      headers: { "content-type": "application/json", Authorization: `Bearer ${token}` },
      body: JSON.stringify({ rows: subRows }),
      signal: AbortSignal.timeout(15_000),
    });
    console.log(
      `[usage-collector] central-subscriptions uploaded=${subRows.length} providers=[${subRows.map((s) => `${s.provider}:${s.error ? "err" : "ok"}`).join(",")}] HTTP=${res.status}`
    );
  }
  if (perfRows.length > 0) {
    const res = await fetch(`${TARGET_URL}/_portal/api/usage/omp-perf`, {
      method: "POST",
      headers: { "content-type": "application/json", Authorization: `Bearer ${token}` },
      body: JSON.stringify({ rows: perfRows }),
      signal: AbortSignal.timeout(15_000),
    });
    console.log(`[usage-collector] omp-perf uploaded=${perfRows.length} HTTP=${res.status}`);
  }

  // 2. Collect and upload token usage turns (incremental 24h overlap once watermark is established).
  const dedup = new Map<string, UsageRow>();

  const { rows: cacheRows, coveredFiles } = collectFromT3ScanCache();
  for (const r of cacheRows) {
    dedup.set(`${r.host}\0${r.nativeSessionId}\0${r.turnKey}`, r);
  }
  for (const r of collectFreshOmpJsonl(coveredFiles)) {
    const k = `${r.host}\0${r.nativeSessionId}\0${r.turnKey}`;
    if (!dedup.has(k)) dedup.set(k, r);
  }
  for (const r of collectAntigravityTranscripts()) {
    const k = `${r.host}\0${r.nativeSessionId}\0${r.turnKey}`;
    if (!dedup.has(k)) dedup.set(k, r);
  }

  const allRows = Array.from(dedup.values());
  const watermarkPath = resolveWatermarkPath();
  const prevWatermark = readWatermarkTs(watermarkPath);
  const cutoffTs = prevWatermark > 0 ? prevWatermark - 24 * 3600_000 : 0;
  const rowsToSend = cutoffTs > 0 ? allRows.filter((r) => r.ts >= cutoffTs) : allRows;
  let maxTs = prevWatermark;
  for (const r of allRows) {
    if (r.ts > maxTs) maxTs = r.ts;
  }
  console.log(
    `[usage-collector] host=${HOST_NAME} collected=${allRows.length} send=${rowsToSend.length} (coveredFiles=${coveredFiles.size}, incremental=${cutoffTs > 0})`
  );

  const BATCH = 2000;
  let sent = 0;
  for (let i = 0; i < rowsToSend.length; i += BATCH) {
    const chunk = rowsToSend.slice(i, i + BATCH);
    const res = await fetch(`${TARGET_URL}/_portal/api/usage/ingest`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        Authorization: `Bearer ${token}`,
      },
      body: JSON.stringify({ rows: chunk }),
      signal: AbortSignal.timeout(30_000),
    });
    if (!res.ok) {
      throw new Error(`Ingest HTTP ${res.status}: ${await res.text()}`);
    }
    sent += chunk.length;
  }
  if (maxTs > 0) writeWatermarkTs(watermarkPath, maxTs);
  if (sent > 0) console.log(`[usage-collector] uploaded=${sent} turn rows to ${TARGET_URL}`);
}

main().catch((err) => {
  console.error("[usage-collector] failed:", err);
  process.exit(1);
});
