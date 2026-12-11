// SPDX-License-Identifier: Apache-2.0
import fs from "node:fs/promises";
import { createWriteStream, renameSync } from "node:fs";
import type { ChildProcess } from "node:child_process";
import path from "node:path";
import {
  type ManagedProcess,
  type ExecInput,
  type ExecResult,
  type JsonObject,
  type RuntimeState,
  type Workspace,
  NotFoundError,
  PolicyDeniedError
} from "@vynodea/shared";
import type { RuntimeController } from "../runtimeController.js";
import type { RunningProcess } from "../types.js";
import { currentActor } from "../actorContext.js";
import { resolveWorkspacePath } from "../../policy/pathPolicy.js";
import { effectiveMode } from "../../policy/permissions.js";
import type { ProviderExecInput } from "../types.js";
import {
  id,
  commandEnv,
  ensureRuntimeGitExcludes,
  ensurePackageManagerShims,
  normalizePackageManagerCommand
} from "../helpers/sharedHelpers.js";
import { readFileTail, type ClippedText } from "../helpers/text.js";

export class ProcessManager {
  constructor(private readonly controller: RuntimeController) {}

  private findWorkspace(state: RuntimeState, workspaceId?: string): Workspace {
    if (!workspaceId) throw new PolicyDeniedError("workspaceId is required.");
    const workspace = state.workspaces.find((item) => item.id === workspaceId);
    if (!workspace) throw new NotFoundError("Workspace not found.");
    return workspace;
  }

  async exec(input: Omit<ExecInput, "workspaceId"> & { workspaceId?: string }): Promise<ExecResult> {
    const state = await this.controller.store.read();
    const workspace = this.findWorkspace(state, input.workspaceId);
    const cmd = normalizePackageManagerCommand(input.cmd);
    await this.controller.permissions.gateCommand(workspace, { cmd, cwd: input.cwd ?? ".", action: "exec.run", approvalId: input.approvalId });
    await assertWorkspaceCwd(workspace.repoPath, input.cwd ?? ".");
    await ensureRuntimeGitExcludes(workspace);
    await ensurePackageManagerShims(workspace);
    const status = await this.controller.provider.getWorkspaceStatus(workspace);
    if (status !== "running") {
      throw new PolicyDeniedError("Workspace is not running. Start it first.");
    }
    await this.controller.workspace.runWorkspaceMaintenanceForWorkspace(workspace, { trigger: "exec", force: false });
    if (effectiveMode(workspace) !== "read-only") await this.controller.checkpoints.beforeWrite(workspace);
    this.controller.logger.debug("Executing workspace command", { workspaceId: workspace.id, cmd, cwd: input.cwd ?? "." });
    const result = await this.controller.provider.exec(await this.providerInput(workspace, { ...input, cmd }), workspace);
    this.controller.logger.info("Workspace command finished", { workspaceId: workspace.id, cmd, exitCode: result.exitCode, timedOut: result.timedOut });
    return result;
  }

