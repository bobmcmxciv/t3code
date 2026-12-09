import { describe, expect, it } from "vite-plus/test";

import { DEFAULT_COMPANION_PUBLIC_ORIGIN } from "./companionSubscriptions.ts";
import {
  cleanTextForVoiceSpeech,
  computePcmRms,
  downsampleFloat32ToPcm16,
  encodeInt16PcmToBase64,
  resolveCompanionVoiceApiUrl,
  resolveHybridTtsOrder,
  selectRecentVoiceSessionMessages,
  SpeechSentenceAccumulator,
  splitTextIntoSpeechSentences,
} from "./companionVoice.ts";

describe("companionVoice", () => {
  it("resolves Companion voice endpoints with default origin and subdomain preservation", () => {
    expect(resolveCompanionVoiceApiUrl("tts", null, null)).toBe(
      `${DEFAULT_COMPANION_PUBLIC_ORIGIN}/_portal/api/voice/tts`,
    );
    expect(resolveCompanionVoiceApiUrl("tts-stream", null, null)).toBe(
      `${DEFAULT_COMPANION_PUBLIC_ORIGIN}/_portal/api/voice/tts-stream`,
    );
    expect(resolveCompanionVoiceApiUrl("summarize-stream", null, null)).toBe(
      `${DEFAULT_COMPANION_PUBLIC_ORIGIN}/_portal/api/voice/summarize-stream`,
    );
    expect(
      resolveCompanionVoiceApiUrl("session-assist", "https://mac.t3.bobmcmxciv.xin", null),
    ).toBe("https://mac.t3.bobmcmxciv.xin/_portal/api/voice/session-assist");
    expect(resolveCompanionVoiceApiUrl("catalog", "t3code://app", "https://t3.example.com")).toBe(
      "https://t3.example.com/_portal/api/voice/catalog",
    );
    expect(resolveCompanionVoiceApiUrl("tts", "http://127.0.0.1:3773", "")).toBeNull();
  });

  it("splits long speech into natural sentences and soft-break clauses while ignoring punctuation-only noise", () => {
    expect(splitTextIntoSpeechSentences("已完成升级。请测试流式播报！。。。")).toEqual([
      "已完成升级。",
      "请测试流式播报！",
    ]);

    const longClause =
      "现在长段回复不再等待整段语音合成完毕，而是边生成边通过网络传输音频流并立即播放";
    expect(splitTextIntoSpeechSentences(longClause)).toEqual([
      "现在长段回复不再等待整段语音合成完毕，",
      "而是边生成边通过网络传输音频流并立即播放",
    ]);

    const acc = new SpeechSentenceAccumulator();
    expect(acc.push("第一句还没")).toEqual([]);
    expect(acc.push("说完。第二句")).toEqual(["第一句还没说完。"]);
    expect(acc.flush()).toEqual(["第二句"]);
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

  it("routes hybrid TTS engine order across auto, local, and remote modes", () => {
    expect(resolveCompanionVoiceApiUrl("local-models", null, null)).toBe(
      `${DEFAULT_COMPANION_PUBLIC_ORIGIN}/_portal/api/voice/local-models`,
    );
    expect(
      resolveHybridTtsOrder({
        engineMode: "auto",
        localNativeAvailable: true,
        localModelInstalled: true,
        remoteKnownOffline: false,
      }),
    ).toEqual(["remote", "local"]);
    expect(
      resolveHybridTtsOrder({
        engineMode: "auto",
        localNativeAvailable: true,
        localModelInstalled: true,
        remoteKnownOffline: true,
      }),
    ).toEqual(["local", "remote"]);
    expect(
      resolveHybridTtsOrder({
        engineMode: "auto",
        localNativeAvailable: true,
        localModelInstalled: true,
        remoteAuthRequired: true,
      }),
    ).toEqual(["local", "remote"]);
    expect(
      resolveHybridTtsOrder({
        engineMode: "auto",
        localNativeAvailable: true,
        localModelInstalled: false,
        remoteKnownOffline: true,
      }),
    ).toEqual(["remote"]);
    expect(
      resolveHybridTtsOrder({
        engineMode: "local",
        localNativeAvailable: true,
        localModelInstalled: true,
      }),
    ).toEqual(["local"]);
    expect(
      resolveHybridTtsOrder({
        engineMode: "local",
        localNativeAvailable: true,
        localModelInstalled: false,
      }),
    ).toEqual([]);
    expect(
      resolveHybridTtsOrder({
        engineMode: "remote",
        localNativeAvailable: true,
        localModelInstalled: true,
      }),
    ).toEqual(["remote"]);
  });

  it("resolves live-turn, opening, greeting, and transcribe endpoints and encodes 16kHz PCM cleanly", () => {
    expect(resolveCompanionVoiceApiUrl("live-turn", null, null)).toBe(
      `${DEFAULT_COMPANION_PUBLIC_ORIGIN}/_portal/api/voice/live-turn`,
    );
    expect(resolveCompanionVoiceApiUrl("opening", null, null)).toBe(
      `${DEFAULT_COMPANION_PUBLIC_ORIGIN}/_portal/api/voice/opening`,
    );
    expect(resolveCompanionVoiceApiUrl("greeting", null, null)).toBe(
      `${DEFAULT_COMPANION_PUBLIC_ORIGIN}/_portal/api/voice/greeting`,
    );
    expect(resolveCompanionVoiceApiUrl("transcribe", null, null)).toBe(
      `${DEFAULT_COMPANION_PUBLIC_ORIGIN}/_portal/api/voice/transcribe`,
    );

    const input48k = new Float32Array([0.5, 0.5, 0.5, -1, -1, -1]);
    expect(computePcmRms(input48k)).toBeGreaterThan(0.7);
    const down16k = downsampleFloat32ToPcm16(input48k, 48000, 16000);
    expect(down16k.length).toBe(2);
    expect(down16k[0]).toBeGreaterThan(16000);
    expect(down16k[1]).toBe(-32768);

    const b64 = encodeInt16PcmToBase64(new Int16Array([0x0102, -1]));
    expect(Buffer.from(b64, "base64")).toEqual(Buffer.from([0x02, 0x01, 0xff, 0xff]));
  });
});
