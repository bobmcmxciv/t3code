import { resolveCompanionOrigin } from "./companionSubscriptions.ts";

export interface CompanionVoiceEntry {
  readonly id: string;
  readonly name: string;
  readonly subtitle?: string;
}

export interface CompanionVoiceCatalog {
  readonly online: boolean;
  readonly status: string;
  readonly latencyMs: number;
  readonly engine?: string;
  readonly device?: string;
  readonly sampleRate: number;
  readonly defaultVoice: string;
  readonly voices: readonly CompanionVoiceEntry[];
  readonly voiceQaReady: boolean;
  readonly qwenRealtimeReady: boolean;
}

export type CompanionVoiceAssistMode = "auto" | "qa" | "command";

export interface CompanionVoiceSessionMessage {
  readonly role: "user" | "assistant";
  readonly text: string;
}

export interface CompanionVoiceAssistRequest {
  readonly transcript: string;
  readonly mode?: CompanionVoiceAssistMode;
  readonly threadTitle?: string;
  readonly projectTitle?: string;
  readonly messages?: readonly CompanionVoiceSessionMessage[];
  readonly pendingRequest?: string;
}

export interface CompanionVoiceAssistResponse {
  readonly ok: boolean;
  readonly intent: "qa" | "command";
  readonly spokenReply: string;
  readonly instruction?: string;
  readonly model: string;
}

export interface CompanionVoiceSummarizeResponse {
  readonly ok: boolean;
  readonly summary: string;
  readonly usedLlm: boolean;
  readonly model: string;
}

export type CompanionVoiceEndpoint =
  | "catalog"
  | "preferences"
  | "tts"
  | "tts-stream"
  | "summarize"
  | "summarize-stream"
  | "session-assist"
  | "local-models"
  | "qa";

export type LocalTtsEngineMode = "auto" | "local" | "remote";

export interface LocalTtsSpeakerOption {
  readonly id: number;
  readonly code: string;
  readonly name: string;
  readonly lang: "zh" | "en";
  readonly gender: "female" | "male";
}

export interface LocalTtsModelDescriptor {
  readonly id: string;
  readonly name: string;
  readonly description: string;
  readonly engine: "kokoro";
  readonly version: string;
  readonly sampleRate: number;
  readonly numSpeakers: number;
  readonly defaultSpeakerId: number;
  readonly available: boolean;
  readonly sizeBytes: number;
  readonly sha256: string;
  readonly downloadUrl: string;
  readonly speakers: readonly LocalTtsSpeakerOption[];
}

export const DEFAULT_LOCAL_TTS_MODEL_ID = "kokoro-int8-multi-lang-v1_1";
export const DEFAULT_LOCAL_TTS_SPEAKER_ID = 3;
export const DEFAULT_LOCAL_TTS_SPEED = 1.05;

export const KOKORO_V1_1_DEFAULT_SPEAKERS: readonly LocalTtsSpeakerOption[] = [
  { id: 3, code: "zf_001", name: "清岚女声 (zf_001)", lang: "zh", gender: "female" },
  { id: 4, code: "zf_002", name: "柔和女声 (zf_002)", lang: "zh", gender: "female" },
  { id: 5, code: "zf_003", name: "知性女声 (zf_003)", lang: "zh", gender: "female" },
  { id: 6, code: "zf_004", name: "轻快女声 (zf_004)", lang: "zh", gender: "female" },
  { id: 10, code: "zf_008", name: "温润女声 (zf_008)", lang: "zh", gender: "female" },
  { id: 58, code: "zm_009", name: "沉稳男声 (zm_009)", lang: "zh", gender: "male" },
  { id: 59, code: "zm_010", name: "清朗男声 (zm_010)", lang: "zh", gender: "male" },
  { id: 60, code: "zm_011", name: "自然男声 (zm_011)", lang: "zh", gender: "male" },
  { id: 0, code: "af_maple", name: "Maple (English Female)", lang: "en", gender: "female" },
  { id: 2, code: "bf_vale", name: "Vale (British Female)", lang: "en", gender: "female" },
];

export type HybridTtsAttempt = "remote" | "local";

/**
 * Decides the ordered TTS engines to try based on user engine mode, local model readiness,
 * and known remote G14 availability.
 */
