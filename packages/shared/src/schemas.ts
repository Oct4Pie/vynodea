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

// ── Configuration validation schemas ──
//
// Forward-looking: intended to replace ad-hoc Number() / || / .replace()
// parsing in apps/server/src/config.ts and apps/control-plane/src/server/config.ts.
// Currently exported but not yet consumed at startup — integration is the next step.
//
// NOTE: .default() values on httpUrlSchema bypass .transform(). Ensure all
// defaults are pre-stripped (no trailing slash).

export const portSchema = z.number().int().min(1).max(65535);
export const hostSchema = z.string().min(1).max(253);

export const httpUrlSchema = z
  .string()
  .url()
  .refine((url) => url.startsWith("http://") || url.startsWith("https://"), "Must use http:// or https://")
  .transform((url) => url.replace(/\/$/, ""));

export const runtimeConfigSchema = z.object({
  dataDir: z.string().min(1),
  host: hostSchema.default("127.0.0.1"),
  port: portSchema.default(3939),
  publicUrl: httpUrlSchema.optional(),
  oauthEnabled: z.boolean().default(false),
  oauthMode: z.enum(["central", "local"]).default("local"),
  oauthIssuer: httpUrlSchema.optional(),
  oauthJwksUri: httpUrlSchema.optional(),
  logLevel: z.enum(["error", "warn", "info", "debug", "verbose"]).default("info"),
  approvalRiskThreshold: z.enum(["never", "medium", "high", "blocked"]).default("never"),
  workspaceQuotaBytes: z.number().int().min(1).optional(),
  mcpResource: httpUrlSchema.optional()
});

export const controlPlaneConfigSchema = z.object({
  dataDir: z.string().min(1),
  host: hostSchema.default("127.0.0.1"),
  port: portSchema.default(3977),
  rootDomain: z.string().min(1).default("vynodea.dev"),
  runtimeSubdomain: z.string().min(1).default("rt"),
  publicBaseUrl: httpUrlSchema.default("http://127.0.0.1:3977"),
  runtimeLocalService: z.string().default("http://127.0.0.1:3939"),
  maxRuntimesPerUser: z.number().int().min(1).default(3),
  maxRemoteRuntimes: z.number().int().min(0).default(1000),
  authMode: z.enum(["disabled", "password", "github"]).default("disabled"),
  cloudflareApiToken: z.string().optional(),
  cloudflareAccountId: z.string().optional(),
  cloudflareZoneId: z.string().optional(),
  mcpOauth: z.object({
    issuer: httpUrlSchema,
    privateJwk: z.string().optional(),
    accessTokenTtlSeconds: z.number().int().min(60).default(3600)
  })
});

export const githubAppConfigSchema = z.object({
  appId: z.string().optional(),
  appSlug: z.string().optional(),
  privateKey: z.string().optional(),
  apiBaseUrl: httpUrlSchema.default("https://api.github.com"),
  webBaseUrl: httpUrlSchema.default("https://github.com"),
  customAppMode: z.enum(["local-only", "cloud-proxy"]).default("local-only")
});
