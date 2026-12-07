// SPDX-License-Identifier: Apache-2.0
import { z } from "zod";

export const workspaceNameSchema = z
  .string()
  .min(1)
  .max(80)
  .regex(/^[a-zA-Z0-9][a-zA-Z0-9._ -]*$/, "Use letters, numbers, spaces, dots, underscores, or dashes.");

export const relativePathSchema = z.string().min(1).max(4096);

export const toolTextOutputSchema = z.object({
  text: z.string()
});

export const execRunSchema = z.object({
  cmd: z.string().min(1),
  cwd: z.string().min(1).max(4096).default("."),
  timeoutMs: z.number().int().min(1000).max(300000).default(120000),
  maxOutputBytes: z.number().int().min(1024).optional(),
  service: z.string().min(1).max(80).optional(),
  approvalId: z.string().optional()
});

export const fsReadSchema = z.object({
  path: relativePathSchema,
  maxBytes: z.number().int().min(1).optional(),
  startLine: z.number().int().min(1).optional(),
  endLine: z.number().int().min(1).optional(),
  maxOutputChars: z.number().int().min(1).optional()
});

export const fsWriteSchema = z.object({
  path: relativePathSchema,
  content: z.string()
});

export const fsPatchSchema = z.object({
  path: relativePathSchema,
  oldText: z.string().min(1),
  newText: z.string()
});

export const workspaceNetworkPolicySchema = z.enum(["offline", "deps", "dev", "open"]);
export const runtimeProviderNameSchema = z.enum(["docker", "podman", "containerd", "device"]);
export const deviceAccessModeSchema = z.enum(["sandboxed", "limited", "full"]);

export const workspaceProfileUpdateInputSchema = z.object({
  workspaceId: z.string().optional(),
  approvalId: z.string().optional(),
  runtimeProvider: runtimeProviderNameSchema.optional(),
  deviceAccessMode: deviceAccessModeSchema.optional(),
  runtimeImage: z.string().optional(),
  runtimeEnv: z.record(z.string(), z.string()).optional(),
  networkPolicy: workspaceNetworkPolicySchema.optional(),
  setupPackagePresets: z.array(z.string()).optional(),
  setupPackages: z.array(z.string()).optional(),
  setupSecretNames: z.array(z.string()).optional()
});
