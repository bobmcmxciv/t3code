/* oxlint-disable t3code/no-untranslated-copy -- Chinese-only Companion G14 voice runtime for Mobile */
import { DEFAULT_COMPANION_PUBLIC_ORIGIN } from "@t3tools/shared/companionSubscriptions";
import {
  cleanTextForVoiceSpeech,
  resolveCompanionVoiceApiUrl,
  type CompanionVoiceAssistRequest,
  type CompanionVoiceAssistResponse,
  type CompanionVoiceCatalog,
  type CompanionVoiceSummarizeResponse,
} from "@t3tools/shared/companionVoice";
import { createAudioPlayer, type AudioPlayer, type AudioStatus } from "expo-audio";
import type { File as ExpoFile } from "expo-file-system";
import { useSyncExternalStore } from "react";

import { createAudioPlaybackSession, disposeAudioPlayer } from "../../lib/audioSession";

export type MobileG14SpeechStatus = "idle" | "summarizing" | "synthesizing" | "speaking" | "error";

export interface MobileG14VoiceSnapshot {
  readonly status: MobileG14SpeechStatus;
  readonly activeId: string | null;
  readonly error: string | null;
  readonly authRequired: boolean;
  readonly catalog: CompanionVoiceCatalog | null;
  readonly catalogLoading: boolean;
  readonly selectedVoice: string;
  readonly autoSpeak: boolean;
}

function mobileVoiceUrl(
  endpoint: "catalog" | "preferences" | "tts" | "summarize" | "session-assist" | "qa",
): string | null {
  const configured =
    process.env.EXPO_PUBLIC_COMPANION_ORIGIN?.trim() || DEFAULT_COMPANION_PUBLIC_ORIGIN;
  return resolveCompanionVoiceApiUrl(endpoint, null, configured);
}

class MobileG14VoiceController {
  private snapshot: MobileG14VoiceSnapshot = {
    status: "idle",
    activeId: null,
    error: null,
    authRequired: false,
    catalog: null,
    catalogLoading: false,
    selectedVoice: "typhon",
    autoSpeak: false,
  };

  private listeners = new Set<() => void>();
  private abortController: AbortController | null = null;
  private activePlayer: AudioPlayer | null = null;
  private activePlayback: ReturnType<typeof createAudioPlaybackSession> | null = null;
  private activeSubscription: { remove(): void } | null = null;
  private activeTempFile: ExpoFile | null = null;
  private catalogPromise: Promise<CompanionVoiceCatalog | null> | null = null;

  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  };

  getSnapshot = (): MobileG14VoiceSnapshot => this.snapshot;

  private update(patch: Partial<MobileG14VoiceSnapshot>): void {
    this.snapshot = { ...this.snapshot, ...patch };
    for (const listener of this.listeners) {
      listener();
    }
  }

  private cleanupPlayback(): void {
    if (this.activeSubscription) {
      try {
        this.activeSubscription.remove();
      } catch {}
      this.activeSubscription = null;
    }
    if (this.activePlayback) {
      try {
        this.activePlayback.pause();
      } catch {}
      this.activePlayback = null;
    }
    if (this.activePlayer) {
      disposeAudioPlayer(this.activePlayer);
      this.activePlayer = null;
    }
    if (this.activeTempFile) {
      try {
        this.activeTempFile.delete();
      } catch {}
      this.activeTempFile = null;
    }
  }

  stop(): void {
    if (this.abortController) {
      this.abortController.abort();
      this.abortController = null;
    }
    this.cleanupPlayback();
    this.update({ status: "idle", activeId: null });
  }

  setAutoSpeak(enabled: boolean): void {
    this.update({ autoSpeak: enabled });
  }

  async setSelectedVoice(voiceId: string): Promise<void> {
    const clean = voiceId.trim();
    if (!clean) return;
    this.update({ selectedVoice: clean });
    const url = mobileVoiceUrl("preferences");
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
    const base = mobileVoiceUrl("catalog");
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
        this.update({
          catalog: data,
          catalogLoading: false,
          authRequired: false,
          selectedVoice: data.defaultVoice || this.snapshot.selectedVoice || "typhon",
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

    if (
      this.snapshot.activeId === id &&
      this.snapshot.status !== "idle" &&
      this.snapshot.status !== "error"
    ) {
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
        const sumUrl = mobileVoiceUrl("summarize");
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
      const ttsUrl = mobileVoiceUrl("tts");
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

      const wavBytes = new Uint8Array(await ttsRes.arrayBuffer());
      if (controller.signal.aborted) return;

      const { File, Paths } = await import("expo-file-system");
      const tempFile = new File(Paths.cache, `g14-tts-${Date.now()}.wav`);
      tempFile.write(wavBytes);
      this.activeTempFile = tempFile;

      const player = createAudioPlayer(tempFile.uri, { updateInterval: 250 });
      const playback = createAudioPlaybackSession(player);
      this.activePlayer = player;
      this.activePlayback = playback;

      this.update({ status: "speaking", activeId: id, authRequired: false, error: null });

      await new Promise<void>((resolve, reject) => {
        let settled = false;
        const finish = (err?: Error) => {
          if (settled) return;
          settled = true;
          this.cleanupPlayback();
          if (this.snapshot.activeId === id) {
            this.update(
              err
                ? { status: "error", activeId: null, error: err.message }
                : { status: "idle", activeId: null },
            );
          }
          if (err) reject(err);
          else resolve();
        };

        this.activeSubscription = player.addListener(
          "playbackStatusUpdate",
          (status: AudioStatus) => {
            if (status.didJustFinish) {
              finish();
            } else if (status.playbackState === "failed") {
              finish(new Error("设备播放 G14 音频失败"));
            }
          },
        );

        void playback.play().catch((playErr: unknown) => {
          finish(playErr instanceof Error ? playErr : new Error("启动音频播放失败"));
        });
      });
    } catch (err) {
      if (controller.signal.aborted) return;
      this.cleanupPlayback();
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
    const url = mobileVoiceUrl("session-assist");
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

export const mobileG14VoiceController = new MobileG14VoiceController();

export function useMobileG14VoiceState(): MobileG14VoiceSnapshot {
  return useSyncExternalStore(
    mobileG14VoiceController.subscribe,
    mobileG14VoiceController.getSnapshot,
  );
}