  async startProcess(input: Omit<ExecInput, "workspaceId"> & { workspaceId?: string }): Promise<ManagedProcess> {
    const state = await this.controller.store.read();
    const workspace = this.findWorkspace(state, input.workspaceId);
    const cmd = normalizePackageManagerCommand(input.cmd);
    await this.controller.permissions.gateCommand(workspace, { cmd, cwd: input.cwd ?? ".", action: "exec.start", approvalId: input.approvalId });
    const cwd = input.cwd ?? ".";
    await assertWorkspaceCwd(workspace.repoPath, cwd);
    await ensureRuntimeGitExcludes(workspace);
    await ensurePackageManagerShims(workspace);
    const status = await this.controller.provider.getWorkspaceStatus(workspace);
    if (status !== "running") {
      throw new PolicyDeniedError("Workspace is not running. Start it first.");
    }
    await this.controller.workspace.runWorkspaceMaintenanceForWorkspace(workspace, { trigger: "process", force: false });
    if (effectiveMode(workspace) !== "read-only") await this.controller.checkpoints.beforeWrite(workspace);

    const processId = id("proc");
    const actor = currentActor();
    const logPath = path.join(workspace.rootPath, ".runtime", "logs", `${processId}.log`);
    await fs.mkdir(path.dirname(logPath), { recursive: true });
    const logStream = cappedLog(logPath);
    const running = await this.controller.provider.startProcess(await this.providerInput(workspace, { ...input, cmd }), workspace, processId);
    const { child } = running;
    child.stdout?.on("data", logStream.write);
    child.stderr?.on("data", logStream.write);
    this.controller.runningProcesses.set(processId, running);

    const record: ManagedProcess = {
      id: processId,
      workspaceId: workspace.id,
      cmd,
      cwd,
      status: "running",
      startedAt: new Date().toISOString(),
      logPath,
      ...processHints(cmd),
      runtimeOwned: true,
      agentId: actor.kind === "agent" ? actor.agentId : undefined,
      owner: this.controller.owner,
      stopToolCall: { tool: "exec_manage", arguments: { action: "stop", processId } },
      logsToolCall: { tool: "exec_inspect", arguments: { action: "logs", processId } }
    };
    await this.upsertProcess(record);
    this.controller.logger.info("Workspace process started", { workspaceId: workspace.id, processId, cmd });

    child.on("exit", (code) => {
      void this.markProcessExited(processId, code).finally(() => {
        this.controller.runningProcesses.delete(processId);
        logStream.end();
      });
    });

    return record;
  }

  // Container paths in commandEnv mean nothing on the host, so device commands get only the workspace env.
  private async providerInput(workspace: Workspace, input: Omit<ExecInput, "workspaceId"> & { workspaceId?: string }): Promise<ProviderExecInput> {
    const env = { ...workspace.runtimeEnv, ...input.env };
    if (workspace.runtimeProvider !== "device") return { ...input, workspaceId: workspace.id, env: commandEnv(env) };
    return { ...input, workspaceId: workspace.id, env, sandbox: await this.controller.permissions.sandboxPolicy(workspace) };
  }

  async listProcesses(input: { workspaceId?: string; all?: boolean } = {}): Promise<ManagedProcess[]> {
    const state = await this.controller.store.read();
    const workspace = input.all && !input.workspaceId ? undefined : this.findWorkspace(state, input.workspaceId);
    await this.reconcileProcessRecords(state, workspace?.id);
    return state.processes
      .filter((processRecord) => !workspace || processRecord.workspaceId === workspace.id)
      .map((processRecord) => withProcessHints(processRecord, this.controller.runningProcesses.has(processRecord.id)));
  }

  async processLogs(input: { processId: string; maxBytes?: number; workspaceId?: string; saveTruncated?: boolean }): Promise<ClippedText> {
    const state = await this.controller.store.read();
    const processRecord = state.processes.find((item) => item.id === input.processId);
    if (!processRecord) throw new NotFoundError(`Process not found: ${input.processId}`);
    if (input.workspaceId && processRecord.workspaceId !== input.workspaceId) {
      throw new NotFoundError(`Process not found in workspace: ${input.processId}`);
    }
    const log = await readFileTail(processRecord.logPath, input.maxBytes ?? 100_000).catch((error: unknown): ClippedText => {
      if (hasErrorCode(error, "ENOENT")) return { text: "" };
      throw error;
    });
    if (!log.truncation || !input.saveTruncated) return log;
    const saved = await this.controller.fs.saveToolOutput({ workspaceId: processRecord.workspaceId, sourcePath: processRecord.logPath, prefix: "process-log", extension: "log" });
    return { text: log.text, truncation: { ...log.truncation, savedTo: saved.path } };
  }

  async stopProcess(input: { processId: string; workspaceId?: string }): Promise<ManagedProcess> {
    const state = await this.controller.store.read();
    const processRecord = state.processes.find((item) => item.id === input.processId);
    if (!processRecord) throw new NotFoundError(`Process not found: ${input.processId}`);
    if (input.workspaceId && processRecord.workspaceId !== input.workspaceId) {
      throw new NotFoundError(`Process not found in workspace: ${input.processId}`);
    }
    const running = this.controller.runningProcesses.get(input.processId);
    if (running && isAlive(running.child)) await terminate(running);
    processRecord.status = "stopped";
    processRecord.endedAt = new Date().toISOString();
    await this.controller.store.write(state);
    this.controller.logger.info("Workspace process stopped", { processId: input.processId });
    return processRecord;
  }

