import { createControlPlaneApi } from "./shared/api.js";
import { ControlPlaneAuthService } from "./shared/auth.js";
import { ControlPlaneService, isReservedRuntimeSlug, redactedRuntime, runtimeDomain } from "./shared/controlPlane.js";
import { ControlPlaneMcpOAuthService } from "./shared/mcpOAuth.js";
import type { ControlPlaneRuntimeConfig, RuntimeRegistration } from "./shared/types.js";
import { D1RuntimeRepository } from "./worker/d1Repository.js";

interface Env {
  DB: D1Database;
  ARTIFACTS?: R2Bucket;
  ASSETS?: Fetcher;
  ROOT_DOMAIN: string;
  RUNTIME_LOCAL_SERVICE: string;
  CONTROL_PLANE_AUTH_MODE?: "github" | "password" | "mock" | "disabled";
  GITHUB_OAUTH_CLIENT_ID?: string;
  GITHUB_OAUTH_CLIENT_SECRET?: string;
  SESSION_COOKIE_NAME?: string;
  SESSION_TTL_SECONDS?: string;
  CENTRAL_OAUTH_ISSUER?: string;
  CENTRAL_OAUTH_PRIVATE_JWK?: string;
  CENTRAL_OAUTH_ACCESS_TOKEN_TTL_SECONDS?: string;
  CENTRAL_OAUTH_REFRESH_TOKEN_TTL_SECONDS?: string;
}

export default {
  async fetch(request, env, ctx): Promise<Response> {
    const url = new URL(request.url);
    const config = controlPlaneConfig(env, `https://${rootDomain(env)}`);
    const repository = new D1RuntimeRepository(env.DB);

    if (isRuntimeHost(url.hostname, config.rootDomain)) {
      return proxyRuntimeRequest(request, repository);
    }

    if (isControlPlaneApiPath(url.pathname)) {
      const service = new ControlPlaneService(config, repository);
      const auth = new ControlPlaneAuthService(config, repository);
      const mcpOAuth = new ControlPlaneMcpOAuthService(config, auth, repository);
      const api = createControlPlaneApi({
        auth,
        mcpOAuth,
        service,
        afterRuntimeReserved(runtime) {
          ctx.waitUntil(writeArtifact(env, `runtimes/${runtime.id}/reserved.json`, redactedRuntime(runtime)));
        },
        afterConnectorTargetUpdated(runtime) {
          ctx.waitUntil(writeArtifact(env, `runtimes/${runtime.id}/connected-${Date.now()}.json`, redactedRuntime(runtime)));
        }
      });
      return api.fetch(request);
    }
    return env.ASSETS?.fetch(request) ?? new Response("Vynodea control plane assets are not configured.", { status: 404 });
  }
} satisfies ExportedHandler<Env>;

function controlPlaneConfig(env: Env, publicBaseUrl: string): ControlPlaneRuntimeConfig {
  return {
    publicBaseUrl,
    rootDomain: rootDomain(env),
    runtimeLocalService: runtimeLocalService(env),
    defaultUserId: "cloud-user",
    maxRuntimesPerUser: 3,
    mcpOAuth: {
      issuer: (env.CENTRAL_OAUTH_ISSUER ?? publicBaseUrl).replace(/\/$/, ""),
      privateJwk: env.CENTRAL_OAUTH_PRIVATE_JWK,
      accessTokenTtlSeconds: Number(env.CENTRAL_OAUTH_ACCESS_TOKEN_TTL_SECONDS ?? 60 * 60),
      refreshTokenTtlSeconds: Number(env.CENTRAL_OAUTH_REFRESH_TOKEN_TTL_SECONDS ?? 60 * 60 * 24 * 30)
    },
    auth: {
      mode: env.CONTROL_PLANE_AUTH_MODE ?? "password",
      githubClientId: env.GITHUB_OAUTH_CLIENT_ID,
      githubClientSecret: env.GITHUB_OAUTH_CLIENT_SECRET,
      sessionCookieName: env.SESSION_COOKIE_NAME ?? "vynodea_session",
      sessionTtlSeconds: Number(env.SESSION_TTL_SECONDS ?? 60 * 60 * 24 * 30)
    },
    cloudflare: {
      mode: "mock",
      apiBaseUrl: "https://api.cloudflare.com/client/v4"
    }
  };
}

