import { spawn, type ChildProcess } from "node:child_process";
import { execa } from "execa";
import type { ExecInput, ExecResult, Preview, Service, Workspace, WorkspaceStatus } from "@mcp-dev-runtime/shared";
import { classifyCommandRisk } from "../../../policy/riskClassifier.js";
import type { RuntimeProvider } from "../../types.js";

const previewPorts = [3000, 3001, 4173, 5173, 8000, 8080];

export class DockerProvider implements RuntimeProvider {
  constructor(private readonly image: string) {}

  async createWorkspace(workspace: Workspace): Promise<void> {
    if (workspace.networkPolicy !== "offline") await this.ensureNetwork(workspace);
  }

  async destroyWorkspace(workspace: Workspace): Promise<void> {
    await this.stopWorkspace(workspace);
    await execa("docker", ["network", "rm", this.networkName(workspace)], { reject: false });
  }

  async startWorkspace(workspace: Workspace): Promise<void> {
    if (workspace.networkPolicy !== "offline") await this.ensureNetwork(workspace);
    const containerName = this.containerName(workspace);
    const existing = await execa("docker", ["ps", "-a", "--filter", `name=^/${containerName}$`, "--format", "{{.Names}}"], { reject: false });
    if (existing.stdout.trim() === containerName) {
      await execa("docker", ["start", containerName]);
      await this.applyNetworkPolicy(workspace);
      return;
    }

    await execa("docker", [
      "run",
      "-d",
      "--name",
      containerName,
      "--network",
      workspace.networkPolicy === "offline" ? "none" : this.networkName(workspace),
      "--workdir",
      "/workspace/repo",
      "--user",
      "1000:1000",
      "--security-opt",
      "no-new-privileges:true",
      "--cap-drop",
      "ALL",
      "--pids-limit",
      "512",
      "--memory",
      "2g",
      "--cpus",
      "2.0",
      "-v",
      `${workspace.repoPath}:/workspace/repo`,
      ...previewPorts.flatMap((port) => ["-p", `127.0.0.1::${port}`]),
      this.image,
      "sleep",
      "infinity"
    ]);
    await this.applyNetworkPolicy(workspace);
  }

  async stopWorkspace(workspace: Workspace): Promise<void> {
    await execa("docker", ["stop", this.containerName(workspace)], { reject: false });
  }

  async getWorkspaceStatus(workspace: Workspace): Promise<WorkspaceStatus> {
    const result = await execa("docker", ["inspect", "-f", "{{.State.Running}}", this.containerName(workspace)], { reject: false });
    if (result.exitCode !== 0) return "created";
    return result.stdout.trim() === "true" ? "running" : "stopped";
  }

  async exec(input: ExecInput, workspace: Workspace): Promise<ExecResult> {
    const risk = classifyCommandRisk(input.cmd);
    const timeoutMs = input.timeoutMs ?? 120_000;
    const maxOutputBytes = input.maxOutputBytes ?? 200_000;
    const cwd = input.cwd && input.cwd !== "." ? `/workspace/repo/${input.cwd}` : "/workspace/repo";
    const subprocess = execa("docker", ["exec", "-w", cwd, this.containerName(workspace), "bash", "-lc", input.cmd], {
      timeout: timeoutMs,
      maxBuffer: maxOutputBytes,
      reject: false
    });
    const result = await subprocess;
    return {
      exitCode: result.exitCode ?? 1,
      stdout: result.stdout,
      stderr: result.stderr,
      timedOut: result.timedOut,
      risk
    };
  }

  async startProcess(input: ExecInput, workspace: Workspace): Promise<ChildProcess> {
    const cwd = input.cwd && input.cwd !== "." ? `/workspace/repo/${input.cwd}` : "/workspace/repo";
    return spawn("docker", ["exec", "-w", cwd, this.containerName(workspace), "bash", "-lc", input.cmd], {
      stdio: ["ignore", "pipe", "pipe"]
    });
  }

  async listServices(workspace: Workspace): Promise<Service[]> {
    const status = await this.getWorkspaceStatus(workspace);
    return [
      {
        name: "dev",
        image: this.image,
        role: "dev",
        status,
        ports: await this.portMappings(workspace)
      }
    ];
  }

  async applyNetworkPolicy(workspace: Workspace): Promise<void> {
    const containerName = this.containerName(workspace);
    const exists = await execa("docker", ["inspect", containerName], { reject: false });
    if (exists.exitCode !== 0) return;
    const networkName = this.networkName(workspace);
    const connected = await this.isConnected(containerName, networkName);
    if (workspace.networkPolicy === "offline") {
      if (connected) {
        await execa("docker", ["network", "disconnect", networkName, containerName], { reject: false });
      }
      return;
    }
    await this.ensureNetwork(workspace);
    if (!connected) {
      await execa("docker", ["network", "connect", networkName, containerName], { reject: false });
    }
  }

  async getServiceLogs(input: { workspace: Workspace; service: string; tail?: number }): Promise<string> {
    this.assertDevService(input.service);
    const result = await execa("docker", ["logs", "--tail", String(input.tail ?? 200), this.containerName(input.workspace)], { reject: false });
    return [result.stdout, result.stderr].filter(Boolean).join("\n");
  }

  async restartService(input: { workspace: Workspace; service: string }): Promise<void> {
    this.assertDevService(input.service);
    await execa("docker", ["restart", this.containerName(input.workspace)]);
  }

  async exposePort(input: { workspace: Workspace; previewId: string; port: number }): Promise<Omit<Preview, "id" | "workspaceId" | "port" | "status" | "createdAt" | "closedAt">> {
    const mapping = (await this.portMappings(input.workspace)).find((item) => item.containerPort === input.port);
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

  private async ensureNetwork(workspace: Workspace): Promise<void> {
    const networkName = this.networkName(workspace);
    const inspect = await execa("docker", ["network", "inspect", networkName], { reject: false });
    if (inspect.exitCode === 0) return;
    await execa("docker", ["network", "create", "--driver", "bridge", networkName]);
  }

  private async isConnected(containerName: string, networkName: string): Promise<boolean> {
    const result = await execa("docker", ["inspect", "-f", `{{if index .NetworkSettings.Networks "${networkName}"}}true{{else}}false{{end}}`, containerName], {
      reject: false
    });
    return result.exitCode === 0 && result.stdout.trim() === "true";
  }

  private containerName(workspace: Workspace): string {
    return workspace.containerName ?? `devruntime_${workspace.id}_dev`;
  }

  private networkName(workspace: Workspace): string {
    return workspace.networkName ?? `devruntime_${workspace.id}`;
  }

  private assertDevService(service: string): void {
    if (service !== "dev") {
      throw new Error(`Unknown service: ${service}`);
    }
  }

  private async portMappings(workspace: Workspace): Promise<Service["ports"]> {
    const result = await execa("docker", ["inspect", "-f", "{{json .NetworkSettings.Ports}}", this.containerName(workspace)], { reject: false });
    if (result.exitCode !== 0 || !result.stdout.trim()) return [];
    const ports = JSON.parse(result.stdout) as Record<string, Array<{ HostIp: string; HostPort: string }> | null>;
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
}
