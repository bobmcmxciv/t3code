/* oxlint-disable t3code/no-untranslated-copy -- Chinese-only Companion G14 + On-Device Sherpa-ONNX voice assistant sheet */
import {
  selectRecentVoiceSessionMessages,
  type CompanionVoiceAssistMode,
  type CompanionVoiceAssistResponse,
  type LocalTtsEngineMode,
} from "@t3tools/shared/companionVoice";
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
import { useVoiceInputController } from "../voice-input/useVoiceInputController";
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

function formatMb(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return "0 MB";
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

export function CompanionVoiceSheet(props: CompanionVoiceSheetProps) {
  const insets = useSafeAreaInsets();
  const voice = useMobileG14VoiceState();
  const [mode, setMode] = useState<CompanionVoiceAssistMode>("auto");
  const [inputText, setInputText] = useState("");
  const [selection, setSelection] = useState({ start: 0, end: 0 });
  const [submitting, setSubmitting] = useState(false);
  const [sendingInstruction, setSendingInstruction] = useState(false);
  const [assistError, setAssistError] = useState<string | null>(null);
  const [lastTranscript, setLastTranscript] = useState<string | null>(null);
  const [lastResult, setLastResult] = useState<CompanionVoiceAssistResponse | null>(null);
  const [editedInstruction, setEditedInstruction] = useState("");

  const recentSessionMessages = useMemo(
    () => selectRecentVoiceSessionMessages(props.messages, 8, 1000),
    [props.messages],
  );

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

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- triggers voice auto-broadcast when a new assistant reply finishes
  useEffect(() => {
    if (seenAutoSpeakRef.current.threadId !== props.threadId) {
      seenAutoSpeakRef.current = {
        threadId: props.threadId,
        messageId: latestCompletedAssistant?.id ?? null,
      };
      return;
    }
    const nextId = latestCompletedAssistant?.id ?? null;
    if (!nextId || nextId === seenAutoSpeakRef.current.messageId) return;
    seenAutoSpeakRef.current = { threadId: props.threadId, messageId: nextId };
    if (voice.autoSpeak && latestCompletedAssistant) {
      void mobileG14VoiceController.speak(
        latestCompletedAssistant.id,
        latestCompletedAssistant.text,
        { summarize: true },
      );
    }
  }, [latestCompletedAssistant, props.threadId, voice.autoSpeak]);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- loads local model status & G14 catalog when sheet opens
  useEffect(() => {
    if (props.visible) {
      void mobileG14VoiceController.initialize();
      if (!voice.catalog && !voice.catalogLoading) {
        void mobileG14VoiceController.loadCatalog();
      }
    }
  }, [props.visible, voice.catalog, voice.catalogLoading]);

  const submitVoiceAssist = useCallback(
    async (rawTranscript: string) => {
      const transcript = rawTranscript.trim();
      if (!transcript || submitting) return;
      setSubmitting(true);
      setAssistError(null);
      setLastTranscript(transcript);
      try {
        const res = await mobileG14VoiceController.requestSessionAssist({
          transcript,
          mode,
          ...(props.threadTitle ? { threadTitle: props.threadTitle } : {}),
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
          void mobileG14VoiceController.speak(`mobile-assist-${Date.now()}`, res.spokenReply, {
            summarize: false,
          });
        }
      } catch (err) {
        setAssistError(err instanceof Error ? err.message : "语音助手处理失败");
      } finally {
        setSubmitting(false);
      }
    },
    [mode, props.threadTitle, recentSessionMessages, submitting],
  );

  const dictation = useVoiceInputController({
    ownerKey: props.visible ? `g14-voice-assist:${props.threadId}` : null,
    label: props.threadTitle || "语音助手",
    readDraftMessage: () => "",
    selection,
    hidden: !props.visible,
    onChangeDraftMessage: (nextText) => {
      const clean = nextText.trim();
      setInputText(clean);
      if (clean) {
        void submitVoiceAssist(clean);
      }
    },
    onChangeSelection: setSelection,
  });

  const isRecording =
    dictation.state.phase === "recording" || dictation.state.phase === "preparing";
  const isTranscribing =
    dictation.state.phase === "transcribing" || dictation.state.phase === "post-processing";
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
      parts.push("本机 Kokoro 离线就绪");
    } else if (voice.localNativeAvailable) {
      parts.push("支持本机离线语音（未下载）");
    }
    if (voice.catalog) {
      parts.push(
        voice.catalog.online
          ? `G14 在线 (${voice.catalog.voices.length} 声线)`
          : `G14 离线 (${voice.catalog.status})`,
      );
    } else if (voice.catalogLoading) {
      parts.push("连接 G14 中…");
    }
    return parts.join(" · ") || "本机离线流式 · G14 远端流式 · 会话问答";
  })();

  const handleToggleMic = () => {
    void Haptics.selectionAsync();
    setAssistError(null);
    if (isRecording) {
      void dictation.stop();
      return;
    }
    mobileG14VoiceController.stop();
    dictation.start();
  };

  const handleSendInstruction = async () => {
    const clean = editedInstruction.trim();
    if (!clean || sendingInstruction) return;
    setSendingInstruction(true);
    setAssistError(null);
    try {
      await props.onSendInstruction(clean);
      setLastResult(null);
      setEditedInstruction("");
      setLastTranscript(null);
      props.onClose();
    } catch (err) {
      setAssistError(err instanceof Error ? err.message : "发送指令失败");
    } finally {
      setSendingInstruction(false);
    }
  };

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
        return "正在校验模型 SHA-256…";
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
      onRequestClose={props.onClose}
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
            onPress={props.onClose}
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
          {/* Playback Engine Mode Switcher (Plan B Hybrid Architecture) */}
          <View className="gap-2 rounded-2xl border border-border-subtle bg-grouped-card p-3.5">
            <View className="flex-row items-center justify-between">
              <Text className="text-xs font-t3-semibold text-foreground">播报引擎模式</Text>
              {voice.activeEngine ? (
                <View className="rounded-full bg-primary/15 px-2.5 py-0.5">
                  <Text className="text-[11px] font-t3-semibold text-primary">
                    {voice.activeEngine === "local" ? "本机离线流式" : "G14 流式"}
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
                ? "纯手机本地 Sherpa-ONNX (Kokoro v1.1) 实时流式合成，0 网络依赖、极低延迟。"
                : voice.engineMode === "remote"
                  ? "仅使用 G14 VoxCPM2 远端流式合成（94 声线）。"
                  : "有网优先 G14 流式，离线、弱网或未登录网关时自动无缝切换手机本机神经语音。"}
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
                        ? `已安装（${formatMb(voice.localModelStatus?.sizeBytes ?? 0)}）· 24kHz 离线流式`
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
                      <Text className="text-[11px] text-foreground-muted">{downloadPhaseLabel}</Text>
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
                        最近本机实测：首音 {voice.lastLocalMetrics.firstChunkMs}ms · 音频{" "}
                        {(voice.lastLocalMetrics.durationMs / 1000).toFixed(1)}s · RTF{" "}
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
                      : "停止 G14 播报"
                    : voice.status === "summarizing"
                      ? "摘要中…"
                      : voice.activeEngine === "local"
                        ? "本机加载/合成中…"
                        : "G14 合成中…"}
                </Text>
              </Pressable>
            ) : null}
          </View>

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
                      onPress={() => {
                        void Haptics.selectionAsync();
                        void mobileG14VoiceController.setSelectedVoice(v.id);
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
                        {v.name || v.id}
                      </Text>
                    </Pressable>
                  );
                })}
              </ScrollView>
            </View>
          ) : null}

          {/* Mode tabs */}
          <View className="flex-row gap-2">
            {(
              [
                { id: "auto", label: "智能识别" },
                { id: "qa", label: "会话问答" },
                { id: "command", label: "输入指令" },
              ] as const
            ).map((tab) => {
              const selected = mode === tab.id;
              return (
                <Pressable
                  key={tab.id}
                  onPress={() => setMode(tab.id)}
                  className={
                    selected
                      ? "flex-1 items-center rounded-xl bg-primary py-2"
                      : "flex-1 items-center rounded-xl bg-grouped-card py-2"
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

          {/* Voice talk button + editable input */}
          <View className="gap-2.5 rounded-2xl border border-border-subtle bg-grouped-card p-3.5">
            <View className="flex-row items-center gap-2">
              <Pressable
                disabled={submitting || isTranscribing || !dictation.isAvailable}
                onPress={handleToggleMic}
                className={
                  isRecording
                    ? "flex-row items-center gap-1.5 rounded-xl bg-danger px-4 py-2.5"
                    : "flex-row items-center gap-1.5 rounded-xl bg-primary px-4 py-2.5"
                }
              >
                {isTranscribing ? (
                  <AppActivityIndicator size="small" colorClassName="accent-primary-foreground" />
                ) : (
                  <SymbolView
                    name={isRecording ? "stop.fill" : "mic"}
                    size={16}
                    tintColor="#FFFFFF"
                    type="monochrome"
                  />
                )}
                <Text className="text-sm font-t3-semibold text-primary-foreground">
                  {isTranscribing
                    ? "转写中…"
                    : isRecording
                      ? `结束说话 (${dictation.elapsedSeconds}s)`
                      : "点击说话"}
                </Text>
              </Pressable>

              <Pressable
                disabled={submitting || !inputText.trim()}
                onPress={() => void submitVoiceAssist(inputText)}
                className="flex-1 items-center rounded-xl border border-border-subtle bg-screen py-2.5 active:opacity-70"
              >
                {submitting ? (
                  <AppActivityIndicator size="small" colorClassName="accent-primary" />
                ) : (
                  <Text className="text-sm font-t3-medium text-foreground">提交给语音助手</Text>
                )}
              </Pressable>
            </View>

            <TextInput
              value={inputText}
              onChangeText={setInputText}
              multiline
              placeholder={
                mode === "command"
                  ? "说出或输入要交给当前会话执行的指令…"
                  : mode === "qa"
                    ? "询问当前会话进度、改动结论或错误原因…"
                    : "点击说话提问或下达指令，也可直接输入文字…"
              }
              placeholderTextColor="#888888"
              className="min-h-16 rounded-xl border border-border-subtle bg-screen px-3 py-2 text-sm text-foreground"
            />
          </View>

          {assistError || voice.error || dictation.state.error ? (
            <View className="rounded-xl border border-danger/30 bg-danger/10 p-3">
              <Text className="text-xs text-danger-foreground">
                {assistError || voice.error || dictation.state.error}
              </Text>
              {voice.authRequired ? (
                <Text className="mt-1 text-xs text-foreground-muted">
                  提示：切到底部「节点与状态」页面完成管理员登录后，即可共享登录态使用 G14 语音（或直接使用本机离线模式）。
                </Text>
              ) : null}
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
                  语音指令已就绪（可编辑后发送）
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
                  onPress={() => void handleSendInstruction()}
                  className="rounded-xl bg-primary px-4 py-2"
                >
                  <Text className="text-xs font-t3-semibold text-primary-foreground">
                    {sendingInstruction ? "发送中…" : "立即发送给会话"}
                  </Text>
                </Pressable>
              </View>
            </View>
          ) : null}
        </ScrollView>
      </KeyboardAvoidingView>
    </Modal>
  );
}
