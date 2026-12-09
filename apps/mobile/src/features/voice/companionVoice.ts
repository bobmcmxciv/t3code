/* oxlint-disable t3code/no-untranslated-copy -- Chinese-only Companion G14 + on-device Sherpa-ONNX voice runtime for Mobile */
import {
  DEFAULT_COMPANION_PUBLIC_ORIGIN,
  resolveCompanionOrigin,
} from "@t3tools/shared/companionSubscriptions";
import {
  cleanTextForVoiceSpeech,
  DEFAULT_LOCAL_TTS_MODEL_ID,
  DEFAULT_LOCAL_TTS_SPEAKER_ID,
  DEFAULT_LOCAL_TTS_SPEED,
  KOKORO_V1_1_DEFAULT_SPEAKERS,
  resolveCompanionVoiceApiUrl,
  resolveHybridTtsOrder,
  splitTextIntoSpeechSentences,
  type CompanionVoiceAssistRequest,
  type CompanionVoiceAssistResponse,
  type CompanionVoiceCatalog,
  type CompanionVoiceEndpoint,
  type CompanionVoiceListenMode,
  type CompanionVoiceLiveTurnEvent,
  type CompanionVoiceLiveTurnRequest,
  type CompanionVoiceOpeningMode,
  type CompanionVoiceOpeningRequest,
  type CompanionVoiceSummarizeResponse,
  type LocalTtsEngineMode,
  type LocalTtsModelDescriptor,
  type LocalTtsSpeakerOption,
} from "@t3tools/shared/companionVoice";
import { createAudioPlayer, type AudioPlayer, type AudioStatus } from "expo-audio";
import type { File as ExpoFile } from "expo-file-system";
import { useSyncExternalStore } from "react";

import {
  acquireAudioSession,
  activateAudioSession,
  createAudioPlaybackSession,
  disposeAudioPlayer,
  releaseAudioSession,
} from "../../lib/audioSession";
import {
  getLocalTtsNativeModule,
  type LocalTtsDownloadProgressEvent,
  type LocalTtsModelStatus,
} from "../../native/localTts";

export type MobileG14SpeechStatus = "idle" | "summarizing" | "synthesizing" | "speaking" | "error";

export interface LocalTtsPlaybackMetrics {
  readonly firstChunkMs: number;
  readonly durationMs: number;
  readonly rtf: number;
}

export interface MobileG14VoiceSnapshot {
  readonly status: MobileG14SpeechStatus;
  readonly activeId: string | null;
  readonly activeEngine: "remote" | "local" | null;
  readonly error: string | null;
  readonly authRequired: boolean;
  readonly catalog: CompanionVoiceCatalog | null;
  readonly catalogLoading: boolean;
  readonly selectedVoice: string;
  readonly autoSpeak: boolean;
  readonly openingMode: CompanionVoiceOpeningMode;
  readonly listenMode: CompanionVoiceListenMode;
  readonly lastGreetingText: string | null;
  // Plan B: On-device Sherpa-ONNX offline neural TTS (Kokoro v1.1 int8)
  readonly engineMode: LocalTtsEngineMode;
  readonly localNativeAvailable: boolean;
  readonly localModelId: string;
  readonly localModelStatus: LocalTtsModelStatus | null;
  readonly localModelManifest: LocalTtsModelDescriptor | null;
  readonly localSpeakers: readonly LocalTtsSpeakerOption[];
  readonly localSpeakerId: number;
  readonly localSpeed: number;
  readonly localDownloading: boolean;
  readonly localDownloadPhase: LocalTtsDownloadProgressEvent["phase"] | null;
  readonly localDownloadProgress: number;
  readonly localDownloadBytesWritten: number;
  readonly localDownloadTotalBytes: number;
  readonly localError: string | null;
  readonly lastLocalMetrics: LocalTtsPlaybackMetrics | null;
}

interface PersistedVoicePrefs {
  readonly engineMode?: LocalTtsEngineMode;
  readonly localSpeakerId?: number;
  readonly localSpeed?: number;
  readonly selectedVoice?: string;
  readonly openingMode?: CompanionVoiceOpeningMode;
  readonly listenMode?: CompanionVoiceListenMode;
}

