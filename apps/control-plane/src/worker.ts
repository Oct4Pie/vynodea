// SPDX-License-Identifier: Apache-2.0
import { ControlPlaneAdminService, usageDay } from "./shared/admin.js";
import { createControlPlaneApi } from "./shared/api.js";
import { DEFAULT_AI_SCOPES, runtimePaths, sharedMcpOrigin } from "@vynodea/shared";
import { ControlPlaneAuthService } from "./shared/auth.js";
import { ControlPlaneService, isReservedRuntimeSlug, runtimeDomain, runtimeHostnameSuffix, withLiveness } from "./shared/controlPlane.js";
import type { Mailer } from "./shared/email.js";
import { ControlPlaneGitHubAppService } from "./shared/githubApp.js";
import { pruneExpiredState } from "./shared/maintenance.js";
import { ControlPlaneMcpOAuthService } from "./shared/mcpOAuth.js";
import { memoryRateLimiters, rateLimitPolicies, type ControlPlaneRateLimiters, type RateLimiter } from "./shared/rateLimit.js";
import { readBodyWithLimit, sanitizeRuntimeResponse, validateClientMessage, runtimeRequestHeaders, securityHeaders, MAX_RUNTIME_REQUEST_BYTES } from "./shared/runtimeProxy.js";
import type { ControlPlaneAuthMode, ControlPlaneRuntimeConfig, RuntimeRegistration } from "./shared/types.js";
import { D1RuntimeRepository } from "./worker/d1Repository.js";

const PRODUCTION_ROOT_DOMAIN = "vynodea.dev";

interface Env {
  DB: D1Database;
  ARTIFACTS?: R2Bucket;
  ASSETS?: Fetcher;
  AUTH_RATE_LIMITER?: RateLimit;
  OAUTH_REGISTER_RATE_LIMITER?: RateLimit;
  OAUTH_TOKEN_RATE_LIMITER?: RateLimit;
  CONNECTOR_RATE_LIMITER?: RateLimit;
  RUNTIME_MCP_RATE_LIMITER?: RateLimit;
  RUNTIME_HEALTH_RATE_LIMITER?: RateLimit;
  ROOT_DOMAIN: string;
  RUNTIME_SUBDOMAIN?: string;
  RUNTIME_LOCAL_SERVICE: string;
  VYNODEA_MAX_REMOTE_RUNTIMES?: string;
  VYNODEA_DAILY_TOOL_LIMIT?: string;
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
  VYNODEA_TEST_MODE?: string;
  VYNODEA_TEST_CONNECTOR_TARGETS?: string;
  SKIP_CONNECTOR_HANDSHAKE?: string;
  EMAIL?: SendEmail;
  EMAIL_FROM?: string;
  VYNODEA_ADMIN_EMAILS?: string;
}

// Used only when a rate-limit binding is missing; counts are per isolate.
const fallbackRateLimiters = memoryRateLimiters();
let warnedMissingRateLimiters = false;

export default {
  async fetch(request, env, ctx): Promise<Response> {
    const url = new URL(request.url);
    const config = controlPlaneConfig(env, `https://${rootDomain(env)}`);
    const repository = new D1RuntimeRepository(env.DB);
    const rateLimiters = rateLimitersForEnv(env);

    const runtimeHost = runtimeHostInfo(url.hostname, config);
    if (runtimeHost) {
      return proxyRuntimeRequest({ request, repository, config, rateLimiters, ctx });
    }
    if (url.hostname.toLowerCase() === new URL(sharedMcpOrigin(config.rootDomain)).hostname) {
      const auth = new ControlPlaneAuthService(config, repository, { mailer: mailerForEnv(env), defer: (task) => ctx.waitUntil(task) });
      const oauth = new ControlPlaneMcpOAuthService(config, auth, repository);
      return proxyRuntimeRequest({ request, repository, config, rateLimiters, ctx, oauth });
    }

    if (!isControlPlaneHost(url.hostname, config.rootDomain)) {
      if (request.method === "GET" || request.method === "HEAD") return Response.redirect(config.publicBaseUrl, 302);
      return runtimeJson({ error: "host_not_found", dashboard: config.publicBaseUrl }, 404);
    }

    if (isControlPlaneApiPath(url.pathname)) {
      const service = new ControlPlaneService(config, repository);
      const auth = new ControlPlaneAuthService(config, repository, {
        mailer: mailerForEnv(env),
        defer: (task) => ctx.waitUntil(task)
      });
      const mcpOAuth = new ControlPlaneMcpOAuthService(config, auth, repository);
      const github = new ControlPlaneGitHubAppService(config, repository);
      const api = createControlPlaneApi({
        auth,
        github,
        mcpOAuth,
        admin: new ControlPlaneAdminService(repository, service),
        service,
        rateLimiters,
        afterRuntimeReserved(runtime) {
          ctx.waitUntil(writeArtifact(env, `runtimes/${runtime.id}/reserved.json`, runtime));
        },
        afterConnectorTargetUpdated(runtime) {
          ctx.waitUntil(writeArtifact(env, `runtimes/${runtime.id}/connected.json`, runtime));
        }
      });
      return api.fetch(request);
    }
    return env.ASSETS?.fetch(request) ?? new Response("Vynodea control plane assets are not configured.", { status: 404 });
  },

  async scheduled(_controller, env, ctx): Promise<void> {
    ctx.waitUntil(
      pruneExpiredState(new D1RuntimeRepository(env.DB)).then((result) => {
        console.log("[control-plane] pruned", JSON.stringify(result));
      })
    );
  }
} satisfies ExportedHandler<Env>;

