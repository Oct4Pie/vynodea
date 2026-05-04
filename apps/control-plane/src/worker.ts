import { createControlPlaneApi } from "./shared/api.js";
import { ControlPlaneAuthService } from "./shared/auth.js";
import { redactedRuntime } from "./shared/controlPlane.js";
import { ControlPlaneService } from "./shared/controlPlane.js";
import { createTunnelProvider } from "./shared/cloudflareTunnel.js";
import { ControlPlaneMcpOAuthService } from "./shared/mcpOAuth.js";
import type { ControlPlaneRuntimeConfig, RuntimeRegistration } from "./shared/types.js";
import { D1RuntimeRepository } from "./worker/d1Repository.js";

interface Env {
  DB: D1Database;
  ARTIFACTS?: R2Bucket;
  ASSETS?: Fetcher;
  ROOT_DOMAIN: string;
  RUNTIME_LOCAL_SERVICE: string;
  CONTROL_PLANE_MODE?: "live" | "mock";
  CLOUDFLARE_API_BASE_URL?: string;
  CLOUDFLARE_API_TOKEN?: string;
  CLOUDFLARE_ACCOUNT_ID?: string;
  CLOUDFLARE_ZONE_ID?: string;
  CONTROL_PLANE_AUTH_MODE?: "github" | "mock" | "disabled";
  GITHUB_OAUTH_CLIENT_ID?: string;
  GITHUB_OAUTH_CLIENT_SECRET?: string;
  SESSION_COOKIE_NAME?: string;
  SESSION_TTL_SECONDS?: string;
  MANAGED_TUNNEL_LIMIT?: string;
  CENTRAL_OAUTH_ISSUER?: string;
  CENTRAL_OAUTH_PRIVATE_JWK?: string;
  CENTRAL_OAUTH_ACCESS_TOKEN_TTL_SECONDS?: string;
  CENTRAL_OAUTH_REFRESH_TOKEN_TTL_SECONDS?: string;
}

export default {
  async fetch(request, env, ctx): Promise<Response> {
    const url = new URL(request.url);
    if (url.pathname === "/health" || url.pathname.startsWith("/api/") || url.pathname.startsWith("/oauth/") || url.pathname === "/.well-known/oauth-authorization-server" || url.pathname === "/.well-known/openid-configuration") {
      const config = controlPlaneConfig(env, url.origin);
      const repository = new D1RuntimeRepository(env.DB);
      const service = new ControlPlaneService(config, createTunnelProvider(config), repository);
      const auth = new ControlPlaneAuthService(config, repository);
      const mcpOAuth = new ControlPlaneMcpOAuthService(config, auth, repository);
      const api = createControlPlaneApi({
        auth,
        mcpOAuth,
        service,
        afterRuntimeProvisioned(runtime) {
          ctx.waitUntil(writeArtifact(env, `runtimes/${runtime.id}/provisioned.json`, redactedRuntime(runtime)));
        },
        afterTunnelTokenRotated(runtime) {
          ctx.waitUntil(writeArtifact(env, `runtimes/${runtime.id}/rotated-${Date.now()}.json`, redactedRuntime(runtime)));
        }
      });
      return api.fetch(request);
    }
    return env.ASSETS?.fetch(request) ?? new Response("DevRuntime control plane assets are not configured.", { status: 404 });
  }
} satisfies ExportedHandler<Env>;

function controlPlaneConfig(env: Env, publicBaseUrl: string): ControlPlaneRuntimeConfig {
  return {
    publicBaseUrl,
    rootDomain: rootDomain(env),
    runtimeLocalService: runtimeLocalService(env),
    defaultUserId: "cloud-user",
    managedTunnelLimit: Number(env.MANAGED_TUNNEL_LIMIT ?? 1000),
    mcpOAuth: {
      issuer: (env.CENTRAL_OAUTH_ISSUER ?? publicBaseUrl).replace(/\/$/, ""),
      privateJwk: env.CENTRAL_OAUTH_PRIVATE_JWK,
      accessTokenTtlSeconds: Number(env.CENTRAL_OAUTH_ACCESS_TOKEN_TTL_SECONDS ?? 60 * 60),
      refreshTokenTtlSeconds: Number(env.CENTRAL_OAUTH_REFRESH_TOKEN_TTL_SECONDS ?? 60 * 60 * 24 * 30)
    },
    auth: {
      mode: env.CONTROL_PLANE_AUTH_MODE ?? "github",
      githubClientId: env.GITHUB_OAUTH_CLIENT_ID,
      githubClientSecret: env.GITHUB_OAUTH_CLIENT_SECRET,
      sessionCookieName: env.SESSION_COOKIE_NAME ?? "devruntime_session",
      sessionTtlSeconds: Number(env.SESSION_TTL_SECONDS ?? 60 * 60 * 24 * 30)
    },
    cloudflare: {
      mode: cloudflareMode(env),
      apiBaseUrl: env.CLOUDFLARE_API_BASE_URL ?? "https://api.cloudflare.com/client/v4",
      apiToken: env.CLOUDFLARE_API_TOKEN,
      accountId: env.CLOUDFLARE_ACCOUNT_ID,
      zoneId: env.CLOUDFLARE_ZONE_ID
    }
  };
}

async function writeArtifact(env: Env, key: string, body: RuntimeRegistration | (RuntimeRegistration & { tunnelToken: string })): Promise<void> {
  if (!env.ARTIFACTS) return;
  await env.ARTIFACTS.put(key, JSON.stringify(body, null, 2), {
    httpMetadata: {
      contentType: "application/json"
    }
  });
}

function rootDomain(env: Env): string {
  return (env.ROOT_DOMAIN || "devruntime.dev").replace(/^\*\./, "").replace(/\.$/, "");
}

function runtimeLocalService(env: Env): string {
  return env.RUNTIME_LOCAL_SERVICE || "http://127.0.0.1:3939";
}

function cloudflareMode(env: Env): "live" | "mock" {
  if (env.CONTROL_PLANE_MODE === "mock") return "mock";
  return env.CLOUDFLARE_API_TOKEN && env.CLOUDFLARE_ACCOUNT_ID && env.CLOUDFLARE_ZONE_ID ? "live" : "mock";
}
