// SPDX-License-Identifier: Apache-2.0
import fs from "node:fs/promises";
import { createReadStream } from "node:fs";
import crypto from "node:crypto";
import path from "node:path";
import readline from "node:readline";
import { execa } from "execa";
import { git } from "../helpers/git.js";
import {
  NotFoundError,
  PolicyDeniedError,
  type JsonObject,
  type RuntimeState,
  type Workspace
} from "@vynodea/shared";
import type { RuntimeController } from "../runtimeController.js";
import { resolveWorkspacePath, normalizeWorkspaceRelativePath } from "../../policy/pathPolicy.js";
import { createTwoFilesPatch, FILE_HEADERS_ONLY } from "diff";
import { contentHash, runtimeDir } from "./permissionManager.js";
import { formatBytes, defaultIgnoreArgs, DEFAULT_IGNORED_NAMES, serialized } from "../helpers/sharedHelpers.js";
import { headBytes, readFileHead, truncation, type ClippedText } from "../helpers/text.js";
import { applyHunks, isCodexPatch, parseCodexPatch } from "../helpers/codexPatch.js";

type PatchBackup =
  | { resolved: string; kind: "missing" }
  | { resolved: string; kind: "file"; data: Buffer }
  | { resolved: string; kind: "symlink"; target: string }
  | { resolved: string; kind: "directory" };

export class FSManager {
  // Edits read the file and write it back, so edits to one file wait for each other.
  private readonly editLocks = new Map<string, Promise<unknown>>();

  constructor(private readonly controller: RuntimeController) {}

  private edit<T>(input: { workspaceId?: string; path: string }, fn: () => Promise<T>): Promise<T> {
    return serialized(this.editLocks, `${input.workspaceId}:${path.posix.normalize(input.path)}`, fn);
  }

  private findWorkspace(state: RuntimeState, workspaceId?: string): Workspace {
    if (!workspaceId) throw new PolicyDeniedError("workspaceId is required.");
    const workspace = state.workspaces.find((item) => item.id === workspaceId);
    if (!workspace) throw new NotFoundError("Workspace not found.");
    return workspace;
  }

  private async workspace(workspaceId?: string): Promise<Workspace> {
    const state = await this.controller.store.read();
    return this.findWorkspace(state, workspaceId);
  }

  private async readPath(workspace: Workspace, inputPath: string, approvalId?: string): Promise<string> {
    const { path: resolved, match } = await this.controller.permissions.resolvePath(workspace, inputPath, "read", { mustExist: true });
    await this.controller.permissions.gateFileAccess(workspace, { action: "fs.read", matches: [match], request: { path: inputPath }, approvalId });
    return resolved;
  }

  async readFile(input: { path: string; maxBytes?: number; startLine?: number; endLine?: number; workspaceId?: string; approvalId?: string }): Promise<ClippedText> {
    const workspace = await this.workspace(input.workspaceId);
    const resolved = await this.readPath(workspace, input.path, input.approvalId);
    this.controller.agents.read(workspace, resolved);
    const stat = await fs.stat(resolved);
    if (!stat.isFile()) throw new PolicyDeniedError("Folders cannot be read — select a file instead.");
    if (input.startLine !== undefined || input.endLine !== undefined) {
      return { text: await readTextFileLineRange(resolved, stat.size, input.startLine, input.endLine) };
    }
    const maxBytes = input.maxBytes ?? 500_000;
    const { buffer, size } = await readFileHead(resolved, maxBytes);
    if (buffer.includes(0)) throw new PolicyDeniedError("Binary files cannot be read as text.");
    const window = buffer.toString("utf8");
    if (size <= maxBytes) return { text: window };
    const text = headBytes(window, maxBytes);
    return { text, truncation: truncation(text, size, "head") };
  }

  private async readText(input: { path: string; workspaceId?: string; approvalId?: string }): Promise<string> {
    const workspace = await this.workspace(input.workspaceId);
    await this.readPath(workspace, input.path, input.approvalId);
    return this.readWorkspaceFile(workspace.id, input.path, 5_000_000);
  }

