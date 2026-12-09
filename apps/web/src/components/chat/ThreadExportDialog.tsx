import { useAtomValue } from "@effect/atom-react";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import type { OrchestrationV2ThreadProjection, ScopedThreadRef } from "@t3tools/contracts";
import {
  computeThreadExportStats,
  formatThreadExportJson,
  formatThreadExportMarkdown,
  sanitizeExportFilename,
  type ThreadExportFormat,
} from "@t3tools/shared/threadExport";
import { msg, T, useGT } from "gt-react";
import { CheckIcon, CopyIcon, DownloadIcon, Loader2Icon } from "lucide-react";
import { useEffect, useState } from "react";

import { useCopyToClipboard } from "~/hooks/useCopyToClipboard";
import { appAtomRegistry } from "~/rpc/atomRegistry";
import { useProjects, useThreadShell } from "~/state/entities";
import { useEnvironments } from "~/state/environments";
import { threadEnvironment } from "~/state/threads";
import { useAtomCommand } from "~/state/use-atom-command";
import { Button } from "../ui/button";
import { Checkbox } from "../ui/checkbox";
import {
  Dialog,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogPanel,
  DialogPopup,
  DialogTitle,
} from "../ui/dialog";
import { toastManager } from "../ui/toast";
import { threadExportDialogThreadAtom } from "./threadExportDialogState";

export function ThreadExportDialogHost() {
  const threadRef = useAtomValue(threadExportDialogThreadAtom);
  if (threadRef === null) return null;
  return (
    <ThreadExportDialog
      key={`${threadRef.environmentId}:${threadRef.threadId}`}
      threadRef={threadRef}
      onClose={() => appAtomRegistry.set(threadExportDialogThreadAtom, null)}
    />
  );
}

type LoadState =
  | { readonly status: "loading" }
  | {
      readonly status: "ready";
      readonly projection: OrchestrationV2ThreadProjection;
      readonly pagesLoaded: number;
      readonly truncated: boolean;
    }
  | { readonly status: "error"; readonly message: string };

function triggerTextDownload(filename: string, content: string, mimeType: string): void {
  const blob = new Blob([content], { type: mimeType });
  const url = URL.createObjectURL(blob);
  const anchor = document.createElement("a");
  anchor.href = url;
  anchor.download = filename;
  anchor.style.display = "none";
  document.body.appendChild(anchor);
  anchor.click();
  anchor.remove();
  window.setTimeout(() => URL.revokeObjectURL(url), 10_000);
}

