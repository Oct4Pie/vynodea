import fs from "node:fs/promises";
import path from "node:path";
import crypto from "node:crypto";
import { execa } from "execa";
import {
  NotFoundError,
  PolicyDeniedError,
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
  type GitHubRepoSource,
  type Service,
  type RuntimeState
} from "@vynodea/shared";
import type { RuntimeController } from "../runtimeController.js";
import {
  id,
  slugify,
  formatBytes,
  ensureRuntimeGitExcludes,
  ensurePackageManagerShims,
  attachWorkspaceSource,
  attachWorkspaceSources,
  withWorkspaceRuntimeState,
  runtimeProfileFingerprint,
  setupCacheFingerprint,
  markSetupCacheStaleIfNeeded,
  markSetupCacheStale,
  redactSecretValues,
  commandEnv,
  assertWorkspaceRuntimeLogPath,
  readTextTail,
  probeHttpUrl,
  detectPortFromText,
  usesHttpGitRemote,
  assertSafeGitRef,
  workspaceSetupCacheImage,
  normalizeSetupScript,
  installCommand,
  addCommand,
  runScriptCommand,
  normalizePackageManagerCommand,
  isRuntimeArtifactPath
} from "../helpers/sharedHelpers.js";
import { SETUP_PACKAGE_PRESETS, RUNTIME_IMAGE_PRESETS, SETUP_SCRIPT_TEMPLATES, setupPackagePresetMap } from "../setupPackages.js";
import { writeWorkspaceTemplateMetadata, type TemplateMetadata } from "../templateMetadata.js";
import { measureWorkspaceStorage, type WorkspaceStorageStatus } from "../storage.js";
import {
  appendWorkspaceSnapshot,
  listWorkspaceSnapshots,
  pruneWorkspaceSnapshots,
  snapshotDirectory,
  snapshotRepoPath,
  snapshotTemplateMetadataPath
} from "../snapshots.js";
import { classifyCommandRisk } from "../../policy/riskClassifier.js";
import { normalizeWorkspaceRelativePath, resolveWorkspacePath } from "../../policy/pathPolicy.js";
import { assertDependencyAllowedByNetworkPolicy } from "../../policy/networkPolicy.js";

const WORKSPACE_SETUP_MAX_BYTES = 64_000;
const WORKSPACE_SETUP_TIMEOUT_MS = 900_000;
const WORKSPACE_SETUP_MAX_OUTPUT_BYTES = 1_000_000;

export class WorkspaceManager {
  constructor(private readonly controller: RuntimeController) {}

  // Helper method used internally by other managers via facade, or locally
  findWorkspace(state: any, workspaceId?: string): Workspace {
    const workspace = state.workspaces.find((item: any) => item.id === workspaceId);
    if (!workspace) throw new NotFoundError("Workspace not found.");
    return workspace;
  }

  // Expose path policy and diffDelta helpers to satisfy gitManager / other managers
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

  attachWorkspaceSource(workspace: Workspace, state: any): Workspace {
    return attachWorkspaceSource(workspace, state);
  }

  async listWorkspaces(): Promise<Workspace[]> {
    const state = await this.controller.store.read();
    return attachWorkspaceSources(state);
  }

  async currentWorkspace(): Promise<Workspace> {
    const state = await this.controller.store.read();
    const workspace = state.workspaces.find((item) => item.id === state.currentWorkspaceId);
    if (!workspace) throw new NotFoundError("No workspace is active. Create or switch to one first.");
    return attachWorkspaceSource(workspace, state);
  }

  async createWorkspace(input: { name: string; projectName?: string; template?: string }): Promise<Workspace> {
    const projectName = input.projectName ?? input.name;
    const projectSlug = slugify(projectName);
    const workspaceSlug = slugify(input.name);
    const lockKey = `${projectSlug}:${workspaceSlug}`;
    const inFlight = this.controller.workspaceCreationLocks.get(lockKey);
    if (inFlight) return inFlight;

    const creation = this.createWorkspaceUnlocked({
      name: input.name,
      projectName,
      template: input.template?.trim(),
      workspaceSlug,
      projectSlug
    });
    this.controller.workspaceCreationLocks.set(lockKey, creation);
    try {
      return await creation;
    } finally {
      if (this.controller.workspaceCreationLocks.get(lockKey) === creation) {
        this.controller.workspaceCreationLocks.delete(lockKey);
      }
    }
  }

  private async createWorkspaceUnlocked(input: {
    name: string;
    projectName: string;
    template?: string;
    workspaceSlug: string;
    projectSlug: string;
  }): Promise<Workspace> {
    const state = await this.controller.store.read();
    const now = new Date().toISOString();
    let project = state.projects.find((item) => item.slug === input.projectSlug);
    if (!project) {
      project = {
        id: id("proj"),
        name: input.projectName,
        slug: input.projectSlug,
        createdAt: now
      };
      state.projects.push(project);
    }
    const existingWorkspace = state.workspaces.find(
      (workspace) => workspace.projectId === project.id && slugify(workspace.name) === input.workspaceSlug
    );
    if (existingWorkspace) {
      existingWorkspace.lastUsedAt = now;
      state.currentWorkspaceId = existingWorkspace.id;
      await this.controller.store.write(state);
      this.controller.logger.info("Workspace already exists, reused", {
        workspaceId: existingWorkspace.id,
        name: existingWorkspace.name
      });
      return attachWorkspaceSource(existingWorkspace, state);
    }

    const workspaceId = id("ws");
    const rootPath = path.join(this.controller.config.workspaceRoot, workspaceId);
    const repoPath = path.join(rootPath, "repo");
    const workspace: Workspace = {
      id: workspaceId,
      projectId: project.id,
      name: input.name,
      slug: input.workspaceSlug,
      runtimeProvider: "docker",
      rootPath,
      repoPath,
      status: "created",
      createdAt: now,
      lastUsedAt: now,
      networkPolicy: "dev",
      containerName: `vynodea_${workspaceId}_dev`,
      networkName: `vynodea_${workspaceId}`
    };

    await fs.mkdir(path.join(rootPath, ".runtime", "logs"), { recursive: true });
    await fs.mkdir(repoPath, { recursive: true });
    if (input.template) {
      const metadata = await this.applyTemplate(input.template, repoPath);
      await writeWorkspaceTemplateMetadata(workspace, metadata);
    }
    await this.initGit(repoPath);
    await ensureRuntimeGitExcludes(repoPath);
    await ensurePackageManagerShims(repoPath);
    await this.controller.provider.createWorkspace(workspace);
    this.controller.logger.info("Workspace created", {
      workspaceId: workspace.id,
      name: workspace.name,
      template: input.template ?? null
    });

    state.workspaces.push(workspace);
    state.currentWorkspaceId = workspace.id;
    await this.controller.store.write(state);
    return workspace;
  }

  async listTemplates(): Promise<Array<Record<string, unknown>>> {
    const entries = await fs.readdir(this.controller.config.templatesDir, { withFileTypes: true }).catch((error: NodeJS.ErrnoException) => {
      if (error.code === "ENOENT") return [];
      throw error;
    });
    const templates: Array<Record<string, unknown>> = [];
    for (const entry of entries) {
      if (!entry.isDirectory()) continue;
      const metadataPath = path.join(this.controller.config.templatesDir, entry.name, "template.json");
      try {
        const raw = await fs.readFile(metadataPath, "utf8");
        templates.push(JSON.parse(raw) as Record<string, unknown>);
      } catch {
        templates.push({ name: entry.name, title: entry.name });
      }
    }
    return templates;
  }

  private async initGit(repoPath: string): Promise<void> {
    const gitDir = path.join(repoPath, ".git");
    try {
      await fs.stat(gitDir);
    } catch {
      await execa("git", ["init"], { cwd: repoPath });
    }
  }

