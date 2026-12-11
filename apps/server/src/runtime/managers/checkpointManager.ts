// SPDX-License-Identifier: Apache-2.0
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { git as runGit } from "../helpers/git.js";
import { z } from "zod";
import { NotFoundError, PolicyDeniedError, type Workspace, type WorkspaceCheckpoint } from "@vynodea/shared";
import type { RuntimeController } from "../runtimeController.js";
import { currentActor } from "../actorContext.js";
import { gitIdentityEnv, id, serialized } from "../helpers/sharedHelpers.js";
import { isInside } from "../../policy/permissions.js";

const KEEP = 20;
const REF_PREFIX = "refs/vynodea/checkpoints";

const checkpointSchema = z.object({
  id: z.string(),
  workspaceId: z.string(),
  kind: z.enum(["git", "files"]),
  createdAt: z.string(),
  sessionId: z.string().optional(),
  ref: z.string().optional(),
  commit: z.string().optional(),
  files: z.array(z.string()).optional()
});

const backupSchema = z.array(z.object({ path: z.string(), existed: z.boolean(), dir: z.boolean().optional() }));

// Checkpoints protect opened folders. A git checkpoint is a commit object built from a
// throwaway index, so the user's index, worktree and stash list are never touched.
export class CheckpointManager {
  private readonly pending = new Map<string, Promise<WorkspaceCheckpoint | undefined>>();
  // Sessions share a workspace's checkpoint index, so its read-modify-writes take turns.
  private readonly indexLocks = new Map<string, Promise<unknown>>();

  constructor(private readonly controller: RuntimeController) {}

  async beforeWrite(workspace: Workspace, files: string[] = []): Promise<void> {
    if (!workspace.folderPath) return;
    const actor = currentActor();
    const session = (actor.kind === "agent" ? actor.agentId ?? actor.sessionId : undefined) ?? "local";
    const key = `${workspace.id}:${session}`;
    const git = await isGitRepo(workspace.repoPath);
    if (!git && !files.length) return;
    if (!this.pending.has(key)) {
      const created = git ? this.createGit(workspace, session) : this.createFiles(workspace, session);
      this.pending.set(key, created.catch((error: unknown) => {
        this.pending.delete(key);
        throw error;
      }));
    }
    const checkpoint = await this.pending.get(key);
    if (!git && checkpoint) await this.backupFiles(workspace, checkpoint, files);
  }

  async list(workspace: Workspace): Promise<WorkspaceCheckpoint[]> {
    try {
      const raw = await fs.readFile(indexPath(workspace), "utf8");
      return z.array(checkpointSchema).catch([]).parse(JSON.parse(raw));
    } catch (error) {
      if (hasErrorCode(error, "ENOENT")) return [];
      throw error;
    }
  }

  async create(workspace: Workspace): Promise<WorkspaceCheckpoint> {
    if (!workspace.folderPath) throw new PolicyDeniedError("Checkpoints are for opened folders. Use snapshots for this workspace.");
    if (!(await isGitRepo(workspace.repoPath))) {
      throw new PolicyDeniedError("Manual checkpoints need a git repository. Non-git folders get file backups before each edit.");
    }
    return this.createGit(workspace, "manual");
  }

  async restore(workspace: Workspace, checkpointId: string): Promise<{ checkpoint: WorkspaceCheckpoint; restoredFiles: string[]; removedFiles: string[]; before?: string; note?: string }> {
    const checkpoint = (await this.list(workspace)).find((item) => item.id === checkpointId);
    if (!checkpoint) throw new NotFoundError(`Checkpoint not found: ${checkpointId}`);
    if (checkpoint.kind === "files") return { checkpoint, ...(await this.restoreFiles(workspace, checkpoint)) };
    const repo = workspace.repoPath;
    const before = await this.createGit(workspace, "restore");
    const commit = checkpoint.commit ?? "";
    const parents = (await git(repo, ["rev-list", "--parents", "-n", "1", commit])).trim().split(" ").slice(1);
    const checkpointHead = parents.length === 2 ? parents[0] : undefined;
    const indexTree = (await git(repo, ["rev-parse", `${parents.at(-1) ?? commit}^{tree}`])).trim();
    const current = before.commit ?? "";
    const changed = await diffNames(repo, commit, current, "ACDMRT");
    const added = await diffNames(repo, commit, current, "A");
    const removedFiles: string[] = [];
    for (const file of added) {
      const target = safeJoin(repo, file);
      await fs.rm(target, { force: true });
      removedFiles.push(file);
    }
    const restoredFiles = changed.filter((file) => !added.includes(file));
    await withTempIndex(undefined, async (env) => {
      await git(repo, ["read-tree", commit], env);
      for (let index = 0; index < restoredFiles.length; index += 200) {
        await git(repo, ["checkout-index", "-f", "--", ...restoredFiles.slice(index, index + 200)], env);
      }
    });
    await git(repo, ["read-tree", indexTree]);
    const head = (await git(repo, ["rev-parse", "--verify", "-q", "HEAD"], undefined, true)).trim();
    const note = head && checkpointHead && head !== checkpointHead
      ? `HEAD moved since the checkpoint (${checkpointHead.slice(0, 8)} -> ${head.slice(0, 8)}). Files and index are restored; commits are kept.`
      : undefined;
    this.controller.logger.info("Checkpoint restored", { workspaceId: workspace.id, checkpointId });
    return { checkpoint, restoredFiles, removedFiles, before: before.id, note };
  }