function ThreadExportDialog({
  threadRef,
  onClose,
}: {
  readonly threadRef: ScopedThreadRef;
  readonly onClose: () => void;
}) {
  const gt = useGT();
  const threadShell = useThreadShell(threadRef);
  const projects = useProjects();
  const { environments } = useEnvironments();
  const exportFullProjection = useAtomCommand(threadEnvironment.exportFullProjection, {
    reportFailure: false,
  });

  const [loadState, setLoadState] = useState<LoadState>({ status: "loading" });
  const [format, setFormat] = useState<ThreadExportFormat>("markdown");
  const [includeToolCalls, setIncludeToolCalls] = useState(true);
  const [includeReasoning, setIncludeReasoning] = useState(false);

  const { copyToClipboard, isCopied } = useCopyToClipboard({
    target: {
      target: "exported thread",
      unavailableMessage: msg("Clipboard API is unavailable while copying exported thread."),
      failureMessage: msg("Failed to copy exported thread to the clipboard."),
    },
  });

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- loads full thread history when export dialog opens
  useEffect(() => {
    let active = true;
    void exportFullProjection({
      environmentId: threadRef.environmentId,
      input: { threadId: threadRef.threadId },
    }).then((result) => {
      if (!active) return;
      if (result._tag === "Success") {
        setLoadState({
          status: "ready",
          projection: result.value.projection,
          pagesLoaded: result.value.pagesLoaded,
          truncated: result.value.truncated,
        });
        return;
      }
      if (isAtomCommandInterrupted(result)) return;
      const error = squashAtomCommandFailure(result);
      setLoadState({
        status: "error",
        message: error instanceof Error ? error.message : gt`Failed to load thread history.`,
      });
    });
    return () => {
      active = false;
    };
  }, [exportFullProjection, gt, threadRef.environmentId, threadRef.threadId]);

  const projectId =
    loadState.status === "ready" ? loadState.projection.thread.projectId : threadShell?.projectId;
  const projectTitle = projectId
    ? (projects.find(
        (candidate) =>
          candidate.environmentId === threadRef.environmentId && candidate.id === projectId,
      )?.title ?? null)
    : null;

  const matchedEnv = environments.find(
    (candidate) => candidate.environmentId === threadRef.environmentId,
  );
  const environmentLabel =
    matchedEnv?.serverConfig?.environment.label ?? matchedEnv?.environmentId ?? null;

  const stats =
    loadState.status === "ready" ? computeThreadExportStats(loadState.projection) : null;

  const exportedText =
    loadState.status === "ready"
      ? format === "json"
        ? formatThreadExportJson(loadState.projection, {
            includeReasoning,
            includeToolCalls,
            projectTitle,
            environmentLabel,
          })
        : formatThreadExportMarkdown(loadState.projection, {
            includeReasoning,
            includeToolCalls,
            projectTitle,
            environmentLabel,
          })
      : "";

  const filename = sanitizeExportFilename(
    loadState.status === "ready" ? loadState.projection.thread.title : threadShell?.title,
    format,
    threadRef.threadId,
  );

  const handleDownload = () => {
    if (loadState.status !== "ready") return;
    const mimeType =
      format === "json" ? "application/json;charset=utf-8" : "text/markdown;charset=utf-8";
    triggerTextDownload(filename, exportedText, mimeType);
    toastManager.add({
      type: "success",
      title: gt`Exported thread`,
      description: filename,
    });
  };

  return (
    <Dialog open onOpenChange={(open) => !open && onClose()}>
      <DialogPopup className="max-w-lg">
        <DialogHeader>
          <DialogTitle>
            <T>Export thread</T>
          </DialogTitle>
          <DialogDescription>
            <T>Download or copy the full conversation as Markdown or JSON.</T>
          </DialogDescription>
        </DialogHeader>
        <DialogPanel>
          <div className="flex flex-col gap-4">
            {loadState.status === "loading" ? (
              <div className="flex items-center gap-2 py-4 text-sm text-muted-foreground">
                <Loader2Icon className="size-4 animate-spin" aria-hidden="true" />
                <span>
                  <T>Loading full thread history…</T>
                </span>
              </div>
            ) : loadState.status === "error" ? (
              <p role="alert" className="text-sm text-destructive">
                {loadState.message}
              </p>
            ) : (
              <>
                <div className="flex flex-wrap items-center gap-3 text-xs text-muted-foreground">
                  <span>{gt`${{ count: stats?.messageCount ?? 0 }} messages`}</span>
                  <span>{gt`${{ count: stats?.toolCallCount ?? 0 }} tool calls`}</span>
                  <span>{gt`${{ count: stats?.reasoningCount ?? 0 }} reasoning blocks`}</span>
                  {loadState.truncated ? (
                    <span className="text-warning">
                      <T>(Reached history page cap)</T>
                    </span>
                  ) : null}
                </div>

                <div className="flex gap-2">
                  <Button
                    type="button"
                    size="sm"
                    variant={format === "markdown" ? "default" : "outline"}
                    onClick={() => setFormat("markdown")}
                  >
                    <T>Markdown (.md)</T>
                  </Button>
                  <Button
                    type="button"
                    size="sm"
                    variant={format === "json" ? "default" : "outline"}
                    onClick={() => setFormat("json")}
                  >
                    <T>JSON (.json)</T>
                  </Button>
                </div>

                <div className="flex flex-col gap-2.5 text-sm">
                  <label className="flex cursor-pointer items-center gap-2">
                    <Checkbox
                      checked={includeToolCalls}
                      onCheckedChange={(checked) => setIncludeToolCalls(checked === true)}
                    />
                    <span>
                      <T>Include tool calls and file changes</T>
                    </span>
                  </label>
                  <label className="flex cursor-pointer items-center gap-2">
                    <Checkbox
                      checked={includeReasoning}
                      onCheckedChange={(checked) => setIncludeReasoning(checked === true)}
                    />
                    <span>
                      <T>Include reasoning blocks</T>
                    </span>
                  </label>
                </div>

                <div className="rounded-md border border-border/60 bg-muted/30 px-3 py-2 text-xs text-muted-foreground">
                  <span className="font-mono break-all">{filename}</span>
                </div>
              </>
            )}
          </div>
        </DialogPanel>
        <DialogFooter>
          <Button type="button" size="sm" variant="outline" onClick={onClose}>
            <T>Close</T>
          </Button>
          <Button
            type="button"
            size="sm"
            variant="outline"
            disabled={loadState.status !== "ready"}
            onClick={() => copyToClipboard(exportedText)}
          >
            {isCopied ? <CheckIcon className="size-3.5" /> : <CopyIcon className="size-3.5" />}
            {isCopied ? gt`Copied` : gt`Copy`}
          </Button>
          <Button
            type="button"
            size="sm"
            disabled={loadState.status !== "ready"}
            onClick={handleDownload}
          >
            <DownloadIcon className="size-3.5" />
            <T>Download</T>
          </Button>
        </DialogFooter>
      </DialogPopup>
    </Dialog>
  );
}
