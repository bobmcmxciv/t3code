import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import type { ServerWebSocket } from "bun";
import type { CompanionConfig } from "./config";
import type { CompanionStore } from "./store";
import type { LiveT3Project, LiveT3Thread } from "./t3Client";

export interface VoiceCatalogEntry {
  id: string;
  name: string;
  subtitle?: string;
}

export interface VoiceCatalogResponse {
  online: boolean;
  status: string;
  latencyMs: number;
  upstreamHost: string;
  engine?: string;
  speaker?: string;
  device?: string;
  sampleRate: number;
  defaultVoice: string;
  voices: VoiceCatalogEntry[];
  voiceprintCount: number;
  ownVoiceprintCount: number;
  voiceprintUpdatedAt?: number | null;
  qwenRealtimeReady: boolean;
  voiceQaReady: boolean;
  asrReady: boolean;
  liveVoiceReady: boolean;
  liveModel: string;
  lanAccess: { url: string; ticket: string; expiresAt: number } | null;
}

let cachedCatalog: { at: number; data: VoiceCatalogResponse } | null = null;

function voiceEndpoints(config: CompanionConfig): string[] {
  // Prefer G14's dedicated voice tunnel (15389), fallback to secondary tunnel (13019)
  return Array.from(new Set([config.voiceG14Url, config.voxcpmLocalUrl].filter(Boolean)));
}

function readOwnerVoiceprintsInfo(hapiDataDir: string): { count: number; updatedAt: number | null } {
  const p = path.join(hapiDataDir, "voice-owner-voiceprints.json");
  if (!fs.existsSync(p)) return { count: 0, updatedAt: null };
  try {
    const raw = JSON.parse(fs.readFileSync(p, "utf8"));
    const items = Array.isArray(raw?.items) ? raw.items : [];
    const updatedAt = typeof raw?.extractedAt === "number" ? raw.extractedAt : null;
    return { count: items.length, updatedAt };
  } catch {
    return { count: 0, updatedAt: null };
  }
}

function mintLanVoiceTicket(config: CompanionConfig): { url: string; ticket: string; expiresAt: number } | null {
  if (!config.voiceLanUrl || !config.voiceTtsToken) return null;
  const expiresAt = Date.now() + 10 * 60_000;
  const sig = crypto
    .createHmac("sha256", config.voiceTtsToken)
    .update(`lan:${expiresAt}`)
    .digest("hex")
    .slice(0, 32);
  return { url: config.voiceLanUrl, ticket: `${expiresAt}.${sig}`, expiresAt };
}

export async function getVoiceCatalog(
  config: CompanionConfig,
  store: CompanionStore,
  username = "admin",
  forceRefresh = false
): Promise<VoiceCatalogResponse> {
  const savedVoice = store.getSetting("voice.default") || "manbo";
  const userVp = store.getUserVoiceprint(username);
  const ownerVp = readOwnerVoiceprintsInfo(config.hapiDataDir);

  if (!forceRefresh && cachedCatalog && Date.now() - cachedCatalog.at < 30_000) {
    return {
      ...cachedCatalog.data,
      defaultVoice: savedVoice,
      ownVoiceprintCount: userVp?.vectors.length || 0,
      voiceprintCount: ownerVp.count + (userVp?.vectors.length || 0),
      lanAccess: cachedCatalog.data.online ? mintLanVoiceTicket(config) : null,
    };
  }

  let lastError = "unreachable";
  let lastLatency = 0;
  for (const base of voiceEndpoints(config)) {
    const start = Date.now();
    try {
      const res = await fetch(`${base}/health`, { signal: AbortSignal.timeout(2500) });
      lastLatency = Date.now() - start;
      if (!res.ok) {
        lastError = `HTTP ${res.status}`;
        continue;
      }
      const json = (await res.json()) as any;
      const voices: VoiceCatalogEntry[] = Array.isArray(json?.voices)
        ? json.voices.map((v: any) => ({
            id: String(v.id || ""),
            name: String(v.name || v.id || ""),
            subtitle: v.subtitle ? String(v.subtitle) : undefined,
          }))
        : [];
      const data: VoiceCatalogResponse = {
        online: true,
        status: "HTTP 200",
        latencyMs: lastLatency,
        upstreamHost: base,
        engine: json?.engine || "voxcpm2",
        speaker: json?.speaker || "campplus",
        device: json?.device || "cuda",
        sampleRate: Number(json?.sampleRate || 16000),
        defaultVoice: savedVoice,
        voices,
        voiceprintCount: ownerVp.count + (userVp?.vectors.length || 0),
        ownVoiceprintCount: userVp?.vectors.length || 0,
        voiceprintUpdatedAt: userVp?.updatedAt || ownerVp.updatedAt,
        qwenRealtimeReady: Boolean(config.dashscopeApiKey),
        voiceQaReady: Boolean(config.voiceQaApiKey || config.digestApiKey),
        asrReady: Boolean(config.dashscopeApiKey),
        liveVoiceReady: Boolean(config.dashscopeApiKey && (config.digestApiKey || config.voiceQaApiKey)),
        liveModel: config.digestModel || config.voiceQaModel || "gpt-6-luna",
        lanAccess: mintLanVoiceTicket(config),
      };
      cachedCatalog = { at: Date.now(), data };
      return data;
    } catch (err: any) {
      lastLatency = Date.now() - start;
      lastError = String(err?.message || "unreachable");
    }
  }

  return {
    online: false,
    status: lastError,
    latencyMs: lastLatency,
    upstreamHost: config.voiceG14Url,
    sampleRate: 16000,
    defaultVoice: savedVoice,
    voices: [],
    voiceprintCount: ownerVp.count + (userVp?.vectors.length || 0),
    ownVoiceprintCount: userVp?.vectors.length || 0,
    voiceprintUpdatedAt: userVp?.updatedAt || ownerVp.updatedAt,
    qwenRealtimeReady: Boolean(config.dashscopeApiKey),
    voiceQaReady: Boolean(config.voiceQaApiKey || config.digestApiKey),
    asrReady: Boolean(config.dashscopeApiKey),
    liveVoiceReady: Boolean(config.dashscopeApiKey && (config.digestApiKey || config.voiceQaApiKey)),
    liveModel: config.digestModel || config.voiceQaModel || "gpt-6-luna",
    lanAccess: null,
  };
}

function wrapPcmAsWav(pcm: Uint8Array, sampleRate = 16000, channels = 1, bitsPerSample = 16): Uint8Array {
  if (
    pcm.byteLength >= 12 &&
    pcm[0] === 0x52 &&
    pcm[1] === 0x49 &&
    pcm[2] === 0x46 &&
    pcm[3] === 0x46
  ) {
    return pcm;
  }
  const byteRate = (sampleRate * channels * bitsPerSample) / 8;
  const blockAlign = (channels * bitsPerSample) / 8;
  const dataSize = pcm.byteLength;
  const out = new Uint8Array(44 + dataSize);
  const view = new DataView(out.buffer);
  const writeStr = (off: number, s: string) => {
    for (let i = 0; i < s.length; i++) out[off + i] = s.charCodeAt(i);
  };
  writeStr(0, "RIFF");
  view.setUint32(4, 36 + dataSize, true);
  writeStr(8, "WAVE");
  writeStr(12, "fmt ");
  view.setUint32(16, 16, true);
  view.setUint16(20, 1, true);
  view.setUint16(22, channels, true);
  view.setUint32(24, sampleRate, true);
  view.setUint32(28, byteRate, true);
  view.setUint16(32, blockAlign, true);
  view.setUint16(34, bitsPerSample, true);
  writeStr(36, "data");
  view.setUint32(40, dataSize, true);
  out.set(pcm, 44);
  return out;
}

