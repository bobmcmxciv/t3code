/* oxlint-disable t3code/no-untranslated-copy -- Chinese-only Companion G14 voice assistant sheet */
import {
  selectRecentVoiceSessionMessages,
  type CompanionVoiceAssistMode,
  type CompanionVoiceAssistResponse,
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

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- triggers G14 auto-broadcast when a new assistant reply finishes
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

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- loads G14 voice list when user opens the sheet
  useEffect(() => {
    if (props.visible && !voice.catalog && !voice.catalogLoading) {
      void mobileG14VoiceController.loadCatalog();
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

  // Native iOS Apple Speech / Android SpeechRecognizer via shared mobile voice controller
  const dictation = useVoiceInputController({
    ownerKey: props.visible ? `g14-voice-assist:${props.threadId}` : null,
    label: props.threadTitle || "G14 语音助手",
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
        style={{ paddingBottom: Math.max(insets.bottom, 16) }}
      >
        {/* Top bar */}
        <View className="flex-row items-center justify-between border-b border-border-subtle bg-header px-4 py-3">
          <View className="flex-row items-center gap-2">
            <SymbolView name="headphones" size={18} tintColor="#3B82F6" type="monochrome" />
            <View>
              <Text className="text-base font-t3-semibold text-foreground">G14 语音助手</Text>
              <Text className="text-xs text-foreground-muted">
                {voice.catalog
                  ? voice.catalog.online
                    ? `G14 VoxCPM2 在线 · ${voice.catalog.voices.length} 声线`
                    : `G14 离线 (${voice.catalog.status})`
                  : voice.catalogLoading
                    ? "正在连接 G14 语音网关…"
                    : "会话语音问答 · 语音指令 · 自动播报"}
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
                    ? "停止播报"
                    : voice.status === "summarizing"
                      ? "摘要中…"
                      : "G14 合成中…"}
                </Text>
              </Pressable>
            ) : null}
          </View>

          {/* Voice selector chips */}
          {voice.catalog?.voices.length ? (
            <View className="gap-1.5">
              <Text className="text-xs font-t3-medium text-foreground-muted">
                G14 播音声线（当前：{voice.selectedVoice}）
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
                  提示：切到底部「节点与状态」页面完成管理员登录后，即可共享登录态使用 G14 语音。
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
                  <Text className="text-xs font-t3-semibold text-primary">G14 重播</Text>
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