  async saveToolOutput(input: { content?: string; sourcePath?: string; prefix?: string; extension?: string; workspaceId?: string }): Promise<{ path: string; bytes: number }> {
    const workspace = await this.workspace(input.workspaceId);
    const safePrefix = (input.prefix ?? "tool-output").replace(/[^a-zA-Z0-9._-]+/g, "-").replace(/^-+|-+$/g, "") || "tool-output";
    const safeExtension = (input.extension ?? "txt").replace(/[^a-zA-Z0-9]+/g, "") || "txt";
    const fileName = `${safePrefix}-${new Date().toISOString().replace(/[:.]/g, "-")}-${crypto.randomUUID().replaceAll("-", "").slice(0, 8)}.${safeExtension}`;
    if (workspace.folderPath) {
      const target = path.join(runtimeDir(workspace, "tool-output"), fileName);
      await fs.mkdir(path.dirname(target), { recursive: true });
      if (input.sourcePath) await fs.copyFile(input.sourcePath, target);
      else await fs.writeFile(target, input.content ?? "", "utf8");
      return { path: target, bytes: (await fs.stat(target)).size };
    }
    const relativePath = path.posix.join(".runtime", "tool-output", fileName);
    const resolved = await resolveWorkspacePath(workspace.repoPath, relativePath);
    await fs.mkdir(path.dirname(resolved), { recursive: true });
    if (input.sourcePath) await fs.copyFile(input.sourcePath, resolved);
    else await fs.writeFile(resolved, input.content ?? "", "utf8");
    return { path: relativePath, bytes: (await fs.stat(resolved)).size };
  }

  async readWorkspaceFile(workspaceId: string, filePath: string, maxBytes = 500_000): Promise<string> {
    const state = await this.controller.store.read();
    const workspace = this.findWorkspace(state, workspaceId);
    const { path: resolved } = await this.controller.permissions.resolvePath(workspace, filePath, "read", { mustExist: true });
    const stat = await fs.stat(resolved);
    if (!stat.isFile()) throw new PolicyDeniedError("Folders cannot be read — select a file instead.");
    if (stat.size > maxBytes) throw new PolicyDeniedError(`File is too large (${formatBytes(maxBytes)} limit).`);
    const buffer = await fs.readFile(resolved);
    if (buffer.includes(0)) throw new PolicyDeniedError("Binary files cannot be read as text.");
    return buffer.toString("utf8");
  }

  async listDirectory(workspaceId: string, dirPath: string): Promise<Array<{ name: string; path: string; size: number; isDirectory: boolean }>> {
    const state = await this.controller.store.read();
    const workspace = this.findWorkspace(state, workspaceId);
    const { path: resolved } = await this.controller.permissions.resolvePath(workspace, dirPath || ".", "read", { mustExist: true });
    const entries = await fs.readdir(resolved, { withFileTypes: true });
    const result = await Promise.all(entries.filter(e => !e.name.startsWith('.')).map(async (entry) => {
      const fullPath = path.join(resolved, entry.name);
      const relPath = dirPath ? `${dirPath}/${entry.name}` : entry.name;
      if (entry.isDirectory()) {
        return { name: entry.name, path: relPath, size: 0, isDirectory: true };
      }
      try {
        const stat = await fs.stat(fullPath);
        return { name: entry.name, path: relPath, size: stat.size, isDirectory: false };
      } catch {
        return { name: entry.name, path: relPath, size: 0, isDirectory: false };
      }
    }));
    return result.sort((a, b) => {
      if (a.isDirectory !== b.isDirectory) return a.isDirectory ? -1 : 1;
      return a.name.localeCompare(b.name);
    });
  }

