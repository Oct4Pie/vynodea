// SPDX-License-Identifier: Apache-2.0
import type { JsonObject } from "@vynodea/shared";

export interface DockerHardeningOptions {
  strictContainers: boolean;
}

export function buildDevContainerHardeningArgs(options: DockerHardeningOptions, user = "1000:1000"): string[] {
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
  if (options.strictContainers) {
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

export function describeContainerHardening(options: DockerHardeningOptions): JsonObject {
  return {
    strictContainers: options.strictContainers,
    nonRootUser: "1000:1000",
    noNewPrivileges: true,
    capDropAll: true,
    readOnlyRootfs: options.strictContainers,
    tmpfs: options.strictContainers ? ["/tmp", "/home/vynodea"] : [],
    seccomp: "docker-default"
  };
}
