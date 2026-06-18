// SPDX-License-Identifier: Apache-2.0
import { Hono } from "hono";
import { z } from "zod/v4";
import { zValidator } from "@hono/zod-validator";
import type { Context } from "hono";
import type { ControlPlaneAuthService } from "./auth.js";
import type { ControlPlaneGitHubAppService } from "./githubApp.js";
import { RedirectError, type ControlPlaneMcpOAuthService } from "./mcpOAuth.js";
import { createRuntimeRequestSchema } from "./validation.js";
import { HttpError, redactedRuntime, redactedRuntimes, type ControlPlaneService } from "./controlPlane.js";
import type { AuthenticatedUser, AuthStatus, RuntimeRegistration } from "./types.js";

class RateLimiter {
  private attempts = new Map<string, { count: number; resetAt: number }>();

  check(key: string, maxAttempts = 5, windowMs = 15 * 60 * 1000): boolean {
    const now = Date.now();
    const entry = this.attempts.get(key);
    if (!entry || now > entry.resetAt) {
      this.attempts.set(key, { count: 1, resetAt: now + windowMs });
      return true;
    }
    if (entry.count >= maxAttempts) return false;
    entry.count++;
    return true;
  }

  reset(key: string): void {
    this.attempts.delete(key);
  }
}

interface ControlPlaneApiDeps {
  service: ControlPlaneService;
  auth?: ControlPlaneAuthService;
  mcpOAuth?: ControlPlaneMcpOAuthService;
  github?: ControlPlaneGitHubAppService;
  anonymousUserId?: string;
  afterRuntimeReserved?(runtime: RuntimeRegistration): void | Promise<void>;
  afterConnectorTargetUpdated?(runtime: RuntimeRegistration): void | Promise<void>;
}

const jsonStatusSchema = z.union([
  z.literal(400),
  z.literal(401),
  z.literal(403),
  z.literal(404),
  z.literal(409),
  z.literal(413),
  z.literal(429),
  z.literal(500)
]);

const mockLoginSchema = z.object({ name: z.string().optional() });
const signupSchema = z.object({ email: z.string().optional(), password: z.string().optional(), name: z.string().optional() });
const loginSchema = z.object({ email: z.string().optional(), password: z.string().optional() });
const runtimePatchSchema = z.object({ localService: z.string().optional() });
const connectorTargetSchema = z.object({ targetUrl: z.string().optional() });
const connectorGithubTokenSchema = z.object({
  fullName: z.string().optional(),
  purpose: z.enum(["clone", "pull_request"]).optional()
});

function getClientIp(c: Context): string {
  const forwarded = c.req.header("x-forwarded-for");
  if (forwarded) return forwarded.split(",")[0].trim();
  return c.req.header("x-real-ip") ?? "unknown";
}

