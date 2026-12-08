// SPDX-License-Identifier: Apache-2.0
import { approvalModeSchema, permissionModeSchema, runtimeProviderNameSchema, workspaceNetworkPolicySchema, workspaceProfileUpdateInputSchema } from "@vynodea/shared";
import type { Workspace } from "@vynodea/shared";
import type { z } from "zod";

export type WorkspaceProfileUpdateInput = z.infer<typeof workspaceProfileUpdateInputSchema> & {
  networkPolicy?: Workspace["networkPolicy"];
};

export function buildWorkspaceProfileUpdateInput(input: unknown): WorkspaceProfileUpdateInput {
  if (typeof input !== "object" || input === null) {
    return {};
  }

  const cleaned: Partial<z.input<typeof workspaceProfileUpdateInputSchema>> = {};

  const workspaceId = field(input, "workspaceId");
  if (typeof workspaceId === "string") cleaned.workspaceId = workspaceId;
  const approvalId = field(input, "approvalId");
  if (typeof approvalId === "string") cleaned.approvalId = approvalId;
  const runtimeProvider = field(input, "runtimeProvider");
  if (typeof runtimeProvider === "string") {
    cleaned.runtimeProvider = runtimeProviderNameSchema.parse(runtimeProvider);
  }
  const permissionMode = field(input, "permissionMode");
  if (typeof permissionMode === "string") {
    cleaned.permissionMode = permissionModeSchema.parse(permissionMode);
  }
  const approvalMode = field(input, "approvalMode");
  if (typeof approvalMode === "string") {
    cleaned.approvalMode = approvalModeSchema.parse(approvalMode);
  }
  const runtimeImage = field(input, "runtimeImage");
  if (typeof runtimeImage === "string") cleaned.runtimeImage = runtimeImage;

  const runtimeEnv = field(input, "runtimeEnv");
  if (isObject(runtimeEnv)) {
    cleaned.runtimeEnv = Object.fromEntries(Object.entries(runtimeEnv).filter((entry): entry is [string, string] => typeof entry[1] === "string"));
  }

  const networkPolicy = field(input, "networkPolicy");
  if (typeof networkPolicy === "string") {
    cleaned.networkPolicy = workspaceNetworkPolicySchema.parse(networkPolicy);
  }

  const setupPackagePresets = field(input, "setupPackagePresets");
  if (Array.isArray(setupPackagePresets)) {
    cleaned.setupPackagePresets = setupPackagePresets.filter((item): item is string => typeof item === "string");
  }
  const setupPackages = field(input, "setupPackages");
  if (Array.isArray(setupPackages)) {
    cleaned.setupPackages = setupPackages.filter((item): item is string => typeof item === "string");
  }
  const setupSecretNames = field(input, "setupSecretNames");
  if (Array.isArray(setupSecretNames)) {
    cleaned.setupSecretNames = setupSecretNames.filter((item): item is string => typeof item === "string");
  }

  return workspaceProfileUpdateInputSchema.parse(cleaned);
}

export function hasWorkspaceProfileUpdateFields(input: WorkspaceProfileUpdateInput): boolean {
  return (
    input.runtimeImage !== undefined ||
    input.runtimeProvider !== undefined ||
    input.permissionMode !== undefined ||
    input.approvalMode !== undefined ||
    input.runtimeEnv !== undefined ||
    input.networkPolicy !== undefined ||
    input.setupPackagePresets !== undefined ||
    input.setupPackages !== undefined ||
    input.setupSecretNames !== undefined
  );
}

function field(input: object, key: string): unknown {
  return key in input ? Reflect.get(input, key) : undefined;
}

function isObject(value: unknown): value is object {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
