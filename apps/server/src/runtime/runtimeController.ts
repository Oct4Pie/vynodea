// SPDX-License-Identifier: Apache-2.0
import crypto from "node:crypto";
import {
  type Approval,
  type ApprovalMode,
  type BypassGrant,
  type PermissionMode,
  type PermissionRule,
  type RuleEffect,
  type RuleTool,
  type WorkspaceAccess,
  type WorkspaceCheckpoint,
  type GitHubRepoSource,
  type JsonObject,
  type ManagedProcess,
  type Preview,
  type ExecInput,
  type ExecResult,
  type AgentPresence,
  type RuntimeImagePreset,
  type RuntimeOrphanCleanupResult,
  type RuntimeProviderName,
  type PullRequestDraft,
  type RuntimeProviderCapability,
  type SecretMetadata,
  type Service,
  type SetupCacheEntry,
  type SetupPackagePreset,
  type SetupScriptTemplate,
  type Workspace,
  type WorkspaceSetupDoctor,
  type WorkspaceSourceStatus,
  type WorkspaceSnapshot
} from "@vynodea/shared";
import type { RuntimeConfig } from "../config.js";
import { createNoopLogger, type Logger } from "../logging/logger.js";
import { StateStore } from "./stateStore.js";
import { SecretsStore } from "./secretsStore.js";
import { BrowserSessionManager } from "./browserSession.js";
import { hasRuntimeProviderRegistry, type RunningProcess, type RuntimeProvider } from "./types.js";
import { type WorkspaceStorageStatus } from "./storage.js";

import { WorkspaceManager } from "./managers/workspaceManager.js";
import { GitManager, type GitHubRuntimeStatus } from "./managers/gitManager.js";
import { FSManager } from "./managers/fsManager.js";
import { ProcessManager } from "./managers/processManager.js";
import { SecretManager } from "./managers/secretManager.js";
import { ApprovalManager } from "./managers/approvalManager.js";
import { ServiceManager } from "./managers/serviceManager.js";
import { BrowserManager } from "./managers/browserManager.js";
import { TaskManager } from "./managers/taskManager.js";
import { PermissionManager } from "./managers/permissionManager.js";
import { CheckpointManager } from "./managers/checkpointManager.js";
import { BypassManager, type BypassLock } from "./managers/bypassManager.js";
import { AgentManager } from "./managers/agentManager.js";
import { AppManager } from "./managers/appManager.js";
import { setDataHome } from "../policy/permissions.js";
import type { AccessUpdate, OpenFolderInput } from "./managers/workspace/folder.js";
import type { TemplateMetadata } from "./templateMetadata.js";
import type { WorkspaceLog, WorkspaceLogInput } from "./managers/workspace/profile.js";
import type { ClippedText } from "./helpers/text.js";

export class RuntimeController {
  public readonly store: StateStore;
  public readonly secrets: SecretsStore;
  public readonly runningProcesses = new Map<string, RunningProcess>();
  public readonly browser = new BrowserSessionManager();
  public readonly githubWorkspacePreparationLocks = new Map<string, Promise<Workspace>>();
  public readonly workspaceCreationLocks = new Map<string, Promise<Workspace>>();
  // Marks process rows this controller holds the child for. Other runtimes may share the database.
  public readonly owner = `${process.pid}:${crypto.randomUUID().slice(0, 8)}`;

  public readonly workspace: WorkspaceManager;
  public readonly workspaces: WorkspaceManager;
  public readonly git: GitManager;
  public readonly fs: FSManager;
  public readonly process: ProcessManager;
  public readonly secret: SecretManager;
  public readonly approval: ApprovalManager;
  public readonly service: ServiceManager;
  public readonly browserManager: BrowserManager;
  public readonly taskManager: TaskManager;
  public readonly permissions: PermissionManager;
  public readonly checkpoints: CheckpointManager;
  public readonly bypass: BypassManager;
  public readonly agents: AgentManager;
  public readonly apps: AppManager;

