// SPDX-License-Identifier: Apache-2.0
import {
  type DeviceAccessMode,
  type GitHubRepoSource,
  type JsonObject,
  type PullRequestDraft,
  type RuntimeProviderName,
  type Workspace,
  type RuntimeState,
} from "@vynodea/shared";
import type { RuntimeController } from "../runtimeController.js";
import { AppTokenManager } from "./git/appToken.js";
import { RepoSourceManager } from "./git/repoSource.js";
import { PrDraftManager } from "./git/prDraft.js";
import { GitCommandManager } from "./git/command.js";
import { assertSafeGitRef } from "../helpers/sharedHelpers.js";
import { execa } from "execa";
import fs from "node:fs/promises";
import crypto from "node:crypto";
import path from "node:path";

export interface GitHubRuntimeStatus {
  enabled: boolean;
  mode: string;
  createsRemotePr: boolean;
  remoteCredentialsExposed: boolean;
  appConfigured: boolean;
  localConfigPresent: boolean;
  canSyncInstalledRepositories: boolean;
  syncInstalledRepositoriesUnavailableReason?: string;
  installUrl?: string;
  repoSources: number;
  preparedWorkspaces: number;
  branchPrefix: string;
  workspaceBranchPrefix: string;
}

export class GitManager {
  public readonly appToken: AppTokenManager;
  public readonly repoSource: RepoSourceManager;
  public readonly prDraft: PrDraftManager;
  public readonly command: GitCommandManager;

  constructor(private readonly controller: RuntimeController) {
    this.appToken = new AppTokenManager(controller);
    this.repoSource = new RepoSourceManager(controller);
    this.prDraft = new PrDraftManager(controller);
    this.command = new GitCommandManager(controller);
  }

  // --- GitHub App / Token Operations ---

  async githubAppConfig() {
    return this.appToken.githubAppConfig();
  }

  async saveGithubAppConfig(input: {
    appId?: string;
    privateKey?: string;
    privateKeyPath?: string;
    slug?: string;
    installationToken?: string;
  }) {
    return this.appToken.saveGithubAppConfig(input);
  }

  async testGithubAppConnection() {
    return this.appToken.testGithubAppConnection();
  }

  async githubPrivateKey() {
    return this.appToken.githubPrivateKey();
  }

  createGithubAppJwtSafe(appId: string, privateKey: string) {
    return this.appToken.createGithubAppJwtSafe(appId, privateKey);
  }

  async githubJson(
    apiBaseUrl: string,
    pathName: string,
    input: { method: "POST" | "GET"; token: string; body?: JsonObject }
  ) {
    return this.appToken.githubJson(apiBaseUrl, pathName, input);
  }

  async githubInstallationTokenForRepo(repoSource: GitHubRepoSource, purpose: "clone" | "pull_request") {
    return this.appToken.githubInstallationTokenForRepo(repoSource, purpose);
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

  // --- Repository Source Operations ---

  async githubStatus(): Promise<GitHubRuntimeStatus> {
    const state = await this.controller.store.read();
    const appConfig = await this.githubAppConfig();
    const hasAppId = Boolean(appConfig.appId);
    const hasPrivateKey = Boolean(appConfig.privateKey || appConfig.privateKeyPath);
    const hasAppCreds = Boolean(appConfig.installationToken || (hasAppId && hasPrivateKey));
    const localConfigPresent = Boolean(appConfig.installationToken || appConfig.appId || appConfig.privateKey || appConfig.privateKeyPath || appConfig.slug);
    const canSyncInstalledRepositories = hasAppId && hasPrivateKey;
    return {
      enabled: true,
      mode: "repo_sources_and_pr_drafts",
      createsRemotePr: hasAppCreds,
      remoteCredentialsExposed: false,
      appConfigured: hasAppCreds,
      localConfigPresent,
      canSyncInstalledRepositories,
      syncInstalledRepositoriesUnavailableReason: syncInstalledRepositoriesUnavailableReason({
        hasAppId,
        hasPrivateKey,
        canSyncInstalledRepositories
      }),
      installUrl: appConfig.slug ? `${appConfig.webBaseUrl}/apps/${appConfig.slug}/installations/new` : undefined,
      repoSources: state.githubRepoSources.length,
      preparedWorkspaces: state.gitWorkspaceSources.length,
      branchPrefix: "vynodea/",
      workspaceBranchPrefix: "vynodea/work/"
    };
  }

  async listGithubRepositories() {
    return this.repoSource.listGithubRepositories();
  }

  async listGithubBranches(input: { repoSourceId?: string; fullName?: string; authToken?: string }) {
    return this.repoSource.listGithubBranches(input);
  }

  async addGithubRepository(input: {
    fullName: string;
    cloneUrl?: string;
    defaultBranch?: string;
    targetBranch?: string;
    installationId?: string;
    visibility?: GitHubRepoSource["visibility"];
  }) {
    return this.repoSource.addGithubRepository(input);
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
  }) {
    return this.repoSource.prepareGithubWorkspace(input);
  }

