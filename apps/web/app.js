const state = {
  summary: null,
  approvalSecret: localStorage.getItem("vynodea.approvalSecret") ?? "",
  currentScreen: "overview",
  currentWorkspaceId: null,
  currentTab: "overview",
  githubAppConfig: null,
  githubRepoSelection: new Set(),
  workspaceSearch: "",
  githubAppRepos: [],
  githubAppRepoOptions: { state: "idle", message: "" },
  githubAppRepoQuery: "",
  githubIncludedRepoQuery: "",
  pendingActions: new Set()
};

let cloudSetupPoll = null;

const SCREENS = ["overview", "workspaces", "workspace-detail", "github", "audit", "settings"];
const WORKSPACE_TABS = ["overview", "logs", "review", "connections", "git"];

const refs = {
  status: byId("status"),
  refresh: byId("refresh"),
  copyMcp: byId("copy-mcp"),
  globalSidebar: byId("global-sidebar"),
  workspaceSidebar: byId("workspace-sidebar"),
  wsDetailName: byId("ws-detail-name"),
  wsDetailStatus: byId("ws-detail-status"),
  wsDetailMark: byId("ws-detail-mark"),
  overviewStats: byId("overview-stats"),
  overviewActions: byId("overview-actions"),
  setupState: byId("setup-state"),
  setupList: byId("setup-list"),
  clientSetupState: byId("client-setup-state"),
  clientSetupCards: byId("client-setup-cards"),
  activeWorkspaceCard: byId("active-workspace-card"),
  recentAudit: byId("recent-audit"),
  recentAuditCount: byId("recent-audit-count"),
  workspaceCount: byId("workspace-count"),
  workspaces: byId("workspaces"),
  workspaceForm: byId("workspace-form"),
  workspaceTemplate: byId("workspace-template"),
  wsInfo: byId("ws-info"),
  wsStorage: byId("ws-storage"),
  wsStorageState: byId("ws-storage-state"),
  wsProcessCount: byId("ws-process-count"),
  wsProcesses: byId("ws-processes"),
  wsServiceCount: byId("ws-service-count"),
  wsServices: byId("ws-services"),
  wsPreviewCount: byId("ws-preview-count"),
  wsPreviews: byId("ws-previews"),
  wsPreviewForm: byId("ws-preview-form"),
  wsPrCount: byId("ws-pr-count"),
  wsPrDrafts: byId("ws-pr-drafts"),
  wsGithubSource: byId("ws-github-source"),
  wsDiffOutput: byId("ws-diff-output"),
  wsLoadDiff: byId("ws-load-diff"),
  wsGitInfo: byId("ws-git-info"),
  wsGitStatus: byId("ws-git-status"),
  wsCommitForm: byId("ws-commit-form"),
  githubStatus: byId("github-status"),
  githubRepoCount: byId("github-repo-count"),
  githubRepos: byId("github-repos"),
  githubRepoForm: byId("github-repo-form"),
  githubTokenForm: byId("github-token-form"),
  githubAuthToken: byId("github-auth-token"),
  githubAppStatus: byId("github-app-status"),
  githubConfigBadge: byId("github-config-badge"),
  githubCloudCard: byId("github-cloud-card"),
  githubAppForm: byId("github-app-form"),
  githubAppId: byId("github-app-id"),
  githubAppSlug: byId("github-app-slug"),
  githubAppPrivateKey: byId("github-app-private-key"),
  githubInstallationToken: byId("github-installation-token"),
  saveGithubApp: byId("save-github-app"),
  testGithubApp: byId("test-github-app"),
  githubInstallLink: byId("github-install-link"),
  githubAppRepoSearch: byId("github-app-repo-search"),
  githubAppRepoState: byId("github-app-repo-state"),
  githubAppRepos: byId("github-app-repos"),
  githubIncludedRepoSearch: byId("github-included-repo-search"),
  workspaceSearch: byId("workspace-search"),
  auditCount: byId("audit-count"),
  audit: byId("audit"),
  approvalCount: byId("approval-count"),
  approvals: byId("approvals"),
  approvalSecretForm: byId("approval-secret-form"),
  approvalSecret: byId("approval-secret"),
  saveApprovalSecret: byId("save-approval-secret"),
  output: byId("output"),
  outputSubtitle: byId("output-subtitle"),
  settingsLoadDiff: byId("settings-load-diff")
};

function actionLockKey(action, ...parts) {
  return `${action}:${parts
    .map((part) => String(part ?? "").trim())
    .filter(Boolean)
    .join("|")}`;
}

function pluralize(count, singular, plural) {
  return `${count} ${count === 1 ? singular : plural}`;
}

// Global event listeners
refs.refresh.addEventListener("click", () => void loadSummary());
refs.copyMcp.addEventListener("click", () => void copyMcpUrl());
refs.workspaceForm.addEventListener("submit", (event) => void createWorkspace(event));
refs.workspaceSearch?.addEventListener("input", () => {
  state.workspaceSearch = refs.workspaceSearch.value;
  renderWorkspaces(state.summary?.workspaces ?? [], state.summary?.activeWorkspace);
});
refs.githubRepoForm.addEventListener("submit", (event) => void addGithubRepo(event));
refs.githubTokenForm.addEventListener("submit", (event) => event.preventDefault());
refs.githubAppRepoSearch?.addEventListener("input", () => {
  state.githubAppRepoQuery = refs.githubAppRepoSearch.value;
  renderAvailableGithubRepos(state.githubAppRepos, state.githubAppRepoOptions);
});
refs.githubIncludedRepoSearch?.addEventListener("input", () => {
  state.githubIncludedRepoQuery = refs.githubIncludedRepoSearch.value;
  renderGithub(state.summary?.githubRepos ?? [], state.summary?.githubStatus);
});
refs.wsPreviewForm.addEventListener("submit", (event) => void openPreview(event));
refs.approvalSecretForm.addEventListener("submit", (event) => void saveApprovalSecret(event));
refs.approvalSecret.value = state.approvalSecret;
refs.settingsLoadDiff?.addEventListener("click", () => void loadDiff());
refs.wsLoadDiff?.addEventListener("click", () => void loadWorkspaceDiff());

// Git tab actions
refs.wsCommitForm?.addEventListener("submit", (event) => void commitWorkspace(event));
byId("ws-commit-all")?.addEventListener("click", () => void commitAllWorkspace());
byId("ws-refresh-origin")?.addEventListener("click", () => void refreshOriginWorkspace());

// GitHub App config
refs.saveGithubApp?.addEventListener("click", () => void saveGithubAppConfig());
refs.testGithubApp?.addEventListener("click", () => void testGithubAppConfig());

// Workspace PR Draft form
byId("ws-pr-draft-form")?.addEventListener("submit", (event) => void createWorkspacePrDraft(event));

byId("overview-stop-processes")?.addEventListener("click", async () => {
  const running = state.summary?.processes?.filter((p) => p.status === "running") ?? [];
  if (!running.length) {
    toast("No running processes.", "info");
    return;
  }
  for (const p of running) {
    try {
      await postJson(`/admin/processes/${encodeURIComponent(p.id)}/stop`, {});
    } catch {
      // ignore individual failures
    }
  }
  toast(`Stopped ${running.length} process(es).`, "success");
  await loadSummary();
});

// Sidebar navigation
document.querySelectorAll("#global-sidebar .nav-link").forEach((link) => {
  link.addEventListener("click", (e) => {
    const screen = link.dataset.screen;
    if (screen && SCREENS.includes(screen)) {
      e.preventDefault();
      navigate(screen);
    }
  });
});

// Workspace tabs
document.querySelector(".workspace-tabs")?.addEventListener("click", (e) => {
  const tab = e.target.closest(".ws-tab");
  if (!tab) return;
  e.preventDefault();
  if (state.currentWorkspaceId) {
    navigate("workspace-detail", state.currentWorkspaceId, tab.dataset.tab);
  }
});

// Back link in workspace sidebar
document.querySelector(".back-link")?.addEventListener("click", (e) => {
  e.preventDefault();
  navigate("workspaces");
});

// Command box copy
for (const box of document.querySelectorAll(".command-box code")) {
  box.addEventListener("click", async () => {
    const text = box.textContent ?? "";
    await copyText(text);
    toast("Copied to clipboard", "success");
  });
}

// Hash routing
window.addEventListener("hashchange", () => applyRoute());
window.addEventListener("focus", () => {
  if (state.currentScreen === "github") {
    void refreshGithubScreen();
  }
});

function parseHash() {
  const hash = window.location.hash.slice(1) || "overview";
  if (hash.startsWith("workspace/")) {
    const parts = hash.split("/");
    const workspaceId = parts[1];
    let tab = parts[2] && WORKSPACE_TABS.includes(parts[2]) ? parts[2] : "overview";
    if (parts[2] === "diff") tab = "git";
    return { screen: "workspace-detail", workspaceId, tab };
  }
  if (SCREENS.includes(hash)) return { screen: hash, workspaceId: null, tab: null };
  return { screen: "overview", workspaceId: null, tab: null };
}

function navigate(screen, workspaceId, tab) {
  if (screen === "workspace-detail" && workspaceId) {
    let hash = `workspace/${encodeURIComponent(workspaceId)}`;
    if (tab && tab !== "overview") hash += `/${tab}`;
    window.location.hash = hash;
  } else {
    window.location.hash = screen;
  }
}

