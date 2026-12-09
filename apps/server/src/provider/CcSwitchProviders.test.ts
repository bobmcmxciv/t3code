// @effect-diagnostics nodeBuiltinImport:off
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeSqlite from "node:sqlite";

import * as NodeServices from "@effect/platform-node/NodeServices";
import { describe, expect, it } from "@effect/vitest";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";
import { afterEach } from "vite-plus/test";

import {
  defaultCcSwitchDbPath,
  listCcSwitchProviders,
  resolveCcSwitchProviderLaunchEnv,
} from "./CcSwitchProviders.ts";
import { mergeClaudeProcessEnvironment } from "./Drivers/ClaudeHome.ts";

const tempDirs: Array<string> = [];

function makeTempHomeWithCcSwitchDb(): { readonly homeDir: string; readonly dbPath: string } {
  const homeDir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t3-cc-switch-test-"));
  tempDirs.push(homeDir);
  const ccSwitchDir = NodePath.join(homeDir, ".cc-switch");
  NodeFS.mkdirSync(ccSwitchDir, { recursive: true });
  const dbPath = defaultCcSwitchDbPath(homeDir);

  const db = new NodeSqlite.DatabaseSync(dbPath);
  db.exec(`
    CREATE TABLE providers (
      id TEXT NOT NULL,
      app_type TEXT NOT NULL,
      name TEXT NOT NULL,
      settings_config TEXT NOT NULL,
      website_url TEXT,
      category TEXT,
      sort_index INTEGER,
      is_current INTEGER NOT NULL DEFAULT 0,
      PRIMARY KEY (id, app_type)
    );
  `);
  const insert = db.prepare(`
    INSERT INTO providers (id, app_type, name, settings_config, website_url, category, sort_index, is_current)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?)
  `);
  insert.run(
    "provider-b",
    "claude",
    "DeepSeek Proxy",
    JSON.stringify({
      env: {
        ANTHROPIC_BASE_URL: "https://api.deepseek.example/anthropic",
        ANTHROPIC_AUTH_TOKEN: "sk-secret-deepseek-token",
        ANTHROPIC_MODEL: "deepseek-chat",
      },
    }),
    "https://deepseek.example",
    "proxy",
    2,
    0,
  );
  insert.run(
    "provider-a",
    "claude",
    "Anthropic Direct",
    JSON.stringify({
      env: {
        ANTHROPIC_BASE_URL: "https://api.anthropic.com",
        ANTHROPIC_API_KEY: "sk-ant-secret-key",
      },
    }),
    "https://anthropic.com",
    "official",
    1,
    1,
  );
  insert.run(
    "codex-only",
    "codex",
    "Codex Profile",
    JSON.stringify({ env: { OPENAI_API_KEY: "sk-codex" } }),
    null,
    "official",
    0,
    1,
  );
  db.close();
  return { homeDir, dbPath };
}

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    NodeFS.rmSync(dir, { recursive: true, force: true });
  }
});

describe("CcSwitchProviders", () => {
  it("returns unavailable cleanly when cc-switch.db does not exist", () => {
    const missing = NodePath.join(NodeOS.tmpdir(), "nonexistent-cc-switch-dir", "cc-switch.db");
    expect(listCcSwitchProviders(missing)).toEqual({ available: false, providers: [] });
    expect(resolveCcSwitchProviderLaunchEnv("provider-a", missing)).toEqual({});
  });

  it("lists only claude providers ordered by sort_index without leaking secrets", () => {
    const { dbPath } = makeTempHomeWithCcSwitchDb();
    const listed = listCcSwitchProviders(dbPath);
    expect(listed).toEqual({
      available: true,
      providers: [
        {
          id: "provider-a",
          name: "Anthropic Direct",
          category: "official",
          websiteUrl: "https://anthropic.com",
          isCurrent: true,
        },
        {
          id: "provider-b",
          name: "DeepSeek Proxy",
          category: "proxy",
          websiteUrl: "https://deepseek.example",
          isCurrent: false,
        },
      ],
    });
    expect(JSON.stringify(listed)).not.toContain("sk-secret-deepseek-token");
    expect(JSON.stringify(listed)).not.toContain("sk-ant-secret-key");
  });

  it.effect("resolves launch env per provider without touching ~/.claude/settings.json", () =>
    Effect.gen(function* () {
      const { homeDir, dbPath } = makeTempHomeWithCcSwitchDb();
      const env = resolveCcSwitchProviderLaunchEnv("provider-b", dbPath);
      expect(env).toEqual({
        ANTHROPIC_BASE_URL: "https://api.deepseek.example/anthropic",
        ANTHROPIC_AUTH_TOKEN: "sk-secret-deepseek-token",
        ANTHROPIC_MODEL: "deepseek-chat",
      });

      // Verify ClaudeHome.mergeClaudeProcessEnvironment injects cc-switch env per instance
      // while keeping explicit T3 instance overrides highest precedence and never writing ~/.claude/settings.json.
      const merged = yield* mergeClaudeProcessEnvironment(
        {
          homePath: "",
          enabled: true,
          ccSwitchProviderId: "provider-b",
        },
        [{ name: "ANTHROPIC_MODEL", value: "claude-sonnet-4-6", sensitive: false }],
        {
          PATH: process.env.PATH,
        },
      ).pipe(
        Effect.provideService(HostProcess.HomeDirectory, homeDir),
        Effect.provide(NodeServices.layer),
      );

      expect(merged.ANTHROPIC_BASE_URL).toBe("https://api.deepseek.example/anthropic");
      expect(merged.ANTHROPIC_AUTH_TOKEN).toBe("sk-secret-deepseek-token");
      // Explicit instance override takes precedence over cc-switch profile
      expect(merged.ANTHROPIC_MODEL).toBe("claude-sonnet-4-6");
      // ~/.claude/settings.json must remain untouched / absent
      expect(NodeFS.existsSync(NodePath.join(homeDir, ".claude", "settings.json"))).toBe(false);
    }),
  );
});
