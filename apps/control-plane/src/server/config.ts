// SPDX-License-Identifier: Apache-2.0
import os from "node:os";
import path from "node:path";
import type { ControlPlaneAuthMode } from "../shared/types.js";
import type { ControlPlaneConfig } from "./types.js";

export function loadControlPlaneConfig(): ControlPlaneConfig {
  const dataDir = process.env.VYNODEA_CONTROL_PLANE_HOME ?? path.join(os.homedir(), ".vynodea-control-plane");
  const host = process.env.VYNODEA_CONTROL_PLANE_HOST ?? "127.0.0.1";
  const port = Number(process.env.VYNODEA_CONTROL_PLANE_PORT ?? "3977");
  const rootDomain = (process.env.VYNODEA_CONTROL_PLANE_DOMAIN ?? "vynodea.dev").replace(/^\*\./, "").replace(/\.$/, "");
  const runtimeSubdomain = process.env.VYNODEA_CONTROL_PLANE_RUNTIME_SUBDOMAIN ?? "rt";
  const apiToken = process.env.CLOUDFLARE_API_TOKEN ?? process.env.VYNODEA_CLOUDFLARE_API_TOKEN;
  const accountId = process.env.CLOUDFLARE_ACCOUNT_ID ?? process.env.VYNODEA_CLOUDFLARE_ACCOUNT_ID;
  const zoneId = process.env.CLOUDFLARE_ZONE_ID ?? process.env.VYNODEA_CLOUDFLARE_ZONE_ID;
  const liveCloudflare = Boolean(apiToken && accountId && zoneId);
  const authMode = parseAuthMode(process.env.VYNODEA_CONTROL_PLANE_AUTH_MODE ?? process.env.CONTROL_PLANE_AUTH_MODE ?? "disabled");
  return {
    host,
    port,
    publicBaseUrl: (process.env.VYNODEA_CONTROL_PLANE_PUBLIC_URL ?? `http://${host}:${port}`).replace(/\/$/, ""),
    dataDir,
    statePath: path.join(dataDir, "state.json"),
    rootDomain,
    runtimeSubdomain,
    runtimeLocalService: process.env.VYNODEA_CONTROL_PLANE_RUNTIME_SERVICE ?? "http://127.0.0.1:3939",
    maxRuntimesPerUser: Number(process.env.VYNODEA_MAX_RUNTIMES_PER_USER ?? 5),
    maxRemoteRuntimes: parsePositiveInteger(process.env.VYNODEA_MAX_REMOTE_RUNTIMES, 1000),
    adminEmails: (process.env.VYNODEA_ADMIN_EMAILS ?? "")
      .split(",")
      .map((value) => value.trim().toLowerCase())
      .filter(Boolean),
    mcpOAuth: {
      issuer: (process.env.VYNODEA_CENTRAL_OAUTH_ISSUER ?? process.env.CENTRAL_OAUTH_ISSUER ?? (process.env.VYNODEA_CONTROL_PLANE_PUBLIC_URL ?? `http://${host}:${port}`)).replace(/\/$/, ""),
      privateJwk: process.env.VYNODEA_CENTRAL_OAUTH_PRIVATE_JWK ?? process.env.CENTRAL_OAUTH_PRIVATE_JWK,
      accessTokenTtlSeconds: Number(process.env.VYNODEA_CENTRAL_OAUTH_ACCESS_TOKEN_TTL_SECONDS ?? process.env.CENTRAL_OAUTH_ACCESS_TOKEN_TTL_SECONDS ?? 60 * 60),
      refreshTokenTtlSeconds: Number(process.env.VYNODEA_CENTRAL_OAUTH_REFRESH_TOKEN_TTL_SECONDS ?? process.env.CENTRAL_OAUTH_REFRESH_TOKEN_TTL_SECONDS ?? 60 * 60 * 24 * 30)
    },
    auth: {
      mode: authMode,
      githubClientId: process.env.GITHUB_OAUTH_CLIENT_ID,
      githubClientSecret: process.env.GITHUB_OAUTH_CLIENT_SECRET,
      sessionCookieName: process.env.VYNODEA_CONTROL_PLANE_SESSION_COOKIE ?? "vynodea_session",
      sessionCookieDomain: process.env.VYNODEA_CONTROL_PLANE_SESSION_COOKIE_DOMAIN,
      sessionTtlSeconds: Number(process.env.VYNODEA_CONTROL_PLANE_SESSION_TTL_SECONDS ?? 60 * 60 * 24 * 30)
    },
    cloudflare: {
      mode: liveCloudflare ? "live" : "mock",
      apiBaseUrl: (process.env.CLOUDFLARE_API_BASE_URL ?? "https://api.cloudflare.com/client/v4").replace(/\/$/, ""),
      apiToken,
      accountId,
      zoneId
    },
    githubApp: {
      apiBaseUrl: (process.env.VYNODEA_GITHUB_API_BASE_URL ?? "https://api.github.com").replace(/\/$/, ""),
      webBaseUrl: (process.env.VYNODEA_GITHUB_WEB_BASE_URL ?? "https://github.com").replace(/\/$/, ""),
      customAppMode: parseCustomAppMode(process.env.VYNODEA_GITHUB_CUSTOM_APP_MODE ?? process.env.VYNODEA_GITHUB_APP_MODE ?? "local-only"),
      centralAppId: process.env.VYNODEA_GITHUB_APP_ID,
      centralAppSlug: process.env.VYNODEA_GITHUB_APP_SLUG,
      centralAppClientId: process.env.VYNODEA_GITHUB_APP_CLIENT_ID,
      centralAppClientSecret: process.env.VYNODEA_GITHUB_APP_CLIENT_SECRET,
      centralAppPrivateKey: normalizePrivateKey(process.env.VYNODEA_GITHUB_APP_PRIVATE_KEY)
    }
  };
}

function parsePositiveInteger(input: string | undefined, fallback: number): number {
  if (!input) return fallback;
  const value = Number(input);
  return Number.isFinite(value) && value >= 0 ? Math.floor(value) : fallback;
}

function parseAuthMode(input: string): ControlPlaneAuthMode {
  const normalized = input
    .toLowerCase()
    .split(/[,+\s]+/u)
    .map((item) => item.trim())
    .filter(Boolean);
  const modes = new Set(normalized);
  if (modes.has("both") || (modes.has("password") && modes.has("github"))) return "password+github";
  if (modes.has("password-github") || modes.has("github-password")) return "password+github";
  if (modes.has("github")) return "github";
  if (modes.has("password")) return "password";
  if (modes.has("mock")) return "mock";
  if (modes.has("disabled")) return "disabled";
  return "disabled";
}

function parseCustomAppMode(input: string): "disabled" | "local-only" {
  return input.trim().toLowerCase() === "disabled" ? "disabled" : "local-only";
}

function normalizePrivateKey(input: string | undefined): string | undefined {
  if (!input) return undefined;
  let value = input.trim();
  if (!value) return undefined;
  if ((value.startsWith("\"") && value.endsWith("\"")) || (value.startsWith("'") && value.endsWith("'"))) {
    value = value.slice(1, -1).trim();
  }
  return value
    .replace(/\\r\\n/g, "\n")
    .replace(/\\n/g, "\n")
    .replace(/\r\n/g, "\n")
    .replace(/\r/g, "\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}