export async function synthesizeVoiceWav(
  config: CompanionConfig,
  text: string,
  voice: string
): Promise<{ wav: Uint8Array; sampleRate: number; upstream: string }> {
  const cleanText = text.trim().slice(0, 600);
  if (!cleanText) throw new Error("empty text");
  const headers: Record<string, string> = { "content-type": "application/json" };
  if (config.voiceTtsToken) headers["x-voice-token"] = config.voiceTtsToken;

  let lastErr: Error = new Error("G14 voice service unreachable");
  for (const base of voiceEndpoints(config)) {
    try {
      const res = await fetch(`${base}/tts`, {
        method: "POST",
        headers,
        body: JSON.stringify({ text: cleanText, voice: voice || "manbo" }),
        signal: AbortSignal.timeout(45_000),
      });
      if (!res.ok) {
        const errText = await res.text().catch(() => "");
        lastErr = new Error(`VoxCPM HTTP ${res.status}: ${errText.slice(0, 160)}`);
        continue;
      }
      const raw = new Uint8Array(await res.arrayBuffer());
      const sampleRate = 16000;
      return { wav: wrapPcmAsWav(raw, sampleRate, 1, 16), sampleRate, upstream: base };
    } catch (err: any) {
      lastErr = err instanceof Error ? err : new Error(String(err));
    }
  }
  throw lastErr;
}


export async function openVoicePcmStream(
  config: CompanionConfig,
  text: string,
  voice: string,
  signal?: AbortSignal
): Promise<{ stream: ReadableStream<Uint8Array>; sampleRate: number; upstream: string }> {
  const cleanText = text.trim().slice(0, 600);
  if (!cleanText) throw new Error("empty text");
  const headers: Record<string, string> = { "content-type": "application/json" };
  if (config.voiceTtsToken) headers["x-voice-token"] = config.voiceTtsToken;

  let lastErr: Error = new Error("G14 voice service unreachable");
  for (const base of voiceEndpoints(config)) {
    try {
      const timeoutSignal = AbortSignal.timeout(60_000);
      const combinedSignal = signal ? AbortSignal.any([signal, timeoutSignal]) : timeoutSignal;
      const res = await fetch(`${base}/tts`, {
        method: "POST",
        headers,
        body: JSON.stringify({ text: cleanText, voice: voice || "manbo" }),
        signal: combinedSignal,
      });
      if (!res.ok) {
        const errText = await res.text().catch(() => "");
        lastErr = new Error(`VoxCPM HTTP ${res.status}: ${errText.slice(0, 160)}`);
        continue;
      }
      if (!res.body) {
        lastErr = new Error("VoxCPM returned empty stream body");
        continue;
      }
      const sampleRate = Number(res.headers.get("x-sample-rate")) || 16000;
      return { stream: res.body as ReadableStream<Uint8Array>, sampleRate, upstream: base };
    } catch (err: any) {
      if (signal?.aborted) throw err;
      lastErr = err instanceof Error ? err : new Error(String(err));
    }
  }
  throw lastErr;
}

export function createSummarizeSpeechEventStream(
  config: CompanionConfig,
  text: string,
  maxChars = 240,
  signal?: AbortSignal
): ReadableStream<Uint8Array> {
  const encoder = new TextEncoder();
  const clampedMax = Math.max(60, Math.min(480, Number(maxChars) || 240));
  const raw = String(text || "").trim();

  const sseLine = (obj: Record<string, unknown>) => encoder.encode(`data: ${JSON.stringify(obj)}\n\n`);

  return new ReadableStream<Uint8Array>({
    async start(controller) {
      const safeEnqueue = (chunk: Uint8Array) => {
        try {
          controller.enqueue(chunk);
        } catch {}
      };
      const safeClose = () => {
        try {
          controller.close();
        } catch {}
      };
      try {
        if (!raw) {
          safeEnqueue(sseLine({ done: true, usedLlm: false, model: "empty" }));
          safeClose();
          return;
        }
        const hasComplexMarkup = /```|\n\s*\||https?:\/\/|file:\/\/\//i.test(raw);
        const fastCleaned = cleanTextForSpeechFallback(raw, clampedMax);
        if (!hasComplexMarkup && raw.length <= clampedMax && fastCleaned.length > 0) {
          safeEnqueue(sseLine({ delta: fastCleaned }));
          safeEnqueue(sseLine({ done: true, usedLlm: false, model: "fast-path" }));
          safeClose();
          return;
        }

        const endpointBase = config.digestApiUrl || config.voiceQaApiUrl;
        const apiKey = config.digestApiKey || config.voiceQaApiKey;
        const model = config.digestModel || config.voiceQaModel || "gpt-6-luna";
        if (!endpointBase || !apiKey) {
          safeEnqueue(sseLine({ delta: fastCleaned || raw.slice(0, clampedMax) }));
          safeEnqueue(sseLine({ done: true, usedLlm: false, model: "fallback" }));
          safeClose();
          return;
        }

        const timeoutSignal = AbortSignal.timeout(25_000);
        const combinedSignal = signal ? AbortSignal.any([signal, timeoutSignal]) : timeoutSignal;
        const res = await fetch(`${endpointBase.replace(/\/+$/, "")}/chat/completions`, {
          method: "POST",
          headers: { "content-type": "application/json", Authorization: `Bearer ${apiKey}` },
          body: JSON.stringify({
            model,
            temperature: 0.25,
            stream: true,
            messages: [
              {
                role: "system",
                content:
                  `你是 Hapi Code 语音播报助手。请将下方 AI 编程助手的回复压缩为自然流畅的口语化中文播报稿：控制在 ${clampedMax} 字以内，只保留核心结论、完成状态、关键错误或需要用户确认的下一步；绝对不要朗读代码片段、路径符号、哈希值、URL 或任何 Markdown 符号。直接逐句输出纯文本播报内容。`,
              },
              { role: "user", content: raw.slice(0, 6000) },
            ],
          }),
          signal: combinedSignal,
        });

        if (!res.ok || !res.body) {
          safeEnqueue(sseLine({ delta: fastCleaned || raw.slice(0, clampedMax) }));
          safeEnqueue(sseLine({ done: true, usedLlm: false, model: "fallback" }));
          safeClose();
          return;
        }

        const reader = res.body.getReader();
        const decoder = new TextDecoder();
        let lineBuf = "";
        let emittedChars = 0;

        while (true) {
          const { done, value } = await reader.read();
          if (done) break;
          lineBuf += decoder.decode(value, { stream: true });
          const lines = lineBuf.split(/\r?\n/);
          lineBuf = lines.pop() ?? "";
          for (const line of lines) {
            const trimmed = line.trim();
            if (!trimmed.startsWith("data:")) continue;
            const payload = trimmed.slice(5).trim();
            if (!payload || payload === "[DONE]") continue;
            try {
              const parsed = JSON.parse(payload) as any;
              const delta = String(parsed?.choices?.[0]?.delta?.content || "");
              if (delta) {
                const sanitized = delta.replace(/[*_`#~|]+/g, "");
                if (sanitized) {
                  emittedChars += sanitized.length;
                  safeEnqueue(sseLine({ delta: sanitized }));
                }
              }
            } catch {}
          }
        }

        if (emittedChars === 0) {
          safeEnqueue(sseLine({ delta: fastCleaned || raw.slice(0, clampedMax) }));
        }
        safeEnqueue(sseLine({ done: true, usedLlm: emittedChars > 0, model }));
        safeClose();
      } catch {
        if (!signal?.aborted) {
          const fallback = cleanTextForSpeechFallback(raw, clampedMax) || raw.slice(0, clampedMax);
          if (fallback) safeEnqueue(sseLine({ delta: fallback }));
          safeEnqueue(sseLine({ done: true, usedLlm: false, model: "fallback" }));
        }
        safeClose();
      }
    },
  });
}

