import type { ProjectId } from "@t3tools/contracts";

/**
 * Sentinel project ID used for a blank ungrouped draft in compact groups mode when the
 * target device does not advertise a server-side `scratchWorkspaceRoot` (e.g. older daemons).
 * Because no real project matches this ID, `activeProject` resolves to `null`, showing
 * "Select group" / "选择分组" in `DraftGroupSelector` until the user selects or creates a group.
 */
export const UNASSIGNED_GROUP_PROJECT_ID = "__t3_unassigned_group__" as ProjectId;

export function isUnassignedGroupProjectId(
  projectId: ProjectId | string | null | undefined,
): boolean {
  return projectId === UNASSIGNED_GROUP_PROJECT_ID;
}