  private async applyTemplate(templateName: string, repoPath: string): Promise<TemplateMetadata> {
    if (!/^[a-zA-Z0-9._-]+$/.test(templateName)) {
      throw new PolicyDeniedError("Invalid template name.");
    }
    const templateRoot = path.join(this.controller.config.templatesDir, templateName);
    const starterPath = path.join(templateRoot, "starter");
    const metadataPath = path.join(templateRoot, "template.json");
    const stat = await fs.stat(starterPath).catch((error: NodeJS.ErrnoException) => {
      if (error.code === "ENOENT") return undefined;
      throw error;
    });
    if (!stat?.isDirectory()) {
      throw new NotFoundError(`Template not found: ${templateName}`);
    }
    const metadata = JSON.parse(await fs.readFile(metadataPath, "utf8")) as TemplateMetadata;
    await fs.cp(starterPath, repoPath, { recursive: true, errorOnExist: false });
    return metadata;
  }

  async switchWorkspace(workspaceIdOrName: string): Promise<Workspace> {
    const state = await this.controller.store.read();
    const workspace = state.workspaces.find(
      (item) => item.id === workspaceIdOrName || item.name === workspaceIdOrName || slugify(item.name) === slugify(workspaceIdOrName)
    );
    if (!workspace) throw new NotFoundError("Workspace not found.");
    workspace.lastUsedAt = new Date().toISOString();
    state.currentWorkspaceId = workspace.id;
    await this.controller.store.write(state);
    this.controller.logger.info("Workspace switched", { workspaceId: workspace.id, name: workspace.name });
    return attachWorkspaceSource(workspace, state);
  }

  async startWorkspace(workspaceId?: string): Promise<Workspace> {
    const state = await this.controller.store.read();
    const workspace = this.findWorkspace(state, workspaceId ?? state.currentWorkspaceId);
    await ensureRuntimeGitExcludes(workspace.repoPath);
    await ensurePackageManagerShims(workspace.repoPath);
    await this.controller.provider.startWorkspace(workspace);
    workspace.status = "running";
    workspace.lastUsedAt = new Date().toISOString();
    await this.controller.store.write(state);
    await this.controller.service.syncPreviewMappings(state, workspace, { closeUnmapped: true });
    this.controller.logger.info("Workspace started", { workspaceId: workspace.id });
    await this.runWorkspaceSetupForWorkspace(workspace, { trigger: "workspace.start" });
    return this.status(workspace.id);
  }

  async stopWorkspace(workspaceId?: string): Promise<Workspace> {
    const state = await this.controller.store.read();
    const workspace = this.findWorkspace(state, workspaceId ?? state.currentWorkspaceId);
    await this.controller.process.reconcileProcessRecords(state, workspace.id);
    await this.controller.process.cleanupProcesses({ workspaceId: workspace.id } as any);
    await this.controller.provider.stopWorkspace(workspace);
    workspace.status = "stopped";
    workspace.lastUsedAt = new Date().toISOString();
    await this.controller.store.write(state);
    await this.controller.service.syncPreviewMappings(state, workspace, { closeUnmapped: true });
    this.controller.logger.info("Workspace stopped", { workspaceId: workspace.id });
    return this.status(workspace.id);
  }

  async status(workspaceId?: string): Promise<Workspace> {
    const state = await this.controller.store.read();
    const workspace = this.findWorkspace(state, workspaceId ?? state.currentWorkspaceId);
    const providerStatus = await this.controller.provider.getWorkspaceStatus(workspace);
    if (workspace.status !== providerStatus) {
      workspace.status = providerStatus;
      await this.controller.store.write(state);
    }
    return attachWorkspaceSource(workspace, state);
  }

  async networkStatus(workspaceId?: string): Promise<{
    workspaceId: string;
    policy: Workspace["networkPolicy"];
    status: Workspace["status"];
  }> {
    const workspace = await this.status(workspaceId);
    return {
      workspaceId: workspace.id,
      policy: workspace.networkPolicy,
      status: workspace.status
    };
  }

  async sourceStatus(input: { workspaceId?: string } = {}): Promise<WorkspaceSourceStatus> {
    const state = await this.controller.store.read();
    const workspace = this.findWorkspace(state, input.workspaceId ?? state.currentWorkspaceId);
    const workspaceSource = state.gitWorkspaceSources.find((source) => source.workspaceId === workspace.id);
    const branch = await this.controller.git.gitCurrentBranch(workspace);
    const localHead = await this.controller.git.gitHeadSha(workspace);
    const remoteHeadSha = workspaceSource ? await this.controller.git.gitRevParseMirror(workspaceSource.mirrorPath, workspaceSource.targetBranch).catch(() => undefined) : undefined;
    const compareBase = remoteHeadSha ?? workspaceSource?.sourceHeadSha ?? workspaceSource?.baseSha;
    const counts = compareBase ? await this.controller.git.gitAheadBehind(workspace.repoPath, compareBase, "HEAD") : { aheadBy: 0, behindBy: 0 };
    const uncommittedTrackedFiles = await this.controller.git.gitStatusNames(workspace.repoPath, false);
    const untrackedFiles = (await this.controller.git.gitStatusNames(workspace.repoPath, true)).filter((filePath) => !isRuntimeArtifactPath(filePath));
    const untrackedRuntimeArtifacts = await this.controller.git.runtimeArtifactPaths(workspace.repoPath);
    const runtimeArtifactsIgnored = await this.controller.git.runtimeArtifactsAreIgnored(workspace.repoPath);
    const generatedArtifactGroups = this.controller.git.generatedArtifactGroupsForPaths([...uncommittedTrackedFiles, ...untrackedFiles]);
    const stashes = await this.controller.git.gitStashList(input);
    const draftPRs = state.pullRequestDrafts.filter((draft) => draft.workspaceId === workspace.id && draft.status !== "published");
    const publishedPRs = state.pullRequestDrafts.filter((draft) => draft.workspaceId === workspace.id && draft.status === "published");
    const safeToRefresh = Boolean(workspaceSource) && uncommittedTrackedFiles.length === 0 && untrackedFiles.length === 0;
    return {
      workspaceId: workspace.id,
      branch: branch ?? null,
      localHead,
      sourceBaseSha: workspaceSource?.baseSha,
      sourceHeadSha: workspaceSource?.sourceHeadSha,
      remoteHeadSha,
      aheadBy: counts.aheadBy,
      behindBy: counts.behindBy,
      uncommittedTrackedFiles,
      untrackedFiles,
      untrackedRuntimeArtifacts,
      runtimeArtifactsIgnored,
      generatedArtifactGroups,
      stashes,
      draftPRs,
      publishedPRs,
      safeToRefresh,
      recommendedNextAction: this.controller.git.recommendedSourceAction({ workspaceSource: Boolean(workspaceSource), uncommittedTrackedFiles, untrackedFiles, stashes, aheadBy: counts.aheadBy, behindBy: counts.behindBy })
    };
  }

  async setNetworkPolicy(input: {
    policy: Workspace["networkPolicy"];
    workspaceId?: string;
    approvalId?: string;
  }): Promise<Workspace> {
    const state = await this.controller.store.read();
    const workspace = this.findWorkspace(state, input.workspaceId ?? state.currentWorkspaceId);
    if (workspace.networkPolicy !== input.policy) {
      await this.controller.approval.requireApprovalForRisk({
        approvalId: input.approvalId,
        action: "workspace.setNetworkPolicy",
        risk: "high",
        workspaceId: workspace.id,
        request: { policy: input.policy },
        reason: `Change network policy to ${input.policy}`
      });

      workspace.networkPolicy = input.policy;
      workspace.lastUsedAt = new Date().toISOString();
      await this.controller.provider.applyNetworkPolicy(workspace);
      await this.controller.store.write(state);
      this.controller.logger.info("Workspace network policy updated", {
        workspaceId: workspace.id,
        policy: input.policy
      });
    }
    return attachWorkspaceSource(workspace, state);
  }

