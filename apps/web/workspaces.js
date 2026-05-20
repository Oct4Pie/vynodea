import { badge, empty, emptyState, escapeHtml, eventElement, option } from "./dom.js";
import { statusTone } from "./format.js";
export function renderTemplates(templates, deps) {
    const select = deps.refs.workspaceTemplate;
    const currentValue = select.value;
    select.replaceChildren(option("", "blank template"));
    for (const template of templates) {
        const name = String(template.name ?? template.title ?? "");
        if (name)
            select.append(option(name, String(template.title ?? name)));
    }
    select.value = currentValue;
}
export function renderWorkspaces(workspaces, activeWorkspace, deps) {
    const query = normalizeSearchQuery(deps.workspaceSearch);
    const visible = query.length ? workspaces.filter((workspace) => workspaceMatchesSearch(workspace, query)) : workspaces;
    const activeId = activeWorkspace?.id;
    const sorted = [...visible].sort((a, b) => {
        if (a.id === activeId)
            return -1;
        if (b.id === activeId)
            return 1;
        return String(a.name).localeCompare(String(b.name), undefined, { sensitivity: "base" });
    });
    deps.refs.workspaceCount.textContent = String(sorted.length);
    deps.refs.workspaces.replaceChildren(...sorted.map((w) => workspaceCard(w, activeId === w.id, deps)));
    if (!workspaces.length) {
        deps.refs.workspaces.append(emptyState("No workspaces yet", "Create a local workspace from a template or connect a GitHub repository to get started."));
        return;
    }
    if (!sorted.length)
        deps.refs.workspaces.append(empty(`No workspaces match "${query.join(" ")}".`));
}
function workspaceMatchesSearch(workspace, query) {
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
function workspaceCard(workspace, isActive, deps) {
    const source = workspace.source;
    const card = document.createElement("div");
    card.className = `workspace-card${isActive ? " active" : ""}`;
    card.innerHTML = `
    <div class="workspace-card-header">
      <strong>${escapeHtml(workspace.name)}</strong>
      ${badge(workspace.status, statusTone(workspace.status)).outerHTML}
    </div>
    <div class="workspace-card-meta">
      ${source ? badge(source.fullName).outerHTML : badge("local").outerHTML}
      ${badge(workspace.runtimeProvider).outerHTML}
      ${badge(workspace.networkPolicy).outerHTML}
    </div>
    <div class="workspace-card-path">${escapeHtml(workspace.repoPath)}</div>
    <div class="workspace-card-actions">
      <button type="button" class="btn-primary" data-action="switch">Activate</button>
      ${workspace.status === "running"
        ? `<button type="button" data-action="stop">Stop</button>`
        : `<button type="button" data-action="start">Start</button>`}
      ${source ? `<button type="button" data-action="refresh">Refresh</button>` : ""}
    </div>
  `;
    card.addEventListener("click", (e) => {
        if (eventElement(e)?.closest("button"))
            return;
        deps.navigate("workspace-detail", workspace.id);
    });
    wireWorkspaceAction(card, "switch", deps, workspace, () => deps.postAndRefresh(`/admin/workspaces/${encodeURIComponent(workspace.id)}/switch`, {}, "Workspace switched."));
    wireWorkspaceAction(card, "start", deps, workspace, () => deps.postAndRefresh(`/admin/workspaces/${encodeURIComponent(workspace.id)}/start`, {}, "Workspace started."));
    wireWorkspaceAction(card, "stop", deps, workspace, () => deps.postAndRefresh(`/admin/workspaces/${encodeURIComponent(workspace.id)}/stop`, {}, "Workspace stopped."));
    wireWorkspaceAction(card, "refresh", deps, workspace, () => deps.refreshGithubWorkspace(String(workspace.id)));
    return card;
}
function wireWorkspaceAction(card, action, deps, workspace, run) {
    const button = card.querySelector(`[data-action="${action}"]`);
    button?.addEventListener("click", () => {
        void deps.withLoading(button, run, deps.actionLockKey(`workspace-${action}`, workspace.id));
    });
}
function normalizeSearchQuery(value) {
    return String(value ?? "")
        .trim()
        .toLowerCase()
        .split(/\s+/)
        .filter(Boolean);
}
export function renderActiveWorkspaceCard(workspace, deps) {
    if (!workspace) {
        deps.refs.activeWorkspaceCard.innerHTML = `<div class="empty-state"><strong>No workspace selected yet.</strong><p>Create a workspace or connect a GitHub repository to get started.</p><a href="#workspaces" class="button-link">Open Workspaces</a></div>`;
        return;
    }
    const source = workspace.source;
    const card = document.createElement("div");
    card.className = "active-workspace-mini";
    card.innerHTML = `
    <div class="mini-header">
      <strong>${escapeHtml(workspace.name)}</strong>
      ${badge(workspace.status, statusTone(workspace.status)).outerHTML}
    </div>
    <div class="mini-meta">
      ${source ? badge(source.fullName).outerHTML : badge("local").outerHTML}
      ${badge(workspace.runtimeProvider).outerHTML}
      ${badge(workspace.networkPolicy).outerHTML}
    </div>
    <div class="mini-path">${escapeHtml(workspace.repoPath)}</div>
    <div class="mini-actions">
      <button type="button" class="btn-primary" data-action="switch">Activate</button>
      ${workspace.status === "running"
        ? `<button type="button" data-action="stop">Stop</button>`
        : `<button type="button" data-action="start">Start</button>`}
      <button type="button" class="btn-ghost" data-action="view">View Details</button>
    </div>
  `;
    deps.refs.activeWorkspaceCard.replaceChildren(card);
    wireWorkspaceAction(card, "switch", deps, workspace, () => deps.postAndRefresh(`/admin/workspaces/${encodeURIComponent(workspace.id)}/switch`, {}, "Workspace switched."));
    wireWorkspaceAction(card, "start", deps, workspace, () => deps.postAndRefresh(`/admin/workspaces/${encodeURIComponent(workspace.id)}/start`, {}, "Workspace started."));
    wireWorkspaceAction(card, "stop", deps, workspace, () => deps.postAndRefresh(`/admin/workspaces/${encodeURIComponent(workspace.id)}/stop`, {}, "Workspace stopped."));
    card.querySelector('[data-action="view"]')?.addEventListener("click", () => {
        deps.navigate("workspace-detail", workspace.id);
    });
}
//# sourceMappingURL=workspaces.js.map