function applyRoute() {
  const route = parseHash();
  state.currentScreen = route.screen;
  state.currentWorkspaceId = route.workspaceId;
  state.currentTab = route.tab || "overview";

  for (const screen of SCREENS) {
    const el = document.getElementById(`screen-${screen}`);
    if (el) el.classList.toggle("active", screen === route.screen);
  }

  if (route.screen === "workspace-detail") {
    refs.globalSidebar.classList.add("hidden");
    refs.workspaceSidebar.classList.remove("hidden");
    populateWorkspaceSidebar();
    activateWorkspaceTab(state.currentTab);
    renderWorkspaceDetail();
  } else {
    refs.globalSidebar.classList.remove("hidden");
    refs.workspaceSidebar.classList.add("hidden");
    updateGlobalSidebarActive(route.screen);
  }
}

function updateGlobalSidebarActive(screen) {
  document.querySelectorAll("#global-sidebar .nav-link").forEach((link) => {
    link.classList.toggle("active", link.dataset.screen === screen);
  });
}

function activateWorkspaceTab(tab) {
  document.querySelectorAll(".workspace-tabs .ws-tab").forEach((link) => {
    link.classList.toggle("active", link.dataset.tab === tab);
  });
  document.querySelectorAll(".ws-content").forEach((el) => {
    el.classList.toggle("active", el.id === `ws-tab-${tab}`);
  });
}

function populateWorkspaceSidebar() {
  const workspace = findWorkspace(state.currentWorkspaceId);
  if (!workspace) {
    refs.wsDetailName.textContent = "Workspace";
    refs.wsDetailStatus.textContent = "not found";
    refs.wsDetailMark.textContent = "?";
    return;
  }
  refs.wsDetailName.textContent = workspace.name;
  refs.wsDetailStatus.textContent = workspace.status;
  refs.wsDetailMark.textContent = workspace.name.slice(0, 1).toUpperCase();
}

function findWorkspace(id) {
  return state.summary?.workspaces?.find((w) => w.id === id);
}

// Boot
applyRoute();
await loadSummary();
await loadGithubAppConfig();

async function loadSummary() {
  setStatus("Checking runtime state...");
  try {
    const summary = await fetchJson("/admin/summary");
    state.summary = summary;
    renderAll(summary);
    const workspaceCount = summary.workspaces?.length ?? 0;
    const repoCount = summary.githubRepos?.length ?? 0;
    const pending = summary.pendingApprovals ?? 0;
    setStatus(
      `${pluralize(workspaceCount, "workspace", "workspaces")} · ${pluralize(repoCount, "linked GitHub repository", "linked GitHub repositories")} · ${pluralize(
        pending,
        "pending approval",
        "pending approvals"
      )}`
    );
    updateCopyMcpButton();
  } catch (error) {
    setStatus(errorMessage(error));
    toast(errorMessage(error), "error");
  }
}

async function loadGithubAppConfig() {
  try {
    state.githubAppConfig = await fetchJson("/admin/github/app-config");
    renderGithubApp();
    await discoverGithubRepos();
  } catch {
    state.githubAppConfig = null;
    renderAvailableGithubRepos([], { state: "error", message: "GitHub status could not be checked." });
  }
}

async function refreshGithubScreen() {
  await Promise.all([loadSummary(), loadGithubAppConfig()]);
}

function renderAll(summary) {
  renderStats(summary);
  renderOverviewActions(summary);
  renderSetup(summary);
  renderClientSetup(summary);
  renderTemplates(summary.templates ?? []);
  renderWorkspaces(summary.workspaces ?? [], summary.activeWorkspace);
  renderActiveWorkspaceCard(summary.activeWorkspace);
  renderRecentAudit(summary.audit ?? []);
  renderApprovals(summary.approvals ?? []);
  renderGithub(summary.githubRepos ?? [], summary.githubStatus);
  renderAudit(summary.audit ?? []);

  if (state.currentScreen === "workspace-detail") {
    renderWorkspaceDetail();
  }
}

function renderOverviewActions(summary) {
  if (!refs.overviewActions) return;
  const active = summary.activeWorkspace;
  const workspaceButton = actionButton(active ? "Open active workspace" : "Go to workspaces", () => {
    if (active) navigate("workspace-detail", active.id);
    else navigate("workspaces");
  }, "primary");
  const githubReady = (summary.githubRepos?.length ?? 0) > 0 || Boolean(summary.githubStatus?.cloud?.configured || summary.githubStatus?.installUrl);
  const githubButton = actionButton(githubReady ? "Manage included repos" : "Connect GitHub", () => navigate("github"));
  const changesButton = actionButton("Review Changes", () => {
    if (active) navigate("workspace-detail", active.id, "git");
  }, active ? "primary" : "");
  changesButton.disabled = !active;
  refs.overviewActions.replaceChildren(workspaceButton, githubButton, changesButton);
}

function renderStats(summary) {
  const runningProcesses = (summary.processes ?? []).filter((p) => p.status === "running").length;
  const active = summary.activeWorkspace;
  const clientUrl = preferredClientUrl(summary);
  refs.overviewStats.replaceChildren(
    stat("Client URL", clientUrl ?? "not running", remoteMcpUrl(summary) ? "Public URL for hosted clients." : "Local URL for clients on this machine."),
    stat("Active Workspace", active ? active.name : "none", active ? active.status : "Create or select a workspace."),
    stat("Approvals", String(summary.pendingApprovals ?? 0), summary.runtime?.approvalRespondEnabled ? "Approval password ready." : "Set an approval password in System."),
    stat(
      "Processes",
      String(runningProcesses),
      `${pluralize(summary.services?.length ?? 0, "service", "services")}, ${pluralize(summary.previews?.length ?? 0, "preview", "previews")}`
    )
  );
}

function renderSetup(summary) {
  const githubCloud = summary.githubStatus?.cloud;
  const githubDetail = (summary.githubRepos?.length ?? 0) > 0
    ? `${summary.githubRepos.length} ${summary.githubRepos.length === 1 ? "repository is" : "repositories are"} ready for workspaces.`
    : githubCloud?.configured
      ? "Vynodea GitHub App is ready. Repositories appear automatically after GitHub is connected."
      : "Connect Vynodea Cloud or use the self-hosted GitHub App settings.";
  const items = [
    { label: "Dashboard", state: "done", detail: window.location.origin },
    { label: "Runtime", state: summary.runtime?.mcpUrl ? "done" : "todo", detail: summary.runtime?.mcpUrl ?? "Run vynodea start or vynodea start --cloud." },
    { label: "Workspace", state: (summary.workspaces?.length ?? 0) > 0 ? "done" : "todo", detail: summary.activeWorkspace ? `${summary.activeWorkspace.name} is active.` : "Create a workspace or add one from GitHub." },
    { label: "GitHub repo", state: (summary.githubRepos?.length ?? 0) > 0 ? "done" : "todo", detail: githubDetail },
    { label: "PR publishing", state: summary.githubStatus?.createsRemotePr ? "done" : "todo", detail: summary.githubStatus?.createsRemotePr ? "PR publishing can use a connected GitHub App." : "Connect the Vynodea GitHub App or configure a custom self-hosted app." }
  ];
  const done = items.filter((i) => i.state === "done").length;
  refs.setupState.textContent = `${done}/${items.length}`;
  refs.setupState.className = `badge ${done === items.length ? "ok" : "warn"}`;
  refs.setupList.replaceChildren(
    ...items.map((item) =>
      div("check-row", [
        checkIcon(item.state === "done" ? "ok" : "warn"),
        div("check-copy", [strong(item.label), meta(item.detail)])
      ])
    )
  );
}

function renderClientSetup(summary) {
  const localUrl = localMcpUrl(summary);
  const publicUrl = remoteMcpUrl(summary);
  const publicReady = Boolean(publicUrl);
  refs.clientSetupState.textContent = publicReady ? "public ready" : "local only";
  refs.clientSetupState.className = `badge ${publicReady ? "ok" : "warn"}`;

  const cards = [
    {
      name: "Claude / ChatGPT",
      badge: publicReady ? "public" : "cloud needed",
      tone: publicReady ? "ok" : "warn",
      detail: publicReady ? "Use this URL in hosted MCP client settings." : "Start cloud mode to get a public HTTPS client URL.",
      value: publicUrl,
      fallback: "No public URL yet"
    },
    {
      name: "Cursor",
      badge: "local",
      tone: "info",
      detail: "Use this while Vynodea is running on this machine.",
      value: localUrl,
      fallback: "Runtime is not running"
    },
    {
      name: "Gemini CLI",
      badge: "local",
      tone: "info",
      detail: "Use this as the local MCP server URL.",
      value: localUrl,
      fallback: "Runtime is not running"
    },
    {
      name: "Stdio Clients",
      badge: "command",
      tone: "muted",
      detail: "Use this for clients that launch the MCP server process.",
      value: "vynodea mcp --stdio",
      fallback: "vynodea mcp --stdio"
    }
  ];

  refs.clientSetupCards.replaceChildren(...cards.map(clientSetupCard));
}

function clientSetupCard(card) {
  const copyButton = actionButton("Copy", async () => {
    await copyText(card.value);
    toast(`Copied ${card.name} setup value.`, "success");
  }, "primary");
  copyButton.disabled = !card.value;
  const value = code(card.value || card.fallback);
  if (!card.value) value.classList.add("muted-code");
  return div("client-card", [
    row([titleLine(card.name, [badge(card.badge, card.tone)]), copyButton]),
    meta(card.detail),
    value
  ]);
}

