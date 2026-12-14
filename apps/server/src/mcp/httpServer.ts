// SPDX-License-Identifier: Apache-2.0
import { createHmac, randomUUID } from "node:crypto";
import http, { type IncomingMessage, type ServerResponse } from "node:http";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { isInitializeRequest } from "@modelcontextprotocol/sdk/types.js";
import { createOAuthRuntime, type OAuthRuntime } from "../auth/oauthServer.js";
import { localHttpOrigin, type JsonObject } from "@vynodea/shared";
import type { RuntimeConfig } from "../config.js";
import type { Logger } from "../logging/logger.js";
import { ALL_SCOPES } from "../policy/scopes.js";
import type { RuntimeController } from "../runtime/runtimeController.js";
import { createMcpServer, type McpAuthContext } from "./toolRegistry.js";
import type { McpSessionState } from "./sessionController.js";

type TransportMap = Record<string, StreamableHTTPServerTransport>;
type SessionStateMap = Record<string, McpSessionState>;

export interface HttpServerHandle {
  url: string;
  close(): Promise<void>;
}

export async function startHttpServer(controller: RuntimeController, config: RuntimeConfig, logger?: Logger): Promise<HttpServerHandle> {
  const transports: TransportMap = {};
  const sessions: SessionStateMap = {};
  const origin = localHttpOrigin(config.httpHost, config.httpPort);
  const oauth = config.oauthEnabled ? await createOAuthRuntime(config) : undefined;
  const requireBearer = config.oauthEnabled || !isLoopbackHost(config.httpHost) || Boolean(config.httpBearerToken);
  if (requireBearer && !config.httpBearerToken) {
    if (!config.oauthEnabled) throw new Error("VYNODEA_HTTP_TOKEN is required when binding HTTP outside localhost.");
  }

  const server = http.createServer(async (req, res) => {
    try {
      if (!req.url) {
        sendText(res, 400, "Missing URL");
        return;
      }
      const url = new URL(req.url, req.headers.host ? `http://${req.headers.host}` : origin);
      logger?.debug("HTTP request", { method: req.method, path: url.pathname, origin: header(req, "origin") });
      if (url.pathname === "/health") {
        const challenge = req.headers["x-vynodea-connector-challenge"];
        const body: JsonObject = { ok: true };
        if (typeof challenge === "string" && challenge.length > 0 && challenge.length <= 200) {
          body.challenge = challenge;
          if (config.connectorToken) body.proof = createHmac("sha256", config.connectorToken).update(challenge).digest("base64url");
        }
        sendJson(res, 200, body);
        return;
      }
      if (isProtectedResourceMetadataPath(url.pathname)) {
        if (!oauth) {
          sendJson(res, 404, { error: "oauth_not_enabled" });
          return;
        }
        sendJson(res, 200, oauth.protectedResourceMetadata());
        return;
      }
      if (oauth && isAuthorizationServerMetadataPath(url.pathname)) {
        sendJson(res, 200, oauth.authorizationServerMetadata());
        return;
      }
      if (oauth && isOAuthPath(url.pathname)) {
        applyExternalOriginHeaders(req, config);
        await oauth.handle(req, res);
        return;
      }
      if (url.pathname !== "/mcp") {
        sendText(res, 404, "Not found");
        return;
      }
      if (!validateOrigin(req, config)) {
        sendText(res, 403, "Forbidden origin");
        return;
      }
      setCorsHeaders(req, res, config);
      if (req.method === "OPTIONS") {
        res.writeHead(204);
        res.end();
        return;
      }
      if (!config.oauthEnabled && !config.httpBearerToken && !isLoopbackHost(config.httpHost)) {
        sendText(res, 401, "Unauthorized");
        return;
      }

      if (req.method === "POST") {
        const auth = await authenticateRequest({ req, res, config, oauth, requireBearer });
        if (!auth) return;
        await handlePost({ req, res, transports, sessions, controller, auth, logger });
        return;
      }
      if (req.method === "GET" || req.method === "DELETE") {
        const auth = await authenticateRequest({ req, res, config, oauth, requireBearer });
        if (!auth) return;
        await handleSessionRequest({ req, res, transports, auth });
        return;
      }
      sendText(res, 405, "Method not allowed");
    } catch (error) {
      if (!res.headersSent) {
        logger?.error("HTTP server error", { path: req.url, message: error instanceof Error ? error.message : String(error) });
        sendJson(res, 500, {
          jsonrpc: "2.0",
          error: {
            code: -32603,
            message: error instanceof Error ? error.message : "Internal server error"
          },
          id: null
        });
      }
    }
  });

  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(config.httpPort, config.httpHost, () => resolve());
  });

  const url = `${origin}/mcp`;
  logger?.info("MCP HTTP server listening", { host: config.httpHost, port: config.httpPort, publicUrl: config.publicUrl, oauthEnabled: config.oauthEnabled });
  return {
    url,
    async close() {
      await Promise.all(Object.values(transports).map((transport) => transport.close().catch(() => undefined)));
      await new Promise<void>((resolve, reject) => {
        server.close((error) => (error ? reject(error) : resolve()));
      });
    }
  };
}

