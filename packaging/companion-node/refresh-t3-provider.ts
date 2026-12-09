import fs from "node:fs";

// Reusable helper: trigger T3 server.refreshProviders({ instanceId, refreshModels: true }) via local WS
const port = Number(process.argv[2] || "3774");
const instanceId = process.argv[3] || "antigravity";
const tokenFile = process.argv[4] || "";
const token = tokenFile && fs.existsSync(tokenFile)
  ? fs.readFileSync(tokenFile, "utf8").trim()
  : (process.env.T3_SESSION_TOKEN || "").trim();

if (!token) {
  console.error("Missing T3 session token");
  process.exit(1);
}

const ws = new WebSocket(`ws://127.0.0.1:${port}/ws?orchestrationProtocol=2`, {
  headers: { Authorization: `Bearer ${token}`, "x-t3-orchestration-protocol": "2" },
} as any);

const timer = setTimeout(() => {
  console.error("Timeout waiting for server.refreshProviders");
  ws.close();
  process.exit(1);
}, 95_000);

ws.addEventListener("open", () => {
  ws.send(JSON.stringify({
    _tag: "Request",
    id: "1",
    tag: "server.refreshProviders",
    payload: { instanceId, refreshModels: true },
    headers: [],
  }));
});

ws.addEventListener("message", (ev) => {
  const txt = typeof ev.data === "string" ? ev.data : new TextDecoder().decode(ev.data as ArrayBuffer);
  let msg: any;
  try { msg = JSON.parse(txt); } catch { return; }
  if (msg._tag === "Exit" && String(msg.requestId) === "1") {
    clearTimeout(timer);
    if (msg.exit?._tag === "Success") {
      const prov = (msg.exit.value?.providers || []).find((p: any) => p.instanceId === instanceId);
      console.log(JSON.stringify({ ok: true, instanceId, status: prov?.status, auth: prov?.auth, models: prov?.models?.length || 0 }));
      ws.close();
      process.exit(0);
    } else {
      console.error("refreshProviders failed:", JSON.stringify(msg.exit).slice(0, 600));
      ws.close();
      process.exit(2);
    }
  }
});

ws.addEventListener("error", (e) => {
  console.error("WS error:", e);
  clearTimeout(timer);
  process.exit(1);
});
