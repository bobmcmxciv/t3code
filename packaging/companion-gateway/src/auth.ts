import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { Database } from "bun:sqlite";
import type { CompanionStore } from "./store";

export interface GatewayUser {
  id: number;
  username: string;
  role: "admin" | "user";
  defaultNamespace: string;
  disabledAt: number | null;
  source?: "hapi" | "companion";
}

export interface SessionClaims {
  uid: number;
  username: string;
  role: "admin" | "user";
  exp: number;
}

const SCRYPT_MAXMEM = 64 * 1024 * 1024;
export const SESSION_COOKIE_NAME = "t3_gw_session";
export const ENV_COOKIE_NAME = "t3_gw_env";

export function hashScryptPassword(value: string): string {
  const salt = crypto.randomBytes(16);
  const N = 16384;
  const r = 8;
  const p = 1;
  const derived = crypto.scryptSync(value, salt, 64, { N, r, p, maxmem: SCRYPT_MAXMEM });
  return `scrypt$${N}$${r}$${p}$${salt.toString("base64")}$${derived.toString("base64")}`;
}

export function verifyScryptPassword(value: string, encoded: string | null): boolean {
  if (!encoded) return false;
  const [kind, n, r, p, saltText, hashText] = encoded.split("$");
  if (kind !== "scrypt" || !n || !r || !p || !saltText || !hashText) return false;
  try {
    const expected = Buffer.from(hashText, "base64");
    const actual = crypto.scryptSync(value, Buffer.from(saltText, "base64"), expected.length, {
      N: Number(n),
      r: Number(r),
      p: Number(p),
      maxmem: SCRYPT_MAXMEM,
    });
    return expected.length === actual.length && crypto.timingSafeEqual(expected, actual);
  } catch {
    return false;
  }
}

export function sha256Hex(input: string): string {
  return crypto.createHash("sha256").update(input).digest("hex");
}

function b64url(input: Buffer | string): string {
  return Buffer.from(input).toString("base64url");
}

export function signSessionToken(user: GatewayUser, secret: string, ttlSeconds = 7 * 86400): string {
  const header = b64url(JSON.stringify({ alg: "HS256", typ: "JWT" }));
  const payload = b64url(
    JSON.stringify({
      uid: user.id,
      username: user.username,
      role: user.role,
      exp: Math.floor(Date.now() / 1000) + ttlSeconds,
    } satisfies SessionClaims)
  );
  const sig = crypto.createHmac("sha256", secret).update(`${header}.${payload}`).digest("base64url");
  return `${header}.${payload}.${sig}`;
}

export function verifySessionToken(token: string | undefined | null, secret: string): SessionClaims | null {
  if (!token) return null;
  const parts = token.split(".");
  if (parts.length !== 3) return null;
  const [header, payload, sig] = parts;
  const expectedSig = crypto
    .createHmac("sha256", secret)
    .update(`${header}.${payload}`)
    .digest("base64url");
  const a = Buffer.from(sig);
  const b = Buffer.from(expectedSig);
  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) return null;
  try {
    const claims = JSON.parse(Buffer.from(payload, "base64url").toString("utf8")) as SessionClaims;
    if (!claims || typeof claims.exp !== "number" || claims.exp < Math.floor(Date.now() / 1000)) {
      return null;
    }
    if (!claims.username || (claims.role !== "admin" && claims.role !== "user")) return null;
    return claims;
  } catch {
    return null;
  }
}

export function parseCookies(cookieHeader: string | null): Record<string, string> {
  const out: Record<string, string> = {};
  if (!cookieHeader) return out;
  for (const part of cookieHeader.split(";")) {
    const idx = part.indexOf("=");
    if (idx <= 0) continue;
    const k = part.slice(0, idx).trim();
    const v = part.slice(idx + 1).trim();
    try {
      out[k] = decodeURIComponent(v);
    } catch {
      out[k] = v;
    }
  }
  return out;
}

export class GatewayAuthStore {
  private readonly dbPath: string;
  private readonly companionStore?: CompanionStore;

  constructor(hapiDataDir: string, companionStore?: CompanionStore) {
    this.dbPath = path.join(hapiDataDir, "multi-user-gateway.sqlite");
    this.companionStore = companionStore;
  }

  private openRo(): Database | null {
    if (!fs.existsSync(this.dbPath)) return null;
    return new Database(this.dbPath, { readonly: true });
  }

  private findHapiAccountByUsername(username: string): GatewayUser | null {
    const db = this.openRo();
    if (!db) return null;
    try {
      const row = db
        .query(
          "SELECT id, username, role, default_namespace, disabled_at FROM gateway_accounts WHERE lower(username) = lower(?)"
        )
        .get(username.trim()) as any;
      if (!row || row.disabled_at !== null) return null;
      return {
        id: row.id,
        username: row.username,
        role: row.role === "admin" ? "admin" : "user",
        defaultNamespace: row.default_namespace,
        disabledAt: row.disabled_at,
        source: "hapi",
      };
    } finally {
      db.close();
    }
  }

