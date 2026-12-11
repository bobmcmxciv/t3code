#!/usr/bin/env bun
/**
 * One-time / Idempotent HAPI ~100B Historical Token Usage Backfill -> ECS companion-state.sqlite
 *
 * Connects to local ECS HAPI Hub (http://172.17.0.1:13006) using an admin hapi_mu_* API token,
 * pulls authoritative per-host + per-model totals AND day-by-day timeseries across the full HAPI
 * history up to CUTOFF_ISO (before T3 live collector started), and writes atomically into
 * companion-state.sqlite without double counting.
 */
import { loadConfig } from "../src/config";
import { CompanionStore, type HapiHistoryDailyRow, type HapiHistoryModelRow } from "../src/store";

const HAPI_HUB = (process.env.HAPI_HUB_URL || "http://172.17.0.1:13006").replace(/\/+$/, "");
const ACCESS_TOKEN = (process.env.HAPI_ADMIN_ACCESS_TOKEN || "").trim();
// Cutoff right before our VIRCS live collector's 2026-11-23 turns
const CUTOFF_ISO = process.env.HAPI_BACKFILL_UNTIL || "2026-11-22T23:59:59.999Z";
const CUTOFF_TS = Date.parse(CUTOFF_ISO);
const POST_START_TS = CUTOFF_TS + 1;
const ALL_END_TS = Date.now();
// Comma-separated hostnames with no live T3 collector (backfilled through now instead of CUTOFF_ISO)
const DEDICATED_NO_COLLECTOR_HOSTS = new Set(
  (process.env.HAPI_DEDICATED_HOSTS || "")
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean)
);
// Optional JSON map of hostname -> owner username (e.g. '{"HOST-A":"alice"}')
const HOST_OWNER_OVERRIDES: Record<string, string> = (() => {
  try {
    return JSON.parse(process.env.HAPI_HOST_OWNER_MAP || "{}");
  } catch {
    return {};
  }
})();

if (!ACCESS_TOKEN) {
  console.error("Missing HAPI_ADMIN_ACCESS_TOKEN env var");
  process.exit(1);
}

async function loginHapi(): Promise<string> {
  const res = await fetch(`${HAPI_HUB}/api/auth`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ accessToken: ACCESS_TOKEN }),
    signal: AbortSignal.timeout(10_000),
  });
  if (!res.ok) throw new Error(`HAPI /api/auth HTTP ${res.status}: ${await res.text()}`);
  const j = (await res.json()) as any;
  if (!j?.token) throw new Error("No JWT returned from HAPI /api/auth");
  return String(j.token);
}

async function hapiGet(jwt: string, pathAndQuery: string): Promise<any> {
  const res = await fetch(`${HAPI_HUB}${pathAndQuery}`, {
    headers: { Authorization: `Bearer ${jwt}` },
    signal: AbortSignal.timeout(60_000),
  });
  if (!res.ok) throw new Error(`GET ${pathAndQuery} -> HTTP ${res.status}: ${await res.text()}`);
  return await res.json();
}

