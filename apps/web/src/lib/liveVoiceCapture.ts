/* oxlint-disable t3code/no-untranslated-copy -- Chinese-only live voice capture module */
import {
  computePcmRms,
  downsampleFloat32ToPcm16,
  type CompanionVoiceListenMode,
} from "@t3tools/shared/companionVoice";

export interface LiveMicCaptureOptions {
  readonly getListenMode: () => CompanionVoiceListenMode;
  readonly isAssistantSpeaking: () => boolean;
  readonly isBusy: () => boolean;
  readonly onLevel: (level: number) => void;
  readonly onHearingChange: (hearing: boolean) => void;
  readonly onBargeIn: () => void;
  readonly onUtterance: (pcm16k: Int16Array) => void;
}

const TARGET_SAMPLE_RATE = 16000;
const PRE_ROLL_SAMPLES = Math.round(TARGET_SAMPLE_RATE * 0.32);
const SPEECH_START_RMS = 0.016;
const SPEECH_CONTINUE_RMS = 0.011;
const BARGE_IN_RMS = 0.036;
const SPEECH_START_MS = 100;
const BARGE_IN_SUSTAIN_MS = 420;
const SILENCE_HANGOVER_MS = 820;
const MIN_UTTERANCE_MS = 260;
const MAX_UTTERANCE_MS = 24_000;

function concatInt16Chunks(chunks: readonly Int16Array[]): Int16Array {
  let total = 0;
  for (const c of chunks) total += c.length;
  const out = new Int16Array(total);
  let offset = 0;
  for (const c of chunks) {
    out.set(c, offset);
    offset += c.length;
  }
  return out;
}

export class LiveMicVadCapture {
  private stream: MediaStream | null = null;
  private audioCtx: AudioContext | null = null;
  private sourceNode: MediaStreamAudioSourceNode | null = null;
  private processorNode: ScriptProcessorNode | null = null;
  private silentGainNode: GainNode | null = null;
  private muted = false;
  private disposed = false;

  // Ring buffer for pre-roll audio before speech onset
  private preRollChunks: Int16Array[] = [];
  private preRollSamples = 0;

  // Active utterance state
  private capturing = false;
  private manualCapturing = false;
  private captureChunks: Int16Array[] = [];
  private captureSamples = 0;
  private onsetMs = 0;
  private silenceMs = 0;
  private bargeInMs = 0;
  private lastLevelEmitAt = 0;

  constructor(private readonly opts: LiveMicCaptureOptions) {}