export async function enrollSpeakerVoiceprint(
  config: CompanionConfig,
  store: CompanionStore,
  username: string,
  pcmBytes: Uint8Array
): Promise<{ ok: boolean; samples: number; dim: number; upstream: string }> {
  if (pcmBytes.byteLength < 16_000) {
    throw new Error("录音过短，请至少录制 1 秒以上清晰人声");
  }
  if (pcmBytes.byteLength > 60 * 32_000) {
    throw new Error("录音超过 60 秒上限");
  }
  const headers: Record<string, string> = { "content-type": "application/octet-stream" };
  if (config.voiceTtsToken) headers["x-voice-token"] = config.voiceTtsToken;

  let lastErr: Error = new Error("G14 CAM++ speaker service unreachable");
  for (const base of voiceEndpoints(config)) {
    try {
      const res = await fetch(`${base}/speaker/embed`, {
        method: "POST",
        headers,
        body: pcmBytes,
        signal: AbortSignal.timeout(15_000),
      });
      if (!res.ok) {
        lastErr = new Error(`CAM++ HTTP ${res.status}: ${(await res.text().catch(() => "")).slice(0, 160)}`);
        continue;
      }
      const data = (await res.json()) as any;
      const vec: number[] = Array.isArray(data?.embedding)
        ? data.embedding
        : Array.isArray(data?.vector)
          ? data.vector
          : [];
      if (vec.length < 32) {
        throw new Error("声纹提取失败：未检测到有效人声向量");
      }
      const saved = store.addUserVoiceprint(username, vec, `g14-campplus (${base})`);
      return { ok: true, samples: saved.count, dim: vec.length, upstream: base };
    } catch (err: any) {
      lastErr = err instanceof Error ? err : new Error(String(err));
    }
  }
  throw lastErr;
}

export async function answerVoiceQuestion(
  config: CompanionConfig,
  question: string,
  projects: LiveT3Project[],
  threads: LiveT3Thread[]
): Promise<{ answer: string; model: string }> {
  const endpointBase = config.digestApiUrl || config.voiceQaApiUrl;
  const apiKey = config.digestApiKey || config.voiceQaApiKey;
  const model = config.digestModel || config.voiceQaModel || "gpt-6-luna";
  if (!endpointBase || !apiKey) throw new Error("Voice QA LLM not configured");

  const context = {
    projectCount: projects.length,
    activeThreads: threads
      .filter((t) => !t.settled)
      .slice(0, 20)
      .map((t) => ({ env: t.envId, title: t.title, status: t.status, pending: !!t.pendingRuntimeRequest })),
    topProjects: projects.slice(0, 20).map((p) => ({ env: p.envId, title: p.title })),
  };

  const res = await fetch(`${endpointBase.replace(/\/+$/, "")}/chat/completions`, {
    method: "POST",
    headers: { "content-type": "application/json", Authorization: `Bearer ${apiKey}` },
    body: JSON.stringify({
      model,
      temperature: 0.3,
      messages: [
        {
          role: "system",
          content:
            "你是 Hapi Code 语音助手。用自然口语化的中文简洁回答用户关于当前项目和线程状态的问题（控制在 120 字以内，不要使用 Markdown 符号或列表符号，方便直接 TTS 朗读）。",
        },
        { role: "user", content: `当前上下文：${JSON.stringify(context)}\n\n用户问题：${question}` },
      ],
    }),
    signal: AbortSignal.timeout(25_000),
  });
  if (!res.ok) throw new Error(`Voice QA HTTP ${res.status}`);
  const j = (await res.json()) as any;
  const answer = String(j?.choices?.[0]?.message?.content || "暂时无法回答这个问题。").trim();
  return { answer, model };
}


export interface VoiceSessionMessage {
  role: "user" | "assistant";
  text: string;
}

export interface VoiceSessionAssistInput {
  transcript: string;
  mode?: "auto" | "qa" | "command";
  threadTitle?: string;
  projectTitle?: string;
  messages?: VoiceSessionMessage[];
  pendingRequest?: string;
}

export interface VoiceSessionAssistResult {
  intent: "qa" | "command";
  spokenReply: string;
  instruction?: string;
  model: string;
}

function cleanTextForSpeechFallback(raw: string, maxChars: number): string {
  const cleaned = raw
    .replace(/```[\s\S]*?```/g, " ")
    .replace(/`([^`]+)`/g, "$1")
    .replace(/!\[[^\]]*\]\([^)]*\)/g, " ")
    .replace(/\[([^\]]+)\]\([^)]*\)/g, "$1")
    .replace(/https?:\/\/\S+/g, " ")
    .replace(/^[#>*\-+\s]+/gm, "")
    .replace(/[*_~|]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  if (!cleaned) return "";
  if (cleaned.length <= maxChars) return cleaned;
  return `${cleaned.slice(0, Math.max(20, maxChars - 1)).trim()}。`;
}

export async function summarizeMessageForSpeech(
  config: CompanionConfig,
  text: string,
  maxChars = 220
): Promise<{ summary: string; usedLlm: boolean; model: string }> {
  const clampedMax = Math.max(60, Math.min(400, Number(maxChars) || 220));
  const raw = String(text || "").trim();
  if (!raw) return { summary: "", usedLlm: false, model: "empty" };

  const hasComplexMarkup = /```|\n\s*\||https?:\/\/|file:\/\/\//i.test(raw);
  const fastCleaned = cleanTextForSpeechFallback(raw, clampedMax);
  if (!hasComplexMarkup && raw.length <= clampedMax && fastCleaned.length > 0) {
    return { summary: fastCleaned, usedLlm: false, model: "fast-path" };
  }

  const endpointBase = config.digestApiUrl || config.voiceQaApiUrl;
  const apiKey = config.digestApiKey || config.voiceQaApiKey;
  const model = config.digestModel || config.voiceQaModel || "gpt-6-luna";
  if (!endpointBase || !apiKey) {
    return { summary: fastCleaned || raw.slice(0, clampedMax), usedLlm: false, model: "fallback" };
  }

  try {
    const res = await fetch(`${endpointBase.replace(/\/+$/, "")}/chat/completions`, {
      method: "POST",
      headers: { "content-type": "application/json", Authorization: `Bearer ${apiKey}` },
      body: JSON.stringify({
        model,
        temperature: 0.25,
        messages: [
          {
            role: "system",
            content:
              `你是 Hapi Code 语音播报助手。请将下方 AI 编程助手的回复压缩为自然流畅的口语化中文播报稿：控制在 ${clampedMax} 字以内，只保留核心结论、完成状态、关键错误或需要用户确认的下一步；绝对不要朗读代码片段、路径符号、哈希值、URL 或任何 Markdown 符号。只输出纯文本播报内容。`,
          },
          { role: "user", content: raw.slice(0, 6000) },
        ],
      }),
      signal: AbortSignal.timeout(20_000),
    });
    if (!res.ok) {
      return { summary: fastCleaned || raw.slice(0, clampedMax), usedLlm: false, model: "fallback" };
    }
    const j = (await res.json()) as any;
    const content = cleanTextForSpeechFallback(String(j?.choices?.[0]?.message?.content || ""), clampedMax + 40);
    return {
      summary: content || fastCleaned || raw.slice(0, clampedMax),
      usedLlm: Boolean(content),
      model,
    };
  } catch {
    return { summary: fastCleaned || raw.slice(0, clampedMax), usedLlm: false, model: "fallback" };
  }
}

