import {
  ArrowLeftIcon,
  ArrowRightIcon,
  ChartNoAxesColumnIcon,
  LayoutGridIcon,
  MoonIcon,
  RotateCwIcon,
  SearchIcon,
  SettingsIcon,
  SunIcon,
} from "lucide-react";
import { resolveCompanionPortalUrl } from "@t3tools/shared/companionSubscriptions";
import type { ReactNode } from "react";
import { T, useGT } from "gt-react";
import { memo, useRef, useState } from "react";
import { Link, useLocation, useNavigate } from "@tanstack/react-router";

import { useAtomValue } from "@effect/atom-react";
import { useClientSettings, useEnvironmentIdentificationMode } from "../../hooks/useSettings";
import { useTheme } from "../../hooks/useTheme";
import { shortcutLabelForCommand } from "../../keybindings";
import {
  navigateHistory,
  useCanNavigateHistory,
  type HistoryDirection,
} from "../../navigationHistory";
import { appAtomRegistry } from "~/rpc/atomRegistry";
import { primaryServerKeybindingsAtom, serverEnvironment } from "../../state/server";
import { useAtomCommand } from "../../state/use-atom-command";
import { cn } from "../../lib/utils";
import {
  useEnvironments,
  useIssuesSupported,
  usePullRequestsSupported,
} from "../../state/environments";
import { stackedThreadToast, toastManager } from "../ui/toast";
import { T3Wordmark } from "../T3Wordmark";
import {
  resolveEnvironmentIdentificationPillLabel,
  resolveSidebarStageBackdropVariant,
  SidebarStageBackdrop,
  useEnvironmentStageLabel,
} from "../SidebarStageBackdrop";
import { Badge } from "../ui/badge";
import { Button } from "../ui/button";
import {
  SidebarFooter,
  SidebarMenu,
  SidebarMenuButton,
  SidebarMenuItem,
  SidebarTrigger,
  useSidebarMobile,
} from "../ui/sidebar";
import { readPullRequestListPreferences } from "../pullRequest/pullRequestListPreferences";
import { readIssueListPreferences } from "../issue/issueListPreferences";
import { IssueGlyph } from "../issue/issuePresentation";
import { isSidebarUtilityPage, useNavigateToMainApp } from "./mainAppLocation";
import { SidebarThreadUndoNotice } from "./SidebarThreadUndoNotice";
import { SidebarHostPressureWarning } from "./SidebarHostPressureWarning";
import { SidebarProviderUpdatePill } from "./SidebarProviderUpdatePill";
import { SidebarUpdateArchitectureWarning, SidebarUpdatePill } from "./SidebarUpdatePill";
import { PullRequestGlyph } from "~/components/pullRequest/pullRequestIcons";
import { observeResize } from "~/lib/observeResize";
import { ScrollArea } from "../ui/scroll-area";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";

