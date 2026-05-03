const state = {
  summary: null
};

document.getElementById("refresh").addEventListener("click", loadSummary);
document.getElementById("load-diff").addEventListener("click", loadDiff);
document.getElementById("github-repo-form").addEventListener("submit", addGithubRepo);

await loadSummary();

async function loadSummary() {
  setStatus("Loading runtime state...");
  const summary = await fetchJson("/admin/summary");
  state.summary = summary;
  renderWorkspaces(summary.workspaces ?? []);
  renderApprovals(summary.approvals ?? []);
  renderGithubRepos(summary.githubRepos ?? []);
  renderPrDrafts(summary.prDrafts ?? []);
  renderAudit(summary.audit ?? []);
  setStatus(
    `${summary.workspaces?.length ?? 0} workspace(s), ${summary.githubRepos?.length ?? 0} GitHub repo source(s), ${summary.pendingApprovals ?? 0} pending approval(s), ${summary.prDrafts?.length ?? 0} PR draft(s)`
  );
}

async function loadDiff() {
  const target = document.getElementById("diff");
  target.textContent = "Loading diff...";
  const response = await fetch("/admin/diff");
  target.textContent = response.ok ? await response.text() : `Failed to load diff: HTTP ${response.status}`;
}

function renderWorkspaces(workspaces) {
  document.getElementById("workspace-count").textContent = String(workspaces.length);
  const container = document.getElementById("workspaces");
  container.replaceChildren(
    ...workspaces.map((workspace) =>
      item([
        strong(workspace.name),
        meta(`${workspace.status} · ${workspace.runtimeProvider} · ${workspace.networkPolicy}${workspace.source ? ` · ${workspace.source.fullName}` : ""}`),
        mono(workspace.id),
        workspace.source ? meta(`${workspace.source.targetBranch} → ${workspace.source.workBranch}`) : meta("template/local workspace"),
        meta(workspace.repoPath)
      ])
    )
  );
  if (!workspaces.length) container.append(empty("No workspaces yet."));
}

function renderApprovals(approvals) {
  const pending = approvals.filter((approval) => approval.status === "pending");
  document.getElementById("approval-count").textContent = String(pending.length);
  const container = document.getElementById("approvals");
  container.replaceChildren(
    ...approvals.map((approval) =>
      item([
        row([strong(approval.action), badge(approval.status)]),
        meta(`${approval.risk} · ${approval.id}`),
        meta(approval.reason ?? JSON.stringify(approval.request ?? {}))
      ])
    )
  );
  if (!approvals.length) container.append(empty("No approval requests."));
}

function renderGithubRepos(repos) {
  document.getElementById("github-repo-count").textContent = String(repos.length);
  const container = document.getElementById("github-repos");
  container.replaceChildren(
    ...repos.map((repo) =>
      item([
        row([strong(repo.fullName), row([badge(repo.status), actionButton("Prepare Workspace", () => prepareGithubWorkspace(repo.id))])]),
        meta(`${repo.targetBranch || repo.defaultBranch} · ${repo.visibility ?? "unknown"} · credentials stay in runtime`),
        mono(repo.cloneUrl),
        repo.lastError ? meta(repo.lastError) : meta(repo.lastFetchedAt ? `last fetched ${repo.lastFetchedAt}` : "not fetched yet")
      ])
    )
  );
  if (!repos.length) container.append(empty("No GitHub repo sources yet."));
}

async function addGithubRepo(event) {
  event.preventDefault();
  const form = event.currentTarget;
  const formData = new FormData(form);
  const body = {
    fullName: String(formData.get("fullName") ?? ""),
    targetBranch: String(formData.get("targetBranch") ?? "") || undefined,
    cloneUrl: String(formData.get("cloneUrl") ?? "") || undefined
  };
  await postJson("/admin/github/repos", body);
  form.reset();
  await loadSummary();
}

async function prepareGithubWorkspace(repoSourceId) {
  setStatus("Preparing GitHub workspace...");
  await postJson(`/admin/github/repos/${encodeURIComponent(repoSourceId)}/workspace`, {});
  await loadSummary();
}

