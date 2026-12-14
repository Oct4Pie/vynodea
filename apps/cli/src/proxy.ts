// SPDX-License-Identifier: Apache-2.0
import { createHash, randomBytes } from "node:crypto";
import http, { type IncomingMessage, type ServerResponse } from "node:http";
import net from "node:net";
import fs from "node:fs/promises";
import path from "node:path";
import { execa } from "execa";
import { loadConfig } from "@vynodea/server";
import { localHttpOrigin, oauthPaths } from "@vynodea/shared";
import { printCode, printInfo, printNote } from "./terminal.js";

export interface ConnectionProfile {
  name: string;
  remoteUrl: string;
  resource: string;
  issuer: string;
  authorizationEndpoint: string;
  tokenEndpoint: string;
  registrationEndpoint?: string;
  clientId: string;
  clientSecret?: string;
  accessToken: string;
  refreshToken?: string;
  expiresAt?: number;
  scopes: string[];
  createdAt: string;
  updatedAt: string;
}

export interface ProxyHandle {
  url: string;
  close(): Promise<void>;
}

interface OAuthProtectedResourceMetadata {
  resource?: string;
  authorization_servers?: string[];
  scopes_supported?: string[];
}

interface AuthorizationServerMetadata {
  issuer: string;
  authorization_endpoint: string;
  token_endpoint: string;
  registration_endpoint?: string;
  code_challenge_methods_supported?: string[];
}

interface StoredConnections {
  current?: string;
  profiles: Record<string, ConnectionProfile>;
}

interface ClientRegistrationResponse {
  client_id: string;
  client_secret?: string;
}

export async function connectRemote(input: {
  remoteUrl: string;
  name?: string;
  callbackPort?: number;
  openBrowser?: boolean;
  scopes?: string[];
}): Promise<ConnectionProfile> {
  const remoteUrl = normalizeRemoteUrl(input.remoteUrl);
  const resourceMetadata = await discoverProtectedResource(remoteUrl);
  const issuer = resourceMetadata.authorization_servers?.[0];
  if (!issuer) throw new Error("Remote server did not advertise an authorization server.");
  const authMetadata = await discoverAuthorizationServer(issuer);
  if (!authMetadata.authorization_endpoint || !authMetadata.token_endpoint) {
    throw new Error("Authorization server metadata is missing required endpoints.");
  }

  const callbackPort = input.callbackPort ?? (await findAvailableLoopbackPort(3940));
  const redirectUri = `http://127.0.0.1:${callbackPort}${oauthPaths.loopbackCallback}`;
  const client = await registerClient(authMetadata, redirectUri);
  const verifier = base64Url(randomBytes(32));
  const challenge = base64Url(createHash("sha256").update(verifier).digest());
  const state = base64Url(randomBytes(24));
  const requestedScopes = input.scopes ?? resourceMetadata.scopes_supported ?? [];
  const authorizationUrl = new URL(authMetadata.authorization_endpoint);
  authorizationUrl.searchParams.set("client_id", client.client_id);
  authorizationUrl.searchParams.set("redirect_uri", redirectUri);
  authorizationUrl.searchParams.set("response_type", "code");
  authorizationUrl.searchParams.set("state", state);
  authorizationUrl.searchParams.set("code_challenge", challenge);
  authorizationUrl.searchParams.set("code_challenge_method", "S256");
  authorizationUrl.searchParams.set("resource", resourceMetadata.resource ?? remoteUrl);
  if (requestedScopes.length) authorizationUrl.searchParams.set("scope", ["openid", "offline_access", ...requestedScopes].join(" "));

  const codePromise = waitForAuthorizationCode({ port: callbackPort, expectedState: state });
  if (input.openBrowser !== false) {
    await openUrl(authorizationUrl.href);
    printInfo("Opened the authorization page in your browser.");
    printCode(authorizationUrl.href);
  } else {
    printNote("Open this URL to authorize the proxy:");
    printCode(authorizationUrl.href);
  }
  printInfo("Waiting for browser authorization to finish...");
  const code = await codePromise;
  const token = await exchangeCode({
    tokenEndpoint: authMetadata.token_endpoint,
    clientId: client.client_id,
    clientSecret: client.client_secret,
    code,
    codeVerifier: verifier,
    redirectUri,
    resource: resourceMetadata.resource ?? remoteUrl
  });

  const now = new Date().toISOString();
  const profile: ConnectionProfile = {
    name: input.name ?? "default",
    remoteUrl,
    resource: resourceMetadata.resource ?? remoteUrl,
    issuer: authMetadata.issuer,
    authorizationEndpoint: authMetadata.authorization_endpoint,
    tokenEndpoint: authMetadata.token_endpoint,
    registrationEndpoint: authMetadata.registration_endpoint,
    clientId: client.client_id,
    clientSecret: client.client_secret,
    accessToken: token.access_token,
    refreshToken: token.refresh_token,
    expiresAt: token.expires_in ? Math.floor(Date.now() / 1000) + Number(token.expires_in) : undefined,
    scopes: requestedScopes,
    createdAt: now,
    updatedAt: now
  };
  await saveConnectionProfile(profile);
  return profile;
}

