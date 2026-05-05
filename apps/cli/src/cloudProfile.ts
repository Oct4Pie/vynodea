import { randomBytes } from "node:crypto";
import fs from "node:fs/promises";
import http, { type IncomingMessage, type ServerResponse } from "node:http";
import path from "node:path";
import { execa } from "execa";
import { loadConfig } from "@vynodea/server";
import { startCloudflareExposure, type CloudflareExposeHandle } from "./cloudflare.js";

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

interface CloudProfiles {
  current?: string;
  profiles: Record<string, CloudProfile>;
}

export async function startCloudLogin(input: {
  controlUrl?: string;
  profileName?: string;
  callbackPort?: number;
  openBrowser?: boolean;
} = {}): Promise<CloudProfile> {
  const controlUrl = normalizeOrigin(input.controlUrl ?? "https://vynodea.dev");
  const profileName = input.profileName ?? "default";
  const callbackPort = input.callbackPort ?? 3950;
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

  if (input.openBrowser !== false) await openUrl(onboardingUrl.href);
  else console.log(`Open this URL to sign in and configure Vynodea:\n${onboardingUrl.href}`);

  const profile = await profilePromise;
  await saveCloudProfile(profile);
  return profile;
}

export async function startCloudProfile(input: {
  profileName?: string;
  localHost?: string;
  localPort?: number;
  cloudflaredBin?: string;
  logLevel?: string;
  noAutoupdate?: boolean;
} = {}): Promise<CloudflareExposeHandle> {
  const profile = await loadCloudProfile(input.profileName);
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
    logLevel: input.logLevel,
    noAutoupdate: input.noAutoupdate
  });
}

export async function loadCloudProfile(name?: string): Promise<CloudProfile> {
  const store = await loadCloudProfiles();
  const profileName = name ?? store.current;
  if (!profileName) throw new Error("No Vynodea cloud profile found. Run `vynodea cloud login` first.");
  const profile = store.profiles[profileName];
  if (!profile) throw new Error(`Vynodea cloud profile not found: ${profileName}`);
  return profile;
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
        const body = (await readJson(req, 100_000)) as {
          nonce?: string;
          profileName?: string;
          controlUrl?: string;
          publicUrl?: string;
          mcpUrl?: string;
          registerUrl?: string;
          connectorToken?: string;
        };
        if (body.nonce !== input.expectedNonce) throw new Error("Local setup nonce mismatch.");
        const controlUrl = normalizeOrigin(body.controlUrl ?? input.allowedOrigin);
        if (controlUrl !== input.allowedOrigin) throw new Error("Control-plane origin mismatch.");
        const publicUrl = normalizeHttpsOrigin(required(body.publicUrl, "publicUrl"));
        const mcpUrl = normalizeMcpUrl(required(body.mcpUrl, "mcpUrl"));
        const registerUrl = normalizeOrigin(body.registerUrl ?? controlUrl);
        const connectorToken = required(body.connectorToken, "connectorToken");
        const now = new Date().toISOString();
        const profile: CloudProfile = {
          name: body.profileName?.trim() || input.profileName,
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
    const parsed = JSON.parse(await fs.readFile(cloudProfilesPath(), "utf8")) as CloudProfiles;
    return { current: parsed.current, profiles: parsed.profiles ?? {} };
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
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
  if (!["http:", "https:"].includes(url.protocol)) throw new Error("Control-plane URL must be http or https.");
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
