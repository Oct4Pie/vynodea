// SPDX-License-Identifier: Apache-2.0
import { fetchJsonDelete } from "./api.js";
import { actionButton, div, p, strong } from "./dom.js";
import type { JsonRecord, LoadingTarget } from "./types.js";
import type { ConfirmOptions } from "./uiState.js";

export interface WorkspaceDeleteDeps {
  actionLockKey: (action: string, ...parts: unknown[]) => string;
  clearPrDraftDetails: () => void;
  clearSourceStatus: (workspaceId: string | null | undefined) => void;
  confirmAction: (options: ConfirmOptions) => Promise<boolean>;
  loadSummary: () => Promise<void>;
  navigate: (screen: string) => void;
  state: JsonRecord;
  toast: (message: string, type?: string) => void;
  withLoading: (target: LoadingTarget, asyncFn: () => Promise<unknown>, actionKey?: string) => Promise<unknown>;
}

export function renderWorkspaceDangerZone(workspace: JsonRecord, deps: WorkspaceDeleteDeps): HTMLDivElement {
  return div("workspace-danger-zone", [
    div("workspace-danger-copy", [
      strong("Danger Zone"),
      p("", "Delete this workspace, its runtime resources, local repository files, secrets, previews, and process records.")
    ]),
    actionButton("Delete Workspace", (event) => void deleteWorkspace(workspace, event.currentTarget, deps), "danger")
  ]);
}

export async function deleteWorkspace(workspace: JsonRecord, target: LoadingTarget, deps: WorkspaceDeleteDeps): Promise<void> {
  const workspaceId = String(workspace.id ?? "");
  if (!workspaceId) throw new Error("Workspace id is required.");
  const name = String(workspace.name ?? workspaceId);
  if (!(await deps.confirmAction({
    title: `Delete workspace "${name}"?`,
    message: "This permanently removes the workspace repository, runtime resources, secrets, previews, and process records. PR drafts and published GitHub PRs are not deleted.",
    confirmLabel: "Delete workspace",
    tone: "danger"
  }))) {
    return;
  }
  await deps.withLoading(target, async () => {
    await fetchJsonDelete(`/admin/workspaces/${encodeURIComponent(workspaceId)}`);
    deps.toast(`Workspace "${name}" deleted.`, "success");
    deps.clearSourceStatus(workspaceId);
    if (deps.state.routeWorkspaceId === workspaceId) {
      deps.state.routeWorkspaceId = null;
      deps.state.currentTab = "overview";
      deps.clearPrDraftDetails();
      deps.navigate("workspaces");
    }
    await deps.loadSummary();
  }, deps.actionLockKey("workspace-delete", workspaceId));
}