  authenticatePassword(username: string, password: string): GatewayUser | null {
    // 1. Check standalone companion account first (allows password reset or standalone accounts without touching HAPI DB)
    const standalone = this.companionStore?.getStandaloneAccount(username);
    if (standalone && standalone.disabledAt === null) {
      if (verifyScryptPassword(password, standalone.passwordHash)) {
        return {
          id: standalone.id,
          username: standalone.username,
          role: standalone.role,
          defaultNamespace: standalone.username,
          disabledAt: null,
          source: "companion",
        };
      }
    }

    // 2. Fall back to read-only HAPI multi-user-gateway.sqlite
    const db = this.openRo();
    if (!db) return null;
    try {
      const row = db
        .query(
          "SELECT id, username, password_hash, role, default_namespace, disabled_at FROM gateway_accounts WHERE lower(username) = lower(?)"
        )
        .get(username.trim()) as any;
      if (!row || row.disabled_at !== null) return null;
      if (!verifyScryptPassword(password, row.password_hash)) return null;
      return {
        id: row.id,
        username: row.username,
        role: row.role === "admin" ? "admin" : "user",
        defaultNamespace: row.default_namespace,
        disabledAt: row.disabled_at,
        source: "hapi",
      };
    } finally {
      db.close();
    }
  }

  authenticateApiToken(rawToken: string): GatewayUser | null {
    const baseToken = rawToken.trim().split(":")[0] || "";
    if (!baseToken) return null;
    const hash = sha256Hex(baseToken);

    // 1. Standalone companion token (t3c_...)
    const standaloneTok = this.companionStore?.findStandaloneApiTokenUser(hash);
    if (standaloneTok) {
      const sa = this.companionStore?.getStandaloneAccount(standaloneTok.username);
      if (sa && sa.disabledAt === null) {
        return {
          id: sa.id,
          username: sa.username,
          role: sa.role,
          defaultNamespace: sa.username,
          disabledAt: null,
          source: "companion",
        };
      }
      const ha = this.findHapiAccountByUsername(standaloneTok.username);
      if (ha) return ha;
    }

    // 2. Read-only HAPI API token (hapi_mu_...)
    const db = this.openRo();
    if (!db) return null;
    try {
      const row = db
        .query(
          `SELECT a.id, a.username, a.role, a.default_namespace, a.disabled_at
           FROM gateway_api_tokens t
           JOIN gateway_accounts a ON a.id = t.account_id
           WHERE t.token_hash = ? AND t.revoked_at IS NULL AND a.disabled_at IS NULL`
        )
        .get(hash) as any;
      if (!row) return null;
      return {
        id: row.id,
        username: row.username,
        role: row.role === "admin" ? "admin" : "user",
        defaultNamespace: row.default_namespace,
        disabledAt: row.disabled_at,
        source: "hapi",
      };
    } finally {
      db.close();
    }
  }

  getHapiAccountMemory(username: string): string | null {
    const db = this.openRo();
    if (!db) return null;
    try {
      const row = db
        .query("SELECT memory FROM gateway_accounts WHERE lower(username) = lower(?)")
        .get(username.trim()) as any;
      return row?.memory ? String(row.memory) : null;
    } finally {
      db.close();
    }
  }

  listAccounts(): Array<GatewayUser & { grantCount: number; tokenCount: number }> {
    const byUser = new Map<string, GatewayUser & { grantCount: number; tokenCount: number }>();

    const db = this.openRo();
    if (db) {
      try {
        const rows = db
          .query(
            `SELECT a.id, a.username, a.role, a.default_namespace, a.disabled_at,
                    (SELECT count(*) FROM gateway_grants g WHERE g.grantee_account_id = a.id) AS grant_count,
                    (SELECT count(*) FROM gateway_api_tokens t WHERE t.account_id = a.id AND t.revoked_at IS NULL) AS token_count
             FROM gateway_accounts a ORDER BY a.id ASC`
          )
          .all() as any[];
        for (const r of rows) {
          byUser.set(String(r.username).toLowerCase(), {
            id: r.id,
            username: r.username,
            role: r.role === "admin" ? "admin" : "user",
            defaultNamespace: r.default_namespace,
            disabledAt: r.disabled_at,
            source: "hapi",
            grantCount: r.grant_count ?? 0,
            tokenCount: r.token_count ?? 0,
          });
        }
      } finally {
        db.close();
      }
    }

    for (const sa of this.companionStore?.listStandaloneAccounts() || []) {
      const key = sa.username.toLowerCase();
      const prev = byUser.get(key);
      if (prev) {
        prev.tokenCount += sa.tokenCount;
      } else {
        byUser.set(key, {
          id: sa.id,
          username: sa.username,
          role: sa.role,
          defaultNamespace: sa.username,
          disabledAt: sa.disabledAt,
          source: "companion",
          grantCount: 0,
          tokenCount: sa.tokenCount,
        });
      }
    }

    return Array.from(byUser.values()).sort((a, b) => a.id - b.id);
  }
}
