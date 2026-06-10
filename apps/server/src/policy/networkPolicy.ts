// SPDX-License-Identifier: Apache-2.0
import type { Workspace } from "@vynodea/shared";
import { PolicyDeniedError } from "@vynodea/shared";

export type NetworkPolicy = Workspace["networkPolicy"];

const networkCommandPattern =
  /\b(curl|wget|ssh|scp|sftp|rsync|nc|netcat|telnet|dig|nslookup|host|ping|npm|pnpm|yarn|pip|poetry|uv|cargo|go|mvn|maven|gradle)\b/i;

const packageManagerPattern = /\b(npm|pnpm|yarn|pip|poetry|uv|cargo|go|mvn|maven|gradle)\b/i;

const directNetworkPattern = /\b(curl|wget|ssh|scp|sftp|rsync|nc|netcat|telnet|dig|nslookup|host|ping)\b/i;

export function assertExecAllowedByNetworkPolicy(policy: NetworkPolicy, command: string): void {
  if (policy === "offline" && networkCommandPattern.test(command)) {
    throw new PolicyDeniedError("Network policy is offline; outbound network commands and package manager commands are blocked.");
  }
  if (policy === "deps" && directNetworkPattern.test(command)) {
    throw new PolicyDeniedError("Network policy is deps; direct network commands are blocked.");
  }
}

export function assertDependencyAllowedByNetworkPolicy(policy: NetworkPolicy): void {
  if (policy === "offline") {
    throw new PolicyDeniedError("Network policy is offline; dependency installation is blocked.");
  }
}

export function assertPreviewAllowedByNetworkPolicy(policy: NetworkPolicy): void {
  if (policy === "offline" || policy === "deps") {
    throw new PolicyDeniedError(`Network policy is ${policy}; local previews require dev or open policy.`);
  }
}

export function assertServiceAllowedByNetworkPolicy(policy: NetworkPolicy, service: string): void {
  if (service === "dev") return;
  if (policy === "offline" || policy === "deps") {
    throw new PolicyDeniedError(`Network policy is ${policy}; sidecar services require dev or open policy.`);
  }
}

export function isDependencyCommand(command: string): boolean {
  return packageManagerPattern.test(command);
}
