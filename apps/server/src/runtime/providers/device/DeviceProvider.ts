// SPDX-License-Identifier: Apache-2.0
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { spawn } from "node:child_process";
import { execa } from "execa";
import {
  PolicyDeniedError,
  RuntimeError,
  type DeviceAccessMode,
  type ExecInput,
  type ExecResult,
  type Preview,
  type RuntimeProviderCapability,
  type RuntimeOrphanResource,
  type Service,
  type SetupCacheEntry,
  type Workspace,
  type WorkspaceStatus
} from "@vynodea/shared";
import { classifyCommandRisk } from "../../../policy/riskClassifier.js";
import type { RunningProcess, RuntimeProvider, RuntimeProviderRegistry, SetupExecInput } from "../../types.js";

const workspaceRuntimeBin = ".runtime/bin";

export class DeviceProvider implements RuntimeProvider, RuntimeProviderRegistry {
  private readonly dataDir: string;

  constructor(options: { dataDir?: string } = {}) {
    this.dataDir = options.dataDir ?? process.env.VYNODEA_HOME ?? path.join(os.homedir(), ".vynodea");
  }

  async runtimeCapabilities(): Promise<RuntimeProviderCapability[]> {
    const sandbox = await deviceSandboxAvailability();
    return [
      {
        provider: "device",
        location: "device",
        label: "On device",
        description: "Run commands directly on this machine in the workspace repository.",
        available: true,
        defaultDeviceAccessMode: sandbox.available ? "sandboxed" : "limited",
        deviceAccessModes: [
          {
            mode: "sandboxed",
            label: "Sandboxed",
            description: "Use the strongest platform sandbox available for this OS.",
            available: sandbox.available,
            unavailableReason: sandbox.reason,
            filesystemIsolation: {
              supported: sandbox.available,
              detail: sandbox.available ? sandbox.filesystemDetail : sandbox.reason
            },
            networkIsolation: {
              supported: sandbox.available,
              detail: sandbox.available ? sandbox.networkDetail : sandbox.reason
            }
          },
          {
            mode: "limited",
            label: "Limited",
            description: "Run on the host with workspace-scoped paths, risk approval, audit logging, and high-risk host commands blocked.",
            available: true,
            filesystemIsolation: {
              supported: false,
              detail: "No OS filesystem sandbox; workspace file tools remain path-scoped."
            },
            networkIsolation: {
              supported: false,
              detail: "Network policy is enforced by command policy, not OS packet filtering."
            }
          },
          {
            mode: "full",
            label: "Full access",
            description: "Run on the host without the limited-mode high-risk command block. Existing approval and audit policies still apply.",
            available: true,
            filesystemIsolation: {
              supported: false,
              detail: "No OS filesystem sandbox."
            },
            networkIsolation: {
              supported: false,
              detail: "No OS network sandbox."
            }
          }
        ],
        capabilities: {
          persistentServices: { supported: true, detail: "Processes run on the host and are tracked by mcp-dock." },
          setupCache: { supported: false, detail: "Setup cache images require a container runtime." },
          sidecars: { supported: false, detail: "Template sidecars require a container runtime." },
          previews: { supported: true, detail: "Host processes can expose localhost ports directly." },
          hostFilesystem: { supported: true, detail: "Commands execute on the local device." }
        }
      }
    ];
  }

  async createWorkspace(workspace: Workspace): Promise<void> {
    await fs.mkdir(workspace.repoPath, { recursive: true });
    await this.assertDeviceModeAvailable(workspace);
  }

  async destroyWorkspace(): Promise<void> {
    // Workspace files are removed by the lifecycle manager.
  }

  async startWorkspace(workspace: Workspace): Promise<void> {
    await this.assertDeviceModeAvailable(workspace);
    await fs.mkdir(workspace.repoPath, { recursive: true });
  }

  async recreateWorkspace(workspace: Workspace): Promise<void> {
    await this.startWorkspace(workspace);
  }

  async stopWorkspace(): Promise<void> {
    // There is no long-lived device runtime to stop; managed child processes
    // are stopped by ProcessManager before this provider is called.
  }

  async getWorkspaceStatus(workspace: Workspace): Promise<WorkspaceStatus> {
    const stat = await fs.stat(workspace.repoPath).catch((error: unknown) => {
      if (hasErrorCode(error, "ENOENT")) return undefined;
      throw error;
    });
    if (!stat?.isDirectory()) return "error";
    return workspace.status === "running" ? "running" : "stopped";
  }