async function handlePost(input: {
  req: IncomingMessage;
  res: ServerResponse;
  transports: TransportMap;
  sessions: SessionStateMap;
  controller: RuntimeController;
  auth: McpAuthContext;
  logger?: Logger;
}): Promise<void> {
  const body = await readJsonBody(input.req);
  const sessionId = header(input.req, "mcp-session-id");
  let transport = sessionId ? sessionFor(input.transports, sessionId, input.auth) : undefined;

  if (!transport && !sessionId && isInitializeRequest(body)) {
    const sessionState: McpSessionState = {};
    transport = new StreamableHTTPServerTransport({
      sessionIdGenerator: () => randomUUID(),
      enableJsonResponse: true,
      onsessioninitialized: (newSessionId) => {
        sessionState.id = newSessionId;
        input.transports[newSessionId] = transport!;
        sessionOwners.set(transport!, ownerKey(input.auth));
        input.sessions[newSessionId] = sessionState;
      }
    });
    transport.onclose = () => {
      const closedSessionId = transport?.sessionId;
      if (closedSessionId) {
        delete input.transports[closedSessionId];
        delete input.sessions[closedSessionId];
      }
      if (sessionState.agentId) void input.controller.agents.end(sessionState.agentId).catch(() => undefined);
    };
    input.logger?.debug("Initializing MCP session", { scopes: input.auth.scopes });
    await createMcpServer(input.controller, input.auth, input.logger, sessionState).connect(transport);
  }

  if (!transport) {
    sendJson(input.res, 400, {
      jsonrpc: "2.0",
      error: {
        code: -32000,
        message: "Bad Request: No valid session ID provided"
      },
      id: null
    });
    return;
  }

  await transport.handleRequest(input.req, input.res, body);
}

// A session keeps the client and scopes of the token that opened it, so it answers only to a
// token for that same client and scopes.
const sessionOwners = new WeakMap<object, string>();

function ownerKey(auth: McpAuthContext): string {
  return JSON.stringify([auth.clientId ?? "", [...auth.scopes].sort()]);
}

function sessionFor(transports: TransportMap, sessionId: string, auth: McpAuthContext): TransportMap[string] | undefined {
  const transport = transports[sessionId];
  return transport && sessionOwners.get(transport) === ownerKey(auth) ? transport : undefined;
}

async function handleSessionRequest(input: {
  req: IncomingMessage;
  res: ServerResponse;
  transports: TransportMap;
  auth: McpAuthContext;
}): Promise<void> {
  const sessionId = header(input.req, "mcp-session-id");
  const transport = sessionId ? sessionFor(input.transports, sessionId, input.auth) : undefined;
  if (!transport) {
    sendText(input.res, 400, "Invalid or missing session ID");
    return;
  }
  await transport.handleRequest(input.req, input.res);
}

async function readJsonBody(req: IncomingMessage): Promise<unknown> {
  const chunks: Buffer[] = [];
  let size = 0;
  const maxBytes = optionalPositiveInteger(process.env.VYNODEA_MCP_MAX_REQUEST_BYTES);
  for await (const chunk of req) {
    const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    size += buffer.length;
    if (maxBytes !== undefined && size > maxBytes) throw new Error(`Request body too large (${maxBytes} byte limit).`);
    chunks.push(buffer);
  }
  if (!chunks.length) return undefined;
  return JSON.parse(Buffer.concat(chunks).toString("utf8"));
}

function optionalPositiveInteger(value: string | undefined): number | undefined {
  if (!value) return undefined;
  const parsed = Number(value);
  return Number.isSafeInteger(parsed) && parsed > 0 ? parsed : undefined;
}

function validateOrigin(req: IncomingMessage, config: RuntimeConfig): boolean {
  const origin = header(req, "origin");
  if (!origin) return true;
  if (config.allowedOrigins.includes(origin)) return true;
  if (isLoopbackHost(config.httpHost)) {
    try {
      const parsed = new URL(origin);
      return isLoopbackHost(parsed.hostname);
    } catch {
      return false;
    }
  }
  return false;
}

