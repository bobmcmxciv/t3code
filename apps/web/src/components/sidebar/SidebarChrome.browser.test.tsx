import type { CSSProperties } from "react";
import { page } from "vite-plus/test/browser";
import { describe, expect, it, vi } from "vite-plus/test";

import "~/index.css";
import { render } from "../../../test/render";
import { SharedTooltipProvider } from "../ui/shared-tooltip";
import { Sidebar, SidebarMenuItem, SidebarProvider } from "../ui/sidebar";

const mocks = vi.hoisted(() => ({
  showUpdate: true,
}));

vi.mock("@t3tools/shared/companionSubscriptions", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@t3tools/shared/companionSubscriptions")>()),
  resolveCompanionPortalUrl: () => "https://example.test/_portal/",
}));

vi.mock("../../hooks/useTheme", () => ({
  useTheme: () => ({
    resolvedTheme: "dark" as const,
    setAppearanceMode: vi.fn(),
  }),
}));

vi.mock("../../state/environments", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../state/environments")>()),
  useEnvironments: () => ({ environments: [] }),
  useIssuesSupported: () => true,
  usePullRequestsSupported: () => true,
}));

vi.mock("../../state/use-atom-command", () => ({
  useAtomCommand: () => async () => ({ _tag: "Success" as const, value: { status: "restarted" } }),
}));

vi.mock("./SidebarHostPressureWarning", () => ({
  SidebarHostPressureWarning: () => null,
}));

vi.mock("./SidebarProviderUpdatePill", () => ({
  SidebarProviderUpdatePill: () => null,
}));

vi.mock("./SidebarThreadUndoNotice", () => ({
  SidebarThreadUndoNotice: () => null,
}));

vi.mock("./SidebarUpdatePill", () => ({
  SidebarUpdateArchitectureWarning: () => null,
  SidebarUpdatePill: () =>
    mocks.showUpdate ? (
      <SidebarMenuItem className="ml-auto shrink-0" data-testid="mock-update-pill">
        <button type="button" className="h-7 shrink-0 rounded-full px-2.5 text-xs">
          Update
        </button>
      </SidebarMenuItem>
    ) : null,
}));

import { SidebarChromeFooter } from "./SidebarChrome";

function Harness(props: { readonly widthPx: number }) {
  return (
    <SharedTooltipProvider>
      <SidebarProvider
        defaultOpen
        style={{ "--sidebar-width": `${props.widthPx}px` } as CSSProperties}
      >
        <Sidebar collapsible="offcanvas">
          <SidebarChromeFooter />
        </Sidebar>
      </SidebarProvider>
    </SharedTooltipProvider>
  );
}

describe("SidebarChromeFooter", () => {
  it("contains utility icons within a narrow sidebar and scrolls horizontally on wheel", async () => {
    await page.viewport(1280, 800);
    mocks.showUpdate = true;
    await using screen = await render(<Harness widthPx={190} />);

    const sidebarInner = screen.container.querySelector<HTMLElement>(
      '[data-slot="sidebar-inner"]',
    )!;
    const footer = screen.container.querySelector<HTMLElement>('[data-slot="sidebar-footer"]')!;
    const viewport = screen.container.querySelector<HTMLElement>(
      '[data-slot="scroll-area-viewport"]',
    )!;
    const menu = screen.container.querySelector<HTMLElement>('[data-slot="sidebar-menu"]')!;

    await vi.waitFor(() => {
      expect(menu.children.length).toBeGreaterThanOrEqual(8);
      expect(viewport.scrollWidth).toBeGreaterThan(viewport.clientWidth);
    });

    const sidebarRect = sidebarInner.getBoundingClientRect();
    const footerRect = footer.getBoundingClientRect();
    const viewportRect = viewport.getBoundingClientRect();
    expect(footerRect.right).toBeLessThanOrEqual(sidebarRect.right + 0.5);
    expect(viewportRect.right).toBeLessThanOrEqual(sidebarRect.right + 0.5);

    const beforeScrollLeft = viewport.scrollLeft;
    const wheelEvent = new WheelEvent("wheel", {
      deltaY: 160,
      bubbles: true,
      cancelable: true,
    });
    viewport.dispatchEvent(wheelEvent);

    expect(wheelEvent.defaultPrevented).toBe(true);
    expect(viewport.scrollLeft).toBeGreaterThan(beforeScrollLeft);
  });

  it("keeps the update pill aligned on the right without overflow when the sidebar is wide", async () => {
    await page.viewport(1280, 800);
    mocks.showUpdate = true;
    await using screen = await render(<Harness widthPx={420} />);

    const footer = screen.container.querySelector<HTMLElement>('[data-slot="sidebar-footer"]')!;
    const viewport = screen.container.querySelector<HTMLElement>(
      '[data-slot="scroll-area-viewport"]',
    )!;
    const updatePill = screen.container.querySelector<HTMLElement>(
      '[data-testid="mock-update-pill"]',
    )!;

    await vi.waitFor(() => {
      expect(viewport.scrollWidth).toBeLessThanOrEqual(viewport.clientWidth + 1);
    });

    const footerRect = footer.getBoundingClientRect();
    const pillRect = updatePill.getBoundingClientRect();
    expect(pillRect.right).toBeGreaterThan(footerRect.left + footerRect.width / 2);
  });
});