  async cleanupProcesses(input: { processId?: string; workspaceId?: string } = {}): Promise<JsonObject> {
    const state = await this.controller.store.read();
    const wId = input.workspaceId;
    if (!wId) throw new PolicyDeniedError("workspaceId is required.");
    const workspace = this.findWorkspace(state, wId);
    const now = new Date().toISOString();
    const targetProcesses = state.processes.filter(
      (processRecord) =>
        processRecord.workspaceId === workspace.id &&
        (!input.processId || processRecord.id === input.processId) &&
        (processRecord.status === "running" || processRecord.status === "unknown")
    );
    if (input.processId && targetProcesses.length === 0) {
      throw new NotFoundError(`Process not found or already stopped: ${input.processId}`);
    }

    const stoppedProcessIds: string[] = [];
    const markedUnknownProcessIds: string[] = [];
    for (const processRecord of targetProcesses) {
      const running = this.controller.runningProcesses.get(processRecord.id);
      if (running && isAlive(running.child)) {
        await terminate(running);
        processRecord.status = "stopped";
        processRecord.endedAt = now;
        stoppedProcessIds.push(processRecord.id);
        continue;
      }
      processRecord.status = "unknown";
      processRecord.endedAt = processRecord.endedAt ?? now;
      markedUnknownProcessIds.push(processRecord.id);
    }

    const openPreviewsBefore = new Set(
      state.previews.filter((preview) => preview.workspaceId === workspace.id && preview.status === "open").map((preview) => preview.id)
    );
    await this.controller.service.syncPreviewMappings(state, workspace, { closeUnmapped: true });
    const closedPreviewIds = state.previews
      .filter((preview) => preview.workspaceId === workspace.id && preview.status === "closed" && openPreviewsBefore.has(preview.id))
      .map((preview) => preview.id);

    await this.controller.store.write(state);
    this.controller.logger.info("Workspace process cleanup completed", {
      workspaceId: workspace.id,
      stoppedProcessIds,
      markedUnknownProcessIds,
      closedPreviewIds
    });
    return {
      workspaceId: workspace.id,
      targetedProcessIds: targetProcesses.map((processRecord) => processRecord.id),
      stoppedProcessIds,
      markedUnknownProcessIds,
      closedPreviewIds,
      remainingRunningProcessIds: state.processes
        .filter((processRecord) => processRecord.workspaceId === workspace.id && processRecord.status === "running")
        .map((processRecord) => processRecord.id)
    };
  }

  async upsertProcess(processRecord: ManagedProcess): Promise<void> {
    const state = await this.controller.store.read();
    const index = state.processes.findIndex((item) => item.id === processRecord.id);
    if (index >= 0) state.processes[index] = processRecord;
    else state.processes.push(processRecord);
    await this.controller.store.write(state);
  }

  async markProcessExited(processId: string, exitCode: number | null): Promise<void> {
    const state = await this.controller.store.read();
    const processRecord = state.processes.find((item) => item.id === processId);
    if (!processRecord) return;
    if (processRecord.status === "running") {
      processRecord.status = exitCode === 0 ? "exited" : "error";
    }
    processRecord.exitCode = exitCode;
    processRecord.endedAt = new Date().toISOString();
    await this.controller.store.write(state);
  }

  async reconcileProcessRecords(state: RuntimeState, workspaceId?: string): Promise<void> {
    const now = new Date().toISOString();
    let changed = false;
    for (const processRecord of state.processes) {
      if (workspaceId && processRecord.workspaceId !== workspaceId) continue;
      if (processRecord.status !== "running") continue;
      // Another runtime holds this child (a stdio agent, the dashboard) and keeps its row current.
      if (processRecord.owner && processRecord.owner !== this.controller.owner && ownerAlive(processRecord.owner)) continue;

      const child = this.controller.runningProcesses.get(processRecord.id)?.child;
      if (child && isAlive(child)) {
        if (processRecord.runtimeOwned !== true) {
          processRecord.runtimeOwned = true;
          changed = true;
        }
        continue;
      }
      if (child && child.exitCode !== null) {
        processRecord.status = child.exitCode === 0 ? "exited" : "error";
        processRecord.exitCode = child.exitCode;
        processRecord.endedAt = now;
        processRecord.runtimeOwned = false;
        processRecord.lifecycleNote = "Process finished before the runtime reconciled the process list.";
        changed = true;
        continue;
      }

      processRecord.status = "unknown";
      processRecord.endedAt = processRecord.endedAt ?? now;
      processRecord.runtimeOwned = false;
      processRecord.lifecycleNote = "Runtime no longer owns this process handle, usually because the runtime restarted. The process may still own its port; use cleanup or restart the service to reconcile it.";
      changed = true;
    }
    if (changed) await this.controller.store.write(state);
  }
}

