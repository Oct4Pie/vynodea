import fs from "node:fs/promises";
import { createReadStream, createWriteStream } from "node:fs";
import type { ChildProcess } from "node:child_process";
import crypto from "node:crypto";
import path from "node:path";
import readline from "node:readline";
import { execa } from "execa";
import {
  type Approval,
  type GitHubRepoSource,
  type GitWorkspaceSource,
  type ManagedProcess,
  type Preview,
  NotFoundError,
  PolicyDeniedError,
  type ExecInput,
  type ExecResult,
  type Project,
  type RuntimeImagePreset,
  type RuntimeOrphanCleanupResult,
  type PullRequestDraft,
  type RiskLevel,
  type RuntimeState,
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
import { approvalRequiredForRisk } from "../policy/approvalPolicy.js";
import { assertDependencyAllowedByNetworkPolicy, assertExecAllowedByNetworkPolicy, assertPreviewAllowedByNetworkPolicy, assertServiceAllowedByNetworkPolicy } from "../policy/networkPolicy.js";
import { classifyCommandRisk } from "../policy/riskClassifier.js";
import { normalizeWorkspaceRelativePath, resolveWorkspacePath } from "../policy/pathPolicy.js";
import { StateStore } from "./stateStore.js";
import { SecretsStore } from "./secretsStore.js";
import { appendWorkspaceSnapshot, listWorkspaceSnapshots, pruneWorkspaceSnapshots, snapshotDirectory, snapshotRepoPath, snapshotTemplateMetadataPath } from "./snapshots.js";
import { measureWorkspaceStorage, type WorkspaceStorageStatus } from "./storage.js";
import { writeWorkspaceTemplateMetadata, type TemplateMetadata } from "./templateMetadata.js";
import type { RuntimeProvider } from "./types.js";
import { BrowserSessionManager } from "./browserSession.js";
import { RUNTIME_IMAGE_PRESETS, SETUP_PACKAGE_PRESETS, SETUP_SCRIPT_TEMPLATES, setupPackagePresetMap } from "./setupPackages.js";

function formatBytes(bytes: number): string {
  const units = ["B", "KB", "MB", "GB", "TB"];
  let amount = bytes;
  let unit = 0;
  while (amount >= 1024 && unit < units.length - 1) {
    amount /= 1024;
    unit += 1;
  }
  return `${amount.toFixed(unit === 0 ? 0 : 1)} ${units[unit]}`;
}

const WORKSPACE_SETUP_MAX_BYTES = 64_000;
const WORKSPACE_SETUP_TIMEOUT_MS = 900_000;
const WORKSPACE_SETUP_MAX_OUTPUT_BYTES = 1_000_000;

export class RuntimeController {
  private readonly store: StateStore;
  private readonly secrets: SecretsStore;
  private readonly runningProcesses = new Map<string, ChildProcess>();
  private readonly browser = new BrowserSessionManager();
  private readonly githubWorkspacePreparationLocks = new Map<string, Promise<Workspace>>();
  private readonly workspaceCreationLocks = new Map<string, Promise<Workspace>>();

  constructor(
    private readonly config: RuntimeConfig,
    private readonly provider: RuntimeProvider,
    private readonly logger: Logger = createNoopLogger()
  ) {
    this.store = new StateStore(config.dbPath, config.statePath);
    this.secrets = new SecretsStore(config.secretsPath);
  }

  async listWorkspaces(): Promise<Workspace[]> {
    const state = await this.store.read();
    return attachWorkspaceSources(state);
  }

  async currentWorkspace(): Promise<Workspace> {
    const state = await this.store.read();
    const workspace = state.workspaces.find((item) => item.id === state.currentWorkspaceId);
    if (!workspace) throw new NotFoundError("No workspace is active. Create or switch to one first.");
    return attachWorkspaceSource(workspace, state);
  }

  async createWorkspace(input: { name: string; projectName?: string; template?: string }): Promise<Workspace> {
    const projectName = input.projectName ?? input.name;
    const projectSlug = slugify(projectName);
    const workspaceSlug = slugify(input.name);
    const lockKey = `${projectSlug}:${workspaceSlug}`;
    const inFlight = this.workspaceCreationLocks.get(lockKey);
    if (inFlight) return inFlight;

    const creation = this.createWorkspaceUnlocked({
      name: input.name,
      projectName,
      template: input.template?.trim(),
      workspaceSlug,
      projectSlug
    });
    this.workspaceCreationLocks.set(lockKey, creation);
    try {
      return await creation;
    } finally {
      if (this.workspaceCreationLocks.get(lockKey) === creation) {
        this.workspaceCreationLocks.delete(lockKey);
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
    const state = await this.store.read();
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
    const existingWorkspace = state.workspaces.find((workspace) => workspace.projectId === project.id && slugify(workspace.name) === input.workspaceSlug);
    if (existingWorkspace) {
      existingWorkspace.lastUsedAt = now;
      state.currentWorkspaceId = existingWorkspace.id;
      await this.store.write(state);
      this.logger.info("Workspace already exists, reused", { workspaceId: existingWorkspace.id, name: existingWorkspace.name });
      return attachWorkspaceSource(existingWorkspace, state);
    }

    const workspaceId = id("ws");
    const rootPath = path.join(this.config.workspaceRoot, workspaceId);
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
    await this.provider.createWorkspace(workspace);
    this.logger.info("Workspace created", { workspaceId: workspace.id, name: workspace.name, template: input.template ?? null });

    state.workspaces.push(workspace);
    state.currentWorkspaceId = workspace.id;
    await this.store.write(state);
    return workspace;
  }

  async listTemplates(): Promise<Array<Record<string, unknown>>> {
    const entries = await fs.readdir(this.config.templatesDir, { withFileTypes: true }).catch((error: NodeJS.ErrnoException) => {
      if (error.code === "ENOENT") return [];
      throw error;
    });
    const templates: Array<Record<string, unknown>> = [];
    for (const entry of entries) {
      if (!entry.isDirectory()) continue;
      const metadataPath = path.join(this.config.templatesDir, entry.name, "template.json");
      try {
        const raw = await fs.readFile(metadataPath, "utf8");
        templates.push(JSON.parse(raw) as Record<string, unknown>);
      } catch {
        templates.push({ name: entry.name, title: entry.name });
      }
    }
    return templates;
  }

  private async githubAppConfig(): Promise<{ appId?: string; privateKey?: string; slug?: string; apiBaseUrl: string; webBaseUrl: string; installationToken?: string }> {
    const [appId, privateKey, slug, installationToken] = await Promise.all([
      this.store.getSetting("github_app_id"),
      this.store.getSetting("github_app_private_key"),
      this.store.getSetting("github_app_slug"),
      this.store.getSetting("github_installation_token")
    ]);
    return {
      appId: appId || this.config.githubAppId,
      privateKey: privateKey || this.config.githubAppPrivateKey,
      slug: slug || this.config.githubAppSlug,
      apiBaseUrl: this.config.githubApiBaseUrl,
      webBaseUrl: this.config.githubWebBaseUrl,
      installationToken: installationToken || this.config.githubInstallationToken
    };
  }

  async githubStatus(): Promise<{
    enabled: boolean;
    mode: string;
    createsRemotePr: boolean;
    remoteCredentialsExposed: boolean;
    appConfigured: boolean;
    installUrl?: string;
    repoSources: number;
    preparedWorkspaces: number;
    branchPrefix: string;
    workspaceBranchPrefix: string;
  }> {
    const state = await this.store.read();
    const appConfig = await this.githubAppConfig();
    const hasAppCreds = Boolean(appConfig.installationToken || (appConfig.appId && appConfig.privateKey));
    return {
      enabled: true,
      mode: "repo_sources_and_pr_drafts",
      createsRemotePr: hasAppCreds,
      remoteCredentialsExposed: false,
      appConfigured: hasAppCreds,
      installUrl: appConfig.slug ? `${appConfig.webBaseUrl}/apps/${appConfig.slug}/installations/new` : undefined,
      repoSources: state.githubRepoSources.length,
      preparedWorkspaces: state.gitWorkspaceSources.length,
      branchPrefix: "vynodea/",
      workspaceBranchPrefix: "vynodea/work/"
    };
  }

  async listGithubRepositories(): Promise<GitHubRepoSource[]> {
    const state = await this.store.read();
    return state.githubRepoSources;
  }

  async listGithubBranches(input: { repoSourceId?: string; fullName?: string; authToken?: string }): Promise<{
    repoSourceId: string;
    fullName: string;
    defaultBranch: string;
    readOnly: true;
    branches: Array<{ name: string; commitSha: string }>;
  }> {
    const state = await this.store.read();
    const source = this.findGithubSource(state, input.repoSourceId, input.fullName);
    const authToken = input.authToken ?? (usesHttpGitRemote(source.cloneUrl) ? await this.githubInstallationTokenForRepo(source, "clone") : undefined);
    return {
      repoSourceId: source.id,
      fullName: source.fullName,
      defaultBranch: source.targetBranch || source.defaultBranch,
      readOnly: true,
      branches: await this.listRemoteBranches(source.cloneUrl, authToken)
    };
  }

  async addGithubRepository(input: {
    fullName: string;
    cloneUrl?: string;
    defaultBranch?: string;
    targetBranch?: string;
    installationId?: string;
    visibility?: GitHubRepoSource["visibility"];
  }): Promise<GitHubRepoSource> {
    const state = await this.store.read();
    const normalized = normalizeGithubFullName(input.fullName);
    const [owner, repo] = normalized.split("/");
    const cloneUrl = normalizeGitCloneUrl(input.cloneUrl ?? `https://github.com/${normalized}.git`);
    const now = new Date().toISOString();
    const existing = state.githubRepoSources.find((source) => source.fullName.toLowerCase() === normalized.toLowerCase());
    if (existing) {
      existing.cloneUrl = cloneUrl;
      existing.defaultBranch = normalizeTargetBranch(input.defaultBranch ?? existing.defaultBranch);
      existing.targetBranch = normalizeTargetBranch(input.targetBranch ?? input.defaultBranch ?? existing.targetBranch);
      existing.installationId = input.installationId ?? existing.installationId;
      existing.visibility = input.visibility ?? existing.visibility;
      existing.status = "available";
      existing.lastError = undefined;
      existing.updatedAt = now;
      await this.store.write(state);
      return existing;
    }

    const source: GitHubRepoSource = {
      id: id("ghrepo"),
      provider: "github",
      owner,
      repo,
      fullName: normalized,
      cloneUrl,
      htmlUrl: `https://github.com/${normalized}`,
      defaultBranch: normalizeTargetBranch(input.defaultBranch ?? "main"),
      targetBranch: normalizeTargetBranch(input.targetBranch ?? input.defaultBranch ?? "main"),
      installationId: input.installationId,
      visibility: input.visibility ?? "unknown",
      status: "available",
      createdAt: now,
      updatedAt: now
    };
    state.githubRepoSources.push(source);
    await this.store.write(state);
    this.logger.info("GitHub repository source added", { repoSourceId: source.id, fullName: source.fullName });
    return source;
  }

  async prepareGithubWorkspace(input: {
    repoSourceId?: string;
    fullName?: string;
    workspaceName?: string;
    projectName?: string;
    targetBranch?: string;
    authToken?: string;
  }): Promise<Workspace> {
    const state = await this.store.read();
    const source = this.findGithubSource(state, input.repoSourceId, input.fullName);
    const targetBranch = normalizeTargetBranch(input.targetBranch ?? source.targetBranch ?? source.defaultBranch);
    const existingWorkspaceSource = state.gitWorkspaceSources.find((item) => item.repoSourceId === source.id && item.targetBranch === targetBranch);
    const existingWorkspace = existingWorkspaceSource ? state.workspaces.find((workspace) => workspace.id === existingWorkspaceSource.workspaceId) : undefined;
    if (existingWorkspace) {
      const now = new Date().toISOString();
      existingWorkspace.lastUsedAt = now;
      state.currentWorkspaceId = existingWorkspace.id;
      await this.store.write(state);
      this.logger.info("GitHub workspace already prepared", { workspaceId: existingWorkspace.id, repoSourceId: source.id, targetBranch });
      return attachWorkspaceSource(existingWorkspace, state);
    }
    const lockKey = `${source.id}:${targetBranch}`;
    const inFlight = this.githubWorkspacePreparationLocks.get(lockKey);
    if (inFlight) return inFlight;

    const prepared = this.createGithubWorkspaceFromRepo({
      sourceId: source.id,
      workspaceName: input.workspaceName,
      projectName: input.projectName,
      targetBranch,
      authToken: input.authToken
    });
    this.githubWorkspacePreparationLocks.set(lockKey, prepared);
    try {
      return await prepared;
    } finally {
      if (this.githubWorkspacePreparationLocks.get(lockKey) === prepared) {
        this.githubWorkspacePreparationLocks.delete(lockKey);
      }
    }
  }

  private async createGithubWorkspaceFromRepo(input: {
    sourceId: string;
    workspaceName?: string;
    projectName?: string;
    targetBranch: string;
    authToken?: string;
  }): Promise<Workspace> {
    const state = await this.store.read();
    const source = this.findGithubSource(state, input.sourceId);
    if (!source) throw new NotFoundError("GitHub repo source not found for workspace preparation.");

    const projectName = input.projectName ?? source.fullName;
    const targetBranch = normalizeTargetBranch(input.targetBranch);
    const existingWorkspaceSource = state.gitWorkspaceSources.find((item) => item.repoSourceId === source.id && item.targetBranch === targetBranch);
    const existingWorkspace = existingWorkspaceSource ? state.workspaces.find((workspace) => workspace.id === existingWorkspaceSource.workspaceId) : undefined;
    if (existingWorkspace) {
      existingWorkspace.lastUsedAt = new Date().toISOString();
      state.currentWorkspaceId = existingWorkspace.id;
      await this.store.write(state);
      this.logger.info("GitHub workspace already prepared (post-lock)", { workspaceId: existingWorkspace.id, repoSourceId: source.id, targetBranch });
      return attachWorkspaceSource(existingWorkspace, state);
    }

    const now = new Date().toISOString();
    const projectSlug = slugify(projectName);
    let project = state.projects.find((item) => item.slug === projectSlug);
    if (!project) {
      project = {
        id: id("proj"),
        name: projectName,
        slug: projectSlug,
        createdAt: now
      };
      state.projects.push(project);
    }

    const workspaceId = id("ws");
    const rootPath = path.join(this.config.workspaceRoot, workspaceId);
    const repoPath = path.join(rootPath, "repo");
    const mirrorPath = path.join(rootPath, ".runtime", "git", "mirror.git");
    const workspace: Workspace = {
      id: workspaceId,
      projectId: project.id,
      name: input.workspaceName ?? `${source.repo}-${targetBranch}`,
      slug: slugify(input.workspaceName ?? `${source.repo}-${targetBranch}`),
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
    await fs.mkdir(path.dirname(mirrorPath), { recursive: true });
    try {
      const authToken = input.authToken ?? (usesHttpGitRemote(source.cloneUrl) ? await this.githubInstallationTokenForRepo(source, "clone") : undefined);
      await this.cloneMirror(source.cloneUrl, mirrorPath, authToken);
      await this.cloneWorktreeFromMirror({ mirrorPath, repoPath, targetBranch });
      await ensureRuntimeGitExcludes(repoPath);
      await ensurePackageManagerShims(repoPath);
      const workBranch = workspaceWorkBranch(workspace, targetBranch);
      await execa("git", ["branch", "-m", workBranch], { cwd: repoPath });
      await removeGitRemotesAndTrackingRefs(repoPath);
      const baseSha = await this.gitHeadSha(workspace);
      const sourceHeadSha = await gitRevParseMirror(mirrorPath, targetBranch);
      const workspaceSource: GitWorkspaceSource = {
        workspaceId: workspace.id,
        repoSourceId: source.id,
        targetBranch,
        workBranch,
        baseSha,
        sourceHeadSha,
        mirrorPath,
        preparedAt: now,
        lastFetchedAt: now
      };
      source.targetBranch = targetBranch;
      source.lastFetchedAt = now;
      source.status = "available";
      source.lastError = undefined;
      source.updatedAt = now;
      state.workspaces.push(workspace);
      state.gitWorkspaceSources.push(workspaceSource);
      state.currentWorkspaceId = workspace.id;
      await this.provider.createWorkspace(workspace);
      await this.store.write(state);
      this.logger.info("GitHub workspace prepared", { workspaceId: workspace.id, repoSourceId: source.id, targetBranch, workBranch });
      return attachWorkspaceSource(workspace, state);
    } catch (error) {
      await fs.rm(rootPath, { recursive: true, force: true });
      source.status = "error";
      source.lastError = error instanceof Error ? error.message : String(error);
      source.updatedAt = new Date().toISOString();
      await this.store.write(state);
      throw error;
    }
  }

  private createGithubAppJwtSafe(appId: string, privateKey: string): string {
    const normalized = normalizePrivateKey(privateKey);
    let key: ReturnType<typeof crypto.createPrivateKey>;
    try {
      key = crypto.createPrivateKey(normalized ?? privateKey);
    } catch (error) {
      throw new PolicyDeniedError("GitHub App private key could not be loaded. Use the generated private key from your GitHub App.");
    }
    const now = Math.floor(Date.now() / 1000);
    const header = base64UrlJson({ alg: "RS256", typ: "JWT" });
    const payload = base64UrlJson({
      iat: now - 60,
      exp: now + 9 * 60,
      iss: appId
    });
    const signingInput = `${header}.${payload}`;
    const signature = crypto.createSign("RSA-SHA256").update(signingInput).sign(key).toString("base64url");
    return `${signingInput}.${signature}`;
  }

  async refreshGithubWorkspace(input: { workspaceId?: string; authToken?: string; localChanges?: "fail" | "stash" | "discard" | "draft" } = {}): Promise<Workspace & { refreshed: boolean; sourceHeadSha: string; localChangesAction?: string; stashRef?: string; draftId?: string }> {
    const state = await this.store.read();
    const workspace = this.findWorkspace(state, input.workspaceId ?? state.currentWorkspaceId);
    await ensureRuntimeGitExcludes(workspace.repoPath);
    const workspaceSource = state.gitWorkspaceSources.find((source) => source.workspaceId === workspace.id);
    if (!workspaceSource) throw new NotFoundError("This workspace is not linked to a GitHub repo. Link one in the GitHub screen first.");
    const source = state.githubRepoSources.find((item) => item.id === workspaceSource.repoSourceId);
    if (!source) throw new NotFoundError("GitHub repo source not found for this workspace.");
    let localChangesAction: string | undefined;
    let stashRef: string | undefined;
    let draftId: string | undefined;
    const localChanges = input.localChanges ?? "fail";
    if (!(await isGitClean(workspace.repoPath))) {
      switch (localChanges) {
        case "fail":
          await assertGitClean(workspace.repoPath);
          break;
        case "stash": {
          const stashed = await this.gitStash({ message: `vynodea refresh ${new Date().toISOString()}`, includeUntracked: true, workspaceId: workspace.id });
          stashRef = stashed.ref;
          localChangesAction = "stashed";
          break;
        }
        case "draft": {
          const draft = await this.draftPullRequest({
            workspaceId: workspace.id,
            title: `Refresh backup for ${workspace.name}`,
            description: "Automatically captured before refreshing the GitHub-backed workspace."
          });
          draftId = draft.id;
          await this.discardWorkspaceChanges(workspace);
          localChangesAction = "drafted";
          break;
        }
        case "discard":
          await this.discardWorkspaceChanges(workspace);
          localChangesAction = "discarded";
          break;
      }
    }
    const authToken = input.authToken ?? (usesHttpGitRemote(source.cloneUrl) ? await this.githubInstallationTokenForRepo(source, "clone") : undefined);
    await this.refreshMirror(source.cloneUrl, workspaceSource.mirrorPath, authToken);
    const sourceHeadSha = await gitRevParseMirror(workspaceSource.mirrorPath, workspaceSource.targetBranch);
    const currentSha = await this.gitHeadSha(workspace);
    let refreshed = false;
    if (sourceHeadSha !== currentSha) {
      const tempRef = `refs/vynodea/source/${workspaceSource.targetBranch.replace(/[^a-zA-Z0-9._/-]+/g, "-")}`;
      await execa("git", ["fetch", workspaceSource.mirrorPath, `refs/heads/${workspaceSource.targetBranch}:${tempRef}`], { cwd: workspace.repoPath });
      await execa("git", ["reset", "--hard", sourceHeadSha], { cwd: workspace.repoPath });
      await execa("git", ["update-ref", "-d", tempRef], { cwd: workspace.repoPath, reject: false });
      await removeGitRemotesAndTrackingRefs(workspace.repoPath);
      await ensureRuntimeGitExcludes(workspace.repoPath);
      await ensurePackageManagerShims(workspace.repoPath);
      refreshed = true;
    }
    const now = new Date().toISOString();
    workspaceSource.sourceHeadSha = sourceHeadSha;
    workspaceSource.baseSha = sourceHeadSha;
    workspaceSource.lastFetchedAt = now;
    source.lastFetchedAt = now;
    source.status = "available";
    source.lastError = undefined;
    source.updatedAt = now;
    workspace.lastUsedAt = now;
    await this.store.write(state);
    return { ...attachWorkspaceSource(workspace, state), refreshed, sourceHeadSha, localChangesAction, stashRef, draftId };
  }

  async switchWorkspace(workspaceIdOrName: string): Promise<Workspace> {
    const state = await this.store.read();
    const workspace = state.workspaces.find((item) => item.id === workspaceIdOrName || item.name === workspaceIdOrName || item.slug === workspaceIdOrName);
    if (!workspace) throw new NotFoundError(`Workspace "${workspaceIdOrName}" not found.`);
    workspace.lastUsedAt = new Date().toISOString();
    state.currentWorkspaceId = workspace.id;
    await this.store.write(state);
    return workspace;
  }

  async startWorkspace(workspaceId?: string): Promise<Workspace> {
    const state = await this.store.read();
    const workspace = this.findWorkspace(state, workspaceId ?? state.currentWorkspaceId);
    await ensureRuntimeGitExcludes(workspace.repoPath);
    await ensurePackageManagerShims(workspace.repoPath);
    const shouldMarkProfileApplied = workspace.status === "created";
    await this.provider.startWorkspace(workspace);
    workspace.status = "running";
    if (shouldMarkProfileApplied) workspace.runtimeProfileAppliedFingerprint = runtimeProfileFingerprint(workspace);
    workspace.lastUsedAt = new Date().toISOString();
    state.currentWorkspaceId = workspace.id;
    await this.store.write(state);
    await this.runWorkspaceSetupForWorkspace(workspace, { trigger: "workspace.start" });
    this.logger.info("Workspace started", { workspaceId: workspace.id });
    return this.status(workspace.id);
  }

  async stopWorkspace(workspaceId?: string): Promise<Workspace> {
    const state = await this.store.read();
    const workspace = this.findWorkspace(state, workspaceId ?? state.currentWorkspaceId);
    await this.provider.stopWorkspace(workspace);
    workspace.status = "stopped";
    await this.store.write(state);
    this.logger.info("Workspace stopped", { workspaceId: workspace.id });
    return workspace;
  }

  async status(workspaceId?: string): Promise<Workspace> {
    const state = await this.store.read();
    const workspace = this.findWorkspace(state, workspaceId ?? state.currentWorkspaceId);
    workspace.status = await this.provider.getWorkspaceStatus(workspace);
    await this.store.write(state);
    return attachWorkspaceSource(workspace, state);
  }

  async networkStatus(workspaceId?: string): Promise<{ workspaceId: string; policy: Workspace["networkPolicy"]; status: Workspace["status"] }> {
    const state = await this.store.read();
    const workspace = this.findWorkspace(state, workspaceId ?? state.currentWorkspaceId);
    workspace.status = await this.provider.getWorkspaceStatus(workspace);
    await this.store.write(state);
    return {
      workspaceId: workspace.id,
      policy: workspace.networkPolicy,
      status: workspace.status
    };
  }

  async sourceStatus(input: { workspaceId?: string } = {}): Promise<WorkspaceSourceStatus> {
    const state = await this.store.read();
    const workspace = this.findWorkspace(state, input.workspaceId ?? state.currentWorkspaceId);
    const workspaceSource = state.gitWorkspaceSources.find((source) => source.workspaceId === workspace.id);
    const branch = await this.gitCurrentBranch(workspace);
    const localHead = await this.gitHeadSha(workspace);
    const remoteHeadSha = workspaceSource ? await gitRevParseMirror(workspaceSource.mirrorPath, workspaceSource.targetBranch).catch(() => undefined) : undefined;
    const compareBase = remoteHeadSha ?? workspaceSource?.sourceHeadSha ?? workspaceSource?.baseSha;
    const counts = compareBase ? await gitAheadBehind(workspace.repoPath, compareBase, "HEAD") : { aheadBy: 0, behindBy: 0 };
    const uncommittedTrackedFiles = await gitStatusNames(workspace.repoPath, false);
    const untrackedFiles = (await gitStatusNames(workspace.repoPath, true)).filter((filePath) => !isRuntimeArtifactPath(filePath));
    const untrackedRuntimeArtifacts = await runtimeArtifactPaths(workspace.repoPath);
    const runtimeArtifactsIgnored = await runtimeArtifactsAreIgnored(workspace.repoPath);
    const generatedArtifactGroups = generatedArtifactGroupsForPaths([...uncommittedTrackedFiles, ...untrackedFiles]);
    const stashes = await gitStashList(workspace.repoPath);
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
      recommendedNextAction: recommendedSourceAction({ workspaceSource: Boolean(workspaceSource), uncommittedTrackedFiles, untrackedFiles, stashes, aheadBy: counts.aheadBy, behindBy: counts.behindBy })
    };
  }

  async setNetworkPolicy(input: { policy: Workspace["networkPolicy"]; workspaceId?: string; approvalId?: string }): Promise<Workspace> {
    const state = await this.store.read();
    const workspace = this.findWorkspace(state, input.workspaceId ?? state.currentWorkspaceId);
    if (input.policy === "open") {
      await this.requireApprovalForRisk({
        approvalId: input.approvalId,
        action: "network.set_policy",
        risk: "high",
        workspaceId: workspace.id,
        request: { policy: input.policy }
      });
    }
    workspace.networkPolicy = input.policy;
    workspace.lastUsedAt = new Date().toISOString();
    await this.provider.applyNetworkPolicy(workspace);
    await this.store.write(state);
    this.logger.info("Workspace network policy updated", { workspaceId: workspace.id, policy: input.policy });
    return workspace;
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
    const state = await this.store.read();
    const workspace = this.findWorkspace(state, input.workspaceId ?? state.currentWorkspaceId);
    if (input.networkPolicy && input.networkPolicy !== workspace.networkPolicy) {
      if (input.networkPolicy === "open") {
        await this.requireApprovalForRisk({
          approvalId: input.approvalId,
          action: "network.set_policy",
          risk: "high",
          workspaceId: workspace.id,
          request: { policy: input.networkPolicy }
        });
      }
      workspace.networkPolicy = input.networkPolicy;
    }
    if (input.runtimeImage !== undefined) workspace.runtimeImage = normalizeRuntimeImage(input.runtimeImage);
    if (input.runtimeEnv !== undefined) workspace.runtimeEnv = normalizeRuntimeEnv(input.runtimeEnv);
    if (input.setupPackagePresets !== undefined) workspace.setupPackagePresets = normalizeSetupPackagePresets(input.setupPackagePresets);
    if (input.setupPackages !== undefined) workspace.setupPackages = normalizeSetupPackages(input.setupPackages);
    if (input.setupSecretNames !== undefined) workspace.setupSecretNames = normalizeSetupSecretNames(input.setupSecretNames);
    markSetupCacheStaleIfNeeded(workspace, "runtime profile changed");
    workspace.lastUsedAt = new Date().toISOString();
    await this.store.write(state);
    await this.provider.applyNetworkPolicy(workspace);
    this.logger.info("Workspace runtime profile updated", { workspaceId: workspace.id });
    return attachWorkspaceSource(workspace, state);
  }

  async archiveWorkspace(input: { workspaceId?: string }): Promise<Workspace> {
    const state = await this.store.read();
    const workspace = this.findWorkspace(state, input.workspaceId ?? state.currentWorkspaceId);
    workspace.status = "stopped";
    workspace.lastUsedAt = new Date().toISOString();
    const project = state.projects.find((item) => item.id === workspace.projectId);
    if (project) {
      project.archivedAt = new Date().toISOString();
    }
    if (state.currentWorkspaceId === workspace.id) {
      state.currentWorkspaceId = state.workspaces.find((item) => item.id !== workspace.id)?.id;
    }
    await this.provider.stopWorkspace(workspace);
    await this.store.write(state);
    return workspace;
  }

  async snapshots(input: { workspaceId?: string } = {}): Promise<WorkspaceSnapshot[]> {
    const state = await this.store.read();
    const workspace = this.findWorkspace(state, input.workspaceId ?? state.currentWorkspaceId);
    return listWorkspaceSnapshots(workspace);
  }

  async storageStatus(input: { workspaceId?: string } = {}): Promise<WorkspaceStorageStatus> {
    const state = await this.store.read();
    const workspace = this.findWorkspace(state, input.workspaceId ?? state.currentWorkspaceId);
    return measureWorkspaceStorage(workspace, this.config.workspaceQuotaBytes);
  }

  async createSnapshot(input: { workspaceId?: string; label?: string } = {}): Promise<WorkspaceSnapshot> {
    const state = await this.store.read();
    const workspace = this.findWorkspace(state, input.workspaceId ?? state.currentWorkspaceId);
    const snapshot: WorkspaceSnapshot = {
      id: id("snap"),
      workspaceId: workspace.id,
      label: input.label?.trim() || undefined,
      createdAt: new Date().toISOString()
    };
    const targetDir = snapshotDirectory(workspace, snapshot.id);
    await fs.mkdir(targetDir, { recursive: true });
    await fs.cp(workspace.repoPath, snapshotRepoPath(workspace, snapshot.id), { recursive: true });
    const templateMetadataPath = path.join(workspace.rootPath, ".runtime", "template.json");
    try {
      await fs.copyFile(templateMetadataPath, snapshotTemplateMetadataPath(workspace, snapshot.id));
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }
    await appendWorkspaceSnapshot(workspace, snapshot);
    await pruneWorkspaceSnapshots(workspace, this.config.snapshotRetentionCount);
    return snapshot;
  }

  async restoreSnapshot(input: { workspaceId?: string; snapshotId?: string; approvalId?: string }): Promise<{ workspace: Workspace; snapshot: WorkspaceSnapshot }> {
    const state = await this.store.read();
    const workspace = this.findWorkspace(state, input.workspaceId ?? state.currentWorkspaceId);
    await this.requireApprovalForRisk({
      approvalId: input.approvalId,
      action: "workspace.restore",
      risk: "high",
      workspaceId: workspace.id,
      request: { snapshotId: input.snapshotId ?? "latest" }
    });
    const snapshots = await listWorkspaceSnapshots(workspace);
    const snapshot = input.snapshotId ? snapshots.find((item) => item.id === input.snapshotId) : snapshots[0];
    if (!snapshot) throw new NotFoundError(input.snapshotId ? `Snapshot not found: ${input.snapshotId}` : "No snapshots found. Create one first.");
    const snapshotStorage = await measureWorkspaceStorage(
      { ...workspace, repoPath: snapshotRepoPath(workspace, snapshot.id) },
      this.config.workspaceQuotaBytes
    );
    if (snapshotStorage.repoBytes > this.config.workspaceQuotaBytes) {
      throw new PolicyDeniedError(`Snapshot ${snapshot.id} exceeds the workspace quota (${formatBytes(snapshotStorage.repoBytes)} > ${formatBytes(this.config.workspaceQuotaBytes)}).`);
    }

    const wasRunning = (await this.provider.getWorkspaceStatus(workspace)) === "running";
    if (wasRunning) {
      await this.provider.stopWorkspace(workspace);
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
      await this.provider.startWorkspace(workspace);
      workspace.status = "running";
    } else {
      workspace.status = "stopped";
    }
    await this.store.write(state);

    return { workspace, snapshot };
  }

  async deleteWorkspace(input: { workspaceId?: string; approvalId?: string }): Promise<{ deletedWorkspaceId: string }> {
    const state = await this.store.read();
    const workspace = this.findWorkspace(state, input.workspaceId ?? state.currentWorkspaceId);
    await this.requireApprovalForRisk({
      approvalId: input.approvalId,
      action: "workspace.delete",
      risk: "high",
      workspaceId: workspace.id,
      request: { workspaceId: workspace.id, rootPath: workspace.rootPath }
    });
    await this.provider.destroyWorkspace(workspace);
    await fs.rm(workspace.rootPath, { recursive: true, force: true });
    await this.secrets.deleteWorkspace(workspace.id);
    state.workspaces = state.workspaces.filter((item) => item.id !== workspace.id);
    state.processes = state.processes.filter((item) => item.workspaceId !== workspace.id);
    state.previews = state.previews.filter((item) => item.workspaceId !== workspace.id);
    if (state.currentWorkspaceId === workspace.id) {
      state.currentWorkspaceId = state.workspaces[0]?.id;
    }
    await this.store.write(state);
    return { deletedWorkspaceId: workspace.id };
  }

  async readFile(input: { path: string; maxBytes?: number; startLine?: number; endLine?: number }): Promise<string> {
    const workspace = await this.currentWorkspace();
    const resolved = await resolveWorkspacePath(workspace.repoPath, input.path, { mustExist: true });
    const stat = await fs.stat(resolved);
    if (!stat.isFile()) throw new PolicyDeniedError("Folders cannot be read — select a file instead.");
    if (input.startLine !== undefined || input.endLine !== undefined) {
      return readTextFileLineRange(resolved, stat.size, input.startLine, input.endLine);
    }
    const maxBytes = input.maxBytes ?? 500_000;
    if (stat.size > maxBytes) throw new PolicyDeniedError(`File is too large (${formatBytes(maxBytes)} limit). Use startLine/endLine to read a slice.`);
    const buffer = await fs.readFile(resolved);
    if (buffer.includes(0)) throw new PolicyDeniedError("Binary files cannot be read as text.");
    return buffer.toString("utf8");
  }

  async saveToolOutput(input: { content: string; prefix?: string; extension?: string }): Promise<{ path: string; bytes: number }> {
    const workspace = await this.currentWorkspace();
    const safePrefix = (input.prefix ?? "tool-output").replace(/[^a-zA-Z0-9._-]+/g, "-").replace(/^-+|-+$/g, "") || "tool-output";
    const safeExtension = (input.extension ?? "txt").replace(/[^a-zA-Z0-9]+/g, "") || "txt";
    const fileName = `${safePrefix}-${new Date().toISOString().replace(/[:.]/g, "-")}-${crypto.randomUUID().replaceAll("-", "").slice(0, 8)}.${safeExtension}`;
    const relativePath = path.posix.join(".runtime", "tool-output", fileName);
    const resolved = await resolveWorkspacePath(workspace.repoPath, relativePath);
    await fs.mkdir(path.dirname(resolved), { recursive: true });
    await fs.writeFile(resolved, input.content, "utf8");
    return { path: relativePath, bytes: Buffer.byteLength(input.content, "utf8") };
  }

  async readWorkspaceFile(workspaceId: string, filePath: string, maxBytes = 500_000): Promise<string> {
    const state = await this.store.read();
    const workspace = this.findWorkspace(state, workspaceId);
    const resolved = await resolveWorkspacePath(workspace.repoPath, filePath, { mustExist: true });
    const stat = await fs.stat(resolved);
    if (!stat.isFile()) throw new PolicyDeniedError("Folders cannot be read — select a file instead.");
    if (stat.size > maxBytes) throw new PolicyDeniedError(`File is too large (${formatBytes(maxBytes)} limit).`);
    const buffer = await fs.readFile(resolved);
    if (buffer.includes(0)) throw new PolicyDeniedError("Binary files cannot be read as text.");
    return buffer.toString("utf8");
  }

  async attachFile(input: { path: string; maxBytes?: number }): Promise<Record<string, unknown>> {
    const workspace = await this.currentWorkspace();
    const resolved = await resolveWorkspacePath(workspace.repoPath, input.path, { mustExist: true });
    const stat = await fs.stat(resolved);
    if (!stat.isFile()) throw new PolicyDeniedError("Folders cannot be attached — select a file instead.");
    const maxBytes = input.maxBytes ?? 5_000_000;
    if (stat.size > maxBytes) throw new PolicyDeniedError(`File is too large (${formatBytes(maxBytes)} limit).`);

    const buffer = await fs.readFile(resolved);
    const mimeType = detectMimeType(input.path, buffer);
    const isText = isTextMimeType(mimeType) && !buffer.includes(0);
    return {
      path: input.path,
      uri: `workspace://${workspace.id}/repo/${encodeWorkspaceUriPath(input.path)}`,
      mimeType,
      bytes: stat.size,
      kind: mediaKindForMimeType(mimeType),
      data: isText ? undefined : buffer.toString("base64"),
      text: isText ? buffer.toString("utf8") : undefined
    };
  }

  async writeFile(input: { path: string; content: string }): Promise<string> {
    const workspace = await this.currentWorkspace();
    const resolved = await resolveWorkspacePath(workspace.repoPath, input.path);
    const backup = await fs.readFile(resolved).catch((error: NodeJS.ErrnoException) => {
      if (error.code === "ENOENT") return undefined;
      throw error;
    });
    const before = await this.gitDiff(workspace);
    const tmp = `${resolved}.${process.pid}.tmp`;
    try {
      await fs.writeFile(tmp, input.content, "utf8");
      await fs.rename(tmp, resolved);
      await this.assertWorkspaceQuota(workspace);
    } catch (error) {
      await fs.rm(tmp, { force: true }).catch(() => undefined);
      if (backup === undefined) {
        await fs.rm(resolved, { force: true }).catch(() => undefined);
      } else {
        await fs.writeFile(resolved, backup);
      }
      throw error;
    }
    const after = await this.gitDiff(workspace);
    return diffDelta(before, after);
  }

  async patchFile(input: { path: string; oldText: string; newText: string }): Promise<string> {
    const current = await this.readFile({ path: input.path, maxBytes: 5_000_000 });
    if (!current.includes(input.oldText)) {
      throw new NotFoundError("The text to replace was not found in the file.");
    }
    return this.writeFile({ path: input.path, content: current.replace(input.oldText, input.newText) });
  }

  async replaceLines(input: { path: string; startLine: number; endLine: number; content: string }): Promise<string> {
    const current = await this.readFile({ path: input.path, maxBytes: 5_000_000 });
    const lines = splitPreserveNewlines(current);
    if (!Number.isInteger(input.startLine) || !Number.isInteger(input.endLine) || input.startLine < 1 || input.endLine < input.startLine || input.endLine > lines.length) {
      throw new PolicyDeniedError(`Line range must be within 1..${lines.length}.`);
    }
    const replacement = input.content ? splitPreserveNewlines(ensureLineEditNewline(input.content, current)) : [];
    lines.splice(input.startLine - 1, input.endLine - input.startLine + 1, ...replacement);
    return this.writeFile({ path: input.path, content: lines.join("") });
  }

  async patchRegex(input: { path: string; pattern: string; replacement: string; flags?: string }): Promise<string> {
    const current = await this.readFile({ path: input.path, maxBytes: 5_000_000 });
    const regex = new RegExp(input.pattern, normalizeRegexFlags(input.flags ?? ""));
    if (!regex.test(current)) throw new NotFoundError("The regex pattern did not match the file.");
    return this.writeFile({ path: input.path, content: current.replace(regex, input.replacement) });
  }

  async insertAround(input: { path: string; pattern: string; content: string; position: "before" | "after"; literal?: boolean }): Promise<string> {
    const current = await this.readFile({ path: input.path, maxBytes: 5_000_000 });
    const match = input.literal === false ? regexMatchRange(current, input.pattern) : literalMatchRange(current, input.pattern);
    if (!match) throw new NotFoundError("The insertion anchor was not found in the file.");
    const index = input.position === "before" ? match.start : match.end;
    return this.writeFile({ path: input.path, content: `${current.slice(0, index)}${input.content}${current.slice(index)}` });
  }

  async applyPatch(input: { patch: string }): Promise<string> {
    const workspace = await this.currentWorkspace();
    if (!input.patch.trim()) throw new PolicyDeniedError("Patch cannot be empty.");
    const paths = extractUnifiedDiffPaths(input.patch);
    if (!paths.length) throw new PolicyDeniedError("Patch must include file changes in standard diff format.");
    const backups = await backupPatchPaths(workspace.repoPath, paths);
    const before = await this.gitDiff(workspace);
    const patchPath = path.join(workspace.rootPath, ".runtime", `patch-${Date.now()}-${crypto.randomUUID()}.diff`);
    await fs.mkdir(path.dirname(patchPath), { recursive: true });
    await fs.writeFile(patchPath, input.patch, "utf8");
    try {
      const check = await execa("git", ["apply", "--check", "--recount", "--whitespace=nowarn", patchPath], { cwd: workspace.repoPath, reject: false });
      if (check.exitCode !== 0) throw new PolicyDeniedError(check.stderr || check.stdout || "The patch conflicts with the current file contents.");
      const applied = await execa("git", ["apply", "--recount", "--whitespace=nowarn", patchPath], { cwd: workspace.repoPath, reject: false });
      if (applied.exitCode !== 0) throw new PolicyDeniedError(applied.stderr || applied.stdout || "The patch could not be applied to the current file.");
      await this.assertWorkspaceQuota(workspace);
    } catch (error) {
      await restorePatchBackups(backups);
      throw error;
    } finally {
      await fs.rm(patchPath, { force: true }).catch(() => undefined);
    }
    const after = await this.gitDiff(workspace);
    return diffDelta(before, after);
  }

  async moveFile(input: { from: string; to: string }): Promise<string> {
    const workspace = await this.currentWorkspace();
    const source = await resolveWorkspacePath(workspace.repoPath, input.from, { mustExist: true });
    const target = await resolveWorkspacePath(workspace.repoPath, input.to);
    const before = await this.gitDiff(workspace);
    await fs.mkdir(path.dirname(target), { recursive: true });
    try {
      await fs.rename(source, target);
      await this.assertWorkspaceQuota(workspace);
    } catch (error) {
      const targetExists = await fs.stat(target).then(() => true).catch(() => false);
      if (targetExists) {
        await fs.mkdir(path.dirname(source), { recursive: true }).catch(() => undefined);
        await fs.rename(target, source).catch(() => undefined);
      }
      throw error;
    }
    const after = await this.gitDiff(workspace);
    return diffDelta(before, after);
  }

  async deleteFile(input: { path: string; recursive?: boolean; approvalId?: string }): Promise<string> {
    const workspace = await this.currentWorkspace();
    const resolved = await resolveWorkspacePath(workspace.repoPath, input.path, { mustExist: true });
    const stat = await fs.lstat(resolved);
    if (stat.isDirectory() && !input.recursive) {
      throw new PolicyDeniedError("Turn on recursive mode to delete folders.");
    }
    if (stat.isDirectory()) {
      await this.requireApprovalForRisk({
        approvalId: input.approvalId,
        action: "fs.delete",
        risk: "high",
        workspaceId: workspace.id,
        request: { path: input.path, recursive: true }
      });
    }
    const before = await this.gitDiff(workspace);
    await fs.rm(resolved, { recursive: input.recursive ?? false, force: false });
    const after = await this.gitDiff(workspace);
    return diffDelta(before, after);
  }

  async statFile(input: { path: string }): Promise<Record<string, unknown>> {
    const workspace = await this.currentWorkspace();
    const resolved = await resolveWorkspacePath(workspace.repoPath, input.path, { mustExist: true });
    const stat = await fs.lstat(resolved);
    return {
      path: input.path,
      type: stat.isDirectory() ? "directory" : stat.isFile() ? "file" : stat.isSymbolicLink() ? "symlink" : "other",
      size: stat.size,
      mode: stat.mode,
      modifiedAt: stat.mtime.toISOString(),
      createdAt: stat.birthtime.toISOString()
    };
  }

  async tree(input: { path?: string; maxEntries?: number; includeIgnored?: boolean }): Promise<string[]> {
    const workspace = await this.currentWorkspace();
    const root = input.path ? await resolveWorkspacePath(workspace.repoPath, input.path, { mustExist: true }) : workspace.repoPath;
    const maxEntries = input.maxEntries ?? 200;
    const entries: string[] = [];
    await walk(root, workspace.repoPath, entries, maxEntries, input.includeIgnored ?? false);
    return entries;
  }

  async search(input: { query: string; path?: string; maxResults?: number; timeoutMs?: number; includeIgnored?: boolean; literal?: boolean }): Promise<string> {
    const workspace = await this.currentWorkspace();
    const target = input.path ? await resolveWorkspacePath(workspace.repoPath, input.path, { mustExist: true }) : workspace.repoPath;
    const timeoutMs = input.timeoutMs ?? 10_000;
    const result = await execa(
      "rg",
      [
        "--line-number",
        "--no-heading",
        "--color",
        "never",
        "--json",
        "--max-count",
        String(input.maxResults ?? 100),
        "--max-filesize",
        "1M",
        ...(input.literal ?? true ? ["--fixed-strings"] : []),
        ...defaultIgnoreArgs(input.includeIgnored ?? false),
        input.query,
        target
      ],
      {
        cwd: workspace.repoPath,
        timeout: timeoutMs,
        reject: false
      }
    ).catch(async () =>
      execa("grep", ["-R", "-n", "--binary-files=without-match", input.query, target], {
        cwd: workspace.repoPath,
        timeout: timeoutMs,
        reject: false
      })
    );

    if (!result.stdout.trim() && result.exitCode !== 0) {
      return "[]";
    }
    if (result.stdout.includes("\"type\":\"match\"")) {
      return JSON.stringify(parseRipgrepMatches(result.stdout, workspace.repoPath), null, 2);
    }
    return JSON.stringify(parseGrepMatches(result.stdout || result.stderr || "", workspace.repoPath), null, 2);
  }

  async exec(input: Omit<ExecInput, "workspaceId"> & { workspaceId?: string }): Promise<ExecResult> {
    const state = await this.store.read();
    const workspace = this.findWorkspace(state, input.workspaceId ?? state.currentWorkspaceId);
    const cmd = normalizePackageManagerCommand(input.cmd);
    assertExecAllowedByNetworkPolicy(workspace.networkPolicy, cmd);
    const risk = classifyCommandRisk(cmd);
    await this.requireApprovalForRisk({ approvalId: input.approvalId, action: "exec.run", risk, workspaceId: workspace.id, request: { cmd } });
    if (input.cwd && input.cwd !== ".") {
      await resolveWorkspacePath(workspace.repoPath, input.cwd, { mustExist: true });
    }
    await ensureRuntimeGitExcludes(workspace.repoPath);
    await ensurePackageManagerShims(workspace.repoPath);
    const running = await this.provider.getWorkspaceStatus(workspace);
    if (running !== "running") {
      throw new PolicyDeniedError("Workspace is not running. Start it first.");
    }
    await this.runWorkspaceMaintenanceForWorkspace(workspace, { trigger: "exec", force: false });
    this.logger.debug("Executing workspace command", { workspaceId: workspace.id, cmd, cwd: input.cwd ?? ".", risk });
    const result = await this.provider.exec({ workspaceId: workspace.id, ...input, cmd, env: commandEnv({ ...workspace.runtimeEnv, ...input.env }) }, workspace);
    this.logger.info("Workspace command finished", { workspaceId: workspace.id, cmd, exitCode: result.exitCode, timedOut: result.timedOut, risk });
    return result;
  }

  async startProcess(input: Omit<ExecInput, "workspaceId">): Promise<ManagedProcess> {
    const workspace = await this.currentWorkspace();
    const cmd = normalizePackageManagerCommand(input.cmd);
    assertExecAllowedByNetworkPolicy(workspace.networkPolicy, cmd);
    const risk = classifyCommandRisk(cmd);
    await this.requireApprovalForRisk({ approvalId: input.approvalId, action: "exec.start", risk, workspaceId: workspace.id, request: { cmd } });
    const cwd = input.cwd ?? ".";
    if (cwd !== ".") {
      await resolveWorkspacePath(workspace.repoPath, cwd, { mustExist: true });
    }
    await ensureRuntimeGitExcludes(workspace.repoPath);
    await ensurePackageManagerShims(workspace.repoPath);
    const running = await this.provider.getWorkspaceStatus(workspace);
    if (running !== "running") {
      throw new PolicyDeniedError("Workspace is not running. Start it first.");
    }
    await this.runWorkspaceMaintenanceForWorkspace(workspace, { trigger: "process", force: false });

    const processId = id("proc");
    const logPath = path.join(workspace.rootPath, ".runtime", "logs", `${processId}.log`);
    await fs.mkdir(path.dirname(logPath), { recursive: true });
    const logStream = createWriteStream(logPath, { flags: "a" });
    const child = await this.provider.startProcess({ workspaceId: workspace.id, ...input, cmd, env: commandEnv({ ...workspace.runtimeEnv, ...input.env }) }, workspace, logPath);
    child.stdout?.pipe(logStream, { end: false });
    child.stderr?.pipe(logStream, { end: false });
    this.runningProcesses.set(processId, child);

    const record: ManagedProcess = {
      id: processId,
      workspaceId: workspace.id,
      cmd,
      cwd,
      status: "running",
      risk,
      startedAt: new Date().toISOString(),
      logPath,
      ...processHints(cmd),
      runtimeOwned: true,
      stopToolCall: { tool: "exec.manage", arguments: { action: "stop", processId } },
      logsToolCall: { tool: "exec.manage", arguments: { action: "logs", processId } }
    };
    await this.upsertProcess(record);
    this.logger.info("Workspace process started", { workspaceId: workspace.id, processId, cmd, risk });

    child.on("exit", (code) => {
      void this.markProcessExited(processId, code).finally(() => {
        this.runningProcesses.delete(processId);
        logStream.end();
      });
    });

    return record;
  }

  async listProcesses(input: { workspaceId?: string; all?: boolean } = {}): Promise<ManagedProcess[]> {
    const state = await this.store.read();
    const workspace = input.all ? undefined : this.findWorkspace(state, input.workspaceId ?? state.currentWorkspaceId);
    await this.reconcileProcessRecords(state, workspace?.id);
    if (input.all) return state.processes.map((processRecord) => withProcessHints(processRecord, this.runningProcesses.has(processRecord.id)));
    return state.processes
      .filter((processRecord) => processRecord.workspaceId === workspace?.id)
      .map((processRecord) => withProcessHints(processRecord, this.runningProcesses.has(processRecord.id)));
  }

  async processLogs(input: { processId: string; maxBytes?: number }): Promise<string> {
    const state = await this.store.read();
    const processRecord = state.processes.find((item) => item.id === input.processId);
    if (!processRecord) throw new NotFoundError(`Process not found: ${input.processId}`);
    const maxBytes = input.maxBytes ?? 100_000;
    const stat = await fs.stat(processRecord.logPath).catch((error: NodeJS.ErrnoException) => {
      if (error.code === "ENOENT") return undefined;
      throw error;
    });
    if (!stat) return "";
    const handle = await fs.open(processRecord.logPath, "r");
    try {
      const bytes = Math.min(stat.size, maxBytes);
      const buffer = Buffer.alloc(bytes);
      await handle.read(buffer, 0, bytes, Math.max(0, stat.size - bytes));
      return buffer.toString("utf8");
    } finally {
      await handle.close();
    }
  }

  async stopProcess(input: { processId: string }): Promise<ManagedProcess> {
    const state = await this.store.read();
    const processRecord = state.processes.find((item) => item.id === input.processId);
    if (!processRecord) throw new NotFoundError(`Process not found: ${input.processId}`);
    const child = this.runningProcesses.get(input.processId);
    if (child && !child.killed && child.exitCode === null) {
      child.kill("SIGTERM");
      await waitForExit(child, 2_000);
      if (child.exitCode === null && !child.killed) {
        child.kill("SIGKILL");
      }
    }
    processRecord.status = "stopped";
    processRecord.endedAt = new Date().toISOString();
    await this.store.write(state);
    this.logger.info("Workspace process stopped", { processId: input.processId });
    return processRecord;
  }

  async cleanupProcesses(input: { processId?: string } = {}): Promise<Record<string, unknown>> {
    const state = await this.store.read();
    const workspace = this.findWorkspace(state, state.currentWorkspaceId);
    const now = new Date().toISOString();
    const targetProcesses = state.processes.filter(
      (processRecord) =>
        processRecord.workspaceId === workspace.id &&
        (!input.processId || processRecord.id === input.processId) &&
        (processRecord.status === "running" || processRecord.status === "unknown")
    );
    if (input.processId && targetProcesses.length === 0) {
      throw new NotFoundError(`Process not found or already stopped: ${input.processId}`);
    }

    const stoppedProcessIds: string[] = [];
    const markedUnknownProcessIds: string[] = [];
    for (const processRecord of targetProcesses) {
      const child = this.runningProcesses.get(processRecord.id);
      if (child && child.exitCode === null && !child.killed) {
        child.kill("SIGTERM");
        await waitForExit(child, 2_000);
        if (child.exitCode === null && !child.killed) {
          child.kill("SIGKILL");
        }
        processRecord.status = "stopped";
        processRecord.endedAt = now;
        stoppedProcessIds.push(processRecord.id);
        continue;
      }
      processRecord.status = "unknown";
      processRecord.endedAt = processRecord.endedAt ?? now;
      markedUnknownProcessIds.push(processRecord.id);
    }

    const openPreviewsBefore = new Set(
      state.previews.filter((preview) => preview.workspaceId === workspace.id && preview.status === "open").map((preview) => preview.id)
    );
    await this.syncPreviewMappings(state, workspace, { closeUnmapped: true });
    const closedPreviewIds = state.previews
      .filter((preview) => preview.workspaceId === workspace.id && preview.status === "closed" && openPreviewsBefore.has(preview.id))
      .map((preview) => preview.id);

    await this.store.write(state);
    this.logger.info("Workspace process cleanup completed", {
      workspaceId: workspace.id,
      stoppedProcessIds,
      markedUnknownProcessIds,
      closedPreviewIds
    });
    return {
      workspaceId: workspace.id,
      targetedProcessIds: targetProcesses.map((processRecord) => processRecord.id),
      stoppedProcessIds,
      markedUnknownProcessIds,
      closedPreviewIds,
      remainingRunningProcessIds: state.processes
        .filter((processRecord) => processRecord.workspaceId === workspace.id && processRecord.status === "running")
        .map((processRecord) => processRecord.id)
    };
  }

  async updateWorkspaceSetup(input: { workspaceId?: string; script: string; enabled?: boolean; cacheEnabled?: boolean }): Promise<Workspace> {
    const state = await this.store.read();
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
    await this.store.write(state);
    this.logger.info("Workspace setup script updated", { workspaceId: workspace.id, enabled: workspace.setupScriptEnabled });
    return attachWorkspaceSource(workspace, state);
  }

  async updateWorkspaceMaintenance(input: { workspaceId?: string; script: string; enabled?: boolean; failurePolicy?: "continue" | "fail" }): Promise<Workspace> {
    const state = await this.store.read();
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
    await this.store.write(state);
    this.logger.info("Workspace maintenance script updated", { workspaceId: workspace.id, enabled: workspace.maintenanceScriptEnabled });
    return attachWorkspaceSource(workspace, state);
  }

  async runWorkspaceSetup(input: { workspaceId?: string; force?: boolean } = {}): Promise<ExecResult & { workspaceId: string; skipped?: boolean; logPath?: string }> {
    const state = await this.store.read();
    const workspace = this.findWorkspace(state, input.workspaceId ?? state.currentWorkspaceId);
    return this.runWorkspaceSetupForWorkspace(workspace, { trigger: "manual", force: input.force ?? true });
  }

  async runWorkspaceMaintenance(input: { workspaceId?: string; force?: boolean } = {}): Promise<ExecResult & { workspaceId: string; skipped?: boolean; logPath?: string }> {
    const state = await this.store.read();
    const workspace = this.findWorkspace(state, input.workspaceId ?? state.currentWorkspaceId);
    return this.runWorkspaceMaintenanceForWorkspace(workspace, { trigger: "manual", force: input.force ?? true });
  }

  async workspaceSetupLog(input: { workspaceId?: string; maxBytes?: number } = {}): Promise<{ workspaceId: string; logPath?: string; content: string }> {
    const state = await this.store.read();
    const workspace = this.findWorkspace(state, input.workspaceId ?? state.currentWorkspaceId);
    if (!workspace.setupLastLogPath) return { workspaceId: workspace.id, content: "No workspace setup log is available yet." };
    assertWorkspaceRuntimeLogPath(workspace, workspace.setupLastLogPath);
    const maxBytes = Math.min(Math.max(input.maxBytes ?? 200_000, 1_000), 1_000_000);
    const content = await readTextTail(workspace.setupLastLogPath, maxBytes);
    return { workspaceId: workspace.id, logPath: workspace.setupLastLogPath, content };
  }

  async workspaceMaintenanceLog(input: { workspaceId?: string; maxBytes?: number } = {}): Promise<{ workspaceId: string; logPath?: string; content: string }> {
    const state = await this.store.read();
    const workspace = this.findWorkspace(state, input.workspaceId ?? state.currentWorkspaceId);
    if (!workspace.maintenanceLastLogPath) return { workspaceId: workspace.id, content: "No workspace maintenance log is available yet." };
    assertWorkspaceRuntimeLogPath(workspace, workspace.maintenanceLastLogPath);
    const maxBytes = Math.min(Math.max(input.maxBytes ?? 200_000, 1_000), 1_000_000);
    const content = await readTextTail(workspace.maintenanceLastLogPath, maxBytes);
    return { workspaceId: workspace.id, logPath: workspace.maintenanceLastLogPath, content };
  }

  async workspaceSetupDoctor(input: { workspaceId?: string } = {}): Promise<WorkspaceSetupDoctor> {
    const checks: WorkspaceSetupDoctor["checks"] = [];
    const nextActions: string[] = [];
    const state = await this.store.read();
    let workspace: Workspace;
    try {
      workspace = this.findWorkspace(state, input.workspaceId ?? state.currentWorkspaceId);
      checks.push({ level: "ok", label: "Workspace selected", detail: `${workspace.name} (${workspace.id})` });
    } catch (error) {
      checks.push({ level: "fail", label: "Workspace selected", detail: error instanceof Error ? error.message : String(error) });
      nextActions.push("Create or switch to a workspace, then rerun setup doctor.");
      return { checks, nextActions };
    }

    const attachedWorkspace = attachWorkspaceSource(workspace, state);
    checks.push({
      level: workspace.runtimeProfileStatus === "recreate_required" ? "warn" : "ok",
      label: "Runtime profile",
      detail: workspace.runtimeProfileStatus === "recreate_required" ? "changes require runtime recreation" : "applied"
    });
    if (workspace.runtimeProfileStatus === "recreate_required") nextActions.push("Recreate the runtime before relying on the current container.");

    checks.push({
      level: workspace.setupCacheStatus === "stale" ? "warn" : workspace.setupCacheStatus === "ready" ? "ok" : "warn",
      label: "Setup cache",
      detail: `${workspace.setupCacheEnabled === false ? "disabled" : "enabled"} / ${workspace.setupCacheStatus ?? "empty"}${workspace.setupCacheStaleReason ? ` / ${workspace.setupCacheStaleReason}` : ""}`
    });
    if (workspace.setupCacheStatus === "stale") nextActions.push("Run workspace setup to refresh the setup cache.");

    const secrets = await this.secrets.list(workspace.id);
    const missingSetupSecrets = (workspace.setupSecretNames ?? []).filter((name) => !secrets.some((secret) => secret.name === name));
    checks.push({
      level: missingSetupSecrets.length ? "warn" : "ok",
      label: "Setup secrets",
      detail: missingSetupSecrets.length ? `missing ${missingSetupSecrets.join(", ")}` : `${workspace.setupSecretNames?.length ?? 0} configured`
    });
    if (missingSetupSecrets.length) nextActions.push(`Add missing setup secrets: ${missingSetupSecrets.join(", ")}.`);

    checks.push({
      level: workspace.maintenanceScriptEnabled ? "ok" : workspace.maintenanceScript ? "warn" : "warn",
      label: "Maintenance script",
      detail: workspace.maintenanceScriptEnabled ? `enabled / ${workspace.maintenanceFailurePolicy ?? "continue"} on failure` : workspace.maintenanceScript ? "saved but disabled" : "not configured"
    });

    const caches = await this.provider.listSetupCaches(state.workspaces.map(withWorkspaceRuntimeState));
    const cache = caches.find((entry) => entry.workspaceId === workspace.id);
    checks.push({
      level: cache?.status === "ready" ? "ok" : "warn",
      label: "Cache image",
      detail: cache ? `${cache.status}${cache.sizeBytes ? ` / ${formatBytes(cache.sizeBytes)}` : ""}` : "No setup cache image recorded for this workspace."
    });

    const running = await this.provider.getWorkspaceStatus(workspace);
    if (running !== "running") {
      checks.push({ level: "warn", label: "In-container PATH", detail: "Workspace is not running, so pnpm/runtime PATH was not checked." });
      nextActions.push("Start the workspace, then rerun setup doctor to verify pnpm inside the container.");
      return { workspace: attachedWorkspace, checks, nextActions };
    }

    const pathCheck = await this.provider.exec({
      workspaceId: workspace.id,
      cmd: "printf 'uid='; id -u; printf '\\npnpm='; command -v pnpm || true; printf '\\npnpmVersion='; pnpm --version 2>/dev/null || true; printf '\\nshim='; test -x .runtime/bin/pnpm && echo yes || echo no",
      timeoutMs: 60_000,
      maxOutputBytes: 100_000,
      env: commandEnv(workspace.runtimeEnv)
    }, workspace);
    const output = `${pathCheck.stdout}\n${pathCheck.stderr}`;
    const uid = output.match(/uid=(\d+)/)?.[1];
    const pnpmPath = output.match(/pnpm=([^\n]+)/)?.[1]?.trim();
    const pnpmVersion = output.match(/pnpmVersion=([^\n]+)/)?.[1]?.trim();
    const shim = output.match(/shim=([^\n]+)/)?.[1]?.trim();
    checks.push({ level: uid === "1000" ? "ok" : "warn", label: "Runtime user", detail: uid ? `uid ${uid}` : "Could not read container user." });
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
    if (!pnpmPath || !pnpmVersion) nextActions.push("Run workspace setup or recreate the runtime so the package-manager shim is installed and on PATH.");
    return { workspace: attachedWorkspace, checks, nextActions };
  }

  async clearWorkspaceSetupCache(input: { workspaceId?: string } = {}): Promise<Workspace> {
    const state = await this.store.read();
    const workspace = this.findWorkspace(state, input.workspaceId ?? state.currentWorkspaceId);
    await this.provider.clearSetupCache(workspace);
    workspace.setupCacheImage = undefined;
    workspace.setupCacheCreatedAt = undefined;
    workspace.setupCacheStatus = "empty";
    workspace.setupCacheStaleReason = undefined;
    workspace.setupCacheFingerprint = undefined;
    workspace.lastUsedAt = new Date().toISOString();
    await this.store.write(state);
    this.logger.info("Workspace setup cache cleared", { workspaceId: workspace.id });
    return attachWorkspaceSource(workspace, state);
  }

  async listWorkspaceSetupCaches(): Promise<SetupCacheEntry[]> {
    const state = await this.store.read();
    return this.provider.listSetupCaches(state.workspaces.map(withWorkspaceRuntimeState));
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

  async pruneWorkspaceSetupCaches(input: { mode?: "stale" | "all" } = {}): Promise<{ removed: SetupCacheEntry[]; mode: "stale" | "all" }> {
    const mode = input.mode ?? "stale";
    const state = await this.store.read();
    const removed = await this.provider.pruneSetupCaches({ workspaces: state.workspaces.map(withWorkspaceRuntimeState), mode });
    const removedWorkspaceIds = new Set(removed.map((entry) => entry.workspaceId).filter((workspaceId): workspaceId is string => Boolean(workspaceId)));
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
      await this.store.write(state);
    }
    this.logger.info("Workspace setup caches pruned", { mode, removed: removed.length });
    return { removed, mode };
  }

  async listRuntimeOrphanResources(): Promise<RuntimeOrphanCleanupResult> {
    const state = await this.store.read();
    const resources = await this.provider.listOrphanResources(state.workspaces.map(withWorkspaceRuntimeState));
    return { resources, removed: [] };
  }

  async pruneRuntimeOrphanResources(): Promise<RuntimeOrphanCleanupResult> {
    const state = await this.store.read();
    const resources = await this.provider.listOrphanResources(state.workspaces.map(withWorkspaceRuntimeState));
    const removed = await this.provider.pruneOrphanResources(state.workspaces.map(withWorkspaceRuntimeState));
    return { resources, removed };
  }

  async recreateWorkspace(input: { workspaceId?: string } = {}): Promise<Workspace> {
    const state = await this.store.read();
    const workspace = this.findWorkspace(state, input.workspaceId ?? state.currentWorkspaceId);
    await ensureRuntimeGitExcludes(workspace.repoPath);
    await ensurePackageManagerShims(workspace.repoPath);
    await this.provider.recreateWorkspace(workspace);
    workspace.status = "running";
    workspace.runtimeProfileAppliedFingerprint = runtimeProfileFingerprint(workspace);
    workspace.lastUsedAt = new Date().toISOString();
    state.currentWorkspaceId = workspace.id;
    await this.store.write(state);
    await this.syncPreviewMappings(state, workspace, { closeUnmapped: true });
    this.logger.info("Workspace runtime recreated", { workspaceId: workspace.id });
    return this.status(workspace.id);
  }

  async listServices(input: { workspaceId?: string } = {}): Promise<Service[]> {
    const state = await this.store.read();
    const workspace = this.findWorkspace(state, input.workspaceId ?? state.currentWorkspaceId);
    return this.provider.listServices(workspace);
  }

  async startService(input: { workspaceId?: string; service?: string }): Promise<Service[]> {
    const state = await this.store.read();
    const workspace = this.findWorkspace(state, input.workspaceId ?? state.currentWorkspaceId);
    assertServiceAllowedByNetworkPolicy(workspace.networkPolicy, input.service ?? "dev");
    if ((input.service ?? "dev") === "dev") {
      await ensureRuntimeGitExcludes(workspace.repoPath);
      await ensurePackageManagerShims(workspace.repoPath);
    }
    await this.provider.startService({ workspace, service: input.service ?? "dev" });
    if ((input.service ?? "dev") === "dev") {
      await this.syncPreviewMappings(state, workspace);
      await this.runWorkspaceSetupForWorkspace(workspace, { trigger: "service.start" });
    }
    this.logger.info("Workspace service started", { workspaceId: workspace.id, service: input.service ?? "dev" });
    return this.provider.listServices(workspace);
  }

  async stopService(input: { workspaceId?: string; service?: string }): Promise<Service[]> {
    const state = await this.store.read();
    const workspace = this.findWorkspace(state, input.workspaceId ?? state.currentWorkspaceId);
    await this.provider.stopService({ workspace, service: input.service ?? "dev" });
    if ((input.service ?? "dev") === "dev") {
      await this.syncPreviewMappings(state, workspace, { closeUnmapped: true });
    }
    this.logger.info("Workspace service stopped", { workspaceId: workspace.id, service: input.service ?? "dev" });
    return this.provider.listServices(workspace);
  }

  async serviceLogs(input: { workspaceId?: string; service?: string; tail?: number }): Promise<string> {
    const state = await this.store.read();
    const workspace = this.findWorkspace(state, input.workspaceId ?? state.currentWorkspaceId);
    return this.provider.getServiceLogs({ workspace, service: input.service ?? "dev", tail: input.tail });
  }

  async restartService(input: { workspaceId?: string; service?: string }): Promise<Service[]> {
    const state = await this.store.read();
    const workspace = this.findWorkspace(state, input.workspaceId ?? state.currentWorkspaceId);
    assertServiceAllowedByNetworkPolicy(workspace.networkPolicy, input.service ?? "dev");
    if ((input.service ?? "dev") === "dev") {
      await ensureRuntimeGitExcludes(workspace.repoPath);
      await ensurePackageManagerShims(workspace.repoPath);
    }
    await this.provider.restartService({ workspace, service: input.service ?? "dev" });
    if ((input.service ?? "dev") === "dev") {
      await this.syncPreviewMappings(state, workspace, { closeUnmapped: true });
      await this.runWorkspaceSetupForWorkspace(workspace, { trigger: "service.restart" });
    }
    this.logger.info("Workspace service restarted", { workspaceId: workspace.id, service: input.service ?? "dev" });
    return this.provider.listServices(workspace);
  }

  async listPreviews(): Promise<Preview[]> {
    const state = await this.store.read();
    const workspace = await this.currentWorkspace();
    await this.syncPreviewMappings(state, workspace);
    return state.previews.filter((preview) => preview.workspaceId === workspace.id).map((preview) => withPreviewHints(preview, state));
  }

  async openPreview(input: { port: number }): Promise<Preview> {
    if (!Number.isInteger(input.port) || input.port < 1 || input.port > 65535) {
      throw new PolicyDeniedError("Port must be a number between 1 and 65535.");
    }
    const state = await this.store.read();
    const workspace = this.findWorkspace(state, state.currentWorkspaceId);
    assertPreviewAllowedByNetworkPolicy(workspace.networkPolicy);
    const running = await this.provider.getWorkspaceStatus(workspace);
    if (running !== "running") {
      throw new PolicyDeniedError("Workspace is not running. Start it first.");
    }

    await this.syncPreviewMappings(state, workspace);
    const existing = state.previews.find((preview) => preview.workspaceId === workspace.id && preview.port === input.port && preview.status === "open");
    if (existing) return withPreviewHints(existing, state);

    const previewId = id("prev");
    const exposed = await this.provider.exposePort({ workspace, previewId, port: input.port });
    const preview: Preview = {
      id: previewId,
      workspaceId: workspace.id,
      port: input.port,
      host: exposed.host,
      hostPort: exposed.hostPort,
      url: exposed.url,
      status: "open",
      createdAt: new Date().toISOString()
    };
    state.previews.push(preview);
    await this.store.write(state);
    this.logger.info("Workspace preview opened", { workspaceId: workspace.id, port: input.port, url: preview.url });
    return withPreviewHints(preview, state);
  }

  async closePreview(input: { previewId?: string; port?: number }): Promise<Preview> {
    const state = await this.store.read();
    const workspace = this.findWorkspace(state, state.currentWorkspaceId);
    const preview = state.previews.find(
      (item) =>
        item.workspaceId === workspace.id &&
        item.status === "open" &&
        ((input.previewId && item.id === input.previewId) || (input.port && item.port === input.port))
    );
    if (!preview) throw new NotFoundError("Open preview not found.");
    await this.provider.closePort({ preview });
    preview.status = "closed";
    preview.closedAt = new Date().toISOString();
    await this.store.write(state);
    this.logger.info("Workspace preview closed", { workspaceId: workspace.id, previewId: preview.id, port: preview.port });
    return preview;
  }

  async verifyPreview(input: { port?: number; timeoutMs?: number } = {}): Promise<Record<string, unknown>> {
    const state = await this.store.read();
    const workspace = this.findWorkspace(state, state.currentWorkspaceId);
    await this.syncPreviewMappings(state, workspace);
    const services = await this.provider.listServices(workspace);
    const devService = services.find((service) => service.name === "dev");
    const candidates = (devService?.ports ?? []).filter((port) => port.host && port.hostPort);
    const mapping =
      (input.port ? candidates.find((port) => port.containerPort === input.port) : undefined) ??
      candidates.find((port) => port.containerPort === 5173) ??
      candidates.find((port) => port.containerPort === 5174) ??
      candidates[0];

    if (!mapping?.host || !mapping.hostPort) {
      return {
        status: "unpublished",
        port: input.port ?? null,
        url: null,
        source: "service-port-map"
      };
    }

    const url = `http://${mapping.host}:${mapping.hostPort}`;
    const verification = await probeHttpUrl(url, input.timeoutMs ?? 2_000);
    return {
      port: mapping.containerPort,
      status: verification.reachable ? "reachable" : "unreachable",
      url,
      source: "current-service-port-map",
      httpStatus: verification.statusCode,
      error: verification.error
    };
  }

  async portStatus(input: { port: number; timeoutMs?: number }): Promise<Record<string, unknown>> {
    const state = await this.store.read();
    const workspace = this.findWorkspace(state, state.currentWorkspaceId);
    await this.syncPreviewMappings(state, workspace);
    const services = await this.provider.listServices(workspace);
    const matchingService = services.find((service) =>
      service.ports.some((port) => port.containerPort === input.port || port.hostPort === input.port)
    );
    const matchingPort = matchingService?.ports.find((port) => port.containerPort === input.port || port.hostPort === input.port);
    const matchingPreview = state.previews.find(
      (preview) =>
        preview.workspaceId === workspace.id &&
        (preview.port === input.port || preview.hostPort === input.port) &&
        preview.status === "open"
    );
    const containerPort = matchingPort?.containerPort ?? matchingPreview?.port ?? input.port;
    const host = matchingPort?.host ?? matchingPreview?.host;
    const hostPort = matchingPort?.hostPort ?? matchingPreview?.hostPort;
    const verification =
      host && hostPort ? await probeHttpUrl(`http://${host}:${hostPort}`, input.timeoutMs ?? 2_000) : { reachable: false, error: "Port is not published." };

    const managedProcesses = (await this.listProcesses({ workspaceId: workspace.id }))
      .filter((processRecord) => processRecord.status === "running")
      .filter((processRecord) => {
        const hintedPort = detectPortFromText(processRecord.cmd);
        return hintedPort === containerPort || hintedPort === hostPort || hintedPort === input.port;
      })
      .map((processRecord) => ({ id: processRecord.id, cmd: processRecord.cmd, status: processRecord.status }));

    return {
      queryPort: input.port,
      service: matchingService?.name ?? null,
      containerPort,
      host: host ?? null,
      hostPort: hostPort ?? null,
      published: Boolean(host && hostPort),
      preview: matchingPreview
        ? {
            id: matchingPreview.id,
            status: matchingPreview.status,
            url: matchingPreview.url
          }
        : null,
      reachable: verification.reachable,
      httpStatus: verification.statusCode ?? null,
      error: verification.error,
      managedProcesses
    };
  }

  async detectDevServer(input: { timeoutMs?: number } = {}): Promise<Record<string, unknown>> {
    const workspace = await this.currentWorkspace();
    const services = await this.provider.listServices(workspace);
    const devService = services.find((service) => service.name === "dev");
    const processes = (await this.listProcesses({ workspaceId: workspace.id }))
      .filter((processRecord) => processRecord.status === "running")
      .sort((a, b) => Date.parse(b.startedAt) - Date.parse(a.startedAt));
    const processRecord = processes.find((process) => isLikelyDevServerCommand(process.cmd)) ?? processes[0];
    const logs = processRecord ? await this.processLogs({ processId: processRecord.id, maxBytes: 50_000 }).catch(() => "") : "";
    const packageJson = await fs.readFile(path.join(workspace.repoPath, "package.json"), "utf8").catch(() => "");
    const framework = detectFramework(packageJson, processRecord?.cmd, logs);

    const hintedPort =
      detectPortFromText(logs) ??
      detectPortFromText(processRecord?.cmd ?? "") ??
      devService?.ports.find((port) => port.containerPort === 5173)?.containerPort ??
      devService?.ports.find((port) => port.containerPort === 5174)?.containerPort ??
      devService?.ports.find((port) => port.host && port.hostPort)?.containerPort ??
      null;

    const preview = await this.verifyPreview({ port: hintedPort ?? undefined, timeoutMs: input.timeoutMs });
    const logHint = extractDevServerLogHint(logs);
    return {
      framework,
      processId: processRecord?.id ?? null,
      command: processRecord?.cmd ?? null,
      containerPort: preview.port ?? hintedPort,
      hostUrl: preview.url ?? null,
      healthy: preview.status === "reachable",
      status: preview.status,
      httpStatus: preview.httpStatus ?? null,
      logsHint: logHint,
      source: preview.source ?? "process-and-service-inspection"
    };
  }

  async browserOpen(input: { url?: string; port?: number; previewId?: string; width?: number; height?: number; timeoutMs?: number } = {}): Promise<Record<string, unknown>> {
    const workspace = await this.currentWorkspace();
    const url = input.url ?? (input.previewId ? await this.previewUrlById(input.previewId) : await this.resolvePreviewUrl(input.port, input.timeoutMs));
    const state = await this.browser.open(workspace, {
      url,
      width: input.width,
      height: input.height,
      timeoutMs: input.timeoutMs
    });
    this.logger.info("Browser session opened", { workspaceId: workspace.id, url: state.url });
    return { ...state };
  }

  async browserNavigate(input: { url: string; timeoutMs?: number }): Promise<Record<string, unknown>> {
    const state = await this.browser.navigate(input);
    this.logger.debug("Browser session navigated", { url: state.url });
    return { ...state };
  }

  async browserSnapshot(input: { maxTextBytes?: number } = {}): Promise<Record<string, unknown>> {
    return this.browser.snapshot(input);
  }

  async browserScreenshot(input: { fullPage?: boolean; attach?: boolean; maxBytes?: number; saveToRepo?: boolean; path?: string } = {}): Promise<Record<string, unknown>> {
    const workspace = await this.currentWorkspace();
    const repoRelativePath = input.saveToRepo ? normalizeWorkspaceRelativePath(input.path ?? `artifacts/browser/screenshot-${Date.now()}.png`) : undefined;
    const repoPath = repoRelativePath ? await resolveWorkspacePath(workspace.repoPath, repoRelativePath) : undefined;
    return this.browser.screenshot(workspace, {
      fullPage: input.fullPage,
      includeData: input.attach ?? true,
      maxBytes: input.maxBytes,
      repoPath,
      repoRelativePath
    });
  }

  async browserConsole(input: { level?: string; maxEntries?: number } = {}): Promise<Record<string, unknown>> {
    return {
      entries: this.browser.console(input)
    };
  }

  async browserNetwork(input: { failedOnly?: boolean; maxEntries?: number } = {}): Promise<Record<string, unknown>> {
    return {
      entries: this.browser.network(input)
    };
  }

  async browserClick(input: { selector?: string; text?: string; timeoutMs?: number }): Promise<Record<string, unknown>> {
    return { ...(await this.browser.click(input)) };
  }

  async browserType(input: { selector: string; text: string; submit?: boolean; timeoutMs?: number }): Promise<Record<string, unknown>> {
    return { ...(await this.browser.type(input)) };
  }

  async browserClose(): Promise<Record<string, unknown>> {
    const result = await this.browser.close();
    this.logger.info("Browser session closed", result);
    return result;
  }

  async detectDependencies(): Promise<{ packageManager: string; evidence: string[]; availableOnPath: boolean; recommendedCommand?: string; scripts?: string[]; knownIssues?: string[] }> {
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
        try {
          await fs.stat(path.join(workspace.repoPath, file));
          evidence.push(file);
        } catch {
          // Keep scanning.
        }
      }
      if (evidence.length === files.length || evidence.some((file) => file.endsWith("lock.yaml") || file.endsWith(".lock") || file.includes("lock")) || (packageManager === "npm" && evidence.includes("package.json"))) {
        return dependencyDetails(workspace.repoPath, packageManager, evidence);
      }
    }
    return dependencyDetails(workspace.repoPath, "unknown", []);
  }

  async installDependencies(input: { packageManager?: string; approvalId?: string } = {}): Promise<ExecResult> {
    const workspace = await this.currentWorkspace();
    assertDependencyAllowedByNetworkPolicy(workspace.networkPolicy);
    const detected = await this.detectDependencies();
    const packageManager = input.packageManager ?? detected.packageManager;
    const cmd = installCommand(packageManager);
    return this.exec({
      cmd,
      timeoutMs: 300_000,
      maxOutputBytes: 1_000_000,
      approvalId: input.approvalId,
      env: dependencyCommandEnv()
    });
  }

  async addDependency(input: { name: string; dev?: boolean; packageManager?: string; approvalId?: string }): Promise<ExecResult> {
    const workspace = await this.currentWorkspace();
    assertDependencyAllowedByNetworkPolicy(workspace.networkPolicy);
    const detected = await this.detectDependencies();
    const packageManager = input.packageManager ?? detected.packageManager;
    const cmd = addCommand(packageManager, input.name, input.dev ?? false);
    return this.exec({
      cmd,
      timeoutMs: 300_000,
      maxOutputBytes: 1_000_000,
      approvalId: input.approvalId,
      env: dependencyCommandEnv()
    });
  }

  async runPackageScript(input: { script: string; packageManager?: string; args?: string[]; approvalId?: string }): Promise<ExecResult> {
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
    return this.exec({
      cmd,
      timeoutMs: 300_000,
      maxOutputBytes: 1_000_000,
      approvalId: input.approvalId,
      env: dependencyCommandEnv()
    });
  }

  async listSecrets(input: { workspaceId?: string } = {}): Promise<SecretMetadata[]> {
    const state = await this.store.read();
    const workspace = this.findWorkspace(state, input.workspaceId ?? state.currentWorkspaceId);
    return this.secrets.list(workspace.id);
  }

  async setSecret(input: { workspaceId?: string; name: string; value: string; approvalId?: string }): Promise<SecretMetadata> {
    const state = await this.store.read();
    const workspace = this.findWorkspace(state, input.workspaceId ?? state.currentWorkspaceId);
    assertSecretName(input.name);
    await this.requireApprovalForRisk({
      approvalId: input.approvalId,
      action: "secrets.set",
      risk: "high",
      workspaceId: workspace.id,
      request: { name: input.name }
    });
    const metadata = await this.secrets.set(workspace.id, input.name, input.value);
    if ((workspace.setupSecretNames ?? []).includes(input.name)) {
      markSetupCacheStale(workspace, `setup secret ${input.name} changed`);
      await this.store.write(state);
    }
    this.logger.info("Workspace secret updated", { workspaceId: workspace.id, name: input.name });
    return metadata;
  }

  async deleteSecret(input: { workspaceId?: string; name: string; approvalId?: string }): Promise<{ ok: true; workspaceId: string; name: string; removed: boolean }> {
    const state = await this.store.read();
    const workspace = this.findWorkspace(state, input.workspaceId ?? state.currentWorkspaceId);
    assertSecretName(input.name);
    await this.requireApprovalForRisk({
      approvalId: input.approvalId,
      action: "secrets.delete",
      risk: "high",
      workspaceId: workspace.id,
      request: { name: input.name }
    });
    const removed = await this.secrets.delete(workspace.id, input.name);
    if ((workspace.setupSecretNames ?? []).includes(input.name)) {
      workspace.setupSecretNames = (workspace.setupSecretNames ?? []).filter((name) => name !== input.name);
      markSetupCacheStale(workspace, `setup secret ${input.name} deleted`);
      workspace.lastUsedAt = new Date().toISOString();
      await this.store.write(state);
    }
    this.logger.info("Workspace secret deleted", { workspaceId: workspace.id, name: input.name, removed });
    return { ok: true, workspaceId: workspace.id, name: input.name, removed };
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
    const state = await this.store.read();
    const workspace = this.findWorkspace(state, input.workspaceId ?? state.currentWorkspaceId);
    assertSecretName(input.name);
    const envName = input.envName ?? input.name;
    assertEnvName(envName);
    const secret = await this.secrets.get(workspace.id, input.name);
    if (!secret) throw new NotFoundError(`Secret not found: ${input.name}`);
    const result = await this.exec({
      cmd: input.cmd,
      cwd: input.cwd,
      timeoutMs: input.timeoutMs,
      maxOutputBytes: input.maxOutputBytes,
      service: input.service,
      approvalId: input.approvalId,
      env: { [envName]: secret.value }
    });
    return {
      ...result,
      stdout: redactSecretValue(result.stdout, secret.value),
      stderr: redactSecretValue(result.stderr, secret.value),
      usedSecrets: [input.name]
    };
  }

  private async workspaceSetupEnv(workspace: Workspace, env: Record<string, string>): Promise<Record<string, string>> {
    const setupSecrets: Record<string, string> = {};
    for (const name of workspace.setupSecretNames ?? []) {
      assertSecretName(name);
      const secret = await this.secrets.get(workspace.id, name);
      if (secret) setupSecrets[name] = secret.value;
    }
    return {
      ...workspace.runtimeEnv,
      ...setupSecrets,
      ...env
    };
  }

  private async workspaceSetupSecretValues(workspace: Workspace): Promise<string[]> {
    const values: string[] = [];
    for (const name of workspace.setupSecretNames ?? []) {
      assertSecretName(name);
      const secret = await this.secrets.get(workspace.id, name);
      if (secret?.value) values.push(secret.value);
    }
    return values;
  }

  async requestApproval(input: { action: string; reason: string; risk: Exclude<RiskLevel, "safe">; request?: Record<string, unknown>; workspaceId?: string }): Promise<Approval> {
    const now = new Date();
    const approval: Approval = {
      id: id("appr"),
      clientId: "local-stdio",
      workspaceId: input.workspaceId,
      action: input.action,
      risk: input.risk,
      request: input.request ?? {},
      status: "pending",
      reason: input.reason,
      createdAt: now.toISOString(),
      expiresAt: new Date(now.getTime() + 5 * 60_000).toISOString()
    };
    const state = await this.store.read();
    state.approvals.push(approval);
    await this.store.write(state);
    this.logger.info("Approval requested", { approvalId: approval.id, action: approval.action, workspaceId: approval.workspaceId, risk: approval.risk });
    return approval;
  }

  async requireApprovalForRisk(input: { approvalId?: string; action: string; risk: RiskLevel; workspaceId?: string; request?: Record<string, unknown>; reason?: string }): Promise<void> {
    if (!approvalRequiredForRisk(this.config.approvalRiskThreshold, input.risk)) return;
    await this.assertApproved({
      approvalId: input.approvalId,
      action: input.action,
      risk: input.risk as Exclude<RiskLevel, "safe">,
      workspaceId: input.workspaceId,
      request: input.request ?? {},
      reason: input.reason
    });
  }

  async listApprovals(): Promise<Approval[]> {
    const state = await this.store.read();
    return state.approvals.map(expireApprovalIfNeeded);
  }

  async approvalStatus(approvalId: string): Promise<Approval> {
    const state = await this.store.read();
    const approval = state.approvals.find((item) => item.id === approvalId);
    if (!approval) throw new NotFoundError(`Approval not found: ${approvalId}`);
    return expireApprovalIfNeeded(approval);
  }

  async respondApproval(input: { approvalId: string; decision: "approved" | "denied"; secret?: string }): Promise<Approval> {
    if (!this.config.approvalSecret || input.secret !== this.config.approvalSecret) {
      throw new PolicyDeniedError("Approval password is not set for this runtime. Set it in the dashboard System screen or set VYNODEA_APPROVAL_SECRET.");
    }
    const state = await this.store.read();
    const approval = state.approvals.find((item) => item.id === input.approvalId);
    if (!approval) throw new NotFoundError(`Approval not found: ${input.approvalId}`);
    if (approval.status !== "pending") return approval;
    approval.status = input.decision;
    approval.resolvedAt = new Date().toISOString();
    await this.store.write(state);
    this.logger.info("Approval resolved", { approvalId: approval.id, decision: approval.status });
    return approval;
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
    const state = await this.store.read();
    const workspace = input.workspaceId ? this.findWorkspace(state, input.workspaceId) : await this.currentWorkspace();
    await ensureRuntimeGitExcludes(workspace.repoPath);
    const workspaceSource = state.gitWorkspaceSources.find((source) => source.workspaceId === workspace.id);
    const repoSource = workspaceSource ? state.githubRepoSources.find((source) => source.id === workspaceSource.repoSourceId) : undefined;
    const title = input.title.trim();
    if (!title) throw new PolicyDeniedError("PR draft title cannot be empty.");
    const branchName = normalizePrBranchName(input.branchName || title, workspace.id);
    const targetBranch = normalizeTargetBranch(input.targetBranch ?? workspaceSource?.targetBranch ?? "main");
    const paths = input.paths?.length ? input.paths.map(normalizeWorkspaceRelativePath) : undefined;
    const baseSha = workspaceSource ? await this.draftBaseShaForWorkspace(workspace, workspaceSource) : await this.gitHeadSha(workspace);
    const headSha = await this.gitHeadSha(workspace);
    const workRef = await this.gitCurrentBranch(workspace);
    const diff = await this.diffForDraft(workspace, paths, baseSha);
    const excludedPaths = (await runtimeArtifactStatusPaths(workspace.repoPath)).filter((filePath) => !paths?.includes(filePath));
    const draftId = id("prdraft");
    const diffPath = path.join(workspace.rootPath, ".runtime", "pr-drafts", `${draftId}.diff`);
    await fs.mkdir(path.dirname(diffPath), { recursive: true });
    await fs.writeFile(diffPath, diff, "utf8");
    const now = new Date().toISOString();
    const draft: PullRequestDraft = {
      id: draftId,
      workspaceId: workspace.id,
      title,
      description: input.description.trim(),
      branchName,
      targetBranch,
      baseSha,
      workRef,
      sourceRepo: input.sourceRepo ?? repoSource?.fullName,
      diffPath,
      paths,
      status: "draft",
      createdBy: "agent",
      createdAt: now,
      updatedAt: now
    };
    state.pullRequestDrafts.push(draft);
    await this.store.write(state);
    this.logger.info("Pull request draft created", { draftId, workspaceId: workspace.id, branchName, targetBranch });
    return {
      ...draft,
      diff,
      generatedArtifactGroups: generatedArtifactGroupsForPaths(diffPathNames(diff)),
      warnings: [
        ...(diff.trim() ? [] : ["No diff was captured for this draft."]),
        ...(excludedPaths.length ? [`Runtime artifact paths were excluded: ${excludedPaths.join(", ")}`] : []),
        ...(generatedArtifactGroupsForPaths(diffPathNames(diff)).length ? ["Generated JavaScript/map artifacts were grouped in generatedArtifactGroups."] : [])
      ],
      lifecycleStatus: "local_draft",
      includedPaths: paths,
      excludedPaths,
      headSha
    };
  }

  async listPullRequestDrafts(input: { workspaceId?: string; all?: boolean } = {}): Promise<PullRequestDraft[]> {
    const state = await this.store.read();
    if (input.all) return state.pullRequestDrafts;
    const workspaceId = input.workspaceId ?? state.currentWorkspaceId;
    return state.pullRequestDrafts.filter((draft) => !workspaceId || draft.workspaceId === workspaceId);
  }

  async getPullRequestDraft(input: { draftId: string }): Promise<PullRequestDraft & { diff: string; warnings: string[]; lifecycleStatus: "local_draft" | "published"; includedPaths?: string[]; excludedPaths: string[]; headSha?: string }> {
    const state = await this.store.read();
    const draft = state.pullRequestDrafts.find((item) => item.id === input.draftId);
    if (!draft) throw new NotFoundError(`PR draft not found: ${input.draftId}`);
    const diff = await fs.readFile(draft.diffPath, "utf8").catch(() => "");
    const workspace = state.workspaces.find((item) => item.id === draft.workspaceId);
    if (workspace) await ensureRuntimeGitExcludes(workspace.repoPath);
    const excludedPaths = workspace ? await runtimeArtifactStatusPaths(workspace.repoPath) : [];
    const headSha =
      draft.publishedHeadSha ??
      (workspace
        ? await execa("git", ["rev-parse", "HEAD"], { cwd: workspace.repoPath }).then((result) => result.stdout.trim()).catch(() => undefined)
        : undefined);
    const workspaceSource = state.gitWorkspaceSources.find((source) => source.workspaceId === draft.workspaceId);
    return {
      ...draft,
      diff,
      warnings: diff.trim() ? [] : ["No diff was captured for this draft."],
      lifecycleStatus: draft.status === "published" ? "published" : "local_draft",
      includedPaths: draft.paths,
      excludedPaths,
      generatedArtifactGroups: generatedArtifactGroupsForPaths(diffPathNames(diff)),
      baseOutdated: Boolean(workspaceSource?.sourceHeadSha && workspaceSource.sourceHeadSha !== draft.baseSha),
      conflictCheck: draft.status === "published" ? "published-pr-state-lives-on-github" : "not_checked",
      headSha
    };
  }

  async updatePullRequestDraft(input: { draftId: string; title?: string; description?: string; branchName?: string; targetBranch?: string; paths?: string[] }): Promise<PullRequestDraft & { diff: string; warnings: string[]; lifecycleStatus: "local_draft"; includedPaths?: string[]; excludedPaths: string[]; headSha: string }> {
    const state = await this.store.read();
    const draft = state.pullRequestDrafts.find((item) => item.id === input.draftId);
    if (!draft) throw new NotFoundError(`PR draft not found: ${input.draftId}`);
    if (draft.status === "published") throw new PolicyDeniedError("Published PR drafts cannot be updated from the workspace. Create a new draft for follow-up changes.");
    const workspace = this.findWorkspace(state, draft.workspaceId);
    await ensureRuntimeGitExcludes(workspace.repoPath);
    if (input.title !== undefined) {
      const title = input.title.trim();
      if (!title) throw new PolicyDeniedError("PR draft title cannot be empty.");
      draft.title = title;
    }
    if (input.description !== undefined) draft.description = input.description.trim();
    if (input.branchName !== undefined) draft.branchName = normalizePrBranchName(input.branchName || draft.title, workspace.id);
    if (input.targetBranch !== undefined) draft.targetBranch = normalizeTargetBranch(input.targetBranch);
    if (input.paths !== undefined) draft.paths = input.paths.length ? input.paths.map(normalizeWorkspaceRelativePath) : undefined;
    const diff = await this.diffForDraft(workspace, draft.paths, draft.baseSha);
    await fs.mkdir(path.dirname(draft.diffPath), { recursive: true });
    await fs.writeFile(draft.diffPath, diff, "utf8");
    const diffPaths = diffPathNames(diff);
    const excludedPaths = (await runtimeArtifactStatusPaths(workspace.repoPath)).filter((filePath) => !draft.paths?.includes(filePath));
    const generatedArtifactGroups = generatedArtifactGroupsForPaths(diffPaths);
    draft.generatedArtifactGroups = generatedArtifactGroups.length ? generatedArtifactGroups : undefined;
    draft.updatedAt = new Date().toISOString();
    await this.store.write(state);
    const headSha = await this.gitHeadSha(workspace);
    return {
      ...draft,
      diff,
      warnings: [
        ...(diff.trim() ? [] : ["No diff was captured for this draft."]),
        ...(excludedPaths.length ? [`Runtime artifact paths were excluded: ${excludedPaths.join(", ")}`] : []),
        ...(generatedArtifactGroups.length ? ["Generated JavaScript/map artifacts were grouped in generatedArtifactGroups."] : [])
      ],
      lifecycleStatus: "local_draft",
      includedPaths: draft.paths,
      excludedPaths,
      headSha
    };
  }

  async deletePullRequestDraft(input: { draftId: string }): Promise<{ ok: true; draftId: string; workspaceId: string }> {
    const state = await this.store.read();
    const draftIndex = state.pullRequestDrafts.findIndex((item) => item.id === input.draftId);
    if (draftIndex === -1) throw new NotFoundError(`PR draft not found: ${input.draftId}`);
    const [draft] = state.pullRequestDrafts.splice(draftIndex, 1);
    await this.store.write(state);
    await fs.rm(draft.diffPath, { force: true });
    this.logger.info("Pull request draft deleted", { draftId: draft.id, workspaceId: draft.workspaceId });
    return { ok: true, draftId: draft.id, workspaceId: draft.workspaceId };
  }

  async publishPullRequestDraft(input: { draftId: string; installationToken?: string; githubDraft?: boolean }):
    Promise<PullRequestDraft & { url: string; number: number; branchName: string; headSha: string }> {
    const state = await this.store.read();
    const draft = state.pullRequestDrafts.find((item) => item.id === input.draftId);
    if (!draft) throw new NotFoundError(`PR draft not found: ${input.draftId}`);
    if (draft.status === "published" && draft.publishedUrl && draft.publishedNumber) {
      return {
        ...draft,
        url: draft.publishedUrl,
        number: draft.publishedNumber,
        branchName: draft.publishedBranch ?? draft.branchName,
        headSha: draft.publishedHeadSha ?? ""
      };
    }
    const workspace = this.findWorkspace(state, draft.workspaceId);
    const workspaceSource = state.gitWorkspaceSources.find((source) => source.workspaceId === workspace.id);
    if (!workspaceSource) throw new PolicyDeniedError("Only workspaces linked to a GitHub repo can publish PR drafts.");
    const repoSource = state.githubRepoSources.find((source) => source.id === workspaceSource.repoSourceId);
    if (!repoSource) throw new NotFoundError("GitHub repo source not found for PR draft.");
    const diff = await fs.readFile(draft.diffPath, "utf8").catch(() => "");
    if (!diff.trim()) {
      throw new PolicyDeniedError("This PR draft has no changes to publish.");
    }

    const token = input.installationToken ?? (await this.githubInstallationTokenForRepo(repoSource, "pull_request"));
    if (!token) throw new PolicyDeniedError("GitHub App credentials or a short-lived installation token are required to publish this PR draft.");
    const publishDir = path.join(workspace.rootPath, ".runtime", "pr-publish", `${draft.id}-${crypto.randomUUID().replaceAll("-", "").slice(0, 8)}`);
    const repoPath = path.join(publishDir, "repo");
    const diffPath = path.join(publishDir, "draft.diff");
    await fs.mkdir(publishDir, { recursive: true });
    try {
      await execa("git", ["clone", "--single-branch", "--branch", draft.targetBranch, workspaceSource.mirrorPath, repoPath]);
      const checkout = await execa("git", ["checkout", "-b", draft.branchName, draft.baseSha], { cwd: repoPath, reject: false });
      if (checkout.exitCode !== 0) throw new PolicyDeniedError(checkout.stderr || checkout.stdout || "Could not checkout the stored PR draft base.");
      await fs.writeFile(diffPath, diff, "utf8");
      const apply = await execa("git", ["apply", "--index", "--whitespace=nowarn", diffPath], { cwd: repoPath, reject: false });
      if (apply.exitCode !== 0) throw new PolicyDeniedError(apply.stderr || apply.stdout || "Could not apply the stored changes to the workspace.");
      await execa("git", ["commit", "-m", draft.title], {
        cwd: repoPath,
        env: gitIdentityEnv()
      });
      const headSha = (await execa("git", ["rev-parse", "HEAD"], { cwd: repoPath })).stdout.trim();
      await withGitAskpass(publishDir, token, async (env) => {
        await execa("git", ["push", repoSource.cloneUrl, `HEAD:refs/heads/${draft.branchName}`], { cwd: repoPath, env });
      });
      const pr = await this.createGithubPullRequest(repoSource, token, {
        title: draft.title,
        body: draft.description,
        head: draft.branchName,
        base: draft.targetBranch,
        draft: input.githubDraft ?? true
      });
      const now = new Date().toISOString();
      draft.status = "published";
      draft.publishedAt = now;
      draft.updatedAt = now;
      draft.publishedUrl = pr.url;
      draft.publishedNumber = pr.number;
      draft.publishedBranch = draft.branchName;
      draft.publishedHeadSha = headSha;
      await this.store.write(state);
      this.logger.info("Pull request draft published", { draftId: draft.id, workspaceId: workspace.id, url: pr.url, number: pr.number });
      return { ...draft, url: pr.url, number: pr.number, branchName: draft.branchName, headSha };
    } finally {
      await fs.rm(publishDir, { recursive: true, force: true });
    }
  }

  private async githubInstallationTokenForRepo(repoSource: GitHubRepoSource, purpose: "clone" | "pull_request"): Promise<string | undefined> {
    const appConfig = await this.githubAppConfig();
    if (appConfig.installationToken) return appConfig.installationToken;
    if (!repoSource.installationId) return undefined;
    if (!appConfig.appId) return this.cloudGithubInstallationTokenForRepo(repoSource, purpose);
    if (!appConfig.privateKey && !this.config.githubAppPrivateKeyPath) return this.cloudGithubInstallationTokenForRepo(repoSource, purpose);
    return this.createGithubInstallationToken(repoSource, purpose);
  }

  private async cloudGithubInstallationTokenForRepo(repoSource: GitHubRepoSource, purpose: "clone" | "pull_request"): Promise<string | undefined> {
    if (!repoSource.installationId) return undefined;
    const profile = await loadSavedCloudProfile(this.config);
    if (!profile) return undefined;
    const slug = runtimeSlugFromPublicUrl(profile.publicUrl);
    if (!slug) throw new PolicyDeniedError(`Could not infer the runtime slug from ${profile.publicUrl}. Reconnect Vynodea Cloud from the GitHub screen.`);
    const url = new URL(`/api/connectors/${encodeURIComponent(slug)}/github/installations/${encodeURIComponent(repoSource.installationId)}/access-token`, profile.controlUrl);
    const response = await fetch(url, {
      method: "POST",
      headers: {
        authorization: `Bearer ${profile.connectorToken}`,
        "content-type": "application/json"
      },
      body: JSON.stringify({ fullName: repoSource.fullName, purpose }),
      signal: AbortSignal.timeout(10_000)
    });
    const body = await responseJson(response);
    if (!response.ok || typeof body.token !== "string") {
      const detail = typeof body.error === "string" && body.error ? body.error : `HTTP ${response.status}`;
      throw new PolicyDeniedError(`Could not create a Vynodea Cloud GitHub token for ${repoSource.fullName}: ${detail}`);
    }
    return body.token;
  }

  private async createGithubInstallationToken(repoSource: GitHubRepoSource, purpose: "clone" | "pull_request"): Promise<string> {
    const appConfig = await this.githubAppConfig();
    if (!appConfig.appId) throw new PolicyDeniedError("GitHub App ID is required. Configure it in the GitHub screen.");
    if (!repoSource.installationId) throw new PolicyDeniedError("This repo source needs a GitHub App installation ID.");
    const privateKey = await this.githubPrivateKey();
    const jwt = this.createGithubAppJwtSafe(appConfig.appId, privateKey);
    const response = await githubJson(appConfig.apiBaseUrl, `/app/installations/${repoSource.installationId}/access_tokens`, {
      method: "POST",
      token: jwt,
      body: {
        repositories: [repoSource.repo],
        permissions:
          purpose === "pull_request"
            ? { contents: "write", pull_requests: "write", metadata: "read" }
            : { contents: "read", metadata: "read" }
      }
    });
    if (typeof response.token !== "string" || !response.token) {
      throw new PolicyDeniedError("GitHub did not return an installation token. Check your app credentials.");
    }
    return response.token;
  }

  private async githubPrivateKey(): Promise<string> {
    const appConfig = await this.githubAppConfig();
    if (appConfig.privateKey) {
      const normalized = normalizePrivateKey(appConfig.privateKey);
      if (!normalized) throw new PolicyDeniedError("GitHub App private key is empty. Paste a valid private key.");
      return normalized;
    }
    if (this.config.githubAppPrivateKeyPath) {
      const fileKey = await fs.readFile(this.config.githubAppPrivateKeyPath, "utf8");
      const normalized = normalizePrivateKey(fileKey);
      if (!normalized) throw new PolicyDeniedError("GitHub App private key file is empty. Update VYNODEA_GITHUB_APP_PRIVATE_KEY_PATH.");
      return normalized;
    }
    throw new PolicyDeniedError("GitHub App private key is required. Paste it in the GitHub screen.");
  }

  async saveGithubAppConfig(input: { appId?: string; privateKey?: string; slug?: string; installationToken?: string }): Promise<{ appId?: string; slug?: string }> {
    await this.store.setSetting("github_app_id", input.appId);
    await this.store.setSetting("github_app_private_key", input.privateKey);
    await this.store.setSetting("github_app_slug", input.slug);
    await this.store.setSetting("github_installation_token", input.installationToken);
    this.logger.info("GitHub App config saved via dashboard");
    return { appId: input.appId, slug: input.slug };
  }

  async testGithubAppConnection(): Promise<{ ok: boolean; appName?: string; appUrl?: string; error?: string }> {
    try {
      const appConfig = await this.githubAppConfig();
      if (!appConfig.appId) return { ok: false, error: "GitHub App ID is not configured." };
      const privateKey = await this.githubPrivateKey();
      const jwt = this.createGithubAppJwtSafe(appConfig.appId, privateKey);
      const response = await githubJson(appConfig.apiBaseUrl, "/app", { method: "GET", token: jwt });
      return { ok: true, appName: response.name, appUrl: response.html_url };
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      return { ok: false, error: message };
    }
  }

  async listGithubAppRepositories(): Promise<Array<{ fullName: string; cloneUrl: string; defaultBranch: string; installationId: string; private: boolean }>> {
    const appConfig = await this.githubAppConfig();
    if (!appConfig.appId) throw new PolicyDeniedError("GitHub App is not configured. Add your App ID and private key in the GitHub screen.");
    const privateKey = await this.githubPrivateKey();
    const jwt = this.createGithubAppJwtSafe(appConfig.appId, privateKey);

    const installations: Array<{ id: number; account: { login: string } }> = (await githubJson(appConfig.apiBaseUrl, "/app/installations", { method: "GET", token: jwt })) as any;
    const repos: Array<{ fullName: string; cloneUrl: string; defaultBranch: string; installationId: string; private: boolean }> = [];

    for (const inst of installations ?? []) {
      const instToken = await githubJson(appConfig.apiBaseUrl, `/app/installations/${inst.id}/access_tokens`, {
        method: "POST",
        token: jwt,
        body: { permissions: { contents: "read", metadata: "read" } }
      });
      if (typeof instToken.token !== "string") continue;

      let page = 1;
      while (true) {
        const pageRepos: Array<{ full_name: string; clone_url: string; default_branch: string; private: boolean }> = (await githubJson(
          appConfig.apiBaseUrl,
          `/installations/${inst.id}/repositories?per_page=100&page=${page}`,
          { method: "GET", token: instToken.token }
        )) as any;
        if (!pageRepos?.length) break;
        for (const repo of pageRepos) {
          repos.push({
            fullName: repo.full_name,
            cloneUrl: repo.clone_url,
            defaultBranch: repo.default_branch,
            installationId: String(inst.id),
            private: repo.private
          });
        }
        if (pageRepos.length < 100) break;
        page++;
      }
    }
    return repos;
  }

  async removeGithubRepository(repoSourceId: string): Promise<void> {
    const state = await this.store.read();
    const index = state.githubRepoSources.findIndex((s) => s.id === repoSourceId);
    if (index === -1) throw new NotFoundError("GitHub repo source not found.");
    state.githubRepoSources.splice(index, 1);
    await this.store.write(state);
    this.logger.info("GitHub repo source removed", { repoSourceId });
  }

  async createPullRequestDraft(input: {
    workspaceId: string;
    title: string;
    description?: string;
    branchName?: string;
    targetBranch?: string;
  }): Promise<PullRequestDraft & { diff: string; warnings: string[]; lifecycleStatus: "local_draft" | "published"; includedPaths?: string[]; excludedPaths: string[]; headSha: string }> {
    return this.draftPullRequest({
      workspaceId: input.workspaceId,
      title: input.title,
      description: input.description ?? "",
      branchName: input.branchName,
      targetBranch: input.targetBranch
    });
  }

  async gitStatusForWorkspace(workspaceId: string): Promise<string> {
    const state = await this.store.read();
    const workspace = this.findWorkspace(state, workspaceId);
    await ensureRuntimeGitExcludes(workspace.repoPath);
    const result = await execa("git", ["status", "--short"], { cwd: workspace.repoPath, reject: false });
    return result.stdout;
  }

  async gitBranchForWorkspace(workspaceId: string): Promise<{ current: string | null; branches: string[]; detached: boolean }> {
    const state = await this.store.read();
    const workspace = this.findWorkspace(state, workspaceId);
    const current = (await execa("git", ["branch", "--show-current"], { cwd: workspace.repoPath, reject: false })).stdout.trim() || null;
    const branches = (await execa("git", ["branch", "--list"], { cwd: workspace.repoPath, reject: false })).stdout
      .split("\n")
      .map((b) => b.replace(/^\*?\s+/, "").trim())
      .filter(Boolean);
    const detached = current === null && branches.some((b) => b.startsWith("(HEAD detached"));
    return { current, branches, detached };
  }

  async gitCommitForWorkspace(workspaceId: string, message: string, paths?: string[], includeUntracked?: boolean, forceRuntimeArtifacts?: boolean): Promise<string> {
    const state = await this.store.read();
    const workspace = this.findWorkspace(state, workspaceId);
    await this.stageForCommit(workspace, { paths, includeUntracked, forceRuntimeArtifacts });
    const result = await execa("git", ["commit", "-m", message], { cwd: workspace.repoPath, env: gitIdentityEnv() });
    return result.stdout;
  }

  private async createGithubPullRequest(
    repoSource: GitHubRepoSource,
    token: string,
    input: { title: string; body: string; head: string; base: string; draft: boolean }
  ): Promise<{ url: string; number: number }> {
    const response = await githubJson(this.config.githubApiBaseUrl, `/repos/${repoSource.owner}/${repoSource.repo}/pulls`, {
      method: "POST",
      token,
      body: {
        title: input.title,
        body: input.body,
        head: input.head,
        base: input.base,
        draft: input.draft
      }
    });
    if (typeof response.html_url !== "string" || typeof response.number !== "number") {
      throw new PolicyDeniedError("GitHub did not return a valid pull request link.");
    }
    return { url: response.html_url, number: response.number };
  }

  async gitStatus(): Promise<string> {
    const workspace = await this.currentWorkspace();
    await ensureRuntimeGitExcludes(workspace.repoPath);
    const result = await execa("git", ["status", "--short"], { cwd: workspace.repoPath, reject: false });
    return result.stdout;
  }

  async gitBranch(): Promise<{ current: string | null; branches: string[]; detached: boolean }> {
    const workspace = await this.currentWorkspace();
    const result = await execa("git", ["branch", "--show-current"], { cwd: workspace.repoPath, reject: false });
    const branches = await execa("git", ["branch", "--list"], { cwd: workspace.repoPath, reject: false });
    return {
      current: result.stdout.trim() || null,
      branches: branches.stdout
        .split("\n")
        .map((line) => line.replace(/^[* ]+/, "").trim())
        .filter(Boolean),
      detached: !result.stdout.trim()
    };
  }

  async gitCheckout(input: { branch: string; create?: boolean }): Promise<string> {
    assertSafeGitRef(input.branch);
    const workspace = await this.currentWorkspace();
    const args = input.create ? ["checkout", "-b", input.branch] : ["checkout", input.branch];
    const result = await execa("git", args, { cwd: workspace.repoPath, reject: false });
    if (result.exitCode !== 0) throw new PolicyDeniedError(result.stderr || result.stdout || "Git checkout failed");
    return result.stdout || result.stderr;
  }

  async gitCommit(input: { message: string; paths?: string[]; includeUntracked?: boolean; forceRuntimeArtifacts?: boolean }): Promise<string> {
    const workspace = await this.currentWorkspace();
    if (!input.message.trim()) throw new PolicyDeniedError("Please enter a commit message.");
    const preflight = await this.stageForCommit(workspace, input);
    const result = await execa("git", ["commit", "-m", input.message], {
      cwd: workspace.repoPath,
      reject: false,
      env: gitIdentityEnv()
    });
    if (result.exitCode !== 0) throw new PolicyDeniedError(result.stderr || result.stdout || "Git commit failed");
    return [commitPreflightSummary(preflight), result.stdout || result.stderr].filter(Boolean).join("\n\n");
  }

  private async stageForCommit(workspace: Workspace, input: { paths?: string[]; includeUntracked?: boolean; forceRuntimeArtifacts?: boolean }): Promise<{ staged: string[]; skipped: string[] }> {
    await ensureRuntimeGitExcludes(workspace.repoPath);
    await execa("git", ["reset", "--quiet"], { cwd: workspace.repoPath, reject: false });
    const skipped = await runtimeArtifactPaths(workspace.repoPath);
    if (input.paths?.length) {
      const normalized = input.paths.map(normalizeWorkspaceRelativePath);
      if (!input.forceRuntimeArtifacts) {
        const blocked = normalized.filter(isRuntimeArtifactPath);
        if (blocked.length) throw new PolicyDeniedError(`Refusing to commit runtime artifacts by default: ${blocked.join(", ")}. Set forceRuntimeArtifacts to include them explicitly.`);
      }
      for (const filePath of normalized) {
        await resolveWorkspacePath(workspace.repoPath, filePath, { mustExist: true });
      }
      await execa("git", ["add", "--", ...normalized], { cwd: workspace.repoPath });
    } else if (input.includeUntracked) {
      await execa("git", ["add", "--", "."], { cwd: workspace.repoPath });
      if (!input.forceRuntimeArtifacts) await execa("git", ["reset", "--quiet", "--", ...RUNTIME_ARTIFACT_PATHS], { cwd: workspace.repoPath, reject: false });
    } else {
      await execa("git", ["add", "-u"], { cwd: workspace.repoPath });
    }
    const staged = await gitStatusNames(workspace.repoPath, false, "--cached");
    if (!staged.length) {
      const suffix = skipped.length ? ` Runtime artifacts were skipped: ${skipped.slice(0, 5).join(", ")}${skipped.length > 5 ? "..." : ""}` : "";
      throw new PolicyDeniedError(`No tracked changes staged for commit. Pass explicit paths or includeUntracked to commit new files.${suffix}`);
    }
    return { staged, skipped };
  }

  async gitStash(input: { message?: string; includeUntracked?: boolean; workspaceId?: string } = {}): Promise<{ ref: string; message: string; stdout: string }> {
    const state = await this.store.read();
    const workspace = this.findWorkspace(state, input.workspaceId ?? state.currentWorkspaceId);
    const message = input.message?.trim() || `vynodea stash ${new Date().toISOString()}`;
    const args = ["stash", "push", ...(input.includeUntracked ? ["-u"] : []), "-m", message];
    const result = await execa("git", args, { cwd: workspace.repoPath, reject: false });
    if (result.exitCode !== 0) throw new PolicyDeniedError(result.stderr || result.stdout || "git stash failed");
    const [stash] = await gitStashList(workspace.repoPath);
    if (!stash) throw new PolicyDeniedError(result.stdout || "No local changes were available to stash.");
    return { ...stash, stdout: result.stdout };
  }

  async gitStashList(input: { workspaceId?: string } = {}): Promise<Array<{ ref: string; message: string }>> {
    const state = await this.store.read();
    const workspace = this.findWorkspace(state, input.workspaceId ?? state.currentWorkspaceId);
    return gitStashList(workspace.repoPath);
  }

  async gitStashShow(input: { ref?: string; maxBytes?: number; workspaceId?: string } = {}): Promise<string> {
    const state = await this.store.read();
    const workspace = this.findWorkspace(state, input.workspaceId ?? state.currentWorkspaceId);
    const ref = input.ref ?? "stash@{0}";
    assertSafeGitStashRef(ref);
    const result = await execa("git", ["stash", "show", "--include-untracked", "--patch", "--stat", ref], { cwd: workspace.repoPath, reject: false, maxBuffer: input.maxBytes ?? 1_000_000 });
    if (result.exitCode !== 0) throw new PolicyDeniedError(result.stderr || result.stdout || "git stash show failed");
    return result.stdout;
  }

  async gitStashPop(input: { ref?: string; workspaceId?: string } = {}): Promise<string> {
    const state = await this.store.read();
    const workspace = this.findWorkspace(state, input.workspaceId ?? state.currentWorkspaceId);
    const ref = input.ref ?? "stash@{0}";
    assertSafeGitStashRef(ref);
    const result = await execa("git", ["stash", "pop", ref], { cwd: workspace.repoPath, reject: false });
    if (result.exitCode !== 0) throw new PolicyDeniedError(result.stderr || result.stdout || "git stash pop failed");
    return result.stdout || result.stderr;
  }

  async gitStashDrop(input: { ref?: string; workspaceId?: string } = {}): Promise<string> {
    const state = await this.store.read();
    const workspace = this.findWorkspace(state, input.workspaceId ?? state.currentWorkspaceId);
    const ref = input.ref ?? "stash@{0}";
    assertSafeGitStashRef(ref);
    const result = await execa("git", ["stash", "drop", ref], { cwd: workspace.repoPath, reject: false });
    if (result.exitCode !== 0) throw new PolicyDeniedError(result.stderr || result.stdout || "git stash drop failed");
    return result.stdout || result.stderr;
  }

  async gitLog(input: { maxCount?: number } = {}): Promise<Array<{ sha: string; subject: string; author: string; date: string }>> {
    const workspace = await this.currentWorkspace();
    const maxCount = Math.min(Math.max(input.maxCount ?? 10, 1), 100);
    const result = await execa("git", ["log", `--max-count=${maxCount}`, "--format=%H%x1f%s%x1f%an%x1f%cI"], { cwd: workspace.repoPath, reject: false });
    if (result.exitCode !== 0) throw new PolicyDeniedError(result.stderr || "git log failed");
    return result.stdout
      .split("\n")
      .filter(Boolean)
      .map((line) => {
        const [sha, subject, author, date] = line.split("\x1f");
        return { sha, subject, author, date };
      });
  }

  async gitShow(input: { ref: string; maxBytes?: number }): Promise<string> {
    const workspace = await this.currentWorkspace();
    assertSafeGitRef(input.ref);
    const result = await execa("git", ["show", "--stat", "--patch", input.ref], { cwd: workspace.repoPath, reject: false, maxBuffer: input.maxBytes ?? 1_000_000 });
    if (result.exitCode !== 0) throw new PolicyDeniedError(result.stderr || result.stdout || "git show failed");
    return result.stdout;
  }

  async gitRestore(input: { path: string; staged?: boolean; approvalId?: string }): Promise<string> {
    const workspace = await this.currentWorkspace();
    await resolveWorkspacePath(workspace.repoPath, input.path, { mustExist: true });
    await this.requireApprovalForRisk({
      approvalId: input.approvalId,
      action: "git.restore",
      risk: "high",
      workspaceId: workspace.id,
      request: { path: input.path, staged: input.staged ?? false }
    });
    const before = await this.gitDiff(workspace);
    const args = input.staged ? ["restore", "--staged", "--", input.path] : ["restore", "--", input.path];
    const result = await execa("git", args, { cwd: workspace.repoPath, reject: false });
    if (result.exitCode !== 0) throw new PolicyDeniedError(result.stderr || result.stdout || "git restore failed");
    const after = await this.gitDiff(workspace);
    return diffDelta(before, after);
  }

  private async discardWorkspaceChanges(workspace: Workspace): Promise<void> {
    await execa("git", ["reset", "--hard"], { cwd: workspace.repoPath, reject: false });
    await execa("git", ["clean", "-fd", "--exclude=.runtime/"], { cwd: workspace.repoPath, reject: false });
  }

  async gitDiff(workspace = undefined as Workspace | undefined, input: { path?: string; baseRef?: string } = {}): Promise<string> {
    const current = workspace ?? (await this.currentWorkspace());
    const pathspec = input.path ? normalizeWorkspaceRelativePath(input.path) : ".";
    const diffArgs = input.baseRef ? ["diff", input.baseRef, "--", pathspec] : ["diff", "--", pathspec];
    const result = await execa("git", diffArgs, { cwd: current.repoPath, reject: false, stripFinalNewline: false });
    const untracked = await execa("git", ["ls-files", "--others", "--exclude-standard", "--", pathspec], { cwd: current.repoPath, reject: false });
    if (!untracked.stdout.trim()) return result.stdout;
    const fileDiffs: string[] = [result.stdout].filter(Boolean);
    for (const file of untracked.stdout.split("\n").filter((file) => file && !isDefaultIgnoredPath(file)).slice(0, 50)) {
      const content = await fs.readFile(path.join(current.repoPath, file), "utf8").catch(() => "");
      fileDiffs.push(`diff --git a/${file} b/${file}\nnew file mode 100644\n--- /dev/null\n+++ b/${file}\n${content
        .split("\n")
        .map((line) => `+${line}`)
        .join("\n")}`);
    }
    return fileDiffs.join("\n");
  }

  private async gitHeadSha(workspace: Workspace): Promise<string> {
    const result = await execa("git", ["rev-parse", "HEAD"], { cwd: workspace.repoPath, reject: false });
    return result.exitCode === 0 ? result.stdout.trim() : "";
  }

  private async gitCurrentBranch(workspace: Workspace): Promise<string | undefined> {
    const result = await execa("git", ["branch", "--show-current"], { cwd: workspace.repoPath, reject: false });
    return result.stdout.trim() || undefined;
  }

  private async draftBaseShaForWorkspace(workspace: Workspace, workspaceSource: GitWorkspaceSource): Promise<string> {
    for (const candidate of [workspaceSource.sourceHeadSha, workspaceSource.baseSha]) {
      if (candidate && (await this.gitHasCommit(workspace, candidate))) return candidate;
    }
    throw new PolicyDeniedError("The workspace source base is missing from the local checkout. Refresh or recreate the GitHub-backed workspace before drafting a PR.");
  }

  private async gitHasCommit(workspace: Workspace, ref: string): Promise<boolean> {
    const result = await execa("git", ["rev-parse", "--verify", `${ref}^{commit}`], { cwd: workspace.repoPath, reject: false });
    return result.exitCode === 0;
  }

  private async diffForDraft(workspace: Workspace, paths?: string[], baseRef?: string): Promise<string> {
    if (!paths?.length) return this.gitDiff(workspace, { baseRef });
    const chunks: string[] = [];
    for (const filePath of paths) {
      chunks.push(await this.gitDiff(workspace, { path: filePath, baseRef }));
    }
    return chunks.filter(Boolean).join("\n");
  }

  private findWorkspace(state: RuntimeState, workspaceId?: string): Workspace {
    const workspace = state.workspaces.find((item) => item.id === workspaceId);
    if (!workspace) throw new NotFoundError("Workspace not found.");
    return workspace;
  }

  private findGithubSource(state: RuntimeState, repoSourceId?: string, fullName?: string): GitHubRepoSource {
    const normalizedFullName = fullName ? normalizeGithubFullName(fullName) : undefined;
    const source = state.githubRepoSources.find(
      (item) => item.id === repoSourceId || (normalizedFullName && item.fullName.toLowerCase() === normalizedFullName.toLowerCase())
    );
    if (!source) throw new NotFoundError("GitHub repo source not found.");
    return source;
  }

  private async cloneMirror(cloneUrl: string, mirrorPath: string, authToken?: string): Promise<void> {
    await withGitAskpass(path.dirname(path.dirname(mirrorPath)), authToken, async (env) => {
      await execa("git", ["clone", "--mirror", cloneUrl, mirrorPath], { env });
    });
  }

  private async listRemoteBranches(cloneUrl: string, authToken?: string): Promise<Array<{ name: string; commitSha: string }>> {
    return withGitAskpass(path.join(this.config.dataDir, "runtime"), authToken, async (env) => {
      const result = await execa("git", ["ls-remote", "--heads", cloneUrl], { env });
      return result.stdout
        .split("\n")
        .map((line) => line.trim())
        .filter(Boolean)
        .map((line) => {
          const [commitSha, ref] = line.split(/\s+/u);
          return { name: ref.replace(/^refs\/heads\//u, ""), commitSha };
        })
        .filter((branch) => branch.name && branch.commitSha)
        .sort((left, right) => left.name.localeCompare(right.name));
    });
  }

  private async refreshMirror(cloneUrl: string, mirrorPath: string, authToken?: string): Promise<void> {
    await withGitAskpass(path.dirname(path.dirname(mirrorPath)), authToken, async (env) => {
      const hasMirror = await fs.stat(path.join(mirrorPath, "HEAD")).then(() => true).catch(() => false);
      if (!hasMirror) {
        await execa("git", ["clone", "--mirror", cloneUrl, mirrorPath], { env });
        return;
      }
      await execa("git", ["remote", "set-url", "origin", cloneUrl], { cwd: mirrorPath, env, reject: false });
      await execa("git", ["fetch", "--prune", "origin", "+refs/heads/*:refs/heads/*", "+refs/tags/*:refs/tags/*"], { cwd: mirrorPath, env });
    });
  }

  private async cloneWorktreeFromMirror(input: { mirrorPath: string; repoPath: string; targetBranch: string }): Promise<void> {
    await execa("git", ["clone", "--single-branch", "--branch", input.targetBranch, input.mirrorPath, input.repoPath]);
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
    const templateRoot = path.join(this.config.templatesDir, templateName);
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

  private async assertApproved(input: { approvalId?: string; action: string; risk: Exclude<RiskLevel, "safe">; workspaceId?: string; request: Record<string, unknown>; reason?: string }): Promise<void> {
    if (!input.approvalId) {
      const approval = await this.requestApproval({
        action: input.action,
        reason: input.reason ?? `${input.risk}-risk action`,
        risk: input.risk,
        workspaceId: input.workspaceId,
        request: input.request
      });
      throw new PolicyDeniedError(`Approval required for ${input.risk}-risk action. approvalId=${approval.id}`);
    }
    const approval = await this.approvalStatus(input.approvalId);
    if (approval.status !== "approved") {
      throw new PolicyDeniedError(`Approval ${input.approvalId} is ${approval.status}.`);
    }
    if (approval.action !== input.action || approval.workspaceId !== input.workspaceId) {
      throw new PolicyDeniedError("Approval does not match this action or workspace.");
    }
  }

  private async upsertProcess(processRecord: ManagedProcess): Promise<void> {
    const state = await this.store.read();
    const index = state.processes.findIndex((item) => item.id === processRecord.id);
    if (index >= 0) state.processes[index] = processRecord;
    else state.processes.push(processRecord);
    await this.store.write(state);
  }

  private async markProcessExited(processId: string, exitCode: number | null): Promise<void> {
    const state = await this.store.read();
    const processRecord = state.processes.find((item) => item.id === processId);
    if (!processRecord) return;
    if (processRecord.status === "running") {
      processRecord.status = exitCode === 0 ? "exited" : "error";
    }
    processRecord.exitCode = exitCode;
    processRecord.endedAt = new Date().toISOString();
    await this.store.write(state);
  }

  private async reconcileProcessRecords(state: RuntimeState, workspaceId?: string): Promise<void> {
    const now = new Date().toISOString();
    let changed = false;
    for (const processRecord of state.processes) {
      if (workspaceId && processRecord.workspaceId !== workspaceId) continue;
      if (processRecord.status !== "running") continue;

      const child = this.runningProcesses.get(processRecord.id);
      if (child && child.exitCode === null && !child.killed) {
        if (processRecord.runtimeOwned !== true) {
          processRecord.runtimeOwned = true;
          changed = true;
        }
        continue;
      }
      if (child && child.exitCode !== null) {
        processRecord.status = child.exitCode === 0 ? "exited" : "error";
        processRecord.exitCode = child.exitCode;
        processRecord.endedAt = now;
        processRecord.runtimeOwned = false;
        processRecord.lifecycleNote = "Process finished before the runtime reconciled the process list.";
        changed = true;
        continue;
      }

      processRecord.status = "unknown";
      processRecord.endedAt = processRecord.endedAt ?? now;
      processRecord.runtimeOwned = false;
      processRecord.lifecycleNote = "Runtime no longer owns this process handle, usually because the runtime restarted. The process may still own its port; use cleanup or restart the service to reconcile it.";
      changed = true;
    }
    if (changed) await this.store.write(state);
  }

  private async runWorkspaceSetupForWorkspace(
    workspace: Workspace,
    input: { trigger: string; force?: boolean }
  ): Promise<ExecResult & { workspaceId: string; skipped?: boolean; logPath?: string }> {
    const packageScript = setupPackageInstallScript(workspace.setupPackagePresets ?? [], workspace.setupPackages ?? []);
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
        stdout: script ? "Workspace setup script is disabled." : "No workspace setup script or package presets configured.",
        stderr: "",
        timedOut: false,
        risk: "safe"
      };
    }

    await ensureRuntimeGitExcludes(workspace.repoPath);
    await ensurePackageManagerShims(workspace.repoPath);
    const running = await this.provider.getWorkspaceStatus(workspace);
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

    const setupEnv = await this.workspaceSetupEnv(workspace, { VYNODEA_SETUP_TRIGGER: input.trigger });
    const setupSecretValues = await this.workspaceSetupSecretValues(workspace);
    let result: ExecResult;
    try {
      result = await this.provider.setupExec(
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
    ].filter(Boolean).join("\n");
    await fs.writeFile(logPath, output, "utf8");
    await this.updateWorkspaceSetupResult(workspace.id, {
      setupLastStatus: result.exitCode === 0 && !result.timedOut ? "success" : "failed",
      setupLastRunAt: startedAt,
      setupLastExitCode: result.exitCode,
      setupLastLogPath: logPath,
      ...(workspace.setupCacheEnabled !== false
        ? {
            setupCacheImage: workspaceSetupCacheImage(workspace),
            setupCacheCreatedAt: result.exitCode === 0 && !result.timedOut ? new Date().toISOString() : workspace.setupCacheCreatedAt,
            setupCacheStatus: result.exitCode === 0 && !result.timedOut ? "ready" : "failed",
            setupCacheStaleReason: undefined,
            setupCacheFingerprint: result.exitCode === 0 && !result.timedOut ? setupCacheFingerprint(workspace) : workspace.setupCacheFingerprint,
            runtimeProfileAppliedFingerprint: result.exitCode === 0 && !result.timedOut ? runtimeProfileFingerprint(workspace) : workspace.runtimeProfileAppliedFingerprint
          }
        : { setupCacheStatus: "empty", setupCacheStaleReason: undefined })
    });
    this.logger.info("Workspace setup script finished", { workspaceId: workspace.id, trigger: input.trigger, exitCode: result.exitCode, timedOut: result.timedOut });
    return { ...safeResult, workspaceId: workspace.id, logPath };
  }

  private async runWorkspaceMaintenanceForWorkspace(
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
        stdout: script ? "Workspace maintenance script is disabled." : "No workspace maintenance script configured.",
        stderr: "",
        timedOut: false,
        risk: "safe"
      };
    }

    await ensureRuntimeGitExcludes(workspace.repoPath);
    await ensurePackageManagerShims(workspace.repoPath);
    const running = await this.provider.getWorkspaceStatus(workspace);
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

    const maintenanceEnv = await this.workspaceSetupEnv(workspace, { VYNODEA_MAINTENANCE_TRIGGER: input.trigger });
    const setupSecretValues = await this.workspaceSetupSecretValues(workspace);
    let result: ExecResult;
    try {
      result = await this.provider.exec({
        workspaceId: workspace.id,
        cmd: script,
        timeoutMs: WORKSPACE_SETUP_TIMEOUT_MS,
        maxOutputBytes: WORKSPACE_SETUP_MAX_OUTPUT_BYTES,
        env: commandEnv(maintenanceEnv)
      }, workspace);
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
    ].filter(Boolean).join("\n");
    await fs.writeFile(logPath, output, "utf8");
    await this.updateWorkspaceMaintenanceResult(workspace.id, {
      maintenanceLastStatus: result.exitCode === 0 && !result.timedOut ? "success" : "failed",
      maintenanceLastRunAt: startedAt,
      maintenanceLastExitCode: result.exitCode,
      maintenanceLastLogPath: logPath
    });
    this.logger.info("Workspace maintenance script finished", { workspaceId: workspace.id, trigger: input.trigger, exitCode: result.exitCode, timedOut: result.timedOut });
    if ((result.exitCode !== 0 || result.timedOut) && workspace.maintenanceFailurePolicy === "fail") {
      throw new PolicyDeniedError(`Workspace maintenance failed. See ${logPath}`);
    }
    return { ...safeResult, workspaceId: workspace.id, logPath };
  }

  private async updateWorkspaceSetupResult(workspaceId: string, fields: Pick<Workspace, "setupLastStatus"> & Partial<Pick<Workspace, "setupLastRunAt" | "setupLastExitCode" | "setupLastLogPath" | "setupCacheImage" | "setupCacheCreatedAt" | "setupCacheStatus" | "setupCacheStaleReason" | "setupCacheFingerprint" | "runtimeProfileAppliedFingerprint">>): Promise<void> {
    const state = await this.store.read();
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
    if ("runtimeProfileAppliedFingerprint" in fields) workspace.runtimeProfileAppliedFingerprint = fields.runtimeProfileAppliedFingerprint;
    await this.store.write(state);
  }

  private async updateWorkspaceMaintenanceResult(workspaceId: string, fields: Pick<Workspace, "maintenanceLastStatus"> & Partial<Pick<Workspace, "maintenanceLastRunAt" | "maintenanceLastExitCode" | "maintenanceLastLogPath">>): Promise<void> {
    const state = await this.store.read();
    const workspace = state.workspaces.find((item) => item.id === workspaceId);
    if (!workspace) return;
    workspace.maintenanceLastStatus = fields.maintenanceLastStatus;
    if ("maintenanceLastRunAt" in fields) workspace.maintenanceLastRunAt = fields.maintenanceLastRunAt;
    if ("maintenanceLastExitCode" in fields) workspace.maintenanceLastExitCode = fields.maintenanceLastExitCode;
    if ("maintenanceLastLogPath" in fields) workspace.maintenanceLastLogPath = fields.maintenanceLastLogPath;
    await this.store.write(state);
  }

  private async assertWorkspaceQuota(workspace: Workspace): Promise<void> {
    const storage = await measureWorkspaceStorage(workspace, this.config.workspaceQuotaBytes);
    if (storage.repoBytes > storage.quotaBytes) {
      throw new PolicyDeniedError(`Workspace quota exceeded (${formatBytes(storage.repoBytes)} > ${formatBytes(storage.quotaBytes)}).`);
    }
  }

  private async syncPreviewMappings(state: RuntimeState, workspace: Workspace, options: { closeUnmapped?: boolean } = {}): Promise<void> {
    const services = await this.provider.listServices(workspace).catch(() => [] as Service[]);
    const devService = services.find((service) => service.name === "dev");
    let changed = false;

    for (const preview of state.previews) {
      if (preview.workspaceId !== workspace.id || preview.status !== "open") continue;
      const mapping = devService?.ports.find((port) => port.containerPort === preview.port && port.host && port.hostPort);
      if (!mapping) {
        if (options.closeUnmapped) {
          preview.status = "closed";
          preview.closedAt = new Date().toISOString();
          changed = true;
        }
        continue;
      }
      const host = mapping.host!;
      const hostPort = mapping.hostPort!;
      const nextUrl = `http://${host}:${hostPort}`;
      if (preview.host !== host || preview.hostPort !== hostPort || preview.url !== nextUrl) {
        preview.host = host;
        preview.hostPort = hostPort;
        preview.url = nextUrl;
        changed = true;
      }
    }

    if (changed) {
      await this.store.write(state);
    }
  }

  private async resolvePreviewUrl(port?: number, timeoutMs?: number): Promise<string> {
    const preview = await this.verifyPreview({ port, timeoutMs });
    if (typeof preview.url !== "string" || !preview.url) {
      throw new PolicyDeniedError("No preview URL is available. Open a preview port or detect the dev server first.");
    }
    return preview.url;
  }

  private async previewUrlById(previewId: string): Promise<string> {
    const state = await this.store.read();
    const workspace = this.findWorkspace(state, state.currentWorkspaceId);
    const preview = state.previews.find((item) => item.workspaceId === workspace.id && item.id === previewId && item.status === "open");
    if (!preview) throw new NotFoundError(`Open preview not found: ${previewId}`);
    return preview.url;
  }
}

function id(prefix: string): string {
  return `${prefix}_${crypto.randomUUID().replaceAll("-", "").slice(0, 16)}`;
}

function withPreviewHints(preview: Preview, state?: RuntimeState): Preview {
  const dashboardAuth = state ? dashboardAuthForPreview(preview, state) : undefined;
  if (dashboardAuth) {
    return {
      ...preview,
      ...dashboardAuth
    };
  }
  return {
    ...preview,
    authRequired: preview.authRequired ?? false,
    authHint: preview.authHint ?? "Local preview URL is ready. Browser tools can open this URL directly.",
    tokenParamSupported: preview.tokenParamSupported ?? false
  };
}

function dashboardAuthForPreview(preview: Preview, state: RuntimeState): Pick<Preview, "authRequired" | "authHint" | "tokenParamSupported" | "loginSelector"> | undefined {
  const matchingProcess = state.processes.find(
    (processRecord) =>
      processRecord.workspaceId === preview.workspaceId &&
      (processRecord.status === "running" || processRecord.status === "unknown") &&
      isDashboardCommandWithToken(processRecord.cmd) &&
      detectPortFromText(processRecord.cmd) === preview.port
  );
  if (!matchingProcess) return undefined;
  return {
    authRequired: true,
    authHint: "Dashboard token required. Sign in with the configured dashboard token.",
    tokenParamSupported: false,
    loginSelector: "input[name=\"token\"]"
  };
}

function withProcessHints(processRecord: ManagedProcess, runtimeOwned?: boolean): ManagedProcess {
  return {
    ...processHints(processRecord.cmd),
    ...processRecord,
    ...(runtimeOwned === undefined ? {} : { runtimeOwned })
  };
}

function processHints(cmd: string): Pick<ManagedProcess, "portHint" | "urlHint" | "startNote"> {
  const portHint = detectPortFromText(cmd) ?? undefined;
  const urlHint = portHint ? `http://127.0.0.1:${portHint}` : undefined;
  const startNote = isDashboardCommand(cmd) && portHint
    ? "Dashboard command detected. If another dashboard already owns this port, this process may exit while the older process keeps serving it."
    : undefined;
  return { portHint, urlHint, startNote };
}

function attachWorkspaceSources(state: RuntimeState): Workspace[] {
  return state.workspaces.map((workspace) => attachWorkspaceSource(workspace, state));
}

function attachWorkspaceSource(workspace: Workspace, state: RuntimeState): Workspace {
  const current = withWorkspaceRuntimeState(workspace);
  const workspaceSource = state.gitWorkspaceSources.find((source) => source.workspaceId === workspace.id);
  if (!workspaceSource) return current;
  const repoSource = state.githubRepoSources.find((source) => source.id === workspaceSource.repoSourceId);
  if (!repoSource) return current;
  return {
    ...current,
    source: {
      kind: "github",
      repoSourceId: repoSource.id,
      fullName: repoSource.fullName,
      targetBranch: workspaceSource.targetBranch,
      workBranch: workspaceSource.workBranch,
      baseSha: workspaceSource.baseSha,
      sourceHeadSha: workspaceSource.sourceHeadSha
    }
  };
}

function withWorkspaceRuntimeState(workspace: Workspace): Workspace {
  const runtimeFingerprint = runtimeProfileFingerprint(workspace);
  const runtimeProfileConfigured = Boolean(workspace.runtimeImage || Object.keys(workspace.runtimeEnv ?? {}).length);
  const runtimeProfileApplied = workspace.runtimeProfileAppliedFingerprint === runtimeFingerprint || (!workspace.runtimeProfileAppliedFingerprint && !runtimeProfileConfigured);
  const cacheStatus = workspace.setupCacheStatus === "ready" && workspace.setupCacheFingerprint !== setupCacheFingerprint(workspace) ? "stale" : workspace.setupCacheStatus;
  return {
    ...workspace,
    setupCacheStatus: cacheStatus,
    setupCacheStaleReason: cacheStatus === "stale" ? workspace.setupCacheStaleReason ?? "Setup inputs changed since the cache image was created." : undefined,
    runtimeProfileStatus: runtimeProfileApplied ? "applied" : "recreate_required"
  };
}

function slugify(value: string): string {
  return value
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 80);
}