function setCorsHeaders(req: IncomingMessage, res: ServerResponse, config: RuntimeConfig): void {
  const origin = header(req, "origin");
  if (origin && validateOrigin(req, config)) {
    res.setHeader("Access-Control-Allow-Origin", origin);
    res.setHeader("Vary", "Origin");
  }
  res.setHeader("Access-Control-Allow-Methods", "GET,POST,DELETE,OPTIONS");
  res.setHeader("Access-Control-Allow-Headers", "Authorization,Content-Type,Mcp-Session-Id,MCP-Protocol-Version,Last-Event-ID");
  res.setHeader("Access-Control-Expose-Headers", "Mcp-Session-Id,MCP-Protocol-Version");
}

function hasValidBearer(req: IncomingMessage, expectedToken?: string): boolean {
  return Boolean(expectedToken && bearerToken(req) === expectedToken);
}

async function authenticateRequest(input: {
  req: IncomingMessage;
  res: ServerResponse;
  config: RuntimeConfig;
  oauth?: OAuthRuntime;
  requireBearer: boolean;
}): Promise<McpAuthContext | undefined> {
  if (!input.requireBearer) return { scopes: [...ALL_SCOPES] };

  const token = bearerToken(input.req);
  if (input.oauth) {
    if (!token) {
      sendUnauthorized(input.res, input.oauth, "Missing bearer token");
      return undefined;
    }
    try {
      const { scopes, clientId } = await input.oauth.verifyBearer(token);
      return { scopes, clientId };
    } catch {
      sendUnauthorized(input.res, input.oauth, "Invalid bearer token");
      return undefined;
    }
  }

  if (!hasValidBearer(input.req, input.config.httpBearerToken)) {
    input.res.setHeader("WWW-Authenticate", "Bearer");
    sendText(input.res, 401, "Unauthorized");
    return undefined;
  }
  return { scopes: [...ALL_SCOPES] };
}

function bearerToken(req: IncomingMessage): string | undefined {
  const auth = header(req, "authorization");
  if (!auth?.startsWith("Bearer ")) return undefined;
  return auth.slice("Bearer ".length);
}

function header(req: IncomingMessage, name: string): string | undefined {
  const value = req.headers[name.toLowerCase()];
  return Array.isArray(value) ? value[0] : value;
}

function sendJson(res: ServerResponse, status: number, body: unknown): void {
  res.writeHead(status, { "content-type": "application/json" });
  res.end(JSON.stringify(body));
}

function sendText(res: ServerResponse, status: number, body: string): void {
  res.writeHead(status, { "content-type": "text/plain" });
  res.end(body);
}

function isLoopbackHost(host: string): boolean {
  return host === "127.0.0.1" || host === "::1" || host === "localhost";
}

function isProtectedResourceMetadataPath(pathname: string): boolean {
  return pathname === "/.well-known/oauth-protected-resource" || pathname === "/.well-known/oauth-protected-resource/mcp";
}

function isOAuthPath(pathname: string): boolean {
  return pathname.startsWith("/oauth/") || pathname.startsWith("/interaction/") || pathname === "/.well-known/oauth-authorization-server" || pathname === "/.well-known/openid-configuration";
}

function isAuthorizationServerMetadataPath(pathname: string): boolean {
  return pathname === "/.well-known/oauth-authorization-server" || pathname === "/.well-known/openid-configuration";
}

function applyExternalOriginHeaders(req: IncomingMessage, config: RuntimeConfig): void {
  const publicUrl = new URL(config.publicUrl);
  req.headers["x-forwarded-proto"] = publicUrl.protocol.replace(/:$/, "");
  req.headers["x-forwarded-host"] = publicUrl.host;
  req.headers["x-forwarded-port"] = publicUrl.port || (publicUrl.protocol === "https:" ? "443" : "80");
  req.headers.forwarded = `proto=${publicUrl.protocol.replace(/:$/, "")};host=${publicUrl.host}`;
}

function sendUnauthorized(res: ServerResponse, oauth: OAuthRuntime, message: string): void {
  const metadata = oauth.protectedResourceMetadata();
  res.setHeader("WWW-Authenticate", `Bearer resource_metadata="${resourceMetadataUrl(metadata)}"`);
  sendText(res, 401, message);
}

function resourceMetadataUrl(metadata: JsonObject): string {
  const resource = typeof metadata.resource === "string" ? metadata.resource : "";
  try {
    const url = new URL(resource);
    return escapeAuthParam(`${url.origin}/.well-known/oauth-protected-resource`);
  } catch {
    return "";
  }
}

function escapeAuthParam(value: string): string {
  return value.replace(/\\/g, "\\\\").replace(/"/g, '\\"');
}
