import { fetchJson, fetchJsonDelete, fetchText, postJson, type JsonBody } from "./api.js";
import { localMcpUrl, preferredClientUrl, remoteMcpUrl } from "./clientUrls.js";
import { renderAudit, renderRecentAudit } from "./audit.js";
import { renderApprovals } from "./approvals.js";
import { renderWorkspaceDiff } from "./diffViewer.js";
import { badge, byId, checkIcon, code, detail, div, eventElement, formString, item, linkButton, meta, p, row, span, stat, titleLine } from "./dom.js";
import { errorMessage, formatBytes, formatDate, pluralize, riskTone, statusBadgeClass, statusTone } from "./format.js";
import { renderGithubAppConfig } from "./githubAppConfig.js";
import { setupCloudFromDashboard as runGithubCloudSetup } from "./githubCloudSetup.js";
import { renderAvailableGithubRepos as renderGithubAvailableRepoPicker } from "./githubAvailableRepos.js";
import { renderGithubIncludedRepos } from "./githubIncludedRepos.js";
import { filterGithubRepos, normalizeSearchQuery } from "./githubFilters.js";
import { renderGitTab as renderWorkspaceGitTab } from "./gitTab.js";
import { createRuntimeProfilePanel } from "./runtimeProfilePanel.js";
import * as workspaceGitActions from "./workspaceGitActions.js";
import * as gitStashActions from "./gitStashActions.js";
import * as maintenanceActions from "./maintenanceActions.js";
import * as githubAppActions from "./githubAppActions.js";
import * as githubBranchActions from "./githubBranchActions.js";
import * as cacheOrphanActions from "./cacheOrphanActions.js";
import { deleteWorkspace as deleteWorkspaceAction, renderWorkspaceDangerZone, type WorkspaceDeleteDeps } from "./workspaceDeleteActions.js";
import { actionLockKey, confirmAction, copyText as copyTextValue, setOutput as setOutputValue, setStatus as setStatusValue, toast as showToast, withLoading as runWithLoading } from "./uiState.js";
import { createWorkspacePrDraft as createWorkspacePrDraftAction, prefillPrDraftForm as prefillPrDraftFormAction, publishPrDraft as publishPrDraftAction } from "./prDraftActions.js";
import { renderClientSetup, renderOverviewActions, renderSetup, renderStats } from "./overview.js";
import { activateWorkspaceTab, navigate, parseHash, populateWorkspaceSidebar, updateGlobalSidebarActive } from "./router.js";
import type { OverviewRenderDeps } from "./overview.js";
import type { ApprovalRenderDeps } from "./approvals.js";
import type { GithubAvailableReposDeps } from "./githubAvailableRepos.js";
import type { GithubIncludedReposDeps } from "./githubIncludedRepos.js";
import type { RuntimeProfilePanelRefs, RuntimeProfilePanelState, RuntimeProfilePanelWorkspace } from "./runtimeProfilePanel.js";
import { closePreview as closePreviewAction, loadProcessLogs as loadProcessLogsAction, loadServiceLogs as loadServiceLogsAction, openPreview as openPreviewAction, serviceAction as serviceActionCommand, stopProcess as stopProcessAction } from "./workspaceActions.js";
import type { WorkspaceActionDeps } from "./workspaceActions.js";
import type { WorkspaceGitActionDeps } from "./workspaceGitActions.js";
import type { WorkspacePanelDeps } from "./workspacePanels.js";
import type { WorkspaceRenderDeps } from "./workspaces.js";
import { renderOpenWorkspaceCard, renderTemplates, renderWorkspaces } from "./workspaces.js";
import { findExistingWorkspace } from "./workspaceIdentity.js";
import { renderWsGithubSource, renderWsPrDraftDetail, renderWsPrDrafts, renderWsPreviews, renderWsProcesses, renderWsServices } from "./workspacePanels.js";
import type { ButtonLike, DomChild, JsonRecord, LoadingTarget, RouteScreen } from "./types.js";