  async updateWorkspaceProfile(input: {
    workspaceId?: string;
    runtimeImage?: string;
    runtimeEnv?: Record<string, string>;
    networkPolicy?: Workspace["networkPolicy"];
    setupPackagePresets?: string[];
    setupPackages?: string[];
    setupSecretNames?: string[];
    approvalId?: string;
  }): Promise<Workspace> {
    const state = await this.controller.store.read();
    const workspace = this.findWorkspace(state, input.workspaceId ?? state.currentWorkspaceId);
    let changed = false;

    if (input.networkPolicy && workspace.networkPolicy !== input.networkPolicy) {
      await this.controller.approval.requireApprovalForRisk({
        approvalId: input.approvalId,
        action: "workspace.setNetworkPolicy",
        risk: "high",
        workspaceId: workspace.id,
        request: { policy: input.networkPolicy },
        reason: `Change network policy to ${input.networkPolicy}`
      });

      workspace.networkPolicy = input.networkPolicy;
      await this.controller.provider.applyNetworkPolicy(workspace);
      changed = true;
    }

    if ("runtimeImage" in input) {
      const runtimeImage = normalizeRuntimeImage(input.runtimeImage);
      if (workspace.runtimeImage !== runtimeImage) {
        workspace.runtimeImage = runtimeImage;
        changed = true;
      }
    }
    if ("runtimeEnv" in input && input.runtimeEnv) {
      const runtimeEnv = normalizeRuntimeEnv(input.runtimeEnv);
      const originalEnv = workspace.runtimeEnv ?? {};
      if (JSON.stringify(originalEnv) !== JSON.stringify(runtimeEnv)) {
        workspace.runtimeEnv = runtimeEnv;
        changed = true;
      }
    }
    if ("setupPackagePresets" in input && input.setupPackagePresets) {
      const setupPackagePresets = normalizeSetupPackagePresets(input.setupPackagePresets);
      if (JSON.stringify(workspace.setupPackagePresets ?? []) !== JSON.stringify(setupPackagePresets)) {
        workspace.setupPackagePresets = setupPackagePresets;
        changed = true;
      }
    }
    if ("setupPackages" in input && input.setupPackages) {
      const setupPackages = normalizeSetupPackages(input.setupPackages);
      if (JSON.stringify(workspace.setupPackages ?? []) !== JSON.stringify(setupPackages)) {
        workspace.setupPackages = setupPackages;
        changed = true;
      }
    }
    if ("setupSecretNames" in input && input.setupSecretNames) {
      const setupSecretNames = normalizeSetupSecretNames(input.setupSecretNames);
      if (JSON.stringify(workspace.setupSecretNames ?? []) !== JSON.stringify(setupSecretNames)) {
        workspace.setupSecretNames = setupSecretNames;
        changed = true;
      }
    }

    if (changed) {
      markSetupCacheStaleIfNeeded(workspace, "runtime profile changed");
      workspace.lastUsedAt = new Date().toISOString();
      await this.controller.store.write(state);
      this.controller.logger.info("Workspace profile updated", { workspaceId: workspace.id });
    }
    return attachWorkspaceSource(workspace, state);
  }

  async archiveWorkspace(input: { workspaceId?: string }): Promise<Workspace> {
    const state = await this.controller.store.read();
    const workspace = this.findWorkspace(state, input.workspaceId ?? state.currentWorkspaceId);
    await this.controller.process.reconcileProcessRecords(state, workspace.id);
    await this.controller.process.cleanupProcesses({ workspaceId: workspace.id } as any);
    await this.controller.provider.stopWorkspace(workspace);
    workspace.status = "stopped";
    workspace.lastUsedAt = new Date().toISOString();
    const project = state.projects.find((item) => item.id === workspace.projectId);
    if (project) {
      project.archivedAt = new Date().toISOString();
    }
    if (state.currentWorkspaceId === workspace.id) {
      state.currentWorkspaceId = state.workspaces.find((item) => item.id !== workspace.id)?.id;
    }
    await this.controller.store.write(state);
    await this.controller.service.syncPreviewMappings(state, workspace, { closeUnmapped: true });
    this.controller.logger.info("Workspace archived", { workspaceId: workspace.id });
    return this.status(workspace.id);
  }

  async snapshots(input: { workspaceId?: string } = {}): Promise<WorkspaceSnapshot[]> {
    const state = await this.controller.store.read();
    const workspace = this.findWorkspace(state, input.workspaceId ?? state.currentWorkspaceId);
    return listWorkspaceSnapshots(workspace);
  }

  async storageStatus(input: { workspaceId?: string } = {}): Promise<WorkspaceStorageStatus> {
    const state = await this.controller.store.read();
    const workspace = this.findWorkspace(state, input.workspaceId ?? state.currentWorkspaceId);
    return measureWorkspaceStorage(workspace, this.controller.config.workspaceQuotaBytes);
  }

  async createSnapshot(input: { workspaceId?: string; label?: string } = {}): Promise<WorkspaceSnapshot> {
    const state = await this.controller.store.read();
    const workspace = this.findWorkspace(state, input.workspaceId ?? state.currentWorkspaceId);
    const snapshotId = id("snap");
    const now = new Date().toISOString();
    const snapshotDir = snapshotDirectory(workspace, snapshotId);
    await fs.mkdir(snapshotDir, { recursive: true });
    await fs.cp(workspace.repoPath, snapshotRepoPath(workspace, snapshotId), { recursive: true });

    let templateMetadata: TemplateMetadata | undefined;
    try {
      const raw = await fs.readFile(path.join(workspace.repoPath, ".runtime", "template.json"), "utf8");
      templateMetadata = JSON.parse(raw) as TemplateMetadata;
    } catch {
      // Ignored
    }

    if (templateMetadata) {
      await fs.writeFile(snapshotTemplateMetadataPath(workspace, snapshotId), JSON.stringify(templateMetadata, null, 2), "utf8");
    }

    const snapshot: WorkspaceSnapshot = {
      id: snapshotId,
      workspaceId: workspace.id,
      label: input.label?.trim() || undefined,
      createdAt: now
    };

    await appendWorkspaceSnapshot(workspace, snapshot);
    await pruneWorkspaceSnapshots(workspace, this.controller.config.snapshotRetentionCount);
    this.controller.logger.info("Workspace snapshot created", { workspaceId: workspace.id, snapshotId });
    return snapshot;
  }

  async restoreSnapshot(input: {
    workspaceId?: string;
    snapshotId?: string;
    approvalId?: string;
  }): Promise<{ workspace: Workspace; snapshot: WorkspaceSnapshot }> {
    const state = await this.controller.store.read();
    const workspace = this.findWorkspace(state, input.workspaceId ?? state.currentWorkspaceId);
    const snapshots = await listWorkspaceSnapshots(workspace);
    const snapshot = input.snapshotId
      ? snapshots.find((item) => item.id === input.snapshotId)
      : snapshots.at(-1);

    if (!snapshot) throw new NotFoundError("Snapshot not found.");
    await this.controller.approval.requireApprovalForRisk({
      approvalId: input.approvalId,
      action: "workspace.restoreSnapshot",
      risk: "high",
      workspaceId: workspace.id,
      request: { snapshotId: snapshot.id },
      reason: `Restore workspace to snapshot ${snapshot.id}`
    });

    const snapshotStorage = await measureWorkspaceStorage(
      { ...workspace, repoPath: snapshotRepoPath(workspace, snapshot.id) },
      this.controller.config.workspaceQuotaBytes
    );
    if (snapshotStorage.repoBytes > this.controller.config.workspaceQuotaBytes) {
      throw new PolicyDeniedError(`Snapshot ${snapshot.id} exceeds the workspace quota (${formatBytes(snapshotStorage.repoBytes)} > ${formatBytes(this.controller.config.workspaceQuotaBytes)}).`);
    }

    await this.controller.process.reconcileProcessRecords(state, workspace.id);
    await this.controller.process.cleanupProcesses({ workspaceId: workspace.id } as any);

    const wasRunning = (await this.controller.provider.getWorkspaceStatus(workspace)) === "running";
    if (wasRunning) {
      await this.controller.provider.stopWorkspace(workspace);
    }

    await fs.rm(workspace.repoPath, { recursive: true, force: true });
    await fs.mkdir(workspace.repoPath, { recursive: true });
    await fs.cp(snapshotRepoPath(workspace, snapshot.id), workspace.repoPath, { recursive: true });
    await this.assertWorkspaceQuota(workspace);

    const templateMetadataTarget = path.join(workspace.rootPath, ".runtime", "template.json");
    try {
      await fs.copyFile(snapshotTemplateMetadataPath(workspace, snapshot.id), templateMetadataTarget);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") {
        await fs.rm(templateMetadataTarget, { force: true });
      } else {
        throw error;
      }
    }