export async function assistVoiceSession(
  config: CompanionConfig,
  input: VoiceSessionAssistInput
): Promise<VoiceSessionAssistResult> {
  const transcript = String(input.transcript || "").trim();
  if (!transcript) throw new Error("missing transcript");
  const mode = input.mode === "qa" || input.mode === "command" ? input.mode : "auto";

  const endpointBase = config.digestApiUrl || config.voiceQaApiUrl;
  const apiKey = config.digestApiKey || config.voiceQaApiKey;
  const model = config.digestModel || config.voiceQaModel || "gpt-6-luna";
  if (!endpointBase || !apiKey) {
    if (mode === "command") {
      return {
        intent: "command",
        instruction: transcript,
        spokenReply: "已整理好指令，确认后即可发送给当前会话。",
        model: "fallback",
      };
    }
    throw new Error("Voice QA LLM not configured");
  }

  const recentMessages = Array.isArray(input.messages)
    ? input.messages
        .slice(-10)
        .map((m) => ({
          role: m.role === "user" ? "user" : "assistant",
          text: String(m.text || "").trim().slice(0, 1200),
        }))
        .filter((m) => m.text.length > 0)
    : [];

  const sessionContext = {
    projectTitle: String(input.projectTitle || "").trim().slice(0, 120) || undefined,
    threadTitle: String(input.threadTitle || "").trim().slice(0, 160) || undefined,
    pendingRequest: String(input.pendingRequest || "").trim().slice(0, 400) || undefined,
    recentMessages,
  };

  const modeHint =
    mode === "qa"
      ? "用户指定了【语音问答】模式：intent 必须为 \"qa\"，不要生成 instruction。"
      : mode === "command"
        ? "用户指定了【语音指令】模式：intent 必须为 \"command\"，把用户口述内容整理成发给编程助手的清晰指令写入 instruction，并在 spokenReply 中用不超过 60 字口语复述核心动作提示确认发送。"
        : "自动判断模式：如果用户在询问当前会话进度、结论、报错原因、解释某段改动或提问，则 intent 为 \"qa\"；如果用户在下达新的编码/修改/排查/构建/提交/继续执行指令给当前会话的编程助手，则 intent 为 \"command\" 并生成可直接发送的 instruction。";

  const systemPrompt = [
    "你是 Hapi Code 会话内语音助手（类似 HAPI 语音助手），同时支持【会话语音问答】和【语音指令输入】。",
    modeHint,
    "必须只输出严格合法的 JSON 对象，不要包含 Markdown 代码块或其他说明文字，格式如下：",
    '{"intent":"qa"|"command","spokenReply":"自然口语化中文回复（不含Markdown/代码块/列表符号，问答<=160字，指令复述<=60字）","instruction":"仅当intent为command时填写整理后完整准确的中文/技术指令"}',
  ].join("\n");

  const res = await fetch(`${endpointBase.replace(/\/+$/, "")}/chat/completions`, {
    method: "POST",
    headers: { "content-type": "application/json", Authorization: `Bearer ${apiKey}` },
    body: JSON.stringify({
      model,
      temperature: 0.25,
      messages: [
        { role: "system", content: systemPrompt },
        {
          role: "user",
          content: `当前会话上下文：\n${JSON.stringify(sessionContext)}\n\n用户语音内容：${transcript}`,
        },
      ],
    }),
    signal: AbortSignal.timeout(25_000),
  });
  if (!res.ok) throw new Error(`Voice session assist HTTP ${res.status}`);
  const j = (await res.json()) as any;
  const rawContent = String(j?.choices?.[0]?.message?.content || "").trim();

  let parsed: any = null;
  try {
    const start = rawContent.indexOf("{");
    const end = rawContent.lastIndexOf("}");
    if (start >= 0 && end > start) {
      parsed = JSON.parse(rawContent.slice(start, end + 1));
    }
  } catch {}

  if (parsed && typeof parsed === "object") {
    const intent: "qa" | "command" =
      mode === "qa" ? "qa" : mode === "command" ? "command" : parsed.intent === "command" ? "command" : "qa";
    const spokenReply =
      cleanTextForSpeechFallback(String(parsed.spokenReply || parsed.answer || ""), 220) ||
      (intent === "command" ? "已整理好指令，确认后即可发送。" : "暂时没有获取到明确回答。");
    const instruction =
      intent === "command" ? String(parsed.instruction || transcript).trim() || transcript : undefined;
    return {
      intent,
      spokenReply,
      ...(instruction ? { instruction } : {}),
      model,
    };
  }

  if (mode === "command") {
    return {
      intent: "command",
      instruction: transcript,
      spokenReply: "已为你准备好这条指令，请确认后发送。",
      model,
    };
  }
  return {
    intent: "qa",
    spokenReply: cleanTextForSpeechFallback(rawContent, 200) || "暂时无法回答这个问题。",
    model,
  };
}

export function attachQwenRealtimeWebSocket(
  clientWs: ServerWebSocket<any>,
  config: CompanionConfig,
  model = "qwen-omni-turbo-realtime"
): void {
  const url = new URL(config.qwenRealtimeWsUrl);
  if (!url.searchParams.has("model")) url.searchParams.set("model", model);
  const upstream = new WebSocket(url.toString(), {
    headers: { Authorization: `Bearer ${config.dashscopeApiKey}` },
  } as any);
  clientWs.data.upstream = upstream;

  upstream.addEventListener("open", () => {
    for (const msg of clientWs.data.pending || []) {
      try {
        upstream.send(msg);
      } catch {}
    }
    clientWs.data.pending = [];
  });
  upstream.addEventListener("message", (ev) => {
    try {
      clientWs.send(typeof ev.data === "string" ? ev.data : new Uint8Array(ev.data as ArrayBuffer));
    } catch {}
  });
  upstream.addEventListener("close", (ev) => {
    try {
      const code = ev.code >= 1000 && ev.code <= 4999 && ev.code !== 1005 && ev.code !== 1006 ? ev.code : 1000;
      clientWs.close(code, ev.reason || "");
    } catch {}
  });
  upstream.addEventListener("error", () => {
    try {
      clientWs.close(1011, "qwen realtime upstream error");
    } catch {}
  });
}

// --- Full-Duplex Live Voice Session (cx2cc gpt-6-luna + DashScope ASR + G14 VoxCPM2 + CAM++) ---

const DEFAULT_GREETING_TEXT = "语音助手已就绪，请说。";