const state: JsonRecord = {
  summary: null,
  approvalSecret: sessionStorage.getItem("vynodea.approvalSecret") ?? "",
  currentScreen: "overview",
  routeWorkspaceId: null,
  currentTab: "overview",
  selectedPrDraftId: null,
  selectedPrDraft: null,
  selectedPrDraftLoadingId: null,
  githubAppConfig: null,
  githubRepoSelection: new Set(),
  githubRepoBranchSelections: {},
  githubRepoBranchStates: {},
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

const SCREENS = ["overview", "workspaces", "workspace-detail", "pr-draft-detail", "github", "audit", "settings"];
const WORKSPACE_TABS = ["overview", "logs", "review", "connections", "git"];

const refs: JsonRecord = {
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
  openWorkspaceCard: byId("open-workspace-card"),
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

const runtimeProfilePanel = createRuntimeProfilePanel({
  refs: refs as unknown as RuntimeProfilePanelRefs,
  state: state as unknown as RuntimeProfilePanelState,
  loadSummary,
  ensureWorkspaceSecrets,
  findWorkspace,
  actionLockKey,
  toast,
  setOutput,
  withLoading
});
function overviewDeps(): OverviewRenderDeps {
  return { refs, navigate, preferredClientUrl, localMcpUrl, remoteMcpUrl, pluralize, copyText, toast };
}

function workspaceRenderDeps(): WorkspaceRenderDeps {
  return { refs, workspaceSearch: state.workspaceSearch, navigate, withLoading, actionLockKey, postAndRefresh, refreshGithubWorkspace, deleteWorkspace: (workspace, target) => deleteWorkspaceAction(workspace, target ?? null, workspaceDeleteDeps()) };
}

function approvalRenderDeps(): ApprovalRenderDeps {
  return {
    refs,
    passwordReady: Boolean(state.summary?.runtime?.approvalRespondEnabled),
    navigate,
    withLoading,
    actionLockKey,
    respondApproval: (approvalId: string, decision: "approved" | "denied") => postAndRefresh(`/admin/approvals/${encodeURIComponent(approvalId)}/respond`, { decision, secret: refs.approvalSecret.value }, `Approval ${decision}.`)
  };
}

function workspacePanelDeps(): WorkspacePanelDeps {
  return {
    refs,
    workspaceId: state.routeWorkspaceId,
    withLoading,
    actionLockKey,
    loadProcessLogs: (processId) => loadProcessLogsAction(processId, workspaceActionDeps()),
    stopProcess: (processId) => stopProcessAction(processId, workspaceActionDeps()),
    serviceAction: (service, action) => serviceActionCommand(service, action, workspaceActionDeps()),
    loadServiceLogs: (service) => loadServiceLogsAction(service, workspaceActionDeps()),
    closePreview: (previewId) => closePreviewAction(previewId, workspaceActionDeps()),
    openPrDraftDetails: (draftId) => Promise.resolve(navigate("pr-draft-detail", null, null, String(draftId))),
    publishPrDraft: (draftId) => publishPrDraftAction(String(draftId), prDraftActionDeps()),
    updatePrDraft: async (draftId: string, target?: LoadingTarget) => {
      await withLoading(target ?? null, async () => {
        const draft = await postJson(`/admin/pr-drafts/${encodeURIComponent(String(draftId))}/update`, {});
        state.selectedPrDraft = draft;
        state.selectedPrDraftLoadingId = null;
        toast("PR draft updated from workspace changes.", "success");
        await loadSummary();
        renderPrDraftDetailPage();
      }, actionLockKey("update-pr", draftId));
    },
    deletePrDraft: async (draftId: string, target?: LoadingTarget) => {
      const draft = state.selectedPrDraft ?? (state.summary?.prDrafts ?? []).find((item: JsonRecord) => item.id === draftId);
      const workspaceId = draft?.workspaceId ?? state.routeWorkspaceId;
      const title = draft?.title ? ` "${draft.title}"` : "";
      if (!(await confirmAction({ title: `Delete PR draft${title}?`, message: "This removes the local draft and stored diff. Published pull requests are not affected.", confirmLabel: "Delete draft", tone: "danger" }))) {
        return;
      }
      await withLoading(target ?? null, async () => {
        await fetchJsonDelete(`/admin/pr-drafts/${encodeURIComponent(String(draftId))}`);
        toast("PR draft deleted.", "success");
        if (state.selectedPrDraftId === draftId) {
          clearPrDraftDetails();
        }
        await loadSummary();
        if (state.currentScreen === "pr-draft-detail") {
          if (workspaceId) {
            navigate("workspace-detail", workspaceId, "review");
          } else {
            navigate("workspaces");
          }
        } else if (state.currentScreen === "workspace-detail") {
          renderWorkspaceDetail();
        }
      }, actionLockKey("delete-pr", draftId));
    },
    openPrDraftList,
    selectedPrDraftId: state.selectedPrDraftId,
    selectedPrDraft: state.selectedPrDraft,
    selectedPrDraftLoadingId: state.selectedPrDraftLoadingId,
    renderPrDraftDiff: (draft: JsonRecord, target: HTMLElement) => renderWorkspaceDiff(String(draft.diff ?? ""), {
      target,
      workspaceId: draft.workspaceId ?? state.routeWorkspaceId,
      copyText,
      fetchText,
      toast
    })
  };
}

function workspaceActionDeps(): WorkspaceActionDeps {
  return { workspaceId: state.routeWorkspaceId, postAndRefresh, setOutput, navigate, withLoading, actionLockKey };
}

function workspaceDeleteDeps(): WorkspaceDeleteDeps {
  return { actionLockKey, clearPrDraftDetails, clearSourceStatus, confirmAction, loadSummary, navigate, state, toast, withLoading };
}

function prDraftActionDeps() {
  return {
    routeWorkspaceId: state.routeWorkspaceId,
    withLoading,
    toast,
    loadSummary,
    renderWorkspaceDetail
  };
}

function workspaceGitActionDeps(): WorkspaceGitActionDeps {
  return {
    routeWorkspaceId: state.routeWorkspaceId,
    refs,
    withLoading,
    actionLockKey,
    postAndRefresh,
    toast,
    renderGitTab,
    renderWorkspaceDiff: (text: string) => renderWorkspaceDiff(text, {
      target: refs.wsDiffOutput,
      workspaceId: state.routeWorkspaceId,
      copyText,
      fetchText,
      toast
    }),
    clearSourceStatus
  };
}

function gitStashDeps(): gitStashActions.GitStashActionDeps {
  return {
    routeWorkspaceId: state.routeWorkspaceId,
    refs,
    withLoading,
    actionLockKey,
    toast,
    loadSummary,
    setOutput,
    confirmAction,
    clearSourceStatus,
    saveWorkspaceStash: (event) => gitStashActions.saveWorkspaceStash(event, gitStashDeps()),
    showWorkspaceStash: (ref, target) => gitStashActions.showWorkspaceStash(ref, target, gitStashDeps()),
    popWorkspaceStash: (ref, target) => gitStashActions.popWorkspaceStash(ref, target, gitStashDeps()),
    dropWorkspaceStash: (ref, target) => gitStashActions.dropWorkspaceStash(ref, target, gitStashDeps()),
  };
}

function maintenanceActionDeps(): maintenanceActions.MaintenanceActionDeps {
  return {
    routeWorkspaceId: state.routeWorkspaceId,
    refs,
    withLoading,
    actionLockKey,
    toast,
    loadSummary,
    setOutput
  };
}

function cacheOrphanDeps(): cacheOrphanActions.CacheOrphanActionDeps {
  return {
    refs,
    withLoading,
    actionLockKey,
    confirmAction,
    toast,
    loadSummary
  };
}

function githubIncludedRepoDeps(): GithubIncludedReposDeps {
  return {
    refs,
    queryText: state.githubIncludedRepoQuery,
    navigate,
    withLoading,
    actionLockKey,
    workspaceForRepo: (repo: JsonRecord, targetBranch?: string) => githubAppActions.githubWorkspaceForRepo(repo, githubAppActionDeps(), targetBranch),
    selectedBranch: (repo) => githubBranchActions.selectedGithubRepoBranch(repo, githubBranchActionDeps()),
    setSelectedBranch: (repoSourceId, branch) => githubBranchActions.setSelectedGithubRepoBranch(repoSourceId, branch, githubBranchActionDeps()),
    branchState: (repoSourceId: string) => state.githubRepoBranchStates[repoSourceId],
    loadBranches: (repoSourceId, target) => githubBranchActions.loadGithubRepoBranches(repoSourceId, target ?? null, githubBranchActionDeps()),
    prepareWorkspace: (repoSourceId, targetBranch) => githubAppActions.prepareGithubWorkspace(repoSourceId, targetBranch, githubAppActionDeps()),
    deleteRepo: (repoSourceId: string) => githubAppActions.deleteGithubRepo(repoSourceId, githubAppActionDeps())
  };
}

function githubAppActionDeps(): githubAppActions.GithubAppActionDeps {
  return {
    state,
    refs,
    withLoading,
    actionLockKey,
    toast,
    loadSummary,
    navigate,
    setStatus,
    confirmAction,
    errorMessage,
    loadGithubAppConfig,
    githubAvailableRepoDeps
  };
}

function githubAvailableRepoDeps(): GithubAvailableReposDeps {
  return {
    refs,
    includedReposByName: () => githubAppActions.includedGithubReposByName(githubAppActionDeps()),
    workspaceForRepo: (repo: JsonRecord, targetBranch?: string) => githubAppActions.githubWorkspaceForRepo(repo, githubAppActionDeps(), targetBranch),
    navigate,
    withLoading,
    actionLockKey,
    includeRepos: (repos: JsonRecord[]) => githubAppActions.includeGithubRepos(repos, githubAppActionDeps()),
    prepareWorkspace: (repoSourceId, targetBranch) => githubAppActions.prepareGithubWorkspace(repoSourceId, targetBranch, githubAppActionDeps()),
    deleteRepo: (repoSourceId: string) => githubAppActions.deleteGithubRepo(repoSourceId, githubAppActionDeps()),
    rerender: () => githubAppActions.renderAvailableGithubRepos(state.githubAppRepos, state.githubAppRepoOptions, githubAppActionDeps())
  };
}

function githubBranchActionDeps(): githubBranchActions.GithubBranchActionDeps {
  return {
    state,
    refs,
    withLoading,
    actionLockKey,
    toast,
    errorMessage,
    renderGithubRepos
  };
}

function renderGithubRepos(): void {
  renderGithubIncludedRepos(state.summary?.githubRepos ?? [], state.summary?.githubStatus, githubIncludedRepoDeps());
  githubAppActions.renderAvailableGithubRepos(state.githubAppRepos, state.githubAppRepoOptions, githubAppActionDeps());
}

// Global event listeners
refs.refresh.addEventListener("click", () => void loadSummary());
refs.copyMcp.addEventListener("click", () => void copyMcpUrl());
refs.workspaceForm.addEventListener("submit", (event: Event) => void createWorkspace(event as SubmitEvent));
refs.workspaceSearch?.addEventListener("input", () => {
  state.workspaceSearch = (refs.workspaceSearch as HTMLInputElement).value;
  renderWorkspaces(state.summary?.workspaces ?? [], findWorkspace(state.routeWorkspaceId), workspaceRenderDeps());
});

// Toggle workspace create form
byId("toggle-workspace-form")?.addEventListener("click", () => {
  const group = document.getElementById("workspace-form-group") as HTMLDetailsElement | null;
  if (group) {
    group.open = !group.open;
    if (group.open) {
      const nameInput = group.querySelector<HTMLInputElement>('input[name="name"]');
      nameInput?.focus();
    }
  }
});

// Mobile bottom nav active state
function updateMobileNav(screen: string): void {
  document.querySelectorAll<HTMLElement>(".mobile-bottom-nav .mobile-nav-item").forEach((item) => {
    item.classList.toggle("active", item.dataset.screen === screen);
  });
}
refs.githubRepoForm.addEventListener("submit", (event: Event) => void addGithubRepo(event as SubmitEvent));
refs.githubTokenForm.addEventListener("submit", (event: Event) => event.preventDefault());
refs.githubAppRepoSearch?.addEventListener("input", () => {
  state.githubAppRepoQuery = (refs.githubAppRepoSearch as HTMLInputElement).value;
  githubAppActions.renderAvailableGithubRepos(state.githubAppRepos, state.githubAppRepoOptions, githubAppActionDeps());
});
refs.githubIncludedRepoSearch?.addEventListener("input", () => {
  state.githubIncludedRepoQuery = (refs.githubIncludedRepoSearch as HTMLInputElement).value;
  renderGithubIncludedRepos(state.summary?.githubRepos ?? [], state.summary?.githubStatus, githubIncludedRepoDeps());
});
refs.auditResultFilter?.addEventListener("change", () => {
  state.auditResultFilter = (refs.auditResultFilter as HTMLSelectElement).value;
  renderAudit(filteredAuditEntries(state.summary?.audit ?? []), { refs });
});
refs.auditToolFilter?.addEventListener("input", () => {
  state.auditToolFilter = (refs.auditToolFilter as HTMLInputElement).value;
  renderAudit(filteredAuditEntries(state.summary?.audit ?? []), { refs });
});
refs.wsPreviewForm.addEventListener("submit", (event: Event) => void openPreviewAction(event as SubmitEvent, workspaceActionDeps()));
refs.approvalSecretForm.addEventListener("submit", (event: Event) => void saveApprovalSecret(event));
refs.approvalPolicyForm.addEventListener("submit", (event: Event) => void saveApprovalPolicy(event));
refs.approvalSecret.value = state.approvalSecret;
refs.settingsLoadDiff?.addEventListener("click", () => void loadDiff());
refs.refreshSetupCaches?.addEventListener("click", (event: Event) => void cacheOrphanActions.loadSetupCaches(event.currentTarget, cacheOrphanDeps()));
refs.pruneSetupCaches?.addEventListener("click", (event: Event) => void cacheOrphanActions.pruneSetupCaches("stale", event.currentTarget, cacheOrphanDeps()));
refs.pruneAllSetupCaches?.addEventListener("click", (event: Event) => void cacheOrphanActions.pruneSetupCaches("all", event.currentTarget, cacheOrphanDeps()));
refs.cleanupProcesses?.addEventListener("click", (event: Event) => void cacheOrphanActions.cleanupRuntimeProcesses(event.currentTarget, cacheOrphanDeps()));
refs.cleanupStaleCaches?.addEventListener("click", (event: Event) => void cacheOrphanActions.pruneSetupCaches("stale", event.currentTarget, cacheOrphanDeps()));
refs.refreshRuntimeOrphans?.addEventListener("click", (event: Event) => void cacheOrphanActions.loadRuntimeOrphans(event.currentTarget, cacheOrphanDeps()));
refs.pruneRuntimeOrphans?.addEventListener("click", (event: Event) => void cacheOrphanActions.pruneRuntimeOrphans(event.currentTarget, cacheOrphanDeps()));
refs.wsLoadDiff?.addEventListener("click", () => void workspaceGitActions.loadWorkspaceDiff(workspaceGitActionDeps()));

// Git tab actions
refs.wsCommitForm?.addEventListener("submit", (event: Event) => void workspaceGitActions.commitWorkspace(event as SubmitEvent, workspaceGitActionDeps()));
byId("ws-commit-all")?.addEventListener("click", () => void workspaceGitActions.commitAllWorkspace(workspaceGitActionDeps()));
byId("ws-refresh-origin")?.addEventListener("click", () => void workspaceGitActions.refreshOriginWorkspace(workspaceGitActionDeps()));
refs.wsProfileForm?.addEventListener("submit", (event: Event) => void runtimeProfilePanel.saveWorkspaceProfile(event as SubmitEvent));
refs.wsSecretForm?.addEventListener("submit", (event: Event) => void runtimeProfilePanel.saveWorkspaceSecret(event as SubmitEvent));
refs.wsSetupForm?.addEventListener("submit", (event: Event) => void runtimeProfilePanel.saveWorkspaceSetup(event as SubmitEvent));
refs.wsMaintenanceForm?.addEventListener("submit", (event: Event) => void maintenanceActions.saveWorkspaceMaintenance(event as SubmitEvent, maintenanceActionDeps()));
refs.wsStashForm?.addEventListener("submit", (event: Event) => void gitStashActions.saveWorkspaceStash(event as SubmitEvent, gitStashDeps()));
refs.wsRunSetup?.addEventListener("click", (event: Event) => void runtimeProfilePanel.runWorkspaceSetup(event));
refs.wsViewSetupLog?.addEventListener("click", (event: Event) => void runtimeProfilePanel.viewWorkspaceSetupLog(event));
refs.wsClearSetupCache?.addEventListener("click", (event: Event) => void runtimeProfilePanel.clearWorkspaceSetupCache(event));
refs.wsRecreateRuntime?.addEventListener("click", (event: Event) => void runtimeProfilePanel.recreateWorkspaceRuntime(event));
refs.wsRunMaintenance?.addEventListener("click", (event: Event) => void maintenanceActions.runWorkspaceMaintenance(event as MouseEvent, maintenanceActionDeps()));
refs.wsViewMaintenanceLog?.addEventListener("click", (event: Event) => void maintenanceActions.viewWorkspaceMaintenanceLog(event as MouseEvent, maintenanceActionDeps()));
refs.wsRunSetupDoctor?.addEventListener("click", (event: Event) => void runtimeProfilePanel.runWorkspaceSetupDoctor(event));

// GitHub App config
refs.saveGithubApp?.addEventListener("click", () => void githubAppActions.saveGithubAppConfig(githubAppActionDeps()));
refs.testGithubApp?.addEventListener("click", () => void githubAppActions.testGithubAppConfig(githubAppActionDeps()));

// Workspace PR Draft form
byId("ws-pr-draft-form")?.addEventListener("submit", (event: Event) => void createWorkspacePrDraftAction(event as SubmitEvent, prDraftActionDeps()));

byId("overview-stop-processes")?.addEventListener("click", async () => {
  const running = state.summary?.processes?.filter((p: JsonRecord) => p.status === "running") ?? [];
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
document.querySelectorAll<HTMLElement>("#global-sidebar .nav-link").forEach((link) => {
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
  const tab = eventElement(e)?.closest<HTMLElement>(".ws-tab");
  if (!tab) return;
  e.preventDefault();
  if (state.routeWorkspaceId) {
    navigate("workspace-detail", state.routeWorkspaceId, tab.dataset.tab);
  }
});

// Back link in workspace sidebar
document.querySelector(".back-link")?.addEventListener("click", (e) => {
  e.preventDefault();
  navigate("workspaces");
});

// Command box copy
for (const box of document.querySelectorAll<HTMLElement>(".command-box code")) {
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
  state.routeWorkspaceId = route.workspaceId;
  state.currentTab = route.tab || "overview";
  if (route.screen === "pr-draft-detail") {
    state.selectedPrDraftId = route.detailId;
    if (route.detailId !== previousPrDraftId) {
      state.selectedPrDraft = null;
      state.selectedPrDraftLoadingId = null;
    }
    if (!route.detailId) clearPrDraftDetails();
  } else {
    clearPrDraftDetails();
  }

  for (const screen of SCREENS) {
    const el = document.getElementById(`screen-${screen}`);
    if (el) el.classList.toggle("active", screen === route.screen);
  }

  if (route.screen === "workspace-detail") {
    refs.globalSidebar.classList.add("hidden");
    refs.workspaceSidebar.classList.remove("hidden");
    renderWorkspaceSidebar();
    activateWorkspaceTab(state.currentTab);
    renderWorkspaceDetail();
    updateMobileNav("workspaces");
  } else if (route.screen === "pr-draft-detail") {
    refs.globalSidebar.classList.remove("hidden");
    refs.workspaceSidebar.classList.add("hidden");
    updateGlobalSidebarActive(route.screen);
    updateMobileNav("workspaces");
    renderPrDraftDetailPage();
    const content = document.getElementById("screen-content");
    if (content) content.focus();
  } else {
    refs.globalSidebar.classList.remove("hidden");
    refs.workspaceSidebar.classList.add("hidden");
    updateGlobalSidebarActive(route.screen);
    updateMobileNav(route.screen);
    const content = document.getElementById("screen-content");
    if (content) content.focus();
  }
}

function renderWorkspaceSidebar() {
  populateWorkspaceSidebar(findWorkspace(state.routeWorkspaceId), {
    wsDetailName: refs.wsDetailName,
    wsDetailStatus: refs.wsDetailStatus,
    wsDetailMark: refs.wsDetailMark
  });
}

function findWorkspace(id: string | null | undefined): RuntimeProfilePanelWorkspace | undefined {
  return state.summary?.workspaces?.find((w: JsonRecord) => w.id === id) as RuntimeProfilePanelWorkspace | undefined;
}

async function ensureWorkspaceSecrets(workspaceId: string): Promise<void> {
  try {
    const secrets = await fetchJson(`/admin/workspaces/${encodeURIComponent(String(workspaceId))}/secrets`);
    state.workspaceSecrets[workspaceId] = Array.isArray(secrets) ? secrets : [];
    if (state.routeWorkspaceId === workspaceId) {
      const workspace = findWorkspace(workspaceId);
      if (workspace) runtimeProfilePanel.renderWorkspaceSecrets(workspace, state.workspaceSecrets[workspaceId]);
    }
  } catch (error) {
    state.workspaceSecrets[workspaceId] = [];
    refs.wsSecrets.replaceChildren(p("empty", errorMessage(error)));
  }
}

// Dark mode
function initTheme(): void {
  const stored = localStorage.getItem("vynodea-theme");
  const prefersDark = window.matchMedia("(prefers-color-scheme: dark)").matches;
  const theme = stored ?? (prefersDark ? "dark" : "light");
  document.documentElement.setAttribute("data-theme", theme);
  updateThemeToggle(theme);
}

function toggleTheme(): void {
  const current = document.documentElement.getAttribute("data-theme") ?? "light";
  const next = current === "dark" ? "light" : "dark";
  document.documentElement.setAttribute("data-theme", next);
  localStorage.setItem("vynodea-theme", next);
  updateThemeToggle(next);
}

function updateThemeToggle(theme: string): void {
  const btn = document.getElementById("theme-toggle");
  if (btn) {
    btn.textContent = theme === "dark" ? "☀️" : "🌙";
    btn.setAttribute("aria-label", theme === "dark" ? "Switch to light mode" : "Switch to dark mode");
  }
}

document.getElementById("theme-toggle")?.addEventListener("click", toggleTheme);
initTheme();

// Boot
applyRoute();
try {
  await loadSummary();
  await loadGithubAppConfig();
} catch (error) {
  const content = document.getElementById("screen-content");
  if (content) {
    const errorDiv = document.createElement("div");
    errorDiv.className = "error-state";
    const heading = document.createElement("strong");
    heading.textContent = "Something went wrong";
    const message = document.createElement("p");
    message.textContent = errorMessage(error);
    const reloadButton = document.createElement("button");
    reloadButton.type = "button";
    reloadButton.className = "btn-primary";
    reloadButton.textContent = "Reload";
    reloadButton.addEventListener("click", () => location.reload());
    errorDiv.append(heading, message, reloadButton);
    content.prepend(errorDiv);
  }
}

async function loadSummary(): Promise<void> {
  setStatus("Checking runtime state...");
  try {
    const summary = await fetchJson<JsonRecord>("/admin/summary");
    state.summary = summary;
    try {
      renderAll(summary);
    } catch (renderError) {
      console.error("[dashboard] render error:", renderError);
      toast("A display error occurred. Some panels may not be up to date.", "warning");
    }
    await Promise.all([cacheOrphanActions.loadSetupCaches(null, cacheOrphanDeps()), cacheOrphanActions.loadRuntimeOrphans(null, cacheOrphanDeps())]);
    const workspaceCount = summary.workspaces?.length ?? 0;
    const repoCount = summary.githubRepos?.length ?? 0;
    const pending = summary.pendingApprovals ?? 0;
    setStatus(
      `${pluralize(workspaceCount, "workspace", "workspaces")} · ${pluralize(pending, "pending approval", "pending approvals")}`
    );
    updateCopyMcpButton();
  } catch (error) {
    setStatus(errorMessage(error));
    toast(errorMessage(error), "error");
  }
}

async function loadGithubAppConfig(): Promise<void> {
  try {
    state.githubAppConfig = await fetchJson("/admin/github/app-config");
    githubAppActions.renderGithubApp(githubAppActionDeps());
    await githubAppActions.discoverGithubRepos(githubAppActionDeps());
  } catch {
    state.githubAppConfig = null;
    githubAppActions.renderAvailableGithubRepos([], { state: "error", message: "GitHub status could not be checked." }, githubAppActionDeps());
  }
}

async function refreshGithubScreen(): Promise<void> {
  await Promise.all([loadSummary(), loadGithubAppConfig()]);
}

function renderAll(summary: JsonRecord): void {
  const overview = overviewDeps();
  const routeWorkspace = findWorkspace(state.routeWorkspaceId);
  const routeSummary = { ...summary, routeWorkspace };
  renderStats(routeSummary, overview);
  renderOverviewActions(routeSummary, overview);
  renderSetup(routeSummary, overview);
  renderClientSetup(routeSummary, overview);
  renderTemplates(summary.templates ?? [], { refs });
  renderWorkspaces(summary.workspaces ?? [], routeWorkspace, workspaceRenderDeps());
  const workspaceDeps = workspaceRenderDeps();
  (workspaceDeps.refs as any)._allWorkspaces = summary.workspaces ?? [];
  renderOpenWorkspaceCard(routeWorkspace, workspaceDeps);
  renderRecentAudit(summary.audit ?? [], { refs });
  renderApprovals(summary.approvals ?? [], approvalRenderDeps());
  refs.approvalRiskThreshold.value = String(summary.runtime?.approvalRiskThreshold ?? "never");
  renderGithubIncludedRepos(summary.githubRepos ?? [], summary.githubStatus, githubIncludedRepoDeps());
  renderAudit(filteredAuditEntries(summary.audit ?? []), { refs });

  if (state.currentScreen === "workspace-detail") {
    renderWorkspaceSidebar();
    renderWorkspaceDetail();
  } else if (state.currentScreen === "pr-draft-detail") {
    renderPrDraftDetailPage();
  }
}

function filteredAuditEntries(entries: JsonRecord[]): JsonRecord[] {
  const result = String(state.auditResultFilter ?? "");
  const tool = String(state.auditToolFilter ?? "").trim().toLowerCase();
  return entries
    .filter((entry: JsonRecord) => (result ? entry.result === result : true))
    .filter((entry: JsonRecord) => (tool ? String(entry.tool ?? "").toLowerCase().includes(tool) || String(entry.error ?? "").toLowerCase().includes(tool) : true));
}

function renderWorkspaceDetail() {
  const workspace = findWorkspace(state.routeWorkspaceId);
  if (!workspace) {
    refs.wsInfo.replaceChildren(div("empty", ["Workspace not found."]));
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
  refs.wsInfo.replaceChildren(...infoRows, renderWorkspaceDangerZone(workspace, workspaceDeleteDeps()));
  runtimeProfilePanel.renderWorkspaceProfile(workspace);
  runtimeProfilePanel.renderWorkspaceSecrets(workspace, state.workspaceSecrets?.[workspace.id]);
  void ensureWorkspaceSecrets(workspace.id);
  runtimeProfilePanel.renderWorkspaceSetup(workspace);
  maintenanceActions.renderWorkspaceMaintenance(workspace, maintenanceActionDeps());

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
  const drafts = (state.summary?.prDrafts ?? []).filter((d: JsonRecord) => d.workspaceId === workspace.id);
  renderWsPrDrafts(drafts, workspacePanelDeps());
  prefillPrDraftFormAction(workspace);

  // Hide PR form if workspace has no source repo
  const prForm = byId("ws-pr-draft-form")?.closest("section");
  if (prForm) {
    prForm.style.display = workspace.source ? "" : "none";
  }

  // Connections tab: GitHub source
  renderWsGithubSource(workspace, workspacePanelDeps(), state.workspaceSourceStatuses?.[workspace.id]);
  renderWsGithubSource({ ...workspace }, { ...workspacePanelDeps(), refs: { ...refs, wsGithubSource: refs.wsSourceSummary } }, state.workspaceSourceStatuses?.[workspace.id]);
  gitStashActions.renderWorkspaceStashes(workspace, state.workspaceSourceStatuses?.[workspace.id], gitStashDeps());
  void ensureWorkspaceSourceStatus(workspace.id);

  // Git tab
  void renderGitTab(workspace.id);
}

async function renderGitTab(workspaceId: string | null | undefined): Promise<void> {
  return renderWorkspaceGitTab(String(workspaceId), { currentTab: state.currentTab, refs });
}

async function ensureWorkspaceSourceStatus(workspaceId: string): Promise<void> {
  const workspace = findWorkspace(workspaceId);
  if (!workspace) return;
  try {
    const status = await fetchJson<JsonRecord>(`/admin/workspaces/${encodeURIComponent(String(workspaceId))}/source-status`);
    state.workspaceSourceStatuses[workspaceId] = status;
    if (state.routeWorkspaceId === workspaceId) {
      renderWsGithubSource(workspace, workspacePanelDeps(), status);
      renderWsGithubSource({ ...workspace }, { ...workspacePanelDeps(), refs: { ...refs, wsGithubSource: refs.wsSourceSummary } }, status);
      gitStashActions.renderWorkspaceStashes(workspace, status, gitStashDeps());
    }
  } catch (error) {
    state.workspaceSourceStatuses[workspaceId] = { recommendedNextAction: errorMessage(error) };
    if (state.routeWorkspaceId === workspaceId) gitStashActions.renderWorkspaceStashes(workspace, state.workspaceSourceStatuses[workspaceId], gitStashDeps());
  }
}

function clearSourceStatus(workspaceId: string | null | undefined): void {
  if (!workspaceId) return;
  delete state.workspaceSourceStatuses[String(workspaceId)];
}

async function createWorkspace(event: SubmitEvent): Promise<void> {
  event.preventDefault();
  const button = event.submitter;
  const form = event.currentTarget as HTMLFormElement;
  const formData = new FormData(form);
  const name = formString(formData, "name");
  const projectName = formString(formData, "projectName") || undefined;
  const desiredTemplate = formString(formData, "template") || undefined;
  const existing = findExistingWorkspace(state.summary?.workspaces ?? [], name);
  if (existing) {
    await withLoading(button, async () => {
      await loadSummary();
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

async function addGithubRepo(event: SubmitEvent): Promise<void> {
  event.preventDefault();
  const button = event.submitter;
  const form = event.currentTarget as HTMLFormElement;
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

async function refreshGithubWorkspace(workspaceId: string): Promise<void> {
  clearSourceStatus(workspaceId);
  await postAndRefresh(
    `/admin/github/workspaces/${encodeURIComponent(workspaceId)}/refresh`,
    { authToken: refs.githubAuthToken.value || undefined },
    "GitHub workspace refreshed."
  );
  refs.githubAuthToken.value = "";
}

async function saveApprovalSecret(event?: Event): Promise<void> {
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

async function saveApprovalPolicy(event?: Event): Promise<void> {
  event?.preventDefault();
  const riskThreshold = refs.approvalRiskThreshold.value || "never";
  await withLoading(refs.saveApprovalPolicy, async () => {
    await postJson("/admin/approval-policy", { riskThreshold });
    toast("Approval policy saved.", "success");
    await loadSummary();
  }, actionLockKey("approval-policy-save"));
}

async function loadDiff(): Promise<void> {
  await withLoading(byId("load-diff"), async () => {
    if (!state.routeWorkspaceId) throw new Error("Open a workspace route before loading a diff.");
    const text = await fetchText(`/admin/diff?workspaceId=${encodeURIComponent(String(state.routeWorkspaceId))}`);
    setOutput("Workspace git diff.", text || "No diff in the workspace.");
  });
}

function renderPrDraftDetailPage(): void {
  const draftId = String(state.selectedPrDraftId);
  if (!state.selectedPrDraftId) {
    refs.wsPrDetail.replaceChildren(p("empty", "PR draft not found."));
    return;
  }
  const summaryDraft = (state.summary?.prDrafts ?? []).find((draft: JsonRecord) => draft.id === draftId) ?? { id: draftId };
  renderWsPrDraftDetail(summaryDraft, workspacePanelDeps());
  void ensurePrDraftDetails(draftId);
}

async function ensurePrDraftDetails(draftId: string): Promise<void> {
  if (state.selectedPrDraft?.id === draftId || state.selectedPrDraftLoadingId === draftId) {
    return;
  }
  state.selectedPrDraftLoadingId = draftId;
  renderPrDraftDetailPage();
  try {
    const draft = await fetchJson<JsonRecord>(`/admin/pr-drafts/${encodeURIComponent(draftId)}`);
    if (state.selectedPrDraftId !== draftId) return;
    state.selectedPrDraft = draft;
    state.selectedPrDraftLoadingId = null;
    renderPrDraftDetailPage();
  } catch (error) {
    if (state.selectedPrDraftId !== draftId) return;
    state.selectedPrDraft = { id: draftId, loadError: errorMessage(error) };
    state.selectedPrDraftLoadingId = null;
    renderPrDraftDetailPage();
    toast(errorMessage(error), "error");
  }
}

function clearPrDraftDetails(): void {
  state.selectedPrDraftId = null;
  state.selectedPrDraft = null;
  state.selectedPrDraftLoadingId = null;
}

function openPrDraftList(): void {
  const draft = state.selectedPrDraft ?? (state.summary?.prDrafts ?? []).find((item: JsonRecord) => item.id === state.selectedPrDraftId);
  const workspaceId = draft?.workspaceId ?? state.routeWorkspaceId;
  if (workspaceId) {
    navigate("workspace-detail", workspaceId, "review");
  } else {
    navigate("workspaces");
  }
}

async function postAndRefresh(url: string, body: unknown = {}, successMessage = "Done."): Promise<void> {
  try {
    await postJson(url, body as JsonBody);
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

async function copyText(value: unknown): Promise<void> {
  return copyTextValue(String(value));
}

function setOutput(subtitle: unknown, content: unknown) {
  setOutputValue({ outputSubtitle: refs.outputSubtitle, output: refs.output }, subtitle, content);
}

function setStatus(text: unknown): void {
  setStatusValue({ status: refs.status }, text);
}

function toast(message: string, type = "info") {
  showToast(message, type);
}

async function withLoading(target: LoadingTarget, asyncFn: () => Promise<unknown>, actionKey?: string) {
  return runWithLoading(state.pendingActions, target, asyncFn, actionKey);
}
