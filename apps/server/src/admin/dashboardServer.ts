import fs from "node:fs/promises";
import http, { type IncomingMessage, type ServerResponse } from "node:http";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { AuditLogger } from "../audit/auditLogger.js";
import type { RuntimeConfig } from "../config.js";
import type { RuntimeController } from "../runtime/runtimeController.js";

export interface DashboardServerHandle {
  url: string;
  close(): Promise<void>;
}

export async function startDashboardServer(
  controller: RuntimeController,
  config: RuntimeConfig,
  input: { host?: string; port?: number } = {}
): Promise<DashboardServerHandle> {
  const host = input.host ?? "127.0.0.1";
  if (!isLoopbackHost(host)) throw new Error("Dashboard host must be loopback for this MVP.");
  const port = input.port ?? 3941;
  const audit = new AuditLogger(config.auditLogPath);
  const staticRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../../web");

  const server = http.createServer(async (req, res) => {
    try {
      if (!req.url) {
        sendText(res, 400, "Missing URL");
        return;
      }
      const url = new URL(req.url, `http://${req.headers.host ?? `${host}:${port}`}`);
      if (url.pathname === "/health") {
        sendJson(res, 200, { ok: true });
        return;
      }
      if (url.pathname === "/favicon.ico") {
        res.writeHead(204);
        res.end();
        return;
      }
      if (url.pathname.startsWith("/admin/")) {
        await handleAdminRequest({ req, res, url, controller, audit });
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
    const [workspaces, approvals, auditEntries] = await Promise.all([
      input.controller.listWorkspaces(),
      input.controller.listApprovals(),
      input.audit.list({ limit: 25 })
    ]);
    sendJson(input.res, 200, {
      workspaces,
      approvals,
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
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    size += buffer.length;
    if (size > 100_000) throw new Error("Request body too large.");
    chunks.push(buffer);
  }
  if (!chunks.length) return {};
  return JSON.parse(Buffer.concat(chunks).toString("utf8")) as Record<string, any>;
}

function sendJson(res: ServerResponse, status: number, body: unknown): void {
  res.writeHead(status, { "content-type": "application/json" });
  res.end(JSON.stringify(body));
}

function sendText(res: ServerResponse, status: number, body: string, contentTypeValue = "text/plain; charset=utf-8"): void {
  res.writeHead(status, { "content-type": contentTypeValue });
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
