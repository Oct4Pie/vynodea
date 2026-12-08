// SPDX-License-Identifier: Apache-2.0
import { execFile } from "node:child_process";
import fs from "node:fs/promises";
import { promisify } from "node:util";
import path from "node:path";
import {
  type Service,
  type Preview,
  type Workspace,
  type RuntimeState,
  type JsonObject,
  NotFoundError,
  PolicyDeniedError
} from "@vynodea/shared";
import type { RuntimeController } from "../runtimeController.js";
import { assertNetworkOn, networkOn } from "../../policy/permissions.js";
import {
  id,
  ensureRuntimeGitExcludes,
  ensurePackageManagerShims,
  probeHttpUrl,
  detectPortFromText,
  isDashboardCommandWithToken,
  detectFramework,
  isLikelyDevServerCommand,
  extractDevServerLogHint
} from "../helpers/sharedHelpers.js";

function withPreviewHints(preview: Preview, state?: RuntimeState): Preview {
  const dashboardAuth = state ? dashboardAuthForPreview(preview, state) : undefined;
  if (dashboardAuth) {
    return {
      ...preview,
      ...dashboardAuth
    };
  }
  return {
    ...preview,
    authRequired: preview.authRequired ?? false,
    authHint: preview.authHint ?? "Local preview URL is ready. Browser tools can open this URL directly.",
    tokenParamSupported: preview.tokenParamSupported ?? false
  };
}

function dashboardAuthForPreview(preview: Preview, state: RuntimeState): Pick<Preview, "authRequired" | "authHint" | "tokenParamSupported" | "loginSelector"> | undefined {
  const matchingProcess = state.processes.find(
    (processRecord) =>
      processRecord.workspaceId === preview.workspaceId &&
      (processRecord.status === "running" || processRecord.status === "unknown") &&
      isDashboardCommandWithToken(processRecord.cmd) &&
      detectPortFromText(processRecord.cmd) === preview.port
  );
  if (!matchingProcess) return undefined;
  return {
    authRequired: true,
    authHint: "Dashboard token required. Sign in with the configured dashboard token.",
    tokenParamSupported: false,
    loginSelector: "input[name=\"token\"]"
  };
}

export class ServiceManager {
  constructor(private readonly controller: RuntimeController) {}

  private findWorkspace(state: RuntimeState, workspaceId?: string): Workspace {
    if (!workspaceId) throw new PolicyDeniedError("workspaceId is required.");
    const workspace = state.workspaces.find((item) => item.id === workspaceId);
    if (!workspace) throw new NotFoundError("Workspace not found.");
    return workspace;
  }

  async listServices(input: { workspaceId?: string } = {}): Promise<Service[]> {
    const state = await this.controller.store.read();
    const workspace = this.findWorkspace(state, input.workspaceId);
    return this.controller.provider.listServices(workspace);
  }

  async startService(input: { workspaceId?: string; service?: string }): Promise<Service[]> {
    const state = await this.controller.store.read();
    const workspace = this.findWorkspace(state, input.workspaceId);
    if ((input.service ?? "dev") !== "dev") assertNetworkOn(workspace, "A sidecar service");
    if ((input.service ?? "dev") === "dev") {
      await ensureRuntimeGitExcludes(workspace);
      await ensurePackageManagerShims(workspace);
    }
    await this.controller.provider.startService({ workspace, service: input.service ?? "dev" });
    if ((input.service ?? "dev") === "dev") {
      await this.syncPreviewMappings(state, workspace);
      await this.controller.workspace.runWorkspaceSetupForWorkspace(workspace, { trigger: "service.start" });
    }
    this.controller.logger.info("Workspace service started", { workspaceId: workspace.id, service: input.service ?? "dev" });
    return this.controller.provider.listServices(workspace);
  }

