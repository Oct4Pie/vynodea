// SPDX-License-Identifier: Apache-2.0
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import {
  type ApprovalMode,
  type PermissionMode,
  PolicyDeniedError,
  type RuntimeProviderName,
  type Workspace,
  type WorkspaceSetupDoctor,
  type SetupCacheEntry,
  type SetupPackagePreset,
  type RuntimeImagePreset,
  type SetupScriptTemplate,
  type RuntimeOrphanCleanupResult,
  type ExecResult
} from "@vynodea/shared";
import type { RuntimeController } from "../../runtimeController.js";
import {
  formatBytes,
  ensureRuntimeGitExcludes,
  ensurePackageManagerShims,
  attachWorkspaceSource,
  withWorkspaceRuntimeState,
  runtimeProfileFingerprint,
  setupCacheFingerprint,
  markSetupCacheStaleIfNeeded,
  redactSecretValues,
  commandEnv,
  assertWorkspaceRuntimeLogPath,
  workspaceSetupCacheImage,
  normalizeSetupScript,
} from "../../helpers/sharedHelpers.js";
import { SETUP_PACKAGE_PRESETS, RUNTIME_IMAGE_PRESETS, SETUP_SCRIPT_TEMPLATES, setupPackagePresetMap } from "../../setupPackages.js";
import { readFileTail, type Truncation } from "../../helpers/text.js";
import { isInside } from "../../../policy/permissions.js";

export interface WorkspaceLogInput {
  workspaceId?: string;
  maxBytes?: number;
  saveTruncated?: boolean;
}

export interface WorkspaceLog {
  workspaceId: string;
  logPath?: string;
  content: string;
  truncation?: Truncation;
}
import { assertAgentOutsideBypass, assertModeRuns, gateApprovalMode, gatePermissionMode } from "./folder.js";
import { bypassUserOnly, permissionMode } from "../../../policy/permissions.js";

const WORKSPACE_SETUP_TIMEOUT_MS = 900_000;
const WORKSPACE_SETUP_MAX_OUTPUT_BYTES = 1_000_000;

export class WorkspaceProfileManager {
  constructor(private readonly controller: RuntimeController) {}

  async networkStatus(workspaceId?: string): Promise<{
    workspaceId: string;
    policy: Workspace["networkPolicy"];
    status: Workspace["status"];
  }> {
    const workspace = await this.controller.workspace.status(workspaceId);
    return {
      workspaceId: workspace.id,
      policy: workspace.networkPolicy,
      status: workspace.status
    };
  }

  async setNetworkPolicy(input: {
    policy: Workspace["networkPolicy"];
    workspaceId?: string;
    approvalId?: string;
  }): Promise<Workspace> {
    const state = await this.controller.store.read();
    const workspace = this.controller.workspace.findWorkspace(state, input.workspaceId);
    if (workspace.networkPolicy !== input.policy) {
      assertAgentOutsideBypass(workspace);
      await this.controller.approval.gate({
        approvalId: input.approvalId,
        action: "workspace.setNetworkPolicy",
        risk: input.policy === "open" ? "medium" : "safe",
        workspaceId: workspace.id,
        request: { policy: input.policy },
        reason: `Change network policy to ${input.policy}`
      });

      workspace.networkPolicy = input.policy;
      workspace.lastUsedAt = new Date().toISOString();
      await this.controller.store.write(state);
      await this.controller.provider.applyAccess(workspace);
      this.controller.logger.info("Workspace network policy updated", {
        workspaceId: workspace.id,
        policy: input.policy
      });
    }
    return attachWorkspaceSource(workspace, state);
  }

