import os from "node:os";
import path from "node:path";
import type { ControlPlaneConfig } from "./types.js";

export function loadControlPlaneConfig(): ControlPlaneConfig {
  const dataDir = process.env.DEVRUNTIME_CONTROL_PLANE_HOME ?? path.join(os.homedir(), ".devruntime-control-plane");
  const host = process.env.DEVRUNTIME_CONTROL_PLANE_HOST ?? "127.0.0.1";
  const port = Number(process.env.DEVRUNTIME_CONTROL_PLANE_PORT ?? "3977");
  const rootDomain = (process.env.DEVRUNTIME_CONTROL_PLANE_DOMAIN ?? "devruntime.dev").replace(/^\*\./, "").replace(/\.$/, "");
  const apiToken = process.env.CLOUDFLARE_API_TOKEN ?? process.env.DEVRUNTIME_CLOUDFLARE_API_TOKEN;
  const accountId = process.env.CLOUDFLARE_ACCOUNT_ID ?? process.env.DEVRUNTIME_CLOUDFLARE_ACCOUNT_ID;
  const zoneId = process.env.CLOUDFLARE_ZONE_ID ?? process.env.DEVRUNTIME_CLOUDFLARE_ZONE_ID;
  const liveCloudflare = Boolean(apiToken && accountId && zoneId);
  const authMode = (process.env.DEVRUNTIME_CONTROL_PLANE_AUTH_MODE ?? process.env.CONTROL_PLANE_AUTH_MODE ?? "disabled") as "disabled" | "github" | "mock";
  return {
    host,
    port,
    publicBaseUrl: (process.env.DEVRUNTIME_CONTROL_PLANE_PUBLIC_URL ?? `http://${host}:${port}`).replace(/\/$/, ""),
    dataDir,
    statePath: path.join(dataDir, "state.json"),
    rootDomain,
    runtimeLocalService: process.env.DEVRUNTIME_CONTROL_PLANE_RUNTIME_SERVICE ?? "http://127.0.0.1:3939",
    managedTunnelLimit: Number(process.env.DEVRUNTIME_MANAGED_TUNNEL_LIMIT ?? process.env.MANAGED_TUNNEL_LIMIT ?? 1000),
    mcpOAuth: {
      issuer: (process.env.DEVRUNTIME_CENTRAL_OAUTH_ISSUER ?? process.env.CENTRAL_OAUTH_ISSUER ?? (process.env.DEVRUNTIME_CONTROL_PLANE_PUBLIC_URL ?? `http://${host}:${port}`)).replace(/\/$/, ""),
      privateJwk: process.env.DEVRUNTIME_CENTRAL_OAUTH_PRIVATE_JWK ?? process.env.CENTRAL_OAUTH_PRIVATE_JWK,
      accessTokenTtlSeconds: Number(process.env.DEVRUNTIME_CENTRAL_OAUTH_ACCESS_TOKEN_TTL_SECONDS ?? process.env.CENTRAL_OAUTH_ACCESS_TOKEN_TTL_SECONDS ?? 60 * 60),
      refreshTokenTtlSeconds: Number(process.env.DEVRUNTIME_CENTRAL_OAUTH_REFRESH_TOKEN_TTL_SECONDS ?? process.env.CENTRAL_OAUTH_REFRESH_TOKEN_TTL_SECONDS ?? 60 * 60 * 24 * 30)
    },
    auth: {
      mode: authMode,
      githubClientId: process.env.GITHUB_OAUTH_CLIENT_ID,
      githubClientSecret: process.env.GITHUB_OAUTH_CLIENT_SECRET,
      sessionCookieName: process.env.DEVRUNTIME_CONTROL_PLANE_SESSION_COOKIE ?? "devruntime_session",
      sessionTtlSeconds: Number(process.env.DEVRUNTIME_CONTROL_PLANE_SESSION_TTL_SECONDS ?? 60 * 60 * 24 * 30)
    },
    cloudflare: {
      mode: liveCloudflare ? "live" : "mock",
      apiBaseUrl: (process.env.CLOUDFLARE_API_BASE_URL ?? "https://api.cloudflare.com/client/v4").replace(/\/$/, ""),
      apiToken,
      accountId,
      zoneId
    }
  };
}
