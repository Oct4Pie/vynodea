import fs from "node:fs/promises";
import http, { type IncomingMessage, type ServerResponse } from "node:http";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createTunnelProvider } from "./cloudflare.js";
import { ControlPlaneService, HttpError, redactedRuntime, redactedRuntimes } from "./controlPlane.js";
import { loadControlPlaneConfig } from "./config.js";
import type { ControlPlaneConfig } from "./types.js";

export interface ControlPlaneServerHandle {
  url: string;
  close(): Promise<void>;
}

export async function startControlPlaneServer(input: { config?: ControlPlaneConfig; service?: ControlPlaneService } = {}): Promise<ControlPlaneServerHandle> {
  const config = input.config ?? loadControlPlaneConfig();
  const service = input.service ?? new ControlPlaneService(config, createTunnelProvider(config));
  const staticRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../client");

  const server = http.createServer(async (req, res) => {
    try {
      if (!req.url) {
        sendJson(res, 400, { error: "missing_url" });
        return;
      }
      const url = new URL(req.url, `http://${req.headers.host ?? `${config.host}:${config.port}`}`);
      if (url.pathname === "/health") {
        sendJson(res, 200, { ok: true });
        return;
      }
      if (url.pathname.startsWith("/api/")) {
        await handleApi({ req, res, url, service });
        return;
      }
      await serveStatic({ res, url, staticRoot });
    } catch (error) {
      const status = error instanceof HttpError ? error.status : 500;
      sendJson(res, status, { error: error instanceof Error ? error.message : String(error) });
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

async function handleApi(input: { req: IncomingMessage; res: ServerResponse; url: URL; service: ControlPlaneService }): Promise<void> {
  if (input.req.method === "GET" && input.url.pathname === "/api/summary") {
    const summary = await input.service.summary();
    sendJson(input.res, 200, { ...summary, runtimes: redactedRuntimes(summary.runtimes) });
    return;
  }

  if (input.req.method === "GET" && input.url.pathname === "/api/runtimes") {
    sendJson(input.res, 200, redactedRuntimes(await input.service.listRuntimes()));
    return;
  }

  if (input.req.method === "POST" && input.url.pathname === "/api/runtimes") {
    const body = await readJson(input.req);
    sendJson(
      input.res,
      201,
      redactedRuntime(
        await input.service.createRuntime({
          slug: requiredString(body.slug, "slug"),
          localService: optionalString(body.localService),
          userId: optionalString(body.userId)
        })
      )
    );
    return;
  }

  const runtimeMatch = input.url.pathname.match(/^\/api\/runtimes\/([^/]+)$/);
  if (input.req.method === "GET" && runtimeMatch) {
    sendJson(input.res, 200, redactedRuntime(await input.service.getRuntime(decodeURIComponent(runtimeMatch[1]))));
    return;
  }

  const bundleMatch = input.url.pathname.match(/^\/api\/runtimes\/([^/]+)\/connection-bundle$/);
  if (input.req.method === "GET" && bundleMatch) {
    sendJson(input.res, 200, await input.service.connectionBundle(decodeURIComponent(bundleMatch[1])));
    return;
  }

  const rotateMatch = input.url.pathname.match(/^\/api\/runtimes\/([^/]+)\/rotate-token$/);
  if (input.req.method === "POST" && rotateMatch) {
    sendJson(input.res, 200, redactedRuntime(await input.service.rotateTunnelToken(decodeURIComponent(rotateMatch[1]))));
    return;
  }

  sendJson(input.res, 404, { error: "not_found" });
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

async function readJson(req: IncomingMessage): Promise<Record<string, unknown>> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    size += buffer.length;
    if (size > 100_000) throw new HttpError(413, "Request body too large.");
    chunks.push(buffer);
  }
  const text = Buffer.concat(chunks).toString("utf8");
  return text ? (JSON.parse(text) as Record<string, unknown>) : {};
}

function requiredString(input: unknown, name: string): string {
  if (typeof input !== "string" || !input.trim()) throw new HttpError(400, `${name} is required.`);
  return input;
}

function optionalString(input: unknown): string | undefined {
  return typeof input === "string" && input.trim() ? input : undefined;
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
  console.log(`DevRuntime control plane listening at ${handle.url}`);
  await new Promise<void>((resolve) => {
    const shutdown = () => void handle.close().finally(resolve);
    process.once("SIGINT", shutdown);
    process.once("SIGTERM", shutdown);
  });
}