function mailerForEnv(env: Env): Mailer | undefined {
  const binding = env.EMAIL;
  const from = env.EMAIL_FROM;
  if (!binding || !from) return undefined;
  return {
    async send(message) {
      await binding.send({ from: { email: from, name: "Vynodea" }, to: message.to, subject: message.subject, text: message.text, html: message.html });
    }
  };
}

function rateLimitersForEnv(env: Env): ControlPlaneRateLimiters {
  const bind = (binding: RateLimit | undefined, fallback: RateLimiter): RateLimiter => {
    if (!binding) {
      if (!warnedMissingRateLimiters) {
        warnedMissingRateLimiters = true;
        console.warn("[control-plane] rate limit binding missing; using per-isolate limits");
      }
      return fallback;
    }
    return { limit: async (key) => (await binding.limit({ key })).success };
  };
  return {
    auth: bind(env.AUTH_RATE_LIMITER, fallbackRateLimiters.auth),
    oauthRegister: bind(env.OAUTH_REGISTER_RATE_LIMITER, fallbackRateLimiters.oauthRegister),
    oauthToken: bind(env.OAUTH_TOKEN_RATE_LIMITER, fallbackRateLimiters.oauthToken),
    connectorTarget: bind(env.CONNECTOR_RATE_LIMITER, fallbackRateLimiters.connectorTarget),
    runtimeHealth: bind(env.RUNTIME_HEALTH_RATE_LIMITER, fallbackRateLimiters.runtimeHealth),
    runtimeMcp: bind(env.RUNTIME_MCP_RATE_LIMITER, fallbackRateLimiters.runtimeMcp)
  };
}

function controlPlaneConfig(env: Env, publicBaseUrl: string): ControlPlaneRuntimeConfig {
  const root = rootDomain(env);
  const testMode = env.VYNODEA_TEST_MODE === "true";
  if (testMode && root === PRODUCTION_ROOT_DOMAIN) throw new Error("VYNODEA_TEST_MODE cannot be enabled on the production domain.");
  return {
    publicBaseUrl,
    rootDomain: root,
    runtimeSubdomain: runtimeSubdomain(env),
    runtimeLocalService: runtimeLocalService(env),
    defaultUserId: "cloud-user",
    maxRuntimesPerUser: 5,
    dailyToolLimit: parsePositiveInteger(env.VYNODEA_DAILY_TOOL_LIMIT, 0),
    maxRemoteRuntimes: parsePositiveInteger(env.VYNODEA_MAX_REMOTE_RUNTIMES, 1000),
    adminEmails: parseEmailList(env.VYNODEA_ADMIN_EMAILS),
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
      // Host-only so runtime subdomains never receive or overwrite the dashboard session.
      sessionCookieName: env.SESSION_COOKIE_NAME || "__Host-vynodea_session",
      sessionCookieDomain: env.SESSION_COOKIE_DOMAIN || undefined,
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
    skipConnectorHandshake: testMode && env.SKIP_CONNECTOR_HANDSHAKE === "true",
    testConnectorTargetOrigins: testMode ? parseOrigins(env.VYNODEA_TEST_CONNECTOR_TARGETS) : []
  };
}

