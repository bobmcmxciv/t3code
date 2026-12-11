#!/usr/bin/env bun
/**
 * Imports historical HAPI sessions (from gzipped ECS export bundle) AND local CLI
 * sessions (~/.claude/projects, ~/.codex/sessions, ~/.omp/agent/sessions) into the
 * local T3 Code statev2.sqlite, organizing projects cleanly and enforcing user separation.
 *
 * Idempotent: skips already-imported native/HAPI session IDs and preserves all existing
 * T3 projects and threads untouched.
 */
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { Database } from "bun:sqlite";

const bundlePath = process.argv[2] || "";
const envId = (process.argv[3] || os.hostname()).toLowerCase();
const HOME = process.env.USERPROFILE || process.env.HOME || os.homedir();
const IS_WIN = process.platform === "win32";

function resolveT3DbPath(): string {
  const cands = IS_WIN
    ? [
        path.join(HOME, ".t3-companion", "state", "userdata", "statev2.sqlite"),
        path.join(HOME, ".t3", "userdata", "statev2.sqlite"),
      ]
    : [
        path.join(HOME, ".t3", "userdata", "statev2.sqlite"),
        path.join(HOME, ".t3-companion", "state", "userdata", "statev2.sqlite"),
      ];
  for (const c of cands) {
    if (fs.existsSync(c)) return c;
  }
  throw new Error(`T3 statev2.sqlite not found in ${cands.join(", ")}`);
}