export const SidebarChromeHeader = memo(function SidebarChromeHeader({
  isElectron,
  compactGroupsMode = false,
  searchActive = false,
  onToggleSearch,
}: {
  isElectron: boolean;
  compactGroupsMode?: boolean;
  searchActive?: boolean;
  onToggleSearch?: () => void;
}) {
  const stageLabel = useEnvironmentStageLabel();
  const environmentIdentificationMode = useEnvironmentIdentificationMode();
  const keybindings = useAtomValue(primaryServerKeybindingsAtom);
  const usagePageOpen = useLocation({ select: (location) => location.pathname === "/usage" });
  const sidebarToggleShortcutLabel = shortcutLabelForCommand(keybindings, "sidebar.toggle", {
    context: { usagePageOpen },
  });
  const gt = useGT();
  const backdropVariant = resolveSidebarStageBackdropVariant(
    stageLabel,
    environmentIdentificationMode,
  );
  const pillLabel =
    environmentIdentificationMode === "pill"
      ? resolveEnvironmentIdentificationPillLabel(stageLabel)
      : null;

  return (
    <div
      className={cn(
        "relative flex h-[var(--workspace-topbar-height)] shrink-0 flex-row items-center gap-2 pr-2.5",
        isElectron && "drag-region",
      )}
    >
      {backdropVariant ? <SidebarStageBackdrop variant={backdropVariant} /> : null}
      <div className="relative top-[calc(var(--workspace-controls-top)-env(safe-area-inset-top))] z-10 ml-[calc(var(--workspace-controls-left)+1px-env(safe-area-inset-left))] flex shrink-0 items-center md:hidden">
        <SidebarTrigger
          variant={backdropVariant ? "media-navigation" : "ghost"}
          className="relative top-auto translate-y-0"
          aria-label={gt`Toggle main sidebar`}
        />
      </div>
      <div className="relative z-10 flex h-8 min-w-0 flex-1 flex-wrap content-start items-center gap-x-2 overflow-hidden py-0.5">
        <div className="flex shrink-0 items-center gap-1">
          <SidebarBrand
            onBackdrop={backdropVariant !== null}
            compactGroupsMode={compactGroupsMode}
          />
          {isElectron && !compactGroupsMode ? (
            <div className="hidden items-center md:flex">
              <HistoryNavigationButton direction="back" onBackdrop={backdropVariant !== null} />
              <HistoryNavigationButton direction="forward" onBackdrop={backdropVariant !== null} />
            </div>
          ) : null}
        </div>
        {pillLabel ? (
          <div className="ml-1 flex h-7 items-center">
            <Badge data-environment-identification="pill" size="sm" variant="secondary">
              {pillLabel}
            </Badge>
          </div>
        ) : null}
      </div>
      {compactGroupsMode ? (
        <div className="relative z-10 flex shrink-0 items-center gap-0.5 [-webkit-app-region:no-drag]">
          {onToggleSearch ? (
            <SharedTooltipTrigger
              side="bottom"
              render={
                <Button
                  type="button"
                  size="icon-sm"
                  variant={
                    searchActive ? "secondary" : backdropVariant ? "media-navigation" : "ghost"
                  }
                  data-testid="sidebar-search-toggle"
                  aria-label={gt`Search threads`}
                  aria-pressed={searchActive}
                  className="size-7"
                  onClick={onToggleSearch}
                />
              }
              label={gt`Search threads`}
            >
              <SearchIcon className="size-3.5" aria-hidden="true" />
            </SharedTooltipTrigger>
          ) : null}
          <SharedTooltipTrigger
            side="bottom"
            render={
              <SidebarTrigger
                variant={backdropVariant ? "media-navigation" : "ghost"}
                data-testid="sidebar-collapse-toggle"
                className="hidden size-7 md:inline-flex"
                aria-label={gt`Toggle main sidebar`}
              />
            }
            label={
              sidebarToggleShortcutLabel
                ? gt`Toggle main sidebar (${{ shortcut: sidebarToggleShortcutLabel }})`
                : gt`Toggle main sidebar`
            }
          />
        </div>
      ) : null}
    </div>
  );
});

export function SidebarBrandWidthProbe({
  isElectron,
  onWidthChange,
}: {
  isElectron: boolean;
  onWidthChange: (width: number) => void;
}) {
  const compactGroupsMode = useClientSettings(
    (s) => !s.boringSidebarEnabled && s.compactGroupsSidebarEnabled,
  );
  const observeWidth = (probe: HTMLDivElement) => {
    return observeResize(probe, ([entry]) => {
      if (entry) onWidthChange(entry.borderBoxSize[0]?.inlineSize ?? probe.offsetWidth);
    });
  };

  return (
    <div
      aria-hidden="true"
      className="pointer-events-none invisible fixed top-0 left-0 flex w-max border-r border-transparent pr-3"
      ref={observeWidth}
    >
      <div
        className={cn(
          "flex items-center gap-2",
          compactGroupsMode
            ? "ml-[var(--workspace-controls-left)]"
            : "ml-[var(--workspace-titlebar-content-left)]",
        )}
      >
        {compactGroupsMode ? (
          <>
            <BobuddyBrandMark />
            <div className="w-[calc(2*var(--workspace-titlebar-control-size)+0.5rem)]" />
          </>
        ) : (
          <>
            <SidebarBrandMark onBackdrop={false} />
            {isElectron ? (
              <div className="w-[calc(2*var(--workspace-titlebar-control-size))]" />
            ) : null}
          </>
        )}
      </div>
    </div>
  );
}

