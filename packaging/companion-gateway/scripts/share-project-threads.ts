#!/usr/bin/env bun
/**
 * Copies one project's threads from a source T3 instance into a project on a same-host target
 * instance, so a user instance can read Admin's history of a shared project.
 *
 * Uses the v1_import projection shape that import-host-history.ts already writes: one thread row,
 * the user/assistant messages and their turn items. Tool calls and file changes stay in the source;
 * messages with attachments preserve a readable placeholder note. Append-only and idempotent:
 * target ids derive from source ids, and any target thread that already has local runs is skipped
 * untouched so re-runs never overwrite titles or interleave messages into live shared threads.
 *
 * Stop the target T3 service while this runs and start it afterwards; T3 loads projections at start.
 * Then run touch-shared-threads.ts: rows written here carry no events, so clients that already hold
 * a shell snapshot only receive the copied threads once each gets a thread.visit event.
 *
 * Usage: bun share-project-threads.ts <sourceDb> <sourceProjectId> <targetDb> <targetProjectId> <sourceLabel>
 */
import { Database } from "bun:sqlite";

const [sourceDbPath, sourceProjectId, targetDbPath, targetProjectId, sourceLabel] = process.argv.slice(2);
if (!sourceDbPath || !sourceProjectId || !targetDbPath || !targetProjectId || !sourceLabel) {
  console.error("usage: share-project-threads.ts <sourceDb> <sourceProjectId> <targetDb> <targetProjectId> <sourceLabel>");
  process.exit(1);
}

interface SourceThread {
  thread_id: string;
  title: string;
  created_at: string;
  updated_at: string;
  provider_instance_id: string | null;
  payload_json: string;
}
interface SourceMessage {
  message_id: string;
  role: string;
  created_at: string;
  payload_json: string;
}
interface ModelSelection {
  instanceId: string;
  model: string;
}

function parseModelSelection(payloadJson: string, fallbackInstance: string): ModelSelection {
  const payload: unknown = JSON.parse(payloadJson);
  if (payload && typeof payload === "object" && "modelSelection" in payload) {
    const sel = payload.modelSelection;
    if (sel && typeof sel === "object" && "instanceId" in sel && "model" in sel) {
      if (typeof sel.instanceId === "string" && typeof sel.model === "string") {
        return { instanceId: sel.instanceId, model: sel.model };
      }
    }
  }
  return { instanceId: fallbackInstance, model: "default" };
}

function formatMessageText(payloadJson: string): string {
  const payload: unknown = JSON.parse(payloadJson);
  if (!payload || typeof payload !== "object") return "";
  const rawText = "text" in payload && typeof payload.text === "string" ? payload.text : "";
  const attachments =
    "attachments" in payload && Array.isArray(payload.attachments) ? payload.attachments : [];
  const attLabels: string[] = [];
  for (const att of attachments) {
    if (!att || typeof att !== "object") continue;
    const rec = att as Record<string, unknown>;
    const label =
      (typeof rec.name === "string" && rec.name.trim()) ||
      (typeof rec.filename === "string" && rec.filename.trim()) ||
      (typeof rec.mimeType === "string" && rec.mimeType.trim()) ||
      "attachment";
    attLabels.push(label);
  }
  if (attLabels.length === 0) return rawText;
  const note = `[附件未同步: ${attLabels.join(", ")}]`;
  return rawText.trim() ? `${rawText}\n\n${note}` : note;
}

const source = new Database(sourceDbPath, { readonly: true });
const target = new Database(targetDbPath);
target.exec("PRAGMA busy_timeout = 10000;");

const project = target
  .query("SELECT project_id FROM projection_projects WHERE project_id = ? AND deleted_at IS NULL")
  .get(targetProjectId);
if (!project) {
  console.error(`target project ${targetProjectId} not found`);
  process.exit(2);
}

const threads = source
  .query(
    `SELECT thread_id, title, created_at, updated_at, provider_instance_id, payload_json
       FROM orchestration_v2_projection_threads
      WHERE project_id = ? AND deleted_at IS NULL
      ORDER BY created_at`,
  )
  .all(sourceProjectId) as SourceThread[];