  async updateWorkspaceProfile(input: {
    workspaceId?: string;
    runtimeProvider?: RuntimeProviderName;
    permissionMode?: PermissionMode;
    approvalMode?: ApprovalMode;
    runtimeImage?: string;
    runtimeEnv?: Record<string, string>;
    networkPolicy?: Workspace["networkPolicy"];
    setupPackagePresets?: string[];
    setupPackages?: string[];
    setupSecretNames?: string[];
    approvalId?: string;
  }): Promise<Workspace> {
    let state = await this.controller.store.read();
    let workspace = this.controller.workspace.findWorkspace(state, input.workspaceId);
    if (input.runtimeProvider || input.permissionMode || input.approvalMode || input.networkPolicy) assertAgentOutsideBypass(workspace);
    let changed = false;
    let providerChanged = false;
    const network = (input.networkPolicy ?? workspace.networkPolicy) !== "offline";

    if (input.runtimeProvider && workspace.runtimeProvider !== input.runtimeProvider) {
      if (input.runtimeProvider === "docker" && workspace.folderPath && process.platform === "darwin" && !isInside(workspace.folderPath, os.homedir())) {
        throw new PolicyDeniedError(`Docker on macOS only shares folders under ${os.homedir()}.`);
      }
      // A mode sent along with the provider is part of the same approval, so the card names it.
      const mode = input.permissionMode && input.permissionMode !== workspace.permissionMode ? input.permissionMode : undefined;
      if (mode && String(mode) === "bypass") throw bypassUserOnly(workspace);
      if (input.runtimeProvider === "device") await assertModeRuns(mode ?? permissionMode(workspace), network);
      await this.controller.approval.gate({
        approvalId: input.approvalId,
        action: "workspace.setRuntimeProvider",
        risk: "high",
        workspaceId: workspace.id,
        request: mode ? { runtimeProvider: input.runtimeProvider, permissionMode: mode } : { runtimeProvider: input.runtimeProvider },
        reason: mode ? `Change runtime provider to ${input.runtimeProvider} and switch to ${mode}` : `Change runtime provider to ${input.runtimeProvider}`,
        force: mode === "full-access" || undefined
      });

      const previousWorkspace = { ...workspace };
      await this.controller.process.reconcileProcessRecords(state, workspace.id);
      await this.controller.process.cleanupProcesses({ workspaceId: workspace.id });
      state = await this.controller.store.read();
      workspace = this.controller.workspace.findWorkspace(state, previousWorkspace.id);
      await this.controller.provider.destroyWorkspace(previousWorkspace);
      workspace.runtimeProvider = input.runtimeProvider;
      providerChanged = true;
      changed = true;
      if (input.permissionMode) workspace.permissionMode = input.permissionMode;
      if (workspace.runtimeProvider === "device") {
        workspace.containerName = undefined;
        workspace.networkName = undefined;
        workspace.setupCacheEnabled = false;
        workspace.setupCacheStatus = "empty";
        workspace.setupCacheImage = undefined;
        workspace.setupPackagePresets = [];
        workspace.setupPackages = [];
      } else {
        workspace.containerName = workspace.containerName ?? `vynodea_${workspace.id}_dev`;
        workspace.networkName = workspace.networkName ?? `vynodea_${workspace.id}`;
        workspace.setupCacheEnabled = workspace.setupCacheEnabled !== false;
      }
    }

    if (input.permissionMode && !providerChanged && workspace.permissionMode !== input.permissionMode) {
      await gatePermissionMode(this.controller, workspace, input.permissionMode, input.approvalId, network);
      workspace.permissionMode = input.permissionMode;
      changed = true;
    }

    if (input.approvalMode && (workspace.approvalMode ?? "rules-only") !== input.approvalMode) {
      await gateApprovalMode(this.controller, workspace, input.approvalMode, input.approvalId);
      workspace.approvalMode = input.approvalMode;
      changed = true;
    }

    if (input.networkPolicy && workspace.networkPolicy !== input.networkPolicy) {
      await this.controller.approval.gate({
        approvalId: input.approvalId,
        action: "workspace.setNetworkPolicy",
        risk: input.networkPolicy === "open" ? "medium" : "safe",
        workspaceId: workspace.id,
        request: { policy: input.networkPolicy },
        reason: `Change network policy to ${input.networkPolicy}`
      });

      workspace.networkPolicy = input.networkPolicy;
      changed = true;
    }

    if (providerChanged) {
      await this.controller.provider.createWorkspace(workspace);
      if (workspace.status === "running") await this.controller.provider.startWorkspace(workspace);
      workspace.runtimeProfileAppliedFingerprint = runtimeProfileFingerprint(workspace);
    }

    if (workspace.runtimeProvider === "device" && (input.setupPackagePresets?.length || input.setupPackages?.length)) {
      throw new PolicyDeniedError("Setup package presets require the container runtime. Use a setup script for on-device workspaces.");
    }

    if ("runtimeImage" in input) {
      const runtimeImage = normalizeRuntimeImage(input.runtimeImage);
      if (workspace.runtimeImage !== runtimeImage) {
        workspace.runtimeImage = runtimeImage;
        changed = true;
      }
    }
    if ("runtimeEnv" in input && input.runtimeEnv) {
      const runtimeEnv = normalizeRuntimeEnv(input.runtimeEnv);
      const originalEnv = workspace.runtimeEnv ?? {};
      if (JSON.stringify(originalEnv) !== JSON.stringify(runtimeEnv)) {
        workspace.runtimeEnv = runtimeEnv;
        changed = true;
      }
    }
    if ("setupPackagePresets" in input && input.setupPackagePresets) {
      const setupPackagePresets = normalizeSetupPackagePresets(input.setupPackagePresets);
      if (JSON.stringify(workspace.setupPackagePresets ?? []) !== JSON.stringify(setupPackagePresets)) {
        workspace.setupPackagePresets = setupPackagePresets;
        changed = true;
      }
    }
    if ("setupPackages" in input && input.setupPackages) {
      const setupPackages = normalizeSetupPackages(input.setupPackages);
      if (JSON.stringify(workspace.setupPackages ?? []) !== JSON.stringify(setupPackages)) {
        workspace.setupPackages = setupPackages;
        changed = true;
      }
    }
    if ("setupSecretNames" in input && input.setupSecretNames) {
      const setupSecretNames = normalizeSetupSecretNames(input.setupSecretNames);
      if (JSON.stringify(workspace.setupSecretNames ?? []) !== JSON.stringify(setupSecretNames)) {
        workspace.setupSecretNames = setupSecretNames;
        changed = true;
      }
    }

    if (changed) {
      markSetupCacheStaleIfNeeded(workspace, "runtime profile changed");
      workspace.lastUsedAt = new Date().toISOString();
      await this.controller.store.write(state);
      if (!providerChanged) await this.controller.provider.applyAccess(workspace);
      this.controller.logger.info("Workspace profile updated", { workspaceId: workspace.id });
    }
    return attachWorkspaceSource(workspace, state);
  }

