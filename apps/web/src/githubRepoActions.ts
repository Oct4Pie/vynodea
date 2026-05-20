import { fetchJsonDelete, postJson } from "./api.js";
import { errorMessage } from "./format.js";
import type { JsonRecord } from "./types.js";

export interface GithubRepoActionDeps {
  authToken?: string;
  clearAuthToken?: () => void;
  selection: Set<string>;
  loadSummary: () => Promise<unknown>;
  discoverGithubRepos: () => Promise<unknown>;
  postAndRefresh: (url: string, body?: unknown, successMessage?: string) => Promise<unknown>;
  toast: (message: string, type?: string) => void;
  navigate: (screen: string, workspaceId?: string, tab?: string) => void;
  confirm: (...args: any[]) => Promise<boolean>;
}

export async function includeGithubRepos(repos: JsonRecord[], deps: GithubRepoActionDeps): Promise<void> {
  const uniqueRepos = repos.filter((repo, index, all) => all.findIndex((item) => String(item.fullName).toLowerCase() === String(repo.fullName).toLowerCase()) === index);
  if (!uniqueRepos.length) return;
  try {
    for (const repo of uniqueRepos) {
      await postJson("/admin/github/repos", {
        fullName: repo.fullName,
        cloneUrl: repo.cloneUrl,
        defaultBranch: repo.defaultBranch,
        installationId: repo.installationId,
        visibility: repo.private ? "private" : "public"
      });
      deps.selection.delete(String(repo.fullName).toLowerCase());
    }
    deps.toast(`Included ${uniqueRepos.length} repositor${uniqueRepos.length === 1 ? "y" : "ies"} in this runtime.`, "success");
    await deps.loadSummary();
    await deps.discoverGithubRepos();
  } catch (error) {
    deps.toast(errorMessage(error), "error");
  }
}

export async function deleteGithubRepo(repoSourceId: string, deps: GithubRepoActionDeps): Promise<void> {
  await removeGithubRepoFromRuntime(repoSourceId, { confirmRemoval: true }, deps);
}

export async function removeGithubRepoFromRuntime(repoSourceId: string, options: { confirmRemoval?: boolean }, deps: GithubRepoActionDeps): Promise<void> {
  const confirmRemoval = options.confirmRemoval !== false;
  if (confirmRemoval && !(await deps.confirm({ title: "Remove repository?", message: "This removes it from the repository picker. Existing workspaces stay on disk.", confirmLabel: "Remove repository", tone: "danger" }))) return;
  try {
    await fetchJsonDelete(`/admin/github/repos/${encodeURIComponent(repoSourceId)}`);
    deps.toast("Repository removed from this runtime.", "success");
    await deps.loadSummary();
    await deps.discoverGithubRepos();
  } catch (error) {
    deps.toast(errorMessage(error), "error");
    throw error;
  }
}

export async function prepareGithubWorkspace(repoSourceId: string, deps: GithubRepoActionDeps): Promise<void> {
  const workspace = await postJson<JsonRecord>(`/admin/github/repos/${encodeURIComponent(repoSourceId)}/workspace`, { authToken: deps.authToken || undefined });
  deps.clearAuthToken?.();
  deps.toast("Workspace ready.", "success");
  await deps.loadSummary();
  if (workspace?.id) deps.navigate("workspace-detail", String(workspace.id));
}

export async function refreshGithubWorkspace(workspaceId: string, deps: GithubRepoActionDeps): Promise<void> {
  await deps.postAndRefresh(
    `/admin/github/workspaces/${encodeURIComponent(workspaceId)}/refresh`,
    { authToken: deps.authToken || undefined },
    "GitHub workspace refreshed."
  );
  deps.clearAuthToken?.();
}
