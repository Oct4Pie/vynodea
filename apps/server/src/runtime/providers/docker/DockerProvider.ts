// SPDX-License-Identifier: Apache-2.0
import { spawn } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs/promises";
import { setTimeout as sleep } from "node:timers/promises";
import { execa } from "execa";
import { RuntimeError, type ExecInput, type ExecResult, type Preview, type RuntimeProviderCapability, type RuntimeOrphanResource, type Service, type SetupCacheEntry, type Workspace, type WorkspaceStatus } from "@vynodea/shared";
import { classifyCommandRisk } from "../../../policy/riskClassifier.js";
import { buildDevContainerHardeningArgs, workspaceUserSpec } from "./hardening.js";
import { normalizeTemplateServices, readWorkspaceTemplateMetadata, serviceContainerName, type TemplateServiceMetadata } from "../../templateMetadata.js";
import type { RunningProcess, RuntimeProvider, RuntimeProviderRegistry, SetupExecInput } from "../../types.js";

const previewPorts = [3000, 3001, 4173, 4174, 5173, 5174, 8000, 8080];
const workspaceRuntimeBin = "/workspace/repo/.runtime/bin";
const containerPath = `${workspaceRuntimeBin}:/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin`;
// The bind-mounted repo is owned by the host user, which git rejects as "dubious ownership" for the container user.
const gitSafeDirectoryEnv = {
  GIT_CONFIG_COUNT: "1",
  GIT_CONFIG_KEY_0: "safe.directory",
  GIT_CONFIG_VALUE_0: "/workspace/repo"
};

export function isDockerDaemonUnavailableMessage(message: string): boolean {
  return /docker API|docker\.sock|cannot connect to the docker daemon|is the docker daemon running|failed to connect to the docker daemon|permission denied.*docker/iu.test(message);
}

function dockerCommandMessage(result: { stdout?: string; stderr?: string; shortMessage?: string; message?: string }): string {
  return [result.stderr, result.stdout, result.shortMessage, result.message].filter(Boolean).join("\n").trim();
}

function dockerUnavailableError(message: string): RuntimeError {
  const detail = message.trim();
  return new RuntimeError(
    `Docker daemon is unavailable. Start Docker Desktop or restore access to the Docker socket, then retry.${detail ? `\n\n${detail}` : ""}`,
    "RUNTIME_OS"
  );
}

function assertDockerAvailable(result: { exitCode?: number | null; stdout?: string; stderr?: string; shortMessage?: string; message?: string }): void {
  if (result.exitCode === 0) return;
  const message = dockerCommandMessage(result);
  if (isDockerDaemonUnavailableMessage(message)) throw dockerUnavailableError(message);
}

export class DockerProvider implements RuntimeProvider, RuntimeProviderRegistry {
  constructor(
    private readonly image: string,
    private readonly options: { strictContainers: boolean } = { strictContainers: true }
  ) {}

  async runtimeCapabilities(): Promise<RuntimeProviderCapability[]> {
    const result = await execa("docker", ["info", "--format", "{{.ServerVersion}}"], { reject: false, timeout: 10_000 });
    const available = result.exitCode === 0;
    return [
      {
        provider: "docker",
        location: "container",
        label: "Docker",
        description: "Run workspaces in Docker containers with container hardening and Docker network policies.",
        available,
        unavailableReason: available ? undefined : dockerCommandMessage(result) || "Docker daemon is unavailable.",
        capabilities: {
          persistentServices: { supported: true, detail: "Dev and template sidecar services run as containers." },
          setupCache: { supported: true, detail: "Setup can be committed into workspace cache images." },
          sidecars: { supported: true, detail: "Template services can run beside the dev container." },
          previews: { supported: true, detail: "Preview ports are published from the dev container to localhost." },
          hostFilesystem: { supported: false, detail: "Commands run inside a mounted container workspace." }
        }
      }
    ];
  }

  async createWorkspace(workspace: Workspace): Promise<void> {
    if (workspace.networkPolicy === "deps") await this.ensureNetwork(this.depsNetworkName(workspace));
    else if (workspace.networkPolicy !== "offline") await this.ensureNetwork(this.workspaceNetworkName(workspace));
  }

  async destroyWorkspace(workspace: Workspace): Promise<void> {
    await this.stopWorkspace(workspace);
    for (const service of await this.workspaceServices(workspace)) {
      if (service.name === "dev") continue;
      await execa("docker", ["rm", "-f", this.containerName(workspace, service.name)], { reject: false });
      const volumeName = this.volumeName(workspace, service);
      if (volumeName) await execa("docker", ["volume", "rm", volumeName], { reject: false });
    }
    await execa("docker", ["rm", "-f", this.containerName(workspace)], { reject: false });
    await execa("docker", ["network", "rm", this.workspaceNetworkName(workspace)], { reject: false });
    await execa("docker", ["network", "rm", this.depsNetworkName(workspace)], { reject: false });
  }

