// SPDX-License-Identifier: Apache-2.0
import fs from "node:fs/promises";
import path from "node:path";
import {
  NotFoundError,
  PolicyDeniedError,
  type Workspace,
  type WorkspaceSnapshot,
  type RuntimeState
} from "@vynodea/shared";
import type { RuntimeController } from "../../runtimeController.js";
import {
  formatBytes,
  ensureRuntimeGitExcludes,
  ensurePackageManagerShims
} from "../../helpers/sharedHelpers.js";
import { measureWorkspaceStorage, type WorkspaceStorageStatus } from "../../storage.js";
import {
  appendWorkspaceSnapshot,
  listWorkspaceSnapshots,
  pruneWorkspaceSnapshots,
  snapshotDirectory,
  snapshotRepoPath,
  snapshotTemplateMetadataPath
} from "../../snapshots.js";
import { readWorkspaceTemplateMetadata, templateMetadataPath } from "../../templateMetadata.js";

export class WorkspaceStorageManager {
  constructor(private readonly controller: RuntimeController) {}

  async snapshots(input: { workspaceId?: string } = {}): Promise<WorkspaceSnapshot[]> {
    const state = await this.controller.store.read();
    const workspace = this.controller.workspace.findWorkspace(state, input.workspaceId);
    return listWorkspaceSnapshots(workspace);
  }

  async storageStatus(input: { workspaceId?: string } = {}): Promise<WorkspaceStorageStatus> {
    const state = await this.controller.store.read();
    const workspace = this.controller.workspace.findWorkspace(state, input.workspaceId);
    return measureWorkspaceStorage(workspace, this.controller.config.workspaceQuotaBytes);
  }

  async createSnapshot(input: { workspaceId?: string; label?: string } = {}): Promise<WorkspaceSnapshot> {
    const state = await this.controller.store.read();
    const workspace = this.controller.workspace.findWorkspace(state, input.workspaceId);
    assertNotFolder(workspace);
    const snapshotId = id("snap");
    const now = new Date().toISOString();
    const snapshotDir = snapshotDirectory(workspace, snapshotId);
    await fs.mkdir(snapshotDir, { recursive: true });
    await fs.cp(workspace.repoPath, snapshotRepoPath(workspace, snapshotId), { recursive: true });

    const templateMetadata = await readWorkspaceTemplateMetadata(workspace).catch(() => undefined);
    if (templateMetadata) {
      await fs.writeFile(snapshotTemplateMetadataPath(workspace, snapshotId), JSON.stringify(templateMetadata, null, 2), "utf8");
    }

    const snapshot: WorkspaceSnapshot = {
      id: snapshotId,
      workspaceId: workspace.id,
      label: input.label?.trim() || undefined,
      createdAt: now
    };

    await appendWorkspaceSnapshot(workspace, snapshot);
    await pruneWorkspaceSnapshots(workspace, this.controller.config.snapshotRetentionCount);
    this.controller.logger.info("Workspace snapshot created", { workspaceId: workspace.id, snapshotId });
    return snapshot;
  }

