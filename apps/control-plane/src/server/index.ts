// SPDX-License-Identifier: Apache-2.0
import fs from "node:fs/promises";
import http, { type IncomingMessage, type ServerResponse } from "node:http";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { ControlPlaneAdminService } from "../shared/admin.js";
import { CLIENT_IP_HEADER, createControlPlaneApi } from "../shared/api.js";
import { memoryRateLimiters, type ControlPlaneRateLimiters } from "../shared/rateLimit.js";
import { ControlPlaneAuthService } from "../shared/auth.js";
import { ControlPlaneGitHubAppService } from "../shared/githubApp.js";
import { pruneExpiredState, throttled } from "../shared/maintenance.js";
import { ControlPlaneMcpOAuthService } from "../shared/mcpOAuth.js";
import { ControlPlaneService, HttpError } from "./controlPlane.js";
import { loadControlPlaneConfig } from "./config.js";
import { JsonRuntimeRepository } from "./stateStore.js";
import type { ControlPlaneConfig } from "./types.js";

const PRUNE_INTERVAL_MS = 60 * 60 * 1000;

export interface ControlPlaneServerHandle {
  url: string;
  close(): Promise<void>;
}

export async function startControlPlaneServer(input: { config?: ControlPlaneConfig; service?: ControlPlaneService; rateLimiters?: ControlPlaneRateLimiters } = {}): Promise<ControlPlaneServerHandle> {
  const config = input.config ?? loadControlPlaneConfig();
  const repository = new JsonRuntimeRepository(config.statePath);
  const service = input.service ?? new ControlPlaneService(config, repository);
  const auth = config.auth.mode === "disabled" ? undefined : new ControlPlaneAuthService(config, repository);
  const mcpOAuth = auth ? new ControlPlaneMcpOAuthService(config, auth, repository) : undefined;
  const github = new ControlPlaneGitHubAppService(config, repository);
  const api = createControlPlaneApi({
    service,
    auth,
    github,
    mcpOAuth,
    admin: auth ? new ControlPlaneAdminService(repository, service) : undefined,
    rateLimiters: input.rateLimiters ?? memoryRateLimiters(),
    anonymousUserId: config.defaultUserId ?? "local-dev-user",
    afterOAuthClientRegistered: throttled(PRUNE_INTERVAL_MS, () => pruneExpiredState(repository))
  });
  const staticRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../client");

  const server = http.createServer(async (req, res) => {
    try {
      if (!req.url) {
        sendJson(res, 400, { error: "missing_url" });
        return;
      }
      const url = new URL(req.url, `http://${req.headers.host ?? `${config.host}:${config.port}`}`);
      if (url.pathname === "/health" || url.pathname.startsWith("/oauth/") || url.pathname === "/.well-known/oauth-authorization-server" || url.pathname === "/.well-known/openid-configuration") {
        await sendFetchResponse(res, await api.fetch(await nodeRequest(req, url)));
        return;
      }
      if (url.pathname.startsWith("/api/")) {
        await sendFetchResponse(res, await api.fetch(await nodeRequest(req, url)));
        return;
      }
      await serveStatic({ res, url, staticRoot });
    } catch (error) {
      const status = error instanceof HttpError ? error.status : 500;
      sendJson(res, status, { error: error instanceof HttpError ? error.message : "Internal server error." });
    }
  });

  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(config.port, config.host, () => resolve());
  });

  return {
    url: `http://${config.host}:${config.port}`,
    close: () => new Promise<void>((resolve, reject) => server.close((error) => (error ? reject(error) : resolve())))
  };
}

async function serveStatic(input: { res: ServerResponse; url: URL; staticRoot: string }): Promise<void> {
  const pathname = input.url.pathname === "/" ? "/index.html" : input.url.pathname;
  const relative = pathname.replace(/^\/+/, "");
  if (relative.includes("..")) {
    sendJson(input.res, 403, { error: "forbidden" });
    return;
  }
  const candidate = path.join(input.staticRoot, relative);
  const root = await fs.realpath(input.staticRoot).catch(() => undefined);
  const resolved = await fs.realpath(candidate).catch(() => undefined);
  if (!root || !resolved || !resolved.startsWith(root)) {
    const fallback = path.join(input.staticRoot, "index.html");
    const body = await fs.readFile(fallback).catch(() => undefined);
    if (!body) {
      sendJson(input.res, 404, { error: "not_found" });
      return;
    }
    sendBuffer(input.res, 200, body, "text/html; charset=utf-8");
    return;
  }
  sendBuffer(input.res, 200, await fs.readFile(resolved), contentType(resolved));
}

async function nodeRequest(req: IncomingMessage, url: URL): Promise<Request> {
  const body = req.method && !["GET", "HEAD"].includes(req.method) ? await readRawBody(req) : undefined;
  const headers = requestHeaders(req);
  headers.delete("cf-connecting-ip");
  headers.set(CLIENT_IP_HEADER, req.socket.remoteAddress ?? "unknown");
  return new Request(url, {
    method: req.method,
    headers,
    body: body ? new Uint8Array(body) : undefined
  });
}

async function readRawBody(req: IncomingMessage): Promise<Buffer> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    size += buffer.length;
    if (size > 100_000) throw new HttpError(413, "Request body too large.");
    chunks.push(buffer);
  }
  return Buffer.concat(chunks);
}

function requestHeaders(req: IncomingMessage): Headers {
  const headers = new Headers();
  for (const [key, value] of Object.entries(req.headers)) {
    if (Array.isArray(value)) {
      for (const item of value) headers.append(key, item);
    } else if (value !== undefined) {
      headers.set(key, value);
    }
  }
  return headers;
}

async function sendFetchResponse(res: ServerResponse, response: Response): Promise<void> {
  res.writeHead(response.status, Object.fromEntries(response.headers.entries()));
  const buffer = Buffer.from(await response.arrayBuffer());
  res.end(buffer);
}

function sendJson(res: ServerResponse, status: number, body: unknown): void {
  res.writeHead(status, { "content-type": "application/json" });
  res.end(JSON.stringify(body));
}

function sendBuffer(res: ServerResponse, status: number, body: Buffer, contentTypeValue: string): void {
  res.writeHead(status, { "content-type": contentTypeValue });
  res.end(body);
}

function contentType(filePath: string): string {
  if (filePath.endsWith(".html")) return "text/html; charset=utf-8";
  if (filePath.endsWith(".js")) return "text/javascript; charset=utf-8";
  if (filePath.endsWith(".css")) return "text/css; charset=utf-8";
  if (filePath.endsWith(".svg")) return "image/svg+xml";
  return "application/octet-stream";
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const handle = await startControlPlaneServer();
  console.log(`Vynodea control plane listening at ${handle.url}`);
  await new Promise<void>((resolve) => {
    const shutdown = () => void handle.close().finally(resolve);
    process.once("SIGINT", shutdown);
    process.once("SIGTERM", shutdown);
  });
}
