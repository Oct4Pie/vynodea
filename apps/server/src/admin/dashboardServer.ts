import crypto from "node:crypto";
import fs from "node:fs/promises";
import http, { type IncomingMessage, type ServerResponse } from "node:http";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { AuditLogger } from "../audit/auditLogger.js";
import type { RuntimeConfig } from "../config.js";
import type { Logger } from "../logging/logger.js";
import type { RuntimeController } from "../runtime/runtimeController.js";

export interface DashboardServerHandle {
  url: string;
  close(): Promise<void>;
}

export async function startDashboardServer(
  controller: RuntimeController,
  config: RuntimeConfig,
  input: { host?: string; port?: number } = {},
  logger?: Logger
): Promise<DashboardServerHandle> {
  const host = input.host ?? "127.0.0.1";
  if (!isLoopbackHost(host) && !config.dashboardToken) {
    throw new Error("Dashboard host must be loopback unless DEVRUNTIME_DASHBOARD_TOKEN is configured.");
  }
  const port = input.port ?? 3941;
  const audit = new AuditLogger(config.auditLogPath);
  const staticRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../../web");
  const tokenHash = config.dashboardToken ? sha256(config.dashboardToken) : undefined;
  const secureCookie = host !== "127.0.0.1" && host !== "localhost" && host !== "::1";

  const server = http.createServer(async (req, res) => {
    try {
      if (!req.url) {
        sendText(res, 400, "Missing URL");
        return;
      }
      const url = new URL(req.url, `http://${req.headers.host ?? `${host}:${port}`}`);
      logger?.debug("Dashboard request", { method: req.method, path: url.pathname });
      if (url.pathname === "/health") {
        sendJson(res, 200, { ok: true });
        return;
      }
      if (url.pathname === "/favicon.ico") {
        res.writeHead(204);
        res.end();
        return;
      }

      if (req.method === "GET" && url.pathname === "/login") {
        sendText(res, 200, loginHtml(), "text/html; charset=utf-8");
        return;
      }

      if (req.method === "POST" && url.pathname === "/login") {
        const body = await readForm(req);
        if (!tokenHash || sha256(String(body.token ?? "")) !== tokenHash) {
          sendText(res, 401, "Invalid dashboard token.");
          return;
        }
        res.writeHead(303, {
          location: "/",
          "set-cookie": sessionCookie(tokenHash, secureCookie)
        });
        res.end();
        return;
      }

      const authenticated = isAuthenticated(req, tokenHash);
      if (url.pathname.startsWith("/admin/")) {
        if (!authenticated) {
          sendJson(res, 401, { error: "unauthorized" }, { "www-authenticate": 'Bearer realm="devruntime-dashboard"' });
          return;
        }
        await handleAdminRequest({ req, res, url, controller, audit });
        return;
      }

      if (tokenHash && !authenticated) {
        if (wantsHtml(req)) {
          res.writeHead(303, { location: "/login" });
          res.end();
        } else {
          sendText(res, 401, "Unauthorized");
        }
        return;
      }

      await serveStatic({ res, url, staticRoot });
    } catch (error) {
      if (!res.headersSent) sendJson(res, 500, { error: error instanceof Error ? error.message : String(error) });
    }
  });

  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(port, host, () => resolve());
  });
  logger?.info("Dashboard server listening", { host, port });

  return {
    url: `http://${host}:${port}`,
    close: () =>
      new Promise<void>((resolve, reject) => {
        server.close((error) => (error ? reject(error) : resolve()));
      })
  };
}

