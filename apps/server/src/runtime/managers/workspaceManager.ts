// SPDX-License-Identifier: Apache-2.0
import {
  type ApprovalMode,
  type PermissionMode,
  type Workspace,
  type WorkspaceSetupDoctor,
  type WorkspaceSourceStatus,
  type WorkspaceSnapshot,
  type SetupCacheEntry,
  type SetupPackagePreset,
  type RuntimeImagePreset,
  type SetupScriptTemplate,
  type RuntimeOrphanCleanupResult,
  type ExecResult,
  type JsonObject,
  type RuntimeState,
  type RuntimeProviderName,
} from "@vynodea/shared";
import type { TemplateMetadata } from "../templateMetadata.js";
import type { RuntimeController } from "../runtimeController.js";
import { WorkspaceLifecycleManager } from "./workspace/lifecycle.js";
import { WorkspaceSourceStatusManager } from "./workspace/sourceStatus.js";
import { WorkspaceProfileManager, type WorkspaceLog, type WorkspaceLogInput } from "./workspace/profile.js";
import { WorkspaceStorageManager } from "./workspace/storage.js";
import { WorkspaceFolderManager } from "./workspace/folder.js";
import {
  slugify,
  attachWorkspaceSource,
} from "../helpers/sharedHelpers.js";
import { normalizeWorkspaceRelativePath, resolveWorkspacePath } from "../../policy/pathPolicy.js";
import { type WorkspaceStorageStatus } from "../storage.js";

export class WorkspaceManager {
  public readonly lifecycle: WorkspaceLifecycleManager;
  public readonly sourceStatusManager: WorkspaceSourceStatusManager;
  public readonly profile: WorkspaceProfileManager;
  public readonly storage: WorkspaceStorageManager;
  public readonly folder: WorkspaceFolderManager;

  constructor(controller: RuntimeController) {
    this.lifecycle = new WorkspaceLifecycleManager(controller);
    this.sourceStatusManager = new WorkspaceSourceStatusManager(controller);
    this.profile = new WorkspaceProfileManager(controller);
    this.storage = new WorkspaceStorageManager(controller);
    this.folder = new WorkspaceFolderManager(controller);
  }

  findWorkspace(state: RuntimeState, workspaceId?: string): Workspace {
    return this.lifecycle.findWorkspace(state, workspaceId);
  }

  normalizeWorkspaceRelativePath(filePath: string): string {
    return normalizeWorkspaceRelativePath(filePath);
  }

  async resolveWorkspacePath(repoPath: string, filePath: string, options?: { mustExist?: boolean }): Promise<string> {
    return resolveWorkspacePath(repoPath, filePath, options);
  }

  diffDelta(before: string, after: string): string {
    if (!before) return after;
    if (after.startsWith(before)) return after.slice(before.length).trimStart();
    return after;
  }

  slugify(value: string): string {
    return slugify(value);
  }

  attachWorkspaceSource(workspace: Workspace, state: RuntimeState): Workspace {
    return attachWorkspaceSource(workspace, state);
  }

  async listWorkspaces(): Promise<Workspace[]> {
    return this.lifecycle.listWorkspaces();
  }

  async workspaceAttachmentStatus(): Promise<JsonObject> {
    return this.lifecycle.workspaceAttachmentStatus();
  }

  async createWorkspace(input: { name: string; projectName?: string; template?: string; runtimeProvider?: RuntimeProviderName; permissionMode?: PermissionMode; approvalMode?: ApprovalMode }): Promise<Workspace> {
    return this.lifecycle.createWorkspace(input);
  }

  async listTemplates(): Promise<TemplateMetadata[]> {
    return this.lifecycle.listTemplates();
  }

  async attachWorkspace(workspaceIdOrName: string): Promise<Workspace> {
    return this.lifecycle.attachWorkspace(workspaceIdOrName);
  }

  async startWorkspace(workspaceId?: string): Promise<Workspace> {
    return this.lifecycle.startWorkspace(workspaceId);
  }

  async stopWorkspace(workspaceId?: string): Promise<Workspace> {
    return this.lifecycle.stopWorkspace(workspaceId);
  }

  async status(workspaceId?: string): Promise<Workspace> {
    return this.lifecycle.status(workspaceId);
  }

  async deleteWorkspace(input: {
    workspaceId?: string;
    approvalId?: string;
  }): Promise<{ deletedWorkspaceId: string }> {
    return this.lifecycle.deleteWorkspace(input);
  }

  async archiveWorkspace(input: { workspaceId?: string }): Promise<Workspace> {
    return this.lifecycle.archiveWorkspace(input);
  }

  async recreateWorkspace(input: { workspaceId?: string } = {}): Promise<Workspace> {
    return this.lifecycle.recreateWorkspace(input);
  }

  async sourceStatus(input: { workspaceId?: string } = {}): Promise<WorkspaceSourceStatus> {
    return this.sourceStatusManager.sourceStatus(input);
  }

  async detectDependencies(input: { workspaceId?: string } = {}): Promise<{
    packageManager: string;
    evidence: string[];
    availableOnPath: boolean;
    recommendedCommand?: string;
    scripts?: string[];
    knownIssues?: string[];
  }> {
    return this.sourceStatusManager.detectDependencies(input);
  }

  async installDependencies(input: { packageManager?: string; approvalId?: string; workspaceId?: string } = {}): Promise<ExecResult> {
    return this.sourceStatusManager.installDependencies(input);
  }

  async addDependency(input: {
    name: string;
    dev?: boolean;
    packageManager?: string;
    approvalId?: string;
    workspaceId?: string;
  }): Promise<ExecResult> {
    return this.sourceStatusManager.addDependency(input);
  }

