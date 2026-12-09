// SPDX-License-Identifier: Apache-2.0
import fs from "node:fs/promises";
import path from "node:path";
import { NotFoundError, PolicyDeniedError } from "@vynodea/shared";

const deniedSegments = new Set([".git/objects", ".runtime/secrets"]);

export async function resolveWorkspacePath(repoPath: string, inputPath: string, options: { mustExist?: boolean } = {}): Promise<string> {
  return resolveRootedPath({ base: repoPath, roots: [repoPath] }, inputPath, options);
}

// Resolves a tool path inside one of the roots. Absolute paths are accepted only when
// allowAbsolute is set (opened folders with extra directories). Symlinks are followed
// before any directory is created, so a link can't be used to write outside the roots.
export async function resolveRootedPath(
  scope: { base: string; roots: string[]; allowAbsolute?: boolean },
  inputPath: string,
  options: { mustExist?: boolean } = {}
): Promise<string> {
  const baseReal = await realpathOrSelf(scope.base);
  const rootsReal = await Promise.all(scope.roots.map(realpathOrSelf));
  let candidate: string;
  if (scope.allowAbsolute && path.isAbsolute(inputPath)) {
    if (inputPath.includes("\0")) throw new PolicyDeniedError("Path is empty or invalid.");
    candidate = path.resolve(inputPath);
    const inBase = path.relative(baseReal, candidate);
    if (inBase && !inBase.startsWith("..") && !path.isAbsolute(inBase)) normalizeWorkspaceRelativePath(inBase);
  } else {
    candidate = path.resolve(baseReal, normalizeWorkspaceRelativePath(inputPath));
  }
  assertInsideRoots(candidate, rootsReal);

  if (options.mustExist) {
    const candidateReal = await fs.realpath(candidate).catch((error: unknown) => {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") throw new NotFoundError(`No such file or folder: ${inputPath}`);
      throw error;
    });
    assertInsideRoots(candidateReal, rootsReal);
    return candidateReal;
  }

  const existing = await nearestExisting(candidate);
  const existingReal = await fs.realpath(existing).catch(() => {
    throw new PolicyDeniedError("Resolved path leaves the workspace.");
  });
  assertInsideRoots(existingReal, rootsReal);
  const resolved = path.join(existingReal, path.relative(existing, candidate));
  assertInsideRoots(resolved, rootsReal);
  await fs.mkdir(path.dirname(resolved), { recursive: true });
  return resolved;
}

export function normalizeWorkspaceRelativePath(inputPath: string): string {
  if (!inputPath || inputPath.includes("\0")) {
    throw new PolicyDeniedError("Path is empty or invalid.");
  }
  if (path.isAbsolute(inputPath)) {
    throw new PolicyDeniedError("Absolute paths are not allowed.");
  }

  const normalized = path.posix.normalize(inputPath.replaceAll("\\", "/"));
  if (normalized === ".." || normalized.startsWith("../")) {
    throw new PolicyDeniedError("Path traversal outside the workspace is not allowed.");
  }

  for (const denied of deniedSegments) {
    if (normalized === denied || normalized.startsWith(`${denied}/`)) {
      throw new PolicyDeniedError(`Access to ${denied} is denied.`);
    }
  }

  return normalized;
}

export function assertInsideWorkspace(resolvedPath: string, workspaceRoot: string): void {
  assertInsideRoots(resolvedPath, [workspaceRoot]);
}

function assertInsideRoots(resolvedPath: string, roots: string[]): void {
  for (const root of roots) {
    const relative = path.relative(root, resolvedPath);
    if (relative === "" || (!relative.startsWith("..") && !path.isAbsolute(relative))) return;
  }
  throw new PolicyDeniedError("Resolved path leaves the workspace.");
}

// Walks up with lstat so a dangling symlink counts as existing and gets resolved (and rejected).
async function nearestExisting(target: string): Promise<string> {
  let current = target;
  for (;;) {
    const stat = await fs.lstat(current).catch(() => undefined);
    if (stat) return current;
    const parent = path.dirname(current);
    if (parent === current) return current;
    current = parent;
  }
}

async function realpathOrSelf(inputPath: string): Promise<string> {
  try {
    return await fs.realpath(inputPath);
  } catch {
    return inputPath;
  }
}
