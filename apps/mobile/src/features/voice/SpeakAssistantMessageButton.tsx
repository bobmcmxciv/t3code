/* oxlint-disable t3code/no-untranslated-copy -- Chinese-only Companion G14 voice broadcast button */
import * as Haptics from "expo-haptics";
import { Platform, Pressable, type ColorValue } from "react-native";

import { AppActivityIndicator } from "../../components/ui/AppActivityIndicator";
import { SymbolView } from "../../components/ui/AppSymbol";
import { mobileG14VoiceController, useMobileG14VoiceState } from "./companionVoice";

export function SpeakAssistantMessageButton(props: {
  readonly messageId: string;
  readonly text: string;
  readonly iconColor: ColorValue;
  readonly buttonSize: number;
  readonly iconSize: number;
}) {
  const voice = useMobileG14VoiceState();
  const trimmed = props.text.trim();
  if (!trimmed) return null;

  const isThisActive = voice.activeId === props.messageId;
  const isLoading =
    isThisActive && (voice.status === "summarizing" || voice.status === "synthesizing");
  const isSpeaking = isThisActive && voice.status === "speaking";

  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={isSpeaking ? "停止 G14 语音播报" : "使用 G14 语音播报"}
      onPress={() => {
        void Haptics.selectionAsync();
        void mobileG14VoiceController.speak(props.messageId, trimmed, { summarize: true });
      }}
      className="h-7 w-7 items-center justify-center"
      style={
        Platform.OS === "android"
          ? { width: props.buttonSize, height: props.buttonSize }
          : undefined
      }
    >
      {isLoading ? (
        <AppActivityIndicator size="small" colorClassName="accent-primary" />
      ) : (
        <SymbolView
          name={isSpeaking ? "stop.fill" : "headphones"}
          size={props.iconSize}
          tintColor={props.iconColor}
          type="monochrome"
        />
      )}
    </Pressable>
  );
}