const VOICE_GREETINGS: Readonly<Record<string, string>> = {
  manbo: "曼波在线，有什么需要帮忙的，直接说吧。",
  typhon: "提丰已就位，有什么任务直接说。",
  amiya: "博士，阿米娅在这里，请问有什么安排？",
  kalts: "凯尔希已连线，请简明说明当前需求。",
  silverash: "银灰已就绪，说说你的计划吧。",
  wisadel: "维什戴尔来了，今天先处理哪块代码？",
  surtr: "史尔特尔在听，有事直接说。",
  skadi2: "我在听，随时可以开始。",
  texas2: "德克萨斯已就位，请下达指令。",
  lappland: "拉普兰德在线，今天准备干点什么？",
  nian: "年在这儿呢，有什么活赶紧说。",
  shu: "黍在这里，慢慢说就好。",
  chen: "陈已就位，请说明情况。",
  exusiai: "能天使准备好了，随时出发！",
  mudrock: "泥岩在线，我会听着你的安排。",
  saria: "塞雷娅已连接，请说明任务。",
  mlynar: "玛恩纳在听，简明地说吧。",
  logos: "逻各斯已就绪，请讲。",
  muelsyse: "缪尔赛思在这里，今天要聊点什么？",
  furina: "芙宁娜登场，说说今天要处理什么吧。",
  nahida: "纳西妲在听，随时可以告诉我你的想法。",
  raiden: "已连接，请说明你的指令。",
  zhongli: "钟离在此，请讲。",
  hutao: "胡桃报到，有什么要我帮忙的？",
  neuvillette: "那维莱特已就绪，请陈述你的需求。",
  ganyu: "甘雨在线，请问现在要处理哪项任务？",
  firefly: "流萤在线，接下来交给我吧。",
  kafka: "卡芙卡在听，说说你的打算。",
  silverwolf: "银狼接入完毕，要改什么直接说。",
  robin: "知更鸟在听，请告诉我你的需求。",
  acheron: "我在听，说吧。",
  feixiao: "飞霄到位，有什么事直说。",
  the_herta: "大黑塔在线，有话快说。",
  sunchang: "欢迎使用语音助手，请说出您的需求。",
  jinlei: "语音助手已连接，请开始说话。",
};

const GREETING_CACHE_MAX = 64;
const greetingPcmCache = new Map<
  string,
  { pcm: Uint8Array; sampleRate: number; text: string; createdAt: number }
>();

export function getVoiceGreetingText(voice: string): string {
  const clean = String(voice || "").trim().toLowerCase();
  return VOICE_GREETINGS[clean] || DEFAULT_GREETING_TEXT;
}

export async function openVoiceGreetingPcmStream(
  config: CompanionConfig,
  voice: string,
  signal?: AbortSignal
): Promise<{
  stream: ReadableStream<Uint8Array>;
  sampleRate: number;
  text: string;
  cacheHit: boolean;
}> {
  const voiceId = String(voice || "manbo").trim() || "manbo";
  const text = getVoiceGreetingText(voiceId);
  const cacheKey = `${voiceId}:${text}`;
  const cached = greetingPcmCache.get(cacheKey);
  if (cached) {
    // Refresh LRU order
    greetingPcmCache.delete(cacheKey);
    greetingPcmCache.set(cacheKey, cached);
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(cached.pcm);
        controller.close();
      },
    });
    return { stream, sampleRate: cached.sampleRate, text: cached.text, cacheHit: true };
  }

  const { stream: upstream, sampleRate } = await openVoicePcmStream(config, text, voiceId, signal);
  const chunks: Uint8Array[] = [];
  let totalBytes = 0;

  const teeStream = new ReadableStream<Uint8Array>({
    async start(controller) {
      const reader = upstream.getReader();
      try {
        while (true) {
          const { done, value } = await reader.read();
          if (done) break;
          if (value && value.byteLength > 0) {
            chunks.push(value);
            totalBytes += value.byteLength;
            controller.enqueue(value);
          }
        }
        if (totalBytes > 0 && totalBytes <= 1024 * 1024) {
          const merged = new Uint8Array(totalBytes);
          let off = 0;
          for (const c of chunks) {
            merged.set(c, off);
            off += c.byteLength;
          }
          if (greetingPcmCache.size >= GREETING_CACHE_MAX) {
            const oldestKey = greetingPcmCache.keys().next().value;
            if (oldestKey) greetingPcmCache.delete(oldestKey);
          }
          greetingPcmCache.set(cacheKey, {
            pcm: merged,
            sampleRate,
            text,
            createdAt: Date.now(),
          });
        }
        controller.close();
      } catch (err) {
        try {
          controller.error(err);
        } catch {}
      } finally {
        reader.releaseLock();
      }
    },
  });

  return { stream: teeStream, sampleRate, text, cacheHit: false };
}

export interface VoiceOpeningInput {
  mode?: "greet" | "brief";
  voice?: string;
  threadTitle?: string;
  projectTitle?: string;
  pendingRequest?: string;
  messages?: VoiceSessionMessage[];
}