  async startWorkspace(workspace: Workspace): Promise<void> {
    const targetNetwork = await this.targetNetwork(workspace);
    const containerName = this.containerName(workspace, "dev");
    const existing = await execa("docker", ["ps", "-a", "--filter", `name=^/${containerName}$`, "--format", "{{.Names}}"], { reject: false });
    if (existing.stdout.trim() === containerName) {
      await execa("docker", ["start", containerName]);
      await this.assertRepoMountVisible(workspace);
      await this.applyNetworkPolicy(workspace);
      await this.startDependentServices(workspace);
      return;
    }

    await this.runDevContainer(workspace, await this.imageForWorkspace(workspace), targetNetwork);
    await this.applyNetworkPolicy(workspace);
    await this.startDependentServices(workspace);
  }

  // Docker Desktop and similar VMs mount an empty folder when the host path is not shared with the VM.
  private async assertRepoMountVisible(workspace: Workspace): Promise<void> {
    const hostEntries = await fs.readdir(workspace.repoPath).catch(() => []);
    if (hostEntries.length === 0) return;
    const listed = await execa("docker", ["exec", this.containerName(workspace, "dev"), "ls", "-A", "/workspace/repo"], { reject: false });
    if (listed.exitCode === 0 && listed.stdout.trim() === "") {
      await execa("docker", ["rm", "-f", this.containerName(workspace, "dev")], { reject: false });
      throw new RuntimeError(
        `Docker mounted ${workspace.repoPath} as an empty folder, so commands cannot see the workspace files. ` +
          "Share this path with Docker (Docker Desktop: Settings > Resources > File sharing), or set VYNODEA_HOME to a folder under your home directory.",
        "RUNTIME_OS"
      );
    }
  }

  async recreateWorkspace(workspace: Workspace): Promise<void> {
    await execa("docker", ["rm", "-f", this.containerName(workspace, "dev")], { reject: false });
    await this.runDevContainer(workspace, await this.imageForWorkspace(workspace), await this.targetNetwork(workspace));
    await this.applyNetworkPolicy(workspace);
    await this.startDependentServices(workspace);
  }

  private async runDevContainer(workspace: Workspace, image: string, targetNetwork: string): Promise<void> {
    await execa("docker", [
      "run",
      "-d",
      "--name",
      this.containerName(workspace, "dev"),
      "--network",
      targetNetwork,
      "--workdir",
      "/workspace/repo",
      ...buildDevContainerHardeningArgs(this.options, workspaceUserSpec()),
      ...workspaceEnvArgs(workspace),
      ...cacheArgs(),
      "-v",
      `${workspace.repoPath}:/workspace/repo`,
      ...previewPorts.flatMap((port) => ["-p", `127.0.0.1::${port}`]),
      image,
      "sleep",
      "infinity"
    ]);
    await this.assertRepoMountVisible(workspace);
  }

  async stopWorkspace(workspace: Workspace): Promise<void> {
    for (const service of await this.workspaceServices(workspace)) {
      await execa("docker", ["stop", this.containerName(workspace, service.name)], { reject: false });
    }
  }

  async getWorkspaceStatus(workspace: Workspace): Promise<WorkspaceStatus> {
    const result = await execa("docker", ["inspect", "-f", "{{.State.Running}}", this.containerName(workspace, "dev")], { reject: false });
    assertDockerAvailable(result);
    if (result.exitCode !== 0) return "created";
    return result.stdout.trim() === "true" ? "running" : "stopped";
  }

  async exec(input: ExecInput, workspace: Workspace): Promise<ExecResult> {
    return this.execInContainer(input, workspace, { root: false });
  }

  async setupExec(input: SetupExecInput, workspace: Workspace): Promise<ExecResult> {
    const result = await this.execInSetupContainer(input, workspace);
    return result;
  }

  async clearSetupCache(workspace: Workspace): Promise<void> {
    const images = new Set([workspaceSetupImage(workspace), workspace.setupCacheImage].filter((image): image is string => Boolean(image)));
    for (const image of images) {
      await execa("docker", ["image", "rm", "-f", image], { reject: false });
    }
  }

