// SPDX-License-Identifier: Apache-2.0
import { fetchJson, postJson } from "./api.js";
import { detail } from "./dom.js";
import type { JsonRecord, LoadingTarget } from "./types.js";

export interface MaintenanceActionDeps {
  routeWorkspaceId: string | null | undefined;
  refs: JsonRecord;
  withLoading: (target: LoadingTarget, asyncFn: () => Promise<unknown>, actionKey?: string) => Promise<unknown>;
  actionLockKey: (action: string, ...parts: unknown[]) => string;
  toast: (message: string, type?: string) => void;
  loadSummary: () => Promise<unknown>;
  setOutput: (subtitle: unknown, content: unknown) => void;
}

export function renderWorkspaceMaintenance(workspace: JsonRecord, deps: MaintenanceActionDeps): void {
  deps.refs.wsMaintenanceScript.value = String(workspace.maintenanceScript ?? "");
  deps.refs.wsMaintenanceEnabled.checked = Boolean(workspace.maintenanceScriptEnabled);
  deps.refs.wsMaintenanceFailurePolicy.value = String(workspace.maintenanceFailurePolicy ?? "continue");
  const hasMaintenance = Boolean(workspace.maintenanceScript);
  const status = String(workspace.maintenanceLastStatus ?? (hasMaintenance ? "not run" : "not configured"));
  deps.refs.wsMaintenanceState.textContent = status;
  deps.refs.wsMaintenanceState.className = `badge ${status === "success" ? "ok" : status === "failed" ? "danger" : status === "running" ? "warn" : "muted"}`;
  deps.refs.wsMaintenanceDetails.replaceChildren(
    detail("Auto Run", workspace.maintenanceScriptEnabled ? "enabled" : "disabled"),
    detail("Failure Policy", workspace.maintenanceFailurePolicy === "fail" ? "block command" : "continue command"),
    detail("Last Run", workspace.maintenanceLastRunAt ?? "not run yet"),
    detail("Exit Code", workspace.maintenanceLastExitCode ?? "not available"),
    detail("Log", workspace.maintenanceLastLogPath ?? "not available")
  );
}

export async function saveWorkspaceMaintenance(event: SubmitEvent, deps: MaintenanceActionDeps): Promise<void> {
  event.preventDefault();
  const workspaceId = deps.routeWorkspaceId;
  if (!workspaceId) return;
  await deps.withLoading(event.submitter, async () => {
    await postJson(`/admin/workspaces/${encodeURIComponent(String(workspaceId))}/maintenance`, {
      enabled: Boolean(deps.refs.wsMaintenanceEnabled.checked),
      failurePolicy: String(deps.refs.wsMaintenanceFailurePolicy.value ?? "continue"),
      script: String(deps.refs.wsMaintenanceScript.value ?? "")
    });
    deps.toast("Workspace maintenance saved.", "success");
    await deps.loadSummary();
  }, deps.actionLockKey("workspace-maintenance-save", workspaceId));
}

export async function runWorkspaceMaintenance(event: MouseEvent, deps: MaintenanceActionDeps): Promise<void> {
  const workspaceId = deps.routeWorkspaceId;
  if (!workspaceId) return;
  await deps.withLoading(event.currentTarget as LoadingTarget, async () => {
    await postJson(`/admin/workspaces/${encodeURIComponent(String(workspaceId))}/maintenance`, {
      enabled: Boolean(deps.refs.wsMaintenanceEnabled.checked),
      failurePolicy: String(deps.refs.wsMaintenanceFailurePolicy.value ?? "continue"),
      script: String(deps.refs.wsMaintenanceScript.value ?? "")
    });
    const result = await postJson<JsonRecord>(`/admin/workspaces/${encodeURIComponent(String(workspaceId))}/maintenance/run`, {});
    deps.setOutput(`Workspace maintenance exit ${result.exitCode}`, [result.stdout, result.stderr].filter(Boolean).join("\n") || "No output.");
    deps.toast(result.exitCode === 0 ? "Workspace maintenance completed." : "Workspace maintenance failed.", result.exitCode === 0 ? "success" : "error");
    await deps.loadSummary();
  }, deps.actionLockKey("workspace-maintenance-run", workspaceId));
}

export async function viewWorkspaceMaintenanceLog(event: MouseEvent, deps: MaintenanceActionDeps): Promise<void> {
  const workspaceId = deps.routeWorkspaceId;
  if (!workspaceId) return;
  await deps.withLoading(event.currentTarget as LoadingTarget, async () => {
    const result = await fetchJson<JsonRecord>(`/admin/workspaces/${encodeURIComponent(String(workspaceId))}/maintenance/log`);
    deps.setOutput(result.logPath ? `Workspace maintenance log: ${result.logPath}` : "Workspace maintenance log", String(result.content ?? ""));
  }, deps.actionLockKey("workspace-maintenance-log", workspaceId));
}
