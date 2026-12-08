// SPDX-License-Identifier: Apache-2.0
import type { ChildProcess } from "node:child_process";
import type { ExecInput, ExecResult, Preview, RuntimeOrphanResource, RuntimeProviderCapability, Service, SetupCacheEntry, Workspace, WorkspaceStatus } from "@vynodea/shared";

// What an on-device sandbox may touch. Paths are real paths; deny and allow lists are regexes.
export interface SandboxPolicy {
  folder: string;
  readable: string[];
  writable: string[];
  runtime: string[];
  hidden: string[];
  denyEnvFiles: boolean;
  allowRead: string[];
  denyRead: string[];
  denyWrite: string[];
  network: boolean;
  restrictReads: boolean;
  /** System and toolchain paths commands may read when reads are restricted. */
  toolchain: string[];
  home: string;
  tmp: string;
}

export type ProviderExecInput = ExecInput & { sandbox?: SandboxPolicy };

export type SetupExecInput = ProviderExecInput & {
  packageInstallCmd?: string;
  userSetupCmd?: string;
};

export interface RunningProcess {
  child: ChildProcess;
  signal(signal: "SIGTERM" | "SIGKILL"): Promise<void>;
}

export interface RuntimeProvider {
  createWorkspace(workspace: Workspace): Promise<void>;
  destroyWorkspace(workspace: Workspace): Promise<void>;
  startWorkspace(workspace: Workspace): Promise<void>;
  recreateWorkspace(workspace: Workspace): Promise<void>;
  stopWorkspace(workspace: Workspace): Promise<void>;
  getWorkspaceStatus(workspace: Workspace): Promise<WorkspaceStatus>;
  exec(input: ProviderExecInput, workspace: Workspace): Promise<ExecResult>;
  setupExec(input: SetupExecInput, workspace: Workspace): Promise<ExecResult>;
  clearSetupCache(workspace: Workspace): Promise<void>;
  listSetupCaches(workspaces: Workspace[]): Promise<SetupCacheEntry[]>;
  pruneSetupCaches(input: { workspaces: Workspace[]; mode: "stale" | "all" }): Promise<SetupCacheEntry[]>;
  listOrphanResources(workspaces: Workspace[]): Promise<RuntimeOrphanResource[]>;
  pruneOrphanResources(workspaces: Workspace[]): Promise<RuntimeOrphanResource[]>;
  startProcess(input: ProviderExecInput, workspace: Workspace, processId: string): Promise<RunningProcess>;
  listServices(workspace: Workspace): Promise<Service[]>;
  startService(input: { workspace: Workspace; service: string }): Promise<void>;
  stopService(input: { workspace: Workspace; service: string }): Promise<void>;
  applyNetworkPolicy(workspace: Workspace): Promise<void>;
  getServiceLogs(input: { workspace: Workspace; service: string; tail?: number }): Promise<string>;
  restartService(input: { workspace: Workspace; service: string }): Promise<void>;
  exposePort(input: { workspace: Workspace; previewId: string; port: number }): Promise<Omit<Preview, "id" | "workspaceId" | "port" | "status" | "createdAt" | "closedAt">>;
  closePort(input: { preview: Preview }): Promise<void>;
}

export interface RuntimeProviderRegistry {
  runtimeCapabilities(): Promise<RuntimeProviderCapability[]>;
}

export function hasRuntimeProviderRegistry(provider: RuntimeProvider): provider is RuntimeProvider & RuntimeProviderRegistry {
  return typeof Reflect.get(provider, "runtimeCapabilities") === "function";
}
