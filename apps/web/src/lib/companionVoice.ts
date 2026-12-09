/* oxlint-disable t3code/no-untranslated-copy -- Chinese-only Companion G14 voice assistant runtime */
import {
  cleanTextForVoiceSpeech,
  resolveCompanionVoiceApiUrl,
  SpeechSentenceAccumulator,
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
  readonly openingMode: CompanionVoiceOpeningMode;
  readonly listenMode: CompanionVoiceListenMode;
  readonly lastGreetingText: string | null;
}

const STORAGE_VOICE_KEY = "hapi_g14_voice_id";
const STORAGE_AUTO_SPEAK_KEY = "hapi_g14_auto_speak";
const STORAGE_OPENING_MODE_KEY = "hapi_g14_opening_mode";
const STORAGE_LISTEN_MODE_KEY = "hapi_g14_listen_mode";
const INITIAL_JITTER_BUFFER_SEC = 0.28;
const DISCONTINUITY_FADE_SEC = 0.003;
const DEFAULT_PCM_SAMPLE_RATE = 16000;
const LOCAL_GREETING_CACHE_MAX = 32;

function readOpeningMode(): CompanionVoiceOpeningMode {
  const raw = readStorage(STORAGE_OPENING_MODE_KEY);
  return raw === "brief" || raw === "off" ? raw : "greet";
}

function readListenMode(): CompanionVoiceListenMode {
  const raw = readStorage(STORAGE_LISTEN_MODE_KEY);
  return raw === "verified" || raw === "manual" ? raw : "auto";
}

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

function voiceUrl(endpoint: CompanionVoiceEndpoint): string | null {
  return resolveCompanionVoiceApiUrl(
    endpoint,
    typeof window !== "undefined" ? window.location.origin : null,
    (import.meta.env.VITE_COMPANION_ORIGIN as string | undefined) ?? null,
  );
}