export function createControlPlaneApi(deps: ControlPlaneApiDeps) {
  const app = new Hono();
  const authRateLimiter = new RateLimiter();

  app.onError((error, c) => {
    if (error instanceof RedirectError) return c.redirect(error.location, 302);
    const status = error instanceof HttpError ? error.status : error instanceof z.ZodError ? 400 : 500;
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
    return c.json({ error: publicErrorMessage(error) }, jsonStatusSchema.catch(500).parse(status));
  });

  const routes = app
    .get("/health", (c) => c.json({ ok: true }))
    .get("/.well-known/oauth-authorization-server", (c) => {
      if (!deps.mcpOAuth) throw new HttpError(404, "Central MCP OAuth is not enabled.");
      return c.json(deps.mcpOAuth.authorizationServerMetadata());
    })
    .get("/.well-known/openid-configuration", (c) => {
      if (!deps.mcpOAuth) throw new HttpError(404, "Central MCP OAuth is not enabled.");
      return c.json(deps.mcpOAuth.authorizationServerMetadata());
    })
    .get("/oauth/jwks", async (c) => {
      if (!deps.mcpOAuth) throw new HttpError(404, "Central MCP OAuth is not enabled.");
      return c.json(await deps.mcpOAuth.jwks());
    })
    .post("/oauth/register", async (c) => {
      if (!deps.mcpOAuth) throw new HttpError(404, "Central MCP OAuth is not enabled.");
      return deps.mcpOAuth.register(c.req.raw);
    })
    .get("/oauth/authorize", async (c) => {
      if (!deps.mcpOAuth) throw new HttpError(404, "Central MCP OAuth is not enabled.");
      return deps.mcpOAuth.authorize(c.req.raw);
    })
    .post("/oauth/authorize", async (c) => {
      if (!deps.mcpOAuth) throw new HttpError(404, "Central MCP OAuth is not enabled.");
      return deps.mcpOAuth.approve(c.req.raw);
    })
    .post("/oauth/token", async (c) => {
      if (!deps.mcpOAuth) throw new HttpError(404, "Central MCP OAuth is not enabled.");
      return deps.mcpOAuth.token(c.req.raw);
    })
    .post("/oauth/revoke", async (c) => {
      if (!deps.mcpOAuth) throw new HttpError(404, "Central MCP OAuth is not enabled.");
      return deps.mcpOAuth.revoke(c.req.raw);
    })
    .get("/api/auth/me", async (c) => {
      if (!deps.auth) {
        const authMode: AuthStatus["authMode"] = "disabled";
        return c.json({
          authenticated: true,
          authMode,
          authMethods: { password: false, github: false, mock: false },
          user: anonymousUser(deps)
        });
      }
      return c.json(await deps.auth.status(c.req.raw));
    })
    .get("/api/auth/github/start", async (c) => {
      if (!deps.auth) throw new HttpError(404, "GitHub login is not enabled.");
      return deps.auth.startGitHubLogin(new URL(c.req.url).origin, c.req.query("returnTo") ?? "/");
    })
    .get("/api/auth/github/callback", async (c) => {
      if (!deps.auth) throw new HttpError(404, "GitHub login is not enabled.");
      const code = c.req.query("code");
      const state = c.req.query("state");
      if (!code || !state) throw new HttpError(400, "OAuth callback requires code and state.");
      return deps.auth.completeGitHubLogin(new URL(c.req.url).origin, code, state);
    })
    .post("/api/auth/mock-login", zValidator("json", mockLoginSchema), async (c) => {
      if (!deps.auth) throw new HttpError(404, "Mock login is not enabled.");
      const body = c.req.valid("json");
      return deps.auth.mockLogin(body.name ?? "Mock User");
    })
    .post("/api/auth/signup", zValidator("json", signupSchema), async (c) => {
      if (!deps.auth) throw new HttpError(404, "Password signup is not enabled.");
      const ip = getClientIp(c);
      if (!authRateLimiter.check(ip)) {
        throw new HttpError(429, "Too many attempts. Try again later.");
      }
      const body = c.req.valid("json");
      if (!body.email || !body.password) throw new HttpError(400, "Signup requires email and password.");
      return deps.auth.passwordSignup({ email: body.email, password: body.password, name: body.name });
    })
    .post("/api/auth/login", zValidator("json", loginSchema), async (c) => {
      if (!deps.auth) throw new HttpError(404, "Password login is not enabled.");
      const ip = getClientIp(c);
      if (!authRateLimiter.check(ip)) {
        throw new HttpError(429, "Too many attempts. Try again later.");
      }
      const body = c.req.valid("json");
      if (!body.email || !body.password) throw new HttpError(400, "Login requires email and password.");
      return deps.auth.passwordLogin({ email: body.email, password: body.password });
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
      return c.json({ ...summary, runtimes: redactedRuntimes(summary.runtimes) });
    })
    .get("/api/remote/capacity", async (c) => {
      return c.json(await deps.service.remoteCapacity({ slug: c.req.query("slug") }));
    })
    .get("/api/runtimes", async (c) => {
      const user = await requireUser(c, deps);
      const runtimes = redactedRuntimes(await deps.service.listRuntimes(user.id));
      const limitParam = c.req.query("limit");
      const offsetParam = c.req.query("offset");
      if (limitParam != null || offsetParam != null) {
        const limit = limitParam != null ? Math.max(0, parseInt(limitParam, 10) || 0) : runtimes.length;
        const offset = offsetParam != null ? Math.max(0, parseInt(offsetParam, 10) || 0) : 0;
        return c.json({ items: runtimes.slice(offset, offset + limit), total: runtimes.length });
      }
      return c.json(runtimes);
    })
    .post("/api/runtimes", zValidator("json", createRuntimeRequestSchema), async (c) => {
      const user = await requireUser(c, deps);
      const runtime = await deps.service.createRuntime({ ...c.req.valid("json"), userId: user.id });
      await deps.afterRuntimeReserved?.(runtime);
      return c.json(redactedRuntime(runtime), 201);
    })
    .get("/api/runtimes/check-slug/:slug", async (c) => {
      const slug = c.req.param("slug");
      const available = await deps.service.isSlugAvailable(slug);
      return c.json({ available });
    })
    .get("/api/runtimes/:id", async (c) => {
      const user = await requireUser(c, deps);
      return c.json(redactedRuntime(await deps.service.getRuntime(user.id, c.req.param("id"))));
    })
    .get("/api/runtimes/:id/connection-bundle", async (c) => {
      const user = await requireUser(c, deps);
      return c.json(await deps.service.connectionBundle(user.id, c.req.param("id")));
    })
    .post("/api/runtimes/:id/rotate-connector-token", async (c) => {
      const user = await requireUser(c, deps);
      return c.json(await deps.service.rotateConnectorToken(user.id, c.req.param("id")));
    })
    .post("/api/runtimes/:id/revoke", async (c) => {
      const user = await requireUser(c, deps);
      const runtime = await deps.service.revokeRuntime(user.id, c.req.param("id"));
      return c.json(redactedRuntime(runtime));
    })
    .delete("/api/runtimes/:id", async (c) => {
      const user = await requireUser(c, deps);
      const runtime = await deps.service.revokeRuntime(user.id, c.req.param("id"));
      return c.json(redactedRuntime(runtime));
    })
    .patch("/api/runtimes/:id", zValidator("json", runtimePatchSchema), async (c) => {
      const user = await requireUser(c, deps);
      const body = c.req.valid("json");
      if (!body.localService) throw new HttpError(400, "PATCH requires localService field.");
      const runtime = await deps.service.updateRuntimeLocalService(user.id, c.req.param("id"), body.localService);
      return c.json(redactedRuntime(runtime));
    })
    .post("/api/connectors/:slug/target", zValidator("json", connectorTargetSchema), async (c) => {
      const auth = c.req.header("authorization") ?? "";
      const token = auth.match(/^Bearer\s+(.+)$/iu)?.[1];
      if (!token) throw new HttpError(401, "Connector target registration requires a Bearer connector token.");
      const body = c.req.valid("json");
      if (!body.targetUrl) throw new HttpError(400, "Connector target registration requires targetUrl.");
      const update = await deps.service.updateConnectorTarget({
        slug: c.req.param("slug"),
        connectorToken: token,
        targetUrl: body.targetUrl
      });
      await deps.afterConnectorTargetUpdated?.(update.runtime);
      return c.json({ ok: true, runtime: redactedRuntime(update.runtime), targetUrl: update.targetUrl });
    })
    .get("/api/github/status", async (c) => {
      if (!deps.github) throw new HttpError(404, "GitHub App connections are not enabled.");
      const user = await requireUser(c, deps);
      return c.json(await deps.github.status(user.id));
    })
    .get("/api/github/install/start", async (c) => {
      if (!deps.github) throw new HttpError(404, "GitHub App connections are not enabled.");
      const user = await requireUser(c, deps);
      return deps.github.startInstall(user.id, c.req.query("returnTo") ?? "/");
    })
    .get("/api/github/install/callback", async (c) => {
      if (!deps.github) throw new HttpError(404, "GitHub App connections are not enabled.");
      const user = await requireUser(c, deps);
      return deps.github.completeInstall(user.id, {
        installationId: c.req.query("installation_id"),
        setupAction: c.req.query("setup_action"),
        state: c.req.query("state")
      });
    })
    .get("/api/github/link/start", async (c) => {
      if (!deps.github) throw new HttpError(404, "GitHub App connections are not enabled.");
      const user = await requireUser(c, deps);
      return deps.github.startLinkExisting(user.id, {
        installationId: c.req.query("installationId") ?? c.req.query("installation_id"),
        returnTo: c.req.query("returnTo") ?? "/"
      });
    })
    .get("/api/github/link/callback", async (c) => {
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
    .get("/api/connectors/:slug/github/status", async (c) => {
      if (!deps.github) throw new HttpError(404, "GitHub App connections are not enabled.");
      const token = bearerToken(c);
      const runtime = await deps.service.authenticateConnector({ slug: c.req.param("slug"), connectorToken: token });
      return c.json(await deps.github.connectorStatus(runtime.userId));
    })
    .get("/api/connectors/:slug/github/repositories", async (c) => {
      if (!deps.github) throw new HttpError(404, "GitHub App connections are not enabled.");
      const token = bearerToken(c);
      const runtime = await deps.service.authenticateConnector({ slug: c.req.param("slug"), connectorToken: token });
      return c.json(await deps.github.connectorRepositories(runtime.userId));
    })
    .post("/api/connectors/:slug/github/installations/:installationId/access-token", zValidator("json", connectorGithubTokenSchema), async (c) => {
      if (!deps.github) throw new HttpError(404, "GitHub App connections are not enabled.");
      const token = bearerToken(c);
      const runtime = await deps.service.authenticateConnector({ slug: c.req.param("slug"), connectorToken: token });
      const body = c.req.valid("json");
      return c.json(
        await deps.github.connectorInstallationToken(runtime.userId, {
          installationId: c.req.param("installationId"),
          fullName: body.fullName,
          purpose: body.purpose
        })
      );
    });

  return routes;
}

export type ControlPlaneApi = ReturnType<typeof createControlPlaneApi>;

async function requireUser(c: Context, deps: ControlPlaneApiDeps): Promise<AuthenticatedUser> {
  if (!deps.auth) return anonymousUser(deps);
  return deps.auth.requireUser(c.req.raw);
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
  if (error instanceof z.ZodError) return "Invalid request.";
  return "Internal server error.";
}

function privateErrorSummary(error: unknown): string {
  if (error instanceof HttpError || error instanceof z.ZodError) return publicErrorMessage(error);
  if (error instanceof Error) return `${error.name || "Error"}: ${redactInternalErrorMessage(error.message)}`;
  return redactInternalErrorMessage(String(error));
}

function redactInternalErrorMessage(message: string): string {
  if (message.includes("Failed query:") || message.includes("params:")) return "database query failed";
  return message.length > 300 ? `${message.slice(0, 300)}...` : message;
}
