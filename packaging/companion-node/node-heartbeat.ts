/**
 * Native T3 Companion Host Telemetry Reporter (Windows + macOS + Linux)
 * Collects CPU %, CPU cores, Memory %, Memory GB, Free Disk GB, Uptime, and T3 version,
 * and posts to https://t3.bobmcmxciv.xin/_portal/api/nodes/telemetry.
 *
 * Usage:
 *   bun run node-heartbeat.ts --env vircs
 *   node node-heartbeat.ts --env mac
 */
import os from "node:os";
import fs from "node:fs";
import path from "node:path";
import { execSync } from "node:child_process";

function arg(name: string, fallback = ""): string {
  const idx = process.argv.indexOf(`--${name}`);
  return idx >= 0 && process.argv[idx + 1] ? process.argv[idx + 1]! : fallback;
}

function resolveGatewayToken(): string {
  if (process.env.T3_GATEWAY_TOKEN?.trim()) return process.env.T3_GATEWAY_TOKEN.trim();
  const candidates = [
    path.join(os.homedir(), ".t3-companion", "token"),
    path.join(os.homedir(), ".hapi", "settings.json"),
  ];
  for (const p of candidates) {
    if (!fs.existsSync(p)) continue;
    try {
      const raw = fs.readFileSync(p, "utf8").trim();
      if (p.endsWith(".json")) {
        const j = JSON.parse(raw);
        if (j?.cliApiToken) return String(j.cliApiToken).trim();
      } else if (raw) {
        return raw;
      }
    } catch {}
  }
  return "";
}

async function sampleCpuPercent(durationMs = 400): Promise<number> {
  const snap = () => {
    let idle = 0;
    let total = 0;
    for (const cpu of os.cpus()) {
      idle += cpu.times.idle;
      total += cpu.times.user + cpu.times.nice + cpu.times.sys + cpu.times.irq + cpu.times.idle;
    }
    return { idle, total };
  };
  const a = snap();
  await new Promise((r) => setTimeout(r, durationMs));
  const b = snap();
  const dTotal = Math.max(1, b.total - a.total);
  const dIdle = Math.max(0, b.idle - a.idle);
  return Math.round(((dTotal - dIdle) / dTotal) * 1000) / 10;
}

function sampleDisk(): { freeGb: number | null; totalGb: number | null } {
  try {
    if (process.platform === "win32") {
      const out = execSync(
        'powershell -NoProfile -Command "$d=Get-PSDrive C; Write-Output ($d.Free.ToString()+\',\'+($d.Free+$d.Used).ToString())"',
        { encoding: "utf8", timeout: 5000 }
      ).trim();
      const [free, tot] = out.split(",").map(Number);
      if (Number.isFinite(free) && Number.isFinite(tot) && tot! > 0) {
        return {
          freeGb: Math.round((free! / 1073741824) * 10) / 10,
          totalGb: Math.round((tot! / 1073741824) * 10) / 10,
        };
      }
    } else {
      const out = execSync("df -k / | tail -n 1", { encoding: "utf8", timeout: 5000 }).trim().split(/\s+/);
      const totKb = Number(out[1]);
      const availKb = Number(out[3]);
      if (Number.isFinite(totKb) && Number.isFinite(availKb) && totKb > 0) {
        return {
          freeGb: Math.round((availKb / 1048576) * 10) / 10,
          totalGb: Math.round((totKb / 1048576) * 10) / 10,
        };
      }
    }
  } catch {}
  return { freeGb: null, totalGb: null };
}

function sampleT3Version(): string | null {
  try {
    return execSync("t3 --version", { encoding: "utf8", timeout: 4000 }).trim() || null;
  } catch {
    return null;
  }
}

async function main() {
  const envId = arg("env", process.env.T3_ENV_ID || "").trim().toLowerCase();
  const gatewayUrl = arg("url", process.env.T3_GATEWAY_URL || "https://t3.bobmcmxciv.xin").replace(/\/+$/, "");
  const token = resolveGatewayToken();
  if (!envId || !token) {
    console.error("Usage: node-heartbeat.ts --env <envId> (requires T3_GATEWAY_TOKEN or ~/.hapi/settings.json)");
    process.exit(1);
  }
  const cpuPercent = await sampleCpuPercent(500);
  const totalMem = os.totalmem();
  const freeMem = os.freemem();
  const usedMem = Math.max(0, totalMem - freeMem);
  const disk = sampleDisk();
  const payload = {
    envId,
    host: os.hostname(),
    platform: process.platform,
    arch: process.arch,
    cpuCount: os.cpus().length,
    cpuPercent,
    memoryTotalGb: Math.round((totalMem / 1073741824) * 10) / 10,
    memoryUsedGb: Math.round((usedMem / 1073741824) * 10) / 10,
    memoryPercent: Math.round((usedMem / Math.max(1, totalMem)) * 1000) / 10,
    diskFreeGb: disk.freeGb,
    diskTotalGb: disk.totalGb,
    uptimeSeconds: Math.floor(os.uptime()),
    t3Version: sampleT3Version(),
  };

  const res = await fetch(`${gatewayUrl}/_portal/api/nodes/telemetry`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      authorization: `Bearer ${token}`,
    },
    body: JSON.stringify(payload),
    signal: AbortSignal.timeout(10_000),
  });
  if (!res.ok) {
    console.error("Telemetry push failed:", res.status, await res.text());
    process.exit(1);
  }
  console.log(`[node-heartbeat] ${envId} (${payload.host}) CPU=${payload.cpuPercent}% MEM=${payload.memoryPercent}% DISK_FREE=${payload.diskFreeGb}GB`);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
