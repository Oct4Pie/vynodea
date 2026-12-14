// SPDX-License-Identifier: Apache-2.0
import { Hono } from "hono";
import { z } from "zod/v4";
import { zValidator } from "@hono/zod-validator";
import type { Context } from "hono";
import {
  accountRoutes,
  adminRoutes,
  CONNECTOR_HEARTBEAT_INTERVAL_MS,
  connectorRoutes,
  ContractRequestError,
  controlPlaneBrowserPaths,
  oauthPaths,
  parseRouteBody,
  parseRouteQuery,
  remoteRoutes,
  routeResponse,
  setupCodeCreateSchema,
  setupCodeRoutes,
  type ContractRoute,
  type RouteBody
} from "@vynodea/shared";
import type { ControlPlaneAdminService } from "./admin.js";
import type { ControlPlaneAuthService } from "./auth.js";
import type { ControlPlaneGitHubAppService } from "./githubApp.js";
import { RedirectError, type ControlPlaneMcpOAuthService } from "./mcpOAuth.js";
import type { ControlPlaneRateLimiters, RateLimiter } from "./rateLimit.js";
import { createRuntimeRequestSchema } from "./validation.js";
import { connectorRuntimeView, HttpError, type ControlPlaneService } from "./controlPlane.js";
import type { AuthenticatedUser, AuthStatus, ControlPlaneUser, RuntimeRegistration } from "./types.js";

interface ControlPlaneApiDeps {
  service: ControlPlaneService;
  rateLimiters: ControlPlaneRateLimiters;
  auth?: ControlPlaneAuthService;
  mcpOAuth?: ControlPlaneMcpOAuthService;
  github?: ControlPlaneGitHubAppService;
  admin?: ControlPlaneAdminService;
  anonymousUserId?: string;
  afterRuntimeReserved?(runtime: RuntimeRegistration): void | Promise<void>;
  afterConnectorTargetUpdated?(runtime: RuntimeRegistration): void | Promise<void>;
  afterOAuthClientRegistered?(): void | Promise<void>;
}

const jsonStatusSchema = z.union([
  z.literal(400),
  z.literal(401),
  z.literal(403),
  z.literal(404),
  z.literal(409),
  z.literal(413),
  z.literal(429),
  z.literal(500),
  z.literal(502),
  z.literal(503)
]);

const mockLoginSchema = z.object({ name: z.string().max(120).optional() });
const signupSchema = z.object({ email: z.string().min(3).max(320), password: z.string().min(1).max(1024), name: z.string().max(120).optional() });
const loginSchema = z.object({ email: z.string().min(3).max(320), password: z.string().min(1).max(1024) });
const runtimePatchSchema = z.object({ localService: z.string().min(1) });

export const CLIENT_IP_HEADER = "x-vynodea-client-ip";

// x-forwarded-for is client-controlled; trust only cf-connecting-ip or the socket address.
function clientIp(c: Context): string {
  return c.req.header("cf-connecting-ip") ?? c.req.header(CLIENT_IP_HEADER) ?? "unknown";
}

async function enforceRateLimit(limiter: RateLimiter, key: string): Promise<void> {
  if (!(await limiter.limit(key))) throw new HttpError(429, "Too many requests. Try again later.");
}

function validJson<T extends z.ZodType>(schema: T) {
  return zValidator("json", schema, (result) => {
    if (!result.success) throw new HttpError(400, `Invalid request: ${z.prettifyError(result.error)}`);
  });
}

async function contractBody<R extends ContractRoute>(c: Context, route: R): Promise<RouteBody<R>> {
  let value: unknown;
  try {
    value = await c.req.json();
  } catch {
    throw new HttpError(400, "Request body must be JSON.");
  }
  return parseRouteBody(route, value);
}