    markWorkspaceProcessesStopped(state, workspace.id);
    workspace.lastUsedAt = new Date().toISOString();

    if (wasRunning) {
      await this.controller.provider.startWorkspace(workspace);
      workspace.status = "running";
    } else {
      workspace.status = "stopped";
    }
    await this.controller.store.write(state);

    await ensureRuntimeGitExcludes(workspace.repoPath);
    await ensurePackageManagerShims(workspace.repoPath);

    await this.controller.service.syncPreviewMappings(state, workspace, { closeUnmapped: true });
    this.controller.logger.info("Workspace restored to snapshot", { workspaceId: workspace.id, snapshotId: snapshot.id });
    const refreshed = await this.status(workspace.id);
    return { workspace: refreshed, snapshot };
  }

  async deleteWorkspace(input: {
    workspaceId?: string;
    approvalId?: string;
  }): Promise<{ deletedWorkspaceId: string }> {
    const state = await this.controller.store.read();
    const workspace = this.findWorkspace(state, input.workspaceId ?? state.currentWorkspaceId);
    await this.controller.approval.requireApprovalForRisk({
      approvalId: input.approvalId,
      action: "workspace.deleteWorkspace",
      risk: "high",
      workspaceId: workspace.id,
      request: {},
      reason: `Delete workspace ${workspace.name}`
    });

    await this.controller.process.reconcileProcessRecords(state, workspace.id);
    await this.controller.process.cleanupProcesses({ workspaceId: workspace.id } as any);
    await this.controller.provider.destroyWorkspace(workspace);
    await fs.rm(workspace.rootPath, { recursive: true, force: true }).catch(() => undefined);
    await this.controller.secrets.deleteWorkspace(workspace.id);

    state.workspaces = state.workspaces.filter((item) => item.id !== workspace.id);
    state.gitWorkspaceSources = state.gitWorkspaceSources.filter((item) => item.workspaceId !== workspace.id);
    state.previews = state.previews.filter((item) => item.workspaceId !== workspace.id);
    state.processes = state.processes.filter((item) => item.workspaceId !== workspace.id);
    if (state.currentWorkspaceId === workspace.id) {
      state.currentWorkspaceId = state.workspaces[0]?.id;
    }
    await this.controller.store.write(state);
    this.controller.logger.info("Workspace deleted", { workspaceId: workspace.id });
    return { deletedWorkspaceId: workspace.id };
  }

  async updateWorkspaceSetup(input: {
    workspaceId?: string;
    script: string;
    enabled?: boolean;
    cacheEnabled?: boolean;
  }): Promise<Workspace> {
    const state = await this.controller.store.read();
    const workspace = this.findWorkspace(state, input.workspaceId ?? state.currentWorkspaceId);
    const script = normalizeSetupScript(input.script);
    workspace.setupScript = script || undefined;
    workspace.setupScriptEnabled = Boolean(input.enabled && script);
    workspace.setupCacheEnabled = input.cacheEnabled !== false;
    markSetupCacheStaleIfNeeded(workspace, "setup script changed");
    if (workspace.setupCacheEnabled === false) {
      workspace.setupCacheImage = undefined;
      workspace.setupCacheCreatedAt = undefined;
      workspace.setupCacheStatus = "empty";
      workspace.setupCacheStaleReason = undefined;
      workspace.setupCacheFingerprint = undefined;
    }
    if (!script) {
      workspace.setupLastStatus = "not_configured";
      workspace.setupLastExitCode = null;
      workspace.setupLastRunAt = undefined;
      workspace.setupLastLogPath = undefined;
      workspace.setupCacheStatus = "empty";
      workspace.setupCacheStaleReason = undefined;
      workspace.setupCacheFingerprint = undefined;
    }
    workspace.lastUsedAt = new Date().toISOString();
    await this.controller.store.write(state);
    this.controller.logger.info("Workspace setup script updated", {
      workspaceId: workspace.id,
      enabled: workspace.setupScriptEnabled
    });
    return attachWorkspaceSource(workspace, state);
  }

  async updateWorkspaceMaintenance(input: {
    workspaceId?: string;
    script: string;
    enabled?: boolean;
    failurePolicy?: "continue" | "fail";
  }): Promise<Workspace> {
    const state = await this.controller.store.read();
    const workspace = this.findWorkspace(state, input.workspaceId ?? state.currentWorkspaceId);
    const script = normalizeSetupScript(input.script);
    workspace.maintenanceScript = script || undefined;
    workspace.maintenanceScriptEnabled = Boolean(input.enabled && script);
    workspace.maintenanceFailurePolicy = input.failurePolicy === "fail" ? "fail" : "continue";
    if (!script) {
      workspace.maintenanceLastStatus = "not_configured";
      workspace.maintenanceLastExitCode = null;
      workspace.maintenanceLastRunAt = undefined;
      workspace.maintenanceLastLogPath = undefined;
    }
    workspace.lastUsedAt = new Date().toISOString();
    await this.controller.store.write(state);
    this.controller.logger.info("Workspace maintenance script updated", {
      workspaceId: workspace.id,
      enabled: workspace.maintenanceScriptEnabled
    });
    return attachWorkspaceSource(workspace, state);
  }

  async runWorkspaceSetup(input: { workspaceId?: string; force?: boolean } = {}): Promise<
    ExecResult & { workspaceId: string; skipped?: boolean; logPath?: string }
  > {
    const state = await this.controller.store.read();
    const workspace = this.findWorkspace(state, input.workspaceId ?? state.currentWorkspaceId);
    return this.runWorkspaceSetupForWorkspace(workspace, { trigger: "manual", force: input.force ?? true });
  }

  async runWorkspaceMaintenance(input: { workspaceId?: string; force?: boolean } = {}): Promise<
    ExecResult & { workspaceId: string; skipped?: boolean; logPath?: string }
  > {
    const state = await this.controller.store.read();
    const workspace = this.findWorkspace(state, input.workspaceId ?? state.currentWorkspaceId);
    return this.runWorkspaceMaintenanceForWorkspace(workspace, { trigger: "manual", force: input.force ?? true });
  }

  async workspaceSetupLog(input: { workspaceId?: string; maxBytes?: number } = {}): Promise<{
    workspaceId: string;
    logPath?: string;
    content: string;
  }> {
    const state = await this.controller.store.read();
    const workspace = this.findWorkspace(state, input.workspaceId ?? state.currentWorkspaceId);
    if (!workspace.setupLastLogPath) return { workspaceId: workspace.id, content: "No workspace setup log is available yet." };
    assertWorkspaceRuntimeLogPath(workspace, workspace.setupLastLogPath);
    const maxBytes = Math.min(Math.max(input.maxBytes ?? 200_000, 1_000), 1_000_000);
    const content = await readTextTail(workspace.setupLastLogPath, maxBytes);
    return { workspaceId: workspace.id, logPath: workspace.setupLastLogPath, content };
  }

  async workspaceMaintenanceLog(input: { workspaceId?: string; maxBytes?: number } = {}): Promise<{
    workspaceId: string;
    logPath?: string;
    content: string;
  }> {
    const state = await this.controller.store.read();
    const workspace = this.findWorkspace(state, input.workspaceId ?? state.currentWorkspaceId);
    if (!workspace.maintenanceLastLogPath) {
      return { workspaceId: workspace.id, content: "No workspace maintenance log is available yet." };
    }
    assertWorkspaceRuntimeLogPath(workspace, workspace.maintenanceLastLogPath);
    const maxBytes = Math.min(Math.max(input.maxBytes ?? 200_000, 1_000), 1_000_000);
    const content = await readTextTail(workspace.maintenanceLastLogPath, maxBytes);
    return { workspaceId: workspace.id, logPath: workspace.maintenanceLastLogPath, content };
  }

  async workspaceSetupDoctor(input: { workspaceId?: string } = {}): Promise<WorkspaceSetupDoctor> {
    const checks: WorkspaceSetupDoctor["checks"] = [];
    const nextActions: string[] = [];
    const state = await this.controller.store.read();
    let workspace: Workspace;
    try {
      workspace = this.findWorkspace(state, input.workspaceId ?? state.currentWorkspaceId);
      checks.push({ level: "ok", label: "Workspace selected", detail: `${workspace.name} (${workspace.id})` });
    } catch (error) {
      checks.push({
        level: "fail",
        label: "Workspace selected",
        detail: error instanceof Error ? error.message : String(error)
      });
      nextActions.push("Create or switch to a workspace, then rerun setup doctor.");
      return { checks, nextActions };
    }

    const attachedWorkspace = attachWorkspaceSource(workspace, state);
    checks.push({
      level: workspace.runtimeProfileStatus === "recreate_required" ? "warn" : "ok",
      label: "Runtime profile",
      detail: workspace.runtimeProfileStatus === "recreate_required" ? "changes require runtime recreation" : "applied"
    });
    if (workspace.runtimeProfileStatus === "recreate_required") {
      nextActions.push("Recreate the runtime before relying on the current container.");
    }

    checks.push({
      level: workspace.setupCacheStatus === "stale" ? "warn" : workspace.setupCacheStatus === "ready" ? "ok" : "warn",
      label: "Setup cache",
      detail: `${workspace.setupCacheEnabled === false ? "disabled" : "enabled"} / ${workspace.setupCacheStatus ?? "empty"}${workspace.setupCacheStaleReason ? ` / ${workspace.setupCacheStaleReason}` : ""}`
    });
    if (workspace.setupCacheStatus === "stale") nextActions.push("Run workspace setup to refresh the setup cache.");

    const secrets = await this.controller.secrets.list(workspace.id);
    const missingSetupSecrets = (workspace.setupSecretNames ?? []).filter(
      (name) => !secrets.some((secret) => secret.name === name)
    );
    checks.push({
      level: missingSetupSecrets.length ? "warn" : "ok",
      label: "Setup secrets",
      detail: missingSetupSecrets.length ? `missing ${missingSetupSecrets.join(", ")}` : `${workspace.setupSecretNames?.length ?? 0} configured`
    });
    if (missingSetupSecrets.length) nextActions.push(`Add missing setup secrets: ${missingSetupSecrets.join(", ")}.`);

    checks.push({
      level: workspace.maintenanceScriptEnabled ? "ok" : workspace.maintenanceScript ? "warn" : "warn",
      label: "Maintenance script",
      detail: workspace.maintenanceScriptEnabled
        ? `enabled / ${workspace.maintenanceFailurePolicy ?? "continue"} on failure`
        : workspace.maintenanceScript
        ? "saved but disabled"
        : "not configured"
    });

    const caches = await this.controller.provider.listSetupCaches(state.workspaces.map(withWorkspaceRuntimeState));
    const cache = caches.find((entry) => entry.workspaceId === workspace.id);
    checks.push({
      level: cache?.status === "ready" ? "ok" : "warn",
      label: "Cache image",
      detail: cache ? `${cache.status}${cache.sizeBytes ? ` / ${formatBytes(cache.sizeBytes)}` : ""}` : "No setup cache image recorded for this workspace."
    });

    const running = await this.controller.provider.getWorkspaceStatus(workspace);
    if (running !== "running") {
      checks.push({
        level: "warn",
        label: "In-container PATH",
        detail: "Workspace is not running, so pnpm/runtime PATH was not checked."
      });
      nextActions.push("Start the workspace, then rerun setup doctor to verify pnpm inside the container.");
      return { workspace: attachedWorkspace, checks, nextActions };
    }

    const pathCheck = await this.controller.provider.exec(
      {
        workspaceId: workspace.id,
        cmd: "printf 'uid='; id -u; printf '\\npnpm='; command -v pnpm || true; printf '\\npnpmVersion='; pnpm --version 2>/dev/null || true; printf '\\nshim='; test -x .runtime/bin/pnpm && echo yes || echo no",
        timeoutMs: 60_000,
        maxOutputBytes: 100_000,
        env: commandEnv(workspace.runtimeEnv)
      },
      workspace
    );
    const output = `${pathCheck.stdout}\n${pathCheck.stderr}`;
    const uid = output.match(/uid=(\d+)/)?.[1];
    const pnpmPath = output.match(/pnpm=([^\n]+)/)?.[1]?.trim();
    const pnpmVersion = output.match(/pnpmVersion=([^\n]+)/)?.[1]?.trim();
    const shim = output.match(/shim=([^\n]+)/)?.[1]?.trim();
    checks.push({
      level: uid === "1000" ? "ok" : "warn",
      label: "Runtime user",
      detail: uid ? `uid ${uid}` : "Could not read container user."
    });
    checks.push({
      level: pnpmPath && pnpmVersion ? "ok" : "fail",
      label: "pnpm PATH",
      detail: pnpmPath && pnpmVersion ? `${pnpmPath} (${pnpmVersion})` : "pnpm is not available in the running workspace PATH."
    });
    checks.push({
      level: shim === "yes" ? "ok" : "warn",
      label: "Workspace pnpm shim",
      detail: shim === "yes" ? ".runtime/bin/pnpm is executable" : ".runtime/bin/pnpm is missing or not executable"
    });
    if (!pnpmPath || !pnpmVersion) {
      nextActions.push("Run workspace setup or recreate the runtime so the package-manager shim is installed and on PATH.");
    }
    return { workspace: attachedWorkspace, checks, nextActions };
  }

  async clearWorkspaceSetupCache(input: { workspaceId?: string } = {}): Promise<Workspace> {
    const state = await this.controller.store.read();
    const workspace = this.findWorkspace(state, input.workspaceId ?? state.currentWorkspaceId);
    await this.controller.provider.clearSetupCache(workspace);
    workspace.setupCacheImage = undefined;
    workspace.setupCacheCreatedAt = undefined;
    workspace.setupCacheStatus = "empty";
    workspace.setupCacheStaleReason = undefined;
    workspace.setupCacheFingerprint = undefined;
    workspace.lastUsedAt = new Date().toISOString();
    await this.controller.store.write(state);
    this.controller.logger.info("Workspace setup cache cleared", { workspaceId: workspace.id });
    return attachWorkspaceSource(workspace, state);
  }

  async listWorkspaceSetupCaches(): Promise<SetupCacheEntry[]> {
    const state = await this.controller.store.read();
    return this.controller.provider.listSetupCaches(state.workspaces.map(withWorkspaceRuntimeState));
  }

  listSetupPackagePresets(): SetupPackagePreset[] {
    return SETUP_PACKAGE_PRESETS.map((preset) => ({ ...preset, packages: [...preset.packages] }));
  }

  listRuntimeImagePresets(): RuntimeImagePreset[] {
    return RUNTIME_IMAGE_PRESETS.map((preset) => ({ ...preset }));
  }

  listSetupScriptTemplates(): SetupScriptTemplate[] {
    return SETUP_SCRIPT_TEMPLATES.map((template) => ({ ...template }));
  }

  async pruneWorkspaceSetupCaches(input: { mode?: "stale" | "all" } = {}): Promise<{
    removed: SetupCacheEntry[];
    mode: "stale" | "all";
  }> {
    const mode = input.mode ?? "stale";
    const state = await this.controller.store.read();
    const removed = await this.controller.provider.pruneSetupCaches({
      workspaces: state.workspaces.map(withWorkspaceRuntimeState),
      mode
    });
    const removedWorkspaceIds = new Set(
      removed.map((entry) => entry.workspaceId).filter((workspaceId): workspaceId is string => Boolean(workspaceId))
    );
    if (removedWorkspaceIds.size) {
      for (const workspace of state.workspaces) {
        if (!removedWorkspaceIds.has(workspace.id)) continue;
        workspace.setupCacheImage = undefined;
        workspace.setupCacheCreatedAt = undefined;
        workspace.setupCacheStatus = "empty";
        workspace.setupCacheStaleReason = undefined;
        workspace.setupCacheFingerprint = undefined;
        workspace.lastUsedAt = new Date().toISOString();
      }
      await this.controller.store.write(state);
    }
    this.controller.logger.info("Workspace setup caches pruned", { mode, removed: removed.length });
    return { removed, mode };
  }

  async listRuntimeOrphanResources(): Promise<RuntimeOrphanCleanupResult> {
    const state = await this.controller.store.read();
    const resources = await this.controller.provider.listOrphanResources(state.workspaces.map(withWorkspaceRuntimeState));
    return { resources, removed: [] };
  }

  async pruneRuntimeOrphanResources(): Promise<RuntimeOrphanCleanupResult> {
    const state = await this.controller.store.read();
    const resources = await this.controller.provider.listOrphanResources(state.workspaces.map(withWorkspaceRuntimeState));
    const removed = await this.controller.provider.pruneOrphanResources(state.workspaces.map(withWorkspaceRuntimeState));
    return { resources, removed };
  }

  async recreateWorkspace(input: { workspaceId?: string } = {}): Promise<Workspace> {
    const state = await this.controller.store.read();
    const workspace = this.findWorkspace(state, input.workspaceId ?? state.currentWorkspaceId);
    await ensureRuntimeGitExcludes(workspace.repoPath);
    await ensurePackageManagerShims(workspace.repoPath);
    await this.controller.provider.recreateWorkspace(workspace);
    workspace.status = "running";
    workspace.runtimeProfileAppliedFingerprint = runtimeProfileFingerprint(workspace);
    workspace.lastUsedAt = new Date().toISOString();
    state.currentWorkspaceId = workspace.id;
    await this.controller.store.write(state);
    await this.controller.service.syncPreviewMappings(state, workspace, { closeUnmapped: true });
    this.controller.logger.info("Workspace runtime recreated", { workspaceId: workspace.id });
    return this.status(workspace.id);
  }

  async assertWorkspaceQuota(workspace: Workspace): Promise<void> {
    const storage = await measureWorkspaceStorage(workspace, this.controller.config.workspaceQuotaBytes);
    if (storage.repoBytes > storage.quotaBytes) {
      throw new PolicyDeniedError(
        `Workspace quota exceeded (${formatBytes(storage.repoBytes)} > ${formatBytes(storage.quotaBytes)}).`
      );
    }
  }

  async runWorkspaceSetupForWorkspace(
    workspace: Workspace,
    input: { trigger: string; force?: boolean }
  ): Promise<ExecResult & { workspaceId: string; skipped?: boolean; logPath?: string }> {
    const packageScript = setupPackageInstallScript(
      workspace.setupPackagePresets ?? [],
      workspace.setupPackages ?? []
    );
    const userScript = normalizeSetupScript(workspace.setupScript ?? "");
    const script = [packageScript, userScript].filter(Boolean).join("\n");
    const setupEnabled = Boolean(packageScript || workspace.setupScriptEnabled);
    if (!script || (!input.force && !setupEnabled)) {
      const status = script ? "skipped" : "not_configured";
      await this.updateWorkspaceSetupResult(workspace.id, {
        setupLastStatus: status,
        setupLastExitCode: null
      });
      return {
        workspaceId: workspace.id,
        skipped: true,
        exitCode: 0,
        stdout: script
          ? "Workspace setup script is disabled."
          : "No workspace setup script or package presets configured.",
        stderr: "",
        timedOut: false,
        risk: "safe"
      };
    }

    await ensureRuntimeGitExcludes(workspace.repoPath);
    await ensurePackageManagerShims(workspace.repoPath);
    const running = await this.controller.provider.getWorkspaceStatus(workspace);
    if (running !== "running") {
      throw new PolicyDeniedError("Workspace is not running. Start it before running setup.");
    }

    const startedAt = new Date().toISOString();
    const logPath = path.join(workspace.rootPath, ".runtime", "logs", `setup-${Date.now()}.log`);
    await fs.mkdir(path.dirname(logPath), { recursive: true });
    await this.updateWorkspaceSetupResult(workspace.id, {
      setupLastStatus: "running",
      setupLastRunAt: startedAt,
      setupLastExitCode: null,
      setupLastLogPath: logPath
    });

    const setupEnv = await this.controller.secret.workspaceSetupEnv(workspace, {
      VYNODEA_SETUP_TRIGGER: input.trigger
    });
    const setupSecretValues = await this.controller.secret.workspaceSetupSecretValues(workspace);
    let result: ExecResult;
    try {
      result = await this.controller.provider.setupExec(
        {
          workspaceId: workspace.id,
          cmd: script,
          packageInstallCmd: packageScript || undefined,
          userSetupCmd: userScript || undefined,
          timeoutMs: WORKSPACE_SETUP_TIMEOUT_MS,
          maxOutputBytes: WORKSPACE_SETUP_MAX_OUTPUT_BYTES,
          env: commandEnv(setupEnv)
        },
        workspace
      );
    } catch (error) {
      result = {
        exitCode: 1,
        stdout: "",
        stderr: error instanceof Error ? error.message : String(error),
        timedOut: false,
        risk: classifyCommandRisk(script)
      };
    }

    const safeResult = {
      ...result,
      stdout: redactSecretValues(result.stdout, setupSecretValues),
      stderr: redactSecretValues(result.stderr, setupSecretValues)
    };
    const output = [
      `$ ${script}`,
      `trigger=${input.trigger}`,
      `exitCode=${safeResult.exitCode}`,
      safeResult.stdout ? `\n--- stdout ---\n${safeResult.stdout}` : "",
      safeResult.stderr ? `\n--- stderr ---\n${safeResult.stderr}` : ""
    ]
      .filter(Boolean)
      .join("\n");
    await fs.writeFile(logPath, output, "utf8");
    await this.updateWorkspaceSetupResult(workspace.id, {
      setupLastStatus: result.exitCode === 0 && !result.timedOut ? "success" : "failed",
      setupLastRunAt: startedAt,
      setupLastExitCode: result.exitCode,
      setupLastLogPath: logPath,
      ...(workspace.setupCacheEnabled !== false
        ? {
            setupCacheImage: workspaceSetupCacheImage(workspace),
            setupCacheCreatedAt:
              result.exitCode === 0 && !result.timedOut ? new Date().toISOString() : workspace.setupCacheCreatedAt,
            setupCacheStatus: result.exitCode === 0 && !result.timedOut ? "ready" : "failed",
            setupCacheStaleReason: undefined,
            setupCacheFingerprint:
              result.exitCode === 0 && !result.timedOut
                ? setupCacheFingerprint(workspace)
                : workspace.setupCacheFingerprint,
            runtimeProfileAppliedFingerprint:
              result.exitCode === 0 && !result.timedOut
                ? runtimeProfileFingerprint(workspace)
                : workspace.runtimeProfileAppliedFingerprint
          }
        : { setupCacheStatus: "empty", setupCacheStaleReason: undefined })
    });
    this.controller.logger.info("Workspace setup script finished", {
      workspaceId: workspace.id,
      trigger: input.trigger,
      exitCode: result.exitCode,
      timedOut: result.timedOut
    });
    return { ...safeResult, workspaceId: workspace.id, logPath };
  }

  async runWorkspaceMaintenanceForWorkspace(
    workspace: Workspace,
    input: { trigger: string; force?: boolean }
  ): Promise<ExecResult & { workspaceId: string; skipped?: boolean; logPath?: string }> {
    const script = normalizeSetupScript(workspace.maintenanceScript ?? "");
    if (!script || (!input.force && !workspace.maintenanceScriptEnabled)) {
      const status = script ? "skipped" : "not_configured";
      await this.updateWorkspaceMaintenanceResult(workspace.id, {
        maintenanceLastStatus: status,
        maintenanceLastExitCode: null
      });
      return {
        workspaceId: workspace.id,
        skipped: true,
        exitCode: 0,
        stdout: script
          ? "Workspace maintenance script is disabled."
          : "No workspace maintenance script configured.",
        stderr: "",
        timedOut: false,
        risk: "safe"
      };
    }

    await ensureRuntimeGitExcludes(workspace.repoPath);
    await ensurePackageManagerShims(workspace.repoPath);
    const running = await this.controller.provider.getWorkspaceStatus(workspace);
    if (running !== "running") {
      throw new PolicyDeniedError("Workspace is not running. Start it before running maintenance.");
    }

    const startedAt = new Date().toISOString();
    const logPath = path.join(workspace.rootPath, ".runtime", "logs", `maintenance-${Date.now()}.log`);
    await fs.mkdir(path.dirname(logPath), { recursive: true });
    await this.updateWorkspaceMaintenanceResult(workspace.id, {
      maintenanceLastStatus: "running",
      maintenanceLastRunAt: startedAt,
      maintenanceLastExitCode: null,
      maintenanceLastLogPath: logPath
    });

    const maintenanceEnv = await this.controller.secret.workspaceSetupEnv(workspace, {
      VYNODEA_MAINTENANCE_TRIGGER: input.trigger
    });
    const setupSecretValues = await this.controller.secret.workspaceSetupSecretValues(workspace);
    let result: ExecResult;
    try {
      result = await this.controller.provider.exec(
        {
          workspaceId: workspace.id,
          cmd: script,
          timeoutMs: WORKSPACE_SETUP_TIMEOUT_MS,
          maxOutputBytes: WORKSPACE_SETUP_MAX_OUTPUT_BYTES,
          env: commandEnv(maintenanceEnv)
        },
        workspace
      );
    } catch (error) {
      result = {
        exitCode: 1,
        stdout: "",
        stderr: error instanceof Error ? error.message : String(error),
        timedOut: false,
        risk: classifyCommandRisk(script)
      };
    }

    const safeResult = {
      ...result,
      stdout: redactSecretValues(result.stdout, setupSecretValues),
      stderr: redactSecretValues(result.stderr, setupSecretValues)
    };
    const output = [
      `$ ${script}`,
      `trigger=${input.trigger}`,
      `exitCode=${safeResult.exitCode}`,
      safeResult.stdout ? `\n--- stdout ---\n${safeResult.stdout}` : "",
      safeResult.stderr ? `\n--- stderr ---\n${safeResult.stderr}` : ""
    ]
      .filter(Boolean)
      .join("\n");
    await fs.writeFile(logPath, output, "utf8");
    await this.updateWorkspaceMaintenanceResult(workspace.id, {
      maintenanceLastStatus: result.exitCode === 0 && !result.timedOut ? "success" : "failed",
      maintenanceLastRunAt: startedAt,
      maintenanceLastExitCode: result.exitCode,
      maintenanceLastLogPath: logPath
    });
    this.controller.logger.info("Workspace maintenance script finished", {
      workspaceId: workspace.id,
      trigger: input.trigger,
      exitCode: result.exitCode,
      timedOut: result.timedOut
    });
    if ((result.exitCode !== 0 || result.timedOut) && workspace.maintenanceFailurePolicy === "fail") {
      throw new PolicyDeniedError(`Workspace maintenance failed. See ${logPath}`);
    }
    return { ...safeResult, workspaceId: workspace.id, logPath };
  }

  private async updateWorkspaceSetupResult(
    workspaceId: string,
    fields: Pick<Workspace, "setupLastStatus"> &
      Partial<
        Pick<
          Workspace,
          | "setupLastRunAt"
          | "setupLastExitCode"
          | "setupLastLogPath"
          | "setupCacheImage"
          | "setupCacheCreatedAt"
          | "setupCacheStatus"
          | "setupCacheStaleReason"
          | "setupCacheFingerprint"
          | "runtimeProfileAppliedFingerprint"
        >
      >
  ): Promise<void> {
    const state = await this.controller.store.read();
    const workspace = state.workspaces.find((item) => item.id === workspaceId);
    if (!workspace) return;
    workspace.setupLastStatus = fields.setupLastStatus;
    if ("setupLastRunAt" in fields) workspace.setupLastRunAt = fields.setupLastRunAt;
    if ("setupLastExitCode" in fields) workspace.setupLastExitCode = fields.setupLastExitCode;
    if ("setupLastLogPath" in fields) workspace.setupLastLogPath = fields.setupLastLogPath;
    if ("setupCacheImage" in fields) workspace.setupCacheImage = fields.setupCacheImage;
    if ("setupCacheCreatedAt" in fields) workspace.setupCacheCreatedAt = fields.setupCacheCreatedAt;
    if ("setupCacheStatus" in fields) workspace.setupCacheStatus = fields.setupCacheStatus;
    if ("setupCacheStaleReason" in fields) workspace.setupCacheStaleReason = fields.setupCacheStaleReason;
    if ("setupCacheFingerprint" in fields) workspace.setupCacheFingerprint = fields.setupCacheFingerprint;
    if ("runtimeProfileAppliedFingerprint" in fields) {
      workspace.runtimeProfileAppliedFingerprint = fields.runtimeProfileAppliedFingerprint;
    }
    await this.controller.store.write(state);
  }

  private async updateWorkspaceMaintenanceResult(
    workspaceId: string,
    fields: Pick<Workspace, "maintenanceLastStatus"> &
      Partial<Pick<Workspace, "maintenanceLastRunAt" | "maintenanceLastExitCode" | "maintenanceLastLogPath">>
  ): Promise<void> {
    const state = await this.controller.store.read();
    const workspace = state.workspaces.find((item) => item.id === workspaceId);
    if (!workspace) return;
    workspace.maintenanceLastStatus = fields.maintenanceLastStatus;
    if ("maintenanceLastRunAt" in fields) workspace.maintenanceLastRunAt = fields.maintenanceLastRunAt;
    if ("maintenanceLastExitCode" in fields) workspace.maintenanceLastExitCode = fields.maintenanceLastExitCode;
    if ("maintenanceLastLogPath" in fields) workspace.maintenanceLastLogPath = fields.maintenanceLastLogPath;
    await this.controller.store.write(state);
  }

  // --- Dependency Detection Helpers ---
  private async dependencyDetails(
    repoPath: string,
    packageManager: string,
    evidence: string[]
  ): Promise<{
    packageManager: string;
    evidence: string[];
    availableOnPath: boolean;
    recommendedCommand?: string;
    scripts?: string[];
    knownIssues?: string[];
  }> {
    const command = packageManagerBinary(packageManager);
    const availableOnPath = command ? (await execa("which", [command], { reject: false })).exitCode === 0 : false;
    const scripts = await this.packageJsonScripts(repoPath);
    const recommendedCommand = packageManager === "unknown" ? undefined : runScriptCommand(packageManager, "<script>");
    const knownIssues: string[] = [];
    if (!availableOnPath && ["pnpm", "yarn"].includes(packageManager)) {
      knownIssues.push(`${packageManager} is not on PATH; Vynodea uses corepack for package-manager commands.`);
    }
    return { packageManager, evidence, availableOnPath, recommendedCommand, scripts, knownIssues };
  }

  private async packageJsonScripts(repoPath: string): Promise<string[]> {
    try {
      const parsed = JSON.parse(
        await fs.readFile(path.join(repoPath, "package.json"), "utf8")
      ) as { scripts?: Record<string, unknown> };
      return Object.keys(parsed.scripts ?? {}).sort();
    } catch {
      return [];
    }
  }

  async detectDependencies(): Promise<{
    packageManager: string;
    evidence: string[];
    availableOnPath: boolean;
    recommendedCommand?: string;
    scripts?: string[];
    knownIssues?: string[];
  }> {
    const workspace = await this.currentWorkspace();
    const checks: Array<[string, string[]]> = [
      ["pnpm", ["pnpm-lock.yaml", "package.json"]],
      ["npm", ["package-lock.json", "package.json"]],
      ["yarn", ["yarn.lock", "package.json"]],
      ["uv", ["uv.lock", "pyproject.toml"]],
      ["poetry", ["poetry.lock", "pyproject.toml"]],
      ["pip", ["requirements.txt"]],
      ["cargo", ["Cargo.toml"]],
      ["go", ["go.mod"]],
      ["maven", ["pom.xml"]]
    ];
    for (const [packageManager, files] of checks) {
      const evidence: string[] = [];
      for (const file of files) {
        const filepath = path.join(workspace.repoPath, file);
        const exists = await fs.stat(filepath).then((stat) => stat.isFile()).catch(() => false);
        if (exists) evidence.push(file);
      }
      if (
        evidence.length === files.length ||
        evidence.some((file) => file.endsWith("lock.yaml") || file.endsWith(".lock") || file.includes("lock")) ||
        (packageManager === "npm" && evidence.includes("package.json"))
      ) {
        return this.dependencyDetails(workspace.repoPath, packageManager, evidence);
      }
    }
    return this.dependencyDetails(workspace.repoPath, "unknown", []);
  }

  async installDependencies(input: { packageManager?: string; approvalId?: string } = {}): Promise<ExecResult> {
    const workspace = await this.currentWorkspace();
    assertDependencyAllowedByNetworkPolicy(workspace.networkPolicy);
    const detected = await this.detectDependencies();
    const packageManager = input.packageManager ?? detected.packageManager;
    const cmd = installCommand(packageManager);
    return this.controller.process.exec({ cmd, approvalId: input.approvalId });
  }

  async addDependency(input: {
    name: string;
    dev?: boolean;
    packageManager?: string;
    approvalId?: string;
  }): Promise<ExecResult> {
    const workspace = await this.currentWorkspace();
    assertDependencyAllowedByNetworkPolicy(workspace.networkPolicy);
    const detected = await this.detectDependencies();
    const packageManager = input.packageManager ?? detected.packageManager;
    const cmd = addCommand(packageManager, input.name, input.dev ?? false);
    return this.controller.process.exec({ cmd, approvalId: input.approvalId });
  }

  async runPackageScript(input: {
    script: string;
    packageManager?: string;
    args?: string[];
    approvalId?: string;
  }): Promise<ExecResult> {
    const workspace = await this.currentWorkspace();
    assertDependencyAllowedByNetworkPolicy(workspace.networkPolicy);
    const script = input.script.trim();
    if (!/^[a-zA-Z0-9:_-]+$/.test(script)) throw new PolicyDeniedError("Script name contains unsupported characters.");
    const args = input.args ?? [];
    for (const arg of args) {
      if (!/^[a-zA-Z0-9@._/=:,-]+$/.test(arg)) throw new PolicyDeniedError("Script argument contains unsupported characters.");
    }
    const detected = await this.detectDependencies();
    const packageManager = input.packageManager ?? detected.packageManager;
    const cmd = runScriptCommand(packageManager, script, args);
    return this.controller.process.exec({ cmd, approvalId: input.approvalId });
  }
}