  async stopService(input: { workspaceId?: string; service?: string }): Promise<Service[]> {
    const state = await this.controller.store.read();
    const workspace = this.findWorkspace(state, input.workspaceId);
    await this.controller.provider.stopService({ workspace, service: input.service ?? "dev" });
    if ((input.service ?? "dev") === "dev") {
      await this.syncPreviewMappings(state, workspace, { closeUnmapped: true });
    }
    this.controller.logger.info("Workspace service stopped", { workspaceId: workspace.id, service: input.service ?? "dev" });
    return this.controller.provider.listServices(workspace);
  }

  async serviceLogs(input: { workspaceId?: string; service?: string; tail?: number }): Promise<string> {
    const state = await this.controller.store.read();
    const workspace = this.findWorkspace(state, input.workspaceId);
    return this.controller.provider.getServiceLogs({ workspace, service: input.service ?? "dev", tail: input.tail });
  }

  async restartService(input: { workspaceId?: string; service?: string }): Promise<Service[]> {
    const state = await this.controller.store.read();
    const workspace = this.findWorkspace(state, input.workspaceId);
    if ((input.service ?? "dev") !== "dev") assertNetworkOn(workspace, "A sidecar service");
    if ((input.service ?? "dev") === "dev") {
      await ensureRuntimeGitExcludes(workspace);
      await ensurePackageManagerShims(workspace);
    }
    await this.controller.provider.restartService({ workspace, service: input.service ?? "dev" });
    if ((input.service ?? "dev") === "dev") {
      await this.syncPreviewMappings(state, workspace, { closeUnmapped: true });
      await this.controller.workspace.runWorkspaceSetupForWorkspace(workspace, { trigger: "service.restart" });
    }
    this.controller.logger.info("Workspace service restarted", { workspaceId: workspace.id, service: input.service ?? "dev" });
    return this.controller.provider.listServices(workspace);
  }

  async listPreviews(input: { workspaceId?: string; probeTimeoutMs?: number } = {}): Promise<Preview[]> {
    const state = await this.controller.store.read();
    const workspace = this.findWorkspace(state, input.workspaceId);
    await this.syncPreviewMappings(state, workspace);
    const previews = state.previews.filter((preview) => preview.workspaceId === workspace.id).map((preview) => withPreviewHints(preview, state));
    const { probeTimeoutMs } = input;
    if (probeTimeoutMs === undefined) return previews;
    return Promise.all(
      previews.map(async (preview) => {
        if (preview.status !== "open") return preview;
        const probe = await probeHttpUrl(preview.url, probeTimeoutMs);
        return { ...preview, reachable: probe.reachable, httpStatus: probe.statusCode ?? null, checkedAt: new Date().toISOString() };
      })
    );
  }

  async openPreview(input: { port: number; workspaceId?: string }): Promise<Preview> {
    if (!Number.isInteger(input.port) || input.port < 1 || input.port > 65535) {
      throw new PolicyDeniedError("Port must be a number between 1 and 65535.");
    }
    const state = await this.controller.store.read();
    const workspace = this.findWorkspace(state, input.workspaceId);
    if (workspace.runtimeProvider === "device") await this.assertMachinePort(workspace, state, input.port);
    else assertNetworkOn(workspace, "A preview");
    const running = await this.controller.provider.getWorkspaceStatus(workspace);
    if (running !== "running") {
      throw new PolicyDeniedError("Workspace is not running. Start it first.");
    }

    await this.syncPreviewMappings(state, workspace);
    const existing = state.previews.find((preview) => preview.workspaceId === workspace.id && preview.port === input.port && preview.status === "open");
    if (existing) return withPreviewHints(existing, state);

    const previewId = id("prev");
    const exposed = await this.controller.provider.exposePort({ workspace, previewId, port: input.port });
    const preview: Preview = {
      id: previewId,
      workspaceId: workspace.id,
      port: input.port,
      host: exposed.host,
      hostPort: exposed.hostPort,
      url: exposed.url,
      status: "open",
      createdAt: new Date().toISOString()
    };
    state.previews.push(preview);
    await this.controller.store.write(state);
    this.controller.logger.info("Workspace preview opened", { workspaceId: workspace.id, port: input.port, url: preview.url });
    return withPreviewHints(preview, state);
  }

