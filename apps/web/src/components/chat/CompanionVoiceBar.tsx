/* oxlint-disable t3code/no-untranslated-copy -- Chinese-only Companion G14 voice assistant bar */
import type { EnvironmentId } from "@t3tools/contracts";
import {
  selectRecentVoiceSessionMessages,
  type CompanionVoiceAssistMode,
  type CompanionVoiceAssistResponse,
} from "@t3tools/shared/companionVoice";
import {
  AudioLinesIcon,
  ChevronDownIcon,
  ChevronUpIcon,
  Loader2Icon,
  MicIcon,
  MicOffIcon,
  SendIcon,
  SquareIcon,
  Volume2Icon,
  VolumeXIcon,
  XIcon,
} from "lucide-react";
import { useEffect, useRef, useState } from "react";

import { g14VoiceController, useG14VoiceState } from "~/lib/companionVoice";
import { useEnvironmentSpeechInput } from "~/speech/useEnvironmentSpeechInput";
import type { ChatMessage } from "~/types";
import { Button } from "../ui/button";

interface CompanionVoiceBarProps {
  readonly environmentId: EnvironmentId;
  readonly threadId: string | null;
  readonly threadTitle: string | null;
  readonly projectTitle: string | null;
  readonly messages: readonly ChatMessage[];
  readonly pendingRequestSummary?: string | null;
  readonly canSendToThread: boolean;
  readonly onSendInstruction: (instruction: string) => Promise<void>;
  readonly onFillComposer: (instruction: string) => void;
}

type BrowserSpeechRecognitionCtor = new () => {
  lang: string;
  interimResults: boolean;
  continuous: boolean;
  onresult: ((ev: { results: ArrayLike<ArrayLike<{ transcript: string }>> }) => void) | null;
  onerror: ((ev: { error?: string }) => void) | null;
  onend: (() => void) | null;
  start(): void;
  stop(): void;
};

function getBrowserSpeechRecognitionCtor(): BrowserSpeechRecognitionCtor | null {
  if (typeof window === "undefined") return null;
  const w = window as unknown as {
    SpeechRecognition?: BrowserSpeechRecognitionCtor;
    webkitSpeechRecognition?: BrowserSpeechRecognitionCtor;
  };
  return w.SpeechRecognition ?? w.webkitSpeechRecognition ?? null;
}