function HistoryNavigationButton({
  direction,
  onBackdrop,
}: {
  direction: HistoryDirection;
  onBackdrop: boolean;
}) {
  const keybindings = useAtomValue(primaryServerKeybindingsAtom);
  const enabled = useCanNavigateHistory(direction);
  const gt = useGT();
  const label = direction === "back" ? gt`Go back` : gt`Go forward`;
  const shortcutLabel = shortcutLabelForCommand(
    keybindings,
    direction === "back" ? "navigation.back" : "navigation.forward",
  );
  const Icon = direction === "back" ? ArrowLeftIcon : ArrowRightIcon;
  return (
    <SharedTooltipTrigger
      render={
        <Button
          aria-label={label}
          className={cn(
            "[-webkit-app-region:no-drag]",
            onBackdrop && "relative top-auto translate-y-0",
          )}
          disabled={!enabled}
          onClick={() => navigateHistory(direction)}
          size="icon-sm"
          variant={onBackdrop ? "media-navigation" : "ghost"}
        />
      }
      label={
        <>
          {label}
          {shortcutLabel ? ` (${shortcutLabel})` : ""}
        </>
      }
      side="bottom"
    >
      <Icon className="size-3.5" />
    </SharedTooltipTrigger>
  );
}

function SidebarBrand({
  onBackdrop,
  compactGroupsMode = false,
}: {
  onBackdrop: boolean;
  compactGroupsMode?: boolean;
}) {
  const gt = useGT();
  return (
    <Link
      aria-label={compactGroupsMode ? gt`BOBuddy home` : gt`Hapi Code home`}
      data-testid={compactGroupsMode ? "sidebar-brand-bobuddy" : undefined}
      className={cn(
        "relative z-10 hidden h-7 w-fit min-w-0 shrink-0 items-center overflow-hidden rounded-md outline-hidden ring-ring focus-visible:ring-2 focus-visible:ring-inset md:flex",
        compactGroupsMode
          ? "ml-[var(--workspace-controls-left)]"
          : "ml-[var(--workspace-titlebar-content-left)]",
        onBackdrop ? "text-white" : "text-foreground",
      )}
      to="/"
    >
      {compactGroupsMode ? <BobuddyBrandMark /> : <SidebarBrandMark onBackdrop={onBackdrop} />}
    </Link>
  );
}

function BobuddyBrandMark() {
  return (
    <span className="inline-flex min-w-0 items-center gap-1.5 text-sm font-semibold tracking-tight">
      {/* oxlint-disable-next-line t3code/no-untranslated-copy -- product wordmark */}
      <span>{"BOBuddy"}</span>
      <span className="rounded bg-primary/12 px-1 py-0.5 text-3xs leading-none font-medium text-primary">
        {/* oxlint-disable-next-line t3code/no-untranslated-copy -- release channel tag */}
        {"Beta"}
      </span>
    </span>
  );
}

function SidebarBrandMark({ onBackdrop }: { onBackdrop: boolean }) {
  return (
    <span className="inline-flex min-w-0 items-center gap-1.5 text-sm font-medium tracking-tight">
      <T3Wordmark aria-hidden className="h-[1.35cap] w-auto shrink-0" />
      <span className="font-semibold">
        {/* oxlint-disable-next-line t3code/no-untranslated-copy -- product wordmark */}
        {"Hapi"}
      </span>
      <span
        className={cn(
          "truncate [text-box:trim-both_cap_alphabetic] supports-[text-box:trim-both_cap_alphabetic]:py-1",
          onBackdrop ? "text-white/70" : "text-muted-foreground",
        )}
      >
        {/* oxlint-disable-next-line t3code/no-untranslated-copy -- product wordmark */}
        {"Code"}
      </span>
    </span>
  );
}

function SidebarUtilityItem({
  icon,
  label,
  onClick,
  testId,
  disabled,
}: {
  icon: ReactNode;
  label: string;
  onClick: () => void;
  testId?: string;
  disabled?: boolean;
}) {
  return (
    <SidebarMenuItem className="shrink-0">
      <SharedTooltipTrigger
        render={
          <SidebarMenuButton
            aria-label={label}
            data-testid={testId}
            disabled={disabled}
            onClick={onClick}
            size="icon"
          >
            {icon}
          </SidebarMenuButton>
        }
        label={label}
      />
    </SidebarMenuItem>
  );
}

