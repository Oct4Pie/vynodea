import fs from "node:fs/promises";
import path from "node:path";
import { execa } from "execa";
import {
  type Workspace,
  type RuntimeState,
  NotFoundError,
  PolicyDeniedError,
  RuntimeError
} from "@vynodea/shared";
import type { RuntimeController } from "../../runtimeController.js";
import {
  assertSafeGitRef,
  assertSafeGitStashRef,
  isDefaultIgnoredPath,
  gitIdentityEnv,
  ensureRuntimeGitExcludes
} from "../../helpers/sharedHelpers.js";
import { headBytes } from "../../helpers/text.js";

const RUNTIME_ARTIFACT_PATHS = [".runtime", ".vynodea", ".npm-cache", ".pnpm-home", ".yarn-cache", ".pip-cache", ".uv-cache", ".cargo-home", ".go-cache"];

export class GitCommandManager {
  constructor(private readonly controller: RuntimeController) {}

  private findWorkspace(state: RuntimeState, workspaceId?: string): Workspace {
    if (!workspaceId) throw new PolicyDeniedError("workspaceId is required.");
    const workspace = state.workspaces.find((item) => item.id === workspaceId);
    if (!workspace) throw new NotFoundError("Workspace not found.");
    return workspace;
  }

  async gitStatusForWorkspace(workspaceId: string): Promise<string> {
    const state = await this.controller.store.read();
    const workspace = this.findWorkspace(state, workspaceId);
    await ensureRuntimeGitExcludes(workspace);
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
    this.controller.permissions.assertWritable(workspace);
    await this.controller.checkpoints.beforeWrite(workspace);
    await this.stageForCommit(workspace, { paths, includeUntracked, forceRuntimeArtifacts });
    const result = await execa("git", ["commit", "-m", message], { cwd: workspace.repoPath, env: gitIdentityEnv() });
    return result.stdout;
  }

  private async workspace(workspaceId?: string): Promise<Workspace> {
    const state = await this.controller.store.read();
    if (!workspaceId) throw new PolicyDeniedError("workspaceId is required.");
    return this.findWorkspace(state, workspaceId);
  }

  async gitStatus(input: { workspaceId?: string } = {}): Promise<string> {
    const workspace = await this.workspace(input.workspaceId);
    await ensureRuntimeGitExcludes(workspace);
    const result = await execa("git", ["status", "--short"], { cwd: workspace.repoPath, reject: false });
    return result.stdout;
  }