function parseOrigins(input: string | undefined): string[] {
  return (input ?? "")
    .split(",")
    .map((value) => value.trim())
    .filter(Boolean)
    .map((value) => new URL(value).origin);
}

function parseEmailList(input: string | undefined): string[] {
  return (input ?? "")
    .split(",")
    .map((value) => value.trim().toLowerCase())
    .filter(Boolean);
}

function parsePositiveInteger(input: string | undefined, fallback: number): number {
  if (!input) return fallback;
  const value = Number(input);
  return Number.isFinite(value) && value >= 0 ? Math.floor(value) : fallback;
}

async function proxyRuntimeRequest(input: {
  request: Request;
  repository: D1RuntimeRepository;
  config: ControlPlaneRuntimeConfig;
  rateLimiters: ControlPlaneRateLimiters;
  ctx: ExecutionContext;
  // Set on the shared host, where the access token names the runtime.
  oauth?: ControlPlaneMcpOAuthService;
}): Promise<Response> {
  const { request, repository, config, oauth } = input;
  const requestUrl = new URL(request.url);
  const method = request.method.toUpperCase();
  const sharedOrigin = sharedMcpOrigin(config.rootDomain);
  if ((method === "GET" || method === "HEAD") && (requestUrl.pathname === "/" || requestUrl.pathname === "")) {
    return Response.redirect(config.publicBaseUrl, 302);
  }
  if (oauth && (requestUrl.pathname === runtimePaths.protectedResourceMetadata || requestUrl.pathname === `${runtimePaths.protectedResourceMetadata}${runtimePaths.mcp}`)) {
    return runtimeJson(protectedResourceMetadata(`${sharedOrigin}${runtimePaths.mcp}`, config), 200);
  }
  if (oauth && requestUrl.pathname === runtimePaths.health) return runtimeJson({ ok: true }, 200);
  if (!isAllowedRuntimePath(requestUrl.pathname)) {
    return runtimeJson({ error: "runtime_path_not_allowed", dashboard: config.publicBaseUrl }, 404);
  }
  if (!["GET", "HEAD", "POST", "OPTIONS", "DELETE"].includes(method)) {
    return runtimeJson({ error: "runtime_method_not_allowed" }, 405);
  }
  if (request.headers.get("upgrade")) {
    return runtimeJson({ error: "runtime_upgrade_not_allowed" }, 400);
  }
  // Quick tunnels do not carry server-sent events, so the optional GET stream is not offered.
  if (requestUrl.pathname === runtimePaths.mcp && (method === "GET" || method === "HEAD")) {
    const headers = securityHeaders();
    headers.set("allow", "POST, DELETE");
    return new Response(null, { status: 405, headers });
  }

  let body: Uint8Array<ArrayBuffer> | undefined;
  let toolCallId: string | number | undefined;
  if (requestUrl.pathname === runtimePaths.mcp && method === "POST") {
    const contentType = request.headers.get("content-type") ?? "";
    if (!contentType.toLowerCase().startsWith("application/json")) {
      return runtimeJson({ error: "mcp_requests_require_json_content_type" }, 415);
    }
    const read = await readBodyWithLimit(request.body, MAX_RUNTIME_REQUEST_BYTES);
    if (!read.ok) return runtimeJson({ error: "runtime_request_too_large" }, 413);
    body = read.bytes;
    const check = validateClientMessage(new TextDecoder().decode(body));
    if (!check.ok && "unknownMethod" in check) {
      const { id, method: rpcMethod } = check.unknownMethod;
      return runtimeJson({ jsonrpc: "2.0", id, error: { code: -32601, message: `Method not found: ${rpcMethod}` } }, 200);
    }
    if (!check.ok) return runtimeJson({ error: check.error }, check.status);
    toolCallId = check.toolCallId;
  }

  if (oauth && method === "OPTIONS") return sharedPreflight();
  // Charge only verified calls. For a machine URL, also require the signed
  // resource to match the hostname before deducting anything from its owner.
  const limit = config.dailyToolLimit ?? 0;
  const metered = toolCallId !== undefined && limit > 0;
  let found: RuntimeRegistration | Response | undefined;
  if (oauth) {
    found = await runtimeFromToken(request, repository, oauth, sharedOrigin);
  } else if (metered) {
    const auth = new ControlPlaneAuthService(config, repository);
    const verifier = new ControlPlaneMcpOAuthService(config, auth, repository);
    found = await runtimeFromToken(request, repository, verifier, requestUrl.origin);
    if (!(found instanceof Response) && found.publicUrl !== requestUrl.origin) return runtimeJson({ error: "invalid_token" }, 401);
  } else {
    found = await repository.findRuntimeByPublicHostname(requestUrl.hostname);
  }
  if (found instanceof Response) return found;
  const runtime = found;
  if (!runtime) return runtimeJson({ error: "runtime_not_found" }, 404);
  const [settings, owner] = await Promise.all([repository.getServiceSettings(), repository.findUserById(runtime.userId)]);
  if (settings.relayPaused) {
    return runtimeJson({ error: "relay_paused" }, 503);
  }
  if (owner?.suspendedAt) {
    return runtimeJson({ error: "runtime_suspended" }, 403);
  }
  if (requestUrl.pathname === runtimePaths.protectedResourceMetadata) {
    return runtimeJson(protectedResourceMetadata(`${runtime.publicUrl}${runtimePaths.mcp}`, config), 200);
  }
  // Liveness is derived on read. A delayed write here could undo a newer heartbeat.
  const live = withLiveness(runtime);
  if (requestUrl.pathname === runtimePaths.health) {
    // The heartbeat only says the connector was alive recently; ask the machine itself.
    const ok = live.status === "connected" && Boolean(live.targetUrl) && (await input.rateLimiters.runtimeHealth.limit(live.id)) && (await targetAnswers(live.targetUrl));
    const status = ok || live.status !== "connected" ? live.status : "unreachable";
    return runtimeJson({ ok, status, publicUrl: live.publicUrl }, ok ? 200 : 503);
  }
  if (live.status !== "connected" || !live.targetUrl) {
    return runtimeJson({ error: "runtime_not_connected", publicUrl: live.publicUrl }, 503);
  }
  if (method === "POST" && !(await input.rateLimiters.runtimeMcp.limit(live.id))) {
    const limited = runtimeJson({ error: "runtime_rate_limit_exceeded" }, 429);
    limited.headers.set("retry-after", String(rateLimitPolicies.runtimeMcp.periodSeconds));
    return limited;
  }

  const target = new URL(requestUrl.pathname + requestUrl.search, live.targetUrl);
  const headers = runtimeRequestHeaders(request.headers);
  headers.set("x-vynodea-runtime-slug", live.slug);
  headers.set("x-vynodea-public-url", live.publicUrl);

  if (metered) {
    const now = new Date();
    try {
      if (!(await repository.reserveToolCall(live, usageDay(now), limit))) {
        now.setUTCHours(24, 0, 0, 0);
        const resetAt = now.toISOString();
        return runtimeJson({
          jsonrpc: "2.0",
          id: toolCallId,
          result: {
            isError: true,
            content: [{ type: "text", text: `Daily Remote tool limit reached. Try again at ${resetAt}.` }],
            structuredContent: { code: "DAILY_TOOL_LIMIT", resetAt }
          }
        }, 200);
      }
    } catch {
      return runtimeJson({ error: "usage_counter_unavailable" }, 503);
    }
  } else if (body) {
    input.ctx.waitUntil(
      repository.incrementRuntimeUsage(live.id, usageDay()).catch((error: unknown) => {
        console.warn("[vynodea] usage_count_failed", error instanceof Error ? error.message : String(error));
      })
    );
  }

  let upstream: Response;
  try {
    upstream = await fetch(target, { method, headers, body, redirect: "manual" });
  } catch {
    return runtimeJson({ error: "runtime_unreachable" }, 502);
  }
  // Cloudflare answers 530 when the quick tunnel behind the runtime is gone.
  if (upstream.status === 530) {
    if (upstream.body) void upstream.body.cancel().catch(() => undefined);
    return runtimeJson({ error: "runtime_offline", message: "The runtime's tunnel is not reachable. Restart `vynodea remote connect` on that machine." }, 503);
  }
  return sanitizeRuntimeResponse(upstream, {
    publicUrl: oauth ? sharedOrigin : live.publicUrl,
    onViolation(reason) {
      console.warn("[vynodea] runtime_response_blocked", JSON.stringify({ slug: live.slug, runtimeId: live.id, status: upstream.status, reason }));
    }
  });
}

