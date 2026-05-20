import { fetchText, postJson } from "./api.js";
import { byId, formString } from "./dom.js";
import { errorMessage } from "./format.js";
export async function commitWorkspace(event, deps) {
    event.preventDefault();
    const button = event.submitter;
    const form = event.currentTarget;
    const formData = new FormData(form);
    const message = formString(formData, "message");
    const pathsRaw = formString(formData, "paths");
    const paths = pathsRaw ? pathsRaw.split(",").map((s) => s.trim()).filter(Boolean) : undefined;
    try {
        await deps.withLoading(button, async () => {
            await postJson(`/admin/workspaces/${encodeURIComponent(String(deps.currentWorkspaceId))}/git-commit`, { message, paths });
            deps.clearSourceStatus?.(deps.currentWorkspaceId);
            deps.toast("Changes committed.", "success");
            form.reset();
            await deps.renderGitTab(deps.currentWorkspaceId);
        }, deps.actionLockKey("workspace-commit", deps.currentWorkspaceId, "single"));
    }
    catch (error) {
        deps.toast(errorMessage(error), "error");
    }
}
export async function commitAllWorkspace(deps) {
    const message = window.prompt("Enter a commit message for all changes:");
    if (!message || !message.trim()) {
        deps.toast("Commit cancelled — message is required.", "warning");
        return;
    }
    try {
        await deps.withLoading(byId("ws-commit-all"), async () => {
            await postJson(`/admin/workspaces/${encodeURIComponent(String(deps.currentWorkspaceId))}/git-commit`, { message: message.trim(), includeUntracked: true });
            deps.clearSourceStatus?.(deps.currentWorkspaceId);
            deps.toast("All changes committed.", "success");
            await deps.renderGitTab(deps.currentWorkspaceId);
        }, deps.actionLockKey("workspace-commit", deps.currentWorkspaceId, "all"));
    }
    catch (error) {
        deps.toast(errorMessage(error), "error");
    }
}
export async function refreshOriginWorkspace(deps) {
    try {
        const select = deps.refs.wsRefreshLocalChanges;
        const localChanges = select?.value || "fail";
        await deps.postAndRefresh(`/admin/github/workspaces/${encodeURIComponent(String(deps.currentWorkspaceId))}/refresh`, { localChanges }, "Refreshed from the connected GitHub source. Raw git remotes stay unavailable in the workspace.");
        deps.clearSourceStatus?.(deps.currentWorkspaceId);
        await deps.renderGitTab(deps.currentWorkspaceId);
    }
    catch (error) {
        deps.toast(errorMessage(error), "error");
    }
}
export async function loadWorkspaceDiff(deps) {
    await deps.withLoading(deps.refs.wsLoadDiff, async () => {
        const text = await fetchText("/admin/diff");
        deps.renderWorkspaceDiff(text || "");
    });
}
//# sourceMappingURL=workspaceGitActions.js.map