  async removeAll(workspace: Workspace): Promise<void> {
    for (const checkpoint of await this.list(workspace)) {
      if (checkpoint.ref) await git(workspace.repoPath, ["update-ref", "-d", checkpoint.ref], undefined, true).catch(() => undefined);
    }
  }

  private async createGit(workspace: Workspace, session: string): Promise<WorkspaceCheckpoint> {
    const repo = workspace.repoPath;
    const checkpointId = id("ckpt");
    const head = (await git(repo, ["rev-parse", "--verify", "-q", "HEAD"], undefined, true)).trim();
    const indexFile = path.resolve(repo, (await git(repo, ["rev-parse", "--git-path", "index"])).trim());
    const commit = await withTempIndex(indexFile, async (env) => {
      const indexTree = (await git(repo, ["write-tree"], env)).trim();
      await git(repo, ["add", "-A", "--", "."], env);
      const worktreeTree = (await git(repo, ["write-tree"], env)).trim();
      const parents = head ? ["-p", head] : [];
      const indexCommit = (await git(repo, ["commit-tree", indexTree, ...parents, "-m", "vynodea index"], identity())).trim();
      return (await git(repo, ["commit-tree", worktreeTree, ...parents, "-p", indexCommit, "-m", `vynodea checkpoint ${checkpointId}`], identity())).trim();
    });
    const ref = `${REF_PREFIX}/${checkpointId}`;
    await git(repo, ["update-ref", ref, commit]);
    const files = head ? await diffNames(repo, head, commit, "ACDMRT") : [];
    const checkpoint: WorkspaceCheckpoint = {
      id: checkpointId,
      workspaceId: workspace.id,
      kind: "git",
      createdAt: new Date().toISOString(),
      sessionId: session,
      ref,
      commit,
      files: files.slice(0, 50)
    };
    await this.append(workspace, checkpoint);
    this.controller.logger.info("Checkpoint created", { workspaceId: workspace.id, checkpointId, kind: "git" });
    return checkpoint;
  }

  private async createFiles(workspace: Workspace, session: string): Promise<WorkspaceCheckpoint> {
    const checkpoint: WorkspaceCheckpoint = {
      id: id("ckpt"),
      workspaceId: workspace.id,
      kind: "files",
      createdAt: new Date().toISOString(),
      sessionId: session,
      files: []
    };
    await fs.mkdir(backupDir(workspace, checkpoint.id), { recursive: true });
    await this.append(workspace, checkpoint);
    return checkpoint;
  }

  // Each file is copied the first time a session touches it, so restore returns it to how it was before the session.
  private async backupFiles(workspace: Workspace, checkpoint: WorkspaceCheckpoint, files: string[]): Promise<void> {
    await serialized(this.indexLocks, workspace.id, () => this.backupFilesNow(workspace, checkpoint, files));
  }