function protectedResourceMetadata(resource: string, config: ControlPlaneRuntimeConfig) {
  return {
    resource,
    authorization_servers: [config.mcpOAuth.issuer],
    scopes_supported: DEFAULT_AI_SCOPES,
    bearer_methods_supported: ["header"],
    resource_name: "Vynodea"
  };
}

async function runtimeFromToken(
  request: Request,
  repository: D1RuntimeRepository,
  oauth: ControlPlaneMcpOAuthService,
  origin: string
): Promise<RuntimeRegistration | Response> {
  const challenge = (error?: string) => {
    const response = runtimeJson({ error: error ?? "unauthorized" }, 401);
    response.headers.set("www-authenticate", `Bearer resource_metadata="${origin}${runtimePaths.protectedResourceMetadata}"${error ? `, error="${error}"` : ""}`);
    return response;
  };
  const header = request.headers.get("authorization");
  if (!header?.startsWith("Bearer ")) return challenge();
  try {
    const payload = await oauth.verifyAccessToken(header.slice("Bearer ".length), `${origin}${runtimePaths.mcp}`);
    if (typeof payload.sub !== "string" || typeof payload.runtime_id !== "string") return challenge("invalid_token");
    const runtime = await repository.findRuntimeForUser(payload.sub, payload.runtime_id);
    if (!runtime || runtime.id !== payload.runtime_id || runtime.status === "revoked") return challenge("invalid_token");
    return runtime;
  } catch {
    return challenge("invalid_token");
  }
}