export function createControlPlaneApi(deps: ControlPlaneApiDeps) {
  const app = new Hono();
  const limits = deps.rateLimiters;

  app.onError((error, c) => {
    if (error instanceof RedirectError) return c.redirect(error.location, 302);
    const status = error instanceof HttpError ? error.status : error instanceof z.ZodError || error instanceof ContractRequestError ? 400 : 500;
    const url = new URL(c.req.url);
    console.warn(
      "[control-plane] request_error",
      JSON.stringify({
        method: c.req.method,
        path: url.pathname,
        status,
        message: privateErrorSummary(error)
      })
    );
    if (status === 429) c.header("retry-after", "60");
    return c.json({ error: publicErrorMessage(error) }, jsonStatusSchema.catch(500).parse(status));
  });

  // A write sent with the sign-in cookie must come from this site's own pages. SameSite=Lax
  // already stops other sites; this also stops other hosts under the same domain.
  app.use("*", async (c, next) => {
    if (!["GET", "HEAD", "OPTIONS"].includes(c.req.method) && c.req.header("cookie")) {
      const site = c.req.header("sec-fetch-site");
      if (site === "cross-site" || site === "same-site") throw new HttpError(403, "This request has to come from the Vynodea site itself.");
    }
    await next();
  });

  const routes = app
    .get("/health", (c) => c.json({ ok: true }))
    .get(oauthPaths.authorizationServerMetadata, (c) => {
      if (!deps.mcpOAuth) throw new HttpError(404, "Central MCP OAuth is not enabled.");
      return c.json(deps.mcpOAuth.authorizationServerMetadata());
    })
    .get(oauthPaths.openidConfiguration, (c) => {
      if (!deps.mcpOAuth) throw new HttpError(404, "Central MCP OAuth is not enabled.");
      return c.json(deps.mcpOAuth.authorizationServerMetadata());
    })
    .get(oauthPaths.jwks, async (c) => {
      if (!deps.mcpOAuth) throw new HttpError(404, "Central MCP OAuth is not enabled.");
      return c.json(await deps.mcpOAuth.jwks());
    })
    .post(oauthPaths.register, async (c) => {
      if (!deps.mcpOAuth) throw new HttpError(404, "Central MCP OAuth is not enabled.");
      await enforceRateLimit(limits.oauthRegister, clientIp(c));
      const response = await deps.mcpOAuth.register(c.req.raw);
      await deps.afterOAuthClientRegistered?.();
      return response;
    })
    .get(oauthPaths.authorize, async (c) => {
      if (!deps.mcpOAuth) throw new HttpError(404, "Central MCP OAuth is not enabled.");
      return deps.mcpOAuth.authorize(c.req.raw);
    })
    .post(oauthPaths.authorize, async (c) => {
      if (!deps.mcpOAuth) throw new HttpError(404, "Central MCP OAuth is not enabled.");
      return deps.mcpOAuth.approve(c.req.raw);
    })
    .post(oauthPaths.token, async (c) => {
      if (!deps.mcpOAuth) throw new HttpError(404, "Central MCP OAuth is not enabled.");
      await enforceRateLimit(limits.oauthToken, clientIp(c));
      return deps.mcpOAuth.token(c.req.raw);
    })
    .post(oauthPaths.revoke, async (c) => {
      if (!deps.mcpOAuth) throw new HttpError(404, "Central MCP OAuth is not enabled.");
      await enforceRateLimit(limits.oauthToken, clientIp(c));
      return deps.mcpOAuth.revoke(c.req.raw);
    })
    .get("/api/auth/me", async (c) => {
      if (!deps.auth) {
        const authMode: AuthStatus["authMode"] = "disabled";
        return c.json({
          authenticated: true,
          authMode,
          authMethods: { password: false, github: false, mock: false },
          emailEnabled: false,
          user: { ...anonymousUser(deps), emailVerified: true, termsAccepted: true, admin: false }
        });
      }
      return c.json(await deps.auth.status(c.req.raw));
    })
    .get(controlPlaneBrowserPaths.githubLoginStart, async (c) => {
      if (!deps.auth) throw new HttpError(404, "GitHub login is not enabled.");
      return deps.auth.startGitHubLogin(new URL(c.req.url).origin, c.req.query("returnTo") ?? "/");
    })
    .get(controlPlaneBrowserPaths.githubLoginCallback, async (c) => {
      if (!deps.auth) throw new HttpError(404, "GitHub login is not enabled.");
      const code = c.req.query("code");
      const state = c.req.query("state");
      if (!code || !state) throw new HttpError(400, "OAuth callback requires code and state.");
      return deps.auth.completeGitHubLogin(new URL(c.req.url).origin, code, state);
    })
    .post("/api/auth/mock-login", validJson(mockLoginSchema), async (c) => {
      if (!deps.auth) throw new HttpError(404, "Mock login is not enabled.");
      const body = c.req.valid("json");
      return deps.auth.mockLogin(body.name ?? "Mock User");
    })
    .post("/api/auth/signup", validJson(signupSchema), async (c) => {
      if (!deps.auth) throw new HttpError(404, "Password signup is not enabled.");
      await enforceRateLimit(limits.auth, clientIp(c));
      const body = c.req.valid("json");
      return deps.auth.passwordSignup({ email: body.email, password: body.password, name: body.name });
    })
    .post("/api/auth/login", validJson(loginSchema), async (c) => {
      if (!deps.auth) throw new HttpError(404, "Password login is not enabled.");
      await enforceRateLimit(limits.auth, clientIp(c));
      const body = c.req.valid("json");
      return deps.auth.passwordLogin({ email: body.email, password: body.password });
    })
    .post(accountRoutes.passwordResetRequest.path, async (c) => {
      if (!deps.auth) throw new HttpError(404, "Password login is not enabled.");
      await enforceRateLimit(limits.auth, clientIp(c));
      await deps.auth.requestPasswordReset(await contractBody(c, accountRoutes.passwordResetRequest));
      return c.json(routeResponse(accountRoutes.passwordResetRequest, { ok: true }));
    })
    .post(accountRoutes.passwordResetComplete.path, async (c) => {
      if (!deps.auth) throw new HttpError(404, "Password login is not enabled.");
      await enforceRateLimit(limits.auth, clientIp(c));
      await deps.auth.completePasswordReset(await contractBody(c, accountRoutes.passwordResetComplete));
      c.header("set-cookie", deps.auth.expiredSessionCookie());
      return c.json(routeResponse(accountRoutes.passwordResetComplete, { ok: true }));
    })
    .post(accountRoutes.verifyEmail.path, async (c) => {
      if (!deps.auth) throw new HttpError(404, "Password login is not enabled.");
      await enforceRateLimit(limits.auth, clientIp(c));
      await deps.auth.verifyEmail(await contractBody(c, accountRoutes.verifyEmail));
      return c.json(routeResponse(accountRoutes.verifyEmail, { ok: true }));
    })
    .post(accountRoutes.resendVerification.path, async (c) => {
      if (!deps.auth) throw new HttpError(404, "Password login is not enabled.");
      await enforceRateLimit(limits.auth, clientIp(c));
      const user = await deps.auth.requireUser(c.req.raw);
      await deps.auth.resendVerification(user.id);
      return c.json(routeResponse(accountRoutes.resendVerification, { ok: true }));
    })
    .post(accountRoutes.acceptTerms.path, async (c) => {
      if (!deps.auth) throw new HttpError(404, "Accounts are not enabled.");
      const user = await deps.auth.requireUser(c.req.raw);
      await deps.auth.acceptTerms(user.id);
      return c.json(routeResponse(accountRoutes.acceptTerms, { ok: true }));
    })
    .post("/api/auth/logout", async (c) => (deps.auth ? deps.auth.logout(c.req.raw) : c.json({ ok: true })))
    .get("/api/auth/sessions", async (c) => {
      if (!deps.auth) return c.json([]);
      const user = await requireUser(c, deps);
      const sessions = await deps.auth.listSessions(user.id);
      const currentSession = await deps.auth.authenticate(c.req.raw);
      return c.json(sessions.map(s => ({ ...s, current: currentSession?.session.id === s.id })));
    })
    .post("/api/auth/sessions/:id/revoke", async (c) => {
      if (!deps.auth) throw new HttpError(404, "Session management is not enabled.");
      const user = await requireUser(c, deps);
      await deps.auth.revokeSession(user.id, c.req.param("id"));
      return c.json({ ok: true });
    })
    .get("/api/oauth/clients", async (c) => {
      if (!deps.mcpOAuth) return c.json([]);
      const user = await requireUser(c, deps);
      return c.json(await deps.mcpOAuth.listClientsForUser(user.id));
    })
    .post("/api/oauth/clients/:clientId/revoke", async (c) => {
      if (!deps.mcpOAuth) throw new HttpError(404, "MCP OAuth is not enabled.");
      const user = await requireUser(c, deps);
      await deps.mcpOAuth.revokeClientForUser(user.id, c.req.param("clientId"));
      return c.json({ ok: true });
    })
    .get("/api/summary", async (c) => {
      const user = await requireUser(c, deps);
      const summary = await deps.service.summary(user.id);
      return c.json(summary);
    })
    .get(remoteRoutes.capacity.path, async (c) => {
      const query = parseRouteQuery(remoteRoutes.capacity, { slug: c.req.query("slug") });
      return c.json(routeResponse(remoteRoutes.capacity, await deps.service.remoteCapacity(query)));
    })
    .get("/api/runtimes", async (c) => {
      const user = await requireUser(c, deps);
      const runtimes = await deps.service.listRuntimes(user.id);
      const limitParam = c.req.query("limit");
      const offsetParam = c.req.query("offset");
      if (limitParam != null || offsetParam != null) {
        const limit = limitParam != null ? Math.max(0, parseInt(limitParam, 10) || 0) : runtimes.length;
        const offset = offsetParam != null ? Math.max(0, parseInt(offsetParam, 10) || 0) : 0;
        return c.json({ items: runtimes.slice(offset, offset + limit), total: runtimes.length });
      }
      return c.json(runtimes);
    })
    .post("/api/runtimes", validJson(createRuntimeRequestSchema), async (c) => {
      const user = await requireVerifiedUser(c, deps);
      const runtime = await deps.service.createRuntime({ ...c.req.valid("json"), userId: user.id });
      await deps.afterRuntimeReserved?.(runtime);
      return c.json(runtime, 201);
    })
    .get("/api/runtimes/check-slug/:slug", async (c) => {
      const user = deps.auth ? (await deps.auth.authenticate(c.req.raw))?.user : anonymousUser(deps);
      const available = await deps.service.isSlugAvailable(c.req.param("slug"), user?.id);
      return c.json({ available });
    })
    .get("/api/runtimes/:id", async (c) => {
      const user = await requireUser(c, deps);
      return c.json(await deps.service.getRuntime(user.id, c.req.param("id")));
    })
    .get("/api/runtimes/:id/connection-bundle", async (c) => {
      const user = await requireVerifiedUser(c, deps);
      return c.json(await deps.service.connectionBundle(user.id, c.req.param("id")));
    })
    .post("/api/runtimes/:id/setup-code", validJson(setupCodeCreateSchema), async (c) => {
      const user = await requireVerifiedUser(c, deps);
      const { challenge } = c.req.valid("json");
      return c.json(routeResponse(setupCodeRoutes.create, await deps.service.createSetupCode(user.id, c.req.param("id"), challenge)));
    })
    // Called by the CLI, with the code as the only credential.
    .post(setupCodeRoutes.exchange.path, async (c) => {
      await enforceRateLimit(limits.auth, `setup-code:${clientIp(c)}`);
      const body = await contractBody(c, setupCodeRoutes.exchange);
      return c.json(routeResponse(setupCodeRoutes.exchange, await deps.service.exchangeSetupCode(body.code, body.verifier)));
    })
    .post("/api/runtimes/:id/rotate-connector-token", async (c) => {
      const user = await requireVerifiedUser(c, deps);
      return c.json(await deps.service.rotateConnectorToken(user.id, c.req.param("id")));
    })
    .post("/api/runtimes/:id/revoke", async (c) => {
      const user = await requireUser(c, deps);
      const runtime = await deps.service.revokeRuntime(user.id, c.req.param("id"));
      return c.json(runtime);
    })
    .delete("/api/runtimes/:id", async (c) => {
      const user = await requireUser(c, deps);
      const runtime = await deps.service.revokeRuntime(user.id, c.req.param("id"));
      return c.json(runtime);
    })
    .patch("/api/runtimes/:id", validJson(runtimePatchSchema), async (c) => {
      const user = await requireUser(c, deps);
      const runtime = await deps.service.updateRuntimeLocalService(user.id, c.req.param("id"), c.req.valid("json").localService);
      return c.json(runtime);
    })
    .get(connectorRoutes.runtime.path, async (c) => {
      const runtime = await deps.service.connectorRuntime({ slug: c.req.param("slug"), connectorToken: bearerToken(c) });
      return c.json(routeResponse(connectorRoutes.runtime, runtime));
    })
    .post(connectorRoutes.target.path, async (c) => {
      const slug = c.req.param("slug");
      // Keyed by address too, so requests from elsewhere can't use up the connector's own budget.
      await enforceRateLimit(limits.connectorTarget, `${slug}:${clientIp(c)}`);
      const token = bearerToken(c);
      const body = await contractBody(c, connectorRoutes.target);
      const update = await deps.service.updateConnectorTarget({ slug, connectorToken: token, targetUrl: body.targetUrl });
      if (update.targetChanged) await deps.afterConnectorTargetUpdated?.(update.runtime);
      return c.json(routeResponse(connectorRoutes.target, { ok: true, targetUrl: update.targetUrl, heartbeatIntervalMs: CONNECTOR_HEARTBEAT_INTERVAL_MS, runtime: connectorRuntimeView(update.runtime) }));
    })
    .get("/api/github/status", async (c) => {
      if (!deps.github) throw new HttpError(404, "GitHub App connections are not enabled.");
      const user = await requireUser(c, deps);
      return c.json(await deps.github.status(user.id));
    })
    .get(controlPlaneBrowserPaths.githubInstallStart, async (c) => {
      if (!deps.github) throw new HttpError(404, "GitHub App connections are not enabled.");
      const user = await requireUser(c, deps);
      return deps.github.startInstall(user.id, c.req.query("returnTo") ?? "/");
    })
    .get(controlPlaneBrowserPaths.githubInstallCallback, async (c) => {
      if (!deps.github) throw new HttpError(404, "GitHub App connections are not enabled.");
      const user = await requireUser(c, deps);
      return deps.github.completeInstall(user.id, {
        installationId: c.req.query("installation_id"),
        setupAction: c.req.query("setup_action"),
        state: c.req.query("state")
      });
    })
    .get(controlPlaneBrowserPaths.githubLinkStart, async (c) => {
      if (!deps.github) throw new HttpError(404, "GitHub App connections are not enabled.");
      const user = await requireUser(c, deps);
      return deps.github.startLinkExisting(user.id, {
        installationId: c.req.query("installationId") ?? c.req.query("installation_id"),
        returnTo: c.req.query("returnTo") ?? "/"
      });
    })
    .get(controlPlaneBrowserPaths.githubLinkCallback, async (c) => {
      if (!deps.github) throw new HttpError(404, "GitHub App connections are not enabled.");
      const user = await requireUser(c, deps);
      return deps.github.completeLinkExisting(user.id, {
        code: c.req.query("code"),
        state: c.req.query("state")
      });
    })
    .post("/api/github/installations/:installationId/sync", async (c) => {
      if (!deps.github) throw new HttpError(404, "GitHub App connections are not enabled.");
      const user = await requireUser(c, deps);
      return c.json(await deps.github.resyncInstallation(user.id, c.req.param("installationId")));
    })
    .get(connectorRoutes.githubStatus.path, async (c) => {
      if (!deps.github) throw new HttpError(404, "GitHub App connections are not enabled.");
      const runtime = await deps.service.authenticateConnector({ slug: c.req.param("slug"), connectorToken: bearerToken(c) });
      return c.json(routeResponse(connectorRoutes.githubStatus, await deps.github.connectorStatus(runtime.userId)));
    })
    .get(connectorRoutes.githubRepositories.path, async (c) => {
      if (!deps.github) throw new HttpError(404, "GitHub App connections are not enabled.");
      const runtime = await deps.service.authenticateConnector({ slug: c.req.param("slug"), connectorToken: bearerToken(c) });
      return c.json(routeResponse(connectorRoutes.githubRepositories, await deps.github.connectorRepositories(runtime.userId)));
    })
    .post(connectorRoutes.githubToken.path, async (c) => {
      if (!deps.github) throw new HttpError(404, "GitHub App connections are not enabled.");
      const runtime = await deps.service.authenticateConnector({ slug: c.req.param("slug"), connectorToken: bearerToken(c) });
      const body = await contractBody(c, connectorRoutes.githubToken);
      const token = await deps.github.connectorInstallationToken(runtime.userId, {
        installationId: c.req.param("installationId"),
        fullName: body.fullName,
        purpose: body.purpose
      });
      return c.json(routeResponse(connectorRoutes.githubToken, token));
    })
    .get(adminRoutes.overview.path, async (c) => {
      const { admin } = await requireAdmin(c, deps);
      return c.json(routeResponse(adminRoutes.overview, await admin.overview()));
    })
    .get(adminRoutes.users.path, async (c) => {
      const { admin } = await requireAdmin(c, deps);
      const query = parseRouteQuery(adminRoutes.users, { q: c.req.query("q"), offset: c.req.query("offset") });
      return c.json(routeResponse(adminRoutes.users, await admin.listUsers(query)));
    })
    .get(adminRoutes.runtimes.path, async (c) => {
      const { admin } = await requireAdmin(c, deps);
      const query = parseRouteQuery(adminRoutes.runtimes, { q: c.req.query("q"), offset: c.req.query("offset") });
      return c.json(routeResponse(adminRoutes.runtimes, await admin.listRuntimes(query)));
    })
    .post(adminRoutes.suspendUser.path, async (c) => {
      const { admin, user } = await requireAdmin(c, deps);
      const body = await contractBody(c, adminRoutes.suspendUser);
      await admin.suspendUser(user, c.req.param("id"), body.reason);
      return c.json(routeResponse(adminRoutes.suspendUser, { ok: true }));
    })
    .post(adminRoutes.unsuspendUser.path, async (c) => {
      const { admin, user } = await requireAdmin(c, deps);
      await admin.unsuspendUser(user, c.req.param("id"));
      return c.json(routeResponse(adminRoutes.unsuspendUser, { ok: true }));
    })
    .post(adminRoutes.revokeSessions.path, async (c) => {
      const { admin, user } = await requireAdmin(c, deps);
      await admin.revokeSessions(user, c.req.param("id"));
      return c.json(routeResponse(adminRoutes.revokeSessions, { ok: true }));
    })
    .post(adminRoutes.disconnectRuntime.path, async (c) => {
      const { admin, user } = await requireAdmin(c, deps);
      await admin.disconnectRuntime(user, c.req.param("id"));
      return c.json(routeResponse(adminRoutes.disconnectRuntime, { ok: true }));
    })
    .post(adminRoutes.deleteRuntime.path, async (c) => {
      const { admin, user } = await requireAdmin(c, deps);
      await admin.deleteRuntime(user, c.req.param("id"));
      return c.json(routeResponse(adminRoutes.deleteRuntime, { ok: true }));
    })
    .post(adminRoutes.updateSettings.path, async (c) => {
      const { admin, user } = await requireAdmin(c, deps);
      const body = await contractBody(c, adminRoutes.updateSettings);
      return c.json(routeResponse(adminRoutes.updateSettings, await admin.updateSettings(user, body)));
    });

  return routes;
}