  async listSetupCaches(workspaces: Workspace[]): Promise<SetupCacheEntry[]> {
    const workspaceByImage = new Map<string, Workspace>();
    for (const workspace of workspaces) {
      if (workspace.setupCacheImage || workspace.setupCacheStatus && workspace.setupCacheStatus !== "empty") {
        workspaceByImage.set(workspaceSetupImage(workspace), workspace);
      }
      if (workspace.setupCacheImage) workspaceByImage.set(workspace.setupCacheImage, workspace);
    }
    const images = new Set(workspaceByImage.keys());
    const listed = await execa("docker", ["images", "--format", "{{.Repository}}:{{.Tag}}"], { reject: false });
    for (const image of listed.stdout.split(/\r?\n/u).map((line) => line.trim()).filter(Boolean)) {
      if (/^vynodea-workspace-.+:setup$/u.test(image)) images.add(image);
    }

    const entries = await Promise.all(
      [...images].sort().map(async (image) => {
        const workspace = workspaceByImage.get(image);
        const metadata = await this.inspectImage(image);
        const status: SetupCacheEntry["status"] = metadata
          ? workspace
            ? workspace.setupCacheStatus ?? "ready"
            : "orphaned"
          : workspace
            ? "missing"
            : "orphaned";
        return {
          image,
          imageId: metadata?.id,
          workspaceId: workspace?.id,
          workspaceName: workspace?.name,
          status,
          active: Boolean(metadata && workspace && workspace.setupCacheStatus === "ready"),
          sizeBytes: metadata?.sizeBytes,
          createdAt: metadata?.createdAt,
          staleReason: workspace?.setupCacheStaleReason
        };
      })
    );
    return entries;
  }

  async pruneSetupCaches(input: { workspaces: Workspace[]; mode: "stale" | "all" }): Promise<SetupCacheEntry[]> {
    const entries = await this.listSetupCaches(input.workspaces);
    const removable = entries.filter((entry) =>
      input.mode === "all" || entry.status === "stale" || entry.status === "orphaned" || entry.status === "missing" || !entry.active
    );
    for (const entry of removable) {
      if (entry.status === "missing") continue;
      await execa("docker", ["image", "rm", "-f", entry.image], { reject: false });
    }
    return removable;
  }

  async listOrphanResources(workspaces: Workspace[]): Promise<RuntimeOrphanResource[]> {
    const knownWorkspaceIds = new Set(workspaces.map((workspace) => workspace.id));
    const resources: RuntimeOrphanResource[] = [];
    const containers = await execa("docker", ["ps", "-a", "--format", "{{.Names}}\t{{.Status}}"], { reject: false });
    assertDockerAvailable(containers);
    for (const line of containers.stdout.split(/\r?\n/u).filter(Boolean)) {
      const [name, status] = line.split("\t");
      const workspaceId = dockerWorkspaceId(name);
      if (workspaceId && !knownWorkspaceIds.has(workspaceId)) resources.push({ type: "container", name, workspaceId, status });
    }

    const networks = await execa("docker", ["network", "ls", "--format", "{{.Name}}"], { reject: false });
    assertDockerAvailable(networks);
    for (const name of networks.stdout.split(/\r?\n/u).map((line) => line.trim()).filter(Boolean)) {
      const workspaceId = dockerWorkspaceId(name);
      if (workspaceId && !knownWorkspaceIds.has(workspaceId)) resources.push({ type: "network", name, workspaceId });
    }

    const volumes = await execa("docker", ["volume", "ls", "--format", "{{.Name}}"], { reject: false });
    assertDockerAvailable(volumes);
    for (const name of volumes.stdout.split(/\r?\n/u).map((line) => line.trim()).filter(Boolean)) {
      const workspaceId = dockerWorkspaceId(name);
      if (workspaceId && !knownWorkspaceIds.has(workspaceId)) resources.push({ type: "volume", name, workspaceId });
    }
    return resources.sort((left, right) => `${left.type}:${left.name}`.localeCompare(`${right.type}:${right.name}`));
  }

  async pruneOrphanResources(workspaces: Workspace[]): Promise<RuntimeOrphanResource[]> {
    const resources = await this.listOrphanResources(workspaces);
    for (const resource of resources) {
      if (resource.type === "container") await execa("docker", ["rm", "-f", resource.name], { reject: false });
    }
    for (const resource of resources) {
      if (resource.type === "network") await execa("docker", ["network", "rm", resource.name], { reject: false });
    }
    for (const resource of resources) {
      if (resource.type === "volume") await execa("docker", ["volume", "rm", resource.name], { reject: false });
    }
    return resources;
  }

