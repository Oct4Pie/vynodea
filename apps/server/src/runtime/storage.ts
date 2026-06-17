// SPDX-License-Identifier: Apache-2.0
import fs from "node:fs/promises";
import path from "node:path";
import type { Workspace } from "@vynodea/shared";
import { listWorkspaceSnapshots, snapshotRepoPath } from "./snapshots.js";

export interface WorkspaceStorageStatus {
  workspaceId: string;
  repoBytes: number;
  snapshotBytes: number;
  snapshotCount: number;
  quotaBytes: number;
  remainingBytes: number;
}

export async function measureWorkspaceStorage(workspace: Workspace, quotaBytes: number): Promise<WorkspaceStorageStatus> {
  const snapshots = await listWorkspaceSnapshots(workspace);
  const repoBytes = await directorySize(workspace.repoPath);
  let snapshotBytes = 0;
  for (const snapshot of snapshots) {
    snapshotBytes += await directorySize(snapshotRepoPath(workspace, snapshot.id));
  }
  return {
    workspaceId: workspace.id,
    repoBytes,
    snapshotBytes,
    snapshotCount: snapshots.length,
    quotaBytes,
    remainingBytes: Math.max(0, quotaBytes - repoBytes)
  };
}

export async function directorySize(targetPath: string): Promise<number> {
  const stat = await fs.lstat(targetPath).catch((error: unknown) => {
    if (hasErrorCode(error, "ENOENT")) return undefined;
    throw error;
  });
  if (!stat) return 0;
  if (!stat.isDirectory()) return stat.size;

  let total = 0;
  const entries = await fs.readdir(targetPath, { withFileTypes: true });
  for (const entry of entries) {
    const child = path.join(targetPath, entry.name);
    if (entry.isSymbolicLink()) continue;
    if (entry.isDirectory()) total += await directorySize(child);
    else {
      const childStat = await fs.lstat(child).catch(() => undefined);
      total += childStat?.size ?? 0;
    }
  }
  return total;
}

function hasErrorCode(error: unknown, code: string): boolean {
  return typeof error === "object" && error !== null && "code" in error && Reflect.get(error, "code") === code;
}
