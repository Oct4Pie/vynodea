// SPDX-License-Identifier: Apache-2.0
import fs from "node:fs/promises";
import path from "node:path";
import { git } from "../../helpers/git.js";
import {
  type PermissionMode,
  NotFoundError,
  PolicyDeniedError,
  type RuntimeProviderName,
  type Workspace,
  type RuntimeState,
} from "@vynodea/shared";
import type { RuntimeController } from "../../runtimeController.js";
import {
  id,
  slugify,
  ensureRuntimeGitExcludes,
  ensurePackageManagerShims,
  attachWorkspaceSource,
  attachWorkspaceSources,
  runtimeProfileFingerprint,
} from "../../helpers/sharedHelpers.js";
import { parseTemplateMetadata, writeWorkspaceTemplateMetadata, type TemplateMetadata } from "../../templateMetadata.js";
import { assertNotRoot, isInside } from "../../../policy/permissions.js";

export class WorkspaceLifecycleManager {
  constructor(private readonly controller: RuntimeController) {}

  findWorkspace(state: RuntimeState, workspaceId?: string): Workspace {
    if (!workspaceId) throw new PolicyDeniedError("workspaceId is required.");
    const workspace = state.workspaces.find((item) => item.id === workspaceId);
    if (!workspace) throw new NotFoundError("Workspace not found.");
    return workspace;
  }

  async listWorkspaces(): Promise<Workspace[]> {
    const state = await this.controller.store.read();
    return attachWorkspaceSources(state);
  }

  async workspaceAttachmentStatus(): Promise<{ attached: false; workspaceId: null; message: string }> {
    return {
      attached: false,
      workspaceId: null,
      message: "No MCP session workspace is attached. Pass workspaceId explicitly or attach the MCP session first."
    };
  }

  async createWorkspace(input: { name: string; projectName?: string; template?: string; runtimeProvider?: RuntimeProviderName; permissionMode?: PermissionMode; approvalId?: string }): Promise<Workspace> {
    const device = input.runtimeProvider === "device";
    const accessMode = input.permissionMode ?? "workspace-write";
    if (device || accessMode === "full-access") {
      if (device && accessMode === "full-access") assertNotRoot("full-access");
      await this.controller.approval.gate({
        approvalId: input.approvalId,
        action: "workspace.create",
        risk: accessMode === "full-access" ? "high" : "medium",
        request: { name: input.name, projectName: input.projectName ?? null, runtimeProvider: input.runtimeProvider ?? "docker", permissionMode: accessMode },
        reason: `Create ${device ? "on-device " : ""}workspace ${input.name} (${accessMode})`
      });
    }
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
      runtimeProvider: input.runtimeProvider ?? "docker",
      permissionMode: input.permissionMode,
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
    runtimeProvider: RuntimeProviderName;
    permissionMode?: PermissionMode;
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
      runtimeProvider: input.runtimeProvider,
      rootPath,
      repoPath,
      status: "created",
      createdAt: now,
      lastUsedAt: now,
      networkPolicy: "open",
      permissionMode: input.permissionMode ?? "workspace-write",
      ...(input.runtimeProvider === "device" ? { restrictReads: true } : { containerName: `vynodea_${workspaceId}_dev`, networkName: `vynodea_${workspaceId}` })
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
    try {
      await this.controller.provider.createWorkspace(workspace);
      workspace.runtimeProfileAppliedFingerprint = runtimeProfileFingerprint(workspace);
    } catch (error) {
      workspace.status = "error";
      await fs.rm(rootPath, { recursive: true, force: true }).catch(() => undefined);
      this.controller.logger.warn("Workspace creation failed", {
        workspaceId: workspace.id,
        name: workspace.name,
        error: error instanceof Error ? error.message : String(error)
      });
      throw error;
    }
    this.controller.logger.info("Workspace created", {
      workspaceId: workspace.id,
      name: workspace.name,
      template: input.template ?? null
    });

    state.workspaces.push(workspace);
    await this.controller.store.write(state);
    return workspace;
  }