export function CompanionVoiceBar({
  environmentId,
  threadId,
  threadTitle,
  projectTitle,
  messages,
  pendingRequestSummary,
  canSendToThread,
  onSendInstruction,
  onFillComposer,
}: CompanionVoiceBarProps) {
  const voice = useG14VoiceState();
  const [expanded, setExpanded] = useState(false);
  const [mode, setMode] = useState<CompanionVoiceAssistMode>("auto");
  const [inputText, setInputText] = useState("");
  const [submitting, setSubmitting] = useState(false);
  const [sendingInstruction, setSendingInstruction] = useState(false);
  const [assistError, setAssistError] = useState<string | null>(null);
  const [lastTranscript, setLastTranscript] = useState<string | null>(null);
  const [lastResult, setLastResult] = useState<CompanionVoiceAssistResponse | null>(null);
  const [editedInstruction, setEditedInstruction] = useState("");
  const [browserListening, setBrowserListening] = useState(false);
  const recognitionRef = useRef<InstanceType<BrowserSpeechRecognitionCtor> | null>(null);

  const recentSessionMessages = selectRecentVoiceSessionMessages(
    messages.map((m) => ({ role: m.role, text: m.text })),
    8,
    1000,
  );

  // Track latest completed assistant message for optional G14 auto-broadcast
  let latestCompletedAssistant: ChatMessage | null = null;
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    const m = messages[i];
    if (m && m.role === "assistant" && !m.streaming && m.text.trim().length > 0) {
      latestCompletedAssistant = m;
      break;
    }
  }

  const seenAutoSpeakRef = useRef<{ threadId: string | null; messageId: string | null }>({
    threadId: null,
    messageId: null,
  });

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- triggers G14 TTS when a new assistant reply finishes
  useEffect(() => {
    if (seenAutoSpeakRef.current.threadId !== threadId) {
      seenAutoSpeakRef.current = {
        threadId,
        messageId: latestCompletedAssistant?.id ?? null,
      };
      return;
    }
    const nextId = latestCompletedAssistant?.id ?? null;
    if (!nextId || nextId === seenAutoSpeakRef.current.messageId) return;
    seenAutoSpeakRef.current = { threadId, messageId: nextId };
    if (voice.autoSpeak && latestCompletedAssistant) {
      void g14VoiceController.speak(latestCompletedAssistant.id, latestCompletedAssistant.text, {
        summarize: true,
      });
    }
  }, [latestCompletedAssistant, threadId, voice.autoSpeak]);

  // Lazy-load G14 catalog when expanded
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- loads G14 voice list when user opens voice panel
  useEffect(() => {
    if (expanded && !voice.catalog && !voice.catalogLoading) {
      void g14VoiceController.loadCatalog();
    }
  }, [expanded, voice.catalog, voice.catalogLoading]);

  const submitVoiceAssist = async (
    rawTranscript: string,
    overrideMode?: CompanionVoiceAssistMode,
  ) => {
    const transcript = rawTranscript.trim();
    if (!transcript || submitting) return;
    setSubmitting(true);
    setAssistError(null);
    setLastTranscript(transcript);
    try {
      const res = await g14VoiceController.requestSessionAssist({
        transcript,
        mode: overrideMode ?? mode,
        ...(threadTitle ? { threadTitle } : {}),
        ...(projectTitle ? { projectTitle } : {}),
        ...(pendingRequestSummary ? { pendingRequest: pendingRequestSummary } : {}),
        messages: recentSessionMessages,
      });
      setLastResult(res);
      setInputText("");
      if (res.intent === "command" && res.instruction) {
        setEditedInstruction(res.instruction);
      } else {
        setEditedInstruction("");
      }
      if (res.spokenReply) {
        void g14VoiceController.speak(`assist-${Date.now()}`, res.spokenReply, {
          summarize: false,
        });
      }
    } catch (err) {
      setAssistError(err instanceof Error ? err.message : "语音助手处理失败");
    } finally {
      setSubmitting(false);
    }
  };

  // Reuse Hapi Code's native environment speech input (Whisper / Apple Speech) when available
  const envSpeech = useEnvironmentSpeechInput({
    environmentId,
    ownerKey: `g14-voice-assist:${threadId ?? "draft"}`,
    offerSetup: false,
    readDraft: () => ({ text: "", selection: { start: 0, end: 0 } }),
    commitDraft: (text) => {
      const clean = text.trim();
      if (!clean) return;
      setInputText(clean);
      void submitVoiceAssist(clean);
    },
  });

  const envPhase = envSpeech.state.phase;
  const isEnvRecording = envPhase === "recording" || envPhase === "preparing";
  const isEnvTranscribing = envPhase === "transcribing" || envPhase === "post-processing";
  const isListening = isEnvRecording || isEnvTranscribing || browserListening;

  const toggleMic = () => {
    setAssistError(null);
    if (isEnvRecording) {
      void envSpeech.stop();
      return;
    }
    if (browserListening && recognitionRef.current) {
      try {
        recognitionRef.current.stop();
      } catch {}
      setBrowserListening(false);
      return;
    }
    // Barge-in: stop G14 playback while user speaks
    g14VoiceController.stop();

    if (envSpeech.available) {
      void envSpeech.start();
      return;
    }

    const Ctor = getBrowserSpeechRecognitionCtor();
    if (!Ctor) {
      setAssistError("当前浏览器不支持直接语音识别，可直接输入或使用系统听写后提交");
      return;
    }
    try {
      const rec = new Ctor();
      rec.lang = "zh-CN";
      rec.interimResults = true;
      rec.continuous = false;
      let latest = "";
      rec.onresult = (ev) => {
        const parts: string[] = [];
        for (let i = 0; i < ev.results.length; i += 1) {
          const item = ev.results[i]?.[0]?.transcript;
          if (item) parts.push(item);
        }
        latest = parts.join("").trim();
        if (latest) setInputText(latest);
      };
      rec.onerror = (ev) => {
        setBrowserListening(false);
        if (ev.error && ev.error !== "aborted" && ev.error !== "no-speech") {
          setAssistError(`语音识别失败：${ev.error}`);
        }
      };
      rec.onend = () => {
        setBrowserListening(false);
        recognitionRef.current = null;
        if (latest) {
          void submitVoiceAssist(latest);
        }
      };
      recognitionRef.current = rec;
      setBrowserListening(true);
      rec.start();
    } catch (err) {
      setBrowserListening(false);
      setAssistError(err instanceof Error ? err.message : "启动浏览器语音识别失败");
    }
  };

  const handleSendInstruction = async () => {
    const text = editedInstruction.trim();
    if (!text || sendingInstruction) return;
    setSendingInstruction(true);
    setAssistError(null);
    try {
      await onSendInstruction(text);
      setLastResult(null);
      setEditedInstruction("");
      setLastTranscript(null);
    } catch (err) {
      setAssistError(err instanceof Error ? err.message : "发送指令失败");
    } finally {
      setSendingInstruction(false);
    }
  };

  const isSpeakingOrBusy =
    voice.status === "summarizing" ||
    voice.status === "synthesizing" ||
    voice.status === "speaking";

  return (
    <div className="mb-1.5">
      <div className="flex flex-wrap items-center justify-between gap-1.5 px-1">
        <div className="flex items-center gap-1.5">
          <button
            type="button"
            onClick={() => setExpanded((prev) => !prev)}
            className="inline-flex items-center gap-1.5 rounded-full border border-border/70 bg-card/80 px-2.5 py-1 text-xs font-medium text-foreground transition-colors hover:bg-accent"
          >
            <AudioLinesIcon className="size-3.5 text-primary" />
            <span>G14 语音助手</span>
            {voice.catalog?.online ? (
              <span className="size-1.5 rounded-full bg-success" />
            ) : null}
            {expanded ? (
              <ChevronDownIcon className="size-3 text-muted-foreground" />
            ) : (
              <ChevronUpIcon className="size-3 text-muted-foreground" />
            )}
          </button>

          <button
            type="button"
            onClick={() => g14VoiceController.setAutoSpeak(!voice.autoSpeak)}
            className={
              voice.autoSpeak
                ? "inline-flex items-center gap-1 rounded-full border border-primary/40 bg-primary/10 px-2 py-1 text-xs font-medium text-primary"
                : "inline-flex items-center gap-1 rounded-full border border-border/60 bg-card/60 px-2 py-1 text-xs text-muted-foreground hover:text-foreground"
            }
          >
            {voice.autoSpeak ? (
              <Volume2Icon className="size-3" />
            ) : (
              <VolumeXIcon className="size-3" />
            )}
            <span>自动播报{voice.autoSpeak ? "：开" : ""}</span>
          </button>

          {isSpeakingOrBusy ? (
            <button
              type="button"
              onClick={() => g14VoiceController.stop()}
              className="inline-flex items-center gap-1 rounded-full border border-destructive/40 bg-destructive/10 px-2 py-1 text-xs font-medium text-destructive"
            >
              {voice.status === "speaking" ? (
                <SquareIcon className="size-3 fill-current" />
              ) : (
                <Loader2Icon className="size-3 animate-spin" />
              )}
              <span>
                {voice.status === "speaking"
                  ? "停止播报"
                  : voice.status === "summarizing"
                    ? "摘要中…"
                    : "G14 合成中…"}
              </span>
            </button>
          ) : null}
        </div>

        {voice.error && !expanded ? (
          <span className="truncate text-xs text-destructive">{voice.error}</span>
        ) : null}
      </div>

      {expanded ? (
        <div className="mt-1.5 rounded-xl border border-border/80 bg-card/95 p-3 shadow-sm">
          {/* Header: status + voice selector + mode tabs */}
          <div className="flex flex-wrap items-center justify-between gap-2 border-b border-border/60 pb-2">
            <div className="flex flex-wrap items-center gap-2 text-xs">
              <span className="inline-flex items-center gap-1 font-medium text-foreground">
                <AudioLinesIcon className="size-3.5 text-primary" />
                G14 VoxCPM2
              </span>
              {voice.catalog ? (
                <span className="text-muted-foreground">
                  {voice.catalog.online
                    ? `在线 · ${voice.catalog.voices.length} 声线`
                    : `离线 (${voice.catalog.status})`}
                </span>
              ) : voice.catalogLoading ? (
                <span className="text-muted-foreground">连接中…</span>
              ) : null}
              {voice.catalog?.voices.length ? (
                <select
                  aria-label="选择 G14 语音声线"
                  value={voice.selectedVoice}
                  onChange={(e) => void g14VoiceController.setSelectedVoice(e.target.value)}
                  className="max-w-44 rounded-md border border-border bg-background px-2 py-0.5 text-xs text-foreground"
                >
                  {voice.catalog.voices.map((v) => (
                    <option key={v.id} value={v.id}>
                      {v.name || v.id}
                    </option>
                  ))}
                </select>
              ) : null}
            </div>

            <div className="flex items-center gap-1">
              {(
                [
                  { id: "auto", label: "智能" },
                  { id: "qa", label: "语音问答" },
                  { id: "command", label: "语音指令" },
                ] as const
              ).map((tab) => (
                <button
                  key={tab.id}
                  type="button"
                  onClick={() => setMode(tab.id)}
                  className={
                    mode === tab.id
                      ? "rounded-md bg-primary px-2 py-0.5 text-xs font-medium text-primary-foreground"
                      : "rounded-md bg-muted/60 px-2 py-0.5 text-xs text-muted-foreground hover:text-foreground"
                  }
                >
                  {tab.label}
                </button>
              ))}
              <button
                type="button"
                aria-label="收起语音助手"
                onClick={() => setExpanded(false)}
                className="ml-1 rounded-md p-1 text-muted-foreground hover:bg-accent hover:text-foreground"
              >
                <XIcon className="size-3.5" />
              </button>
            </div>
          </div>

          {/* Voice talk + text input row */}
          <div className="mt-2.5 flex items-center gap-2">
            <Button
              type="button"
              size="sm"
              variant={isListening ? "destructive" : "default"}
              onClick={toggleMic}
              disabled={submitting || isEnvTranscribing}
              className="shrink-0"
            >
              {isEnvTranscribing ? (
                <Loader2Icon className="size-3.5 animate-spin" />
              ) : isListening ? (
                <MicOffIcon className="size-3.5" />
              ) : (
                <MicIcon className="size-3.5" />
              )}
              <span>
                {isEnvTranscribing
                  ? "转写中…"
                  : isListening
                    ? "结束说话"
                    : "语音对话"}
              </span>
            </Button>

            <input
              type="text"
              value={inputText}
              onChange={(e) => setInputText(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === "Enter" && !e.shiftKey) {
                  e.preventDefault();
                  void submitVoiceAssist(inputText);
                }
              }}
              placeholder={
                mode === "command"
                  ? "说出或输入要交给当前会话执行的指令…"
                  : mode === "qa"
                    ? "询问当前会话进度、改动或报错…"
                    : "直接说话提问，或下达编程指令…"
              }
              className="min-w-0 flex-1 rounded-lg border border-border bg-background px-2.5 py-1.5 text-xs text-foreground placeholder:text-muted-foreground focus:outline-none focus:ring-1 focus:ring-inset focus:ring-ring"
            />

            <Button
              type="button"
              size="sm"
              variant="outline"
              disabled={submitting || !inputText.trim()}
              onClick={() => void submitVoiceAssist(inputText)}
              className="shrink-0"
            >
              {submitting ? <Loader2Icon className="size-3.5 animate-spin" /> : "发送"}
            </Button>
          </div>

          {assistError || voice.error || envSpeech.state.error ? (
            <p className="mt-2 text-xs text-destructive">
              {assistError || voice.error || envSpeech.state.error}
            </p>
          ) : null}

          {/* Q&A response card */}
          {lastResult && lastResult.intent === "qa" ? (
            <div className="mt-2.5 rounded-lg border border-border/70 bg-muted/40 p-2.5 text-xs">
              {lastTranscript ? (
                <p className="text-muted-foreground">问：{lastTranscript}</p>
              ) : null}
              <p className="mt-1 leading-relaxed text-foreground">{lastResult.spokenReply}</p>
              <div className="mt-2 flex items-center gap-2">
                <Button
                  type="button"
                  size="xs"
                  variant="outline"
                  onClick={() =>
                    void g14VoiceController.speak("assist-replay", lastResult.spokenReply, {
                      summarize: false,
                    })
                  }
                >
                  <Volume2Icon className="mr-1 size-3" />
                  G14 重播
                </Button>
                <Button
                  type="button"
                  size="xs"
                  variant="ghost"
                  onClick={() => {
                    setLastResult(null);
                    setLastTranscript(null);
                  }}
                >
                  关闭
                </Button>
              </div>
            </div>
          ) : null}

          {/* Editable Voice Instruction Card (matching HAPI VoiceInstructionCard) */}
          {lastResult && lastResult.intent === "command" ? (
            <div className="mt-2.5 rounded-lg border border-primary/40 bg-primary/5 p-2.5 text-xs">
              <div className="flex items-center justify-between gap-2">
                <span className="font-medium text-primary">语音指令已就绪（可编辑后发送）</span>
                {lastResult.spokenReply ? (
                  <button
                    type="button"
                    onClick={() =>
                      void g14VoiceController.speak("assist-cmd-replay", lastResult.spokenReply, {
                        summarize: false,
                      })
                    }
                    className="inline-flex items-center gap-1 text-muted-foreground hover:text-foreground"
                  >
                    <Volume2Icon className="size-3" />
                    复述
                  </button>
                ) : null}
              </div>
              <textarea
                rows={3}
                value={editedInstruction}
                onChange={(e) => setEditedInstruction(e.target.value)}
                className="mt-2 w-full resize-y rounded-md border border-border bg-background p-2 text-xs text-foreground focus:outline-none focus:ring-1 focus:ring-inset focus:ring-ring"
              />
              <div className="mt-2 flex flex-wrap items-center justify-end gap-2">
                <Button
                  type="button"
                  size="xs"
                  variant="ghost"
                  onClick={() => {
                    setLastResult(null);
                    setEditedInstruction("");
                  }}
                >
                  取消
                </Button>
                <Button
                  type="button"
                  size="xs"
                  variant="outline"
                  disabled={!editedInstruction.trim()}
                  onClick={() => {
                    onFillComposer(editedInstruction.trim());
                    setLastResult(null);
                    setEditedInstruction("");
                  }}
                >
                  填入输入框
                </Button>
                <Button
                  type="button"
                  size="xs"
                  disabled={!canSendToThread || !editedInstruction.trim() || sendingInstruction}
                  onClick={() => void handleSendInstruction()}
                >
                  {sendingInstruction ? (
                    <Loader2Icon className="size-3 animate-spin" />
                  ) : (
                    <SendIcon className="size-3" />
                  )}
                  立即发送给会话
                </Button>
              </div>
            </div>
          ) : null}
        </div>
      ) : null}
    </div>
  );
}