  async refreshGithubWorkspace(input: { workspaceId?: string; authToken?: string; localChanges?: "fail" | "stash" | "discard" | "draft" } = {}) {
    return this.repoSource.refreshGithubWorkspace(input);
  }

  async listGithubAppRepositories() {
    return this.repoSource.listGithubAppRepositories();
  }

  async syncGithubAppRepositories() {
    return this.repoSource.syncGithubAppRepositories();
  }

  async removeGithubRepository(repoSourceId: string) {
    return this.repoSource.removeGithubRepository(repoSourceId);
  }

  normalizeTargetBranch(input: string): string {
    return this.repoSource.normalizeTargetBranch(input);
  }

  workspaceWorkBranch(workspace: Workspace, targetBranch: string): string {
    return this.repoSource.workspaceWorkBranch(workspace, targetBranch);
  }

  // --- PR Draft Operations ---

  async draftPullRequest(input: {
    workspaceId?: string;
    title: string;
    description: string;
    branchName?: string;
    targetBranch?: string;
    paths?: string[];
    sourceRepo?: string;
  }) {
    return this.prDraft.draftPullRequest(input);
  }

  async listPullRequestDrafts(input: { workspaceId?: string; all?: boolean } = {}) {
    return this.prDraft.listPullRequestDrafts(input);
  }

  async getPullRequestDraft(input: { draftId: string }) {
    return this.prDraft.getPullRequestDraft(input);
  }

  async updatePullRequestDraft(input: { draftId: string; title?: string; description?: string; branchName?: string; targetBranch?: string; paths?: string[] }) {
    return this.prDraft.updatePullRequestDraft(input);
  }

  async deletePullRequestDraft(input: { draftId: string }) {
    return this.prDraft.deletePullRequestDraft(input);
  }

  async publishPullRequestDraft(input: { draftId: string; installationToken?: string; githubDraft?: boolean }) {
    return this.prDraft.publishPullRequestDraft(input);
  }

  async createPullRequestDraft(input: {
    workspaceId: string;
    title: string;
    description?: string;
    branchName?: string;
    targetBranch?: string;
  }) {
    return this.prDraft.createPullRequestDraft(input);
  }

  // --- Local Git Commands / Status Operations ---

  async gitStatusForWorkspace(workspaceId: string) {
    return this.command.gitStatusForWorkspace(workspaceId);
  }

  async gitBranchForWorkspace(workspaceId: string) {
    return this.command.gitBranchForWorkspace(workspaceId);
  }

  async gitCommitForWorkspace(workspaceId: string, message: string, paths?: string[], includeUntracked?: boolean, forceRuntimeArtifacts?: boolean) {
    return this.command.gitCommitForWorkspace(workspaceId, message, paths, includeUntracked, forceRuntimeArtifacts);
  }

  async gitStatus(input: { workspaceId?: string } = {}) {
    return this.command.gitStatus(input);
  }

  async gitBranch(input: { workspaceId?: string } = {}) {
    return this.command.gitBranch(input);
  }

  async gitCheckout(input: { branch: string; create?: boolean; workspaceId?: string }) {
    return this.command.gitCheckout(input);
  }