async function assertWorkspaceCwd(repoPath: string, cwd: string): Promise<void> {
  if (cwd === ".") return;
  if (path.isAbsolute(cwd)) {
    throw new PolicyDeniedError(`cwd must be relative to the workspace root, got ${cwd}.`);
  }
  await resolveWorkspacePath(repoPath, cwd, { mustExist: true });
}

function detectPortFromText(text: string): number | null {
  const patterns = [
    /127\.0\.0\.1:(\d{2,5})/,
    /localhost:(\d{2,5})/,
    /--port\s+(\d{2,5})/,
    /\bport\s+(\d{2,5})\b/i
  ];
  for (const pattern of patterns) {
    const match = text.match(pattern);
    if (match) return Number(match[1]);
  }
  return null;
}

function isDashboardCommand(command: string): boolean {
  return /\bdashboard\b/i.test(command);
}

function processHints(cmd: string): Pick<ManagedProcess, "portHint" | "urlHint" | "startNote"> {
  const portHint = detectPortFromText(cmd) ?? undefined;
  const urlHint = portHint ? `http://127.0.0.1:${portHint}` : undefined;
  const startNote = isDashboardCommand(cmd) && portHint
    ? "Dashboard command detected. If another dashboard already owns this port, this process may exit while the older process keeps serving it."
    : undefined;
  return { portHint, urlHint, startNote };
}

function withProcessHints(processRecord: ManagedProcess, runtimeOwned?: boolean): ManagedProcess {
  return {
    ...processHints(processRecord.cmd),
    ...processRecord,
    ...(runtimeOwned === undefined ? {} : { runtimeOwned })
  };
}

function hasErrorCode(error: unknown, code: string): boolean {
  return typeof error === "object" && error !== null && "code" in error && Reflect.get(error, "code") === code;
}

function ownerAlive(owner: string): boolean {
  try {
    process.kill(Number(owner.split(":")[0]), 0);
    return true;
  } catch (error) {
    return typeof error === "object" && error !== null && Reflect.get(error, "code") === "EPERM";
  }
}

function isAlive(child: ChildProcess): boolean {
  return child.exitCode === null && child.signalCode === null;
}

async function terminate(running: RunningProcess): Promise<void> {
  await running.signal("SIGTERM");
  await waitForExit(running.child, 2_000);
  if (isAlive(running.child)) {
    await running.signal("SIGKILL");
    await waitForExit(running.child, 1_000);
  }
}

function waitForExit(child: ChildProcess, timeoutMs: number): Promise<void> {
  if (!isAlive(child)) return Promise.resolve();
  return new Promise<void>((resolve) => {
    const timer = setTimeout(() => {
      resolve();
    }, timeoutMs);
    child.once("exit", () => {
      clearTimeout(timer);
      resolve();
    });
  });
}

// A dev server can log for days. Past 10 MB its log moves to <name>.1, replacing the one
// before, so each process keeps about 20 MB at most.
function cappedLog(logPath: string, cap = 10 * 1024 * 1024): { write: (chunk: Buffer) => void; end: () => void } {
  let stream = createWriteStream(logPath, { flags: "a" });
  let size = 0;
  let stopped = false;
  return {
    write: (chunk) => {
      if (stopped) return;
      if (size + chunk.length > cap) {
        stream.end();
        try {
          renameSync(logPath, `${logPath}.1`);
        } catch {
          stopped = true;
          return;
        }
        stream = createWriteStream(logPath, { flags: "w" });
        size = 0;
      }
      size += chunk.length;
      stream.write(chunk);
    },
    end: () => stream.end()
  };
}