  async restoreSnapshot(input: {
    workspaceId?: string;
    snapshotId?: string;
    approvalId?: string;
  }): Promise<{ workspace: Workspace; snapshot: WorkspaceSnapshot }> {
    const state = await this.controller.store.read();
    const workspace = this.controller.workspace.findWorkspace(state, input.workspaceId);
    assertNotFolder(workspace);
    const snapshots = await listWorkspaceSnapshots(workspace);
    const snapshot = input.snapshotId
      ? snapshots.find((item) => item.id === input.snapshotId)
      : snapshots.at(-1);

    if (!snapshot) throw new NotFoundError("Snapshot not found.");
    await this.controller.approval.gate({
      approvalId: input.approvalId,
      action: "workspace.restoreSnapshot",
      risk: "high",
      workspaceId: workspace.id,
      request: { snapshotId: snapshot.id },
      reason: `Restore workspace to snapshot ${snapshot.id}`
    });

    const snapshotStorage = await measureWorkspaceStorage(
      { ...workspace, repoPath: snapshotRepoPath(workspace, snapshot.id) },
      this.controller.config.workspaceQuotaBytes
    );
    if (snapshotStorage.repoBytes > this.controller.config.workspaceQuotaBytes) {
      throw new PolicyDeniedError(`Snapshot ${snapshot.id} exceeds the workspace quota (${formatBytes(snapshotStorage.repoBytes)} > ${formatBytes(this.controller.config.workspaceQuotaBytes)}).`);
    }

    await this.controller.process.reconcileProcessRecords(state, workspace.id);
    await this.controller.process.cleanupProcesses({ workspaceId: workspace.id });

    const wasRunning = (await this.controller.provider.getWorkspaceStatus(workspace)) === "running";
    if (wasRunning) {
      await this.controller.provider.stopWorkspace(workspace);
    }

    await fs.rm(workspace.repoPath, { recursive: true, force: true });
    await fs.mkdir(workspace.repoPath, { recursive: true });
    await fs.cp(snapshotRepoPath(workspace, snapshot.id), workspace.repoPath, { recursive: true });
    await this.assertWorkspaceQuota(workspace);

    const templateMetadataTarget = templateMetadataPath(workspace.rootPath);
    try {
      await fs.mkdir(path.dirname(templateMetadataTarget), { recursive: true });
      await fs.copyFile(snapshotTemplateMetadataPath(workspace, snapshot.id), templateMetadataTarget);
    } catch (error) {
      if (hasErrorCode(error, "ENOENT")) {
        await fs.rm(templateMetadataTarget, { force: true });
      } else {
        throw error;
      }
    }

    markWorkspaceProcessesStopped(state, workspace.id);
    workspace.lastUsedAt = new Date().toISOString();

    if (wasRunning) {
      await this.controller.provider.startWorkspace(workspace);
      workspace.status = "running";
    } else {
      workspace.status = "stopped";
    }
    await this.controller.store.write(state);

    await ensureRuntimeGitExcludes(workspace);
    await ensurePackageManagerShims(workspace);

    await this.controller.service.syncPreviewMappings(state, workspace, { closeUnmapped: true });
    this.controller.logger.info("Workspace restored to snapshot", { workspaceId: workspace.id, snapshotId: snapshot.id });
    const refreshed = await this.controller.workspace.status(workspace.id);
    return { workspace: refreshed, snapshot };
  }

  async assertWorkspaceQuota(workspace: Workspace): Promise<void> {
    if (workspace.folderPath) return;
    const storage = await measureWorkspaceStorage(workspace, this.controller.config.workspaceQuotaBytes);
    if (storage.repoBytes > storage.quotaBytes) {
      throw new PolicyDeniedError(
        `Workspace quota exceeded (${formatBytes(storage.repoBytes)} > ${formatBytes(storage.quotaBytes)}).`
      );
    }
  }
}

function hasErrorCode(error: unknown, code: string): boolean {
  return typeof error === "object" && error !== null && "code" in error && Reflect.get(error, "code") === code;
}

function id(prefix: string): string {
  return `${prefix}_${Math.random().toString(36).substring(2, 11)}`;
}

function markWorkspaceProcessesStopped(state: RuntimeState, workspaceId: string): void {
  const now = new Date().toISOString();
  for (const processRecord of state.processes) {
    if (processRecord.workspaceId !== workspaceId || processRecord.status !== "running") continue;
    processRecord.status = "stopped";
    processRecord.endedAt = now;
  }
}

// Snapshots copy and replace the whole repo, which is wrong for a folder the user owns.
function assertNotFolder(workspace: Workspace): void {
  if (workspace.folderPath) {
    throw new PolicyDeniedError("Opened folders use checkpoints, not snapshots. List them with workspace checkpoints.");
  }
}
