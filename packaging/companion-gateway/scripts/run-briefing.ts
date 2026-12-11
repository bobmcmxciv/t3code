import { loadConfig } from "../src/config";
import { CompanionStore } from "../src/store";
import { fetchT3Shell } from "../src/t3Client";
import { generateAiBriefing, generateProjectDigest } from "../src/briefing";

function normalizePathKey(p: string): string {
  return p.replace(/\\/g, "/").replace(/\/+$/, "").toLowerCase();
}

const config = loadConfig();
const store = new CompanionStore(config.dataDir);
const shells = await Promise.all(config.environments.filter((e) => !!e.token).map((e) => fetchT3Shell(e)));
const projects = shells.flatMap((s) => s.projects);
const threads = shells.flatMap((s) => s.threads).sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));

if (projects.length === 0 && threads.length === 0) {
  console.log("[briefing-timer] no online environments, skipping");
  process.exit(0);
}

// 1. Refresh global AI work briefing
const briefing = await generateAiBriefing(config, projects, threads);
store.saveBriefing(briefing);
store.addEvent({
  kind: "briefing_generated",
  envId: "ecs",
  title: `定时生成 AI 工作简报 (${briefing.model})`,
  detail: briefing.summary.slice(0, 100),
});
console.log("[briefing-timer] generated:", briefing.summary.slice(0, 80));

// 2. Incrementally refresh up to 3 active projects whose digest is missing or >12h stale
const existingDigests = store.listCompanionProjectDigests();
const staleThreshold = Date.now() - 12 * 3600_000;
const candidates = projects
  .map((p) => {
    const projectKey = `${p.envId}:${normalizePathKey(p.workspaceRoot || p.title)}`;
    const pThreads = threads.filter((t) => t.envId === p.envId && t.projectId === p.id);
    const prev = existingDigests[projectKey];
    return { p, projectKey, pThreads, prevAt: prev?.generatedAt || 0 };
  })
  .filter((c) => c.pThreads.length > 0 && c.prevAt < staleThreshold)
  .sort((a, b) => {
    const aLatest = a.pThreads[0]?.updatedAt || "";
    const bLatest = b.pThreads[0]?.updatedAt || "";
    return bLatest.localeCompare(aLatest);
  })
  .slice(0, 3);

for (const c of candidates) {
  try {
    const digest = await generateProjectDigest(config, { ...c.p, projectKey: c.projectKey }, c.pThreads);
    store.upsertProjectDigest(digest);
    console.log(`[briefing-timer] project digest updated: ${c.p.title} (${digest.stage || "-"})`);
  } catch (err: any) {
    console.error(`[briefing-timer] project digest failed (${c.p.title}):`, err?.message || err);
  }
}