export async function startProxy(input: {
  profileName?: string;
  localHost?: string;
  localPort?: number;
} = {}): Promise<ProxyHandle> {
  const host = input.localHost ?? "127.0.0.1";
  if (!isLoopbackHost(host)) throw new Error("Proxy host must be loopback for this MVP.");
  let profile = await loadConnectionProfile(input.profileName);
  const port = input.localPort ?? 3939;
  const origin = localHttpOrigin(host, port);

  const server = http.createServer(async (req, res) => {
    try {
      if (!req.url) {
        sendText(res, 400, "Missing URL");
        return;
      }
      const url = new URL(req.url, req.headers.host ? `http://${req.headers.host}` : origin);
      if (url.pathname === "/health") {
        sendJson(res, 200, { ok: true, remoteUrl: profile.remoteUrl });
        return;
      }
      if (url.pathname !== "/mcp") {
        sendText(res, 404, "Not found");
        return;
      }
      profile = await ensureFreshToken(profile);
      await forwardMcpRequest({ req, res, profile });
    } catch (error) {
      if (!res.headersSent) sendText(res, 502, error instanceof Error ? error.message : String(error));
    }
  });

  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(port, host, () => resolve());
  });

  return {
    url: `${origin}/mcp`,
    close: () =>
      new Promise<void>((resolve, reject) => {
        server.close((error) => (error ? reject(error) : resolve()));
      })
  };
}

export async function saveConnectionProfile(profile: ConnectionProfile): Promise<void> {
  const store = await loadConnections();
  store.profiles[profile.name] = profile;
  store.current = profile.name;
  await writeConnections(store);
}

export async function loadConnectionProfile(name?: string): Promise<ConnectionProfile> {
  const store = await loadConnections();
  const profileName = name ?? store.current;
  if (!profileName) throw new Error("No connection profile found. Run `vynodea connect <remote-url>` first.");
  const profile = store.profiles[profileName];
  if (!profile) throw new Error(`Connection profile not found: ${profileName}`);
  return profile;
}

async function forwardMcpRequest(input: {
  req: IncomingMessage;
  res: ServerResponse;
  profile: ConnectionProfile;
}): Promise<void> {
  const body = input.req.method === "GET" || input.req.method === "HEAD" ? undefined : await readBody(input.req);
  const response = await fetch(input.profile.remoteUrl, {
    method: input.req.method,
    headers: buildForwardHeaders(input.req, input.profile.accessToken),
    body: body ? new Uint8Array(body) : undefined
  });
  input.res.writeHead(response.status, response.statusText, responseHeaders(response.headers));
  if (!response.body) {
    input.res.end();
    return;
  }
  const reader = response.body.getReader();
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      input.res.write(Buffer.from(value));
    }
  } finally {
    reader.releaseLock();
  }
  input.res.end();
}

function buildForwardHeaders(req: IncomingMessage, accessToken: string): Headers {
  const headers = new Headers();
  const allowed = new Set(["accept", "content-type", "mcp-session-id", "mcp-protocol-version", "last-event-id"]);
  for (const [name, value] of Object.entries(req.headers)) {
    if (!allowed.has(name)) continue;
    if (Array.isArray(value)) {
      for (const item of value) headers.append(name, item);
    } else if (value) {
      headers.set(name, value);
    }
  }
  headers.set("authorization", `Bearer ${accessToken}`);
  return headers;
}

function responseHeaders(headers: Headers): Record<string, string> {
  const output: Record<string, string> = {};
  for (const [name, value] of headers.entries()) {
    if (name.toLowerCase() === "transfer-encoding") continue;
    output[name] = value;
  }
  return output;
}