  async listTemplates(): Promise<TemplateMetadata[]> {
    const entries = await fs.readdir(this.controller.config.templatesDir, { withFileTypes: true }).catch((error: unknown) => {
      if (hasErrorCode(error, "ENOENT")) return [];
      throw error;
    });
    const templates: TemplateMetadata[] = [];
    for (const entry of entries) {
      if (!entry.isDirectory()) continue;
      const metadataPath = path.join(this.controller.config.templatesDir, entry.name, "template.json");
      try {
        const raw = await fs.readFile(metadataPath, "utf8");
        templates.push(parseTemplateMetadata(raw));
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
      await git(["init"], { cwd: repoPath });
    }
  }

  private async applyTemplate(templateName: string, repoPath: string): Promise<TemplateMetadata> {
    if (!/^[a-zA-Z0-9._-]+$/.test(templateName)) {
      throw new PolicyDeniedError("Invalid template name.");
    }
    const templateRoot = path.join(this.controller.config.templatesDir, templateName);
    const starterPath = path.join(templateRoot, "starter");
    const metadataPath = path.join(templateRoot, "template.json");
    const stat = await fs.stat(starterPath).catch((error: unknown) => {
      if (hasErrorCode(error, "ENOENT")) return undefined;
      throw error;
    });
    if (!stat?.isDirectory()) {
      throw new NotFoundError(`Template not found: ${templateName}`);
    }
    const metadata = parseTemplateMetadata(await fs.readFile(metadataPath, "utf8"));
    await fs.cp(starterPath, repoPath, { recursive: true, errorOnExist: false });
    return metadata;
  }

  async attachWorkspace(workspaceIdOrName: string): Promise<Workspace> {
    const state = await this.controller.store.read();
    const workspace = state.workspaces.find(
      (item) => item.id === workspaceIdOrName || item.name === workspaceIdOrName || slugify(item.name) === slugify(workspaceIdOrName)
    );
    if (!workspace) throw new NotFoundError("Workspace not found.");
    workspace.lastUsedAt = new Date().toISOString();
    await this.controller.store.write(state);
    this.controller.logger.info("Workspace resolved for attachment", { workspaceId: workspace.id, name: workspace.name });
    return attachWorkspaceSource(workspace, state);
  }

  async startWorkspace(workspaceId?: string): Promise<Workspace> {
    const state = await this.controller.store.read();
    const workspace = this.findWorkspace(state, workspaceId);
    await ensureRuntimeGitExcludes(workspace);
    await ensurePackageManagerShims(workspace);
    try {
      await this.controller.provider.startWorkspace(workspace);
    } catch (error) {
      workspace.status = "error";
      workspace.lastUsedAt = new Date().toISOString();
      await this.controller.store.write(state);
      this.controller.logger.warn("Workspace start failed", {
        workspaceId: workspace.id,
        error: error instanceof Error ? error.message : String(error)
      });
      throw error;
    }
    workspace.status = "running";
    workspace.lastUsedAt = new Date().toISOString();
    await this.controller.store.write(state);
    await this.controller.service.syncPreviewMappings(state, workspace, { closeUnmapped: true });
    this.controller.logger.info("Workspace started", { workspaceId: workspace.id });
    await this.controller.workspace.runWorkspaceSetupForWorkspace(workspace, { trigger: "workspace.start" });
    return this.controller.workspace.status(workspace.id);
  }

  async stopWorkspace(workspaceId?: string): Promise<Workspace> {
    const state = await this.controller.store.read();
    const workspace = this.findWorkspace(state, workspaceId);
    await this.controller.process.reconcileProcessRecords(state, workspace.id);
    await this.controller.process.cleanupProcesses({ workspaceId: workspace.id });
    await this.controller.provider.stopWorkspace(workspace);
    workspace.status = "stopped";
    workspace.lastUsedAt = new Date().toISOString();
    await this.controller.store.write(state);
    await this.controller.service.syncPreviewMappings(state, workspace, { closeUnmapped: true });
    this.controller.logger.info("Workspace stopped", { workspaceId: workspace.id });
    return this.controller.workspace.status(workspace.id);
  }

  async status(workspaceId?: string): Promise<Workspace> {
    const state = await this.controller.store.read();
    const workspace = this.findWorkspace(state, workspaceId);
    let providerStatus: Workspace["status"];
    try {
      providerStatus = await this.controller.provider.getWorkspaceStatus(workspace);
    } catch (error) {
      workspace.status = "error";
      workspace.lastUsedAt = new Date().toISOString();
      await this.controller.store.write(state);
      this.controller.logger.warn("Workspace status check failed", {
        workspaceId: workspace.id,
        error: error instanceof Error ? error.message : String(error)
      });
      throw error;
    }
    if (workspace.status !== providerStatus) {
      workspace.status = providerStatus;
      await this.controller.store.write(state);
    }
    const access = await this.controller.permissions.access(workspace);
    return { ...attachWorkspaceSource(workspace, state), bypass: access.bypass, access };
  }

  async deleteWorkspace(input: {
    workspaceId?: string;
    approvalId?: string;
  }): Promise<{ deletedWorkspaceId: string }> {
    const state = await this.controller.store.read();
    const workspace = this.findWorkspace(state, input.workspaceId);
    await this.controller.approval.gate({
      approvalId: input.approvalId,
      action: "workspace.deleteWorkspace",
      risk: "high",
      workspaceId: workspace.id,
      request: {},
      reason: workspace.folderPath ? `Remove ${workspace.name} from Vynodea (the folder stays)` : `Delete workspace ${workspace.name}`
    });

    await this.controller.process.reconcileProcessRecords(state, workspace.id);
    await this.controller.process.cleanupProcesses({ workspaceId: workspace.id });
    await this.controller.provider.destroyWorkspace(workspace);
    if (workspace.folderPath) {
      // rootPath only holds Vynodea's logs and checkpoints; the user's folder is never removed.
      if (isInside(workspace.folderPath, workspace.rootPath) || !isInside(workspace.rootPath, this.controller.config.workspaceRoot)) {
        throw new PolicyDeniedError("Refusing to delete: the workspace data folder overlaps the opened folder.");
      }
      await this.controller.checkpoints.removeAll(workspace);
      await this.controller.permissions.removeWorkspaceRules(workspace.id);
    }
    await fs.rm(workspace.rootPath, { recursive: true, force: true }).catch(() => undefined);
    await this.controller.secrets.deleteWorkspace(workspace.id);

    state.workspaces = state.workspaces.filter((item) => item.id !== workspace.id);
    state.gitWorkspaceSources = state.gitWorkspaceSources.filter((item) => item.workspaceId !== workspace.id);
    state.previews = state.previews.filter((item) => item.workspaceId !== workspace.id);
    state.processes = state.processes.filter((item) => item.workspaceId !== workspace.id);
    await this.controller.store.write(state);
    await this.controller.store.dropWorkspaceFromApps(workspace.id);
    this.controller.logger.info("Workspace deleted", { workspaceId: workspace.id });
    return { deletedWorkspaceId: workspace.id };
  }

  async archiveWorkspace(input: { workspaceId?: string; approvalId?: string }): Promise<Workspace> {
    const state = await this.controller.store.read();
    const workspace = this.findWorkspace(state, input.workspaceId);
    await this.controller.approval.gate({
      approvalId: input.approvalId,
      action: "workspace.archiveWorkspace",
      risk: "high",
      workspaceId: workspace.id,
      request: {},
      reason: `Archive workspace ${workspace.name}`
    });
    await this.controller.process.reconcileProcessRecords(state, workspace.id);
    await this.controller.process.cleanupProcesses({ workspaceId: workspace.id });
    await this.controller.provider.stopWorkspace(workspace);
    workspace.status = "stopped";
    workspace.lastUsedAt = new Date().toISOString();
    const project = state.projects.find((item) => item.id === workspace.projectId);
    if (project) {
      project.archivedAt = new Date().toISOString();
    }
    await this.controller.store.write(state);
    await this.controller.service.syncPreviewMappings(state, workspace, { closeUnmapped: true });
    this.controller.logger.info("Workspace archived", { workspaceId: workspace.id });
    return this.controller.workspace.status(workspace.id);
  }

  async recreateWorkspace(input: { workspaceId?: string } = {}): Promise<Workspace> {
    const state = await this.controller.store.read();
    const workspace = this.findWorkspace(state, input.workspaceId);
    await ensureRuntimeGitExcludes(workspace);
    await ensurePackageManagerShims(workspace);
    try {
      await this.controller.provider.recreateWorkspace(workspace);
    } catch (error) {
      workspace.status = "error";
      workspace.lastUsedAt = new Date().toISOString();
      await this.controller.store.write(state);
      this.controller.logger.warn("Workspace runtime recreate failed", {
        workspaceId: workspace.id,
        error: error instanceof Error ? error.message : String(error)
      });
      throw error;
    }
    workspace.status = "running";
    workspace.runtimeProfileAppliedFingerprint = runtimeProfileFingerprint(workspace);
    workspace.lastUsedAt = new Date().toISOString();
    await this.controller.store.write(state);
    await this.controller.service.syncPreviewMappings(state, workspace, { closeUnmapped: true });
    this.controller.logger.info("Workspace runtime recreated", { workspaceId: workspace.id });
    return this.controller.workspace.status(workspace.id);
  }
}

function hasErrorCode(error: unknown, code: string): boolean {
  return typeof error === "object" && error !== null && "code" in error && Reflect.get(error, "code") === code;
}
