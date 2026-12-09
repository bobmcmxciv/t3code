/* oxlint-disable t3code/no-untranslated-copy -- Chinese-only Companion G14 + On-Device Sherpa-ONNX voice assistant sheet */
import {
  selectRecentVoiceSessionMessages,
  type CompanionVoiceAssistMode,
  type CompanionVoiceAssistResponse,
  type CompanionVoiceListenMode,
  type CompanionVoiceOpeningMode,
  type CompanionVoiceSessionMessage,
  type LocalTtsEngineMode,
} from "@t3tools/shared/companionVoice";
import {
  AudioQuality,
  IOSOutputFormat,
  RecordingPresets,
  requestRecordingPermissionsAsync,
  type RecorderState,
  type RecordingStatus,
} from "expo-audio";
import { File } from "expo-file-system";
import * as Haptics from "expo-haptics";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  KeyboardAvoidingView,
  Modal,
  Platform,
  Pressable,
  ScrollView,
  TextInput,
  View,
} from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";

import { AppActivityIndicator } from "../../components/ui/AppActivityIndicator";
import { SymbolView } from "../../components/ui/AppSymbol";
import { AppText as Text } from "../../components/ui/AppText";
import {
  acquireAudioSession,
  activateAudioSession,
  releaseAudioSession,
} from "../../lib/audioSession";
import { createVoiceRecorder } from "../../native/voiceRecorder";
import type { NativeVoiceRecorder } from "../voice-input/lazyVoiceRecorder";
import { mobileG14VoiceController, useMobileG14VoiceState } from "./companionVoice";

export interface MobileVoiceFeedMessage {
  readonly id: string;
  readonly role: "user" | "assistant";
  readonly text: string;
  readonly streaming?: boolean;
}

export interface CompanionVoiceSheetProps {
  readonly visible: boolean;
  readonly onClose: () => void;
  readonly threadId: string;
  readonly threadTitle: string | null;
  readonly messages: readonly MobileVoiceFeedMessage[];
  readonly canSendToThread: boolean;
  readonly onFillComposer: (text: string) => void;
  readonly onSendInstruction: (text: string) => Promise<void>;
}

const SPEED_PRESETS = [0.9, 1.05, 1.2, 1.35] as const;
const MAX_RECORD_SECONDS = 25;
const VAD_POLL_MS = 120;
const VAD_ONSET_DB = -34;
const VAD_SILENCE_DB = -40;
const VAD_SILENCE_END_MS = 950;
const VAD_MIN_SPEECH_MS = 350;

const LIVE_RECORDING_OPTIONS =
  Platform.OS === "ios"
    ? {
        extension: ".wav",
        sampleRate: 16000,
        numberOfChannels: 1,
        bitRate: 256000,
        isMeteringEnabled: true,
        outputFormat: IOSOutputFormat.LINEARPCM,
        audioQuality: AudioQuality.MAX,
        linearPCMBitDepth: 16,
        linearPCMIsBigEndian: false,
        linearPCMIsFloat: false,
      }
    : {
        extension: RecordingPresets.HIGH_QUALITY.extension,
        sampleRate: 16000,
        numberOfChannels: 1,
        bitRate: 128000,
        isMeteringEnabled: true,
        ...RecordingPresets.HIGH_QUALITY.android,
      };