  async updateWorkspaceSetup(input: {
    workspaceId?: string;
    script: string;
    enabled?: boolean;
    cacheEnabled?: boolean;
  }): Promise<Workspace> {
    const state = await this.controller.store.read();
    const workspace = this.controller.workspace.findWorkspace(state, input.workspaceId);
    const script = normalizeSetupScript(input.script);
    workspace.setupScript = script || undefined;
    workspace.setupScriptEnabled = Boolean(input.enabled && script);
    workspace.setupCacheEnabled = workspace.runtimeProvider === "device" ? false : input.cacheEnabled !== false;
    markSetupCacheStaleIfNeeded(workspace, "setup script changed");
    if (workspace.setupCacheEnabled === false) {
      workspace.setupCacheImage = undefined;
      workspace.setupCacheCreatedAt = undefined;
      workspace.setupCacheStatus = "empty";
      workspace.setupCacheStaleReason = undefined;
      workspace.setupCacheFingerprint = undefined;
    }
    if (!script) {
      workspace.setupLastStatus = "not_configured";
      workspace.setupLastExitCode = null;
      workspace.setupLastRunAt = undefined;
      workspace.setupLastLogPath = undefined;
      workspace.setupCacheStatus = "empty";
      workspace.setupCacheStaleReason = undefined;
      workspace.setupCacheFingerprint = undefined;
    }
    workspace.lastUsedAt = new Date().toISOString();
    await this.controller.store.write(state);
    this.controller.logger.info("Workspace setup script updated", {
      workspaceId: workspace.id,
      enabled: workspace.setupScriptEnabled
    });
    return attachWorkspaceSource(workspace, state);
  }

  async updateWorkspaceMaintenance(input: {
    workspaceId?: string;
    script: string;
    enabled?: boolean;
    failurePolicy?: "continue" | "fail";
  }): Promise<Workspace> {
    const state = await this.controller.store.read();
    const workspace = this.controller.workspace.findWorkspace(state, input.workspaceId);
    const script = normalizeSetupScript(input.script);
    workspace.maintenanceScript = script || undefined;
    workspace.maintenanceScriptEnabled = Boolean(input.enabled && script);
    workspace.maintenanceFailurePolicy = input.failurePolicy === "fail" ? "fail" : "continue";
    if (!script) {
      workspace.maintenanceLastStatus = "not_configured";
      workspace.maintenanceLastExitCode = null;
      workspace.maintenanceLastRunAt = undefined;
      workspace.maintenanceLastLogPath = undefined;
    }
    workspace.lastUsedAt = new Date().toISOString();
    await this.controller.store.write(state);
    this.controller.logger.info("Workspace maintenance script updated", {
      workspaceId: workspace.id,
      enabled: workspace.maintenanceScriptEnabled
    });
    return attachWorkspaceSource(workspace, state);
  }

  async runWorkspaceSetup(input: { workspaceId?: string; force?: boolean } = {}): Promise<
    ExecResult & { workspaceId: string; skipped?: boolean; logPath?: string }
  > {
    const state = await this.controller.store.read();
    const workspace = this.controller.workspace.findWorkspace(state, input.workspaceId);
    return this.runWorkspaceSetupForWorkspace(workspace, { trigger: "manual", force: input.force ?? true });
  }

  async runWorkspaceMaintenance(input: { workspaceId?: string; force?: boolean } = {}): Promise<
    ExecResult & { workspaceId: string; skipped?: boolean; logPath?: string }
  > {
    const state = await this.controller.store.read();
    const workspace = this.controller.workspace.findWorkspace(state, input.workspaceId);
    return this.runWorkspaceMaintenanceForWorkspace(workspace, { trigger: "manual", force: input.force ?? true });
  }

  async workspaceSetupLog(input: WorkspaceLogInput = {}): Promise<WorkspaceLog> {
    const state = await this.controller.store.read();
    const workspace = this.controller.workspace.findWorkspace(state, input.workspaceId);
    if (!workspace.setupLastLogPath) return { workspaceId: workspace.id, content: "No workspace setup log is available yet." };
    return this.readWorkspaceLog(workspace, workspace.setupLastLogPath, "workspace-setup-log", input);
  }

  async workspaceMaintenanceLog(input: WorkspaceLogInput = {}): Promise<WorkspaceLog> {
    const state = await this.controller.store.read();
    const workspace = this.controller.workspace.findWorkspace(state, input.workspaceId);
    if (!workspace.maintenanceLastLogPath) {
      return { workspaceId: workspace.id, content: "No workspace maintenance log is available yet." };
    }
    return this.readWorkspaceLog(workspace, workspace.maintenanceLastLogPath, "workspace-maintenance-log", input);
  }