  async closePreview(input: { previewId?: string; port?: number; workspaceId?: string }): Promise<Preview> {
    const state = await this.controller.store.read();
    const workspace = this.findWorkspace(state, input.workspaceId);
    const preview = state.previews.find(
      (item) =>
        item.workspaceId === workspace.id &&
        item.status === "open" &&
        ((input.previewId && item.id === input.previewId) || (input.port && item.port === input.port))
    );
    if (!preview) throw new NotFoundError("Open preview not found.");
    await this.controller.provider.closePort({ preview });
    preview.status = "closed";
    preview.closedAt = new Date().toISOString();
    await this.controller.store.write(state);
    this.controller.logger.info("Workspace preview closed", { workspaceId: workspace.id, previewId: preview.id, port: preview.port });
    return preview;
  }

  async verifyPreview(input: { port?: number; previewId?: string; timeoutMs?: number; workspaceId?: string } = {}): Promise<JsonObject> {
    const state = await this.controller.store.read();
    const workspace = this.findWorkspace(state, input.workspaceId);
    await this.syncPreviewMappings(state, workspace);
    let port = input.port;
    if (input.previewId) {
      const preview = state.previews.find((item) => item.workspaceId === workspace.id && item.id === input.previewId);
      if (!preview) throw new NotFoundError(`Preview not found: ${input.previewId}`);
      port = preview.port;
    }
    const services = await this.servicesFor(workspace, state, port);
    const devService = services.find((service) => service.name === "dev");
    const candidates = (devService?.ports ?? []).filter((item) => item.host && item.hostPort);
    const mapping = port
      ? candidates.find((item) => item.containerPort === port)
      : candidates.find((item) => item.containerPort === 5173) ??
        candidates.find((item) => item.containerPort === 5174) ??
        candidates[0];

    if (!mapping?.host || !mapping.hostPort) {
      return {
        status: "unpublished",
        port: port ?? null,
        url: null,
        source: "service-port-map"
      };
    }

    const url = `http://${mapping.host}:${mapping.hostPort}`;
    const verification = await probeHttpUrl(url, input.timeoutMs ?? 2_000);
    return {
      port: mapping.containerPort,
      status: verification.reachable ? "reachable" : "unreachable",
      url,
      source: "current-service-port-map",
      httpStatus: verification.statusCode,
      error: verification.error
    };
  }

  async portStatus(input: { port: number; timeoutMs?: number; workspaceId?: string }): Promise<JsonObject> {
    const state = await this.controller.store.read();
    const workspace = this.findWorkspace(state, input.workspaceId);
    await this.syncPreviewMappings(state, workspace);
    const services = await this.servicesFor(workspace, state, input.port);
    const matchingService = services.find((service) =>
      service.ports.some((port) => port.containerPort === input.port || port.hostPort === input.port)
    );
    const matchingPort = matchingService?.ports.find((port) => port.containerPort === input.port || port.hostPort === input.port);
    const matchingPreview = state.previews.find(
      (preview) =>
        preview.workspaceId === workspace.id &&
        (preview.port === input.port || preview.hostPort === input.port) &&
        preview.status === "open"
    );
    const containerPort = matchingPort?.containerPort ?? matchingPreview?.port ?? input.port;
    const host = matchingPort?.host ?? matchingPreview?.host;
    const hostPort = matchingPort?.hostPort ?? matchingPreview?.hostPort;
    const verification =
      host && hostPort ? await probeHttpUrl(`http://${host}:${hostPort}`, input.timeoutMs ?? 2_000) : { reachable: false, error: "Port is not published." };

    const managedProcesses = (await this.controller.process.listProcesses({ workspaceId: workspace.id }))
      .filter((processRecord) => processRecord.status === "running")
      .filter((processRecord) => {
        const hintedPort = detectPortFromText(processRecord.cmd);
        return hintedPort === containerPort || hintedPort === hostPort || hintedPort === input.port;
      })
      .map((processRecord) => ({ id: processRecord.id, cmd: processRecord.cmd, status: processRecord.status }));

    return {
      queryPort: input.port,
      service: matchingService?.name ?? null,
      containerPort,
      host: host ?? null,
      hostPort: hostPort ?? null,
      published: Boolean(host && hostPort),
      preview: matchingPreview
        ? {
            id: matchingPreview.id,
            status: matchingPreview.status,
            url: matchingPreview.url
          }
        : null,
      reachable: verification.reachable,
      httpStatus: verification.statusCode ?? null,
      error: verification.error,
      managedProcesses
    };
  }

