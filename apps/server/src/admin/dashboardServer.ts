// SPDX-License-Identifier: Apache-2.0
import crypto from "node:crypto";
import fs from "node:fs/promises";
import http, { type IncomingMessage, type ServerResponse } from "node:http";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { z } from "zod";
import { localHttpOrigin, RuntimeError } from "@vynodea/shared";
import { AuditLogger } from "../audit/auditLogger.js";
import type { RuntimeConfig } from "../config.js";
import type { Logger } from "../logging/logger.js";
import type { RuntimeController } from "../runtime/runtimeController.js";
import { createDashboardApi } from "./api.js";
import { DASHBOARD_SESSION_COOKIE, DashboardSessions, dashboardKeyId, dashboardSessionCookie } from "./dashboardAuth.js";

export interface DashboardServerHandle {
  url: string;
  close(): Promise<void>;
}

const loginFormSchema = z.object({ token: z.string().optional() });

export async function startDashboardServer(
  controller: RuntimeController,
  config: RuntimeConfig,
  input: { host?: string; port?: number } = {},
  logger?: Logger
): Promise<DashboardServerHandle> {
  const host = input.host ?? "127.0.0.1";
  const loopback = isLoopbackHost(host);
  if (!loopback && !config.dashboardToken) {
    throw new Error("Dashboard host must be loopback unless VYNODEA_DASHBOARD_TOKEN is configured.");
  }
  const port = input.port ?? 3941;
  const origin = localHttpOrigin(host, port);
  const audit = new AuditLogger(config.auditLogPath);
  const staticRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../web");
  const tokenHash = config.dashboardToken ? sha256(config.dashboardToken) : undefined;
  const sessions = new DashboardSessions(config.dataDir);
  const keyId = loopback ? dashboardKeyId(config.dataDir) : undefined;
  const allowedHosts = loopback ? new Set([`127.0.0.1:${port}`, `localhost:${port}`, `[::1]:${port}`]) : undefined;
  const dashboardApi = createDashboardApi({ controller, audit, config });

  const server = http.createServer(async (req, res) => {
    try {
      if (!req.url) {
        sendText(res, 400, "Missing URL");
        return;
      }
      if (allowedHosts && !allowedHosts.has((req.headers.host ?? "").toLowerCase())) {
        sendText(res, 421, "Unexpected Host header.");
        return;
      }
      const url = new URL(req.url, req.headers.host ? `http://${req.headers.host}` : origin);
      logger?.debug("Dashboard request", { method: req.method, path: url.pathname });
      if (url.pathname === "/health") {
        sendJson(res, 200, { ok: true, key: keyId });
        return;
      }
      if (url.pathname === "/favicon.ico") {
        res.writeHead(204);
        res.end();
        return;
      }

      if (req.method === "GET" && url.pathname === "/auth/login") {
        const session = sessions.redeemLoginToken(url.searchParams.get("token") ?? "");
        if (!session) {
          sendText(res, 401, "This sign-in link is invalid, expired, or already used. Run `vynodea dashboard --open` for a new one.");
          return;
        }
        res.writeHead(303, { location: "/", "set-cookie": dashboardSessionCookie(session, !loopback), "cache-control": "no-store" });
        res.end();
        return;
      }

      if (tokenHash && req.method === "GET" && url.pathname === "/login") {
        sendText(res, 200, loginHtml(), "text/html; charset=utf-8");
        return;
      }

      if (tokenHash && req.method === "POST" && url.pathname === "/login") {
        const body = loginFormSchema.parse(Object.fromEntries(new URLSearchParams(await readBody(req, 20_000))));
        if (!timingSafeEqual(sha256(body.token ?? ""), tokenHash)) {
          sendText(res, 401, "Invalid dashboard token.");
          return;
        }
        const session = sessions.issueSession();
        res.writeHead(303, { location: "/", "set-cookie": dashboardSessionCookie(session, !loopback) });
        res.end();
        return;
      }

      const authenticated = sessions.isValidSession(parseCookies(req.headers.cookie ?? "")[DASHBOARD_SESSION_COOKIE]) || bearerMatches(req, tokenHash);

      if (url.pathname.startsWith("/api/")) {
        if (!authenticated) {
          sendJson(res, 401, { error: "unauthorized" });
          return;
        }
        if (req.method !== "GET" && req.method !== "HEAD" && !sameOrigin(req, url)) {
          sendJson(res, 403, { error: "cross_origin_request" });
          return;
        }
        const body = await readRawBody(req, 5_000_000);
        const honoRes = await dashboardApi.fetch(new Request(url.toString(), {
          method: req.method,
          headers: requestHeaders(req),
          body: body.length > 0 && req.method !== "GET" && req.method !== "HEAD" ? new Uint8Array(body) : undefined
        }));
        res.writeHead(honoRes.status, Object.fromEntries(honoRes.headers.entries()));
        if (honoRes.body) {
          const reader = honoRes.body.getReader();
          while (true) {
            const { done, value } = await reader.read();
            if (done) break;
            res.write(value);
          }
        }
        res.end();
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
      if (!res.headersSent) sendJson(res, statusForError(error), { error: error instanceof Error ? error.message : String(error) });
    }
  });

  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(port, host, () => resolve());
  });
  logger?.info("Dashboard server listening", { host, port });

  return {
    url: origin,
    close: () =>
      new Promise<void>((resolve, reject) => {
        server.close((error) => (error ? reject(error) : resolve()));
      })
  };
}

