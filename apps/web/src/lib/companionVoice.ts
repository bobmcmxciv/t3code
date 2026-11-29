/* oxlint-disable t3code/no-untranslated-copy -- Chinese-only Companion G14 voice assistant runtime */
import {
  cleanTextForVoiceSpeech,
  resolveCompanionVoiceApiUrl,
  type CompanionVoiceAssistRequest,
  type CompanionVoiceAssistResponse,
  type CompanionVoiceCatalog,
  type CompanionVoiceSummarizeResponse,
} from "@t3tools/shared/companionVoice";
import { useSyncExternalStore } from "react";

export type G14SpeechStatus = "idle" | "summarizing" | "synthesizing" | "speaking" | "error";

export interface G14VoiceSnapshot {
  readonly status: G14SpeechStatus;
  readonly activeId: string | null;
  readonly error: string | null;
  readonly authRequired: boolean;
  readonly catalog: CompanionVoiceCatalog | null;
  readonly catalogLoading: boolean;
  readonly selectedVoice: string;
  readonly autoSpeak: boolean;
}

const STORAGE_VOICE_KEY = "hapi_g14_voice_id";
const STORAGE_AUTO_SPEAK_KEY = "hapi_g14_auto_speak";

function readStorage(key: string): string | null {
  try {
    return typeof window !== "undefined" ? window.localStorage.getItem(key) : null;
  } catch {
    return null;
  }
}

function writeStorage(key: string, value: string): void {
  try {
    if (typeof window !== "undefined") {
      window.localStorage.setItem(key, value);
    }
  } catch {}
}

function voiceUrl(
  endpoint: "catalog" | "preferences" | "tts" | "summarize" | "session-assist" | "qa",
): string | null {
  return resolveCompanionVoiceApiUrl(
    endpoint,
    typeof window !== "undefined" ? window.location.origin : null,
    (import.meta.env.VITE_COMPANION_ORIGIN as string | undefined) ?? null,
  );
}

class G14VoiceController {
  private snapshot: G14VoiceSnapshot = {
    status: "idle",
    activeId: null,
    error: null,
    authRequired: false,
    catalog: null,
    catalogLoading: false,
    selectedVoice: readStorage(STORAGE_VOICE_KEY) || "typhon",
    autoSpeak: readStorage(STORAGE_AUTO_SPEAK_KEY) === "1",
  };