async function proxyRuntimeRequest(request: Request, repository: D1RuntimeRepository): Promise<Response> {
  const requestUrl = new URL(request.url);
  if (!isAllowedRuntimePath(requestUrl.pathname)) {
    return Response.json({ error: "runtime_path_not_allowed" }, { status: 403 });
  }
  if (!isAllowedRuntimeMethod(request.method)) {
    return Response.json({ error: "runtime_method_not_allowed" }, { status: 405 });
  }
  const contentLength = Number(request.headers.get("content-length") ?? "0");
  if (contentLength > 2_000_000) {
    return Response.json({ error: "runtime_request_too_large" }, { status: 413 });
  }
  if (request.headers.get("upgrade")) {
    return Response.json({ error: "runtime_upgrade_not_allowed" }, { status: 400 });
  }
  const runtime = await repository.findRuntimeByPublicHostname(requestUrl.hostname);
  if (!runtime) return Response.json({ error: "runtime_not_found" }, { status: 404 });
  if (runtime.status !== "connected" || !runtime.targetUrl) {
    return Response.json({ error: "runtime_not_connected", publicUrl: runtime.publicUrl }, { status: 503 });
  }

  const upstream = new URL(runtime.targetUrl);
  const target = new URL(request.url);
  target.protocol = upstream.protocol;
  target.hostname = upstream.hostname;
  target.port = upstream.port;

  const headers = new Headers(request.headers);
  headers.delete("host");
  headers.set("x-vynodea-runtime-slug", runtime.slug);
  headers.set("x-vynodea-public-url", runtime.publicUrl);

  return fetch(
    new Request(target, {
      method: request.method,
      headers,
      body: ["GET", "HEAD"].includes(request.method) ? undefined : request.body,
      redirect: "manual"
    })
  );
}

function isAllowedRuntimePath(pathname: string): boolean {
  return pathname === "/mcp" || pathname === "/health" || pathname.startsWith("/.well-known/") || pathname.startsWith("/oauth/");
}

function isAllowedRuntimeMethod(method: string): boolean {
  return ["GET", "HEAD", "POST", "OPTIONS", "DELETE"].includes(method.toUpperCase());
}

async function writeArtifact(env: Env, key: string, body: RuntimeRegistration | (RuntimeRegistration & { connectorTokenHash: string })): Promise<void> {
  if (!env.ARTIFACTS) return;
  await env.ARTIFACTS.put(key, JSON.stringify(body, null, 2), {
    httpMetadata: {
      contentType: "application/json"
    }
  });
}

function isControlPlaneApiPath(pathname: string): boolean {
  return (
    pathname === "/health" ||
    pathname.startsWith("/api/") ||
    pathname.startsWith("/oauth/") ||
    pathname === "/.well-known/oauth-authorization-server" ||
    pathname === "/.well-known/openid-configuration"
  );
}

function isRuntimeHost(hostname: string, rootDomainValue: string): boolean {
  const suffix = `.${runtimeDomain(rootDomainValue)}`;
  const normalized = hostname.toLowerCase();
  if (!normalized.endsWith(suffix)) return false;
  const slug = normalized.slice(0, -suffix.length);
  return Boolean(slug) && !slug.includes(".") && !isReservedRuntimeSlug(slug);
}

function rootDomain(env: Env): string {
  return (env.ROOT_DOMAIN || "vynodea.dev").replace(/^\*\./, "").replace(/\.$/, "");
}

function runtimeLocalService(env: Env): string {
  return env.RUNTIME_LOCAL_SERVICE || "http://127.0.0.1:3939";
}