const messagesOf = source.query(
  `SELECT message_id, role, created_at, payload_json
     FROM orchestration_v2_projection_messages
    WHERE thread_id = ? AND role IN ('user', 'assistant')
    ORDER BY created_at, message_id`,
);

const upsertThread = target.query(`
  INSERT INTO orchestration_v2_projection_threads (
    thread_id, project_id, title, default_provider, runtime_mode, interaction_mode,
    active_provider_thread_id, created_at, updated_at, archived_at, deleted_at,
    payload_json, provider_instance_id
  ) VALUES (?, ?, ?, ?, 'full-access', 'default', NULL, ?, ?, NULL, NULL, ?, ?)
  ON CONFLICT(thread_id) DO UPDATE SET
    title = excluded.title,
    updated_at = max(orchestration_v2_projection_threads.updated_at, excluded.updated_at),
    payload_json = json_set(
      excluded.payload_json,
      '$.updatedAt', max(orchestration_v2_projection_threads.updated_at, excluded.updated_at),
      '$.lastVisitedAt', json_extract(orchestration_v2_projection_threads.payload_json, '$.lastVisitedAt')
    )
`);
const hasLocalRuns = target.query(`
  SELECT 1 FROM orchestration_v2_projection_runs WHERE thread_id = ? LIMIT 1
`);
const maxTurnOrdinal = target.query(`
  SELECT COALESCE(MAX(ordinal), 0) AS max_ord FROM orchestration_v2_turn_item_positions WHERE thread_id = ?
`);
const syncItemCount = target.query(`
  INSERT INTO orchestration_v2_projection_thread_item_counts (thread_id, item_count)
  SELECT ?, count(*) FROM orchestration_v2_projection_turn_items WHERE thread_id = ?
  ON CONFLICT(thread_id) DO UPDATE SET item_count = excluded.item_count
`);
const insertMsg = target.query(`
  INSERT OR IGNORE INTO orchestration_v2_projection_messages (
    message_id, thread_id, run_id, node_id, role, streaming, created_at, updated_at, payload_json, search_text
  ) VALUES (?, ?, NULL, NULL, ?, 0, ?, ?, ?, ?)
`);
const insertTurnItem = target.query(`
  INSERT OR IGNORE INTO orchestration_v2_projection_turn_items (
    turn_item_id, thread_id, run_id, node_id, provider_thread_id, provider_turn_id,
    parent_item_id, ordinal, type, status, updated_at, payload_json, inline_work_output
  ) VALUES (?, ?, NULL, NULL, NULL, NULL, NULL, ?, ?, 'completed', ?, ?, 0)
`);
// The notice row is rewritten on every run so its wording can change.
const upsertNotice = target.query(`
  INSERT INTO orchestration_v2_projection_turn_items (
    turn_item_id, thread_id, run_id, node_id, provider_thread_id, provider_turn_id,
    parent_item_id, ordinal, type, status, updated_at, payload_json, inline_work_output
  ) VALUES (?, ?, NULL, NULL, NULL, NULL, NULL, 0, 'system_notice', 'completed', ?, ?, 0)
  ON CONFLICT(turn_item_id) DO UPDATE SET payload_json = excluded.payload_json
`);
const insertPos = target.query(`
  INSERT OR IGNORE INTO orchestration_v2_turn_item_positions (thread_id, turn_item_id, ordinal)
  VALUES (?, ?, ?)
`);

const audit = {
  threads: 0,
  threadsNew: 0,
  threadsSkippedContinued: 0,
  messagesSeen: 0,
  messagesInserted: 0,
};

