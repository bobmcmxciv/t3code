import { Loader2Icon, SquareIcon, Volume2Icon } from "lucide-react";
import { memo } from "react";

import { g14VoiceController, useG14VoiceState } from "~/lib/companionVoice";
import { Button } from "../ui/button";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";

export const SpeakMessageButton = memo(function SpeakMessageButton({
  messageId,
  text,
}: {
  readonly messageId: string;
  readonly text: string;
}) {
  const voice = useG14VoiceState();
  const trimmed = text.trim();
  if (!trimmed) return null;

  const isThisActive = voice.activeId === messageId;
  const isLoading =
    isThisActive && (voice.status === "summarizing" || voice.status === "synthesizing");
  const isSpeaking = isThisActive && voice.status === "speaking";

  const label = isSpeaking
    ? "停止 G14 语音播报"
    : isLoading
      ? voice.status === "summarizing"
        ? "正在生成语音摘要…"
        : "正在合成 G14 语音…"
      : "使用 G14 语音播报";

  return (
    <SharedTooltipTrigger
      render={
        <Button
          type="button"
          size="xs"
          variant="ghost-muted"
          aria-label={label}
          onClick={() => {
            void g14VoiceController.speak(messageId, trimmed, { summarize: true });
          }}
        />
      }
      label={
        <>
          <p>{label}</p>
        </>
      }
    >
      {isLoading ? (
        <Loader2Icon className="size-3 animate-spin text-primary" />
      ) : isSpeaking ? (
        <SquareIcon className="size-3 fill-primary text-primary" />
      ) : (
        <Volume2Icon className="size-3" />
      )}
    </SharedTooltipTrigger>
  );
});
