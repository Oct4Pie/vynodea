// SPDX-License-Identifier: Apache-2.0
import fs from "node:fs/promises";
import crypto from "node:crypto";
import path from "node:path";
import { execa } from "execa";
import {
  type PullRequestDraft,
  type Workspace,
  type GitHubRepoSource,
  NotFoundError,
  PolicyDeniedError,
  type RuntimeState,
  type GitWorkspaceSource
} from "@vynodea/shared";
import type { RuntimeController } from "../../runtimeController.js";
import {
  gitIdentityEnv,
  ensureRuntimeGitExcludes,
  id
} from "../../helpers/sharedHelpers.js";

export class PrDraftManager {
  constructor(private readonly controller: RuntimeController) {}

  private findWorkspace(state: RuntimeState, workspaceId?: string): Workspace {
    if (!workspaceId) throw new PolicyDeniedError("workspaceId is required.");
    const workspace = state.workspaces.find((item) => item.id === workspaceId);
    if (!workspace) throw new NotFoundError("Workspace not found.");
    return workspace;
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
    const workspace = this.findWorkspace(state, input.workspaceId);
    await ensureRuntimeGitExcludes(workspace);
    const workspaceSource = state.gitWorkspaceSources.find((source) => source.workspaceId === workspace.id);
    const repoSource = workspaceSource ? state.githubRepoSources.find((source) => source.id === workspaceSource.repoSourceId) : undefined;
    const title = input.title.trim();
    if (!title) throw new PolicyDeniedError("PR draft title cannot be empty.");
    const branchName = this.normalizePrBranchName(input.branchName || title, workspace.id);
    const targetBranch = this.controller.git.normalizeTargetBranch(input.targetBranch ?? workspaceSource?.targetBranch ?? "main");
    const paths = input.paths?.length ? input.paths.map((p) => this.controller.workspaces.normalizeWorkspaceRelativePath(p)) : undefined;
    const baseSha = workspaceSource ? await this.draftBaseShaForWorkspace(workspace, workspaceSource) : await this.controller.git.gitHeadSha(workspace);
    const headSha = await this.controller.git.gitHeadSha(workspace);
    const workRef = await this.controller.git.gitCurrentBranch(workspace);
    const diff = await this.diffForDraft(workspace, paths, baseSha);
    const excludedPaths = (await this.controller.git.runtimeArtifactStatusPaths(workspace.repoPath)).filter((filePath) => !paths?.includes(filePath));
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
    const workspaceId = input.workspaceId;
    if (!workspaceId) throw new PolicyDeniedError("workspaceId is required.");
    return state.pullRequestDrafts.filter((draft) => draft.workspaceId === workspaceId);
  }

