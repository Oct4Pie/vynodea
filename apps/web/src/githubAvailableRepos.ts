// SPDX-License-Identifier: Apache-2.0
import { actionButton, badge, code, div, empty, emptyState, item, linkButton, meta, row, span, titleLine } from "./dom.js";
import { filterGithubRepos, normalizeSearchQuery } from "./githubFilters.js";
import type { JsonRecord, LoadingTarget } from "./types.js";

export interface GithubRepoPickerState {
  repos: JsonRecord[];
  options: JsonRecord;
  selection: Set<string>;
  queryText: string;
}

export interface GithubAvailableReposDeps {
  refs: JsonRecord;
  includedReposByName: () => Map<string, JsonRecord>;
  workspaceForRepo: (repo: JsonRecord, targetBranch?: string) => JsonRecord | null;
  navigate: (screen: string, workspaceId?: string, tab?: string) => void;
  withLoading: (target: LoadingTarget, asyncFn: () => Promise<unknown>, actionKey?: string) => Promise<unknown>;
  actionLockKey: (action: string, ...parts: unknown[]) => string;
  includeRepos: (repos: JsonRecord[]) => Promise<unknown>;
  prepareWorkspace: (repoSourceId: string, targetBranch?: string) => Promise<unknown>;
  deleteRepo: (repoSourceId: string) => Promise<unknown>;
  rerender: () => void;
}

export function renderAvailableGithubRepos(state: GithubRepoPickerState, deps: GithubAvailableReposDeps): void {
  const { repos, options, selection, queryText } = state;
  const query = normalizeSearchQuery(queryText);
  const visibleRepos = filterGithubRepos(repos, query);
  if (deps.refs.githubAppRepoState) {
    const tone = options.state === "ok" ? "ok" : options.state === "error" ? "danger" : options.state === "checking" ? "info" : "muted";
    deps.refs.githubAppRepoState.textContent = options.state === "ok" ? (query.length ? `${visibleRepos.length}/${repos.length}` : `${repos.length}`) : options.state === "checking" ? "checking" : options.state === "error" ? "error" : "none";
    deps.refs.githubAppRepoState.className = `badge ${tone}`;
  }
  const included = deps.includedReposByName();
  const includeable = repos.filter((repo) => !included.has(String(repo.fullName).toLowerCase()));
  const visibleIncludeable = visibleRepos.filter((repo) => !included.has(String(repo.fullName).toLowerCase()));
  const selected = includeable.filter((repo) => selection.has(String(repo.fullName).toLowerCase()));
  const visibleIncludedCount = visibleRepos.filter((repo) => included.has(String(repo.fullName).toLowerCase())).length;
  const toolbar = div("repo-picker-toolbar", [
    meta(
      repos.length
        ? `${visibleRepos.length} results · ${visibleIncludedCount} already included · ${selected.length} queued`
        : options.message
    ),
    repos.length
      ? div("actions", [
          actionButton("Select All", () => {
            for (const repo of visibleIncludeable) selection.add(String(repo.fullName).toLowerCase());
            deps.rerender();
          }),
          actionButton("Clear Selection", () => {
            selection.clear();
            deps.rerender();
          }),
          batchIncludeButton(selected, deps)
        ])
      : span("meta", "")
  ]);
  deps.refs.githubAppRepos.replaceChildren(toolbar, ...visibleRepos.map((repo) => availableGithubRepoItem(repo, included, state, deps)));
  if (!repos.length) deps.refs.githubAppRepos.append(emptyState("No repositories found", String(options.message ?? "Connect GitHub or adjust repository access to continue.")));
  else if (!visibleRepos.length) deps.refs.githubAppRepos.append(empty(`No repositories match "${queryText.trim()}".`));
}

function availableGithubRepoItem(repo: JsonRecord, included: Map<string, JsonRecord>, state: GithubRepoPickerState, deps: GithubAvailableReposDeps): HTMLDivElement {
  const key = String(repo.fullName).toLowerCase();
  const includedRepo = included.get(key);
  const workspace = includedRepo ? deps.workspaceForRepo(includedRepo) : null;
  const isIncluded = Boolean(includedRepo);
  const checkbox = isIncluded ? null : document.createElement("input");
  if (checkbox) {
    checkbox.type = "checkbox";
    checkbox.checked = state.selection.has(key);
    checkbox.setAttribute("aria-label", `Select ${repo.fullName}`);
    checkbox.addEventListener("change", () => {
      if (checkbox.checked) state.selection.add(key);
      else state.selection.delete(key);
      deps.rerender();
    });
  }

  return item([
    row([
      div("repo-select-line", [
        ...(checkbox ? [checkbox] : []),
        titleLine(repo.fullName, [
          badge(repo.private ? "private" : "public"),
          badge(repo.source === "vynodea-cloud" ? "vynodea app" : "self-hosted app", repo.source === "vynodea-cloud" ? "ok" : "info"),
          isIncluded ? badge("included", "ok") : badge("not included", "muted")
        ])
      ]),
      div("actions", [
        includedRepo
          ? workspace
          ? actionButton("Open workspace", () => deps.navigate("workspace-detail", String(workspace.id)), "primary")
          : actionButton("Prepare workspace", (event) => void deps.withLoading(event.currentTarget, () => deps.prepareWorkspace(String(includedRepo.id)), deps.actionLockKey("repo-workspace", includedRepo.id)), "primary")
        : actionButton("Include in runtime", (event) => void deps.withLoading(event.currentTarget, () => deps.includeRepos([repo]), deps.actionLockKey("available-repo-include", repo.id)), "primary"),
        isIncluded && includedRepo
          ? actionButton("Remove from runtime", (event) => void deps.withLoading(event.currentTarget, () => deps.deleteRepo(String(includedRepo.id)), deps.actionLockKey("available-repo-remove", includedRepo.id)), "danger")
          : null,
        linkButton("GitHub", repo.htmlUrl ?? `https://github.com/${repo.fullName}`)
      ])
    ]),
    meta(`Default branch: ${repo.defaultBranch}. ${repo.fullName} can be prepared into a workspace for agent tasks.`),
    code(repo.cloneUrl)
  ]);
}

function batchIncludeButton(selected: JsonRecord[], deps: GithubAvailableReposDeps): HTMLButtonElement {
  const selectedKey = selected
    .map((repo) => String(repo.fullName).toLowerCase())
    .sort()
    .join("|");
  const button = actionButton(
    selected.length ? `Include ${selected.length} selected` : "Include selected",
    (event) => void deps.withLoading(event.currentTarget, () => deps.includeRepos(selected), deps.actionLockKey("available-repo-batch", selectedKey)),
    "primary"
  );
  button.disabled = selected.length === 0;
  return button;
}
