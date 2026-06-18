// SPDX-License-Identifier: Apache-2.0
import type { ChildProcess } from "node:child_process";
import {
  RuntimeError,
  type ExecInput,
  type ExecResult,
  type Preview,
  type RuntimeOrphanResource,
  type RuntimeProviderCapability,
  type RuntimeProviderName,
  type Service,
  type SetupCacheEntry,
  type Workspace,
  type WorkspaceStatus
} from "@vynodea/shared";
import type { RuntimeProvider, RuntimeProviderRegistry, SetupExecInput } from "../../types.js";

type ProviderMap = Partial<Record<RuntimeProviderName, RuntimeProvider>>;

export class RuntimeProviderRouter implements RuntimeProvider, RuntimeProviderRegistry {
  constructor(private readonly providers: ProviderMap) {}

  async runtimeCapabilities(): Promise<RuntimeProviderCapability[]> {
    const capabilities: RuntimeProviderCapability[] = [];
    for (const providerName of runtimeProviderNames) {
      const provider = this.providers[providerName];
      if (!provider) {
        capabilities.push(unavailableProviderCapability(providerName));
        continue;
      }
      const registry = providerRegistry(provider);
      if (!registry) {
        capabilities.push(genericProviderCapability(providerName));
        continue;
      }
      capabilities.push(...await registry.runtimeCapabilities());
    }
    return capabilities;
  }

  createWorkspace(workspace: Workspace): Promise<void> {
    return this.providerFor(workspace).createWorkspace(workspace);
  }

  destroyWorkspace(workspace: Workspace): Promise<void> {
    return this.providerFor(workspace).destroyWorkspace(workspace);
  }

  startWorkspace(workspace: Workspace): Promise<void> {
    return this.providerFor(workspace).startWorkspace(workspace);
  }

  recreateWorkspace(workspace: Workspace): Promise<void> {
    return this.providerFor(workspace).recreateWorkspace(workspace);
  }

  stopWorkspace(workspace: Workspace): Promise<void> {
    return this.providerFor(workspace).stopWorkspace(workspace);
  }

  getWorkspaceStatus(workspace: Workspace): Promise<WorkspaceStatus> {
    return this.providerFor(workspace).getWorkspaceStatus(workspace);
  }

  exec(input: ExecInput, workspace: Workspace): Promise<ExecResult> {
    return this.providerFor(workspace).exec(input, workspace);
  }

  setupExec(input: SetupExecInput, workspace: Workspace): Promise<ExecResult> {
    return this.providerFor(workspace).setupExec(input, workspace);
  }

  clearSetupCache(workspace: Workspace): Promise<void> {
    return this.providerFor(workspace).clearSetupCache(workspace);
  }

  async listSetupCaches(workspaces: Workspace[]): Promise<SetupCacheEntry[]> {
    const entries: SetupCacheEntry[] = [];
    for (const [providerName, providerWorkspaces] of groupWorkspacesByProvider(workspaces)) {
      entries.push(...await this.providerByName(providerName).listSetupCaches(providerWorkspaces));
    }
    return entries;
  }

  async pruneSetupCaches(input: { workspaces: Workspace[]; mode: "stale" | "all" }): Promise<SetupCacheEntry[]> {
    const entries: SetupCacheEntry[] = [];
    for (const [providerName, providerWorkspaces] of groupWorkspacesByProvider(input.workspaces)) {
      entries.push(...await this.providerByName(providerName).pruneSetupCaches({ workspaces: providerWorkspaces, mode: input.mode }));
    }
    return entries;
  }

  async listOrphanResources(workspaces: Workspace[]): Promise<RuntimeOrphanResource[]> {
    const resources: RuntimeOrphanResource[] = [];
    for (const [providerName, providerWorkspaces] of groupWorkspacesByProvider(workspaces)) {
      resources.push(...await this.providerByName(providerName).listOrphanResources(providerWorkspaces));
    }
    return resources;
  }

  async pruneOrphanResources(workspaces: Workspace[]): Promise<RuntimeOrphanResource[]> {
    const resources: RuntimeOrphanResource[] = [];
    for (const [providerName, providerWorkspaces] of groupWorkspacesByProvider(workspaces)) {
      resources.push(...await this.providerByName(providerName).pruneOrphanResources(providerWorkspaces));
    }
    return resources;
  }