export type ControlPlaneApi = ReturnType<typeof createControlPlaneApi>;

async function requireUser(c: Context, deps: ControlPlaneApiDeps): Promise<AuthenticatedUser> {
  if (!deps.auth) return anonymousUser(deps);
  return deps.auth.requireUser(c.req.raw);
}

async function requireAdmin(c: Context, deps: ControlPlaneApiDeps): Promise<{ admin: ControlPlaneAdminService; user: ControlPlaneUser }> {
  if (!deps.auth || !deps.admin) throw new HttpError(404, "Not found.");
  return { admin: deps.admin, user: await deps.auth.requireAdmin(c.req.raw) };
}

async function requireVerifiedUser(c: Context, deps: ControlPlaneApiDeps): Promise<AuthenticatedUser> {
  if (!deps.auth) return anonymousUser(deps);
  return deps.auth.requireVerifiedUser(c.req.raw);
}

function anonymousUser(deps: ControlPlaneApiDeps): AuthenticatedUser {
  return {
    id: deps.anonymousUserId ?? "local-dev-user",
    name: "Local Dev User"
  };
}

function bearerToken(c: Context): string {
  const auth = c.req.header("authorization") ?? "";
  const token = auth.match(/^Bearer\s+(.+)$/iu)?.[1];
  if (!token) throw new HttpError(401, "Connector API requires a Bearer connector token.");
  return token;
}

function publicErrorMessage(error: unknown): string {
  if (error instanceof HttpError) return error.message;
  if (error instanceof ContractRequestError) return `Invalid request: ${error.message}`;
  if (error instanceof z.ZodError) return "Invalid request.";
  return "Internal server error.";
}

function privateErrorSummary(error: unknown): string {
  if (error instanceof HttpError || error instanceof z.ZodError || error instanceof ContractRequestError) return publicErrorMessage(error);
  if (error instanceof Error) return `${error.name || "Error"}: ${redactInternalErrorMessage(error.message)}`;
  return redactInternalErrorMessage(String(error));
}

function redactInternalErrorMessage(message: string): string {
  if (message.includes("Failed query:") || message.includes("params:")) return "database query failed";
  return message.length > 300 ? `${message.slice(0, 300)}...` : message;
}
