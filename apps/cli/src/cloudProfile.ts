// SPDX-License-Identifier: Apache-2.0
import { randomBytes } from "node:crypto";
import fs from "node:fs/promises";
import http, { type IncomingMessage, type ServerResponse } from "node:http";
import net from "node:net";
import path from "node:path";
import readline from "node:readline";
import { execa } from "execa";
import { loadConfig } from "@vynodea/server";
import {
  callRoute,
  cloudProfileSlug,
  cloudProfileStoreSchema,
  connectorRoutes,
  ContractHttpError,
  ContractResponseError,
  localSetupBodySchema,
  localSetupRoutes,
  remoteRoutes,
  type LocalSetupBody,
  runtimePaths,
  runtimeSlugFromPublicUrl,
  type CloudProfile,
  type CloudProfileStore,
  type ConnectorRuntime,
  type RemoteCapacityResponse
} from "@vynodea/shared";
import { ConnectorTokenRejectedError, startCloudflareExposure, type CloudflareExposeHandle, type CloudflaredProtocol } from "./cloudflare.js";
import { printCode, printInfo, printNote, printWarning } from "./terminal.js";

export type { CloudProfile } from "@vynodea/shared";

export interface CloudDoctorCheck {
  level: "ok" | "warn" | "fail";
  label: string;
  detail?: string;
  fix?: string;
}

export interface CloudReadinessResult {
  ready: boolean;
  checks: CloudDoctorCheck[];
}

export class RemoteCapacityExceededError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "RemoteCapacityExceededError";
  }
}

export async function startCloudLogin(input: {
  controlUrl?: string;
  profileName?: string;
  callbackPort?: number;
  openBrowser?: boolean;
  runtimeSlug?: string;
  // Where a pasted setup code is read from. Defaults to stdin when it is a terminal.
  codeInput?: NodeJS.ReadableStream;
} = {}): Promise<CloudProfile> {
  const controlUrl = normalizeOrigin(input.controlUrl ?? "https://vynodea.dev");
  if (!input.runtimeSlug) await checkRemoteCapacity({ controlUrl });
  const profileName = input.profileName ?? "default";
  const callbackPort = input.callbackPort ?? (await findAvailableLoopbackPort(3950));
  const nonce = base64Url(randomBytes(24));
  const setupUrl = `http://127.0.0.1:${callbackPort}${localSetupRoutes.configure.path}`;
  const expected = { expectedNonce: nonce, allowedOrigin: controlUrl, profileName };
  const codeInput = input.codeInput ?? (process.stdin.isTTY ? process.stdin : undefined);
  const done = new AbortController();

  const fromBrowser = waitForLocalConfigure({ ...expected, port: callbackPort, signal: done.signal });
  const fromCode = codeInput ? waitForSetupCode({ ...expected, input: codeInput, signal: done.signal }) : new Promise<CloudProfile>(() => {});
  const onboardingUrl = new URL(controlUrl);
  onboardingUrl.searchParams.set("localSetup", setupUrl);
  onboardingUrl.searchParams.set("nonce", nonce);
  onboardingUrl.searchParams.set("profile", profileName);
  if (input.runtimeSlug) onboardingUrl.searchParams.set("runtime", input.runtimeSlug);

  if (input.openBrowser !== false) {
    await openUrl(onboardingUrl.href);
    printInfo("Opened Vynodea in your browser.");
    printCode(onboardingUrl.href);
  } else {
    printNote("Open this URL to sign in and configure Vynodea:");
    printCode(onboardingUrl.href);
  }

  printInfo("Waiting for the browser setup to finish...");
  if (codeInput) printNote("If the page says it can't reach this computer, paste the setup code it shows here and press Enter.");
  let profile: CloudProfile;
  try {
    profile = await Promise.race([fromBrowser, fromCode]);
  } finally {
    done.abort();
  }
  await saveCloudProfile(profile);
  return profile;
}