target.transaction(() => {
  for (const t of threads) {
    const threadId = `import:${sourceLabel}:${t.thread_id}`;
    if (hasLocalRuns.get(threadId)) {
      audit.threadsSkippedContinued++;
      continue;
    }
    const instanceId = t.provider_instance_id || "antigravity";
    const modelSelection = parseModelSelection(t.payload_json, instanceId);
    const existed = target.query("SELECT 1 FROM orchestration_v2_projection_threads WHERE thread_id = ?").get(threadId);
    const appThread = {
      createdBy: "system",
      creationSource: "server",
      id: threadId,
      projectId: targetProjectId,
      title: t.title,
      providerInstanceId: modelSelection.instanceId,
      modelSelection,
      runtimeMode: "full-access",
      interactionMode: "default",
      branch: null,
      worktreePath: null,
      pullRequests: [],
      linkedPullRequest: null,
      branchPullRequest: null,
      activeProviderThreadId: null,
      historyOrigin: "v1_import",
      lineage: { parentThreadId: null, relationshipToParent: null, rootThreadId: threadId },
      forkedFrom: null,
      createdAt: t.created_at,
      updatedAt: t.updated_at,
      archivedAt: null,
      settledOverride: "settled",
      settledAt: t.updated_at,
      unsettledAt: null,
      snoozedUntil: null,
      snoozedAt: null,
      pinnedAt: null,
      pinOrderKey: null,
      activeOrderKey: null,
      lastVisitedAt: null,
      deletedAt: null,
    };
    upsertThread.run(
      threadId,
      targetProjectId,
      t.title,
      modelSelection.instanceId,
      t.created_at,
      t.updated_at,
      JSON.stringify(appThread),
      modelSelection.instanceId,
    );
    audit.threads++;
    if (!existed) audit.threadsNew++;

    const notice = `agent-session-import:v2:history-shared:${threadId}`;
    upsertNotice.run(
      notice,
      threadId,
      t.created_at,
      JSON.stringify({
        id: notice,
        threadId,
        runId: null,
        nodeId: null,
        providerThreadId: null,
        providerTurnId: null,
        nativeItemRef: null,
        parentItemId: null,
        ordinal: 0,
        status: "completed",
        title: null,
        startedAt: t.created_at,
        completedAt: t.created_at,
        updatedAt: t.created_at,
        type: "system_notice",
        message: "这是从管理员实例复制来的历史会话，只显示对话文字与附件占位提示，不含工具调用、文件改动和附件原文件。",
      }),
    );
    insertPos.run(threadId, notice, 0);

    let nextOrdinal = Number((maxTurnOrdinal.get(threadId) as { max_ord?: number } | null)?.max_ord ?? 0);
    const messages = messagesOf.all(t.thread_id) as SourceMessage[];
    for (const m of messages) {
      audit.messagesSeen++;
      const text = formatMessageText(m.payload_json);
      if (!text.trim()) continue;
      const role = m.role === "user" ? "user" : "assistant";
      const messageId = `import:${sourceLabel}:${m.message_id}`;
      const turnItemId = `agent-session-import:v2:turn-item:${threadId}:${m.message_id}`;
      const inserted = insertMsg.run(
        messageId,
        threadId,
        role,
        m.created_at,
        m.created_at,
        JSON.stringify({
          createdBy: role === "user" ? "user" : "agent",
          creationSource: "server",
          id: messageId,
          threadId,
          runId: null,
          nodeId: null,
          role,
          text,
          attachments: [],
          streaming: false,
          createdAt: m.created_at,
          updatedAt: m.created_at,
        }),
        text,
      );
      if (inserted.changes === 0) continue;
      nextOrdinal++;
      const ordinal = nextOrdinal;
      audit.messagesInserted++;
      const common = {
        id: turnItemId,
        threadId,
        runId: null,
        nodeId: null,
        providerThreadId: null,
        providerTurnId: null,
        nativeItemRef: null,
        parentItemId: null,
        ordinal,
        status: "completed",
        title: null,
        startedAt: m.created_at,
        completedAt: m.created_at,
        updatedAt: m.created_at,
      };
      const turnPayload =
        role === "user"
          ? { ...common, createdBy: "user", creationSource: "server", type: "user_message", messageId, inputIntent: "turn_start", text, attachments: [] }
          : { ...common, type: "assistant_message", messageId, text, streaming: false };
      insertTurnItem.run(turnItemId, threadId, ordinal, `${role}_message`, m.created_at, JSON.stringify(turnPayload));
      insertPos.run(threadId, turnItemId, ordinal);
    }
    syncItemCount.run(threadId, threadId);
  }
})();

source.close();
target.close();
console.log("SHARE_PROJECT_THREADS_OK " + JSON.stringify(audit));