  private async backupFilesNow(workspace: Workspace, checkpoint: WorkspaceCheckpoint, files: string[]): Promise<void> {
    const manifestPath = path.join(backupDir(workspace, checkpoint.id), "manifest.json");
    const manifest = await readManifest(manifestPath);
    let changed = false;
    for (const file of files) {
      if (!isInside(file, workspace.repoPath) || manifest.some((entry) => entry.path === file)) continue;
      const relative = path.relative(workspace.repoPath, file);
      const stat = await fs.lstat(file).catch(() => undefined);
      if (stat && !stat.isFile() && !stat.isDirectory()) continue;
      if (stat) {
        const target = path.join(backupDir(workspace, checkpoint.id), "files", relative);
        await fs.mkdir(path.dirname(target), { recursive: true });
        await fs.cp(file, target, { recursive: true, verbatimSymlinks: true });
      }
      manifest.push({ path: file, existed: Boolean(stat), dir: stat?.isDirectory() || undefined });
      changed = true;
    }
    if (!changed) return;
    await fs.writeFile(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`);
    const checkpoints = await this.list(workspace);
    const entry = checkpoints.find((item) => item.id === checkpoint.id);
    if (entry) entry.files = manifest.map((item) => path.relative(workspace.repoPath, item.path)).slice(0, 50);
    await this.writeIndex(workspace, checkpoints);
  }

  private async restoreFiles(workspace: Workspace, checkpoint: WorkspaceCheckpoint): Promise<{ restoredFiles: string[]; removedFiles: string[] }> {
    const manifest = await readManifest(path.join(backupDir(workspace, checkpoint.id), "manifest.json"));
    const restoredFiles: string[] = [];
    const removedFiles: string[] = [];
    for (const entry of manifest) {
      const relative = path.relative(workspace.repoPath, entry.path);
      const target = safeJoin(workspace.repoPath, relative);
      if (!entry.existed) {
        await fs.rm(target, { force: true });
        removedFiles.push(relative);
        continue;
      }
      await fs.mkdir(path.dirname(target), { recursive: true });
      if (entry.dir) await fs.rm(target, { recursive: true, force: true });
      await fs.cp(path.join(backupDir(workspace, checkpoint.id), "files", relative), target, { recursive: true, force: true, verbatimSymlinks: true });
      restoredFiles.push(relative);
    }
    return { restoredFiles, removedFiles };
  }

  private async append(workspace: Workspace, checkpoint: WorkspaceCheckpoint): Promise<void> {
    await serialized(this.indexLocks, workspace.id, async () => {
      const checkpoints = [checkpoint, ...(await this.list(workspace))];
      const keep = checkpoints.slice(0, KEEP);
      for (const old of checkpoints.slice(KEEP)) {
        if (old.ref) await git(workspace.repoPath, ["update-ref", "-d", old.ref], undefined, true).catch(() => undefined);
        await fs.rm(backupDir(workspace, old.id), { recursive: true, force: true });
      }
      await this.writeIndex(workspace, keep);
    });
  }

  private async writeIndex(workspace: Workspace, checkpoints: WorkspaceCheckpoint[]): Promise<void> {
    await fs.mkdir(path.dirname(indexPath(workspace)), { recursive: true });
    const tmp = `${indexPath(workspace)}.${process.pid}.${id("tmp")}`;
    await fs.writeFile(tmp, `${JSON.stringify(checkpoints, null, 2)}\n`);
    await fs.rename(tmp, indexPath(workspace));
  }
}

function indexPath(workspace: Workspace): string {
  return path.join(workspace.rootPath, ".runtime", "checkpoints", "index.json");
}

function backupDir(workspace: Workspace, checkpointId: string): string {
  return path.join(workspace.rootPath, ".runtime", "checkpoints", checkpointId);
}

async function readManifest(file: string): Promise<z.infer<typeof backupSchema>> {
  try {
    return backupSchema.catch([]).parse(JSON.parse(await fs.readFile(file, "utf8")));
  } catch {
    return [];
  }
}

function safeJoin(root: string, relative: string): string {
  const target = path.resolve(root, relative);
  if (!isInside(target, root)) throw new PolicyDeniedError(`Checkpoint path leaves the folder: ${relative}`);
  return target;
}

async function isGitRepo(repo: string): Promise<boolean> {
  const result = await runGit(["rev-parse", "--show-toplevel"], { cwd: repo, reject: false });
  if (result.exitCode !== 0) return false;
  const top = await fs.realpath(result.stdout.trim()).catch(() => result.stdout.trim());
  return top === (await fs.realpath(repo).catch(() => repo));
}

async function diffNames(repo: string, from: string, to: string, filter: string): Promise<string[]> {
  const output = await git(repo, ["diff", "--name-only", "--no-renames", `--diff-filter=${filter}`, "-z", from, to]);
  return output.split("\0").filter(Boolean);
}

// Runs git with a private copy of the index so the real one keeps its staged state and stat cache.
async function withTempIndex<T>(source: string | undefined, fn: (env: Record<string, string>) => Promise<T>): Promise<T> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "vynodea-index-"));
  const file = path.join(dir, "index");
  try {
    if (source) await fs.copyFile(source, file).catch((error: unknown) => {
      if (!hasErrorCode(error, "ENOENT")) throw error;
    });
    return await fn({ GIT_INDEX_FILE: file });
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
}

function identity(): Record<string, string> {
  const env = gitIdentityEnv();
  return {
    GIT_AUTHOR_NAME: env.GIT_AUTHOR_NAME ?? "Vynodea",
    GIT_AUTHOR_EMAIL: env.GIT_AUTHOR_EMAIL ?? "vynodea.local@example.invalid",
    GIT_COMMITTER_NAME: env.GIT_COMMITTER_NAME ?? "Vynodea",
    GIT_COMMITTER_EMAIL: env.GIT_COMMITTER_EMAIL ?? "vynodea.local@example.invalid"
  };
}

async function git(repo: string, args: string[], env?: Record<string, string>, allowFailure = false): Promise<string> {
  const result = await runGit(args, { cwd: repo, env: { GIT_OPTIONAL_LOCKS: "0", ...env }, reject: false });
  if (result.exitCode !== 0 && !allowFailure) {
    throw new PolicyDeniedError(`git ${args[0]} failed: ${(result.stderr || result.stdout).trim()}`);
  }
  return result.stdout;
}

function hasErrorCode(error: unknown, code: string): boolean {
  return typeof error === "object" && error !== null && "code" in error && Reflect.get(error, "code") === code;
}
