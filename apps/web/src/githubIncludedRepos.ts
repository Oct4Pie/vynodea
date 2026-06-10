// SPDX-License-Identifier: Apache-2.0
import { actionButton, badge, code, div, empty, emptyState, item, meta, option, row, span, titleLine } from "./dom.js";
import { filterGithubRepos, normalizeSearchQuery } from "./githubFilters.js";
import { formatDate } from "./format.js";
import type { JsonRecord, LoadingTarget } from "./types.js";

export interface GithubBranchState {
  state?: "idle" | "loading" | "loaded" | "error";
  branches?: Array<{ name: string; commitSha?: string }>;
  error?: string;
}

export interface GithubIncludedReposDeps {
  refs: JsonRecord;
  queryText: string;
  navigate: (screen: string, workspaceId?: string, tab?: string) => void;
  withLoading: (target: LoadingTarget, asyncFn: () => Promise<unknown>, actionKey?: string) => Promise<unknown>;
  actionLockKey: (action: string, ...parts: unknown[]) => string;
  workspaceForRepo: (repo: JsonRecord, targetBranch?: string) => JsonRecord | null;
  selectedBranch: (repo: JsonRecord) => string;
  setSelectedBranch: (repoSourceId: string, branch: string) => void;
  branchState: (repoSourceId: string) => GithubBranchState | undefined;
  loadBranches: (repoSourceId: string, target?: LoadingTarget) => Promise<unknown>;
  prepareWorkspace: (repoSourceId: string, targetBranch?: string) => Promise<unknown>;
  deleteRepo: (repoSourceId: string) => Promise<unknown>;
}

export function renderGithubIncludedRepos(repos: JsonRecord[], githubStatus: JsonRecord | null | undefined, deps: GithubIncludedReposDeps): void {
  const query = normalizeSearchQuery(deps.queryText);
  const visibleRepos = filterGithubRepos(repos, query);
  deps.refs.githubRepoCount.textContent = query.length ? `${visibleRepos.length}/${repos.length}` : String(repos.length);
  deps.refs.githubStatus.textContent = githubStatus?.createsRemotePr
    ? "MCP clients can list these repos, browse branches read-only, open workspaces, and draft PRs."
    : githubStatus?.cloud?.configured
      ? "Choose repositories above to make them visible to this runtime."
      : githubStatus?.appConfigured
        ? "GitHub App is configured. Choose repositories above after installation/token setup."
        : githubStatus?.installUrl
        ? "Custom GitHub App is configured. Choose repositories above after installation."
        : "Connect Vynodea Cloud or configure a self-hosted GitHub App.";
  deps.refs.githubRepos.replaceChildren(
    ...visibleRepos.map((repo) => includedRepoItem(repo, deps))
  );
  if (!repos.length) deps.refs.githubRepos.append(emptyState("No repositories included yet", "Choose repositories above to make them available to agents and workspace setup."));
  else if (!visibleRepos.length) deps.refs.githubRepos.append(empty(`No included repositories match "${deps.queryText.trim()}".`));
}

function includedRepoItem(repo: JsonRecord, deps: GithubIncludedReposDeps): HTMLDivElement {
  const targetBranch = deps.selectedBranch(repo);
  const workspace = deps.workspaceForRepo(repo, targetBranch);
  return item([
    row([
      titleLine(repo.fullName, [
        badge(repo.status, repo.status === "available" ? "ok" : "danger"),
        badge(repo.visibility ?? "Not available yet"),
        badge(targetBranch, "info"),
        workspace ? badge("workspace ready", "ok") : badge("not prepared", "muted")
      ]),
      div("actions", [
        workspace
          ? actionButton("Open workspace", () => deps.navigate("workspace-detail", String(workspace.id)), "primary")
          : actionButton("Prepare workspace", (event) => void deps.withLoading(event.currentTarget, () => deps.prepareWorkspace(String(repo.id), targetBranch), deps.actionLockKey("repo-workspace", repo.id, targetBranch)), "primary"),
        actionButton("Remove from runtime", (event) => void deps.withLoading(event.currentTarget, () => deps.deleteRepo(String(repo.id)), deps.actionLockKey("runtime-repo-remove", repo.id)), "danger")
      ])
    ]),
    branchPicker(repo, deps),
    meta(`Default branch: ${repo.defaultBranch}. Selected branch is used when preparing a workspace.`),
    code(repo.cloneUrl),
    repo.lastError ? meta(repo.lastError) : meta(repo.lastFetchedAt ? `last fetched ${formatDate(repo.lastFetchedAt)}` : "not fetched yet")
  ]);
}

function branchPicker(repo: JsonRecord, deps: GithubIncludedReposDeps): HTMLDivElement {
  const repoSourceId = String(repo.id);
  const selected = deps.selectedBranch(repo);
  const state = deps.branchState(repoSourceId);
  const branchNames = new Set<string>([
    String(repo.targetBranch || repo.defaultBranch || "main"),
    ...(state?.branches ?? []).map((branch) => branch.name).filter(Boolean)
  ]);
  const select = document.createElement("select");
  select.setAttribute("aria-label", `Workspace branch for ${repo.fullName}`);
  for (const branchName of branchNames) {
    select.append(option(branchName, branchName));
  }
  select.value = branchNames.has(selected) ? selected : String(repo.targetBranch || repo.defaultBranch || "main");
  select.addEventListener("change", () => deps.setSelectedBranch(repoSourceId, select.value));
  const loadButton = actionButton(
    state?.state === "loaded" ? "Refresh branches" : state?.state === "loading" ? "Loading branches..." : "Load branches",
    (event) => void deps.loadBranches(repoSourceId, event.currentTarget)
  );
  loadButton.disabled = state?.state === "loading";
  return div("repo-branch-picker", [
    span("meta", "Workspace branch"),
    select,
    loadButton,
    state?.state === "error" ? meta(state.error ?? "Could not load branches.") : null
  ]);
}