function packageManagerBinary(packageManager: string): string | undefined {
  if (["pnpm", "npm", "yarn", "uv", "poetry", "pip", "cargo", "go"].includes(packageManager)) return packageManager;
  if (packageManager === "maven") return "mvn";
  return undefined;
}

function recommendedSourceAction(input: {
  workspaceSource: boolean;
  uncommittedTrackedFiles: string[];
  untrackedFiles: string[];
  stashes: Array<{ ref: string; message: string }>;
  aheadBy: number;
  behindBy: number;
}): string {
  if (!input.workspaceSource) return "Link this workspace to a GitHub repository source before refreshing.";
  if (input.uncommittedTrackedFiles.length || input.untrackedFiles.length) {
    return "Review local changes, then commit, stash, draft, discard, or refresh with an explicit localChanges mode.";
  }
  if (input.behindBy > 0 && input.aheadBy > 0) return "Local and source both moved; inspect diff/log before refreshing.";
  if (input.behindBy > 0) return "Refresh workspace from the source branch.";
  if (input.aheadBy > 0) return "Create or update a PR draft for local commits.";
  if (input.stashes.length) return "Workspace is clean; review stashes if any are still needed.";
  return "Workspace is clean and aligned.";
}

function normalizeRuntimeImage(image: string | undefined): string | undefined {
  const value = image?.trim();
  if (!value) return undefined;
  if (!/^[a-zA-Z0-9][a-zA-Z0-9._/:@-]{0,255}$/.test(value)) {
    throw new PolicyDeniedError("Runtime image must be a Docker image reference without whitespace.");
  }
  return value;
}

