// SPDX-License-Identifier: Apache-2.0
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import {
  PolicyDeniedError,
  type ApprovalMode,
  type PermissionMode,
  type Workspace,
  type WorkspaceAccess,
  type WorkspaceCheckpoint
} from "@vynodea/shared";
import type { RuntimeController } from "../../runtimeController.js";
import { currentActor } from "../../actorContext.js";
import { id, runtimeProfileFingerprint, slugify } from "../../helpers/sharedHelpers.js";
import { approvalMode, assertNotRoot, bypassActive, bypassUserOnly, expandHome, isInside, permissionMode } from "../../../policy/permissions.js";
import { canonicalDirectory } from "../permissionManager.js";
import { deviceSandboxAvailability } from "../../providers/device/sandbox.js";

const modeRank: Record<PermissionMode, number> = { "read-only": 0, "workspace-write": 1, "full-access": 2 };
const approvalRank: Record<ApprovalMode, number> = { "ask-writes": 0, "rules-only": 1 };

export interface OpenFolderInput {
  path: string;
  name?: string;
  permissionMode?: PermissionMode;
  approvalMode?: ApprovalMode;
  network?: boolean;
  docker?: boolean;
  cwd?: string;
  approvalId?: string;
}

export interface AccessUpdate {
  workspaceId?: string;
  permissionMode?: PermissionMode;
  approvalMode?: ApprovalMode;
  network?: boolean;
  readableDirs?: string[];
  writableDirs?: string[];
  restrictReads?: boolean;
  approvalId?: string;
}

export class WorkspaceFolderManager {
  constructor(private readonly controller: RuntimeController) {}

  async openFolder(input: OpenFolderInput): Promise<Workspace & { reused?: boolean }> {
    const actor = currentActor();
    if (actor.kind === "agent" && !path.isAbsolute(expandHome(input.path.trim()))) {
      throw new PolicyDeniedError("Pass an absolute folder path, e.g. /Users/me/projects/app.");
    }
    const folder = await canonicalDirectory(input.path, input.cwd);
    this.controller.permissions.assertNotProtected(folder);

    const state = await this.controller.store.read();
    const existing = state.workspaces.find((workspace) => workspace.folderPath === folder);
    if (existing) {
      existing.lastUsedAt = new Date().toISOString();
      await this.controller.store.write(state);
      return { ...(await this.controller.workspace.status(existing.id)), reused: true };
    }

    const docker = input.docker === true;
    if (docker && process.platform === "darwin" && !isInside(folder, os.homedir())) {
      throw new PolicyDeniedError(`Docker on macOS only shares folders under ${os.homedir()}. Open ${folder} without Docker instead.`);
    }
    const mode = input.permissionMode ?? "workspace-write";
    if (!docker) await assertModeRuns(mode, input.network ?? false);
    const approvals = input.approvalMode ?? "rules-only";
    const network = input.network ?? docker;
    const outside = !(await this.controller.permissions.insideAllowedRoot(folder));
    if (outside || mode === "full-access" || (network && !docker)) {
      await this.controller.approval.gate({
        approvalId: input.approvalId,
        action: "workspace.openFolder",
        risk: "high",
        request: { path: folder, runtime: docker ? "docker" : "device", permissionMode: mode, approvalMode: approvals, network },
        reason: outside ? `Open ${folder}, which is outside the allowed folders` : `Open ${folder}`,
        force: true
      });
    }

    const now = new Date().toISOString();
    const name = uniqueName(input.name?.trim() || path.basename(folder) || "folder", state.workspaces);
    const slug = slugify(name);
    let project = state.projects.find((item) => item.slug === slug);
    if (!project) {
      project = { id: id("proj"), name, slug, createdAt: now };
      state.projects.push(project);
    }
    const workspaceId = id("ws");
    const rootPath = path.join(this.controller.config.workspaceRoot, workspaceId);
    const workspace: Workspace = {
      id: workspaceId,
      projectId: project.id,
      name,
      slug,
      runtimeProvider: docker ? "docker" : "device",
      rootPath,
      repoPath: folder,
      folderPath: folder,
      status: "created",
      createdAt: now,
      lastUsedAt: now,
      networkPolicy: network ? "open" : "offline",
      permissionMode: mode,
      approvalMode: approvals,
      // Sandboxed commands only read the folder and toolchain paths unless the user widens it.
      ...(docker ? {} : { restrictReads: true }),
      ...(docker ? { containerName: `vynodea_${workspaceId}_dev`, networkName: `vynodea_${workspaceId}`, setupCacheEnabled: false } : {})
    };
    await fs.mkdir(path.join(rootPath, ".runtime", "logs"), { recursive: true });
    try {
      await this.controller.provider.createWorkspace(workspace);
      await this.controller.provider.startWorkspace(workspace);
    } catch (error) {
      await this.controller.provider.destroyWorkspace(workspace).catch(() => undefined);
      await fs.rm(rootPath, { recursive: true, force: true });
      throw error;
    }
    workspace.status = "running";
    workspace.runtimeProfileAppliedFingerprint = runtimeProfileFingerprint(workspace);
    state.workspaces.push(workspace);
    await this.controller.store.write(state);
    this.controller.logger.info("Folder opened", { workspaceId, folder, runtime: workspace.runtimeProvider, mode });
    return this.controller.workspace.status(workspaceId);
  }

