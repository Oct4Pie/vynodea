// SPDX-License-Identifier: Apache-2.0
import { randomBytes } from "node:crypto";
import fs from "node:fs/promises";
import http, { type IncomingMessage, type ServerResponse } from "node:http";
import net from "node:net";
import path from "node:path";
import { execa } from "execa";
import { loadConfig } from "@vynodea/server";
import { startCloudflareExposure, type CloudflareExposeHandle, type CloudflaredProtocol } from "./cloudflare.js";
import { print, printCode, printInfo, printNote, printSuccess } from "./terminal.js";

export interface CloudProfile {
  name: string;
  controlUrl: string;
  publicUrl: string;
  mcpUrl: string;
  registerUrl: string;
  connectorToken: string;
  createdAt: string;
  updatedAt: string;
}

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

interface RemoteCapacityResponse {
  available: boolean;
  active: number;
  max: number;
  reason: string;
  message: string;
  fallbackCommand?: string;
}

interface CloudProfiles {
  current?: string;
  profiles: Record<string, CloudProfile>;
}

export async function startCloudLogin(input: {
  controlUrl?: string;
  profileName?: string;
  callbackPort?: number;
  openBrowser?: boolean;
  runtimeSlug?: string;
} = {}): Promise<CloudProfile> {
  const controlUrl = normalizeOrigin(input.controlUrl ?? "https://vynodea.dev");
  if (!input.runtimeSlug) await checkRemoteCapacity({ controlUrl });
  const profileName = input.profileName ?? "default";
  const callbackPort = input.callbackPort ?? (await findAvailableLoopbackPort(3950));
  const nonce = base64Url(randomBytes(24));
  const setupUrl = `http://127.0.0.1:${callbackPort}/configure`;

  const profilePromise = waitForLocalConfigure({
    port: callbackPort,
    expectedNonce: nonce,
    allowedOrigin: controlUrl,
    profileName
  });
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
  const profile = await profilePromise;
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
  const profile = await loadCloudProfile(input.profileName);
  await checkRemoteCapacity({ controlUrl: profile.controlUrl, publicUrl: profile.publicUrl });
  return startCloudflareExposure({
    quick: true,
    authMode: "central",
    publicUrl: profile.publicUrl,
    registerUrl: profile.registerUrl,
    connectorToken: profile.connectorToken,
    centralIssuer: profile.controlUrl,
    localHost: input.localHost,
    localPort: input.localPort,
    cloudflaredBin: input.cloudflaredBin,
    tunnelProtocol: input.tunnelProtocol,
    logLevel: input.logLevel,
    noAutoupdate: input.noAutoupdate
  });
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

  const localHost = input.localHost ?? "127.0.0.1";
  const localPort = input.localPort ?? 3939;
  checks.push(await fetchJsonCheck(`${profile.controlUrl}/health`, "Control plane", (body) => (booleanField(body, "ok") === true ? "healthy" : "unexpected response")));
  checks.push(await fetchJsonCheck(`${profile.controlUrl}/api/auth/me`, "Control-plane auth", (body) => authMethodsDetail(body)));
  checks.push(
    await fetchJsonCheck(`http://${localHost}:${localPort}/health`, "Local runtime", (body) => (booleanField(body, "ok") === true ? `healthy at ${localHost}:${localPort}` : "unexpected response"), {
      failFix: "Run `vynodea remote connect` and leave it running."
    })
  );
  checks.push(
    await fetchJsonCheck(`${profile.publicUrl}/.well-known/oauth-protected-resource`, "Remote runtime route", (body) => {
      const authServers = stringArrayField(body, "authorization_servers").join(", ") || "unknown issuer";
      return `reachable, auth: ${authServers}`;
    }, {
      failFix: "Run `vynodea remote connect` so this machine registers its current tunnel."
    })
  );
  checks.push(await mcpChallengeCheck(profile.mcpUrl));
  return checks;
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
    if (checks.every((check) => check.level === "ok")) return { ready: true, checks };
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
  const url = new URL("/api/remote/capacity", input.controlUrl);
  const slug = input.publicUrl ? runtimeSlugFromPublicUrl(input.publicUrl) : undefined;
  if (slug) url.searchParams.set("slug", slug);
  let response: Response;
  try {
    response = await fetch(url, { signal: AbortSignal.timeout(8_000) });
  } catch {
    return;
  }
  if (response.status === 404) return;
  const text = await response.text();
  const body = parseJson(text);
  const capacity = parseRemoteCapacityResponse(body);
  if (response.ok && capacity?.available !== false) return;
  const message = capacity?.message || jsonError(body) || summarizeHttpBody(response.status, text) || `Remote capacity check failed with HTTP ${response.status}.`;
  const fallback = capacity?.fallbackCommand ?? "vynodea tunnel cloudflare --quick --bootstrap-secret <secret>";
  throw new RemoteCapacityExceededError(`${message}\nFallback: ${fallback}`);
}