  async runPackageScript(input: {
    script: string;
    packageManager?: string;
    args?: string[];
    approvalId?: string;
    workspaceId?: string;
  }): Promise<ExecResult> {
    return this.sourceStatusManager.runPackageScript(input);
  }

  async networkStatus(workspaceId?: string): Promise<{
    workspaceId: string;
    policy: Workspace["networkPolicy"];
    status: Workspace["status"];
  }> {
    return this.profile.networkStatus(workspaceId);
  }

  async setNetworkPolicy(input: {
    policy: Workspace["networkPolicy"];
    workspaceId?: string;
    approvalId?: string;
  }): Promise<Workspace> {
    return this.profile.setNetworkPolicy(input);
  }

  async updateWorkspaceProfile(input: {
    workspaceId?: string;
    runtimeImage?: string;
    runtimeProvider?: RuntimeProviderName;
    permissionMode?: PermissionMode;
    approvalMode?: ApprovalMode;
    runtimeEnv?: Record<string, string>;
    networkPolicy?: Workspace["networkPolicy"];
    setupPackagePresets?: string[];
    setupPackages?: string[];
    setupSecretNames?: string[];
    approvalId?: string;
  }): Promise<Workspace> {
    return this.profile.updateWorkspaceProfile(input);
  }

  async updateWorkspaceSetup(input: {
    workspaceId?: string;
    script: string;
    enabled?: boolean;
    cacheEnabled?: boolean;
  }): Promise<Workspace> {
    return this.profile.updateWorkspaceSetup(input);
  }

  async updateWorkspaceMaintenance(input: {
    workspaceId?: string;
    script: string;
    enabled?: boolean;
    failurePolicy?: "continue" | "fail";
  }): Promise<Workspace> {
    return this.profile.updateWorkspaceMaintenance(input);
  }

  async runWorkspaceSetup(input: { workspaceId?: string; force?: boolean } = {}): Promise<
    ExecResult & { workspaceId: string; skipped?: boolean; logPath?: string }
  > {
    return this.profile.runWorkspaceSetup(input);
  }

  async runWorkspaceMaintenance(input: { workspaceId?: string; force?: boolean } = {}): Promise<
    ExecResult & { workspaceId: string; skipped?: boolean; logPath?: string }
  > {
    return this.profile.runWorkspaceMaintenance(input);
  }

  async workspaceSetupLog(input: WorkspaceLogInput = {}): Promise<WorkspaceLog> {
    return this.profile.workspaceSetupLog(input);
  }

  async workspaceMaintenanceLog(input: WorkspaceLogInput = {}): Promise<WorkspaceLog> {
    return this.profile.workspaceMaintenanceLog(input);
  }

  async workspaceSetupDoctor(input: { workspaceId?: string } = {}): Promise<WorkspaceSetupDoctor> {
    return this.profile.workspaceSetupDoctor(input);
  }

  async clearWorkspaceSetupCache(input: { workspaceId?: string } = {}): Promise<Workspace> {
    return this.profile.clearWorkspaceSetupCache(input);
  }

  async listWorkspaceSetupCaches(): Promise<SetupCacheEntry[]> {
    return this.profile.listWorkspaceSetupCaches();
  }

  listSetupPackagePresets(): SetupPackagePreset[] {
    return this.profile.listSetupPackagePresets();
  }

  listRuntimeImagePresets(): RuntimeImagePreset[] {
    return this.profile.listRuntimeImagePresets();
  }

  listSetupScriptTemplates(): SetupScriptTemplate[] {
    return this.profile.listSetupScriptTemplates();
  }

  async pruneWorkspaceSetupCaches(input: { mode?: "stale" | "all" } = {}): Promise<{
    removed: SetupCacheEntry[];
    mode: "stale" | "all";
  }> {
    return this.profile.pruneWorkspaceSetupCaches(input);
  }

  async listRuntimeOrphanResources(): Promise<RuntimeOrphanCleanupResult> {
    return this.profile.listRuntimeOrphanResources();
  }

  async pruneRuntimeOrphanResources(): Promise<RuntimeOrphanCleanupResult> {
    return this.profile.pruneRuntimeOrphanResources();
  }

  async runWorkspaceSetupForWorkspace(
    workspace: Workspace,
    input: { trigger: string; force?: boolean }
  ): Promise<ExecResult & { workspaceId: string; skipped?: boolean; logPath?: string }> {
    return this.profile.runWorkspaceSetupForWorkspace(workspace, input);
  }

  async runWorkspaceMaintenanceForWorkspace(
    workspace: Workspace,
    input: { trigger: string; force?: boolean }
  ): Promise<ExecResult & { workspaceId: string; skipped?: boolean; logPath?: string }> {
    return this.profile.runWorkspaceMaintenanceForWorkspace(workspace, input);
  }

  async snapshots(input: { workspaceId?: string } = {}): Promise<WorkspaceSnapshot[]> {
    return this.storage.snapshots(input);
  }

  async storageStatus(input: { workspaceId?: string } = {}): Promise<WorkspaceStorageStatus> {
    return this.storage.storageStatus(input);
  }

  async createSnapshot(input: { workspaceId?: string; label?: string } = {}): Promise<WorkspaceSnapshot> {
    return this.storage.createSnapshot(input);
  }

  async restoreSnapshot(input: {
    workspaceId?: string;
    snapshotId?: string;
    approvalId?: string;
  }): Promise<{ workspace: Workspace; snapshot: WorkspaceSnapshot }> {
    return this.storage.restoreSnapshot(input);
  }

  async assertWorkspaceQuota(workspace: Workspace): Promise<void> {
    return this.storage.assertWorkspaceQuota(workspace);
  }
}