function renderTemplates(templates) {
  const currentValue = refs.workspaceTemplate.value;
  refs.workspaceTemplate.replaceChildren(option("", "blank template"));
  for (const template of templates) {
    const name = String(template.name ?? template.title ?? "");
    if (name) refs.workspaceTemplate.append(option(name, String(template.title ?? name)));
  }
  refs.workspaceTemplate.value = currentValue;
}

function renderWorkspaces(workspaces, activeWorkspace) {
  const query = normalizeSearchQuery(state.workspaceSearch);
  const visible = query.length ? workspaces.filter((workspace) => workspaceMatchesSearch(workspace, query)) : workspaces;
  const activeId = activeWorkspace?.id;
  const sorted = [...visible].sort((a, b) => {
    if (a.id === activeId) return -1;
    if (b.id === activeId) return 1;
    return String(a.name).localeCompare(String(b.name), undefined, { sensitivity: "base" });
  });
  refs.workspaceCount.textContent = String(sorted.length);
  refs.workspaces.replaceChildren(...sorted.map((w) => workspaceCard(w, activeId === w.id)));
  if (!workspaces.length) {
    refs.workspaces.append(empty("No workspaces yet. Create one above or add a repo from the GitHub screen."));
    return;
  }
  if (!sorted.length) {
    refs.workspaces.append(empty(`No workspaces match "${query.join(" ")}".`));
  }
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

function workspaceCard(workspace, isActive) {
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
    if (e.target.closest("button")) return;
    navigate("workspace-detail", workspace.id);
  });

  const switchBtn = card.querySelector('[data-action="switch"]');
  switchBtn?.addEventListener("click", () => {
    withLoading(switchBtn, () => postAndRefresh(`/admin/workspaces/${encodeURIComponent(workspace.id)}/switch`, {}, "Workspace switched."), actionLockKey("workspace-switch", workspace.id));
  });
  const startBtn = card.querySelector('[data-action="start"]');
  startBtn?.addEventListener("click", () => {
    withLoading(startBtn, () => postAndRefresh(`/admin/workspaces/${encodeURIComponent(workspace.id)}/start`, {}, "Workspace started."), actionLockKey("workspace-start", workspace.id));
  });
  const stopBtn = card.querySelector('[data-action="stop"]');
  stopBtn?.addEventListener("click", () => {
    withLoading(stopBtn, () => postAndRefresh(`/admin/workspaces/${encodeURIComponent(workspace.id)}/stop`, {}, "Workspace stopped."), actionLockKey("workspace-stop", workspace.id));
  });
  const refreshBtn = card.querySelector('[data-action="refresh"]');
  refreshBtn?.addEventListener("click", () => {
    withLoading(refreshBtn, () => refreshGithubWorkspace(workspace.id), actionLockKey("workspace-refresh", workspace.id));
  });

  return card;
}

