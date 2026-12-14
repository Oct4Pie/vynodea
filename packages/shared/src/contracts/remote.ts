// SPDX-License-Identifier: Apache-2.0
import { z } from "zod/v4";
import { defineRoute } from "./http.js";

export const runtimePaths = {
  mcp: "/mcp",
  health: "/health",
  protectedResourceMetadata: "/.well-known/oauth-protected-resource"
} as const;

// One URL for every user, for client directories. Tokens for it still name the user's runtime.
export function sharedMcpOrigin(rootDomain: string): string {
  return `https://mcp.${rootDomain}`;
}

// Keep bare IPv6 addresses for listen(), but bracket them in URLs.
export function localHttpOrigin(host: string, port: number): string {
  const hostname = host.includes(":") && !host.startsWith("[") ? `[${host}]` : host;
  return `http://${hostname}:${port}`;
}

// RFC 8414 / RFC 9728 discovery paths and the OAuth endpoints both runtimes and the control plane serve.
export const oauthPaths = {
  protectedResourceMetadata: "/.well-known/oauth-protected-resource",
  authorizationServerMetadata: "/.well-known/oauth-authorization-server",
  openidConfiguration: "/.well-known/openid-configuration",
  jwks: "/oauth/jwks",
  authorize: "/oauth/authorize",
  token: "/oauth/token",
  register: "/oauth/register",
  revoke: "/oauth/revoke",
  loopbackCallback: "/oauth/callback"
} as const;

// Browser navigation targets on the control plane (redirect flows, not JSON routes).
export const controlPlaneBrowserPaths = {
  githubLoginStart: "/api/auth/github/start",
  githubLoginCallback: "/api/auth/github/callback",
  githubInstallStart: "/api/github/install/start",
  githubInstallCallback: "/api/github/install/callback",
  githubLinkStart: "/api/github/link/start",
  githubLinkCallback: "/api/github/link/callback"
} as const;

export function controlPlaneBrowserUrl(controlUrl: string, path: keyof typeof controlPlaneBrowserPaths, returnTo = "/"): string {
  const url = new URL(controlPlaneBrowserPaths[path], controlUrl);
  url.searchParams.set("returnTo", returnTo);
  return url.href;
}

export const CONNECTOR_HEARTBEAT_INTERVAL_MS = 300_000;
export const CONNECTOR_STALE_AFTER_MS = CONNECTOR_HEARTBEAT_INTERVAL_MS * 3;

export const runtimeStatusSchema = z.enum(["reserved", "connected", "error", "revoked"]);

export const connectorRuntimeSchema = z.object({
  runtimeId: z.string().min(1),
  slug: z.string().min(1),
  publicUrl: z.string().url(),
  mcpUrl: z.string().url(),
  status: runtimeStatusSchema,
  targetUpdatedAt: z.string().optional(),
  lastError: z.string().optional()
});

export const connectorTargetBodySchema = z.object({
  targetUrl: z.string().url()
});

export const connectorTargetResponseSchema = z.object({
  ok: z.literal(true),
  targetUrl: z.string().url(),
  heartbeatIntervalMs: z.number().int().min(60_000).max(CONNECTOR_HEARTBEAT_INTERVAL_MS).optional(),
  runtime: connectorRuntimeSchema
});

export const githubRemoteActionSchema = z.object({
  kind: z.enum(["install", "link_existing"]),
  label: z.string(),
  href: z.string().url()
});

export const connectorGithubStatusSchema = z.object({
  provider: z.literal("vynodea_remote"),
  configured: z.boolean(),
  state: z.enum(["not_configured", "not_linked", "linked"]),
  installationCount: z.number().int().nonnegative(),
  repositoryCount: z.number().int().nonnegative(),
  canSyncRepositories: z.boolean(),
  canCreatePullRequests: z.boolean(),
  message: z.string(),
  installUrl: z.string().url().optional(),
  linkExistingUrl: z.string().url().optional(),
  appUrl: z.string().url().optional(),
  primaryAction: githubRemoteActionSchema.optional(),
  secondaryActions: z.array(githubRemoteActionSchema)
});

export const connectorGithubRepositorySchema = z.object({
  installationId: z.string().min(1),
  owner: z.string(),
  repo: z.string(),
  fullName: z.string().min(1),
  cloneUrl: z.string().url(),
  htmlUrl: z.string().url(),
  defaultBranch: z.string().min(1),
  private: z.boolean()
});

export const connectorGithubRepositoriesSchema = z.object({
  repositories: z.array(connectorGithubRepositorySchema)
});

export const githubTokenPurposeSchema = z.enum(["clone", "pull_request"]);

export const connectorGithubTokenBodySchema = z.object({
  fullName: z.string().min(1),
  purpose: githubTokenPurposeSchema
});

export const connectorGithubTokenSchema = z.object({
  token: z.string().min(1),
  expiresAt: z.string().optional()
});

export const remoteCapacityQuerySchema = z.object({
  slug: z.string().min(1).optional()
});

export const remoteCapacitySchema = z.object({
  available: z.boolean(),
  active: z.number().int().nonnegative(),
  max: z.number().int().nonnegative(),
  reason: z.enum(["available", "reserved", "global_limit"]),
  message: z.string(),
  fallbackCommand: z.string()
});

