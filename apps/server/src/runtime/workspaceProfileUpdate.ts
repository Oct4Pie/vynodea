import type { Workspace } from "@vynodea/shared";

export interface WorkspaceProfileUpdateInput {
  workspaceId?: string;
  approvalId?: string;
  runtimeImage?: string;
  runtimeEnv?: Record<string, string>;
  networkPolicy?: Workspace["networkPolicy"];
  setupPackagePresets?: string[];
  setupPackages?: string[];
  setupSecretNames?: string[];
}

type WorkspaceProfileUpdateSource = {
  workspaceId?: unknown;
  approvalId?: unknown;
  runtimeImage?: unknown;
  runtimeEnv?: unknown;
  networkPolicy?: unknown;
  setupPackagePresets?: unknown;
  setupPackages?: unknown;
  setupSecretNames?: unknown;
};

const WORKSPACE_NETWORK_POLICIES = new Set<Workspace["networkPolicy"]>(["offline", "deps", "dev", "open"]);

export function buildWorkspaceProfileUpdateInput(input: WorkspaceProfileUpdateSource): WorkspaceProfileUpdateInput {
  return {
    workspaceId: stringValue(input.workspaceId),
    approvalId: stringValue(input.approvalId),
    runtimeImage: stringValue(input.runtimeImage),
    runtimeEnv: stringRecordValue(input.runtimeEnv),
    networkPolicy: workspaceNetworkPolicyValue(input.networkPolicy),
    setupPackagePresets: stringArrayValue(input.setupPackagePresets),
    setupPackages: stringArrayValue(input.setupPackages),
    setupSecretNames: stringArrayValue(input.setupSecretNames)
  };
}

export function hasWorkspaceProfileUpdateFields(input: WorkspaceProfileUpdateInput): boolean {
  return (
    input.runtimeImage !== undefined ||
    input.runtimeEnv !== undefined ||
    input.networkPolicy !== undefined ||
    input.setupPackagePresets !== undefined ||
    input.setupPackages !== undefined ||
    input.setupSecretNames !== undefined
  );
}

function stringValue(input: unknown): string | undefined {
  return typeof input === "string" ? input : undefined;
}

function stringRecordValue(input: unknown): Record<string, string> | undefined {
  if (!isRecord(input)) return undefined;
  const record = Object.fromEntries(Object.entries(input).filter((entry): entry is [string, string] => typeof entry[1] === "string"));
  return record;
}

function workspaceNetworkPolicyValue(input: unknown): Workspace["networkPolicy"] | undefined {
  if (input === undefined) return undefined;
  if (typeof input === "string" && WORKSPACE_NETWORK_POLICIES.has(input as Workspace["networkPolicy"])) {
    return input as Workspace["networkPolicy"];
  }
  throw new Error("networkPolicy must be one of offline, deps, dev, or open.");
}

function stringArrayValue(input: unknown): string[] | undefined {
  return Array.isArray(input) ? input.filter((item): item is string => typeof item === "string") : undefined;
}

function isRecord(input: unknown): input is Record<string, unknown> {
  return typeof input === "object" && input !== null && !Array.isArray(input);
}