function renderActiveWorkspaceCard(workspace) {
  if (!workspace) {
    refs.activeWorkspaceCard.innerHTML = `<p class="empty">No active workspace.</p>`;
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
  refs.activeWorkspaceCard.replaceChildren(card);

  const switchBtn2 = card.querySelector('[data-action="switch"]');
  switchBtn2?.addEventListener("click", () => {
    withLoading(switchBtn2, () => postAndRefresh(`/admin/workspaces/${encodeURIComponent(workspace.id)}/switch`, {}, "Workspace switched."), actionLockKey("workspace-switch", workspace.id));
  });
  const startBtn2 = card.querySelector('[data-action="start"]');
  startBtn2?.addEventListener("click", () => {
    withLoading(startBtn2, () => postAndRefresh(`/admin/workspaces/${encodeURIComponent(workspace.id)}/start`, {}, "Workspace started."), actionLockKey("workspace-start", workspace.id));
  });
  const stopBtn2 = card.querySelector('[data-action="stop"]');
  stopBtn2?.addEventListener("click", () => {
    withLoading(stopBtn2, () => postAndRefresh(`/admin/workspaces/${encodeURIComponent(workspace.id)}/stop`, {}, "Workspace stopped."), actionLockKey("workspace-stop", workspace.id));
  });
  card.querySelector('[data-action="view"]')?.addEventListener("click", () => {
    navigate("workspace-detail", workspace.id);
  });
}

function renderRecentAudit(entries) {
  const recent = entries.slice(0, 6);
  refs.recentAuditCount.textContent = String(recent.length);
  refs.recentAudit.replaceChildren(
    ...recent.map((entry) =>
      item([
        row([titleLine(entry.tool, [badge(entry.result, entry.result === "success" ? "ok" : "danger"), badge(entry.risk, riskTone(entry.risk))]), meta(formatDate(entry.timestamp))]),
        entry.error ? meta(entry.error) : code(entry.argsHash),
        meta(entry.clientId)
      ])
    )
  );
  if (!recent.length) refs.recentAudit.append(empty("No activity yet. Actions performed by clients will appear here."));
}

function renderWorkspaceDetail() {
  const workspace = findWorkspace(state.currentWorkspaceId);
  if (!workspace) {
    refs.wsInfo.innerHTML = `<div class="empty">Workspace not found.</div>`;
    return;
  }

  // Overview tab: info
  const infoRows = [];
  infoRows.push(detail("Name", workspace.name));
  infoRows.push(detail("ID", workspace.id));
  infoRows.push(detail("Status", workspace.status));
  infoRows.push(detail("Provider", workspace.runtimeProvider === "docker" ? "Docker" : workspace.runtimeProvider));
  infoRows.push(detail("Network", workspace.networkPolicy === "dev" ? "Development" : workspace.networkPolicy === "deps" ? "Dependencies only" : workspace.networkPolicy === "open" ? "Open" : workspace.networkPolicy === "offline" ? "Offline" : workspace.networkPolicy));
  if (workspace.source) {
    infoRows.push(detail("Repo", workspace.source.fullName));
    infoRows.push(detail("Branch", `${workspace.source.targetBranch} -> ${workspace.source.workBranch}`));
  }
  refs.wsInfo.replaceChildren(...infoRows);

  // Overview tab: storage
  const storage = state.summary?.storage;
  const runtime = state.summary?.runtime;
  refs.wsStorageState.textContent = storage ? `${formatBytes(storage.remainingBytes)} free` : "no workspace";
  refs.wsStorageState.className = `badge ${storage ? "ok" : "muted"}`;
  const storageRows = [];
  if (storage) {
    storageRows.push(detail("Repo", formatBytes(storage.repoBytes)));
    storageRows.push(detail("Snapshots", `${formatBytes(storage.snapshotBytes)} / ${storage.snapshotCount}`));
    storageRows.push(detail("Quota", formatBytes(storage.quotaBytes)));
    storageRows.push(detail("Remaining", formatBytes(storage.remainingBytes)));
  }
  if (runtime) {
    storageRows.push(detail("Runtime log", runtime.runtimeLogPath));
    storageRows.push(detail("Audit log", runtime.auditLogPath));
    storageRows.push(detail("Workspace root", runtime.workspaceRoot));
  }
  refs.wsStorage.replaceChildren(...storageRows);

  // Processes, Services, Previews (global from summary)
  renderWsProcesses(state.summary?.processes ?? []);
  renderWsServices(state.summary?.services ?? []);
  renderWsPreviews(state.summary?.previews ?? []);

  // Review tab: PR drafts filtered by workspace
  const drafts = (state.summary?.prDrafts ?? []).filter((d) => d.workspaceId === workspace.id);
  renderWsPrDrafts(drafts);
  prefillPrDraftForm(workspace);

  // Connections tab: GitHub source
  renderWsGithubSource(workspace);

  // Git tab
  renderGitTab(workspace.id);
}

async function renderGitTab(workspaceId) {
  if (state.currentTab !== "git") return;
  try {
    const [status, branch] = await Promise.all([
      fetchJson(`/admin/workspaces/${encodeURIComponent(workspaceId)}/git-status`),
      fetchJson(`/admin/workspaces/${encodeURIComponent(workspaceId)}/git-branch`)
    ]);
    const parsed = parseGitStatus(status.status || "");
    if (parsed.clean) {
      refs.wsGitStatus.replaceChildren(p("empty", "Working tree clean — nothing to commit."));
    } else {
      const container = document.createElement("div");
      container.style.display = "flex";
      container.style.flexDirection = "column";
      container.style.gap = "12px";
      for (const section of parsed.sections) {
        const sec = document.createElement("div");
        const title = document.createElement("div");
        title.style.fontSize = "0.75rem";
        title.style.fontWeight = "600";
        title.style.textTransform = "uppercase";
        title.style.letterSpacing = "0.05em";
        title.style.color = "var(--text-tertiary)";
        title.textContent = section.title;
        sec.appendChild(title);
        const list = document.createElement("div");
        list.style.display = "flex";
        list.style.flexDirection = "column";
        list.style.gap = "4px";
        list.style.marginTop = "4px";
        for (const item of section.items) {
          const row = document.createElement("div");
          row.style.display = "flex";
          row.style.alignItems = "center";
          row.style.gap = "8px";
          const b = badge(item.status, statusBadgeClass(item.status));
          const span = document.createElement("span");
          span.textContent = item.label;
          span.style.fontFamily = "var(--font-mono)";
          span.style.fontSize = "0.78rem";
          row.appendChild(b);
          row.appendChild(span);
          list.appendChild(row);
        }
        sec.appendChild(list);
        container.appendChild(sec);
      }
      refs.wsGitStatus.replaceChildren(container);
    }
    const rows = [
      detail("Current Branch", branch.current ?? "(detached)"),
      detail("Detached", branch.detached ? "yes" : "no"),
      detail("Total Branches", String(branch.branches?.length ?? 0))
    ];
    refs.wsGitInfo.replaceChildren(...rows);
  } catch (error) {
    refs.wsGitStatus.replaceChildren(p("empty", `Error loading git status: ${errorMessage(error)}`));
    refs.wsGitInfo.replaceChildren(detail("Error", errorMessage(error)));
  }
}

function prefillPrDraftForm(workspace) {
  const form = byId("ws-pr-draft-form");
  if (!form) return;
  const targetInput = form.querySelector('input[name="targetBranch"]');
  const branchInput = form.querySelector('input[name="branchName"]');
  if (workspace.source?.targetBranch && targetInput && !targetInput.value) {
    targetInput.value = workspace.source.targetBranch;
  }
  if (branchInput && !branchInput.value) {
    branchInput.value = `workspace/${workspace.name}`;
  }
}

async function commitWorkspace(event) {
  event.preventDefault();
  const button = event.submitter;
  const form = event.currentTarget;
  const formData = new FormData(form);
  const message = formString(formData, "message");
  const pathsRaw = formString(formData, "paths");
  const paths = pathsRaw ? pathsRaw.split(",").map((s) => s.trim()).filter(Boolean) : undefined;
  try {
    await withLoading(button, async () => {
      await postJson(`/admin/workspaces/${encodeURIComponent(state.currentWorkspaceId)}/git-commit`, { message, paths });
      toast("Changes committed.", "success");
      form.reset();
      await renderGitTab(state.currentWorkspaceId);
    }, actionLockKey("workspace-commit", state.currentWorkspaceId, "single"));
  } catch (error) {
    toast(errorMessage(error), "error");
  }
}

async function commitAllWorkspace() {
  const message = window.prompt("Enter a commit message for all changes:");
  if (!message || !message.trim()) {
    toast("Commit cancelled — message is required.", "warning");
    return;
  }
  try {
    await withLoading(
      byId("ws-commit-all"),
      async () => {
        await postJson(`/admin/workspaces/${encodeURIComponent(state.currentWorkspaceId)}/git-commit`, { message: message.trim() });
        toast("All changes committed.", "success");
        await renderGitTab(state.currentWorkspaceId);
      },
      actionLockKey("workspace-commit", state.currentWorkspaceId, "all")
    );
  } catch (error) {
    toast(errorMessage(error), "error");
  }
}

async function refreshOriginWorkspace() {
  try {
    await postAndRefresh(`/admin/github/workspaces/${encodeURIComponent(state.currentWorkspaceId)}/refresh`, {}, "Fetched latest changes from origin and rebased the work branch.");
    await renderGitTab(state.currentWorkspaceId);
  } catch (error) {
    toast(errorMessage(error), "error");
  }
}

function renderWsProcesses(processes) {
  refs.wsProcessCount.textContent = String(processes.length);
  refs.wsProcesses.replaceChildren(
    ...processes.map((p) =>
      item([
        row([
          titleLine(p.cmd, [badge(p.status, p.status === "running" ? "ok" : "muted"), badge(p.risk, riskTone(p.risk))]),
          div("actions", [
            actionButton("Logs", () => loadProcessLogs(p.id)),
            p.status === "running"
              ? actionButton("Stop", (e) => withLoading(e.currentTarget, () => stopProcess(p.id), actionLockKey("process-stop", p.id)), "danger")
              : null
          ])
        ]),
        meta(`${p.id} / ${p.cwd} / ${formatDate(p.startedAt)}`),
        code(p.logPath)
      ])
    )
  );
  if (!processes.length) refs.wsProcesses.append(empty("No processes running. Start the workspace to see activity."));
}

function renderWsServices(services) {
  refs.wsServiceCount.textContent = String(services.length);
  refs.wsServices.replaceChildren(
    ...services.map((s) =>
      item([
        row([
          titleLine(s.name, [badge(s.status, statusTone(s.status)), badge(s.role)]),
          div("actions", [
            actionButton("Start", (e) => withLoading(e.currentTarget, () => serviceAction(s.name, "start"), actionLockKey("service-start", state.currentWorkspaceId, s.name))),
            actionButton("Restart", (e) => withLoading(e.currentTarget, () => serviceAction(s.name, "restart"), actionLockKey("service-restart", state.currentWorkspaceId, s.name))),
            actionButton("Logs", () => loadServiceLogs(s.name)),
            actionButton("Stop", (e) => withLoading(e.currentTarget, () => serviceAction(s.name, "stop"), actionLockKey("service-stop", state.currentWorkspaceId, s.name)), "danger")
          ])
        ]),
        meta(s.image),
        meta(s.ports?.length ? s.ports.map((port) => `${port.containerPort}${port.hostPort ? ` -> ${port.host}:${port.hostPort}` : ""}`).join(", ") : "no published ports")
      ])
    )
  );
  if (!services.length) refs.wsServices.append(empty("No services running. Start the workspace first."));
}

function renderWsPreviews(previews) {
  refs.wsPreviewCount.textContent = String(previews.length);
  refs.wsPreviews.replaceChildren(
    ...previews.map((p) =>
      item([
        row([
          titleLine(`Port ${p.port}`, [badge(p.status, p.status === "open" ? "ok" : "muted")]),
          div("actions", [
            linkButton("Open", p.url),
            p.status === "open"
              ? actionButton("Close", (e) => withLoading(e.currentTarget, () => closePreview(p.id), actionLockKey("preview-close", p.id)), "danger")
              : null
          ])
        ]),
        code(p.url),
        meta(`${p.host}:${p.hostPort} / ${formatDate(p.createdAt)}`)
      ])
    )
  );
  if (!previews.length) refs.wsPreviews.append(empty("No previews open. Enter a port above to create one."));
}

function renderWsPrDrafts(drafts) {
  refs.wsPrCount.textContent = String(drafts.length);
  refs.wsPrDrafts.replaceChildren(
    ...drafts.map((draft) =>
      item([
        row([
          titleLine(draft.title, [badge(draft.status, draft.status === "draft" ? "warn" : "ok")]),
          div("actions", [
            actionButton("Diff", () => loadPrDraftDiff(draft.id)),
            draft.status === "draft"
              ? actionButton("Publish", (e) => withLoading(e.currentTarget, () => publishPrDraft(draft.id), actionLockKey("publish-pr", draft.id)), "primary")
              : linkButton("Open PR", draft.publishedUrl)
          ])
        ]),
        meta(`${draft.sourceRepo ?? "unlinked repo"} / ${draft.targetBranch} <- ${draft.branchName}`),
        meta(`${draft.id} / workspace ${draft.workspaceId}`),
        draft.description ? meta(draft.description.slice(0, 220)) : meta("No description provided.")
      ])
    )
  );
  if (!drafts.length) refs.wsPrDrafts.append(empty("No drafts yet. Fill out the form above to create one."));
}

function renderWsGithubSource(workspace) {
  const source = workspace.source;
  if (!source) {
    refs.wsGithubSource.innerHTML = `<div class="empty">No GitHub source linked. Add a repository in the GitHub screen and create a workspace from it.</div>`;
    return;
  }
  refs.wsGithubSource.replaceChildren(
    detail("Repository", source.fullName),
    detail("Target Branch", source.targetBranch || source.defaultBranch || "main"),
    detail("Work Branch", source.workBranch),
    detail("Installation", source.installationId ? String(source.installationId) : "none"),
    detail("Clone URL", source.cloneUrl),
    detail("Last Fetched", source.lastFetchedAt ? formatDate(source.lastFetchedAt) : "not fetched yet")
  );
}

function renderApprovals(approvals) {
  const pending = approvals.filter((a) => a.status === "pending");
  refs.approvalCount.textContent = String(pending.length);
  const passwordReady = Boolean(state.summary?.runtime?.approvalRespondEnabled);
  const notices = pending.length && !passwordReady
    ? [
        item([
          row([titleLine("Approval password needed", [badge("setup", "warn")]), actionButton("Set Password", () => navigate("settings"), "primary")]),
          meta("Sensitive actions are waiting. Set a local approval password once, then approve or deny them here.")
        ])
      ]
    : [];
  refs.approvals.replaceChildren(
    ...notices,
    ...approvals.map((approval) =>
      item([
        row([titleLine(approval.action, [badge(approval.status, approval.status === "pending" ? "warn" : "ok"), badge(approval.risk, riskTone(approval.risk))]), approvalActions(approval)]),
        meta(`${approval.id} / ${approval.workspaceId ?? "no workspace"}`),
        meta(approval.reason ?? JSON.stringify(approval.request ?? {}))
      ])
    )
  );
  if (!approvals.length) refs.approvals.append(empty("No approvals pending. Sensitive actions will appear here for your review."));
}

function approvalActions(approval) {
  if (approval.status !== "pending") return span("meta", "");
  if (!state.summary?.runtime?.approvalRespondEnabled) {
    return div("actions", [actionButton("Set Password", () => navigate("settings"), "primary")]);
  }
  return div("actions", [
    actionButton("Approve", (e) => withLoading(e.currentTarget, () => respondApproval(approval.id, "approved"), actionLockKey("approval", approval.id, "approve"))),
    actionButton("Deny", (e) => withLoading(e.currentTarget, () => respondApproval(approval.id, "denied"), actionLockKey("approval", approval.id, "deny")), "danger")
  ]);
}

function renderGithub(repos, githubStatus) {
  const query = normalizeSearchQuery(state.githubIncludedRepoQuery);
  const visibleRepos = filterGithubRepos(repos, query);
  refs.githubRepoCount.textContent = query ? `${visibleRepos.length}/${repos.length}` : String(repos.length);
  refs.githubStatus.textContent = githubStatus?.createsRemotePr
    ? "MCP clients can list these repos, browse branches read-only, open workspaces, and draft PRs."
    : githubStatus?.cloud?.configured
      ? "Choose repositories above to make them visible to this runtime."
      : githubStatus?.appConfigured
        ? "GitHub App is configured. Choose repositories above after installation/token setup."
        : githubStatus?.installUrl
        ? "Custom GitHub App is configured. Choose repositories above after installation."
        : "Connect Vynodea Cloud or configure a self-hosted GitHub App.";
  refs.githubRepos.replaceChildren(
    ...visibleRepos.map((repo) => {
      const workspace = githubWorkspaceForRepo(repo);
      return item([
        row([
          titleLine(repo.fullName, [
            badge(repo.status, repo.status === "available" ? "ok" : "danger"),
            badge(repo.visibility ?? "unknown"),
            workspace ? badge("workspace ready", "ok") : badge("not prepared", "muted")
          ]),
          div("actions", [
            workspace
              ? actionButton("Open workspace", () => navigate("workspace-detail", workspace.id), "primary")
              : actionButton("Prepare workspace", (e) => withLoading(e.currentTarget, () => prepareGithubWorkspace(repo.id), actionLockKey("repo-workspace", repo.id)), "primary"),
            actionButton("Remove from runtime", (e) => withLoading(e.currentTarget, () => deleteGithubRepo(repo.id), actionLockKey("runtime-repo-remove", repo.id)), "danger")
          ])
        ]),
        meta(`Default branch: ${repo.targetBranch || repo.defaultBranch}. Branches are read-only in MCP.`),
        code(repo.cloneUrl),
        repo.lastError ? meta(repo.lastError) : meta(repo.lastFetchedAt ? `last fetched ${formatDate(repo.lastFetchedAt)}` : "not fetched yet")
      ]);
    })
  );
  if (!repos.length) refs.githubRepos.append(empty("No repositories are included yet. Select repos above and click Include."));
  else if (!visibleRepos.length) refs.githubRepos.append(empty(`No included repositories match "${state.githubIncludedRepoQuery.trim()}".`));
}

function renderGithubApp() {
  const cfg = state.githubAppConfig;
  if (!cfg) return;
  const cloudReady = Boolean(cfg.cloud?.configured);
  refs.githubConfigBadge.textContent = cloudReady ? "vynodea app" : cfg.configured ? "self-hosted app" : "not configured";
  refs.githubConfigBadge.className = `badge ${cloudReady || cfg.configured ? "ok" : "warn"}`;
  refs.githubAppStatus.textContent = cloudReady
    ? "Using the Vynodea GitHub App by default. Custom self-hosted apps are available below."
    : cfg.configured
      ? "Using a custom self-hosted GitHub App on this machine."
      : "Connect Vynodea Cloud to use the central GitHub App, or open the self-hosted settings below.";
  renderGithubCloudCard(cfg.cloud);
  refs.githubAppId.value = cfg.appId ?? "";
  refs.githubAppSlug.value = cfg.slug ?? "";

  if (cfg.installUrl) {
    refs.githubInstallLink.href = cfg.installUrl;
    refs.githubInstallLink.style.display = "inline-flex";
  } else {
    refs.githubInstallLink.style.display = "none";
  }
}

function renderGithubCloudCard(cloud) {
  if (!refs.githubCloudCard) return;
  if (cloud?.configured) {
    refs.githubCloudCard.replaceChildren(
      div("connection-copy", [
        row([
          titleLine("Vynodea GitHub App", [badge("default", "ok"), badge(`profile: ${cloud.profileName ?? "cloud"}`, "info")]),
          div("actions", [linkButton("Open GitHub App", cloud.githubAppUrl ?? cloud.installUrl)])
        ]),
        meta(`Account profile: ${cloud.profileName ?? "default"}`),
        code(cloud.mcpUrl ?? cloud.publicUrl ?? ""),
        meta("Private repo clones and PR publishing use short-lived installation tokens. Repositories appear below after the app is installed.")
      ])
    );
    return;
  }
  refs.githubCloudCard.replaceChildren(
    div("connection-copy", [
        row([
          titleLine("Vynodea GitHub App", [badge("recommended", "info"), badge("not configured", "warn")]),
        div("actions", [actionButton("Connect Vynodea Cloud", () => setupCloudFromDashboard(), "primary")])
      ]),
      meta(cloud?.error ?? "Open this machine in your browser and connect to your Vynodea account."),
      meta("This opens Vynodea Cloud, configures this machine through the local dashboard, then you can install the GitHub App from here."),
      meta("For self-hosted deployments, open the advanced section and enter your own GitHub App credentials.")
    ])
  );
}

async function setupCloudFromDashboard() {
  const popup = window.open("about:blank", "vynodea-cloud-setup");
  try {
    const setup = await fetchJson("/admin/cloud/setup-url");
    if (popup) popup.location.href = setup.url;
    else window.location.assign(setup.url);
    toast("Opened Vynodea Cloud setup.", "info");
    setStatus("Waiting for browser setup to finish...");
    startCloudSetupPoll();
  } catch (error) {
    popup?.close();
    toast(errorMessage(error), "error");
    setStatus(errorMessage(error));
  }
}

function startCloudSetupPoll() {
  if (cloudSetupPoll) window.clearInterval(cloudSetupPoll);
  let attempts = 0;
  cloudSetupPoll = window.setInterval(async () => {
    attempts += 1;
    await loadGithubAppConfig();
    if (state.githubAppConfig?.cloud?.configured) {
      window.clearInterval(cloudSetupPoll);
      cloudSetupPoll = null;
      toast("Vynodea Cloud is connected.", "success");
      await loadSummary();
    } else if (attempts > 90) {
      window.clearInterval(cloudSetupPoll);
      cloudSetupPoll = null;
      setStatus("Cloud setup is still pending.");
    }
  }, 2000);
}

function githubRepoProvider() {
  const cfg = state.githubAppConfig;
  if (cfg?.cloud?.configured) return "default";
  if (cfg?.configured) return "custom";
  return null;
}

async function discoverGithubRepos() {
  const provider = githubRepoProvider();
  if (!provider) {
    renderAvailableGithubRepos([], {
      state: "idle",
      message: "Connect GitHub and repositories will appear here."
    });
    return;
  }
  try {
    renderAvailableGithubRepos([], { state: "checking", message: "Checking GitHub repositories..." });
    const repos = await fetchJson(provider === "custom" ? "/admin/github/app-repos?provider=custom" : "/admin/github/app-repos");
    renderAvailableGithubRepos(repos, {
      state: repos.length ? "ok" : "empty",
      message: provider === "custom"
        ? "No repositories found for the custom GitHub App installation."
        : "No repositories yet. Open the GitHub App, choose repositories, then return here."
    });
  } catch (error) {
    setStatus(errorMessage(error));
    renderAvailableGithubRepos([], { state: "error", message: errorMessage(error) });
  }
}

function renderAvailableGithubRepos(repos, options) {
  state.githubAppRepos = repos;
  state.githubAppRepoOptions = options;
  const query = normalizeSearchQuery(state.githubAppRepoQuery);
  const visibleRepos = filterGithubRepos(repos, query);
  if (refs.githubAppRepoState) {
    const tone = options.state === "ok" ? "ok" : options.state === "error" ? "danger" : options.state === "checking" ? "info" : "muted";
    refs.githubAppRepoState.textContent = options.state === "ok" ? (query ? `${visibleRepos.length}/${repos.length}` : `${repos.length}`) : options.state === "checking" ? "checking" : options.state === "error" ? "error" : "none";
    refs.githubAppRepoState.className = `badge ${tone}`;
  }
  const included = includedGithubReposByName();
  const includeable = repos.filter((repo) => !included.has(repo.fullName.toLowerCase()));
  const visibleIncludeable = visibleRepos.filter((repo) => !included.has(repo.fullName.toLowerCase()));
  const selected = includeable.filter((repo) => state.githubRepoSelection.has(repo.fullName.toLowerCase()));
  const visibleIncludedCount = visibleRepos.filter((repo) => included.has(repo.fullName.toLowerCase())).length;
  const toolbar = div("repo-picker-toolbar", [
    meta(
      repos.length
        ? `${visibleRepos.length} results · ${visibleIncludedCount} already included · ${selected.length} queued`
        : options.message
    ),
    repos.length
      ? div("actions", [
          actionButton("Select All", () => {
            for (const repo of visibleIncludeable) state.githubRepoSelection.add(repo.fullName.toLowerCase());
            renderAvailableGithubRepos(repos, options);
          }),
          actionButton("Clear Selection", () => {
            state.githubRepoSelection.clear();
            renderAvailableGithubRepos(repos, options);
          }),
          batchIncludeButton(selected)
        ])
      : span("meta", "")
  ]);
  refs.githubAppRepos.replaceChildren(toolbar, ...visibleRepos.map((repo) => availableGithubRepoItem(repo, included, repos, options)));
  if (!repos.length) refs.githubAppRepos.append(empty(options.message));
  else if (!visibleRepos.length) refs.githubAppRepos.append(empty(`No repositories match "${state.githubAppRepoQuery.trim()}".`));
}

function availableGithubRepoItem(repo, included, allRepos, options) {
  const key = repo.fullName.toLowerCase();
  const includedRepo = included.get(key);
  const workspace = includedRepo ? githubWorkspaceForRepo(includedRepo) : null;
  const isIncluded = Boolean(includedRepo);
  const checkbox = isIncluded ? null : document.createElement("input");
  if (checkbox) {
    checkbox.type = "checkbox";
    checkbox.checked = state.githubRepoSelection.has(key);
    checkbox.setAttribute("aria-label", `Select ${repo.fullName}`);
    checkbox.addEventListener("change", () => {
      if (checkbox.checked) state.githubRepoSelection.add(key);
      else state.githubRepoSelection.delete(key);
      renderAvailableGithubRepos(allRepos, options);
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
          ? actionButton("Open workspace", () => navigate("workspace-detail", workspace.id), "primary")
          : actionButton("Prepare workspace", (e) => withLoading(e.currentTarget, () => prepareGithubWorkspace(includedRepo.id), actionLockKey("repo-workspace", includedRepo.id)), "primary")
        : actionButton("Include in runtime", (e) => withLoading(e.currentTarget, () => includeGithubRepos([repo]), actionLockKey("available-repo-include", repo.id)), "primary"),
        isIncluded
          ? actionButton("Remove from runtime", (e) => withLoading(e.currentTarget, () => deleteGithubRepo(includedRepo.id), actionLockKey("available-repo-remove", includedRepo.id)), "danger")
          : null,
        linkButton("GitHub", repo.htmlUrl ?? `https://github.com/${repo.fullName}`)
      ])
    ]),
    meta(`Default branch: ${repo.defaultBranch}. ${repo.fullName} can be prepared into a workspace for agent tasks.`),
    code(repo.cloneUrl)
  ]);
}

