import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/models";
import { scopedThreadKey, scopeThreadRef } from "@t3tools/client-runtime/environment";
import { groupIconFallbacks } from "@t3tools/client-runtime/state/project-grouping";
import type { ContextMenuSource } from "@t3tools/contracts";
import {
  ChevronDownIcon,
  FolderIcon,
  MoreHorizontalIcon,
  PinIcon,
  PlusCircleIcon,
  SquarePenIcon,
} from "lucide-react";
import { msg, T, useGT, useMessages, Var } from "gt-react";
import { memo } from "react";

import { cn } from "~/lib/utils";
import { contextMenuSourceOf } from "../../contextMenuSource";
import type { SidebarProjectSnapshot } from "../../sidebarProjectGrouping";
import { useUiStateStore } from "../../uiStateStore";
import { resolveSidebarFolderDot, resolveThreadLastVisitedAt } from "../Sidebar.logic";
import { ProjectFavicon } from "../ProjectFavicon";
import { Button } from "../ui/button";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";

const FOLDER_DOT_CLASS_NAME = {
  attention: "bg-warning",
  failed: "bg-error",
  unread: "bg-success",
  working: "bg-info",
} as const;

const FOLDER_DOT_LABEL = {
  attention: msg(", needs you", { $context: "project folder status, read after its name" }),
  failed: msg(", failed", { $context: "project folder status, read after its name" }),
  unread: msg(", done", { $context: "project folder status, read after its name" }),
  working: msg(", working", { $context: "project folder status, read after its name" }),
} as const;

/** The folder's sidebar tree row; its thread rows name it as their parent. */
export function sidebarFolderRowId(projectKey: string) {
  return `folder:${projectKey}`;
}

const PROJECT_ACCENT_HUES = [239, 160, 38, 330, 199, 263, 173, 25] as const;

function projectAccentColor(projectKey: string): string {
  let hash = 0;
  for (let i = 0; i < projectKey.length; i += 1) {
    hash = (hash * 31 + projectKey.charCodeAt(i)) | 0;
  }
  const hue = PROJECT_ACCENT_HUES[Math.abs(hash) % PROJECT_ACCENT_HUES.length]!;
  return `hsl(${hue} 78% 58%)`;
}

/**
 * A prominent project-first folder header (`先项目 -> 后会话`) with a color-coded left
 * accent strip, subtle tinted surface, bold project title, and always-visible thread count.
 */