function createBrowserAudioContext(): AudioContext | null {
  if (typeof window === "undefined") return null;
  const Ctor =
    window.AudioContext ??
    (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
  if (!Ctor) return null;
  try {
    return new Ctor();
  } catch {
    return null;
  }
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
    openingMode: readOpeningMode(),
    listenMode: readListenMode(),
    lastGreetingText: null,
  };

  private listeners = new Set<() => void>();
  private abortController: AbortController | null = null;
  private activeAudio: HTMLAudioElement | null = null;
  private activeObjectUrl: string | null = null;
  private activeAudioCtx: AudioContext | null = null;
  private activeSources = new Set<AudioBufferSourceNode>();
  private nextStartTime = 0;
  private generation = 0;
  private catalogPromise: Promise<CompanionVoiceCatalog | null> | null = null;
  private greetingCache = new Map<string, { pcm: Int16Array; sampleRate: number; text: string }>();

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
    for (const src of this.activeSources) {
      try {
        src.onended = null;
        src.stop();
        src.disconnect();
      } catch {}
    }
    this.activeSources.clear();
    if (this.activeAudioCtx) {
      const ctx = this.activeAudioCtx;
      this.activeAudioCtx = null;
      try {
        void ctx.close();
      } catch {}
    }
    this.nextStartTime = 0;
  }

  stop(): void {
    this.generation += 1;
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

  setOpeningMode(mode: CompanionVoiceOpeningMode): void {
    writeStorage(STORAGE_OPENING_MODE_KEY, mode);
    this.update({ openingMode: mode });
  }

  setListenMode(mode: CompanionVoiceListenMode): void {
    writeStorage(STORAGE_LISTEN_MODE_KEY, mode);
    this.update({ listenMode: mode });
  }

  isSpeaking(): boolean {
    return (
      this.snapshot.status === "speaking" ||
      this.snapshot.status === "synthesizing" ||
      this.activeSources.size > 0
    );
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

  private schedulePcmChunk(
    ctx: AudioContext,
    samples: Float32Array,
    sampleRate: number,
    gen: number,
  ): void {
    if (gen !== this.generation || samples.length === 0) return;
    const buffer = ctx.createBuffer(1, samples.length, sampleRate);
    const ch = buffer.getChannelData(0);
    ch.set(samples);

    const now = ctx.currentTime;
    const isFreshBurst = this.nextStartTime <= now + 0.02;
    const startAt = isFreshBurst ? now + INITIAL_JITTER_BUFFER_SEC : this.nextStartTime;

    if (isFreshBurst) {
      const fadeSamples = Math.min(
        samples.length,
        Math.max(1, Math.round(sampleRate * DISCONTINUITY_FADE_SEC)),
      );
      for (let i = 0; i < fadeSamples; i += 1) {
        const gain = 0.5 - 0.5 * Math.cos((Math.PI * i) / fadeSamples);
        ch[i] = (ch[i] ?? 0) * gain;
      }
    }

    const source = ctx.createBufferSource();
    source.buffer = buffer;
    source.connect(ctx.destination);
    this.activeSources.add(source);
    source.onended = () => {
      this.activeSources.delete(source);
    };
    source.start(startAt);
    this.nextStartTime = startAt + buffer.duration;
  }

  private async waitForAudioDrain(ctx: AudioContext, gen: number): Promise<void> {
    while (gen === this.generation) {
      const remainingSec = this.nextStartTime - ctx.currentTime;
      if (this.activeSources.size === 0 && remainingSec <= 0.02) {
        return;
      }
      const waitMs = Math.min(250, Math.max(40, Math.ceil(remainingSec * 1000)));
      await new Promise<void>((resolve) => {
        setTimeout(resolve, waitMs);
      });
    }
  }

  private async streamSentencePcm(
    ctx: AudioContext,
    text: string,
    voice: string,
    id: string,
    gen: number,
    signal: AbortSignal,
  ): Promise<boolean> {
    const streamUrl = voiceUrl("tts-stream");
    if (!streamUrl) {
      throw new Error("未配置 Companion 语音地址");
    }

    if (this.snapshot.status !== "speaking") {
      this.update({ status: "synthesizing", activeId: id, error: null });
    }

    const res = await fetch(streamUrl, {
      method: "POST",
      credentials: "include",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ text, voice }),
      signal,
    });

    if (res.status === 401 || res.status === 403) {
      this.update({
        status: "error",
        activeId: null,
        authRequired: true,
        error: "请先在「节点与状态」登录管理员账号以启用 G14 语音播报",
      });
      return false;
    }

    if (!res.ok) {
      const errBody = (await res.json().catch(() => ({}))) as { error?: string };
      throw new Error(errBody.error || `G14 流式语音合成失败 (HTTP ${res.status})`);
    }

    if (!res.body) {
      throw new Error("当前浏览器不支持流式音频读取");
    }

    const parsedRate = Number(res.headers.get("x-sample-rate") || DEFAULT_PCM_SAMPLE_RATE);
    const sampleRate =
      Number.isFinite(parsedRate) && parsedRate >= 8000 && parsedRate <= 96000
        ? parsedRate
        : DEFAULT_PCM_SAMPLE_RATE;

    if (ctx.state === "suspended") {
      await ctx.resume().catch(() => {});
    }

    const reader = res.body.getReader();
    let carryByte: number | null = null;
    let firstAudioSeen = false;

    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        if (signal.aborted || gen !== this.generation) {
          await reader.cancel().catch(() => {});
          return false;
        }
        if (!value || value.byteLength === 0) continue;

        let bytes = value;
        if (carryByte !== null) {
          const merged = new Uint8Array(1 + value.byteLength);
          merged[0] = carryByte;
          merged.set(value, 1);
          bytes = merged;
          carryByte = null;
        }
        if ((bytes.byteLength & 1) === 1) {
          carryByte = bytes[bytes.byteLength - 1] ?? null;
          bytes = bytes.subarray(0, bytes.byteLength - 1);
        }

        const sampleCount = bytes.byteLength >> 1;
        if (sampleCount === 0) continue;

        const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
        const floats = new Float32Array(sampleCount);
        for (let i = 0; i < sampleCount; i += 1) {
          floats[i] = view.getInt16(i * 2, true) / 32768;
        }

        if (!firstAudioSeen) {
          firstAudioSeen = true;
          this.update({ status: "speaking", activeId: id, authRequired: false, error: null });
        }
        this.schedulePcmChunk(ctx, floats, sampleRate, gen);
      }
    } finally {
      reader.releaseLock();
    }
    return true;
  }

  private async produceSummarizedSentences(
    rawText: string,
    gen: number,
    signal: AbortSignal,
    onSentence: (sentence: string) => void,
  ): Promise<boolean> {
    const streamUrl = voiceUrl("summarize-stream");
    if (streamUrl && typeof ReadableStream !== "undefined") {
      const res = await fetch(streamUrl, {
        method: "POST",
        credentials: "include",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ text: rawText, maxChars: 260 }),
        signal,
      });

      if (res.status === 401 || res.status === 403) {
        this.update({
          status: "error",
          activeId: null,
          authRequired: true,
          error: "请先在「节点与状态」登录管理员账号以启用 G14 语音播报",
        });
        return false;
      }

      if (res.ok && res.body) {
        const reader = res.body.getReader();
        const decoder = new TextDecoder();
        const acc = new SpeechSentenceAccumulator();
        let lineBuffer = "";
        let emittedAny = false;

        const emit = (sentences: readonly string[]) => {
          for (const s of sentences) {
            emittedAny = true;
            onSentence(s);
          }
        };

        try {
          for (;;) {
            const { done, value } = await reader.read();
            if (done) break;
            if (signal.aborted || gen !== this.generation) {
              await reader.cancel().catch(() => {});
              return false;
            }
            lineBuffer += decoder.decode(value, { stream: true });
            const lines = lineBuffer.split(/\r?\n/);
            lineBuffer = lines.pop() ?? "";
            for (const rawLine of lines) {
              const line = rawLine.trim();
              if (!line.startsWith("data:")) continue;
              const payloadStr = line.slice(5).trim();
              if (!payloadStr) continue;
              try {
                const payload = JSON.parse(payloadStr) as {
                  delta?: string;
                  done?: boolean;
                };
                if (payload.delta) {
                  emit(acc.push(payload.delta));
                }
                if (payload.done) {
                  emit(acc.flush());
                }
              } catch {}
            }
          }
          lineBuffer += decoder.decode();
          for (const rawLine of lineBuffer.split(/\r?\n/)) {
            const line = rawLine.trim();
            if (!line.startsWith("data:")) continue;
            try {
              const payload = JSON.parse(line.slice(5).trim()) as { delta?: string };
              if (payload.delta) emit(acc.push(payload.delta));
            } catch {}
          }
          emit(acc.flush());
        } finally {
          reader.releaseLock();
        }

        if (emittedAny) return true;
      }
    }

    // Fallback when streaming summary endpoint is unavailable or produced empty text
    const fallbackText = cleanTextForVoiceSpeech(rawText, 260) || rawText.slice(0, 260);
    for (const sentence of splitTextIntoSpeechSentences(fallbackText)) {
      onSentence(sentence);
    }
    return true;
  }

  private async speakBufferedFallback(
    id: string,
    trimmed: string,
    voice: string,
    summarize: boolean,
    controller: AbortController,
  ): Promise<void> {
    let spokenText = trimmed;
    if (summarize) {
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
  }

  async speak(
    id: string,
    rawText: string,
    options?: { readonly summarize?: boolean; readonly voice?: string },
  ): Promise<void> {
    const trimmed = rawText.trim();
    if (!trimmed) return;

    // Toggle off if tapping the currently active message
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
    const voice = options?.voice || this.snapshot.selectedVoice || "typhon";
    const summarize = options?.summarize !== false;

    const audioCtx = typeof ReadableStream !== "undefined" ? createBrowserAudioContext() : null;

    if (!audioCtx) {
      try {
        await this.speakBufferedFallback(id, trimmed, voice, summarize, controller);
      } catch (err) {
        if (controller.signal.aborted || gen !== this.generation) return;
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
      return;
    }

    this.activeAudioCtx = audioCtx;
    this.nextStartTime = 0;
    void audioCtx.resume().catch(() => {});

    try {
      const sentenceQueue: string[] = [];
      let producerDone = false;
      let wakeConsumer: (() => void) | null = null;

      const notifyConsumer = () => {
        if (wakeConsumer) {
          const fn = wakeConsumer;
          wakeConsumer = null;
          fn();
        }
      };

      const enqueueSentence = (sentence: string) => {
        if (!sentence.trim()) return;
        sentenceQueue.push(sentence);
        notifyConsumer();
      };

      const consumerPromise = (async (): Promise<boolean> => {
        for (;;) {
          while (sentenceQueue.length === 0) {
            if (producerDone || controller.signal.aborted || gen !== this.generation) {
              return true;
            }
            await new Promise<void>((resolve) => {
              wakeConsumer = resolve;
            });
          }
          const nextSentence = sentenceQueue.shift();
          if (!nextSentence) continue;
          const ok = await this.streamSentencePcm(
            audioCtx,
            nextSentence,
            voice,
            id,
            gen,
            controller.signal,
          );
          if (!ok) return false;
        }
      })();

      let producerOk = true;
      try {
        if (summarize) {
          this.update({ status: "summarizing", activeId: id, error: null });
          producerOk = await this.produceSummarizedSentences(
            trimmed,
            gen,
            controller.signal,
            enqueueSentence,
          );
        } else {
          const sentences = splitTextIntoSpeechSentences(trimmed);
          for (const s of sentences) {
            enqueueSentence(s);
          }
        }
      } finally {
        producerDone = true;
        notifyConsumer();
      }

      const consumerOk = await consumerPromise;
      if (!producerOk || !consumerOk || controller.signal.aborted || gen !== this.generation) {
        return;
      }

      await this.waitForAudioDrain(audioCtx, gen);
      if (gen === this.generation) {
        this.cleanupAudio();
        if (this.snapshot.activeId === id) {
          this.update({ status: "idle", activeId: null });
        }
      }
    } catch (err) {
      if (controller.signal.aborted || gen !== this.generation) return;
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

  private playCachedPcm(
    ctx: AudioContext,
    pcm: Int16Array,
    sampleRate: number,
    id: string,
    gen: number,
  ): void {
    if (gen !== this.generation || pcm.length === 0) return;
    const floats = new Float32Array(pcm.length);
    for (let i = 0; i < pcm.length; i += 1) {
      floats[i] = (pcm[i] ?? 0) / 32768;
    }
    this.update({ status: "speaking", activeId: id, authRequired: false, error: null });
    this.schedulePcmChunk(ctx, floats, sampleRate, gen);
  }

  async playGreeting(overrideVoice?: string): Promise<string | null> {
    const voice = (overrideVoice || this.snapshot.selectedVoice || "typhon").trim();
    const id = `greeting-${voice}`;
    this.stop();
    const gen = this.generation;
    const controller = new AbortController();
    this.abortController = controller;

    const audioCtx = createBrowserAudioContext();
    if (!audioCtx) return null;
    this.activeAudioCtx = audioCtx;
    this.nextStartTime = 0;
    if (audioCtx.state === "suspended") {
      await audioCtx.resume().catch(() => {});
    }

    try {
      const cached = this.greetingCache.get(voice);
      if (cached) {
        this.greetingCache.delete(voice);
        this.greetingCache.set(voice, cached);
        this.update({ lastGreetingText: cached.text });
        this.playCachedPcm(audioCtx, cached.pcm, cached.sampleRate, id, gen);
        await this.waitForAudioDrain(audioCtx, gen);
        if (gen === this.generation) {
          this.cleanupAudio();
          if (this.snapshot.activeId === id) {
            this.update({ status: "idle", activeId: null });
          }
        }
        return cached.text;
      }

      const url = voiceUrl("greeting");
      if (!url) return null;
      this.update({ status: "synthesizing", activeId: id, error: null });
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
          authRequired: true,
          error: "请先在「节点与状态」登录管理员账号以启用 G14 语音",
        });
        return null;
      }
      if (!res.ok || !res.body) {
        const errBody = (await res.json().catch(() => ({}))) as { error?: string };
        throw new Error(errBody.error || `开场白合成失败 (HTTP ${res.status})`);
      }

      const parsedRate = Number(res.headers.get("x-sample-rate") || DEFAULT_PCM_SAMPLE_RATE);
      const sampleRate =
        Number.isFinite(parsedRate) && parsedRate >= 8000 && parsedRate <= 96000
          ? parsedRate
          : DEFAULT_PCM_SAMPLE_RATE;
      const encodedText = res.headers.get("x-greeting-text") || "";
      let greetingText = "";
      try {
        greetingText = encodedText ? decodeURIComponent(encodedText) : "";
      } catch {
        greetingText = encodedText;
      }
      if (greetingText) {
        this.update({ lastGreetingText: greetingText });
      }

      const reader = res.body.getReader();
      let carryByte: number | null = null;
      let firstAudioSeen = false;
      const collectedSamples: Int16Array[] = [];
      let totalSamples = 0;

      try {
        for (;;) {
          const { done, value } = await reader.read();
          if (done) break;
          if (controller.signal.aborted || gen !== this.generation) {
            await reader.cancel().catch(() => {});
            return greetingText || null;
          }
          if (!value || value.byteLength === 0) continue;

          let bytes = value;
          if (carryByte !== null) {
            const merged = new Uint8Array(1 + value.byteLength);
            merged[0] = carryByte;
            merged.set(value, 1);
            bytes = merged;
            carryByte = null;
          }
          if ((bytes.byteLength & 1) === 1) {
            carryByte = bytes[bytes.byteLength - 1] ?? null;
            bytes = bytes.subarray(0, bytes.byteLength - 1);
          }

          const sampleCount = bytes.byteLength >> 1;
          if (sampleCount === 0) continue;

          const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
          const int16 = new Int16Array(sampleCount);
          const floats = new Float32Array(sampleCount);
          for (let i = 0; i < sampleCount; i += 1) {
            const sample = view.getInt16(i * 2, true);
            int16[i] = sample;
            floats[i] = sample / 32768;
          }
          collectedSamples.push(int16);
          totalSamples += sampleCount;

          if (!firstAudioSeen) {
            firstAudioSeen = true;
            this.update({ status: "speaking", activeId: id, authRequired: false, error: null });
          }
          this.schedulePcmChunk(audioCtx, floats, sampleRate, gen);
        }
      } finally {
        reader.releaseLock();
      }

      if (totalSamples > 0 && gen === this.generation) {
        const merged = new Int16Array(totalSamples);
        let off = 0;
        for (const chunk of collectedSamples) {
          merged.set(chunk, off);
          off += chunk.length;
        }
        if (this.greetingCache.size >= LOCAL_GREETING_CACHE_MAX) {
          const oldest = this.greetingCache.keys().next().value;
          if (oldest) this.greetingCache.delete(oldest);
        }
        this.greetingCache.set(voice, { pcm: merged, sampleRate, text: greetingText });
      }

      await this.waitForAudioDrain(audioCtx, gen);
      if (gen === this.generation) {
        this.cleanupAudio();
        if (this.snapshot.activeId === id) {
          this.update({ status: "idle", activeId: null });
        }
      }
      return greetingText || null;
    } catch (err) {
      if (controller.signal.aborted || gen !== this.generation) return null;
      this.cleanupAudio();
      this.update({
        status: "error",
        activeId: null,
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
    const openingMode = input.forceMode ?? this.snapshot.openingMode;
    if (openingMode === "off") return null;
    const voice = (input.voice || this.snapshot.selectedVoice || "typhon").trim();
    const hasContext = Boolean(
      input.pendingRequest?.trim() || (input.messages && input.messages.length > 0),
    );
    if (openingMode === "greet" || !hasContext) {
      return this.playGreeting(voice);
    }

    const openUrl = voiceUrl("opening");
    const audioCtx = createBrowserAudioContext();
    if (!openUrl || !audioCtx || typeof ReadableStream === "undefined") {
      return this.playGreeting(voice);
    }

    const id = `opening-brief-${Date.now()}`;
    this.stop();
    const gen = this.generation;
    const controller = new AbortController();
    this.abortController = controller;
    this.activeAudioCtx = audioCtx;
    this.nextStartTime = 0;
    if (audioCtx.state === "suspended") {
      await audioCtx.resume().catch(() => {});
    }

    try {
      this.update({ status: "summarizing", activeId: id, error: null });
      const res = await fetch(openUrl, {
        method: "POST",
        credentials: "include",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          mode: "brief",
          voice,
          threadTitle: input.threadTitle,
          projectTitle: input.projectTitle,
          pendingRequest: input.pendingRequest,
          messages: input.messages,
        }),
        signal: controller.signal,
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
      if (!res.ok || !res.body) {
        return this.playGreeting(voice);
      }

      const sentenceQueue: string[] = [];
      let producerDone = false;
      let wakeConsumer: (() => void) | null = null;
      let fellBackToGreet = false;
      let finalText = "";

      const notifyConsumer = () => {
        if (wakeConsumer) {
          const fn = wakeConsumer;
          wakeConsumer = null;
          fn();
        }
      };

      const enqueueSentence = (sentence: string) => {
        if (!sentence.trim()) return;
        sentenceQueue.push(sentence);
        notifyConsumer();
      };

      const consumerPromise = (async (): Promise<boolean> => {
        for (;;) {
          while (sentenceQueue.length === 0) {
            if (producerDone || controller.signal.aborted || gen !== this.generation) {
              return true;
            }
            await new Promise<void>((resolve) => {
              wakeConsumer = resolve;
            });
          }
          const nextSentence = sentenceQueue.shift();
          if (!nextSentence) continue;
          const ok = await this.streamSentencePcm(
            audioCtx,
            nextSentence,
            voice,
            id,
            gen,
            controller.signal,
          );
          if (!ok) return false;
        }
      })();

      const reader = res.body.getReader();
      const decoder = new TextDecoder();
      const acc = new SpeechSentenceAccumulator();
      let lineBuf = "";

      try {
        for (;;) {
          const { done, value } = await reader.read();
          if (done) break;
          if (controller.signal.aborted || gen !== this.generation) {
            await reader.cancel().catch(() => {});
            break;
          }
          lineBuf += decoder.decode(value, { stream: true });
          const lines = lineBuf.split(/\r?\n/);
          lineBuf = lines.pop() ?? "";
          for (const rawLine of lines) {
            const line = rawLine.trim();
            if (!line.startsWith("data:")) continue;
            const payloadStr = line.slice(5).trim();
            if (!payloadStr) continue;
            try {
              const ev = JSON.parse(payloadStr) as {
                type?: string;
                delta?: string;
                text?: string;
              };
              if (ev.type === "greet") {
                fellBackToGreet = true;
                finalText = ev.text || "";
              } else if (ev.type === "delta" && ev.delta) {
                finalText += ev.delta;
                for (const s of acc.push(ev.delta)) enqueueSentence(s);
              } else if (ev.type === "done") {
                if (ev.text && !finalText) finalText = ev.text;
                for (const s of acc.flush()) enqueueSentence(s);
              }
            } catch {}
          }
        }
        for (const s of acc.flush()) enqueueSentence(s);
      } finally {
        reader.releaseLock();
        producerDone = true;
        notifyConsumer();
      }

      if (fellBackToGreet && !controller.signal.aborted && gen === this.generation) {
        await consumerPromise;
        return this.playGreeting(voice);
      }

      if (finalText.trim()) {
        this.update({ lastGreetingText: finalText.trim() });
      }
      const consumerOk = await consumerPromise;
      if (!consumerOk || controller.signal.aborted || gen !== this.generation) {
        return finalText.trim() || null;
      }

      await this.waitForAudioDrain(audioCtx, gen);
      if (gen === this.generation) {
        this.cleanupAudio();
        if (this.snapshot.activeId === id) {
          this.update({ status: "idle", activeId: null });
        }
      }
      return finalText.trim() || null;
    } catch (err) {
      if (controller.signal.aborted || gen !== this.generation) return null;
      this.cleanupAudio();
      this.update({
        status: "error",
        activeId: null,
        error: err instanceof Error ? err.message : "会话速报播报失败",
      });
      return null;
    } finally {
      if (this.abortController === controller) {
        this.abortController = null;
      }
    }
  }

  async runLiveTurn(
    payload: CompanionVoiceLiveTurnRequest,
    callbacks?: {
      readonly onTranscript?: (text: string) => void;
      readonly onIgnored?: (reason: "voiceprint_mismatch" | "no_speech") => void;
      readonly onConfirmCommand?: (action: "send" | "cancel", spokenReply: string) => void;
      readonly onSpeechDelta?: (delta: string) => void;
      readonly onIntent?: (intent: "qa" | "command") => void;
    },
  ): Promise<CompanionVoiceAssistResponse | null> {
    const url = voiceUrl("live-turn");
    if (!url) {
      throw new Error("未配置 Companion 语音地址");
    }

    this.stop();
    const gen = this.generation;
    const controller = new AbortController();
    this.abortController = controller;
    const id = `live-${Date.now()}`;
    const voice = this.snapshot.selectedVoice || "typhon";
    const audioCtx = typeof ReadableStream !== "undefined" ? createBrowserAudioContext() : null;
    if (audioCtx) {
      this.activeAudioCtx = audioCtx;
      this.nextStartTime = 0;
      if (audioCtx.state === "suspended") {
        await audioCtx.resume().catch(() => {});
      }
    }

    try {
      this.update({ status: "summarizing", activeId: id, error: null });
      const res = await fetch(url, {
        method: "POST",
        credentials: "include",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(payload),
        signal: controller.signal,
      });

      if (res.status === 401 || res.status === 403) {
        this.update({
          status: "error",
          activeId: null,
          authRequired: true,
          error: "请先在「节点与状态」登录管理员账号以启用 G14 语音助手",
        });
        throw new Error("请先在「节点与状态」登录管理员账号以启用 G14 语音助手");
      }

      if (!res.ok || !res.body) {
        const errBody = (await res.json().catch(() => ({}))) as { error?: string };
        throw new Error(errBody.error || `语音助手请求失败 (HTTP ${res.status})`);
      }

      const sentenceQueue: string[] = [];
      let producerDone = false;
      let wakeConsumer: (() => void) | null = null;
      let finalResult: CompanionVoiceAssistResponse | null = null;
      let streamError: string | null = null;

      const notifyConsumer = () => {
        if (wakeConsumer) {
          const fn = wakeConsumer;
          wakeConsumer = null;
          fn();
        }
      };

      const enqueueSentence = (sentence: string) => {
        if (!sentence.trim()) return;
        sentenceQueue.push(sentence);
        notifyConsumer();
      };

      const consumerPromise = (async (): Promise<boolean> => {
        if (!audioCtx) return true;
        for (;;) {
          while (sentenceQueue.length === 0) {
            if (producerDone || controller.signal.aborted || gen !== this.generation) {
              return true;
            }
            await new Promise<void>((resolve) => {
              wakeConsumer = resolve;
            });
          }
          const nextSentence = sentenceQueue.shift();
          if (!nextSentence) continue;
          const ok = await this.streamSentencePcm(
            audioCtx,
            nextSentence,
            voice,
            id,
            gen,
            controller.signal,
          );
          if (!ok) return false;
        }
      })();

      const reader = res.body.getReader();
      const decoder = new TextDecoder();
      const acc = new SpeechSentenceAccumulator();
      let lineBuf = "";

      try {
        for (;;) {
          const { done, value } = await reader.read();
          if (done) break;
          if (controller.signal.aborted || gen !== this.generation) {
            await reader.cancel().catch(() => {});
            break;
          }
          lineBuf += decoder.decode(value, { stream: true });
          const lines = lineBuf.split(/\r?\n/);
          lineBuf = lines.pop() ?? "";
          for (const rawLine of lines) {
            const line = rawLine.trim();
            if (!line.startsWith("data:")) continue;
            const payloadStr = line.slice(5).trim();
            if (!payloadStr) continue;
            try {
              const ev = JSON.parse(payloadStr) as CompanionVoiceLiveTurnEvent;
              if (ev.type === "transcript") {
                callbacks?.onTranscript?.(ev.text);
              } else if (ev.type === "ignored") {
                callbacks?.onIgnored?.(ev.reason);
              } else if (ev.type === "confirm_command") {
                callbacks?.onConfirmCommand?.(ev.action, ev.spokenReply);
              } else if (ev.type === "intent") {
                callbacks?.onIntent?.(ev.intent);
              } else if (ev.type === "speech_delta") {
                callbacks?.onSpeechDelta?.(ev.delta);
                for (const s of acc.push(ev.delta)) enqueueSentence(s);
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
              } else if (ev.type === "done") {
                for (const s of acc.flush()) enqueueSentence(s);
              }
            } catch {}
          }
        }
        for (const s of acc.flush()) enqueueSentence(s);
      } finally {
        reader.releaseLock();
        producerDone = true;
        notifyConsumer();
      }

      if (streamError) {
        throw new Error(streamError);
      }

      const consumerOk = await consumerPromise;
      if (audioCtx && consumerOk && !controller.signal.aborted && gen === this.generation) {
        await this.waitForAudioDrain(audioCtx, gen);
      }
      if (gen === this.generation) {
        this.cleanupAudio();
        if (this.snapshot.activeId === id) {
          this.update({ status: "idle", activeId: null });
        }
      }
      return finalResult;
    } catch (err) {
      if (controller.signal.aborted || gen !== this.generation) return null;
      this.cleanupAudio();
      this.update({
        status: "error",
        activeId: null,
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

export const g14VoiceController = new G14VoiceController();

export function useG14VoiceState(): G14VoiceSnapshot {
  return useSyncExternalStore(g14VoiceController.subscribe, g14VoiceController.getSnapshot);
}