function batchIncludeButton(selected) {
  const selectedKey = selected
    .map((repo) => repo.fullName.toLowerCase())
    .sort()
    .join("|");
  const button = actionButton(
    selected.length ? `Include ${selected.length} selected` : "Include selected",
    (e) => withLoading(e.currentTarget, () => includeGithubRepos(selected), actionLockKey("available-repo-batch", selectedKey)),
    "primary"
  );
  button.disabled = selected.length === 0;
  return button;
}

function includedGithubReposByName() {
  return new Map((state.summary?.githubRepos ?? []).map((repo) => [repo.fullName.toLowerCase(), repo]));
}

function githubWorkspaceForRepo(repo) {
  const workspaces = state.summary?.workspaces ?? [];
  const matches = workspaces.filter((workspace) => workspace.source?.repoSourceId === repo.id);
  if (!matches.length) return null;
  const activeId = state.summary?.activeWorkspace?.id;
  return matches.find((workspace) => workspace.id === activeId) ?? matches[0];
}

function normalizeSearchQuery(value) {
  return String(value ?? "")
    .trim()
    .toLowerCase()
    .split(/\s+/)
    .filter(Boolean);
}

function filterGithubRepos(repos, query) {
  if (!query.length) return repos;
  return repos.filter((repo) => {
    const haystack = [
      repo.fullName,
      repo.owner,
      repo.repo,
      repo.cloneUrl,
      repo.htmlUrl,
      repo.defaultBranch,
      repo.targetBranch,
      repo.visibility,
      repo.private ? "private" : "public",
      repo.source,
      repo.status
    ]
      .filter(Boolean)
      .join(" ")
      .toLowerCase();
    return query.every((part) => haystack.includes(part));
  });
}

