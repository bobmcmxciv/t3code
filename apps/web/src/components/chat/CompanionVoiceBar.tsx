/* oxlint-disable t3code/no-untranslated-copy -- Chinese-only Companion G14 voice assistant bar */
import type { EnvironmentId } from "@t3tools/contracts";
import {
  encodeInt16PcmToBase64,
  selectRecentVoiceSessionMessages,
  type CompanionVoiceAssistMode,
  type CompanionVoiceAssistResponse,
  type CompanionVoiceListenMode,
  type CompanionVoiceOpeningMode,
  type CompanionVoiceSessionMessage,
} from "@t3tools/shared/companionVoice";
import {
  AudioLinesIcon,
  ChevronDownIcon,
  ChevronUpIcon,
  Loader2Icon,
  MicIcon,
  MicOffIcon,
  PhoneOffIcon,
  SendIcon,
  SquareIcon,
  Volume2Icon,
  VolumeXIcon,
  XIcon,
} from "lucide-react";
import { useEffect, useRef, useState } from "react";

import { g14VoiceController, useG14VoiceState } from "~/lib/companionVoice";
import { LiveMicVadCapture } from "~/lib/liveVoiceCapture";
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

type LiveUiPhase = "idle" | "opening" | "listening" | "hearing" | "thinking" | "speaking";