async function fetchJsonCheck(
  url: string,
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

async function mcpChallengeCheck(mcpUrl: string): Promise<CloudDoctorCheck> {
  try {
    const response = await fetch(mcpUrl, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: "{}",
      signal: AbortSignal.timeout(8_000)
    });
    const challenge = response.headers.get("www-authenticate") ?? "";
    if (response.status === 401 && /Bearer/iu.test(challenge)) {
      return { level: "ok", label: "MCP auth challenge", detail: "remote endpoint asks clients to authorize" };
    }
    return {
      level: "fail",
      label: "MCP auth challenge",
      detail: `HTTP ${response.status}${challenge ? ` ${challenge}` : ""}`,
      fix: "Run `vynodea remote connect`, then retry `vynodea remote doctor`."
    };
  } catch (error) {
    return {
      level: "fail",
      label: "MCP auth challenge",
      detail: error instanceof Error ? error.message : String(error),
      fix: "Run `vynodea remote connect`, then retry `vynodea remote doctor`."
    };
  }
}

function authMethodsDetail(body: unknown): string {
  if (!isJsonObject(body) || !isJsonObject(body.authMethods)) return "reachable";
  const methods = body.authMethods;
  const enabled = Object.entries(methods)
    .filter(([, value]) => value)
    .map(([key]) => key);
  return enabled.length ? `enabled sign-in: ${enabled.join(", ")}` : "reachable";
}

function jsonError(body: unknown): string | undefined {
  return isJsonObject(body) && typeof body.error === "string" ? body.error : undefined;
}

function parseRemoteCapacityResponse(body: unknown): RemoteCapacityResponse | undefined {
  if (!isJsonObject(body)) return undefined;
  const available = booleanField(body, "available");
  const active = numberField(body, "active");
  const max = numberField(body, "max");
  const reason = stringField(body, "reason");
  const message = stringField(body, "message");
  if (available === undefined || active === undefined || max === undefined || !reason || !message) return undefined;
  return {
    available,
    active,
    max,
    reason,
    message,
    fallbackCommand: stringField(body, "fallbackCommand")
  };
}

function booleanField(body: unknown, key: string): boolean | undefined {
  if (!isJsonObject(body)) return undefined;
  const value = body[key];
  return typeof value === "boolean" ? value : undefined;
}

function numberField(body: unknown, key: string): number | undefined {
  if (!isJsonObject(body)) return undefined;
  const value = body[key];
  return typeof value === "number" ? value : undefined;
}

function stringArrayField(body: unknown, key: string): string[] {
  if (!isJsonObject(body)) return [];
  const value = body[key];
  return Array.isArray(value) ? value.filter((item): item is string => typeof item === "string") : [];
}

function stringField(body: unknown, key: string): string | undefined {
  if (!isJsonObject(body)) return undefined;
  const value = body[key];
  return typeof value === "string" ? value : undefined;
}