  async exec(input: ExecInput, workspace: Workspace): Promise<ExecResult> {
    this.assertCommandAllowed(workspace, input.cmd);
    const command = await this.commandFor(input, workspace);
    const result = await execa(command.file, command.args, {
      cwd: command.cwd,
      env: command.env,
      extendEnv: false,
      timeout: input.timeoutMs ?? 120_000,
      ...(input.maxOutputBytes === undefined ? {} : { maxBuffer: input.maxOutputBytes }),
      reject: false
    });
    return {
      exitCode: result.exitCode ?? 1,
      stdout: result.stdout,
      stderr: result.stderr,
      timedOut: result.timedOut,
      risk: classifyCommandRisk(input.cmd)
    };
  }

  async setupExec(input: SetupExecInput, workspace: Workspace): Promise<ExecResult> {
    return this.exec(input, workspace);
  }

  async clearSetupCache(): Promise<void> {
    // Device workspaces do not create setup cache images.
  }

  async listSetupCaches(): Promise<SetupCacheEntry[]> {
    return [];
  }

  async pruneSetupCaches(): Promise<SetupCacheEntry[]> {
    return [];
  }

  async listOrphanResources(): Promise<RuntimeOrphanResource[]> {
    return [];
  }

  async pruneOrphanResources(): Promise<RuntimeOrphanResource[]> {
    return [];
  }

  async startProcess(input: ExecInput, workspace: Workspace): Promise<RunningProcess> {
    this.assertCommandAllowed(workspace, input.cmd);
    const command = await this.commandFor({ ...input, cmd: `exec ${input.cmd}` }, workspace);
    const child = spawn(command.file, command.args, {
      cwd: command.cwd,
      env: command.env,
      detached: true,
      stdio: ["ignore", "pipe", "pipe"]
    });
    return {
      child,
      signal: async (signal) => {
        if (child.pid === undefined) return;
        try {
          process.kill(-child.pid, signal);
        } catch {
          child.kill(signal);
        }
      }
    };
  }

  async listServices(workspace: Workspace): Promise<Service[]> {
    return [
      {
        name: "dev",
        image: "device",
        role: "dev",
        status: await this.getWorkspaceStatus(workspace),
        ports: []
      }
    ];
  }

  async startService(input: { workspace: Workspace; service: string }): Promise<void> {
    if (input.service !== "dev") {
      throw new RuntimeError("On-device mode does not support template sidecar services. Use the container runtime for sidecars.", "RUNTIME_POLICY", 409);
    }
    await this.startWorkspace(input.workspace);
  }

  async stopService(input: { service: string }): Promise<void> {
    if (input.service !== "dev") {
      throw new RuntimeError("On-device mode does not manage sidecar services.", "RUNTIME_POLICY", 409);
    }
  }

  async applyNetworkPolicy(): Promise<void> {
    // Network policy is enforced before command execution. Device full/limited
    // modes do not provide OS-level network filtering.
  }

  async getServiceLogs(): Promise<string> {
    return "On-device mode tracks logs for managed processes rather than a persistent dev service.";
  }

  async restartService(input: { workspace: Workspace; service: string }): Promise<void> {
    await this.stopService(input);
    await this.startService(input);
  }

  async exposePort(input: { port: number }): Promise<Omit<Preview, "id" | "workspaceId" | "port" | "status" | "createdAt" | "closedAt">> {
    return {
      host: "127.0.0.1",
      hostPort: input.port,
      url: `http://127.0.0.1:${input.port}`
    };
  }

  async closePort(): Promise<void> {
    // Host processes own their listeners; preview tracking closes separately.
  }

  private async assertDeviceModeAvailable(workspace: Workspace): Promise<void> {
    const mode = deviceAccessMode(workspace);
    if (mode !== "sandboxed") return;
    const availability = await deviceSandboxAvailability();
    if (!availability.available) {
      throw new RuntimeError(
        `Sandboxed on-device mode is not available on this machine. ${availability.reason ?? "Choose limited or full on-device mode, or use the container runtime."}`,
        "RUNTIME_POLICY",
        409
      );
    }
  }