function sameOrigin(req: IncomingMessage, url: URL): boolean {
  const origin = req.headers.origin;
  if (!origin) return true;
  return origin === url.origin;
}

function bearerMatches(req: IncomingMessage, tokenHash: string | undefined): boolean {
  const header = req.headers.authorization;
  if (!tokenHash || !header?.startsWith("Bearer ")) return false;
  return timingSafeEqual(sha256(header.slice("Bearer ".length)), tokenHash);
}

function requestHeaders(req: IncomingMessage): Headers {
  const headers = new Headers();
  for (const [name, value] of Object.entries(req.headers)) {
    if (typeof value === "string") {
      headers.append(name, value);
    } else if (Array.isArray(value)) {
      for (const entry of value) headers.append(name, entry);
    }
  }
  return headers;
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

async function readBody(req: IncomingMessage, maxBytes: number): Promise<string> {
  return (await readRawBody(req, maxBytes)).toString("utf8");
}

async function readRawBody(req: IncomingMessage, maxBytes: number): Promise<Buffer> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    size += buffer.length;
    if (size > maxBytes) throw new Error("Request body too large.");
    chunks.push(buffer);
  }
  return Buffer.concat(chunks);
}

function sendJson(res: ServerResponse, status: number, body: unknown, headers: Record<string, string> = {}): void {
  res.writeHead(status, { "content-type": "application/json", ...headers });
  res.end(JSON.stringify(body));
}

