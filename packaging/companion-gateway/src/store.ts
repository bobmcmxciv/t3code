import fs from "node:fs";
import path from "node:path";
import { Database } from "bun:sqlite";

export interface UserEnvBinding {
  username: string;
  envId: string;
  note: string | null;
  updatedAt: number;
}

export interface ProjectLineOverride {
  projectKey: string;
  lineId: string;
  displayName: string | null;
  updatedAt: number;
}

export interface UsageIngestRow {
  source: string;
  host: string;
  account?: string;
  nativeSessionId: string;
  turnKey: string;
  model: string;
  ts: number;
  inputTokens: number;
  outputTokens: number;
  cacheCreateTokens?: number;
  cacheReadTokens?: number;
  costUsd?: number;
}

export interface HapiHistoryModelRow {
  host: string;
  model: string;
  requestCount: number;
  inputTokens: number;
  outputTokens: number;
  cacheCreateTokens: number;
  cacheReadTokens: number;
  owner: string | null;
  platform: string | null;
  sessionCount: number;
  cutoffTs: number;
}

export interface HapiHistoryDailyRow {
  day: string;
  model: string;
  requestCount: number;
  inputTokens: number;
  outputTokens: number;
  cacheCreateTokens: number;
  cacheReadTokens: number;
}

export interface CompanionWorkLine {
  id: string;
  parentId: string | null;
  name: string;
  goal: string | null;
  sort: number;
  updatedAt: number;
}

export interface CompanionBriefing {
  summary: string;
  groups: Array<{
    title: string;
    items: Array<{
      text: string;
      priority?: string;
      envId?: string;
      threadId?: string;
      sessionId?: string;
      lineId?: string;
    }>;
  }>;
  model: string;
  generatedAt: number;
}

export interface CompanionProjectDigest {
  projectKey: string;
  envId: string;
  title: string;
  path: string;
  overview: string;
  stage: string | null;
  status: string | null;
  todos: string[];
  model: string;
  generatedAt: number;
}

export interface CompanionSubscriptionRow {
  machine: string;
  provider: string;
  accountKey: string;
  planName: string | null;
  windows: unknown;
  balance: unknown;
  error: string | null;
  reportedAt: number;
}

export interface CompanionEventRow {
  id: number;
  kind: string;
  envId: string;
  threadId: string | null;
  title: string;
  detail: string | null;
  createdAt: number;
}

export interface CompanionAccountRow {
  id: number;
  username: string;
  passwordHash: string;
  role: "admin" | "user";
  disabledAt: number | null;
  createdAt: number;
}

export interface PushSubscriptionRow {
  endpoint: string;
  username: string;
  p256dh: string;
  auth: string;
  userAgent: string | null;
  createdAt: number;
}

// Antigravity (agy) quota/subscription rows are never collected (see server.ts).
export const ANTIGRAVITY_PROVIDER_IDS: readonly string[] = ["antigravity", "antigravity-acp", "google-antigravity"];
export function isAntigravityProviderId(providerId: string): boolean {
  return ANTIGRAVITY_PROVIDER_IDS.includes(providerId.trim().toLowerCase());
}
// Antigravity (agy) defaults to own_import (each user signs in). Admin may explicitly share the host
// subscription per env (shared_from_admin); sync-cli-grants.ps1 then delegates the admin token.
export const AGY_OWN_IMPORT_NOTE = "Antigravity (agy) 默认由用户自行导入/登录；Admin 可按实例显式授权共享本机订阅";

export interface CliGrantRow {
  envId: string;
  providerId: string;
  mode: "shared_from_admin" | "own_import";
  enabled: boolean;
  sourceEnvId: string;
  grantedBy: string;
  note: string | null;
  updatedAt: number;
}

export interface OmpModelPerfRow {
  host: string;
  modelKey: string;
  samples: number;
  outputTokens: number;
  genMs: number;
  ttftSamples: number;
  ttftMs: number;
  reportedAt: number;
}

export class CompanionStore {
  private readonly db: Database;

  constructor(dataDir: string) {
    fs.mkdirSync(dataDir, { recursive: true });
    const dbPath = path.join(dataDir, "companion-state.sqlite");
    this.db = new Database(dbPath);
    this.db.exec("PRAGMA journal_mode = WAL;");
    this.db.exec("PRAGMA synchronous = NORMAL;");
    this.initSchema();
  }