export const connectorRoutes = {
  runtime: defineRoute({ method: "GET", path: "/api/connectors/:slug", response: connectorRuntimeSchema }),
  target: defineRoute({ method: "POST", path: "/api/connectors/:slug/target", body: connectorTargetBodySchema, response: connectorTargetResponseSchema }),
  githubStatus: defineRoute({ method: "GET", path: "/api/connectors/:slug/github/status", response: connectorGithubStatusSchema }),
  githubRepositories: defineRoute({ method: "GET", path: "/api/connectors/:slug/github/repositories", response: connectorGithubRepositoriesSchema }),
  githubToken: defineRoute({
    method: "POST",
    path: "/api/connectors/:slug/github/installations/:installationId/access-token",
    body: connectorGithubTokenBodySchema,
    response: connectorGithubTokenSchema
  })
} as const;

export const remoteRoutes = {
  capacity: defineRoute({ method: "GET", path: "/api/remote/capacity", query: remoteCapacityQuerySchema, response: remoteCapacitySchema })
} as const;

// Sent by the hosted dashboard (browser) to the CLI's loopback setup server during `remote login`.
export const localSetupBodySchema = z.object({
  nonce: z.string().min(1),
  profileName: z.string().min(1),
  controlUrl: z.string().url(),
  registerUrl: z.string().url(),
  runtimeId: z.string().min(1),
  slug: z.string().min(1),
  publicUrl: z.string().url(),
  mcpUrl: z.string().url(),
  connectorToken: z.string().min(1)
});

// A one-time code for linking a computer. The setup page sends it to the CLI by redirecting
// to its loopback server, or shows it for pasting into any CLI.
// A code made for the browser redirect carries the SHA-256 (base64url) of a verifier that only the
// waiting CLI knows, as in PKCE. A code to paste has none and works in any CLI.
export const setupCodeCreateSchema = z.object({ challenge: z.string().regex(/^[A-Za-z0-9_-]{43}$/).optional() });
export const setupCodeBodySchema = z.object({ code: z.string().min(1).max(200), verifier: z.string().min(1).max(200).optional() });
export const setupCodeSchema = z.object({ code: z.string(), expiresAt: z.string() });
export const setupExchangeSchema = z.object({
  runtimeId: z.string().min(1),
  slug: z.string().min(1),
  publicUrl: z.string().url(),
  mcpUrl: z.string().url(),
  connectorToken: z.string().min(1)
});

export const setupCodeRoutes = {
  create: defineRoute({ method: "POST", path: "/api/runtimes/:id/setup-code", body: setupCodeCreateSchema, response: setupCodeSchema }),
  exchange: defineRoute({ method: "POST", path: "/api/local-setup/exchange", body: setupCodeBodySchema, response: setupExchangeSchema })
} as const;

// Codes are shown in groups of four; spaces, dashes and case don't matter.
export function normalizeSetupCode(code: string): string {
  return code.replace(/[\s-]/g, "").toUpperCase();
}

export const localSetupRoutes = {
  // The CLI's loopback server. The setup page redirects here with ?code=...&state=<nonce>.
  callback: defineRoute({ method: "GET", path: "/callback", response: z.unknown() }),
  // Older CLIs (0.2.4 and before) wait for the browser to POST the details here.
  configure: defineRoute({ method: "POST", path: "/configure", body: localSetupBodySchema, response: z.object({ ok: z.literal(true) }) })
} as const;

// ~/.vynodea/cloud.json, written by the CLI and read by the local runtime.
export const cloudProfileSchema = z.object({
  name: z.string().min(1),
  controlUrl: z.string().url(),
  publicUrl: z.string().url(),
  mcpUrl: z.string().url(),
  registerUrl: z.string().url(),
  connectorToken: z.string().min(1),
  slug: z.string().min(1).optional(),
  runtimeId: z.string().min(1).optional(),
  createdAt: z.string(),
  updatedAt: z.string()
});

export const cloudProfileStoreSchema = z.object({
  current: z.string().optional(),
  profiles: z.record(z.string(), cloudProfileSchema).default({})
});

export function runtimeSlugFromPublicUrl(publicUrl: string): string | undefined {
  let hostname: string;
  try {
    hostname = new URL(publicUrl).hostname.toLowerCase();
  } catch {
    return undefined;
  }
  const [label] = hostname.split(".");
  const slug = label?.endsWith("-rt") ? label.slice(0, -"-rt".length) : label?.startsWith("rt-") ? label.slice("rt-".length) : label;
  return slug && /^[a-z0-9-]+$/u.test(slug) ? slug : undefined;
}

export function cloudProfileSlug(profile: { slug?: string; publicUrl: string }): string {
  const slug = profile.slug ?? runtimeSlugFromPublicUrl(profile.publicUrl);
  if (!slug) throw new Error(`Could not determine the runtime slug for ${profile.publicUrl}. Run \`vynodea remote login\` again.`);
  return slug;
}

export const runtimeHealthSchema = z.object({
  ok: z.literal(true),
  challenge: z.string().optional(),
  proof: z.string().optional()
});

export type ConnectorRuntime = z.infer<typeof connectorRuntimeSchema>;
export type ConnectorGithubStatus = z.infer<typeof connectorGithubStatusSchema>;
export type ConnectorGithubRepository = z.infer<typeof connectorGithubRepositorySchema>;
export type GithubTokenPurpose = z.infer<typeof githubTokenPurposeSchema>;
export type RemoteCapacityResponse = z.infer<typeof remoteCapacitySchema>;
export type LocalSetupBody = z.infer<typeof localSetupBodySchema>;
export type SetupExchange = z.infer<typeof setupExchangeSchema>;
export type CloudProfile = z.infer<typeof cloudProfileSchema>;
export type CloudProfileStore = z.infer<typeof cloudProfileStoreSchema>;
