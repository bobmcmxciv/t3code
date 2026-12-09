// @effect-diagnostics nodeBuiltinImport:off - cc-switch stores provider profiles in a local SQLite database read via node:sqlite.
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as NodeSqlite from "node:sqlite";

import type {
  CcSwitchProviderSummary,
  ServerListCcSwitchProvidersResult,
} from "@t3tools/contracts";

interface RawProviderRow {
  readonly id: unknown;
  readonly name: unknown;
  readonly category: unknown;
  readonly website_url: unknown;
  readonly is_current: unknown;
}

interface RawSettingsRow {
  readonly settings_config: unknown;
}

export function defaultCcSwitchDbPath(homeDirectory: string): string {
  return NodePath.join(homeDirectory, ".cc-switch", "cc-switch.db");
}

function normalizeOptionalString(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : null;
}

/**
 * Discovers Claude providers stored in `~/.cc-switch/cc-switch.db` in read-only mode.
 * Never returns API keys, tokens, or raw `settings_config` blobs so secrets never cross RPC.
 */
export function listCcSwitchProviders(dbPath: string): ServerListCcSwitchProvidersResult {
  if (!NodeFS.existsSync(dbPath)) {
    return { available: false, providers: [] };
  }

  let db: NodeSqlite.DatabaseSync | null = null;
  try {
    db = new NodeSqlite.DatabaseSync(dbPath, { readOnly: true });
    const rows = db
      .prepare(
        `SELECT id, name, category, website_url, is_current
         FROM providers
         WHERE app_type = 'claude'
         ORDER BY sort_index ASC, id ASC`,
      )
      .all() as unknown as ReadonlyArray<RawProviderRow>;

    const providers: Array<CcSwitchProviderSummary> = [];
    for (const row of rows) {
      const id = normalizeOptionalString(row.id);
      const name = normalizeOptionalString(row.name);
      if (id === null || name === null) continue;
      providers.push({
        id,
        name,
        category: normalizeOptionalString(row.category),
        websiteUrl: normalizeOptionalString(row.website_url),
        isCurrent: Boolean(row.is_current),
      });
    }

    return { available: true, providers };
  } catch {
    return { available: false, providers: [] };
  } finally {
    try {
      db?.close();
    } catch {
      // Ignore close errors on read-only handle.
    }
  }
}

/**
 * Resolves the `settings_config.env` map for a single Claude provider profile from
 * `~/.cc-switch/cc-switch.db` in read-only mode, without mutating `~/.claude/settings.json`.
 */
export function resolveCcSwitchProviderLaunchEnv(
  providerId: string,
  dbPath: string,
): Readonly<Record<string, string>> {
  const trimmedId = providerId.trim();
  if (trimmedId.length === 0 || !NodeFS.existsSync(dbPath)) {
    return {};
  }

  let db: NodeSqlite.DatabaseSync | null = null;
  try {
    db = new NodeSqlite.DatabaseSync(dbPath, { readOnly: true });
    const row = db
      .prepare(
        `SELECT settings_config
         FROM providers
         WHERE app_type = 'claude' AND id = ?
         LIMIT 1`,
      )
      .get(trimmedId) as RawSettingsRow | undefined;

    if (
      !row ||
      typeof row.settings_config !== "string" ||
      row.settings_config.trim().length === 0
    ) {
      return {};
    }

    const parsed: unknown = JSON.parse(row.settings_config);
    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
      return {};
    }

    const envRaw = (parsed as { readonly env?: unknown }).env;
    if (typeof envRaw !== "object" || envRaw === null || Array.isArray(envRaw)) {
      return {};
    }

    const result: Record<string, string> = {};
    for (const [key, value] of Object.entries(envRaw)) {
      const normalizedKey = key.trim();
      if (normalizedKey.length === 0) continue;
      if (typeof value === "string") {
        result[normalizedKey] = value;
      } else if (typeof value === "number" || typeof value === "boolean") {
        result[normalizedKey] = String(value);
      }
    }
    return result;
  } catch {
    return {};
  } finally {
    try {
      db?.close();
    } catch {
      // Ignore close errors on read-only handle.
    }
  }
}
