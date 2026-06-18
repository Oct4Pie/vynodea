// SPDX-License-Identifier: Apache-2.0
import fs from "node:fs/promises";
import path from "node:path";
import { execa } from "execa";
import {
  type DeviceAccessMode,
  type GitHubRepoSource,
  type GitWorkspaceSource,
  type RuntimeProviderName,
  type Workspace,
  NotFoundError,
  PolicyDeniedError,
  type RuntimeState
} from "@vynodea/shared";
import type { RuntimeController } from "../../runtimeController.js";
import {
  usesHttpGitRemote,
  id,
  ensureRuntimeGitExcludes,
  ensurePackageManagerShims,
  isGitClean,
  assertGitClean,
  runtimeProfileFingerprint
} from "../../helpers/sharedHelpers.js";

export class RepoSourceManager {
  constructor(private readonly controller: RuntimeController) {}

  private findWorkspace(state: RuntimeState, workspaceId?: string): Workspace {
    if (!workspaceId) throw new PolicyDeniedError("workspaceId is required.");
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
    const authToken = input.authToken ?? (usesHttpGitRemote(source.cloneUrl) ? await this.controller.git.githubInstallationTokenForRepo(source, "clone") : undefined);
    return {
      repoSourceId: source.id,
      fullName: source.fullName,
      defaultBranch: source.targetBranch || source.defaultBranch,
      readOnly: true,
      branches: await this.listRemoteBranches(source.cloneUrl, authToken)
    };
  }