function normalizeGithubFullName(input: string): string {
  const value = input.trim().replace(/^https:\/\/github\.com\//, "").replace(/\.git$/, "").replace(/^\/+|\/+$/g, "");
  const match = value.match(/^([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+)$/);
  if (!match) throw new PolicyDeniedError("GitHub repo fullName must look like owner/repo.");
  return `${match[1]}/${match[2]}`;
}

function normalizeGitCloneUrl(input: string): string {
  const value = input.trim();
  if (!value) throw new PolicyDeniedError("Git clone URL cannot be empty.");
  if (/^https:\/\/github\.com\/[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+(?:\.git)?$/.test(value)) {
    return value.endsWith(".git") ? value : `${value}.git`;
  }
  if (/^(file:\/\/|\/|\.\.?\/)/.test(value)) return value;
  throw new PolicyDeniedError("Git clone URL must be a github.com HTTPS URL or a local/file URL managed by the runtime.");
}

function normalizePrBranchName(input: string, workspaceId: string): string {
  const raw = input.trim().replace(/^refs\/heads\//, "");
  const withoutPrefix = raw.startsWith("vynodea/") ? raw.slice("vynodea/".length) : raw;
  const slug = withoutPrefix
    .toLowerCase()
    .replace(/[^a-z0-9._/-]+/g, "-")
    .replace(/\/+/g, "/")
    .replace(/(^[./-]+|[./-]+$)/g, "")
    .replace(/\.\./g, ".")
    .slice(0, 120);
  const suffix = slug || `pr-${workspaceId.replace(/^ws_/, "")}`;
  const branch = `vynodea/${suffix}`;
  assertSafeGitRef(branch);
  return branch;
}

function normalizeTargetBranch(input: string): string {
  const branch = input.trim().replace(/^refs\/heads\//, "");
  assertSafeGitRef(branch);
  return branch;
}

function normalizePrivateKey(input: string): string | undefined {
  if (!input) return undefined;
  let value = input.trim();
  if (!value) return undefined;
  if ((value.startsWith("\"") && value.endsWith("\"")) || (value.startsWith("'") && value.endsWith("'"))) {
    value = value.slice(1, -1).trim();
  }
  return value
    .replace(/\\r\\n/g, "\n")
    .replace(/\\n/g, "\n")
    .replace(/\r\n/g, "\n")
    .replace(/\r/g, "\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

function workspaceWorkBranch(workspace: Workspace, targetBranch: string): string {
  const branch = `vynodea/work/${slugify(targetBranch) || "branch"}-${workspace.id.replace(/^ws_/, "")}`;
  assertSafeGitRef(branch);
  return branch;
}

function base64UrlJson(input: Record<string, unknown>): string {
  return Buffer.from(JSON.stringify(input)).toString("base64url");
}

async function githubJson(
  apiBaseUrl: string,
  pathName: string,
  input: { method: "POST" | "GET"; token: string; body?: Record<string, unknown> }
): Promise<Record<string, any>> {
  const response = await fetch(`${apiBaseUrl}${pathName}`, {
    method: input.method,
    headers: {
      accept: "application/vnd.github+json",
      authorization: `Bearer ${input.token}`,
      "content-type": "application/json",
      "x-github-api-version": "2026-03-10",
      "user-agent": "vynodea"
    },
    body: input.body ? JSON.stringify(input.body) : undefined
  });
  const text = await response.text();
  const body = text ? (JSON.parse(text) as Record<string, any>) : {};
  if (!response.ok) {
    const message = typeof body.message === "string" ? body.message : text || `HTTP ${response.status}`;
    throw new PolicyDeniedError(`GitHub API request failed: ${message}`);
  }
  return body;
}

async function withGitAskpass<T>(runtimeDir: string, authToken: string | undefined, fn: (env: NodeJS.ProcessEnv) => Promise<T>): Promise<T> {
  if (!authToken) {
    return fn({ ...process.env, GIT_TERMINAL_PROMPT: "0" });
  }
  await fs.mkdir(runtimeDir, { recursive: true });
  const askpassPath = path.join(runtimeDir, `git-askpass-${crypto.randomUUID().replaceAll("-", "")}.sh`);
  await fs.writeFile(
    askpassPath,
    `#!/bin/sh
case "$1" in
  *Username*) printf "%s\\n" "x-access-token" ;;
  *Password*) printf "%s\\n" "$VYNODEA_GIT_TOKEN" ;;
  *) printf "\\n" ;;
esac
`,
    { mode: 0o700 }
  );
  try {
    return await fn({
      ...process.env,
      GIT_TERMINAL_PROMPT: "0",
      GIT_ASKPASS: askpassPath,
      VYNODEA_GIT_TOKEN: authToken
    });
  } finally {
    await fs.rm(askpassPath, { force: true });
  }
}

function gitIdentityEnv(): NodeJS.ProcessEnv {
  return {
    ...process.env,
    GIT_AUTHOR_NAME: process.env.GIT_AUTHOR_NAME ?? "Vynodea",
    GIT_AUTHOR_EMAIL: process.env.GIT_AUTHOR_EMAIL ?? "vynodea.local@example.invalid",
    GIT_COMMITTER_NAME: process.env.GIT_COMMITTER_NAME ?? "Vynodea",
    GIT_COMMITTER_EMAIL: process.env.GIT_COMMITTER_EMAIL ?? "vynodea.local@example.invalid"
  };
}

async function removeGitRemotesAndTrackingRefs(repoPath: string): Promise<void> {
  const remotes = await execa("git", ["remote"], { cwd: repoPath, reject: false });
  for (const remote of remotes.stdout.split("\n").map((line) => line.trim()).filter(Boolean)) {
    await execa("git", ["remote", "remove", remote], { cwd: repoPath, reject: false });
  }
  const refs = await execa("git", ["for-each-ref", "--format=%(refname)", "refs/remotes"], { cwd: repoPath, reject: false });
  for (const ref of refs.stdout.split("\n").map((line) => line.trim()).filter(Boolean)) {
    await execa("git", ["update-ref", "-d", ref], { cwd: repoPath, reject: false });
  }
}

async function gitRevParseMirror(mirrorPath: string, branch: string): Promise<string> {
  const result = await execa("git", ["--git-dir", mirrorPath, "rev-parse", `refs/heads/${branch}`], { reject: false });
  if (result.exitCode !== 0) throw new PolicyDeniedError(result.stderr || result.stdout || `Branch not found in source mirror: ${branch}`);
  return result.stdout.trim();
}

async function assertGitClean(repoPath: string): Promise<void> {
  if (!(await isGitClean(repoPath))) {
    throw new PolicyDeniedError("Cannot refresh a GitHub-backed workspace with uncommitted changes. Commit, draft, or discard the workspace diff first.");
  }
}

async function isGitClean(repoPath: string): Promise<boolean> {
  const status = await execa("git", ["status", "--porcelain"], { cwd: repoPath, reject: false });
  return !status.stdout
    .split("\n")
    .filter((line) => line.trim())
    .some((line) => !(line.startsWith("?? ") && isRuntimeArtifactPath(line.slice(3).trim().replace(/^"|"$/g, ""))));
}

const RUNTIME_ARTIFACT_PATHS = [".runtime", ".vynodea", ".npm-cache", ".pnpm-home", ".yarn-cache", ".pip-cache", ".uv-cache", ".cargo-home", ".go-cache"];

function isRuntimeArtifactPath(filePath: string): boolean {
  const normalized = filePath.replace(/\\/g, "/").replace(/^\.\/+/, "");
  return RUNTIME_ARTIFACT_PATHS.some((artifact) => normalized === artifact || normalized.startsWith(`${artifact}/`));
}

async function ensureRuntimeGitExcludes(repoPath: string): Promise<void> {
  const gitDir = path.join(repoPath, ".git");
  const gitDirExists = await fs.stat(gitDir).then((stat) => stat.isDirectory()).catch(() => false);
  if (!gitDirExists) return;

  const excludePath = path.join(gitDir, "info", "exclude");
  await fs.mkdir(path.dirname(excludePath), { recursive: true });
  const current = await fs.readFile(excludePath, "utf8").catch((error: NodeJS.ErrnoException) => {
    if (error.code === "ENOENT") return "";
    throw error;
  });
  const missing = RUNTIME_ARTIFACT_PATHS.map((artifact) => `${artifact}/`).filter((artifact) => !current.split(/\r?\n/).includes(artifact));
  if (!missing.length) return;

  const prefix = current && !current.endsWith("\n") ? "\n" : "";
  const header = current.includes("# Vynodea local runtime artifacts") ? "" : "# Vynodea local runtime artifacts\n";
  await fs.appendFile(excludePath, `${prefix}${header}${missing.join("\n")}\n`);
}

async function ensurePackageManagerShims(repoPath: string): Promise<void> {
  const binDir = path.join(repoPath, ".runtime", "bin");
  await fs.mkdir(binDir, { recursive: true });
  await writePnpmShim(path.join(binDir, "pnpm"));
  await writeExecutableShim(path.join(binDir, "yarn"), "corepack yarn");
}

async function writePnpmShim(filePath: string): Promise<void> {
  await fs.writeFile(
    filePath,
    [
      "#!/bin/sh",
      "repo=\"${VYNODEA_WORKSPACE_REPO:-/workspace/repo}\"",
      "for candidate in \"$repo\"/.corepack/v1/pnpm/*/dist/pnpm.cjs; do",
      "  if [ -f \"$candidate\" ]; then",
      "    exec node \"$candidate\" \"$@\"",
      "  fi",
      "done",
      "exec corepack pnpm \"$@\"",
      ""
    ].join("\n")
  );
  await fs.chmod(filePath, 0o755);
}

async function writeExecutableShim(filePath: string, command: string): Promise<void> {
  await fs.writeFile(filePath, `#!/bin/sh\nexec ${command} "$@"\n`);
  await fs.chmod(filePath, 0o755);
}

async function runtimeArtifactPaths(repoPath: string): Promise<string[]> {
  const paths: string[] = [];
  for (const artifact of RUNTIME_ARTIFACT_PATHS) {
    const exists = await fs.stat(path.join(repoPath, artifact)).then(() => true).catch(() => false);
    if (exists) paths.push(artifact);
  }
  return paths;
}

async function runtimeArtifactStatusPaths(repoPath: string): Promise<string[]> {
  return (await gitStatusNames(repoPath, true)).filter(isRuntimeArtifactPath);
}

async function runtimeArtifactsAreIgnored(repoPath: string): Promise<boolean> {
  const result = await execa("git", ["check-ignore", "-q", "--", ".runtime"], { cwd: repoPath, reject: false });
  return result.exitCode === 0;
}

function generatedArtifactGroupsForPaths(paths: string[]): Array<{ source: string; artifacts: string[] }> {
  const set = new Set(paths);
  const groups: Array<{ source: string; artifacts: string[] }> = [];
  for (const filePath of paths) {
    if (!filePath.startsWith("apps/web/src/") || !filePath.endsWith(".ts")) continue;
    const basename = path.posix.basename(filePath, ".ts");
    const artifacts = [`apps/web/${basename}.js`, `apps/web/${basename}.js.map`].filter((artifact) => set.has(artifact));
    if (artifacts.length) groups.push({ source: filePath, artifacts });
  }
  return groups;
}

function diffPathNames(diff: string): string[] {
  const paths = new Set<string>();
  for (const line of diff.split("\n")) {
    const match = line.match(/^diff --git a\/(.+) b\/(.+)$/);
    if (match) paths.add(match[2]);
  }
  return [...paths];
}

function splitPreserveNewlines(value: string): string[] {
  if (!value) return [];
  const matches = value.match(/[^\n]*\n|[^\n]+$/g);
  return matches ?? [];
}

function ensureLineEditNewline(value: string, current: string): string {
  if (!value || value.endsWith("\n") || !current.endsWith("\n")) return value;
  return `${value}\n`;
}

function normalizeRegexFlags(flags: string): string {
  const allowed = new Set(["g", "i", "m", "s", "u"]);
  const unique = [...new Set(flags.split(""))].filter((flag) => allowed.has(flag)).join("");
  if (unique !== flags) throw new PolicyDeniedError("Regex flags may only include g, i, m, s, and u.");
  return unique;
}

function literalMatchRange(value: string, pattern: string): { start: number; end: number } | undefined {
  const start = value.indexOf(pattern);
  return start < 0 ? undefined : { start, end: start + pattern.length };
}

function regexMatchRange(value: string, pattern: string): { start: number; end: number } | undefined {
  const match = new RegExp(pattern, "m").exec(value);
  return match?.index === undefined ? undefined : { start: match.index, end: match.index + match[0].length };
}

async function gitStatusNames(repoPath: string, untracked: boolean, mode?: "--cached"): Promise<string[]> {
  if (mode === "--cached") {
    const result = await execa("git", ["diff", "--cached", "--name-only"], { cwd: repoPath, reject: false });
    return result.stdout.split("\n").map((line) => line.trim()).filter(Boolean);
  }
  const args = ["status", "--porcelain", untracked ? "--untracked-files=all" : "--untracked-files=no"];
  const status = await execa("git", args, { cwd: repoPath, reject: false });
  return status.stdout
    .split("\n")
    .filter((line) => line.trim())
    .map((line) => line.slice(3).trim().replace(/^"|"$/g, ""))
    .filter(Boolean);
}

async function gitAheadBehind(repoPath: string, baseRef: string, headRef: string): Promise<{ aheadBy: number; behindBy: number }> {
  const result = await execa("git", ["rev-list", "--left-right", "--count", `${baseRef}...${headRef}`], { cwd: repoPath, reject: false });
  if (result.exitCode !== 0) return { aheadBy: 0, behindBy: 0 };
  const [behindRaw, aheadRaw] = result.stdout.trim().split(/\s+/);
  return { aheadBy: Number(aheadRaw || 0), behindBy: Number(behindRaw || 0) };
}

async function gitStashList(repoPath: string): Promise<Array<{ ref: string; message: string }>> {
  const result = await execa("git", ["stash", "list", "--format=%gd%x1f%s"], { cwd: repoPath, reject: false });
  if (result.exitCode !== 0 || !result.stdout.trim()) return [];
  return result.stdout.split("\n").filter(Boolean).map((line) => {
    const [ref, message] = line.split("\x1f");
    return { ref, message };
  });
}

function recommendedSourceAction(input: { workspaceSource: boolean; uncommittedTrackedFiles: string[]; untrackedFiles: string[]; stashes: Array<{ ref: string; message: string }>; aheadBy: number; behindBy: number }): string {
  if (!input.workspaceSource) return "Link this workspace to a GitHub repository source before refreshing.";
  if (input.uncommittedTrackedFiles.length || input.untrackedFiles.length) return "Review local changes, then commit, stash, draft, discard, or refresh with an explicit localChanges mode.";
  if (input.behindBy > 0 && input.aheadBy > 0) return "Local and source both moved; inspect diff/log before refreshing.";
  if (input.behindBy > 0) return "Refresh workspace from the source branch.";
  if (input.aheadBy > 0) return "Create or update a PR draft for local commits.";
  if (input.stashes.length) return "Workspace is clean; review stashes if any are still needed.";
  return "Workspace is clean and aligned.";
}

function commitPreflightSummary(input: { staged: string[]; skipped: string[] }): string {
  const skipped = input.skipped.length ? `\nSkipped runtime artifacts:\n${input.skipped.map((file) => `- ${file}`).join("\n")}` : "";
  return `About to commit ${input.staged.length} staged path${input.staged.length === 1 ? "" : "s"}:\n${input.staged.map((file) => `- ${file}`).join("\n")}${skipped}`;
}

const DEFAULT_IGNORED_NAMES = new Set([".git", "node_modules", ".npm-cache", ".runtime", "dist", "coverage", ".next", ".cache"]);

async function walk(root: string, base: string, entries: string[], maxEntries: number, includeIgnored: boolean): Promise<void> {
  if (entries.length >= maxEntries) return;
  const dirents = await fs.readdir(root, { withFileTypes: true });
  for (const dirent of dirents) {
    if (entries.length >= maxEntries) return;
    if (!includeIgnored && DEFAULT_IGNORED_NAMES.has(dirent.name)) continue;
    const fullPath = path.join(root, dirent.name);
    const relative = path.relative(base, fullPath);
    entries.push(dirent.isDirectory() ? `${relative}/` : relative);
    if (dirent.isDirectory()) {
      await walk(fullPath, base, entries, maxEntries, includeIgnored);
    }
  }
}

function diffDelta(before: string, after: string): string {
  if (!before) return after;
  if (after.startsWith(before)) return after.slice(before.length).trimStart();
  return after;
}

function extractUnifiedDiffPaths(patch: string): string[] {
  const paths = new Set<string>();
  for (const line of patch.split(/\r?\n/)) {
    if (line.startsWith("diff --git ")) {
      for (const rawPath of splitPatchHeaderArgs(line.slice("diff --git ".length)).slice(0, 2)) {
        const normalized = normalizePatchPath(rawPath);
        if (normalized) paths.add(normalized);
      }
      continue;
    }
    if (line.startsWith("--- ") || line.startsWith("+++ ")) {
      const normalized = normalizePatchPath(line.slice(4));
      if (normalized) paths.add(normalized);
    }
  }
  if (paths.size > 200) throw new PolicyDeniedError("Patch touches too many files.");
  return [...paths];
}

function normalizePatchPath(inputPath: string): string | undefined {
  let value = stripPatchTimestamp(inputPath.trim());
  if (!value || value === "/dev/null") return undefined;
  if (value.startsWith("a/") || value.startsWith("b/")) value = value.slice(2);
  return normalizeWorkspaceRelativePath(value);
}

function stripPatchTimestamp(inputPath: string): string {
  if (!inputPath.startsWith('"')) return inputPath.split("\t")[0] ?? inputPath;
  const [first] = splitPatchHeaderArgs(inputPath);
  return first ?? inputPath;
}

function splitPatchHeaderArgs(input: string): string[] {
  const args: string[] = [];
  let i = 0;
  while (i < input.length) {
    while (/\s/.test(input[i] ?? "")) i += 1;
    if (i >= input.length) break;
    if (input[i] === '"') {
      let value = "";
      i += 1;
      while (i < input.length) {
        const char = input[i++];
        if (char === '"') break;
        if (char === "\\" && i < input.length) {
          const escaped = input[i++];
          value += escaped === "n" ? "\n" : escaped === "t" ? "\t" : escaped;
        } else {
          value += char;
        }
      }
      args.push(value);
      continue;
    }
    const start = i;
    while (i < input.length && !/\s/.test(input[i] ?? "")) i += 1;
    args.push(input.slice(start, i));
  }
  return args;
}

type PatchBackup =
  | { resolved: string; kind: "missing" }
  | { resolved: string; kind: "file"; data: Buffer }
  | { resolved: string; kind: "symlink"; target: string }
  | { resolved: string; kind: "directory" };

async function backupPatchPaths(repoPath: string, paths: string[]): Promise<PatchBackup[]> {
  const backups: PatchBackup[] = [];
  for (const filePath of paths) {
    const resolved = await resolveWorkspacePath(repoPath, filePath);
    const stat = await fs.lstat(resolved).catch((error: NodeJS.ErrnoException) => {
      if (error.code === "ENOENT") return undefined;
      throw error;
    });
    if (!stat) {
      backups.push({ resolved, kind: "missing" });
    } else if (stat.isSymbolicLink()) {
      backups.push({ resolved, kind: "symlink", target: await fs.readlink(resolved) });
    } else if (stat.isDirectory()) {
      backups.push({ resolved, kind: "directory" });
    } else {
      backups.push({ resolved, kind: "file", data: await fs.readFile(resolved) });
    }
  }
  return backups;
}

async function restorePatchBackups(backups: PatchBackup[]): Promise<void> {
  for (const backup of backups.reverse()) {
    if (backup.kind === "missing") {
      await fs.rm(backup.resolved, { recursive: true, force: true }).catch(() => undefined);
      continue;
    }
    await fs.rm(backup.resolved, { recursive: true, force: true }).catch(() => undefined);
    await fs.mkdir(path.dirname(backup.resolved), { recursive: true });
    if (backup.kind === "file") await fs.writeFile(backup.resolved, backup.data);
    if (backup.kind === "symlink") await fs.symlink(backup.target, backup.resolved);
    if (backup.kind === "directory") await fs.mkdir(backup.resolved, { recursive: true });
  }
}

function defaultIgnoreArgs(includeIgnored: boolean): string[] {
  if (includeIgnored) return [];
  return Array.from(DEFAULT_IGNORED_NAMES).flatMap((name) => ["--glob", `!${name}/**`]);
}

function isDefaultIgnoredPath(filePath: string): boolean {
  const normalized = filePath.replace(/\\/g, "/");
  return normalized.split("/").some((segment) => DEFAULT_IGNORED_NAMES.has(segment));
}

async function readTextFileLineRange(resolved: string, fileSize: number, startLine?: number, endLine?: number): Promise<string> {
  const sampleHandle = await fs.open(resolved, "r");
  try {
    const sampleSize = Math.min(fileSize, 8192);
    const sample = Buffer.alloc(sampleSize);
    await sampleHandle.read(sample, 0, sampleSize, 0);
    if (sample.includes(0)) throw new PolicyDeniedError("Binary files cannot be read as text.");
  } finally {
    await sampleHandle.close();
  }

  const start = Math.max(1, startLine ?? 1);
  const end = endLine === undefined ? Number.POSITIVE_INFINITY : Math.max(start, endLine);
  const stream = createReadStream(resolved, { encoding: "utf8" });
  const reader = readline.createInterface({ input: stream, crlfDelay: Infinity });
  const selected: string[] = [];
  let lineNumber = 0;
  try {
    for await (const line of reader) {
      lineNumber += 1;
      if (lineNumber < start) continue;
      if (lineNumber > end) break;
      selected.push(line);
    }
  } finally {
    reader.close();
    stream.destroy();
  }
  return selected.length ? `${selected.join("\n")}\n` : "";
}

function parseRipgrepMatches(stdout: string, repoPath: string): Array<{ path: string; line: number; text: string }> {
  const matches: Array<{ path: string; line: number; text: string }> = [];
  for (const line of stdout.split("\n")) {
    if (!line.trim()) continue;
    try {
      const parsed = JSON.parse(line) as Record<string, any>;
      if (parsed.type !== "match") continue;
      matches.push({
        path: normalizeMatchPath(parsed.data.path.text, repoPath),
        line: parsed.data.line_number,
        text: parsed.data.lines.text.replace(/\r?\n$/, "")
      });
    } catch {
      continue;
    }
  }
  return matches;
}

function parseGrepMatches(output: string, repoPath: string): Array<{ path: string; line: number; text: string }> {
  return output
    .split("\n")
    .filter(Boolean)
    .map((line) => {
      const match = line.match(/^(.*?):(\d+):(.*)$/);
      if (!match) return null;
      return {
        path: normalizeMatchPath(match[1], repoPath),
        line: Number(match[2]),
        text: match[3]
      };
    })
    .filter((item): item is { path: string; line: number; text: string } => item !== null);
}

function normalizeMatchPath(rawPath: string, repoPath: string): string {
  if (path.isAbsolute(rawPath)) return trimRepoPrefix(path.relative(repoPath, rawPath), rawPath);
  if (rawPath.startsWith("./") || rawPath.startsWith("../")) {
    return trimRepoPrefix(path.relative(repoPath, path.resolve(repoPath, rawPath)), rawPath);
  }
  return rawPath.replace(/^\.\//, "");
}

function trimRepoPrefix(candidate: string, rawPath: string): string {
  if (!candidate.startsWith("..")) return candidate.replace(/^\.\//, "");
  const normalizedRaw = rawPath.replace(/\\/g, "/");
  const marker = "/repo/";
  const markerIndex = normalizedRaw.lastIndexOf(marker);
  if (markerIndex >= 0) {
    return normalizedRaw.slice(markerIndex + marker.length);
  }
  return candidate.replace(/^\.\//, "");
}

function markWorkspaceProcessesStopped(state: RuntimeState, workspaceId: string): void {
  const now = new Date().toISOString();
  for (const processRecord of state.processes) {
    if (processRecord.workspaceId !== workspaceId || processRecord.status !== "running") continue;
    processRecord.status = "stopped";
    processRecord.endedAt = now;
  }
}

function assertSecretName(name: string): void {
  if (!/^[A-Z_][A-Z0-9_]{0,63}$/.test(name)) {
    throw new PolicyDeniedError("Secret names must match /^[A-Z_][A-Z0-9_]{0,63}$/.");
  }
}

function assertEnvName(name: string): void {
  if (!/^[A-Za-z_][A-Za-z0-9_]{0,63}$/.test(name)) {
    throw new PolicyDeniedError("Environment variable names must match /^[A-Za-z_][A-Za-z0-9_]{0,63}$/.");
  }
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
    assertEnvName(key);
    if (value.length > 8_000) throw new PolicyDeniedError(`Environment variable ${key} is too large.`);
    normalized[key] = value;
  }
  return normalized;
}

function normalizeSetupSecretNames(names: string[]): string[] {
  const unique = Array.from(new Set(names.map((name) => name.trim()).filter(Boolean)));
  for (const name of unique) assertSecretName(name);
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

function markSetupCacheStaleIfNeeded(workspace: Workspace, reason: string): void {
  if (workspace.setupCacheStatus === "ready" && workspace.setupCacheFingerprint !== setupCacheFingerprint(workspace)) {
    markSetupCacheStale(workspace, reason);
  }
}

function markSetupCacheStale(workspace: Workspace, reason: string): void {
  if (workspace.setupCacheStatus === "ready") {
    workspace.setupCacheStatus = "stale";
    workspace.setupCacheStaleReason = reason;
  }
}

function runtimeProfileFingerprint(workspace: Workspace): string {
  return sha256Stable({
    runtimeImage: workspace.runtimeImage ?? "",
    runtimeEnv: sortRecord(workspace.runtimeEnv ?? {})
  });
}

function setupCacheFingerprint(workspace: Workspace): string {
  return sha256Stable({
    runtimeImage: workspace.runtimeImage ?? "",
    runtimeEnv: sortRecord(workspace.runtimeEnv ?? {}),
    setupScript: normalizeSetupScript(workspace.setupScript ?? ""),
    setupPackagePresets: [...(workspace.setupPackagePresets ?? [])].sort(),
    setupPackages: [...(workspace.setupPackages ?? [])].sort(),
    setupSecretNames: [...(workspace.setupSecretNames ?? [])].sort()
  });
}

function sha256Stable(input: unknown): string {
  return crypto.createHash("sha256").update(JSON.stringify(input)).digest("hex");
}

function sortRecord(input: Record<string, string>): Record<string, string> {
  return Object.fromEntries(Object.entries(input).sort(([left], [right]) => left.localeCompare(right)));
}

function redactSecretValue(text: string, secretValue: string): string {
  if (!secretValue) return text;
  return text.split(secretValue).join("[REDACTED]");
}

function redactSecretValues(text: string, secretValues: string[]): string {
  return secretValues.reduce((current, secretValue) => redactSecretValue(current, secretValue), text);
}

function dependencyCommandEnv(): Record<string, string> {
  const pathValue = process.env.PATH ? `/workspace/repo/.runtime/bin:${process.env.PATH}` : "/workspace/repo/.runtime/bin";
  return {
    PATH: pathValue,
    NPM_CONFIG_CACHE: "/workspace/repo/.npm-cache",
    PNPM_HOME: "/workspace/repo/.pnpm-home",
    YARN_CACHE_FOLDER: "/workspace/repo/.yarn-cache",
    PIP_CACHE_DIR: "/workspace/repo/.pip-cache",
    UV_CACHE_DIR: "/workspace/repo/.uv-cache",
    CARGO_HOME: "/workspace/repo/.cargo-home",
    GOMODCACHE: "/workspace/repo/.go-cache/pkg/mod",
    GOCACHE: "/workspace/repo/.go-cache/build",
    COREPACK_HOME: "/workspace/repo/.corepack",
    COREPACK_ENABLE_DOWNLOAD_PROMPT: "0"
  };
}

function commandEnv(env?: Record<string, string>): Record<string, string> {
  return {
    ...dependencyCommandEnv(),
    ...env
  };
}

async function dependencyDetails(repoPath: string, packageManager: string, evidence: string[]): Promise<{ packageManager: string; evidence: string[]; availableOnPath: boolean; recommendedCommand?: string; scripts?: string[]; knownIssues?: string[] }> {
  const command = packageManagerBinary(packageManager);
  const availableOnPath = command ? (await execa("which", [command], { reject: false })).exitCode === 0 : false;
  const scripts = await packageJsonScripts(repoPath);
  const recommendedCommand = packageManager === "unknown" ? undefined : runScriptCommand(packageManager, "<script>");
  const knownIssues: string[] = [];
  if (!availableOnPath && ["pnpm", "yarn"].includes(packageManager)) {
    knownIssues.push(`${packageManager} is not on PATH; Vynodea uses corepack for package-manager commands.`);
  }
  return { packageManager, evidence, availableOnPath, recommendedCommand, scripts, knownIssues };
}

async function packageJsonScripts(repoPath: string): Promise<string[]> {
  try {
    const parsed = JSON.parse(await fs.readFile(path.join(repoPath, "package.json"), "utf8")) as { scripts?: Record<string, unknown> };
    return Object.keys(parsed.scripts ?? {}).sort();
  } catch {
    return [];
  }
}

function packageManagerBinary(packageManager: string): string | undefined {
  if (["pnpm", "npm", "yarn", "uv", "poetry", "pip", "cargo", "go"].includes(packageManager)) return packageManager;
  if (packageManager === "maven") return "mvn";
  return undefined;
}

function expireApprovalIfNeeded(approval: Approval): Approval {
  if (approval.status === "pending" && Date.parse(approval.expiresAt) < Date.now()) {
    return { ...approval, status: "expired" };
  }
  return approval;
}

function waitForExit(child: ChildProcess, timeoutMs: number): Promise<void> {
  if (child.exitCode !== null) return Promise.resolve();
  return new Promise((resolve) => {
    const timeout = setTimeout(resolve, timeoutMs);
    child.once("exit", () => {
      clearTimeout(timeout);
      resolve();
    });
  });
}

async function probeHttpUrl(url: string, timeoutMs: number): Promise<{ reachable: boolean; statusCode?: number; error?: string }> {
  try {
    const response = await fetch(url, {
      method: "GET",
      signal: AbortSignal.timeout(timeoutMs),
      redirect: "manual"
    });
    return { reachable: true, statusCode: response.status };
  } catch (error) {
    return {
      reachable: false,
      error: error instanceof Error ? error.message : String(error)
    };
  }
}

function isLikelyDevServerCommand(command: string): boolean {
  return /\b(vite|next dev|react-scripts start|npm run dev|pnpm dev|yarn dev|uvicorn|webpack serve)\b/i.test(command);
}

function isDashboardCommand(command: string): boolean {
  return /\bdashboard\b/i.test(command);
}

function isDashboardCommandWithToken(command: string): boolean {
  return isDashboardCommand(command) && /(^|\s)(--token(?:=|\s+\S+)|VYNODEA_DASHBOARD_TOKEN=)/i.test(command);
}

function detectFramework(packageJson: string, command: string | undefined, logs: string): string | null {
  const haystack = [packageJson, command ?? "", logs].join("\n").toLowerCase();
  if (haystack.includes("\"vite\"") || /\bvite\b/.test(haystack)) return "vite";
  if (haystack.includes("\"next\"") || /\bnext dev\b/.test(haystack)) return "next";
  if (haystack.includes("react-scripts")) return "react-scripts";
  if (haystack.includes("uvicorn")) return "fastapi";
  if (haystack.includes("express")) return "express";
  return null;
}

function detectPortFromText(text: string): number | null {
  const patterns = [
    /127\.0\.0\.1:(\d{2,5})/,
    /localhost:(\d{2,5})/,
    /--port\s+(\d{2,5})/,
    /\bport\s+(\d{2,5})\b/i
  ];
  for (const pattern of patterns) {
    const match = text.match(pattern);
    if (match) return Number(match[1]);
  }
  return null;
}

function extractDevServerLogHint(logs: string): string | null {
  const lines = logs
    .split("\n")
    .map((line) => line.trim())
    .filter(Boolean);
  return lines.find((line) => /ready|local:|localhost:|vite|compiled|listening/i.test(line)) ?? lines.at(-1) ?? null;
}

function encodeWorkspaceUriPath(inputPath: string): string {
  return inputPath
    .replaceAll("\\", "/")
    .split("/")
    .map((segment) => encodeURIComponent(segment))
    .join("/");
}

function mediaKindForMimeType(mimeType: string): "image" | "audio" | "resource" | "text" {
  if (isMcpImageMimeType(mimeType)) return "image";
  if (mimeType.startsWith("audio/")) return "audio";
  if (isTextMimeType(mimeType)) return "text";
  return "resource";
}

function isMcpImageMimeType(mimeType: string): boolean {
  return ["image/png", "image/jpeg", "image/gif", "image/webp"].includes(mimeType);
}

function isTextMimeType(mimeType: string): boolean {
  return mimeType.startsWith("text/") || ["application/json", "application/javascript", "application/xml", "image/svg+xml"].includes(mimeType);
}

function detectMimeType(filePath: string, buffer: Buffer): string {
  if (buffer.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) return "image/png";
  if (buffer.subarray(0, 3).equals(Buffer.from([0xff, 0xd8, 0xff]))) return "image/jpeg";
  if (buffer.subarray(0, 6).toString("ascii") === "GIF87a" || buffer.subarray(0, 6).toString("ascii") === "GIF89a") return "image/gif";
  if (buffer.subarray(0, 4).toString("ascii") === "RIFF" && buffer.subarray(8, 12).toString("ascii") === "WEBP") return "image/webp";
  if (buffer.subarray(0, 4).toString("ascii") === "RIFF" && buffer.subarray(8, 12).toString("ascii") === "WAVE") return "audio/wav";
  if (buffer.subarray(0, 3).toString("ascii") === "ID3") return "audio/mpeg";
  if (buffer.subarray(4, 8).toString("ascii") === "ftyp") {
    const brand = buffer.subarray(8, 12).toString("ascii");
    if (brand.startsWith("M4A")) return "audio/mp4";
    return "video/mp4";
  }

  switch (path.extname(filePath).toLowerCase()) {
    case ".png":
      return "image/png";
    case ".jpg":
    case ".jpeg":
      return "image/jpeg";
    case ".gif":
      return "image/gif";
    case ".webp":
      return "image/webp";
    case ".svg":
      return "image/svg+xml";
    case ".wav":
      return "audio/wav";
    case ".mp3":
      return "audio/mpeg";
    case ".m4a":
      return "audio/mp4";
    case ".ogg":
      return "audio/ogg";
    case ".mp4":
      return "video/mp4";
    case ".webm":
      return "video/webm";
    case ".pdf":
      return "application/pdf";
    case ".json":
      return "application/json";
    case ".js":
    case ".mjs":
    case ".cjs":
      return "application/javascript";
    case ".md":
      return "text/markdown";
    case ".html":
      return "text/html";
    case ".css":
      return "text/css";
    case ".txt":
      return "text/plain";
    default:
      return buffer.includes(0) ? "application/octet-stream" : "text/plain";
  }
}

function usesHttpGitRemote(cloneUrl: string): boolean {
  return /^https?:\/\//iu.test(cloneUrl);
}

interface RuntimeCloudProfile {
  name: string;
  controlUrl: string;
  publicUrl: string;
  mcpUrl: string;
  registerUrl: string;
  connectorToken: string;
}

async function loadSavedCloudProfile(config: RuntimeConfig): Promise<RuntimeCloudProfile | undefined> {
  let parsed: unknown;
  try {
    parsed = JSON.parse(await fs.readFile(path.join(config.dataDir, "cloud.json"), "utf8"));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw error;
  }
  if (!isRecord(parsed)) return undefined;
  const profiles = isRecord(parsed.profiles) ? parsed.profiles : {};
  const current = typeof parsed.current === "string" && parsed.current ? parsed.current : Object.keys(profiles)[0];
  return current ? cloudProfileFromRecord(profiles[current]) : undefined;
}

function cloudProfileFromRecord(input: unknown): RuntimeCloudProfile | undefined {
  if (!isRecord(input)) return undefined;
  const name = stringField(input, "name");
  const controlUrl = stringField(input, "controlUrl");
  const publicUrl = stringField(input, "publicUrl");
  const mcpUrl = stringField(input, "mcpUrl");
  const registerUrl = stringField(input, "registerUrl");
  const connectorToken = stringField(input, "connectorToken");
  if (!name || !controlUrl || !publicUrl || !mcpUrl || !registerUrl || !connectorToken) return undefined;
  return { name, controlUrl, publicUrl, mcpUrl, registerUrl, connectorToken };
}

function runtimeSlugFromPublicUrl(publicUrl: string): string | undefined {
  try {
    const [label] = new URL(publicUrl).hostname.split(".");
    const slug = label?.endsWith("-rt") ? label.slice(0, -"rt".length - 1) : label?.startsWith("rt-") ? label.slice("rt-".length) : label;
    return slug || undefined;
  } catch {
    return undefined;
  }
}

async function responseJson(response: Response): Promise<Record<string, unknown>> {
  const text = await response.text();
  if (!text) return {};
  try {
    const parsed = JSON.parse(text);
    return isRecord(parsed) ? parsed : {};
  } catch {
    return { error: text.slice(0, 300) };
  }
}

function stringField(input: Record<string, unknown>, key: string): string | undefined {
  const value = input[key];
  return typeof value === "string" && value.trim() ? value.trim() : undefined;
}

function isRecord(input: unknown): input is Record<string, unknown> {
  return typeof input === "object" && input !== null && !Array.isArray(input);
}

function installCommand(packageManager: string): string {
  switch (packageManager) {
    case "pnpm":
      return "corepack pnpm install";
    case "npm":
      return "npm install";
    case "yarn":
      return "corepack yarn install";
    case "uv":
      return "uv sync";
    case "poetry":
      return "poetry install";
    case "pip":
      return "pip install -r requirements.txt";
    case "cargo":
      return "cargo fetch";
    case "go":
      return "go mod download";
    case "maven":
      return "mvn dependency:resolve";
    default:
      throw new NotFoundError("Could not detect dependency manager.");
  }
}

function addCommand(packageManager: string, name: string, dev: boolean): string {
  if (!/^[a-zA-Z0-9@._/:-]+$/.test(name)) {
    throw new PolicyDeniedError("Dependency name contains unsupported characters.");
  }
  switch (packageManager) {
    case "pnpm":
      return dev ? `corepack pnpm add -D ${name}` : `corepack pnpm add ${name}`;
    case "npm":
      return dev ? `npm install --save-dev ${name}` : `npm install ${name}`;
    case "yarn":
      return dev ? `corepack yarn add --dev ${name}` : `corepack yarn add ${name}`;
    case "uv":
      return dev ? `uv add --dev ${name}` : `uv add ${name}`;
    case "poetry":
      return dev ? `poetry add --group dev ${name}` : `poetry add ${name}`;
    case "pip":
      return `pip install ${name}`;
    case "cargo":
      return dev ? `cargo add --dev ${name}` : `cargo add ${name}`;
    case "go":
      return `go get ${name}`;
    default:
      throw new NotFoundError("Could not detect dependency manager.");
  }
}

function normalizePackageManagerCommand(cmd: string): string {
  const trimmed = cmd.trimStart();
  if (trimmed.startsWith("pnpm ")) return cmd.replace(/^\s*pnpm\b/, "corepack pnpm");
  if (trimmed.startsWith("yarn ")) return cmd.replace(/^\s*yarn\b/, "corepack yarn");
  return cmd;
}

function normalizeSetupScript(script: string): string {
  const normalized = script.replace(/\r\n?/g, "\n").trim();
  if (Buffer.byteLength(normalized, "utf8") > WORKSPACE_SETUP_MAX_BYTES) {
    throw new PolicyDeniedError(`Workspace setup script is too large. Limit is ${WORKSPACE_SETUP_MAX_BYTES} bytes.`);
  }
  return normalized;
}

function workspaceSetupCacheImage(workspace: Workspace): string {
  return `vynodea-workspace-${workspace.id.toLowerCase().replace(/[^a-z0-9.-]+/g, "-")}:setup`;
}

function assertWorkspaceRuntimeLogPath(workspace: Workspace, logPath: string): void {
  const logsRoot = path.join(workspace.rootPath, ".runtime", "logs");
  const relative = path.relative(logsRoot, logPath);
  if (relative.startsWith("..") || path.isAbsolute(relative)) {
    throw new PolicyDeniedError("Workspace setup log path is outside the runtime log directory.");
  }
}

async function readTextTail(filePath: string, maxBytes: number): Promise<string> {
  const stat = await fs.stat(filePath).catch(() => undefined);
  if (!stat) return "Workspace setup log file is no longer available.";
  const start = Math.max(0, stat.size - maxBytes);
  const handle = await fs.open(filePath, "r");
  try {
    const buffer = Buffer.alloc(stat.size - start);
    await handle.read(buffer, 0, buffer.length, start);
    const prefix = start > 0 ? `[showing last ${maxBytes} bytes]\n` : "";
    return `${prefix}${buffer.toString("utf8")}`;
  } finally {
    await handle.close();
  }
}

function runScriptCommand(packageManager: string, script: string, args: string[] = []): string {
  const suffix = args.length ? ` -- ${args.join(" ")}` : "";
  switch (packageManager) {
    case "pnpm":
      return `corepack pnpm run ${script}${suffix}`;
    case "npm":
      return `npm run ${script}${suffix}`;
    case "yarn":
      return `corepack yarn run ${script}${suffix}`;
    case "uv":
      return `uv run ${script}${suffix}`;
    case "poetry":
      return `poetry run ${script}${suffix}`;
    case "cargo":
      return `cargo ${script}${args.length ? ` ${args.join(" ")}` : ""}`;
    case "go":
      return `go ${script}${args.length ? ` ${args.join(" ")}` : ""}`;
    case "maven":
      return `mvn ${script}${args.length ? ` ${args.join(" ")}` : ""}`;
    default:
      throw new NotFoundError("Could not detect dependency manager.");
  }
}

function assertSafeGitRef(ref: string): void {
  if (!/^[a-zA-Z0-9._/-]+$/.test(ref) || ref.includes("..") || ref.startsWith("-") || ref.endsWith(".lock")) {
    throw new PolicyDeniedError("Unsafe git ref.");
  }
}

function assertSafeGitStashRef(ref: string): void {
  if (!/^stash@\{\d+\}$/.test(ref)) throw new PolicyDeniedError("Stash ref must look like stash@{0}.");
}