  private async readWorkspaceLog(workspace: Workspace, logPath: string, prefix: string, input: WorkspaceLogInput): Promise<WorkspaceLog> {
    assertWorkspaceRuntimeLogPath(workspace, logPath);
    const log = await readFileTail(logPath, input.maxBytes ?? 200_000).catch(() => undefined);
    if (!log) return { workspaceId: workspace.id, logPath, content: "The log file is no longer available." };
    if (!log.truncation) return { workspaceId: workspace.id, logPath, content: log.text };
    const saved = input.saveTruncated
      ? await this.controller.fs.saveToolOutput({ workspaceId: workspace.id, sourcePath: logPath, prefix, extension: "log" })
      : undefined;
    return { workspaceId: workspace.id, logPath, content: log.text, truncation: { ...log.truncation, savedTo: saved?.path } };
  }

  async workspaceSetupDoctor(input: { workspaceId?: string } = {}): Promise<WorkspaceSetupDoctor> {
    const checks: WorkspaceSetupDoctor["checks"] = [];
    const nextActions: string[] = [];
    const state = await this.controller.store.read();
    let workspace: Workspace;
    try {
      workspace = this.controller.workspace.findWorkspace(state, input.workspaceId);
      checks.push({ level: "ok", label: "Workspace resolved", detail: `${workspace.name} (${workspace.id})` });
    } catch (error) {
      checks.push({
        level: "fail",
        label: "Workspace resolved",
        detail: error instanceof Error ? error.message : String(error)
      });
      nextActions.push("Create or switch to a workspace, then rerun setup doctor.");
      return { checks, nextActions };
    }

    const attachedWorkspace = attachWorkspaceSource(workspace, state);
    checks.push({
      level: workspace.runtimeProfileStatus === "recreate_required" ? "warn" : "ok",
      label: "Runtime profile",
      detail: workspace.runtimeProfileStatus === "recreate_required" ? "changes require runtime recreation" : "applied"
    });
    if (workspace.runtimeProfileStatus === "recreate_required") {
      nextActions.push("Recreate the runtime before relying on the current container.");
    }

    checks.push({
      level: workspace.setupCacheStatus === "stale" ? "warn" : workspace.setupCacheStatus === "ready" ? "ok" : "warn",
      label: "Setup cache",
      detail: `${workspace.setupCacheEnabled === false ? "disabled" : "enabled"} / ${workspace.setupCacheStatus ?? "empty"}${workspace.setupCacheStaleReason ? ` / ${workspace.setupCacheStaleReason}` : ""}`
    });
    if (workspace.setupCacheStatus === "stale") nextActions.push("Run workspace setup to refresh the setup cache.");

    const secrets = await this.controller.secrets.list(workspace.id);
    const missingSetupSecrets = (workspace.setupSecretNames ?? []).filter(
      (name) => !secrets.some((secret) => secret.name === name)
    );
    checks.push({
      level: missingSetupSecrets.length ? "warn" : "ok",
      label: "Setup secrets",
      detail: missingSetupSecrets.length ? `missing ${missingSetupSecrets.join(", ")}` : `${workspace.setupSecretNames?.length ?? 0} configured`
    });
    if (missingSetupSecrets.length) nextActions.push(`Add missing setup secrets: ${missingSetupSecrets.join(", ")}.`);

    checks.push({
      level: workspace.maintenanceScriptEnabled ? "ok" : workspace.maintenanceScript ? "warn" : "warn",
      label: "Maintenance script",
      detail: workspace.maintenanceScriptEnabled
        ? `enabled / ${workspace.maintenanceFailurePolicy ?? "continue"} on failure`
        : workspace.maintenanceScript
        ? "saved but disabled"
        : "not configured"
    });

    const caches = await this.controller.provider.listSetupCaches(state.workspaces.map(withWorkspaceRuntimeState));
    const cache = caches.find((entry) => entry.workspaceId === workspace.id);
    checks.push({
      level: cache?.status === "ready" ? "ok" : "warn",
      label: "Cache image",
      detail: cache ? `${cache.status}${cache.sizeBytes ? ` / ${formatBytes(cache.sizeBytes)}` : ""}` : "No setup cache image recorded for this workspace."
    });

    const running = await this.controller.provider.getWorkspaceStatus(workspace);
    if (running !== "running") {
      checks.push({
        level: "warn",
        label: "In-container PATH",
        detail: "Workspace is not running, so pnpm/runtime PATH was not checked."
      });
      nextActions.push("Start the workspace, then rerun setup doctor to verify pnpm inside the container.");
      return { workspace: attachedWorkspace, checks, nextActions };
    }

    const pathCheck = await this.controller.provider.exec(
      {
        workspaceId: workspace.id,
        cmd: "printf 'uid='; id -u; printf '\\npnpm='; command -v pnpm || true; printf '\\npnpmVersion='; pnpm --version 2>/dev/null || true; printf '\\nshim='; test -x .runtime/bin/pnpm && echo yes || echo no; printf '\\nusesPnpm='; { test -f pnpm-lock.yaml || grep -qs '\"packageManager\": *\"pnpm' package.json; } && echo yes || echo no",
        timeoutMs: 60_000,
        maxOutputBytes: 100_000,
        env: commandEnv(workspace.runtimeEnv)
      },
      workspace
    );
    const output = `${pathCheck.stdout}\n${pathCheck.stderr}`;
    const uid = output.match(/uid=(\d+)/)?.[1];
    const pnpmPath = output.match(/pnpm=([^\n]+)/)?.[1]?.trim();
    const pnpmVersion = output.match(/pnpmVersion=([^\n]+)/)?.[1]?.trim();
    const shim = output.match(/shim=([^\n]+)/)?.[1]?.trim();
    const usesPnpm = output.match(/usesPnpm=([^\n]+)/)?.[1]?.trim() === "yes";
    checks.push({
      level: uid && uid !== "0" ? "ok" : "warn",
      label: "Runtime user",
      detail: uid ? `non-root uid ${uid}` : "Could not read container user."
    });
    if (!usesPnpm) {
      checks.push({ level: "ok", label: "Package manager", detail: "This workspace does not use pnpm, so the pnpm checks were skipped." });
      return { workspace: attachedWorkspace, checks, nextActions };
    }
    checks.push({
      level: pnpmPath && pnpmVersion ? "ok" : "fail",
      label: "pnpm PATH",
      detail: pnpmPath && pnpmVersion ? `${pnpmPath} (${pnpmVersion})` : "pnpm is not available in the running workspace PATH."
    });
    checks.push({
      level: shim === "yes" ? "ok" : "warn",
      label: "Workspace pnpm shim",
      detail: shim === "yes" ? ".runtime/bin/pnpm is executable" : ".runtime/bin/pnpm is missing or not executable"
    });
    if (!pnpmPath || !pnpmVersion) {
      nextActions.push("Run workspace setup or recreate the runtime so the package-manager shim is installed and on PATH.");
    }
    return { workspace: attachedWorkspace, checks, nextActions };
  }