  async updateAccess(input: AccessUpdate): Promise<Workspace> {
    const state = await this.controller.store.read();
    const workspace = this.controller.workspace.findWorkspace(state, input.workspaceId);
    assertAgentOutsideBypass(workspace);
    // While settings fail their signature every workspace is forced read-only, so a change here would not take effect.
    if (!(await this.controller.policyIntegrity()).ok) {
      throw new PolicyDeniedError("Permission settings were changed outside Vynodea, so access can't be changed. Check them and run `vynodea permissions reseal` first.");
    }
    if (input.permissionMode && input.permissionMode !== permissionMode(workspace)) {
      await gatePermissionMode(this.controller, workspace, input.permissionMode, input.approvalId, input.network);
      workspace.permissionMode = input.permissionMode;
      workspace.runtimeProfileAppliedFingerprint = runtimeProfileFingerprint(workspace);
    }
    if (input.approvalMode && input.approvalMode !== approvalMode(workspace)) {
      await gateApprovalMode(this.controller, workspace, input.approvalMode, input.approvalId);
      workspace.approvalMode = input.approvalMode;
    }
    if (input.network !== undefined && input.network !== (workspace.networkPolicy !== "offline")) {
      const policy = input.network ? "open" : "offline";
      if (input.network) {
        await this.controller.approval.gate({
          approvalId: input.approvalId,
          action: "workspace.setNetworkPolicy",
          risk: "medium",
          workspaceId: workspace.id,
          request: { policy },
          reason: "Turn network on"
        });
      }
      workspace.networkPolicy = policy;
    }
    if (input.readableDirs || input.writableDirs) {
      if (!workspace.folderPath) throw new PolicyDeniedError("Extra folders are only for opened folders.");
      const readableDirs = input.readableDirs ? await this.canonicalDirs(input.readableDirs) : workspace.readableDirs ?? [];
      const writableDirs = input.writableDirs ? await this.canonicalDirs(input.writableDirs) : workspace.writableDirs ?? [];
      const added = [...readableDirs, ...writableDirs].filter((dir) => ![...(workspace.readableDirs ?? []), ...(workspace.writableDirs ?? [])].includes(dir));
      const promoted = writableDirs.filter((dir) => !(workspace.writableDirs ?? []).includes(dir));
      if (added.length || promoted.length) {
        await this.controller.approval.gate({
          approvalId: input.approvalId,
          action: "workspace.setAccessDirs",
          risk: "high",
          workspaceId: workspace.id,
          request: { readableDirs, writableDirs },
          reason: `Allow extra folders: ${[...new Set([...added, ...promoted])].join(", ")}`,
          force: true
        });
      }
      workspace.readableDirs = readableDirs.length ? readableDirs : undefined;
      workspace.writableDirs = writableDirs.length ? writableDirs : undefined;
    }
    if (input.restrictReads !== undefined && input.restrictReads !== Boolean(workspace.restrictReads)) {
      if (workspace.runtimeProvider !== "device") throw new PolicyDeniedError("Read limits apply to on-device workspaces. Docker workspaces only see the container.");
      if (!input.restrictReads) {
        await this.controller.approval.gate({
          approvalId: input.approvalId,
          action: "workspace.setAccessDirs",
          risk: "medium",
          workspaceId: workspace.id,
          request: { restrictReads: false },
          reason: "Let commands read outside the folder",
          force: true
        });
      }
      workspace.restrictReads = input.restrictReads || undefined;
    }
    workspace.lastUsedAt = new Date().toISOString();
    await this.controller.store.write(state);
    await this.controller.provider.applyAccess(workspace);
    this.controller.logger.info("Workspace access updated", { workspaceId: workspace.id });
    return this.controller.workspace.status(workspace.id);
  }

