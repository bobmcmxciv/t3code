import type { DraftId } from "~/composerDraftStore";
import { resolveEnvironmentMachineKind, type ScopedProjectRef } from "@t3tools/contracts";
import { scopedProjectKey, scopeProjectRef } from "@t3tools/client-runtime/environment";
import { isScratchProject } from "@t3tools/client-runtime/state/projects";
import { pickableProjectGroups } from "@t3tools/client-runtime/state/project-grouping";
import { T, useGT, useLocale } from "gt-react";
import { ChevronDownIcon, FolderIcon, FolderPlusIcon } from "lucide-react";
import { useState } from "react";

import { openCommandPalette } from "~/commandPaletteBus";
import { useNewThreadHandler } from "~/hooks/useHandleNewThread";
import { useOrderWhileOpen } from "~/hooks/useOrderWhileOpen";
import { useScratchProject } from "~/hooks/useScratchProject";
import { moveDraftToProject } from "~/lib/moveDraftToProject";
import { cn } from "~/lib/utils";
import { buildSidebarProjectPickerEntries } from "~/sidebarProjectGrouping";
import { useProjects } from "~/state/entities";
import { useEnvironments } from "~/state/environments";
import { useSortedProjectGroups } from "../CommandPaletteLookups";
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

const ADD_GROUP_VALUE = "__add-group__";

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
  const projects = useProjects();
  const { environments } = useEnvironments();
  const { scratchWorkspaceRootFor } = useScratchProject();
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
  const hasMultipleMachines = environments.length > 1;

  const items: readonly GroupPickerItem[] = useOrderWhileOpen(
    [
      ...entries.map(({ group }) => ({
        value: group.projectKey,
        label: group.displayName,
      })),
      { value: ADD_GROUP_VALUE, label: isZhLocale ? gt("添加分组") : gt("Add group") },
    ],
    (item) => item.value,
    open,
  );
  const trimmedQuery = query.trim();
  const filteredItems =
    trimmedQuery.length === 0
      ? items
      : items.filter((item) => {
          if (item.value === ADD_GROUP_VALUE) return false;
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
    !isScratch && activeGroup
      ? (items.find((i) => i.value === activeGroup.projectKey) ?? null)
      : null;
  const triggerLabel =
    !isScratch && activeProjectTitle
      ? activeProjectTitle
      : isZhLocale
        ? gt("选择分组")
        : gt("Select group");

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
        if (item.value === ADD_GROUP_VALUE) {
          openCommandPalette({ open: "add-project", draftId });
          return;
        }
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
            aria-label={isZhLocale ? gt("选择分组") : gt("Select group")}
            className={cn(
              "inline-flex h-7 min-w-36 max-w-60 cursor-pointer items-center justify-between gap-2 rounded-md border border-border/80 bg-background px-2.5 text-xs text-foreground shadow-2xs transition-colors outline-none hover:bg-accent/50 focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring",
            )}
          />
        }
      >
        <span className="truncate">{triggerLabel}</span>
        <ChevronDownIcon aria-hidden className="size-3.5 shrink-0 text-muted-foreground" />
      </ComboboxTrigger>
      <ComboboxPopup align="start" className="w-72 overflow-hidden">
        <ComboboxSearchInput
          aria-label={isZhLocale ? gt("搜索分组") : gt("Search groups")}
          placeholder={isZhLocale ? gt("搜索分组...") : gt("Search groups...")}
          value={query}
          onChange={(event) => setQuery(event.target.value)}
        />
        <ComboboxEmpty>
          <T>No matching groups.</T>
        </ComboboxEmpty>
        <ComboboxList>
          {(item: GroupPickerItem) => {
            const entry = entryByKey.get(item.value);
            const envId = entry?.targetProject.environmentId ?? null;
            const envLabel = envId ? (environmentLabelById.get(envId) ?? null) : null;
            const machineKind = envId ? (environmentMachineById.get(envId) ?? "server") : "server";
            return (
              <ComboboxItem key={item.value} hideIndicator value={item}>
                {item.value === ADD_GROUP_VALUE ? (
                  <FolderPlusIcon className="size-3.5 shrink-0 text-muted-foreground" />
                ) : (
                  <FolderIcon className="size-3.5 shrink-0 text-muted-foreground" />
                )}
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
              </ComboboxItem>
            );
          }}
        </ComboboxList>
      </ComboboxPopup>
    </Combobox>
  );
}
