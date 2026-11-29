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
  | "summarize"
  | "session-assist"
  | "qa";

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
