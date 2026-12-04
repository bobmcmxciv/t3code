import { scopeProjectRef } from "@t3tools/client-runtime/environment";
import {
  findProjectByPath,
  inferProjectTitleFromPath,
  isScratchProject,
} from "@t3tools/client-runtime/state/projects";
import { squashAtomCommandFailure } from "@t3tools/client-runtime/state/runtime";
import {
  resolveEnvironmentMachineKind,
  type EnvironmentId,
  type ScopedProjectRef,
} from "@t3tools/contracts";
import { useAtomValue } from "@effect/atom-react";
import { useNavigate } from "@tanstack/react-router";
import { msg, useGT } from "gt-react";
import {
  ArrowUpIcon,
  FolderIcon,
  FolderOpenIcon,
  HomeIcon,
  Loader2Icon,
  RefreshCwIcon,
} from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { create } from "zustand";

import type { DraftId } from "~/composerDraftStore";
import { useNewThreadHandler } from "~/hooks/useHandleNewThread";
import { useScratchProject } from "~/hooks/useScratchProject";
import { useStableCallback } from "~/hooks/useStableCallback";
import { m } from "~/i18n/messages";
import { moveDraftToProject } from "~/lib/moveDraftToProject";
import { cn, newProjectId } from "~/lib/utils";
import { readLocalApi } from "~/localApi";
import { readProjects, useProjects, waitForProject } from "~/state/entities";
import {
  useConnectedEnvironmentIds,
  useEnvironments,
  usePrimaryEnvironmentId,
} from "~/state/environments";
import { filesystemEnvironment } from "~/state/filesystem";
import { localEnvironmentIdAtom } from "~/state/primaryEnvironment";
import { projectEnvironment } from "~/state/projects";
import { useAtomCommand } from "~/state/use-atom-command";
import { useEnvironmentQuery } from "~/state/query";
import { EnvironmentMachineIcon } from "./EnvironmentMachineIcon";
import { Button } from "./ui/button";
import {
  Dialog,
  DialogFooter,
  DialogHeader,
  DialogPanel,
  DialogPopup,
  DialogTitle,
} from "./ui/dialog";
import { Input } from "./ui/input";
import { stackedThreadToast, toastManager } from "./ui/toast";

export interface LocalFolderPickerRequest {
  readonly environmentId?: EnvironmentId | null;
  readonly draftId?: DraftId | null;
  readonly bindProjectRef?: ScopedProjectRef | null;
  readonly initialPath?: string | null;
}

const useLocalFolderPickerStore = create<{
  request: LocalFolderPickerRequest | null;
  session: number;
}>(() => ({
  request: null,
  session: 0,
}));

export function openLocalFolderPicker(request: LocalFolderPickerRequest = {}) {
  useLocalFolderPickerStore.setState((state) => ({
    request,
    session: state.session + 1,
  }));
}

function closeLocalFolderPicker() {
  useLocalFolderPickerStore.setState({ request: null });
}

function normalizeTrailingBrowsePath(path: string): string {
  const trimmed = path.trim();
  if (!trimmed) return "~";
  if (trimmed === "/" || trimmed === "~") return trimmed;
  if (/^[a-zA-Z]:[\\/]?$/.test(trimmed)) {
    return `${trimmed[0]}:\\`;
  }
  const hasBackslash = trimmed.includes("\\");
  const sep = hasBackslash ? "\\" : "/";
  return trimmed.endsWith("/") || trimmed.endsWith("\\") ? trimmed : `${trimmed}${sep}`;
}

function stripTrailingSeparator(path: string): string {
  const trimmed = path.trim();
  if (trimmed === "/" || trimmed === "~" || /^[a-zA-Z]:[\\/]?$/.test(trimmed)) {
    return trimmed;
  }
  return trimmed.replace(/[\\/]+$/, "");
}

function parentDirectoryOf(path: string): string | null {
  const clean = stripTrailingSeparator(path);
  if (!clean || clean === "/" || clean === "~" || /^[a-zA-Z]:[\\/]?$/.test(clean)) {
    return null;
  }
  const lastSlash = Math.max(clean.lastIndexOf("/"), clean.lastIndexOf("\\"));
  if (lastSlash < 0) return "~";
  if (lastSlash === 0) return "/";
  const parent = clean.slice(0, lastSlash);
  if (/^[a-zA-Z]:$/.test(parent)) return `${parent}\\`;
  return parent;
}

export function LocalFolderPickerDialogHost() {
  const { request, session } = useLocalFolderPickerStore();
  return request ? <LocalFolderPickerController key={session} request={request} /> : null;
}

