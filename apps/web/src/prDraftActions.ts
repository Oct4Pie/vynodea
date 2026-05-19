import { fetchJson, postJson } from "./api.js";
import { byId, formString } from "./dom.js";
import { errorMessage } from "./format.js";
import type { JsonRecord, LoadingTarget } from "./types.js";

export interface PrDraftActionDeps {
  currentWorkspaceId: string | null | undefined;
  withLoading: (target: LoadingTarget, asyncFn: () => Promise<unknown>, actionKey?: string) => Promise<unknown>;
  toast: (message: string, type?: string) => void;
  loadSummary: () => Promise<unknown>;
  renderWorkspaceDetail: () => void;
  setOutput: (subtitle: unknown, content: unknown) => void;
  navigate: (screen: string) => void;
}

export function prefillPrDraftForm(workspace: JsonRecord): void {
  const form = byId<HTMLFormElement>("ws-pr-draft-form");
  const targetInput = form.querySelector<HTMLInputElement>('input[name="targetBranch"]');
  const branchInput = form.querySelector<HTMLInputElement>('input[name="branchName"]');
  if (workspace.source?.targetBranch && targetInput && !targetInput.value) {
    targetInput.value = workspace.source.targetBranch;
  }
  if (branchInput && !branchInput.value) {
    branchInput.value = `workspace/${workspace.name}`;
  }
}

export async function createWorkspacePrDraft(event: SubmitEvent, deps: PrDraftActionDeps): Promise<void> {
  event.preventDefault();
  const button = event.submitter;
  const form = event.currentTarget as HTMLFormElement;
  const formData = new FormData(form);
  const workspaceId = deps.currentWorkspaceId;
  if (!workspaceId) {
    deps.toast("No workspace selected.", "error");
    return;
  }
  try {
    await deps.withLoading(button, async () => {
      const draft = await postJson<JsonRecord>("/admin/pr-drafts", {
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
  } catch (error) {
    deps.toast(errorMessage(error), "error");
  }
}

export async function publishPrDraft(draftId: string, deps: PrDraftActionDeps): Promise<void> {
  try {
    const result = await postJson<JsonRecord>(`/admin/pr-drafts/${encodeURIComponent(draftId)}/publish`, { githubDraft: false });
    deps.toast(`PR published: #${result.number}`, "success");
    await deps.loadSummary();
  } catch (error) {
    deps.toast(errorMessage(error), "error");
  }
}

export async function loadPrDraftDiff(draftId: string, deps: PrDraftActionDeps): Promise<void> {
  const draft = await fetchJson<JsonRecord>(`/admin/pr-drafts/${encodeURIComponent(draftId)}`);
  deps.setOutput(draft.id, draft.diff || "No diff captured for this draft.");
  deps.navigate("settings");
}