function normPathKey(p: string): string {
  let s = String(p || "").trim();
  if (!s) return "";
  if (IS_WIN) {
    s = s.replace(/\//g, "\\").replace(/\\+$/, "");
    // Collapse .claude\worktrees\<name> to parent project root
    s = s.replace(/\\\.claude\\worktrees\\[^\\]+$/i, "");
    return s.toLowerCase();
  }
  s = s.replace(/\/+$/, "");
  s = s.replace(/\/\.claude\/worktrees\/[^/]+$/, "");
  return s;
}

function cleanDisplayPath(p: string): string {
  let s = String(p || "").trim();
  if (IS_WIN) {
    s = s.replace(/\//g, "\\").replace(/\\+$/, "");
    s = s.replace(/\\\.claude\\worktrees\\[^\\]+$/i, "");
  } else {
    s = s.replace(/\/+$/, "");
    s = s.replace(/\/\.claude\/worktrees\/[^/]+$/, "");
  }
  return s;
}

function cleanText(raw: string): string {
  let s = String(raw || "")
    .replace(/<hapi_user_context\b[^>]*>[\s\S]*?<\/hapi_user_context>/gi, "")
    .replace(/<system-reminder>[\s\S]*?<\/system-reminder>/gi, "")
    .replace(/<environment_context>[\s\S]*?<\/environment_context>/gi, "")
    .replace(/<local-command-caveat>[\s\S]*?<\/local-command-caveat>/gi, "")
    .replace(/<INSTRUCTIONS>[\s\S]*?<\/INSTRUCTIONS>/gi, "")
    .trim();
  if (s.length > 16000) s = s.slice(0, 15980) + "\n…[truncated]";
  return s;
}

function sanitizeTitle(raw: string | null | undefined, fallback: string): string {
  let s = String(raw || "").trim();
  s = s
    .replace(/<hapi_user_context\b[^>]*>[\s\S]*?<\/hapi_user_context>/gi, " ")
    .replace(/<INSTRUCTIONS>[\s\S]*?<\/INSTRUCTIONS>/gi, " ")
    .replace(/<environment_context>[\s\S]*?<\/environment_context>/gi, " ")
    .replace(/<system-reminder>[\s\S]*?<\/system-reminder>/gi, " ")
    .replace(/<local-command-caveat>[\s\S]*?<\/local-command-caveat>/gi, " ")
    .replace(/^\s*<\/?(?:hapi_user_context|INSTRUCTIONS|environment_context|system-reminder|local-command-caveat)\b[^>]*>?/gi, " ")
    .replace(/(?:^|\s)@\/(?:var\/folders|tmp|private\/var\/folders)\/\S+/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  if (!s) s = fallback.replace(/\s+/g, " ").trim();
  if (!s) s = "(历史导入会话)";
  return s.length > 90 ? s.slice(0, 89) + "…" : s;
}

function extractBlocksText(content: any): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  const out: string[] = [];
  for (const b of content) {
    if (!b) continue;
    if (typeof b === "string") out.push(b);
    else if ((b.type === "text" || b.type === "input_text" || b.type === "output_text") && typeof b.text === "string") {
      out.push(b.text);
    }
  }
  return out.join("\n").trim();
}

interface NormalizedSession {
  source: "hapi" | "claude" | "codex" | "omp";
  uniqueKey: string;
  threadId: string;
  nativeSessionId: string | null;
  workspacePath: string;
  title: string;
  createdAt: string;
  updatedAt: string;
  omittedMessageCount: number;
  messages: Array<{ role: "user" | "assistant"; text: string; createdAt: string }>;
}

const ADMIN_USERNAMES = new Set(
  (process.env.HAPI_ADMIN_USERNAMES || "admin")
    .split(",")
    .map((s) => s.trim().toLowerCase())
    .filter(Boolean)
);
const isNonAdminUser = (u: string | undefined) => {
  if (!u) return false;
  return !ADMIN_USERNAMES.has(u.toLowerCase());
};

function capMessages(msgs: Array<{ role: "user" | "assistant"; text: string; createdAt: string }>) {
  if (msgs.length <= 81) return { kept: msgs, omitted: 0 };
  const firstUser = msgs.findIndex((m) => m.role === "user");
  if (firstUser >= 0 && firstUser < msgs.length - 80) {
    const kept = [msgs[firstUser]!, ...msgs.slice(-80)];
    return { kept, omitted: msgs.length - kept.length };
  }
  return { kept: msgs.slice(-80), omitted: msgs.length - 80 };
}

function walkFiles(dir: string, exts: string[], out: string[] = []): string[] {
  if (!fs.existsSync(dir)) return out;
  let entries: fs.Dirent[];
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return out;
  }
  for (const ent of entries) {
    const full = path.join(dir, ent.name);
    if (ent.isDirectory()) {
      if (ent.name === "subagents" || ent.name === "node_modules" || ent.name === ".git") continue;
      walkFiles(full, exts, out);
    } else if (ent.isFile()) {
      if (ent.name.startsWith("agent-")) continue;
      if (exts.some((ext) => ent.name.endsWith(ext))) out.push(full);
    }
  }
  return out;
}

const audit = {
  envId,
  home: HOME,
  hapiLoaded: 0,
  localScanned: { claude: 0, codex: 0, omp: 0 },
  skippedNonAdminLocal: 0,
  skippedEmptyLocal: 0,
  dedupedMerged: 0,
  projectsBefore: 0,
  projectsCreated: 0,
  projectsAfter: 0,
  threadsBefore: 0,
  threadsImported: 0,
  threadsSkippedExisting: 0,
  threadsAfter: 0,
  messagesImported: 0,
  createdProjects: [] as Array<{ title: string; workspaceRoot: string }>,
};

const candidates: NormalizedSession[] = [];
const seenNativeIds = new Set<string>();

// 1. Load HAPI bundle (already filtered strictly to owner === 'admin')
if (bundlePath && fs.existsSync(bundlePath)) {
  const rawBuf = fs.readFileSync(bundlePath);
  const jsonStr = bundlePath.endsWith(".gz")
    ? new TextDecoder().decode(Bun.gunzipSync(rawBuf))
    : rawBuf.toString("utf8");
  const bundle = JSON.parse(jsonStr) as { sessions: any[] };
  for (const s of bundle.sessions || []) {
    audit.hapiLoaded++;
    if (s.nativeSessionId) seenNativeIds.add(String(s.nativeSessionId).toLowerCase());
    candidates.push({
      source: "hapi",
      uniqueKey: `hapi:${s.hapiSessionId}`,
      threadId: `hapi:${s.hapiSessionId}`,
      nativeSessionId: s.nativeSessionId || null,
      workspacePath: String(s.path || HOME),
      title: String(s.title || "(HAPI 历史会话)"),
      createdAt: String(s.createdAt),
      updatedAt: String(s.updatedAt),
      omittedMessageCount: Number(s.omittedMessageCount || 0),
      messages: Array.isArray(s.messages) ? s.messages : [],
    });
  }
}

// 2. Scan local Claude Code transcripts (~/.claude/projects/**/*.jsonl)
for (const fp of walkFiles(path.join(HOME, ".claude", "projects"), [".jsonl"])) {
  audit.localScanned.claude++;
  let raw: string;
  try {
    const st = fs.statSync(fp);
    if (st.size === 0 || st.size > 40 * 1024 * 1024) continue;
    raw = fs.readFileSync(fp, "utf8");
  } catch {
    continue;
  }
  const sid = path.basename(fp, ".jsonl");
  if (seenNativeIds.has(sid.toLowerCase())) {
    audit.dedupedMerged++;
    continue;
  }
  let cwd = "";
  let firstTs = "";
  let lastTs = "";
  let embeddedUser: string | undefined;
  let customTitle = "";
  const msgs: Array<{ role: "user" | "assistant"; text: string; createdAt: string }> = [];

  for (const line of raw.split("\n")) {
    if (!line.trim()) continue;
    let obj: any;
    try { obj = JSON.parse(line); } catch { continue; }
    if (!cwd && typeof obj.cwd === "string" && obj.cwd.trim()) cwd = obj.cwd.trim();
    const ts = typeof obj.timestamp === "string" ? obj.timestamp : "";
    if (ts) {
      if (!firstTs) firstTs = ts;
      lastTs = ts;
    }
    if (obj.type === "summary" && typeof obj.summary === "string") customTitle = obj.summary;
    if (obj.type === "user" && !obj.isMeta) {
      const txtRaw = extractBlocksText(obj.message?.content ?? obj.content);
      if (!txtRaw) continue;
      const mU = /<hapi_user_context\b[^>]*\buser="([^"]+)"/i.exec(txtRaw);
      if (mU?.[1] && !embeddedUser) embeddedUser = mU[1];
      const txt = cleanText(txtRaw);
      if (txt) msgs.push({ role: "user", text: txt, createdAt: ts || new Date().toISOString() });
    } else if (obj.type === "assistant") {
      const txt = cleanText(extractBlocksText(obj.message?.content ?? obj.content));
      if (txt) {
        const prev = msgs[msgs.length - 1];
        if (!prev || prev.role !== "assistant" || prev.text !== txt) {
          msgs.push({ role: "assistant", text: txt, createdAt: ts || new Date().toISOString() });
        }
      }
    }
  }
  if (isNonAdminUser(embeddedUser)) { audit.skippedNonAdminLocal++; continue; }
  if (msgs.length === 0) { audit.skippedEmptyLocal++; continue; }
  seenNativeIds.add(sid.toLowerCase());
  const { kept, omitted } = capMessages(msgs);
  const st = fs.statSync(fp);
  const cAt = firstTs || st.birthtime.toISOString();
  const uAt = lastTs || st.mtime.toISOString();
  const firstUser = kept.find((m) => m.role === "user")?.text.split(/\r?\n/)[0] || "";
  candidates.push({
    source: "claude",
    uniqueKey: `import:claude:${sid}`,
    threadId: `import:claude:${sid}`,
    nativeSessionId: sid,
    workspacePath: cwd || HOME,
    title: sanitizeTitle(customTitle || firstUser, firstUser.slice(0, 80)),
    createdAt: cAt,
    updatedAt: uAt,
    omittedMessageCount: omitted,
    messages: kept,
  });
}