  private initSchema(): void {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS user_env_bindings (
        username TEXT PRIMARY KEY,
        env_id TEXT NOT NULL,
        note TEXT,
        updated_at INTEGER NOT NULL
      );

      CREATE TABLE IF NOT EXISTS project_line_overrides (
        project_key TEXT PRIMARY KEY,
        line_id TEXT NOT NULL,
        display_name TEXT,
        updated_at INTEGER NOT NULL
      );

      CREATE TABLE IF NOT EXISTS usage_ledger (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        source TEXT NOT NULL,
        host TEXT NOT NULL,
        account TEXT NOT NULL DEFAULT 'default',
        native_session_id TEXT NOT NULL,
        turn_key TEXT NOT NULL,
        model TEXT NOT NULL,
        ts INTEGER NOT NULL,
        input_tokens INTEGER NOT NULL DEFAULT 0,
        output_tokens INTEGER NOT NULL DEFAULT 0,
        cache_create_tokens INTEGER NOT NULL DEFAULT 0,
        cache_read_tokens INTEGER NOT NULL DEFAULT 0,
        cost_usd REAL NOT NULL DEFAULT 0,
        UNIQUE(host, native_session_id, turn_key)
      );

      CREATE INDEX IF NOT EXISTS idx_usage_ledger_ts ON usage_ledger(ts);
      CREATE INDEX IF NOT EXISTS idx_usage_ledger_host_model ON usage_ledger(host, model);

      CREATE TABLE IF NOT EXISTS usage_watermarks (
        host TEXT PRIMARY KEY,
        cutoff_ts INTEGER NOT NULL,
        last_ingest_at INTEGER NOT NULL
      );

      CREATE TABLE IF NOT EXISTS hapi_usage_history_models (
        host TEXT NOT NULL,
        model TEXT NOT NULL,
        request_count INTEGER NOT NULL DEFAULT 0,
        input_tokens INTEGER NOT NULL DEFAULT 0,
        output_tokens INTEGER NOT NULL DEFAULT 0,
        cache_create_tokens INTEGER NOT NULL DEFAULT 0,
        cache_read_tokens INTEGER NOT NULL DEFAULT 0,
        owner TEXT,
        platform TEXT,
        session_count INTEGER NOT NULL DEFAULT 0,
        cutoff_ts INTEGER NOT NULL DEFAULT 0,
        PRIMARY KEY (host, model)
      );

      CREATE TABLE IF NOT EXISTS hapi_usage_history_daily (
        day TEXT NOT NULL,
        model TEXT NOT NULL,
        request_count INTEGER NOT NULL DEFAULT 0,
        input_tokens INTEGER NOT NULL DEFAULT 0,
        output_tokens INTEGER NOT NULL DEFAULT 0,
        cache_create_tokens INTEGER NOT NULL DEFAULT 0,
        cache_read_tokens INTEGER NOT NULL DEFAULT 0,
        PRIMARY KEY (day, model)
      );

      CREATE TABLE IF NOT EXISTS companion_work_lines (
        id TEXT PRIMARY KEY,
        parent_id TEXT,
        name TEXT NOT NULL,
        goal TEXT,
        sort INTEGER NOT NULL DEFAULT 100,
        updated_at INTEGER NOT NULL
      );

      CREATE TABLE IF NOT EXISTS companion_briefings (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        summary TEXT NOT NULL,
        groups_json TEXT NOT NULL,
        model TEXT NOT NULL,
        generated_at INTEGER NOT NULL
      );

      CREATE TABLE IF NOT EXISTS companion_project_digests (
        project_key TEXT PRIMARY KEY,
        env_id TEXT NOT NULL,
        title TEXT NOT NULL,
        path TEXT NOT NULL,
        overview TEXT NOT NULL,
        stage TEXT,
        status TEXT,
        todos_json TEXT,
        model TEXT NOT NULL,
        generated_at INTEGER NOT NULL
      );

      CREATE TABLE IF NOT EXISTS companion_subscriptions (
        machine TEXT NOT NULL,
        provider TEXT NOT NULL,
        account_key TEXT NOT NULL,
        plan_name TEXT,
        windows_json TEXT,
        balance_json TEXT,
        error TEXT,
        reported_at INTEGER NOT NULL,
        PRIMARY KEY (machine, provider, account_key)
      );

      CREATE TABLE IF NOT EXISTS companion_settings (
        key TEXT PRIMARY KEY,
        value TEXT NOT NULL,
        updated_at INTEGER NOT NULL
      );

      CREATE TABLE IF NOT EXISTS companion_events (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        kind TEXT NOT NULL,
        env_id TEXT NOT NULL,
        thread_id TEXT,
        title TEXT NOT NULL,
        detail TEXT,
        created_at INTEGER NOT NULL
      );

      CREATE INDEX IF NOT EXISTS idx_companion_events_created ON companion_events(created_at DESC);

      CREATE TABLE IF NOT EXISTS companion_accounts (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        username TEXT NOT NULL UNIQUE,
        password_hash TEXT NOT NULL,
        role TEXT NOT NULL DEFAULT 'user',
        disabled_at INTEGER,
        created_at INTEGER NOT NULL
      );

      CREATE TABLE IF NOT EXISTS companion_api_tokens (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        username TEXT NOT NULL,
        name TEXT NOT NULL,
        token_hash TEXT NOT NULL UNIQUE,
        created_at INTEGER NOT NULL,
        revoked_at INTEGER
      );

      CREATE TABLE IF NOT EXISTS companion_push_subscriptions (
        endpoint TEXT PRIMARY KEY,
        username TEXT NOT NULL,
        p256dh TEXT NOT NULL,
        auth TEXT NOT NULL,
        user_agent TEXT,
        created_at INTEGER NOT NULL
      );

      CREATE TABLE IF NOT EXISTS companion_user_memory (
        username TEXT PRIMARY KEY,
        memory TEXT NOT NULL,
        updated_at INTEGER NOT NULL
      );

      CREATE TABLE IF NOT EXISTS companion_voiceprints (
        username TEXT PRIMARY KEY,
        vectors_json TEXT NOT NULL,
        source TEXT NOT NULL,
        updated_at INTEGER NOT NULL
      );

      CREATE TABLE IF NOT EXISTS companion_node_telemetry (
        env_id TEXT PRIMARY KEY,
        host TEXT NOT NULL,
        platform TEXT,
        arch TEXT,
        cpu_count INTEGER,
        cpu_percent REAL,
        memory_total_gb REAL,
        memory_used_gb REAL,
        memory_percent REAL,
        disk_free_gb REAL,
        disk_total_gb REAL,
        uptime_seconds INTEGER,
        t3_version TEXT,
        reported_at INTEGER NOT NULL
      );

      CREATE TABLE IF NOT EXISTS companion_cli_grants (
        env_id TEXT NOT NULL,
        provider_id TEXT NOT NULL,
        mode TEXT NOT NULL DEFAULT 'shared_from_admin',
        enabled INTEGER NOT NULL DEFAULT 1,
        source_env_id TEXT NOT NULL DEFAULT 'vircs',
        granted_by TEXT NOT NULL DEFAULT 'admin',
        note TEXT,
        updated_at INTEGER NOT NULL,
        PRIMARY KEY (env_id, provider_id)
      );

      CREATE TABLE IF NOT EXISTS companion_omp_model_perf (
        host TEXT NOT NULL,
        model_key TEXT NOT NULL,
        samples REAL NOT NULL DEFAULT 0,
        output_tokens REAL NOT NULL DEFAULT 0,
        gen_ms REAL NOT NULL DEFAULT 0,
        ttft_samples REAL NOT NULL DEFAULT 0,
        ttft_ms REAL NOT NULL DEFAULT 0,
        reported_at INTEGER NOT NULL,
        PRIMARY KEY (host, model_key)
      );
    `);
  }

  /**
   * Idempotently seed user-to-environment bindings and default own_import Antigravity grants
   * from configured environments (replaces hardcoded deployment-specific seed rows).
   */
  seedFromEnvironments(
    environments: Array<{ id: string; host: string; ownerRole: "admin" | "user"; assignedUsername?: string }>,
    primaryHostName?: string,
  ) {
    const now = Date.now();
    const adminEnv = environments.find((e) => e.ownerRole === "admin");
    const primaryHost = primaryHostName || adminEnv?.host || "";
    const sourceEnvId = adminEnv?.id || "primary";
    for (const env of environments) {
      if (env.ownerRole !== "user" || !env.assignedUsername) continue;
      this.db
        .query(
          `INSERT OR IGNORE INTO user_env_bindings (username, env_id, note, updated_at)
           VALUES (?, ?, ?, ?)`
        )
        .run(env.assignedUsername, env.id, `Default environment binding (${env.id})`, now);

      if (primaryHost && env.host === primaryHost) {
        this.db
          .query(
            `INSERT OR IGNORE INTO companion_cli_grants (env_id, provider_id, mode, enabled, source_env_id, granted_by, note, updated_at)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?)`
          )
          .run(env.id, "antigravity", "own_import", 1, sourceEnvId, "admin", AGY_OWN_IMPORT_NOTE, now);
      }
    }
  }

  // --- Settings ---
  getSetting(key: string): string | null {
    const row = this.db.query("SELECT value FROM companion_settings WHERE key = ?").get(key) as any;
    return row ? String(row.value) : null;
  }

  // --- Admin CLI Subscription Grants (Same-Host Delegation vs Own Import) ---
  listCliGrants(envId?: string): CliGrantRow[] {
    const rows = (
      envId
        ? this.db
            .query(
              `SELECT env_id AS envId, provider_id AS providerId, mode, enabled,
                      source_env_id AS sourceEnvId, granted_by AS grantedBy, note, updated_at AS updatedAt
               FROM companion_cli_grants WHERE env_id = ? ORDER BY provider_id ASC`
            )
            .all(envId)
        : this.db
            .query(
              `SELECT env_id AS envId, provider_id AS providerId, mode, enabled,
                      source_env_id AS sourceEnvId, granted_by AS grantedBy, note, updated_at AS updatedAt
               FROM companion_cli_grants ORDER BY env_id ASC, provider_id ASC`
            )
            .all()
    ) as any[];
    return rows.map((r) => ({
      envId: String(r.envId),
      providerId: String(r.providerId),
      mode: r.mode === "own_import" ? "own_import" : "shared_from_admin",
      enabled: Boolean(r.enabled),
      sourceEnvId: String(r.sourceEnvId || "vircs"),
      grantedBy: String(r.grantedBy || "admin"),
      note: r.note ? String(r.note) : null,
      updatedAt: Number(r.updatedAt || 0),
    }));
  }

  upsertCliGrant(input: {
    envId: string;
    providerId: string;
    mode: "shared_from_admin" | "own_import";
    enabled: boolean;
    sourceEnvId?: string;
    grantedBy?: string;
    note?: string | null;
  }): void {
    this.db
      .query(
        `INSERT INTO companion_cli_grants (env_id, provider_id, mode, enabled, source_env_id, granted_by, note, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(env_id, provider_id) DO UPDATE SET
           mode = excluded.mode,
           enabled = excluded.enabled,
           source_env_id = excluded.source_env_id,
           granted_by = excluded.granted_by,
           note = excluded.note,
           updated_at = excluded.updated_at`
      )
      .run(
        input.envId,
        input.providerId,
        input.mode,
        input.enabled ? 1 : 0,
        input.sourceEnvId || "vircs",
        input.grantedBy || "admin",
        input.note ?? null,
        Date.now()
      );
  }

  setSetting(key: string, value: string): void {
    this.db
      .query(
        `INSERT INTO companion_settings (key, value, updated_at) VALUES (?, ?, ?)
         ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`
      )
      .run(key, value, Date.now());
  }

  // --- User Memory ---
  getUserMemory(username: string): { memory: string; updatedAt: number } | null {
    const row = this.db
      .query("SELECT memory, updated_at FROM companion_user_memory WHERE lower(username) = lower(?)")
      .get(username.trim()) as any;
    return row ? { memory: String(row.memory), updatedAt: Number(row.updated_at) } : null;
  }

  setUserMemory(username: string, memory: string): void {
    this.db
      .query(
        `INSERT INTO companion_user_memory (username, memory, updated_at) VALUES (?, ?, ?)
         ON CONFLICT(username) DO UPDATE SET memory = excluded.memory, updated_at = excluded.updated_at`
      )
      .run(username.trim().toLowerCase(), memory, Date.now());
  }

  // --- Voiceprints ---
  getUserVoiceprint(username: string): { vectors: number[][]; source: string; updatedAt: number } | null {
    const row = this.db
      .query("SELECT vectors_json, source, updated_at FROM companion_voiceprints WHERE lower(username) = lower(?)")
      .get(username.trim()) as any;
    if (!row) return null;
    const vectors = safeParse(row.vectors_json);
    return {
      vectors: Array.isArray(vectors) ? vectors : [],
      source: String(row.source || "companion"),
      updatedAt: Number(row.updated_at || 0),
    };
  }

  addUserVoiceprint(username: string, vector: number[], source: string): { count: number; updatedAt: number } {
    const existing = this.getUserVoiceprint(username);
    const vectors = [...(existing?.vectors || []), vector].slice(-6);
    const now = Date.now();
    this.db
      .query(
        `INSERT INTO companion_voiceprints (username, vectors_json, source, updated_at) VALUES (?, ?, ?, ?)
         ON CONFLICT(username) DO UPDATE SET vectors_json = excluded.vectors_json, source = excluded.source, updated_at = excluded.updated_at`
      )
      .run(username.trim().toLowerCase(), JSON.stringify(vectors), source, now);
    return { count: vectors.length, updatedAt: now };
  }

  clearUserVoiceprint(username: string): void {
    this.db.query("DELETE FROM companion_voiceprints WHERE lower(username) = lower(?)").run(username.trim());
  }

  // --- Native Node Telemetry (CPU / RAM / Disk / Uptime) ---
  upsertNodeTelemetry(t: {
    envId: string;
    host: string;
    platform?: string | null;
    arch?: string | null;
    cpuCount?: number | null;
    cpuPercent?: number | null;
    memoryTotalGb?: number | null;
    memoryUsedGb?: number | null;
    memoryPercent?: number | null;
    diskFreeGb?: number | null;
    diskTotalGb?: number | null;
    uptimeSeconds?: number | null;
    t3Version?: string | null;
    reportedAt?: number;
  }): void {
    this.db
      .query(
        `INSERT INTO companion_node_telemetry
          (env_id, host, platform, arch, cpu_count, cpu_percent, memory_total_gb, memory_used_gb, memory_percent,
           disk_free_gb, disk_total_gb, uptime_seconds, t3_version, reported_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(env_id) DO UPDATE SET
           host = excluded.host, platform = excluded.platform, arch = excluded.arch,
           cpu_count = excluded.cpu_count, cpu_percent = excluded.cpu_percent,
           memory_total_gb = excluded.memory_total_gb, memory_used_gb = excluded.memory_used_gb,
           memory_percent = excluded.memory_percent, disk_free_gb = excluded.disk_free_gb,
           disk_total_gb = excluded.disk_total_gb, uptime_seconds = excluded.uptime_seconds,
           t3_version = excluded.t3_version, reported_at = excluded.reported_at`
      )
      .run(
        t.envId.trim().toLowerCase(),
        t.host,
        t.platform ?? null,
        t.arch ?? null,
        t.cpuCount ?? null,
        t.cpuPercent ?? null,
        t.memoryTotalGb ?? null,
        t.memoryUsedGb ?? null,
        t.memoryPercent ?? null,
        t.diskFreeGb ?? null,
        t.diskTotalGb ?? null,
        t.uptimeSeconds ?? null,
        t.t3Version ?? null,
        t.reportedAt || Date.now()
      );
  }

  listNodeTelemetry(): Record<string, any> {
    const rows = this.db
      .query(
        `SELECT env_id, host, platform, arch, cpu_count, cpu_percent, memory_total_gb, memory_used_gb,
                memory_percent, disk_free_gb, disk_total_gb, uptime_seconds, t3_version, reported_at
         FROM companion_node_telemetry`
      )
      .all() as any[];
    const out: Record<string, any> = {};
    for (const r of rows) {
      out[r.env_id] = {
        envId: r.env_id,
        host: r.host,
        platform: r.platform ?? null,
        arch: r.arch ?? null,
        cpuCount: r.cpu_count ?? null,
        cpuPercent: r.cpu_percent ?? null,
        memoryTotalGb: r.memory_total_gb ?? null,
        memoryUsedGb: r.memory_used_gb ?? null,
        memoryPercent: r.memory_percent ?? null,
        diskFreeGb: r.disk_free_gb ?? null,
        diskTotalGb: r.disk_total_gb ?? null,
        uptimeSeconds: r.uptime_seconds ?? null,
        t3Version: r.t3_version ?? null,
        reportedAt: r.reported_at,
        source: "t3-native",
      };
    }
    return out;
  }

  // --- Web Push Subscriptions ---
  upsertPushSubscription(sub: PushSubscriptionRow): void {
    this.db
      .query(
        `INSERT INTO companion_push_subscriptions (endpoint, username, p256dh, auth, user_agent, created_at)
         VALUES (?, ?, ?, ?, ?, ?)
         ON CONFLICT(endpoint) DO UPDATE SET username = excluded.username, p256dh = excluded.p256dh, auth = excluded.auth, user_agent = excluded.user_agent`
      )
      .run(sub.endpoint, sub.username.toLowerCase(), sub.p256dh, sub.auth, sub.userAgent ?? null, sub.createdAt || Date.now());
  }

  removePushSubscription(endpoint: string): void {
    this.db.query("DELETE FROM companion_push_subscriptions WHERE endpoint = ?").run(endpoint);
  }

  listPushSubscriptions(username?: string): PushSubscriptionRow[] {
    const rows = username
      ? (this.db
          .query("SELECT endpoint, username, p256dh, auth, user_agent, created_at FROM companion_push_subscriptions WHERE lower(username) = lower(?)")
          .all(username) as any[])
      : (this.db
          .query("SELECT endpoint, username, p256dh, auth, user_agent, created_at FROM companion_push_subscriptions")
          .all() as any[]);
    return rows.map((r) => ({
      endpoint: r.endpoint,
      username: r.username,
      p256dh: r.p256dh,
      auth: r.auth,
      userAgent: r.user_agent ?? null,
      createdAt: r.created_at,
    }));
  }

  // --- User Bindings ---
  getUserBinding(username: string): UserEnvBinding | null {
    const row = this.db
      .query("SELECT username, env_id, note, updated_at FROM user_env_bindings WHERE lower(username) = lower(?)")
      .get(username) as any;
    if (!row) return null;
    return { username: row.username, envId: row.env_id, note: row.note ?? null, updatedAt: row.updated_at };
  }

  listUserBindings(): UserEnvBinding[] {
    const rows = this.db
      .query("SELECT username, env_id, note, updated_at FROM user_env_bindings ORDER BY username ASC")
      .all() as any[];
    return rows.map((r) => ({ username: r.username, envId: r.env_id, note: r.note ?? null, updatedAt: r.updated_at }));
  }

  setUserBinding(username: string, envId: string, note: string | null): void {
    this.db
      .query(
        `INSERT INTO user_env_bindings (username, env_id, note, updated_at)
         VALUES (?, ?, ?, ?)
         ON CONFLICT(username) DO UPDATE SET env_id = excluded.env_id, note = excluded.note, updated_at = excluded.updated_at`
      )
      .run(username.trim().toLowerCase(), envId.trim(), note, Date.now());
  }

  // --- Standalone Accounts & API Tokens ---
  getStandaloneAccount(username: string): CompanionAccountRow | null {
    const row = this.db
      .query(
        "SELECT id, username, password_hash, role, disabled_at, created_at FROM companion_accounts WHERE lower(username) = lower(?)"
      )
      .get(username.trim()) as any;
    if (!row) return null;
    return {
      id: 10000 + Number(row.id),
      username: row.username,
      passwordHash: row.password_hash,
      role: row.role === "admin" ? "admin" : "user",
      disabledAt: row.disabled_at ?? null,
      createdAt: row.created_at,
    };
  }

  upsertStandaloneAccount(username: string, passwordHash: string, role: "admin" | "user"): void {
    const clean = username.trim().toLowerCase();
    this.db
      .query(
        `INSERT INTO companion_accounts (username, password_hash, role, disabled_at, created_at)
         VALUES (?, ?, ?, NULL, ?)
         ON CONFLICT(username) DO UPDATE SET password_hash = excluded.password_hash, role = excluded.role, disabled_at = NULL`
      )
      .run(clean, passwordHash, role, Date.now());
  }

  listStandaloneAccounts(): Array<CompanionAccountRow & { tokenCount: number }> {
    const rows = this.db
      .query(
        `SELECT a.id, a.username, a.password_hash, a.role, a.disabled_at, a.created_at,
                (SELECT count(*) FROM companion_api_tokens t WHERE lower(t.username) = lower(a.username) AND t.revoked_at IS NULL) AS token_count
         FROM companion_accounts a ORDER BY a.id ASC`
      )
      .all() as any[];
    return rows.map((r) => ({
      id: 10000 + Number(r.id),
      username: r.username,
      passwordHash: r.password_hash,
      role: r.role === "admin" ? "admin" : "user",
      disabledAt: r.disabled_at ?? null,
      createdAt: r.created_at,
      tokenCount: r.token_count ?? 0,
    }));
  }

  insertStandaloneApiToken(username: string, name: string, tokenHash: string): void {
    this.db
      .query(
        `INSERT INTO companion_api_tokens (username, name, token_hash, created_at, revoked_at)
         VALUES (?, ?, ?, ?, NULL)`
      )
      .run(username.trim().toLowerCase(), name.trim() || "companion-token", tokenHash, Date.now());
  }

  findStandaloneApiTokenUser(tokenHash: string): { username: string } | null {
    const row = this.db
      .query("SELECT username FROM companion_api_tokens WHERE token_hash = ? AND revoked_at IS NULL")
      .get(tokenHash) as any;
    return row ? { username: row.username } : null;
  }

  // --- Work Lines & Overrides ---
  listCustomWorkLines(): CompanionWorkLine[] {
    const rows = this.db
      .query("SELECT id, parent_id, name, goal, sort, updated_at FROM companion_work_lines ORDER BY sort ASC, id ASC")
      .all() as any[];
    return rows.map((r) => ({
      id: r.id,
      parentId: r.parent_id ?? null,
      name: r.name,
      goal: r.goal ?? null,
      sort: r.sort ?? 100,
      updatedAt: r.updated_at,
    }));
  }

  upsertCustomWorkLine(line: { id: string; parentId?: string | null; name: string; goal?: string | null; sort?: number }): void {
    this.db
      .query(
        `INSERT INTO companion_work_lines (id, parent_id, name, goal, sort, updated_at)
         VALUES (?, ?, ?, ?, ?, ?)
         ON CONFLICT(id) DO UPDATE SET parent_id = excluded.parent_id, name = excluded.name, goal = excluded.goal, sort = excluded.sort, updated_at = excluded.updated_at`
      )
      .run(line.id, line.parentId || null, line.name.trim(), line.goal ?? null, line.sort ?? 100, Date.now());
  }

  listProjectOverrides(): Record<string, ProjectLineOverride> {
    const rows = this.db
      .query("SELECT project_key, line_id, display_name, updated_at FROM project_line_overrides")
      .all() as any[];
    const map: Record<string, ProjectLineOverride> = {};
    for (const r of rows) {
      map[r.project_key] = {
        projectKey: r.project_key,
        lineId: r.line_id,
        displayName: r.display_name ?? null,
        updatedAt: r.updated_at,
      };
    }
    return map;
  }

  setProjectOverride(projectKey: string, lineId: string, displayName: string | null): void {
    this.db
      .query(
        `INSERT INTO project_line_overrides (project_key, line_id, display_name, updated_at)
         VALUES (?, ?, ?, ?)
         ON CONFLICT(project_key) DO UPDATE SET line_id = excluded.line_id, display_name = excluded.display_name, updated_at = excluded.updated_at`
      )
      .run(projectKey, lineId, displayName, Date.now());
  }

  // --- Project Digests ---
  upsertProjectDigest(d: CompanionProjectDigest): void {
    this.db
      .query(
        `INSERT INTO companion_project_digests (project_key, env_id, title, path, overview, stage, status, todos_json, model, generated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(project_key) DO UPDATE SET
           overview = excluded.overview, stage = excluded.stage, status = excluded.status,
           todos_json = excluded.todos_json, model = excluded.model, generated_at = excluded.generated_at`
      )
      .run(
        d.projectKey,
        d.envId,
        d.title,
        d.path,
        d.overview,
        d.stage ?? null,
        d.status ?? null,
        JSON.stringify(d.todos || []),
        d.model,
        d.generatedAt || Date.now()
      );
  }

  listCompanionProjectDigests(): Record<string, CompanionProjectDigest> {
    const rows = this.db
      .query("SELECT project_key, env_id, title, path, overview, stage, status, todos_json, model, generated_at FROM companion_project_digests")
      .all() as any[];
    const out: Record<string, CompanionProjectDigest> = {};
    for (const r of rows) {
      const todos = safeParse(r.todos_json);
      out[r.project_key] = {
        projectKey: r.project_key,
        envId: r.env_id,
        title: r.title,
        path: r.path,
        overview: r.overview,
        stage: r.stage ?? null,
        status: r.status ?? null,
        todos: Array.isArray(todos) ? todos.map(String) : [],
        model: r.model,
        generatedAt: r.generated_at,
      };
    }
    return out;
  }

  // --- Briefings ---
  saveBriefing(briefing: CompanionBriefing): void {
    this.db
      .query(
        `INSERT INTO companion_briefings (summary, groups_json, model, generated_at)
         VALUES (?, ?, ?, ?)`
      )
      .run(briefing.summary, JSON.stringify(briefing.groups || []), briefing.model, briefing.generatedAt);
    this.db.exec(
      "DELETE FROM companion_briefings WHERE id NOT IN (SELECT id FROM companion_briefings ORDER BY generated_at DESC LIMIT 30)"
    );
  }

  getLatestBriefing(): CompanionBriefing | null {
    const row = this.db
      .query("SELECT summary, groups_json, model, generated_at FROM companion_briefings ORDER BY generated_at DESC LIMIT 1")
      .get() as any;
    if (!row) return null;
    try {
      return {
        summary: row.summary,
        groups: JSON.parse(row.groups_json || "[]"),
        model: row.model,
        generatedAt: row.generated_at,
      };
    } catch {
      return null;
    }
  }

  // --- Standalone Subscriptions ---
  upsertSubscription(row: CompanionSubscriptionRow): void {
    this.db
      .query(
        `INSERT INTO companion_subscriptions (machine, provider, account_key, plan_name, windows_json, balance_json, error, reported_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(machine, provider, account_key) DO UPDATE SET
           plan_name = excluded.plan_name,
           windows_json = excluded.windows_json,
           balance_json = excluded.balance_json,
           error = excluded.error,
           reported_at = excluded.reported_at`
      )
      .run(
        row.machine,
        row.provider,
        row.accountKey,
        row.planName ?? null,
        row.windows != null ? JSON.stringify(row.windows) : null,
        row.balance != null ? JSON.stringify(row.balance) : null,
        row.error ?? null,
        row.reportedAt || Date.now()
      );
  }

  listStandaloneSubscriptions(): CompanionSubscriptionRow[] {
    const rows = this.db
      .query("SELECT machine, provider, account_key, plan_name, windows_json, balance_json, error, reported_at FROM companion_subscriptions ORDER BY reported_at DESC")
      .all() as any[];
    return rows.map((r) => ({
      machine: r.machine,
      provider: r.provider,
      accountKey: r.account_key,
      planName: r.plan_name ?? null,
      windows: r.windows_json ? safeParse(r.windows_json) : null,
      balance: r.balance_json ? safeParse(r.balance_json) : null,
      error: r.error ?? null,
      reportedAt: r.reported_at,
    }));
  }

  // --- Events ---
  addEvent(ev: { kind: string; envId: string; threadId?: string | null; title: string; detail?: string | null }): void {
    this.db
      .query(
        `INSERT INTO companion_events (kind, env_id, thread_id, title, detail, created_at)
         VALUES (?, ?, ?, ?, ?, ?)`
      )
      .run(ev.kind, ev.envId, ev.threadId ?? null, ev.title, ev.detail ?? null, Date.now());
    this.db.exec(
      "DELETE FROM companion_events WHERE id NOT IN (SELECT id FROM companion_events ORDER BY id DESC LIMIT 200)"
    );
  }

  listRecentEvents(limit = 30): CompanionEventRow[] {
    const rows = this.db
      .query(
        "SELECT id, kind, env_id, thread_id, title, detail, created_at FROM companion_events ORDER BY id DESC LIMIT ?"
      )
      .all(limit) as any[];
    return rows.map((r) => ({
      id: r.id,
      kind: r.kind,
      envId: r.env_id,
      threadId: r.thread_id ?? null,
      title: r.title,
      detail: r.detail ?? null,
      createdAt: r.created_at,
    }));
  }

  // --- HAPI ~100B Historical Usage Backfill Storage ---
  replaceHapiUsageHistory(
    models: HapiHistoryModelRow[],
    daily: HapiHistoryDailyRow[],
    cutoffTs: number
  ): void {
    const insModel = this.db.query(`
      INSERT INTO hapi_usage_history_models
        (host, model, request_count, input_tokens, output_tokens, cache_create_tokens, cache_read_tokens, owner, platform, session_count, cutoff_ts)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `);
    const insDaily = this.db.query(`
      INSERT INTO hapi_usage_history_daily
        (day, model, request_count, input_tokens, output_tokens, cache_create_tokens, cache_read_tokens)
      VALUES (?, ?, ?, ?, ?, ?, ?)
    `);
    const tx = this.db.transaction(() => {
      this.db.exec("DELETE FROM hapi_usage_history_models; DELETE FROM hapi_usage_history_daily;");
      for (const m of models) {
        insModel.run(
          m.host,
          m.model,
          m.requestCount,
          m.inputTokens,
          m.outputTokens,
          m.cacheCreateTokens,
          m.cacheReadTokens,
          m.owner,
          m.platform,
          m.sessionCount,
          cutoffTs
        );
      }
      for (const d of daily) {
        insDaily.run(
          d.day,
          d.model,
          d.requestCount,
          d.inputTokens,
          d.outputTokens,
          d.cacheCreateTokens,
          d.cacheReadTokens
        );
      }
    });
    tx();
    this.setSetting("usage.hapiCutoffTs", String(cutoffTs));
    this.setSetting("usage.hapiImportedAt", String(Date.now()));
  }

  // --- Live Usage Ledger ---
  ingestUsage(rows: UsageIngestRow[]): { inserted: number; updated: number } {
    const stmt = this.db.query(`
      INSERT INTO usage_ledger
        (source, host, account, native_session_id, turn_key, model, ts, input_tokens, output_tokens, cache_create_tokens, cache_read_tokens, cost_usd)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(host, native_session_id, turn_key) DO UPDATE SET
        model = CASE WHEN excluded.input_tokens + excluded.output_tokens > usage_ledger.input_tokens + usage_ledger.output_tokens THEN excluded.model ELSE usage_ledger.model END,
        input_tokens = MAX(usage_ledger.input_tokens, excluded.input_tokens),
        output_tokens = MAX(usage_ledger.output_tokens, excluded.output_tokens),
        cache_create_tokens = MAX(usage_ledger.cache_create_tokens, excluded.cache_create_tokens),
        cache_read_tokens = MAX(usage_ledger.cache_read_tokens, excluded.cache_read_tokens),
        cost_usd = MAX(usage_ledger.cost_usd, excluded.cost_usd)
    `);
    const wmStmt = this.db.query(`
      INSERT INTO usage_watermarks (host, cutoff_ts, last_ingest_at)
      VALUES (?, ?, ?)
      ON CONFLICT(host) DO UPDATE SET cutoff_ts = MAX(usage_watermarks.cutoff_ts, excluded.cutoff_ts), last_ingest_at = excluded.last_ingest_at
    `);
    let count = 0;
    const maxTsByHost = new Map<string, number>();
    const tx = this.db.transaction((items: UsageIngestRow[]) => {
      for (const r of items) {
        const src = String(r.source || "unknown");
        const isOmp = src === "omp-jsonl" || src === "t3-cache:pi" || src.includes("omp");
        const rawTurnKey = String(r.turnKey || "");
        const model = String(r.model || "unknown");
        const ts = Number(r.ts || 0);
        // Canonicalize OMP/Pi rows across t3-cache:pi, omp-jsonl, and forked OMP sessions
        // so even older satellite collectors cannot double-count identical turns.
        const canonicalSessionId = isOmp ? "omp-canonical" : String(r.nativeSessionId || "");
        const canonicalTurnKey = isOmp
          ? rawTurnKey.includes(`|${ts}|`)
            ? rawTurnKey
            : `${rawTurnKey}|${ts}|${model}`
          : rawTurnKey;
        stmt.run(
          src,
          r.host,
          r.account || "default",
          canonicalSessionId,
          canonicalTurnKey,
          model,
          ts,
          r.inputTokens || 0,
          r.outputTokens || 0,
          r.cacheCreateTokens || 0,
          r.cacheReadTokens || 0,
          r.costUsd || 0
        );
        const prev = maxTsByHost.get(r.host) || 0;
        if (ts > prev) maxTsByHost.set(r.host, ts);
        count++;
      }
      const now = Date.now();
      for (const [host, ts] of maxTsByHost.entries()) {
        wmStmt.run(host, ts, now);
      }
    });
    tx(rows);
    return { inserted: count, updated: 0 };
  }

  getUsageSummary(range: "7d" | "30d" | "all" = "all", hostFilter?: string) {
    const hapiCutoffTs = Number(this.getSetting("usage.hapiCutoffTs") || "0");
    const hapiImportedAt = Number(this.getSetting("usage.hapiImportedAt") || "0");
    const days = range === "7d" ? 7 : range === "30d" ? 30 : 0;
    const since = days > 0 ? Date.now() - days * 86400_000 : 0;
    const sinceDay = days > 0 ? new Date(since + 8 * 3600_000).toISOString().slice(0, 10) : "2000-01-01";
    const liveSince = Math.max(since, hapiCutoffTs);
    const hostParam = hostFilter && hostFilter !== "ALL" ? hostFilter : null;

    // 1. Live T3/OMP ledger (strictly >= max(since, hapiCutoffTs) to prevent any overlap with HAPI backfill)
    const liveModelRows = (
      hostParam
        ? this.db
            .query(
              `SELECT model, COUNT(*) AS turns, SUM(input_tokens) AS inputTokens, SUM(output_tokens) AS outputTokens,
                      SUM(cache_create_tokens) AS cacheCreateTokens, SUM(cache_read_tokens) AS cacheReadTokens, SUM(cost_usd) AS costUsd
               FROM usage_ledger WHERE ts >= ? AND host = ? GROUP BY model`
            )
            .all(liveSince, hostParam)
        : this.db
            .query(
              `SELECT model, COUNT(*) AS turns, SUM(input_tokens) AS inputTokens, SUM(output_tokens) AS outputTokens,
                      SUM(cache_create_tokens) AS cacheCreateTokens, SUM(cache_read_tokens) AS cacheReadTokens, SUM(cost_usd) AS costUsd
               FROM usage_ledger WHERE ts >= ? GROUP BY model`
            )
            .all(liveSince)
    ) as any[];

    const liveHostRows = this.db
      .query(
        `SELECT host, COUNT(*) AS turns, SUM(input_tokens) AS inputTokens, SUM(output_tokens) AS outputTokens,
                SUM(cache_create_tokens) AS cacheCreateTokens, SUM(cache_read_tokens) AS cacheReadTokens, SUM(cost_usd) AS costUsd
         FROM usage_ledger WHERE ts >= ? GROUP BY host`
      )
      .all(liveSince) as any[];

    const liveDailyRows = (
      hostParam
        ? this.db
            .query(
              `SELECT strftime('%Y-%m-%d', ts / 1000, 'unixepoch', '+8 hours') AS day,
                      COUNT(*) AS turns, SUM(input_tokens) AS inputTokens, SUM(output_tokens) AS outputTokens,
                      SUM(cache_create_tokens) AS cacheCreateTokens, SUM(cache_read_tokens) AS cacheReadTokens, SUM(cost_usd) AS costUsd
               FROM usage_ledger WHERE ts >= ? AND host = ? GROUP BY day`
            )
            .all(liveSince, hostParam)
        : this.db
            .query(
              `SELECT strftime('%Y-%m-%d', ts / 1000, 'unixepoch', '+8 hours') AS day,
                      COUNT(*) AS turns, SUM(input_tokens) AS inputTokens, SUM(output_tokens) AS outputTokens,
                      SUM(cache_create_tokens) AS cacheCreateTokens, SUM(cache_read_tokens) AS cacheReadTokens, SUM(cost_usd) AS costUsd
               FROM usage_ledger WHERE ts >= ? GROUP BY day`
            )
            .all(liveSince)
    ) as any[];

    // 2. HAPI historical backfill
    const modelMap = new Map<string, any>();
    const addModel = (r: any) => {
      const m = String(r.model || "unknown");
      const cur = modelMap.get(m) || {
        model: m,
        turns: 0,
        inputTokens: 0,
        outputTokens: 0,
        cacheCreateTokens: 0,
        cacheReadTokens: 0,
        costUsd: 0,
      };
      cur.turns += Number(r.turns ?? r.requestCount ?? 0);
      cur.inputTokens += Number(r.inputTokens || 0);
      cur.outputTokens += Number(r.outputTokens || 0);
      cur.cacheCreateTokens += Number(r.cacheCreateTokens || 0);
      cur.cacheReadTokens += Number(r.cacheReadTokens || 0);
      cur.costUsd += Number(r.costUsd || 0);
      modelMap.set(m, cur);
    };

    const hostMap = new Map<string, any>();
    const addHost = (r: any) => {
      const h = String(r.host || "unknown");
      const cur = hostMap.get(h) || {
        host: h,
        turns: 0,
        inputTokens: 0,
        outputTokens: 0,
        cacheCreateTokens: 0,
        cacheReadTokens: 0,
        costUsd: 0,
        owner: r.owner ?? null,
        platform: r.platform ?? null,
        sessionCount: Number(r.sessionCount || 0),
      };
      cur.turns += Number(r.turns ?? r.requestCount ?? 0);
      cur.inputTokens += Number(r.inputTokens || 0);
      cur.outputTokens += Number(r.outputTokens || 0);
      cur.cacheCreateTokens += Number(r.cacheCreateTokens || 0);
      cur.cacheReadTokens += Number(r.cacheReadTokens || 0);
      cur.costUsd += Number(r.costUsd || 0);
      cur.owner = cur.owner || r.owner || null;
      cur.platform = cur.platform || r.platform || null;
      cur.sessionCount = Math.max(cur.sessionCount, Number(r.sessionCount || 0));
      hostMap.set(h, cur);
    };

    const dayMap = new Map<string, any>();
    const addDay = (r: any) => {
      const d = String(r.day || "");
      if (!d) return;
      const cur = dayMap.get(d) || {
        day: d,
        turns: 0,
        inputTokens: 0,
        outputTokens: 0,
        cacheCreateTokens: 0,
        cacheReadTokens: 0,
        costUsd: 0,
      };
      cur.turns += Number(r.turns ?? r.requestCount ?? 0);
      cur.inputTokens += Number(r.inputTokens || 0);
      cur.outputTokens += Number(r.outputTokens || 0);
      cur.cacheCreateTokens += Number(r.cacheCreateTokens || 0);
      cur.cacheReadTokens += Number(r.cacheReadTokens || 0);
      cur.costUsd += Number(r.costUsd || 0);
      dayMap.set(d, cur);
    };

    // Merge HAPI history when range covers before hapiCutoffTs
    if (hapiCutoffTs > 0 && since < hapiCutoffTs) {
      if (range === "all") {
        const hapiModels = (
          hostParam
            ? this.db
                .query(
                  `SELECT model, SUM(request_count) AS requestCount, SUM(input_tokens) AS inputTokens,
                          SUM(output_tokens) AS outputTokens, SUM(cache_create_tokens) AS cacheCreateTokens,
                          SUM(cache_read_tokens) AS cacheReadTokens
                   FROM hapi_usage_history_models WHERE host = ? GROUP BY model`
                )
                .all(hostParam)
            : this.db
                .query(
                  `SELECT model, SUM(request_count) AS requestCount, SUM(input_tokens) AS inputTokens,
                          SUM(output_tokens) AS outputTokens, SUM(cache_create_tokens) AS cacheCreateTokens,
                          SUM(cache_read_tokens) AS cacheReadTokens
                   FROM hapi_usage_history_models GROUP BY model`
                )
                .all()
        ) as any[];
        for (const r of hapiModels) addModel(r);
      } else {
        // For 7d / 30d window, aggregate HAPI historical daily table filtered by sinceDay
        const hapiWindowModels = this.db
          .query(
            `SELECT model, SUM(request_count) AS requestCount, SUM(input_tokens) AS inputTokens,
                    SUM(output_tokens) AS outputTokens, SUM(cache_create_tokens) AS cacheCreateTokens,
                    SUM(cache_read_tokens) AS cacheReadTokens
             FROM hapi_usage_history_daily WHERE day >= ? GROUP BY model`
          )
          .all(sinceDay) as any[];
        if (!hostParam) {
          for (const r of hapiWindowModels) addModel(r);
        }
      }

      if (range === "all") {
        const hapiHosts = this.db
          .query(
            `SELECT host, MAX(owner) AS owner, MAX(platform) AS platform, MAX(session_count) AS sessionCount,
                    SUM(request_count) AS requestCount, SUM(input_tokens) AS inputTokens,
                    SUM(output_tokens) AS outputTokens, SUM(cache_create_tokens) AS cacheCreateTokens,
                    SUM(cache_read_tokens) AS cacheReadTokens
             FROM hapi_usage_history_models GROUP BY host`
          )
          .all() as any[];
        for (const r of hapiHosts) addHost(r);
      }

      if (!hostParam) {
        const hapiDaily = this.db
          .query(
            `SELECT day, SUM(request_count) AS requestCount, SUM(input_tokens) AS inputTokens,
                    SUM(output_tokens) AS outputTokens, SUM(cache_create_tokens) AS cacheCreateTokens,
                    SUM(cache_read_tokens) AS cacheReadTokens
             FROM hapi_usage_history_daily WHERE day >= ? GROUP BY day ORDER BY day ASC`
          )
          .all(sinceDay) as any[];
        for (const r of hapiDaily) addDay(r);
      }
    }

    for (const r of liveModelRows) addModel(r);
    for (const r of liveHostRows) addHost(r);
    for (const r of liveDailyRows) addDay(r);

    const byModel = Array.from(modelMap.values())
      .map((m) => ({
        ...m,
        totalTokens: m.inputTokens + m.outputTokens + m.cacheCreateTokens + m.cacheReadTokens,
      }))
      .sort((a, b) => b.totalTokens - a.totalTokens);

    const byHost = Array.from(hostMap.values())
      .map((h) => ({
        ...h,
        totalTokens: h.inputTokens + h.outputTokens + h.cacheCreateTokens + h.cacheReadTokens,
      }))
      .sort((a, b) => b.totalTokens - a.totalTokens);

    const daily = Array.from(dayMap.values())
      .map((d) => ({
        ...d,
        totalTokens: d.inputTokens + d.outputTokens + d.cacheCreateTokens + d.cacheReadTokens,
      }))
      .sort((a, b) => a.day.localeCompare(b.day));

    const totals = byModel.reduce(
      (acc, m) => {
        acc.turns += m.turns;
        acc.inputTokens += m.inputTokens;
        acc.outputTokens += m.outputTokens;
        acc.cacheCreateTokens += m.cacheCreateTokens;
        acc.cacheReadTokens += m.cacheReadTokens;
        acc.totalTokens += m.totalTokens;
        acc.costUsd += m.costUsd;
        return acc;
      },
      {
        turns: 0,
        inputTokens: 0,
        outputTokens: 0,
        cacheCreateTokens: 0,
        cacheReadTokens: 0,
        totalTokens: 0,
        costUsd: 0,
      }
    );

    const watermarks = this.db
      .query("SELECT host, cutoff_ts AS cutoffTs, last_ingest_at AS lastIngestAt FROM usage_watermarks ORDER BY last_ingest_at DESC")
      .all();

    // Dedicated OMP summary across synced hosts (all collected OMP sessions within selected range + agent.db model_perf)
    const ompWhere = hostParam
      ? `WHERE (source = 'omp-jsonl' OR source = 't3-cache:pi' OR source LIKE '%omp%') AND ts >= ? AND host = ?`
      : `WHERE (source = 'omp-jsonl' OR source = 't3-cache:pi' OR source LIKE '%omp%') AND ts >= ?`;
    const ompParams = hostParam ? [since, hostParam] : [since];
    const ompModelRows = this.db
      .query(
        `SELECT model, COUNT(*) AS turns, SUM(input_tokens) AS inputTokens, SUM(output_tokens) AS outputTokens,
                SUM(cache_create_tokens) AS cacheCreateTokens, SUM(cache_read_tokens) AS cacheReadTokens, SUM(cost_usd) AS costUsd
         FROM usage_ledger ${ompWhere} GROUP BY model`
      )
      .all(...ompParams) as any[];
    const ompHostRows = this.db
      .query(
        `SELECT host, COUNT(*) AS turns, SUM(input_tokens) AS inputTokens, SUM(output_tokens) AS outputTokens,
                SUM(cache_create_tokens) AS cacheCreateTokens, SUM(cache_read_tokens) AS cacheReadTokens, MAX(ts) AS lastTs
         FROM usage_ledger WHERE (source = 'omp-jsonl' OR source = 't3-cache:pi' OR source LIKE '%omp%') AND ts >= ? GROUP BY host`
      )
      .all(since) as any[];
    const ompByModel = ompModelRows
      .map((m) => ({
        model: String(m.model || "unknown"),
        turns: Number(m.turns || 0),
        inputTokens: Number(m.inputTokens || 0),
        outputTokens: Number(m.outputTokens || 0),
        cacheCreateTokens: Number(m.cacheCreateTokens || 0),
        cacheReadTokens: Number(m.cacheReadTokens || 0),
        totalTokens:
          Number(m.inputTokens || 0) +
          Number(m.outputTokens || 0) +
          Number(m.cacheCreateTokens || 0) +
          Number(m.cacheReadTokens || 0),
        costUsd: Number(m.costUsd || 0),
      }))
      .sort((a, b) => b.totalTokens - a.totalTokens);
    const ompByHost = ompHostRows
      .map((h) => ({
        host: String(h.host || "unknown"),
        turns: Number(h.turns || 0),
        totalTokens:
          Number(h.inputTokens || 0) +
          Number(h.outputTokens || 0) +
          Number(h.cacheCreateTokens || 0) +
          Number(h.cacheReadTokens || 0),
        lastTs: Number(h.lastTs || 0),
      }))
      .sort((a, b) => b.totalTokens - a.totalTokens);
    const ompTotals = ompByModel.reduce(
      (acc, m) => {
        acc.turns += m.turns;
        acc.inputTokens += m.inputTokens;
        acc.outputTokens += m.outputTokens;
        acc.cacheCreateTokens += m.cacheCreateTokens;
        acc.cacheReadTokens += m.cacheReadTokens;
        acc.totalTokens += m.totalTokens;
        acc.costUsd += m.costUsd;
        return acc;
      },
      { turns: 0, inputTokens: 0, outputTokens: 0, cacheCreateTokens: 0, cacheReadTokens: 0, totalTokens: 0, costUsd: 0 }
    );

    return {
      range,
      host: hostParam || "ALL",
      since,
      hapiCutoffTs,
      hapiImportedAt,
      totals,
      byModel: byModel.slice(0, 60),
      modelCount: byModel.length,
      byHost,
      daily: range === "all" ? daily.slice(-90) : daily,
      totalDays: daily.length,
      watermarks,
      ompSummary: {
        totals: ompTotals,
        byHost: ompByHost,
        byModel: ompByModel.slice(0, 25),
        modelPerf: this.listOmpModelPerf(hostParam || undefined),
      },
    };
  }

  upsertOmpModelPerf(rows: OmpModelPerfRow[]): number {
    const stmt = this.db.query(`
      INSERT INTO companion_omp_model_perf (host, model_key, samples, output_tokens, gen_ms, ttft_samples, ttft_ms, reported_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(host, model_key) DO UPDATE SET
        samples = excluded.samples,
        output_tokens = excluded.output_tokens,
        gen_ms = excluded.gen_ms,
        ttft_samples = excluded.ttft_samples,
        ttft_ms = excluded.ttft_ms,
        reported_at = excluded.reported_at
    `);
    const now = Date.now();
    const tx = this.db.transaction((items: OmpModelPerfRow[]) => {
      for (const r of items) {
        if (!r?.host || !r?.modelKey) continue;
        stmt.run(
          String(r.host).trim(),
          String(r.modelKey).trim(),
          Number(r.samples || 0),
          Number(r.outputTokens || 0),
          Number(r.genMs || 0),
          Number(r.ttftSamples || 0),
          Number(r.ttftMs || 0),
          Number(r.reportedAt || now)
        );
      }
    });
    tx(rows);
    return rows.length;
  }

  listOmpModelPerf(hostFilter?: string) {
    const rows = (
      hostFilter
        ? this.db
            .query(
              `SELECT model_key, SUM(samples) AS samples, SUM(output_tokens) AS outputTokens,
                      SUM(gen_ms) AS genMs, SUM(ttft_samples) AS ttftSamples, SUM(ttft_ms) AS ttftMs,
                      GROUP_CONCAT(DISTINCT host) AS hosts, MAX(reported_at) AS reportedAt
               FROM companion_omp_model_perf WHERE host = ? GROUP BY model_key ORDER BY samples DESC LIMIT 20`
            )
            .all(hostFilter)
        : this.db
            .query(
              `SELECT model_key, SUM(samples) AS samples, SUM(output_tokens) AS outputTokens,
                      SUM(gen_ms) AS genMs, SUM(ttft_samples) AS ttftSamples, SUM(ttft_ms) AS ttftMs,
                      GROUP_CONCAT(DISTINCT host) AS hosts, MAX(reported_at) AS reportedAt
               FROM companion_omp_model_perf GROUP BY model_key ORDER BY samples DESC LIMIT 20`
            )
            .all()
    ) as any[];
    return rows.map((r) => {
      const outTok = Number(r.outputTokens || 0);
      const genMs = Number(r.genMs || 0);
      const ttftSamples = Number(r.ttftSamples || 0);
      const ttftMs = Number(r.ttftMs || 0);
      return {
        modelKey: String(r.model_key),
        samples: Math.round(Number(r.samples || 0)),
        outputTokens: Math.round(outTok),
        tokensPerSec: genMs > 0 ? Math.round((outTok / (genMs / 1000)) * 10) / 10 : null,
        avgTtftMs: ttftSamples > 0 ? Math.round(ttftMs / ttftSamples) : null,
        hosts: String(r.hosts || "").split(",").filter(Boolean),
        reportedAt: Number(r.reportedAt || 0),
      };
    });
  }
}

function safeParse(raw: string): unknown {
  try {
    return JSON.parse(raw);
  } catch {
    return null;
  }
}