export async function startCloudProfile(input: {
  profileName?: string;
  localHost?: string;
  localPort?: number;
  cloudflaredBin?: string;
  tunnelProtocol?: CloudflaredProtocol;
  logLevel?: string;
  noAutoupdate?: boolean;
} = {}): Promise<CloudflareExposeHandle> {
  let profile = await loadCloudProfile(input.profileName);
  await checkRemoteCapacity({ controlUrl: profile.controlUrl, publicUrl: profile.publicUrl });
  const runtime = await fetchConnectorRuntime(profile);
  if (runtime) {
    if (runtime.publicUrl !== profile.publicUrl) {
      throw new ConnectorTokenRejectedError(`The saved profile points at ${profile.publicUrl}, but Vynodea Remote reports ${runtime.publicUrl}. Run \`vynodea remote login\` again.`);
    }
    if (profile.runtimeId !== runtime.runtimeId || profile.slug !== runtime.slug) {
      profile = { ...profile, runtimeId: runtime.runtimeId, slug: runtime.slug, updatedAt: new Date().toISOString() };
      await saveCloudProfile(profile);
    }
  } else {
    printNote("This Vynodea Remote control plane does not report runtime ids yet; tokens are checked by audience only.");
  }
  return startCloudflareExposure({
    quick: true,
    authMode: "central",
    publicUrl: profile.publicUrl,
    registerUrl: profile.registerUrl,
    connectorToken: profile.connectorToken,
    centralIssuer: profile.controlUrl,
    centralRuntimeId: runtime?.runtimeId,
    localHost: input.localHost,
    localPort: input.localPort,
    cloudflaredBin: input.cloudflaredBin,
    tunnelProtocol: input.tunnelProtocol,
    logLevel: input.logLevel,
    noAutoupdate: input.noAutoupdate
  });
}

// Undefined on control planes without the connector runtime route.
export async function fetchConnectorRuntime(profile: CloudProfile): Promise<ConnectorRuntime | undefined> {
  try {
    return await callRoute(profile.registerUrl, connectorRoutes.runtime, {
      params: { slug: cloudProfileSlug(profile) },
      bearer: profile.connectorToken,
      signal: AbortSignal.timeout(10_000)
    });
  } catch (error) {
    if (!(error instanceof ContractHttpError)) throw error;
    if (error.status === 404 && !error.apiError) return undefined;
    if (error.status === 401 || error.status === 404) {
      throw new ConnectorTokenRejectedError(`Vynodea rejected the saved connector token: ${error.message}\nRun \`vynodea remote login\` again.`);
    }
    throw error;
  }
}

export async function doctorCloudProfile(input: {
  profileName?: string;
  localHost?: string;
  localPort?: number;
} = {}): Promise<CloudDoctorCheck[]> {
  const checks: CloudDoctorCheck[] = [];
  let profile: CloudProfile;
  try {
    profile = await loadCloudProfile(input.profileName);
    checks.push({ level: "ok", label: "Remote profile", detail: `${profile.name} -> ${profile.mcpUrl}` });
  } catch (error) {
    return [
      {
        level: "fail",
        label: "Remote profile",
        detail: error instanceof Error ? error.message : String(error),
        fix: "Run `vynodea remote login`."
      }
    ];
  }

  try {
    await checkRemoteCapacity({ controlUrl: profile.controlUrl, publicUrl: profile.publicUrl });
    checks.push({ level: "ok", label: "Remote capacity", detail: "this runtime can reconnect" });
  } catch (error) {
    checks.push({
      level: "fail",
      label: "Remote capacity",
      detail: error instanceof Error ? error.message : String(error),
      fix: "Use `vynodea tunnel cloudflare --quick --bootstrap-secret <secret>` for a temporary URL, or `vynodea tunnel cloudflare --hostname <hostname> --bootstrap-secret <secret>` with your own Cloudflare account."
    });
  }

  checks.push(await connectorCheck(profile));

  const localHost = input.localHost ?? "127.0.0.1";
  const localPort = input.localPort ?? 3939;
  checks.push(await fetchJsonCheck(new URL(runtimePaths.health, profile.controlUrl), "Control plane", (body) => (booleanField(body, "ok") === true ? "healthy" : "unexpected response")));
  checks.push(
    await fetchJsonCheck(new URL(runtimePaths.health, `http://${localHost}:${localPort}`), "Local runtime", (body) => (booleanField(body, "ok") === true ? `healthy at ${localHost}:${localPort}` : "unexpected response"), {
      failFix: "Run `vynodea remote connect` and leave it running."
    })
  );
  checks.push(
    await fetchJsonCheck(new URL(runtimePaths.protectedResourceMetadata, profile.publicUrl), "Remote runtime route", (body) => {
      const authServers = stringArrayField(body, "authorization_servers").join(", ") || "unknown issuer";
      return `reachable, auth: ${authServers}`;
    }, {
      failFix: "Run `vynodea remote connect` so this machine registers its current tunnel."
    })
  );
  checks.push(await mcpChallengeCheck(profile.mcpUrl));
  return checks;
}

