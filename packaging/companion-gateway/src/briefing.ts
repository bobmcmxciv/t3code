import type { CompanionConfig } from "./config";
import type { CompanionBriefing, CompanionProjectDigest } from "./store";
import type { LiveT3Project, LiveT3Thread } from "./t3Client";

let cachedCx2cc: { at: number; data: unknown } | null = null;

export async function fetchCx2ccUsage(config: CompanionConfig): Promise<{
  ok: boolean;
  data?: any;
  error?: string;
}> {
  if (!config.cx2ccUsageUrl || !config.cx2ccApiKey) {
    return { ok: false, error: "not_configured" };
  }
  if (cachedCx2cc && Date.now() - cachedCx2cc.at < 60_000) {
    return { ok: true, data: cachedCx2cc.data };
  }
  try {
    const res = await fetch(config.cx2ccUsageUrl, {
      headers: { Authorization: `Bearer ${config.cx2ccApiKey}` },
      signal: AbortSignal.timeout(6000),
    });
    if (!res.ok) return { ok: false, error: `HTTP ${res.status}` };
    const data = await res.json();
    cachedCx2cc = { at: Date.now(), data };
    return { ok: true, data };
  } catch (err: any) {
    return { ok: false, error: String(err?.message || err) };
  }
}

export async function generateAiBriefing(
  config: CompanionConfig,
  projects: LiveT3Project[],
  threads: LiveT3Thread[]
): Promise<CompanionBriefing> {
  if (!config.digestApiUrl || !config.digestApiKey) {
    throw new Error("Digest LLM API not configured in companion.env");
  }

  const activeThreads = threads
    .filter((t) => !t.settled)
    .slice(0, 25)
    .map((t) => ({
      envId: t.envId,
      id: t.id,
      title: t.title,
      status: t.status,
      pending: !!t.pendingRuntimeRequest,
      model: t.model,
      updatedAt: t.updatedAt,
    }));

  const recentSettled = threads
    .filter((t) => t.settled)
    .slice(0, 12)
    .map((t) => ({
      envId: t.envId,
      id: t.id,
      title: t.title,
      updatedAt: t.updatedAt,
    }));

  const topProjects = projects.slice(0, 20).map((p) => ({
    envId: p.envId,
    title: p.title,
    workspaceRoot: p.workspaceRoot,
  }));

  const systemPrompt = `你是工程主管的工作台简报助手。根据当前 T3 Code 在线节点的项目与实时线程，输出严格 JSON（不要 Markdown 代码块）：
{
  "summary": "2-3句高度凝练的中文全局态势总结",
  "groups": [
    {
      "title": "需要关注 / 正在推进",
      "items": [
        { "text": "简洁清晰的行动项或状态说明", "priority": "high|normal", "envId": "可选", "threadId": "可选" }
      ]
    },
    {
      "title": "近期完成与待收口",
      "items": [...]
    }
  ]
}
要求：只基于输入数据事实，不编造项目或状态，每组 2-5 条。`;

  const userPayload = JSON.stringify({
    generatedAt: new Date().toISOString(),
    projectCount: projects.length,
    totalThreads: threads.length,
    activeThreads,
    recentSettled,
    topProjects,
  });

  const endpoint = `${config.digestApiUrl.replace(/\/+$/, "")}/chat/completions`;
  const res = await fetch(endpoint, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      Authorization: `Bearer ${config.digestApiKey}`,
    },
    body: JSON.stringify({
      model: config.digestModel || "gpt-6-luna",
      temperature: 0.2,
      messages: [
        { role: "system", content: systemPrompt },
        { role: "user", content: userPayload },
      ],
    }),
    signal: AbortSignal.timeout(45_000),
  });

  if (!res.ok) {
    const errText = await res.text().catch(() => "");
    throw new Error(`Digest LLM HTTP ${res.status}: ${errText.slice(0, 200)}`);
  }

  const json = (await res.json()) as any;
  const content = String(json?.choices?.[0]?.message?.content || "").trim();
  const stripped = content.replace(/^```(?:json)?\s*/i, "").replace(/\s*```$/, "").trim();
  let parsed: any;
  try {
    parsed = JSON.parse(stripped);
  } catch {
    parsed = {
      summary: content.slice(0, 400) || "简报已生成。",
      groups: [],
    };
  }

  return {
    summary: String(parsed?.summary || "暂无摘要"),
    groups: Array.isArray(parsed?.groups) ? parsed.groups : [],
    model: config.digestModel || "gpt-6-luna",
    generatedAt: Date.now(),
  };
}

export async function generateProjectDigest(
  config: CompanionConfig,
  project: LiveT3Project & { projectKey: string },
  projectThreads: LiveT3Thread[]
): Promise<CompanionProjectDigest> {
  if (!config.digestApiUrl || !config.digestApiKey) {
    throw new Error("Digest LLM API not configured");
  }
  const recent = projectThreads.slice(0, 15).map((t) => ({
    title: t.title,
    status: t.status,
    settled: t.settled,
    branch: t.branch,
    updatedAt: t.updatedAt,
  }));

  const endpoint = `${config.digestApiUrl.replace(/\/+$/, "")}/chat/completions`;
  const res = await fetch(endpoint, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      Authorization: `Bearer ${config.digestApiKey}`,
    },
    body: JSON.stringify({
      model: config.digestModel || "gpt-6-luna",
      temperature: 0.2,
      messages: [
        {
          role: "system",
          content:
            '根据项目的最近会话标题，输出严格 JSON（无 Markdown）：{"overview":"1-2句项目定位与近况","stage":"开发中|试运行|已上线|维护中|调研中","status":"一句话当前状态","todos":["最多3条下一步建议"]}',
        },
        {
          role: "user",
          content: JSON.stringify({
            project: project.title,
            path: project.workspaceRoot,
            threadCount: projectThreads.length,
            recentThreads: recent,
          }),
        },
      ],
    }),
    signal: AbortSignal.timeout(30_000),
  });
  if (!res.ok) throw new Error(`Project digest HTTP ${res.status}`);
  const j = (await res.json()) as any;
  const content = String(j?.choices?.[0]?.message?.content || "")
    .replace(/^```(?:json)?\s*/i, "")
    .replace(/\s*```$/, "")
    .trim();
  const parsed = JSON.parse(content);
  return {
    projectKey: project.projectKey,
    envId: project.envId,
    title: project.title,
    path: project.workspaceRoot,
    overview: String(parsed?.overview || ""),
    stage: parsed?.stage ? String(parsed.stage) : null,
    status: parsed?.status ? String(parsed.status) : null,
    todos: Array.isArray(parsed?.todos) ? parsed.todos.map(String).slice(0, 4) : [],
    model: config.digestModel || "gpt-6-luna",
    generatedAt: Date.now(),
  };
}