  constructor(
    public readonly config: RuntimeConfig,
    public readonly provider: RuntimeProvider,
    public readonly logger: Logger = createNoopLogger()
  ) {
    setDataHome(config.dataDir);
    this.store = new StateStore(config.dbPath);
    this.secrets = new SecretsStore(config.secretsPath);

    this.workspace = new WorkspaceManager(this);
    this.workspaces = this.workspace;
    this.git = new GitManager(this);
    this.fs = new FSManager(this);
    this.process = new ProcessManager(this);
    this.secret = new SecretManager(this);
    this.approval = new ApprovalManager(this);
    this.service = new ServiceManager(this);
    this.browserManager = new BrowserManager(this);
    this.taskManager = new TaskManager(this);
    this.permissions = new PermissionManager(this);
    this.checkpoints = new CheckpointManager(this);
    this.bypass = new BypassManager(this);
    this.agents = new AgentManager(this);
    this.apps = new AppManager(this);
  }

  async openFolder(input: OpenFolderInput): Promise<Workspace & { reused?: boolean }> {
    return this.workspace.folder.openFolder(input);
  }

  async updateWorkspaceAccess(input: AccessUpdate): Promise<Workspace> {
    return this.workspace.folder.updateAccess(input);
  }

  async workspaceAccess(workspaceId?: string): Promise<WorkspaceAccess> {
    return this.workspace.folder.access(workspaceId);
  }

  async listCheckpoints(input: { workspaceId?: string } = {}): Promise<WorkspaceCheckpoint[]> {
    return this.workspace.folder.checkpoints(input);
  }

  async createCheckpoint(input: { workspaceId?: string } = {}): Promise<WorkspaceCheckpoint> {
    return this.workspace.folder.createCheckpoint(input);
  }

  async restoreCheckpoint(input: { workspaceId?: string; checkpointId: string; approvalId?: string }): Promise<{ checkpoint: WorkspaceCheckpoint; restoredFiles: string[]; removedFiles: string[]; before?: string; note?: string }> {
    return this.workspace.folder.restoreCheckpoint(input);
  }

  async enableBypass(input: { workspaceId?: string; forMs?: number; password?: string }): Promise<Workspace> {
    return this.bypass.enable(input);
  }

  async disableBypass(input: { workspaceId?: string }): Promise<Workspace> {
    return this.bypass.disable(input);
  }

  async enableRuntimeBypass(input: { forMs?: number; password?: string }): Promise<BypassGrant> {
    return this.bypass.enableRuntime(input);
  }

  async policyIntegrity(): Promise<{ ok: boolean; problems: string[] }> {
    return this.bypass.integrity();
  }

  async resealPolicy(password?: string): Promise<void> {
    return this.bypass.reseal(password);
  }

  async bypassLock(): Promise<BypassLock | undefined> {
    return this.bypass.lockState();
  }

  async lockBypass(input: { password?: string; source: string }): Promise<BypassLock> {
    return this.bypass.lock(input);
  }

  async unlockBypass(input: { password?: string }): Promise<void> {
    return this.bypass.unlock(input);
  }

  async keepDefaultDenies(): Promise<boolean> {
    return this.bypass.keepDefaultDenies();
  }

  async setKeepDefaultDenies(keep: boolean): Promise<boolean> {
    return this.bypass.setKeepDefaultDenies(keep);
  }

  async allowedRoots(): Promise<string[]> {
    return this.permissions.allowedRoots();
  }

  async addAllowedRoot(dir: string): Promise<string[]> {
    return this.permissions.addAllowedRoot(dir);
  }

  async removeAllowedRoot(dir: string): Promise<string[]> {
    return this.permissions.removeAllowedRoot(dir);
  }

  async listRules(): Promise<PermissionRule[]> {
    return this.permissions.listRules();
  }

  async addRule(input: { effect: RuleEffect; tool: RuleTool; pattern: string; workspaceId?: string }): Promise<PermissionRule> {
    return this.permissions.addRule(input);
  }

  async removeRule(ruleId: string): Promise<PermissionRule> {
    return this.permissions.removeRule(ruleId);
  }

  async listWorkspaces(): Promise<Workspace[]> {
    return this.workspace.listWorkspaces();
  }

  async workspaceAttachmentStatus(): Promise<JsonObject> {
    return this.workspace.workspaceAttachmentStatus();
  }

  // Only MCP sessions attach, so outside one there is nothing to detach.
  async detachWorkspace(): Promise<JsonObject> {
    return this.workspace.workspaceAttachmentStatus();
  }