function wrapPcmAsWav(
  pcm: Uint8Array,
  sampleRate = 16000,
  channels = 1,
  bitsPerSample = 16,
): Uint8Array {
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
    for (let i = 0; i < s.length; i += 1) out[off + i] = s.charCodeAt(i);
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

const VOICE_PREFS_FILENAME = "t3-local-tts-prefs.json";
const LOCAL_SAMPLE_TEXT =
  "你好，这是手机端本地离线神经语音 Kokoro v1.1，不依赖网络，Hapi Code 实时流式播报已经就绪。";

function mobileCompanionOrigin(): string | null {
  const configured =
    process.env.EXPO_PUBLIC_COMPANION_ORIGIN?.trim() || DEFAULT_COMPANION_PUBLIC_ORIGIN;
  return resolveCompanionOrigin(null, configured);
}

function mobileVoiceUrl(endpoint: CompanionVoiceEndpoint): string | null {
  const configured =
    process.env.EXPO_PUBLIC_COMPANION_ORIGIN?.trim() || DEFAULT_COMPANION_PUBLIC_ORIGIN;
  return resolveCompanionVoiceApiUrl(endpoint, null, configured);
}

class MobileG14VoiceController {
  private snapshot: MobileG14VoiceSnapshot = {
    status: "idle",
    activeId: null,
    activeEngine: null,
    error: null,
    authRequired: false,
    catalog: null,
    catalogLoading: false,
    selectedVoice: "typhon",
    autoSpeak: false,
    openingMode: "greet",
    listenMode: "auto",
    lastGreetingText: null,
    engineMode: "auto",
    localNativeAvailable: getLocalTtsNativeModule() !== null,
    localModelId: DEFAULT_LOCAL_TTS_MODEL_ID,
    localModelStatus: null,
    localModelManifest: null,
    localSpeakers: KOKORO_V1_1_DEFAULT_SPEAKERS,
    localSpeakerId: DEFAULT_LOCAL_TTS_SPEAKER_ID,
    localSpeed: DEFAULT_LOCAL_TTS_SPEED,
    localDownloading: false,
    localDownloadPhase: null,
    localDownloadProgress: 0,
    localDownloadBytesWritten: 0,
    localDownloadTotalBytes: 0,
    localError: null,
    lastLocalMetrics: null,
  };

  private listeners = new Set<() => void>();
  private abortController: AbortController | null = null;
  private activePlayer: AudioPlayer | null = null;
  private activePlayback: ReturnType<typeof createAudioPlaybackSession> | null = null;
  private activeSubscription: { remove(): void } | null = null;
  private activeNativeSessionToken: ReturnType<typeof acquireAudioSession> | null = null;
  private tempFiles = new Set<ExpoFile>();
  private generation = 0;
  private catalogPromise: Promise<CompanionVoiceCatalog | null> | null = null;
  private localManifestPromise: Promise<LocalTtsModelDescriptor | null> | null = null;
  private prefsLoaded = false;
  private downloadProgressSub: { remove(): void } | null = null;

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

  private async ensurePrefsLoaded(): Promise<void> {
    if (this.prefsLoaded) return;
    this.prefsLoaded = true;
    try {
      const { File, Paths } = await import("expo-file-system");
      const file = new File(Paths.document, VOICE_PREFS_FILENAME);
      if (!file.exists) return;
      const raw = await file.text();
      const parsed = JSON.parse(raw) as PersistedVoicePrefs;
      const patch: Partial<MobileG14VoiceSnapshot> = {
        ...(parsed.engineMode === "auto" ||
        parsed.engineMode === "local" ||
        parsed.engineMode === "remote"
          ? { engineMode: parsed.engineMode }
          : {}),
        ...(typeof parsed.localSpeakerId === "number" && Number.isFinite(parsed.localSpeakerId)
          ? { localSpeakerId: Math.max(0, Math.min(102, Math.round(parsed.localSpeakerId))) }
          : {}),
        ...(typeof parsed.localSpeed === "number" && Number.isFinite(parsed.localSpeed)
          ? { localSpeed: Math.max(0.7, Math.min(1.6, Number(parsed.localSpeed.toFixed(2)))) }
          : {}),
        ...(typeof parsed.selectedVoice === "string" && parsed.selectedVoice.trim()
          ? { selectedVoice: parsed.selectedVoice.trim() }
          : {}),
        ...(parsed.openingMode === "greet" ||
        parsed.openingMode === "brief" ||
        parsed.openingMode === "off"
          ? { openingMode: parsed.openingMode }
          : {}),
        ...(parsed.listenMode === "auto" ||
        parsed.listenMode === "verified" ||
        parsed.listenMode === "manual"
          ? { listenMode: parsed.listenMode }
          : {}),
      };
      if (Object.keys(patch).length > 0) {
        this.update(patch);
      }
    } catch {}
  }

  private async persistPrefs(): Promise<void> {
    try {
      const { File, Paths } = await import("expo-file-system");
      const file = new File(Paths.document, VOICE_PREFS_FILENAME);
      const payload: PersistedVoicePrefs = {
        engineMode: this.snapshot.engineMode,
        localSpeakerId: this.snapshot.localSpeakerId,
        localSpeed: this.snapshot.localSpeed,
        selectedVoice: this.snapshot.selectedVoice,
        openingMode: this.snapshot.openingMode,
        listenMode: this.snapshot.listenMode,
      };
      file.write(JSON.stringify(payload));
    } catch {}
  }

  async initialize(): Promise<void> {
    await this.ensurePrefsLoaded();
    const available = getLocalTtsNativeModule() !== null;
    if (available !== this.snapshot.localNativeAvailable) {
      this.update({ localNativeAvailable: available });
    }
    await this.refreshLocalModelStatus();
    void this.loadLocalModelsManifest();
  }

  async refreshLocalModelStatus(): Promise<LocalTtsModelStatus | null> {
    const native = getLocalTtsNativeModule();
    if (!native) {
      this.update({ localNativeAvailable: false, localModelStatus: null });
      return null;
    }
    try {
      const status = await native.getModelStatus(this.snapshot.localModelId);
      this.update({ localNativeAvailable: true, localModelStatus: status });
      return status;
    } catch {
      return null;
    }
  }

  async loadLocalModelsManifest(force = false): Promise<LocalTtsModelDescriptor | null> {
    if (!force && this.snapshot.localModelManifest) return this.snapshot.localModelManifest;
    if (!force && this.localManifestPromise) return this.localManifestPromise;
    const url = mobileVoiceUrl("local-models");
    if (!url) return null;
    this.localManifestPromise = (async () => {
      try {
        const res = await fetch(url);
        if (!res.ok) return null;
        const data = (await res.json()) as {
          ok?: boolean;
          models?: readonly LocalTtsModelDescriptor[];
        };
        const picked =
          data.models?.find((m) => m.id === this.snapshot.localModelId) ?? data.models?.[0] ?? null;
        if (picked) {
          this.update({
            localModelManifest: picked,
            localSpeakers:
              picked.speakers.length > 0 ? picked.speakers : KOKORO_V1_1_DEFAULT_SPEAKERS,
          });
        }
        return picked;
      } catch {
        return null;
      } finally {
        this.localManifestPromise = null;
      }
    })();
    return this.localManifestPromise;
  }

  setEngineMode(mode: LocalTtsEngineMode): void {
    this.update({ engineMode: mode, error: null, localError: null });
    void this.persistPrefs();
  }

  setLocalSpeakerId(speakerId: number): void {
    const clamped = Math.max(0, Math.min(102, Math.round(speakerId)));
    this.update({ localSpeakerId: clamped });
    void this.persistPrefs();
  }

  setLocalSpeed(speed: number): void {
    const clamped = Math.max(0.7, Math.min(1.6, Number(speed.toFixed(2))));
    this.update({ localSpeed: clamped });
    void this.persistPrefs();
  }

  async downloadLocalModel(): Promise<boolean> {
    const native = getLocalTtsNativeModule();
    if (!native) {
      this.update({ localError: "当前安装包未包含本机 Sherpa-ONNX 语音模块" });
      return false;
    }
    if (this.snapshot.localDownloading) return false;

    const manifest = (await this.loadLocalModelsManifest(true)) ?? this.snapshot.localModelManifest;
    const origin = mobileCompanionOrigin();
    const downloadUrl = manifest?.downloadUrl
      ? manifest.downloadUrl.startsWith("http")
        ? manifest.downloadUrl
        : origin
          ? `${origin}${manifest.downloadUrl}`
          : ""
      : origin
        ? `${origin}/_portal/api/voice/local-models/${encodeURIComponent(this.snapshot.localModelId)}/download`
        : "";
    if (!downloadUrl) {
      this.update({ localError: "未配置离线模型下载地址" });
      return false;
    }

    this.downloadProgressSub?.remove();
    this.downloadProgressSub =
      native.addListener?.("onDownloadProgress", (ev: LocalTtsDownloadProgressEvent) => {
        if (ev.modelId !== this.snapshot.localModelId) return;
        this.update({
          localDownloadPhase: ev.phase,
          localDownloadProgress: Math.max(0, Math.min(1, ev.progress)),
          localDownloadBytesWritten: ev.bytesWritten,
          localDownloadTotalBytes: ev.totalBytes,
        });
      }) ?? null;

    this.update({
      localDownloading: true,
      localDownloadPhase: "downloading",
      localDownloadProgress: 0,
      localDownloadBytesWritten: 0,
      localDownloadTotalBytes: manifest?.sizeBytes ?? 0,
      localError: null,
    });

    try {
      await native.downloadAndInstallModel(
        this.snapshot.localModelId,
        downloadUrl,
        manifest?.sha256 || null,
      );
      await this.refreshLocalModelStatus();
      this.update({
        localDownloading: false,
        localDownloadPhase: "ready",
        localDownloadProgress: 1,
        localError: null,
      });
      return true;
    } catch (err) {
      const msg = err instanceof Error ? err.message : "下载离线语音模型失败";
      this.update({
        localDownloading: false,
        localDownloadPhase: null,
        localError: msg.includes("cancel") || msg.includes("取消") ? "已取消下载" : msg,
      });
      return false;
    } finally {
      this.downloadProgressSub?.remove();
      this.downloadProgressSub = null;
    }
  }

  async cancelLocalModelDownload(): Promise<void> {
    const native = getLocalTtsNativeModule();
    if (!native) return;
    try {
      await native.cancelDownload();
    } catch {}
  }

  async deleteLocalModel(): Promise<void> {
    const native = getLocalTtsNativeModule();
    if (!native) return;
    this.stop();
    try {
      await native.deleteModel(this.snapshot.localModelId);
      await this.refreshLocalModelStatus();
      this.update({ localError: null, lastLocalMetrics: null });
    } catch (err) {
      this.update({
        localError: err instanceof Error ? err.message : "删除本地语音模型失败",
      });
    }
  }

  async previewLocalVoice(): Promise<void> {
    await this.speak(`local-preview-${Date.now()}`, LOCAL_SAMPLE_TEXT, {
      summarize: false,
      forceEngine: "local",
    });
  }

  private disposeCurrentPlayer(): void {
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
  }

  private releaseNativeSession(): void {
    const token = this.activeNativeSessionToken;
    this.activeNativeSessionToken = null;
    if (token) {
      void releaseAudioSession(token).catch(() => {});
    }
  }

  private deleteTempFile(file: ExpoFile | null | undefined): void {
    if (!file) return;
    this.tempFiles.delete(file);
    try {
      file.delete();
    } catch {}
  }

  private cleanupPlayback(): void {
    this.disposeCurrentPlayer();
    const native = getLocalTtsNativeModule();
    if (native) {
      void native.stop().catch(() => {});
    }
    this.releaseNativeSession();
    for (const file of this.tempFiles) {
      try {
        file.delete();
      } catch {}
    }
    this.tempFiles.clear();
  }

  stop(): void {
    this.generation += 1;
    if (this.abortController) {
      this.abortController.abort();
      this.abortController = null;
    }
    this.cleanupPlayback();
    this.update({ status: "idle", activeId: null, activeEngine: null });
  }

  setAutoSpeak(enabled: boolean): void {
    this.update({ autoSpeak: enabled });
  }

  setOpeningMode(mode: CompanionVoiceOpeningMode): void {
    this.update({ openingMode: mode });
    void this.persistPrefs();
  }

  setListenMode(mode: CompanionVoiceListenMode): void {
    this.update({ listenMode: mode });
    void this.persistPrefs();
  }

  isSpeaking(): boolean {
    return (
      this.snapshot.status === "speaking" ||
      this.snapshot.status === "synthesizing" ||
      this.activePlayer !== null
    );
  }

  async setSelectedVoice(voiceId: string): Promise<void> {
    const clean = voiceId.trim();
    if (!clean) return;
    this.update({ selectedVoice: clean });
    void this.persistPrefs();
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
    await this.ensurePrefsLoaded();
    void this.refreshLocalModelStatus();
    void this.loadLocalModelsManifest();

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

  private async playAudioFile(file: ExpoFile, gen: number): Promise<void> {
    if (gen !== this.generation) return;
    this.disposeCurrentPlayer();
    const player = createAudioPlayer(file.uri, { updateInterval: 180 });
    const playback = createAudioPlaybackSession(player);
    this.activePlayer = player;
    this.activePlayback = playback;

    await new Promise<void>((resolve, reject) => {
      let settled = false;
      const finish = (err?: Error) => {
        if (settled) return;
        settled = true;
        this.disposeCurrentPlayer();
        if (err) reject(err);
        else resolve();
      };

      this.activeSubscription = player.addListener(
        "playbackStatusUpdate",
        (status: AudioStatus) => {
          if (gen !== this.generation) {
            finish();
            return;
          }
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
  }

  private async speakWithLocalNative(
    id: string,
    rawText: string,
    gen: number,
  ): Promise<{ ok: true } | { ok: false; error: string }> {
    const native = getLocalTtsNativeModule();
    if (!native) {
      return { ok: false, error: "当前安装包未包含本机离线语音模块" };
    }
    const status = this.snapshot.localModelStatus ?? (await this.refreshLocalModelStatus());
    if (!status?.installed) {
      return { ok: false, error: "尚未下载本机离线语音模型，请在语音面板一键下载 Kokoro v1.1" };
    }

    const spokenText = cleanTextForVoiceSpeech(rawText, 420) || rawText.trim().slice(0, 420);
    if (!spokenText) return { ok: true };

    this.update({
      status: "synthesizing",
      activeId: id,
      activeEngine: "local",
      error: null,
      localError: null,
    });

    const token = acquireAudioSession("playback", () => {
      void native.stop().catch(() => {});
    });
    this.activeNativeSessionToken = token;

    try {
      const activated = await activateAudioSession(token, { nativePlayback: true });
      if (!activated || gen !== this.generation) {
        return { ok: true };
      }

      if (!status.loaded) {
        await native.loadModel(this.snapshot.localModelId, null);
        if (gen !== this.generation) return { ok: true };
        void this.refreshLocalModelStatus();
      }

      this.update({
        status: "speaking",
        activeId: id,
        activeEngine: "local",
        error: null,
        localError: null,
      });

      const res = await native.speakStream(
        this.snapshot.localModelId,
        spokenText,
        this.snapshot.localSpeakerId,
        this.snapshot.localSpeed,
      );

      if (gen === this.generation && !res.cancelled && res.durationMs > 0) {
        this.update({
          lastLocalMetrics: {
            firstChunkMs: Math.round(res.firstChunkMs),
            durationMs: Math.round(res.durationMs),
            rtf: Number(res.rtf.toFixed(2)),
          },
        });
      }
      return { ok: true };
    } catch (err) {
      return {
        ok: false,
        error: err instanceof Error ? err.message : "本机离线语音播报失败",
      };
    } finally {
      this.releaseNativeSession();
    }
  }

  private async speakWithRemoteG14(
    id: string,
    trimmed: string,
    gen: number,
    controller: AbortController,
    options?: { readonly summarize?: boolean; readonly voice?: string },
  ): Promise<{ ok: true } | { ok: false; authRequired?: boolean; error?: string }> {
    const voice = options?.voice || this.snapshot.selectedVoice || "typhon";
    let spokenText = trimmed;
    if (options?.summarize !== false) {
      this.update({ status: "summarizing", activeId: id, activeEngine: "remote", error: null });
      const sumUrl = mobileVoiceUrl("summarize");
      if (sumUrl) {
        try {
          const sumRes = await fetch(sumUrl, {
            method: "POST",
            credentials: "include",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({ text: trimmed, maxChars: 260 }),
            signal: controller.signal,
          });
          if (sumRes.status === 401 || sumRes.status === 403) {
            return {
              ok: false,
              authRequired: true,
              error: "请先在「节点与状态」登录管理员账号以启用 G14 语音播报",
            };
          }
          if (sumRes.ok) {
            const sumData = (await sumRes.json()) as CompanionVoiceSummarizeResponse;
            if (sumData.summary?.trim()) {
              spokenText = sumData.summary.trim();
            }
          } else {
            spokenText = cleanTextForVoiceSpeech(trimmed, 260) || trimmed.slice(0, 260);
          }
        } catch (err) {
          if (controller.signal.aborted || gen !== this.generation) return { ok: true };
          return {
            ok: false,
            error: err instanceof Error ? err.message : "连接 G14 语音网关失败",
          };
        }
      } else {
        spokenText = cleanTextForVoiceSpeech(trimmed, 260) || trimmed.slice(0, 260);
      }
    }

    if (controller.signal.aborted || gen !== this.generation) return { ok: true };
    const ttsUrl = mobileVoiceUrl("tts");
    if (!ttsUrl) {
      return { ok: false, error: "未配置 Companion 语音地址" };
    }

    const sentences = splitTextIntoSpeechSentences(spokenText);
    if (sentences.length === 0) return { ok: true };

    const { File, Paths } = await import("expo-file-system");

    const fetchSentenceFile = async (
      sentence: string,
      idx: number,
    ): Promise<
      { ok: true; file: ExpoFile } | { ok: false; authRequired?: boolean; error?: string }
    > => {
      try {
        const ttsRes = await fetch(ttsUrl, {
          method: "POST",
          credentials: "include",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ text: sentence, voice }),
          signal: controller.signal,
        });
        if (ttsRes.status === 401 || ttsRes.status === 403) {
          return {
            ok: false,
            authRequired: true,
            error: "请先在「节点与状态」登录管理员账号以启用 G14 语音播报",
          };
        }
        if (!ttsRes.ok) {
          const errBody = (await ttsRes.json().catch(() => ({}))) as { error?: string };
          return {
            ok: false,
            error: errBody.error || `G14 语音合成失败 (HTTP ${ttsRes.status})`,
          };
        }
        const wavBytes = new Uint8Array(await ttsRes.arrayBuffer());
        if (controller.signal.aborted || gen !== this.generation) {
          return { ok: false };
        }
        const tempFile = new File(Paths.cache, `g14-tts-${gen}-${idx}-${Date.now()}.wav`);
        tempFile.write(wavBytes);
        this.tempFiles.add(tempFile);
        return { ok: true, file: tempFile };
      } catch (err) {
        if (controller.signal.aborted || gen !== this.generation) return { ok: false };
        return {
          ok: false,
          error: err instanceof Error ? err.message : "连接 G14 语音网关失败",
        };
      }
    };

    this.update({ status: "synthesizing", activeId: id, activeEngine: "remote", error: null });

    let pendingFetch: ReturnType<typeof fetchSentenceFile> | null = fetchSentenceFile(
      sentences[0]!,
      0,
    );

    for (let i = 0; i < sentences.length; i += 1) {
      if (controller.signal.aborted || gen !== this.generation) return { ok: true };
      const currentResult = await pendingFetch!;
      if (controller.signal.aborted || gen !== this.generation) return { ok: true };

      if (!currentResult.ok) {
        this.cleanupPlayback();
        return currentResult;
      }

      pendingFetch = i + 1 < sentences.length ? fetchSentenceFile(sentences[i + 1]!, i + 1) : null;

      this.update({
        status: "speaking",
        activeId: id,
        activeEngine: "remote",
        authRequired: false,
        error: null,
      });
      try {
        await this.playAudioFile(currentResult.file, gen);
      } finally {
        this.deleteTempFile(currentResult.file);
      }
    }

    return { ok: true };
  }

  async speak(
    id: string,
    rawText: string,
    options?: {
      readonly summarize?: boolean;
      readonly voice?: string;
      readonly forceEngine?: "local" | "remote";
    },
  ): Promise<void> {
    const trimmed = rawText.trim();
    if (!trimmed) return;

    await this.ensurePrefsLoaded();

    if (
      this.snapshot.activeId === id &&
      this.snapshot.status !== "idle" &&
      this.snapshot.status !== "error"
    ) {
      this.stop();
      return;
    }

    this.stop();
    const gen = this.generation;
    const controller = new AbortController();
    this.abortController = controller;

    // Ensure we know current local model readiness before routing
    if (this.snapshot.localNativeAvailable && this.snapshot.localModelStatus === null) {
      await this.refreshLocalModelStatus();
      if (controller.signal.aborted || gen !== this.generation) return;
    }

    const effectiveMode: LocalTtsEngineMode = options?.forceEngine ?? this.snapshot.engineMode;
    const localInstalled = Boolean(this.snapshot.localModelStatus?.installed);
    const plan = resolveHybridTtsOrder({
      engineMode: effectiveMode,
      localNativeAvailable: this.snapshot.localNativeAvailable,
      localModelInstalled: localInstalled,
      remoteKnownOffline: this.snapshot.catalog !== null && !this.snapshot.catalog.online,
      remoteAuthRequired: this.snapshot.authRequired,
    });

    if (plan.length === 0) {
      this.update({
        status: "error",
        activeId: null,
        activeEngine: null,
        error: this.snapshot.localNativeAvailable
          ? "本机离线语音模型尚未下载，请打开语音助手面板点击「下载离线语音模型」"
          : "当前安装包不支持本机离线语音，请切换为「智能混合」或「仅 G14」",
      });
      return;
    }

    try {
      let lastError = "语音播报失败";
      let lastAuthRequired = false;

      for (const attempt of plan) {
        if (controller.signal.aborted || gen !== this.generation) return;
        const result =
          attempt === "local"
            ? await this.speakWithLocalNative(id, trimmed, gen)
            : await this.speakWithRemoteG14(id, trimmed, gen, controller, options);
        if (controller.signal.aborted || gen !== this.generation) return;
        if (result.ok) {
          if (gen === this.generation && this.snapshot.activeId === id) {
            this.cleanupPlayback();
            this.update({ status: "idle", activeId: null, activeEngine: null });
          }
          return;
        }
        if (result.error) lastError = result.error;
        if ("authRequired" in result && result.authRequired) {
          lastAuthRequired = true;
        }
      }

      if (gen === this.generation) {
        this.cleanupPlayback();
        this.update({
          status: "error",
          activeId: null,
          activeEngine: null,
          authRequired: lastAuthRequired,
          error: lastError,
        });
      }
    } catch (err) {
      if (controller.signal.aborted || gen !== this.generation) return;
      this.cleanupPlayback();
      this.update({
        status: "error",
        activeId: null,
        activeEngine: null,
        error: err instanceof Error ? err.message : "语音播报失败",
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

  async playGreeting(overrideVoice?: string): Promise<string | null> {
    await this.ensurePrefsLoaded();
    const voice = (overrideVoice || this.snapshot.selectedVoice || "typhon").trim();
    const localInstalled = Boolean(this.snapshot.localModelStatus?.installed);
    if (
      this.snapshot.engineMode === "local" ||
      (this.snapshot.engineMode === "auto" &&
        this.snapshot.catalog !== null &&
        !this.snapshot.catalog.online &&
        localInstalled)
    ) {
      const localText = "语音助手已就绪，请说。";
      this.update({ lastGreetingText: localText });
      await this.speak(`mobile-greeting-local-${Date.now()}`, localText, {
        summarize: false,
        forceEngine: "local",
      });
      return localText;
    }

    const url = mobileVoiceUrl("greeting");
    if (!url) return null;

    const id = `mobile-greeting-${voice}`;
    this.stop();
    const gen = this.generation;
    const controller = new AbortController();
    this.abortController = controller;

    try {
      const { File, Paths } = await import("expo-file-system");
      const safeVoice = voice.replace(/[^a-zA-Z0-9_-]/g, "_");
      const cacheFile = new File(Paths.cache, `g14-greet-v1-${safeVoice}.wav`);
      let greetingText = this.snapshot.lastGreetingText || "";

      if (cacheFile.exists && cacheFile.size > 1000) {
        this.update({
          status: "speaking",
          activeId: id,
          activeEngine: "remote",
          authRequired: false,
          error: null,
        });
        await this.playAudioFile(cacheFile, gen);
        if (gen === this.generation && this.snapshot.activeId === id) {
          this.cleanupPlayback();
          this.update({ status: "idle", activeId: null, activeEngine: null });
        }
        return greetingText || null;
      }

      this.update({ status: "synthesizing", activeId: id, activeEngine: "remote", error: null });
      const res = await fetch(url, {
        method: "POST",
        credentials: "include",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ voice }),
        signal: controller.signal,
      });
      if (res.status === 401 || res.status === 403) {
        this.update({
          status: "error",
          activeId: null,
          activeEngine: null,
          authRequired: true,
          error: "请先在「节点与状态」登录管理员账号以启用 G14 语音",
        });
        return null;
      }
      if (!res.ok) {
        const errBody = (await res.json().catch(() => ({}))) as { error?: string };
        throw new Error(errBody.error || `开场白合成失败 (HTTP ${res.status})`);
      }

      const sampleRate = Number(res.headers.get("x-sample-rate") || 16000) || 16000;
      const encodedText = res.headers.get("x-greeting-text") || "";
      try {
        greetingText = encodedText ? decodeURIComponent(encodedText) : "";
      } catch {
        greetingText = encodedText;
      }
      const rawBytes = new Uint8Array(await res.arrayBuffer());
      if (controller.signal.aborted || gen !== this.generation) return greetingText || null;

      const wavBytes = wrapPcmAsWav(rawBytes, sampleRate, 1, 16);
      cacheFile.write(wavBytes);
      this.update({
        status: "speaking",
        activeId: id,
        activeEngine: "remote",
        authRequired: false,
        error: null,
        ...(greetingText ? { lastGreetingText: greetingText } : {}),
      });
      await this.playAudioFile(cacheFile, gen);
      if (gen === this.generation && this.snapshot.activeId === id) {
        this.cleanupPlayback();
        this.update({ status: "idle", activeId: null, activeEngine: null });
      }
      return greetingText || null;
    } catch (err) {
      if (controller.signal.aborted || gen !== this.generation) return null;
      this.cleanupPlayback();
      this.update({
        status: "error",
        activeId: null,
        activeEngine: null,
        error: err instanceof Error ? err.message : "开场白播报失败",
      });
      return null;
    } finally {
      if (this.abortController === controller) {
        this.abortController = null;
      }
    }
  }

  async playOpening(
    input: Omit<CompanionVoiceOpeningRequest, "mode" | "voice"> & {
      readonly voice?: string;
      readonly forceMode?: CompanionVoiceOpeningMode;
    },
  ): Promise<string | null> {
    await this.ensurePrefsLoaded();
    const openingMode = input.forceMode ?? this.snapshot.openingMode;
    if (openingMode === "off") return null;
    const voice = (input.voice || this.snapshot.selectedVoice || "typhon").trim();
    const hasContext = Boolean(
      input.pendingRequest?.trim() || (input.messages && input.messages.length > 0),
    );
    if (openingMode === "greet" || !hasContext) {
      return this.playGreeting(voice);
    }

    const openUrl = mobileVoiceUrl("opening");
    if (!openUrl) return this.playGreeting(voice);

    try {
      this.update({ status: "summarizing", activeId: `opening-${Date.now()}`, error: null });
      const res = await fetch(openUrl, {
        method: "POST",
        credentials: "include",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          mode: "brief",
          voice,
          ...(input.threadTitle ? { threadTitle: input.threadTitle } : {}),
          ...(input.projectTitle ? { projectTitle: input.projectTitle } : {}),
          ...(input.pendingRequest ? { pendingRequest: input.pendingRequest } : {}),
          ...(input.messages ? { messages: input.messages } : {}),
        }),
      });
      if (res.status === 401 || res.status === 403) {
        this.update({
          status: "error",
          activeId: null,
          authRequired: true,
          error: "请先在「节点与状态」登录管理员账号以启用 G14 语音",
        });
        return null;
      }
      if (!res.ok) return this.playGreeting(voice);

      const rawText = await res.text();
      let briefText = "";
      let fellBackToGreet = false;
      for (const rawLine of rawText.split(/\r?\n/)) {
        const line = rawLine.trim();
        if (!line.startsWith("data:")) continue;
        try {
          const ev = JSON.parse(line.slice(5).trim()) as {
            type?: string;
            delta?: string;
            text?: string;
          };
          if (ev.type === "greet") {
            fellBackToGreet = true;
          } else if (ev.type === "delta" && ev.delta) {
            briefText += ev.delta;
          } else if (ev.type === "done" && ev.text && !briefText) {
            briefText = ev.text;
          }
        } catch {}
      }

      if (fellBackToGreet || !briefText.trim()) {
        return this.playGreeting(voice);
      }
      const cleanBrief = briefText.trim();
      this.update({ lastGreetingText: cleanBrief });
      await this.speak(`mobile-brief-${Date.now()}`, cleanBrief, {
        summarize: false,
        voice,
      });
      return cleanBrief;
    } catch {
      return this.playGreeting(voice);
    }
  }

  async runLiveTurn(
    payload: CompanionVoiceLiveTurnRequest,
    callbacks?: {
      readonly onTranscript?: (text: string) => void;
      readonly onIgnored?: (reason: "voiceprint_mismatch" | "no_speech") => void;
      readonly onConfirmCommand?: (action: "send" | "cancel", spokenReply: string) => void;
    },
  ): Promise<CompanionVoiceAssistResponse | null> {
    await this.ensurePrefsLoaded();
    const url = mobileVoiceUrl("live-turn");
    if (!url) {
      throw new Error("未配置 Companion 语音地址");
    }

    this.stop();
    const controller = new AbortController();
    this.abortController = controller;

    try {
      this.update({ status: "summarizing", activeId: `live-${Date.now()}`, error: null });
      const res = await fetch(url, {
        method: "POST",
        credentials: "include",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(payload),
        signal: controller.signal,
      });

      if (res.status === 401 || res.status === 403) {
        this.update({
          status: "idle",
          activeId: null,
          authRequired: true,
        });
        throw new Error("请先在「节点与状态」登录管理员账号以启用 G14 语音助手");
      }
      if (!res.ok) {
        const errBody = (await res.json().catch(() => ({}))) as { error?: string };
        throw new Error(errBody.error || `语音助手请求失败 (HTTP ${res.status})`);
      }

      const rawText = await res.text();
      if (controller.signal.aborted) return null;

      let finalResult: CompanionVoiceAssistResponse | null = null;
      let confirmReply = "";
      let streamError: string | null = null;

      for (const rawLine of rawText.split(/\r?\n/)) {
        const line = rawLine.trim();
        if (!line.startsWith("data:")) continue;
        try {
          const ev = JSON.parse(line.slice(5).trim()) as CompanionVoiceLiveTurnEvent;
          if (ev.type === "transcript") {
            callbacks?.onTranscript?.(ev.text);
          } else if (ev.type === "ignored") {
            callbacks?.onIgnored?.(ev.reason);
          } else if (ev.type === "confirm_command") {
            confirmReply = ev.spokenReply;
            callbacks?.onConfirmCommand?.(ev.action, ev.spokenReply);
          } else if (ev.type === "result") {
            finalResult = {
              ok: true,
              intent: ev.intent,
              spokenReply: ev.spokenReply,
              ...(ev.instruction ? { instruction: ev.instruction } : {}),
              model: ev.model,
            };
          } else if (ev.type === "error") {
            streamError = ev.error;
          }
        } catch {}
      }

      if (streamError) {
        throw new Error(streamError);
      }

      const toSpeak = finalResult?.spokenReply || confirmReply;
      if (toSpeak) {
        await this.speak(`mobile-live-${Date.now()}`, toSpeak, {
          summarize: false,
        });
      } else {
        this.update({ status: "idle", activeId: null, activeEngine: null });
      }
      return finalResult;
    } catch (err) {
      if (controller.signal.aborted) return null;
      this.cleanupPlayback();
      this.update({
        status: "error",
        activeId: null,
        activeEngine: null,
        error: err instanceof Error ? err.message : "语音助手处理失败",
      });
      throw err;
    } finally {
      if (this.abortController === controller) {
        this.abortController = null;
      }
    }
  }
}

export const mobileG14VoiceController = new MobileG14VoiceController();

export function useMobileG14VoiceState(): MobileG14VoiceSnapshot {
  return useSyncExternalStore(
    mobileG14VoiceController.subscribe,
    mobileG14VoiceController.getSnapshot,
  );
}
