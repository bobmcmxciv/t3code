import { describe, expect, it } from "vite-plus/test";

import "~/index.css";
import { applyAppearanceFontVariables, detectClientOsPlatform } from "./appearanceFonts";

function renderedFontSize(style: (probe: HTMLElement) => void): string {
  const probe = document.createElement("div");
  style(probe);
  document.body.append(probe);
  try {
    return getComputedStyle(probe).fontSize;
  } finally {
    probe.remove();
  }
}

const composerFontSize = () =>
  renderedFontSize((probe) => {
    // The composer editor's own size class.
    probe.className = "text-(length:--font-size-prompt,var(--text-sm))";
  });

const touchComposerFontSize = () =>
  renderedFontSize((probe) => {
    probe.style.fontSize = "var(--font-size-prompt-touch)";
  });

describe("applyAppearanceFontVariables", () => {
  it("sizes the composer from the interface size until fonts are set separately", () => {
    const root = document.documentElement;
    const style = root.getAttribute("style");
    const preferences = {
      sans: "",
      code: "",
      composer: "",
      sizeInterface: 20,
      sizePrompt: 14,
      sizeCode: 13,
      smoothing: true,
    };
    try {
      applyAppearanceFontVariables(root, { ...preferences, separate: false });
      expect(composerFontSize()).toBe("17.5px");
      expect(touchComposerFontSize()).toBe("17.5px");

      applyAppearanceFontVariables(root, { ...preferences, separate: true });
      expect(composerFontSize()).toBe("14px");
      // iOS zooms into inputs under 16px.
      expect(touchComposerFontSize()).toBe("16px");
    } finally {
      if (style === null) root.removeAttribute("style");
      else root.setAttribute("style", style);
    }
  });

  it("widens the numbered-list gutter only when the interface font's marker would clip", () => {
    const root = document.documentElement;
    const style = root.getAttribute("style");
    const gutter = (sans: string) => {
      applyAppearanceFontVariables(root, {
        sans,
        code: "",
        composer: "",
        sizeInterface: 16,
        sizePrompt: 14,
        sizeCode: 13,
        smoothing: true,
        separate: false,
      });
      const markdown = document.createElement("div");
      markdown.className = "chat-markdown";
      markdown.style.fontSize = "14px";
      const list = document.createElement("ol");
      markdown.append(list);
      document.body.append(markdown);
      try {
        return Number.parseFloat(getComputedStyle(list).paddingInlineStart);
      } finally {
        markdown.remove();
      }
    };
    try {
      // `0. ` in a 14px monospace font is about 25px, past the 20px default.
      expect(gutter("monospace")).toBeGreaterThan(24);
      expect(gutter("sans-serif")).toBe(20);
    } finally {
      if (style === null) root.removeAttribute("style");
      else root.setAttribute("style", style);
    }
  });

  it("detects client OS platform and scales default code font with root rem", () => {
    expect(detectClientOsPlatform({ platform: "MacIntel", userAgent: "Macintosh" })).toBe("mac");
    expect(detectClientOsPlatform({ platform: "Win32", userAgent: "Windows NT 10.0" })).toBe(
      "windows",
    );
    expect(
      detectClientOsPlatform({
        userAgentData: { platform: "Windows" },
        platform: "Win32",
        userAgent: "Windows NT 10.0",
      }),
    ).toBe("windows");
    expect(
      detectClientOsPlatform({ platform: "iPhone", userAgent: "iPhone OS 18_0 like Mac OS X" }),
    ).toBe("other");

    const root = document.documentElement;
    const style = root.getAttribute("style");
    const prevOs = root.dataset.os;
    try {
      delete root.dataset.os;
      applyAppearanceFontVariables(root, {
        sans: "",
        code: "",
        composer: "",
        sizeInterface: 16,
        sizePrompt: 14,
        sizeCode: 13,
        smoothing: true,
        separate: false,
      });
      expect(root.style.getPropertyValue("--font-size-code")).toBe("0.8125rem");
      expect(root.dataset.os).toBeTruthy();

      applyAppearanceFontVariables(root, {
        sans: "",
        code: "",
        composer: "",
        sizeInterface: 16,
        sizePrompt: 14,
        sizeCode: 15,
        smoothing: true,
        separate: false,
      });
      expect(root.style.getPropertyValue("--font-size-code")).toBe("15px");
    } finally {
      if (style === null) root.removeAttribute("style");
      else root.setAttribute("style", style);
      if (prevOs === undefined) delete root.dataset.os;
      else root.dataset.os = prevOs;
    }
  });

  it("calibrates fluid root font-size at 90% of prior OS baseline", async () => {
    const { page } = await import("vite-plus/test/browser");
    const prevViewport = { width: window.innerWidth, height: window.innerHeight };
    await page.viewport(1440, 900);
    const root = document.documentElement;
    const prevStyle = root.getAttribute("style");
    const prevOs = root.dataset.os;
    try {
      root.style.removeProperty("font-size");
      root.dataset.os = "mac";
      const macRootSize = Number.parseFloat(getComputedStyle(root).fontSize);
      expect(macRootSize).toBeCloseTo(15.85, 1);

      root.dataset.os = "windows";
      const windowsRootSize = Number.parseFloat(getComputedStyle(root).fontSize);
      expect(windowsRootSize).toBeCloseTo(17.93, 1);
    } finally {
      if (prevStyle === null) root.removeAttribute("style");
      else root.setAttribute("style", prevStyle);
      if (prevOs === undefined) delete root.dataset.os;
      else root.dataset.os = prevOs;
      await page.viewport(prevViewport.width, prevViewport.height);
    }
  });

  it("restores a 16px root font-size and compact chat lane gutters on mobile viewports", async () => {
    const { page } = await import("vite-plus/test/browser");
    const prevViewport = { width: window.innerWidth, height: window.innerHeight };
    const root = document.documentElement;
    const prevStyle = root.getAttribute("style");
    const prevOs = root.dataset.os;
    const prevChatWidth = root.dataset.chatWidth;
    const canvas = document.createElement("div");
    canvas.setAttribute("data-chat-canvas", "");
    const timeline = document.createElement("div");
    timeline.className = "messages-timeline-scroll";
    const composer = document.createElement("div");
    composer.className = "chat-composer-lane";
    canvas.append(timeline, composer);
    document.body.append(canvas);
    try {
      root.style.removeProperty("font-size");
      delete root.dataset.chatWidth;

      await page.viewport(390, 844);
      canvas.setAttribute("data-chat-narrow", "true");
      canvas.setAttribute("data-chat-compact", "true");

      root.dataset.os = "other";
      expect(Number.parseFloat(getComputedStyle(root).fontSize)).toBe(16);
      root.dataset.os = "windows";
      expect(Number.parseFloat(getComputedStyle(root).fontSize)).toBe(16);

      expect(Number.parseFloat(getComputedStyle(timeline).paddingInlineStart)).toBeCloseTo(12, 1);
      expect(Number.parseFloat(getComputedStyle(timeline).paddingInlineEnd)).toBeCloseTo(12, 1);
      expect(Number.parseFloat(getComputedStyle(composer).paddingInlineStart)).toBeCloseTo(12, 1);
      expect(Number.parseFloat(getComputedStyle(composer).paddingInlineEnd)).toBeCloseTo(12, 1);

      await page.viewport(700, 900);
      canvas.removeAttribute("data-chat-compact");
      expect(Number.parseFloat(getComputedStyle(root).fontSize)).toBe(16);
      expect(Number.parseFloat(getComputedStyle(timeline).paddingInlineStart)).toBeCloseTo(20, 1);
      expect(Number.parseFloat(getComputedStyle(composer).paddingInlineStart)).toBeCloseTo(20, 1);

      await page.viewport(850, 900);
      root.dataset.os = "other";
      expect(Number.parseFloat(getComputedStyle(root).fontSize)).toBeLessThan(16);
      expect(Number.parseFloat(getComputedStyle(timeline).paddingInlineStart)).toBeCloseTo(50, 1);
      expect(Number.parseFloat(getComputedStyle(composer).paddingInlineStart)).toBeCloseTo(50, 1);

      await page.viewport(1440, 900);
      root.dataset.os = "mac";
      canvas.setAttribute("data-chat-compact", "true");
      const compactGutter = Number.parseFloat(getComputedStyle(root).fontSize) * 0.75;
      for (const chatWidth of [undefined, "wide", "full"] as const) {
        if (chatWidth === undefined) delete root.dataset.chatWidth;
        else root.dataset.chatWidth = chatWidth;
        expect(Number.parseFloat(getComputedStyle(timeline).paddingInlineStart)).toBeCloseTo(
          compactGutter,
          1,
        );
        expect(Number.parseFloat(getComputedStyle(composer).paddingInlineStart)).toBeCloseTo(
          compactGutter,
          1,
        );
      }
    } finally {
      canvas.remove();
      if (prevStyle === null) root.removeAttribute("style");
      else root.setAttribute("style", prevStyle);
      if (prevOs === undefined) delete root.dataset.os;
      else root.dataset.os = prevOs;
      if (prevChatWidth === undefined) delete root.dataset.chatWidth;
      else root.dataset.chatWidth = prevChatWidth;
      await page.viewport(prevViewport.width, prevViewport.height);
    }
  });
});
