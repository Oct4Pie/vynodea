// SPDX-License-Identifier: Apache-2.0
import fs from "node:fs/promises";
import path from "node:path";
import { PolicyDeniedError } from "@vynodea/shared";

const deniedSegments = new Set([".git/objects", ".runtime/secrets"]);

export async function resolveWorkspacePath(repoPath: string, inputPath: string, options: { mustExist?: boolean } = {}): Promise<string> {
  const normalized = normalizeWorkspaceRelativePath(inputPath);

  const rootReal = await realpathOrSelf(repoPath);
  const candidate = path.resolve(rootReal, normalized);
  assertInsideWorkspace(candidate, rootReal);

  if (options.mustExist) {
    const candidateReal = await fs.realpath(candidate);
    assertInsideWorkspace(candidateReal, rootReal);
    return candidateReal;
  }

  await fs.mkdir(path.dirname(candidate), { recursive: true });
  const parentReal = await fs.realpath(path.dirname(candidate));
  assertInsideWorkspace(parentReal, rootReal);
  return candidate;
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
  const relative = path.relative(workspaceRoot, resolvedPath);
  if (relative === "" || (!relative.startsWith("..") && !path.isAbsolute(relative))) {
    return;
  }
  throw new PolicyDeniedError("Resolved path leaves the workspace.");
}

async function realpathOrSelf(inputPath: string): Promise<string> {
  try {
    return await fs.realpath(inputPath);
  } catch {
    return inputPath;
  }
}