function LocalFolderPickerController({ request }: { readonly request: LocalFolderPickerRequest }) {
  const gt = useGT();
  const navigate = useNavigate();
  const { environments } = useEnvironments();
  const primaryEnvironmentId = usePrimaryEnvironmentId();
  const connectedEnvironmentIds = useConnectedEnvironmentIds();
  const localEnvironmentId = useAtomValue(localEnvironmentIdAtom);
  const projects = useProjects();
  const { scratchWorkspaceRootFor } = useScratchProject();
  const openProjectDraft = useNewThreadHandler();
  const createProject = useAtomCommand(projectEnvironment.create, { reportFailure: false });
  const updateProject = useAtomCommand(projectEnvironment.update, { reportFailure: false });

  const initialEnvId =
    (request.environmentId && connectedEnvironmentIds.includes(request.environmentId)
      ? request.environmentId
      : null) ??
    primaryEnvironmentId ??
    connectedEnvironmentIds[0] ??
    null;

  const [selectedEnvId, setSelectedEnvId] = useState<EnvironmentId | null>(initialEnvId);
  const [submitting, setSubmitting] = useState(false);
  const nativeTriggeredRef = useRef(false);

  const selectedEnv =
    selectedEnvId === null
      ? null
      : (environments.find((env) => env.environmentId === selectedEnvId) ?? null);
  const connectedEnvs = environments.filter((env) =>
    connectedEnvironmentIds.includes(env.environmentId),
  );
  const canUseNativePicker =
    readLocalApi() !== undefined &&
    selectedEnvId !== null &&
    localEnvironmentId !== null &&
    selectedEnvId === localEnvironmentId;

  const initialBrowseSeed = request.initialPath?.trim()
    ? normalizeTrailingBrowsePath(request.initialPath)
    : "~";
  const [browsePath, setBrowsePath] = useState(initialBrowseSeed);
  const [pathInput, setPathInput] = useState(stripTrailingSeparator(request.initialPath ?? "~"));
  const [browseRevision, setBrowseRevision] = useState(0);

  const browseQuery = useEnvironmentQuery(
    !canUseNativePicker && selectedEnvId !== null
      ? filesystemEnvironment.browse({
          environmentId: selectedEnvId,
          input: { partialPath: browsePath },
        })
      : null,
  );

  const resolvedCurrentDir = stripTrailingSeparator(browseQuery.data?.parentPath ?? browsePath);

  // Sync the displayed path input when the server resolves "~" or a navigated folder.
  const lastResolvedParentRef = useRef<string | null>(null);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- reflects server-resolved canonical path into editable path bar
  useEffect(() => {
    const resolved = browseQuery.data?.parentPath;
    if (resolved && resolved !== lastResolvedParentRef.current) {
      lastResolvedParentRef.current = resolved;
      setPathInput(stripTrailingSeparator(resolved));
    }
  }, [browseQuery.data?.parentPath]);

  const applyPickedFolder = async (environmentId: EnvironmentId, rawFolderPath: string) => {
    const folderPath = stripTrailingSeparator(rawFolderPath);
    if (!folderPath || folderPath === "~") {
      toastManager.add(
        stackedThreadToast({
          type: "error",
          title: gt`Please select a valid folder`,
        }),
      );
      return;
    }

    setSubmitting(true);
    try {
      const envProjects = readProjects().filter(
        (project) => project.environmentId === environmentId,
      );
      const existing = findProjectByPath(envProjects, folderPath) ?? null;

      if (existing !== null) {
        if (existing.archivedAt != null) {
          await updateProject({
            environmentId,
            input: { projectId: existing.id, archived: false },
          });
        }
        const targetRef = scopeProjectRef(environmentId, existing.id);
        if (request.draftId && moveDraftToProject(request.draftId, existing)) {
          await navigate({ to: "/draft/$draftId", params: { draftId: request.draftId } });
        } else {
          await openProjectDraft(targetRef);
        }
        toastManager.add(
          stackedThreadToast({
            type: "success",
            title: gt`Selected project folder`,
            description: folderPath,
          }),
        );
        closeLocalFolderPicker();
        return;
      }

      const bindProject =
        request.bindProjectRef && request.bindProjectRef.environmentId === environmentId
          ? (projects.find(
              (project) =>
                project.environmentId === environmentId &&
                project.id === request.bindProjectRef!.projectId &&
                !isScratchProject(project, scratchWorkspaceRootFor(environmentId)),
            ) ?? null)
          : null;

      if (bindProject !== null) {
        const updateResult = await updateProject({
          environmentId,
          input: {
            projectId: bindProject.id,
            workspaceRoot: folderPath,
          },
        });
        if (updateResult._tag === "Failure") {
          const error = squashAtomCommandFailure(updateResult);
          throw error instanceof Error
            ? error
            : new Error(m(msg("Could not update project folder.")));
        }
        toastManager.add(
          stackedThreadToast({
            type: "success",
            title: gt`Updated folder for ${{ name: bindProject.title }}`,
            description: folderPath,
          }),
        );
        closeLocalFolderPicker();
        return;
      }

      const projectId = newProjectId();
      const createResult = await createProject({
        environmentId,
        input: {
          projectId,
          title: inferProjectTitleFromPath(folderPath),
          workspaceRoot: folderPath,
          createWorkspaceRootIfMissing: false,
          defaultModelSelection: null,
        },
      });
      if (createResult._tag === "Failure") {
        const error = squashAtomCommandFailure(createResult);
        throw error instanceof Error ? error : new Error(m(msg("Could not add the folder.")));
      }
      const targetRef = scopeProjectRef(environmentId, projectId);
      const createdProject = await waitForProject(targetRef, 4_000).catch(() => null);
      if (
        request.draftId &&
        createdProject !== null &&
        moveDraftToProject(request.draftId, createdProject)
      ) {
        await navigate({ to: "/draft/$draftId", params: { draftId: request.draftId } });
      } else {
        await openProjectDraft(targetRef);
      }
      toastManager.add(
        stackedThreadToast({
          type: "success",
          title: gt`Added project folder`,
          description: folderPath,
        }),
      );
      closeLocalFolderPicker();
    } catch (error) {
      toastManager.add(
        stackedThreadToast({
          type: "error",
          title: gt`Could not select folder`,
          description:
            error instanceof Error && error.message.trim().length > 0
              ? error.message
              : gt`Please try again.`,
        }),
      );
    } finally {
      setSubmitting(false);
    }
  };

  const applyPickedFolderStable = useStableCallback(applyPickedFolder);

  // In Electron Desktop on the local machine, launch the OS native folder picker directly.
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- triggers OS native folder dialog once on open
  useEffect(() => {
    if (!canUseNativePicker || selectedEnvId === null || nativeTriggeredRef.current) return;
    const api = readLocalApi();
    if (!api) return;
    nativeTriggeredRef.current = true;
    void api.dialogs
      .pickFolder(request.initialPath ? { initialPath: request.initialPath } : undefined)
      .then((picked) => {
        if (!picked) {
          closeLocalFolderPicker();
          return;
        }
        return applyPickedFolderStable(selectedEnvId, picked);
      })
      .catch(() => {
        closeLocalFolderPicker();
      });
  }, [applyPickedFolderStable, canUseNativePicker, request.initialPath, selectedEnvId]);

  if (canUseNativePicker) {
    return null;
  }

  const navigateToDirectory = (dir: string) => {
    const normalized = normalizeTrailingBrowsePath(dir);
    lastResolvedParentRef.current = null;
    setBrowsePath(normalized);
    setPathInput(stripTrailingSeparator(dir));
  };

  const handleGoUp = () => {
    const parent = parentDirectoryOf(resolvedCurrentDir);
    if (parent) {
      navigateToDirectory(parent);
    }
  };

  const handlePathSubmit = (event: React.FormEvent) => {
    event.preventDefault();
    const trimmed = pathInput.trim();
    if (!trimmed) return;
    navigateToDirectory(trimmed);
  };

  const entries = browseQuery.data?.entries ?? [];
  const canConfirm =
    !submitting &&
    selectedEnvId !== null &&
    resolvedCurrentDir.length > 0 &&
    resolvedCurrentDir !== "~";

  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open && !submitting) closeLocalFolderPicker();
      }}
    >
      <DialogPopup className="max-w-xl" data-testid="local-folder-picker-dialog">
        <DialogHeader>
          <DialogTitle>
            <span className="inline-flex items-center gap-2">
              <FolderOpenIcon className="size-4 text-muted-foreground" aria-hidden="true" />
              <span>{gt`Choose local folder`}</span>
            </span>
          </DialogTitle>
        </DialogHeader>
        <DialogPanel>
          <div className="flex flex-col gap-3">
            {connectedEnvs.length > 1 ? (
              <div className="flex flex-wrap items-center gap-1.5">
                {connectedEnvs.map((env) => {
                  const active = env.environmentId === selectedEnvId;
                  return (
                    <button
                      key={env.environmentId}
                      type="button"
                      disabled={submitting}
                      onClick={() => {
                        setSelectedEnvId(env.environmentId);
                        lastResolvedParentRef.current = null;
                        setBrowsePath("~");
                        setPathInput("~");
                      }}
                      className={cn(
                        "inline-flex cursor-pointer items-center gap-1.5 rounded-full border px-2.5 py-1 text-xs font-medium transition-colors",
                        active
                          ? "border-foreground/30 bg-accent text-foreground"
                          : "border-border/60 bg-background text-muted-foreground hover:bg-accent/50 hover:text-foreground",
                      )}
                    >
                      <EnvironmentMachineIcon
                        kind={resolveEnvironmentMachineKind(env.serverConfig)}
                        className="size-3.5 shrink-0"
                      />
                      <span className="max-w-36 truncate">{env.label}</span>
                    </button>
                  );
                })}
              </div>
            ) : null}

            <form className="flex items-center gap-1.5" onSubmit={handlePathSubmit}>
              <Button
                type="button"
                size="icon-sm"
                variant="outline"
                aria-label={gt`Parent folder`}
                disabled={submitting || parentDirectoryOf(resolvedCurrentDir) === null}
                onClick={handleGoUp}
              >
                <ArrowUpIcon className="size-3.5" />
              </Button>
              <Button
                type="button"
                size="icon-sm"
                variant="outline"
                aria-label={gt`Home folder`}
                disabled={submitting}
                onClick={() => navigateToDirectory("~")}
              >
                <HomeIcon className="size-3.5" />
              </Button>
              <Input
                data-testid="local-folder-path-input"
                aria-label={gt`Folder path`}
                value={pathInput}
                disabled={submitting}
                onChange={(event) => setPathInput(event.target.value)}
                placeholder={gt`Enter or browse folder path`}
                className="min-w-0 flex-1"
              />
              <Button
                type="button"
                size="icon-sm"
                variant="outline"
                aria-label={gt`Refresh`}
                disabled={submitting}
                onClick={() => setBrowseRevision((v) => v + 1)}
              >
                <RefreshCwIcon className="size-3.5" />
              </Button>
            </form>

            <div
              key={`${selectedEnvId ?? ""}:${browseRevision}`}
              data-testid="local-folder-entries"
              className="flex h-72 flex-col overflow-y-auto rounded-lg border border-border/70 bg-background/60 p-1"
            >
              {!browseQuery.isSuccess && browseQuery.error === null && entries.length === 0 ? (
                <div className="flex flex-1 items-center justify-center gap-2 text-xs text-muted-foreground">
                  <Loader2Icon className="size-4 animate-spin" />
                  <span>{gt`Loading folders...`}</span>
                </div>
              ) : browseQuery.error ? (
                <div className="flex flex-1 flex-col items-center justify-center gap-2 px-4 text-center text-xs text-destructive">
                  <span>{browseQuery.error}</span>
                  <Button
                    type="button"
                    size="sm"
                    variant="outline"
                    onClick={() => navigateToDirectory("~")}
                  >
                    {gt`Back to home folder`}
                  </Button>
                </div>
              ) : entries.length === 0 ? (
                <div className="flex flex-1 items-center justify-center text-xs text-muted-foreground">
                  {gt`No subfolders in this directory`}
                </div>
              ) : (
                entries.map((entry) => (
                  <button
                    key={entry.fullPath}
                    type="button"
                    disabled={submitting}
                    onClick={() => navigateToDirectory(entry.fullPath)}
                    onDoubleClick={() => {
                      if (selectedEnvId !== null) {
                        void applyPickedFolder(selectedEnvId, entry.fullPath);
                      }
                    }}
                    className="flex w-full cursor-pointer items-center gap-2 rounded-md px-2.5 py-1.5 text-left text-sm text-foreground transition-colors hover:bg-accent focus-visible:bg-accent focus-visible:outline-none"
                  >
                    <FolderIcon
                      className="size-4 shrink-0 text-muted-foreground"
                      aria-hidden="true"
                    />
                    <span className="min-w-0 flex-1 truncate">{entry.name}</span>
                  </button>
                ))
              )}
            </div>

            <div className="flex items-center justify-between gap-2 rounded-md bg-muted/50 px-2.5 py-1.5 text-xs text-muted-foreground">
              <span className="shrink-0">
                {selectedEnv ? `${selectedEnv.label}:` : gt`Current folder:`}
              </span>
              <code
                data-testid="local-folder-selected-path"
                className="min-w-0 flex-1 truncate font-mono text-foreground"
              >
                {resolvedCurrentDir}
              </code>
            </div>
          </div>
        </DialogPanel>
        <DialogFooter variant="bare">
          <Button
            type="button"
            variant="outline"
            disabled={submitting}
            onClick={closeLocalFolderPicker}
          >
            {gt`Cancel`}
          </Button>
          <Button
            type="button"
            data-testid="local-folder-confirm-btn"
            disabled={!canConfirm}
            onClick={() => {
              if (selectedEnvId !== null) {
                void applyPickedFolder(selectedEnvId, resolvedCurrentDir);
              }
            }}
          >
            {submitting ? gt`Selecting...` : gt`Select this folder`}
          </Button>
        </DialogFooter>
      </DialogPopup>
    </Dialog>
  );
}
