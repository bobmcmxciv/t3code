import { requireOptionalNativeModule } from "expo";

export interface LocalTtsModelStatus {
  readonly modelId: string;
  readonly installed: boolean;
  readonly modelDir: string;
  readonly sizeBytes: number;
  readonly filesCount: number;
  readonly loaded: boolean;
  readonly sampleRate: number;
  readonly numSpeakers: number;
}

export interface LocalTtsDownloadProgressEvent {
  readonly modelId: string;
  readonly phase: "downloading" | "verifying" | "extracting" | "ready";
  readonly bytesWritten: number;
  readonly totalBytes: number;
  readonly progress: number;
}

export interface LocalTtsDownloadResult {
  readonly modelId: string;
  readonly installed: boolean;
  readonly modelDir: string;
  readonly sizeBytes: number;
  readonly sha256: string;
}

export interface LocalTtsLoadResult {
  readonly modelId: string;
  readonly sampleRate: number;
  readonly numSpeakers: number;
}

export interface LocalTtsSpeakResult {
  readonly durationMs: number;
  readonly firstChunkMs: number;
  readonly sampleRate: number;
  readonly cancelled: boolean;
  readonly rtf: number;
}

export interface LocalTtsSynthesizeWavResult {
  readonly sampleRate: number;
  readonly numSamples: number;
  readonly elapsedMs: number;
  readonly audioMs: number;
  readonly rtf: number;
  readonly outputPath: string;
}

export interface T3LocalTtsNativeModule {
  isAvailable(): boolean;
  getModelStatus(modelId: string): Promise<LocalTtsModelStatus>;
  downloadAndInstallModel(
    modelId: string,
    url: string,
    expectedSha256: string | null,
  ): Promise<LocalTtsDownloadResult>;
  cancelDownload(): Promise<void>;
  deleteModel(modelId: string): Promise<void>;
  loadModel(modelId: string, numThreads: number | null): Promise<LocalTtsLoadResult>;
  unloadModel(): Promise<void>;
  speakStream(
    modelId: string,
    text: string,
    speakerId: number,
    speed: number,
  ): Promise<LocalTtsSpeakResult>;
  stop(): Promise<void>;
  synthesizeToWav(
    modelId: string,
    text: string,
    speakerId: number,
    speed: number,
    outputPath: string,
  ): Promise<LocalTtsSynthesizeWavResult>;
  addListener?(
    eventName: "onDownloadProgress",
    listener: (event: LocalTtsDownloadProgressEvent) => void,
  ): { remove(): void };
}

let cachedModule: T3LocalTtsNativeModule | null | undefined;

export function getLocalTtsNativeModule(): T3LocalTtsNativeModule | null {
  if (cachedModule !== undefined) {
    return cachedModule;
  }
  try {
    const mod = requireOptionalNativeModule<T3LocalTtsNativeModule>("T3LocalTts");
    cachedModule = mod && typeof mod.isAvailable === "function" && mod.isAvailable() ? mod : null;
  } catch {
    cachedModule = null;
  }
  return cachedModule;
}
