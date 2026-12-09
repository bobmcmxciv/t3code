import {
  formatMarkdownForClipboard,
  type FormatMarkdownForClipboardOptions,
} from "@t3tools/shared/markdownFormattedCopy";
import * as Clipboard from "expo-clipboard";
import * as Haptics from "expo-haptics";

import { writeHtmlClipboard } from "./composerContextClipboard";
import {
  CopyTextClipboardWriteError,
  CopyTextHapticFeedbackError,
  type CopyTextWithHapticOptions,
} from "./copyTextWithHaptic";

export interface CopyFormattedMarkdownWithHapticOptions
  extends CopyTextWithHapticOptions, FormatMarkdownForClipboardOptions {}

/**
 * Copies Markdown as both clean formatted plain text (no raw Markdown syntax) and inline-styled HTML
 * using the native clipboard module on Android (`ClipData.newHtmlText`) and iOS (`public.html`),
 * falling back to plain-text clipboard if the native HTML writer is unavailable.
 */
export async function tryCopyFormattedMarkdownWithHaptic(
  markdown: string,
  options: CopyFormattedMarkdownWithHapticOptions = {},
): Promise<boolean> {
  const target = options.target ?? "formatted markdown";
  const feedback = options.feedback ?? "light-impact";
  const formatted = formatMarkdownForClipboard(markdown, {
    ...(options.lineBreaks !== undefined ? { lineBreaks: options.lineBreaks } : {}),
    ...(options.renderInsights !== undefined ? { renderInsights: options.renderInsights } : {}),
    ...(options.inline !== undefined ? { inline: options.inline } : {}),
  });
  const plainText = formatted.text || markdown;
  const html = formatted.html;

  const clipboardWrite = (async () => {
    try {
      if (html && (await writeHtmlClipboard(plainText, html))) {
        return true;
      }
      await Clipboard.setStringAsync(plainText);
      return true;
    } catch (cause) {
      const error = new CopyTextClipboardWriteError({ target, cause });
      console.error(error.message, { _tag: error._tag, target, stack: error.stack });
      return false;
    }
  })();

  void (async () => {
    try {
      if (feedback === "selection") {
        await Haptics.selectionAsync();
      } else {
        await Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Light);
      }
    } catch (cause) {
      const error = new CopyTextHapticFeedbackError({ target, feedback, cause });
      console.error(error.message, { _tag: error._tag, target, feedback, stack: error.stack });
    }
  })();

  return await clipboardWrite;
}