  startProcess(input: ExecInput, workspace: Workspace, logPath: string): Promise<ChildProcess> {
    return this.providerFor(workspace).startProcess(input, workspace, logPath);
  }

  listServices(workspace: Workspace): Promise<Service[]> {
    return this.providerFor(workspace).listServices(workspace);
  }

  startService(input: { workspace: Workspace; service: string }): Promise<void> {
    return this.providerFor(input.workspace).startService(input);
  }

  stopService(input: { workspace: Workspace; service: string }): Promise<void> {
    return this.providerFor(input.workspace).stopService(input);
  }

  applyNetworkPolicy(workspace: Workspace): Promise<void> {
    return this.providerFor(workspace).applyNetworkPolicy(workspace);
  }

  getServiceLogs(input: { workspace: Workspace; service: string; tail?: number }): Promise<string> {
    return this.providerFor(input.workspace).getServiceLogs(input);
  }

  restartService(input: { workspace: Workspace; service: string }): Promise<void> {
    return this.providerFor(input.workspace).restartService(input);
  }

  exposePort(input: { workspace: Workspace; previewId: string; port: number }): Promise<Omit<Preview, "id" | "workspaceId" | "port" | "status" | "createdAt" | "closedAt">> {
    return this.providerFor(input.workspace).exposePort(input);
  }

  closePort(): Promise<void> {
    return Promise.resolve();
  }

  private providerFor(workspace: Workspace): RuntimeProvider {
    return this.providerByName(workspace.runtimeProvider);
  }

  private providerByName(providerName: RuntimeProviderName): RuntimeProvider {
    const provider = this.providers[providerName];
    if (!provider) {
      throw new RuntimeError(`Runtime provider is not available: ${providerName}`, "RUNTIME_POLICY", 409);
    }
    return provider;
  }

}

const runtimeProviderNames: RuntimeProviderName[] = ["docker", "podman", "containerd", "device"];

function providerRegistry(provider: RuntimeProvider): RuntimeProviderRegistry | undefined {
  const runtimeCapabilities = Reflect.get(provider, "runtimeCapabilities");
  if (typeof runtimeCapabilities !== "function") return undefined;
  return {
    runtimeCapabilities: () => Promise.resolve(runtimeCapabilities.call(provider))
  };
}

function groupWorkspacesByProvider(workspaces: Workspace[]): Array<[RuntimeProviderName, Workspace[]]> {
  const grouped = new Map<RuntimeProviderName, Workspace[]>();
  for (const workspace of workspaces) {
    const providerWorkspaces = grouped.get(workspace.runtimeProvider) ?? [];
    providerWorkspaces.push(workspace);
    grouped.set(workspace.runtimeProvider, providerWorkspaces);
  }
  return [...grouped.entries()];
}

function genericProviderCapability(provider: RuntimeProviderName): RuntimeProviderCapability {
  return {
    provider,
    location: provider === "device" ? "device" : "container",
    label: providerLabel(provider),
    description: provider === "device" ? "Run directly on this machine." : "Container-backed workspace runtime.",
    available: true,
    capabilities: {
      persistentServices: { supported: provider !== "device" },
      setupCache: { supported: provider !== "device" },
      sidecars: { supported: provider !== "device" },
      previews: { supported: true },
      hostFilesystem: { supported: provider === "device" }
    }
  };
}

function unavailableProviderCapability(provider: RuntimeProviderName): RuntimeProviderCapability {
  return {
    provider,
    location: provider === "device" ? "device" : "container",
    label: providerLabel(provider),
    description: provider === "device" ? "Run directly on this machine." : "Container-backed workspace runtime.",
    available: false,
    unavailableReason: provider === "podman" || provider === "containerd"
      ? "Provider is reserved in the contract but not implemented by this server yet."
      : "Provider is not configured.",
    capabilities: {
      persistentServices: { supported: false },
      setupCache: { supported: false },
      sidecars: { supported: false },
      previews: { supported: false },
      hostFilesystem: { supported: false }
    }
  };
}

function providerLabel(provider: RuntimeProviderName): string {
  switch (provider) {
    case "docker":
      return "Docker";
    case "podman":
      return "Podman";
    case "containerd":
      return "containerd";
    case "device":
      return "On device";
  }
}
