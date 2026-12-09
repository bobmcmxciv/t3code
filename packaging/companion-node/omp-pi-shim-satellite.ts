import * as crypto from "node:crypto";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

/**
 * Cross-platform T3 Code (Pi driver) <-> OMP RPC Shim with Satellite Provider Allowlist.
 *
 * When OMP_ALLOWED_PROVIDERS is set (comma-separated provider prefixes/names),
 * strictly filters get_available_models and rejects set_model for any provider
 * outside the allowlist, preventing satellite hosts from directly requesting
 * Claude / ChatGPT / Gemini / Grok subscriptions.
 */

const T3_STATE_DIR =
  (process.env.T3_STATE_DIR || "").trim() || path.join(os.homedir(), ".t3-companion", "state");
const PATCHED_EXT_DIR =
  (process.env.OMP_PATCHED_EXT_DIR || "").trim() ||
  path.join(T3_STATE_DIR, "tools", "omp-pi-shim", "patched-ext");
const OMP_CONFIG_PATH = (process.env.OMP_CONFIG_PATH || "").trim();
const STRIP_FLAGS = new Set(["--offline", "--no-approve", "-na", "--approve", "-a"]);

const FORBIDDEN_DIRECT_RE =
  /(?:^|[-_/])(anthropic|claude|openai-codex|chatgpt|antigravity|google-antigravity|google-gemini-cli|gemini|xai-oauth|xai|grok|devin)(?:$|[-_/])/i;
const FORBIDDEN_URL_RE =
  /(?:api\.anthropic\.com|chatgpt\.com|api\.openai\.com|cloudcode-pa\.googleapis\.com|generativelanguage\.googleapis\.com|grok\.com|api\.x\.ai)/i;

const allowedProvidersRaw = (process.env.OMP_ALLOWED_PROVIDERS || "").trim();
const allowedProviders = allowedProvidersRaw
  ? new Set(
      allowedProvidersRaw
        .split(",")
        .map((s) => s.trim().toLowerCase())
        .filter(Boolean),
    )
  : null;

function isProviderAllowed(provider: string, baseUrl = "", api = ""): boolean {
  const p = String(provider || "").trim().toLowerCase();
  if (FORBIDDEN_URL_RE.test(baseUrl)) return false;
  if (/antigravity/i.test(api)) return false;
  if (allowedProviders) {
    return allowedProviders.has(p);
  }
  return !FORBIDDEN_DIRECT_RE.test(p);
}

function isForbiddenModel(m: any): boolean {
  if (!m || typeof m !== "object") return false;
  const prov = String(m.provider ?? "");
  const baseUrl = String(m.baseUrl ?? "");
  const api = String(m.api ?? "");
  return !isProviderAllowed(prov, baseUrl, api);
}

function resolveOmpLaunch(): string[] {
  const envBin = (process.env.OMP_BIN || "").trim();
  if (envBin && fs.existsSync(envBin)) {
    if (envBin.endsWith(".js") || envBin.endsWith(".ts")) {
      return [process.execPath, envBin];
    }
    return [envBin];
  }
  const home = os.homedir();
  const isWin = process.platform === "win32";
  const candidates: string[] = isWin
    ? [
        path.join(process.env.LOCALAPPDATA || path.join(home, "AppData", "Local"), "omp", "omp.exe"),
        path.join(process.env.LOCALAPPDATA || path.join(home, "AppData", "Local"), "omp", "node_modules", "@oh-my-pi", "pi-coding-agent", "dist", "cli.js"),
        path.join(process.env.APPDATA || path.join(home, "AppData", "Roaming"), "npm", "node_modules", "@oh-my-pi", "pi-coding-agent", "dist", "cli.js"),
        "C:\\nvm4w\\nodejs\\node_modules\\@oh-my-pi\\pi-coding-agent\\dist\\cli.js",
        path.join(home, ".bun", "install", "global", "node_modules", "@oh-my-pi", "pi-coding-agent", "dist", "cli.js"),
        path.join(home, ".local", "bin", "omp.exe"),
      ]
    : [
        path.join(home, ".local", "bin", "omp"),
        path.join(home, ".bun", "bin", "omp"),
        "/opt/homebrew/bin/omp",
        "/usr/local/bin/omp",
      ];
  for (const c of candidates) {
    if (fs.existsSync(c)) {
      if (c.endsWith(".js") || c.endsWith(".ts")) return [process.execPath, c];
      return [c];
    }
  }
  return [isWin ? "omp.exe" : "omp"];
}

