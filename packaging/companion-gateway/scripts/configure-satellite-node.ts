#!/usr/bin/env bun
/**
 * Configures a satellite host so that:
 *  1) It NEVER directly requests Claude / ChatGPT / Gemini / Grok subscriptions.
 *  2) T3 Code enables ONLY OMP (via cross-platform omp-pi-shim with strict allowlist).
 *  3) OMP allows ONLY glm (zhipu-coding-plan), deepseek, kimi (kimi-code),
 *     qwen (alibaba-token-plan CN Beijing), and cx2cc (cx2cc-ecs), enforced at
 *     config.yml + models.yml + agent.db + extension guard + shim layers.
 *  4) Local token usage + OMP model_perf collector is scheduled with T3_CENTRAL_SUBS=0.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { Database } from "bun:sqlite";

const HOME = process.env.USERPROFILE || process.env.HOME || os.homedir();
const IS_WIN = process.platform === "win32";
const ALLOWED_CSV =
  "zhipu-coding-plan,glm,deepseek,kimi-code,kimi,alibaba-token-plan,alibaba-coding-plan,qwen,cx2cc-ecs,cx2cc";
const ALLOWED_SET = new Set(["zhipu-coding-plan", "deepseek", "kimi-code", "alibaba-token-plan", "cx2cc-ecs"]);

const credsFile = process.argv[2] || "";
if (!credsFile || !fs.existsSync(credsFile)) {
  console.error("Usage: bun run configure-satellite-node.ts <creds.json> [envId]");
  process.exit(1);
}
const envId = (process.argv[3] || os.hostname()).toLowerCase();
const creds = JSON.parse(fs.readFileSync(credsFile, "utf8")) as {
  zhipuKey: string;
  deepseekKey: string;
  kimiKey: string;
  qwenKey: string;
  cx2ccKey: string;
  shimSource: string;
  guardSource: string;
  usageCollectorSource: string;
};

function backupOnce(fp: string) {
  if (!fs.existsSync(fp)) return;
  const bak = `${fp}.bak-pre-satellite-lockdown`;
  if (!fs.existsSync(bak)) {
    fs.copyFileSync(fp, bak);
  }
}

function resolveOmpBinary(): string {
  const cands = IS_WIN
    ? [
        path.join(process.env.LOCALAPPDATA || path.join(HOME, "AppData", "Local"), "omp", "omp.exe"),
        path.join(process.env.LOCALAPPDATA || path.join(HOME, "AppData", "Local"), "omp", "node_modules", "@oh-my-pi", "pi-coding-agent", "dist", "cli.js"),
        path.join(process.env.APPDATA || path.join(HOME, "AppData", "Roaming"), "npm", "node_modules", "@oh-my-pi", "pi-coding-agent", "dist", "cli.js"),
        "C:\\nvm4w\\nodejs\\node_modules\\@oh-my-pi\\pi-coding-agent\\dist\\cli.js",
        path.join(HOME, ".bun", "install", "global", "node_modules", "@oh-my-pi", "pi-coding-agent", "dist", "cli.js"),
      ]
    : [
        path.join(HOME, ".local", "bin", "omp"),
        path.join(HOME, ".bun", "bin", "omp"),
        "/opt/homebrew/bin/omp",
        "/usr/local/bin/omp",
      ];
  for (const c of cands) {
    if (fs.existsSync(c)) return c;
  }
  return IS_WIN ? "omp.exe" : "omp";
}

function resolveT3BaseDir(): string {
  const cands = IS_WIN
    ? [
        path.join(HOME, ".t3-companion", "state"),
        path.join(HOME, ".t3"),
      ]
    : [
        path.join(HOME, ".t3"),
        path.join(HOME, ".t3-companion", "state"),
      ];
  for (const c of cands) {
    if (fs.existsSync(path.join(c, "userdata"))) return c;
  }
  return cands[0]!;
}

// 1. Deploy omp-pi-shim & launcher
const shimDir = path.join(HOME, ".t3-companion", "tools", "omp-pi-shim");
fs.mkdirSync(shimDir, { recursive: true });
const shimTs = path.join(shimDir, "omp-pi-shim.ts");
fs.writeFileSync(shimTs, creds.shimSource, "utf8");

const bunExe = process.execPath;
const ompBin = resolveOmpBinary();
let shimLauncher: string;
if (IS_WIN) {
  shimLauncher = path.join(shimDir, "omp-pi-shim.cmd");
  fs.writeFileSync(shimLauncher, `@echo off\r\n"${bunExe}" "${shimTs}" %*\r\n`, "ascii");
} else {
  shimLauncher = path.join(shimDir, "omp-pi-shim.sh");
  fs.writeFileSync(
    shimLauncher,
    `#!/usr/bin/env bash\nexport PATH="${HOME}/.local/bin:${HOME}/.bun/bin:/opt/homebrew/bin:/usr/local/bin:$PATH"\nexec "${bunExe}" "${shimTs}" "$@"\n`,
    { encoding: "utf8", mode: 0o755 },
  );
  fs.chmodSync(shimLauncher, 0o755);
}
console.log(`[1/6] Deployed shim: ${shimLauncher} (bun=${bunExe}, omp=${ompBin})`);

// 2. Deploy OMP guard extension
const ompAgentDir = path.join(HOME, ".omp", "agent");
const ompExtDir = path.join(ompAgentDir, "extensions");
fs.mkdirSync(ompExtDir, { recursive: true });
fs.writeFileSync(path.join(ompExtDir, "satellite-provider-guard.ts"), creds.guardSource, "utf8");
console.log(`[2/6] Deployed guard extension: ${path.join(ompExtDir, "satellite-provider-guard.ts")}`);

// 3. Write locked-down OMP config.yml & models.yml
const configYmlPath = path.join(ompAgentDir, "config.yml");
backupOnce(configYmlPath);
const configYml = `enabledProviders:
  - cx2cc-ecs
  - zhipu-coding-plan
  - deepseek
  - kimi-code
  - alibaba-token-plan
disabledProviders:
  - anthropic
  - openai-codex
  - openai
  - google-antigravity
  - antigravity
  - antigravity-acp
  - google-gemini-cli
  - xai-oauth
  - xai
  - grok
  - devin
  - ollama
  - lm-studio
  - llama.cpp
enabledModels:
  - cx2cc-ecs/*
  - zhipu-coding-plan/*
  - deepseek/*
  - kimi-code/*
  - alibaba-token-plan/*
modelRoles:
  default: cx2cc-ecs/gpt-6.2-sol:high
  slow: cx2cc-ecs/gpt-6.2-astra:high
  plan: cx2cc-ecs/gpt-6.2-sol:high
  advisor: cx2cc-ecs/gpt-6.2-sol:high
  smol: kimi-code/kimi-for-coding:medium
  vision: kimi-code/kimi-for-coding:medium
  task: kimi-code/kimi-for-coding:medium
  commit: deepseek/deepseek-flash:low
  tiny: deepseek/deepseek-flash:low
  memory: zhipu-coding-plan/glm-5.3-flash:low
  widget: deepseek/deepseek-flash:low
  judge: deepseek/deepseek-flash:low
cycleOrder:
  - smol
  - default
  - slow
defaultThinkingLevel: high
hideThinkingBlock: true
autoResume: false
session:
  worktreeScope: repo
advisor:
  enabled: false
memory:
  backend: "off"
prewalk:
  enabled: false
  from: "@default"
  into: "@smol"
  auto: "off"
  autoTarget: "@smol"
retry:
  enabled: true
  maxRetries: 2
  modelFallback: true
  fallbackOn: any
  rateLimitWalksChain: true
  usageAwareFallback: false
  fallbackChains:
    default:
      - cx2cc-ecs/gpt-6.1-terra
      - kimi-code/k3.1-pro
      - zhipu-coding-plan/glm-5.4
      - alibaba-token-plan/qwen3.8-max
    plan:
      - cx2cc-ecs/gpt-6.1-terra
      - kimi-code/k3.1-pro
      - zhipu-coding-plan/glm-5.4
    slow:
      - cx2cc-ecs/gpt-6.2-sol
      - kimi-code/k3.1-pro
      - zhipu-coding-plan/glm-5.4
    smol:
      - zhipu-coding-plan/glm-5.3-flash
      - deepseek/deepseek-flash
      - alibaba-token-plan/qwen3.8-flash
    task:
      - zhipu-coding-plan/glm-5.3-flash
      - deepseek/deepseek-flash
      - alibaba-token-plan/qwen3.8-flash
compaction:
  enabled: true
  autoContinue: true
  midTurnEnabled: true
update:
  auto: false
`;
fs.writeFileSync(configYmlPath, configYml, "utf8");

const modelsYmlPath = path.join(ompAgentDir, "models.yml");
backupOnce(modelsYmlPath);
const qwenCredJson = JSON.stringify({
  token: creds.qwenKey,
  baseUrl: "https://token-plan.cn-beijing.maas.aliyuncs.com/compatible-mode/v1",
});
const modelsObj = {
  providers: {
    "cx2cc-ecs": {
      baseUrl: (process.env.CX2CC_BASE_URL || "https://cx2cc.example.com/api/v1").replace(/\/+$/, ""),
      api: "openai-responses",
      apiKey: creds.cx2ccKey,
      authHeader: true,
      compat: {
        supportsStore: false,
        supportsReasoningEffort: true,
      },
      models: [
        {
          id: "gpt-6.2-sol",
          name: "GPT-6.2-Sol",
          reasoning: true,
          thinking: { mode: "effort", efforts: ["low", "medium", "high", "xhigh", "max"], defaultLevel: "high" },
          input: ["text", "image"],
          supportsTools: true,
          contextWindow: 500000,
          maxTokens: 32768,
          preferWebsockets: false,
          contextPromotionTarget: "cx2cc-ecs/gpt-6.2-astra",
        },
        {
          id: "gpt-6.2-astra",
          name: "GPT-6.2-Astra",
          reasoning: true,
          thinking: { mode: "effort", efforts: ["low", "medium", "high", "xhigh", "max"], defaultLevel: "high" },
          input: ["text", "image"],
          supportsTools: true,
          contextWindow: 272000,
          maxTokens: 32768,
          preferWebsockets: false,
        },
        {
          id: "gpt-6.1-terra",
          name: "GPT-6.1 Terra",
          reasoning: true,
          thinking: { mode: "effort", efforts: ["low", "medium", "high", "xhigh", "max"], defaultLevel: "high" },
          input: ["text", "image"],
          supportsTools: true,
          contextWindow: 500000,
          maxTokens: 32768,
          preferWebsockets: false,
        },
        {
          id: "gpt-6-luna",
          name: "GPT-6-Luna",
          reasoning: true,
          thinking: { mode: "effort", efforts: ["low", "medium", "high", "xhigh"], defaultLevel: "medium" },
          input: ["text", "image"],
          supportsTools: true,
          contextWindow: 272000,
          maxTokens: 32768,
          preferWebsockets: false,
        },
        {
          id: "gpt-6.1-sol",
          name: "GPT-6.1-Sol",
          reasoning: true,
          thinking: { mode: "effort", efforts: ["low", "medium", "high", "xhigh"], defaultLevel: "high" },
          input: ["text", "image"],
          supportsTools: true,
          contextWindow: 500000,
          maxTokens: 32768,
          preferWebsockets: false,
        },
        {
          id: "gpt-6-astra",
          name: "GPT-6-Astra",
          reasoning: true,
          thinking: { mode: "effort", efforts: ["low", "medium", "high", "xhigh"], defaultLevel: "xhigh" },
          input: ["text", "image"],
          supportsTools: true,
          contextWindow: 272000,
          maxTokens: 32768,
          preferWebsockets: false,
        },
      ],
    },
    "alibaba-token-plan": {
      baseUrl: "https://token-plan.cn-beijing.maas.aliyuncs.com/compatible-mode/v1",
      apiKey: qwenCredJson,
    },
  },
};
fs.writeFileSync(modelsYmlPath, JSON.stringify(modelsObj, null, 2) + "\n", "utf8");
console.log(`[3/6] Wrote config.yml & models.yml in ${ompAgentDir}`);

// 4. Lock down OMP agent.db auth_credentials (keep ONLY the 5 allowed providers)
const agentDbPath = path.join(ompAgentDir, "agent.db");
backupOnce(agentDbPath);
const db = new Database(agentDbPath);
db.exec(`
  CREATE TABLE IF NOT EXISTS auth_credentials (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    provider TEXT NOT NULL,
    credential_type TEXT NOT NULL,
    data TEXT NOT NULL,
    disabled_cause TEXT
  );
`);
const existing = db.query("SELECT id, provider FROM auth_credentials").all() as Array<{ id: number; provider: string }>;
const removed: string[] = [];
for (const row of existing) {
  if (!ALLOWED_SET.has(row.provider)) {
    db.query("DELETE FROM auth_credentials WHERE id = ?").run(row.id);
    removed.push(row.provider);
  }
}
const upsertCred = (provider: string, keyVal: string) => {
  db.query("DELETE FROM auth_credentials WHERE provider = ?").run(provider);
  db.query("INSERT INTO auth_credentials (provider, credential_type, data, disabled_cause) VALUES (?, 'api_key', ?, NULL)").run(
    provider,
    JSON.stringify({ type: "api_key", key: keyVal }),
  );
};
upsertCred("zhipu-coding-plan", creds.zhipuKey);
upsertCred("deepseek", creds.deepseekKey);
upsertCred("kimi-code", creds.kimiKey);
upsertCred("alibaba-token-plan", qwenCredJson);
upsertCred("cx2cc-ecs", creds.cx2ccKey);
const finalCreds = db.query("SELECT provider, credential_type, disabled_cause FROM auth_credentials ORDER BY provider").all();
db.close();
console.log(`[4/6] Updated agent.db: removed=[${removed.join(",")}] active=${JSON.stringify(finalCreds)}`);

// 5. Neutralize direct-subscription CLI auth files (backup, keep session transcripts intact!)
const directAuthFiles = [
  path.join(HOME, ".codex", "auth.json"),
  path.join(HOME, ".claude", ".credentials.json"),
  path.join(HOME, ".gemini", "oauth_creds.json"),
  path.join(HOME, ".grok", "credentials.json"),
];
const neutralized: string[] = [];
for (const af of directAuthFiles) {
  if (fs.existsSync(af)) {
    const bak = `${af}.disabled-by-satellite-policy`;
    if (!fs.existsSync(bak)) fs.copyFileSync(af, bak);
    fs.unlinkSync(af);
    neutralized.push(af);
  }
}
console.log(`[5/6] Neutralized direct-subscription auth files: ${JSON.stringify(neutralized)}`);

// 6. Configure T3 settings.json (disable claudeAgent/codex/antigravity/grok/pi, enable ONLY omp)
const t3Base = resolveT3BaseDir();
const t3Userdata = path.join(t3Base, "userdata");
const t3SettingsPath = path.join(t3Userdata, "settings.json");
fs.mkdirSync(t3Userdata, { recursive: true });
backupOnce(t3SettingsPath);
let t3Settings: any = {};
if (fs.existsSync(t3SettingsPath)) {
  try { t3Settings = JSON.parse(fs.readFileSync(t3SettingsPath, "utf8")); } catch {}
}
t3Settings.providerInstances = {
  ...(t3Settings.providerInstances || {}),
  claudeAgent: { driver: "claudeAgent", enabled: false },
  codex: { driver: "codex", enabled: false },
  antigravity: { driver: "antigravity", enabled: false },
  grok: { driver: "grok", enabled: false },
  pi: { driver: "pi", enabled: false },
  cursor: { driver: "cursor", enabled: false },
  opencode: { driver: "opencode", enabled: false },
  fx: { driver: "fx", enabled: false },
  kiro: { driver: "kiro", enabled: false },
  muse: { driver: "muse", enabled: false },
  omp: {
    driver: "pi",
    displayName: "OMP",
    enabled: true,
    environment: [
      { name: "PI_CODING_AGENT_DIR", value: ompAgentDir, sensitive: false },
      { name: "OMP_CODING_AGENT_DIR", value: ompAgentDir, sensitive: false },
      { name: "OMP_ALLOWED_PROVIDERS", value: ALLOWED_CSV, sensitive: false },
      { name: "OMP_BIN", value: ompBin, sensitive: false },
    ],
    config: {
      binaryPath: shimLauncher,
    },
  },
};
t3Settings.favorites = [
  { provider: "omp", model: "cx2cc-ecs/gpt-6.2-sol" },
  { provider: "omp", model: "cx2cc-ecs/gpt-6.2-astra" },
  { provider: "omp", model: "kimi-code/k3.1-pro" },
  { provider: "omp", model: "zhipu-coding-plan/glm-5.4" },
  { provider: "omp", model: "alibaba-token-plan/qwen3.8-max" },
  { provider: "omp", model: "deepseek/deepseek-flash" },
];
fs.writeFileSync(t3SettingsPath, JSON.stringify(t3Settings, null, 2) + "\n", "utf8");

// Drop stale provider caches so T3 re-probes fresh
const cacheDir = path.join(t3Base, "caches");
if (fs.existsSync(cacheDir)) {
  for (const f of ["omp.json", "codex.json", "claudeAgent.json", "antigravity.json", "grok.json", "pi.json"]) {
    const cf = path.join(cacheDir, f);
    if (fs.existsSync(cf)) {
      try { fs.unlinkSync(cf); } catch {}
    }
  }
}

// Install usage-collector.ts locally (with T3_CENTRAL_SUBS=0)
const ucPath = path.join(HOME, ".t3-companion", "usage-collector.ts");
fs.writeFileSync(ucPath, creds.usageCollectorSource, "utf8");

console.log(`[6/6] Updated T3 settings: ${t3SettingsPath} & installed usage-collector: ${ucPath}`);
console.log(`SATELLITE_CONFIG_OK envId=${envId} t3Base=${t3Base}`);
