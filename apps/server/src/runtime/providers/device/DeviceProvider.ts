// SPDX-License-Identifier: Apache-2.0
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { spawn } from "node:child_process";
import { execa } from "execa";
import {
  PolicyDeniedError,
  RuntimeError,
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
import type { ProviderExecInput, RunningProcess, RuntimeProvider, RuntimeProviderRegistry, SandboxPolicy, SetupExecInput } from "../../types.js";
import { assertNotRoot, effectiveMode, permissionMode, unsandboxed } from "../../../policy/permissions.js";
import { bubblewrapArgs, deviceSandboxAvailability, macosSeatbeltProfile, toolchainPaths } from "./sandbox.js";

const workspaceRuntimeBin = ".runtime/bin";

export class DeviceProvider implements RuntimeProvider, RuntimeProviderRegistry {
  private readonly dataDir: string;

  constructor(options: { dataDir?: string } = {}) {
    this.dataDir = options.dataDir ?? process.env.VYNODEA_HOME ?? path.join(os.homedir(), ".vynodea");
  }

  async runtimeCapabilities(): Promise<RuntimeProviderCapability[]> {
    const sandbox = await deviceSandboxAvailability();
    const sandboxFlag = (detail: string | undefined) => ({ supported: sandbox.available, detail: sandbox.available ? detail : sandbox.reason });
    return [
      {
        provider: "device",
        location: "device",
        label: "On device",
        description: "Run commands on this machine, in a folder you open or a new one.",
        available: true,
        defaultPermissionMode: sandbox.available ? "workspace-write" : "full-access",
        permissionModes: [
          {
            mode: "read-only",
            label: "Read only",
            description: "Read and search files. Commands run in the OS sandbox with no write access.",
            available: sandbox.available,
            unavailableReason: sandbox.reason,
            filesystemIsolation: sandboxFlag(sandbox.filesystemDetail),
            networkIsolation: sandboxFlag(sandbox.networkDetail)
          },
          {
            mode: "workspace-write",
            label: "Workspace write",
            description: "Edit the folder and extra writable folders. Commands run in the OS sandbox; network is off unless turned on.",
            available: sandbox.available,
            unavailableReason: sandbox.reason,
            filesystemIsolation: sandboxFlag(sandbox.filesystemDetail),
            networkIsolation: sandboxFlag(sandbox.networkDetail)
          },
          {
            mode: "full-access",
            label: "Full access",
            description: "No OS sandbox. Rules and approvals still apply.",
            available: true,
            filesystemIsolation: { supported: false, detail: "No OS filesystem sandbox." },
            networkIsolation: { supported: false, detail: "No OS network sandbox." }
          }
        ],
        capabilities: {
          persistentServices: { supported: true, detail: "Processes run on the host and are tracked by Vynodea." },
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

  async exec(input: ProviderExecInput, workspace: Workspace): Promise<ExecResult> {
    const command = await this.commandFor(input, workspace);
    const result = await execa(command.file, command.args, {
      cwd: command.cwd,
      env: command.env,
      extendEnv: false,
      timeout: input.timeoutMs ?? 120_000,
      reject: false,
      stripFinalNewline: false
    });
    return {
      exitCode: result.timedOut ? null : result.exitCode ?? null,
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

  async startProcess(input: ProviderExecInput, workspace: Workspace): Promise<RunningProcess> {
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
    if (unsandboxed(workspace)) return;
    const availability = await deviceSandboxAvailability();
    if (!availability.available) {
      throw new RuntimeError(
        `${permissionMode(workspace)} needs an OS sandbox, which this machine lacks. ${availability.reason ?? ""} Use full-access or a Docker workspace.`,
        "RUNTIME_POLICY",
        409
      );
    }
  }

  private async commandFor(input: ProviderExecInput, workspace: Workspace): Promise<DeviceCommand> {
    const cwd = workspaceCwd(workspace, input.cwd);
    const policy = input.sandbox ?? await this.defaultPolicy(workspace);
    const env = await deviceEnv(input, workspace, policy);
    if (unsandboxed(workspace)) {
      assertNotRoot(effectiveMode(workspace) === "bypass" ? "Bypass" : "full-access");
      return hostShellCommand(input.cmd, cwd, env);
    }
    await this.assertDeviceModeAvailable(workspace);
    if (process.platform === "darwin") {
      return { file: "/usr/bin/sandbox-exec", args: ["-p", macosSeatbeltProfile(policy), "/bin/sh", ...unixShellArgs(input.cmd)], cwd, env };
    }
    if (process.platform === "linux") {
      return { file: "bwrap", args: await bubblewrapArgs(policy, cwd, input.cmd), cwd, env };
    }
    throw new RuntimeError("The OS sandbox is not supported on this platform.", "RUNTIME_POLICY", 409);
  }

  // Used for setup scripts and other calls that come without a policy from the permission manager.
  private async defaultPolicy(workspace: Workspace): Promise<SandboxPolicy> {
    const home = path.join(workspace.rootPath, ".runtime", "device-home");
    const tmp = path.join(workspace.rootPath, ".runtime", "tmp");
    await fs.mkdir(home, { recursive: true });
    await fs.mkdir(tmp, { recursive: true });
    const real = (target: string) => fs.realpath(target).catch(() => target);
    const folder = await real(workspace.repoPath);
    const runtime = await Promise.all([home, tmp].map(real));
    return {
      folder,
      readable: [folder],
      writable: [
        ...(permissionMode(workspace) === "read-only" ? [] : [workspace.folderPath ? folder : await real(workspace.rootPath)]),
        ...await Promise.all(["/tmp", os.tmpdir()].map(real))
      ],
      runtime,
      hidden: [this.dataDir, ...[".ssh", ".aws", ".gnupg", ".docker", ".kube", ".config/gh", ".netrc", "Library/Keychains"].map((item) => path.join(os.homedir(), item))],
      denyEnvFiles: Boolean(workspace.folderPath),
      allowRead: [],
      denyRead: [],
      denyWrite: [],
      network: workspace.networkPolicy !== "offline",
      restrictReads: Boolean(workspace.restrictReads),
      toolchain: await toolchainPaths(),
      home,
      tmp
    };
  }
}

interface DeviceCommand {
  file: string;
  args: string[];
  cwd: string;
  env: Record<string, string>;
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

// Not a login shell: -l reads ~/.profile, which on many machines pulls in the user's zsh setup.
function unixShellArgs(command: string): string[] {
  return ["-c", command];
}

// A login shell used to add /etc/paths through path_helper; keep those and the running Node.
async function commandPath(): Promise<string> {
  const dirs = (process.env.PATH ?? "").split(path.delimiter);
  dirs.push(path.dirname(process.execPath));
  if (process.platform === "darwin") {
    const extra = await fs.readdir("/etc/paths.d").catch(() => []);
    for (const file of ["/etc/paths", ...extra.map((name) => path.join("/etc/paths.d", name))]) {
      const lines = await fs.readFile(file, "utf8").catch(() => "");
      dirs.push(...lines.split("\n").map((line) => line.trim()));
    }
  }
  return [...new Set(dirs.filter(Boolean))].join(path.delimiter);
}

async function deviceEnv(input: ProviderExecInput, workspace: Workspace, policy: SandboxPolicy): Promise<Record<string, string>> {
  const mode = effectiveMode(workspace);
  const opened = Boolean(workspace.folderPath);
  const home = opened && unsandboxed(workspace) ? os.homedir() : policy.home;
  await fs.mkdir(home, { recursive: true });
  await fs.mkdir(policy.tmp, { recursive: true });
  const bin = opened ? [] : [path.join(workspace.repoPath, workspaceRuntimeBin)];
  const gitConfig = path.join(os.homedir(), ".gitconfig");
  const shareGitConfig = home !== os.homedir() && await fs.access(gitConfig).then(() => true, () => false);
  return {
    ...hostEnvAllowlist(),
    ...input.env,
    PATH: [...bin, await commandPath()].join(path.delimiter),
    HOME: home,
    TMPDIR: policy.tmp,
    ...(shareGitConfig ? { GIT_CONFIG_GLOBAL: gitConfig } : {}),
    COREPACK_HOME: opened ? path.join(workspace.rootPath, ".runtime", "corepack") : path.join(workspace.repoPath, ".corepack"),
    COREPACK_ENABLE_DOWNLOAD_PROMPT: "0",
    VYNODEA_RUNTIME_PROVIDER: "device",
    VYNODEA_PERMISSION_MODE: mode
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