  async runtimeCapabilities(): Promise<RuntimeProviderCapability[]> {
    if (hasRuntimeProviderRegistry(this.provider)) {
      return this.provider.runtimeCapabilities();
    }
    return [];
  }

  async createWorkspace(input: { name: string; projectName?: string; template?: string; runtimeProvider?: RuntimeProviderName; permissionMode?: PermissionMode; approvalMode?: ApprovalMode; approvalId?: string }): Promise<Workspace> {
    return this.workspace.createWorkspace(input);
  }

  async listTemplates(): Promise<TemplateMetadata[]> {
    return this.workspace.listTemplates();
  }

  async attachWorkspace(workspaceIdOrName: string): Promise<Workspace> {
    return this.workspace.attachWorkspace(workspaceIdOrName);
  }

  async startWorkspace(workspaceId?: string): Promise<Workspace> {
    return this.workspace.startWorkspace(workspaceId);
  }

  async stopWorkspace(workspaceId?: string): Promise<Workspace> {
    return this.workspace.stopWorkspace(workspaceId);
  }

  async status(workspaceId?: string): Promise<Workspace> {
    return this.workspace.status(workspaceId);
  }

  async networkStatus(workspaceId?: string): Promise<{ workspaceId: string; policy: Workspace["networkPolicy"]; status: Workspace["status"] }> {
    return this.workspace.networkStatus(workspaceId);
  }

  async sourceStatus(input: { workspaceId?: string } = {}): Promise<WorkspaceSourceStatus> {
    return this.workspace.sourceStatus(input);
  }

  async setNetworkPolicy(input: { policy: Workspace["networkPolicy"]; workspaceId?: string; approvalId?: string }): Promise<Workspace> {
    return this.workspace.setNetworkPolicy(input);
  }

  async updateWorkspaceProfile(input: {
    workspaceId?: string;
    runtimeProvider?: RuntimeProviderName;
    permissionMode?: PermissionMode;
    approvalMode?: ApprovalMode;
    runtimeImage?: string;
    runtimeEnv?: Record<string, string>;
    networkPolicy?: Workspace["networkPolicy"];
    setupPackagePresets?: string[];
    setupPackages?: string[];
    setupSecretNames?: string[];
    approvalId?: string;
  }): Promise<Workspace> {
    return this.workspace.updateWorkspaceProfile(input);
  }

  async archiveWorkspace(input: { workspaceId?: string; approvalId?: string }): Promise<Workspace> {
    return this.workspace.archiveWorkspace(input);
  }

  async snapshots(input: { workspaceId?: string } = {}): Promise<WorkspaceSnapshot[]> {
    return this.workspace.snapshots(input);
  }

  async storageStatus(input: { workspaceId?: string } = {}): Promise<WorkspaceStorageStatus> {
    return this.workspace.storageStatus(input);
  }

  async createSnapshot(input: { workspaceId?: string; label?: string } = {}): Promise<WorkspaceSnapshot> {
    return this.workspace.createSnapshot(input);
  }

  async restoreSnapshot(input: { workspaceId?: string; snapshotId?: string; approvalId?: string }): Promise<{ workspace: Workspace; snapshot: WorkspaceSnapshot }> {
    return this.workspace.restoreSnapshot(input);
  }

  async deleteWorkspace(input: { workspaceId?: string; approvalId?: string }): Promise<{ deletedWorkspaceId: string }> {
    return this.workspace.deleteWorkspace(input);
  }

  async updateWorkspaceSetup(input: { workspaceId?: string; script: string; enabled?: boolean; cacheEnabled?: boolean }): Promise<Workspace> {
    return this.workspace.updateWorkspaceSetup(input);
  }

  async updateWorkspaceMaintenance(input: { workspaceId?: string; script: string; enabled?: boolean; failurePolicy?: "continue" | "fail" }): Promise<Workspace> {
    return this.workspace.updateWorkspaceMaintenance(input);
  }

  async runWorkspaceSetup(input: { workspaceId?: string; force?: boolean } = {}): Promise<ExecResult & { workspaceId: string; skipped?: boolean; logPath?: string }> {
    return this.workspace.runWorkspaceSetup(input);
  }

