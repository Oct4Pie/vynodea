import { actionButton, badge, code, div, empty, emptyState, item, meta, row, titleLine } from "./dom.js";
import { filterGithubRepos, normalizeSearchQuery } from "./githubFilters.js";
import { formatDate } from "./format.js";
import type { JsonRecord, LoadingTarget } from "./types.js";

export interface GithubIncludedReposDeps {
  refs: JsonRecord;
  queryText: string;
  navigate: (screen: string, workspaceId?: string, tab?: string) => void;
  withLoading: (target: LoadingTarget, asyncFn: () => Promise<unknown>, actionKey?: string) => Promise<unknown>;
  actionLockKey: (action: string, ...parts: unknown[]) => string;
  workspaceForRepo: (repo: JsonRecord) => JsonRecord | null;
  prepareWorkspace: (repoSourceId: string) => Promise<unknown>;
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
  const workspace = deps.workspaceForRepo(repo);
  return item([
    row([
      titleLine(repo.fullName, [
        badge(repo.status, repo.status === "available" ? "ok" : "danger"),
        badge(repo.visibility ?? "Not available yet"),
        workspace ? badge("workspace ready", "ok") : badge("not prepared", "muted")
      ]),
      div("actions", [
        workspace
          ? actionButton("Open workspace", () => deps.navigate("workspace-detail", String(workspace.id)), "primary")
          : actionButton("Prepare workspace", (event) => void deps.withLoading(event.currentTarget, () => deps.prepareWorkspace(String(repo.id)), deps.actionLockKey("repo-workspace", repo.id)), "primary"),
        actionButton("Remove from runtime", (event) => void deps.withLoading(event.currentTarget, () => deps.deleteRepo(String(repo.id)), deps.actionLockKey("runtime-repo-remove", repo.id)), "danger")
      ])
    ]),
    meta(`Default branch: ${repo.targetBranch || repo.defaultBranch}. Branches are read-only in MCP.`),
    code(repo.cloneUrl),
    repo.lastError ? meta(repo.lastError) : meta(repo.lastFetchedAt ? `last fetched ${formatDate(repo.lastFetchedAt)}` : "not fetched yet")
  ]);
}