  private async execInContainer(input: ExecInput, workspace: Workspace, options: { root: boolean }): Promise<ExecResult> {
    const risk = classifyCommandRisk(input.cmd);
    const cwd = input.cwd && input.cwd !== "." ? `/workspace/repo/${input.cwd}` : "/workspace/repo";
    const container = this.containerName(workspace, input.service ?? "dev");
    const pidFile = `/tmp/.vynodea-exec-${crypto.randomUUID()}.pid`;
    const result = await execa(
      "docker",
      ["exec", "-w", cwd, ...(options.root ? ["-u", "root"] : []), ...envArgs({ ...gitSafeDirectoryEnv, ...input.env }), container, "bash", "-lc", workspaceShellCommand(trackedCommand(input.cmd, pidFile))],
      { timeout: input.timeoutMs ?? 120_000, reject: false, stripFinalNewline: false }
    );
    if (result.timedOut) {
      // Killing the docker CLI leaves the command running in the container. Answer once
      // SIGTERM is delivered and escalate in the background, so the caller only waits
      // for one docker exec past the timeout.
      await signalTracked(container, pidFile, "SIGTERM");
      void sleep(1_000)
        .then(() => signalTracked(container, pidFile, "SIGKILL"))
        .then(() => execa("docker", ["exec", container, "rm", "-f", pidFile], { reject: false }));
    }
    return {
      exitCode: result.timedOut ? null : result.exitCode ?? null,
      stdout: result.stdout,
      stderr: result.stderr,
      timedOut: result.timedOut,
      risk
    };
  }

  private async execInSetupContainer(input: SetupExecInput, workspace: Workspace): Promise<ExecResult> {
    const risk = classifyCommandRisk(input.cmd);
    const timeoutMs = input.timeoutMs ?? 120_000;
    const maxOutputBytes = input.maxOutputBytes;
    const setupName = `${this.containerName(workspace, "dev")}_setup_${crypto.randomUUID().replaceAll("-", "").slice(0, 8)}`;
    const image = await this.imageForWorkspace(workspace);
    const targetNetwork = await this.targetNetwork(workspace);
    const cwd = input.cwd && input.cwd !== "." ? `/workspace/repo/${input.cwd}` : "/workspace/repo";
    let stdout = "";
    let stderr = "";
    let exitCode: number | null = 1;
    let timedOut = false;
    try {
      await execa("docker", ["rm", "-f", setupName], { reject: false });
      await execa("docker", [
        "run",
        "-d",
        "--name",
        setupName,
        "--network",
        targetNetwork,
        "--workdir",
        "/workspace/repo",
        "-u",
        "root",
        ...workspaceEnvArgs(workspace),
        ...cacheArgs(),
        "-v",
        `${workspace.repoPath}:/workspace/repo`,
        image,
        "sleep",
        "infinity"
      ]);
      const packageInstallCmd = input.packageInstallCmd?.trim();
      const userSetupCmd = input.userSetupCmd !== undefined ? input.userSetupCmd.trim() : packageInstallCmd ? "" : input.cmd.trim();
      if (packageInstallCmd) {
        const result = await this.execSetupStep({ setupName, cwd, user: "root", cmd: packageInstallCmd, env: input.env, timeoutMs, maxOutputBytes });
        stdout = appendOutput(stdout, result.stdout);
        stderr = appendOutput(stderr, result.stderr);
        exitCode = result.exitCode;
        timedOut = Boolean(result.timedOut);
      } else {
        exitCode = 0;
      }
      await this.handoffSetupWorkspace(setupName);
      if (exitCode === 0 && userSetupCmd) {
        const result = await this.execSetupStep({ setupName, cwd, user: workspaceUserSpec(), cmd: userSetupCmd, env: input.env, timeoutMs, maxOutputBytes });
        stdout = appendOutput(stdout, result.stdout);
        stderr = appendOutput(stderr, result.stderr);
        exitCode = result.exitCode;
        timedOut = Boolean(result.timedOut);
      }
      await this.handoffSetupWorkspace(setupName);
      if (exitCode === 0 && workspace.setupCacheEnabled !== false) {
        const cacheImage = workspaceSetupImage(workspace);
        const commit = await execa("docker", ["commit", "--change", "WORKDIR /workspace/repo", "--change", `USER ${workspaceUserSpec()}`, setupName, cacheImage], { reject: false });
        stdout = [stdout, commit.stdout ? `Cached setup image: ${cacheImage}\n${commit.stdout}` : `Cached setup image: ${cacheImage}`].filter(Boolean).join("\n");
        if (commit.exitCode === 0) {
          await this.recreateDevContainerFromImage(workspace, cacheImage);
        } else {
          stderr = [stderr, commit.stderr || commit.stdout || `Failed to cache setup image: ${cacheImage}`].filter(Boolean).join("\n");
        }
      }
    } catch (error) {
      stderr = [stderr, error instanceof Error ? error.message : String(error)].filter(Boolean).join("\n");
      exitCode = 1;
    } finally {
      await execa("docker", ["rm", "-f", setupName], { reject: false });
    }
    return { exitCode, stdout, stderr, timedOut, risk };
  }

