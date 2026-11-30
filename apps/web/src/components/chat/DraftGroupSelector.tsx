import {
  composerDraftHasUserContent,
  type DraftId,
  useComposerDraftStore,
} from "~/composerDraftStore";
import { resolveEnvironmentMachineKind, type ScopedProjectRef } from "@t3tools/contracts";
import { scopedProjectKey, scopeProjectRef } from "@t3tools/client-runtime/environment";
import { isScratchProject } from "@t3tools/client-runtime/state/projects";
import { pickableProjectGroups } from "@t3tools/client-runtime/state/project-grouping";
import { T, useGT, useLocale } from "gt-react";
import { CheckIcon, ChevronUpIcon, FolderIcon, FolderPlusIcon, FolderXIcon } from "lucide-react";
import { useState } from "react";

import { openLocalFolderPicker } from "../LocalFolderPickerDialog";
import { useNewThreadHandler } from "~/hooks/useHandleNewThread";
import { useOrderWhileOpen } from "~/hooks/useOrderWhileOpen";
import { useScratchProject } from "~/hooks/useScratchProject";
import { moveDraftToProject } from "~/lib/moveDraftToProject";
import {
  isUnassignedGroupProjectId,
  UNASSIGNED_GROUP_PROJECT_ID,
} from "~/lib/unassignedGroupDraft";
import { cn } from "~/lib/utils";
import { buildSidebarProjectPickerEntries } from "~/sidebarProjectGrouping";
import { useProjects } from "~/state/entities";
import { useEnvironments } from "~/state/environments";
import { useSortedProjectGroups } from "../CommandPaletteLookups";
import { openCreateGroupDialog } from "../CreateGroupDialog";
import { EnvironmentMachineIcon } from "../EnvironmentMachineIcon";
import {
  Combobox,
  ComboboxEmpty,
  ComboboxItem,
  ComboboxList,
  ComboboxPopup,
  ComboboxSearchInput,
  ComboboxTrigger,
  useComboboxFilter,
} from "../ui/combobox";

interface GroupPickerItem {
  readonly value: string;
  readonly label: string;
}

