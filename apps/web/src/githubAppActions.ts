// SPDX-License-Identifier: Apache-2.0
import { fetchJson, fetchJsonDelete, postJson } from "./api.js";
import { friendlyErrorMessage } from "./format.js";
import { renderGithubAppConfig } from "./githubAppConfig.js";
import { setupCloudFromDashboard as runGithubCloudSetup } from "./githubCloudSetup.js";
import { renderAvailableGithubRepos as renderGithubAvailableRepoPicker } from "./githubAvailableRepos.js";
import type { GithubAvailableReposDeps } from "./githubAvailableRepos.js";
import type { JsonRecord, LoadingTarget } from "./types.js";

export interface GithubAppActionDeps {
  state: JsonRecord;
  refs: JsonRecord;
  withLoading: (target: LoadingTarget, asyncFn: () => Promise<unknown>, actionKey?: string) => Promise<unknown>;
  actionLockKey: (action: string, ...parts: unknown[]) => string;
  toast: (message: string, type?: string) => void;
  loadSummary: () => Promise<unknown>;
  navigate: (screen: string, workspaceId?: string, tab?: string) => void;
  setStatus: (text: unknown) => void;
  confirmAction: (options: { title: string; message: string; confirmLabel: string; tone?: "danger" | "primary" }) => Promise<boolean>;
  loadGithubAppConfig: () => Promise<unknown>;
  githubAvailableRepoDeps: () => GithubAvailableReposDeps;
}

export function renderGithubApp(deps: GithubAppActionDeps): void {
  renderGithubAppConfig(deps.state.githubAppConfig, {
    refs: deps.refs,
    setupCloud: () => setupCloudFromDashboard(deps)
  });
}

export function setupCloudFromDashboard(deps: GithubAppActionDeps): Promise<unknown> {
  return runGithubCloudSetup({
    getConfig: () => deps.state.githubAppConfig,
    loadGithubAppConfig: deps.loadGithubAppConfig,
    loadSummary: deps.loadSummary,
    toast: deps.toast,
    setStatus: deps.setStatus
  });
}

export function githubRepoProvider(deps: GithubAppActionDeps): "default" | "custom" | null {
  const cfg = deps.state.githubAppConfig;
  if (cfg?.cloud?.configured) return "default";
  if (cfg?.configured) return "custom";
  return null;
}

export async function discoverGithubRepos(deps: GithubAppActionDeps): Promise<void> {
  const provider = githubRepoProvider(deps);
  if (!provider) {
    renderAvailableGithubRepos([], {
      state: "idle",
      message: "Connect GitHub and repositories will appear here."
    }, deps);
    return;
  }
  try {
    renderAvailableGithubRepos([], { state: "checking", message: "Checking GitHub repositories..." }, deps);
    const repos = await fetchJson<JsonRecord[]>(provider === "custom" ? "/admin/github/app-repos?provider=custom" : "/admin/github/app-repos");
    renderAvailableGithubRepos(repos, {
      state: repos.length ? "ok" : "empty",
      message: provider === "custom"
        ? "No repositories found for the custom GitHub App installation."
        : "No repositories yet. Open the GitHub App, choose repositories, then return here."
    }, deps);
  } catch (error) {
    deps.setStatus(friendlyErrorMessage(error, "GitHub repositories"));
    renderAvailableGithubRepos([], { state: "error", message: friendlyErrorMessage(error, "GitHub repositories") }, deps);
  }
}

export function renderAvailableGithubRepos(repos: JsonRecord[], options: JsonRecord, deps: GithubAppActionDeps): void {
  deps.state.githubAppRepos = repos;
  deps.state.githubAppRepoOptions = options;
  renderGithubAvailableRepoPicker(
    { repos, options, selection: deps.state.githubRepoSelection as Set<string>, queryText: String(deps.state.githubAppRepoQuery ?? "") },
    deps.githubAvailableRepoDeps()
  );
}

export function includedGithubReposByName(deps: GithubAppActionDeps): Map<string, JsonRecord> {
  return new Map<string, JsonRecord>((deps.state.summary?.githubRepos ?? []).map((repo: JsonRecord) => [String(repo.fullName).toLowerCase(), repo]));
}

export function githubWorkspaceForRepo(repo: JsonRecord, deps: GithubAppActionDeps, targetBranch?: string): JsonRecord | null {
  const workspaces = deps.state.summary?.workspaces ?? [];
  const matches = workspaces.filter((workspace: JsonRecord) => (
    workspace.source?.repoSourceId === repo.id
    && (!targetBranch || workspace.source?.targetBranch === targetBranch)
  ));
  if (!matches.length) return null;
  const routeWorkspaceId = deps.state.routeWorkspaceId;
  return matches.find((workspace: JsonRecord) => workspace.id === routeWorkspaceId) ?? matches[0];
}

