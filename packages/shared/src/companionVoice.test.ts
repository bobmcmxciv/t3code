import { describe, expect, it } from "vite-plus/test";

import { DEFAULT_COMPANION_PUBLIC_ORIGIN } from "./companionSubscriptions.ts";
import {
  cleanTextForVoiceSpeech,
  resolveCompanionVoiceApiUrl,
  selectRecentVoiceSessionMessages,
} from "./companionVoice.ts";

describe("companionVoice", () => {
  it("resolves Companion voice endpoints with default origin and subdomain preservation", () => {
    expect(resolveCompanionVoiceApiUrl("tts", null, null)).toBe(
      `${DEFAULT_COMPANION_PUBLIC_ORIGIN}/_portal/api/voice/tts`,
    );
    expect(
      resolveCompanionVoiceApiUrl("session-assist", "https://mac.t3.bobmcmxciv.xin", null),
    ).toBe("https://mac.t3.bobmcmxciv.xin/_portal/api/voice/session-assist");
    expect(resolveCompanionVoiceApiUrl("catalog", "t3code://app", "https://t3.example.com")).toBe(
      "https://t3.example.com/_portal/api/voice/catalog",
    );
    expect(resolveCompanionVoiceApiUrl("tts", "http://127.0.0.1:3773", "")).toBeNull();
  });

  it("strips code fences, links, and markdown noise for spoken playback", () => {
    const raw =
      "## 完成\n已更新 [docs](https://example.com/a) 和 `foo.ts`。\n```ts\nconst x = 1;\n```\n全部通过。";
    expect(cleanTextForVoiceSpeech(raw, 200)).toBe("完成 已更新 docs 和 foo.ts。 全部通过。");
  });

  it("selects recent user/assistant messages in chronological order with truncation", () => {
    const picked = selectRecentVoiceSessionMessages(
      [
        { role: "system", text: "ignore" },
        { role: "user", text: "first" },
        { role: "assistant", text: "   " },
        { role: "assistant", text: "second" },
        { role: "user", text: "abcdefghij" },
      ],
      2,
      5,
    );
    expect(picked).toEqual([
      { role: "assistant", text: "secon" },
      { role: "user", text: "abcde" },
    ]);
  });
});