function normalizeRuntimeEnv(env: Record<string, string>): Record<string, string> {
  const normalized: Record<string, string> = {};
  for (const [key, value] of Object.entries(env)) {
    if (!/^[A-Za-z_][A-Za-z0-9_]{0,63}$/.test(key)) {
      throw new PolicyDeniedError("Environment variable names must match /^[A-Za-z_][A-Za-z0-9_]{0,63}$/.");
    }
    if (value.length > 8_000) throw new PolicyDeniedError(`Environment variable ${key} is too large.`);
    normalized[key] = value;
  }
  return normalized;
}

function normalizeSetupSecretNames(names: string[]): string[] {
  const unique = Array.from(new Set(names.map((name) => name.trim()).filter(Boolean)));
  for (const name of unique) {
    if (!/^[A-Z_][A-Z0-9_]{0,63}$/.test(name)) {
      throw new PolicyDeniedError("Secret names must match /^[A-Z_][A-Z0-9_]{0,63}$/.");
    }
  }
  return unique.slice(0, 50);
}

function normalizeSetupPackagePresets(presets: string[]): string[] {
  const unique = Array.from(new Set(presets.map((preset) => preset.trim()).filter(Boolean)));
  const allowed = new Set(setupPackagePresetMap.keys());
  for (const preset of unique) {
    if (!allowed.has(preset)) throw new PolicyDeniedError(`Unsupported setup package preset: ${preset}`);
  }
  return unique.slice(0, 20);
}