async function handleAdminRequest(input: {
  req: IncomingMessage;
  res: ServerResponse;
  url: URL;
  controller: RuntimeController;
  audit: AuditLogger;
}): Promise<void> {
  if (input.req.method === "GET" && input.url.pathname === "/admin/summary") {
    const [workspaces, approvals, auditEntries, prDrafts, githubRepos] = await Promise.all([
      input.controller.listWorkspaces(),
      input.controller.listApprovals(),
      input.audit.list({ limit: 25 }),
      input.controller.listPullRequestDrafts({ all: true }),
      input.controller.listGithubRepositories()
    ]);
    sendJson(input.res, 200, {
      workspaces,
      approvals,
      prDrafts,
      githubRepos,
      audit: auditEntries,
      pendingApprovals: approvals.filter((approval) => approval.status === "pending").length
    });
    return;
  }

  if (input.req.method === "GET" && input.url.pathname === "/admin/workspaces") {
    sendJson(input.res, 200, await input.controller.listWorkspaces());
    return;
  }

  if (input.req.method === "GET" && input.url.pathname === "/admin/storage") {
    sendJson(input.res, 200, await input.controller.storageStatus());
    return;
  }

  if (input.req.method === "GET" && input.url.pathname === "/admin/audit") {
    const limit = Number(input.url.searchParams.get("limit") ?? "100");
    sendJson(input.res, 200, await input.audit.list({ limit: Number.isFinite(limit) ? limit : 100 }));
    return;
  }

  if (input.req.method === "GET" && input.url.pathname === "/admin/approvals") {
    sendJson(input.res, 200, await input.controller.listApprovals());
    return;
  }

  if (input.req.method === "GET" && input.url.pathname === "/admin/pr-drafts") {
    sendJson(input.res, 200, await input.controller.listPullRequestDrafts({ all: true }));
    return;
  }

  if (input.req.method === "GET" && input.url.pathname === "/admin/github/repos") {
    sendJson(input.res, 200, await input.controller.listGithubRepositories());
    return;
  }

  if (input.req.method === "POST" && input.url.pathname === "/admin/github/repos") {
    const body = await readJson(input.req);
    sendJson(
      input.res,
      200,
      await input.controller.addGithubRepository({
        fullName: requiredString(body.fullName, "fullName"),
        cloneUrl: optionalString(body.cloneUrl),
        defaultBranch: optionalString(body.defaultBranch),
        targetBranch: optionalString(body.targetBranch),
        installationId: optionalString(body.installationId)
      })
    );
    return;
  }

  const githubWorkspaceMatch = input.url.pathname.match(/^\/admin\/github\/repos\/([^/]+)\/workspace$/);
  if (input.req.method === "POST" && githubWorkspaceMatch) {
    const body = await readJson(input.req);
    sendJson(
      input.res,
      200,
      await input.controller.prepareGithubWorkspace({
        repoSourceId: decodeURIComponent(githubWorkspaceMatch[1]),
        workspaceName: optionalString(body.workspaceName),
        projectName: optionalString(body.projectName),
        targetBranch: optionalString(body.targetBranch),
        authToken: optionalString(body.authToken)
      })
    );
    return;
  }

  const githubWorkspaceRefreshMatch = input.url.pathname.match(/^\/admin\/github\/workspaces\/([^/]+)\/refresh$/);
  if (input.req.method === "POST" && githubWorkspaceRefreshMatch) {
    const body = await readJson(input.req);
    sendJson(
      input.res,
      200,
      await input.controller.refreshGithubWorkspace({
        workspaceId: decodeURIComponent(githubWorkspaceRefreshMatch[1]),
        authToken: optionalString(body.authToken)
      })
    );
    return;
  }

  const prDraftMatch = input.url.pathname.match(/^\/admin\/pr-drafts\/([^/]+)$/);
  if (input.req.method === "GET" && prDraftMatch) {
    sendJson(input.res, 200, await input.controller.getPullRequestDraft({ draftId: decodeURIComponent(prDraftMatch[1]) }));
    return;
  }

  const prDraftPublishMatch = input.url.pathname.match(/^\/admin\/pr-drafts\/([^/]+)\/publish$/);
  if (input.req.method === "POST" && prDraftPublishMatch) {
    const body = await readJson(input.req);
    sendJson(
      input.res,
      200,
      await input.controller.publishPullRequestDraft({
        draftId: decodeURIComponent(prDraftPublishMatch[1]),
        githubDraft: body.githubDraft !== false,
        installationToken: optionalString(body.installationToken)
      })
    );
    return;
  }

  const approvalMatch = input.url.pathname.match(/^\/admin\/approvals\/([^/]+)\/respond$/);
  if (input.req.method === "POST" && approvalMatch) {
    const body = await readJson(input.req);
    sendJson(
      input.res,
      200,
      await input.controller.respondApproval({
        approvalId: decodeURIComponent(approvalMatch[1]),
        decision: body.decision === "denied" ? "denied" : "approved",
        secret: typeof body.secret === "string" ? body.secret : undefined
      })
    );
    return;
  }

  if (input.req.method === "GET" && input.url.pathname === "/admin/diff") {
    sendText(input.res, 200, await input.controller.gitDiff(), "text/plain; charset=utf-8");
    return;
  }

  if (input.req.method === "GET" && input.url.pathname === "/admin/services") {
    sendJson(input.res, 200, await input.controller.listServices());
    return;
  }

  if (input.req.method === "GET" && input.url.pathname === "/admin/previews") {
    sendJson(input.res, 200, await input.controller.listPreviews());
    return;
  }

  sendJson(input.res, 404, { error: "not_found" });
}

async function serveStatic(input: { res: ServerResponse; url: URL; staticRoot: string }): Promise<void> {
  const pathname = input.url.pathname === "/" ? "/index.html" : input.url.pathname;
  const relative = pathname.replace(/^\/+/, "");
  if (relative.includes("..")) {
    sendText(input.res, 403, "Forbidden");
    return;
  }
  const filePath = path.join(input.staticRoot, relative);
  const root = await fs.realpath(input.staticRoot);
  const resolved = await fs.realpath(filePath).catch(() => undefined);
  if (!resolved || !isPathInside(root, resolved)) {
    sendText(input.res, 404, "Not found");
    return;
  }
  const body = await fs.readFile(resolved);
  sendBuffer(input.res, 200, body, contentType(resolved));
}

async function readJson(req: IncomingMessage): Promise<Record<string, any>> {
  const body = await readBody(req, 100_000);
  if (!body) return {};
  return JSON.parse(body) as Record<string, any>;
}

function requiredString(input: unknown, name: string): string {
  if (typeof input !== "string" || !input.trim()) throw new Error(`${name} is required.`);
  return input;
}