export function resolveHybridTtsOrder(input: {
  readonly engineMode: LocalTtsEngineMode;
  readonly localNativeAvailable: boolean;
  readonly localModelInstalled: boolean;
  readonly remoteKnownOffline?: boolean;
  readonly remoteAuthRequired?: boolean;
}): readonly HybridTtsAttempt[] {
  const canUseLocal = input.localNativeAvailable && input.localModelInstalled;
  if (input.engineMode === "local") {
    return canUseLocal ? ["local"] : [];
  }
  if (input.engineMode === "remote") {
    return ["remote"];
  }
  // auto (hybrid): prefer local immediately when G14 is already known unavailable and local model is ready;
  // otherwise try G14 remote first with automatic fallback to local offline neural TTS on any network/gateway failure.
  if (canUseLocal && (input.remoteKnownOffline || input.remoteAuthRequired)) {
    return ["local", "remote"];
  }
  return canUseLocal ? ["remote", "local"] : ["remote"];
}

export function resolveCompanionVoiceApiUrl(
  endpoint: CompanionVoiceEndpoint,
  currentOrigin?: string | null,
  configuredOrigin?: string | null,
): string | null {
  const baseOrigin = resolveCompanionOrigin(currentOrigin, configuredOrigin);
  return baseOrigin ? `${baseOrigin}/_portal/api/voice/${endpoint}` : null;
}

export function cleanTextForVoiceSpeech(raw: string, maxChars = 260): string {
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

export function selectRecentVoiceSessionMessages(
  messages: ReadonlyArray<{ readonly role: string; readonly text?: string | null }>,
  limit = 8,
  maxCharsPerMessage = 1000,
): CompanionVoiceSessionMessage[] {
  const out: CompanionVoiceSessionMessage[] = [];
  for (let i = messages.length - 1; i >= 0 && out.length < limit; i -= 1) {
    const item = messages[i];
    if (!item || (item.role !== "user" && item.role !== "assistant")) continue;
    const trimmed = (item.text ?? "").trim();
    if (!trimmed) continue;
    out.push({
      role: item.role,
      text: trimmed.length > maxCharsPerMessage ? trimmed.slice(0, maxCharsPerMessage) : trimmed,
    });
  }
  return out.reverse();
}

const SPEECH_SENTENCE_END = /[。！？!?；;\n]/;
const SPEECH_SOFT_BREAK = /[，,：:]/;
const SPEECH_SOFT_BREAK_MIN_BUFFER = 24;
const SPEECH_SOFT_BREAK_MIN_PREFIX = 8;
const SPEECH_PUNCT_ONLY = /^[\s。！？!?；;，,、：:.\-—…“”"'‘’()（）[\]【】]+$/;

export function isSpeakableSpeechSegment(text: string): boolean {
  const trimmed = text.trim();
  return trimmed.length > 0 && !SPEECH_PUNCT_ONLY.test(trimmed);
}

/**
 * Incrementally groups streaming text deltas into natural spoken sentences so TTS playback
 * can begin on the very first clause without waiting for the entire response to finish.
 */
export class SpeechSentenceAccumulator {
  private buffer = "";

  push(delta: string): string[] {
    if (!delta) return [];
    this.buffer += delta;
    const ready: string[] = [];
    for (;;) {
      const idx = this.findCutIndex(this.buffer);
      if (idx === -1) break;
      const segment = this.buffer.slice(0, idx + 1).trim();
      this.buffer = this.buffer.slice(idx + 1);
      if (isSpeakableSpeechSegment(segment)) {
        ready.push(segment);
      }
    }
    return ready;
  }

  flush(): string[] {
    const rest = this.buffer.trim();
    this.buffer = "";
    return isSpeakableSpeechSegment(rest) ? [rest] : [];
  }

  private findCutIndex(text: string): number {
    const hardIdx = text.search(SPEECH_SENTENCE_END);
    if (hardIdx !== -1) return hardIdx;
    if (text.length >= SPEECH_SOFT_BREAK_MIN_BUFFER) {
      const softIdx = text.search(SPEECH_SOFT_BREAK);
      if (softIdx >= SPEECH_SOFT_BREAK_MIN_PREFIX) return softIdx;
    }
    return -1;
  }
}

export function splitTextIntoSpeechSentences(text: string): string[] {
  const acc = new SpeechSentenceAccumulator();
  return [...acc.push(text), ...acc.flush()];
}