export function CompanionVoiceBar({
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
  const [statusNotice, setStatusNotice] = useState<string | null>(null);
  const [lastTranscript, setLastTranscript] = useState<string | null>(null);
  const [streamingReply, setStreamingReply] = useState("");
  const [lastResult, setLastResult] = useState<CompanionVoiceAssistResponse | null>(null);
  const [editedInstruction, setEditedInstruction] = useState("");

  // Full-duplex live voice state
  const [liveActive, setLiveActive] = useState(false);
  const [micMuted, setMicMuted] = useState(false);
  const [hearing, setHearing] = useState(false);
  const [openingInFlight, setOpeningInFlight] = useState(false);
  const [micLevel, setMicLevel] = useState(0);

  const captureRef = useRef<LiveMicVadCapture | null>(null);
  const liveActiveRef = useRef(false);
  const submittingRef = useRef(false);
  const voiceHistoryRef = useRef<CompanionVoiceSessionMessage[]>([]);
  const lastResultRef = useRef<CompanionVoiceAssistResponse | null>(null);
  const editedInstructionRef = useRef("");
  const modeRef = useRef<CompanionVoiceAssistMode>(mode);
  const listenModeRef = useRef<CompanionVoiceListenMode>(voice.listenMode);
  const latestContextRef = useRef({
    threadId,
    threadTitle,
    projectTitle,
    pendingRequestSummary,
    canSendToThread,
    recentSessionMessages: [] as CompanionVoiceSessionMessage[],
    onSendInstruction,
  });

  const recentSessionMessages = selectRecentVoiceSessionMessages(
    messages.map((m) => ({ role: m.role, text: m.text })),
    8,
    1000,
  );

  // Sync refs for async VAD / SSE callbacks without stale closures
  modeRef.current = mode;
  listenModeRef.current = voice.listenMode;
  lastResultRef.current = lastResult;
  editedInstructionRef.current = editedInstruction;
  latestContextRef.current = {
    threadId,
    threadTitle,
    projectTitle,
    pendingRequestSummary,
    canSendToThread,
    recentSessionMessages,
    onSendInstruction,
  };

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

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- resets per-thread voice history and triggers optional auto-speak
  useEffect(() => {
    if (seenAutoSpeakRef.current.threadId !== threadId) {
      seenAutoSpeakRef.current = {
        threadId,
        messageId: latestCompletedAssistant?.id ?? null,
      };
      voiceHistoryRef.current = [];
      return;
    }
    const nextId = latestCompletedAssistant?.id ?? null;
    if (!nextId || nextId === seenAutoSpeakRef.current.messageId) return;
    seenAutoSpeakRef.current = { threadId, messageId: nextId };
    if (voice.autoSpeak && latestCompletedAssistant && !liveActiveRef.current) {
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

  // Dispose live microphone capture on unmount
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- releases microphone stream on unmount
  useEffect(() => {
    return () => {
      liveActiveRef.current = false;
      captureRef.current?.dispose();
      captureRef.current = null;
    };
  }, []);

  const sendInstructionText = async (rawText: string) => {
    const text = rawText.trim();
    if (!text || sendingInstruction) return;
    if (!latestContextRef.current.canSendToThread) {
      setAssistError("当前会话暂不可发送指令");
      return;
    }
    setSendingInstruction(true);
    setAssistError(null);
    try {
      await latestContextRef.current.onSendInstruction(text);
      setLastResult(null);
      setEditedInstruction("");
      setLastTranscript(null);
      setStreamingReply("");
      setStatusNotice("指令已发送给当前会话");
    } catch (err) {
      setAssistError(err instanceof Error ? err.message : "发送指令失败");
    } finally {
      setSendingInstruction(false);
    }
  };

  const executeLiveTurn = async (
    input: { readonly audioBase64?: string; readonly transcript?: string },
    overrideMode?: CompanionVoiceAssistMode,
  ) => {
    if (submittingRef.current) return;
    const textInput = input.transcript?.trim();
    if (!input.audioBase64 && !textInput) return;

    submittingRef.current = true;
    setSubmitting(true);
    setAssistError(null);
    setStatusNotice(null);
    setStreamingReply("");
    if (textInput) {
      setLastTranscript(textInput);
    }

    const ctx = latestContextRef.current;
    const pendingInstruction =
      lastResultRef.current?.intent === "command"
        ? editedInstructionRef.current.trim() || lastResultRef.current.instruction || ""
        : "";

    let heardTranscript = textInput || "";

    try {
      const res = await g14VoiceController.runLiveTurn(
        {
          ...(input.audioBase64 ? { audioBase64: input.audioBase64 } : {}),
          ...(textInput ? { transcript: textInput } : {}),
          mode: overrideMode ?? modeRef.current,
          listenMode: listenModeRef.current,
          ...(ctx.threadTitle ? { threadTitle: ctx.threadTitle } : {}),
          ...(ctx.projectTitle ? { projectTitle: ctx.projectTitle } : {}),
          ...(ctx.pendingRequestSummary ? { pendingRequest: ctx.pendingRequestSummary } : {}),
          ...(pendingInstruction ? { pendingInstruction } : {}),
          messages: ctx.recentSessionMessages,
          history: voiceHistoryRef.current.slice(-8),
        },
        {
          onTranscript: (text) => {
            heardTranscript = text;
            setLastTranscript(text);
            setInputText("");
          },
          onIgnored: (reason) => {
            if (reason === "voiceprint_mismatch") {
              setStatusNotice("声纹未匹配，已忽略本次语音");
            }
          },
          onConfirmCommand: (action) => {
            if (action === "send" && pendingInstruction) {
              void sendInstructionText(pendingInstruction);
            } else if (action === "cancel") {
              setLastResult(null);
              setEditedInstruction("");
              setStatusNotice("已取消待发送指令");
            }
          },
          onSpeechDelta: (delta) => {
            setStreamingReply((prev) => prev + delta);
          },
        },
      );

      if (res) {
        setLastResult(res);
        setStreamingReply(res.spokenReply);
        setInputText("");
        if (res.intent === "command" && res.instruction) {
          setEditedInstruction(res.instruction);
        } else {
          setEditedInstruction("");
        }
        if (heardTranscript) {
          voiceHistoryRef.current = [
            ...voiceHistoryRef.current.slice(-6),
            { role: "user", text: heardTranscript },
            { role: "assistant", text: res.spokenReply },
          ];
        }
      }
    } catch (err) {
      setAssistError(err instanceof Error ? err.message : "语音助手处理失败");
    } finally {
      submittingRef.current = false;
      setSubmitting(false);
    }
  };

  const stopLiveSession = () => {
    liveActiveRef.current = false;
    setLiveActive(false);
    setHearing(false);
    setMicMuted(false);
    setOpeningInFlight(false);
    setMicLevel(0);
    captureRef.current?.dispose();
    captureRef.current = null;
    g14VoiceController.stop();
  };

  const startLiveSession = async () => {
    setAssistError(null);
    setStatusNotice(null);
    setExpanded(true);
    g14VoiceController.stop();

    const capture = new LiveMicVadCapture({
      getListenMode: () => listenModeRef.current,
      isAssistantSpeaking: () => g14VoiceController.isSpeaking(),
      isBusy: () => submittingRef.current,
      onLevel: (level) => setMicLevel(level),
      onHearingChange: (next) => setHearing(next),
      onBargeIn: () => {
        setOpeningInFlight(false);
        g14VoiceController.stop();
      },
      onUtterance: (pcm16k) => {
        if (!liveActiveRef.current) return;
        const audioBase64 = encodeInt16PcmToBase64(pcm16k);
        if (!audioBase64) return;
        void executeLiveTurn({ audioBase64 });
      },
    });

    try {
      await capture.start();
    } catch (err) {
      capture.dispose();
      setAssistError(err instanceof Error ? err.message : "无法开启麦克风，请检查浏览器权限");
      return;
    }

    captureRef.current = capture;
    liveActiveRef.current = true;
    setLiveActive(true);
    setMicMuted(false);
    setHearing(false);

    if (!voice.catalog && !voice.catalogLoading) {
      void g14VoiceController.loadCatalog();
    }

    // Play configured opening (cached greet or streaming gpt-6-luna brief)
    if (voice.openingMode !== "off") {
      setOpeningInFlight(true);
      const ctx = latestContextRef.current;
      void g14VoiceController
        .playOpening({
          ...(ctx.threadTitle ? { threadTitle: ctx.threadTitle } : {}),
          ...(ctx.projectTitle ? { projectTitle: ctx.projectTitle } : {}),
          ...(ctx.pendingRequestSummary ? { pendingRequest: ctx.pendingRequestSummary } : {}),
          messages: ctx.recentSessionMessages,
        })
        .then((spoken) => {
          if (spoken && liveActiveRef.current) {
            setStatusNotice(spoken);
          }
        })
        .finally(() => {
          setOpeningInFlight(false);
        });
    }
  };

  const handleToggleLive = () => {
    if (liveActiveRef.current) {
      stopLiveSession();
    } else {
      void startLiveSession();
    }
  };

  const handleToggleMute = () => {
    const next = !micMuted;
    setMicMuted(next);
    captureRef.current?.setMuted(next);
  };

  const handleManualTalkAction = () => {
    const capture = captureRef.current;
    if (!capture) return;
    if (hearing) {
      capture.flushNow();
    } else {
      g14VoiceController.stop();
      setOpeningInFlight(false);
      capture.startManualTurn();
    }
  };

  const handleVoiceChange = (nextVoiceId: string) => {
    void g14VoiceController.setSelectedVoice(nextVoiceId);
    if (voice.openingMode !== "off" && !hearing && !submitting) {
      void g14VoiceController.playGreeting(nextVoiceId).then((spoken) => {
        if (spoken) setStatusNotice(spoken);
      });
    }
  };

  const isSpeakingOrBusy =
    voice.status === "summarizing" ||
    voice.status === "synthesizing" ||
    voice.status === "speaking";

  const livePhase: LiveUiPhase = !liveActive
    ? "idle"
    : openingInFlight
      ? "opening"
      : hearing
        ? "hearing"
        : submitting && voice.status !== "speaking"
          ? "thinking"
          : voice.status === "speaking" || voice.status === "synthesizing"
            ? "speaking"
            : "listening";

  const livePhaseLabel: Record<LiveUiPhase, string> = {
    idle: "",
    opening: "开场播报中",
    listening: micMuted
      ? "已静音"
      : voice.listenMode === "manual"
        ? "等待按键说话"
        : voice.listenMode === "verified"
          ? "声纹聆听中"
          : "聆听中",
    hearing: "正在收音",
    thinking: "识别与思考中",
    speaking: "播报中，可随时开口打断",
  };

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
            {liveActive ? (
              <span className="size-1.5 animate-pulse rounded-full bg-destructive" />
            ) : voice.catalog?.online ? (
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

          {liveActive && !expanded ? (
            <button
              type="button"
              onClick={stopLiveSession}
              className="inline-flex items-center gap-1 rounded-full border border-destructive/40 bg-destructive/10 px-2 py-1 text-xs font-medium text-destructive"
            >
              <PhoneOffIcon className="size-3" />
              <span>{livePhaseLabel[livePhase]}</span>
            </button>
          ) : isSpeakingOrBusy ? (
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
                    : "合成中…"}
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
                    ? `在线，${voice.catalog.voices.length} 声线`
                    : `离线 (${voice.catalog.status})`}
                </span>
              ) : voice.catalogLoading ? (
                <span className="text-muted-foreground">连接中…</span>
              ) : null}
              {voice.catalog?.voices.length ? (
                <select
                  aria-label="选择 G14 语音声线"
                  value={voice.selectedVoice}
                  onChange={(e) => handleVoiceChange(e.target.value)}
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

          {/* Opening & listen mode controls */}
          <div className="mt-2 flex flex-wrap items-center justify-between gap-2 text-[11px] text-muted-foreground">
            <div className="flex flex-wrap items-center gap-3">
              <div className="flex items-center gap-1">
                <span>开场白</span>
                {(
                  [
                    { id: "greet", label: "问候" },
                    { id: "brief", label: "速报" },
                    { id: "off", label: "关闭" },
                  ] as const satisfies ReadonlyArray<{
                    id: CompanionVoiceOpeningMode;
                    label: string;
                  }>
                ).map((item) => (
                  <button
                    key={item.id}
                    type="button"
                    onClick={() => g14VoiceController.setOpeningMode(item.id)}
                    className={
                      voice.openingMode === item.id
                        ? "rounded bg-primary/15 px-1.5 py-0.5 font-medium text-primary"
                        : "rounded px-1.5 py-0.5 hover:bg-muted hover:text-foreground"
                    }
                  >
                    {item.label}
                  </button>
                ))}
              </div>

              <div className="flex items-center gap-1">
                <span>收音</span>
                {(
                  [
                    { id: "auto", label: "免提" },
                    { id: "verified", label: "声纹" },
                    { id: "manual", label: "手动" },
                  ] as const satisfies ReadonlyArray<{
                    id: CompanionVoiceListenMode;
                    label: string;
                  }>
                ).map((item) => (
                  <button
                    key={item.id}
                    type="button"
                    onClick={() => g14VoiceController.setListenMode(item.id)}
                    className={
                      voice.listenMode === item.id
                        ? "rounded bg-primary/15 px-1.5 py-0.5 font-medium text-primary"
                        : "rounded px-1.5 py-0.5 hover:bg-muted hover:text-foreground"
                    }
                  >
                    {item.label}
                  </button>
                ))}
              </div>
            </div>

            {liveActive ? (
              <div className="inline-flex items-center gap-2 text-xs text-foreground">
                <span className="inline-flex items-center gap-1.5">
                  <span
                    className={
                      livePhase === "hearing"
                        ? "size-2 animate-pulse rounded-full bg-destructive"
                        : livePhase === "speaking" || livePhase === "opening"
                          ? "size-2 animate-pulse rounded-full bg-primary"
                          : "size-2 rounded-full bg-success"
                    }
                  />
                  <span>{livePhaseLabel[livePhase]}</span>
                </span>
                {!micMuted ? (
                  <span
                    aria-hidden="true"
                    className="inline-flex h-1.5 w-12 overflow-hidden rounded-full bg-muted"
                  >
                    <span
                      className="h-full bg-primary transition-[width] duration-75"
                      style={{ width: `${Math.round(micLevel * 100)}%` }}
                    />
                  </span>
                ) : null}
              </div>
            ) : null}
          </div>

          {/* Voice talk + text input row */}
          <div className="mt-2.5 flex flex-wrap items-center gap-2">
            <Button
              type="button"
              size="sm"
              variant={liveActive ? "destructive" : "default"}
              onClick={handleToggleLive}
              className="shrink-0"
            >
              {liveActive ? (
                <PhoneOffIcon className="size-3.5" />
              ) : (
                <MicIcon className="size-3.5" />
              )}
              <span>{liveActive ? "结束对话" : "语音对话"}</span>
            </Button>

            {liveActive ? (
              <>
                <Button
                  type="button"
                  size="sm"
                  variant={micMuted ? "secondary" : "outline"}
                  onClick={handleToggleMute}
                  className="shrink-0"
                >
                  {micMuted ? (
                    <MicOffIcon className="size-3.5" />
                  ) : (
                    <MicIcon className="size-3.5" />
                  )}
                  <span>{micMuted ? "取消静音" : "静音"}</span>
                </Button>

                {voice.listenMode === "manual" || hearing ? (
                  <Button
                    type="button"
                    size="sm"
                    variant={hearing ? "default" : "outline"}
                    onClick={handleManualTalkAction}
                    disabled={micMuted || submitting}
                    className="shrink-0"
                  >
                    <span>{hearing ? "说完发送" : "开始说话"}</span>
                  </Button>
                ) : null}
              </>
            ) : null}

            <input
              type="text"
              value={inputText}
              onChange={(e) => setInputText(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === "Enter" && !e.shiftKey) {
                  e.preventDefault();
                  void executeLiveTurn({ transcript: inputText });
                }
              }}
              placeholder={
                mode === "command"
                  ? "说出或输入要交给当前会话执行的指令…"
                  : mode === "qa"
                    ? "询问当前会话进度、改动或报错…"
                    : "直接说话提问，或下达编程指令…"
              }
              className="min-w-40 flex-1 rounded-lg border border-border bg-background px-2.5 py-1.5 text-xs text-foreground placeholder:text-muted-foreground focus:outline-none focus:ring-1 focus:ring-inset focus:ring-ring"
            />

            <Button
              type="button"
              size="sm"
              variant="outline"
              disabled={submitting || !inputText.trim()}
              onClick={() => void executeLiveTurn({ transcript: inputText })}
              className="shrink-0"
            >
              {submitting ? <Loader2Icon className="size-3.5 animate-spin" /> : "发送"}
            </Button>
          </div>

          {assistError || voice.error ? (
            <p className="mt-2 text-xs text-destructive">{assistError || voice.error}</p>
          ) : statusNotice ? (
            <p className="mt-2 text-xs text-muted-foreground">{statusNotice}</p>
          ) : null}

          {/* Streaming reply preview before final result settles */}
          {submitting && (lastTranscript || streamingReply) ? (
            <div className="mt-2.5 rounded-lg border border-border/70 bg-muted/30 p-2.5 text-xs">
              {lastTranscript ? (
                <p className="text-muted-foreground">听写：{lastTranscript}</p>
              ) : null}
              {streamingReply ? (
                <p className="mt-1 leading-relaxed text-foreground">{streamingReply}</p>
              ) : (
                <p className="mt-1 text-muted-foreground">正在生成回复…</p>
              )}
            </div>
          ) : null}

          {/* Q&A response card */}
          {!submitting && lastResult && lastResult.intent === "qa" ? (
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
                  重播
                </Button>
                <Button
                  type="button"
                  size="xs"
                  variant="ghost"
                  onClick={() => {
                    setLastResult(null);
                    setLastTranscript(null);
                    setStreamingReply("");
                  }}
                >
                  关闭
                </Button>
              </div>
            </div>
          ) : null}

          {/* Editable Voice Instruction Card */}
          {!submitting && lastResult && lastResult.intent === "command" ? (
            <div className="mt-2.5 rounded-lg border border-primary/40 bg-primary/5 p-2.5 text-xs">
              <div className="flex items-center justify-between gap-2">
                <span className="font-medium text-primary">
                  语音指令已就绪（{liveActive ? "说「发吧」可确认，或编辑后发送" : "可编辑后发送"}）
                </span>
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
                  onClick={() => void sendInstructionText(editedInstruction)}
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