  async access(workspaceId?: string): Promise<WorkspaceAccess> {
    const state = await this.controller.store.read();
    return this.controller.permissions.access(this.controller.workspace.findWorkspace(state, workspaceId));
  }

  async checkpoints(input: { workspaceId?: string } = {}): Promise<WorkspaceCheckpoint[]> {
    const state = await this.controller.store.read();
    return this.controller.checkpoints.list(this.controller.workspace.findWorkspace(state, input.workspaceId));
  }

  async createCheckpoint(input: { workspaceId?: string } = {}): Promise<WorkspaceCheckpoint> {
    const state = await this.controller.store.read();
    return this.controller.checkpoints.create(this.controller.workspace.findWorkspace(state, input.workspaceId));
  }

  async restoreCheckpoint(input: { workspaceId?: string; checkpointId: string; approvalId?: string }) {
    const state = await this.controller.store.read();
    const workspace = this.controller.workspace.findWorkspace(state, input.workspaceId);
    await this.controller.permissions.gateRestore(workspace, input.checkpointId, input.approvalId);
    return this.controller.checkpoints.restore(workspace, input.checkpointId);
  }

  private async canonicalDirs(dirs: string[]): Promise<string[]> {
    const result: string[] = [];
    for (const dir of dirs) {
      if (!path.isAbsolute(expandHome(dir.trim()))) throw new PolicyDeniedError(`Extra folders need absolute paths: ${dir}`);
      const real = await canonicalDirectory(dir);
      this.controller.permissions.assertNotProtected(real);
      if (!result.includes(real)) result.push(real);
    }
    return result;
  }
}

export function assertAgentOutsideBypass(workspace: Workspace): void {
  if (currentActor().kind === "agent" && bypassActive(workspace)) throw bypassUserOnly(workspace);
}

export async function gatePermissionMode(controller: RuntimeController, workspace: Workspace, mode: PermissionMode, approvalId?: string, network = workspace.networkPolicy !== "offline"): Promise<void> {
  if (String(mode) === "bypass") throw bypassUserOnly(workspace);
  if (workspace.runtimeProvider === "device") await assertModeRuns(mode, network);
  if (modeRank[mode] <= modeRank[permissionMode(workspace)]) return;
  await controller.approval.gate({
    approvalId,
    action: "workspace.setPermissionMode",
    risk: mode === "full-access" ? "high" : "medium",
    workspaceId: workspace.id,
    request: { permissionMode: mode },
    reason: `Switch to ${mode}`,
    force: mode === "full-access"
  });
}

export async function gateApprovalMode(controller: RuntimeController, workspace: Workspace, mode: ApprovalMode, approvalId?: string): Promise<void> {
  if (approvalRank[mode] <= approvalRank[approvalMode(workspace)]) return;
  await controller.approval.gate({
    approvalId,
    action: "workspace.setApprovalMode",
    risk: "high",
    workspaceId: workspace.id,
    request: { approvalMode: mode },
    reason: `Set approvals to ${mode}`,
    force: true
  });
}

// On the machine, full-access runs commands as this user, and the other modes need the OS sandbox.
export async function assertModeRuns(mode: PermissionMode, network: boolean): Promise<void> {
  if (mode === "full-access") {
    assertNotRoot("full-access");
    return;
  }
  const sandbox = await deviceSandboxAvailability(network);
  if (!sandbox.available) {
    throw new PolicyDeniedError(`${mode} needs an OS sandbox. ${sandbox.reason ?? ""} Use full-access or Docker.`.replace(/\s+/g, " "));
  }
}

function uniqueName(base: string, workspaces: Workspace[]): string {
  const taken = new Set(workspaces.map((workspace) => workspace.slug));
  if (!taken.has(slugify(base))) return base;
  for (let index = 2; ; index += 1) {
    const candidate = `${base}-${index}`;
    if (!taken.has(slugify(candidate))) return candidate;
  }
}