function normalizeSetupPackages(packages: string[]): string[] {
  const unique = Array.from(new Set(packages.map((name) => name.trim()).filter(Boolean)));
  for (const name of unique) {
    if (!/^[a-z0-9][a-z0-9+.-]{0,119}$/u.test(name)) {
      throw new PolicyDeniedError(`Unsupported setup package name: ${name}`);
    }
  }
  return unique.slice(0, 100);
}

function setupPackageInstallScript(presets: string[], packages: string[]): string {
  const allPackages = [
    ...normalizeSetupPackagePresets(presets).flatMap((preset) => setupPackagePresetMap.get(preset)?.packages ?? []),
    ...normalizeSetupPackages(packages)
  ];
  const uniquePackages = Array.from(new Set(allPackages)).sort();
  if (!uniquePackages.length) return "";
  return [
    "export DEBIAN_FRONTEND=noninteractive",
    "apt-get update",
    `apt-get install -y --no-install-recommends ${uniquePackages.join(" ")}`,
    "rm -rf /var/lib/apt/lists/*"
  ].join("\n");
}

async function runtimeArtifactPaths(repoPath: string): Promise<string[]> {
  const RUNTIME_ARTIFACT_PATHS = [
    ".runtime",
    ".vynodea",
    ".npm-cache",
    ".pnpm-home",
    ".yarn-cache",
    ".pip-cache",
    ".uv-cache",
    ".cargo-home",
    ".go-cache"
  ];
  const paths: string[] = [];
  for (const artifact of RUNTIME_ARTIFACT_PATHS) {
    const exists = await fs.stat(path.join(repoPath, artifact)).then(() => true).catch(() => false);
    if (exists) paths.push(artifact);
  }
  return paths;
}

function markWorkspaceProcessesStopped(state: RuntimeState, workspaceId: string): void {
  const now = new Date().toISOString();
  for (const processRecord of state.processes) {
    if (processRecord.workspaceId !== workspaceId || processRecord.status !== "running") continue;
    processRecord.status = "stopped";
    processRecord.endedAt = now;
  }
}