function renderPrDrafts(drafts) {
  document.getElementById("pr-draft-count").textContent = String(drafts.length);
  const container = document.getElementById("pr-drafts");
  container.replaceChildren(
    ...drafts.map((draft) =>
      item([
        row([
          strong(draft.title),
          row([
            badge(draft.status),
            actionButton("View Diff", () => loadPrDraftDiff(draft.id)),
            draft.status === "draft" ? actionButton("Create PR", () => publishPrDraft(draft.id)) : linkButton("Open PR", draft.publishedUrl)
          ])
        ]),
        meta(`${draft.sourceRepo ?? "unlinked repo"} · ${draft.targetBranch} ← ${draft.branchName}`),
        meta(`${draft.id} · workspace ${draft.workspaceId}`),
        draft.description ? meta(draft.description.slice(0, 220)) : meta("No description provided.")
      ])
    )
  );
  if (!drafts.length) container.append(empty("No PR drafts yet."));
}

async function loadPrDraftDiff(draftId) {
  const target = document.getElementById("diff");
  target.textContent = "Loading PR draft diff...";
  const response = await fetch(`/admin/pr-drafts/${encodeURIComponent(draftId)}`);
  if (!response.ok) {
    target.textContent = `Failed to load PR draft diff: HTTP ${response.status}`;
    return;
  }
  const draft = await response.json();
  target.textContent = draft.diff || "No diff captured for this draft.";
}

async function publishPrDraft(draftId) {
  setStatus("Creating GitHub pull request...");
  const draft = await postJson(`/admin/pr-drafts/${encodeURIComponent(draftId)}/publish`, { githubDraft: true });
  setStatus(`Created PR #${draft.number}: ${draft.url}`);
  await loadSummary();
}

function renderAudit(entries) {
  document.getElementById("audit-count").textContent = String(entries.length);
  const container = document.getElementById("audit");
  container.replaceChildren(
    ...entries.map((entry) =>
      item([
        row([strong(entry.tool), badge(entry.result)]),
        meta(`${entry.timestamp} · ${entry.risk} · ${entry.clientId}`),
        entry.error ? meta(entry.error) : mono(entry.argsHash)
      ])
    )
  );
  if (!entries.length) container.append(empty("No audit entries."));
}

async function fetchJson(url) {
  const response = await fetch(url);
  if (!response.ok) throw new Error(`HTTP ${response.status}`);
  return response.json();
}

async function postJson(url, body) {
  const response = await fetch(url, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body)
  });
  if (!response.ok) throw new Error(`HTTP ${response.status}`);
  return response.json();
}

function setStatus(text) {
  document.getElementById("status").textContent = text;
}

function item(children) {
  const node = document.createElement("article");
  node.className = "item";
  node.append(...children);
  return node;
}

function row(children) {
  const node = document.createElement("div");
  node.className = "row";
  node.append(...children);
  return node;
}

function strong(text) {
  const node = document.createElement("strong");
  node.textContent = text ?? "";
  return node;
}

function meta(text) {
  const node = document.createElement("span");
  node.className = "meta";
  node.textContent = text ?? "";
  return node;
}

function mono(text) {
  const node = document.createElement("code");
  node.textContent = text ?? "";
  return node;
}

function badge(text) {
  const node = document.createElement("span");
  node.className = "badge";
  node.textContent = text ?? "";
  return node;
}

function actionButton(text, onClick) {
  const node = document.createElement("button");
  node.type = "button";
  node.textContent = text;
  node.addEventListener("click", onClick);
  return node;
}

function linkButton(text, href) {
  if (!href) {
    const node = document.createElement("span");
    node.className = "meta";
    node.textContent = text;
    return node;
  }
  const node = document.createElement("a");
  node.className = "button-link";
  node.href = href;
  node.target = "_blank";
  node.rel = "noreferrer";
  node.textContent = text;
  return node;
}

function empty(text) {
  const node = document.createElement("p");
  node.className = "empty";
  node.textContent = text;
  return node;
}
