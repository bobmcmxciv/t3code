import { describe, expect, it } from "vite-plus/test";

import { projectMonogram } from "./projectMonogram.ts";

describe("projectMonogram", () => {
  it("produces readable acronyms for multi-word Latin and hyphenated names", () => {
    expect(projectMonogram("t3-code")).toBe("T3");
    expect(projectMonogram("ECS-infra")).toBe("ECS");
    expect(projectMonogram("llm-bench")).toBe("LLM");
    expect(projectMonogram("fgo-agent")).toBe("FGO");
    expect(projectMonogram("maa-agent")).toBe("MAA");
    expect(projectMonogram("oh-my-pi")).toBe("OMP");
    expect(projectMonogram("vircs-construction-phase-ii")).toBe("CP2");
    expect(projectMonogram("vircs-ai-drama-studio")).toBe("ADS");
    expect(projectMonogram("enterprise-resource")).toBe("ER");
    expect(projectMonogram("OpenLess")).toBe("OL");
    expect(projectMonogram("Auto Monogram")).toBe("AM");
    expect(projectMonogram("web2 app")).toBe("W2");
    expect(projectMonogram("Paseo")).toBe("PA");
    expect(projectMonogram("Café Ünïcode")).toBe("CÜ");
  });

  it("uses up to two clear characters for CJK names", () => {
    expect(projectMonogram("事件中枢")).toBe("事件");
    expect(projectMonogram("健康顾问")).toBe("健康");
    expect(projectMonogram("定时任务与编排")).toBe("定时");
    expect(projectMonogram("ひらがな")).toBe("ひら");
    expect(projectMonogram("カタカナ")).toBe("カタ");
    expect(projectMonogram("건강 상담")).toBe("건강");
    expect(projectMonogram("〆切管理")).toBe("〆切");
  });

  it("keeps conjuncts intact in other Brahmic scripts", () => {
    expect(projectMonogram("ক্ষমা")).toBe("ক্ষমা");
    expect(projectMonogram("ਪ੍ਰੀਤ")).toBe("ਪ੍ਰੀਤ");
    expect(projectMonogram("ક્ષમા")).toBe("ક્ષમા");
    expect(projectMonogram("କ୍ଷମା")).toBe("କ୍ଷମା");
    expect(projectMonogram("క్షమ")).toBe("క్షమ");
    expect(projectMonogram("ಕ್ಷಮೆ")).toBe("ಕ್ಷಮೆ");
    expect(projectMonogram("ক্\u200Dষমা দল")).toBe("ক্\u200Dষদ");
    expect(projectMonogram("क्\u200Dবাংলা দল")).toBe("क्দ");
    expect(projectMonogram("ශ්\u200Dරී")).toBe("ශ්\u200Dරී");
    expect(projectMonogram("ශ්\u200Dරී ලංකා")).toBe("ශ්\u200Dරීලං");
    expect(projectMonogram("ප්\u200Dරොජෙක්ට්")).toBe("ප්\u200Dරොට්");
    expect(projectMonogram("ක්\u200DAPI2")).toBe("ක්A");
    expect(projectMonogram("ക്ഷേമം")).toBe("ക്ഷേമം");
    expect(projectMonogram("പ്രോജക്റ്റ്")).toBe("പ്രോക്റ്റ്");
    expect(projectMonogram("ഓര്\u200Dമ")).toBe("ഓമ");
    expect(projectMonogram("\u1000\u1039\u1000 Alpha")).toBe("\u1000\u1039\u1000A");
    expect(projectMonogram("\u1B13\u1B44\u1B31 Alpha")).toBe("\u1B13\u1B44\u1B31A");
    expect(projectMonogram("\u1000\u1039\u1000")).toBe("\u1000\u1039\u1000");
    expect(projectMonogram("\u1B05\u1B44")).toBe("\u1B05\u1B44\u1B05\u1B44");
    expect(projectMonogram("\uA98F\uA9C0\uA9B1 Alpha")).toBe("\uA98F\uA9C0\uA9B1A");
    expect(projectMonogram("\uA98F\uA9C0\uA9B1")).toBe("\uA98F\uA9C0\uA9B1");
    expect(projectMonogram("\u1A20\u1A60\u1A20 Alpha")).toBe("\u1A20\u1A60\u1A20A");
    expect(projectMonogram("\u1A20\u1A60\u1A20")).toBe("\u1A20\u1A60\u1A20");
    expect(projectMonogram("\u1A20\u1A65\u1A75\u1A60\u200D\u1A36 Alpha")).toBe(
      "\u1A20\u1A65\u1A60\u1A75\u200D\u1A36A",
    );
    expect(projectMonogram("श्री")).toBe("श्री");
    expect(projectMonogram("ശ്രീ")).toBe("ശ്രീ");
    expect(projectMonogram("क्")).toBe("क्क्");
    expect(projectMonogram("a्क")).toBe("A्कA्क");
  });

  it("keeps Khmer subscript consonants in the first cluster", () => {
    expect(projectMonogram("ខ្មែរ")).toBe("ខ្មែរ");
    expect(projectMonogram("ថ្មី")).toBe("ថ្មី");
    expect(projectMonogram("ថ្មី ខ្មែរ")).toBe("ថ្មីខ្មែ");
  });

  it("normalizes width and keeps supplementary ideographs whole", () => {
    expect(projectMonogram("ｶﾞﾅ")).toBe("ガナ");
    expect(projectMonogram("𠮷野家")).toBe("𠮷野");
  });

  it("prefers meaningful CJK phrases over awkward mixed Latin+CJK pairs", () => {
    expect(projectMonogram("Documents & Downloads (历史归档)")).toBe("历史");
    expect(projectMonogram("健康App")).toBe("健康");
    expect(projectMonogram("  健康 Paseo")).toBe("健康");
    expect(projectMonogram("Paseo 健康")).toBe("健康");
    expect(projectMonogram("AI助手")).toBe("助手");
  });

  it("falls back when the name has no letters or digits", () => {
    expect(projectMonogram("")).toBe("PR");
    expect(projectMonogram("—")).toBe("PR");
  });
});