async function ensureFreshToken(profile: ConnectionProfile): Promise<ConnectionProfile> {
  if (!profile.expiresAt || profile.expiresAt > Math.floor(Date.now() / 1000) + 60) return profile;
  if (!profile.refreshToken) throw new Error("Access token expired and no refresh token is available.");
  const token = await refreshAccessToken(profile);
  const updated = {
    ...profile,
    accessToken: token.access_token,
    refreshToken: token.refresh_token ?? profile.refreshToken,
    expiresAt: token.expires_in ? Math.floor(Date.now() / 1000) + Number(token.expires_in) : profile.expiresAt,
    updatedAt: new Date().toISOString()
  };
  await saveConnectionProfile(updated);
  return updated;
}

interface OAuthTokenResponse {
  access_token: string;
  refresh_token?: string;
  expires_in?: number | string;
}

async function refreshAccessToken(profile: ConnectionProfile): Promise<OAuthTokenResponse> {
  const headers = new Headers({ "content-type": "application/x-www-form-urlencoded" });
  const body = new URLSearchParams({
    grant_type: "refresh_token",
    refresh_token: profile.refreshToken ?? "",
    client_id: profile.clientId,
    resource: profile.resource
  });
  if (profile.clientSecret) {
    headers.set("authorization", `Basic ${Buffer.from(`${profile.clientId}:${profile.clientSecret}`).toString("base64")}`);
  }
  const response = await fetch(profile.tokenEndpoint, { method: "POST", headers, body });
  if (!response.ok) throw new Error(`Token refresh failed: ${response.status} ${await response.text()}`);
  return parseOAuthTokenResponse(await readJsonResponse(response));
}

async function discoverProtectedResource(remoteUrl: string): Promise<OAuthProtectedResourceMetadata> {
  const url = new URL(remoteUrl);
  const candidates = [
    new URL(oauthPaths.protectedResourceMetadata, url),
    new URL(`${oauthPaths.protectedResourceMetadata}${url.pathname === "/" ? "" : url.pathname}`, url)
  ];
  for (const candidate of candidates) {
    const response = await fetch(candidate);
    if (response.ok) return parseProtectedResourceMetadata(await readJsonResponse(response));
  }
  throw new Error("Could not discover protected resource metadata.");
}

async function discoverAuthorizationServer(issuer: string): Promise<AuthorizationServerMetadata> {
  const issuerUrl = new URL(issuer);
  const candidates = [
    new URL(oauthPaths.authorizationServerMetadata, issuerUrl),
    new URL(oauthPaths.openidConfiguration, issuerUrl)
  ];
  for (const candidate of candidates) {
    const response = await fetch(candidate);
    if (response.ok) return parseAuthorizationServerMetadata(await readJsonResponse(response));
  }
  throw new Error("Could not discover authorization server metadata.");
}

async function registerClient(authMetadata: AuthorizationServerMetadata, redirectUri: string): Promise<ClientRegistrationResponse> {
  if (!authMetadata.registration_endpoint) {
    throw new Error("Authorization server does not advertise dynamic client registration.");
  }
  const response = await fetch(authMetadata.registration_endpoint, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      client_name: "Vynodea Proxy",
      grant_types: ["authorization_code", "refresh_token"],
      response_types: ["code"],
      redirect_uris: [redirectUri],
      token_endpoint_auth_method: "none"
    })
  });
  if (!response.ok) throw new Error(`Dynamic client registration failed: ${response.status} ${await response.text()}`);
  return parseClientRegistrationResponse(await readJsonResponse(response));
}

async function exchangeCode(input: {
  tokenEndpoint: string;
  clientId: string;
  clientSecret?: string;
  code: string;
  codeVerifier: string;
  redirectUri: string;
  resource: string;
}): Promise<OAuthTokenResponse> {
  const headers = new Headers({ "content-type": "application/x-www-form-urlencoded" });
  const body = new URLSearchParams({
    grant_type: "authorization_code",
    client_id: input.clientId,
    code: input.code,
    code_verifier: input.codeVerifier,
    redirect_uri: input.redirectUri,
    resource: input.resource
  });
  if (input.clientSecret) {
    headers.set("authorization", `Basic ${Buffer.from(`${input.clientId}:${input.clientSecret}`).toString("base64")}`);
  }
  const response = await fetch(input.tokenEndpoint, { method: "POST", headers, body });
  if (!response.ok) throw new Error(`Token exchange failed: ${response.status} ${await response.text()}`);
  return parseOAuthTokenResponse(await readJsonResponse(response));
}