async function connectorCheck(profile: CloudProfile): Promise<CloudDoctorCheck> {
  try {
    const runtime = await fetchConnectorRuntime(profile);
    if (!runtime) return { level: "warn", label: "Connector token", detail: "control plane does not report connector status" };
    if (runtime.status === "connected") return { level: "ok", label: "Connector token", detail: `accepted, connector connected (${runtime.runtimeId})` };
    return {
      level: "fail",
      label: "Connector token",
      detail: `accepted, connector ${runtime.status}${runtime.lastError ? `: ${runtime.lastError}` : ""}`,
      fix: "Run `vynodea remote connect` and leave it running."
    };
  } catch (error) {
    return { level: "fail", label: "Connector token", detail: error instanceof Error ? error.message : String(error), fix: "Run `vynodea remote login`." };
  }
}

export async function waitForCloudProfileReady(input: {
  profileName?: string;
  localHost?: string;
  localPort?: number;
  timeoutMs?: number;
  intervalMs?: number;
} = {}): Promise<CloudReadinessResult> {
  const timeoutMs = input.timeoutMs ?? 45_000;
  const intervalMs = input.intervalMs ?? 2_000;
  const deadline = Date.now() + timeoutMs;
  let checks: CloudDoctorCheck[] = [];
  do {
    checks = await doctorCloudProfile({
      profileName: input.profileName,
      localHost: input.localHost,
      localPort: input.localPort
    });
    if (checks.every((check) => check.level !== "fail")) return { ready: true, checks };
    if (Date.now() >= deadline) break;
    await sleep(Math.min(intervalMs, Math.max(0, deadline - Date.now())));
  } while (Date.now() < deadline);
  return { ready: false, checks };
}

export async function loadCloudProfile(name?: string): Promise<CloudProfile> {
  const store = await loadCloudProfiles();
  const profileName = name ?? store.current;
  if (!profileName) throw new Error("No Vynodea Remote profile found. Run `vynodea remote login` first.");
  const profile = store.profiles[profileName];
  if (!profile) throw new Error(`Vynodea remote profile not found: ${profileName}`);
  return profile;
}

export async function checkRemoteCapacity(input: { controlUrl: string; publicUrl?: string }): Promise<void> {
  const slug = input.publicUrl ? runtimeSlugFromPublicUrl(input.publicUrl) : undefined;
  let capacity: RemoteCapacityResponse;
  try {
    capacity = await callRoute(input.controlUrl, remoteRoutes.capacity, {
      query: slug ? { slug } : {},
      signal: AbortSignal.timeout(8_000)
    });
  } catch (error) {
    if (error instanceof ContractHttpError) {
      if (error.status === 404) return;
      throw new RemoteCapacityExceededError(`Remote capacity check failed (${error.status}): ${error.message}\nFallback: vynodea tunnel cloudflare --quick --bootstrap-secret <secret>`);
    }
    if (error instanceof ContractResponseError) throw error;
    return;
  }
  if (capacity.available) return;
  throw new RemoteCapacityExceededError(`${capacity.message}\nFallback: ${capacity.fallbackCommand}`);
}

async function fetchJsonCheck(
  url: URL,
  label: string,
  detail: (body: unknown) => string,
  options: { failFix?: string } = {}
): Promise<CloudDoctorCheck> {
  try {
    const response = await fetch(url, { signal: AbortSignal.timeout(8_000) });
    const text = await response.text();
    const body = parseJson(text);
    if (!response.ok) {
      return {
        level: "fail",
        label,
        detail: `HTTP ${response.status}${jsonError(body) ? `: ${jsonError(body)}` : text ? `: ${summarizeHttpBody(response.status, text)}` : ""}`,
        fix: options.failFix
      };
    }
    if (!body && text) {
      return {
        level: "fail",
        label,
        detail: `Expected JSON, got: ${summarizeText(text)}`,
        fix: options.failFix
      };
    }
    return { level: "ok", label, detail: detail(body) };
  } catch (error) {
    return {
      level: "fail",
      label,
      detail: error instanceof Error ? error.message : String(error),
      fix: options.failFix
    };
  }
}

function parseJson(text: string): unknown {
  if (!text) return undefined;
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}

function summarizeText(text: string): string {
  return text.replace(/\s+/g, " ").trim().slice(0, 120);
}

function summarizeHttpBody(status: number, text: string): string {
  if (status === 530 || /cloudflare/iu.test(text)) return "Cloudflare cannot reach the registered connector tunnel";
  return summarizeText(text);
}

