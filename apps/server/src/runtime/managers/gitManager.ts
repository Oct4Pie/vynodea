import fs from "node:fs/promises";
import crypto from "node:crypto";
import path from "node:path";
import { execa } from "execa";
import {
  type GitHubRepoSource,
  type GitWorkspaceSource,
  type PullRequestDraft,
  type Workspace,
  type Approval,
  type RiskLevel,
  type RuntimeState,
  NotFoundError,
  PolicyDeniedError
} from "@vynodea/shared";
import type { RuntimeController } from "../runtimeController.js";
import {
  usesHttpGitRemote,
  assertSafeGitRef,
  assertSafeGitStashRef,
  isGitClean,
  assertGitClean,
  isDefaultIgnoredPath,
  id,
  gitIdentityEnv,
  ensureRuntimeGitExcludes,
  ensurePackageManagerShims,
  normalizePackageManagerCommand,
  probeHttpUrl
} from "../helpers/sharedHelpers.js";

// Helper type from local controller imports
interface TemplateMetadata {
  name: string;
  title: string;
  description?: string;
  [key: string]: unknown;
}

// Inline/local helper types for PR publish/creation
interface RuntimeCloudProfile {
  publicUrl: string;
  controlUrl: string;
  connectorToken: string;
}

const RUNTIME_ARTIFACT_PATHS = [".runtime", ".vynodea", ".npm-cache", ".pnpm-home", ".yarn-cache", ".pip-cache", ".uv-cache", ".cargo-home", ".go-cache"];

export class GitManager {
  constructor(private readonly controller: RuntimeController) {}

  private findWorkspace(state: RuntimeState, workspaceId?: string): Workspace {
    const workspace = state.workspaces.find((item) => item.id === workspaceId);
    if (!workspace) throw new NotFoundError("Workspace not found.");
    return workspace;
  }

  private findGithubSource(state: RuntimeState, repoSourceId?: string, fullName?: string): GitHubRepoSource {
    const normalizedFullName = fullName ? this.normalizeGithubFullName(fullName) : undefined;
    const source = state.githubRepoSources.find(
      (item) => item.id === repoSourceId || (normalizedFullName && item.fullName.toLowerCase() === normalizedFullName.toLowerCase())
    );
    if (!source) throw new NotFoundError("GitHub repo source not found.");
    return source;
  }

