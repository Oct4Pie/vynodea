// SPDX-License-Identifier: Apache-2.0
import fs from "node:fs/promises";
import { execa } from "execa";
import type { SandboxPolicy } from "../../types.js";

export interface DeviceSandboxAvailability {
  available: boolean;
  reason?: string;
  filesystemDetail?: string;
  networkDetail?: string;
}

export async function deviceSandboxAvailability(): Promise<DeviceSandboxAvailability> {
  if (process.platform === "darwin") {
    return (await fileExecutable("/usr/bin/sandbox-exec"))
      ? {
          available: true,
          filesystemDetail: "macOS Seatbelt limits writes to the folder, extra writable folders and temp.",
          networkDetail: "macOS Seatbelt blocks outbound network unless it is on."
        }
      : { available: false, reason: "macOS sandbox-exec was not found." };
  }
  if (process.platform === "linux") {
    return (await commandAvailable("bwrap"))
      ? {
          available: true,
          filesystemDetail: "bubblewrap mounts the folder and system paths; only writable folders are writable.",
          networkDetail: "bubblewrap unshares the network unless it is on."
        }
      : { available: false, reason: "bubblewrap (bwrap) is not installed." };
  }
  return { available: false, reason: `No OS sandbox on ${process.platform}. Use full-access or a Docker workspace.` };
}

// Enough for the git and xcrun shims and user lookups; anything else stays blocked.
const MACH_SERVICES = [
  "com.apple.bsd.dirhelper",
  "com.apple.system.opendirectoryd.libinfo",
  "com.apple.system.DirectoryService.libinfo_v1",
  "com.apple.system.notification_center",
  "com.apple.system.logger",
  "com.apple.logd"
];

// Seatbelt applies the last matching rule, so the order below matters: broad allows first,
// then hidden folders, then the workspace's own folders, then explicit rules.
export function macosSeatbeltProfile(policy: SandboxPolicy): string {
  const subpaths = (paths: string[]) => paths.map((item) => `(subpath ${quote(item)})`).join(" ");
  const regexes = (patterns: string[]) => patterns.filter((item) => !item.includes('"')).map((item) => `(regex #"${item}")`).join(" ");
  const lines = [
    "(version 1)",
    "(deny default)",
    "(allow file-read*)",
    "(allow process-exec)",
    "(allow process-fork)",
    "(allow signal (target same-sandbox))",
    "(allow sysctl-read)",
    "(allow user-preference-read)",
    "(allow ipc-posix-shm-read*)",
    `(allow mach-lookup ${MACH_SERVICES.map((name) => `(global-name ${quote(name)})`).join(" ")})`,
    "(allow process-info* (target same-sandbox))",
    "(allow file-ioctl (regex #\"^/dev/tty.*\"))",
    "(allow pseudo-tty)",
    '(allow file-write-data (literal "/dev/null") (literal "/dev/zero") (literal "/dev/stdout") (literal "/dev/stderr") (regex #"^/dev/tty") (regex #"^/dev/fd/"))',
    `(deny file-read* file-write* ${subpaths(policy.hidden)})`,
    `(allow file-read* ${subpaths(policy.readable)})`,
    policy.writable.length ? `(allow file-write* ${subpaths(policy.writable)})` : "",
    `(allow file-read* file-write* ${subpaths(policy.runtime)})`,
    policy.denyEnvFiles ? '(deny file-read* (regex #"/\\.env[^/]*$"))' : "",
    policy.denyEnvFiles ? '(allow file-read* (regex #"/\\.env\\.(example|sample|template)$"))' : "",
    policy.allowRead.length ? `(allow file-read* ${regexes(policy.allowRead)})` : "",
    policy.denyRead.length ? `(deny file-read* ${regexes(policy.denyRead)})` : "",
    policy.denyWrite.length ? `(deny file-write* ${regexes(policy.denyWrite)})` : "",
    policy.network ? "(allow network-outbound)" : "",
    policy.network ? '(allow network-bind network-inbound (local ip "localhost:*"))' : "",
    policy.network ? "(allow system-socket)" : ""
  ];
  return lines.filter(Boolean).join("\n");
}

export async function bubblewrapArgs(policy: SandboxPolicy, cwd: string, command: string): Promise<string[]> {
  const args = ["--die-with-parent", "--unshare-all"];
  if (policy.network) args.push("--share-net");
  for (const bindPath of ["/usr", "/bin", "/sbin", "/lib", "/lib64", "/etc", "/opt"]) {
    if (await pathExists(bindPath)) args.push("--ro-bind", bindPath, bindPath);
  }
  args.push("--dev", "/dev", "--proc", "/proc", "--tmpfs", "/tmp");
  for (const dir of policy.readable) args.push("--ro-bind", dir, dir);
  for (const dir of [...policy.writable.filter((dir) => dir !== "/tmp"), ...policy.runtime]) args.push("--bind", dir, dir);
  args.push("--chdir", cwd, "/bin/sh", "-lc", command);
  return args;
}

function quote(value: string): string {
  return JSON.stringify(value);
}

async function commandAvailable(command: string): Promise<boolean> {
  const result = await execa("command", ["-v", command], { shell: true, reject: false });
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