  async runWorkspaceMaintenance(input: { workspaceId?: string; force?: boolean } = {}): Promise<ExecResult & { workspaceId: string; skipped?: boolean; logPath?: string }> {
    return this.workspace.runWorkspaceMaintenance(input);
  }

  async workspaceSetupLog(input: WorkspaceLogInput = {}): Promise<WorkspaceLog> {
    return this.workspace.workspaceSetupLog(input);
  }

  async workspaceMaintenanceLog(input: WorkspaceLogInput = {}): Promise<WorkspaceLog> {
    return this.workspace.workspaceMaintenanceLog(input);
  }

  async workspaceSetupDoctor(input: { workspaceId?: string } = {}): Promise<WorkspaceSetupDoctor> {
    return this.workspace.workspaceSetupDoctor(input);
  }

  async clearWorkspaceSetupCache(input: { workspaceId?: string } = {}): Promise<Workspace> {
    return this.workspace.clearWorkspaceSetupCache(input);
  }

  async listWorkspaceSetupCaches(): Promise<SetupCacheEntry[]> {
    return this.workspace.listWorkspaceSetupCaches();
  }

  listSetupPackagePresets(): SetupPackagePreset[] {
    return this.workspace.listSetupPackagePresets();
  }

  listRuntimeImagePresets(): RuntimeImagePreset[] {
    return this.workspace.listRuntimeImagePresets();
  }

  listSetupScriptTemplates(): SetupScriptTemplate[] {
    return this.workspace.listSetupScriptTemplates();
  }

  async pruneWorkspaceSetupCaches(input: { mode?: "stale" | "all" } = {}): Promise<{ removed: SetupCacheEntry[]; mode: "stale" | "all" }> {
    return this.workspace.pruneWorkspaceSetupCaches(input);
  }

  async listRuntimeOrphanResources(): Promise<RuntimeOrphanCleanupResult> {
    return this.workspace.listRuntimeOrphanResources();
  }

  async pruneRuntimeOrphanResources(): Promise<RuntimeOrphanCleanupResult> {
    return this.workspace.pruneRuntimeOrphanResources();
  }

  async recreateWorkspace(input: { workspaceId?: string } = {}): Promise<Workspace> {
    return this.workspace.recreateWorkspace(input);
  }

  async detectDependencies(input: { workspaceId?: string } = {}): Promise<{ packageManager: string; evidence: string[]; availableOnPath: boolean; recommendedCommand?: string; scripts?: string[]; knownIssues?: string[] }> {
    return this.workspace.detectDependencies(input);
  }

  async installDependencies(input: { packageManager?: string; approvalId?: string; workspaceId?: string } = {}): Promise<ExecResult> {
    return this.workspace.installDependencies(input);
  }

  async addDependency(input: { name: string; dev?: boolean; packageManager?: string; approvalId?: string; workspaceId?: string }): Promise<ExecResult> {
    return this.workspace.addDependency(input);
  }

  async runPackageScript(input: { script: string; packageManager?: string; args?: string[]; approvalId?: string; workspaceId?: string }): Promise<ExecResult> {
    return this.workspace.runPackageScript(input);
  }

  async readFile(input: { path: string; maxBytes?: number; startLine?: number; endLine?: number; workspaceId?: string; approvalId?: string }): Promise<ClippedText> {
    return this.fs.readFile(input);
  }

  async saveToolOutput(input: { content: string; prefix?: string; extension?: string; workspaceId?: string }): Promise<{ path: string; bytes: number }> {
    return this.fs.saveToolOutput(input);
  }

  async readWorkspaceFile(workspaceId: string, filePath: string, maxBytes = 500_000): Promise<string> {
    return this.fs.readWorkspaceFile(workspaceId, filePath, maxBytes);
  }

  async listDirectory(workspaceId: string, dirPath: string): Promise<Array<{ name: string; path: string; size: number; isDirectory: boolean }>> {
    return this.fs.listDirectory(workspaceId, dirPath);
  }

  async attachFile(input: { path: string; maxBytes?: number; workspaceId?: string; approvalId?: string }): Promise<JsonObject> {
    return this.fs.attachFile(input);
  }