export function DraftGroupSelector({
  draftId,
  activeProjectRef,
  activeProjectTitle,
}: {
  readonly draftId: DraftId | null;
  readonly activeProjectRef: ScopedProjectRef | null;
  readonly activeProjectTitle: string | null;
}) {
  const gt = useGT();
  const locale = useLocale();
  const isZhLocale = locale.toLowerCase().startsWith("zh");
  const uiLabel = (zh: string, en: string) => (isZhLocale ? zh : en);
  const projects = useProjects();
  const { environments } = useEnvironments();
  const { scratchEnvironmentId, scratchWorkspaceRootFor, openScratchProject } = useScratchProject();
  const openProjectDraft = useNewThreadHandler();
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState("");
  const filter = useComboboxFilter();

  const environmentLabelById = new Map(
    environments.map((environment) => [environment.environmentId, environment.label] as const),
  );
  const environmentMachineById = new Map(
    environments.map(
      (environment) =>
        [
          environment.environmentId,
          resolveEnvironmentMachineKind(environment.serverConfig),
        ] as const,
    ),
  );
  const projectGroups = useSortedProjectGroups(environmentLabelById);
  const entries = buildSidebarProjectPickerEntries({
    groups: pickableProjectGroups(projectGroups),
    preferredProjectRef: activeProjectRef,
  }).filter(
    ({ targetProject }) =>
      !isScratchProject(targetProject, scratchWorkspaceRootFor(targetProject.environmentId)),
  );
  const entryByKey = new Map(entries.map((entry) => [entry.group.projectKey, entry] as const));
  const activeGroup =
    activeProjectRef === null
      ? null
      : (projectGroups.find((group) =>
          group.memberProjectRefs.some(
            (ref) => scopedProjectKey(ref) === scopedProjectKey(activeProjectRef),
          ),
        ) ?? null);
  const activeProject =
    activeProjectRef === null
      ? null
      : (projects.find(
          (project) =>
            project.environmentId === activeProjectRef.environmentId &&
            project.id === activeProjectRef.projectId,
        ) ?? null);
  const isScratch =
    activeProject !== null &&
    isScratchProject(activeProject, scratchWorkspaceRootFor(activeProject.environmentId));
  const isUnassigned = isUnassignedGroupProjectId(activeProjectRef?.projectId);
  const hasSelectedGroup =
    !isScratch && !isUnassigned && (activeGroup !== null || activeProjectTitle !== null);
  const preferredEnvId = activeProjectRef?.environmentId ?? null;
  const scratchTargetEnvId =
    preferredEnvId !== null && scratchWorkspaceRootFor(preferredEnvId) !== null
      ? preferredEnvId
      : scratchEnvironmentId(preferredEnvId);
  const clearTargetEnvId = preferredEnvId ?? scratchTargetEnvId;
  const hasMultipleMachines = environments.length > 1;

  const items: readonly GroupPickerItem[] = useOrderWhileOpen(
    entries.map(({ group }) => ({
      value: group.projectKey,
      label: group.displayName,
    })),
    (item) => item.value,
    open,
  );
  const trimmedQuery = query.trim();
  const filteredItems =
    trimmedQuery.length === 0
      ? items
      : items.filter((item) => {
          if (filter.contains(item, trimmedQuery, (candidate) => candidate.label)) return true;
          const entry = entryByKey.get(item.value);
          if (!entry) return false;
          const envLabels = entry.group.memberProjects
            .map(
              (member) =>
                environmentLabelById.get(member.environmentId) ?? member.environmentLabel ?? "",
            )
            .join(" ");
          return filter.contains(
            { value: item.value, label: envLabels },
            trimmedQuery,
            (c) => c.label,
          );
        });

  const selectedItem =
    hasSelectedGroup && activeGroup
      ? (items.find((i) => i.value === activeGroup.projectKey) ?? null)
      : null;
  const triggerLabel = hasSelectedGroup
    ? (activeGroup?.displayName ?? activeProjectTitle ?? uiLabel("选择分组", gt("Select group")))
    : uiLabel("选择分组", gt("Select group"));

  const handleCreateGroup = () => {
    setOpen(false);
    openCreateGroupDialog({
      environmentId: activeProjectRef?.environmentId ?? null,
      draftId,
    });
  };

  const handleChooseLocalFolder = () => {
    setOpen(false);
    openLocalFolderPicker({
      environmentId: activeProjectRef?.environmentId ?? null,
      draftId,
      bindProjectRef: hasSelectedGroup ? activeProjectRef : null,
      initialPath: hasSelectedGroup ? (activeProject?.workspaceRoot ?? null) : null,
    });
  };

  const handleClearGroup = () => {
    setOpen(false);
    if (isScratch || isUnassigned || clearTargetEnvId === null) return;
    if (scratchTargetEnvId !== null && scratchTargetEnvId === clearTargetEnvId) {
      void openScratchProject(scratchTargetEnvId).then((scratchProject) => {
        if (!scratchProject) return;
        if (draftId && moveDraftToProject(draftId, scratchProject)) {
          return;
        }
        void openProjectDraft(scopeProjectRef(scratchProject.environmentId, scratchProject.id));
      });
      return;
    }
    const unassignedRef = scopeProjectRef(clearTargetEnvId, UNASSIGNED_GROUP_PROJECT_ID);
    const store = useComposerDraftStore.getState();
    if (
      draftId &&
      composerDraftHasUserContent(store.getComposerDraft(draftId)) &&
      store.getDraftSession(draftId)?.promotedTo == null
    ) {
      store.setLogicalProjectDraftThreadId(scopedProjectKey(unassignedRef), unassignedRef, draftId);
      return;
    }
    void openProjectDraft(unassignedRef);
  };

  return (
    <Combobox
      items={items}
      filteredItems={filteredItems}
      autoHighlight
      itemToStringLabel={(item) => item.label}
      isItemEqualToValue={(a, b) => a.value === b.value}
      open={open}
      onOpenChange={(nextOpen) => {
        setOpen(nextOpen);
        setQuery("");
      }}
      value={selectedItem}
      onValueChange={(item) => {
        if (!item) return;
        setOpen(false);
        const entry = entryByKey.get(item.value);
        if (!entry) return;
        const target = entry.targetProject;
        if (
          activeProjectRef &&
          target.environmentId === activeProjectRef.environmentId &&
          target.id === activeProjectRef.projectId
        ) {
          return;
        }
        if (draftId && moveDraftToProject(draftId, target)) {
          return;
        }
        void openProjectDraft(scopeProjectRef(target.environmentId, target.id));
      }}
    >
      <ComboboxTrigger
        render={
          <button
            type="button"
            data-testid="draft-group-selector"
            data-has-group={hasSelectedGroup ? "true" : "false"}
            aria-label={uiLabel("选择分组", gt("Select group"))}
            className={cn(
              "inline-flex h-7 max-w-60 cursor-pointer items-center gap-1.5 rounded-md px-2 text-xs text-foreground transition-colors outline-none hover:bg-accent/60 focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring",
            )}
          />
        }
      >
        <FolderIcon aria-hidden className="size-3.5 shrink-0 text-muted-foreground" />
        <span className="truncate font-medium">{triggerLabel}</span>
        <ChevronUpIcon
          aria-hidden
          className={cn(
            "size-3.5 shrink-0 text-muted-foreground transition-transform",
            open && "rotate-180",
          )}
        />
      </ComboboxTrigger>
      <ComboboxPopup align="start" side="top" className="w-72 overflow-hidden">
        <ComboboxSearchInput
          aria-label={uiLabel("搜索分组", gt("Search groups"))}
          placeholder={uiLabel("搜索分组", gt("Search groups"))}
          value={query}
          onChange={(event) => setQuery(event.target.value)}
        />
        <ComboboxEmpty>
          <T>No matching groups.</T>
        </ComboboxEmpty>
        <ComboboxList>
          {(item: GroupPickerItem) => {
            const entry = entryByKey.get(item.value);
            const isSelected = selectedItem?.value === item.value;
            const envId = entry?.targetProject.environmentId ?? null;
            const envLabel = envId ? (environmentLabelById.get(envId) ?? null) : null;
            const machineKind = envId ? (environmentMachineById.get(envId) ?? "server") : "server";
            return (
              <ComboboxItem key={item.value} hideIndicator value={item}>
                <FolderIcon className="size-3.5 shrink-0 text-muted-foreground" />
                <span className="min-w-0 flex-1 truncate text-sm">{item.label}</span>
                {entry && hasMultipleMachines && envLabel ? (
                  <span className="inline-flex max-w-24 shrink-0 items-center gap-1 rounded bg-muted/60 px-1.5 py-0.5 text-2xs text-muted-foreground">
                    <EnvironmentMachineIcon
                      aria-hidden
                      kind={machineKind}
                      className="size-3 shrink-0"
                    />
                    <span className="truncate">{envLabel}</span>
                  </span>
                ) : null}
                {isSelected ? (
                  <CheckIcon aria-hidden className="size-3.5 shrink-0 text-success" />
                ) : null}
              </ComboboxItem>
            );
          }}
        </ComboboxList>
        <div data-testid="draft-group-actions" className="border-t border-border/60 p-1">
          <button
            type="button"
            data-testid="draft-group-action-create"
            onClick={handleCreateGroup}
            className="flex w-full cursor-pointer items-center gap-2 rounded-sm px-2 py-1.5 text-left text-sm text-foreground transition-colors outline-none hover:bg-accent focus-visible:bg-accent"
          >
            <FolderPlusIcon aria-hidden className="size-3.5 shrink-0 text-muted-foreground" />
            <span>{uiLabel("新建分组", gt("New group"))}</span>
          </button>
          <button
            type="button"
            data-testid="draft-group-action-local-folder"
            onClick={handleChooseLocalFolder}
            className="flex w-full cursor-pointer items-center gap-2 rounded-sm px-2 py-1.5 text-left text-sm text-foreground transition-colors outline-none hover:bg-accent focus-visible:bg-accent"
          >
            <FolderIcon aria-hidden className="size-3.5 shrink-0 text-muted-foreground" />
            <span>{uiLabel("选择本地文件夹", gt("Choose local folder"))}</span>
          </button>
          {hasSelectedGroup && clearTargetEnvId !== null ? (
            <button
              type="button"
              data-testid="draft-group-action-clear"
              onClick={handleClearGroup}
              className="flex w-full cursor-pointer items-center gap-2 rounded-sm px-2 py-1.5 text-left text-sm text-foreground transition-colors outline-none hover:bg-accent focus-visible:bg-accent"
            >
              <FolderXIcon aria-hidden className="size-3.5 shrink-0 text-muted-foreground" />
              <span>{uiLabel("不使用分组", gt("No group"))}</span>
            </button>
          ) : null}
        </div>
      </ComboboxPopup>
    </Combobox>
  );
}
