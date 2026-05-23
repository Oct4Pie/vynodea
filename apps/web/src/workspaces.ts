import { badge, empty, emptyState, eventElement, option } from "./dom.js";
import { statusTone } from "./format.js";
import type { JsonRecord, LoadingTarget } from "./types.js";

export interface WorkspaceTemplateDeps {
  refs: JsonRecord;
}

export function renderTemplates(templates: JsonRecord[], deps: WorkspaceTemplateDeps): void {
  const select = deps.refs.workspaceTemplate as HTMLSelectElement;
  const currentValue = select.value;
  select.replaceChildren(option("", "blank template"));
  for (const template of templates) {
    const name = String(template.name ?? template.title ?? "");
    if (name) select.append(option(name, String(template.title ?? name)));
  }
  select.value = currentValue;
}

export interface WorkspaceRenderDeps extends WorkspaceTemplateDeps {
  workspaceSearch: string;
  navigate: (screen: string, workspaceId?: string, tab?: string) => void;
  withLoading: (target: LoadingTarget, asyncFn: () => Promise<unknown>, actionKey?: string) => Promise<unknown>;
  actionLockKey: (action: string, ...parts: unknown[]) => string;
  postAndRefresh: (url: string, body?: JsonRecord, successMessage?: string) => Promise<unknown>;
  refreshGithubWorkspace: (workspaceId: string) => Promise<unknown>;
  deleteWorkspace: (workspace: JsonRecord, target?: LoadingTarget) => Promise<unknown>;
}

export function renderWorkspaces(workspaces: JsonRecord[], _routeWorkspace: JsonRecord | null | undefined, deps: WorkspaceRenderDeps): void {
  const query = normalizeSearchQuery(deps.workspaceSearch);
  const visible = query.length ? workspaces.filter((workspace) => workspaceMatchesSearch(workspace, query)) : workspaces;
  const sorted = [...visible].sort((a, b) => {
    return String(a.name).localeCompare(String(b.name), undefined, { sensitivity: "base" });
  });
  deps.refs.workspaceCount.textContent = String(sorted.length);
  deps.refs.workspaces.replaceChildren(...sorted.map((w) => workspaceCard(w, deps)));
  if (!workspaces.length) {
    deps.refs.workspaces.append(emptyState("No workspaces yet", "Create a local workspace from a template or connect a GitHub repository to get started."));
    return;
  }
  if (!sorted.length) deps.refs.workspaces.append(empty(`No workspaces match "${query.join(" ")}".`));
}

function workspaceMatchesSearch(workspace: JsonRecord, query: string[]): boolean {
  const haystack = [
    workspace.name,
    workspace.slug,
    workspace.source?.fullName,
    workspace.source?.repo,
    workspace.source?.owner,
    workspace.repoPath,
    workspace.runtimeProvider,
    workspace.networkPolicy,
    workspace.status
  ]
    .filter(Boolean)
    .join(" ")
    .toLowerCase();
  return query.every((part) => haystack.includes(part));
}

function workspaceCard(workspace: JsonRecord, deps: WorkspaceRenderDeps): HTMLDivElement {
  const source = workspace.source;
  const card = document.createElement("div");
  card.className = "workspace-card";

  const header = document.createElement("div");
  header.className = "workspace-card-header";
  const strongEl = document.createElement("strong");
  strongEl.textContent = workspace.name;
  header.append(strongEl, badge(workspace.status, statusTone(workspace.status)));

  const meta = document.createElement("div");
  meta.className = "workspace-card-meta";
  meta.append(
    source ? badge(source.fullName) : badge("local"),
    badge(workspace.runtimeProvider),
    badge(workspace.networkPolicy)
  );

  const pathDiv = document.createElement("div");
  pathDiv.className = "workspace-card-path";
  pathDiv.textContent = workspace.repoPath;

  const actions = document.createElement("div");
  actions.className = "workspace-card-actions";

  const openBtn = document.createElement("button");
  openBtn.type = "button";
  openBtn.className = "btn-primary";
  openBtn.setAttribute("data-action", "open");
  openBtn.textContent = "Open";
  actions.appendChild(openBtn);

  const stateBtn = document.createElement("button");
  stateBtn.type = "button";
  if (workspace.status === "running") {
    stateBtn.setAttribute("data-action", "stop");
    stateBtn.textContent = "Stop";
  } else {
    stateBtn.setAttribute("data-action", "start");
    stateBtn.textContent = "Start";
  }
  actions.appendChild(stateBtn);

  if (source) {
    const refreshBtn = document.createElement("button");
    refreshBtn.type = "button";
    refreshBtn.setAttribute("data-action", "refresh");
    refreshBtn.textContent = "Refresh";
    actions.appendChild(refreshBtn);
  }

  const deleteBtn = document.createElement("button");
  deleteBtn.type = "button";
  deleteBtn.className = "btn-danger";
  deleteBtn.setAttribute("data-action", "delete");
  deleteBtn.textContent = "Delete";
  actions.appendChild(deleteBtn);

  card.append(header, meta, pathDiv, actions);

  card.addEventListener("click", (e) => {
    if (eventElement(e)?.closest("button")) return;
    deps.navigate("workspace-detail", workspace.id);
  });

  card.querySelector('[data-action="open"]')?.addEventListener("click", () => {
    deps.navigate("workspace-detail", workspace.id);
  });
  wireWorkspaceAction(card, "start", deps, workspace, () => deps.postAndRefresh(`/admin/workspaces/${encodeURIComponent(workspace.id)}/start`, {}, "Workspace started."));
  wireWorkspaceAction(card, "stop", deps, workspace, () => deps.postAndRefresh(`/admin/workspaces/${encodeURIComponent(workspace.id)}/stop`, {}, "Workspace stopped."));
  wireWorkspaceAction(card, "refresh", deps, workspace, () => deps.refreshGithubWorkspace(String(workspace.id)));
  const deleteButton = card.querySelector('[data-action="delete"]');
  deleteButton?.addEventListener("click", () => {
    void deps.deleteWorkspace(workspace, deleteButton);
  });

  return card;
}