  private assertCommandAllowed(workspace: Workspace, command: string): void {
    const mode = deviceAccessMode(workspace);
    const risk = classifyCommandRisk(command);
    if (mode === "limited" && (risk === "high" || risk === "blocked")) {
      throw new PolicyDeniedError("On-device limited mode blocks high-risk host commands. Switch this workspace to full access to run this command.");
    }
  }

  private async commandFor(input: ExecInput, workspace: Workspace): Promise<DeviceCommand> {
    const cwd = workspaceCwd(workspace, input.cwd);
    const env = await deviceEnv(input, workspace);
    const mode = deviceAccessMode(workspace);
    if (mode === "sandboxed") return sandboxedCommand(input.cmd, workspace, cwd, env, this.dataDir);
    return hostShellCommand(input.cmd, cwd, env);
  }
}

interface DeviceCommand {
  file: string;
  args: string[];
  cwd: string;
  env: Record<string, string>;
}

interface DeviceSandboxAvailability {
  available: boolean;
  reason?: string;
  filesystemDetail?: string;
  networkDetail?: string;
}

async function deviceSandboxAvailability(): Promise<DeviceSandboxAvailability> {
  if (process.platform === "darwin") {
    const available = await fileExecutable("/usr/bin/sandbox-exec");
    return available
      ? {
          available: true,
          filesystemDetail: "macOS Seatbelt restricts writes to the workspace and runtime temp paths.",
          networkDetail: "macOS Seatbelt applies outbound network rules per command."
        }
      : { available: false, reason: "macOS sandbox-exec was not found." };
  }
  if (process.platform === "linux") {
    const available = await commandAvailable("bwrap");
    return available
      ? {
          available: true,
          filesystemDetail: "bubblewrap bind-mounts the workspace and read-only system paths.",
          networkDetail: "bubblewrap can unshare networking for offline workspaces."
        }
      : { available: false, reason: "bubblewrap (bwrap) is not installed." };
  }
  if (process.platform === "win32") {
    return { available: false, reason: "Windows on-device sandboxing needs a dedicated helper; limited and full modes are available." };
  }
  return { available: false, reason: `Unsupported platform for sandboxed on-device mode: ${process.platform}.` };
}

async function sandboxedCommand(command: string, workspace: Workspace, cwd: string, env: Record<string, string>, dataDir: string): Promise<DeviceCommand> {
  if (process.platform === "darwin") {
    const networkAllowed = workspace.networkPolicy !== "offline";
    return {
      file: "/usr/bin/sandbox-exec",
      args: ["-p", macosSeatbeltProfile(workspace, networkAllowed, dataDir), ...unixShellArgs(command)],
      cwd,
      env
    };
  }
  if (process.platform === "linux") {
    return {
      file: "bwrap",
      args: await bubblewrapArgs(command, workspace, cwd),
      cwd,
      env
    };
  }
  throw new RuntimeError("Sandboxed on-device mode is not supported on this platform.", "RUNTIME_POLICY", 409);
}

function hostShellCommand(command: string, cwd: string, env: Record<string, string>): DeviceCommand {
  if (process.platform === "win32") {
    return {
      file: "cmd.exe",
      args: ["/d", "/s", "/c", command],
      cwd,
      env
    };
  }
  return {
    file: "/bin/sh",
    args: unixShellArgs(command),
    cwd,
    env
  };
}

function unixShellArgs(command: string): string[] {
  return ["-lc", command];
}

async function bubblewrapArgs(command: string, workspace: Workspace, cwd: string): Promise<string[]> {
  const args = ["--die-with-parent", "--unshare-all"];
  if (workspace.networkPolicy !== "offline") args.push("--share-net");
  const rootBinds = ["/usr", "/bin", "/sbin", "/lib", "/lib64", "/etc", "/opt"];
  for (const bindPath of rootBinds) {
    if (await pathExists(bindPath)) args.push("--ro-bind", bindPath, bindPath);
  }
  args.push(
    "--dev",
    "/dev",
    "--proc",
    "/proc",
    "--tmpfs",
    "/tmp",
    "--bind",
    workspace.rootPath,
    workspace.rootPath,
    "--chdir",
    cwd,
    "/bin/sh",
    "-lc",
    command
  );
  return args;
}