// 3. Scan local Codex transcripts (~/.codex/sessions/**/*.jsonl)
for (const fp of walkFiles(path.join(HOME, ".codex", "sessions"), [".jsonl"])) {
  audit.localScanned.codex++;
  let raw: string;
  try {
    const st = fs.statSync(fp);
    if (st.size === 0 || st.size > 40 * 1024 * 1024) continue;
    raw = fs.readFileSync(fp, "utf8");
  } catch {
    continue;
  }
  let sid = path.basename(fp, ".jsonl");
  let cwd = "";
  let firstTs = "";
  let lastTs = "";
  let embeddedUser: string | undefined;
  const msgs: Array<{ role: "user" | "assistant"; text: string; createdAt: string }> = [];

  for (const line of raw.split("\n")) {
    if (!line.trim()) continue;
    let obj: any;
    try { obj = JSON.parse(line); } catch { continue; }
    const ts = typeof obj.timestamp === "string" ? obj.timestamp : "";
    if (ts) {
      if (!firstTs) firstTs = ts;
      lastTs = ts;
    }
    if (obj.type === "session_meta" && obj.payload) {
      if (obj.payload.id) sid = String(obj.payload.id);
      if (obj.payload.cwd) cwd = String(obj.payload.cwd);
    } else if (obj.type === "response_item" && obj.payload?.type === "message") {
      const role = obj.payload.role;
      const txtRaw = extractBlocksText(obj.payload.content);
      if (!txtRaw) continue;
      if (role === "user") {
        const mU = /<hapi_user_context\b[^>]*\buser="([^"]+)"/i.exec(txtRaw);
        if (mU?.[1] && !embeddedUser) embeddedUser = mU[1];
        const txt = cleanText(txtRaw);
        if (txt) msgs.push({ role: "user", text: txt, createdAt: ts || new Date().toISOString() });
      } else if (role === "assistant") {
        const txt = cleanText(txtRaw);
        if (txt) msgs.push({ role: "assistant", text: txt, createdAt: ts || new Date().toISOString() });
      }
    } else if (obj.type === "event_msg" && obj.payload?.type === "user_message" && typeof obj.payload.message === "string") {
      const mU = /<hapi_user_context\b[^>]*\buser="([^"]+)"/i.exec(obj.payload.message);
      if (mU?.[1] && !embeddedUser) embeddedUser = mU[1];
      const txt = cleanText(obj.payload.message);
      const prev = msgs[msgs.length - 1];
      if (txt && (!prev || prev.role !== "user" || prev.text !== txt)) {
        msgs.push({ role: "user", text: txt, createdAt: ts || new Date().toISOString() });
      }
    }
  }
  if (seenNativeIds.has(sid.toLowerCase())) { audit.dedupedMerged++; continue; }
  if (isNonAdminUser(embeddedUser)) { audit.skippedNonAdminLocal++; continue; }
  if (msgs.length === 0) { audit.skippedEmptyLocal++; continue; }
  seenNativeIds.add(sid.toLowerCase());
  const { kept, omitted } = capMessages(msgs);
  const st = fs.statSync(fp);
  const firstUser = kept.find((m) => m.role === "user")?.text.split(/\r?\n/)[0] || "";
  candidates.push({
    source: "codex",
    uniqueKey: `import:codex:${sid}`,
    threadId: `import:codex:${sid}`,
    nativeSessionId: sid,
    workspacePath: cwd || HOME,
    title: sanitizeTitle(firstUser, firstUser.slice(0, 80)),
    createdAt: firstTs || st.birthtime.toISOString(),
    updatedAt: lastTs || st.mtime.toISOString(),
    omittedMessageCount: omitted,
    messages: kept,
  });
}

