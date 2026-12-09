import {
  EnvironmentId,
  ProviderDriverKind,
  ProviderInstanceId,
  type ServerProvider,
} from "@t3tools/contracts";
import { CHATGPT_USAGE_URL } from "@t3tools/shared/usageLimits";
import { describe, expect, it, vi } from "vite-plus/test";

import "~/index.css";

import { render } from "../../../test/render";
import { UsageLimitsPooled } from "./UsageLimitsPooled";

const checkedAt = "2026-10-25T16:00:00.000Z";

function managedChatGpt(instanceId: string, displayName: string): ServerProvider {
  return {
    instanceId: ProviderInstanceId.make(instanceId),
    driver: ProviderDriverKind.make("codex"),
    displayName,
    enabled: true,
    installed: true,
    version: "0.164.0",
    status: "ready",
    auth: { status: "authenticated" },
    checkedAt,
    models: [],
    slashCommands: [],
    skills: [],
    usageLimits: {
      checkedAt,
      windows: [],
      unavailable: { reason: "unsupported", message: "Track usage in ChatGPT." },
      externalUsage: { label: "ChatGPT usage", url: CHATGPT_USAGE_URL },
    },
  };
}

describe("UsageLimitsPooled ChatGPT usage card", () => {
  it("names the managed connections it covers", async () => {
    const presentations = new Map([
      [
        EnvironmentId.make("desk"),
        {
          entry: { target: { label: "Desk" } },
          serverConfig: {
            providers: [
              managedChatGpt("chatgpt_work", "ChatGPT Work"),
              managedChatGpt("chatgpt_personal", "ChatGPT Personal"),
            ],
          },
        },
      ],
    ]);
    await using screen = await render(
      <UsageLimitsPooled presentations={presentations} now={Date.parse(checkedAt)} />,
    );

    await expect
      .element(screen.getByText("ChatGPT Work on Desk, ChatGPT Personal on Desk"))
      .toBeVisible();
    await expect
      .element(screen.getByText("View usage in ChatGPT with your connected account."))
      .toBeVisible();
  });
});

describe("UsageLimitsPooled next refill", () => {
  it("skips elapsed resets while waiting for refreshed account data", async () => {
    function account(instanceId: string, usedPercent: number, resetsAt: string): ServerProvider {
      return {
        ...managedChatGpt(instanceId, instanceId),
        usageLimits: {
          checkedAt,
          windows: [{ id: "weekly", label: "Weekly", kind: "weekly", usedPercent, resetsAt }],
        },
      };
    }
    const presentations = new Map([
      [
        EnvironmentId.make("desk"),
        {
          entry: { target: { label: "Desk" } },
          serverConfig: {
            providers: [
              account("Work", 20, "2026-10-25T17:00:00.000Z"),
              account("Personal", 60, "2026-10-25T18:00:00.000Z"),
            ],
          },
        },
      ],
    ]);
    await using screen = await render(
      <UsageLimitsPooled presentations={presentations} now={Date.parse("2026-10-25T17:30:00Z")} />,
    );
    await expect.element(screen.getByText("↻ +30%", { exact: true })).toBeVisible();
    await expect.element(screen.getByText("↻ +30% in 30m")).toBeVisible();

    await screen.rerender(
      <UsageLimitsPooled presentations={presentations} now={Date.parse("2026-10-25T18:00:00Z")} />,
    );
    await expect.element(screen.getByText(/^↻ \+\d+%$/)).not.toBeInTheDocument();
  });
});

describe("UsageLimitsPooled Companion subscriptions", () => {
  it("fetches cross-origin Companion subscriptions with credentials included and renders non-native plans", async () => {
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockResolvedValue(
      new Response(
        JSON.stringify({
          subscriptions: [
            {
              provider: "anthropic",
              accountKey: "user@example.com",
              planName: "Claude Pro",
              balance: null,
              currency: null,
              windows: [
                {
                  key: "session",
                  label: "5 小时窗口",
                  usedPercent: 25,
                  resetsAt: Date.parse("2026-10-25T19:00:00Z"),
                  status: "ok",
                },
              ],
              error: null,
              machines: ["WIN-R61I9AMR9MK"],
              polledBy: "WIN-R61I9AMR9MK",
              reportedAt: Date.parse(checkedAt),
            },
            {
              provider: "deepseek",
              accountKey: "…b5b0a1a8",
              planName: "DeepSeek API",
              balance: 33.63,
              currency: "CNY",
              windows: [],
              error: null,
              machines: ["WIN-R61I9AMR9MK"],
              polledBy: "WIN-R61I9AMR9MK",
              reportedAt: Date.parse(checkedAt),
            },
          ],
          generatedAt: Date.parse(checkedAt),
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      ),
    );
    try {
      await using screen = await render(
        <UsageLimitsPooled presentations={new Map()} now={Date.parse(checkedAt)} />,
      );
      await expect.element(screen.getByText("Claude Pro")).toBeVisible();
      await expect.element(screen.getByText("75%")).toBeVisible();
      await expect.element(screen.getByText("¥33.63")).toBeVisible();
      expect(fetchSpy).toHaveBeenCalledWith(
        expect.stringContaining("/_portal/api/subscriptions?_r="),
        expect.objectContaining({ credentials: "include" }),
      );
    } finally {
      fetchSpy.mockRestore();
    }
  });
});
