import { fetchJson, postJson } from "./api.js";
import { byId, formString } from "./dom.js";
import { errorMessage } from "./format.js";
export function prefillPrDraftForm(workspace) {
    const form = byId("ws-pr-draft-form");
    const targetInput = form.querySelector('input[name="targetBranch"]');
    const branchInput = form.querySelector('input[name="branchName"]');
    if (workspace.source?.targetBranch && targetInput && !targetInput.value) {
        targetInput.value = workspace.source.targetBranch;
    }
    if (branchInput && !branchInput.value) {
        branchInput.value = `workspace/${workspace.name}`;
    }
}
export async function createWorkspacePrDraft(event, deps) {
    event.preventDefault();
    const button = event.submitter;
    const form = event.currentTarget;
    const formData = new FormData(form);
    const workspaceId = deps.currentWorkspaceId;
    if (!workspaceId) {
        deps.toast("No workspace selected.", "error");
        return;
    }
    try {
        await deps.withLoading(button, async () => {
            const draft = await postJson("/admin/pr-drafts", {
                workspaceId,
                title: formString(formData, "title"),
                description: "Created from dashboard",
                branchName: formString(formData, "branchName") || undefined,
                targetBranch: formString(formData, "targetBranch") || undefined
            });
            deps.toast(`PR draft created: ${draft.title}`, "success");
            form.reset();
            await deps.loadSummary();
            deps.renderWorkspaceDetail();
        });
    }
    catch (error) {
        deps.toast(errorMessage(error), "error");
    }
}
export async function publishPrDraft(draftId, deps) {
    try {
        const result = await postJson(`/admin/pr-drafts/${encodeURIComponent(draftId)}/publish`, { githubDraft: false });
        deps.toast(`PR published: #${result.number}`, "success");
        await deps.loadSummary();
    }
    catch (error) {
        deps.toast(errorMessage(error), "error");
    }
}
export async function loadPrDraftDiff(draftId, deps) {
    const draft = await fetchJson(`/admin/pr-drafts/${encodeURIComponent(draftId)}`);
    deps.setOutput(draft.id, draft.diff || "No diff captured for this draft.");
    deps.navigate("settings");
}
//# sourceMappingURL=prDraftActions.js.map