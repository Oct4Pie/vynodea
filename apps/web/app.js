import { fetchJson, fetchJsonDelete, fetchText, postJson } from "./api.js";
import { localMcpUrl, preferredClientUrl, remoteMcpUrl } from "./clientUrls.js";
import { renderAudit, renderRecentAudit } from "./audit.js";
import { renderApprovals } from "./approvals.js";
import { renderWorkspaceDiff } from "./diffViewer.js";
import { actionButton, badge, byId, code, detail, div, eventElement, formString, item, meta, option, p, row, strong, titleLine } from "./dom.js";
import { errorMessage, formatBytes, formatDate } from "./format.js";
import { renderGithubAppConfig } from "./githubAppConfig.js";
import { setupCloudFromDashboard as runGithubCloudSetup } from "./githubCloudSetup.js";
import { renderAvailableGithubRepos as renderGithubAvailableRepoPicker } from "./githubAvailableRepos.js";
import { renderGithubIncludedRepos } from "./githubIncludedRepos.js";
import { renderGitTab as renderWorkspaceGitTab } from "./gitTab.js";
import * as workspaceGitActions from "./workspaceGitActions.js";
import { confirmAction, copyText as copyTextValue, setOutput as setOutputValue, setStatus as setStatusValue, toast as showToast, withLoading as runWithLoading } from "./uiState.js";
import { createWorkspacePrDraft as createWorkspacePrDraftAction, prefillPrDraftForm as prefillPrDraftFormAction, publishPrDraft as publishPrDraftAction } from "./prDraftActions.js";
import { renderClientSetup, renderOverviewActions, renderSetup, renderStats } from "./overview.js";
import { activateWorkspaceTab, navigate, parseHash, populateWorkspaceSidebar, updateGlobalSidebarActive } from "./router.js";
import { closePreview as closePreviewAction, loadProcessLogs as loadProcessLogsAction, loadServiceLogs as loadServiceLogsAction, openPreview as openPreviewAction, serviceAction as serviceActionCommand, stopProcess as stopProcessAction } from "./workspaceActions.js";
import { renderActiveWorkspaceCard, renderTemplates, renderWorkspaces } from "./workspaces.js";
import { findExistingWorkspace } from "./workspaceIdentity.js";
import { renderWsGithubSource, renderWsPrDraftDetail, renderWsPrDrafts, renderWsPreviews, renderWsProcesses, renderWsServices } from "./workspacePanels.js";
const state = {
    summary: null,
    approvalSecret: sessionStorage.getItem("vynodea.approvalSecret") ?? "",
    currentScreen: "overview",
    currentWorkspaceId: null,
    currentTab: "overview",
    selectedPrDraftId: null,
    selectedPrDraft: null,
    selectedPrDraftLoadingId: null,
    githubAppConfig: null,
    githubRepoSelection: new Set(),
    workspaceSearch: "",
    githubAppRepos: [],
    githubAppRepoOptions: { state: "idle", message: "" },
    githubAppRepoQuery: "",
    githubIncludedRepoQuery: "",
    workspaceSourceStatuses: {},
    workspaceSecrets: {},
    auditResultFilter: "",
    auditToolFilter: "",
    pendingActions: new Set()
};
const fallbackSetupPackagePresets = [
    { name: "essentials", label: "Essentials", description: "compiler, pkg-config, CA certificates" },
    { name: "git", label: "Git + SSH", description: "git and openssh-client" },
    { name: "curl", label: "Network tools", description: "curl and wget" },
    { name: "python", label: "Python", description: "python3, pip, venv" },
    { name: "database", label: "Database clients", description: "Postgres and SQLite clients" },
    { name: "media", label: "Media tools", description: "ffmpeg" },
    { name: "browser", label: "Browser testing", description: "chromium" }
];
const fallbackRuntimeImagePresets = [
    { name: "vynodea", label: "Vynodea default", description: "Default Vynodea development image", image: "vynodea/dev:latest" },
    { name: "node22", label: "Node 22", description: "Node.js 22 on Debian Bookworm", image: "node:22-bookworm" },
    { name: "python312", label: "Python 3.12", description: "Python 3.12 on Debian Bookworm", image: "python:3.12-bookworm" },
    { name: "go123", label: "Go 1.23", description: "Go 1.23 on Debian Bookworm", image: "golang:1.23-bookworm" },
    { name: "rust", label: "Rust", description: "Rust toolchain on Debian Bookworm", image: "rust:1-bookworm" }
];
const fallbackSetupScriptTemplates = [
    { name: "node-pnpm", label: "Node / pnpm", description: "Install JavaScript dependencies with the pinned package manager", script: "corepack pnpm install" },
    { name: "node-npm", label: "Node / npm", description: "Install npm dependencies", script: "npm install" },
    { name: "python-uv", label: "Python / uv", description: "Install Python dependencies with uv", script: "uv sync" },
    { name: "python-pip", label: "Python / pip", description: "Install Python dependencies from requirements.txt", script: "python3 -m pip install -r requirements.txt" },
    { name: "playwright", label: "Playwright", description: "Install dependencies and browser binaries needed by Playwright", script: "corepack pnpm install\ncorepack pnpm exec playwright install --with-deps" },
    { name: "rust", label: "Rust / Cargo", description: "Fetch Cargo dependencies", script: "cargo fetch" },
    { name: "go", label: "Go modules", description: "Download Go module dependencies", script: "go mod download" }
];
const SCREENS = ["overview", "workspaces", "workspace-detail", "pr-draft-detail", "github", "audit", "settings"];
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
    wsPrDetail: byId("pr-draft-detail"),
    wsPrCount: byId("ws-pr-count"),
    wsPrDrafts: byId("ws-pr-drafts"),
    wsGithubSource: byId("ws-github-source"),
    wsSourceSummary: byId("ws-source-summary"),
    wsProfileForm: byId("ws-profile-form"),
    wsRuntimeImage: byId("ws-runtime-image"),
    wsRuntimeImageOptions: byId("runtime-image-options"),
    wsImagePresets: byId("ws-image-presets"),
    wsNetworkPolicy: byId("ws-network-policy"),
    wsRuntimeEnv: byId("ws-runtime-env"),
    wsPackagePresets: byId("ws-package-presets"),
    wsSetupPackages: byId("ws-setup-packages"),
    wsSetupSecrets: byId("ws-setup-secrets"),
    wsProfileNotice: byId("ws-profile-notice"),
    wsProfileDetails: byId("ws-profile-details"),
    wsSecretCount: byId("ws-secret-count"),
    wsSecrets: byId("ws-secrets"),
    wsSecretForm: byId("ws-secret-form"),
    wsSecretName: byId("ws-secret-name"),
    wsSecretValue: byId("ws-secret-value"),
    wsSecretSetup: byId("ws-secret-setup"),
    wsSetupForm: byId("ws-setup-form"),
    wsSetupEnabled: byId("ws-setup-enabled"),
    wsSetupCacheEnabled: byId("ws-setup-cache-enabled"),
    wsSetupTemplates: byId("ws-setup-templates"),
    wsSetupScript: byId("ws-setup-script"),
    wsRunSetup: byId("ws-run-setup"),
    wsViewSetupLog: byId("ws-view-setup-log"),
    wsClearSetupCache: byId("ws-clear-setup-cache"),
    wsRecreateRuntime: byId("ws-recreate-runtime"),
    wsSetupState: byId("ws-setup-state"),
    wsSetupDetails: byId("ws-setup-details"),
    wsMaintenanceForm: byId("ws-maintenance-form"),
    wsMaintenanceEnabled: byId("ws-maintenance-enabled"),
    wsMaintenanceFailurePolicy: byId("ws-maintenance-failure-policy"),
    wsMaintenanceScript: byId("ws-maintenance-script"),
    wsRunMaintenance: byId("ws-run-maintenance"),
    wsViewMaintenanceLog: byId("ws-view-maintenance-log"),
    wsRunSetupDoctor: byId("ws-run-setup-doctor"),
    wsMaintenanceState: byId("ws-maintenance-state"),
    wsMaintenanceDetails: byId("ws-maintenance-details"),
    wsSetupDoctor: byId("ws-setup-doctor"),
    wsDiffOutput: byId("ws-diff-output"),
    wsLoadDiff: byId("ws-load-diff"),
    wsGitInfo: byId("ws-git-info"),
    wsGitStatus: byId("ws-git-status"),
    wsCommitForm: byId("ws-commit-form"),
    wsStashForm: byId("ws-stash-form"),
    wsStashMessage: byId("stash-message"),
    wsStashIncludeUntracked: byId("stash-include-untracked"),
    wsStashCount: byId("ws-stash-count"),
    wsStashes: byId("ws-stashes"),
    wsRefreshLocalChanges: byId("ws-refresh-local-changes"),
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
    auditResultFilter: byId("audit-result-filter"),
    auditToolFilter: byId("audit-tool-filter"),
    approvalCount: byId("approval-count"),
    approvals: byId("approvals"),
    approvalSecretForm: byId("approval-secret-form"),
    approvalSecret: byId("approval-secret"),
    saveApprovalSecret: byId("save-approval-secret"),
    approvalPolicyForm: byId("approval-policy-form"),
    approvalRiskThreshold: byId("approval-risk-threshold"),
    saveApprovalPolicy: byId("save-approval-policy"),
    setupCacheCount: byId("setup-cache-count"),
    setupCaches: byId("setup-caches"),
    refreshSetupCaches: byId("refresh-setup-caches"),
    pruneSetupCaches: byId("prune-setup-caches"),
    pruneAllSetupCaches: byId("prune-all-setup-caches"),
    cleanupProcesses: byId("cleanup-processes"),
    cleanupStaleCaches: byId("cleanup-stale-caches"),
    refreshRuntimeOrphans: byId("refresh-runtime-orphans"),
    pruneRuntimeOrphans: byId("prune-runtime-orphans"),
    runtimeCleanupState: byId("runtime-cleanup-state"),
    runtimeCleanupResult: byId("runtime-cleanup-result"),
    runtimeOrphans: byId("runtime-orphans"),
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
function formatEnvLines(env) {
    return Object.entries(env)
        .map(([key, value]) => `${key}=${String(value)}`)
        .join("\n");
}
function parseEnvLines(raw) {
    const env = {};
    for (const line of raw.split(/\r?\n/)) {
        const trimmed = line.trim();
        if (!trimmed || trimmed.startsWith("#"))
            continue;
        const index = trimmed.indexOf("=");
        if (index <= 0)
            throw new Error(`Invalid environment variable line: ${trimmed}`);
        env[trimmed.slice(0, index).trim()] = trimmed.slice(index + 1);
    }
    return env;
}
function pluralize(count, singular, plural) {
    return `${count} ${count === 1 ? singular : plural}`;
}
function overviewDeps() {
    return { refs, navigate, preferredClientUrl, localMcpUrl, remoteMcpUrl, pluralize, copyText, toast };
}
function workspaceRenderDeps() {
    return {
        refs,
        workspaceSearch: state.workspaceSearch,
        navigate,
        withLoading,
        actionLockKey,
        postAndRefresh,
        refreshGithubWorkspace
    };
}
function approvalRenderDeps() {
    return {
        refs,
        passwordReady: Boolean(state.summary?.runtime?.approvalRespondEnabled),
        navigate,
        withLoading,
        actionLockKey,
        respondApproval
    };
}
function workspacePanelDeps() {
    return {
        refs,
        workspaceId: state.currentWorkspaceId,
        withLoading,
        actionLockKey,
        loadProcessLogs,
        stopProcess,
        serviceAction,
        loadServiceLogs,
        closePreview,
        openPrDraftDetails,
        publishPrDraft,
        updatePrDraft,
        deletePrDraft,
        openPrDraftList,
        selectedPrDraftId: state.selectedPrDraftId,
        selectedPrDraft: state.selectedPrDraft,
        selectedPrDraftLoadingId: state.selectedPrDraftLoadingId,
        renderPrDraftDiff: (draft, target) => renderWorkspaceDiff(String(draft.diff ?? ""), {
            target,
            workspaceId: draft.workspaceId ?? state.currentWorkspaceId,
            copyText,
            fetchText,
            toast
        })
    };
}
function workspaceActionDeps() {
    return { postAndRefresh, setOutput, navigate, withLoading, actionLockKey };
}
function prDraftActionDeps() {
    return {
        currentWorkspaceId: state.currentWorkspaceId,
        withLoading,
        toast,
        loadSummary,
        renderWorkspaceDetail
    };
}
function workspaceGitActionDeps() {
    return {
        currentWorkspaceId: state.currentWorkspaceId,
        refs,
        withLoading,
        actionLockKey,
        postAndRefresh,
        toast,
        renderGitTab,
        renderWorkspaceDiff: (text) => renderWorkspaceDiff(text, {
            target: refs.wsDiffOutput,
            workspaceId: state.currentWorkspaceId,
            copyText,
            fetchText,
            toast
        }),
        clearSourceStatus
    };
}
function githubIncludedRepoDeps() {
    return {
        refs,
        queryText: state.githubIncludedRepoQuery,
        navigate,
        withLoading,
        actionLockKey,
        workspaceForRepo: githubWorkspaceForRepo,
        prepareWorkspace: prepareGithubWorkspace,
        deleteRepo: deleteGithubRepo
    };
}
function githubRepoActionDeps() {
    return {
        selection: state.githubRepoSelection,
        loadSummary,
        discoverGithubRepos,
        postAndRefresh,
        toast,
        navigate,
        confirm: confirmAction
    };
}
function githubAvailableRepoDeps() {
    return {
        refs,
        includedReposByName: includedGithubReposByName,
        workspaceForRepo: githubWorkspaceForRepo,
        navigate,
        withLoading,
        actionLockKey,
        includeRepos: includeGithubRepos,
        prepareWorkspace: prepareGithubWorkspace,
        deleteRepo: deleteGithubRepo,
        rerender: () => renderAvailableGithubRepos(state.githubAppRepos, state.githubAppRepoOptions)
    };
}
// Global event listeners
refs.refresh.addEventListener("click", () => void loadSummary());
refs.copyMcp.addEventListener("click", () => void copyMcpUrl());
refs.workspaceForm.addEventListener("submit", (event) => void createWorkspace(event));
refs.workspaceSearch?.addEventListener("input", () => {
    state.workspaceSearch = refs.workspaceSearch.value;
    renderWorkspaces(state.summary?.workspaces ?? [], state.summary?.activeWorkspace, workspaceRenderDeps());
});
refs.githubRepoForm.addEventListener("submit", (event) => void addGithubRepo(event));
refs.githubTokenForm.addEventListener("submit", (event) => event.preventDefault());
refs.githubAppRepoSearch?.addEventListener("input", () => {
    state.githubAppRepoQuery = refs.githubAppRepoSearch.value;
    renderAvailableGithubRepos(state.githubAppRepos, state.githubAppRepoOptions);
});
refs.githubIncludedRepoSearch?.addEventListener("input", () => {
    state.githubIncludedRepoQuery = refs.githubIncludedRepoSearch.value;
    renderGithubIncludedRepos(state.summary?.githubRepos ?? [], state.summary?.githubStatus, githubIncludedRepoDeps());
});
refs.auditResultFilter?.addEventListener("change", () => {
    state.auditResultFilter = refs.auditResultFilter.value;
    renderAudit(filteredAuditEntries(state.summary?.audit ?? []), { refs });
});
refs.auditToolFilter?.addEventListener("input", () => {
    state.auditToolFilter = refs.auditToolFilter.value;
    renderAudit(filteredAuditEntries(state.summary?.audit ?? []), { refs });
});
refs.wsPreviewForm.addEventListener("submit", (event) => void openPreview(event));
refs.approvalSecretForm.addEventListener("submit", (event) => void saveApprovalSecret(event));
refs.approvalPolicyForm.addEventListener("submit", (event) => void saveApprovalPolicy(event));
refs.approvalSecret.value = state.approvalSecret;
refs.settingsLoadDiff?.addEventListener("click", () => void loadDiff());
refs.refreshSetupCaches?.addEventListener("click", (event) => void loadSetupCaches(event.currentTarget));
refs.pruneSetupCaches?.addEventListener("click", (event) => void pruneSetupCaches("stale", event.currentTarget));
refs.pruneAllSetupCaches?.addEventListener("click", (event) => void pruneSetupCaches("all", event.currentTarget));
refs.cleanupProcesses?.addEventListener("click", (event) => void cleanupRuntimeProcesses(event.currentTarget));
refs.cleanupStaleCaches?.addEventListener("click", (event) => void pruneSetupCaches("stale", event.currentTarget));
refs.refreshRuntimeOrphans?.addEventListener("click", (event) => void loadRuntimeOrphans(event.currentTarget));
refs.pruneRuntimeOrphans?.addEventListener("click", (event) => void pruneRuntimeOrphans(event.currentTarget));
refs.wsLoadDiff?.addEventListener("click", () => void loadWorkspaceDiff());
// Git tab actions
refs.wsCommitForm?.addEventListener("submit", (event) => void commitWorkspace(event));
byId("ws-commit-all")?.addEventListener("click", () => void commitAllWorkspace());
byId("ws-refresh-origin")?.addEventListener("click", () => void refreshOriginWorkspace());
refs.wsProfileForm?.addEventListener("submit", (event) => void saveWorkspaceProfile(event));
refs.wsSecretForm?.addEventListener("submit", (event) => void saveWorkspaceSecret(event));
refs.wsSetupForm?.addEventListener("submit", (event) => void saveWorkspaceSetup(event));
refs.wsMaintenanceForm?.addEventListener("submit", (event) => void saveWorkspaceMaintenance(event));
refs.wsStashForm?.addEventListener("submit", (event) => void saveWorkspaceStash(event));
refs.wsRunSetup?.addEventListener("click", (event) => void runWorkspaceSetup(event));
refs.wsViewSetupLog?.addEventListener("click", (event) => void viewWorkspaceSetupLog(event));
refs.wsClearSetupCache?.addEventListener("click", (event) => void clearWorkspaceSetupCache(event));
refs.wsRecreateRuntime?.addEventListener("click", (event) => void recreateWorkspaceRuntime(event));
refs.wsRunMaintenance?.addEventListener("click", (event) => void runWorkspaceMaintenance(event));
refs.wsViewMaintenanceLog?.addEventListener("click", (event) => void viewWorkspaceMaintenanceLog(event));
refs.wsRunSetupDoctor?.addEventListener("click", (event) => void runWorkspaceSetupDoctor(event));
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
        }
        catch {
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
    const tab = eventElement(e)?.closest(".ws-tab");
    if (!tab)
        return;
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
function applyRoute() {
    const route = parseHash(SCREENS, WORKSPACE_TABS);
    const previousPrDraftId = state.selectedPrDraftId;
    state.currentScreen = route.screen;
    state.currentWorkspaceId = route.workspaceId;
    state.currentTab = route.tab || "overview";
    if (route.screen === "pr-draft-detail") {
        state.selectedPrDraftId = route.detailId;
        if (route.detailId !== previousPrDraftId) {
            state.selectedPrDraft = null;
            state.selectedPrDraftLoadingId = null;
        }
        if (!route.detailId)
            clearPrDraftDetails();
    }
    else {
        clearPrDraftDetails();
    }
    for (const screen of SCREENS) {
        const el = document.getElementById(`screen-${screen}`);
        if (el)
            el.classList.toggle("active", screen === route.screen);
    }
    if (route.screen === "workspace-detail") {
        refs.globalSidebar.classList.add("hidden");
        refs.workspaceSidebar.classList.remove("hidden");
        renderWorkspaceSidebar();
        activateWorkspaceTab(state.currentTab);
        renderWorkspaceDetail();
    }
    else if (route.screen === "pr-draft-detail") {
        refs.globalSidebar.classList.remove("hidden");
        refs.workspaceSidebar.classList.add("hidden");
        updateGlobalSidebarActive(route.screen);
        renderPrDraftDetailPage();
    }
    else {
        refs.globalSidebar.classList.remove("hidden");
        refs.workspaceSidebar.classList.add("hidden");
        updateGlobalSidebarActive(route.screen);
    }
}
function renderWorkspaceSidebar() {
    populateWorkspaceSidebar(findWorkspace(state.currentWorkspaceId), {
        wsDetailName: refs.wsDetailName,
        wsDetailStatus: refs.wsDetailStatus,
        wsDetailMark: refs.wsDetailMark
    });
}
function findWorkspace(id) {
    return state.summary?.workspaces?.find((w) => w.id === id);
}
function setupPackagePresetOptions() {
    const presets = Array.isArray(state.summary?.setupPackagePresets) ? state.summary.setupPackagePresets : fallbackSetupPackagePresets;
    return presets.map((preset) => ({
        name: String(preset.name ?? preset.value ?? ""),
        label: String(preset.label ?? preset.name ?? preset.value ?? ""),
        description: String(preset.description ?? preset.detail ?? ""),
        packages: Array.isArray(preset.packages) ? preset.packages.map((name) => String(name)) : []
    })).filter((preset) => preset.name);
}
function runtimeImagePresetOptions() {
    const presets = Array.isArray(state.summary?.runtimeImagePresets) ? state.summary.runtimeImagePresets : fallbackRuntimeImagePresets;
    return presets.map((preset) => ({
        name: String(preset.name ?? preset.value ?? ""),
        label: String(preset.label ?? preset.name ?? preset.value ?? ""),
        description: String(preset.description ?? preset.detail ?? ""),
        image: String(preset.image ?? preset.value ?? "")
    })).filter((preset) => preset.image);
}
function setupScriptTemplateOptions() {
    const templates = Array.isArray(state.summary?.setupScriptTemplates) ? state.summary.setupScriptTemplates : fallbackSetupScriptTemplates;
    return templates.map((template) => ({
        name: String(template.name ?? ""),
        label: String(template.label ?? template.name ?? ""),
        description: String(template.description ?? ""),
        script: String(template.script ?? "")
    })).filter((template) => template.name && template.script);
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
        await Promise.all([loadSetupCaches(), loadRuntimeOrphans()]);
        const workspaceCount = summary.workspaces?.length ?? 0;
        const repoCount = summary.githubRepos?.length ?? 0;
        const pending = summary.pendingApprovals ?? 0;
        setStatus(`${pluralize(workspaceCount, "workspace", "workspaces")} · ${pluralize(pending, "pending approval", "pending approvals")}`);
        updateCopyMcpButton();
    }
    catch (error) {
        setStatus(errorMessage(error));
        toast(errorMessage(error), "error");
    }
}
async function loadGithubAppConfig() {
    try {
        state.githubAppConfig = await fetchJson("/admin/github/app-config");
        renderGithubApp();
        await discoverGithubRepos();
    }
    catch {
        state.githubAppConfig = null;
        renderAvailableGithubRepos([], { state: "error", message: "GitHub status could not be checked." });
    }
}
async function refreshGithubScreen() {
    await Promise.all([loadSummary(), loadGithubAppConfig()]);
}
function renderAll(summary) {
    const overview = overviewDeps();
    renderStats(summary, overview);
    renderOverviewActions(summary, overview);
    renderSetup(summary, overview);
    renderClientSetup(summary, overview);
    renderTemplates(summary.templates ?? [], { refs });
    renderWorkspaces(summary.workspaces ?? [], summary.activeWorkspace, workspaceRenderDeps());
    renderActiveWorkspaceCard(summary.activeWorkspace, workspaceRenderDeps());
    renderRecentAudit(summary.audit ?? [], { refs });
    renderApprovals(summary.approvals ?? [], approvalRenderDeps());
    refs.approvalRiskThreshold.value = String(summary.runtime?.approvalRiskThreshold ?? "never");
    renderGithubIncludedRepos(summary.githubRepos ?? [], summary.githubStatus, githubIncludedRepoDeps());
    renderAudit(filteredAuditEntries(summary.audit ?? []), { refs });
    if (state.currentScreen === "workspace-detail") {
        renderWorkspaceSidebar();
        renderWorkspaceDetail();
    }
    else if (state.currentScreen === "pr-draft-detail") {
        renderPrDraftDetailPage();
    }
}
function filteredAuditEntries(entries) {
    const result = String(state.auditResultFilter ?? "");
    const tool = String(state.auditToolFilter ?? "").trim().toLowerCase();
    return entries
        .filter((entry) => (result ? entry.result === result : true))
        .filter((entry) => (tool ? String(entry.tool ?? "").toLowerCase().includes(tool) || String(entry.error ?? "").toLowerCase().includes(tool) : true));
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
    renderWorkspaceProfile(workspace);
    renderWorkspaceSecrets(workspace, state.workspaceSecrets?.[workspace.id]);
    void ensureWorkspaceSecrets(workspace.id);
    renderWorkspaceSetup(workspace);
    renderWorkspaceMaintenance(workspace);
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
    renderWsProcesses(state.summary?.processes ?? [], workspacePanelDeps());
    renderWsServices(state.summary?.services ?? [], workspacePanelDeps());
    renderWsPreviews(state.summary?.previews ?? [], workspacePanelDeps());
    // Review tab: PR drafts filtered by workspace
    const drafts = (state.summary?.prDrafts ?? []).filter((d) => d.workspaceId === workspace.id);
    renderWsPrDrafts(drafts, workspacePanelDeps());
    prefillPrDraftForm(workspace);
    // Connections tab: GitHub source
    renderWsGithubSource(workspace, workspacePanelDeps(), state.workspaceSourceStatuses?.[workspace.id]);
    renderWsGithubSource({ ...workspace }, { ...workspacePanelDeps(), refs: { ...refs, wsGithubSource: refs.wsSourceSummary } }, state.workspaceSourceStatuses?.[workspace.id]);
    renderWorkspaceStashes(workspace, state.workspaceSourceStatuses?.[workspace.id]);
    void ensureWorkspaceSourceStatus(workspace.id);
    // Git tab
    renderGitTab(workspace.id);
}
async function renderGitTab(workspaceId) {
    return renderWorkspaceGitTab(String(workspaceId), { currentTab: state.currentTab, refs });
}
async function ensureWorkspaceSourceStatus(workspaceId) {
    const workspace = findWorkspace(workspaceId);
    if (!workspace)
        return;
    try {
        const status = await fetchJson(`/admin/workspaces/${encodeURIComponent(String(workspaceId))}/source-status`);
        state.workspaceSourceStatuses[workspaceId] = status;
        if (state.currentWorkspaceId === workspaceId) {
            renderWsGithubSource(workspace, workspacePanelDeps(), status);
            renderWsGithubSource({ ...workspace }, { ...workspacePanelDeps(), refs: { ...refs, wsGithubSource: refs.wsSourceSummary } }, status);
            renderWorkspaceStashes(workspace, status);
        }
    }
    catch (error) {
        state.workspaceSourceStatuses[workspaceId] = { recommendedNextAction: errorMessage(error) };
        if (state.currentWorkspaceId === workspaceId)
            renderWorkspaceStashes(workspace, state.workspaceSourceStatuses[workspaceId]);
    }
}
function renderWorkspaceStashes(workspace, sourceStatus = null) {
    const stashes = Array.isArray(sourceStatus?.stashes) ? sourceStatus.stashes : [];
    const hasError = Boolean(sourceStatus?.recommendedNextAction && !Array.isArray(sourceStatus?.stashes));
    refs.wsStashCount.textContent = hasError ? "error" : String(stashes.length);
    refs.wsStashCount.className = `badge ${hasError ? "danger" : stashes.length ? "warn" : "muted"}`;
    if (hasError) {
        refs.wsStashes.replaceChildren(p("empty", sourceStatus.recommendedNextAction));
        return;
    }
    refs.wsStashes.replaceChildren(...stashes.map((stash) => item([
        row([
            titleLine(stash.ref, [badge("stash", "warn")]),
            div("actions", [
                actionButton("Show", (event) => void showWorkspaceStash(String(stash.ref), event.currentTarget)),
                actionButton("Pop", (event) => void popWorkspaceStash(String(stash.ref), event.currentTarget), "primary"),
                actionButton("Drop", (event) => void dropWorkspaceStash(String(stash.ref), event.currentTarget), "danger")
            ])
        ]),
        meta(stash.message ?? "No stash message.")
    ])));
    if (!stashes.length)
        refs.wsStashes.append(p("empty", `No stashes for ${workspace.name}.`));
}
function clearSourceStatus(workspaceId) {
    if (!workspaceId)
        return;
    delete state.workspaceSourceStatuses[String(workspaceId)];
}
function prefillPrDraftForm(workspace) {
    prefillPrDraftFormAction(workspace);
}
async function commitWorkspace(event) {
    return workspaceGitActions.commitWorkspace(event, workspaceGitActionDeps());
}
async function commitAllWorkspace() {
    return workspaceGitActions.commitAllWorkspace(workspaceGitActionDeps());
}
async function refreshOriginWorkspace() {
    return workspaceGitActions.refreshOriginWorkspace(workspaceGitActionDeps());
}
async function saveWorkspaceStash(event) {
    event.preventDefault();
    const workspaceId = state.currentWorkspaceId;
    if (!workspaceId)
        return;
    await withLoading(event.submitter, async () => {
        await postJson(`/admin/workspaces/${encodeURIComponent(String(workspaceId))}/git-stashes`, {
            message: String(refs.wsStashMessage.value ?? ""),
            includeUntracked: Boolean(refs.wsStashIncludeUntracked.checked)
        });
        refs.wsStashMessage.value = "";
        clearSourceStatus(workspaceId);
        toast("Changes stashed.", "success");
        await loadSummary();
    }, actionLockKey("workspace-stash", workspaceId));
}
async function showWorkspaceStash(ref, target) {
    const workspaceId = state.currentWorkspaceId;
    if (!workspaceId)
        return;
    await withLoading(target, async () => {
        const text = await fetchText(`/admin/workspaces/${encodeURIComponent(String(workspaceId))}/git-stashes/show?ref=${encodeURIComponent(String(ref))}`);
        setOutput(`Stash ${ref}`, text || "No stash diff.");
    }, actionLockKey("workspace-stash-show", workspaceId, ref));
}
async function popWorkspaceStash(ref, target) {
    const workspaceId = state.currentWorkspaceId;
    if (!workspaceId)
        return;
    if (!(await confirmAction({ title: `Pop ${ref}?`, message: "This applies the stash to the workspace and removes it from the stash list. Conflicts may require manual resolution.", confirmLabel: "Pop stash", tone: "danger" })))
        return;
    await withLoading(target, async () => {
        const result = await postJson(`/admin/workspaces/${encodeURIComponent(String(workspaceId))}/git-stashes/pop`, { ref });
        setOutput(`Popped ${ref}`, result.output ?? "");
        clearSourceStatus(workspaceId);
        toast("Stash popped.", "success");
        await loadSummary();
    }, actionLockKey("workspace-stash-pop", workspaceId, ref));
}
async function dropWorkspaceStash(ref, target) {
    const workspaceId = state.currentWorkspaceId;
    if (!workspaceId)
        return;
    if (!(await confirmAction({ title: `Drop ${ref}?`, message: "This permanently removes the stash entry without applying it.", confirmLabel: "Drop stash", tone: "danger" })))
        return;
    await withLoading(target, async () => {
        const result = await postJson(`/admin/workspaces/${encodeURIComponent(String(workspaceId))}/git-stashes/drop`, { ref });
        setOutput(`Dropped ${ref}`, result.output ?? "");
        clearSourceStatus(workspaceId);
        toast("Stash dropped.", "success");
        await loadSummary();
    }, actionLockKey("workspace-stash-drop", workspaceId, ref));
}
function renderWorkspaceProfile(workspace) {
    refs.wsRuntimeImage.value = String(workspace.runtimeImage ?? "");
    const imagePresets = runtimeImagePresetOptions();
    refs.wsRuntimeImageOptions.replaceChildren(...imagePresets.map((preset) => option(preset.image, preset.label)));
    refs.wsImagePresets.replaceChildren(...imagePresets.map((preset) => item([
        row([
            titleLine(preset.label, [workspace.runtimeImage === preset.image ? badge("selected", "ok") : null]),
            actionButton("Use", () => {
                refs.wsRuntimeImage.value = preset.image;
                toast("Image preset applied. Save profile to keep it.", "success");
            }, "primary")
        ]),
        meta(`${preset.description} - ${preset.image}`)
    ])));
    refs.wsNetworkPolicy.value = String(workspace.networkPolicy ?? "dev");
    refs.wsRuntimeEnv.value = formatEnvLines(workspace.runtimeEnv ?? {});
    refs.wsSetupPackages.value = (workspace.setupPackages ?? []).join("\n");
    refs.wsSetupSecrets.value = (workspace.setupSecretNames ?? []).join("\n");
    const selected = new Set(workspace.setupPackagePresets ?? []);
    const packagePresets = setupPackagePresetOptions();
    refs.wsPackagePresets.replaceChildren(...packagePresets.map((preset) => {
        const input = document.createElement("input");
        input.type = "checkbox";
        input.value = preset.name;
        input.checked = selected.has(preset.name);
        const text = document.createElement("span");
        const packageList = Array.isArray(preset.packages) && preset.packages.length ? ` (${preset.packages.join(", ")})` : "";
        text.append(strong(preset.label), meta(`${preset.description}${packageList}`));
        const wrapper = document.createElement("label");
        wrapper.className = "checkbox-line package-preset";
        wrapper.append(input, text);
        return wrapper;
    }));
    refs.wsProfileDetails.replaceChildren(detail("Runtime", workspace.runtimeProfileStatus === "recreate_required" ? "recreate required" : "applied"), detail("Cache", workspace.setupCacheStatus === "stale" ? "stale - run setup again" : workspace.setupCacheStatus ?? "empty"), detail("Stale Reason", workspace.setupCacheStaleReason ?? "not stale"));
    renderWorkspaceRuntimeNotice(workspace);
}
function renderWorkspaceRuntimeNotice(workspace) {
    const actions = [];
    if (workspace.setupCacheStatus === "stale") {
        actions.push(actionButton("Run setup", (event) => void runWorkspaceSetup(event), "primary"));
        actions.push(actionButton("Clear cache", (event) => void clearWorkspaceSetupCache(event), "danger"));
    }
    if (workspace.runtimeProfileStatus === "recreate_required") {
        actions.push(actionButton("Recreate runtime", (event) => void recreateWorkspaceRuntime(event), "primary"));
    }
    if (!actions.length) {
        refs.wsProfileNotice.replaceChildren();
        refs.wsProfileNotice.className = "runtime-notice empty";
        return;
    }
    refs.wsProfileNotice.className = "runtime-notice warn";
    refs.wsProfileNotice.replaceChildren(div("runtime-notice-copy", [
        strong(workspace.runtimeProfileStatus === "recreate_required" ? "Runtime profile changed" : "Setup cache is stale"),
        p("meta", workspace.setupCacheStaleReason ?? "Run setup or recreate the runtime so the container matches this profile.")
    ]), div("quick-actions runtime-notice-actions", actions));
}
function renderWorkspaceSecrets(workspace, secrets = null) {
    const entries = Array.isArray(secrets) ? secrets : [];
    refs.wsSecretCount.textContent = secrets === null ? "..." : String(entries.length);
    refs.wsSecretCount.className = `badge ${entries.length ? "ok" : "muted"}`;
    if (secrets === null) {
        refs.wsSecrets.replaceChildren(p("empty", "Loading secrets..."));
        return;
    }
    const setupNames = new Set(workspace.setupSecretNames ?? []);
    refs.wsSecrets.replaceChildren(...entries.map((secret) => item([
        row([
            titleLine(secret.name, [setupNames.has(secret.name) ? badge("setup", "ok") : badge("command", "muted")]),
            actionButton("Delete", (event) => void deleteWorkspaceSecret(secret.name, event.currentTarget), "danger")
        ]),
        meta(`Updated ${secret.updatedAt ? formatDate(secret.updatedAt) : "unknown"}`)
    ])));
    if (!entries.length)
        refs.wsSecrets.append(p("empty", "No workspace secrets yet."));
}
async function ensureWorkspaceSecrets(workspaceId) {
    try {
        const secrets = await fetchJson(`/admin/workspaces/${encodeURIComponent(String(workspaceId))}/secrets`);
        state.workspaceSecrets[workspaceId] = Array.isArray(secrets) ? secrets : [];
        if (state.currentWorkspaceId === workspaceId) {
            const workspace = findWorkspace(workspaceId);
            if (workspace)
                renderWorkspaceSecrets(workspace, state.workspaceSecrets[workspaceId]);
        }
    }
    catch (error) {
        state.workspaceSecrets[workspaceId] = [];
        refs.wsSecrets.replaceChildren(p("empty", errorMessage(error)));
    }
}
async function saveWorkspaceSecret(event) {
    event.preventDefault();
    const workspaceId = state.currentWorkspaceId;
    if (!workspaceId)
        return;
    const name = String(refs.wsSecretName.value ?? "").trim();
    const value = String(refs.wsSecretValue.value ?? "");
    if (!name || !value) {
        toast("Enter a secret name and value.", "warning");
        return;
    }
    await withLoading(event.submitter, async () => {
        await postJson(`/admin/workspaces/${encodeURIComponent(String(workspaceId))}/secrets`, { name, value });
        const workspace = findWorkspace(workspaceId);
        if (workspace && refs.wsSecretSetup.checked && !(workspace.setupSecretNames ?? []).includes(name)) {
            await postJson(`/admin/workspaces/${encodeURIComponent(String(workspaceId))}/profile`, {
                runtimeImage: String(workspace.runtimeImage ?? ""),
                networkPolicy: String(workspace.networkPolicy ?? "dev"),
                runtimeEnv: workspace.runtimeEnv ?? {},
                setupPackagePresets: workspace.setupPackagePresets ?? [],
                setupPackages: workspace.setupPackages ?? [],
                setupSecretNames: [...(workspace.setupSecretNames ?? []), name]
            });
        }
        refs.wsSecretValue.value = "";
        refs.wsSecretSetup.checked = false;
        toast("Secret saved.", "success");
        await loadSummary();
        await ensureWorkspaceSecrets(workspaceId);
    }, actionLockKey("workspace-secret-save", workspaceId, name));
}
async function deleteWorkspaceSecret(name, target) {
    const workspaceId = state.currentWorkspaceId;
    if (!workspaceId)
        return;
    if (!(await confirmAction({ title: `Delete secret ${name}?`, message: "This removes the stored value. Setup references to this secret are removed too.", confirmLabel: "Delete secret", tone: "danger" })))
        return;
    await withLoading(target, async () => {
        await fetchJsonDelete(`/admin/workspaces/${encodeURIComponent(String(workspaceId))}/secrets/${encodeURIComponent(String(name))}`);
        toast("Secret deleted.", "success");
        await loadSummary();
        await ensureWorkspaceSecrets(workspaceId);
    }, actionLockKey("workspace-secret-delete", workspaceId, name));
}
async function saveWorkspaceProfile(event) {
    event.preventDefault();
    const workspaceId = state.currentWorkspaceId;
    if (!workspaceId)
        return;
    await withLoading(event.submitter, async () => {
        await postJson(`/admin/workspaces/${encodeURIComponent(String(workspaceId))}/profile`, {
            runtimeImage: String(refs.wsRuntimeImage.value ?? ""),
            networkPolicy: String(refs.wsNetworkPolicy.value ?? "dev"),
            runtimeEnv: parseEnvLines(String(refs.wsRuntimeEnv.value ?? "")),
            setupPackagePresets: Array.from(refs.wsPackagePresets.querySelectorAll("input:checked")).map((input) => input.value),
            setupPackages: String(refs.wsSetupPackages.value ?? "").split(/\r?\n|,/).map((name) => name.trim()).filter(Boolean),
            setupSecretNames: String(refs.wsSetupSecrets.value ?? "").split(/\r?\n|,/).map((name) => name.trim()).filter(Boolean)
        });
        toast("Runtime profile saved.", "success");
        await loadSummary();
    }, actionLockKey("workspace-profile-save", workspaceId));
}
function renderWorkspaceSetup(workspace) {
    refs.wsSetupScript.value = String(workspace.setupScript ?? "");
    refs.wsSetupEnabled.checked = Boolean(workspace.setupScriptEnabled);
    refs.wsSetupCacheEnabled.checked = workspace.setupCacheEnabled !== false;
    refs.wsSetupTemplates.replaceChildren(...setupScriptTemplateOptions().map((template) => item([
        row([
            titleLine(template.label),
            actionButton("Use", (event) => void applySetupScriptTemplate(template, event.currentTarget), "primary")
        ]),
        meta(template.description),
        code(template.script.split(/\r?\n/)[0] ?? "")
    ])));
    const hasSetup = Boolean(workspace.setupScript || workspace.setupPackagePresets?.length);
    const status = String(workspace.setupLastStatus ?? (hasSetup ? "not run" : "not configured"));
    refs.wsSetupState.textContent = status;
    refs.wsSetupState.className = `badge ${status === "success" ? "ok" : status === "failed" ? "danger" : status === "running" ? "warn" : "muted"}`;
    refs.wsSetupDetails.replaceChildren(detail("Auto Run", workspace.setupScriptEnabled ? "enabled" : "disabled"), detail("Container Cache", `${workspace.setupCacheEnabled === false ? "disabled" : "enabled"} / ${workspace.setupCacheStatus ?? "empty"}`), detail("Runtime Profile", workspace.runtimeProfileStatus === "recreate_required" ? "recreate required" : "applied"), detail("Stale Reason", workspace.setupCacheStaleReason ?? "not stale"), detail("Cache Image", workspace.setupCacheImage ?? "not created yet"), detail("Cache Created", workspace.setupCacheCreatedAt ?? "not created yet"), detail("Last Run", workspace.setupLastRunAt ?? "not run yet"), detail("Exit Code", workspace.setupLastExitCode ?? "not available"), detail("Log", workspace.setupLastLogPath ?? "not available"));
}
async function applySetupScriptTemplate(template, target) {
    const currentScript = String(refs.wsSetupScript.value ?? "");
    if (currentScript.trim() && currentScript !== template.script) {
        const confirmed = await confirmAction({
            title: "Replace setup script?",
            message: "This replaces the script in the editor. Save setup to keep the change.",
            confirmLabel: "Use template"
        });
        if (!confirmed)
            return;
    }
    refs.wsSetupScript.value = template.script;
    refs.wsSetupEnabled.checked = true;
    if (target instanceof HTMLElement)
        target.blur();
    toast("Setup template applied. Save setup to keep it.", "success");
}
function renderWorkspaceMaintenance(workspace) {
    refs.wsMaintenanceScript.value = String(workspace.maintenanceScript ?? "");
    refs.wsMaintenanceEnabled.checked = Boolean(workspace.maintenanceScriptEnabled);
    refs.wsMaintenanceFailurePolicy.value = String(workspace.maintenanceFailurePolicy ?? "continue");
    const hasMaintenance = Boolean(workspace.maintenanceScript);
    const status = String(workspace.maintenanceLastStatus ?? (hasMaintenance ? "not run" : "not configured"));
    refs.wsMaintenanceState.textContent = status;
    refs.wsMaintenanceState.className = `badge ${status === "success" ? "ok" : status === "failed" ? "danger" : status === "running" ? "warn" : "muted"}`;
    refs.wsMaintenanceDetails.replaceChildren(detail("Auto Run", workspace.maintenanceScriptEnabled ? "enabled" : "disabled"), detail("Failure Policy", workspace.maintenanceFailurePolicy === "fail" ? "block command" : "continue command"), detail("Last Run", workspace.maintenanceLastRunAt ?? "not run yet"), detail("Exit Code", workspace.maintenanceLastExitCode ?? "not available"), detail("Log", workspace.maintenanceLastLogPath ?? "not available"));
}
async function saveWorkspaceSetup(event) {
    event.preventDefault();
    const workspaceId = state.currentWorkspaceId;
    if (!workspaceId)
        return;
    await withLoading(event.submitter, async () => {
        await postJson(`/admin/workspaces/${encodeURIComponent(String(workspaceId))}/setup`, {
            enabled: Boolean(refs.wsSetupEnabled.checked),
            cacheEnabled: Boolean(refs.wsSetupCacheEnabled.checked),
            script: String(refs.wsSetupScript.value ?? "")
        });
        toast("Workspace setup saved.", "success");
        await loadSummary();
    }, actionLockKey("workspace-setup-save", workspaceId));
}
async function saveWorkspaceMaintenance(event) {
    event.preventDefault();
    const workspaceId = state.currentWorkspaceId;
    if (!workspaceId)
        return;
    await withLoading(event.submitter, async () => {
        await postJson(`/admin/workspaces/${encodeURIComponent(String(workspaceId))}/maintenance`, {
            enabled: Boolean(refs.wsMaintenanceEnabled.checked),
            failurePolicy: String(refs.wsMaintenanceFailurePolicy.value ?? "continue"),
            script: String(refs.wsMaintenanceScript.value ?? "")
        });
        toast("Workspace maintenance saved.", "success");
        await loadSummary();
    }, actionLockKey("workspace-maintenance-save", workspaceId));
}
async function runWorkspaceMaintenance(event) {
    const workspaceId = state.currentWorkspaceId;
    if (!workspaceId)
        return;
    await withLoading(event.currentTarget, async () => {
        await postJson(`/admin/workspaces/${encodeURIComponent(String(workspaceId))}/maintenance`, {
            enabled: Boolean(refs.wsMaintenanceEnabled.checked),
            failurePolicy: String(refs.wsMaintenanceFailurePolicy.value ?? "continue"),
            script: String(refs.wsMaintenanceScript.value ?? "")
        });
        const result = await postJson(`/admin/workspaces/${encodeURIComponent(String(workspaceId))}/maintenance/run`, {});
        setOutput(`Workspace maintenance exit ${result.exitCode}`, [result.stdout, result.stderr].filter(Boolean).join("\n") || "No output.");
        toast(result.exitCode === 0 ? "Workspace maintenance completed." : "Workspace maintenance failed.", result.exitCode === 0 ? "success" : "error");
        await loadSummary();
    }, actionLockKey("workspace-maintenance-run", workspaceId));
}
async function viewWorkspaceMaintenanceLog(event) {
    const workspaceId = state.currentWorkspaceId;
    if (!workspaceId)
        return;
    await withLoading(event.currentTarget, async () => {
        const result = await fetchJson(`/admin/workspaces/${encodeURIComponent(String(workspaceId))}/maintenance/log`);
        setOutput(result.logPath ? `Workspace maintenance log: ${result.logPath}` : "Workspace maintenance log", String(result.content ?? ""));
    }, actionLockKey("workspace-maintenance-log", workspaceId));
}
async function runWorkspaceSetupDoctor(event) {
    const workspaceId = state.currentWorkspaceId;
    if (!workspaceId)
        return;
    await withLoading(event.currentTarget, async () => {
        const result = await fetchJson(`/admin/workspaces/${encodeURIComponent(String(workspaceId))}/setup/doctor`);
        renderWorkspaceSetupDoctor(result);
        toast(result.checks?.some((check) => check.level === "fail") ? "Setup doctor found failures." : "Setup doctor completed.", result.checks?.some((check) => check.level === "fail") ? "error" : "success");
    }, actionLockKey("workspace-setup-doctor", workspaceId));
}
function renderWorkspaceSetupDoctor(result) {
    const checks = Array.isArray(result?.checks) ? result.checks : [];
    refs.wsSetupDoctor.replaceChildren(...checks.map((check) => item([
        titleLine(check.label, [badge(check.level, check.level === "ok" ? "ok" : check.level === "fail" ? "danger" : "warn")]),
        check.detail ? meta(check.detail) : null
    ])), ...(Array.isArray(result?.nextActions) && result.nextActions.length
        ? [item([titleLine("Next Actions", [badge(String(result.nextActions.length), "warn")]), ...result.nextActions.map((action) => meta(action))])]
        : []));
    if (!checks.length)
        refs.wsSetupDoctor.append(p("empty", "No setup doctor result yet."));
}
async function runWorkspaceSetup(event) {
    const workspaceId = state.currentWorkspaceId;
    if (!workspaceId)
        return;
    await withLoading(event.currentTarget, async () => {
        await postJson(`/admin/workspaces/${encodeURIComponent(String(workspaceId))}/setup`, {
            enabled: Boolean(refs.wsSetupEnabled.checked),
            cacheEnabled: Boolean(refs.wsSetupCacheEnabled.checked),
            script: String(refs.wsSetupScript.value ?? "")
        });
        const result = await postJson(`/admin/workspaces/${encodeURIComponent(String(workspaceId))}/setup/run`, {});
        setOutput(`Workspace setup exit ${result.exitCode}`, [result.stdout, result.stderr].filter(Boolean).join("\n") || "No output.");
        toast(result.exitCode === 0 ? "Workspace setup completed." : "Workspace setup failed. Check setup logs.", result.exitCode === 0 ? "success" : "error");
        await loadSummary();
    }, actionLockKey("workspace-setup-run", workspaceId));
}
async function viewWorkspaceSetupLog(event) {
    const workspaceId = state.currentWorkspaceId;
    if (!workspaceId)
        return;
    await withLoading(event.currentTarget, async () => {
        const result = await fetchJson(`/admin/workspaces/${encodeURIComponent(String(workspaceId))}/setup/log`);
        setOutput(result.logPath ? `Workspace setup log: ${result.logPath}` : "Workspace setup log", String(result.content ?? ""));
    }, actionLockKey("workspace-setup-log", workspaceId));
}
async function clearWorkspaceSetupCache(event) {
    const workspaceId = state.currentWorkspaceId;
    if (!workspaceId)
        return;
    await withLoading(event.currentTarget, async () => {
        await postJson(`/admin/workspaces/${encodeURIComponent(String(workspaceId))}/setup/cache/clear`, {});
        toast("Workspace setup cache cleared.", "success");
        await loadSummary();
    }, actionLockKey("workspace-setup-cache-clear", workspaceId));
}
async function recreateWorkspaceRuntime(event) {
    const workspaceId = state.currentWorkspaceId;
    if (!workspaceId)
        return;
    await withLoading(event.currentTarget, async () => {
        await postJson(`/admin/workspaces/${encodeURIComponent(String(workspaceId))}/recreate`, {});
        toast("Workspace runtime recreated.", "success");
        await loadSummary();
    }, actionLockKey("workspace-runtime-recreate", workspaceId));
}
function renderGithubApp() {
    renderGithubAppConfig(state.githubAppConfig, { refs, setupCloud: setupCloudFromDashboard });
}
function setupCloudFromDashboard() {
    return runGithubCloudSetup({
        getConfig: () => state.githubAppConfig,
        loadGithubAppConfig,
        loadSummary,
        toast,
        setStatus
    });
}
function githubRepoProvider() {
    const cfg = state.githubAppConfig;
    if (cfg?.cloud?.configured)
        return "default";
    if (cfg?.configured)
        return "custom";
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
    }
    catch (error) {
        setStatus(errorMessage(error));
        renderAvailableGithubRepos([], { state: "error", message: errorMessage(error) });
    }
}
function renderAvailableGithubRepos(repos, options) {
    state.githubAppRepos = repos;
    state.githubAppRepoOptions = options;
    renderGithubAvailableRepoPicker({ repos, options, selection: state.githubRepoSelection, queryText: state.githubAppRepoQuery }, githubAvailableRepoDeps());
}
function includedGithubReposByName() {
    return new Map((state.summary?.githubRepos ?? []).map((repo) => [String(repo.fullName).toLowerCase(), repo]));
}
function githubWorkspaceForRepo(repo) {
    const workspaces = state.summary?.workspaces ?? [];
    const matches = workspaces.filter((workspace) => workspace.source?.repoSourceId === repo.id);
    if (!matches.length)
        return null;
    const activeId = state.summary?.activeWorkspace?.id;
    return matches.find((workspace) => workspace.id === activeId) ?? matches[0];
}
async function includeGithubRepos(repos) {
    const uniqueRepos = repos.filter((repo, index, all) => all.findIndex((item) => item.fullName.toLowerCase() === repo.fullName.toLowerCase()) === index);
    if (!uniqueRepos.length)
        return;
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
    }
    catch (error) {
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
    }
    catch (error) {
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
            }
            else {
                toast(`Connection failed: ${result.error}`, "error");
            }
            if (result.ok)
                await discoverGithubRepos();
            setStatus(result.ok ? `GitHub App connected: ${result.appName ?? ""}` : `GitHub App test failed: ${result.error ?? ""}`);
        }, actionLockKey("github-app-test"));
    }
    catch (error) {
        setStatus(errorMessage(error));
        toast(errorMessage(error), "error");
    }
}
async function deleteGithubRepo(repoSourceId) {
    await removeGithubRepoFromRuntime(repoSourceId, { confirmRemoval: true });
}
async function removeGithubRepoFromRuntime(repoSourceId, options = {}) {
    const confirmRemoval = options.confirmRemoval !== false;
    if (confirmRemoval && !(await confirmAction({ title: "Remove repository?", message: "This removes it from the repositories agents can choose from. Existing workspaces stay on disk.", confirmLabel: "Remove repository", tone: "danger" })))
        return;
    try {
        await fetchJsonDelete(`/admin/github/repos/${encodeURIComponent(repoSourceId)}`);
        toast("Repository removed from this runtime.", "success");
        await loadSummary();
        await discoverGithubRepos();
    }
    catch (error) {
        toast(errorMessage(error), "error");
        throw error;
    }
}
async function createWorkspacePrDraft(event) {
    return createWorkspacePrDraftAction(event, prDraftActionDeps());
}
async function publishPrDraft(draftId) {
    return publishPrDraftAction(String(draftId), prDraftActionDeps());
}
async function updatePrDraft(draftId, target) {
    await withLoading(target, async () => {
        const draft = await postJson(`/admin/pr-drafts/${encodeURIComponent(String(draftId))}/update`, {});
        state.selectedPrDraft = draft;
        state.selectedPrDraftLoadingId = null;
        toast("PR draft updated from workspace changes.", "success");
        await loadSummary();
        renderPrDraftDetailPage();
    }, actionLockKey("update-pr", draftId));
}
async function createWorkspace(event) {
    event.preventDefault();
    const button = event.submitter;
    const form = event.currentTarget;
    const formData = new FormData(form);
    const name = formString(formData, "name");
    const projectName = formString(formData, "projectName") || undefined;
    const desiredTemplate = formString(formData, "template") || undefined;
    const existing = findExistingWorkspace(state.summary?.workspaces ?? [], name);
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
        await postAndRefresh("/admin/workspaces", {
            name,
            projectName,
            template: desiredTemplate
        }, "Workspace created.");
    }, actionLockKey("workspace-create", name || "untitled"));
    form.reset();
}
async function switchWorkspace(workspaceId, message) {
    await postJson(`/admin/workspaces/${encodeURIComponent(workspaceId)}/switch`, {});
    await loadSummary();
    if (message)
        toast(message, "info");
}
async function addGithubRepo(event) {
    event.preventDefault();
    const button = event.submitter;
    const form = event.currentTarget;
    const formData = new FormData(form);
    const fullName = formString(formData, "fullName");
    await withLoading(button, async () => {
        await postAndRefresh("/admin/github/repos", {
            fullName,
            targetBranch: formString(formData, "targetBranch") || undefined,
            installationId: formString(formData, "installationId") || undefined,
            cloneUrl: formString(formData, "cloneUrl") || undefined
        }, "GitHub repo source added.");
    }, actionLockKey("github-repo-add", fullName));
    form.reset();
}
async function prepareGithubWorkspace(repoSourceId) {
    const workspace = await postJson(`/admin/github/repos/${encodeURIComponent(repoSourceId)}/workspace`, { authToken: refs.githubAuthToken.value || undefined });
    refs.githubAuthToken.value = "";
    toast("Workspace ready.", "success");
    await loadSummary();
    if (workspace?.id)
        navigate("workspace-detail", workspace.id);
}
async function refreshGithubWorkspace(workspaceId) {
    clearSourceStatus(workspaceId);
    await postAndRefresh(`/admin/github/workspaces/${encodeURIComponent(workspaceId)}/refresh`, { authToken: refs.githubAuthToken.value || undefined }, "GitHub workspace refreshed.");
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
        sessionStorage.setItem("vynodea.approvalSecret", state.approvalSecret);
        toast("Approval password saved for this browser session.", "success");
        await loadSummary();
    }, actionLockKey("approval-secret-save"));
}
async function saveApprovalPolicy(event) {
    event?.preventDefault();
    const riskThreshold = refs.approvalRiskThreshold.value || "never";
    await withLoading(refs.saveApprovalPolicy, async () => {
        await postJson("/admin/approval-policy", { riskThreshold });
        toast("Approval policy saved.", "success");
        await loadSummary();
    }, actionLockKey("approval-policy-save"));
}
async function loadSetupCaches(target = null) {
    const run = async () => {
        const caches = await fetchJson("/admin/setup-caches");
        renderSetupCaches(Array.isArray(caches) ? caches : []);
    };
    if (target)
        await withLoading(target, run, actionLockKey("setup-caches-refresh"));
    else
        await run().catch((error) => renderSetupCaches([], errorMessage(error)));
}
function renderSetupCaches(caches, errorText = "") {
    refs.setupCacheCount.textContent = errorText ? "error" : String(caches.length);
    refs.setupCacheCount.className = `badge ${errorText ? "danger" : caches.length ? "warn" : "ok"}`;
    if (errorText) {
        refs.setupCaches.replaceChildren(p("empty", errorText));
        return;
    }
    refs.setupCaches.replaceChildren(...caches.map((cache) => item([
        row([
            titleLine(cache.workspaceName ?? cache.workspaceId ?? "Orphaned cache", [
                badge(cache.status ?? "unknown", cache.status === "ready" ? "ok" : cache.status === "stale" || cache.status === "orphaned" ? "warn" : "muted"),
                cache.active ? badge("active", "ok") : null
            ]),
            meta(cache.sizeBytes ? formatBytes(Number(cache.sizeBytes)) : "size unknown")
        ]),
        meta(cache.image),
        cache.staleReason ? meta(cache.staleReason) : null,
        cache.createdAt ? meta(`Created ${formatDate(cache.createdAt)}`) : null
    ])));
    if (!caches.length)
        refs.setupCaches.append(p("empty", "No setup cache images found."));
}
async function pruneSetupCaches(mode, target) {
    const confirmed = mode !== "all" || await confirmAction({
        title: "Prune all setup caches?",
        message: "This removes every setup cache image. Workspaces can recreate caches by running setup again.",
        confirmLabel: "Prune all",
        tone: "danger"
    });
    if (!confirmed)
        return;
    await withLoading(target, async () => {
        const result = await postJson("/admin/setup-caches/prune", { mode });
        toast(`Pruned ${result.removed?.length ?? 0} setup cache image${result.removed?.length === 1 ? "" : "s"}.`, "success");
        await loadSummary();
    }, actionLockKey("setup-cache-prune", mode));
}
async function cleanupRuntimeProcesses(target) {
    await withLoading(target, async () => {
        const result = await postJson("/admin/processes/cleanup", {});
        refs.runtimeCleanupState.textContent = "done";
        refs.runtimeCleanupState.className = "badge ok";
        refs.runtimeCleanupResult.replaceChildren(detail("Stopped", String(result.stoppedProcessIds?.length ?? 0)), detail("Marked unknown", String(result.markedUnknownProcessIds?.length ?? 0)), detail("Closed previews", String(result.closedPreviewIds?.length ?? 0)), detail("Still running", String(result.remainingRunningProcessIds?.length ?? 0)));
        toast("Runtime process cleanup completed.", "success");
        await loadSummary();
    }, actionLockKey("runtime-cleanup-processes"));
}
async function loadRuntimeOrphans(target = null) {
    const run = async () => {
        const result = await fetchJson("/admin/runtime-orphans");
        renderRuntimeOrphans(result);
    };
    if (target)
        await withLoading(target, run, actionLockKey("runtime-orphans-list"));
    else
        await run().catch((error) => renderRuntimeOrphans({ resources: [], error: errorMessage(error) }));
}
function renderRuntimeOrphans(result) {
    const resources = Array.isArray(result?.resources) ? result.resources : [];
    const errorText = String(result?.error ?? "");
    refs.runtimeCleanupState.textContent = errorText ? "error" : resources.length ? `${resources.length} orphan${resources.length === 1 ? "" : "s"}` : "clean";
    refs.runtimeCleanupState.className = `badge ${errorText ? "danger" : resources.length ? "warn" : "ok"}`;
    if (errorText) {
        refs.runtimeOrphans.replaceChildren(p("empty", errorText));
        return;
    }
    if (!resources.length) {
        refs.runtimeOrphans.replaceChildren(p("empty", "No orphaned runtime resources found."));
        return;
    }
    refs.runtimeOrphans.replaceChildren(...resources.map((resource) => item([
        row([
            titleLine(String(resource.name ?? "unknown"), [badge(String(resource.type ?? "resource"), resource.type === "container" ? "warn" : "muted")])
        ]),
        meta([resource.workspaceId ? `workspace ${resource.workspaceId}` : "", resource.status ?? ""].filter(Boolean).join(" / ") || "orphaned runtime resource")
    ])));
}
async function pruneRuntimeOrphans(target) {
    if (!(await confirmAction({ title: "Prune orphaned runtime resources?", message: "This removes Docker containers, networks, and volumes that look like they belong to deleted workspaces.", confirmLabel: "Prune orphans", tone: "danger" })))
        return;
    await withLoading(target, async () => {
        const result = await postJson("/admin/runtime-orphans/prune", {});
        renderRuntimeOrphans({ resources: [] });
        refs.runtimeCleanupResult.replaceChildren(detail("Detected orphans", String(result.resources?.length ?? 0)), detail("Removed", String(result.removed?.length ?? 0)));
        toast(`Pruned ${result.removed?.length ?? 0} orphaned runtime resource${result.removed?.length === 1 ? "" : "s"}.`, "success");
        await loadSummary();
    }, actionLockKey("runtime-orphans-prune"));
}
async function serviceAction(service, action) {
    return serviceActionCommand(service, action, workspaceActionDeps());
}
async function loadServiceLogs(service) {
    return loadServiceLogsAction(service, workspaceActionDeps());
}
async function loadProcessLogs(processId) {
    return loadProcessLogsAction(processId, workspaceActionDeps());
}
async function stopProcess(processId) {
    return stopProcessAction(processId, workspaceActionDeps());
}
async function openPreview(event) {
    return openPreviewAction(event, workspaceActionDeps());
}
async function closePreview(previewId) {
    return closePreviewAction(previewId, workspaceActionDeps());
}
async function loadDiff() {
    await withLoading(byId("load-diff"), async () => {
        const text = await fetchText("/admin/diff");
        setOutput("Active workspace git diff.", text || "No diff in the active workspace.");
    });
}
async function loadWorkspaceDiff() {
    return workspaceGitActions.loadWorkspaceDiff(workspaceGitActionDeps());
}
async function openPrDraftDetails(draftId) {
    navigate("pr-draft-detail", null, null, String(draftId));
}
async function deletePrDraft(draftId, target) {
    const draft = state.selectedPrDraft ?? (state.summary?.prDrafts ?? []).find((item) => item.id === draftId);
    const workspaceId = draft?.workspaceId ?? state.currentWorkspaceId;
    const title = draft?.title ? ` "${draft.title}"` : "";
    if (!(await confirmAction({ title: `Delete PR draft${title}?`, message: "This removes the local draft and stored diff. Published pull requests are not affected.", confirmLabel: "Delete draft", tone: "danger" }))) {
        return;
    }
    await withLoading(target, async () => {
        await fetchJsonDelete(`/admin/pr-drafts/${encodeURIComponent(String(draftId))}`);
        toast("PR draft deleted.", "success");
        if (state.selectedPrDraftId === draftId) {
            clearPrDraftDetails();
        }
        await loadSummary();
        if (state.currentScreen === "pr-draft-detail") {
            if (workspaceId) {
                navigate("workspace-detail", workspaceId, "review");
            }
            else {
                navigate("workspaces");
            }
        }
        else if (state.currentScreen === "workspace-detail") {
            renderWorkspaceDetail();
        }
    }, actionLockKey("delete-pr", draftId));
}
function renderPrDraftDetailPage() {
    const draftId = String(state.selectedPrDraftId);
    if (!state.selectedPrDraftId) {
        refs.wsPrDetail.replaceChildren(p("empty", "PR draft not found."));
        return;
    }
    const summaryDraft = (state.summary?.prDrafts ?? []).find((draft) => draft.id === draftId) ?? { id: draftId };
    renderWsPrDraftDetail(summaryDraft, workspacePanelDeps());
    void ensurePrDraftDetails(draftId);
}
async function ensurePrDraftDetails(draftId) {
    if (state.selectedPrDraft?.id === draftId || state.selectedPrDraftLoadingId === draftId) {
        return;
    }
    state.selectedPrDraftLoadingId = draftId;
    renderPrDraftDetailPage();
    try {
        const draft = await fetchJson(`/admin/pr-drafts/${encodeURIComponent(draftId)}`);
        if (state.selectedPrDraftId !== draftId)
            return;
        state.selectedPrDraft = draft;
        state.selectedPrDraftLoadingId = null;
        renderPrDraftDetailPage();
    }
    catch (error) {
        if (state.selectedPrDraftId !== draftId)
            return;
        state.selectedPrDraft = { id: draftId, loadError: errorMessage(error) };
        state.selectedPrDraftLoadingId = null;
        renderPrDraftDetailPage();
        toast(errorMessage(error), "error");
    }
}
function clearPrDraftDetails() {
    state.selectedPrDraftId = null;
    state.selectedPrDraft = null;
    state.selectedPrDraftLoadingId = null;
}
function openPrDraftList() {
    const draft = state.selectedPrDraft ?? (state.summary?.prDrafts ?? []).find((item) => item.id === state.selectedPrDraftId);
    const workspaceId = draft?.workspaceId ?? state.currentWorkspaceId;
    if (workspaceId) {
        navigate("workspace-detail", workspaceId, "review");
    }
    else {
        navigate("workspaces");
    }
}
async function postAndRefresh(url, body, successMessage) {
    try {
        await postJson(url, body);
        toast(successMessage, "success");
        await loadSummary();
    }
    catch (error) {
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
async function copyText(value) {
    return copyTextValue(String(value));
}
function setOutput(subtitle, content) {
    setOutputValue({ outputSubtitle: refs.outputSubtitle, output: refs.output }, subtitle, content);
}
function setStatus(text) {
    setStatusValue({ status: refs.status }, text);
}
function toast(message, type = "info") {
    showToast(message, type);
}
async function withLoading(target, asyncFn, actionKey) {
    return runWithLoading(state.pendingActions, target, asyncFn, actionKey);
}
//# sourceMappingURL=app.js.map