  async getPullRequestDraft(input: { draftId: string }): Promise<PullRequestDraft & { diff: string; warnings: string[]; lifecycleStatus: "local_draft" | "published"; includedPaths?: string[]; excludedPaths: string[]; headSha?: string }> {
    const state = await this.controller.store.read();
    const draft = state.pullRequestDrafts.find((item) => item.id === input.draftId);
    if (!draft) throw new NotFoundError(`PR draft not found: ${input.draftId}`);
    const diff = await fs.readFile(draft.diffPath, "utf8").catch(() => "");
    const workspace = state.workspaces.find((item) => item.id === draft.workspaceId);
    if (workspace) await ensureRuntimeGitExcludes(workspace);
    const excludedPaths = workspace ? await this.controller.git.runtimeArtifactStatusPaths(workspace.repoPath) : [];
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
    await ensureRuntimeGitExcludes(workspace);
    if (input.title !== undefined) {
      const title = input.title.trim();
      if (!title) throw new PolicyDeniedError("PR draft title cannot be empty.");
      draft.title = title;
    }
    if (input.description !== undefined) draft.description = input.description.trim();
    if (input.branchName !== undefined) draft.branchName = this.normalizePrBranchName(input.branchName || draft.title, workspace.id);
    if (input.targetBranch !== undefined) draft.targetBranch = this.controller.git.normalizeTargetBranch(input.targetBranch);
    if (input.paths !== undefined) draft.paths = input.paths.length ? input.paths.map((p) => this.controller.workspaces.normalizeWorkspaceRelativePath(p)) : undefined;
    const diff = await this.diffForDraft(workspace, draft.paths, draft.baseSha);
    await fs.mkdir(path.dirname(draft.diffPath), { recursive: true });
    await fs.writeFile(draft.diffPath, diff, "utf8");
    const diffPaths = this.diffPathNames(diff);
    const excludedPaths = (await this.controller.git.runtimeArtifactStatusPaths(workspace.repoPath)).filter((filePath) => !draft.paths?.includes(filePath));
    const generatedArtifactGroups = this.generatedArtifactGroupsForPaths(diffPaths);
    draft.generatedArtifactGroups = generatedArtifactGroups.length ? generatedArtifactGroups : undefined;
    draft.updatedAt = new Date().toISOString();
    await this.controller.store.write(state);
    const headSha = await this.controller.git.gitHeadSha(workspace);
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
    if (workspace.folderPath) throw new PolicyDeniedError("Vynodea never pushes from an opened folder. Push it yourself.");
    const workspaceSource = state.gitWorkspaceSources.find((source) => source.workspaceId === workspace.id);
    if (!workspaceSource) throw new PolicyDeniedError("Only workspaces linked to a GitHub repo can publish PR drafts.");
    const repoSource = state.githubRepoSources.find((source) => source.id === workspaceSource.repoSourceId);
    if (!repoSource) throw new NotFoundError("GitHub repo source not found for PR draft.");
    const diff = await fs.readFile(draft.diffPath, "utf8").catch(() => "");
    if (!diff.trim()) {
      throw new PolicyDeniedError("This PR draft has no changes to publish.");
    }

    const token = input.installationToken ?? (await this.controller.git.githubInstallationTokenForRepo(repoSource, "pull_request"));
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
      await this.controller.git.withGitAskpass(publishDir, token, async (env: NodeJS.ProcessEnv) => {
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

  private async createGithubPullRequest(
    repoSource: GitHubRepoSource,
    token: string,
    input: { title: string; body: string; head: string; base: string; draft: boolean }
  ): Promise<{ url: string; number: number }> {
    const response = (await this.controller.git.githubJson(this.controller.config.githubApiBaseUrl, `/repos/${repoSource.owner}/${repoSource.repo}/pulls`, {
      method: "POST",
      token,
      body: {
        title: input.title,
        body: input.body,
        head: input.head,
        base: input.base,
        draft: input.draft
      }
    })) as { html_url?: string; number?: number };
    if (typeof response.html_url !== "string" || typeof response.number !== "number") {
      throw new PolicyDeniedError("GitHub did not return a valid pull request link.");
    }
    return { url: response.html_url, number: response.number };
  }

  private async draftBaseShaForWorkspace(workspace: Workspace, workspaceSource: GitWorkspaceSource): Promise<string> {
    for (const candidate of [workspaceSource.sourceHeadSha, workspaceSource.baseSha]) {
      if (candidate && (await this.controller.git.gitHasCommit(workspace, candidate))) return candidate;
    }
    throw new PolicyDeniedError("The workspace source base is missing from the local checkout. Refresh or recreate the GitHub-backed workspace before drafting a PR.");
  }

  private async diffForDraft(workspace: Workspace, paths?: string[], baseRef?: string): Promise<string> {
    if (!paths?.length) return this.controller.git.gitDiff(workspace, { baseRef });
    const chunks: string[] = [];
    for (const filePath of paths) {
      chunks.push(await this.controller.git.gitDiff(workspace, { path: filePath, baseRef }));
    }
    return chunks.filter(Boolean).join("\n");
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
    this.controller.git.assertSafeGitRef(branch);
    return branch;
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
}