export const SidebarProjectFolderHeader = memo(function SidebarProjectFolderHeader(props: {
  group: SidebarProjectSnapshot;
  collapsed: boolean;
  hiddenThreads: readonly EnvironmentThreadShell[];
  totalThreadCount?: number;
  /** Name the folder's machines when the list spans several environments. */
  showEnvironment?: boolean;
  /** Minimalist group-row style aligned with the Recent + Groups sidebar. */
  compact?: boolean;
  onToggle: (group: SidebarProjectSnapshot) => void;
  onNewThread: (group: SidebarProjectSnapshot) => void;
  onContextMenu: (
    group: SidebarProjectSnapshot,
    position: { x: number; y: number },
    source: ContextMenuSource,
  ) => void;
}) {
  const gt = useGT();
  const m = useMessages();
  const { group, collapsed, hiddenThreads } = props;
  const threadCount = props.totalThreadCount ?? hiddenThreads.length;
  const accentColor = projectAccentColor(group.projectKey);
  const rowId = sidebarFolderRowId(group.projectKey);
  const environmentLabels = props.showEnvironment
    ? [
        ...new Set(
          group.memberProjects.flatMap((member) =>
            member.environmentLabel ? [member.environmentLabel] : [],
          ),
        ),
      ].join(", ")
    : "";
  const localLastVisitedAtById = useUiStateStore((state) => state.threadLastVisitedAtById);
  const hasHiddenThreads = hiddenThreads.length > 0;
  const dot = hasHiddenThreads
    ? resolveSidebarFolderDot(
        hiddenThreads.map((thread) => ({
          ...thread,
          lastVisitedAt: resolveThreadLastVisitedAt(
            thread.lastVisitedAt,
            localLastVisitedAtById[
              scopedThreadKey(scopeThreadRef(thread.environmentId, thread.id))
            ],
          ),
        })),
      )
    : null;
  const compact = props.compact ?? false;
  return (
    <li
      data-testid="sidebar-project-folder"
      className={cn(
        "group/project-folder relative list-none first:mt-0",
        compact ? "mt-1 mb-0.5" : "mt-2.5 mb-0.5",
      )}
    >
      <button
        type="button"
        data-sidebar-row={rowId}
        aria-expanded={!collapsed}
        onClick={() => props.onToggle(group)}
        onContextMenu={(event) => {
          event.preventDefault();
          props.onContextMenu(
            group,
            { x: event.clientX, y: event.clientY },
            contextMenuSourceOf(event),
          );
        }}
        style={compact ? undefined : { borderLeftColor: accentColor }}
        className={cn(
          "flex w-full cursor-pointer items-center gap-2 rounded-(--control-radius) text-left outline-none transition-colors hover:bg-sidebar-row-hover focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring",
          compact
            ? "h-8 px-2"
            : "h-8.5 border border-sidebar-border/60 border-l-3 bg-sidebar-control-surface px-2.5",
        )}
      >
        {compact ? (
          <FolderIcon aria-hidden className="size-4 shrink-0 text-sidebar-muted-foreground" />
        ) : (
          <ProjectFavicon
            project={group}
            fallbackProjects={groupIconFallbacks(group.memberProjects, group)}
            className="size-4 shrink-0"
          />
        )}
        {/* The name keeps its width; the machine label only takes what is left, and also pushes
            the count and chevron to the end. */}
        <span className="min-w-0 flex-1 truncate text-sm font-medium tracking-tight text-sidebar-foreground">
          {group.displayName}
        </span>
        {group.pinned ? (
          <PinIcon aria-hidden className="size-3 shrink-0 text-sidebar-muted-foreground/70" />
        ) : null}
        {!compact && environmentLabels ? (
          <span className="min-w-0 flex-1 basis-0 truncate text-2xs font-normal text-sidebar-muted-foreground">
            {environmentLabels}
          </span>
        ) : null}
        {dot ? (
          <span className={cn("size-1.5 shrink-0 rounded-full", FOLDER_DOT_CLASS_NAME[dot])}>
            <span className="sr-only">{m(FOLDER_DOT_LABEL[dot])}</span>
          </span>
        ) : null}
        {!compact && threadCount > 0 ? (
          <span className="shrink-0 rounded-full bg-sidebar/75 px-1.5 py-0.5 text-2xs leading-none font-medium tabular-nums text-sidebar-foreground/75 group-hover/project-folder:invisible group-has-[[data-sidebar-action-for]:focus]/project-folder:invisible pointer-coarse:invisible">
            {threadCount}
          </span>
        ) : null}
        {!compact ? (
          <ChevronDownIcon
            aria-hidden
            className={cn(
              "size-3.5 shrink-0 text-sidebar-muted-foreground transition-transform",
              collapsed && "-rotate-90",
            )}
          />
        ) : null}
      </button>
      {/* Sits over the count/chevron on hover or focus so users can create a thread or open group actions in one click. */}
      <span
        className={cn(
          "absolute inset-y-0 flex items-center gap-0.5 opacity-0 focus-within:opacity-100 group-hover/project-folder:opacity-100 pointer-coarse:opacity-100",
          compact ? "right-1" : "right-6",
        )}
      >
        <SharedTooltipTrigger
          render={
            <Button
              data-sidebar-action-for={rowId}
              size="icon-xs"
              variant="ghost-muted"
              aria-label={gt("New thread in {project}", { project: group.displayName })}
              onClick={(event) => {
                event.stopPropagation();
                props.onNewThread(group);
              }}
            />
          }
          label={
            <>
              <T>
                New thread in <Var>{group.displayName}</Var>
              </T>
            </>
          }
        >
          {compact ? (
            <PlusCircleIcon aria-hidden className="size-3.5" />
          ) : (
            <SquarePenIcon aria-hidden />
          )}
        </SharedTooltipTrigger>
        <SharedTooltipTrigger
          render={
            <Button
              data-sidebar-action-for={`${rowId}:menu`}
              size="icon-xs"
              variant="ghost-muted"
              aria-label={gt("Group actions for {project}", { project: group.displayName })}
              onClick={(event) => {
                event.stopPropagation();
                const rect = event.currentTarget.getBoundingClientRect();
                props.onContextMenu(group, { x: rect.left, y: rect.bottom + 4 }, "mouse");
              }}
            />
          }
          label={
            <>
              <T>Group actions</T>
            </>
          }
        >
          <MoreHorizontalIcon aria-hidden className="size-3.5" />
        </SharedTooltipTrigger>
      </span>
    </li>
  );
});