// The proxy only forwards MCP messages, so probe with an unauthenticated initialize.
async function mcpChallengeCheck(mcpUrl: string): Promise<CloudDoctorCheck> {
  const fix = "Run `vynodea remote connect`, then retry `vynodea remote doctor`.";
  try {
    const response = await fetch(mcpUrl, {
      method: "POST",
      headers: { "content-type": "application/json", accept: "application/json, text/event-stream" },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "initialize",
        params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "vynodea-doctor", version: "1" } }
      }),
      signal: AbortSignal.timeout(8_000)
    });
    const challenge = response.headers.get("www-authenticate") ?? "";
    if (response.status === 401 && /Bearer/iu.test(challenge)) {
      return { level: "ok", label: "MCP auth challenge", detail: "remote endpoint asks clients to authorize" };
    }
    return { level: "fail", label: "MCP auth challenge", detail: `HTTP ${response.status}${challenge ? ` ${challenge}` : ""}`, fix };
  } catch (error) {
    return { level: "fail", label: "MCP auth challenge", detail: error instanceof Error ? error.message : String(error), fix };
  }
}

function jsonError(body: unknown): string | undefined {
  return isJsonObject(body) && typeof body.error === "string" ? body.error : undefined;
}

function booleanField(body: unknown, key: string): boolean | undefined {
  if (!isJsonObject(body)) return undefined;
  const value = body[key];
  return typeof value === "boolean" ? value : undefined;
}

function stringArrayField(body: unknown, key: string): string[] {
  if (!isJsonObject(body)) return [];
  const value = body[key];
  return Array.isArray(value) ? value.filter((item): item is string => typeof item === "string") : [];
}

function isJsonObject(value: unknown): value is { [key: string]: unknown } {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function hasErrorCode(error: unknown, code: string): boolean {
  return typeof error === "object" && error !== null && "code" in error && Reflect.get(error, "code") === code;
}

async function saveCloudProfile(profile: CloudProfile): Promise<void> {
  const store = await loadCloudProfiles();
  store.profiles[profile.name] = profile;
  store.current = profile.name;
  await writeCloudProfiles(store);
}

interface ExpectedSetup {
  expectedNonce: string;
  allowedOrigin: string;
  profileName: string;
}

function profileFromSetupBody(body: LocalSetupBody, expected: ExpectedSetup): CloudProfile {
  if (body.nonce !== expected.expectedNonce) throw new Error("Local setup nonce mismatch.");
  const controlUrl = normalizeOrigin(body.controlUrl);
  if (controlUrl !== expected.allowedOrigin) throw new Error("Control plane origin mismatch.");
  const registerUrl = normalizeOrigin(body.registerUrl);
  if (registerUrl !== controlUrl) throw new Error("Connector registration must use the control plane origin.");
  const now = new Date().toISOString();
  return {
    name: body.profileName.trim() || expected.profileName,
    controlUrl,
    publicUrl: normalizeHttpsOrigin(body.publicUrl),
    mcpUrl: normalizeMcpUrl(body.mcpUrl),
    registerUrl,
    connectorToken: body.connectorToken,
    slug: body.slug,
    runtimeId: body.runtimeId,
    createdAt: now,
    updatedAt: now
  };
}

// The browser shows this code when it can't reach the callback server,
// for example when Chrome blocks requests from a public site to localhost.
export function parseSetupCode(code: string, expected: ExpectedSetup): CloudProfile {
  let value: unknown;
  try {
    value = JSON.parse(Buffer.from(code.trim(), "base64url").toString("utf8"));
  } catch {
    throw new Error("That setup code is not valid.");
  }
  const parsed = localSetupBodySchema.safeParse(value);
  if (!parsed.success) throw new Error("That setup code is not valid.");
  return profileFromSetupBody(parsed.data, expected);
}

function waitForSetupCode(input: ExpectedSetup & { input: NodeJS.ReadableStream; signal: AbortSignal }): Promise<CloudProfile> {
  return new Promise((resolve) => {
    const lines = readline.createInterface({ input: input.input, terminal: false });
    input.signal.addEventListener("abort", () => lines.close());
    lines.on("line", (line) => {
      if (!line.trim()) return;
      try {
        resolve(parseSetupCode(line, input));
        lines.close();
      } catch (error) {
        printWarning(`${error instanceof Error ? error.message : String(error)} Copy it again from the browser and paste it here.`);
      }
    });
  });
}

function waitForLocalConfigure(input: ExpectedSetup & { port: number; signal: AbortSignal }): Promise<CloudProfile> {
  return new Promise((resolve, reject) => {
    const server = http.createServer(async (req, res) => {
      try {
        setCors(res, input.allowedOrigin);
        if (req.method === "OPTIONS") {
          res.writeHead(204);
          res.end();
          return;
        }
        const url = new URL(req.url ?? "/", `http://${req.headers.host ?? `127.0.0.1:${input.port}`}`);
        if (url.pathname === runtimePaths.health) {
          sendJson(res, 200, { ok: true });
          return;
        }
        if (url.pathname !== localSetupRoutes.configure.path || req.method !== localSetupRoutes.configure.method) {
          sendText(res, 404, "Not found");
          return;
        }
        const requestOrigin = req.headers.origin;
        if (requestOrigin && normalizeOrigin(requestOrigin) !== input.allowedOrigin) {
          sendText(res, 403, "Origin not allowed");
          return;
        }
        const parsed = localSetupBodySchema.safeParse(await readJson(req, 100_000));
        if (!parsed.success) throw new Error("Local setup payload is invalid.");
        const profile = profileFromSetupBody(parsed.data, input);
        sendJson(res, 200, { ok: true });
        server.close();
        resolve(profile);
      } catch (error) {
        sendText(res, 400, error instanceof Error ? error.message : String(error));
        server.close();
        reject(error);
      }
    });
    input.signal.addEventListener("abort", () => server.close());
    server.once("error", reject);
    server.listen(input.port, "127.0.0.1");
  });
}

async function loadCloudProfiles(): Promise<CloudProfileStore> {
  let raw: string;
  try {
    raw = await fs.readFile(cloudProfilesPath(), "utf8");
  } catch (error) {
    if (!hasErrorCode(error, "ENOENT")) throw error;
    return { profiles: {} };
  }
  const parsed = cloudProfileStoreSchema.safeParse(JSON.parse(raw));
  if (!parsed.success) throw new Error(`${cloudProfilesPath()} is not a valid Vynodea Remote profile file. Run \`vynodea remote login\` to recreate it.`);
  return parsed.data;
}

async function writeCloudProfiles(profiles: CloudProfileStore): Promise<void> {
  const target = cloudProfilesPath();
  await fs.mkdir(path.dirname(target), { recursive: true, mode: 0o700 });
  await fs.writeFile(target, `${JSON.stringify(profiles, null, 2)}\n`, { mode: 0o600 });
}

function cloudProfilesPath(): string {
  return path.join(loadConfig().dataDir, "cloud.json");
}

async function readJson(req: IncomingMessage, maxBytes: number): Promise<unknown> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    size += buffer.length;
    if (size > maxBytes) throw new Error("Local setup payload is too large.");
    chunks.push(buffer);
  }
  const raw = Buffer.concat(chunks).toString("utf8");
  return raw ? JSON.parse(raw) : {};
}