async function includeGithubRepos(repos) {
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
      state.githubRepoSelection.delete(repo.fullName.toLowerCase());
    }
    toast(`Included ${uniqueRepos.length} repositor${uniqueRepos.length === 1 ? "y" : "ies"} in this runtime.`, "success");
    await loadSummary();
    await discoverGithubRepos();
  } catch (error) {
    toast(errorMessage(error), "error");
  }
}

async function saveGithubAppConfig() {
  try {
    await withLoading(refs.saveGithubApp, async () => {
      await postJson("/admin/github/app-config", {
        appId: refs.githubAppId.value || undefined,
        slug: refs.githubAppSlug.value || undefined,
        privateKey: refs.githubAppPrivateKey.value || undefined,
        installationToken: refs.githubInstallationToken.value || undefined
      });
      toast("GitHub App config saved.", "success");
      state.githubAppConfig = await fetchJson("/admin/github/app-config");
      renderGithubApp();
      await discoverGithubRepos();
      await loadSummary();
    }, actionLockKey("github-app-save"));
  } catch (error) {
    toast(errorMessage(error), "error");
  }
}

async function testGithubAppConfig() {
  try {
    await withLoading(refs.testGithubApp, async () => {
      setStatus("Testing GitHub App connection...");
      const result = await postJson("/admin/github/app-config/test", {});
      if (result.ok) {
        toast(`Connection OK: ${result.appName ?? "GitHub App"}`, "success");
      } else {
        toast(`Connection failed: ${result.error}`, "error");
      }
      if (result.ok) await discoverGithubRepos();
      setStatus(result.ok ? `GitHub App connected: ${result.appName ?? ""}` : `GitHub App test failed: ${result.error ?? ""}`);
    }, actionLockKey("github-app-test"));
  } catch (error) {
    setStatus(errorMessage(error));
    toast(errorMessage(error), "error");
  }
}

async function deleteGithubRepo(repoSourceId) {
  await removeGithubRepoFromRuntime(repoSourceId, { confirmRemoval: true });
}

async function removeGithubRepoFromRuntime(repoSourceId, options = {}) {
  const confirmRemoval = options.confirmRemoval !== false;
  if (confirmRemoval && !confirm("Remove this repository from this runtime? Existing workspaces stay on disk, but agents will no longer see this repo as an available source.")) return;
  try {
    await fetchJsonDelete(`/admin/github/repos/${encodeURIComponent(repoSourceId)}`);
    toast("Repository removed from this runtime.", "success");
    await loadSummary();
    await discoverGithubRepos();
  } catch (error) {
    toast(errorMessage(error), "error");
    throw error;
  }
}

async function createWorkspacePrDraft(event) {
  event.preventDefault();
  const button = event.submitter;
  const form = event.currentTarget;
  const formData = new FormData(form);
  const workspaceId = state.currentWorkspaceId;
  if (!workspaceId) {
    toast("No workspace selected.", "error");
    return;
  }
  try {
    await withLoading(button, async () => {
      const draft = await postJson("/admin/pr-drafts", {
        workspaceId,
        title: formString(formData, "title"),
        description: "Created from dashboard",
        branchName: formString(formData, "branchName") || undefined,
        targetBranch: formString(formData, "targetBranch") || undefined
      });
      toast(`PR draft created: ${draft.title}`, "success");
      form.reset();
      await loadSummary();
      renderWorkspaceDetail();
    });
  } catch (error) {
    toast(errorMessage(error), "error");
  }
}

async function publishPrDraft(draftId) {
  try {
    const result = await postJson(`/admin/pr-drafts/${encodeURIComponent(draftId)}/publish`, { githubDraft: false });
    toast(`PR published: #${result.number}`, "success");
    await loadSummary();
  } catch (error) {
    toast(errorMessage(error), "error");
  }
}

function renderAudit(entries) {
  refs.auditCount.textContent = String(entries.length);
  refs.audit.replaceChildren(
    ...entries.map((entry) =>
      item([
        row([titleLine(entry.tool, [badge(entry.result, entry.result === "success" ? "ok" : "danger"), badge(entry.risk, riskTone(entry.risk))]), meta(formatDate(entry.timestamp))]),
        entry.error ? meta(entry.error) : code(entry.argsHash),
        meta(entry.clientId)
      ])
    )
  );
  if (!entries.length) refs.audit.append(empty("No activity yet. Actions performed by clients will appear here."));
}

async function createWorkspace(event) {
  event.preventDefault();
  const button = event.submitter;
  const form = event.currentTarget;
  const formData = new FormData(form);
  const name = formString(formData, "name");
  const projectName = formString(formData, "projectName") || undefined;
  const desiredTemplate = formString(formData, "template") || undefined;
  const existing = findExistingWorkspace(state.summary?.workspaces ?? [], name, projectName);
  if (existing) {
    await withLoading(button, async () => {
      await switchWorkspace(existing.id, `Workspace "${existing.name}" already exists.`);
      navigate("workspace-detail", existing.id);
      form.reset();
      setStatus(`Opened existing workspace "${existing.name}".`);
      toast(`Workspace "${existing.name}" is already set up.`, "info");
    }, actionLockKey("workspace-open-existing", existing.id));
    return;
  }
  await withLoading(button, async () => {
    await postAndRefresh(
      "/admin/workspaces",
      {
        name,
        projectName,
        template: desiredTemplate
      },
      "Workspace created."
    );
  }, actionLockKey("workspace-create", name || "untitled"));
  form.reset();
}

function findExistingWorkspace(workspaces, name, projectName) {
  const targetSlug = normalizeNameToSlug(name);
  if (!targetSlug) return null;
  const matches = workspaces.filter((workspace) => normalizeNameToSlug(workspace.name) === targetSlug);
  if (!matches.length) return null;
  return matches.sort((a, b) => new Date(b.lastUsedAt || b.createdAt || 0) - new Date(a.lastUsedAt || a.createdAt || 0))[0];
}

async function switchWorkspace(workspaceId, message) {
  await postJson(`/admin/workspaces/${encodeURIComponent(workspaceId)}/switch`, {});
  await loadSummary();
  if (message) toast(message, "info");
}