  private async execSetupStep(input: {
    setupName: string;
    cwd: string;
    user: string;
    cmd: string;
    env?: Record<string, string>;
    timeoutMs: number;
    maxOutputBytes?: number;
  }): Promise<Pick<ExecResult, "exitCode" | "stdout" | "stderr" | "timedOut">> {
    const result = await execa(
      "docker",
      ["exec", "-w", input.cwd, "-u", input.user, ...envArgs(input.env), input.setupName, "bash", "-lc", workspaceShellCommand(input.cmd)],
      {
        timeout: input.timeoutMs,
        ...(input.maxOutputBytes === undefined ? {} : { maxBuffer: input.maxOutputBytes }),
        reject: false
      }
    );
    return {
      exitCode: result.exitCode ?? 1,
      stdout: result.stdout,
      stderr: result.stderr,
      timedOut: result.timedOut
    };
  }

  private async handoffSetupWorkspace(setupName: string): Promise<void> {
    await execa("docker", ["exec", "-u", "root", setupName, "bash", "-lc", `chown -R ${workspaceUserSpec()} /workspace/repo /cache 2>/dev/null || true`], { reject: false });
  }

  private async recreateDevContainerFromImage(workspace: Workspace, image: string): Promise<void> {
    await execa("docker", ["rm", "-f", this.containerName(workspace, "dev")], { reject: false });
    await this.runDevContainer(workspace, image, await this.targetNetwork(workspace));
    await this.applyNetworkPolicy(workspace);
  }

  async startProcess(input: ExecInput, workspace: Workspace, processId: string): Promise<RunningProcess> {
    const cwd = input.cwd && input.cwd !== "." ? `/workspace/repo/${input.cwd}` : "/workspace/repo";
    const container = this.containerName(workspace, input.service ?? "dev");
    const pidFile = `/tmp/.vynodea-${processId}.pid`;
    const child = spawn("docker", ["exec", "-w", cwd, ...envArgs({ ...gitSafeDirectoryEnv, ...input.env }), container, "bash", "-lc", workspaceShellCommand(trackedCommand(input.cmd, pidFile))], {
      stdio: ["ignore", "pipe", "pipe"]
    });
    child.once("exit", () => {
      void execa("docker", ["exec", container, "rm", "-f", pidFile], { reject: false });
    });
    return {
      child,
      signal: async (signal) => {
        await signalTracked(container, pidFile, signal);
        if (signal === "SIGKILL") child.kill(signal);
      }
    };
  }

  async listServices(workspace: Workspace): Promise<Service[]> {
    const services = await this.workspaceServices(workspace);
    return Promise.all(
      services.map(async (service) => ({
        name: service.name,
        image: service.name === "dev" ? await this.imageForWorkspace(workspace) : service.image ?? "unknown",
        role: service.role,
        status: await this.serviceStatus(workspace, service.name),
        ports: service.name === "dev" ? await this.portMappings(workspace, "dev") : service.containerPort ? [{ containerPort: service.containerPort }] : []
      }))
    );
  }

  async startService(input: { workspace: Workspace; service: string }): Promise<void> {
    const service = await this.resolveService(input.workspace, input.service);
    if (service.name === "dev") {
      await this.startWorkspace(input.workspace);
      return;
    }
    await this.ensureNetwork(this.workspaceNetworkName(input.workspace));
    const containerName = this.containerName(input.workspace, service.name);
    const existing = await execa("docker", ["ps", "-a", "--filter", `name=^/${containerName}$`, "--format", "{{.Names}}"], { reject: false });
    if (existing.stdout.trim() === containerName) {
      await execa("docker", ["start", containerName], { reject: false });
      await this.connectToNetwork(containerName, this.workspaceNetworkName(input.workspace));
      return;
    }
    await this.runAuxService(input.workspace, service);
  }

  async stopService(input: { workspace: Workspace; service: string }): Promise<void> {
    const service = await this.resolveService(input.workspace, input.service);
    await execa("docker", ["stop", this.containerName(input.workspace, service.name)], { reject: false });
  }

