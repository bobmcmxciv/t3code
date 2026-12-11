import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";

export interface T3EnvironmentConfig {
  id: string;
  label: string;
  host: string;
  upstreamUrl: string;
  /** Optional dedicated bulk data-plane tunnel for /api/assets/ and /api/attachments/upload/. */
  assetUpstreamUrl?: string;
  ownerRole: "admin" | "user";
  assignedUsername?: string;
  /** User-owned env that the admin's unified client and mobile pairing also pair (view and drive its threads). */
  adminPairable?: boolean;
  notes?: string;
  token?: string;
  t3EnvironmentId?: string;
}

export interface CompanionConfig {
  listenHost: string;
  listenPort: number;
  publicUrl: string;
  dataDir: string;
  downloadsDir: string;
  hapiDataDir: string;
  hapiHubUrl: string;
  hapiPublicUrl: string;
  primaryHostName: string;
  chiselUsersPath: string;
  chiselServer: string;
  chiselHostname: string;
  sshUser: string;
  sshHost: string;
  sshPort: number;
  vapidSubject: string;
  voxcpmLocalUrl: string;
  voiceG14Url: string;
  voiceLanUrl: string;
  voiceTtsToken: string;
  dashscopeApiKey: string;
  qwenRealtimeWsUrl: string;
  voiceQaApiUrl: string;
  voiceQaApiKey: string;
  voiceQaModel: string;
  digestApiUrl: string;
  digestApiKey: string;
  digestModel: string;
  cx2ccUsageUrl: string;
  cx2ccApiKey: string;
  jwtSecret: string;
  environments: T3EnvironmentConfig[];
}

function loadEnvFile(dataDir: string): Record<string, string> {
  const out: Record<string, string> = {};
  const p = path.join(dataDir, "companion.env");
  if (!fs.existsSync(p)) return out;
  try {
    const raw = fs.readFileSync(p, "utf8");
    for (const line of raw.split(/\r?\n/)) {
      const trimmed = line.trim();
      if (!trimmed || trimmed.startsWith("#")) continue;
      const idx = trimmed.indexOf("=");
      if (idx <= 0) continue;
      out[trimmed.slice(0, idx).trim()] = trimmed.slice(idx + 1).trim();
    }
  } catch {}
  return out;
}

function loadOrCreateSecret(dataDir: string): string {
  const fromEnv = process.env.COMPANION_JWT_SECRET?.trim();
  if (fromEnv && fromEnv.length >= 32) return fromEnv;
  fs.mkdirSync(dataDir, { recursive: true });
  const secretPath = path.join(dataDir, "jwt-secret.key");
  if (fs.existsSync(secretPath)) {
    const existing = fs.readFileSync(secretPath, "utf8").trim();
    if (existing.length >= 32) return existing;
  }
  const created = crypto.randomBytes(48).toString("base64url");
  fs.writeFileSync(secretPath, created, { mode: 0o600 });
  return created;
}

function loadEnvTokens(dataDir: string): Record<string, { token?: string; environmentId?: string; label?: string }> {
  const p = path.join(dataDir, "env-tokens.json");
  if (!fs.existsSync(p)) return {};
  try {
    return JSON.parse(fs.readFileSync(p, "utf8"));
  } catch {
    return {};
  }
}

function envIdToKey(id: string): string {
  return id.toUpperCase().replace(/[^A-Z0-9]+/g, "_");
}

function normalizeEnvironmentEntry(raw: unknown): T3EnvironmentConfig | null {
  if (!raw || typeof raw !== "object") return null;
  const obj = raw as Record<string, unknown>;
  const id = String(obj.id || "").trim().toLowerCase();
  if (!id) return null;
  const envKey = envIdToKey(id);
  const upstreamUrl = String(process.env[`T3_${envKey}_URL`] || obj.upstreamUrl || "").trim();
  if (!upstreamUrl) return null;
  const assetUpstreamRaw = String(process.env[`T3_${envKey}_ASSET_URL`] || obj.assetUpstreamUrl || "").trim();
  const assignedUsername = obj.assignedUsername ? String(obj.assignedUsername).trim() : undefined;
  return {
    id,
    label: String(obj.label || id).trim(),
    host: String(obj.host || id).trim(),
    upstreamUrl,
    ...(assetUpstreamRaw ? { assetUpstreamUrl: assetUpstreamRaw } : {}),
    ownerRole: obj.ownerRole === "user" ? "user" : "admin",
    ...(assignedUsername ? { assignedUsername } : {}),
    ...(obj.adminPairable ? { adminPairable: true } : {}),
    ...(obj.notes ? { notes: String(obj.notes) } : {}),
  };
}