const SidebarUtilityMenu = memo(function SidebarUtilityMenu() {
  const navigate = useNavigate();
  const navigateToMainApp = useNavigateToMainApp();
  const gt = useGT();
  const { resolvedTheme, setAppearanceMode } = useTheme();
  const { isMobile, setOpenMobile } = useSidebarMobile();
  const { environments } = useEnvironments();
  const restartProviderCommand = useAtomCommand(serverEnvironment.restartProvider, {
    reportFailure: false,
  });
  const refreshProvidersCommand = useAtomCommand(serverEnvironment.refreshProviders, {
    reportFailure: false,
  });
  const restartingRef = useRef(false);
  const [restartingProviders, setRestartingProviders] = useState(false);
  const isOnUtilityPage = useLocation({
    select: (location) => isSidebarUtilityPage(location.pathname),
  });
  const pullRequestsSupported = usePullRequestsSupported();
  const issuesSupported = useIssuesSupported();
  const closeMobileSidebar = () => {
    if (isMobile) {
      setOpenMobile(false);
    }
  };
  const handleRestartProvidersClick = () => {
    if (restartingRef.current) return;
    const connected = environments.filter((env) => env.connection.phase === "connected");
    if (connected.length === 0) {
      toastManager.add(
        stackedThreadToast({
          type: "info",
          title: gt`No connected environments`,
          description: gt`Connect to a machine before restarting model runtimes.`,
        }),
      );
      return;
    }
    restartingRef.current = true;
    setRestartingProviders(true);
    void (async () => {
      let restartedRuntimeCount = 0;
      let scheduledRuntimeCount = 0;
      let refreshedEnvCount = 0;
      let failedEnvCount = 0;
      await Promise.all(
        connected.map(async (env) => {
          const providers = (
            appAtomRegistry.get(serverEnvironment.providersValueAtom(env.environmentId)) ?? []
          ).filter((provider) => provider.enabled && provider.installed);
          await Promise.all(
            providers.map(async (provider) => {
              const res = await restartProviderCommand({
                environmentId: env.environmentId,
                input: {
                  instanceId: provider.instanceId,
                  mode: "when_idle",
                  refresh: true,
                },
              });
              if (res._tag === "Success") {
                if (res.value.status === "restarted") restartedRuntimeCount += 1;
                else if (res.value.status === "scheduled_after_idle") scheduledRuntimeCount += 1;
              }
            }),
          );
          const refreshRes = await refreshProvidersCommand({
            environmentId: env.environmentId,
            input: { refreshModels: true, reloadSecrets: true, fresh: true },
          });
          if (refreshRes._tag === "Success") {
            refreshedEnvCount += 1;
          } else {
            failedEnvCount += 1;
          }
        }),
      );
      restartingRef.current = false;
      setRestartingProviders(false);
      if (refreshedEnvCount > 0) {
        const detail =
          scheduledRuntimeCount > 0
            ? gt`Refreshed ${{ envs: refreshedEnvCount }} environment(s); ${{ restarted: restartedRuntimeCount }} runtime(s) restarted and ${{ scheduled: scheduledRuntimeCount }} scheduled after active turns.`
            : gt`Refreshed ${{ envs: refreshedEnvCount }} environment(s) and recycled ${{ restarted: restartedRuntimeCount }} active provider runtime(s).`;
        toastManager.add(
          stackedThreadToast({
            type: "success",
            title: gt`Model services reloaded`,
            description: detail,
          }),
        );
      } else if (failedEnvCount > 0) {
        toastManager.add(
          stackedThreadToast({
            type: "error",
            title: gt`Could not reload model services`,
            description: gt`Check environment connections and try again.`,
          }),
        );
      }
    })();
  };
  const handlePullRequestsClick = () => {
    closeMobileSidebar();
    void navigate({
      to: "/pull-requests",
      search: readPullRequestListPreferences(),
    });
  };
  const handleIssuesClick = () => {
    closeMobileSidebar();
    void navigate({ to: "/issues", search: readIssueListPreferences() });
  };
  const handleSettingsClick = () => {
    closeMobileSidebar();
    void navigate({ to: "/settings" });
  };

  const companionPortalUrl = resolveCompanionPortalUrl(
    typeof window !== "undefined" ? window.location.origin : null,
    (import.meta.env.VITE_COMPANION_ORIGIN as string | undefined) ?? null,
  );

  const handleUsageClick = () => {
    if (isMobile) {
      setOpenMobile(false);
    }
    void navigate({ to: "/usage" });
  };

  const handleWorkbenchClick = () => {
    closeMobileSidebar();
    void navigate({ to: "/workbench" });
  };

  const handleBackClick = () => {
    closeMobileSidebar();
    void navigateToMainApp();
  };

  return (
    <ScrollArea
      ref={attachUtilityScrollViewport}
      radius="none"
      focusRing={false}
      hideScrollbars
      scrollFade
      className="h-auto w-full min-w-0"
    >
      <SidebarMenu className="flex-row items-center">
        {isOnUtilityPage ? (
          <SidebarMenuItem className="min-w-0 flex-1">
            <SidebarMenuButton onClick={handleBackClick}>
              <ArrowLeftIcon />
              <span>
                <T>Back</T>
              </span>
            </SidebarMenuButton>
          </SidebarMenuItem>
        ) : (
          <>
            <SidebarUtilityItem
              icon={<SettingsIcon />}
              label={gt`Settings`}
              onClick={handleSettingsClick}
            />
            {pullRequestsSupported ? (
              <SidebarUtilityItem
                icon={<PullRequestGlyph.pullRequest />}
                label={gt`Pull requests`}
                onClick={handlePullRequestsClick}
              />
            ) : null}
            {issuesSupported ? (
              <SidebarUtilityItem
                icon={<IssueGlyph.issue />}
                label={gt({ context: "sidebar link to the list of issues" })`Issues`}
                onClick={handleIssuesClick}
              />
            ) : null}
            <SidebarUtilityItem
              icon={<ChartNoAxesColumnIcon />}
              label={gt`Usage`}
              onClick={handleUsageClick}
            />
            {companionPortalUrl ? (
              <SidebarUtilityItem
                icon={<LayoutGridIcon />}
                label={gt`节点与状态`}
                onClick={handleWorkbenchClick}
              />
            ) : null}
            <SidebarUtilityItem
              icon={resolvedTheme === "dark" ? <SunIcon /> : <MoonIcon />}
              label={
                resolvedTheme === "dark"
                  ? gt`Switch to light appearance`
                  : gt`Switch to dark appearance`
              }
              onClick={() => setAppearanceMode(resolvedTheme === "dark" ? "light" : "dark")}
              testId="sidebar-theme-toggle"
            />
            <SidebarUtilityItem
              icon={
                <RotateCwIcon
                  className={cn(restartingProviders && "animate-spin")}
                  aria-hidden="true"
                />
              }
              label={
                restartingProviders
                  ? gt`Reloading model services…`
                  : gt`Restart model services & reload config`
              }
              disabled={restartingProviders}
              onClick={handleRestartProvidersClick}
              testId="sidebar-restart-providers"
            />
          </>
        )}
        <SidebarThreadUndoNotice />
        <SidebarUpdatePill />
      </SidebarMenu>
    </ScrollArea>
  );
});