function optionalString(input: unknown): string | undefined {
  return typeof input === "string" && input.trim() ? input : undefined;
}

async function readForm(req: IncomingMessage): Promise<Record<string, string>> {
  const body = await readBody(req, 20_000);
  const params = new URLSearchParams(body);
  return Object.fromEntries(params.entries());
}

async function readBody(req: IncomingMessage, maxBytes: number): Promise<string> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    size += buffer.length;
    if (size > maxBytes) throw new Error("Request body too large.");
    chunks.push(buffer);
  }
  return Buffer.concat(chunks).toString("utf8");
}

function sendJson(res: ServerResponse, status: number, body: unknown, headers: Record<string, string> = {}): void {
  res.writeHead(status, { "content-type": "application/json", ...headers });
  res.end(JSON.stringify(body));
}

function sendText(res: ServerResponse, status: number, body: string, contentTypeValue = "text/plain; charset=utf-8", headers: Record<string, string> = {}): void {
  res.writeHead(status, { "content-type": contentTypeValue, ...headers });
  res.end(body);
}

function sendBuffer(res: ServerResponse, status: number, body: Buffer, contentTypeValue: string): void {
  res.writeHead(status, { "content-type": contentTypeValue });
  res.end(body);
}

function isLoopbackHost(host: string): boolean {
  return host === "127.0.0.1" || host === "::1" || host === "localhost";
}

function isPathInside(root: string, candidate: string): boolean {
  const relative = path.relative(root, candidate);
  return relative === "" || (!relative.startsWith("..") && !path.isAbsolute(relative));
}

function contentType(filePath: string): string {
  if (filePath.endsWith(".html")) return "text/html; charset=utf-8";
  if (filePath.endsWith(".css")) return "text/css; charset=utf-8";
  if (filePath.endsWith(".js")) return "application/javascript; charset=utf-8";
  if (filePath.endsWith(".json")) return "application/json";
  return "application/octet-stream";
}

function wantsHtml(req: IncomingMessage): boolean {
  const accept = req.headers.accept ?? "";
  return accept.includes("text/html") || accept.includes("*/*");
}

function isAuthenticated(req: IncomingMessage, tokenHash: string | undefined): boolean {
  if (!tokenHash) return true;
  const header = req.headers.authorization;
  if (header?.startsWith("Bearer ")) {
    return timingSafeEqual(sha256(header.slice("Bearer ".length)), tokenHash);
  }
  const cookie = parseCookies(req.headers.cookie ?? "").devruntime_dashboard_session;
  if (!cookie) return false;
  return timingSafeEqual(cookie, tokenHash);
}

function parseCookies(header: string): Record<string, string> {
  const cookies: Record<string, string> = {};
  for (const part of header.split(";")) {
    const [key, ...rest] = part.trim().split("=");
    if (!key) continue;
    cookies[key] = decodeURIComponent(rest.join("="));
  }
  return cookies;
}

function sessionCookie(tokenHash: string, secure: boolean): string {
  const parts = [
    `devruntime_dashboard_session=${encodeURIComponent(tokenHash)}`,
    "Path=/",
    "HttpOnly",
    "SameSite=Lax"
  ];
  if (secure) parts.push("Secure");
  return parts.join("; ");
}

function sha256(value: string): string {
  return crypto.createHash("sha256").update(value).digest("hex");
}

function timingSafeEqual(left: string, right: string): boolean {
  const leftBuffer = Buffer.from(left);
  const rightBuffer = Buffer.from(right);
  if (leftBuffer.length !== rightBuffer.length) return false;
  return crypto.timingSafeEqual(leftBuffer, rightBuffer);
}

function loginHtml(): string {
  return `<!doctype html>
<html lang="en">
  <head>
    <meta charset="utf-8">
    <meta name="viewport" content="width=device-width, initial-scale=1">
    <title>Dashboard Login</title>
    <style>
      :root { font-family: Inter, ui-sans-serif, system-ui, sans-serif; color: #18212b; background: #f6f7f9; }
      * { box-sizing: border-box; }
      body { margin: 0; min-height: 100vh; display: grid; place-items: center; }
      form { width: min(28rem, calc(100vw - 2rem)); background: #fff; border: 1px solid #d8dee7; border-radius: 8px; padding: 1.25rem; display: grid; gap: 0.9rem; }
      h1, p { margin: 0; }
      label { display: grid; gap: 0.35rem; font-size: 0.92rem; color: #4c5b6d; }
      input { width: 100%; border: 1px solid #bac3cf; border-radius: 6px; padding: 0.65rem 0.75rem; font: inherit; }
      button { border: 1px solid #bac3cf; background: #fff; color: #17202a; border-radius: 6px; padding: 0.65rem 0.9rem; font: inherit; cursor: pointer; }
    </style>
  </head>
  <body>
    <form method="post" action="/login">
      <div>
        <h1>MCP Dev Runtime</h1>
        <p>Dashboard access token required.</p>
      </div>
      <label>Dashboard token<input required type="password" name="token" autocomplete="current-password"></label>
      <button type="submit">Sign in</button>
    </form>
  </body>
</html>`;
}