async function main() {
  const config = loadConfig();
  const store = new CompanionStore(config.dataDir);
  const jwt = await loginHapi();

  console.log(`[hapi-backfill] querying overall summary up to ${CUTOFF_ISO}...`);
  const overall = await hapiGet(jwt, `/api/usage/summary?until=${encodeURIComponent(CUTOFF_ISO)}`);
  const hosts: any[] = overall.hosts || [];
  const overallTotal =
    (overall.totals?.inputTokens || 0) +
    (overall.totals?.outputTokens || 0) +
    (overall.totals?.cacheCreationInputTokens || 0) +
    (overall.totals?.cacheReadInputTokens || 0);
  console.log(
    `[hapi-backfill] overall: requests=${overall.totals?.requestCount} totalTokens=${overallTotal.toLocaleString()} hosts=${hosts.length} models=${overall.models?.length}`
  );

  // 1. Pull exact per-host, per-model rows for every host
  //    - Hosts with live T3/OMP collectors: up to CUTOFF_ISO
  //    - Dedicated hosts without live collector (HAPI_DEDICATED_HOSTS): all-time through now
  const overallAll = await hapiGet(jwt, `/api/usage/summary`);
  const allHosts: any[] = overallAll.hosts || hosts;
  const modelRows: HapiHistoryModelRow[] = [];
  for (const h of allHosts) {
    const hostName = String(h.host);
    const isDedicatedHost = DEDICATED_NO_COLLECTOR_HOSTS.has(hostName);
    const owner = HOST_OWNER_OVERRIDES[hostName] ?? (h.owner ?? "admin");
    const hSum = await hapiGet(
      jwt,
      isDedicatedHost
        ? `/api/usage/summary?host=${encodeURIComponent(hostName)}`
        : `/api/usage/summary?host=${encodeURIComponent(hostName)}&until=${encodeURIComponent(CUTOFF_ISO)}`
    );
    for (const m of hSum.models || []) {
      modelRows.push({
        host: hostName,
        model: String(m.model),
        requestCount: Number(m.requestCount || 0),
        inputTokens: Number(m.inputTokens || 0),
        outputTokens: Number(m.outputTokens || 0),
        cacheCreateTokens: Number(m.cacheCreationInputTokens || 0),
        cacheReadTokens: Number(m.cacheReadInputTokens || 0),
        owner,
        platform: h.platform ?? null,
        sessionCount: Number(h.sessionCount || 0),
        cutoffTs: isPeterHost ? ALL_END_TS : CUTOFF_TS,
      });
    }
    console.log(
      `  host=${hostName} owner=${owner} models=${(hSum.models || []).length} totalTokens=${Number(h.totalTokens || 0).toLocaleString()}`
    );
  }

  // Account for any sessions without host metadata if host sum < overall
  const hostSumTotal = modelRows.reduce(
    (a, r) => a + r.inputTokens + r.outputTokens + r.cacheCreateTokens + r.cacheReadTokens,
    0
  );
  if (overallTotal > hostSumTotal) {
    const byModelHost = new Map<string, { req: number; i: number; o: number; cc: number; cr: number }>();
    for (const r of modelRows) {
      const cur = byModelHost.get(r.model) || { req: 0, i: 0, o: 0, cc: 0, cr: 0 };
      cur.req += r.requestCount;
      cur.i += r.inputTokens;
      cur.o += r.outputTokens;
      cur.cc += r.cacheCreateTokens;
      cur.cr += r.cacheReadTokens;
      byModelHost.set(r.model, cur);
    }
    for (const m of overall.models || []) {
      const sub = byModelHost.get(m.model) || { req: 0, i: 0, o: 0, cc: 0, cr: 0 };
      const di = Math.max(0, Number(m.inputTokens || 0) - sub.i);
      const do_ = Math.max(0, Number(m.outputTokens || 0) - sub.o);
      const dcc = Math.max(0, Number(m.cacheCreationInputTokens || 0) - sub.cc);
      const dcr = Math.max(0, Number(m.cacheReadInputTokens || 0) - sub.cr);
      const dreq = Math.max(0, Number(m.requestCount || 0) - sub.req);
      if (di + do_ + dcc + dcr > 0) {
        modelRows.push({
          host: "unassigned-host",
          model: String(m.model),
          requestCount: dreq,
          inputTokens: di,
          outputTokens: do_,
          cacheCreateTokens: dcc,
          cacheReadTokens: dcr,
          owner: "admin",
          platform: null,
          sessionCount: 0,
          cutoffTs: CUTOFF_TS,
        });
      }
    }
  }

  // 2. Pull full daily timeseries in continuous 55-day chunks from 2026-03-25 to POST_START_TS,
  //    plus post-cutoff daily series for dedicated hosts without a live collector
  const dailyMap = new Map<string, HapiHistoryDailyRow>();
  const addDailyWindow = async (fromMs: number, toMs: number, hostName?: string) => {
    const chunkMs = 55 * 86400_000;
    for (let cur = fromMs; cur < toMs; cur += chunkMs) {
      const end = Math.min(toMs, cur + chunkMs);
      const sinceStr = new Date(cur).toISOString();
      const untilStr = new Date(end).toISOString();
      const hostParam = hostName ? `&host=${encodeURIComponent(hostName)}` : "";
      const tsResp = await hapiGet(
        jwt,
        `/api/usage/timeseries?unit=day&tzOffset=480&since=${encodeURIComponent(sinceStr)}&until=${encodeURIComponent(untilStr)}${hostParam}`
      );
      const buckets: string[] = tsResp.buckets || [];
      for (const s of tsResp.series || []) {
        const model = String(s.model || "unknown");
        for (let i = 0; i < buckets.length; i++) {
          const inp = Number(s.inputTokens?.[i] || 0);
          const out = Number(s.outputTokens?.[i] || 0);
          const cc = Number(s.cacheCreationInputTokens?.[i] || 0);
          const cr = Number(s.cacheReadInputTokens?.[i] || 0);
          const req = Number(s.requestCount?.[i] || 0);
          if (inp + out + cc + cr <= 0) continue;
          const day = new Date(Date.parse(buckets[i]!) + 8 * 3600_000).toISOString().slice(0, 10);
          const key = `${day}\0${model}`;
          const prev = dailyMap.get(key) || {
            day,
            model,
            requestCount: 0,
            inputTokens: 0,
            outputTokens: 0,
            cacheCreateTokens: 0,
            cacheReadTokens: 0,
          };
          prev.requestCount += req;
          prev.inputTokens += inp;
          prev.outputTokens += out;
          prev.cacheCreateTokens += cc;
          prev.cacheReadTokens += cr;
          dailyMap.set(key, prev);
        }
      }
      console.log(`  timeseries window ${hostName || "ALL"} ${sinceStr.slice(0, 10)}..${untilStr.slice(0, 10)}: buckets=${buckets.length} series=${(tsResp.series || []).length}`);
    }
  };
  await addDailyWindow(Date.parse("2026-03-25T00:00:00.000Z"), POST_START_TS);
  for (const dh of DEDICATED_NO_COLLECTOR_HOSTS) {
    await addDailyWindow(POST_START_TS, ALL_END_TS, dh);
  }

  const dailyRows = Array.from(dailyMap.values());
  store.replaceHapiUsageHistory(modelRows, dailyRows, CUTOFF_TS);

  const importedTotal = modelRows.reduce(
    (a, r) => a + r.inputTokens + r.outputTokens + r.cacheCreateTokens + r.cacheReadTokens,
    0
  );
  console.log(
    `[hapi-backfill] DONE! saved modelRows=${modelRows.length}, dailyRows=${dailyRows.length}, totalTokens=${importedTotal.toLocaleString()} (overall=${overallTotal.toLocaleString()})`
  );
}

main().catch((err) => {
  console.error("[hapi-backfill] FAILED:", err);
  process.exit(1);
});