  async clearWorkspaceSetupCache(input: { workspaceId?: string } = {}): Promise<Workspace> {
    const state = await this.controller.store.read();
    const workspace = this.controller.workspace.findWorkspace(state, input.workspaceId);
    await this.controller.provider.clearSetupCache(workspace);
    workspace.setupCacheImage = undefined;
    workspace.setupCacheCreatedAt = undefined;
    workspace.setupCacheStatus = "empty";
    workspace.setupCacheStaleReason = undefined;
    workspace.setupCacheFingerprint = undefined;
    workspace.lastUsedAt = new Date().toISOString();
    await this.controller.store.write(state);
    this.controller.logger.info("Workspace setup cache cleared", { workspaceId: workspace.id });
    return attachWorkspaceSource(workspace, state);
  }

  async listWorkspaceSetupCaches(): Promise<SetupCacheEntry[]> {
    const state = await this.controller.store.read();
    return this.controller.provider.listSetupCaches(state.workspaces.map(withWorkspaceRuntimeState));
  }

  listSetupPackagePresets(): SetupPackagePreset[] {
    return SETUP_PACKAGE_PRESETS.map((preset) => ({ ...preset, packages: [...preset.packages] }));
  }

  listRuntimeImagePresets(): RuntimeImagePreset[] {
    return RUNTIME_IMAGE_PRESETS.map((preset) => ({ ...preset }));
  }

  listSetupScriptTemplates(): SetupScriptTemplate[] {
    return SETUP_SCRIPT_TEMPLATES.map((template) => ({ ...template }));
  }

  async pruneWorkspaceSetupCaches(input: { mode?: "stale" | "all" } = {}): Promise<{
    removed: SetupCacheEntry[];
    mode: "stale" | "all";
  }> {
    const mode = input.mode ?? "stale";
    const state = await this.controller.store.read();
    const removed = await this.controller.provider.pruneSetupCaches({
      workspaces: state.workspaces.map(withWorkspaceRuntimeState),
      mode
    });
    const removedWorkspaceIds = new Set(
      removed.map((entry) => entry.workspaceId).filter((workspaceId): workspaceId is string => Boolean(workspaceId))
    );
    if (removedWorkspaceIds.size) {
      for (const workspace of state.workspaces) {
        if (!removedWorkspaceIds.has(workspace.id)) continue;
        workspace.setupCacheImage = undefined;
        workspace.setupCacheCreatedAt = undefined;
        workspace.setupCacheStatus = "empty";
        workspace.setupCacheStaleReason = undefined;
        workspace.setupCacheFingerprint = undefined;
        workspace.lastUsedAt = new Date().toISOString();
      }
      await this.controller.store.write(state);
    }
    this.controller.logger.info("Workspace setup caches pruned", { mode, removed: removed.length });
    return { removed, mode };
  }

