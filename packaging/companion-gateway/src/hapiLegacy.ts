import fs from "node:fs";
import path from "node:path";
import { Database } from "bun:sqlite";

export interface WorkLine {
  id: string;
  parentId: string | null;
  name: string;
  goal: string | null;
  sort: number;
  updatedAt: number;
}

export interface WorkFolder {
  projectKey: string;
  mode: string;
  lineId: string | null;
  project: string | null;
  updatedAt: number;
}

export interface ProjectDigest {
  projectKey: string;
  machineId: string;
  path: string;
  status: string | null;
  overview: string | null;
  stage: string | null;
  stageReason: string | null;
  generatedAt: number | null;
}

export interface SubscriptionSnapshot {
  machine: string;
  provider: string;
  accountKey: string;
  planName: string | null;
  windows: unknown;
  balance: unknown;
  error: string | null;
  reportedAt: number;
}

export class HapiLegacyReader {
  constructor(private readonly hapiDataDir: string) {}

  private openRo(filename: string): Database | null {
    const p = path.join(this.hapiDataDir, filename);
    if (!fs.existsSync(p)) return null;
    try {
      return new Database(p, { readonly: true });
    } catch {
      return null;
    }
  }

  readWorkOverview(accountId = 1): {
    lines: WorkLine[];
    folders: WorkFolder[];
    dismissedCount: number;
    briefing: unknown;
  } {
    const db = this.openRo("work-overview.sqlite");
    if (!db) return { lines: [], folders: [], dismissedCount: 0, briefing: null };
    try {
      const lines = (
        db
          .query(
            "SELECT id, parent_id, name, goal, sort, updated_at FROM work_lines WHERE account_id = ? ORDER BY sort ASC, id ASC"
          )
          .all(accountId) as any[]
      ).map((r) => ({
        id: r.id,
        parentId: r.parent_id ?? null,
        name: r.name,
        goal: r.goal ?? null,
        sort: r.sort ?? 0,
        updatedAt: r.updated_at ?? 0,
      }));

      const folders = (
        db
          .query(
            "SELECT project_key, mode, line_id, project, updated_at FROM work_folders WHERE account_id = ?"
          )
          .all(accountId) as any[]
      ).map((r) => ({
        projectKey: r.project_key,
        mode: r.mode,
        lineId: r.line_id ?? null,
        project: r.project ?? null,
        updatedAt: r.updated_at ?? 0,
      }));

      const dismissed = db
        .query("SELECT COUNT(*) AS n FROM work_dismissed WHERE account_id = ?")
        .get(accountId) as any;

      const briefRow = db
        .query("SELECT json, generated_at FROM work_briefing WHERE account_id = ?")
        .get(accountId) as any;

      let briefing: unknown = null;
      if (briefRow?.json) {
        try {
          briefing = { data: JSON.parse(briefRow.json), generatedAt: briefRow.generated_at };
        } catch {
          briefing = null;
        }
      }

      return { lines, folders, dismissedCount: dismissed?.n ?? 0, briefing };
    } finally {
      db.close();
    }
  }

  readDigestsSummary(): {
    sessionDigestCount: number;
    projectDigests: ProjectDigest[];
    recentSessionDigests: Array<{
      sessionId: string;
      title: string | null;
      status: string | null;
      completed: boolean;
      generatedAt: number | null;
    }>;
  } {
    const db = this.openRo("session-digests.sqlite");
    if (!db) return { sessionDigestCount: 0, projectDigests: [], recentSessionDigests: [] };
    try {
      const cnt = db.query("SELECT COUNT(*) AS n FROM session_digests").get() as any;
      const projRows = db
        .query(
          `SELECT project_key, machine_id, path, status, overview, stage, stage_reason, generated_at
           FROM project_digests ORDER BY generated_at DESC LIMIT 200`
        )
        .all() as any[];
      const sessRows = db
        .query(
          `SELECT session_id, title, status, completed, generated_at
           FROM session_digests ORDER BY generated_at DESC LIMIT 60`
        )
        .all() as any[];

      return {
        sessionDigestCount: cnt?.n ?? 0,
        projectDigests: projRows.map((r) => ({
          projectKey: r.project_key,
          machineId: r.machine_id,
          path: r.path,
          status: r.status ?? null,
          overview: r.overview ?? null,
          stage: r.stage ?? null,
          stageReason: r.stage_reason ?? null,
          generatedAt: r.generated_at ?? null,
        })),
        recentSessionDigests: sessRows.map((r) => ({
          sessionId: r.session_id,
          title: r.title ?? null,
          status: r.status ?? null,
          completed: !!r.completed,
          generatedAt: r.generated_at ?? null,
        })),
      };
    } finally {
      db.close();
    }
  }

  readSubscriptions(): SubscriptionSnapshot[] {
    const db = this.openRo("subscription-snapshots.sqlite");
    if (!db) return [];
    try {
      const rows = db
        .query(
          `SELECT machine, provider, account_key, plan_name, windows_json, balance_json, error, reported_at
           FROM subscription_snapshots ORDER BY reported_at DESC`
        )
        .all() as any[];
      return rows.map((r) => ({
        machine: r.machine,
        provider: r.provider,
        accountKey: r.account_key,
        planName: r.plan_name ?? null,
        windows: safeJson(r.windows_json),
        balance: safeJson(r.balance_json),
        error: r.error ?? null,
        reportedAt: r.reported_at,
      }));
    } finally {
      db.close();
    }
  }
}

function safeJson(raw: string | null): unknown {
  if (!raw) return null;
  try {
    return JSON.parse(raw);
  } catch {
    return null;
  }
}