  async applyNetworkPolicy(workspace: Workspace): Promise<void> {
    const workspaceNetwork = this.workspaceNetworkName(workspace);
    const depsNetwork = this.depsNetworkName(workspace);
    if (workspace.networkPolicy === "offline") {
      for (const service of await this.workspaceServices(workspace)) {
        const containerName = this.containerName(workspace, service.name);
        const exists = await execa("docker", ["inspect", containerName], { reject: false });
        if (exists.exitCode !== 0) continue;
        if (service.name !== "dev") await execa("docker", ["stop", containerName], { reject: false });
        await this.disconnectFromNetwork(containerName, workspaceNetwork);
        await this.disconnectFromNetwork(containerName, depsNetwork);
      }
      return;
    }

    if (workspace.networkPolicy === "deps") {
      await this.ensureNetwork(depsNetwork);
      for (const service of await this.workspaceServices(workspace)) {
        const containerName = this.containerName(workspace, service.name);
        const exists = await execa("docker", ["inspect", containerName], { reject: false });
        if (exists.exitCode !== 0) continue;
        if (service.name === "dev") {
          await this.disconnectFromNetwork(containerName, workspaceNetwork);
          await this.connectToNetwork(containerName, depsNetwork);
          continue;
        }
        await execa("docker", ["stop", containerName], { reject: false });
        await this.disconnectFromNetwork(containerName, workspaceNetwork);
        await this.disconnectFromNetwork(containerName, depsNetwork);
      }
      return;
    }

    for (const service of await this.workspaceServices(workspace)) {
      const containerName = this.containerName(workspace, service.name);
      const exists = await execa("docker", ["inspect", containerName], { reject: false });
      if (exists.exitCode !== 0) continue;
      await this.ensureNetwork(workspaceNetwork);
      await this.disconnectFromNetwork(containerName, depsNetwork);
      await this.connectToNetwork(containerName, workspaceNetwork);
    }
    await this.startDependentServices(workspace);
  }

  async getServiceLogs(input: { workspace: Workspace; service: string; tail?: number }): Promise<string> {
    const tail = input.tail === undefined ? [] : ["--tail", String(input.tail)];
    const result = await execa("docker", ["logs", ...tail, this.containerName(input.workspace, input.service)], { reject: false });
    return [result.stdout, result.stderr].filter(Boolean).join("\n");
  }

  async restartService(input: { workspace: Workspace; service: string }): Promise<void> {
    const service = await this.resolveService(input.workspace, input.service);
    const containerName = this.containerName(input.workspace, service.name);
    await execa("docker", ["restart", containerName], { reject: false });
  }

  async exposePort(input: { workspace: Workspace; previewId: string; port: number }): Promise<Omit<Preview, "id" | "workspaceId" | "port" | "status" | "createdAt" | "closedAt">> {
    const mapping = (await this.portMappings(input.workspace, "dev")).find((item) => item.containerPort === input.port);
    if (!mapping?.host || !mapping.hostPort) {
      throw new Error(`Port ${input.port} is not published for this workspace. Supported preview ports: ${previewPorts.join(", ")}.`);
    }
    return {
      host: mapping.host,
      hostPort: mapping.hostPort,
      url: `http://${mapping.host}:${mapping.hostPort}`
    };
  }

  async closePort(): Promise<void> {
    // Docker cannot remove a published port from a running container. The runtime
    // closes preview tracking here; the port mapping ends when the workspace stops.
  }

  private async ensureNetwork(networkName: string): Promise<void> {
    const inspect = await execa("docker", ["network", "inspect", networkName], { reject: false });
    assertDockerAvailable(inspect);
    if (inspect.exitCode === 0) return;
    const created = await execa("docker", ["network", "create", "--driver", "bridge", networkName], { reject: false });
    assertDockerAvailable(created);
    if (created.exitCode !== 0) throw new RuntimeError(`Docker network create failed for ${networkName}: ${dockerCommandMessage(created)}`, "RUNTIME_OS");
  }

  private async isConnected(containerName: string, networkName: string): Promise<boolean> {
    const result = await execa("docker", ["inspect", "-f", `{{if index .NetworkSettings.Networks "${networkName}"}}true{{else}}false{{end}}`, containerName], {
      reject: false
    });
    return result.exitCode === 0 && result.stdout.trim() === "true";
  }

  private containerName(workspace: Workspace, service = "dev"): string {
    return serviceContainerName(workspace, service);
  }

  private workspaceNetworkName(workspace: Workspace): string {
    return workspace.networkName ?? `vynodea_${workspace.id}`;
  }

  private depsNetworkName(workspace: Workspace): string {
    return `${this.workspaceNetworkName(workspace)}_deps`;
  }

  private async portMappings(workspace: Workspace, service = "dev"): Promise<Service["ports"]> {
    const result = await execa("docker", ["inspect", "-f", "{{json .NetworkSettings.Ports}}", this.containerName(workspace, service)], { reject: false });
    if (result.exitCode !== 0 || !result.stdout.trim()) return [];
    const ports = parseDockerPorts(result.stdout);
    return Object.entries(ports).map(([key, bindings]) => {
      const [containerPort] = key.split("/");
      const binding = bindings?.[0];
      return {
        containerPort: Number(containerPort),
        host: binding?.HostIp,
        hostPort: binding?.HostPort ? Number(binding.HostPort) : undefined
      };
    });
  }