// 4. Scan local OMP transcripts (~/.omp/agent/sessions/**/*.jsonl)
for (const fp of walkFiles(path.join(HOME, ".omp", "agent", "sessions"), [".jsonl"])) {
  audit.localScanned.omp++;
  let raw: string;
  try {
    const st = fs.statSync(fp);
    if (st.size === 0 || st.size > 40 * 1024 * 1024) continue;
    raw = fs.readFileSync(fp, "utf8");
  } catch {
    continue;
  }
  let sid = path.basename(fp, ".jsonl");
  let cwd = "";
  let title = "";
  let firstTs = "";
  let lastTs = "";
  let embeddedUser: string | undefined;
  const msgs: Array<{ role: "user" | "assistant"; text: string; createdAt: string }> = [];

  for (const line of raw.split("\n")) {
    if (!line.trim()) continue;
    let obj: any;
    try { obj = JSON.parse(line); } catch { continue; }
    const ts = typeof obj.timestamp === "string" ? obj.timestamp : "";
    if (ts) {
      if (!firstTs) firstTs = ts;
      lastTs = ts;
    }
    if (obj.type === "session") {
      if (obj.id) sid = String(obj.id);
      if (obj.cwd) cwd = String(obj.cwd);
      if (obj.title) title = String(obj.title);
    } else if (obj.type === "session_info" && obj.name) {
      title = String(obj.name);
    } else if (obj.type === "message" && obj.message) {
      const m = obj.message;
      if (m.role === "user") {
        const txtRaw = extractBlocksText(m.content);
        if (!txtRaw) continue;
        const mU = /<hapi_user_context\b[^>]*\buser="([^"]+)"/i.exec(txtRaw);
        if (mU?.[1] && !embeddedUser) embeddedUser = mU[1];
        const txt = cleanText(txtRaw);
        if (txt) msgs.push({ role: "user", text: txt, createdAt: ts || new Date().toISOString() });
      } else if (m.role === "assistant") {
        const txt = cleanText(extractBlocksText(m.content));
        if (txt) {
          const prev = msgs[msgs.length - 1];
          if (!prev || prev.role !== "assistant" || prev.text !== txt) {
            msgs.push({ role: "assistant", text: txt, createdAt: ts || new Date().toISOString() });
          }
        }
      }
    }
  }
  if (seenNativeIds.has(sid.toLowerCase())) { audit.dedupedMerged++; continue; }
  if (isNonAdminUser(embeddedUser)) { audit.skippedNonAdminLocal++; continue; }
  if (msgs.length === 0) { audit.skippedEmptyLocal++; continue; }
  seenNativeIds.add(sid.toLowerCase());
  const { kept, omitted } = capMessages(msgs);
  const st = fs.statSync(fp);
  const firstUser = kept.find((m) => m.role === "user")?.text.split(/\r?\n/)[0] || "";
  candidates.push({
    source: "omp",
    uniqueKey: `import:omp:${sid}`,
    threadId: `import:omp:${sid}`,
    nativeSessionId: sid,
    workspacePath: cwd || HOME,
    title: sanitizeTitle(title || firstUser, firstUser.slice(0, 80)),
    createdAt: firstTs || st.birthtime.toISOString(),
    updatedAt: lastTs || st.mtime.toISOString(),
    omittedMessageCount: omitted,
    messages: kept,
  });
}