  async detectDevServer(input: { timeoutMs?: number; workspaceId?: string } = {}): Promise<JsonObject> {
    const state = await this.controller.store.read();
    const workspace = this.findWorkspace(state, input.workspaceId);
    const services = await this.controller.provider.listServices(workspace);
    const devService = services.find((service) => service.name === "dev");
    const processes = (await this.controller.process.listProcesses({ workspaceId: workspace.id }))
      .filter((processRecord) => processRecord.status === "running")
      .sort((a, b) => Date.parse(b.startedAt) - Date.parse(a.startedAt));
    const processRecord = processes.find((process) => isLikelyDevServerCommand(process.cmd)) ?? processes[0];
    const logs = processRecord ? (await this.controller.process.processLogs({ processId: processRecord.id, maxBytes: 50_000 }).catch(() => ({ text: "" }))).text : "";
    const packageJson = await fs.readFile(path.join(workspace.repoPath, "package.json"), "utf8").catch(() => "");
    const framework = detectFramework(packageJson, processRecord?.cmd, logs);

    const hintedPort =
      detectPortFromText(logs) ??
      detectPortFromText(processRecord?.cmd ?? "") ??
      devService?.ports.find((port) => port.containerPort === 5173)?.containerPort ??
      devService?.ports.find((port) => port.containerPort === 5174)?.containerPort ??
      devService?.ports.find((port) => port.host && port.hostPort)?.containerPort ??
      null;

    const preview = await this.verifyPreview({ workspaceId: workspace.id, port: hintedPort ?? undefined, timeoutMs: input.timeoutMs });
    const logHint = extractDevServerLogHint(logs);
    return {
      framework,
      processId: processRecord?.id ?? null,
      command: processRecord?.cmd ?? null,
      containerPort: preview.port ?? hintedPort,
      hostUrl: preview.url ?? null,
      healthy: preview.status === "reachable",
      status: preview.status,
      httpStatus: preview.httpStatus ?? null,
      logsHint: logHint,
      source: preview.source ?? "process-and-service-inspection"
    };
  }

  async syncPreviewMappings(state: RuntimeState, workspace: Workspace, options: { closeUnmapped?: boolean } = {}): Promise<void> {
    // A machine preview is the port itself on 127.0.0.1, so there is no mapping to refresh.
    if (workspace.runtimeProvider === "device") return;
    const services = await this.controller.provider.listServices(workspace).catch((): Service[] => []);
    const devService = services.find((service) => service.name === "dev");
    let changed = false;

    for (const preview of state.previews) {
      if (preview.workspaceId !== workspace.id || preview.status !== "open") continue;
      const mapping = devService?.ports.find((port) => port.containerPort === preview.port && port.host && port.hostPort);
      if (!mapping) {
        if (options.closeUnmapped) {
          preview.status = "closed";
          preview.closedAt = new Date().toISOString();
          changed = true;
        }
        continue;
      }
      const host = mapping.host!;
      const hostPort = mapping.hostPort!;
      const nextUrl = `http://${host}:${hostPort}`;
      if (preview.host !== host || preview.hostPort !== hostPort || preview.url !== nextUrl) {
        preview.host = host;
        preview.hostPort = hostPort;
        preview.url = nextUrl;
        changed = true;
      }
    }

    if (changed) {
      await this.controller.store.write(state);
    }
  }

