// SPDX-License-Identifier: Apache-2.0
import { postJson } from "./api.js";
import { friendlyErrorMessage } from "./format.js";
import type { JsonRecord, LoadingTarget } from "./types.js";

export interface GithubBranchActionDeps {
  state: JsonRecord;
  refs: JsonRecord;
  withLoading: (target: LoadingTarget, asyncFn: () => Promise<unknown>, actionKey?: string) => Promise<unknown>;
  actionLockKey: (action: string, ...parts: unknown[]) => string;
  toast: (message: string, type?: string) => void;
  renderGithubRepos: () => void;
}

export function selectedGithubRepoBranch(repo: JsonRecord, deps: GithubBranchActionDeps): string {
  const repoSourceId = String(repo.id ?? "");
  return String(deps.state.githubRepoBranchSelections[repoSourceId] || repo.targetBranch || repo.defaultBranch || "main");
}

export function setSelectedGithubRepoBranch(repoSourceId: string, branch: string, deps: GithubBranchActionDeps): void {
  deps.state.githubRepoBranchSelections[repoSourceId] = branch;
  deps.renderGithubRepos();
}

export async function loadGithubRepoBranches(repoSourceId: string, target: LoadingTarget, deps: GithubBranchActionDeps): Promise<void> {
  deps.state.githubRepoBranchStates[repoSourceId] = { state: "loading" };
  deps.renderGithubRepos();
  try {
    const result = await deps.withLoading(target ?? null, () => postJson<JsonRecord>(`/admin/github/repos/${encodeURIComponent(repoSourceId)}/branches`, { authToken: deps.refs.githubAuthToken.value || undefined }), deps.actionLockKey("github-branches", repoSourceId)) as JsonRecord;
    deps.state.githubRepoBranchStates[repoSourceId] = { state: "loaded", branches: Array.isArray(result.branches) ? result.branches : [] };
    deps.toast(`Loaded branches for ${result.fullName ?? "repository"}.`, "success");
  } catch (error) {
    deps.state.githubRepoBranchStates[repoSourceId] = { state: "error", error: friendlyErrorMessage(error, "GitHub branches") };
    deps.toast(friendlyErrorMessage(error, "GitHub branches"), "error");
  }
  deps.renderGithubRepos();
}