function attachUtilityScrollViewport(root: HTMLDivElement | null) {
  const viewport = root?.querySelector<HTMLElement>('[data-slot="scroll-area-viewport"]');
  if (!viewport) return;

  const handleWheel = (event: WheelEvent) => {
    if (event.ctrlKey || Math.abs(event.deltaX) >= Math.abs(event.deltaY)) return;
    if (viewport.scrollWidth <= viewport.clientWidth) return;
    let delta = event.deltaY;
    if (event.deltaMode === WheelEvent.DOM_DELTA_LINE) delta *= 16;
    if (event.deltaMode === WheelEvent.DOM_DELTA_PAGE) delta *= viewport.clientWidth;

    const previousScrollLeft = viewport.scrollLeft;
    viewport.scrollLeft += delta;
    if (viewport.scrollLeft === previousScrollLeft) return;
    event.preventDefault();
  };

  viewport.addEventListener("wheel", handleWheel, { passive: false });
  return () => {
    viewport.removeEventListener("wheel", handleWheel);
  };
}

export const SidebarChromeFooter = memo(function SidebarChromeFooter() {
  return (
    <SidebarFooter>
      {/* Half the footer's gap: the icon buttons below already have space above their icons. */}
      <div className="-mb-1 flex flex-col gap-2 empty:hidden">
        <SidebarHostPressureWarning />
        <SidebarProviderUpdatePill />
        <SidebarUpdateArchitectureWarning />
      </div>
      <SidebarUtilityMenu />
    </SidebarFooter>
  );
});