function sharedPreflight(): Response {
  const headers = securityHeaders();
  headers.set("access-control-allow-origin", "*");
  headers.set("access-control-allow-methods", "POST, DELETE, OPTIONS");
  headers.set("access-control-allow-headers", "authorization, content-type, mcp-protocol-version, mcp-session-id, last-event-id");
  headers.set("access-control-expose-headers", "mcp-session-id, mcp-protocol-version, www-authenticate");
  headers.set("access-control-max-age", "600");
  return new Response(null, { status: 204, headers });
}

async function targetAnswers(targetUrl: string | undefined): Promise<boolean> {
  if (!targetUrl) return false;
  try {
    const response = await fetch(new URL(runtimePaths.health, targetUrl), { redirect: "manual", signal: AbortSignal.timeout(5_000) });
    if (response.body) void response.body.cancel().catch(() => undefined);
    return response.ok;
  } catch {
    return false;
  }
}

function isAllowedRuntimePath(pathname: string): boolean {
  return pathname === runtimePaths.mcp || pathname === runtimePaths.health || pathname === runtimePaths.protectedResourceMetadata;
}

async function writeArtifact(env: Env, key: string, body: RuntimeRegistration): Promise<void> {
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

function runtimeHostInfo(hostname: string, config: ControlPlaneRuntimeConfig): { slug: string } | undefined {
  const normalized = hostname.toLowerCase();
  const rootSuffix = `.${runtimeDomain(config.rootDomain)}`;
  if (!normalized.endsWith(rootSuffix)) return undefined;
  const label = normalized.slice(0, -rootSuffix.length);
  if (!label || label.includes(".")) return undefined;
  const suffix = runtimeHostnameSuffix(config.runtimeSubdomain);
  const runtimeSuffix = suffix ? `-${suffix}` : "";
  if (runtimeSuffix && !label.endsWith(runtimeSuffix)) return undefined;
  const slug = runtimeSuffix ? label.slice(0, -runtimeSuffix.length) : label;
  return slug && !isReservedRuntimeSlug(slug) ? { slug } : undefined;
}

function isControlPlaneHost(hostname: string, rootDomainValue: string): boolean {
  return hostname.toLowerCase() === rootDomainValue.toLowerCase();
}

function runtimeJson(body: unknown, status: number): Response {
  return Response.json(body, { status, headers: securityHeaders() });
}

function rootDomain(env: Env): string {
  return (env.ROOT_DOMAIN || PRODUCTION_ROOT_DOMAIN).replace(/^\*\./, "").replace(/\.$/, "");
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
