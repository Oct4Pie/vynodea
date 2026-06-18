// SPDX-License-Identifier: Apache-2.0
import { createControlPlaneApi } from "./shared/api.js";
import { DEFAULT_AI_SCOPES } from "@vynodea/shared";
import { ClientNotificationSchema, ClientRequestSchema, ServerNotificationSchema, ServerResultSchema } from "@modelcontextprotocol/sdk/types.js";
import { ControlPlaneAuthService } from "./shared/auth.js";
import { ControlPlaneService, isReservedRuntimeSlug, redactedRuntime, runtimeDomain, runtimeHostnameSuffix } from "./shared/controlPlane.js";
import { ControlPlaneGitHubAppService } from "./shared/githubApp.js";
import { ControlPlaneMcpOAuthService } from "./shared/mcpOAuth.js";
import type { ControlPlaneAuthMode, ControlPlaneRuntimeConfig, RuntimeRegistration } from "./shared/types.js";
import { D1RuntimeRepository } from "./worker/d1Repository.js";

interface Env {
  DB: D1Database;
  ARTIFACTS?: R2Bucket;
  ASSETS?: Fetcher;
  ROOT_DOMAIN: string;
  RUNTIME_SUBDOMAIN?: string;
  RUNTIME_LOCAL_SERVICE: string;
  VYNODEA_MAX_REMOTE_RUNTIMES?: string;
  CONTROL_PLANE_AUTH_MODE?: string;
  GITHUB_OAUTH_CLIENT_ID?: string;
  GITHUB_OAUTH_CLIENT_SECRET?: string;
  SESSION_COOKIE_NAME?: string;
  SESSION_COOKIE_DOMAIN?: string;
  SESSION_TTL_SECONDS?: string;
  CENTRAL_OAUTH_ISSUER?: string;
  CENTRAL_OAUTH_PRIVATE_JWK?: string;
  CENTRAL_OAUTH_ACCESS_TOKEN_TTL_SECONDS?: string;
  CENTRAL_OAUTH_REFRESH_TOKEN_TTL_SECONDS?: string;
  VYNODEA_GITHUB_APP_ID?: string;
  VYNODEA_GITHUB_APP_SLUG?: string;
  VYNODEA_GITHUB_APP_CLIENT_ID?: string;
  VYNODEA_GITHUB_APP_CLIENT_SECRET?: string;
  VYNODEA_GITHUB_APP_PRIVATE_KEY?: string;
  VYNODEA_GITHUB_API_BASE_URL?: string;
  VYNODEA_GITHUB_WEB_BASE_URL?: string;
  VYNODEA_GITHUB_CUSTOM_APP_MODE?: string;
  SKIP_CONNECTOR_HANDSHAKE?: string;
}

// Per-runtime rate limiter (in-memory, per Worker instance).
// Tracks POST /mcp requests per slug. Resets every 60 seconds.
const runtimeRateCounters = new Map<string, { count: number; resetAt: number }>();
const RATE_LIMIT_MAX = 120; // requests per 60s window
const RATE_LIMIT_WINDOW_MS = 60_000;

function checkRuntimeRateLimit(slug: string): boolean {
  const now = Date.now();
  const entry = runtimeRateCounters.get(slug);
  if (!entry || now > entry.resetAt) {
    runtimeRateCounters.set(slug, { count: 1, resetAt: now + RATE_LIMIT_WINDOW_MS });
    return true;
  }
  if (entry.count >= RATE_LIMIT_MAX) return false;
  entry.count++;
  return true;
}

