import type { ContextWindowSnapshot } from "@t3tools/client-runtime/state/context-window";
import { useGT, useLocale, useMessages } from "gt-react";
import { memo } from "react";

import { formatContextWindowTokens } from "~/lib/contextWindow";
import { cn } from "~/lib/utils";
import { Tooltip, TooltipPopup, TooltipTrigger } from "../ui/tooltip";
import { formatContextWindowCompactionMessage } from "./compaction.logic";

export type ComposerContextTone = "normal" | "warning" | "error";

export interface ComposerContextPresentation {
  readonly percent: number | null;
  readonly label: string;
  readonly tone: ComposerContextTone;
  readonly maxTokens: number | null;
  readonly usedTokensLabel: string;
  readonly maxTokensLabel: string | null;
}

export function deriveComposerContextPresentation(
  usage: ContextWindowSnapshot,
): ComposerContextPresentation {
  const maxTokens = usage.maxTokens != null && usage.maxTokens > 0 ? usage.maxTokens : null;
  const percent =
    maxTokens !== null && usage.usedPercentage !== null
      ? Math.round(Math.max(0, Math.min(100, usage.usedPercentage)))
      : maxTokens !== null
        ? Math.round(Math.max(0, Math.min(100, (usage.usedTokens / maxTokens) * 100)))
        : null;
  const usedTokensLabel = formatContextWindowTokens(usage.usedTokens);
  const maxTokensLabel = maxTokens !== null ? formatContextWindowTokens(maxTokens) : null;
  const tone: ComposerContextTone =
    percent === null ? "normal" : percent >= 90 ? "error" : percent >= 80 ? "warning" : "normal";
  return {
    percent,
    label: percent !== null ? `${percent}%` : usedTokensLabel,
    tone,
    maxTokens,
    usedTokensLabel,
    maxTokensLabel,
  };
}

const RING_RADIUS = 4.5;
const RING_CIRCUMFERENCE = 2 * Math.PI * RING_RADIUS;

/**
 * Compact context-window pill rendered directly in the composer footer so users
 * can see conversation context usage at a glance without opening the right drawer.
 */
export const ComposerContextIndicator = memo(function ComposerContextIndicator(props: {
  readonly usage: ContextWindowSnapshot | null | undefined;
  readonly className?: string;
}) {
  const gt = useGT();
  const m = useMessages();
  const locale = useLocale();
  const usage = props.usage;
  if (!usage) return null;

  const presentation = deriveComposerContextPresentation(usage);
  const progressFraction = presentation.percent !== null ? presentation.percent / 100 : 0;
  const strokeDashoffset = RING_CIRCUMFERENCE * (1 - progressFraction);
  const compactionLine = formatContextWindowCompactionMessage(usage.autoCompactThreshold, m);

  return (
    <Tooltip>
      <TooltipTrigger
        render={
          <span
            role="status"
            tabIndex={0}
            data-testid="composer-context-indicator"
            data-tone={presentation.tone}
            aria-label={
              presentation.percent !== null
                ? gt("Context window {used}% used", { used: presentation.percent })
                : gt("Context window {usedTokens} tokens used", {
                    usedTokens: presentation.usedTokensLabel,
                  })
            }
            className={cn(
              "inline-flex h-6 shrink-0 select-none items-center gap-1 rounded-full px-1.5 text-2xs tabular-nums transition-colors outline-none hover:bg-accent/60 focus-visible:ring-1 focus-visible:ring-inset focus-visible:ring-ring",
              presentation.tone === "error"
                ? "font-medium text-destructive"
                : presentation.tone === "warning"
                  ? "font-medium text-warning"
                  : "text-muted-foreground",
              props.className,
            )}
          />
        }
      >
        <svg
          width="12"
          height="12"
          viewBox="0 0 12 12"
          aria-hidden="true"
          className="shrink-0 -rotate-90"
        >
          <circle
            cx="6"
            cy="6"
            r={RING_RADIUS}
            fill="none"
            stroke="currentColor"
            strokeWidth="1.5"
            className="opacity-25"
          />
          {presentation.percent !== null ? (
            <circle
              cx="6"
              cy="6"
              r={RING_RADIUS}
              fill="none"
              stroke="currentColor"
              strokeWidth="1.5"
              strokeLinecap="round"
              strokeDasharray={RING_CIRCUMFERENCE}
              strokeDashoffset={strokeDashoffset}
            />
          ) : null}
        </svg>
        <span>{presentation.label}</span>
      </TooltipTrigger>
      <TooltipPopup side="top">
        <div className="flex flex-col gap-0.5 text-xs">
          <span className="font-medium text-foreground">
            {presentation.percent !== null
              ? gt("Context: {used}% used", { used: presentation.percent })
              : gt("Context: {usedTokens} tokens used", {
                  usedTokens: presentation.usedTokensLabel,
                })}
          </span>
          {presentation.maxTokens !== null ? (
            <span className="text-muted-foreground tabular-nums">
              {gt("{used} of {max} tokens", {
                used: usage.usedTokens.toLocaleString(locale),
                max: presentation.maxTokens.toLocaleString(locale),
              })}
            </span>
          ) : null}
          {compactionLine ? <span className="text-muted-foreground">{compactionLine}</span> : null}
        </div>
      </TooltipPopup>
    </Tooltip>
  );
});
