// SPDX-License-Identifier: Apache-2.0
import type { JsonObject } from "@vynodea/shared";

// full-access and bypass drop strict: the root filesystem becomes writable and /tmp allows exec.
export function buildDevContainerHardeningArgs(options: { strict: boolean }, user = "1000:1000"): string[] {
  const args = [
    "--user",
    user,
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
    "-e",
    "HOME=/home/vynodea",
    "-e",
    "TMPDIR=/tmp"
  ];
  if (options.strict) {
    args.push(
      "--read-only",
      "--tmpfs",
      "/tmp:rw,nosuid,nodev,noexec,size=64m",
      "--tmpfs",
      "/home/vynodea:rw,nosuid,nodev,size=64m"
    );
  }
  return args;
}

// Containers run as the host user so files written to the bind-mounted repo keep the host owner.
export function workspaceUserSpec(): string {
  const uid = typeof process.getuid === "function" ? process.getuid() : 1000;
  const gid = typeof process.getgid === "function" ? process.getgid() : 1000;
  if (!uid) return "1000:1000";
  return `${uid}:${gid || uid}`;
}

export function describeContainerHardening(): JsonObject {
  return {
    nonRootUser: workspaceUserSpec(),
    nonRootUserSource: process.getuid?.() ? "host user" : "default",
    noNewPrivileges: true,
    capDropAll: true,
    readOnlyRootfs: "except in full-access and bypass",
    tmpfs: ["/tmp", "/home/vynodea"],
    seccomp: "docker-default"
  };
}