async function waitForAuthorizationCode(input: { port: number; expectedState: string }): Promise<string> {
  return new Promise((resolve, reject) => {
    const server = http.createServer((req, res) => {
      try {
        const url = new URL(req.url ?? "/", `http://${req.headers.host ?? `127.0.0.1:${input.port}`}`);
        if (url.pathname !== oauthPaths.loopbackCallback) {
          sendText(res, 404, "Not found");
          return;
        }
        const error = url.searchParams.get("error");
        if (error) throw new Error(error);
        if (url.searchParams.get("state") !== input.expectedState) throw new Error("Authorization state mismatch.");
        const code = url.searchParams.get("code");
        if (!code) throw new Error("Authorization callback missing code.");
        sendText(res, 200, "Authorization complete. You can close this window.");
        server.close();
        resolve(code);
      } catch (error) {
        sendText(res, 400, error instanceof Error ? error.message : String(error));
        server.close();
        reject(error);
      }
    });
    server.once("error", reject);
    server.listen(input.port, "127.0.0.1");
  });
}

async function openUrl(url: string): Promise<void> {
  const command = process.platform === "darwin" ? "open" : process.platform === "win32" ? "cmd" : "xdg-open";
  const args = process.platform === "win32" ? ["/c", "start", "", url] : [url];
  await execa(command, args, { reject: false, detached: true, stdio: "ignore" });
}

async function readJsonResponse(response: Response): Promise<unknown> {
  return response.json();
}

function parseProtectedResourceMetadata(input: unknown): OAuthProtectedResourceMetadata {
  return {
    resource: stringField(input, "resource"),
    authorization_servers: stringArrayField(input, "authorization_servers"),
    scopes_supported: stringArrayField(input, "scopes_supported")
  };
}

function parseAuthorizationServerMetadata(input: unknown): AuthorizationServerMetadata {
  const issuer = stringField(input, "issuer");
  const authorizationEndpoint = stringField(input, "authorization_endpoint");
  const tokenEndpoint = stringField(input, "token_endpoint");
  if (!issuer || !authorizationEndpoint || !tokenEndpoint) throw new Error("Authorization server metadata is missing required fields.");
  return {
    issuer,
    authorization_endpoint: authorizationEndpoint,
    token_endpoint: tokenEndpoint,
    registration_endpoint: stringField(input, "registration_endpoint"),
    code_challenge_methods_supported: stringArrayField(input, "code_challenge_methods_supported")
  };
}

function parseClientRegistrationResponse(input: unknown): ClientRegistrationResponse {
  const clientId = stringField(input, "client_id");
  if (!clientId) throw new Error("Dynamic client registration response did not include client_id.");
  return {
    client_id: clientId,
    client_secret: stringField(input, "client_secret")
  };
}

function parseOAuthTokenResponse(input: unknown): OAuthTokenResponse {
  const accessToken = stringField(input, "access_token");
  if (!accessToken) throw new Error("OAuth token response did not include access_token.");
  return {
    access_token: accessToken,
    refresh_token: stringField(input, "refresh_token"),
    expires_in: numberOrStringField(input, "expires_in")
  };
}

function parseStoredConnections(input: unknown): StoredConnections {
  if (!isJsonObject(input)) return { profiles: {} };
  const rawProfiles = isJsonObject(input.profiles) ? input.profiles : {};
  const profiles: Record<string, ConnectionProfile> = {};
  for (const [name, rawProfile] of Object.entries(rawProfiles)) {
    const profile = parseConnectionProfile(rawProfile);
    if (profile) profiles[name] = profile;
  }
  return { current: stringField(input, "current"), profiles };
}