export default {
  async fetch(request, env, ctx): Promise<Response> {
    const url = new URL(request.url);
    const config = controlPlaneConfig(env, `https://${rootDomain(env)}`);
    const repository = new D1RuntimeRepository(env.DB);

    const runtimeHost = runtimeHostInfo(url.hostname, config);
    if (runtimeHost) {
      return proxyRuntimeRequest(request, repository, runtimeHost, config);
    }

    if (!isControlPlaneHost(url.hostname, config.rootDomain)) {
      if (request.method === "GET" || request.method === "HEAD") return Response.redirect(config.publicBaseUrl, 302);
      return runtimeJson({ error: "host_not_found", dashboard: config.publicBaseUrl }, 404);
    }

    if (isControlPlaneApiPath(url.pathname)) {
      const service = new ControlPlaneService(config, repository);
      const auth = new ControlPlaneAuthService(config, repository);
      const mcpOAuth = new ControlPlaneMcpOAuthService(config, auth, repository);
      const github = new ControlPlaneGitHubAppService(config, repository);
      const api = createControlPlaneApi({
        auth,
        github,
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
    runtimeSubdomain: runtimeSubdomain(env),
    runtimeLocalService: runtimeLocalService(env),
    defaultUserId: "cloud-user",
    maxRuntimesPerUser: 3,
    maxRemoteRuntimes: parsePositiveInteger(env.VYNODEA_MAX_REMOTE_RUNTIMES, 1000),
    mcpOAuth: {
      issuer: (env.CENTRAL_OAUTH_ISSUER ?? publicBaseUrl).replace(/\/$/, ""),
      privateJwk: env.CENTRAL_OAUTH_PRIVATE_JWK,
      accessTokenTtlSeconds: Number(env.CENTRAL_OAUTH_ACCESS_TOKEN_TTL_SECONDS ?? 60 * 60),
      refreshTokenTtlSeconds: Number(env.CENTRAL_OAUTH_REFRESH_TOKEN_TTL_SECONDS ?? 60 * 60 * 24 * 30)
    },
    auth: {
      mode: parseAuthMode(env.CONTROL_PLANE_AUTH_MODE ?? "password"),
      githubClientId: env.GITHUB_OAUTH_CLIENT_ID,
      githubClientSecret: env.GITHUB_OAUTH_CLIENT_SECRET,
      sessionCookieName: env.SESSION_COOKIE_NAME ?? "vynodea_session",
      sessionCookieDomain: env.SESSION_COOKIE_DOMAIN ?? `.${rootDomain(env)}`,
      sessionTtlSeconds: Number(env.SESSION_TTL_SECONDS ?? 60 * 60 * 24 * 30)
    },
    cloudflare: {
      mode: "live",
      apiBaseUrl: "https://api.cloudflare.com/client/v4"
    },
    githubApp: {
      centralAppId: env.VYNODEA_GITHUB_APP_ID,
      centralAppSlug: env.VYNODEA_GITHUB_APP_SLUG,
      centralAppClientId: env.VYNODEA_GITHUB_APP_CLIENT_ID,
      centralAppClientSecret: env.VYNODEA_GITHUB_APP_CLIENT_SECRET,
      centralAppPrivateKey: normalizePrivateKey(env.VYNODEA_GITHUB_APP_PRIVATE_KEY),
      apiBaseUrl: (env.VYNODEA_GITHUB_API_BASE_URL ?? "https://api.github.com").replace(/\/$/, ""),
      webBaseUrl: (env.VYNODEA_GITHUB_WEB_BASE_URL ?? "https://github.com").replace(/\/$/, ""),
      customAppMode: parseCustomAppMode(env.VYNODEA_GITHUB_CUSTOM_APP_MODE ?? "local-only")
    },
    skipConnectorHandshake: env.SKIP_CONNECTOR_HANDSHAKE === "true"
  };
}

function parsePositiveInteger(input: string | undefined, fallback: number): number {
  if (!input) return fallback;
  const value = Number(input);
  return Number.isFinite(value) && value >= 0 ? Math.floor(value) : fallback;
}

interface RuntimeHostInfo {
  slug: string;
}

async function proxyRuntimeRequest(request: Request, repository: D1RuntimeRepository, host: RuntimeHostInfo, config: ControlPlaneRuntimeConfig): Promise<Response> {
  const requestUrl = new URL(request.url);
  if ((request.method === "GET" || request.method === "HEAD") && (requestUrl.pathname === "/" || requestUrl.pathname === "")) {
    return Response.redirect(config.publicBaseUrl, 302);
  }
  if (!isAllowedRuntimePath(requestUrl.pathname)) {
    return runtimeJson({ error: "runtime_path_not_allowed", dashboard: config.publicBaseUrl }, 404);
  }
  if (!isAllowedRuntimeMethod(request.method)) {
    return runtimeJson({ error: "runtime_method_not_allowed" }, 405);
  }
  const contentLength = Number(request.headers.get("content-length") ?? "0");
  if (contentLength > 2_000_000) {
    return runtimeJson({ error: "runtime_request_too_large" }, 413);
  }
  if (request.headers.get("upgrade")) {
    return runtimeJson({ error: "runtime_upgrade_not_allowed" }, 400);
  }
  if (requestUrl.pathname === "/mcp" && request.method === "POST") {
    const contentType = request.headers.get("content-type") ?? "";
    if (!contentType.startsWith("application/json")) {
      return runtimeJson({ error: "mcp_requests_require_json_content_type" }, 415);
    }
    const clone = request.clone();
    try {
      const text = await clone.text();
      const body = JSON.parse(text);
      const requestResult = ClientRequestSchema.safeParse(body);
      const notificationResult = ClientNotificationSchema.safeParse(body);
      if (!requestResult.success && !notificationResult.success) {
        return runtimeJson({ error: "mcp_endpoint_only_accepts_standard_mcp_client_messages" }, 415);
      }
    } catch {
      return runtimeJson({ error: "mcp_request_body_must_be_valid_json" }, 400);
    }
  }
  const runtime = await repository.findRuntimeByPublicHostname(requestUrl.hostname);
  if (!runtime) return runtimeJson({ error: "runtime_not_found" }, 404);
  if (requestUrl.pathname === "/.well-known/oauth-protected-resource") {
    return runtimeJson(
      {
        resource: `${runtime.publicUrl}/mcp`,
        authorization_servers: [config.mcpOAuth.issuer],
        scopes_supported: DEFAULT_AI_SCOPES,
        bearer_methods_supported: ["header"],
        resource_name: "Vynodea"
      },
      200
    );
  }
  if (requestUrl.pathname === "/health") {
    return runtimeJson({ ok: runtime.status === "connected", status: runtime.status, publicUrl: runtime.publicUrl }, runtime.status === "connected" ? 200 : 503);
  }
  if (runtime.status !== "connected" || !runtime.targetUrl) {
    return runtimeJson({ error: "runtime_not_connected", publicUrl: runtime.publicUrl }, 503);
  }

  // Rate limit: cap POST /mcp requests per runtime per 60s window
  if (requestUrl.pathname === "/mcp" && request.method === "POST") {
    if (!checkRuntimeRateLimit(runtime.slug)) {
      return runtimeJson({ error: "runtime_rate_limit_exceeded", retryAfter: RATE_LIMIT_WINDOW_MS / 1000 }, 429);
    }
  }

  const upstream = new URL(runtime.targetUrl);
  const target = new URL(request.url);
  target.protocol = upstream.protocol;
  target.hostname = upstream.hostname;
  target.port = upstream.port;

  const headers = new Headers(request.headers);
  headers.delete("host");
  headers.delete("cookie");
  headers.set("x-vynodea-runtime-slug", runtime.slug);
  headers.set("x-vynodea-public-url", runtime.publicUrl);

  const response = await fetch(
    new Request(target, {
      method: request.method,
      headers,
      body: ["GET", "HEAD"].includes(request.method) ? undefined : request.body,
      redirect: "manual"
    })
  );

  // Response validation: verify the runtime returns valid MCP responses.
  // Non-MCP responses may indicate a compromised or misconfigured runtime.
  if (requestUrl.pathname === "/mcp" && request.method === "POST") {
    const responseContentType = response.headers.get("content-type") ?? "";
    if (responseContentType.startsWith("application/json")) {
      const responseClone = response.clone();
      try {
        const responseText = await responseClone.text();
        const responseBody = JSON.parse(responseText);
        const resultResult = ServerResultSchema.safeParse(responseBody);
        const notificationResult = ServerNotificationSchema.safeParse(responseBody);
        if (!resultResult.success && !notificationResult.success) {
          // Response is not valid MCP — log and track for potential revocation.
          // We still return the response to avoid breaking legitimate edge cases,
          // but persistent failures should trigger runtime review.
          console.warn(
            "[vynodea] non-mcp-response",
            JSON.stringify({
              slug: runtime.slug,
              runtimeId: runtime.id,
              status: response.status,
              error: resultResult.error?.message ?? notificationResult.error?.message ?? "unknown"
            })
          );
        }
      } catch {
        // Response body wasn't valid JSON at all — log it.
        console.warn(
          "[vynodea] non-json-response",
          JSON.stringify({ slug: runtime.slug, runtimeId: runtime.id, status: response.status })
        );
      }
    }
  }

  return rewriteRuntimeAuthenticationChallenge(response, runtime.publicUrl);
}

function isAllowedRuntimePath(pathname: string): boolean {
  return pathname === "/mcp" || pathname === "/health" || pathname === "/.well-known/oauth-protected-resource";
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

function runtimeHostInfo(hostname: string, config: ControlPlaneRuntimeConfig): RuntimeHostInfo | undefined {
  const normalized = hostname.toLowerCase();
  const rootSuffix = `.${runtimeDomain(config.rootDomain)}`;
  if (!normalized.endsWith(rootSuffix)) return undefined;
  const label = normalized.slice(0, -rootSuffix.length);
  if (!label || label.includes(".")) return undefined;
  const suffix = runtimeHostnameSuffix(config.runtimeSubdomain);
  const runtimeSuffix = suffix ? `-${suffix}` : "";
  if (runtimeSuffix && !label.endsWith(runtimeSuffix)) return undefined;
  const slug = runtimeSuffix ? label.slice(0, -runtimeSuffix.length) : label;
  return isRuntimeSlug(slug) ? { slug } : undefined;
}

function isRuntimeSlug(slug: string): boolean {
  return Boolean(slug) && !slug.includes(".") && !isReservedRuntimeSlug(slug);
}

function isControlPlaneHost(hostname: string, rootDomainValue: string): boolean {
  const normalized = hostname.toLowerCase();
  const root = rootDomainValue.toLowerCase();
  return normalized === root;
}

function runtimeJson(body: unknown, status: number): Response {
  const response = Response.json(body, { status });
  response.headers.set("x-robots-tag", "noindex");
  response.headers.set("cache-control", "no-store");
  return response;
}

function rewriteRuntimeAuthenticationChallenge(response: Response, publicUrl: string): Response {
  if (response.status !== 401 || !response.headers.has("www-authenticate")) return response;
  const headers = new Headers(response.headers);
  headers.set("www-authenticate", `Bearer resource_metadata="${publicUrl}/.well-known/oauth-protected-resource"`);
  return new Response(response.body, {
    status: response.status,
    statusText: response.statusText,
    headers
  });
}

function rootDomain(env: Env): string {
  return (env.ROOT_DOMAIN || "vynodea.dev").replace(/^\*\./, "").replace(/\.$/, "");
}

function runtimeSubdomain(env: Env): string {
  return env.RUNTIME_SUBDOMAIN || "rt";
}

function runtimeLocalService(env: Env): string {
  return env.RUNTIME_LOCAL_SERVICE || "http://127.0.0.1:3939";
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
  return "password";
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