function setCors(res: ServerResponse, origin: string): void {
  res.setHeader("access-control-allow-origin", origin);
  res.setHeader("access-control-allow-methods", "POST, OPTIONS");
  res.setHeader("access-control-allow-headers", "content-type");
  // Chrome's private network preflight for requests from a public site to 127.0.0.1.
  res.setHeader("access-control-allow-private-network", "true");
  res.setHeader("vary", "origin");
}

function sendJson(res: ServerResponse, status: number, body: unknown): void {
  res.writeHead(status, { "content-type": "application/json" });
  res.end(JSON.stringify(body));
}

function sendText(res: ServerResponse, status: number, body: string): void {
  res.writeHead(status, { "content-type": "text/plain; charset=utf-8" });
  res.end(body);
}

async function openUrl(url: string): Promise<void> {
  const command = process.platform === "darwin" ? "open" : process.platform === "win32" ? "cmd" : "xdg-open";
  const args = process.platform === "win32" ? ["/c", "start", "", url] : [url];
  await execa(command, args, { reject: false, detached: true, stdio: "ignore" });
}

function normalizeOrigin(value: string): string {
  const url = new URL(value);
  if (!["http:", "https:"].includes(url.protocol)) throw new Error("Control plane URL must be http or https.");
  return url.origin;
}

function normalizeHttpsOrigin(value: string): string {
  const url = new URL(value);
  if (url.protocol !== "https:") throw new Error("Public runtime URL must use https.");
  return url.origin;
}

function normalizeMcpUrl(value: string): string {
  const url = new URL(value);
  if (url.protocol !== "https:") throw new Error("MCP URL must use https.");
  if (url.pathname !== runtimePaths.mcp) throw new Error("MCP URL must end with /mcp.");
  return url.href;
}

function base64Url(buffer: Buffer): string {
  return buffer.toString("base64").replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/g, "");
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function findAvailableLoopbackPort(start: number): Promise<number> {
  for (let port = start; port < start + 20; port += 1) {
    if (await canBindLoopbackPort(port)) return port;
  }
  throw new Error(`Could not find an available local setup callback port near ${start}.`);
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