function patchT3McpExtension(sourcePath: string): string {
  const raw = fs.readFileSync(sourcePath, "utf8");
  const hash = crypto.createHash("sha256").update(raw).digest("hex").slice(0, 12);
  fs.mkdirSync(PATCHED_EXT_DIR, { recursive: true });
  const targetPath = path.join(PATCHED_EXT_DIR, `pi-t3-mcp-extension.${hash}.omp.ts`);
  if (fs.existsSync(targetPath)) return targetPath;

  let patched = raw;
  patched = patched.replace(
    /import\s*\{[^}]*stripFrontmatter[^}]*\}\s*from\s*["']@earendil-works\/pi-coding-agent["'];?/,
    [
      "type ExtensionAPI = any;",
      "type ExtensionContext = any;",
      "function stripFrontmatter(input: string): string {",
      "  const match = /^---\\r?\\n[\\s\\S]*?\\r?\\n---\\r?\\n?/.exec(input);",
      "  return match ? input.slice(match[0].length) : input;",
      "}",
    ].join("\n"),
  );
  patched = patched.replace(/import\s*\{\s*Type\s*\}\s*from\s*["']typebox["'];?/, "let Type: any;");
  patched = patched.replace(
    /(export\s+default\s+async\s+function\s+t3McpExtension\s*\(\s*pi\s*:\s*ExtensionAPI\s*\)\s*\{)/,
    "$1\n  Type = pi.typebox?.Type;",
  );
  patched = patched.replaceAll(
    "ctx.isProjectTrusted()",
    '(typeof (ctx as any).isProjectTrusted === "function" ? (ctx as any).isProjectTrusted() : true)',
  );
  patched = patched.replaceAll(
    "pi.getCommands()",
    '(typeof (pi as any).getCommands === "function" ? (pi as any).getCommands() : [])',
  );

  const tmpPath = `${targetPath}.${process.pid}.tmp`;
  fs.writeFileSync(tmpPath, patched, "utf8");
  try {
    fs.renameSync(tmpPath, targetPath);
  } catch {
    if (!fs.existsSync(targetPath)) fs.copyFileSync(tmpPath, targetPath);
    try { fs.unlinkSync(tmpPath); } catch {}
  }
  return targetPath;
}

const rawArgs = process.argv.slice(2);
const filteredArgs: string[] = [];
const env: Record<string, string | undefined> = { ...process.env };
let isRpcMode = false;
let hasConfigFlag = false;

for (let i = 0; i < rawArgs.length; i++) {
  const arg = rawArgs[i]!;
  if (STRIP_FLAGS.has(arg)) continue;
  if (arg === "--config" && i + 1 < rawArgs.length) {
    hasConfigFlag = true;
    filteredArgs.push(arg, rawArgs[++i]!);
    continue;
  }
  if (arg.startsWith("--config=")) {
    hasConfigFlag = true;
    filteredArgs.push(arg);
    continue;
  }
  if (arg === "--mode" && rawArgs[i + 1] === "rpc") {
    isRpcMode = true;
    filteredArgs.push(arg, rawArgs[++i]!);
    continue;
  }
  if (arg === "--mode=rpc") {
    isRpcMode = true;
    filteredArgs.push(arg);
    continue;
  }
  if ((arg === "--extension" || arg === "-e") && i + 1 < rawArgs.length) {
    let extPath = rawArgs[++i]!;
    if (extPath.endsWith("pi-t3-mcp-extension.ts") && fs.existsSync(extPath)) {
      try {
        extPath = patchT3McpExtension(extPath);
        env["T3_PI_MCP_EXTENSION_PATH"] = extPath;
      } catch {}
    }
    filteredArgs.push(arg, extPath);
    continue;
  }
  filteredArgs.push(arg);
}

if (!hasConfigFlag && OMP_CONFIG_PATH) {
  filteredArgs.unshift("--config", OMP_CONFIG_PATH);
}

const launch = resolveOmpLaunch();

if (!isRpcMode) {
  const proc = Bun.spawn([...launch, ...filteredArgs], {
    stdin: "inherit",
    stdout: "inherit",
    stderr: "inherit",
    env,
  });
  process.exit(await proc.exited);
}

const proc = Bun.spawn([...launch, ...filteredArgs], {
  stdin: "pipe",
  stdout: "pipe",
  stderr: "inherit",
  env,
});

const pendingRewrites = new Map<string, string>();
let lastPromptAborted = false;
let sawAgentStart = false;

const writeToT3 = (line: string) => {
  process.stdout.write(line.endsWith("\n") ? line : `${line}\n`);
};
const writeToOmp = (line: string) => {
  proc.stdin.write(line.endsWith("\n") ? line : `${line}\n`);
  proc.stdin.flush();
};

function enrichModels(data: any): any {
  if (!data || !Array.isArray(data.models)) return data;
  const levels = ["off", "minimal", "low", "medium", "high", "xhigh", "max"];
  return {
    ...data,
    models: data.models
      .filter((m: any) => !isForbiddenModel(m))
      .map((m: any) => {
        if (!m || typeof m !== "object") return m;
        if (m.reasoning === true && !m.thinkingLevelMap && Array.isArray(m.thinking?.efforts)) {
          const efforts = new Set(m.thinking.efforts);
          const thinkingLevelMap: Record<string, Record<string, never> | null> = {};
          for (const lvl of levels) {
            thinkingLevelMap[lvl] = lvl === "off" || efforts.has(lvl) ? {} : null;
          }
          return { ...m, thinkingLevelMap };
        }
        return m;
      }),
  };
}

const _stdinPump = (async () => {
  const decoder = new TextDecoder();
  let buf = "";
  for await (const chunk of Bun.stdin.stream()) {
    buf += decoder.decode(chunk, { stream: true });
    let nl: number;
    while ((nl = buf.indexOf("\n")) !== -1) {
      const line = buf.slice(0, nl).replace(/\r$/, "");
      buf = buf.slice(nl + 1);
      if (!line.trim()) continue;
      let msg: any;
      try {
        msg = JSON.parse(line);
      } catch {
        writeToOmp(line);
        continue;
      }
      if (msg && typeof msg === "object") {
        if (msg.type === "get_commands") {
          if (typeof msg.id === "string") pendingRewrites.set(msg.id, "get_commands");
          writeToOmp(JSON.stringify({ ...msg, type: "get_available_commands" }));
          continue;
        }
        if (msg.type === "clear_queue") {
          writeToT3(
            JSON.stringify({
              id: msg.id,
              type: "response",
              command: "clear_queue",
              success: true,
              data: { steering: [], followUp: [] },
            }),
          );
          continue;
        }
        if (msg.type === "set_model") {
          const prov = String(msg.provider ?? "");
          const mid = String(msg.modelId ?? "");
          if (!isProviderAllowed(prov)) {
            writeToT3(
              JSON.stringify({
                id: msg.id,
                type: "response",
                command: "set_model",
                success: false,
                error: `Blocked by satellite policy: provider '${prov}' (${mid}) is not allowed on this host.`,
              }),
            );
            continue;
          }
        }
        if (msg.type === "prompt") {
          lastPromptAborted = false;
          sawAgentStart = false;
        } else if (msg.type === "abort") {
          lastPromptAborted = true;
        }
      }
      writeToOmp(line);
    }
  }
  const rest = (buf + decoder.decode()).replace(/\r$/, "");
  if (rest.trim()) writeToOmp(rest);
  try { proc.stdin.end(); } catch {}
})();

const stdoutPump = (async () => {
  const decoder = new TextDecoder();
  let buf = "";
  for await (const chunk of proc.stdout) {
    buf += decoder.decode(chunk, { stream: true });
    let nl: number;
    while ((nl = buf.indexOf("\n")) !== -1) {
      const line = buf.slice(0, nl).replace(/\r$/, "");
      buf = buf.slice(nl + 1);
      if (!line.trim()) continue;
      let obj: any;
      try {
        obj = JSON.parse(line);
      } catch {
        writeToT3(line);
        continue;
      }
      if (obj && typeof obj === "object") {
        if (obj.type === "response" && typeof obj.id === "string" && pendingRewrites.has(obj.id)) {
          const origCmd = pendingRewrites.get(obj.id)!;
          pendingRewrites.delete(obj.id);
          writeToT3(JSON.stringify({ ...obj, command: origCmd }));
          continue;
        }
        if (obj.type === "response" && obj.command === "get_available_models" && obj.success === true) {
          writeToT3(JSON.stringify({ ...obj, data: enrichModels(obj.data) }));
          continue;
        }
        if (obj.type === "agent_start") {
          sawAgentStart = true;
          writeToT3(line);
          continue;
        }
        if (obj.type === "prompt_result") {
          if (obj.status === "aborted") lastPromptAborted = true;
          writeToT3(line);
          if (obj.sessionSettled === true && !sawAgentStart) {
            writeToT3(JSON.stringify({ type: "agent_settled", aborted: lastPromptAborted }));
            lastPromptAborted = false;
            sawAgentStart = false;
          }
          continue;
        }
        if (obj.type === "session_settled") {
          writeToT3(JSON.stringify({ type: "agent_settled", aborted: lastPromptAborted }));
          lastPromptAborted = false;
          sawAgentStart = false;
          continue;
        }
      }
      writeToT3(line);
    }
  }
  const rest = (buf + decoder.decode()).replace(/\r$/, "");
  if (rest.trim()) writeToT3(rest);
})();

const code = await proc.exited;
await Promise.allSettled([stdoutPump]);
process.exit(code);