function parseConnectionProfile(input: unknown): ConnectionProfile | undefined {
  const name = stringField(input, "name");
  const remoteUrl = stringField(input, "remoteUrl");
  const resource = stringField(input, "resource");
  const issuer = stringField(input, "issuer");
  const authorizationEndpoint = stringField(input, "authorizationEndpoint");
  const tokenEndpoint = stringField(input, "tokenEndpoint");
  const clientId = stringField(input, "clientId");
  const accessToken = stringField(input, "accessToken");
  const createdAt = stringField(input, "createdAt");
  const updatedAt = stringField(input, "updatedAt");
  if (!name || !remoteUrl || !resource || !issuer || !authorizationEndpoint || !tokenEndpoint || !clientId || !accessToken || !createdAt || !updatedAt) {
    return undefined;
  }
  return {
    name,
    remoteUrl,
    resource,
    issuer,
    authorizationEndpoint,
    tokenEndpoint,
    registrationEndpoint: stringField(input, "registrationEndpoint"),
    clientId,
    clientSecret: stringField(input, "clientSecret"),
    accessToken,
    refreshToken: stringField(input, "refreshToken"),
    expiresAt: numberField(input, "expiresAt"),
    scopes: stringArrayField(input, "scopes"),
    createdAt,
    updatedAt
  };
}

async function loadConnections(): Promise<StoredConnections> {
  try {
    return parseStoredConnections(JSON.parse(await fs.readFile(connectionsPath(), "utf8")));
  } catch (error) {
    if (!hasErrorCode(error, "ENOENT")) throw error;
    return { profiles: {} };
  }
}

async function writeConnections(connections: StoredConnections): Promise<void> {
  const target = connectionsPath();
  await fs.mkdir(path.dirname(target), { recursive: true, mode: 0o700 });
  await fs.writeFile(target, `${JSON.stringify(connections, null, 2)}\n`, { mode: 0o600 });
}

function connectionsPath(): string {
  return path.join(loadConfig().dataDir, "connections.json");
}

function isJsonObject(value: unknown): value is { [key: string]: unknown } {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function objectField(input: unknown, key: string): unknown {
  return isJsonObject(input) ? input[key] : undefined;
}

function stringField(input: unknown, key: string): string | undefined {
  const value = objectField(input, key);
  return typeof value === "string" ? value : undefined;
}

function numberField(input: unknown, key: string): number | undefined {
  const value = objectField(input, key);
  return typeof value === "number" ? value : undefined;
}

function numberOrStringField(input: unknown, key: string): number | string | undefined {
  const value = objectField(input, key);
  return typeof value === "number" || typeof value === "string" ? value : undefined;
}

function stringArrayField(input: unknown, key: string): string[] {
  const value = objectField(input, key);
  return Array.isArray(value) ? value.filter((item): item is string => typeof item === "string") : [];
}

function hasErrorCode(error: unknown, code: string): boolean {
  return typeof error === "object" && error !== null && "code" in error && Reflect.get(error, "code") === code;
}

function normalizeRemoteUrl(value: string): string {
  const url = new URL(value);
  if (url.pathname === "/" || url.pathname === "") url.pathname = "/mcp";
  return url.href;
}

async function readBody(req: IncomingMessage): Promise<Buffer> {
  const chunks: Buffer[] = [];
  let size = 0;
  const maxBytes = optionalPositiveInteger(process.env.VYNODEA_PROXY_MAX_REQUEST_BYTES);
  for await (const chunk of req) {
    const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    size += buffer.length;
    if (maxBytes !== undefined && size > maxBytes) throw new Error(`Proxy request body too large (${maxBytes} byte limit).`);
    chunks.push(buffer);
  }
  return Buffer.concat(chunks);
}

function optionalPositiveInteger(value: string | undefined): number | undefined {
  if (!value) return undefined;
  const parsed = Number(value);
  return Number.isSafeInteger(parsed) && parsed > 0 ? parsed : undefined;
}

function sendJson(res: ServerResponse, status: number, body: unknown): void {
  res.writeHead(status, { "content-type": "application/json" });
  res.end(JSON.stringify(body));
}

function sendText(res: ServerResponse, status: number, body: string): void {
  res.writeHead(status, { "content-type": "text/plain; charset=utf-8" });
  res.end(body);
}

function isLoopbackHost(host: string): boolean {
  return host === "127.0.0.1" || host === "::1" || host === "localhost";
}

function base64Url(buffer: Buffer): string {
  return buffer.toString("base64").replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/g, "");
}

async function findAvailableLoopbackPort(start: number): Promise<number> {
  for (let port = start; port < start + 20; port += 1) {
    if (await canBindLoopbackPort(port)) return port;
  }
  throw new Error(`Could not find an available callback port near ${start}.`);
}

function canBindLoopbackPort(port: number): Promise<boolean> {
  return new Promise((resolve) => {
    const server = net.createServer();
    server.once("error", () => resolve(false));
    server.listen(port, "127.0.0.1", () => {
      server.close(() => resolve(true));
    });
  });
}