export function loadEnvironments(dataDir: string, explicitFile?: string): T3EnvironmentConfig[] {
  const candidates = [
    explicitFile?.trim(),
    process.env.COMPANION_ENVIRONMENTS_FILE?.trim(),
    path.join(dataDir, "environments.json"),
    path.resolve(process.cwd(), "environments.json"),
  ].filter((p): p is string => Boolean(p));

  for (const filePath of candidates) {
    if (!fs.existsSync(filePath)) continue;
    try {
      const parsed = JSON.parse(fs.readFileSync(filePath, "utf8")) as unknown;
      const list = Array.isArray(parsed)
        ? parsed
        : parsed && typeof parsed === "object" && Array.isArray((parsed as { environments?: unknown[] }).environments)
          ? (parsed as { environments: unknown[] }).environments
          : [];
      const normalized = list
        .map((item) => normalizeEnvironmentEntry(item))
        .filter((item): item is T3EnvironmentConfig => item !== null);
      if (normalized.length > 0) return normalized;
    } catch {}
  }

  return [
    {
      id: "primary",
      label: "Primary Host",
      host: process.env.COMPANION_PRIMARY_HOST?.trim() || "primary-host",
      upstreamUrl: process.env.T3_PRIMARY_URL?.trim() || "http://127.0.0.1:3773",
      ownerRole: "admin",
      notes: "Default local/primary T3 Code node (create data/environments.json for multi-node fleets)",
    },
  ];
}

export function loadConfig(): CompanionConfig {
  const dataDir = process.env.COMPANION_DATA_DIR || path.resolve(process.cwd(), "data");
  const downloadsDir = path.join(dataDir, "downloads");
  const fileEnv = loadEnvFile(dataDir);
  const envVal = (k: string, fallback = "") => (process.env[k] ?? fileEnv[k] ?? fallback).trim();
  const hapiDataDir = envVal("HAPI_DATA_DIR", "");
  const tokens = loadEnvTokens(dataDir);

  const loadedEnvs = loadEnvironments(dataDir, fileEnv.COMPANION_ENVIRONMENTS_FILE);
  const environments = loadedEnvs.map((env) => ({
    ...env,
    token: tokens[env.id]?.token,
    t3EnvironmentId: tokens[env.id]?.environmentId,
  }));

  const publicUrl = envVal("COMPANION_PUBLIC_URL", "https://t3.example.com").replace(/\/+$/, "");
  const primaryAdminHost = environments.find((e) => e.ownerRole === "admin")?.host || "";
  const primaryHostName = envVal("COMPANION_PRIMARY_HOST", primaryAdminHost);

  return {
    listenHost: envVal("COMPANION_LISTEN_HOST", "127.0.0.1"),
    listenPort: Number(envVal("COMPANION_LISTEN_PORT", "13035")),
    publicUrl,
    dataDir,
    downloadsDir,
    hapiDataDir,
    hapiHubUrl: envVal("HAPI_HUB_URL", "http://127.0.0.1:13006"),
    hapiPublicUrl: envVal("HAPI_PUBLIC_URL", ""),
    primaryHostName,
    chiselUsersPath: envVal("COMPANION_CHISEL_USERS_PATH", path.join(dataDir, "chisel-users.json")),
    chiselServer: envVal("COMPANION_CHISEL_SERVER", ""),
    chiselHostname: envVal("COMPANION_CHISEL_HOSTNAME", ""),
    sshUser: envVal("COMPANION_SSH_USER", "t3tunnel"),
    sshHost: envVal("COMPANION_SSH_HOST", ""),
    sshPort: Number(envVal("COMPANION_SSH_PORT", "22")),
    vapidSubject: envVal("COMPANION_VAPID_SUBJECT", ""),
    voxcpmLocalUrl: envVal("VOXCPM_UPSTREAM_URL", "http://127.0.0.1:13019"),
    voiceG14Url: envVal("COMPANION_VOICE_G14_URL", "http://127.0.0.1:15389"),
    voiceLanUrl: envVal("COMPANION_VOICE_LAN_URL", ""),
    voiceTtsToken: envVal("COMPANION_VOICE_TTS_TOKEN"),
    dashscopeApiKey: envVal("COMPANION_DASHSCOPE_API_KEY"),
    qwenRealtimeWsUrl: envVal("COMPANION_QWEN_REALTIME_WS_URL", ""),
    voiceQaApiUrl: envVal("COMPANION_VOICE_QA_API_URL"),
    voiceQaApiKey: envVal("COMPANION_VOICE_QA_API_KEY"),
    voiceQaModel: envVal("COMPANION_VOICE_QA_MODEL", "deepseek-flash"),
    digestApiUrl: envVal("COMPANION_DIGEST_API_URL", "http://127.0.0.1:13030/api/v1"),
    digestApiKey: envVal("COMPANION_DIGEST_API_KEY"),
    digestModel: envVal("COMPANION_DIGEST_MODEL", "gpt-6-luna"),
    cx2ccUsageUrl: envVal("COMPANION_CX2CC_USAGE_URL", ""),
    cx2ccApiKey: envVal("COMPANION_CX2CC_API_KEY"),
    jwtSecret: loadOrCreateSecret(dataDir),
    environments,
  };
}