  async start(): Promise<void> {
    if (this.disposed) return;
    if (!navigator.mediaDevices?.getUserMedia) {
      throw new Error("当前浏览器不支持麦克风采集，请确认使用 HTTPS 访问");
    }

    const AudioCtxCtor =
      window.AudioContext ??
      (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
    if (!AudioCtxCtor) {
      throw new Error("当前浏览器不支持 AudioContext");
    }

    this.stream = await navigator.mediaDevices.getUserMedia({
      audio: {
        channelCount: 1,
        echoCancellation: true,
        noiseSuppression: true,
        autoGainControl: true,
      },
    });

    if (this.disposed) {
      this.cleanupTracks();
      return;
    }

    const ctx = new AudioCtxCtor();
    this.audioCtx = ctx;
    if (ctx.state === "suspended") {
      await ctx.resume().catch(() => {});
    }

    const source = ctx.createMediaStreamSource(this.stream);
    const processor = ctx.createScriptProcessor(2048, 1, 1);
    const silentGain = ctx.createGain();
    silentGain.gain.value = 0;

    this.sourceNode = source;
    this.processorNode = processor;
    this.silentGainNode = silentGain;

    processor.onaudioprocess = (ev) => {
      if (this.disposed) return;
      const input = ev.inputBuffer.getChannelData(0);
      this.handleAudioFrame(input, ctx.sampleRate || 48000);
    };

    source.connect(processor);
    processor.connect(silentGain);
    silentGain.connect(ctx.destination);
  }

  setMuted(muted: boolean): void {
    this.muted = muted;
    if (muted) {
      this.resetCapture(false);
      this.opts.onLevel(0);
    }
  }

  startManualTurn(): void {
    if (this.disposed || this.muted) return;
    this.resetCapture(false);
    this.manualCapturing = true;
    this.capturing = true;
    this.opts.onHearingChange(true);
  }

  flushNow(): boolean {
    if (!this.capturing && !this.manualCapturing) return false;
    const pcm = concatInt16Chunks(this.captureChunks);
    this.resetCapture(false);
    if (pcm.length < Math.round((TARGET_SAMPLE_RATE * MIN_UTTERANCE_MS) / 1000)) {
      return false;
    }
    this.opts.onUtterance(pcm);
    return true;
  }

  dispose(): void {
    this.disposed = true;
    this.resetCapture(false);
    try {
      if (this.processorNode) {
        this.processorNode.onaudioprocess = null;
        this.processorNode.disconnect();
      }
      this.sourceNode?.disconnect();
      this.silentGainNode?.disconnect();
    } catch {}
    this.processorNode = null;
    this.sourceNode = null;
    this.silentGainNode = null;
    if (this.audioCtx) {
      const ctx = this.audioCtx;
      this.audioCtx = null;
      void ctx.close().catch(() => {});
    }
    this.cleanupTracks();
    this.opts.onLevel(0);
  }

  private cleanupTracks(): void {
    if (!this.stream) return;
    for (const track of this.stream.getTracks()) {
      try {
        track.stop();
      } catch {}
    }
    this.stream = null;
  }

  private resetCapture(keepPreRoll: boolean): void {
    const wasCapturing = this.capturing || this.manualCapturing;
    this.capturing = false;
    this.manualCapturing = false;
    this.captureChunks = [];
    this.captureSamples = 0;
    this.onsetMs = 0;
    this.silenceMs = 0;
    this.bargeInMs = 0;
    if (!keepPreRoll) {
      this.preRollChunks = [];
      this.preRollSamples = 0;
    }
    if (wasCapturing) {
      this.opts.onHearingChange(false);
    }
  }

  private pushPreRoll(pcm: Int16Array): void {
    this.preRollChunks.push(pcm);
    this.preRollSamples += pcm.length;
    while (this.preRollSamples > PRE_ROLL_SAMPLES && this.preRollChunks.length > 1) {
      const dropped = this.preRollChunks.shift();
      if (dropped) this.preRollSamples -= dropped.length;
    }
  }

  private handleAudioFrame(frame: Float32Array, inputSampleRate: number): void {
    if (this.muted) return;

    const frameMs = (frame.length / inputSampleRate) * 1000;
    const rms = computePcmRms(frame);
    const now = performance.now();
    if (now - this.lastLevelEmitAt >= 65) {
      this.lastLevelEmitAt = now;
      this.opts.onLevel(Math.min(1, rms * 10));
    }

    const pcm = downsampleFloat32ToPcm16(frame, inputSampleRate, TARGET_SAMPLE_RATE);
    if (pcm.length === 0) return;

    const mode = this.opts.getListenMode();
    if (mode === "manual") {
      if (!this.manualCapturing) return;
      this.captureChunks.push(pcm);
      this.captureSamples += pcm.length;
      if ((this.captureSamples / TARGET_SAMPLE_RATE) * 1000 >= MAX_UTTERANCE_MS) {
        this.flushNow();
      }
      return;
    }

    // Do not start a brand-new utterance while server is thinking (allow barge-in only during speaking)
    const speaking = this.opts.isAssistantSpeaking();
    const busy = this.opts.isBusy();

    if (speaking) {
      this.pushPreRoll(pcm);
      if (rms >= BARGE_IN_RMS) {
        this.bargeInMs += frameMs;
        if (this.bargeInMs >= BARGE_IN_SUSTAIN_MS) {
          this.bargeInMs = 0;
          this.opts.onBargeIn();
          this.beginVadCapture();
        }
      } else {
        this.bargeInMs = Math.max(0, this.bargeInMs - frameMs * 0.5);
      }
      return;
    }

    this.bargeInMs = 0;

    if (busy && !this.capturing) {
      this.pushPreRoll(pcm);
      return;
    }

    if (!this.capturing) {
      this.pushPreRoll(pcm);
      if (rms >= SPEECH_START_RMS) {
        this.onsetMs += frameMs;
        if (this.onsetMs >= SPEECH_START_MS) {
          this.beginVadCapture();
        }
      } else {
        this.onsetMs = 0;
      }
      return;
    }

    // Currently capturing an utterance
    this.captureChunks.push(pcm);
    this.captureSamples += pcm.length;

    const totalMs = (this.captureSamples / TARGET_SAMPLE_RATE) * 1000;
    if (rms >= SPEECH_CONTINUE_RMS) {
      this.silenceMs = 0;
    } else {
      this.silenceMs += frameMs;
    }

    if (this.silenceMs >= SILENCE_HANGOVER_MS || totalMs >= MAX_UTTERANCE_MS) {
      const collected = concatInt16Chunks(this.captureChunks);
      this.resetCapture(false);
      if ((collected.length / TARGET_SAMPLE_RATE) * 1000 >= MIN_UTTERANCE_MS) {
        this.opts.onUtterance(collected);
      }
    }
  }

  private beginVadCapture(): void {
    this.capturing = true;
    this.onsetMs = 0;
    this.silenceMs = 0;
    this.captureChunks = [...this.preRollChunks];
    this.captureSamples = this.preRollSamples;
    this.preRollChunks = [];
    this.preRollSamples = 0;
    this.opts.onHearingChange(true);
  }
}
