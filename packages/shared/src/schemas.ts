// SPDX-License-Identifier: Apache-2.0
import { z } from "zod";

export const workspaceNameSchema = z
  .string()
  .min(1)
  .max(80)
  .regex(/^[a-zA-Z0-9][a-zA-Z0-9._ -]*$/, "Use letters, numbers, spaces, dots, underscores, or dashes.");

export const relativePathSchema = z.string().min(1).max(4096);

export const auditResultSchema = z.enum(["success", "failed", "timed_out", "error", "denied"]);
export type AuditResult = z.infer<typeof auditResultSchema>;

export const workspaceNetworkPolicySchema = z.enum(["offline", "deps", "dev", "open"]);
export const runtimeProviderNameSchema = z.enum(["docker", "podman", "containerd", "device"]);
export const permissionModeSchema = z.enum(["read-only", "workspace-write", "full-access"]);
export const approvalModeSchema = z.enum(["ask-risky", "ask-writes", "rules-only"]);

export const workspaceProfileUpdateInputSchema = z.object({
  workspaceId: z.string().optional(),
  approvalId: z.string().optional(),
  runtimeProvider: runtimeProviderNameSchema.optional(),
  permissionMode: permissionModeSchema.optional(),
  approvalMode: approvalModeSchema.optional(),
  runtimeImage: z.string().optional(),
  runtimeEnv: z.record(z.string(), z.string()).optional(),
  networkPolicy: workspaceNetworkPolicySchema.optional(),
  setupPackagePresets: z.array(z.string()).optional(),
  setupPackages: z.array(z.string()).optional(),
  setupSecretNames: z.array(z.string()).optional()
});