function wireWorkspaceAction(card: HTMLElement, action: string, deps: WorkspaceRenderDeps, workspace: JsonRecord, run: () => Promise<unknown>): void {
  const button = card.querySelector(`[data-action="${action}"]`);
  button?.addEventListener("click", () => {
    void deps.withLoading(button, run, deps.actionLockKey(`workspace-${action}`, workspace.id));
  });
}

function normalizeSearchQuery(value: unknown): string[] {
  return String(value ?? "")
    .trim()
    .toLowerCase()
    .split(/\s+/)
    .filter(Boolean);
}

export function renderOpenWorkspaceCard(workspace: JsonRecord | null | undefined, deps: WorkspaceRenderDeps): void {
  if (!workspace) {
    deps.refs.openWorkspaceCard.replaceChildren(
      emptyState(
        "No workspace open.",
        "Open a workspace or connect a GitHub repository to get started.",
        { label: "Open Workspaces", href: "#workspaces" }
      )
    );
    return;
  }
  const source = workspace.source;
  const card = document.createElement("div");
  card.className = "open-workspace-mini";

  const header = document.createElement("div");
  header.className = "mini-header";
  const strongEl = document.createElement("strong");
  strongEl.textContent = workspace.name;
  header.append(strongEl, badge(workspace.status, statusTone(workspace.status)));

  const meta = document.createElement("div");
  meta.className = "mini-meta";
  meta.append(
    source ? badge(source.fullName) : badge("local"),
    badge(workspace.runtimeProvider),
    badge(workspace.networkPolicy)
  );

  const pathDiv = document.createElement("div");
  pathDiv.className = "mini-path";
  pathDiv.textContent = workspace.repoPath;

  const actions = document.createElement("div");
  actions.className = "mini-actions";

  const stateBtn = document.createElement("button");
  stateBtn.type = "button";
  if (workspace.status === "running") {
    stateBtn.setAttribute("data-action", "stop");
    stateBtn.textContent = "Stop";
  } else {
    stateBtn.setAttribute("data-action", "start");
    stateBtn.textContent = "Start";
  }
  actions.appendChild(stateBtn);

  const viewBtn = document.createElement("button");
  viewBtn.type = "button";
  viewBtn.className = "btn-ghost";
  viewBtn.setAttribute("data-action", "view");
  viewBtn.textContent = "View Details";
  actions.appendChild(viewBtn);

  card.append(header, meta, pathDiv, actions);
  deps.refs.openWorkspaceCard.replaceChildren(card);

  wireWorkspaceAction(card, "start", deps, workspace, () => deps.postAndRefresh(`/admin/workspaces/${encodeURIComponent(workspace.id)}/start`, {}, "Workspace started."));
  wireWorkspaceAction(card, "stop", deps, workspace, () => deps.postAndRefresh(`/admin/workspaces/${encodeURIComponent(workspace.id)}/stop`, {}, "Workspace stopped."));
  card.querySelector('[data-action="view"]')?.addEventListener("click", () => {
    deps.navigate("workspace-detail", workspace.id);
  });
}