function normalizeNameToSlug(value) {
  return String(value ?? "")
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/(^-+)|(-+$)/g, "")
    .replace(/-+/g, "-");
}

async function addGithubRepo(event) {
  event.preventDefault();
  const button = event.submitter;
  const form = event.currentTarget;
  const formData = new FormData(form);
  const fullName = formString(formData, "fullName");
  await withLoading(
    button,
    async () => {
      await postAndRefresh(
        "/admin/github/repos",
        {
          fullName,
          targetBranch: formString(formData, "targetBranch") || undefined,
          installationId: formString(formData, "installationId") || undefined,
          cloneUrl: formString(formData, "cloneUrl") || undefined
        },
        "GitHub repo source added."
      );
    },
    actionLockKey("github-repo-add", fullName)
  );
  form.reset();
}

async function prepareGithubWorkspace(repoSourceId) {
  const workspace = await postJson(`/admin/github/repos/${encodeURIComponent(repoSourceId)}/workspace`, { authToken: refs.githubAuthToken.value || undefined });
  refs.githubAuthToken.value = "";
  toast("Workspace ready.", "success");
  await loadSummary();
  if (workspace?.id) navigate("workspace-detail", workspace.id);
}

async function refreshGithubWorkspace(workspaceId) {
  await postAndRefresh(
    `/admin/github/workspaces/${encodeURIComponent(workspaceId)}/refresh`,
    { authToken: refs.githubAuthToken.value || undefined },
    "GitHub workspace refreshed."
  );
  refs.githubAuthToken.value = "";
}

async function respondApproval(approvalId, decision) {
  await postAndRefresh(`/admin/approvals/${encodeURIComponent(approvalId)}/respond`, { decision, secret: refs.approvalSecret.value }, `Approval ${decision}.`);
}

async function saveApprovalSecret(event) {
  event?.preventDefault();
  const secret = refs.approvalSecret.value.trim();
  if (!secret) {
    toast("Choose an approval password first.", "warning");
    return;
  }
  await withLoading(refs.saveApprovalSecret, async () => {
    await postJson("/admin/approval-secret", { secret });
    state.approvalSecret = secret;
    refs.approvalSecret.value = secret;
    localStorage.setItem("vynodea.approvalSecret", state.approvalSecret);
    toast("Approval password set for this machine.", "success");
    await loadSummary();
  }, actionLockKey("approval-secret-save"));
}

async function serviceAction(service, action) {
  await postAndRefresh(`/admin/services/${encodeURIComponent(service)}/${action}`, {}, `Service ${action} requested.`);
}

async function loadServiceLogs(service) {
  const text = await fetchText(`/admin/services/${encodeURIComponent(service)}/logs?tail=240`);
  setOutput("Last 240 lines.", text || "No logs available.");
  navigate("settings");
}

async function loadProcessLogs(processId) {
  const text = await fetchText(`/admin/processes/${encodeURIComponent(processId)}/logs?maxBytes=120000`);
  setOutput("Tail of tracked process log.", text || "No logs available.");
  navigate("settings");
}

async function stopProcess(processId) {
  await postAndRefresh(`/admin/processes/${encodeURIComponent(processId)}/stop`, {}, "Process stopped.");
}

async function openPreview(event) {
  event.preventDefault();
  const form = event.currentTarget;
  const formData = new FormData(form);
  const port = formString(formData, "port");
  await withLoading(
    event.submitter,
    async () => {
      await postAndRefresh("/admin/previews/open", { port }, "Preview opened.");
      form.reset();
    },
    actionLockKey("preview-open", port)
  );
}

async function closePreview(previewId) {
  await postAndRefresh(`/admin/previews/${encodeURIComponent(previewId)}/close`, {}, "Preview closed.");
}

async function loadDiff() {
  await withLoading(byId("load-diff"), async () => {
    const text = await fetchText("/admin/diff");
    setOutput("Active workspace git diff.", text || "No diff in the active workspace.");
  });
}

async function loadWorkspaceDiff() {
  await withLoading(refs.wsLoadDiff, async () => {
    const text = await fetchText("/admin/diff");
    renderWorkspaceDiff(text || "");
  });
}

function renderWorkspaceDiff(text) {
  if (!text.trim()) {
    refs.wsDiffOutput.innerHTML = `<p class="empty">No changes in this workspace.</p>`;
    return;
  }
  const files = parseGitDiffFiles(text);
  refs.wsDiffOutput.replaceChildren(...files.map((file) => diffFileCard(file)));
}

function parseGitDiffFiles(text) {
  const files = [];
  const lines = text.split("\n");
  let current = null;
  for (const raw of lines) {
    const line = raw.endsWith("\r") ? raw.slice(0, -1) : raw;
    const header = line.match(/^diff --git a\/(.+) b\/(.+)$/);
    if (header) {
      if (current) files.push(current);
      current = { path: header[2], oldPath: header[1], lines: [line], added: 0, removed: 0, mode: "modified", visible: false };
      continue;
    }
    if (!current) continue;
    current.lines.push(line);
    if (line.startsWith("+") && !line.startsWith("+++ ")) current.added += 1;
    if (line.startsWith("-") && !line.startsWith("--- ")) current.removed += 1;
    if (line.startsWith("new file mode")) current.mode = "added";
    if (line.startsWith("deleted file mode")) current.mode = "deleted";
    if (line.startsWith("rename from")) current.mode = "renamed";
  }
  if (current) files.push(current);
  return files;
}

function diffFileCard(file) {
  const container = document.createElement("div");
  container.className = "diff-file";
  const totalLines = file.lines.length;
  const isLarge = totalLines > 10;
  const header = document.createElement("div");
  header.className = "diff-file-header";
  const statusClass = file.mode === "added" ? "ok" : file.mode === "deleted" ? "danger" : "warn";
  header.innerHTML = `
    <div class="diff-file-path">${escapeHtml(file.path)}</div>
    <div class="diff-file-meta">
      ${badge(file.mode, statusClass).outerHTML}
      <span class="diff-stats">+${file.added} -${file.removed}</span>
      <button type="button" class="diff-menu-btn" title="Copy options">⋮</button>
    </div>
  `;
  const menuBtn = header.querySelector(".diff-menu-btn");
  menuBtn?.addEventListener("click", (e) => {
    e.stopPropagation();
    showDiffFileMenu(e.currentTarget, file);
  });
  header.addEventListener("click", () => {
    if (isLarge && !file.visible) {
      file.visible = true;
      renderContent();
    } else {
      body.classList.toggle("collapsed");
    }
  });
  container.appendChild(header);
  const body = document.createElement("div");
  body.className = `diff-file-body${isLarge && !file.visible ? " collapsed" : ""}`;
  container.appendChild(body);

  function renderContent() {
    if (isLarge && !file.visible) {
      body.innerHTML = `
        <div class="diff-file-placeholder">
          <div><strong>${totalLines} lines</strong></div>
          <button type="button" class="btn-primary">Show diff</button>
        </div>
      `;
      body.querySelector("button")?.addEventListener("click", (e) => {
        e.stopPropagation();
        file.visible = true;
        renderContent();
      });
      return;
    }
    const pre = document.createElement("pre");
    pre.textContent = file.lines.join("\n");
    body.replaceChildren(pre);
  }

  renderContent();
  return container;
}

function showDiffFileMenu(trigger, file) {
  const existing = document.querySelector(".diff-file-menu");
  existing?.remove();
  const menu = document.createElement("div");
  menu.className = "diff-file-menu";
  const workspaceId = state.currentWorkspaceId;
  const items = [
    { label: "Copy patch", action: () => copyText(file.lines.join("\n")).then(() => toast("Patch copied", "success")) },
    { label: "Copy git apply", action: () => copyText(file.lines.join("\n")).then(() => toast("Git apply copied", "success")) }
  ];
  if (file.mode !== "deleted" && workspaceId) {
    items.push({
      label: "Copy file",
      action: () =>
        fetchText(`/admin/workspaces/${encodeURIComponent(workspaceId)}/files/${encodeURIComponent(file.path)}`)
          .then((text) => copyText(text))
          .then(() => toast("File copied", "success"))
          .catch((e) => toast(errorMessage(e), "error"))
    });
  }
  menu.replaceChildren(
    ...items.map((item) => {
      const btn = document.createElement("button");
      btn.type = "button";
      btn.textContent = item.label;
      btn.addEventListener("click", () => {
        menu.remove();
        item.action();
      });
      return btn;
    })
  );
  const rect = trigger.getBoundingClientRect();
  menu.style.top = `${rect.bottom + 4}px`;
  menu.style.right = `${document.body.clientWidth - rect.right}px`;
  document.body.appendChild(menu);
  const close = (e) => {
    if (!menu.contains(e.target)) {
      menu.remove();
      document.removeEventListener("click", close);
    }
  };
  setTimeout(() => document.addEventListener("click", close), 0);
}

async function loadPrDraftDiff(draftId) {
  const draft = await fetchJson(`/admin/pr-drafts/${encodeURIComponent(draftId)}`);
  setOutput(draft.id, draft.diff || "No diff captured for this draft.");
  navigate("settings");
}

async function postAndRefresh(url, body, successMessage) {
  try {
    await postJson(url, body);
    toast(successMessage, "success");
    await loadSummary();
  } catch (error) {
    setStatus(errorMessage(error));
    toast(errorMessage(error), "error");
  }
}