// 5. Write into T3 statev2.sqlite
const dbPath = resolveT3DbPath();
const db = new Database(dbPath);
db.exec("PRAGMA busy_timeout = 10000;");

const existingProjects = new Map<string, string>(); // normPath -> project_id
for (const p of db.query("SELECT project_id, workspace_root FROM projection_projects WHERE deleted_at IS NULL").all() as any[]) {
  existingProjects.set(normPathKey(p.workspace_root), String(p.project_id));
}
audit.projectsBefore = existingProjects.size;

const existingThreads = new Set<string>();
const existingNativeIds = new Set<string>();
for (const t of db.query("SELECT thread_id FROM orchestration_v2_projection_threads").all() as any[]) {
  const tid = String(t.thread_id);
  existingThreads.add(tid);
  const m = /^import:[^:]+:(.+)$/.exec(tid);
  if (m?.[1]) existingNativeIds.add(m[1].toLowerCase());
}
audit.threadsBefore = existingThreads.size;

const insertProj = db.query(`
  INSERT INTO projection_projects (
    project_id, title, workspace_root, scripts_json, created_at, updated_at, deleted_at,
    default_model_selection_json, default_thread_env_mode, favicon_path, auto_pull,
    project_icon_json, pinned_at, archived_at, has_custom_title
  ) VALUES (?, ?, ?, '[]', ?, ?, NULL, NULL, NULL, NULL, 0, NULL, NULL, NULL, 0)
`);