  // Containers publish ports through a port map. On the machine a server listens on 127.0.0.1
  // directly, so its open previews and the asked-for port (when allowed) are the map.
  private async servicesFor(workspace: Workspace, state: RuntimeState, port?: number): Promise<Service[]> {
    const services = await this.controller.provider.listServices(workspace);
    if (workspace.runtimeProvider !== "device") return services;
    const ports = state.previews.filter((item) => item.workspaceId === workspace.id && item.status === "open").map((item) => item.port);
    if (port && !ports.includes(port) && (await this.machinePortAllowed(workspace, state, port))) ports.push(port);
    return services.map((service) =>
      service.name === "dev" ? { ...service, ports: ports.map((item) => ({ containerPort: item, host: "127.0.0.1", hostPort: item })) } : service
    );
  }

  private async assertMachinePort(workspace: Workspace, state: RuntimeState, port: number): Promise<void> {
    if (await this.machinePortAllowed(workspace, state, port)) return;
    if (process.platform !== "darwin") {
      throw new PolicyDeniedError("A preview of a folder on this machine needs the network on for the workspace.");
    }
    throw new PolicyDeniedError(
      `Port ${port} isn't served by a process this workspace started. Start the dev server with exec_manage action=start, or turn the network on for the workspace.`
    );
  }

  // The browser runs outside the sandbox. With the network on, commands can reach any local port
  // anyway. With it off, only a server this workspace started may be opened, so the browser can't
  // be used to reach other services on the machine.
  private async machinePortAllowed(workspace: Workspace, state: RuntimeState, port: number): Promise<boolean> {
    if (networkOn(workspace)) return true;
    if (process.platform !== "darwin") return false;
    const groups = new Set(
      state.processes
        .filter((item) => item.workspaceId === workspace.id && item.status === "running")
        .map((item) => this.controller.runningProcesses.get(item.id)?.child.pid)
        .filter((pid): pid is number => pid !== undefined)
    );
    if (groups.size === 0) return false;
    const listeners = await run("lsof", ["-nP", `-iTCP:${port}`, "-sTCP:LISTEN", "-t"]);
    for (const pid of listeners.split("\n").map((line) => line.trim()).filter(Boolean)) {
      const group = Number((await run("ps", ["-o", "pgid=", "-p", pid])).trim());
      if (groups.has(group)) return true;
    }
    return false;
  }

  async resolvePreviewUrl(port?: number, timeoutMs?: number, workspaceId?: string): Promise<string> {
    const preview = await this.verifyPreview({ workspaceId, port, timeoutMs });
    if ((typeof preview.url !== "string" || !preview.url) && port) {
      const state = await this.controller.store.read();
      const workspace = this.findWorkspace(state, workspaceId);
      if (workspace.runtimeProvider === "device") await this.assertMachinePort(workspace, state, port);
    }
    if (typeof preview.url !== "string" || !preview.url) {
      throw new PolicyDeniedError("No preview URL is available. Open a preview port or detect the dev server first.");
    }
    return preview.url;
  }

  async previewUrlById(previewId: string, workspaceId?: string): Promise<string> {
    const state = await this.controller.store.read();
    const workspace = this.findWorkspace(state, workspaceId);
    const preview = state.previews.find((item) => item.workspaceId === workspace.id && item.id === previewId && item.status === "open");
    if (!preview) throw new NotFoundError(`Open preview not found: ${previewId}`);
    return preview.url;
  }
}

const execFileAsync = promisify(execFile);

async function run(command: string, args: string[]): Promise<string> {
  try {
    return (await execFileAsync(command, args, { timeout: 3000 })).stdout;
  } catch {
    return "";
  }
}