  async attachFile(input: { path: string; maxBytes?: number; workspaceId?: string; approvalId?: string }): Promise<JsonObject> {
    const workspace = await this.workspace(input.workspaceId);
    const resolved = await this.readPath(workspace, input.path, input.approvalId);
    this.controller.agents.read(workspace, resolved);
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

  async writeFile(input: { path: string; content: string; workspaceId?: string; approvalId?: string }): Promise<string> {
    return this.edit(input, () => this.write(input));
  }

  private async write(input: { path: string; content: string; workspaceId?: string; approvalId?: string }): Promise<string> {
    const workspace = await this.workspace(input.workspaceId);
    const { path: resolved, match } = await this.controller.permissions.resolvePath(workspace, input.path, "write");
    await this.controller.permissions.gateFileAccess(workspace, {
      action: "fs.write",
      matches: [match],
      request: { path: input.path, sha256: contentHash(input.content) },
      approvalId: input.approvalId
    });
    await this.controller.checkpoints.beforeWrite(workspace, [resolved]);
    const backup = await fs.readFile(resolved).catch((error: unknown) => {
      if (hasErrorCode(error, "ENOENT")) return undefined;
      throw error;
    });
    const tmp = `${resolved}.${process.pid}.${crypto.randomUUID().slice(0, 8)}.tmp`;
    try {
      await fs.writeFile(tmp, input.content, "utf8");
      await fs.rename(tmp, resolved);
      await this.controller.workspace.assertWorkspaceQuota(workspace);
    } catch (error) {
      await fs.rm(tmp, { force: true }).catch(() => undefined);
      if (backup === undefined) {
        await fs.rm(resolved, { force: true }).catch(() => undefined);
      } else {
        await fs.writeFile(resolved, backup);
      }
      throw error;
    }
    await this.controller.agents.wrote(workspace, [resolved]);
    return editDiff(input.path, backup, input.content);
  }

  async patchFile(input: { path: string; oldText: string; newText: string; workspaceId?: string; approvalId?: string }): Promise<string> {
    return this.edit(input, async () => {
      const current = await this.readText(input);
      if (!current.includes(input.oldText)) {
        throw new NotFoundError("The text to replace was not found in the file.");
      }
      return this.write({ path: input.path, content: current.replace(input.oldText, input.newText), workspaceId: input.workspaceId, approvalId: input.approvalId });
    });
  }

  async replaceLines(input: { path: string; startLine: number; endLine: number; content: string; workspaceId?: string; approvalId?: string }): Promise<string> {
    return this.edit(input, async () => {
      const current = await this.readText(input);
      const lines = splitPreserveNewlines(current);
      if (!Number.isInteger(input.startLine) || !Number.isInteger(input.endLine) || input.startLine < 1 || input.endLine < input.startLine || input.endLine > lines.length) {
        throw new PolicyDeniedError(`Line range must be within 1..${lines.length}.`);
      }
      const replacement = input.content ? splitPreserveNewlines(ensureLineEditNewline(input.content, current)) : [];
      lines.splice(input.startLine - 1, input.endLine - input.startLine + 1, ...replacement);
      return this.write({ path: input.path, content: lines.join(""), workspaceId: input.workspaceId, approvalId: input.approvalId });
    });
  }

  async patchRegex(input: { path: string; pattern: string; replacement: string; flags?: string; workspaceId?: string; approvalId?: string }): Promise<string> {
    return this.edit(input, async () => {
      const current = await this.readText(input);
      const regex = new RegExp(input.pattern, normalizeRegexFlags(input.flags ?? ""));
      if (!regex.test(current)) throw new NotFoundError("The regex pattern did not match the file.");
      return this.write({ path: input.path, content: current.replace(regex, input.replacement), workspaceId: input.workspaceId, approvalId: input.approvalId });
    });
  }

  async insertAround(input: { path: string; pattern: string; content: string; position: "before" | "after"; literal?: boolean; workspaceId?: string; approvalId?: string }): Promise<string> {
    return this.edit(input, async () => {
      const current = await this.readText(input);
      const match = input.literal === false ? regexMatchRange(current, input.pattern) : literalMatchRange(current, input.pattern);
      if (!match) throw new NotFoundError("The insertion anchor was not found in the file.");
      const index = input.position === "before" ? match.start : match.end;
      return this.write({ path: input.path, content: `${current.slice(0, index)}${input.content}${current.slice(index)}`, workspaceId: input.workspaceId, approvalId: input.approvalId });
    });
  }

  async applyPatch(input: { patch: string; workspaceId?: string; approvalId?: string }): Promise<string> {
    const workspace = await this.workspace(input.workspaceId);
    if (!input.patch.trim()) throw new PolicyDeniedError("Patch cannot be empty.");
    if (isCodexPatch(input.patch)) {
      const changes = parseCodexPatch(input.patch);
      const paths = [...new Set(changes.flatMap((change) => (change.kind === "update" && change.moveTo ? [change.path, change.moveTo] : [change.path])))];
      return this.patchFiles(workspace, paths, input, async () => {
        for (const change of changes) {
          const resolved = await resolveWorkspacePath(workspace.repoPath, change.path);
          if (change.kind === "delete") {
            await fs.rm(resolved);
          } else if (change.kind === "add") {
            await fs.mkdir(path.dirname(resolved), { recursive: true });
            await fs.writeFile(resolved, change.content, "utf8");
          } else {
            const updated = applyHunks(await fs.readFile(resolved, "utf8"), change.hunks, change.path);
            const target = change.moveTo ? await resolveWorkspacePath(workspace.repoPath, change.moveTo) : resolved;
            await fs.mkdir(path.dirname(target), { recursive: true });
            await fs.writeFile(target, updated, "utf8");
            if (target !== resolved) await fs.rm(resolved);
          }
        }
      });
    }
    const paths = extractUnifiedDiffPaths(input.patch);
    if (!paths.length) throw new PolicyDeniedError("Patch must be a unified diff or a *** Begin Patch block.");
    const patchPath = path.join(workspace.rootPath, ".runtime", `patch-${Date.now()}-${crypto.randomUUID()}.diff`);
    return this.patchFiles(workspace, paths, input, async () => {
      await fs.mkdir(path.dirname(patchPath), { recursive: true });
      await fs.writeFile(patchPath, input.patch, "utf8");
      try {
        const check = await git(["apply", "--check", "--recount", "--whitespace=nowarn", patchPath], { cwd: workspace.repoPath, reject: false });
        if (check.exitCode !== 0) throw new PolicyDeniedError(check.stderr || check.stdout || "The patch conflicts with the current file contents.");
        const applied = await git(["apply", "--recount", "--whitespace=nowarn", patchPath], { cwd: workspace.repoPath, reject: false });
        if (applied.exitCode !== 0) throw new PolicyDeniedError(applied.stderr || applied.stdout || "The patch could not be applied to the current file.");
      } finally {
        await fs.rm(patchPath, { force: true }).catch(() => undefined);
      }
    });
  }

  // Gates, checkpoints and backs up the files a patch touches, applies it and returns
  // the diff. A failed patch restores every file.
  private async patchFiles(workspace: Workspace, paths: string[], input: { patch: string; approvalId?: string }, apply: () => Promise<void>): Promise<string> {
    const targets = [];
    for (const filePath of paths) targets.push(await this.controller.permissions.resolvePath(workspace, filePath, "write"));
    await this.controller.permissions.gateFileAccess(workspace, {
      action: "fs.write",
      matches: targets.map((target) => target.match),
      request: { paths, sha256: contentHash(input.patch) },
      approvalId: input.approvalId
    });
    await this.controller.checkpoints.beforeWrite(workspace, targets.map((target) => target.path));
    const backups = await backupPatchPaths(workspace.repoPath, paths);
    try {
      await apply();
      await this.controller.workspace.assertWorkspaceQuota(workspace);
    } catch (error) {
      await restorePatchBackups(backups);
      throw error;
    }
    await this.controller.agents.wrote(workspace, targets.map((target) => target.path));
    const diffs = await Promise.all(
      paths.map(async (filePath, index) => {
        const backup = backups[index];
        const after = await fs.readFile(backup.resolved, "utf8").catch(() => undefined);
        return editDiff(filePath, backup.kind === "file" ? backup.data : undefined, after);
      })
    );
    return diffs.join("");
  }

  async moveFile(input: { from: string; to: string; workspaceId?: string; approvalId?: string }): Promise<string> {
    const workspace = await this.workspace(input.workspaceId);
    const from = await this.controller.permissions.resolvePath(workspace, input.from, "write", { mustExist: true });
    const to = await this.controller.permissions.resolvePath(workspace, input.to, "write");
    await this.controller.permissions.gateFileAccess(workspace, {
      action: "fs.write",
      matches: [from.match, to.match],
      request: { from: input.from, to: input.to },
      approvalId: input.approvalId
    });
    const source = from.path;
    const target = to.path;
    await this.controller.checkpoints.beforeWrite(workspace, [source, target]);
    await fs.mkdir(path.dirname(target), { recursive: true });
    try {
      await fs.rename(source, target);
      await this.controller.workspace.assertWorkspaceQuota(workspace);
    } catch (error) {
      const targetExists = await fs.stat(target).then(() => true).catch(() => false);
      if (targetExists) {
        await fs.mkdir(path.dirname(source), { recursive: true }).catch(() => undefined);
        await fs.rename(target, source).catch(() => undefined);
      }
      throw error;
    }
    await this.controller.agents.wrote(workspace, [source, target]);
    return `rename from ${input.from}\nrename to ${input.to}\n`;
  }

  async deleteFile(input: { path: string; recursive?: boolean; approvalId?: string; workspaceId?: string }): Promise<string> {
    const workspace = await this.workspace(input.workspaceId);
    const { path: resolved, match } = await this.controller.permissions.resolvePath(workspace, input.path, "write", { mustExist: true });
    const stat = await fs.lstat(resolved);
    if (stat.isDirectory() && !input.recursive) {
      throw new PolicyDeniedError("Turn on recursive mode to delete folders.");
    }
    if (stat.isDirectory()) {
      await this.controller.approval.gate({
        approvalId: input.approvalId,
        action: "fs.delete",
        risk: "high",
        workspaceId: workspace.id,
        request: { path: input.path, recursive: true }
      });
    } else {
      await this.controller.permissions.gateFileAccess(workspace, { action: "fs.write", matches: [match], request: { path: input.path, delete: true }, approvalId: input.approvalId });
    }
    await this.controller.checkpoints.beforeWrite(workspace, [resolved]);
    const before = stat.isFile() ? await fs.readFile(resolved) : undefined;
    await fs.rm(resolved, { recursive: input.recursive ?? false, force: false });
    await this.controller.agents.wrote(workspace, [resolved]);
    if (!before) return `deleted ${stat.isDirectory() ? "folder" : "link"} ${input.path}\n`;
    return editDiff(input.path, before, undefined);
  }

  async statFile(input: { path: string; workspaceId?: string }): Promise<JsonObject> {
    const workspace = await this.workspace(input.workspaceId);
    const { path: resolved } = await this.controller.permissions.resolvePath(workspace, input.path, "read", { mustExist: true });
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

  async tree(input: { path?: string; maxEntries?: number; includeIgnored?: boolean; workspaceId?: string }): Promise<string[]> {
    const workspace = await this.workspace(input.workspaceId);
    const root = input.path ? (await this.controller.permissions.resolvePath(workspace, input.path, "read", { mustExist: true })).path : workspace.repoPath;
    const maxEntries = input.maxEntries ?? 200;
    const entries: string[] = [];
    await walk(root, workspace.repoPath, entries, maxEntries, input.includeIgnored ?? false);
    return entries;
  }

  async search(input: { query: string; path?: string; maxResults?: number; timeoutMs?: number; includeIgnored?: boolean; literal?: boolean; workspaceId?: string }): Promise<string> {
    const workspace = await this.workspace(input.workspaceId);
    const target = input.path ? (await this.controller.permissions.resolvePath(workspace, input.path, "read", { mustExist: true })).path : workspace.repoPath;
    const readable = await this.controller.permissions.readFilter(workspace);
    const visible = (matches: Array<{ path: string; line: number; text: string }>) =>
      JSON.stringify(matches.filter((match) => readable(path.resolve(workspace.repoPath, match.path))), null, 2);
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
        // -e and -- keep a query or path that starts with "-" from being read as an option.
        "-e",
        input.query,
        "--",
        target
      ],
      {
        cwd: workspace.repoPath,
        timeout: timeoutMs,
        reject: false
      }
    ).catch(async () =>
      // -r, unlike -R, doesn't follow symlinks out of the folder.
      execa("grep", ["-r", "-n", "--binary-files=without-match", "-e", input.query, "--", target], {
        cwd: workspace.repoPath,
        timeout: timeoutMs,
        reject: false
      })
    );

    if (!result.stdout.trim() && result.exitCode !== 0) {
      return visible(await searchFilesFallback(target, workspace.repoPath, input));
    }
    if (result.stdout.includes("\"type\":\"match\"")) {
      return visible(parseRipgrepMatches(result.stdout, workspace.repoPath));
    }
    return visible(parseGrepMatches(result.stdout, workspace.repoPath));
  }
}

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