const insertThread = db.query(`
  INSERT OR IGNORE INTO orchestration_v2_projection_threads (
    thread_id, project_id, title, default_provider, runtime_mode, interaction_mode,
    active_provider_thread_id, created_at, updated_at, archived_at, deleted_at,
    payload_json, provider_instance_id
  ) VALUES (?, ?, ?, 'omp', 'full-access', 'default', NULL, ?, ?, NULL, NULL, ?, 'omp')
`);

const insertMsg = db.query(`
  INSERT OR IGNORE INTO orchestration_v2_projection_messages (
    message_id, thread_id, run_id, node_id, role, streaming, created_at, updated_at, payload_json, search_text
  ) VALUES (?, ?, NULL, NULL, ?, 0, ?, ?, ?, ?)
`);

const insertTurnItem = db.query(`
  INSERT OR IGNORE INTO orchestration_v2_projection_turn_items (
    turn_item_id, thread_id, run_id, node_id, provider_thread_id, provider_turn_id,
    parent_item_id, ordinal, type, status, updated_at, payload_json, inline_work_output
  ) VALUES (?, ?, NULL, NULL, NULL, NULL, NULL, ?, ?, 'completed', ?, ?, 0)
`);

const insertPos = db.query(`
  INSERT OR IGNORE INTO orchestration_v2_turn_item_positions (thread_id, turn_item_id, ordinal)
  VALUES (?, ?, ?)
`);

const homeKey = normPathKey(HOME);
const homeUser = path.basename(HOME) || "home";
const nowIso = new Date().toISOString();

function ensureProject(rawPath: string): string {
  const disp = cleanDisplayPath(rawPath || HOME);
  const key = normPathKey(disp);
  if (existingProjects.has(key)) return existingProjects.get(key)!;

  // Reject noisy system/temp/hidden paths — route them to Home workspace
  const lower = disp.toLowerCase();
  const isNoisy =
    !disp ||
    lower.includes("\\windows\\system32") ||
    lower.includes("\\.hapi\\") ||
    lower.includes("/.hapi/") ||
    lower.includes("\\appdata\\") ||
    lower.startsWith("/tmp") ||
    lower.startsWith("/var/") ||
    lower.includes("\\temp\\");

  let targetDisp = disp;
  let targetKey = key;

  if (isNoisy || !fs.existsSync(disp)) {
    // Walk up to see if an existing parent project exists
    let cur = disp;
    let foundParent = "";
    for (let i = 0; i < 4; i++) {
      const parent = path.dirname(cur);
      if (!parent || parent === cur) break;
      const pk = normPathKey(parent);
      if (existingProjects.has(pk)) {
        foundParent = existingProjects.get(pk)!;
        break;
      }
      cur = parent;
    }
    if (foundParent) return foundParent;
    targetDisp = cleanDisplayPath(HOME);
    targetKey = homeKey;
    if (existingProjects.has(targetKey)) return existingProjects.get(targetKey)!;
  }

  const pid = crypto.randomUUID();
  const title = targetKey === homeKey
    ? `Home (${homeUser})`
    : (path.basename(targetDisp) || targetDisp);
  insertProj.run(pid, title, targetDisp, nowIso, nowIso);
  existingProjects.set(targetKey, pid);
  audit.projectsCreated++;
  audit.createdProjects.push({ title, workspaceRoot: targetDisp });
  return pid;
}