  async listRuntimeOrphanResources(): Promise<RuntimeOrphanCleanupResult> {
    const state = await this.controller.store.read();
    const resources = await this.controller.provider.listOrphanResources(state.workspaces.map(withWorkspaceRuntimeState));
    return { resources, removed: [] };
  }

  async pruneRuntimeOrphanResources(): Promise<RuntimeOrphanCleanupResult> {
    const state = await this.controller.store.read();
    const resources = await this.controller.provider.listOrphanResources(state.workspaces.map(withWorkspaceRuntimeState));
    const removed = await this.controller.provider.pruneOrphanResources(state.workspaces.map(withWorkspaceRuntimeState));
    return { resources, removed };
  }

  async runWorkspaceSetupForWorkspace(
    workspace: Workspace,
    input: { trigger: string; force?: boolean }
  ): Promise<ExecResult & { workspaceId: string; skipped?: boolean; logPath?: string }> {
    const packageScript = setupPackageInstallScript(
      workspace.setupPackagePresets ?? [],
      workspace.setupPackages ?? []
    );
    const userScript = normalizeSetupScript(workspace.setupScript ?? "");
    const script = [packageScript, userScript].filter(Boolean).join("\n");
    const setupEnabled = Boolean(packageScript || workspace.setupScriptEnabled);
    if (!script || (!input.force && !setupEnabled)) {
      const status = script ? "skipped" : "not_configured";
      await this.updateWorkspaceSetupResult(workspace.id, {
        setupLastStatus: status,
        setupLastExitCode: null
      });
      return {
        workspaceId: workspace.id,
        skipped: true,
        exitCode: 0,
        stdout: script
          ? "Workspace setup script is disabled."
          : "No workspace setup script or package presets configured.",
        stderr: "",
        timedOut: false,
      };
    }

    await ensureRuntimeGitExcludes(workspace);
    await ensurePackageManagerShims(workspace);
    const running = await this.controller.provider.getWorkspaceStatus(workspace);
    if (running !== "running") {
      throw new PolicyDeniedError("Workspace is not running. Start it before running setup.");
    }

    const startedAt = new Date().toISOString();
    const logPath = path.join(workspace.rootPath, ".runtime", "logs", `setup-${Date.now()}.log`);
    await fs.mkdir(path.dirname(logPath), { recursive: true });
    await this.updateWorkspaceSetupResult(workspace.id, {
      setupLastStatus: "running",
      setupLastRunAt: startedAt,
      setupLastExitCode: null,
      setupLastLogPath: logPath
    });

    const setupEnv = await this.controller.secret.workspaceSetupEnv(workspace, {
      VYNODEA_SETUP_TRIGGER: input.trigger
    });
    const setupSecretValues = await this.controller.secret.workspaceSetupSecretValues(workspace);
    let result: ExecResult;
    try {
      result = await this.controller.provider.setupExec(
        {
          workspaceId: workspace.id,
          cmd: script,
          packageInstallCmd: packageScript || undefined,
          userSetupCmd: userScript || undefined,
          timeoutMs: WORKSPACE_SETUP_TIMEOUT_MS,
          maxOutputBytes: WORKSPACE_SETUP_MAX_OUTPUT_BYTES,
          env: commandEnv(setupEnv)
        },
        workspace
      );
    } catch (error) {
      result = {
        exitCode: 1,
        stdout: "",
        stderr: error instanceof Error ? error.message : String(error),
        timedOut: false,
      };
    }

    const safeResult = {
      ...result,
      stdout: redactSecretValues(result.stdout, setupSecretValues),
      stderr: redactSecretValues(result.stderr, setupSecretValues)
    };
    const output = [
      `$ ${script}`,
      `trigger=${input.trigger}`,
      `exitCode=${safeResult.exitCode}`,
      safeResult.stdout ? `\n--- stdout ---\n${safeResult.stdout}` : "",
      safeResult.stderr ? `\n--- stderr ---\n${safeResult.stderr}` : ""
    ]
      .filter(Boolean)
      .join("\n");
    await fs.writeFile(logPath, output, "utf8");
    await this.updateWorkspaceSetupResult(workspace.id, {
      setupLastStatus: result.exitCode === 0 && !result.timedOut ? "success" : "failed",
      setupLastRunAt: startedAt,
      setupLastExitCode: result.exitCode,
      setupLastLogPath: logPath,
      ...(workspace.setupCacheEnabled !== false
        ? {
            setupCacheImage: workspaceSetupCacheImage(workspace),
            setupCacheCreatedAt:
              result.exitCode === 0 && !result.timedOut ? new Date().toISOString() : workspace.setupCacheCreatedAt,
            setupCacheStatus: result.exitCode === 0 && !result.timedOut ? "ready" : "failed",
            setupCacheStaleReason: undefined,
            setupCacheFingerprint:
              result.exitCode === 0 && !result.timedOut
                ? setupCacheFingerprint(workspace)
                : workspace.setupCacheFingerprint,
            runtimeProfileAppliedFingerprint:
              result.exitCode === 0 && !result.timedOut
                ? runtimeProfileFingerprint(workspace)
                : workspace.runtimeProfileAppliedFingerprint
          }
        : { setupCacheStatus: "empty", setupCacheStaleReason: undefined })
    });
    this.controller.logger.info("Workspace setup script finished", {
      workspaceId: workspace.id,
      trigger: input.trigger,
      exitCode: result.exitCode,
      timedOut: result.timedOut
    });
    return { ...safeResult, workspaceId: workspace.id, logPath };
  }