export async function includeGithubRepos(repos: JsonRecord[], deps: GithubAppActionDeps): Promise<void> {
  const uniqueRepos = repos.filter((repo, index, all) => all.findIndex((item) => item.fullName.toLowerCase() === repo.fullName.toLowerCase()) === index);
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
      (deps.state.githubRepoSelection as Set<string>).delete(repo.fullName.toLowerCase());
    }
    deps.toast(`Included ${uniqueRepos.length} repositor${uniqueRepos.length === 1 ? "y" : "ies"} in this runtime.`, "success");
    await deps.loadSummary();
    await discoverGithubRepos(deps);
  } catch (error) {
    deps.toast(friendlyErrorMessage(error, "adding repository"), "error");
  }
}

export async function saveGithubAppConfig(deps: GithubAppActionDeps): Promise<void> {
  try {
    await deps.withLoading(deps.refs.saveGithubApp, async () => {
      await postJson("/admin/github/app-config", {
        appId: deps.refs.githubAppId.value || undefined,
        slug: deps.refs.githubAppSlug.value || undefined,
        privateKey: deps.refs.githubAppPrivateKey.value || undefined,
        installationToken: deps.refs.githubInstallationToken.value || undefined
      });
      deps.toast("GitHub App config saved.", "success");
      deps.state.githubAppConfig = await fetchJson("/admin/github/app-config");
      renderGithubApp(deps);
      await discoverGithubRepos(deps);
      await deps.loadSummary();
    }, deps.actionLockKey("github-app-save"));
  } catch (error) {
    deps.toast(friendlyErrorMessage(error, "GitHub App config"), "error");
  }
}

export async function testGithubAppConfig(deps: GithubAppActionDeps): Promise<void> {
  try {
    await deps.withLoading(deps.refs.testGithubApp, async () => {
      deps.setStatus("Testing GitHub App connection...");
      const result = await postJson<JsonRecord>("/admin/github/app-config/test", {});
      if (result.ok) {
        deps.toast(`Connection OK: ${result.appName ?? "GitHub App"}`, "success");
      } else {
        deps.toast(`Connection failed: ${result.error}`, "error");
      }
      if (result.ok) await discoverGithubRepos(deps);
      deps.setStatus(result.ok ? `GitHub App connected: ${result.appName ?? ""}` : `GitHub App test failed: ${result.error ?? ""}`);
    }, deps.actionLockKey("github-app-test"));
  } catch (error) {
    deps.setStatus(friendlyErrorMessage(error, "GitHub App connection"));
    deps.toast(friendlyErrorMessage(error, "GitHub App connection"), "error");
  }
}

export async function deleteGithubRepo(repoSourceId: string, deps: GithubAppActionDeps): Promise<void> {
  await removeGithubRepoFromRuntime(repoSourceId, { confirmRemoval: true }, deps);
}

export async function prepareGithubWorkspace(repoSourceId: string, targetBranch: string | undefined, deps: GithubAppActionDeps): Promise<void> {
  const workspace = await postJson<JsonRecord>(`/admin/github/repos/${encodeURIComponent(repoSourceId)}/workspace`, {
    authToken: deps.refs.githubAuthToken.value || undefined,
    targetBranch: targetBranch || undefined
  });
  deps.refs.githubAuthToken.value = "";
  deps.toast(`Workspace ready${targetBranch ? ` for ${targetBranch}` : ""}.`, "success");
  await deps.loadSummary();
  if (workspace?.id) deps.navigate("workspace-detail", workspace.id);
}

export async function removeGithubRepoFromRuntime(repoSourceId: string, options: { confirmRemoval?: boolean }, deps: GithubAppActionDeps): Promise<void> {
  const confirmRemoval = options.confirmRemoval !== false;
  if (confirmRemoval && !(await deps.confirmAction({ title: "Remove repository?", message: "This removes it from the repositories agents can choose from. Existing workspaces stay on disk.", confirmLabel: "Remove repository", tone: "danger" }))) return;
  try {
    await fetchJsonDelete(`/admin/github/repos/${encodeURIComponent(repoSourceId)}`);
    deps.toast("Repository removed from this runtime.", "success");
    await deps.loadSummary();
    await discoverGithubRepos(deps);
  } catch (error) {
    deps.toast(friendlyErrorMessage(error, "removing repository"), "error");
    throw error;
  }
}