function macosSeatbeltProfile(workspace: Workspace, networkAllowed: boolean, dataDir: string): string {
  const home = os.homedir();
  const hiddenRoots = [dataDir, ...[".ssh", ".aws", ".gnupg", ".docker", ".kube", ".config/gh", ".netrc", "Library/Keychains"].map((item) => path.join(home, item))];
  const writableRoots = [workspace.rootPath, os.tmpdir()];
  const readableRoots = [
    "/",
    workspace.rootPath,
    os.tmpdir(),
    "/usr",
    "/bin",
    "/sbin",
    "/Library",
    "/System",
    "/private",
    "/dev",
    "/etc",
    "/opt"
  ];
  return [
    "(version 1)",
    "(deny default)",
    `(allow file-read* ${readableRoots.map((item) => `(subpath ${seatbeltString(item)})`).join(" ")})`,
    "(allow file-read-metadata)",
    `(allow file-write* ${writableRoots.map((item) => `(subpath ${seatbeltString(item)})`).join(" ")} (literal \"/dev/stdout\") (literal \"/dev/stderr\") (literal \"/dev/null\"))`,
    "(allow process-exec)",
    "(allow process-fork)",
    "(allow signal (target self))",
    "(allow sysctl-read)",
    "(allow file-ioctl (regex #\"^/dev/tty.*\"))",
    `(deny file-read* file-write* ${hiddenRoots.map((item) => `(subpath ${seatbeltString(item)})`).join(" ")})`,
    `(allow file-read* file-write* (subpath ${seatbeltString(workspace.rootPath)}))`,
    networkAllowed ? "(allow network-outbound)" : "",
    networkAllowed ? "(allow network-bind network-inbound (local ip \"localhost:*\"))" : ""
  ].filter(Boolean).join("\n");
}

function seatbeltString(value: string): string {
  return JSON.stringify(value);
}

async function deviceEnv(input: ExecInput, workspace: Workspace): Promise<Record<string, string>> {
  const home = path.join(workspace.rootPath, ".runtime", "device-home");
  await fs.mkdir(home, { recursive: true });
  const pathValue = [path.join(workspace.repoPath, workspaceRuntimeBin), process.env.PATH ?? ""].filter(Boolean).join(path.delimiter);
  return {
    ...hostEnvAllowlist(),
    ...input.env,
    PATH: pathValue,
    HOME: home,
    TMPDIR: os.tmpdir(),
    COREPACK_HOME: path.join(workspace.repoPath, ".corepack"),
    COREPACK_ENABLE_DOWNLOAD_PROMPT: "0",
    VYNODEA_RUNTIME_PROVIDER: "device",
    VYNODEA_DEVICE_ACCESS_MODE: deviceAccessMode(workspace)
  };
}

function workspaceCwd(workspace: Workspace, cwdInput: string | undefined): string {
  const requested = cwdInput && cwdInput !== "." ? cwdInput : ".";
  const resolved = path.resolve(workspace.repoPath, requested);
  const relative = path.relative(workspace.repoPath, resolved);
  if (relative.startsWith("..") || path.isAbsolute(relative)) {
    throw new PolicyDeniedError("cwd must stay inside the workspace repository.");
  }
  return resolved;
}

function deviceAccessMode(workspace: Workspace): DeviceAccessMode {
  return workspace.deviceAccessMode ?? "sandboxed";
}

async function commandAvailable(command: string): Promise<boolean> {
  const checker = process.platform === "win32"
    ? execa("where.exe", [command], { reject: false })
    : execa("command", ["-v", command], { shell: true, reject: false });
  const result = await checker;
  return result.exitCode === 0;
}

async function fileExecutable(filePath: string): Promise<boolean> {
  try {
    await fs.access(filePath, fs.constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

async function pathExists(filePath: string): Promise<boolean> {
  try {
    await fs.access(filePath);
    return true;
  } catch {
    return false;
  }
}

function hasErrorCode(error: unknown, code: string): boolean {
  return typeof error === "object" && error !== null && "code" in error && Reflect.get(error, "code") === code;
}

const passthroughEnv = ["LANG", "LC_ALL", "LC_CTYPE", "TERM", "TZ", "USER", "LOGNAME", "SHELL"];

function hostEnvAllowlist(): Record<string, string> {
  return Object.fromEntries(passthroughEnv.flatMap((name) => {
    const value = process.env[name];
    return value === undefined ? [] : [[name, value]];
  }));
}
