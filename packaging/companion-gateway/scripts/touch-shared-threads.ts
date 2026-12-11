#!/usr/bin/env bun
import fs from "node:fs";
import crypto from "node:crypto";
import { Database } from "bun:sqlite";

// Records a visit on each copied thread through orchestration.dispatchCommand, so the server emits
// thread events and every connected or cached client receives the copied threads' shells.
// Run after share-project-threads.ts once the target service is up.
// Usage: bun touch-shared-threads.ts <port> <tokenFile> <statev2Db> <threadIdPrefix>
const [port, tokenFile, dbPath, prefix] = process.argv.slice(2);
const token = fs.readFileSync(tokenFile, "utf8").trim();
const db = new Database(dbPath, { readonly: true });
const ids = (
  db.query("SELECT thread_id FROM orchestration_v2_projection_threads WHERE thread_id LIKE ? AND deleted_at IS NULL").all(`${prefix}%`) as Array<{ thread_id: string }>
).map((r) => r.thread_id);
db.close();

const ws = new WebSocket(`ws://127.0.0.1:${port}/ws?orchestrationProtocol=2`, {
  headers: { Authorization: `Bearer ${token}`, "x-t3-orchestration-protocol": "2" },
} as unknown as string[]);
const pending = new Map<string, string>();
const timer = setTimeout(() => {
  console.error("timeout; pending:", [...pending.values()]);
  process.exit(1);
}, 60_000);
ws.addEventListener("open", () => {
  const visitedAt = new Date().toISOString();
  ids.forEach((threadId, i) => {
    const id = String(i + 1);
    pending.set(id, threadId);
    ws.send(
      JSON.stringify({
        _tag: "Request",
        id,
        tag: "orchestration.dispatchCommand",
        payload: { type: "thread.visit", commandId: crypto.randomUUID(), threadId, visitedAt },
        headers: [],
      }),
    );
  });
  if (ids.length === 0) process.exit(0);
});
let failed = 0;
ws.addEventListener("message", (ev) => {
  const msg: unknown = JSON.parse(typeof ev.data === "string" ? ev.data : new TextDecoder().decode(ev.data as ArrayBuffer));
  if (!msg || typeof msg !== "object" || !("_tag" in msg) || msg._tag !== "Exit" || !("requestId" in msg)) return;
  const threadId = pending.get(String(msg.requestId));
  if (threadId === undefined) return;
  pending.delete(String(msg.requestId));
  const exit = "exit" in msg ? (msg.exit as { _tag?: string }) : {};
  if (exit._tag === "Success") console.log("visited", threadId);
  else {
    failed++;
    console.error("failed", threadId, JSON.stringify(exit).slice(0, 400));
  }
  if (pending.size === 0) {
    clearTimeout(timer);
    process.exit(failed === 0 ? 0 : 2);
  }
});
ws.addEventListener("error", () => {
  console.error("WS error");
  process.exit(1);
});
