import fs from "node:fs/promises";
import path from "node:path";
import { execa } from "execa";
import {
  NotFoundError,
  PolicyDeniedError,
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
import { writeWorkspaceTemplateMetadata, type TemplateMetadata } from "../../templateMetadata.js";

export class WorkspaceLifecycleManager {
  constructor(private readonly controller: RuntimeController) {}

  findWorkspace(state: RuntimeState, workspaceId?: string): Workspace {
    const workspace = state.workspaces.find((item) => item.id === workspaceId);
    if (!workspace) throw new NotFoundError("Workspace not found.");
    return workspace;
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
    await this.controller.workspace.runWorkspaceSetupForWorkspace(workspace, { trigger: "workspace.start" });
    return this.controller.workspace.status(workspace.id);
  }

  async stopWorkspace(workspaceId?: string): Promise<Workspace> {
    const state = await this.controller.store.read();
    const workspace = this.findWorkspace(state, workspaceId ?? state.currentWorkspaceId);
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
    const workspace = this.findWorkspace(state, workspaceId ?? state.currentWorkspaceId);
    const providerStatus = await this.controller.provider.getWorkspaceStatus(workspace);
    if (workspace.status !== providerStatus) {
      workspace.status = providerStatus;
      await this.controller.store.write(state);
    }
    return attachWorkspaceSource(workspace, state);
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
    await this.controller.process.cleanupProcesses({ workspaceId: workspace.id });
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

  async archiveWorkspace(input: { workspaceId?: string }): Promise<Workspace> {
    const state = await this.controller.store.read();
    const workspace = this.findWorkspace(state, input.workspaceId ?? state.currentWorkspaceId);
    await this.controller.process.reconcileProcessRecords(state, workspace.id);
    await this.controller.process.cleanupProcesses({ workspaceId: workspace.id });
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
    return this.controller.workspace.status(workspace.id);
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
    return this.controller.workspace.status(workspace.id);
  }
}