  async runWorkspaceMaintenanceForWorkspace(
    workspace: Workspace,
    input: { trigger: string; force?: boolean }
  ): Promise<ExecResult & { workspaceId: string; skipped?: boolean; logPath?: string }> {
    const script = normalizeSetupScript(workspace.maintenanceScript ?? "");
    if (!script || (!input.force && !workspace.maintenanceScriptEnabled)) {
      const status = script ? "skipped" : "not_configured";
      await this.updateWorkspaceMaintenanceResult(workspace.id, {
        maintenanceLastStatus: status,
        maintenanceLastExitCode: null
      });
      return {
        workspaceId: workspace.id,
        skipped: true,
        exitCode: 0,
        stdout: script
          ? "Workspace maintenance script is disabled."
          : "No workspace maintenance script configured.",
        stderr: "",
        timedOut: false,
      };
    }

    await ensureRuntimeGitExcludes(workspace);
    await ensurePackageManagerShims(workspace);
    const running = await this.controller.provider.getWorkspaceStatus(workspace);
    if (running !== "running") {
      throw new PolicyDeniedError("Workspace is not running. Start it before running maintenance.");
    }

    const startedAt = new Date().toISOString();
    const logPath = path.join(workspace.rootPath, ".runtime", "logs", `maintenance-${Date.now()}.log`);
    await fs.mkdir(path.dirname(logPath), { recursive: true });
    await this.updateWorkspaceMaintenanceResult(workspace.id, {
      maintenanceLastStatus: "running",
      maintenanceLastRunAt: startedAt,
      maintenanceLastExitCode: null,
      maintenanceLastLogPath: logPath
    });

    const maintenanceEnv = await this.controller.secret.workspaceSetupEnv(workspace, {
      VYNODEA_MAINTENANCE_TRIGGER: input.trigger
    });
    const setupSecretValues = await this.controller.secret.workspaceSetupSecretValues(workspace);
    let result: ExecResult;
    try {
      result = await this.controller.provider.exec(
        {
          workspaceId: workspace.id,
          cmd: script,
          timeoutMs: WORKSPACE_SETUP_TIMEOUT_MS,
          maxOutputBytes: WORKSPACE_SETUP_MAX_OUTPUT_BYTES,
          env: commandEnv(maintenanceEnv)
        },
        workspace
      );
    } catch (error) {
      result = {
        exitCode: 1,
        stdout: "",
        stderr: error instanceof Error ? error.message : String(error),
        timedOut: false,
      };
    }

    const safeResult = {
      ...result,
      stdout: redactSecretValues(result.stdout, setupSecretValues),
      stderr: redactSecretValues(result.stderr, setupSecretValues)
    };
    const output = [
      `$ ${script}`,
      `trigger=${input.trigger}`,
      `exitCode=${safeResult.exitCode}`,
      safeResult.stdout ? `\n--- stdout ---\n${safeResult.stdout}` : "",
      safeResult.stderr ? `\n--- stderr ---\n${safeResult.stderr}` : ""
    ]
      .filter(Boolean)
      .join("\n");
    await fs.writeFile(logPath, output, "utf8");
    await this.updateWorkspaceMaintenanceResult(workspace.id, {
      maintenanceLastStatus: result.exitCode === 0 && !result.timedOut ? "success" : "failed",
      maintenanceLastRunAt: startedAt,
      maintenanceLastExitCode: result.exitCode,
      maintenanceLastLogPath: logPath
    });
    this.controller.logger.info("Workspace maintenance script finished", {
      workspaceId: workspace.id,
      trigger: input.trigger,
      exitCode: result.exitCode,
      timedOut: result.timedOut
    });
    if ((result.exitCode !== 0 || result.timedOut) && workspace.maintenanceFailurePolicy === "fail") {
      throw new PolicyDeniedError(`Workspace maintenance failed. See ${logPath}`);
    }
    return { ...safeResult, workspaceId: workspace.id, logPath };
  }