async function copyMcpUrl() {
  const url = preferredClientUrl(state.summary);
  if (!url) {
    toast("The runtime is not running. Start it with vynodea start.", "warning");
    return;
  }
  await copyText(url);
  toast(`Copied ${remoteMcpUrl(state.summary) ? "public" : "local"} client URL.`, "success");
}

function updateCopyMcpButton() {
  const url = preferredClientUrl(state.summary);
  refs.copyMcp.disabled = !url;
  refs.copyMcp.title = url ? "Copy the client URL to clipboard" : "Start the runtime to get a URL";
}

function localMcpUrl(summary) {
  return summary?.runtime?.mcpUrl || null;
}

function remoteMcpUrl(summary) {
  const publicUrl = summary?.runtime?.publicUrl;
  if (typeof publicUrl !== "string" || !publicUrl.startsWith("https://")) return null;
  return `${publicUrl.replace(/\/$/, "")}/mcp`;
}

function preferredClientUrl(summary) {
  return remoteMcpUrl(summary) || localMcpUrl(summary);
}

async function copyText(value) {
  if (navigator.clipboard?.writeText) {
    await navigator.clipboard.writeText(value);
    return;
  }
  const node = document.createElement("textarea");
  node.value = value;
  node.style.position = "fixed";
  node.style.opacity = "0";
  document.body.append(node);
  node.select();
  document.execCommand("copy");
  node.remove();
}

async function fetchJson(url) {
  const response = await fetch(url);
  if (!response.ok) throw new Error(await responseErrorMessage(response));
  return response.json();
}

async function fetchJsonDelete(url) {
  const response = await fetch(url, { method: "DELETE" });
  if (!response.ok) throw new Error(await responseErrorMessage(response));
  return response.json();
}

async function fetchText(url) {
  const response = await fetch(url);
  if (!response.ok) throw new Error(await responseErrorMessage(response));
  return response.text();
}

async function postJson(url, body) {
  const response = await fetch(url, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body)
  });
  if (!response.ok) throw new Error(await responseErrorMessage(response));
  return response.json();
}

async function responseErrorMessage(response) {
  const text = await response.text();
  if (!text) return `HTTP ${response.status}`;
  try {
    const body = JSON.parse(text);
    if (body?.error) return String(body.error);
  } catch {
    // plain text error response
  }
  return text;
}

function setOutput(subtitle, content) {
  refs.outputSubtitle.textContent = subtitle;
  refs.output.textContent = content;
}

function setStatus(text) {
  refs.status.textContent = text;
}

function toast(message, type = "info") {
  const container = document.getElementById("toast-container");
  if (!container) return;
  const node = document.createElement("div");
  node.className = `toast toast-${type}`;
  const icon = type === "success" ? "&#10003;" : type === "error" ? "&#10007;" : type === "warning" ? "&#9888;" : "&#9432;";
  node.innerHTML = `<span class="toast-icon">${icon}</span><span>${escapeHtml(message)}</span>`;
  container.appendChild(node);
  const duration = type === "error" ? 6000 : 3200;
  setTimeout(() => {
    node.classList.add("toast-out");
    node.addEventListener("animationend", () => node.remove());
  }, duration);
}

function escapeHtml(text) {
  const div = document.createElement("div");
  div.textContent = text;
  return div.innerHTML;
}

function byId(id) {
  const node = document.getElementById(id);
  if (!node) return null;
  return node;
}

function formString(formData, name) {
  return String(formData.get(name) ?? "").trim();
}

function stat(label, value, detailText) {
  const node = div("stat", []);
  node.innerHTML = `
    <span class="stat-label">${escapeHtml(label)}</span>
    <span class="stat-value">${escapeHtml(value)}</span>
    <span class="stat-detail">${escapeHtml(detailText)}</span>
  `;
  return node;
}

function item(children) {
  return div("item", children);
}

function row(children) {
  return div("row", children);
}

function titleLine(text, badges = []) {
  return div("title-line", [strong(text), ...badges.filter(Boolean)]);
}

function detail(label, value) {
  return div("detail-row", [span("meta", label), code(String(value ?? ""))]);
}

function badge(text, tone = "") {
  const node = span(`badge ${tone}`.trim(), text);
  return node;
}

function checkIcon(tone) {
  const node = document.createElement("span");
  node.className = `check-icon ${tone}`;
  node.textContent = tone === "ok" ? "✓" : "○";
  return node;
}

function actionButton(text, onClick, tone = "") {
  const node = document.createElement("button");
  node.type = "button";
  node.className = tone ? `btn-${tone}` : "";
  node.textContent = text;
  node.addEventListener("click", (e) => onClick(e));
  return node;
}

function linkButton(text, href) {
  if (!href) return span("meta", text);
  const node = document.createElement("a");
  node.className = "button-link";
  node.href = href;
  node.target = "_blank";
  node.rel = "noreferrer";
  node.textContent = text;
  return node;
}

function option(value, label) {
  const node = document.createElement("option");
  node.value = value;
  node.textContent = label;
  return node;
}

function empty(text) {
  return p("empty", text);
}

function strong(text) {
  const node = document.createElement("strong");
  node.textContent = String(text ?? "");
  return node;
}

function meta(text) {
  return span("meta", text);
}

function code(text) {
  const node = document.createElement("code");
  node.textContent = String(text ?? "");
  return node;
}

function div(className, children = []) {
  const node = document.createElement("div");
  node.className = className;
  node.append(...children.filter(Boolean));
  return node;
}

function span(className, text) {
  const node = document.createElement("span");
  node.className = className;
  node.textContent = String(text ?? "");
  return node;
}

function p(className, text) {
  const node = document.createElement("p");
  node.className = className;
  node.textContent = String(text ?? "");
  return node;
}

function statusTone(status) {
  if (status === "running" || status === "available") return "ok";
  if (status === "error") return "danger";
  if (status === "created") return "warn";
  return "muted";
}

function riskTone(risk) {
  if (risk === "safe") return "ok";
  if (risk === "high" || risk === "blocked") return "danger";
  if (risk === "medium") return "warn";
  return "muted";
}

function formatDate(value) {
  if (!value) return "unknown";
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return String(value);
  return date.toLocaleString();
}

function formatBytes(value) {
  const bytes = Number(value ?? 0);
  const units = ["B", "KB", "MB", "GB", "TB"];
  let amount = bytes;
  let unit = 0;
  while (amount >= 1024 && unit < units.length - 1) {
    amount /= 1024;
    unit += 1;
  }
  return `${amount.toFixed(unit === 0 ? 0 : 1)} ${units[unit]}`;
}

function errorMessage(error) {
  if (error instanceof Error) return error.message;
  return String(error);
}

async function withLoading(button, asyncFn, actionKey) {
  const effectiveActionKey = actionKey || button.dataset?.actionLockKey;
  if (!button) {
    if (effectiveActionKey && state.pendingActions.has(effectiveActionKey)) return;
    if (effectiveActionKey) state.pendingActions.add(effectiveActionKey);
    try {
      return await asyncFn();
    } finally {
      if (effectiveActionKey) state.pendingActions.delete(effectiveActionKey);
    }
  }
  if (effectiveActionKey && state.pendingActions.has(effectiveActionKey)) return;
  if (effectiveActionKey) state.pendingActions.add(effectiveActionKey);
  const isButton = button.tagName === "BUTTON";
  const original = isButton ? button.textContent : null;
  const wasDisabled = button.disabled;
  button.disabled = true;
  if (isButton) button.textContent = "Working...";
  try {
    return await asyncFn();
  } finally {
    button.disabled = wasDisabled;
    if (isButton && original !== null) button.textContent = original;
    if (effectiveActionKey) state.pendingActions.delete(effectiveActionKey);
  }
}

function parseGitStatus(text) {
  if (!text) return { clean: true, sections: [] };
  const trimmed = text.trim();
  if (trimmed.includes("nothing to commit") || trimmed.includes("working tree clean")) {
    return { clean: true, sections: [] };
  }
  const sections = [];
  const lines = text.split("\n");
  let current = null;
  for (const raw of lines) {
    const line = raw.trim();
    if (!line) continue;
    if (line.startsWith("On branch")) {
      sections.push({ title: "Branch", items: [{ label: line.replace("On branch ", ""), status: "ok" }] });
      continue;
    }
    const m = line.match(/^(modified|deleted|new file|renamed|added|unmerged|copied):\s+(.+)$/);
    if (m) {
      if (!current || current.title !== "Changes") {
        current = { title: "Changes", items: [] };
        sections.push(current);
      }
      current.items.push({ label: m[2], status: m[1] });
      continue;
    }
    const pm = line.match(/^([ MADRCU?]{2})\s+(.+)$/);
    if (pm) {
      if (!current || current.title !== "Changes") {
        current = { title: "Changes", items: [] };
        sections.push(current);
      }
      const codes = pm[1];
      const file = pm[2].replace(/^"(.+)"$/, "$1");
      let kind = "modified";
      if (codes.includes("?")) kind = "untracked";
      else if (codes.includes("D")) kind = "deleted";
      else if (codes.includes("A")) kind = "added";
      else if (codes.includes("R")) kind = "renamed";
      current.items.push({ label: file, status: kind });
    }
  }
  return { clean: sections.length === 0, sections };
}

function statusBadgeClass(status) {
  if (status === "ok" || status === "added" || status === "new file") return "ok";
  if (status === "deleted" || status === "unmerged" || status === "danger") return "danger";
  if (status === "untracked" || status === "copied" || status === "renamed") return "warn";
  return "muted";
}
