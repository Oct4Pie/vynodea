// SPDX-License-Identifier: Apache-2.0
import { fetchText, postJson } from "./api.js";
import { byId, formString } from "./dom.js";
import { friendlyErrorMessage } from "./format.js";
import type { JsonRecord, LoadingTarget } from "./types.js";

export interface WorkspaceGitActionDeps {
  routeWorkspaceId: string | null | undefined;
  refs: JsonRecord;
  withLoading: (target: LoadingTarget, asyncFn: () => Promise<unknown>, actionKey?: string) => Promise<unknown>;
  actionLockKey: (action: string, ...parts: unknown[]) => string;
  postAndRefresh: (url: string, body?: unknown, successMessage?: string) => Promise<unknown>;
  toast: (message: string, type?: string) => void;
  renderGitTab: (workspaceId: string | null | undefined) => Promise<unknown>;
  renderWorkspaceDiff: (text: string) => void;
  clearSourceStatus?: (workspaceId: string | null | undefined) => void;
}

export async function commitWorkspace(event: SubmitEvent, deps: WorkspaceGitActionDeps): Promise<void> {
  event.preventDefault();
  const button = event.submitter;
  const form = event.currentTarget as HTMLFormElement;
  const formData = new FormData(form);
  const message = formString(formData, "message");
  const pathsRaw = formString(formData, "paths");
  const paths = pathsRaw ? pathsRaw.split(",").map((s) => s.trim()).filter(Boolean) : undefined;
  try {
    await deps.withLoading(button, async () => {
      await postJson(`/admin/workspaces/${encodeURIComponent(String(deps.routeWorkspaceId))}/git-commit`, { message, paths });
      deps.clearSourceStatus?.(deps.routeWorkspaceId);
      deps.toast("Changes committed.", "success");
      form.reset();
      await deps.renderGitTab(deps.routeWorkspaceId);
    }, deps.actionLockKey("workspace-commit", deps.routeWorkspaceId, "single"));
  } catch (error) {
    deps.toast(friendlyErrorMessage(error, "committing changes"), "error");
  }
}

export async function commitAllWorkspace(deps: WorkspaceGitActionDeps): Promise<void> {
  const message = window.prompt("Enter a commit message for all changes:");
  if (!message || !message.trim()) {
    deps.toast("Commit cancelled — message is required.", "warning");
    return;
  }
  try {
    await deps.withLoading(
      byId("ws-commit-all"),
      async () => {
        await postJson(`/admin/workspaces/${encodeURIComponent(String(deps.routeWorkspaceId))}/git-commit`, { message: message.trim(), includeUntracked: true });
        deps.clearSourceStatus?.(deps.routeWorkspaceId);
        deps.toast("All changes committed.", "success");
        await deps.renderGitTab(deps.routeWorkspaceId);
      },
      deps.actionLockKey("workspace-commit", deps.routeWorkspaceId, "all")
    );
  } catch (error) {
    deps.toast(friendlyErrorMessage(error, "committing all changes"), "error");
  }
}

export async function refreshOriginWorkspace(deps: WorkspaceGitActionDeps): Promise<void> {
  try {
    const select = deps.refs.wsRefreshLocalChanges as HTMLSelectElement | undefined;
    const localChanges = select?.value || "fail";
    await deps.postAndRefresh(
      `/admin/github/workspaces/${encodeURIComponent(String(deps.routeWorkspaceId))}/refresh`,
      { localChanges },
      "Refreshed from the connected GitHub source. Raw git remotes stay unavailable in the workspace."
    );
    deps.clearSourceStatus?.(deps.routeWorkspaceId);
    await deps.renderGitTab(deps.routeWorkspaceId);
  } catch (error) {
    deps.toast(friendlyErrorMessage(error, "refreshing from origin"), "error");
  }
}

export async function loadWorkspaceDiff(deps: WorkspaceGitActionDeps): Promise<void> {
  await deps.withLoading(deps.refs.wsLoadDiff, async () => {
    if (!deps.routeWorkspaceId) throw new Error("Open a workspace route before loading a diff.");
    const text = await fetchText(`/admin/diff?workspaceId=${encodeURIComponent(String(deps.routeWorkspaceId))}`);
    deps.renderWorkspaceDiff(text || "");
  });
}