  async writeFile(input: { path: string; content: string; workspaceId?: string; approvalId?: string }): Promise<string> {
    return this.fs.writeFile(input);
  }

  async patchFile(input: { path: string; oldText: string; newText: string; workspaceId?: string; approvalId?: string }): Promise<string> {
    return this.fs.patchFile(input);
  }

  async replaceLines(input: { path: string; startLine: number; endLine: number; content: string; workspaceId?: string; approvalId?: string }): Promise<string> {
    return this.fs.replaceLines(input);
  }

  async patchRegex(input: { path: string; pattern: string; replacement: string; flags?: string; workspaceId?: string; approvalId?: string }): Promise<string> {
    return this.fs.patchRegex(input);
  }

  async insertAround(input: { path: string; pattern: string; content: string; position: "before" | "after"; literal?: boolean; workspaceId?: string; approvalId?: string }): Promise<string> {
    return this.fs.insertAround(input);
  }

  async applyPatch(input: { patch: string; workspaceId?: string; approvalId?: string }): Promise<string> {
    return this.fs.applyPatch(input);
  }

  async moveFile(input: { from: string; to: string; workspaceId?: string; approvalId?: string }): Promise<string> {
    return this.fs.moveFile(input);
  }

  async deleteFile(input: { path: string; recursive?: boolean; approvalId?: string; workspaceId?: string }): Promise<string> {
    return this.fs.deleteFile(input);
  }

  async statFile(input: { path: string; workspaceId?: string }): Promise<JsonObject> {
    return this.fs.statFile(input);
  }

  async tree(input: { path?: string; maxEntries?: number; includeIgnored?: boolean; workspaceId?: string }): Promise<string[]> {
    return this.fs.tree(input);
  }

  async search(input: { query: string; path?: string; maxResults?: number; timeoutMs?: number; includeIgnored?: boolean; literal?: boolean; workspaceId?: string }): Promise<string> {
    return this.fs.search(input);
  }

  async exec(input: Omit<ExecInput, "workspaceId"> & { workspaceId?: string }): Promise<ExecResult> {
    return this.process.exec(input);
  }

  async startProcess(input: Omit<ExecInput, "workspaceId"> & { workspaceId?: string }): Promise<ManagedProcess> {
    return this.process.startProcess(input);
  }

  async listProcesses(input: { workspaceId?: string; all?: boolean } = {}): Promise<ManagedProcess[]> {
    return this.process.listProcesses(input);
  }

  async processLogs(input: { processId: string; maxBytes?: number; workspaceId?: string; saveTruncated?: boolean }): Promise<ClippedText> {
    return this.process.processLogs(input);
  }

  async stopProcess(input: { processId: string; workspaceId?: string }): Promise<ManagedProcess> {
    return this.process.stopProcess(input);
  }

  async cleanupProcesses(input: { processId?: string; workspaceId?: string } = {}): Promise<JsonObject> {
    return this.process.cleanupProcesses(input);
  }

  async listSecrets(input: { workspaceId?: string } = {}): Promise<SecretMetadata[]> {
    return this.secret.listSecrets(input);
  }

  async setSecret(input: { workspaceId?: string; name: string; value: string; approvalId?: string }): Promise<SecretMetadata> {
    return this.secret.setSecret(input);
  }

  async deleteSecret(input: { workspaceId?: string; name: string; approvalId?: string }): Promise<{ ok: true; workspaceId: string; name: string; removed: boolean }> {
    return this.secret.deleteSecret(input);
  }

  async useSecret(input: {
    workspaceId?: string;
    name: string;
    envName?: string;
    cmd: string;
    cwd?: string;
    timeoutMs?: number;
    maxOutputBytes?: number;
    service?: string;
    approvalId?: string;
  }): Promise<ExecResult & { usedSecrets: string[] }> {
    return this.secret.useSecret(input);
  }

  async listServices(input: { workspaceId?: string } = {}): Promise<Service[]> {
    return this.service.listServices(input);
  }

  async startService(input: { workspaceId?: string; service?: string }): Promise<Service[]> {
    return this.service.startService(input);
  }

  async stopService(input: { workspaceId?: string; service?: string }): Promise<Service[]> {
    return this.service.stopService(input);
  }