  private async workspaceServices(workspace: Workspace): Promise<TemplateServiceMetadata[]> {
    const metadata = await readWorkspaceTemplateMetadata(workspace);
    const services = normalizeTemplateServices(metadata);
    if (!services.some((service) => service.name === "dev")) {
      services.unshift({ name: "dev", role: "dev", autoStart: true });
    }
    return services;
  }

  private async resolveService(workspace: Workspace, serviceName: string): Promise<TemplateServiceMetadata> {
    const service = (await this.workspaceServices(workspace)).find((item) => item.name === serviceName);
    if (!service) throw new Error(`Unknown service: ${serviceName}`);
    return service;
  }

  private async serviceStatus(workspace: Workspace, service: string): Promise<WorkspaceStatus> {
    const result = await execa("docker", ["inspect", "-f", "{{.State.Running}}", this.containerName(workspace, service)], { reject: false });
    assertDockerAvailable(result);
    if (result.exitCode !== 0) return "created";
    return result.stdout.trim() === "true" ? "running" : "stopped";
  }

  private async startDependentServices(workspace: Workspace): Promise<void> {
    if (workspace.networkPolicy === "offline" || workspace.networkPolicy === "deps") return;
    for (const service of await this.workspaceServices(workspace)) {
      if (service.name === "dev" || service.autoStart === false) continue;
      await this.startService({ workspace, service: service.name });
    }
  }

  private async runAuxService(workspace: Workspace, service: TemplateServiceMetadata): Promise<void> {
    if (!service.image) throw new Error(`Service ${service.name} is missing an image.`);
    const args = [
      "run",
      "-d",
      "--name",
      this.containerName(workspace, service.name),
      "--network",
      this.workspaceNetworkName(workspace)
    ];
    for (const [key, value] of Object.entries(service.env ?? {})) {
      args.push("-e", `${key}=${value}`);
    }
    const volumeName = this.volumeName(workspace, service);
    if (volumeName && service.volumePath) {
      args.push("-v", `${volumeName}:${service.volumePath}`);
    }
    args.push(service.image);
    if (service.command?.length) args.push(...service.command);
    await execa("docker", args);
  }

  private volumeName(workspace: Workspace, service: TemplateServiceMetadata): string | undefined {
    if (!service.volumePath) return undefined;
    return service.volumeName ?? `vynodea_${workspace.id}_${service.name}_data`;
  }

  private async connectToNetwork(containerName: string, networkName: string): Promise<void> {
    if (await this.isConnected(containerName, networkName)) return;
    await execa("docker", ["network", "connect", networkName, containerName], { reject: false });
  }

  private async disconnectFromNetwork(containerName: string, networkName: string): Promise<void> {
    if (!(await this.isConnected(containerName, networkName))) return;
    await execa("docker", ["network", "disconnect", networkName, containerName], { reject: false });
  }

  private async targetNetwork(workspace: Workspace): Promise<string> {
    if (workspace.networkPolicy === "offline") return "none";
    if (workspace.networkPolicy === "deps") {
      const networkName = this.depsNetworkName(workspace);
      await this.ensureNetwork(networkName);
      return networkName;
    }
    const networkName = this.workspaceNetworkName(workspace);
    await this.ensureNetwork(networkName);
    return networkName;
  }

  private async imageForWorkspace(workspace: Workspace): Promise<string> {
    if (workspace.setupCacheStatus !== "ready") return workspace.runtimeImage ?? this.image;
    const cacheImage = workspace.setupCacheImage ?? workspaceSetupImage(workspace);
    const inspect = await execa("docker", ["image", "inspect", cacheImage], { reject: false });
    return inspect.exitCode === 0 ? cacheImage : workspace.runtimeImage ?? this.image;
  }

  private async inspectImage(image: string): Promise<{ id?: string; sizeBytes?: number; createdAt?: string } | undefined> {
    const inspect = await execa("docker", ["image", "inspect", image], { reject: false });
    if (inspect.exitCode !== 0 || !inspect.stdout.trim()) return undefined;
    const metadata = parseDockerImageInspect(inspect.stdout);
    if (!metadata) return undefined;
    return {
      id: metadata.id,
      sizeBytes: metadata.sizeBytes,
      createdAt: metadata.createdAt
    };
  }

}

function envArgs(env: Record<string, string> | undefined): string[] {
  if (!env) return [];
  return Object.entries(env).flatMap(([key, value]) => ["-e", `${key}=${value}`]);
}

function workspaceEnvArgs(workspace: Workspace): string[] {
  return [
    "-e",
    `PATH=${containerPath}`,
    "-e",
    "COREPACK_HOME=/workspace/repo/.corepack",
    "-e",
    "COREPACK_ENABLE_DOWNLOAD_PROMPT=0",
    ...envArgs(gitSafeDirectoryEnv),
    ...Object.entries(workspace.runtimeEnv ?? {}).flatMap(([key, value]) => ["-e", `${key}=${value}`])
  ];
}

