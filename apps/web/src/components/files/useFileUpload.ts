import { thrownErrorMessage } from "@t3tools/client-runtime/errors";
import { squashAtomCommandFailure } from "@t3tools/client-runtime/state/runtime";
import {
  AuthFilesystemWriteScope,
  PROJECT_UPLOAD_FILE_MAX_BYTES,
  type EnvironmentId,
} from "@t3tools/contracts";
import { useGT } from "gt-react";
import { useState } from "react";

import { m } from "~/i18n/messages";
import { filesystemEnvironment } from "~/state/filesystem";
import { useEnvironmentScope } from "~/state/session";
import { useAtomCommand } from "~/state/use-atom-command";
import { toastManager } from "../ui/toast";

const UPLOAD_CHUNK_BYTES = 4 * 1024 * 1024;

function uint8ArrayToBase64(bytes: Uint8Array): string {
  let binary = "";
  const sliceSize = 0x8000;
  for (let offset = 0; offset < bytes.length; offset += sliceSize) {
    const slice = bytes.subarray(offset, offset + sliceSize);
    binary += String.fromCharCode(...slice);
  }
  return btoa(binary);
}

function joinUploadRelativePath(targetDir: string | null | undefined, fileName: string): string {
  const cleanName = fileName.replace(/^[/\\]+/, "").replace(/\\/g, "/");
  const cleanDir = (targetDir ?? "").replace(/^[/\\]+|[/\\]+$/g, "").replace(/\\/g, "/");
  return cleanDir.length > 0 ? `${cleanDir}/${cleanName}` : cleanName;
}

export function useFileUpload(
  environmentId: EnvironmentId | null,
  options?: { readonly onUploaded?: (paths: ReadonlyArray<string>) => void },
) {
  const gt = useGT();
  const canWriteFiles = useEnvironmentScope(environmentId, AuthFilesystemWriteScope);
  const uploadCommand = useAtomCommand(filesystemEnvironment.uploadFile, {
    reportFailure: false,
  });
  const [isUploading, setIsUploading] = useState(false);

  if (!canWriteFiles || environmentId === null) {
    return { canUpload: false, isUploading: false, uploadFiles: null };
  }

  const uploadFiles = async (
    cwd: string,
    files: FileList | ReadonlyArray<File>,
    targetDirectory?: string | null,
  ): Promise<void> => {
    const list = Array.from(files);
    if (list.length === 0) return;

    setIsUploading(true);
    const uploadedPaths: string[] = [];
    const errors: string[] = [];

    try {
      for (const file of list) {
        const relativePath = joinUploadRelativePath(targetDirectory, file.name);
        if (!relativePath || relativePath.endsWith("/")) {
          errors.push(`${file.name}: ${gt`Invalid file name.`}`);
          continue;
        }
        if (file.size > PROJECT_UPLOAD_FILE_MAX_BYTES) {
          errors.push(`${file.name}: ${gt`Exceeds the 50 MB workspace upload limit.`}`);
          continue;
        }
        try {
          if (file.size === 0) {
            const res = await uploadCommand({
              environmentId,
              input: {
                cwd,
                relativePath,
                contentBase64: "",
                overwrite: true,
                append: false,
              },
            });
            if (res._tag === "Failure") throw squashAtomCommandFailure(res);
            uploadedPaths.push(res.value.relativePath);
            continue;
          }

          let offset = 0;
          let chunkIndex = 0;
          let finalRelativePath = relativePath;
          while (offset < file.size) {
            const chunk = file.slice(offset, offset + UPLOAD_CHUNK_BYTES);
            const buffer = new Uint8Array(await chunk.arrayBuffer());
            const res = await uploadCommand({
              environmentId,
              input: {
                cwd,
                relativePath,
                contentBase64: uint8ArrayToBase64(buffer),
                overwrite: true,
                append: chunkIndex > 0,
              },
            });
            if (res._tag === "Failure") throw squashAtomCommandFailure(res);
            finalRelativePath = res.value.relativePath;
            offset += buffer.byteLength;
            chunkIndex += 1;
          }
          uploadedPaths.push(finalRelativePath);
        } catch (cause) {
          const reason = thrownErrorMessage(cause, m) ?? gt`Upload failed.`;
          errors.push(`${file.name}: ${reason}`);
        }
      }

      if (uploadedPaths.length > 0) {
        options?.onUploaded?.(uploadedPaths);
        toastManager.add({
          type: "success",
          title:
            uploadedPaths.length === 1
              ? gt`Uploaded file`
              : gt`Uploaded ${{ count: uploadedPaths.length }} files`,
          description:
            uploadedPaths.length === 1 ? uploadedPaths[0] : uploadedPaths.slice(0, 3).join(", "),
        });
      }
      if (errors.length > 0) {
        toastManager.add({
          type: "error",
          title: gt`Some files could not be uploaded`,
          description: errors.slice(0, 2).join(" / "),
        });
      }
    } finally {
      setIsUploading(false);
    }
  };

  return { canUpload: true, isUploading, uploadFiles };
}