  async serviceLogs(input: { workspaceId?: string; service?: string; tail?: number }): Promise<string> {
    return this.service.serviceLogs(input);
  }

  async restartService(input: { workspaceId?: string; service?: string }): Promise<Service[]> {
    return this.service.restartService(input);
  }

  async listPreviews(input: { workspaceId?: string; probeTimeoutMs?: number } = {}): Promise<Preview[]> {
    return this.service.listPreviews(input);
  }

  async openPreview(input: { port: number; workspaceId?: string }): Promise<Preview> {
    return this.service.openPreview(input);
  }

  async closePreview(input: { previewId?: string; port?: number; workspaceId?: string }): Promise<Preview> {
    return this.service.closePreview(input);
  }

  async verifyPreview(input: { port?: number; previewId?: string; timeoutMs?: number; workspaceId?: string } = {}): Promise<JsonObject> {
    return this.service.verifyPreview(input);
  }

  async portStatus(input: { port: number; timeoutMs?: number; workspaceId?: string }): Promise<JsonObject> {
    return this.service.portStatus(input);
  }

  async detectDevServer(input: { timeoutMs?: number; workspaceId?: string } = {}): Promise<JsonObject> {
    return this.service.detectDevServer(input);
  }

  async browserOpen(input: { url?: string; port?: number; previewId?: string; width?: number; height?: number; timeoutMs?: number; workspaceId?: string } = {}): Promise<JsonObject> {
    return this.browserManager.browserOpen(input);
  }

  async browserNavigate(input: { url: string; timeoutMs?: number; workspaceId?: string }): Promise<JsonObject> {
    return this.browserManager.browserNavigate(input);
  }

  async browserSnapshot(input: { maxChars?: number; workspaceId?: string } = {}): Promise<JsonObject> {
    return this.browserManager.browserSnapshot(input);
  }

  async browserScreenshot(input: { fullPage?: boolean; attach?: boolean; maxBytes?: number; saveToRepo?: boolean; path?: string; workspaceId?: string } = {}): Promise<JsonObject> {
    return this.browserManager.browserScreenshot(input);
  }

  async browserConsole(input: { level?: string; maxEntries?: number; workspaceId?: string } = {}): Promise<JsonObject> {
    return this.browserManager.browserConsole(input);
  }

  async browserNetwork(input: { failedOnly?: boolean; maxEntries?: number; workspaceId?: string } = {}): Promise<JsonObject> {
    return this.browserManager.browserNetwork(input);
  }

  async browserClick(input: { selector?: string; text?: string; timeoutMs?: number; workspaceId?: string }): Promise<JsonObject> {
    return this.browserManager.browserClick(input);
  }

  async browserType(input: { selector: string; text: string; submit?: boolean; timeoutMs?: number; workspaceId?: string }): Promise<JsonObject> {
    return this.browserManager.browserType(input);
  }

  async browserClose(input: { workspaceId?: string } = {}): Promise<JsonObject> {
    return this.browserManager.browserClose(input);
  }

  async browserEvaluate(input: { expression: string; timeoutMs?: number; workspaceId?: string }): Promise<JsonObject> {
    return this.browserManager.browserEvaluate(input);
  }

  async taskCreate(input: { workspaceId?: string; title: string; description?: string; status?: "todo" | "in_progress" | "done" }): Promise<import("./managers/taskManager.js").Task> {
    return this.taskManager.create(input);
  }

  async taskList(input: { workspaceId?: string; status?: "todo" | "in_progress" | "done" }): Promise<import("./managers/taskManager.js").Task[]> {
    return this.taskManager.list(input);
  }

  async taskUpdate(input: { workspaceId?: string; taskId: string; title?: string; description?: string; status?: "todo" | "in_progress" | "done" }): Promise<import("./managers/taskManager.js").Task> {
    return this.taskManager.update(input);
  }

  async taskClaim(input: { workspaceId?: string; taskId: string }): Promise<import("./managers/taskManager.js").Task> {
    return this.taskManager.claim(input);
  }

  async listAgents(input: { workspaceId?: string } = {}): Promise<AgentPresence[]> {
    return this.agents.active(input.workspaceId);
  }