  private listeners = new Set<() => void>();
  private abortController: AbortController | null = null;
  private activeAudio: HTMLAudioElement | null = null;
  private activeObjectUrl: string | null = null;
  private catalogPromise: Promise<CompanionVoiceCatalog | null> | null = null;

  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  };

  getSnapshot = (): G14VoiceSnapshot => this.snapshot;

  private update(patch: Partial<G14VoiceSnapshot>): void {
    this.snapshot = { ...this.snapshot, ...patch };
    for (const listener of this.listeners) {
      listener();
    }
  }

  private cleanupAudio(): void {
    if (this.activeAudio) {
      try {
        this.activeAudio.onended = null;
        this.activeAudio.onerror = null;
        this.activeAudio.pause();
        this.activeAudio.src = "";
      } catch {}
      this.activeAudio = null;
    }
    if (this.activeObjectUrl) {
      try {
        URL.revokeObjectURL(this.activeObjectUrl);
      } catch {}
      this.activeObjectUrl = null;
    }
  }

  stop(): void {
    if (this.abortController) {
      this.abortController.abort();
      this.abortController = null;
    }
    this.cleanupAudio();
    this.update({ status: "idle", activeId: null });
  }

  setAutoSpeak(enabled: boolean): void {
    writeStorage(STORAGE_AUTO_SPEAK_KEY, enabled ? "1" : "0");
    this.update({ autoSpeak: enabled });
  }

  async setSelectedVoice(voiceId: string): Promise<void> {
    const clean = voiceId.trim();
    if (!clean) return;
    writeStorage(STORAGE_VOICE_KEY, clean);
    this.update({ selectedVoice: clean });
    const url = voiceUrl("preferences");
    if (!url) return;
    try {
      await fetch(url, {
        method: "POST",
        credentials: "include",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ defaultVoice: clean }),
      });
    } catch {}
  }

  async loadCatalog(force = false): Promise<CompanionVoiceCatalog | null> {
    if (!force && this.snapshot.catalog) return this.snapshot.catalog;
    if (!force && this.catalogPromise) return this.catalogPromise;
    const base = voiceUrl("catalog");
    if (!base) {
      this.update({ error: "未配置 Companion 节点面板地址", catalogLoading: false });
      return null;
    }
    const url = force ? `${base}?refresh=1` : base;
    this.update({ catalogLoading: true, error: null });
    this.catalogPromise = (async () => {
      try {
        const res = await fetch(url, { credentials: "include" });
        if (res.status === 401 || res.status === 403) {
          this.update({
            catalogLoading: false,
            authRequired: true,
            error: "请先在「节点与状态」登录管理员账号以启用 G14 语音",
          });
          return null;
        }
        if (!res.ok) {
          this.update({
            catalogLoading: false,
            error: `获取 G14 声线列表失败 (HTTP ${res.status})`,
          });
          return null;
        }
        const data = (await res.json()) as CompanionVoiceCatalog;
        const storedVoice = readStorage(STORAGE_VOICE_KEY);
        const nextVoice =
          storedVoice && data.voices.some((v) => v.id === storedVoice)
            ? storedVoice
            : data.defaultVoice || this.snapshot.selectedVoice || "typhon";
        writeStorage(STORAGE_VOICE_KEY, nextVoice);
        this.update({
          catalog: data,
          catalogLoading: false,
          authRequired: false,
          selectedVoice: nextVoice,
          error: data.online ? null : `G14 语音服务离线 (${data.status})`,
        });
        return data;
      } catch (err) {
        this.update({
          catalogLoading: false,
          error: err instanceof Error ? err.message : "连接 G14 语音网关失败",
        });
        return null;
      } finally {
        this.catalogPromise = null;
      }
    })();
    return this.catalogPromise;
  }

  async speak(
    id: string,
    rawText: string,
    options?: { readonly summarize?: boolean; readonly voice?: string },
  ): Promise<void> {
    const trimmed = rawText.trim();
    if (!trimmed) return;

    // Toggle off if tapping the currently active message
    if (this.snapshot.activeId === id && this.snapshot.status !== "idle" && this.snapshot.status !== "error") {
      this.stop();
      return;
    }

    this.stop();
    const controller = new AbortController();
    this.abortController = controller;
    const voice = options?.voice || this.snapshot.selectedVoice || "typhon";

    try {
      let spokenText = trimmed;
      if (options?.summarize !== false) {
        this.update({ status: "summarizing", activeId: id, error: null });
        const sumUrl = voiceUrl("summarize");
        if (sumUrl) {
          const sumRes = await fetch(sumUrl, {
            method: "POST",
            credentials: "include",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({ text: trimmed, maxChars: 220 }),
            signal: controller.signal,
          });
          if (sumRes.status === 401 || sumRes.status === 403) {
            this.update({
              status: "error",
              activeId: null,
              authRequired: true,
              error: "请先在「节点与状态」登录管理员账号以启用 G14 语音播报",
            });
            return;
          }
          if (sumRes.ok) {
            const sumData = (await sumRes.json()) as CompanionVoiceSummarizeResponse;
            if (sumData.summary?.trim()) {
              spokenText = sumData.summary.trim();
            }
          } else {
            spokenText = cleanTextForVoiceSpeech(trimmed, 220) || trimmed.slice(0, 220);
          }
        } else {
          spokenText = cleanTextForVoiceSpeech(trimmed, 220) || trimmed.slice(0, 220);
        }
      }

      if (controller.signal.aborted) return;
      const ttsUrl = voiceUrl("tts");
      if (!ttsUrl) {
        this.update({ status: "error", activeId: null, error: "未配置 Companion 语音地址" });
        return;
      }

      this.update({ status: "synthesizing", activeId: id, error: null });
      const ttsRes = await fetch(ttsUrl, {
        method: "POST",
        credentials: "include",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ text: spokenText, voice }),
        signal: controller.signal,
      });

      if (ttsRes.status === 401 || ttsRes.status === 403) {
        this.update({
          status: "error",
          activeId: null,
          authRequired: true,
          error: "请先在「节点与状态」登录管理员账号以启用 G14 语音播报",
        });
        return;
      }
      if (!ttsRes.ok) {
        const errBody = (await ttsRes.json().catch(() => ({}))) as { error?: string };
        this.update({
          status: "error",
          activeId: null,
          error: errBody.error || `G14 语音合成失败 (HTTP ${ttsRes.status})`,
        });
        return;
      }

      const wavBlob = await ttsRes.blob();
      if (controller.signal.aborted) return;

      const objectUrl = URL.createObjectURL(wavBlob);
      const audio = new Audio(objectUrl);
      this.activeObjectUrl = objectUrl;
      this.activeAudio = audio;

      this.update({ status: "speaking", activeId: id, authRequired: false, error: null });

      await new Promise<void>((resolve, reject) => {
        audio.onended = () => {
          this.cleanupAudio();
          if (this.snapshot.activeId === id) {
            this.update({ status: "idle", activeId: null });
          }
          resolve();
        };
        audio.onerror = () => {
          this.cleanupAudio();
          reject(new Error("浏览器播放 G14 音频失败"));
        };
        const playPromise = audio.play();
        if (playPromise && typeof playPromise.then === "function") {
          playPromise.catch(reject);
        }
      });
    } catch (err) {
      if (controller.signal.aborted) return;
      this.cleanupAudio();
      this.update({
        status: "error",
        activeId: null,
        error: err instanceof Error ? err.message : "G14 语音播报失败",
      });
    } finally {
      if (this.abortController === controller) {
        this.abortController = null;
      }
    }
  }

  async requestSessionAssist(
    payload: CompanionVoiceAssistRequest,
  ): Promise<CompanionVoiceAssistResponse> {
    const url = voiceUrl("session-assist");
    if (!url) {
      throw new Error("未配置 Companion 语音地址");
    }
    const res = await fetch(url, {
      method: "POST",
      credentials: "include",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(payload),
    });
    if (res.status === 401 || res.status === 403) {
      this.update({ authRequired: true });
      throw new Error("请先在「节点与状态」登录管理员账号以启用 G14 语音助手");
    }
    const data = (await res.json().catch(() => ({}))) as CompanionVoiceAssistResponse & {
      error?: string;
    };
    if (!res.ok || !data.ok) {
      throw new Error(data.error || `语音助手请求失败 (HTTP ${res.status})`);
    }
    return data;
  }
}

export const g14VoiceController = new G14VoiceController();

export function useG14VoiceState(): G14VoiceSnapshot {
  return useSyncExternalStore(g14VoiceController.subscribe, g14VoiceController.getSnapshot);
}