// Runs cmd in its own session and records the leader pid so the whole group can be signalled later.
function trackedCommand(cmd: string, pidFile: string): string {
  const run = `echo $$ > ${pidFile}; exec bash -c ${shellQuote(cmd)}`;
  return `if setsid -w true 2>/dev/null; then setsid -w bash -c ${shellQuote(run)}; rc=$?; rm -f ${pidFile}; exit $rc; else ${run}; fi`;
}

async function signalTracked(container: string, pidFile: string, signal: NodeJS.Signals): Promise<void> {
  await execa("docker", ["exec", container, "bash", "-c", `p=$(cat ${pidFile} 2>/dev/null) || exit 0; kill -${signal} -- -$p 2>/dev/null || kill -${signal} $p 2>/dev/null; true`], { reject: false });
}

function shellQuote(value: string): string {
  return `'${value.replace(/'/g, `'\\''`)}'`;
}

function workspaceShellCommand(cmd: string): string {
  return [
    `export PATH="${workspaceRuntimeBin}:$PATH"`,
    "export COREPACK_HOME=/workspace/repo/.corepack",
    "export COREPACK_ENABLE_DOWNLOAD_PROMPT=0",
    cmd
  ].join("; ");
}

function workspaceSetupImage(workspace: Workspace): string {
  return `vynodea-workspace-${workspace.id.toLowerCase().replace(/[^a-z0-9.-]+/g, "-")}:setup`;
}

function dockerWorkspaceId(name: string): string | undefined {
  const match = /^vynodea_(ws_[a-z0-9]+)(?:_|$)/u.exec(name);
  return match?.[1];
}

function appendOutput(current: string, next: string): string {
  if (!next) return current;
  return [current, next].filter(Boolean).join("\n");
}

function parseDockerPorts(raw: string): { [key: string]: Array<{ HostIp?: string; HostPort?: string }> | null } {
  const parsed: unknown = JSON.parse(raw);
  if (!isObject(parsed)) return {};
  const output: { [key: string]: Array<{ HostIp?: string; HostPort?: string }> | null } = {};
  for (const [key, value] of Object.entries(parsed)) {
    if (value === null) {
      output[key] = null;
      continue;
    }
    if (!Array.isArray(value)) continue;
    output[key] = value.map(parseDockerPortBinding).filter((binding) => binding !== undefined);
  }
  return output;
}

function parseDockerPortBinding(input: unknown): { HostIp?: string; HostPort?: string } | undefined {
  if (!isObject(input)) return undefined;
  const hostIp = stringField(input, "HostIp");
  const hostPort = stringField(input, "HostPort");
  return hostIp || hostPort ? { HostIp: hostIp, HostPort: hostPort } : undefined;
}

function parseDockerImageInspect(raw: string): { id?: string; sizeBytes?: number; createdAt?: string } | undefined {
  const parsed: unknown = JSON.parse(raw);
  const metadata = Array.isArray(parsed) ? parsed[0] : undefined;
  if (!isObject(metadata)) return undefined;
  return {
    id: stringField(metadata, "Id"),
    sizeBytes: numberField(metadata, "Size"),
    createdAt: stringField(metadata, "Created")
  };
}

function isObject(value: unknown): value is object {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function stringField(input: object, key: string): string | undefined {
  const value = key in input ? Reflect.get(input, key) : undefined;
  return typeof value === "string" ? value : undefined;
}

function numberField(input: object, key: string): number | undefined {
  const value = key in input ? Reflect.get(input, key) : undefined;
  return typeof value === "number" ? value : undefined;
}

function cacheArgs(): string[] {
  return [
    "-e",
    "NPM_CONFIG_CACHE=/cache/npm",
    "-e",
    "PNPM_HOME=/cache/pnpm",
    "-e",
    "YARN_CACHE_FOLDER=/cache/yarn",
    "-e",
    "PIP_CACHE_DIR=/cache/pip",
    "-e",
    "UV_CACHE_DIR=/cache/uv",
    "-e",
    "CARGO_HOME=/cache/cargo",
    "-e",
    "GOMODCACHE=/cache/go/pkg/mod",
    "-e",
    "GOCACHE=/cache/go/build",
    "-v",
    "runtime-cache-npm:/cache/npm",
    "-v",
    "runtime-cache-pnpm:/cache/pnpm",
    "-v",
    "runtime-cache-yarn:/cache/yarn",
    "-v",
    "runtime-cache-pip:/cache/pip",
    "-v",
    "runtime-cache-uv:/cache/uv",
    "-v",
    "runtime-cache-cargo:/cache/cargo",
    "-v",
    "runtime-cache-go:/cache/go"
  ];
}