  async refreshGithubWorkspace(input: { workspaceId?: string; authToken?: string; localChanges?: "fail" | "stash" | "discard" | "draft" } = {}): Promise<Workspace & { refreshed: boolean; sourceHeadSha: string; localChangesAction?: string; stashRef?: string; draftId?: string }> {
    const state = await this.controller.store.read();
    const workspace = this.findWorkspace(state, input.workspaceId);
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
          const stashed = await this.controller.git.gitStash({ message: `vynodea refresh ${new Date().toISOString()}`, includeUntracked: true, workspaceId: workspace.id });
          stashRef = stashed.ref;
          localChangesAction = "stashed";
          break;
        }
        case "draft": {
          const draft = await this.controller.git.draftPullRequest({
            workspaceId: workspace.id,
            title: `Refresh backup for ${workspace.name}`,
            description: "Automatically captured before refreshing the GitHub-backed workspace."
          });
          draftId = draft.id;
          await this.controller.git.discardWorkspaceChanges(workspace);
          localChangesAction = "drafted";
          break;
        }
        case "discard":
          await this.controller.git.discardWorkspaceChanges(workspace);
          localChangesAction = "discarded";
          break;
      }
    }
    const authToken = input.authToken ?? (usesHttpGitRemote(source.cloneUrl) ? await this.controller.git.githubInstallationTokenForRepo(source, "clone") : undefined);
    await this.refreshMirror(source.cloneUrl, workspaceSource.mirrorPath, authToken);
    const sourceHeadSha = await this.gitRevParseMirror(workspaceSource.mirrorPath, workspaceSource.targetBranch);
    const currentSha = await this.controller.git.gitHeadSha(workspace);
    let refreshed = false;
    if (sourceHeadSha !== currentSha) {
      const tempRef = `refs/vynodea/source/${workspaceSource.targetBranch.replace(/[^a-zA-Z0-9._/-]+/g, "-")}`;
      await execa("git", ["fetch", workspaceSource.mirrorPath, `refs/heads/${workspaceSource.targetBranch}:${tempRef}`], { cwd: workspace.repoPath });
      await execa("git", ["reset", "--hard", sourceHeadSha], { cwd: workspace.repoPath });
      await execa("git", ["update-ref", "-d", tempRef], { cwd: workspace.repoPath, reject: false });
      await this.controller.git.removeGitRemotesAndTrackingRefs(workspace.repoPath);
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
    runtimeProvider?: RuntimeProviderName;
    deviceAccessMode?: DeviceAccessMode;
  }): Promise<Workspace> {
    const state = await this.controller.store.read();
    const source = this.findGithubSource(state, input.repoSourceId, input.fullName);
    const targetBranch = this.normalizeTargetBranch(input.targetBranch ?? source.targetBranch ?? source.defaultBranch);
    const existingWorkspaceSource = state.gitWorkspaceSources.find((item) => item.repoSourceId === source.id && item.targetBranch === targetBranch);
    const existingWorkspace = existingWorkspaceSource ? state.workspaces.find((workspace) => workspace.id === existingWorkspaceSource.workspaceId) : undefined;
    if (existingWorkspace) {
      const now = new Date().toISOString();
      existingWorkspace.lastUsedAt = now;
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
      authToken: input.authToken,
      runtimeProvider: input.runtimeProvider ?? "docker",
      deviceAccessMode: input.deviceAccessMode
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
    runtimeProvider: RuntimeProviderName;
    deviceAccessMode?: DeviceAccessMode;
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
      runtimeProvider: input.runtimeProvider,
      rootPath,
      repoPath,
      status: "created",
      createdAt: now,
      lastUsedAt: now,
      networkPolicy: "dev",
      ...(input.runtimeProvider === "device"
        ? { deviceAccessMode: input.deviceAccessMode ?? "sandboxed" }
        : { containerName: `vynodea_${workspaceId}_dev`, networkName: `vynodea_${workspaceId}` })
    };

    await fs.mkdir(path.join(rootPath, ".runtime", "logs"), { recursive: true });
    await fs.mkdir(path.dirname(mirrorPath), { recursive: true });
    try {
      const authToken = input.authToken ?? (usesHttpGitRemote(source.cloneUrl) ? await this.controller.git.githubInstallationTokenForRepo(source, "clone") : undefined);
      await this.cloneMirror(source.cloneUrl, mirrorPath, authToken);
      await this.cloneWorktreeFromMirror({ mirrorPath, repoPath, targetBranch });
      await ensureRuntimeGitExcludes(repoPath);
      await ensurePackageManagerShims(repoPath);
      const workBranch = this.workspaceWorkBranch(workspace, targetBranch);
      await execa("git", ["branch", "-m", workBranch], { cwd: repoPath });
      await this.controller.git.removeGitRemotesAndTrackingRefs(repoPath);
      const baseSha = await this.controller.git.gitHeadSha(workspace);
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
      await this.controller.provider.createWorkspace(workspace);
      workspace.runtimeProfileAppliedFingerprint = runtimeProfileFingerprint(workspace);
      state.workspaces.push(workspace);
      state.gitWorkspaceSources.push(workspaceSource);
      await this.controller.store.write(state);
      this.controller.logger.info("GitHub workspace prepared", { workspaceId: workspace.id, repoSourceId: source.id, targetBranch, workBranch });
      return this.controller.workspaces.attachWorkspaceSource(workspace, state);
    } catch (error) {
      await fs.rm(rootPath, { recursive: true, force: true });
      state.workspaces = state.workspaces.filter((item) => item.id !== workspace.id);
      state.gitWorkspaceSources = state.gitWorkspaceSources.filter((item) => item.workspaceId !== workspace.id);
      source.status = "error";
      source.lastError = error instanceof Error ? error.message : String(error);
      source.updatedAt = new Date().toISOString();
      await this.controller.store.write(state);
      throw error;
    }
  }

  async listGithubAppRepositories(): Promise<Array<{ fullName: string; cloneUrl: string; defaultBranch: string; installationId: string; private: boolean }>> {
    const appConfig = await this.controller.git.githubAppConfig();
    if (!appConfig.appId) throw new PolicyDeniedError("GitHub App is not configured. Add your App ID and private key in the GitHub screen.");
    const privateKey = await this.controller.git.githubPrivateKey();
    const jwt = this.controller.git.createGithubAppJwtSafe(appConfig.appId, privateKey);

    const installations = parseGithubInstallations(await this.controller.git.githubJson(appConfig.apiBaseUrl, "/app/installations", { method: "GET", token: jwt }));
    const repos: Array<{ fullName: string; cloneUrl: string; defaultBranch: string; installationId: string; private: boolean }> = [];

    for (const inst of installations ?? []) {
      const instToken = stringField(await this.controller.git.githubJson(appConfig.apiBaseUrl, `/app/installations/${inst.id}/access_tokens`, {
        method: "POST",
        token: jwt,
        body: { permissions: { contents: "read", metadata: "read" } }
      }), "token");
      if (!instToken) continue;

      let page = 1;
      while (true) {
        const pageRepos = parseGithubRepositories(await this.controller.git.githubJson(
          appConfig.apiBaseUrl,
          `/installation/repositories?per_page=100&page=${page}`,
          { method: "GET", token: instToken }
        ));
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

  async syncGithubAppRepositories(): Promise<{ synced: number; repositories: GitHubRepoSource[] }> {
    const repositories: GitHubRepoSource[] = [];
    for (const repo of await this.listGithubAppRepositories()) {
      repositories.push(
        await this.addGithubRepository({
          fullName: repo.fullName,
          cloneUrl: repo.cloneUrl,
          defaultBranch: repo.defaultBranch,
          installationId: repo.installationId,
          visibility: repo.private ? "private" : "public"
        })
      );
    }
    return { synced: repositories.length, repositories };
  }

  async removeGithubRepository(repoSourceId: string): Promise<void> {
    const state = await this.controller.store.read();
    const index = state.githubRepoSources.findIndex((s) => s.id === repoSourceId);
    if (index === -1) throw new NotFoundError("GitHub repo source not found.");
    state.githubRepoSources.splice(index, 1);
    await this.controller.store.write(state);
    this.controller.logger.info("GitHub repo source removed", { repoSourceId });
  }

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

  normalizeTargetBranch(input: string): string {
    const branch = input.trim().replace(/^refs\/heads\//, "");
    this.controller.git.assertSafeGitRef(branch);
    return branch;
  }

  workspaceWorkBranch(workspace: Workspace, targetBranch: string): string {
    const branch = `vynodea/work/${this.controller.workspaces.slugify(targetBranch) || "branch"}-${workspace.id.replace(/^ws_/, "")}`;
    this.controller.git.assertSafeGitRef(branch);
    return branch;
  }

  private async cloneMirror(cloneUrl: string, mirrorPath: string, authToken?: string): Promise<void> {
    await this.controller.git.withGitAskpass(path.dirname(path.dirname(mirrorPath)), authToken, async (env: NodeJS.ProcessEnv) => {
      await execa("git", ["clone", "--mirror", cloneUrl, mirrorPath], { env });
    });
  }

  private async listRemoteBranches(cloneUrl: string, authToken?: string): Promise<Array<{ name: string; commitSha: string }>> {
    return this.controller.git.withGitAskpass(path.join(this.controller.config.dataDir, "runtime"), authToken, async (env: NodeJS.ProcessEnv) => {
      const result = await execa("git", ["ls-remote", "--heads", cloneUrl], { env });
      return result.stdout
        .split("\n")
        .map((line: string) => line.trim())
        .filter(Boolean)
        .map((line: string) => {
          const [commitSha, ref] = line.split(/\s+/u);
          return { name: ref.replace(/^refs\/heads\//u, ""), commitSha };
        })
        .filter((branch) => branch.name && branch.commitSha)
        .sort((left, right) => left.name.localeCompare(right.name));
    });
  }

  async refreshMirror(cloneUrl: string, mirrorPath: string, authToken?: string): Promise<void> {
    await this.controller.git.withGitAskpass(path.dirname(path.dirname(mirrorPath)), authToken, async (env: NodeJS.ProcessEnv) => {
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

  async gitRevParseMirror(mirrorPath: string, branch: string): Promise<string> {
    const result = await execa("git", ["rev-parse", `--verify`, `refs/heads/${branch}`], { cwd: mirrorPath, reject: false });
    return result.exitCode === 0 ? result.stdout.trim() : "";
  }
}

function parseGithubInstallations(input: unknown): Array<{ id: number }> {
  if (!Array.isArray(input)) return [];
  return input
    .map((item) => {
      const id = numberField(item, "id");
      return id === undefined ? undefined : { id };
    })
    .filter((item) => item !== undefined);
}

function parseGithubRepositories(input: unknown): Array<{ full_name: string; clone_url: string; default_branch: string; private: boolean }> {
  const repositories = Array.isArray(input) ? input : objectField(input, "repositories");
  if (!Array.isArray(repositories)) return [];
  return repositories
    .map((item) => {
      const fullName = stringField(item, "full_name");
      const cloneUrl = stringField(item, "clone_url");
      const defaultBranch = stringField(item, "default_branch");
      if (!fullName || !cloneUrl || !defaultBranch) return undefined;
      return {
        full_name: fullName,
        clone_url: cloneUrl,
        default_branch: defaultBranch,
        private: booleanField(item, "private") ?? false
      };
    })
    .filter((item) => item !== undefined);
}

function objectField(input: unknown, key: string): unknown {
  return typeof input === "object" && input !== null && key in input ? Reflect.get(input, key) : undefined;
}

function stringField(input: unknown, key: string): string | undefined {
  const value = objectField(input, key);
  return typeof value === "string" ? value : undefined;
}

function numberField(input: unknown, key: string): number | undefined {
  const value = objectField(input, key);
  return typeof value === "number" ? value : undefined;
}

function booleanField(input: unknown, key: string): boolean | undefined {
  const value = objectField(input, key);
  return typeof value === "boolean" ? value : undefined;
}