const tx = db.transaction(() => {
  for (const s of candidates) {
    if (existingThreads.has(s.threadId)) {
      audit.threadsSkippedExisting++;
      continue;
    }
    if (s.nativeSessionId && existingNativeIds.has(s.nativeSessionId.toLowerCase())) {
      audit.threadsSkippedExisting++;
      continue;
    }

    const projectId = ensureProject(s.workspacePath);
    const appThread = {
      createdBy: "system",
      creationSource: "server",
      id: s.threadId,
      projectId,
      title: s.title,
      providerInstanceId: "omp",
      modelSelection: { instanceId: "omp", model: "default" },
      runtimeMode: "full-access",
      interactionMode: "default",
      branch: null,
      worktreePath: null,
      pullRequests: [],
      linkedPullRequest: null,
      branchPullRequest: null,
      activeProviderThreadId: null,
      historyOrigin: "v1_import",
      lineage: {
        parentThreadId: null,
        relationshipToParent: null,
        rootThreadId: s.threadId,
      },
      forkedFrom: null,
      createdAt: s.createdAt,
      updatedAt: s.updatedAt,
      archivedAt: null,
      settledOverride: "settled",
      settledAt: s.updatedAt,
      unsettledAt: null,
      snoozedUntil: null,
      snoozedAt: null,
      pinnedAt: null,
      pinOrderKey: null,
      activeOrderKey: null,
      lastVisitedAt: null,
      deletedAt: null,
    };
    insertThread.run(s.threadId, projectId, s.title, s.createdAt, s.updatedAt, JSON.stringify(appThread));

    let ordinal = 1;
    if (s.omittedMessageCount > 0) {
      const noticeId = `agent-session-import:v2:history-truncated:${s.threadId}`;
      const noticePayload = {
        id: noticeId,
        threadId: s.threadId,
        runId: null,
        nodeId: null,
        providerThreadId: null,
        providerTurnId: null,
        nativeItemRef: null,
        parentItemId: null,
        ordinal: 0,
        status: "completed",
        title: null,
        startedAt: s.createdAt,
        completedAt: s.createdAt,
        updatedAt: s.createdAt,
        type: "system_notice",
        message: `${s.omittedMessageCount} earlier messages were omitted during historical import. Original ${s.source.toUpperCase()} transcript is preserved.`,
      };
      insertTurnItem.run(noticeId, s.threadId, 0, "system_notice", s.createdAt, JSON.stringify(noticePayload));
      insertPos.run(s.threadId, noticeId, 0);
    }

    for (let i = 0; i < s.messages.length; i++) {
      const m = s.messages[i]!;
      const suffix = String(i).padStart(6, "0");
      const messageId = `${s.threadId}:${suffix}`;
      const turnItemId = `agent-session-import:v2:turn-item:${s.threadId}:${suffix}`;
      const msgPayload = {
        createdBy: m.role === "user" ? "user" : "agent",
        creationSource: "server",
        id: messageId,
        threadId: s.threadId,
        runId: null,
        nodeId: null,
        role: m.role,
        text: m.text,
        attachments: [],
        streaming: false,
        createdAt: m.createdAt,
        updatedAt: m.createdAt,
      };
      insertMsg.run(messageId, s.threadId, m.role, m.createdAt, m.createdAt, JSON.stringify(msgPayload), m.text);

      const common = {
        id: turnItemId,
        threadId: s.threadId,
        runId: null,
        nodeId: null,
        providerThreadId: null,
        providerTurnId: null,
        nativeItemRef: null,
        parentItemId: null,
        ordinal,
        status: "completed",
        title: null,
        startedAt: m.createdAt,
        completedAt: m.createdAt,
        updatedAt: m.createdAt,
      };
      const turnPayload =
        m.role === "user"
          ? {
              ...common,
              createdBy: "user",
              creationSource: "server",
              type: "user_message",
              messageId,
              inputIntent: "turn_start",
              text: m.text,
              attachments: [],
            }
          : {
              ...common,
              type: "assistant_message",
              messageId,
              text: m.text,
              streaming: false,
            };
      insertTurnItem.run(
        turnItemId,
        s.threadId,
        ordinal,
        m.role === "user" ? "user_message" : "assistant_message",
        m.createdAt,
        JSON.stringify(turnPayload),
      );
      insertPos.run(s.threadId, turnItemId, ordinal);
      ordinal++;
      audit.messagesImported++;
    }

    existingThreads.add(s.threadId);
    if (s.nativeSessionId) existingNativeIds.add(s.nativeSessionId.toLowerCase());
    audit.threadsImported++;
  }
});

tx();

audit.projectsAfter = (db.query("SELECT COUNT(*) as c FROM projection_projects WHERE deleted_at IS NULL").get() as any).c;
audit.threadsAfter = (db.query("SELECT COUNT(*) as c FROM orchestration_v2_projection_threads WHERE deleted_at IS NULL").get() as any).c;
db.close();

console.log("IMPORT_HISTORY_OK " + JSON.stringify(audit));