function formatMb(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return "0 MB";
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

export function CompanionVoiceSheet(props: CompanionVoiceSheetProps) {
  const insets = useSafeAreaInsets();
  const voice = useMobileG14VoiceState();
  const [mode, setMode] = useState<CompanionVoiceAssistMode>("auto");
  const [inputText, setInputText] = useState("");
  const [submitting, setSubmitting] = useState(false);
  const [sendingInstruction, setSendingInstruction] = useState(false);
  const [assistError, setAssistError] = useState<string | null>(null);
  const [statusNotice, setStatusNotice] = useState<string | null>(null);
  const [lastTranscript, setLastTranscript] = useState<string | null>(null);
  const [lastResult, setLastResult] = useState<CompanionVoiceAssistResponse | null>(null);
  const [editedInstruction, setEditedInstruction] = useState("");

  // Full-duplex live voice state
  const [liveActive, setLiveActive] = useState(false);
  const [recording, setRecording] = useState(false);
  const [hearing, setHearing] = useState(false);
  const [openingInFlight, setOpeningInFlight] = useState(false);
  const [elapsedSeconds, setElapsedSeconds] = useState(0);

  const liveActiveRef = useRef(false);
  const submittingRef = useRef(false);
  const recorderRef = useRef<NativeVoiceRecorder<RecordingStatus, RecorderState> | null>(null);
  const audioSessionTokenRef = useRef<ReturnType<typeof acquireAudioSession> | null>(null);
  const vadTimerRef = useRef<ReturnType<typeof setInterval> | null>(null);
  const stoppingRecordingRef = useRef(false);
  const voiceHistoryRef = useRef<CompanionVoiceSessionMessage[]>([]);
  const modeRef = useRef(mode);
  const listenModeRef = useRef<CompanionVoiceListenMode>(voice.listenMode);
  const lastResultRef = useRef<CompanionVoiceAssistResponse | null>(lastResult);
  const editedInstructionRef = useRef(editedInstruction);

  const recentSessionMessages = useMemo(
    () => selectRecentVoiceSessionMessages(props.messages, 8, 1000),
    [props.messages],
  );

  const latestPropsRef = useRef({
    threadId: props.threadId,
    threadTitle: props.threadTitle,
    canSendToThread: props.canSendToThread,
    recentSessionMessages,
    onSendInstruction: props.onSendInstruction,
    onClose: props.onClose,
  });

  modeRef.current = mode;
  listenModeRef.current = voice.listenMode;
  lastResultRef.current = lastResult;
  editedInstructionRef.current = editedInstruction;
  latestPropsRef.current = {
    threadId: props.threadId,
    threadTitle: props.threadTitle,
    canSendToThread: props.canSendToThread,
    recentSessionMessages,
    onSendInstruction: props.onSendInstruction,
    onClose: props.onClose,
  };

  // Auto-broadcast completed assistant turns when autoSpeak is enabled
  const latestCompletedAssistant = useMemo(() => {
    for (let i = props.messages.length - 1; i >= 0; i -= 1) {
      const item = props.messages[i];
      if (item && item.role === "assistant" && !item.streaming && item.text.trim().length > 0) {
        return item;
      }
    }
    return null;
  }, [props.messages]);

  const seenAutoSpeakRef = useRef<{ threadId: string; messageId: string | null }>({
    threadId: props.threadId,
    messageId: latestCompletedAssistant?.id ?? null,
  });

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- resets voice history per thread and triggers optional auto-speak
  useEffect(() => {
    if (seenAutoSpeakRef.current.threadId !== props.threadId) {
      seenAutoSpeakRef.current = {
        threadId: props.threadId,
        messageId: latestCompletedAssistant?.id ?? null,
      };
      voiceHistoryRef.current = [];
      return;
    }
    const nextId = latestCompletedAssistant?.id ?? null;
    if (!nextId || nextId === seenAutoSpeakRef.current.messageId) return;
    seenAutoSpeakRef.current = { threadId: props.threadId, messageId: nextId };
    if (voice.autoSpeak && latestCompletedAssistant && !liveActiveRef.current) {
      void mobileG14VoiceController.speak(
        latestCompletedAssistant.id,
        latestCompletedAssistant.text,
        { summarize: true },
      );
    }
  }, [latestCompletedAssistant, props.threadId, voice.autoSpeak]);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- loads local model status and G14 catalog when sheet opens
  useEffect(() => {
    if (props.visible) {
      void mobileG14VoiceController.initialize();
      if (!voice.catalog && !voice.catalogLoading) {
        void mobileG14VoiceController.loadCatalog();
      }
    }
  }, [props.visible, voice.catalog, voice.catalogLoading]);

  const clearVadTimer = useCallback(() => {
    if (vadTimerRef.current) {
      clearInterval(vadTimerRef.current);
      vadTimerRef.current = null;
    }
  }, []);

  const releaseRecorder = useCallback(async () => {
    clearVadTimer();
    const rec = recorderRef.current;
    recorderRef.current = null;
    if (rec) {
      try {
        await rec.stop();
      } catch {}
      try {
        rec.release();
      } catch {}
    }
    const token = audioSessionTokenRef.current;
    audioSessionTokenRef.current = null;
    if (token) {
      try {
        await releaseAudioSession(token);
      } catch {}
    }
    setRecording(false);
    setHearing(false);
    setElapsedSeconds(0);
  }, [clearVadTimer]);

  const stopLiveSession = useCallback(async () => {
    liveActiveRef.current = false;
    setLiveActive(false);
    setOpeningInFlight(false);
    await releaseRecorder();
    mobileG14VoiceController.stop();
  }, [releaseRecorder]);

  // Stop live capture cleanly when modal closes or unmounts
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- releases microphone session when sheet closes
  useEffect(() => {
    if (!props.visible && liveActiveRef.current) {
      void stopLiveSession();
    }
    return () => {
      if (liveActiveRef.current) {
        void stopLiveSession();
      }
    };
  }, [props.visible, stopLiveSession]);

  const sendInstructionText = useCallback(async (rawText: string) => {
    const clean = rawText.trim();
    if (!clean) return;
    if (!latestPropsRef.current.canSendToThread) {
      setAssistError("当前会话暂不可发送指令");
      return;
    }
    setSendingInstruction(true);
    setAssistError(null);
    try {
      await latestPropsRef.current.onSendInstruction(clean);
      setLastResult(null);
      setEditedInstruction("");
      setLastTranscript(null);
      setStatusNotice("指令已发送给当前会话");
    } catch (err) {
      setAssistError(err instanceof Error ? err.message : "发送指令失败");
    } finally {
      setSendingInstruction(false);
    }
  }, []);

  const startRecordingTurnRef = useRef<(() => Promise<void>) | null>(null);

  const executeLiveTurn = useCallback(
    async (input: { readonly audioBase64?: string; readonly transcript?: string }) => {
      if (submittingRef.current) return;
      const textInput = input.transcript?.trim();
      if (!input.audioBase64 && !textInput) return;

      submittingRef.current = true;
      setSubmitting(true);
      setAssistError(null);
      setStatusNotice(null);
      if (textInput) {
        setLastTranscript(textInput);
      }

      const ctx = latestPropsRef.current;
      const pendingInstruction =
        lastResultRef.current?.intent === "command"
          ? editedInstructionRef.current.trim() || lastResultRef.current.instruction || ""
          : "";
      let heardTranscript = textInput || "";

      try {
        const res = await mobileG14VoiceController.runLiveTurn(
          {
            ...(input.audioBase64 ? { audioBase64: input.audioBase64 } : {}),
            ...(textInput ? { transcript: textInput } : {}),
            mode: modeRef.current,
            listenMode: listenModeRef.current,
            ...(ctx.threadTitle ? { threadTitle: ctx.threadTitle } : {}),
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
          },
        );

        if (res) {
          setLastResult(res);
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
        // Continuous hands-free loop: re-arm mic automatically after reply finishes
        if (liveActiveRef.current && listenModeRef.current !== "manual") {
          void startRecordingTurnRef.current?.();
        }
      }
    },
    [sendInstructionText],
  );

  const finishRecordingAndSend = useCallback(async () => {
    if (stoppingRecordingRef.current) return;
    const rec = recorderRef.current;
    if (!rec) return;
    stoppingRecordingRef.current = true;
    clearVadTimer();

    let recordedUri: string | null = null;
    try {
      await rec.stop();
      recordedUri = rec.uri || rec.getStatus()?.url || null;
    } catch {
      recordedUri = rec.uri || null;
    } finally {
      recorderRef.current = null;
      try {
        rec.release();
      } catch {}
      const token = audioSessionTokenRef.current;
      audioSessionTokenRef.current = null;
      if (token) {
        try {
          await releaseAudioSession(token);
        } catch {}
      }
      setRecording(false);
      setHearing(false);
      setElapsedSeconds(0);
      stoppingRecordingRef.current = false;
    }

    if (!recordedUri) return;

    let audioBase64 = "";
    try {
      const file = new File(recordedUri);
      if (file.exists && file.size >= 3200) {
        audioBase64 = await file.base64();
      }
      try {
        file.delete();
      } catch {}
    } catch (err) {
      setAssistError(err instanceof Error ? err.message : "读取录音文件失败");
      return;
    }

    if (!audioBase64) {
      if (liveActiveRef.current && listenModeRef.current !== "manual") {
        void startRecordingTurnRef.current?.();
      }
      return;
    }
    await executeLiveTurn({ audioBase64 });
  }, [clearVadTimer, executeLiveTurn]);

  const startRecordingTurn = useCallback(async () => {
    if (recorderRef.current || submittingRef.current) return;
    setAssistError(null);
    mobileG14VoiceController.stop();

    const perm = await requestRecordingPermissionsAsync();
    if (!perm.granted) {
      setAssistError("请授予麦克风权限后再使用语音对话");
      liveActiveRef.current = false;
      setLiveActive(false);
      return;
    }

    const token = acquireAudioSession("recording");
    audioSessionTokenRef.current = token;
    try {
      await activateAudioSession(token);
      const rec = createVoiceRecorder(LIVE_RECORDING_OPTIONS);
      recorderRef.current = rec;
      await rec.prepareToRecordAsync();
      rec.record({ forDuration: MAX_RECORD_SECONDS });
      setRecording(true);
      setHearing(listenModeRef.current === "manual");
      setElapsedSeconds(0);

      const startedAt = Date.now();
      let speechHeard = listenModeRef.current === "manual";
      let speechMs = 0;
      let silenceMs = 0;

      clearVadTimer();
      vadTimerRef.current = setInterval(() => {
        const activeRec = recorderRef.current;
        if (!activeRec) {
          clearVadTimer();
          return;
        }
        const elapsedMs = Date.now() - startedAt;
        setElapsedSeconds(Math.floor(elapsedMs / 1000));

        if (elapsedMs >= MAX_RECORD_SECONDS * 1000 - 300) {
          void finishRecordingAndSend();
          return;
        }

        if (listenModeRef.current === "manual") return;

        let db = -160;
        try {
          const st = activeRec.getStatus();
          if (typeof st?.metering === "number" && Number.isFinite(st.metering)) {
            db = st.metering;
          }
        } catch {}

        if (db >= VAD_ONSET_DB) {
          if (!speechHeard) {
            speechHeard = true;
            setHearing(true);
          }
          speechMs += VAD_POLL_MS;
          silenceMs = 0;
        } else if (speechHeard) {
          if (db < VAD_SILENCE_DB) {
            silenceMs += VAD_POLL_MS;
          } else {
            speechMs += VAD_POLL_MS;
            silenceMs = 0;
          }
          if (speechMs >= VAD_MIN_SPEECH_MS && silenceMs >= VAD_SILENCE_END_MS) {
            void finishRecordingAndSend();
          }
        }
      }, VAD_POLL_MS);
    } catch (err) {
      await releaseRecorder();
      setAssistError(err instanceof Error ? err.message : "启动麦克风录音失败");
      liveActiveRef.current = false;
      setLiveActive(false);
    }
  }, [clearVadTimer, finishRecordingAndSend, releaseRecorder]);

  startRecordingTurnRef.current = startRecordingTurn;

  const startLiveSession = useCallback(async () => {
    void Haptics.selectionAsync();
    setAssistError(null);
    setStatusNotice(null);

    const perm = await requestRecordingPermissionsAsync();
    if (!perm.granted) {
      setAssistError("请授予麦克风权限后再使用语音对话");
      return;
    }

    liveActiveRef.current = true;
    setLiveActive(true);

    if (voice.openingMode !== "off") {
      setOpeningInFlight(true);
      const ctx = latestPropsRef.current;
      try {
        const spoken = await mobileG14VoiceController.playOpening({
          ...(ctx.threadTitle ? { threadTitle: ctx.threadTitle } : {}),
          messages: ctx.recentSessionMessages,
        });
        if (spoken && liveActiveRef.current) {
          setStatusNotice(spoken);
        }
      } finally {
        setOpeningInFlight(false);
      }
    }

    if (liveActiveRef.current && listenModeRef.current !== "manual") {
      void startRecordingTurn();
    }
  }, [startRecordingTurn, voice.openingMode]);

  const handleToggleLive = () => {
    if (liveActiveRef.current) {
      void Haptics.selectionAsync();
      void stopLiveSession();
    } else {
      void startLiveSession();
    }
  };

  const handleTalkAction = () => {
    void Haptics.selectionAsync();
    if (recording) {
      void finishRecordingAndSend();
    } else {
      setOpeningInFlight(false);
      void startRecordingTurn();
    }
  };

  const handleSelectG14Voice = (voiceId: string) => {
    void Haptics.selectionAsync();
    void mobileG14VoiceController.setSelectedVoice(voiceId);
    if (voice.openingMode !== "off" && !recording && !submitting) {
      void mobileG14VoiceController.playGreeting(voiceId).then((spoken) => {
        if (spoken) setStatusNotice(spoken);
      });
    }
  };

  const isSpeakingOrBusy =
    voice.status === "summarizing" ||
    voice.status === "synthesizing" ||
    voice.status === "speaking";

  const localInstalled = Boolean(voice.localModelStatus?.installed);
  const activeLocalSpeaker =
    voice.localSpeakers.find((s) => s.id === voice.localSpeakerId) ?? voice.localSpeakers[0];

  const subtitle = (() => {
    const parts: string[] = [];
    if (localInstalled) {
      parts.push("本机离线就绪");
    } else if (voice.localNativeAvailable) {
      parts.push("支持本机离线语音");
    }
    if (voice.catalog) {
      parts.push(
        voice.catalog.online
          ? `G14 在线，${voice.catalog.voices.length} 声线`
          : `G14 离线 (${voice.catalog.status})`,
      );
    } else if (voice.catalogLoading) {
      parts.push("连接 G14 中…");
    }
    return parts.join("，") || "语音对话与会话问答";
  })();

  const liveStatusText = !liveActive
    ? null
    : openingInFlight
      ? "开场播报中…"
      : submitting
        ? "识别与思考中…"
        : voice.status === "speaking" || voice.status === "synthesizing"
          ? "播报中…"
          : recording
            ? hearing
              ? `正在收音 (${elapsedSeconds}s)`
              : voice.listenMode === "verified"
                ? "声纹聆听中…"
                : "聆听中，直接说话…"
            : "等待按键说话";

  const downloadPhaseLabel = (() => {
    switch (voice.localDownloadPhase) {
      case "downloading": {
        const pct = Math.round(voice.localDownloadProgress * 100);
        const total = voice.localDownloadTotalBytes;
        return total > 0
          ? `下载中 ${pct}%（${formatMb(voice.localDownloadBytesWritten)} / ${formatMb(total)}）`
          : `下载中 ${pct}%…`;
      }
      case "verifying":
        return "正在校验模型文件…";
      case "extracting":
        return "正在解压安装模型…";
      case "ready":
        return "离线模型安装完成";
      default:
        return "准备下载…";
    }
  })();

  return (
    <Modal
      visible={props.visible}
      animationType="slide"
      presentationStyle={Platform.OS === "ios" ? "pageSheet" : "overFullScreen"}
      transparent={Platform.OS !== "ios"}
      onRequestClose={() => {
        void stopLiveSession();
        props.onClose();
      }}
    >
      <KeyboardAvoidingView
        behavior={Platform.OS === "ios" ? "padding" : undefined}
        className="flex-1 bg-screen"
        style={{
          paddingTop: Platform.OS === "android" ? insets.top : 0,
          paddingBottom: Math.max(insets.bottom, 16),
        }}
      >
        {/* Top bar */}
        <View className="flex-row items-center justify-between border-b border-border-subtle bg-header px-4 py-3">
          <View className="flex-row items-center gap-2">
            <SymbolView name="headphones" size={18} tintColor="#3B82F6" type="monochrome" />
            <View className="max-w-[260px]">
              <Text className="text-base font-t3-semibold text-foreground">Hapi 语音助手</Text>
              <Text className="text-xs text-foreground-muted" numberOfLines={1}>
                {subtitle}
              </Text>
            </View>
          </View>
          <Pressable
            onPress={() => {
              void stopLiveSession();
              props.onClose();
            }}
            className="rounded-full bg-grouped-card px-3 py-1.5 active:opacity-70"
          >
            <Text className="text-xs font-t3-medium text-foreground">完成</Text>
          </Pressable>
        </View>

        <ScrollView
          className="flex-1"
          contentContainerStyle={{ padding: 16, gap: 14 }}
          keyboardShouldPersistTaps="handled"
        >
          {/* Voice talk primary card */}
          <View className="gap-2.5 rounded-2xl border border-border-subtle bg-grouped-card p-3.5">
            <View className="flex-row items-center justify-between">
              <Text className="text-xs font-t3-semibold text-foreground">语音对话</Text>
              {liveStatusText ? (
                <View className="rounded-full bg-primary/15 px-2.5 py-0.5">
                  <Text className="text-[11px] font-t3-semibold text-primary">
                    {liveStatusText}
                  </Text>
                </View>
              ) : null}
            </View>

            {/* Mode tabs */}
            <View className="flex-row gap-2">
              {(
                [
                  { id: "auto", label: "智能" },
                  { id: "qa", label: "语音问答" },
                  { id: "command", label: "语音指令" },
                ] as const
              ).map((tab) => {
                const selected = mode === tab.id;
                return (
                  <Pressable
                    key={tab.id}
                    onPress={() => setMode(tab.id)}
                    className={
                      selected
                        ? "flex-1 items-center rounded-xl bg-primary py-1.5"
                        : "flex-1 items-center rounded-xl bg-screen py-1.5"
                    }
                  >
                    <Text
                      className={
                        selected
                          ? "text-xs font-t3-semibold text-primary-foreground"
                          : "text-xs font-t3-medium text-foreground-muted"
                      }
                    >
                      {tab.label}
                    </Text>
                  </Pressable>
                );
              })}
            </View>

            {/* Opening & Listen Mode */}
            <View className="gap-2">
              <View className="flex-row items-center justify-between gap-2">
                <Text className="text-xs text-foreground-muted">开场白</Text>
                <View className="flex-row gap-1.5">
                  {(
                    [
                      { id: "greet", label: "问候" },
                      { id: "brief", label: "速报" },
                      { id: "off", label: "关闭" },
                    ] as const satisfies ReadonlyArray<{
                      id: CompanionVoiceOpeningMode;
                      label: string;
                    }>
                  ).map((item) => {
                    const active = voice.openingMode === item.id;
                    return (
                      <Pressable
                        key={item.id}
                        onPress={() => {
                          void Haptics.selectionAsync();
                          mobileG14VoiceController.setOpeningMode(item.id);
                        }}
                        className={
                          active
                            ? "rounded-lg bg-primary/15 px-2.5 py-1"
                            : "rounded-lg bg-screen px-2.5 py-1"
                        }
                      >
                        <Text
                          className={
                            active
                              ? "text-xs font-t3-semibold text-primary"
                              : "text-xs text-foreground-muted"
                          }
                        >
                          {item.label}
                        </Text>
                      </Pressable>
                    );
                  })}
                </View>
              </View>

              <View className="flex-row items-center justify-between gap-2">
                <Text className="text-xs text-foreground-muted">收音方式</Text>
                <View className="flex-row gap-1.5">
                  {(
                    [
                      { id: "auto", label: "免提" },
                      { id: "verified", label: "声纹" },
                      { id: "manual", label: "手动" },
                    ] as const satisfies ReadonlyArray<{
                      id: CompanionVoiceListenMode;
                      label: string;
                    }>
                  ).map((item) => {
                    const active = voice.listenMode === item.id;
                    return (
                      <Pressable
                        key={item.id}
                        onPress={() => {
                          void Haptics.selectionAsync();
                          mobileG14VoiceController.setListenMode(item.id);
                        }}
                        className={
                          active
                            ? "rounded-lg bg-primary/15 px-2.5 py-1"
                            : "rounded-lg bg-screen px-2.5 py-1"
                        }
                      >
                        <Text
                          className={
                            active
                              ? "text-xs font-t3-semibold text-primary"
                              : "text-xs text-foreground-muted"
                          }
                        >
                          {item.label}
                        </Text>
                      </Pressable>
                    );
                  })}
                </View>
              </View>
            </View>

            {/* Primary Live Talk + Manual Send */}
            <View className="flex-row items-center gap-2">
              <Pressable
                onPress={handleToggleLive}
                className={
                  liveActive
                    ? "flex-row items-center gap-1.5 rounded-xl bg-danger px-4 py-2.5"
                    : "flex-row items-center gap-1.5 rounded-xl bg-primary px-4 py-2.5"
                }
              >
                <SymbolView
                  name={liveActive ? "stop.fill" : "mic"}
                  size={16}
                  tintColor="#FFFFFF"
                  type="monochrome"
                />
                <Text className="text-sm font-t3-semibold text-primary-foreground">
                  {liveActive ? "结束对话" : "语音对话"}
                </Text>
              </Pressable>

              {liveActive && (voice.listenMode === "manual" || recording) ? (
                <Pressable
                  disabled={submitting}
                  onPress={handleTalkAction}
                  className={
                    recording
                      ? "flex-1 items-center rounded-xl bg-primary py-2.5 active:opacity-80"
                      : "flex-1 items-center rounded-xl border border-border-subtle bg-screen py-2.5 active:opacity-70"
                  }
                >
                  <Text
                    className={
                      recording
                        ? "text-sm font-t3-semibold text-primary-foreground"
                        : "text-sm font-t3-medium text-foreground"
                    }
                  >
                    {recording ? `说完发送 (${elapsedSeconds}s)` : "开始说话"}
                  </Text>
                </Pressable>
              ) : (
                <Pressable
                  disabled={submitting || !inputText.trim()}
                  onPress={() => void executeLiveTurn({ transcript: inputText })}
                  className="flex-1 items-center rounded-xl border border-border-subtle bg-screen py-2.5 active:opacity-70"
                >
                  {submitting ? (
                    <AppActivityIndicator size="small" colorClassName="accent-primary" />
                  ) : (
                    <Text className="text-sm font-t3-medium text-foreground">发送文字</Text>
                  )}
                </Pressable>
              )}
            </View>

            <TextInput
              value={inputText}
              onChangeText={setInputText}
              multiline
              placeholder={
                mode === "command"
                  ? "说出或输入要交给当前会话执行的指令…"
                  : mode === "qa"
                    ? "询问当前会话进度、改动或报错…"
                    : "直接说话提问，或输入文字下达指令…"
              }
              placeholderTextColor="#888888"
              className="min-h-14 rounded-xl border border-border-subtle bg-screen px-3 py-2 text-sm text-foreground"
            />
          </View>

          {assistError || voice.error ? (
            <View className="rounded-xl border border-danger/30 bg-danger/10 p-3">
              <Text className="text-xs text-danger-foreground">{assistError || voice.error}</Text>
              {voice.authRequired ? (
                <Text className="mt-1 text-xs text-foreground-muted">
                  提示：切到底部「节点与状态」页面完成管理员登录后，即可使用 G14 语音。
                </Text>
              ) : null}
            </View>
          ) : statusNotice ? (
            <View className="rounded-xl border border-border-subtle bg-grouped-card px-3 py-2">
              <Text className="text-xs text-foreground-muted">{statusNotice}</Text>
            </View>
          ) : null}

          {/* Q&A Result Card */}
          {lastResult && lastResult.intent === "qa" ? (
            <View className="gap-2 rounded-2xl border border-border-subtle bg-grouped-card p-3.5">
              {lastTranscript ? (
                <Text className="text-xs text-foreground-muted">问：{lastTranscript}</Text>
              ) : null}
              <Text className="text-sm leading-6 text-foreground">{lastResult.spokenReply}</Text>
              <View className="flex-row items-center gap-2 pt-1">
                <Pressable
                  onPress={() =>
                    void mobileG14VoiceController.speak(
                      "mobile-qa-replay",
                      lastResult.spokenReply,
                      { summarize: false },
                    )
                  }
                  className="rounded-xl bg-primary/15 px-3 py-1.5"
                >
                  <Text className="text-xs font-t3-semibold text-primary">重播</Text>
                </Pressable>
                <Pressable
                  onPress={() => {
                    setLastResult(null);
                    setLastTranscript(null);
                  }}
                  className="rounded-xl bg-screen px-3 py-1.5"
                >
                  <Text className="text-xs text-foreground-muted">清除</Text>
                </Pressable>
              </View>
            </View>
          ) : null}

          {/* Editable Voice Instruction Card */}
          {lastResult && lastResult.intent === "command" ? (
            <View className="gap-2.5 rounded-2xl border border-primary/40 bg-primary/5 p-3.5">
              <View className="flex-row items-center justify-between">
                <Text className="text-xs font-t3-semibold text-primary">
                  语音指令已就绪（{liveActive ? "说「发吧」可确认，或编辑后发送" : "可编辑后发送"}）
                </Text>
                {lastResult.spokenReply ? (
                  <Pressable
                    onPress={() =>
                      void mobileG14VoiceController.speak(
                        "mobile-cmd-replay",
                        lastResult.spokenReply,
                        { summarize: false },
                      )
                    }
                  >
                    <Text className="text-xs text-foreground-muted">复述</Text>
                  </Pressable>
                ) : null}
              </View>

              <TextInput
                value={editedInstruction}
                onChangeText={setEditedInstruction}
                multiline
                className="min-h-20 rounded-xl border border-border-subtle bg-screen px-3 py-2 text-sm text-foreground"
              />

              <View className="flex-row items-center justify-end gap-2">
                <Pressable
                  onPress={() => {
                    setLastResult(null);
                    setEditedInstruction("");
                  }}
                  className="rounded-xl bg-grouped-card px-3 py-2"
                >
                  <Text className="text-xs font-t3-medium text-foreground-muted">取消</Text>
                </Pressable>
                <Pressable
                  disabled={!editedInstruction.trim()}
                  onPress={() => {
                    props.onFillComposer(editedInstruction.trim());
                    setLastResult(null);
                    setEditedInstruction("");
                    void stopLiveSession();
                    props.onClose();
                  }}
                  className="rounded-xl border border-border-subtle bg-screen px-3 py-2"
                >
                  <Text className="text-xs font-t3-medium text-foreground">填入输入框</Text>
                </Pressable>
                <Pressable
                  disabled={
                    !props.canSendToThread || !editedInstruction.trim() || sendingInstruction
                  }
                  onPress={() => void sendInstructionText(editedInstruction)}
                  className="rounded-xl bg-primary px-4 py-2"
                >
                  <Text className="text-xs font-t3-semibold text-primary-foreground">
                    {sendingInstruction ? "发送中…" : "立即发送给会话"}
                  </Text>
                </Pressable>
              </View>
            </View>
          ) : null}

          {/* G14 Voice selector chips */}
          {voice.engineMode !== "local" && voice.catalog?.voices.length ? (
            <View className="gap-1.5">
              <Text className="text-xs font-t3-medium text-foreground-muted">
                G14 远端声线（当前：{voice.selectedVoice}）
              </Text>
              <ScrollView
                horizontal
                showsHorizontalScrollIndicator={false}
                contentContainerStyle={{ gap: 6 }}
              >
                {voice.catalog.voices.map((v) => {
                  const active = v.id === voice.selectedVoice;
                  return (
                    <Pressable
                      key={v.id}
                      onPress={() => handleSelectG14Voice(v.id)}
                      className={
                        active
                          ? "rounded-full bg-primary px-3 py-1"
                          : "rounded-full bg-grouped-card px-3 py-1"
                      }
                    >
                      <Text
                        className={
                          active
                            ? "text-xs font-t3-semibold text-primary-foreground"
                            : "text-xs text-foreground"
                        }
                      >
                        {v.name || v.id}
                      </Text>
                    </Pressable>
                  );
                })}
              </ScrollView>
            </View>
          ) : null}

          {/* Auto-speak & playback controls */}
          <View className="flex-row flex-wrap items-center gap-2">
            <Pressable
              onPress={() => {
                void Haptics.selectionAsync();
                mobileG14VoiceController.setAutoSpeak(!voice.autoSpeak);
              }}
              className={
                voice.autoSpeak
                  ? "rounded-full bg-primary px-3 py-1.5"
                  : "rounded-full bg-grouped-card px-3 py-1.5"
              }
            >
              <Text
                className={
                  voice.autoSpeak
                    ? "text-xs font-t3-semibold text-primary-foreground"
                    : "text-xs font-t3-medium text-foreground-muted"
                }
              >
                自动播报回复：{voice.autoSpeak ? "开" : "关"}
              </Text>
            </Pressable>

            {isSpeakingOrBusy ? (
              <Pressable
                onPress={() => mobileG14VoiceController.stop()}
                className="flex-row items-center gap-1.5 rounded-full bg-danger/15 px-3 py-1.5"
              >
                <Text className="text-xs font-t3-semibold text-danger-foreground">
                  {voice.status === "speaking"
                    ? voice.activeEngine === "local"
                      ? "停止本机播报"
                      : "停止播报"
                    : voice.status === "summarizing"
                      ? "摘要中…"
                      : "合成中…"}
                </Text>
              </Pressable>
            ) : null}
          </View>

          {/* Playback Engine Mode Switcher */}
          <View className="gap-2 rounded-2xl border border-border-subtle bg-grouped-card p-3.5">
            <View className="flex-row items-center justify-between">
              <Text className="text-xs font-t3-semibold text-foreground">播报引擎模式</Text>
              {voice.activeEngine ? (
                <View className="rounded-full bg-primary/15 px-2.5 py-0.5">
                  <Text className="text-[11px] font-t3-semibold text-primary">
                    {voice.activeEngine === "local" ? "本机离线" : "G14 远端"}
                  </Text>
                </View>
              ) : null}
            </View>

            <View className="flex-row gap-1.5">
              {(
                [
                  { id: "auto", label: "智能混合" },
                  { id: "local", label: "本机离线" },
                  { id: "remote", label: "仅 G14" },
                ] as readonly { id: LocalTtsEngineMode; label: string }[]
              ).map((item) => {
                const selected = voice.engineMode === item.id;
                return (
                  <Pressable
                    key={item.id}
                    onPress={() => {
                      void Haptics.selectionAsync();
                      mobileG14VoiceController.setEngineMode(item.id);
                    }}
                    className={
                      selected
                        ? "flex-1 items-center rounded-xl bg-primary py-2"
                        : "flex-1 items-center rounded-xl bg-screen py-2"
                    }
                  >
                    <Text
                      className={
                        selected
                          ? "text-xs font-t3-semibold text-primary-foreground"
                          : "text-xs font-t3-medium text-foreground-muted"
                      }
                    >
                      {item.label}
                    </Text>
                  </Pressable>
                );
              })}
            </View>

            <Text className="text-[11px] leading-4 text-foreground-muted">
              {voice.engineMode === "local"
                ? "使用手机本地离线语音合成，无需网络。"
                : voice.engineMode === "remote"
                  ? "仅使用 G14 VoxCPM2 远端流式合成（94 声线）。"
                  : "有网优先 G14 流式，离线或未登录网关时自动切换本机语音。"}
            </Text>

            {/* On-device Sherpa-ONNX Model Status & Download Manager */}
            {voice.localNativeAvailable ? (
              <View className="mt-1 gap-2 rounded-xl border border-border-subtle bg-screen p-3">
                <View className="flex-row items-center justify-between gap-2">
                  <View className="flex-1">
                    <Text className="text-xs font-t3-semibold text-foreground">
                      {voice.localModelManifest?.name || "Kokoro v1.1 中英双语（int8）"}
                    </Text>
                    <Text className="text-[11px] text-foreground-muted">
                      {localInstalled
                        ? `已安装（${formatMb(voice.localModelStatus?.sizeBytes ?? 0)}），24kHz 离线`
                        : `按需下载（约 ${formatMb(voice.localModelManifest?.sizeBytes || 130988919)}），不占安装包体积`}
                    </Text>
                  </View>
                  {localInstalled ? (
                    <View className="rounded-full bg-emerald-500/15 px-2.5 py-0.5">
                      <Text className="text-[11px] font-t3-semibold text-emerald-600">
                        离线就绪
                      </Text>
                    </View>
                  ) : null}
                </View>

                {voice.localDownloading ? (
                  <View className="gap-1.5">
                    <View className="h-2 overflow-hidden rounded-full bg-grouped-card">
                      <View
                        className="h-full rounded-full bg-primary"
                        style={{ width: `${Math.round(voice.localDownloadProgress * 100)}%` }}
                      />
                    </View>
                    <View className="flex-row items-center justify-between">
                      <Text className="text-[11px] text-foreground-muted">
                        {downloadPhaseLabel}
                      </Text>
                      <Pressable
                        onPress={() => void mobileG14VoiceController.cancelLocalModelDownload()}
                        className="rounded-lg bg-grouped-card px-2.5 py-1"
                      >
                        <Text className="text-[11px] text-foreground-muted">取消</Text>
                      </Pressable>
                    </View>
                  </View>
                ) : localInstalled ? (
                  <View className="gap-2">
                    <View className="flex-row items-center gap-2">
                      <Pressable
                        onPress={() => {
                          void Haptics.selectionAsync();
                          void mobileG14VoiceController.previewLocalVoice();
                        }}
                        className="rounded-xl bg-primary/15 px-3 py-1.5"
                      >
                        <Text className="text-xs font-t3-semibold text-primary">本机离线试听</Text>
                      </Pressable>
                      <Pressable
                        onPress={() => {
                          void Haptics.selectionAsync();
                          void mobileG14VoiceController.deleteLocalModel();
                        }}
                        className="rounded-xl bg-grouped-card px-3 py-1.5"
                      >
                        <Text className="text-xs text-foreground-muted">删除模型</Text>
                      </Pressable>
                    </View>
                    {voice.lastLocalMetrics ? (
                      <Text className="text-[11px] text-foreground-muted">
                        最近本机耗时：首音 {voice.lastLocalMetrics.firstChunkMs}ms，时长{" "}
                        {(voice.lastLocalMetrics.durationMs / 1000).toFixed(1)}s，RTF{" "}
                        {voice.lastLocalMetrics.rtf}x
                      </Text>
                    ) : null}
                  </View>
                ) : (
                  <Pressable
                    onPress={() => {
                      void Haptics.selectionAsync();
                      void mobileG14VoiceController.downloadLocalModel();
                    }}
                    className="items-center rounded-xl bg-primary py-2 active:opacity-80"
                  >
                    <Text className="text-xs font-t3-semibold text-primary-foreground">
                      一键下载离线语音模型（125 MB）
                    </Text>
                  </Pressable>
                )}

                {voice.localError ? (
                  <Text className="text-[11px] text-danger-foreground">{voice.localError}</Text>
                ) : null}
              </View>
            ) : null}
          </View>

          {/* Local Speaker & Speed selector when local engine is installed or selected */}
          {voice.engineMode !== "remote" && localInstalled ? (
            <View className="gap-2">
              <View className="flex-row items-center justify-between">
                <Text className="text-xs font-t3-medium text-foreground-muted">
                  本机离线声线（{activeLocalSpeaker?.name || `ID ${voice.localSpeakerId}`}）
                </Text>
                <View className="flex-row items-center gap-1">
                  {SPEED_PRESETS.map((spd) => {
                    const active = Math.abs(voice.localSpeed - spd) < 0.03;
                    return (
                      <Pressable
                        key={spd}
                        onPress={() => {
                          void Haptics.selectionAsync();
                          mobileG14VoiceController.setLocalSpeed(spd);
                        }}
                        className={
                          active
                            ? "rounded-full bg-primary px-2 py-0.5"
                            : "rounded-full bg-grouped-card px-2 py-0.5"
                        }
                      >
                        <Text
                          className={
                            active
                              ? "text-[11px] font-t3-semibold text-primary-foreground"
                              : "text-[11px] text-foreground-muted"
                          }
                        >
                          {spd}x
                        </Text>
                      </Pressable>
                    );
                  })}
                </View>
              </View>
              <ScrollView
                horizontal
                showsHorizontalScrollIndicator={false}
                contentContainerStyle={{ gap: 6 }}
              >
                {voice.localSpeakers.map((sp) => {
                  const active = sp.id === voice.localSpeakerId;
                  return (
                    <Pressable
                      key={sp.id}
                      onPress={() => {
                        void Haptics.selectionAsync();
                        mobileG14VoiceController.setLocalSpeakerId(sp.id);
                      }}
                      className={
                        active
                          ? "rounded-full bg-primary px-3 py-1"
                          : "rounded-full bg-grouped-card px-3 py-1"
                      }
                    >
                      <Text
                        className={
                          active
                            ? "text-xs font-t3-semibold text-primary-foreground"
                            : "text-xs text-foreground"
                        }
                      >
                        {sp.name}
                      </Text>
                    </Pressable>
                  );
                })}
              </ScrollView>
            </View>
          ) : null}
        </ScrollView>
      </KeyboardAvoidingView>
    </Modal>
  );
}