  async gitBranch(input: { workspaceId?: string } = {}): Promise<{ current: string | null; branches: string[]; detached: boolean }> {
    const workspace = await this.workspace(input.workspaceId);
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

  async gitCheckout(input: { branch: string; create?: boolean; workspaceId?: string }): Promise<string> {
    assertSafeGitRef(input.branch);
    const workspace = await this.workspace(input.workspaceId);
    this.controller.permissions.assertWritable(workspace);
    await this.controller.checkpoints.beforeWrite(workspace);
    const args = input.create ? ["checkout", "-b", input.branch] : ["checkout", input.branch];
    const result = await execa("git", args, { cwd: workspace.repoPath, reject: false });
    if (result.exitCode !== 0) throw gitFailure("git checkout", result.stderr || result.stdout);
    return result.stdout || result.stderr;
  }

  async gitCommit(input: { message: string; paths?: string[]; includeUntracked?: boolean; forceRuntimeArtifacts?: boolean; workspaceId?: string }): Promise<string> {
    const workspace = await this.workspace(input.workspaceId);
    this.controller.permissions.assertWritable(workspace);
    if (!input.message.trim()) throw new PolicyDeniedError("Please enter a commit message.");
    await this.controller.checkpoints.beforeWrite(workspace);
    const preflight = await this.stageForCommit(workspace, input);
    const result = await execa("git", ["commit", "-m", input.message], {
      cwd: workspace.repoPath,
      reject: false,
      env: gitIdentityEnv()
    });
    if (result.exitCode !== 0) throw gitFailure("git commit", result.stderr || result.stdout);
    return [this.commitPreflightSummary(preflight), result.stdout || result.stderr].filter(Boolean).join("\n\n");
  }

  async stageForCommit(workspace: Workspace, input: { paths?: string[]; includeUntracked?: boolean; forceRuntimeArtifacts?: boolean }): Promise<{ staged: string[]; skipped: string[] }> {
    await ensureRuntimeGitExcludes(workspace);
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
    const workspace = this.findWorkspace(state, input.workspaceId);
    this.controller.permissions.assertWritable(workspace);
    await this.controller.checkpoints.beforeWrite(workspace);
    const message = input.message?.trim() || `vynodea stash ${new Date().toISOString()}`;
    const args = ["stash", "push", ...(input.includeUntracked ? ["-u"] : []), "-m", message];
    const result = await execa("git", args, { cwd: workspace.repoPath, reject: false });
    if (result.exitCode !== 0) throw gitFailure("git stash", result.stderr || result.stdout);
    const [stash] = await this.gitStashListForRepo(workspace.repoPath);
    if (!stash) throw new RuntimeError(result.stdout || "No local changes were available to stash.", "GIT", 400);
    return { ...stash, stdout: result.stdout };
  }

  async gitStashList(input: { workspaceId?: string } = {}): Promise<Array<{ ref: string; message: string }>> {
    const state = await this.controller.store.read();
    const workspace = this.findWorkspace(state, input.workspaceId);
    return this.gitStashListForRepo(workspace.repoPath);
  }

  async gitStashShow(input: { ref?: string; maxBytes?: number; workspaceId?: string } = {}): Promise<string> {
    const state = await this.controller.store.read();
    const workspace = this.findWorkspace(state, input.workspaceId);
    const ref = input.ref ?? "stash@{0}";
    assertSafeGitStashRef(ref);
    const result = await execa("git", ["stash", "show", "--include-untracked", "--patch", "--stat", ref], { cwd: workspace.repoPath, reject: false });
    if (result.exitCode !== 0) throw gitFailure("git stash show", result.stderr || result.stdout);
    return limitBytes(result.stdout, input.maxBytes);
  }

  async gitStashPop(input: { ref?: string; approvalId?: string; workspaceId?: string } = {}): Promise<string> {
    const state = await this.controller.store.read();
    const workspace = this.findWorkspace(state, input.workspaceId);
    this.controller.permissions.assertWritable(workspace);
    const ref = input.ref ?? "stash@{0}";
    assertSafeGitStashRef(ref);
    await this.controller.approval.gate({ approvalId: input.approvalId, action: "git.stash_pop", risk: "high", workspaceId: workspace.id, request: { ref } });
    await this.controller.checkpoints.beforeWrite(workspace);
    const result = await execa("git", ["stash", "pop", ref], { cwd: workspace.repoPath, reject: false });
    if (result.exitCode !== 0) throw gitFailure("git stash pop", result.stderr || result.stdout);
    return result.stdout || result.stderr;
  }

  async gitStashDrop(input: { ref?: string; approvalId?: string; workspaceId?: string } = {}): Promise<string> {
    const state = await this.controller.store.read();
    const workspace = this.findWorkspace(state, input.workspaceId);
    this.controller.permissions.assertWritable(workspace);
    const ref = input.ref ?? "stash@{0}";
    assertSafeGitStashRef(ref);
    await this.controller.approval.gate({ approvalId: input.approvalId, action: "git.stash_drop", risk: "high", workspaceId: workspace.id, request: { ref } });
    await this.controller.checkpoints.beforeWrite(workspace);
    const result = await execa("git", ["stash", "drop", ref], { cwd: workspace.repoPath, reject: false });
    if (result.exitCode !== 0) throw gitFailure("git stash drop", result.stderr || result.stdout);
    return result.stdout || result.stderr;
  }

  async gitLog(input: { maxCount?: number; workspaceId?: string } = {}): Promise<Array<{ sha: string; subject: string; author: string; date: string }>> {
    const workspace = await this.workspace(input.workspaceId);
    const maxCount = Math.min(Math.max(input.maxCount ?? 10, 1), 100);
    const result = await execa("git", ["log", `--max-count=${maxCount}`, "--format=%H%x1f%s%x1f%an%x1f%cI"], { cwd: workspace.repoPath, reject: false });
    if (result.exitCode !== 0 && /does not have any commits yet/u.test(result.stderr)) return [];
    if (result.exitCode !== 0) throw gitFailure("git log", result.stderr);
    return result.stdout
      .split("\n")
      .filter(Boolean)
      .map((line) => {
        const [sha, subject, author, date] = line.split("\x1f");
        return { sha, subject, author, date };
      });
  }

  async gitShow(input: { ref: string; maxBytes?: number; workspaceId?: string }): Promise<string> {
    const workspace = await this.workspace(input.workspaceId);
    assertSafeGitRef(input.ref);
    const result = await execa("git", ["show", "--stat", "--patch", input.ref], { cwd: workspace.repoPath, reject: false });
    if (result.exitCode !== 0) throw gitFailure("git show", result.stderr || result.stdout);
    return limitBytes(result.stdout, input.maxBytes);
  }

  async gitRestore(input: { path: string; staged?: boolean; approvalId?: string; workspaceId?: string }): Promise<string> {
    const workspace = await this.workspace(input.workspaceId);
    this.controller.permissions.assertWritable(workspace);
    await this.controller.workspaces.resolveWorkspacePath(workspace.repoPath, input.path, { mustExist: true });
    await this.controller.approval.gate({
      approvalId: input.approvalId,
      action: "git.restore",
      risk: "high",
      workspaceId: workspace.id,
      request: { path: input.path, staged: input.staged ?? false }
    });
    await this.controller.checkpoints.beforeWrite(workspace);
    const before = await this.gitDiff(workspace);
    const args = input.staged ? ["restore", "--staged", "--", input.path] : ["restore", "--", input.path];
    const result = await execa("git", args, { cwd: workspace.repoPath, reject: false });
    if (result.exitCode !== 0) throw gitFailure("git restore", result.stderr || result.stdout);
    const after = await this.gitDiff(workspace);
    return this.controller.workspaces.diffDelta(before, after);
  }

  async discardWorkspaceChanges(workspace: Workspace): Promise<void> {
    await execa("git", ["reset", "--hard"], { cwd: workspace.repoPath, reject: false });
    await execa("git", ["clean", "-fd", "--exclude=.runtime/"], { cwd: workspace.repoPath, reject: false });
  }

  async gitDiff(workspace?: Workspace, input: { path?: string; baseRef?: string } = {}): Promise<string> {
    if (!workspace) throw new PolicyDeniedError("workspaceId is required.");
    const current = workspace;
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

  async gitCurrentBranch(workspace: Workspace): Promise<string | undefined> {
    const result = await execa("git", ["branch", "--show-current"], { cwd: workspace.repoPath, reject: false });
    return result.stdout.trim() || undefined;
  }

  async gitHasCommit(workspace: Workspace, ref: string): Promise<boolean> {
    const result = await execa("git", ["rev-parse", "--verify", `${ref}^{commit}`], { cwd: workspace.repoPath, reject: false });
    return result.exitCode === 0;
  }

  async initGit(repoPath: string): Promise<void> {
    const gitDir = path.join(repoPath, ".git");
    try {
      await fs.stat(gitDir);
    } catch {
      await execa("git", ["init"], { cwd: repoPath });
    }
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

  isRuntimeArtifactPath(filePath: string): boolean {
    const normalized = filePath.replace(/\\/g, "/");
    return normalized.split("/").some((segment) => RUNTIME_ARTIFACT_PATHS.includes(segment));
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
}

// Git exit codes are ordinary command failures, not policy decisions, so agents get the right next step.
function gitFailure(command: string, output: string): RuntimeError {
  return new RuntimeError(`${command} failed: ${output.trim() || "no output"}`, "GIT", 400);
}

function limitBytes(text: string, maxBytes?: number): string {
  return maxBytes === undefined ? text : headBytes(text, maxBytes);
}