  async taskComplete(input: { workspaceId?: string; taskId: string }): Promise<import("./managers/taskManager.js").Task> {
    return this.taskManager.complete(input);
  }

  async taskDelete(input: { workspaceId?: string; taskId: string }): Promise<{ deletedTaskId: string }> {
    return this.taskManager.delete(input);
  }

  async listApprovals(): Promise<Approval[]> {
    return this.approval.listApprovals();
  }

  async approvalStatus(approvalId: string): Promise<Approval> {
    return this.approval.approvalStatus(approvalId);
  }

  async respondApproval(input: { approvalId: string; decision: "approved" | "denied"; password?: string; allowRoot?: boolean }): Promise<Approval> {
    return this.approval.respondApproval(input);
  }

  async githubStatus(): Promise<GitHubRuntimeStatus> {
    return this.git.githubStatus();
  }

  async listGithubRepositories(): Promise<GitHubRepoSource[]> {
    return this.git.listGithubRepositories();
  }

  async listGithubBranches(input: { repoSourceId?: string; fullName?: string; authToken?: string }): Promise<{
    repoSourceId: string;
    fullName: string;
    defaultBranch: string;
    readOnly: true;
    branches: Array<{ name: string; commitSha: string }>;
  }> {
    return this.git.listGithubBranches(input);
  }

  async addGithubRepository(input: {
    fullName: string;
    cloneUrl?: string;
    defaultBranch?: string;
    targetBranch?: string;
    installationId?: string;
    visibility?: GitHubRepoSource["visibility"];
  }): Promise<GitHubRepoSource> {
    return this.git.addGithubRepository(input);
  }

  async prepareGithubWorkspace(input: {
    repoSourceId?: string;
    fullName?: string;
    targetBranch?: string;
    workspaceName?: string;
    projectName?: string;
    authToken?: string;
    runtimeProvider?: RuntimeProviderName;
    permissionMode?: PermissionMode;
    approvalMode?: ApprovalMode;
  }): Promise<Workspace> {
    return this.git.prepareGithubWorkspace(input);
  }

  async refreshGithubWorkspace(input: { workspaceId?: string; authToken?: string; localChanges?: "fail" | "stash" | "discard" | "draft" } = {}): Promise<Workspace & { refreshed: boolean; sourceHeadSha: string; localChangesAction?: string; stashRef?: string; draftId?: string }> {
    return this.git.refreshGithubWorkspace(input);
  }

  async draftPullRequest(input: {
    workspaceId?: string;
    title: string;
    description: string;
    branchName?: string;
    targetBranch?: string;
    paths?: string[];
    sourceRepo?: string;
  }): Promise<PullRequestDraft & { diff: string; warnings: string[]; lifecycleStatus: "local_draft" | "published"; includedPaths?: string[]; excludedPaths: string[]; headSha: string }> {
    return this.git.draftPullRequest(input);
  }

  async listPullRequestDrafts(input: { workspaceId?: string; all?: boolean } = {}): Promise<PullRequestDraft[]> {
    return this.git.listPullRequestDrafts(input);
  }

  async getPullRequestDraft(input: { draftId: string }): Promise<PullRequestDraft & { diff: string; warnings: string[]; lifecycleStatus: "local_draft" | "published"; includedPaths?: string[]; excludedPaths: string[]; headSha?: string }> {
    return this.git.getPullRequestDraft(input);
  }

  async updatePullRequestDraft(input: { draftId: string; title?: string; description?: string; branchName?: string; targetBranch?: string; paths?: string[] }): Promise<PullRequestDraft & { diff: string; warnings: string[]; lifecycleStatus: "local_draft"; includedPaths?: string[]; excludedPaths: string[]; headSha: string }> {
    return this.git.updatePullRequestDraft(input);
  }

  async deletePullRequestDraft(input: { draftId: string }): Promise<{ ok: true; draftId: string; workspaceId: string }> {
    return this.git.deletePullRequestDraft(input);
  }

  async publishPullRequestDraft(input: { draftId: string; installationToken?: string; githubDraft?: boolean }): Promise<PullRequestDraft & { url: string; number: number; branchName: string; headSha: string }> {
    return this.git.publishPullRequestDraft(input);
  }

