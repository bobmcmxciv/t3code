import type { EnvironmentId, ScopedProjectRef } from "@t3tools/contracts";
import { useGT, useLocale } from "gt-react";
import { useEffect, useRef, useState } from "react";
import { useNavigate } from "@tanstack/react-router";
import { create } from "zustand";

import type { DraftId } from "~/composerDraftStore";
import { useNewThreadHandler } from "~/hooks/useHandleNewThread";
import { useNewProject } from "~/hooks/useNewProject";
import { moveDraftToProject } from "~/lib/moveDraftToProject";
import { waitForProject } from "~/state/entities";
import { useConnectedEnvironmentIds, usePrimaryEnvironmentId } from "~/state/environments";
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

interface CreateGroupDialogRequest {
  readonly environmentId?: EnvironmentId | null;
  readonly draftId?: DraftId | null;
}

const useCreateGroupDialogStore = create<{
  request: CreateGroupDialogRequest | null;
  session: number;
}>(() => ({
  request: null,
  session: 0,
}));

export function openCreateGroupDialog(request: CreateGroupDialogRequest = {}) {
  useCreateGroupDialogStore.setState((state) => ({
    request,
    session: state.session + 1,
  }));
}

function closeCreateGroupDialog() {
  useCreateGroupDialogStore.setState({ request: null });
}

export function CreateGroupDialogHost() {
  const { request, session } = useCreateGroupDialogStore();
  return request ? <CreateGroupDialog key={session} request={request} /> : null;
}

function CreateGroupDialog({ request }: { readonly request: CreateGroupDialogRequest }) {
  const gt = useGT();
  const locale = useLocale();
  const isZhLocale = locale.toLowerCase().startsWith("zh");
  const uiLabel = (zh: string, en: string) => (isZhLocale ? zh : en);
  const navigate = useNavigate();
  const primaryEnvironmentId = usePrimaryEnvironmentId();
  const connectedEnvironmentIds = useConnectedEnvironmentIds();
  const handleNewThread = useNewThreadHandler();
  const [groupName, setGroupName] = useState("");
  const [submitting, setSubmitting] = useState(false);
  const submittingRef = useRef(false);
  const inputRef = useRef<HTMLInputElement>(null);

  const targetEnvironmentId =
    (request.environmentId && connectedEnvironmentIds.includes(request.environmentId)
      ? request.environmentId
      : null) ??
    primaryEnvironmentId ??
    connectedEnvironmentIds[0] ??
    null;

  const openCreatedGroup = async (projectRef: ScopedProjectRef) => {
    const draftId = request.draftId ?? null;
    if (draftId !== null) {
      const project = await waitForProject(projectRef, 3_000).catch(() => null);
      if (project !== null && moveDraftToProject(draftId, project)) {
        await navigate({ to: "/draft/$draftId", params: { draftId } });
        return;
      }
    }
    await handleNewThread(projectRef);
  };

  const createNewProject = useNewProject();

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- focuses the name field once when the modal mounts
  useEffect(() => {
    requestAnimationFrame(() => {
      inputRef.current?.focus();
    });
  }, []);

  const trimmedName = groupName.trim();
  const canSubmit = trimmedName.length > 0 && targetEnvironmentId !== null && !submitting;

  const handleSubmit = async (event?: React.FormEvent) => {
    event?.preventDefault();
    if (!canSubmit || submittingRef.current || targetEnvironmentId === null) return;
    submittingRef.current = true;
    setSubmitting(true);
    try {
      const created = await createNewProject(
        {
          environmentId: targetEnvironmentId,
          name: trimmedName,
          publishTo: null,
        },
        openCreatedGroup,
      );
      if (created) {
        closeCreateGroupDialog();
      }
    } finally {
      submittingRef.current = false;
      setSubmitting(false);
    }
  };

  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open && !submittingRef.current) {
          closeCreateGroupDialog();
        }
      }}
    >
      <DialogPopup className="max-w-md" data-testid="create-group-dialog">
        <form className="contents" onSubmit={(event) => void handleSubmit(event)}>
          <DialogHeader>
            <DialogTitle>{uiLabel("新建分组", gt("New group"))}</DialogTitle>
          </DialogHeader>
          <DialogPanel>
            <Input
              ref={inputRef}
              autoFocus
              data-testid="create-group-name-input"
              aria-label={uiLabel("分组名称", gt("Group name"))}
              placeholder={uiLabel("输入分组名称", gt("Enter group name"))}
              value={groupName}
              disabled={submitting}
              onChange={(event) => setGroupName(event.target.value)}
            />
          </DialogPanel>
          <DialogFooter variant="bare">
            <Button
              type="button"
              variant="outline"
              disabled={submitting}
              onClick={closeCreateGroupDialog}
            >
              {uiLabel("取消", gt("Cancel"))}
            </Button>
            <Button type="submit" data-testid="create-group-save-btn" disabled={!canSubmit}>
              {submitting ? uiLabel("保存中...", gt("Saving...")) : uiLabel("保存", gt("Save"))}
            </Button>
          </DialogFooter>
        </form>
      </DialogPopup>
    </Dialog>
  );
}
