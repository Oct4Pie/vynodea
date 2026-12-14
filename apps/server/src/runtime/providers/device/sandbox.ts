// SPDX-License-Identifier: Apache-2.0
import { execa } from "execa";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import type { SandboxPolicy } from "../../types.js";

export interface DeviceSandboxAvailability {
  available: boolean;
  reason?: string;
  filesystemDetail?: string;
  networkDetail?: string;
}

// An executable can be installed on a host that cannot create the namespaces
// it needs. Probe once per runtime and network mode before reporting enforcement.
const checks = new Map<boolean, { bin: string; result: Promise<DeviceSandboxAvailability> }>();

async function checkBubblewrap(bin: string, network: boolean): Promise<DeviceSandboxAvailability> {
  const args = await bubblewrapBaseArgs(network);
  const result = await execa(bin, [...args, "--chdir", "/", "/bin/sh", "-c", "true"], { reject: false, timeout: 5000 });
  if (result.exitCode !== 0) {
    const reason = result.stderr.split("\n")[0] || "failed to start";
    return { available: false, reason: `bubblewrap could not start the ${network ? "networked" : "offline"} sandbox (${reason}).` };
  }
  return {
    available: true,
    filesystemDetail: "bubblewrap mounts the folder and system paths; only writable folders are writable.",
    networkDetail: "bubblewrap unshares the network unless it is on."
  };
}

export async function deviceSandboxAvailability(network = false): Promise<DeviceSandboxAvailability> {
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
    const bin = await bubblewrapPath();
    if (!bin) return { available: false, reason: "bubblewrap (bwrap) is not installed." };
    const previous = checks.get(network);
    if (previous?.bin === bin) return previous.result;
    const result = checkBubblewrap(bin, network);
    checks.set(network, { bin, result });
    return result;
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
    policy.restrictReads
      ? `(allow file-read-metadata)\n(allow file-read* (literal "/") ${subpaths(policy.toolchain)} ${parentPackageFiles([...policy.readable, ...policy.writable])})`
      : "(allow file-read*)",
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
    `(allow file-read* ${subpaths(policy.restrictReads ? [...policy.readable, ...policy.writable] : policy.readable)})`,
    policy.writable.length ? `(allow file-write* ${subpaths(policy.writable)})` : "",
    `(allow file-read* file-write* ${subpaths(policy.runtime)})`,
    policy.denyEnvFiles ? '(deny file-read* (regex #"/\\.env[^/]*$"))' : "",
    policy.denyEnvFiles ? '(allow file-read* (regex #"/\\.env\\.(example|sample|template)$"))' : "",
    policy.allowRead.length ? `(allow file-read* ${regexes(policy.allowRead)})` : "",
    policy.denyRead.length ? `(deny file-read* ${regexes(policy.denyRead)})` : "",
    policy.denyWrite.length ? `(deny file-write* ${regexes(policy.denyWrite)})` : "",
    policy.network ? "(allow network-outbound)" : "",
    // A dev server may listen on localhost even with the network off. Outbound stays blocked.
    '(allow network-bind network-inbound (local ip "localhost:*"))',
    policy.network ? "(allow system-socket)" : ""
  ];
  return lines.filter(Boolean).join("\n");
}

async function bubblewrapBaseArgs(network: boolean): Promise<string[]> {
  const args = ["--die-with-parent", "--unshare-all"];
  if (network) args.push("--share-net");
  for (const bindPath of ["/usr", "/bin", "/sbin", "/lib", "/lib64", "/etc", "/opt"]) {
    if (await pathExists(bindPath)) args.push("--ro-bind", bindPath, bindPath);
  }
  args.push("--dev", "/dev", "--proc", "/proc", "--tmpfs", "/tmp");
  return args;
}

export async function bubblewrapArgs(policy: SandboxPolicy, cwd: string, command: string): Promise<string[]> {
  const args = await bubblewrapBaseArgs(policy.network);
  for (const dir of [...policy.toolchain, ...policy.readable]) args.push("--ro-bind", dir, dir);
  for (const dir of [...policy.writable.filter((dir) => dir !== "/tmp"), ...policy.runtime]) args.push("--bind", dir, dir);
  args.push("--chdir", cwd, "/bin/sh", "-c", command);
  return args;
}

const SYSTEM_READ_PATHS = process.platform === "darwin"
  ? ["/usr", "/bin", "/sbin", "/System", "/Library", "/opt/homebrew", "/private/etc", "/private/var/db/timezone", "/private/var/select", "/Applications/Xcode.app", "/dev"]
  : [];

const HOME_TOOL_PATHS = [".npm", ".cache", ".nvm", ".volta", ".cargo", ".rustup", ".local/share/mise", ".gitconfig"];

// What commands may read besides the workspace folders when restrictReads is on. Paths that don't
// exist are left out. Anything else a toolchain needs goes in the workspace's extra readable folders.
export async function toolchainPaths(): Promise<string[]> {
  const node = await fs.realpath(process.execPath).catch(() => process.execPath);
  const candidates = [...SYSTEM_READ_PATHS, path.dirname(path.dirname(node)), ...HOME_TOOL_PATHS.map((item) => path.join(os.homedir(), item))];
  const real = await Promise.all(candidates.map((item) => fs.realpath(item).catch(() => undefined)));
  return [...new Set(real.filter((item) => item !== undefined))];
}

// Node reads the nearest package.json above a script to tell ESM from CommonJS, and stops with an
// error when the sandbox refuses one. Those files are the only thing above the folders it may read.
function parentPackageFiles(dirs: string[]): string {
  const files = new Set<string>();
  for (const dir of dirs) {
    for (let parent = path.dirname(dir); ; parent = path.dirname(parent)) {
      files.add(path.join(parent, "package.json"));
      if (parent === path.dirname(parent)) break;
    }
  }
  return [...files].map((file) => `(literal ${quote(file)})`).join(" ");
}

function quote(value: string): string {
  return JSON.stringify(value);
}

// The full path of bwrap, looked up in the runtime's own PATH. Commands run with the workspace's
// PATH, which starts with folders the workspace can write, so bwrap is never looked up there.
export async function bubblewrapPath(): Promise<string | undefined> {
  for (const dir of (process.env.PATH ?? "").split(path.delimiter)) {
    if (!path.isAbsolute(dir)) continue;
    const candidate = path.join(dir, "bwrap");
    if (await fileExecutable(candidate)) return candidate;
  }
  return undefined;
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