  async saveGithubAppConfig(input: { appId?: string; privateKey?: string; privateKeyPath?: string; slug?: string; installationToken?: string }): Promise<{ appId?: string; slug?: string }> {
    return this.git.saveGithubAppConfig(input);
  }

  async testGithubAppConnection(): Promise<{ ok: boolean; appName?: string; appUrl?: string; error?: string }> {
    return this.git.testGithubAppConnection();
  }

  async listGithubAppRepositories(): Promise<Array<{ fullName: string; cloneUrl: string; defaultBranch: string; installationId: string; private: boolean }>> {
    return this.git.listGithubAppRepositories();
  }

  async syncGithubAppRepositories(): Promise<{ synced: number; repositories: GitHubRepoSource[] }> {
    return this.git.syncGithubAppRepositories();
  }

  async removeGithubRepository(repoSourceId: string): Promise<void> {
    return this.git.removeGithubRepository(repoSourceId);
  }

  async createPullRequestDraft(input: {
    workspaceId: string;
    title: string;
    description?: string;
    branchName?: string;
    targetBranch?: string;
  }): Promise<PullRequestDraft & { diff: string; warnings: string[]; lifecycleStatus: "local_draft" | "published"; includedPaths?: string[]; excludedPaths: string[]; headSha: string }> {
    return this.git.createPullRequestDraft(input);
  }

  async gitStatusForWorkspace(workspaceId: string): Promise<string> {
    return this.git.gitStatusForWorkspace(workspaceId);
  }

  async gitBranchForWorkspace(workspaceId: string): Promise<{ current: string | null; branches: string[]; detached: boolean }> {
    return this.git.gitBranchForWorkspace(workspaceId);
  }

  async gitCommitForWorkspace(workspaceId: string, message: string, paths?: string[], includeUntracked?: boolean, forceRuntimeArtifacts?: boolean): Promise<string> {
    return this.git.gitCommitForWorkspace(workspaceId, message, paths, includeUntracked, forceRuntimeArtifacts);
  }

  async gitStatus(input: { workspaceId?: string } = {}): Promise<string> {
    return this.git.gitStatus(input);
  }

  async gitBranch(input: { workspaceId?: string } = {}): Promise<{ current: string | null; branches: string[]; detached: boolean }> {
    return this.git.gitBranch(input);
  }

  async gitCheckout(input: { branch: string; create?: boolean; workspaceId?: string }): Promise<string> {
    return this.git.gitCheckout(input);
  }

  async gitCommit(input: { message: string; paths?: string[]; includeUntracked?: boolean; forceRuntimeArtifacts?: boolean; workspaceId?: string }): Promise<string> {
    return this.git.gitCommit(input);
  }

  async gitStash(input: { message?: string; includeUntracked?: boolean; workspaceId?: string } = {}): Promise<{ ref: string; message: string; stdout: string }> {
    return this.git.gitStash(input);
  }

  async gitStashList(input: { workspaceId?: string } = {}): Promise<Array<{ ref: string; message: string }>> {
    return this.git.gitStashList(input);
  }

  async gitStashShow(input: { ref?: string; maxBytes?: number; workspaceId?: string } = {}): Promise<string> {
    return this.git.gitStashShow(input);
  }

  async gitStashPop(input: { ref?: string; approvalId?: string; workspaceId?: string } = {}): Promise<string> {
    return this.git.gitStashPop(input);
  }

  async gitStashDrop(input: { ref?: string; approvalId?: string; workspaceId?: string } = {}): Promise<string> {
    return this.git.gitStashDrop(input);
  }

  async gitLog(input: { maxCount?: number; workspaceId?: string } = {}): Promise<Array<{ sha: string; subject: string; author: string; date: string }>> {
    return this.git.gitLog(input);
  }

  async gitShow(input: { ref: string; maxBytes?: number; workspaceId?: string }): Promise<string> {
    return this.git.gitShow(input);
  }

  async gitRestore(input: { path: string; staged?: boolean; approvalId?: string; workspaceId?: string }): Promise<string> {
    return this.git.gitRestore(input);
  }

  async gitDiff(workspace?: Workspace, input: { path?: string; baseRef?: string } = {}): Promise<string> {
    return this.git.gitDiff(workspace, input);
  }
}