async function searchFilesFallback(
  root: string,
  base: string,
  input: { query: string; maxResults?: number; includeIgnored?: boolean; literal?: boolean }
): Promise<Array<{ path: string; line: number; text: string }>> {
  const matches: Array<{ path: string; line: number; text: string }> = [];
  const maxResults = input.maxResults ?? 100;
  const includeIgnored = input.includeIgnored ?? false;
  const isMatch =
    input.literal ?? true
      ? (line: string) => line.includes(input.query)
      : ((regex) => (line: string) => regex.test(line))(new RegExp(input.query));

  async function visit(current: string): Promise<void> {
    if (matches.length >= maxResults) return;
    const stat = await fs.lstat(current);
    const relative = path.relative(base, current);
    if (!includeIgnored && relative && relative.split(path.sep).some((segment) => DEFAULT_IGNORED_NAMES.has(segment))) return;
    if (stat.isSymbolicLink()) return;
    if (stat.isDirectory()) {
      const entries = await fs.readdir(current, { withFileTypes: true });
      for (const entry of entries) {
        if (matches.length >= maxResults) return;
        await visit(path.join(current, entry.name));
      }
      return;
    }
    if (!stat.isFile() || stat.size > 1_000_000) return;

    const content = await fs.readFile(current, "utf8").catch(() => undefined);
    if (content === undefined || content.includes("\0")) return;
    const lines = content.split(/\r?\n/);
    for (let index = 0; index < lines.length && matches.length < maxResults; index += 1) {
      const line = lines[index] ?? "";
      if (isMatch(line)) {
        matches.push({ path: normalizeMatchPath(current, base), line: index + 1, text: line });
      }
    }
  }

  await visit(root);
  return matches;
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

// The diff covers this edit only, so it is the same for tracked and untracked files.
function editDiff(filePath: string, before: Buffer | undefined, after: string | undefined): string {
  const oldText = before?.toString("utf8");
  if (oldText === after) return "";
  if (before?.includes(0)) return `Binary file ${filePath} changed\n`;
  return createTwoFilesPatch(
    oldText === undefined ? "/dev/null" : `a/${filePath}`,
    after === undefined ? "/dev/null" : `b/${filePath}`,
    oldText ?? "",
    after ?? "",
    undefined,
    undefined,
    { context: 3, headerOptions: FILE_HEADERS_ONLY }
  );
}

async function backupPatchPaths(repoPath: string, paths: string[]): Promise<PatchBackup[]> {
  const backups: PatchBackup[] = [];
  for (const filePath of paths) {
    const resolved = await resolveWorkspacePath(repoPath, filePath);
    const stat = await fs.lstat(resolved).catch((error: unknown) => {
      if (hasErrorCode(error, "ENOENT")) return undefined;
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
      const parsed: unknown = JSON.parse(line);
      if (!isRipgrepMatch(parsed)) continue;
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

function isRipgrepMatch(value: unknown): value is { type: "match"; data: { path: { text: string }; line_number: number; lines: { text: string } } } {
  if (typeof value !== "object" || value === null || !("type" in value) || value.type !== "match" || !("data" in value)) return false;
  const data = value.data;
  if (typeof data !== "object" || data === null || !("path" in data) || !("line_number" in data) || !("lines" in data)) return false;
  const matchPath = data.path;
  const lines = data.lines;
  return typeof matchPath === "object" && matchPath !== null && "text" in matchPath && typeof matchPath.text === "string"
    && typeof data.line_number === "number"
    && typeof lines === "object" && lines !== null && "text" in lines && typeof lines.text === "string";
}

function parseGrepMatches(output: string, repoPath: string): Array<{ path: string; line: number; text: string }> {
  const matches: Array<{ path: string; line: number; text: string }> = [];
  for (const line of output.split("\n")) {
    if (!line.trim()) continue;
    const parts = line.split(":");
    const filePath = parts[0];
    const lineNumber = Number(parts[1]);
    const text = parts.slice(2).join(":");
    if (filePath && !Number.isNaN(lineNumber)) {
      matches.push({
        path: normalizeMatchPath(filePath, repoPath),
        line: lineNumber,
        text
      });
    }
  }
  return matches;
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

function isTextMimeType(mimeType: string): boolean {
  return mimeType.startsWith("text/") || ["application/json", "application/javascript", "application/xml", "image/svg+xml"].includes(mimeType);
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

function encodeWorkspaceUriPath(inputPath: string): string {
  return inputPath
    .replaceAll("\\", "/")
    .split("/")
    .map((segment) => encodeURIComponent(segment))
    .join("/");
}

function hasErrorCode(error: unknown, code: string): boolean {
  return typeof error === "object" && error !== null && "code" in error && Reflect.get(error, "code") === code;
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