function isJsonObject(value: unknown): value is { [key: string]: unknown } {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function runtimeSlugFromPublicUrl(publicUrl: string): string | undefined {
  try {
    const host = new URL(publicUrl).hostname;
    const [label] = host.split(".");
    const match = label.match(/^(.+)-rt$/u);
    return match?.[1] ?? label;
  } catch {
    return undefined;
  }
}

function parseCloudProfiles(input: unknown): CloudProfiles {
  if (!isJsonObject(input)) return { profiles: {} };
  const current = stringField(input, "current");
  const rawProfiles = isJsonObject(input.profiles) ? input.profiles : {};
  const profiles: Record<string, CloudProfile> = {};
  for (const [name, rawProfile] of Object.entries(rawProfiles)) {
    const profile = parseCloudProfile(rawProfile);
    if (profile) profiles[name] = profile;
  }
  return { current, profiles };
}

function parseCloudProfile(input: unknown): CloudProfile | undefined {
  const name = stringField(input, "name");
  const controlUrl = stringField(input, "controlUrl");
  const publicUrl = stringField(input, "publicUrl");
  const mcpUrl = stringField(input, "mcpUrl");
  const registerUrl = stringField(input, "registerUrl");
  const connectorToken = stringField(input, "connectorToken");
  const createdAt = stringField(input, "createdAt");
  const updatedAt = stringField(input, "updatedAt");
  if (!name || !controlUrl || !publicUrl || !mcpUrl || !registerUrl || !connectorToken || !createdAt || !updatedAt) return undefined;
  return { name, controlUrl, publicUrl, mcpUrl, registerUrl, connectorToken, createdAt, updatedAt };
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

async function waitForLocalConfigure(input: {
  port: number;
  expectedNonce: string;
  allowedOrigin: string;
  profileName: string;
}): Promise<CloudProfile> {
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
        if (url.pathname === "/health") {
          sendJson(res, 200, { ok: true });
          return;
        }
        if (url.pathname !== "/configure" || req.method !== "POST") {
          sendText(res, 404, "Not found");
          return;
        }
        const requestOrigin = req.headers.origin;
        if (requestOrigin && normalizeOrigin(requestOrigin) !== input.allowedOrigin) {
          sendText(res, 403, "Origin not allowed");
          return;
        }
        const body = await readJson(req, 100_000);
        if (stringField(body, "nonce") !== input.expectedNonce) throw new Error("Local setup nonce mismatch.");
        const controlUrl = normalizeOrigin(stringField(body, "controlUrl") ?? input.allowedOrigin);
        if (controlUrl !== input.allowedOrigin) throw new Error("Control plane origin mismatch.");
        const publicUrl = normalizeHttpsOrigin(required(stringField(body, "publicUrl"), "publicUrl"));
        const mcpUrl = normalizeMcpUrl(required(stringField(body, "mcpUrl"), "mcpUrl"));
        const registerUrl = normalizeOrigin(stringField(body, "registerUrl") ?? controlUrl);
        const connectorToken = required(stringField(body, "connectorToken"), "connectorToken");
        const now = new Date().toISOString();
        const profile: CloudProfile = {
          name: stringField(body, "profileName")?.trim() || input.profileName,
          controlUrl,
          publicUrl,
          mcpUrl,
          registerUrl,
          connectorToken,
          createdAt: now,
          updatedAt: now
        };
        sendJson(res, 200, { ok: true, profile: redactCloudProfile(profile) });
        server.close();
        resolve(profile);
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

function redactCloudProfile(profile: CloudProfile): CloudProfile {
  return {
    ...profile,
    connectorToken: "<redacted>"
  };
}

async function loadCloudProfiles(): Promise<CloudProfiles> {
  try {
    return parseCloudProfiles(JSON.parse(await fs.readFile(cloudProfilesPath(), "utf8")));
  } catch (error) {
    if (!hasErrorCode(error, "ENOENT")) throw error;
    return { profiles: {} };
  }
}

async function writeCloudProfiles(profiles: CloudProfiles): Promise<void> {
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
  url.pathname = "";
  url.search = "";
  url.hash = "";
  return url.href.replace(/\/$/, "");
}

function normalizeHttpsOrigin(value: string): string {
  const url = new URL(value);
  if (url.protocol !== "https:") throw new Error("Public runtime URL must use https.");
  url.pathname = "";
  url.search = "";
  url.hash = "";
  return url.href.replace(/\/$/, "");
}

function normalizeMcpUrl(value: string): string {
  const url = new URL(value);
  if (url.protocol !== "https:") throw new Error("MCP URL must use https.");
  if (url.pathname !== "/mcp") throw new Error("MCP URL must end with /mcp.");
  return url.href;
}

function required(value: string | undefined, name: string): string {
  if (!value) throw new Error(`Local setup payload missing ${name}.`);
  return value;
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