  private async updateWorkspaceSetupResult(
    workspaceId: string,
    fields: Pick<Workspace, "setupLastStatus"> &
      Partial<
        Pick<
          Workspace,
          | "setupLastRunAt"
          | "setupLastExitCode"
          | "setupLastLogPath"
          | "setupCacheImage"
          | "setupCacheCreatedAt"
          | "setupCacheStatus"
          | "setupCacheStaleReason"
          | "setupCacheFingerprint"
          | "runtimeProfileAppliedFingerprint"
        >
      >
  ): Promise<void> {
    const state = await this.controller.store.read();
    const workspace = state.workspaces.find((item) => item.id === workspaceId);
    if (!workspace) return;
    workspace.setupLastStatus = fields.setupLastStatus;
    if ("setupLastRunAt" in fields) workspace.setupLastRunAt = fields.setupLastRunAt;
    if ("setupLastExitCode" in fields) workspace.setupLastExitCode = fields.setupLastExitCode;
    if ("setupLastLogPath" in fields) workspace.setupLastLogPath = fields.setupLastLogPath;
    if ("setupCacheImage" in fields) workspace.setupCacheImage = fields.setupCacheImage;
    if ("setupCacheCreatedAt" in fields) workspace.setupCacheCreatedAt = fields.setupCacheCreatedAt;
    if ("setupCacheStatus" in fields) workspace.setupCacheStatus = fields.setupCacheStatus;
    if ("setupCacheStaleReason" in fields) workspace.setupCacheStaleReason = fields.setupCacheStaleReason;
    if ("setupCacheFingerprint" in fields) workspace.setupCacheFingerprint = fields.setupCacheFingerprint;
    if ("runtimeProfileAppliedFingerprint" in fields) {
      workspace.runtimeProfileAppliedFingerprint = fields.runtimeProfileAppliedFingerprint;
    }
    await this.controller.store.write(state);
  }

  private async updateWorkspaceMaintenanceResult(
    workspaceId: string,
    fields: Pick<Workspace, "maintenanceLastStatus"> &
      Partial<Pick<Workspace, "maintenanceLastRunAt" | "maintenanceLastExitCode" | "maintenanceLastLogPath">>
  ): Promise<void> {
    const state = await this.controller.store.read();
    const workspace = state.workspaces.find((item) => item.id === workspaceId);
    if (!workspace) return;
    workspace.maintenanceLastStatus = fields.maintenanceLastStatus;
    if ("maintenanceLastRunAt" in fields) workspace.maintenanceLastRunAt = fields.maintenanceLastRunAt;
    if ("maintenanceLastExitCode" in fields) workspace.maintenanceLastExitCode = fields.maintenanceLastExitCode;
    if ("maintenanceLastLogPath" in fields) workspace.maintenanceLastLogPath = fields.maintenanceLastLogPath;
    await this.controller.store.write(state);
  }
}

function normalizeRuntimeImage(image: string | undefined): string | undefined {
  const value = image?.trim();
  if (!value) return undefined;
  if (!/^[a-zA-Z0-9][a-zA-Z0-9._/:@-]{0,255}$/.test(value)) {
    throw new PolicyDeniedError("Runtime image must be a Docker image reference without whitespace.");
  }
  return value;
}

function normalizeRuntimeEnv(env: Record<string, string>): Record<string, string> {
  const normalized: Record<string, string> = {};
  for (const [key, value] of Object.entries(env)) {
    if (!/^[A-Za-z_][A-Za-z0-9_]{0,63}$/.test(key)) {
      throw new PolicyDeniedError("Environment variable names must match /^[A-Za-z_][A-Za-z0-9_]{0,63}$/.");
    }
    if (value.length > 8_000) throw new PolicyDeniedError(`Environment variable ${key} is too large.`);
    normalized[key] = value;
  }
  return normalized;
}

function normalizeSetupSecretNames(names: string[]): string[] {
  const unique = Array.from(new Set(names.map((name) => name.trim()).filter(Boolean)));
  for (const name of unique) {
    if (!/^[A-Z_][A-Z0-9_]{0,63}$/.test(name)) {
      throw new PolicyDeniedError("Secret names must match /^[A-Z_][A-Z0-9_]{0,63}$/.");
    }
  }
  return unique.slice(0, 50);
}

function normalizeSetupPackagePresets(presets: string[]): string[] {
  const unique = Array.from(new Set(presets.map((preset) => preset.trim()).filter(Boolean)));
  const allowed = new Set(setupPackagePresetMap.keys());
  for (const preset of unique) {
    if (!allowed.has(preset)) throw new PolicyDeniedError(`Unsupported setup package preset: ${preset}`);
  }
  return unique.slice(0, 20);
}

function normalizeSetupPackages(packages: string[]): string[] {
  const unique = Array.from(new Set(packages.map((name) => name.trim()).filter(Boolean)));
  for (const name of unique) {
    if (!/^[a-z0-9][a-z0-9+.-]{0,119}$/u.test(name)) {
      throw new PolicyDeniedError(`Unsupported setup package name: ${name}`);
    }
  }
  return unique.slice(0, 100);
}

function setupPackageInstallScript(presets: string[], packages: string[]): string {
  const allPackages = [
    ...normalizeSetupPackagePresets(presets).flatMap((preset) => setupPackagePresetMap.get(preset)?.packages ?? []),
    ...normalizeSetupPackages(packages)
  ];
  const uniquePackages = Array.from(new Set(allPackages)).sort();
  if (!uniquePackages.length) return "";
  return [
    "export DEBIAN_FRONTEND=noninteractive",
    "apt-get update",
    `apt-get install -y --no-install-recommends ${uniquePackages.join(" ")}`,
    "rm -rf /var/lib/apt/lists/*"
  ].join("\n");
}
