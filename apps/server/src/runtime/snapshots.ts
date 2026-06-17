// SPDX-License-Identifier: Apache-2.0
import fs from "node:fs/promises";
import path from "node:path";
import type { Workspace, WorkspaceSnapshot } from "@vynodea/shared";
import { z } from "zod";

const workspaceSnapshotSchema = z.object({
  id: z.string(),
  workspaceId: z.string(),
  label: z.string().optional(),
  createdAt: z.string()
});

export async function listWorkspaceSnapshots(workspace: Workspace): Promise<WorkspaceSnapshot[]> {
  try {
    const raw = await fs.readFile(snapshotIndexPath(workspace), "utf8");
    const snapshots = z.array(workspaceSnapshotSchema).catch([]).parse(JSON.parse(raw));
    return snapshots.sort((left, right) => right.createdAt.localeCompare(left.createdAt));
  } catch (error) {
    if (hasErrorCode(error, "ENOENT")) return [];
    throw error;
  }
}

export async function appendWorkspaceSnapshot(workspace: Workspace, snapshot: WorkspaceSnapshot): Promise<void> {
  const snapshots = await listWorkspaceSnapshots(workspace);
  snapshots.unshift(snapshot);
  await writeSnapshotIndex(workspace, snapshots);
}

export function snapshotDirectory(workspace: Workspace, snapshotId: string): string {
  return path.join(workspace.rootPath, ".runtime", "snapshots", snapshotId);
}

export function snapshotRepoPath(workspace: Workspace, snapshotId: string): string {
  return path.join(snapshotDirectory(workspace, snapshotId), "repo");
}

export function snapshotTemplateMetadataPath(workspace: Workspace, snapshotId: string): string {
  return path.join(snapshotDirectory(workspace, snapshotId), "template.json");
}

export async function removeWorkspaceSnapshot(workspace: Workspace, snapshotId: string): Promise<void> {
  const snapshots = (await listWorkspaceSnapshots(workspace)).filter((snapshot) => snapshot.id !== snapshotId);
  await writeSnapshotIndex(workspace, snapshots);
  await fs.rm(snapshotDirectory(workspace, snapshotId), { recursive: true, force: true });
}

export async function pruneWorkspaceSnapshots(workspace: Workspace, retentionCount: number): Promise<void> {
  if (retentionCount < 1) return;
  const snapshots = await listWorkspaceSnapshots(workspace);
  const keep = snapshots.slice(0, retentionCount);
  const remove = snapshots.slice(retentionCount);
  if (!remove.length) return;
  await writeSnapshotIndex(workspace, keep);
  await Promise.all(remove.map((snapshot) => fs.rm(snapshotDirectory(workspace, snapshot.id), { recursive: true, force: true })));
}

function snapshotIndexPath(workspace: Workspace): string {
  return path.join(workspace.rootPath, ".runtime", "snapshots", "index.json");
}

async function writeSnapshotIndex(workspace: Workspace, snapshots: WorkspaceSnapshot[]): Promise<void> {
  const target = snapshotIndexPath(workspace);
  await fs.mkdir(path.dirname(target), { recursive: true });
  await fs.writeFile(target, `${JSON.stringify(snapshots, null, 2)}\n`, "utf8");
}

function hasErrorCode(error: unknown, code: string): boolean {
  return typeof error === "object" && error !== null && "code" in error && Reflect.get(error, "code") === code;
}
