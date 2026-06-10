// SPDX-License-Identifier: Apache-2.0
import { workspaceProfileUpdateInputSchema } from "@vynodea/shared";
import type { Workspace } from "@vynodea/shared";

export type WorkspaceProfileUpdateInput = {
  workspaceId?: string;
  approvalId?: string;
  runtimeImage?: string;
  runtimeEnv?: Record<string, string>;
  networkPolicy?: Workspace["networkPolicy"];
  setupPackagePresets?: string[];
  setupPackages?: string[];
  setupSecretNames?: string[];
};

export function buildWorkspaceProfileUpdateInput(input: unknown): WorkspaceProfileUpdateInput {
  if (typeof input !== "object" || input === null) {
    return {};
  }

  const raw = input as Record<string, unknown>;
  const cleaned: Record<string, unknown> = {};

  if (typeof raw.workspaceId === "string") cleaned.workspaceId = raw.workspaceId;
  if (typeof raw.approvalId === "string") cleaned.approvalId = raw.approvalId;
  if (typeof raw.runtimeImage === "string") cleaned.runtimeImage = raw.runtimeImage;

  if (typeof raw.runtimeEnv === "object" && raw.runtimeEnv !== null && !Array.isArray(raw.runtimeEnv)) {
    cleaned.runtimeEnv = Object.fromEntries(
      Object.entries(raw.runtimeEnv).filter((entry): entry is [string, string] => typeof entry[1] === "string")
    );
  }

  if (typeof raw.networkPolicy === "string") {
    cleaned.networkPolicy = raw.networkPolicy;
  }

  if (Array.isArray(raw.setupPackagePresets)) {
    cleaned.setupPackagePresets = raw.setupPackagePresets.filter((item): item is string => typeof item === "string");
  }
  if (Array.isArray(raw.setupPackages)) {
    cleaned.setupPackages = raw.setupPackages.filter((item): item is string => typeof item === "string");
  }
  if (Array.isArray(raw.setupSecretNames)) {
    cleaned.setupSecretNames = raw.setupSecretNames.filter((item): item is string => typeof item === "string");
  }

  const parsed = workspaceProfileUpdateInputSchema.parse(cleaned);
  return parsed as WorkspaceProfileUpdateInput;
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