  async gitCommit(input: { message: string; paths?: string[]; includeUntracked?: boolean; forceRuntimeArtifacts?: boolean; workspaceId?: string }) {
    return this.command.gitCommit(input);
  }

  async gitStash(input: { message?: string; includeUntracked?: boolean; workspaceId?: string } = {}) {
    return this.command.gitStash(input);
  }

  async gitStashList(input: { workspaceId?: string } = {}) {
    return this.command.gitStashList(input);
  }

  async gitStashShow(input: { ref?: string; maxBytes?: number; workspaceId?: string } = {}) {
    return this.command.gitStashShow(input);
  }

  async gitStashPop(input: { ref?: string; workspaceId?: string } = {}) {
    return this.command.gitStashPop(input);
  }

  async gitStashDrop(input: { ref?: string; workspaceId?: string } = {}) {
    return this.command.gitStashDrop(input);
  }

  async gitLog(input: { maxCount?: number; workspaceId?: string } = {}) {
    return this.command.gitLog(input);
  }

  async gitShow(input: { ref: string; maxBytes?: number; workspaceId?: string }) {
    return this.command.gitShow(input);
  }

  async gitRestore(input: { path: string; staged?: boolean; approvalId?: string; workspaceId?: string }) {
    return this.command.gitRestore(input);
  }

  async discardWorkspaceChanges(workspace: Workspace) {
    return this.command.discardWorkspaceChanges(workspace);
  }

  async gitDiff(workspace?: Workspace, input: { path?: string; baseRef?: string } = {}) {
    return this.command.gitDiff(workspace, input);
  }

  async gitHeadSha(workspace: Workspace) {
    return this.command.gitHeadSha(workspace);
  }

  async gitCurrentBranch(workspace: Workspace) {
    return this.command.gitCurrentBranch(workspace);
  }

  async gitHasCommit(workspace: Workspace, ref: string) {
    return this.command.gitHasCommit(workspace, ref);
  }

  async initGit(repoPath: string) {
    return this.command.initGit(repoPath);
  }

  assertSafeGitRef(ref: string) {
    assertSafeGitRef(ref);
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

  async runtimeArtifactStatusPaths(repoPath: string) {
    return this.command.runtimeArtifactStatusPaths(repoPath);
  }

  async gitRevParseMirror(mirrorPath: string, branch: string) {
    return this.repoSource.gitRevParseMirror(mirrorPath, branch);
  }

  async gitAheadBehind(repoPath: string, baseRef: string, headRef: string) {
    return this.command.gitAheadBehind(repoPath, baseRef, headRef);
  }

  async gitStatusNames(repoPath: string, untracked: boolean, mode?: "--cached") {
    return this.command.gitStatusNames(repoPath, untracked, mode);
  }

  async runtimeArtifactPaths(repoPath: string) {
    return this.command.runtimeArtifactPaths(repoPath);
  }

  async runtimeArtifactsAreIgnored(repoPath: string) {
    return this.command.runtimeArtifactsAreIgnored(repoPath);
  }

  generatedArtifactGroupsForPaths(paths: string[]) {
    return this.prDraft.generatedArtifactGroupsForPaths(paths);
  }

  recommendedSourceAction(input: {
    workspaceSource: boolean;
    uncommittedTrackedFiles: string[];
    untrackedFiles: string[];
    stashes: Array<{ ref: string; message: string }>;
    aheadBy: number;
    behindBy: number;
  }) {
    return this.command.recommendedSourceAction(input);
  }
}

function syncInstalledRepositoriesUnavailableReason(input: {
  hasAppId: boolean;
  hasPrivateKey: boolean;
  canSyncInstalledRepositories: boolean;
}): string | undefined {
  if (input.canSyncInstalledRepositories) return undefined;
  if (!input.hasAppId && !input.hasPrivateKey) return "Add the local GitHub App ID and private key before syncing installed repositories.";
  if (!input.hasAppId) return "Add the local GitHub App ID before syncing installed repositories.";
  return "Add the local GitHub App private key before syncing installed repositories.";
}