export function createVoiceOpeningEventStream(
  config: CompanionConfig,
  input: VoiceOpeningInput,
  signal?: AbortSignal
): ReadableStream<Uint8Array> {
  const encoder = new TextEncoder();
  const sse = (obj: Record<string, unknown>) => encoder.encode(`data: ${JSON.stringify(obj)}\n\n`);
  const voiceId = String(input.voice || "manbo").trim() || "manbo";
  const greetText = getVoiceGreetingText(voiceId);

  const recentMessages = Array.isArray(input.messages)
    ? input.messages
        .slice(-6)
        .map((m) => ({
          role: m.role === "user" ? "user" : "assistant",
          text: String(m.text || "").trim().slice(0, 800),
        }))
        .filter((m) => m.text.length > 0)
    : [];
  const pendingRequest = String(input.pendingRequest || "").trim().slice(0, 320);

  return new ReadableStream<Uint8Array>({
    async start(controller) {
      const safeEnqueue = (chunk: Uint8Array) => {
        try {
          controller.enqueue(chunk);
        } catch {}
      };
      const safeClose = () => {
        try {
          controller.close();
        } catch {}
      };
      try {
        if (input.mode !== "brief" || (recentMessages.length === 0 && !pendingRequest)) {
          safeEnqueue(sse({ type: "greet", text: greetText }));
          safeEnqueue(sse({ type: "done", mode: "greet", text: greetText, model: "cached-greet" }));
          safeClose();
          return;
        }

        const endpointBase = config.digestApiUrl || config.voiceQaApiUrl;
        const apiKey = config.digestApiKey || config.voiceQaApiKey;
        const model = config.digestModel || config.voiceQaModel || "gpt-6-luna";
        if (!endpointBase || !apiKey) {
          safeEnqueue(sse({ type: "greet", text: greetText }));
          safeEnqueue(sse({ type: "done", mode: "greet", text: greetText, model: "fallback" }));
          safeClose();
          return;
        }

        const sessionContext = {
          projectTitle: String(input.projectTitle || "").trim().slice(0, 120) || undefined,
          threadTitle: String(input.threadTitle || "").trim().slice(0, 160) || undefined,
          pendingRequest: pendingRequest || undefined,
          recentMessages,
        };

        const timeoutSignal = AbortSignal.timeout(20_000);
        const combinedSignal = signal ? AbortSignal.any([signal, timeoutSignal]) : timeoutSignal;
        const res = await fetch(`${endpointBase.replace(/\/+$/, "")}/chat/completions`, {
          method: "POST",
          headers: { "content-type": "application/json", Authorization: `Bearer ${apiKey}` },
          body: JSON.stringify({
            model,
            temperature: 0.25,
            stream: true,
            messages: [
              {
                role: "system",
                content:
                  "你是代码会话语音助手。用户刚接通语音，请用 40 到 60 字的自然口语中文做开场速报：如果有待确认的权限或请求，第一句必须先提醒；否则概括当前正在做或刚完成的事，结尾简短示意用户继续说。绝对不要提模型名，不要读代码路径、哈希值或任何 Markdown 符号。直接输出纯文本。",
              },
              {
                role: "user",
                content: `当前会话上下文：\n${JSON.stringify(sessionContext)}`,
              },
            ],
          }),
          signal: combinedSignal,
        });

        if (!res.ok || !res.body) {
          safeEnqueue(sse({ type: "greet", text: greetText }));
          safeEnqueue(sse({ type: "done", mode: "greet", text: greetText, model: "fallback" }));
          safeClose();
          return;
        }

        const reader = res.body.getReader();
        const decoder = new TextDecoder();
        let lineBuf = "";
        let fullText = "";

        while (true) {
          const { done, value } = await reader.read();
          if (done) break;
          lineBuf += decoder.decode(value, { stream: true });
          const lines = lineBuf.split(/\r?\n/);
          lineBuf = lines.pop() ?? "";
          for (const line of lines) {
            const trimmed = line.trim();
            if (!trimmed.startsWith("data:")) continue;
            const payload = trimmed.slice(5).trim();
            if (!payload || payload === "[DONE]") continue;
            try {
              const parsed = JSON.parse(payload) as any;
              const delta = String(parsed?.choices?.[0]?.delta?.content || "");
              if (delta) {
                const sanitized = delta.replace(/[*_`#~|]+/g, "");
                if (sanitized) {
                  fullText += sanitized;
                  safeEnqueue(sse({ type: "delta", delta: sanitized }));
                }
              }
            } catch {}
          }
        }

        if (!fullText.trim()) {
          safeEnqueue(sse({ type: "greet", text: greetText }));
          safeEnqueue(sse({ type: "done", mode: "greet", text: greetText, model: "fallback" }));
        } else {
          safeEnqueue(sse({ type: "done", mode: "brief", text: fullText.trim(), model }));
        }
        safeClose();
      } catch {
        if (!signal?.aborted) {
          safeEnqueue(sse({ type: "greet", text: greetText }));
          safeEnqueue(sse({ type: "done", mode: "greet", text: greetText, model: "fallback" }));
        }
        safeClose();
      }
    },
  });
}

function unitVector(vec: number[]): number[] {
  let sum = 0;
  for (const x of vec) sum += x * x;
  const norm = Math.sqrt(sum);
  return norm > 0 ? vec.map((x) => x / norm) : vec;
}

function cosineSimilarity(a: number[], b: number[]): number {
  let dot = 0;
  let na = 0;
  let nb = 0;
  const len = Math.min(a.length, b.length);
  for (let i = 0; i < len; i++) {
    const x = a[i] ?? 0;
    const y = b[i] ?? 0;
    dot += x * y;
    na += x * x;
    nb += y * y;
  }
  return na > 0 && nb > 0 ? dot / Math.sqrt(na * nb) : 0;
}

function readAllVoiceprintVectors(
  config: CompanionConfig,
  store: CompanionStore,
  username: string
): number[][] {
  const vectors: number[][] = [];
  const userVp = store.getUserVoiceprint(username);
  if (userVp?.vectors?.length) {
    for (const v of userVp.vectors) {
      if (Array.isArray(v) && v.length >= 32) vectors.push(unitVector(v));
    }
  }
  const ownerPath = path.join(config.hapiDataDir, "voice-owner-voiceprints.json");
  if (fs.existsSync(ownerPath)) {
    try {
      const raw = JSON.parse(fs.readFileSync(ownerPath, "utf8")) as {
        items?: Array<{ vectors?: number[][]; embedding?: number[] }>;
      };
      for (const item of raw.items ?? []) {
        if (Array.isArray(item.vectors)) {
          for (const v of item.vectors) {
            if (Array.isArray(v) && v.length >= 32) vectors.push(unitVector(v));
          }
        } else if (Array.isArray(item.embedding) && item.embedding.length >= 32) {
          vectors.push(unitVector(item.embedding));
        }
      }
    } catch {}
  }
  return vectors;
}

const SPEAKER_VERIFY_THRESHOLD = 0.4;

export async function verifySpeakerVoiceprint(
  config: CompanionConfig,
  store: CompanionStore,
  username: string,
  pcmBytes: Uint8Array,
  signal?: AbortSignal
): Promise<{ ok: boolean; skipped?: boolean; score?: number }> {
  const referenceVectors = readAllVoiceprintVectors(config, store, username);
  if (referenceVectors.length === 0) {
    return { ok: true, skipped: true };
  }
  if (pcmBytes.byteLength < 12_800) {
    // Under 0.4s: too short for reliable CAM++ embedding, fail open
    return { ok: true, skipped: true };
  }
  const headers: Record<string, string> = { "content-type": "application/octet-stream" };
  if (config.voiceTtsToken) headers["x-voice-token"] = config.voiceTtsToken;

  for (const base of voiceEndpoints(config)) {
    try {
      const timeoutSignal = AbortSignal.timeout(2_500);
      const combinedSignal = signal ? AbortSignal.any([signal, timeoutSignal]) : timeoutSignal;
      const res = await fetch(`${base}/speaker/embed`, {
        method: "POST",
        headers,
        body: pcmBytes,
        signal: combinedSignal,
      });
      if (!res.ok) continue;
      const data = (await res.json()) as any;
      const vec: number[] = Array.isArray(data?.embedding)
        ? data.embedding
        : Array.isArray(data?.vector)
          ? data.vector
          : [];
      if (vec.length < 32) return { ok: true, skipped: true };
      const probe = unitVector(vec);
      let best = -1;
      for (const ref of referenceVectors) {
        const s = cosineSimilarity(probe, ref);
        if (s > best) best = s;
      }
      return { ok: best >= SPEAKER_VERIFY_THRESHOLD, score: Number(best.toFixed(3)) };
    } catch {
      if (signal?.aborted) throw new Error("aborted");
    }
  }
  return { ok: true, skipped: true };
}

const ASR_NOISE_ONLY = /^[\s。！？!?，,、；;：:.\-—…“”"'‘’()（）[\]【】]+$/;

export async function transcribeAudioPcm(
  config: CompanionConfig,
  pcmOrWav: Uint8Array,
  signal?: AbortSignal
): Promise<{ text: string; model: string; latencyMs: number }> {
  if (!config.dashscopeApiKey) {
    throw new Error("未配置语音转写服务密钥 (COMPANION_DASHSCOPE_API_KEY)");
  }
  if (pcmOrWav.byteLength < 3_200) {
    return { text: "", model: "qwen3-asr-flash", latencyMs: 0 };
  }
  if (pcmOrWav.byteLength > 10 * 1024 * 1024) {
    throw new Error("单次语音超过 10MB 上限");
  }

  const start = Date.now();
  const wav = wrapPcmAsWav(pcmOrWav, 16000, 1, 16);
  const wavB64 = Buffer.from(wav.buffer, wav.byteOffset, wav.byteLength).toString("base64");

  const timeoutSignal = AbortSignal.timeout(20_000);
  const combinedSignal = signal ? AbortSignal.any([signal, timeoutSignal]) : timeoutSignal;
  const res = await fetch("https://dashscope.aliyuncs.com/compatible-mode/v1/chat/completions", {
    method: "POST",
    headers: {
      "content-type": "application/json",
      Authorization: `Bearer ${config.dashscopeApiKey}`,
    },
    body: JSON.stringify({
      model: "qwen3-asr-flash",
      messages: [
        {
          role: "user",
          content: [
            {
              type: "input_audio",
              input_audio: { data: `data:audio/wav;base64,${wavB64}` },
            },
          ],
        },
      ],
    }),
    signal: combinedSignal,
  });

  const latencyMs = Date.now() - start;
  if (!res.ok) {
    const errText = await res.text().catch(() => "");
    throw new Error(`语音识别服务异常 (HTTP ${res.status}): ${errText.slice(0, 140)}`);
  }
  const j = (await res.json()) as any;
  const rawText = String(j?.choices?.[0]?.message?.content || "").trim();
  const text = ASR_NOISE_ONLY.test(rawText) ? "" : rawText;
  return { text, model: "qwen3-asr-flash", latencyMs };
}

function matchPendingCommandConfirm(transcript: string): "send" | "cancel" | null {
  const normalized = transcript.replace(/[\s。！？!?，,、；;：:.~～]+/g, "").toLowerCase();
  if (!normalized || normalized.length > 12) return null;
  if (
    /^(发|发吧|发送|发送吧|发出去|确认|确认发送|好|好的|可以|行|就这样|就这么发|执行|执行吧|立刻发|直接发|ok|yes|send)$/i.test(
      normalized
    )
  ) {
    return "send";
  }
  if (/^(取消|算了|别发|不要发|不发了|放弃|cancel|no)$/i.test(normalized)) {
    return "cancel";
  }
  return null;
}

export interface LiveVoiceTurnInput {
  audioBase64?: string;
  transcript?: string;
  mode?: "auto" | "qa" | "command";
  listenMode?: "auto" | "verified" | "manual";
  threadTitle?: string;
  projectTitle?: string;
  pendingRequest?: string;
  pendingInstruction?: string;
  messages?: VoiceSessionMessage[];
  history?: VoiceSessionMessage[];
}

const INSTRUCTION_DELIMITER = "---INSTRUCTION---";

export function createLiveVoiceTurnEventStream(
  config: CompanionConfig,
  store: CompanionStore,
  username: string,
  input: LiveVoiceTurnInput,
  signal?: AbortSignal
): ReadableStream<Uint8Array> {
  const encoder = new TextEncoder();
  const sse = (obj: Record<string, unknown>) => encoder.encode(`data: ${JSON.stringify(obj)}\n\n`);

  return new ReadableStream<Uint8Array>({
    async start(controller) {
      const safeEnqueue = (chunk: Uint8Array) => {
        try {
          controller.enqueue(chunk);
        } catch {}
      };
      const safeClose = () => {
        try {
          controller.close();
        } catch {}
      };

      try {
        let transcript = String(input.transcript || "").trim();
        const mode = input.mode === "qa" || input.mode === "command" ? input.mode : "auto";
        const listenMode =
          input.listenMode === "verified" || input.listenMode === "manual"
            ? input.listenMode
            : "auto";

        if (!transcript && input.audioBase64) {
          const audioBytes = new Uint8Array(Buffer.from(input.audioBase64, "base64"));
          // Strip 44-byte WAV header for CAM++ raw PCM if present
          const pcmBytes =
            audioBytes.byteLength > 44 &&
            audioBytes[0] === 0x52 &&
            audioBytes[1] === 0x49 &&
            audioBytes[2] === 0x46 &&
            audioBytes[3] === 0x46
              ? audioBytes.subarray(44)
              : audioBytes;

          if (listenMode === "verified") {
            const vp = await verifySpeakerVoiceprint(config, store, username, pcmBytes, signal);
            if (!vp.ok) {
              safeEnqueue(
                sse({
                  type: "ignored",
                  reason: "voiceprint_mismatch",
                  score: vp.score ?? null,
                })
              );
              safeEnqueue(sse({ type: "done" }));
              safeClose();
              return;
            }
          }

          const asr = await transcribeAudioPcm(config, audioBytes, signal);
          transcript = asr.text;
          if (!transcript) {
            safeEnqueue(sse({ type: "ignored", reason: "no_speech" }));
            safeEnqueue(sse({ type: "done" }));
            safeClose();
            return;
          }
          safeEnqueue(
            sse({
              type: "transcript",
              text: transcript,
              asrModel: asr.model,
              asrMs: asr.latencyMs,
            })
          );
        }

        if (!transcript) {
          safeEnqueue(sse({ type: "ignored", reason: "no_speech" }));
          safeEnqueue(sse({ type: "done" }));
          safeClose();
          return;
        }

        // Voice confirmation shortcut when an instruction draft is waiting to be sent
        if (input.pendingInstruction && input.pendingInstruction.trim()) {
          const confirm = matchPendingCommandConfirm(transcript);
          if (confirm) {
            const spokenReply =
              confirm === "send" ? "好的，正在发送这条指令。" : "好的，已取消这条指令。";
            safeEnqueue(sse({ type: "confirm_command", action: confirm, spokenReply }));
            safeEnqueue(sse({ type: "speech_delta", delta: spokenReply }));
            safeEnqueue(sse({ type: "done", model: "shortcut" }));
            safeClose();
            return;
          }
        }

        // Primary conversation brain: cx2cc gpt-6-luna (streaming)
        const endpointBase = config.digestApiUrl || config.voiceQaApiUrl;
        const apiKey = config.digestApiKey || config.voiceQaApiKey;
        const model = config.digestModel || config.voiceQaModel || "gpt-6-luna";
        if (!endpointBase || !apiKey) {
          if (mode === "command") {
            const fallbackReply = "已整理好指令，确认后即可发送。";
            safeEnqueue(sse({ type: "intent", intent: "command" }));
            safeEnqueue(sse({ type: "speech_delta", delta: fallbackReply }));
            safeEnqueue(
              sse({
                type: "result",
                intent: "command",
                spokenReply: fallbackReply,
                instruction: transcript,
                model: "fallback",
              })
            );
            safeEnqueue(sse({ type: "done", model: "fallback" }));
            safeClose();
            return;
          }
          throw new Error("未配置 cx2cc 对话模型接口");
        }

        const recentMessages = Array.isArray(input.messages)
          ? input.messages
              .slice(-10)
              .map((m) => ({
                role: m.role === "user" ? "user" : "assistant",
                text: String(m.text || "").trim().slice(0, 1200),
              }))
              .filter((m) => m.text.length > 0)
          : [];

        const voiceHistory = Array.isArray(input.history)
          ? input.history
              .slice(-8)
              .map((m) => ({
                role: m.role === "user" ? "user" : "assistant",
                content: String(m.text || "").trim().slice(0, 500),
              }))
              .filter((m) => m.content.length > 0)
          : [];

        const sessionContext = {
          projectTitle: String(input.projectTitle || "").trim().slice(0, 120) || undefined,
          threadTitle: String(input.threadTitle || "").trim().slice(0, 160) || undefined,
          pendingRequest: String(input.pendingRequest || "").trim().slice(0, 400) || undefined,
          recentMessages,
        };

        const modeRule =
          mode === "qa"
            ? "当前为【语音问答】模式：第一行必须输出 [QA]，不要输出 ---INSTRUCTION---。"
            : mode === "command"
              ? "当前为【语音指令】模式：第一行必须输出 [CMD]，第二行起用 45 字以内口语复述核心动作提示用户确认发送，然后另起一行输出 ---INSTRUCTION---，其后输出整理好的完整中文/技术指令。"
              : "当前为【智能】模式：询问当前会话进度、结论、报错原因、解释改动或普通问答时第一行输出 [QA]；给编程助手下达编码、修改、排查、构建、提交或继续执行的新指令时第一行输出 [CMD]，先用 45 字以内口语复述动作提示确认，再另起一行输出 ---INSTRUCTION--- 和整理后的完整指令。";

        const systemPrompt = [
          "你是 Hapi Code 实时语音助手，同时负责会话进度问答和整理发给编程助手的指令。",
          modeRule,
          "严格输出格式：",
          "1. 第一行只能是 [QA] 或 [CMD]。",
          "2. 第二行开始是直接朗读给用户听的口语化中文回复：问答不超过 140 字，指令复述不超过 45 字；不要使用 Markdown 符号、代码块、列表编号、文件路径符号或 URL；不要提模型名称。",
          "3. 只有 [CMD] 时，在口语复述后另起一行写 ---INSTRUCTION---，下一行开始写直接发给编程助手的规范指令（保留用户的限制条件，去掉“帮我跟它说”之类转述）。",
          `当前编码会话上下文：\n${JSON.stringify(sessionContext)}`,
        ].join("\n");

        const timeoutSignal = AbortSignal.timeout(30_000);
        const combinedSignal = signal ? AbortSignal.any([signal, timeoutSignal]) : timeoutSignal;
        const res = await fetch(`${endpointBase.replace(/\/+$/, "")}/chat/completions`, {
          method: "POST",
          headers: { "content-type": "application/json", Authorization: `Bearer ${apiKey}` },
          body: JSON.stringify({
            model,
            temperature: 0.25,
            stream: true,
            messages: [
              { role: "system", content: systemPrompt },
              ...voiceHistory,
              { role: "user", content: transcript },
            ],
          }),
          signal: combinedSignal,
        });

        if (!res.ok || !res.body) {
          const errText = await res.text().catch(() => "");
          throw new Error(`gpt-6-luna 响应失败 (HTTP ${res.status}): ${errText.slice(0, 120)}`);
        }

        const reader = res.body.getReader();
        const decoder = new TextDecoder();
        let lineBuf = "";
        let stage: "header" | "spoken" | "instruction" = "header";
        let headerBuf = "";
        let intent: "qa" | "command" = mode === "command" ? "command" : "qa";
        let spokenPending = "";
        let spokenAll = "";
        let instructionAll = "";

        const sanitizeSpeech = (s: string) => s.replace(/[*_`#~|]+/g, "");

        const emitSpokenChunk = (chunk: string) => {
          const clean = sanitizeSpeech(chunk);
          if (!clean) return;
          spokenAll += clean;
          safeEnqueue(sse({ type: "speech_delta", delta: clean }));
        };

        const processSpokenBuffer = (flushAll: boolean) => {
          if (intent === "qa") {
            if (spokenPending) {
              emitSpokenChunk(spokenPending);
              spokenPending = "";
            }
            return;
          }
          const delimIdx = spokenPending.indexOf(INSTRUCTION_DELIMITER);
          if (delimIdx >= 0) {
            const before = spokenPending.slice(0, delimIdx).trimEnd();
            const after = spokenPending.slice(delimIdx + INSTRUCTION_DELIMITER.length);
            if (before) emitSpokenChunk(before);
            instructionAll += after;
            spokenPending = "";
            stage = "instruction";
            return;
          }
          if (flushAll) {
            if (spokenPending) {
              emitSpokenChunk(spokenPending);
              spokenPending = "";
            }
            return;
          }
          // Hold back tail to prevent splitting ---INSTRUCTION--- across chunks
          const keepTail = INSTRUCTION_DELIMITER.length + 2;
          if (spokenPending.length > keepTail) {
            const safePart = spokenPending.slice(0, spokenPending.length - keepTail);
            spokenPending = spokenPending.slice(spokenPending.length - keepTail);
            emitSpokenChunk(safePart);
          }
        };

        const feedDelta = (delta: string) => {
          if (stage === "instruction") {
            instructionAll += delta;
            return;
          }
          if (stage === "header") {
            headerBuf += delta;
            const trimmedStart = headerBuf.trimStart();
            if (trimmedStart.startsWith("[QA]") || trimmedStart.startsWith("[CMD]")) {
              const isCmd = trimmedStart.startsWith("[CMD]");
              intent = mode === "qa" ? "qa" : mode === "command" ? "command" : isCmd ? "command" : "qa";
              safeEnqueue(sse({ type: "intent", intent }));
              const afterTag = trimmedStart.slice(isCmd ? 5 : 4).replace(/^\r?\n+/, "");
              stage = "spoken";
              headerBuf = "";
              if (afterTag) {
                spokenPending += afterTag;
                processSpokenBuffer(false);
              }
              return;
            }
            // If model didn't emit a bracket tag within first 10 chars, treat as direct spoken reply
            if (trimmedStart.length >= 10 || (trimmedStart.length > 0 && !trimmedStart.startsWith("["))) {
              intent = mode === "command" ? "command" : "qa";
              safeEnqueue(sse({ type: "intent", intent }));
              stage = "spoken";
              spokenPending += headerBuf;
              headerBuf = "";
              processSpokenBuffer(false);
            }
            return;
          }
          spokenPending += delta;
          processSpokenBuffer(false);
        };

        while (true) {
          const { done, value } = await reader.read();
          if (done) break;
          lineBuf += decoder.decode(value, { stream: true });
          const lines = lineBuf.split(/\r?\n/);
          lineBuf = lines.pop() ?? "";
          for (const line of lines) {
            const trimmed = line.trim();
            if (!trimmed.startsWith("data:")) continue;
            const payload = trimmed.slice(5).trim();
            if (!payload || payload === "[DONE]") continue;
            try {
              const parsed = JSON.parse(payload) as any;
              const delta = String(parsed?.choices?.[0]?.delta?.content || "");
              if (delta) feedDelta(delta);
            } catch {}
          }
        }

        if (stage === "header" && headerBuf.trim()) {
          intent = mode === "command" ? "command" : "qa";
          safeEnqueue(sse({ type: "intent", intent }));
          stage = "spoken";
          spokenPending = headerBuf;
          headerBuf = "";
        }
        if (stage === "spoken") {
          processSpokenBuffer(true);
        }

        const finalSpoken =
          spokenAll.trim() ||
          (intent === "command" ? "已整理好指令，确认后即可发送。" : "暂时没有获取到明确回答。");
        const finalInstruction =
          intent === "command" ? instructionAll.trim() || transcript : undefined;

        safeEnqueue(
          sse({
            type: "result",
            intent,
            spokenReply: finalSpoken,
            ...(finalInstruction ? { instruction: finalInstruction } : {}),
            model,
          })
        );
        safeEnqueue(sse({ type: "done", model }));
        safeClose();
      } catch (err: any) {
        if (!signal?.aborted) {
          safeEnqueue(sse({ type: "error", error: String(err?.message || err || "语音处理失败") }));
          safeEnqueue(sse({ type: "done" }));
        }
        safeClose();
      }
    },
  });
}