  private async githubAppConfig(): Promise<{ appId?: string; privateKey?: string; slug?: string; apiBaseUrl: string; webBaseUrl: string; installationToken?: string }> {
    const [appId, privateKey, slug, installationToken] = await Promise.all([
      this.controller.store.getSetting("github_app_id"),
      this.controller.store.getSetting("github_app_private_key"),
      this.controller.store.getSetting("github_app_slug"),
      this.controller.store.getSetting("github_installation_token")
    ]);
    return {
      appId: appId || this.controller.config.githubAppId,
      privateKey: privateKey || this.controller.config.githubAppPrivateKey,
      slug: slug || this.controller.config.githubAppSlug,
      apiBaseUrl: this.controller.config.githubApiBaseUrl,
      webBaseUrl: this.controller.config.githubWebBaseUrl,
      installationToken: installationToken || this.controller.config.githubInstallationToken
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
    const state = await this.controller.store.read();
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
    const state = await this.controller.store.read();
    return state.githubRepoSources;
  }

  async listGithubBranches(input: { repoSourceId?: string; fullName?: string; authToken?: string }): Promise<{
    repoSourceId: string;
    fullName: string;
    defaultBranch: string;
    readOnly: true;
    branches: Array<{ name: string; commitSha: string }>;
  }> {
    const state = await this.controller.store.read();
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
    const state = await this.controller.store.read();
    const normalized = this.normalizeGithubFullName(input.fullName);
    const [owner, repo] = normalized.split("/");
    const cloneUrl = this.normalizeGitCloneUrl(input.cloneUrl ?? `https://github.com/${normalized}.git`);
    const now = new Date().toISOString();
    const existing = state.githubRepoSources.find((source) => source.fullName.toLowerCase() === normalized.toLowerCase());
    if (existing) {
      existing.cloneUrl = cloneUrl;
      existing.defaultBranch = this.normalizeTargetBranch(input.defaultBranch ?? existing.defaultBranch);
      existing.targetBranch = this.normalizeTargetBranch(input.targetBranch ?? input.defaultBranch ?? existing.targetBranch);
      existing.installationId = input.installationId ?? existing.installationId;
      existing.visibility = input.visibility ?? existing.visibility;
      existing.status = "available";
      existing.lastError = undefined;
      existing.updatedAt = now;
      await this.controller.store.write(state);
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
      defaultBranch: this.normalizeTargetBranch(input.defaultBranch ?? "main"),
      targetBranch: this.normalizeTargetBranch(input.targetBranch ?? input.defaultBranch ?? "main"),
      installationId: input.installationId,
      visibility: input.visibility ?? "unknown",
      status: "available",
      createdAt: now,
      updatedAt: now
    };
    state.githubRepoSources.push(source);
    await this.controller.store.write(state);
    this.controller.logger.info("GitHub repository source added", { repoSourceId: source.id, fullName: source.fullName });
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
    const state = await this.controller.store.read();
    const source = this.findGithubSource(state, input.repoSourceId, input.fullName);
    const targetBranch = this.normalizeTargetBranch(input.targetBranch ?? source.targetBranch ?? source.defaultBranch);
    const existingWorkspaceSource = state.gitWorkspaceSources.find((item) => item.repoSourceId === source.id && item.targetBranch === targetBranch);
    const existingWorkspace = existingWorkspaceSource ? state.workspaces.find((workspace) => workspace.id === existingWorkspaceSource.workspaceId) : undefined;
    if (existingWorkspace) {
      const now = new Date().toISOString();
      existingWorkspace.lastUsedAt = now;
      state.currentWorkspaceId = existingWorkspace.id;
      await this.controller.store.write(state);
      this.controller.logger.info("GitHub workspace already prepared", { workspaceId: existingWorkspace.id, repoSourceId: source.id, targetBranch });
      return this.controller.workspaces.attachWorkspaceSource(existingWorkspace, state);
    }
    const lockKey = `${source.id}:${targetBranch}`;
    const inFlight = this.controller.githubWorkspacePreparationLocks.get(lockKey);
    if (inFlight) return inFlight;

    const prepared = this.createGithubWorkspaceFromRepo({
      sourceId: source.id,
      workspaceName: input.workspaceName,
      projectName: input.projectName,
      targetBranch,
      authToken: input.authToken
    });
    this.controller.githubWorkspacePreparationLocks.set(lockKey, prepared);
    try {
      return await prepared;
    } finally {
      if (this.controller.githubWorkspacePreparationLocks.get(lockKey) === prepared) {
        this.controller.githubWorkspacePreparationLocks.delete(lockKey);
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
    const state = await this.controller.store.read();
    const source = this.findGithubSource(state, input.sourceId);
    if (!source) throw new NotFoundError("GitHub repo source not found for workspace preparation.");

    const projectName = input.projectName ?? source.fullName;
    const targetBranch = this.normalizeTargetBranch(input.targetBranch);
    const existingWorkspaceSource = state.gitWorkspaceSources.find((item) => item.repoSourceId === source.id && item.targetBranch === targetBranch);
    const existingWorkspace = existingWorkspaceSource ? state.workspaces.find((workspace) => workspace.id === existingWorkspaceSource.workspaceId) : undefined;
    if (existingWorkspace) {
      existingWorkspace.lastUsedAt = new Date().toISOString();
      state.currentWorkspaceId = existingWorkspace.id;
      await this.controller.store.write(state);
      this.controller.logger.info("GitHub workspace already prepared (post-lock)", { workspaceId: existingWorkspace.id, repoSourceId: source.id, targetBranch });
      return this.controller.workspaces.attachWorkspaceSource(existingWorkspace, state);
    }

    const now = new Date().toISOString();
    const projectSlug = this.controller.workspaces.slugify(projectName);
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
    const rootPath = path.join(this.controller.config.workspaceRoot, workspaceId);
    const repoPath = path.join(rootPath, "repo");
    const mirrorPath = path.join(rootPath, ".runtime", "git", "mirror.git");
    const workspace: Workspace = {
      id: workspaceId,
      projectId: project.id,
      name: input.workspaceName ?? `${source.repo}-${targetBranch}`,
      slug: this.controller.workspaces.slugify(input.workspaceName ?? `${source.repo}-${targetBranch}`),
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
      const workBranch = this.workspaceWorkBranch(workspace, targetBranch);
      await execa("git", ["branch", "-m", workBranch], { cwd: repoPath });
      await this.removeGitRemotesAndTrackingRefs(repoPath);
      const baseSha = await this.gitHeadSha(workspace);
      const sourceHeadSha = await this.gitRevParseMirror(mirrorPath, targetBranch);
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
      await this.controller.provider.createWorkspace(workspace);
      await this.controller.store.write(state);
      this.controller.logger.info("GitHub workspace prepared", { workspaceId: workspace.id, repoSourceId: source.id, targetBranch, workBranch });
      return this.controller.workspaces.attachWorkspaceSource(workspace, state);
    } catch (error) {
      await fs.rm(rootPath, { recursive: true, force: true });
      source.status = "error";
      source.lastError = error instanceof Error ? error.message : String(error);
      source.updatedAt = new Date().toISOString();
      await this.controller.store.write(state);
      throw error;
    }
  }

  async refreshGithubWorkspace(input: { workspaceId?: string; authToken?: string; localChanges?: "fail" | "stash" | "discard" | "draft" } = {}): Promise<Workspace & { refreshed: boolean; sourceHeadSha: string; localChangesAction?: string; stashRef?: string; draftId?: string }> {
    const state = await this.controller.store.read();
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
    const sourceHeadSha = await this.gitRevParseMirror(workspaceSource.mirrorPath, workspaceSource.targetBranch);
    const currentSha = await this.gitHeadSha(workspace);
    let refreshed = false;
    if (sourceHeadSha !== currentSha) {
      const tempRef = `refs/vynodea/source/${workspaceSource.targetBranch.replace(/[^a-zA-Z0-9._/-]+/g, "-")}`;
      await execa("git", ["fetch", workspaceSource.mirrorPath, `refs/heads/${workspaceSource.targetBranch}:${tempRef}`], { cwd: workspace.repoPath });
      await execa("git", ["reset", "--hard", sourceHeadSha], { cwd: workspace.repoPath });
      await execa("git", ["update-ref", "-d", tempRef], { cwd: workspace.repoPath, reject: false });
      await this.removeGitRemotesAndTrackingRefs(workspace.repoPath);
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
    await this.controller.store.write(state);
    return { ...this.controller.workspaces.attachWorkspaceSource(workspace, state), refreshed, sourceHeadSha, localChangesAction, stashRef, draftId };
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
    const state = await this.controller.store.read();
    const workspace = input.workspaceId ? this.findWorkspace(state, input.workspaceId) : await this.controller.currentWorkspace();
    await ensureRuntimeGitExcludes(workspace.repoPath);
    const workspaceSource = state.gitWorkspaceSources.find((source) => source.workspaceId === workspace.id);
    const repoSource = workspaceSource ? state.githubRepoSources.find((source) => source.id === workspaceSource.repoSourceId) : undefined;
    const title = input.title.trim();
    if (!title) throw new PolicyDeniedError("PR draft title cannot be empty.");
    const branchName = this.normalizePrBranchName(input.branchName || title, workspace.id);
    const targetBranch = this.normalizeTargetBranch(input.targetBranch ?? workspaceSource?.targetBranch ?? "main");
    const paths = input.paths?.length ? input.paths.map((p) => this.controller.workspaces.normalizeWorkspaceRelativePath(p)) : undefined;
    const baseSha = workspaceSource ? await this.draftBaseShaForWorkspace(workspace, workspaceSource) : await this.gitHeadSha(workspace);
    const headSha = await this.gitHeadSha(workspace);
    const workRef = await this.gitCurrentBranch(workspace);
    const diff = await this.diffForDraft(workspace, paths, baseSha);
    const excludedPaths = (await this.runtimeArtifactStatusPaths(workspace.repoPath)).filter((filePath) => !paths?.includes(filePath));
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
    await this.controller.store.write(state);
    this.controller.logger.info("Pull request draft created", { draftId, workspaceId: workspace.id, branchName, targetBranch });
    return {
      ...draft,
      diff,
      generatedArtifactGroups: this.generatedArtifactGroupsForPaths(this.diffPathNames(diff)),
      warnings: [
        ...(diff.trim() ? [] : ["No diff was captured for this draft."]),
        ...(excludedPaths.length ? [`Runtime artifact paths were excluded: ${excludedPaths.join(", ")}`] : []),
        ...(this.generatedArtifactGroupsForPaths(this.diffPathNames(diff)).length ? ["Generated JavaScript/map artifacts were grouped in generatedArtifactGroups."] : [])
      ],
      lifecycleStatus: "local_draft",
      includedPaths: paths,
      excludedPaths,
      headSha
    };
  }

  async listPullRequestDrafts(input: { workspaceId?: string; all?: boolean } = {}): Promise<PullRequestDraft[]> {
    const state = await this.controller.store.read();
    if (input.all) return state.pullRequestDrafts;
    const workspaceId = input.workspaceId ?? state.currentWorkspaceId;
    return state.pullRequestDrafts.filter((draft) => !workspaceId || draft.workspaceId === workspaceId);
  }

  async getPullRequestDraft(input: { draftId: string }): Promise<PullRequestDraft & { diff: string; warnings: string[]; lifecycleStatus: "local_draft" | "published"; includedPaths?: string[]; excludedPaths: string[]; headSha?: string }> {
    const state = await this.controller.store.read();
    const draft = state.pullRequestDrafts.find((item) => item.id === input.draftId);
    if (!draft) throw new NotFoundError(`PR draft not found: ${input.draftId}`);
    const diff = await fs.readFile(draft.diffPath, "utf8").catch(() => "");
    const workspace = state.workspaces.find((item) => item.id === draft.workspaceId);
    if (workspace) await ensureRuntimeGitExcludes(workspace.repoPath);
    const excludedPaths = workspace ? await this.runtimeArtifactStatusPaths(workspace.repoPath) : [];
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
      generatedArtifactGroups: this.generatedArtifactGroupsForPaths(this.diffPathNames(diff)),
      baseOutdated: Boolean(workspaceSource?.sourceHeadSha && workspaceSource.sourceHeadSha !== draft.baseSha),
      conflictCheck: draft.status === "published" ? "published-pr-state-lives-on-github" : "not_checked",
      headSha
    };
  }

  async updatePullRequestDraft(input: { draftId: string; title?: string; description?: string; branchName?: string; targetBranch?: string; paths?: string[] }): Promise<PullRequestDraft & { diff: string; warnings: string[]; lifecycleStatus: "local_draft"; includedPaths?: string[]; excludedPaths: string[]; headSha: string }> {
    const state = await this.controller.store.read();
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
    if (input.branchName !== undefined) draft.branchName = this.normalizePrBranchName(input.branchName || draft.title, workspace.id);
    if (input.targetBranch !== undefined) draft.targetBranch = this.normalizeTargetBranch(input.targetBranch);
    if (input.paths !== undefined) draft.paths = input.paths.length ? input.paths.map((p) => this.controller.workspaces.normalizeWorkspaceRelativePath(p)) : undefined;
    const diff = await this.diffForDraft(workspace, draft.paths, draft.baseSha);
    await fs.mkdir(path.dirname(draft.diffPath), { recursive: true });
    await fs.writeFile(draft.diffPath, diff, "utf8");
    const diffPaths = this.diffPathNames(diff);
    const excludedPaths = (await this.runtimeArtifactStatusPaths(workspace.repoPath)).filter((filePath) => !draft.paths?.includes(filePath));
    const generatedArtifactGroups = this.generatedArtifactGroupsForPaths(diffPaths);
    draft.generatedArtifactGroups = generatedArtifactGroups.length ? generatedArtifactGroups : undefined;
    draft.updatedAt = new Date().toISOString();
    await this.controller.store.write(state);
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
    const state = await this.controller.store.read();
    const draftIndex = state.pullRequestDrafts.findIndex((item) => item.id === input.draftId);
    if (draftIndex === -1) throw new NotFoundError(`PR draft not found: ${input.draftId}`);
    const [draft] = state.pullRequestDrafts.splice(draftIndex, 1);
    await this.controller.store.write(state);
    await fs.rm(draft.diffPath, { force: true });
    this.controller.logger.info("Pull request draft deleted", { draftId: draft.id, workspaceId: draft.workspaceId });
    return { ok: true, draftId: draft.id, workspaceId: draft.workspaceId };
  }

  async publishPullRequestDraft(input: { draftId: string; installationToken?: string; githubDraft?: boolean }):
    Promise<PullRequestDraft & { url: string; number: number; branchName: string; headSha: string }> {
    const state = await this.controller.store.read();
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
      await this.withGitAskpass(publishDir, token, async (env) => {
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
      await this.controller.store.write(state);
      this.controller.logger.info("Pull request draft published", { draftId: draft.id, workspaceId: workspace.id, url: pr.url, number: pr.number });
      return { ...draft, url: pr.url, number: pr.number, branchName: draft.branchName, headSha };
    } finally {
      await fs.rm(publishDir, { recursive: true, force: true });
    }
  }

  async saveGithubAppConfig(input: { appId?: string; privateKey?: string; slug?: string; installationToken?: string }): Promise<{ appId?: string; slug?: string }> {
    await this.controller.store.setSetting("github_app_id", input.appId);
    await this.controller.store.setSetting("github_app_private_key", input.privateKey);
    await this.controller.store.setSetting("github_app_slug", input.slug);
    await this.controller.store.setSetting("github_installation_token", input.installationToken);
    this.controller.logger.info("GitHub App config saved via dashboard");
    return { appId: input.appId, slug: input.slug };
  }

  async testGithubAppConnection(): Promise<{ ok: boolean; appName?: string; appUrl?: string; error?: string }> {
    try {
      const appConfig = await this.githubAppConfig();
      if (!appConfig.appId) return { ok: false, error: "GitHub App ID is not configured." };
      const privateKey = await this.githubPrivateKey();
      const jwt = this.createGithubAppJwtSafe(appConfig.appId, privateKey);
      const response = await this.githubJson(appConfig.apiBaseUrl, "/app", { method: "GET", token: jwt });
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

    const installations: Array<{ id: number; account: { login: string } }> = (await this.githubJson(appConfig.apiBaseUrl, "/app/installations", { method: "GET", token: jwt })) as any;
    const repos: Array<{ fullName: string; cloneUrl: string; defaultBranch: string; installationId: string; private: boolean }> = [];

    for (const inst of installations ?? []) {
      const instToken = await this.githubJson(appConfig.apiBaseUrl, `/app/installations/${inst.id}/access_tokens`, {
        method: "POST",
        token: jwt,
        body: { permissions: { contents: "read", metadata: "read" } }
      });
      if (typeof instToken.token !== "string") continue;

      let page = 1;
      while (true) {
        const pageRepos: Array<{ full_name: string; clone_url: string; default_branch: string; private: boolean }> = (await this.githubJson(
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
    const state = await this.controller.store.read();
    const index = state.githubRepoSources.findIndex((s) => s.id === repoSourceId);
    if (index === -1) throw new NotFoundError("GitHub repo source not found.");
    state.githubRepoSources.splice(index, 1);
    await this.controller.store.write(state);
    this.controller.logger.info("GitHub repo source removed", { repoSourceId });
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
    const state = await this.controller.store.read();
    const workspace = this.findWorkspace(state, workspaceId);
    await ensureRuntimeGitExcludes(workspace.repoPath);
    const result = await execa("git", ["status", "--short"], { cwd: workspace.repoPath, reject: false });
    return result.stdout;
  }

  async gitBranchForWorkspace(workspaceId: string): Promise<{ current: string | null; branches: string[]; detached: boolean }> {
    const state = await this.controller.store.read();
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
    const state = await this.controller.store.read();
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
    const response = await this.githubJson(this.controller.config.githubApiBaseUrl, `/repos/${repoSource.owner}/${repoSource.repo}/pulls`, {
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
    const workspace = await this.controller.currentWorkspace();
    await ensureRuntimeGitExcludes(workspace.repoPath);
    const result = await execa("git", ["status", "--short"], { cwd: workspace.repoPath, reject: false });
    return result.stdout;
  }

  async gitBranch(): Promise<{ current: string | null; branches: string[]; detached: boolean }> {
    const workspace = await this.controller.currentWorkspace();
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
    const workspace = await this.controller.currentWorkspace();
    const args = input.create ? ["checkout", "-b", input.branch] : ["checkout", input.branch];
    const result = await execa("git", args, { cwd: workspace.repoPath, reject: false });
    if (result.exitCode !== 0) throw new PolicyDeniedError(result.stderr || result.stdout || "Git checkout failed");
    return result.stdout || result.stderr;
  }

  async gitCommit(input: { message: string; paths?: string[]; includeUntracked?: boolean; forceRuntimeArtifacts?: boolean }): Promise<string> {
    const workspace = await this.controller.currentWorkspace();
    if (!input.message.trim()) throw new PolicyDeniedError("Please enter a commit message.");
    const preflight = await this.stageForCommit(workspace, input);
    const result = await execa("git", ["commit", "-m", input.message], {
      cwd: workspace.repoPath,
      reject: false,
      env: gitIdentityEnv()
    });
    if (result.exitCode !== 0) throw new PolicyDeniedError(result.stderr || result.stdout || "Git commit failed");
    return [this.commitPreflightSummary(preflight), result.stdout || result.stderr].filter(Boolean).join("\n\n");
  }

  private async stageForCommit(workspace: Workspace, input: { paths?: string[]; includeUntracked?: boolean; forceRuntimeArtifacts?: boolean }): Promise<{ staged: string[]; skipped: string[] }> {
    await ensureRuntimeGitExcludes(workspace.repoPath);
    await execa("git", ["reset", "--quiet"], { cwd: workspace.repoPath, reject: false });
    const skipped = await this.runtimeArtifactPaths(workspace.repoPath);
    if (input.paths?.length) {
      const normalized = input.paths.map((p) => this.controller.workspaces.normalizeWorkspaceRelativePath(p));
      if (!input.forceRuntimeArtifacts) {
        const blocked = normalized.filter((p) => this.isRuntimeArtifactPath(p));
        if (blocked.length) throw new PolicyDeniedError(`Refusing to commit runtime artifacts by default: ${blocked.join(", ")}. Set forceRuntimeArtifacts to include them explicitly.`);
      }
      for (const filePath of normalized) {
        await this.controller.workspaces.resolveWorkspacePath(workspace.repoPath, filePath, { mustExist: true });
      }
      await execa("git", ["add", "--", ...normalized], { cwd: workspace.repoPath });
    } else if (input.includeUntracked) {
      await execa("git", ["add", "--", "."], { cwd: workspace.repoPath });
      if (!input.forceRuntimeArtifacts) await execa("git", ["reset", "--quiet", "--", ...RUNTIME_ARTIFACT_PATHS], { cwd: workspace.repoPath, reject: false });
    } else {
      await execa("git", ["add", "-u"], { cwd: workspace.repoPath });
    }
    const staged = await this.gitStatusNames(workspace.repoPath, false, "--cached");
    if (!staged.length) {
      const suffix = skipped.length ? ` Runtime artifacts were skipped: ${skipped.slice(0, 5).join(", ")}${skipped.length > 5 ? "..." : ""}` : "";
      throw new PolicyDeniedError(`No tracked changes staged for commit. Pass explicit paths or includeUntracked to commit new files.${suffix}`);
    }
    return { staged, skipped };
  }

  async gitStash(input: { message?: string; includeUntracked?: boolean; workspaceId?: string } = {}): Promise<{ ref: string; message: string; stdout: string }> {
    const state = await this.controller.store.read();
    const workspace = this.findWorkspace(state, input.workspaceId ?? state.currentWorkspaceId);
    const message = input.message?.trim() || `vynodea stash ${new Date().toISOString()}`;
    const args = ["stash", "push", ...(input.includeUntracked ? ["-u"] : []), "-m", message];
    const result = await execa("git", args, { cwd: workspace.repoPath, reject: false });
    if (result.exitCode !== 0) throw new PolicyDeniedError(result.stderr || result.stdout || "git stash failed");
    const [stash] = await this.gitStashListForRepo(workspace.repoPath);
    if (!stash) throw new PolicyDeniedError(result.stdout || "No local changes were available to stash.");
    return { ...stash, stdout: result.stdout };
  }

  async gitStashList(input: { workspaceId?: string } = {}): Promise<Array<{ ref: string; message: string }>> {
    const state = await this.controller.store.read();
    const workspace = this.findWorkspace(state, input.workspaceId ?? state.currentWorkspaceId);
    return this.gitStashListForRepo(workspace.repoPath);
  }

  async gitStashShow(input: { ref?: string; maxBytes?: number; workspaceId?: string } = {}): Promise<string> {
    const state = await this.controller.store.read();
    const workspace = this.findWorkspace(state, input.workspaceId ?? state.currentWorkspaceId);
    const ref = input.ref ?? "stash@{0}";
    assertSafeGitStashRef(ref);
    const result = await execa("git", ["stash", "show", "--include-untracked", "--patch", "--stat", ref], { cwd: workspace.repoPath, reject: false, maxBuffer: input.maxBytes ?? 1_000_000 });
    if (result.exitCode !== 0) throw new PolicyDeniedError(result.stderr || result.stdout || "git stash show failed");
    return result.stdout;
  }

  async gitStashPop(input: { ref?: string; workspaceId?: string } = {}): Promise<string> {
    const state = await this.controller.store.read();
    const workspace = this.findWorkspace(state, input.workspaceId ?? state.currentWorkspaceId);
    const ref = input.ref ?? "stash@{0}";
    assertSafeGitStashRef(ref);
    const result = await execa("git", ["stash", "pop", ref], { cwd: workspace.repoPath, reject: false });
    if (result.exitCode !== 0) throw new PolicyDeniedError(result.stderr || result.stdout || "git stash pop failed");
    return result.stdout || result.stderr;
  }

  async gitStashDrop(input: { ref?: string; workspaceId?: string } = {}): Promise<string> {
    const state = await this.controller.store.read();
    const workspace = this.findWorkspace(state, input.workspaceId ?? state.currentWorkspaceId);
    const ref = input.ref ?? "stash@{0}";
    assertSafeGitStashRef(ref);
    const result = await execa("git", ["stash", "drop", ref], { cwd: workspace.repoPath, reject: false });
    if (result.exitCode !== 0) throw new PolicyDeniedError(result.stderr || result.stdout || "git stash drop failed");
    return result.stdout || result.stderr;
  }

  async gitLog(input: { maxCount?: number } = {}): Promise<Array<{ sha: string; subject: string; author: string; date: string }>> {
    const workspace = await this.controller.currentWorkspace();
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
    const workspace = await this.controller.currentWorkspace();
    assertSafeGitRef(input.ref);
    const result = await execa("git", ["show", "--stat", "--patch", input.ref], { cwd: workspace.repoPath, reject: false, maxBuffer: input.maxBytes ?? 1_000_000 });
    if (result.exitCode !== 0) throw new PolicyDeniedError(result.stderr || result.stdout || "git show failed");
    return result.stdout;
  }

  async gitRestore(input: { path: string; staged?: boolean; approvalId?: string }): Promise<string> {
    const workspace = await this.controller.currentWorkspace();
    await this.controller.workspaces.resolveWorkspacePath(workspace.repoPath, input.path, { mustExist: true });
    await this.controller.approval.requireApprovalForRisk({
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
    return this.controller.workspaces.diffDelta(before, after);
  }

  async discardWorkspaceChanges(workspace: Workspace): Promise<void> {
    await execa("git", ["reset", "--hard"], { cwd: workspace.repoPath, reject: false });
    await execa("git", ["clean", "-fd", "--exclude=.runtime/"], { cwd: workspace.repoPath, reject: false });
  }

  async gitDiff(workspace = undefined as Workspace | undefined, input: { path?: string; baseRef?: string } = {}): Promise<string> {
    const current = workspace ?? (await this.controller.currentWorkspace());
    const pathspec = input.path ? this.controller.workspaces.normalizeWorkspaceRelativePath(input.path) : ".";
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

  async gitHeadSha(workspace: Workspace): Promise<string> {
    const result = await execa("git", ["rev-parse", "HEAD"], { cwd: workspace.repoPath, reject: false });
    return result.exitCode === 0 ? result.stdout.trim() : "";
  }

  public async gitCurrentBranch(workspace: Workspace): Promise<string | undefined> {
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

  // --- Helper Functions ---

  normalizeGithubFullName(input: string): string {
    const value = input.trim().replace(/^https:\/\/github\.com\//, "").replace(/\.git$/, "").replace(/^\/+|\/+$/g, "");
    const match = value.match(/^([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+)$/);
    if (!match) throw new PolicyDeniedError("GitHub repo fullName must look like owner/repo.");
    return `${match[1]}/${match[2]}`;
  }

  normalizeGitCloneUrl(input: string): string {
    const value = input.trim();
    if (!value) throw new PolicyDeniedError("Git clone URL cannot be empty.");
    if (/^https:\/\/github\.com\/[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+(?:\.git)?$/.test(value)) {
      return value.endsWith(".git") ? value : `${value}.git`;
    }
    if (/^(file:\/\/|\/|\.\.?\/)/.test(value)) return value;
    throw new PolicyDeniedError("Git clone URL must be a github.com HTTPS URL or a local/file URL managed by the runtime.");
  }

  normalizePrBranchName(input: string, workspaceId: string): string {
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

  normalizeTargetBranch(input: string): string {
    const branch = input.trim().replace(/^refs\/heads\//, "");
    assertSafeGitRef(branch);
    return branch;
  }

  normalizePrivateKey(input: string): string | undefined {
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

  workspaceWorkBranch(workspace: Workspace, targetBranch: string): string {
    const branch = `vynodea/work/${this.controller.workspaces.slugify(targetBranch) || "branch"}-${workspace.id.replace(/^ws_/, "")}`;
    assertSafeGitRef(branch);
    return branch;
  }

  base64UrlJson(input: Record<string, unknown>): string {
    return Buffer.from(JSON.stringify(input)).toString("base64url");
  }

  async githubJson(
    apiBaseUrl: string,
    pathName: string,
    input: { method: "POST" | "GET"; token: string; body?: Record<string, unknown> }
  ): Promise<any> {
    const url = new URL(pathName, apiBaseUrl);
    const response = await fetch(url, {
      method: input.method,
      headers: {
        accept: "application/vnd.github+json",
        authorization: `Bearer ${input.token}`,
        "user-agent": "vynodea-runtime",
        "x-github-api-version": "2022-11-28",
        ...(input.body ? { "content-type": "application/json" } : {})
      },
      body: input.body ? JSON.stringify(input.body) : undefined,
      signal: AbortSignal.timeout(15_000)
    });
    const body = await responseJson(response);
    if (!response.ok) {
      const detail = typeof body.message === "string" ? body.message : `HTTP ${response.status}`;
      throw new PolicyDeniedError(`GitHub API error: ${detail}`);
    }
    return body;
  }

  async withGitAskpass<T>(runtimeDir: string, authToken: string | undefined, fn: (env: NodeJS.ProcessEnv) => Promise<T>): Promise<T> {
    if (!authToken) return fn(process.env);
    const askpassDir = path.join(runtimeDir, ".runtime", "git-askpass");
    await fs.mkdir(askpassDir, { recursive: true });
    const scriptPath = path.join(askpassDir, `askpass-${crypto.randomUUID().replaceAll("-", "").slice(0, 8)}.sh`);
    await fs.writeFile(scriptPath, `#!/bin/sh\necho "${authToken.replace(/"/g, '\\"')}"\n`, { mode: 0o700 });
    try {
      return await fn({
        ...process.env,
        GIT_ASKPASS: scriptPath,
        GIT_TERMINAL_PROMPT: "0"
      });
    } finally {
      await fs.rm(scriptPath, { force: true });
    }
  }

  async removeGitRemotesAndTrackingRefs(repoPath: string): Promise<void> {
    const remotes = await execa("git", ["remote"], { cwd: repoPath, reject: false })
      .then((r) => r.stdout.split("\n").map((line) => line.trim()).filter(Boolean))
      .catch(() => []);
    for (const remote of remotes) {
      await execa("git", ["remote", "remove", remote], { cwd: repoPath, reject: false });
    }
    const refs = await execa("git", ["for-each-ref", "--format=%(refname)", "refs/remotes/"], { cwd: repoPath, reject: false })
      .then((r) => r.stdout.split("\n").map((line) => line.trim()).filter(Boolean))
      .catch(() => []);
    for (const ref of refs) {
      await execa("git", ["update-ref", "-d", ref], { cwd: repoPath, reject: false });
    }
  }

  async gitRevParseMirror(mirrorPath: string, branch: string): Promise<string> {
    const result = await execa("git", ["rev-parse", `--verify`, `refs/heads/${branch}`], { cwd: mirrorPath, reject: false });
    return result.exitCode === 0 ? result.stdout.trim() : "";
  }

  async runtimeArtifactPaths(repoPath: string): Promise<string[]> {
    const paths: string[] = [];
    for (const artifact of RUNTIME_ARTIFACT_PATHS) {
      const exists = await fs.stat(path.join(repoPath, artifact)).then(() => true).catch(() => false);
      if (exists) paths.push(artifact);
    }
    return paths;
  }

  async runtimeArtifactStatusPaths(repoPath: string): Promise<string[]> {
    return (await this.gitStatusNames(repoPath, true)).filter((p) => this.isRuntimeArtifactPath(p));
  }

  async runtimeArtifactsAreIgnored(repoPath: string): Promise<boolean> {
    const result = await execa("git", ["check-ignore", "-q", "--", ".runtime"], { cwd: repoPath, reject: false });
    return result.exitCode === 0;
  }

  async gitStatusNames(repoPath: string, untracked: boolean, mode?: "--cached"): Promise<string[]> {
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

  async gitAheadBehind(repoPath: string, baseRef: string, headRef: string): Promise<{ aheadBy: number; behindBy: number }> {
    const result = await execa("git", ["rev-list", "--left-right", "--count", `${baseRef}...${headRef}`], { cwd: repoPath, reject: false });
    if (result.exitCode !== 0) return { aheadBy: 0, behindBy: 0 };
    const [behindRaw, aheadRaw] = result.stdout.trim().split(/\s+/);
    return { aheadBy: Number(aheadRaw || 0), behindBy: Number(behindRaw || 0) };
  }

  async gitStashListForRepo(repoPath: string): Promise<Array<{ ref: string; message: string }>> {
    const result = await execa("git", ["stash", "list", "--format=%gd%x1f%s"], { cwd: repoPath, reject: false });
    if (result.exitCode !== 0 || !result.stdout.trim()) return [];
    return result.stdout.split("\n").filter(Boolean).map((line) => {
      const [ref, message] = line.split("\x1f");
      return { ref, message };
    });
  }

  recommendedSourceAction(input: { workspaceSource: boolean; uncommittedTrackedFiles: string[]; untrackedFiles: string[]; stashes: Array<{ ref: string; message: string }>; aheadBy: number; behindBy: number }): string {
    if (!input.workspaceSource) return "Link this workspace to a GitHub repository source before refreshing.";
    if (input.uncommittedTrackedFiles.length || input.untrackedFiles.length) return "Review local changes, then commit, stash, draft, discard, or refresh with an explicit localChanges mode.";
    if (input.behindBy > 0 && input.aheadBy > 0) return "Local and source both moved; inspect diff/log before refreshing.";
    if (input.behindBy > 0) return "Refresh workspace from the source branch.";
    if (input.aheadBy > 0) return "Create or update a PR draft for local commits.";
    if (input.stashes.length) return "Workspace is clean; review stashes if any are still needed.";
    return "Workspace is clean and aligned.";
  }

  commitPreflightSummary(input: { staged: string[]; skipped: string[] }): string {
    const skipped = input.skipped.length ? `\nSkipped runtime artifacts:\n${input.skipped.map((file) => `- ${file}`).join("\n")}` : "";
    return `About to commit ${input.staged.length} staged path${input.staged.length === 1 ? "" : "s"}:\n${input.staged.map((file) => `- ${file}`).join("\n")}${skipped}`;
  }

  diffPathNames(diff: string): string[] {
    const paths = new Set<string>();
    for (const line of diff.split("\n")) {
      const match = line.match(/^diff --git a\/(.+) b\/(.+)$/);
      if (match) paths.add(match[2]);
    }
    return [...paths];
  }

  generatedArtifactGroupsForPaths(paths: string[]): Array<{ source: string; artifacts: string[] }> {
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

  isRuntimeArtifactPath(filePath: string): boolean {
    const normalized = filePath.replace(/\\/g, "/");
    return normalized.split("/").some((segment) => RUNTIME_ARTIFACT_PATHS.includes(segment));
  }

  private async cloneMirror(cloneUrl: string, mirrorPath: string, authToken?: string): Promise<void> {
    await this.withGitAskpass(path.dirname(path.dirname(mirrorPath)), authToken, async (env) => {
      await execa("git", ["clone", "--mirror", cloneUrl, mirrorPath], { env });
    });
  }

  private async listRemoteBranches(cloneUrl: string, authToken?: string): Promise<Array<{ name: string; commitSha: string }>> {
    return this.withGitAskpass(path.join(this.controller.config.dataDir, "runtime"), authToken, async (env) => {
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
    await this.withGitAskpass(path.dirname(path.dirname(mirrorPath)), authToken, async (env) => {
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

  async initGit(repoPath: string): Promise<void> {
    const gitDir = path.join(repoPath, ".git");
    try {
      await fs.stat(gitDir);
    } catch {
      await execa("git", ["init"], { cwd: repoPath });
    }
  }

  private async githubPrivateKey(): Promise<string> {
    const appConfig = await this.githubAppConfig();
    if (appConfig.privateKey) {
      const normalized = this.normalizePrivateKey(appConfig.privateKey);
      if (!normalized) throw new PolicyDeniedError("GitHub App private key is empty. Paste a valid private key.");
      return normalized;
    }
    if (this.controller.config.githubAppPrivateKeyPath) {
      const fileKey = await fs.readFile(this.controller.config.githubAppPrivateKeyPath, "utf8");
      const normalized = this.normalizePrivateKey(fileKey);
      if (!normalized) throw new PolicyDeniedError("GitHub App private key file is empty. Update VYNODEA_GITHUB_APP_PRIVATE_KEY_PATH.");
      return normalized;
    }
    throw new PolicyDeniedError("GitHub App private key is required. Paste it in the GitHub screen.");
  }

  private createGithubAppJwtSafe(appId: string, privateKey: string): string {
    const normalized = this.normalizePrivateKey(privateKey);
    let key: ReturnType<typeof crypto.createPrivateKey>;
    try {
      key = crypto.createPrivateKey(normalized ?? privateKey);
    } catch (error) {
      throw new PolicyDeniedError("GitHub App private key could not be loaded. Use the generated private key from your GitHub App.");
    }
    const now = Math.floor(Date.now() / 1000);
    const header = this.base64UrlJson({ alg: "RS256", typ: "JWT" });
    const payload = this.base64UrlJson({
      iat: now - 60,
      exp: now + 9 * 60,
      iss: appId
    });
    const signingInput = `${header}.${payload}`;
    const signature = crypto.createSign("RSA-SHA256").update(signingInput).sign(key).toString("base64url");
    return `${signingInput}.${signature}`;
  }

  private async cloudGithubInstallationTokenForRepo(repoSource: GitHubRepoSource, purpose: "clone" | "pull_request"): Promise<string | undefined> {
    if (!repoSource.installationId) return undefined;
    const profile = await loadSavedCloudProfile(this.controller.config);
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
    const response = await this.githubJson(appConfig.apiBaseUrl, `/app/installations/${repoSource.installationId}/access_tokens`, {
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

  private async githubInstallationTokenForRepo(repoSource: GitHubRepoSource, purpose: "clone" | "pull_request"): Promise<string | undefined> {
    const appConfig = await this.githubAppConfig();
    if (appConfig.installationToken) return appConfig.installationToken;
    if (!repoSource.installationId) return undefined;
    if (!appConfig.appId) return this.cloudGithubInstallationTokenForRepo(repoSource, purpose);
    if (!appConfig.privateKey && !this.controller.config.githubAppPrivateKeyPath) return this.cloudGithubInstallationTokenForRepo(repoSource, purpose);
    return this.createGithubInstallationToken(repoSource, purpose);
  }
}

async function loadSavedCloudProfile(config: any): Promise<RuntimeCloudProfile | undefined> {
  const profilePath = path.join(config.dataDir, "profile.json");
  try {
    const raw = await fs.readFile(profilePath, "utf8");
    return JSON.parse(raw) as RuntimeCloudProfile;
  } catch {
    return undefined;
  }
}

function runtimeSlugFromPublicUrl(urlStr: string): string | null {
  try {
    const url = new URL(urlStr);
    const match = url.hostname.match(/^([a-z0-9-]+)\.vynodea\.app$/i);
    return match ? match[1] : null;
  } catch {
    return null;
  }
}

async function responseJson(response: Response): Promise<Record<string, unknown>> {
  try {
    return (await response.json()) as Record<string, unknown>;
  } catch {
    return {};
  }
}