function statusForError(error: unknown): number {
  if (error instanceof RuntimeError) {
    if (error.httpStatus >= 400 && error.httpStatus <= 599) return error.httpStatus;
    if (error.code === "NOT_FOUND") return 404;
    if (error.code === "POLICY_DENIED") return 403;
  }
  return 500;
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

function parseCookies(header: string): Record<string, string> {
  const cookies: Record<string, string> = {};
  for (const part of header.split(";")) {
    const [key, ...rest] = part.trim().split("=");
    if (!key) continue;
    cookies[key] = decodeURIComponent(rest.join("="));
  }
  return cookies;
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
    <title>Dashboard Login — Vynodea</title>
    <link rel="preconnect" href="https://fonts.googleapis.com">
    <link rel="preconnect" href="https://fonts.gstatic.com" crossorigin>
    <link href="https://fonts.googleapis.com/css2?family=DM+Sans:wght@400;500&family=Outfit:wght@400;600;700&display=swap" rel="stylesheet">
    <style>
      :root {
        --bg: #faf9f7;
        --surface: #ffffff;
        --surface-hover: #f5f5f4;
        --text-primary: #1c1917;
        --text-secondary: #78716c;
        --text-tertiary: #a8a29e;
        --border: #e7e5e4;
        --border-focus: #0f766e;
        --primary: #0f766e;
        --primary-hover: #115e59;
        --primary-soft: #ccfbf1;
        --shadow-md: 0 4px 12px -2px rgb(0 0 0 / 0.06);
        --shadow-lg: 0 12px 24px -4px rgb(0 0 0 / 0.08);
        --radius-md: 10px;
        --radius-sm: 6px;
        --font-display: "Outfit", ui-sans-serif, system-ui, sans-serif;
        --font-body: "DM Sans", ui-sans-serif, system-ui, sans-serif;
      }
      * { box-sizing: border-box; margin: 0; }
      body {
        font-family: var(--font-body);
        font-size: 0.875rem;
        line-height: 1.6;
        color: var(--text-primary);
        background: var(--bg);
        min-height: 100vh;
        display: grid;
        place-items: center;
        padding: 1.5rem;
        -webkit-font-smoothing: antialiased;
        -moz-osx-font-smoothing: grayscale;
      }
      .card {
        width: min(26rem, 100%);
        background: var(--surface);
        border: 1px solid var(--border);
        border-radius: var(--radius-md);
        box-shadow: var(--shadow-lg);
        padding: 2rem;
        display: flex;
        flex-direction: column;
        gap: 1.5rem;
        animation: fade-up 0.5s ease forwards;
      }
      .brand {
        display: flex;
        flex-direction: column;
        align-items: center;
        gap: 0.75rem;
        text-align: center;
      }
      .brand-mark {
        display: inline-flex;
        align-items: center;
        justify-content: center;
        width: 3rem;
        height: 3rem;
        border-radius: var(--radius-md);
        background: linear-gradient(135deg, var(--primary) 0%, var(--primary-hover) 100%);
        color: #fff;
        font-family: var(--font-display);
        font-weight: 700;
        font-size: 1.5rem;
        box-shadow: 0 2px 8px rgba(15, 118, 110, 0.25);
      }
      .brand h1 {
        font-family: var(--font-display);
        font-size: 1.25rem;
        font-weight: 600;
        letter-spacing: -0.01em;
      }
      .brand p {
        color: var(--text-secondary);
        font-size: 0.85rem;
      }
      form {
        display: flex;
        flex-direction: column;
        gap: 1rem;
      }
      label {
        display: flex;
        flex-direction: column;
        gap: 0.35rem;
        font-size: 0.82rem;
        font-weight: 500;
        color: var(--text-secondary);
      }
      input {
        width: 100%;
        min-height: 2.5rem;
        padding: 0.65rem 0.85rem;
        font-family: var(--font-body);
        font-size: 0.9rem;
        color: var(--text-primary);
        background: var(--surface);
        border: 1px solid var(--border);
        border-radius: var(--radius-sm);
        outline: none;
        transition: all 0.15s ease;
      }
      input::placeholder { color: var(--text-tertiary); }
      input:focus {
        border-color: var(--border-focus);
        box-shadow: 0 0 0 3px var(--primary-soft);
      }
      button[type="submit"] {
        width: 100%;
        min-height: 2.5rem;
        padding: 0.6rem 1rem;
        font-family: var(--font-body);
        font-size: 0.9rem;
        font-weight: 500;
        color: #fff;
        background: var(--primary);
        border: 1px solid var(--primary);
        border-radius: var(--radius-sm);
        cursor: pointer;
        transition: all 0.15s ease;
        box-shadow: 0 1px 3px rgba(15, 118, 110, 0.2);
      }
      button[type="submit"]:hover {
        background: var(--primary-hover);
        border-color: var(--primary-hover);
        box-shadow: 0 4px 10px rgba(15, 118, 110, 0.25);
        transform: translateY(-1px);
      }
      @keyframes fade-up {
        from { opacity: 0; transform: translateY(12px); }
        to { opacity: 1; transform: translateY(0); }
      }
    </style>
  </head>
  <body>
    <div class="card">
      <div class="brand">
        <span class="brand-mark" aria-hidden="true">V</span>
        <div>
          <h1>Vynodea</h1>
          <p>Dashboard access token required.</p>
        </div>
      </div>
      <form method="post" action="/login">
        <label>
          Dashboard token
          <input required type="password" name="token" autocomplete="current-password" placeholder="Enter your dashboard token">
        </label>
        <button type="submit">Sign in</button>
      </form>
    </div>
  </body>
</html>`;
}

